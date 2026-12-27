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
const OUTSIDE =
    /https?:\/\/|\b(?:curl|wget|gh)\s|git (?:clone|fetch|pull)|(?:npm|pnpm|yarn) (?:pack|view|i|install|add)\b|pip3? (?:download|install)|\buv (?:pip|add|sync)|go (?:get|mod download)|cargo (?:install|add|update)/;
/** List prices per million tokens, for sessions that end without a total. */
const PRICE = { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 };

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

/** Tokens by kind, from the messages themselves. Several events can repeat one message. */
function tokensOf(events) {
    const usages = new Map(
        events.filter((event) => event.type === "assistant").map(({ message }) => [message.id, message.usage]),
    );
    const total = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
    for (const usage of usages.values()) {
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

function readEvents(stdout) {
    return stdout.split("\n").flatMap((line) => {
        try {
            return line.startsWith("{") ? [JSON.parse(line)] : [];
        } catch {
            return []; // The last line of a session that was stopped.
        }
    });
}

export async function solve({ task, setup, model, effort }) {
    const run = newRun(),
        { layers, options } = sandboxFor(task);
    const { seconds: setupSeconds } = await setUp(run, task, setup);
    const claude = [
        ...["claude", "-p", `${INSTRUCTIONS}\n\n${task.request}`, "--model", model, "--effort", effort],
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
    const { passed, output } = await testsPass(task, run);
    const name = `${task.project}-${task.commit.slice(0, 8)}-${setup}`,
        logs = join(CACHE, "live", "sessions");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, `${name}.jsonl`), stdout);
    const diff = await inSandbox(run, layers, ["sh", "-c", 'git add -AN; git diff "$(cat .git/start)"'], options);
    writeFileSync(join(logs, `${name}.txt`), `${diff.stdout}\n${output}\n${stderr}`);
    endRun(run);
    const tokens = tokensOf(events),
        own = Object.keys(result?.modelUsage ?? {}).filter((id) => !/haiku/.test(id));
    return {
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
        setupSeconds: Math.round(setupSeconds * 10) / 10,
        outside: calls
            .filter(({ name, input }) => name === "Bash" && OUTSIDE.test(input.command))
            .map(({ input }) => input.command),
    };
}
