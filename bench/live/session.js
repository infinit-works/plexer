/** One Claude Code session on one task with one setup. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CACHE } from "../corpus.js";
import { endRun, inSandbox, newRun } from "./sandbox.js";
import { SETUPS, withSetup } from "./setups.js";
import { sandboxFor, testsPass } from "./tasks.js";

const MINUTES = 20,
    INSTRUCTIONS =
        "Make the requested change in this repository, then stop. Work only inside this directory. Nobody can answer questions, so use your judgment.",
    TOOLS = "Bash,Read,Edit,Write,Grep,Glob,Skill";
/** Commands that may fetch the answer. What they match is read by hand, because it may be harmless. */
export const OUTSIDE = new RegExp(
    [
        String.raw`\b(?:curl|wget|gh|nc|ncat|netcat|socat)\s`,
        String.raw`\bgit\s+-C\s`,
        String.raw`\bgit\s+(?:(?:--git-dir(?:=|\s+)\S+|--work-tree(?:=|\s+)\S+|-c\s+\S+)\s+)*(?:clone|fetch|pull|ls-remote|remote\s+add)\b`,
        String.raw`\b(?:npm|pnpm|yarn|bun)\s+(?:pack|view|i|install|add|dlx|x)\b|\b(?:npx|bunx|pnpx)\s`,
        String.raw`\bpip3?\s+(?:download|install)\b|\buv\s+(?:pip|add|sync)\b`,
        String.raw`\bgo\s+(?:get|install|mod\s+download)\b|\bcargo\s+(?:install|add|update|fetch)\b`,
        String.raw`\b(?:urllib|urlopen|http\.client|https?\.(?:get|Get|request)|requests\.(?:get|post|request)|httpx|aiohttp|socket\.(?:create_connection|connect|socket)|(?:import|from)\s+socket)\b|require\(\s*["'](?:node:)?https?["']\s*\)|\bfetch\(`,
    ].join("|"),
);
/** List prices per million tokens, for sessions that end without a total. */
const PRICE = { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 };

/** Installs the tool and builds its index, as a user does once per project. */
export async function setUp(run, task, name) {
    const { layers, options } = sandboxFor(task);
    // Claude Code makes this folder when it first starts. Installers look for it.
    await inSandbox(run, layers, ["mkdir", "-p", "/root/.claude"], options);
    const began = performance.now();
    for (const command of SETUPS[name].commands) {
        const { status, stderr, stdout } = await inSandbox(run, layers, command, withSetup(options, name));
        if (status !== 0) throw new Error(`${command.join(" ")} failed: ${stderr || stdout}`);
    }
    const seconds = (performance.now() - began) / 1000;
    // The files that a tool adds to a project are not part of the change, so Git does not show them in any setup.
    const { stdout } = await inSandbox(
        run,
        layers,
        ["sh", "-c", "git ls-files -o --exclude-standard --directory >> .git/info/exclude; git status --porcelain"],
        options,
    );
    return { seconds, changed: stdout.trim() };
}

/** Extract only model-generated text from deduplicated assistant message blocks (excluding thinking signatures and JSON wrappers). */
function estimateAssistantOutputTokens(messages) {
    const seenBlocks = new Map();
    for (const message of messages) {
        const msgId = message?.id ?? `anon-${seenBlocks.size}`;
        let blockMap = seenBlocks.get(msgId);
        if (!blockMap) {
            blockMap = new Map();
            seenBlocks.set(msgId, blockMap);
        }
        const content = Array.isArray(message?.content) ? message.content : [];
        for (const block of content) {
            if (!block || typeof block !== "object") continue;
            if (block.type === "text" && typeof block.text === "string") {
                blockMap.set(`text:${block.text}`, block.text);
            } else if (block.type === "thinking" && typeof block.thinking === "string") {
                blockMap.set(`thinking:${block.thinking}`, block.thinking);
            } else if (block.type === "tool_use") {
                const payload = `${block.name ?? ""}${block.input !== undefined ? JSON.stringify(block.input) : ""}`;
                blockMap.set(`tool_use:${block.id ?? payload}`, payload);
            }
        }
    }
    let chars = 0;
    for (const blockMap of seenBlocks.values()) {
        for (const text of blockMap.values()) chars += text.length;
    }
    return Math.round(chars / 4);
}

/**
 * Tokens by kind. A session that was stopped has no total, so its messages are added up. Several events can repeat one
 * message, and their output is estimated from deduplicated text, because they are sent before it is counted.
 */
export function tokensOf(events, result) {
    const messages = events.filter((event) => event.type === "assistant").map((event) => event.message);
    const usages = result
        ? [result.usage]
        : [
              ...new Map(messages.map(({ id, usage }) => [id, { ...usage, output_tokens: 0 }])).values(),
              { input_tokens: 0, output_tokens: estimateAssistantOutputTokens(messages) },
          ];
    const total = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
    for (const usage of usages) {
        const hour = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
        total.input += usage.input_tokens;
        total.output += usage.output_tokens;
        total.cacheRead += usage.cache_read_input_tokens ?? 0;
        total.cacheWrite1h += hour;
        total.cacheWrite5m += (usage.cache_creation_input_tokens ?? 0) - hour;
    }
    return total;
}

const priceOf = (tokens) =>
    Object.entries(PRICE).reduce((sum, [kind, price]) => sum + (tokens[kind] * price) / 1_000_000, 0);

export function readEvents(stdout) {
    return stdout.split("\n").flatMap((line) => {
        try {
            return line.startsWith("{") ? [JSON.parse(line)] : [];
        } catch {
            return []; // The last line of a session that was stopped.
        }
    });
}

/** What hooks added to the conversation: a field of their JSON or, before the first answer, any other text. */
export function notesOf(events) {
    return events.flatMap(({ subtype, hook_event: event, stdout = "" }) => {
        if (subtype !== "hook_response" || !stdout.trim()) return [];
        if (!stdout.startsWith("{")) return ["UserPromptSubmit", "SessionStart"].includes(event) ? [stdout] : [];
        const { hookSpecificOutput, decision, reason } = JSON.parse(stdout);
        return hookSpecificOutput?.additionalContext ?? (decision === "block" ? reason : []);
    });
}

export async function solve({ task, setup, model, effort }) {
    const run = newRun(),
        { layers, options } = sandboxFor(task);
    const { seconds: setupSeconds } = await setUp(run, task, setup);
    const claude = [
        ...["claude", "-p", task.request, "--append-system-prompt", INSTRUCTIONS],
        ...["--model", model, "--effort", effort],
        ...["--output-format", "stream-json", "--verbose", "--include-hook-events", "--no-session-persistence"],
        ...["--permission-mode", "acceptEdits", "--tools", TOOLS, "--allowedTools", TOOLS],
    ];
    const withTool = withSetup(options, setup);
    // Connected services of the account are no part of the comparison.
    const env = { ...withTool.env, DISABLE_AUTOUPDATER: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false" };
    if (process.env.ANTHROPIC_BASE_URL) env.ANTHROPIC_BASE_URL = process.env.ANTHROPIC_BASE_URL;
    const { stdout, stderr, timedOut } = await inSandbox(run, layers, claude, { ...withTool, env, minutes: MINUTES });
    const events = readEvents(stdout),
        result = events.findLast((event) => event.type === "result"),
        calls = events
            .filter((event) => event.type === "assistant")
            .flatMap(({ message }) => message.content.filter((part) => part.type === "tool_use"));
    const notes = notesOf(events),
        { passed, output } = await testsPass(task, run);
    const name = `${task.project}-${task.commit.slice(0, 8)}-${setup}`,
        logs = join(CACHE, "live", "sessions");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, `${name}.jsonl`), stdout);
    const diff = await inSandbox(run, layers, ["sh", "-c", 'git add -AN; git diff "$(cat .git/start)"'], options);
    writeFileSync(join(logs, `${name}.txt`), `${diff.stdout}\n${output}\n${stderr}`);
    endRun(run);
    const tokens = tokensOf(events, result),
        own = Object.keys(result?.modelUsage ?? {}).filter((id) => !/haiku/.test(id));
    const row = {
        project: task.project,
        commit: task.commit,
        setup,
        // Stopped by the time limit is a result. Anything else without an answer is a technical error.
        technical: !timedOut && (!result || result.is_error || own.length !== 1 || own[0] !== model),
        passed,
        timedOut,
        usd: result?.total_cost_usd ?? priceOf(tokens),
        tokens,
        turns: result?.num_turns ?? null,
        seconds: Math.round((result?.duration_ms ?? MINUTES * 60_000) / 1000),
        calls: calls.length,
        toolUses: calls.filter(SETUPS[setup].isUse).length,
        notes: notes.length,
        noteBytes: notes.reduce((sum, note) => sum + Buffer.byteLength(note), 0),
        setupSeconds: Math.round(setupSeconds * 10) / 10,
        outside: calls
            .filter(({ name, input }) => name === "Bash" && OUTSIDE.test(input.command))
            .map(({ input }) => input.command),
    };
    const limits = events.flatMap((event) => event.rate_limit_info?.utilization ?? []);
    return { row, planUsed: Math.max(0, ...limits) };
}
