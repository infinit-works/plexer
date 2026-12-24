#!/usr/bin/env node
/**
 * Replays your own Claude Code sessions through the current Claude hooks and reports whether the context they
 * add points at files Claude went on to open. Costs nothing and never calls a model.
 *
 * `--extract` freezes the prompts and tool calls of sessions in indexed repositories into a private dataset.
 * Later runs replay that dataset, so two checkouts can be compared on identical input with `--src`.
 * The dataset holds your prompts and commands: keep it outside any repository. Reports print totals only.
 *
 * Opening a file is a lower bound on usefulness, because context can also answer a prompt outright.
 *
 * Usage:
 *   node bench/replay-claude.js --extract [--projects ~/.claude/projects] [--exclude <session,session>]
 *   node bench/replay-claude.js [--split tune|holdout|all] [--src <plexer checkout>] [--jobs 4] [--json]
 *   Both take [--data ~/.local/share/plexer-bench/claude-replay.json].
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const SELF = fileURLToPath(import.meta.url);
const option = (name, fallback = null) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback);
const has = (name) => process.argv.includes(name);
const DATA = resolve(option("--data", join(homedir(), ".local/share/plexer-bench/claude-replay.json")));
const SOURCE_FILE_RE = /(?<![\w.@+/-])\/?(?:[\w.@+-]{1,120}\/)*[\w.@+-]{1,120}\.(?:luau?|rs|[cm]?[jt]sx?|py|go|java|kt|swift|rb|php|cs|c|h|cc|cpp|hpp|css|scss|html|vue|svelte|sh|sql|md|toml|ya?ml|json)\b/g;
const CODE_TERM_RE = /`[^`]+`|[\w-]+\.\w{1,5}\b|[a-z][A-Z]|\w_\w/;
/** Commands Claude Code handles itself. They never reach a prompt hook. */
const BUILT_IN_COMMAND_RE = /^\/?(?:add-dir|agents|clear|compact|config|context|cost|doctor|effort|exit|export|fast|help|hooks|ide|login|logout|mcp|memory|model|permissions|plugin|plugins|privacy-settings|quit|reload-plugins|remote-control|rename|resume|rewind|stats|status|statusline|tasks|terminal-setup|theme|usage|vim)(?:\s|$)/;
/** Calls after a search or edit in which opening a suggested file counts as following the suggestion. */
const FOLLOW_CALLS = 15;

const filesIn = (text) => [...new Set(String(text ?? "").match(SOURCE_FILE_RE) ?? [])];
const inputText = (input) => String(input?.command ?? input?.file_path ?? [input?.path, input?.glob].filter(Boolean).join(" "));
/** The last two path segments identify a file whether the command used an absolute, repository, or `cd` path. */
const tail = (path) => path.split("/").slice(-2).join("/");
const roots = new Map();
const rootOf = (dir) => {
    if (!roots.has(dir)) roots.set(dir, findRoot(dir));
    return roots.get(dir);
};
const findRoot = (dir) => {
    const main = dir.replace(/\/\.claude\/worktrees\/[^/]+.*$/, "");
    for (let d = main; d !== dirname(d) && d !== homedir(); d = dirname(d)) if (existsSync(join(d, "plexer", "INDEX.md"))) return d;
    return null;
};

function promptText(message) {
    const content = message?.content;
    const text = typeof content === "string" ? content
        : Array.isArray(content) ? content.filter((b) => b?.type === "text").map((b) => b.text).join("\n") : "";
    // The transcript stores `/name args` as tags. The hook receives what was typed.
    const slash = /<command-name>\s*(\/?[^<]+?)\s*<\/command-name>/.exec(text);
    const args = slash && /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1];
    return (slash ? `${slash[1]} ${args ?? ""}` : text).trim();
}

function readSession(file, seen) {
    const session = { id: basename(file, ".jsonl"), root: null, events: [] };
    const calls = new Map();
    for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row.isSidechain || (row.uuid && seen.has(row.uuid))) continue;
        if (row.uuid) seen.add(row.uuid);
        if (row.type === "system" && row.subtype === "compact_boundary") session.events.push({ kind: "compact" });
        if (!row.cwd) continue;
        const root = rootOf(row.cwd);
        if (!root) continue;
        session.root ??= root;
        if (root !== session.root) continue;
        const cwd = existsSync(row.cwd) ? row.cwd : root;
        if (row.type === "attachment" && row.attachment?.type === "hook_additional_context" && row.attachment.hookEvent === "UserPromptSubmit") {
            const prompt = session.events.findLast((e) => e.kind === "prompt");
            if (prompt && String(row.attachment.content).includes("[plexer")) prompt.hadContext = true;
        } else if (row.type === "user" && !row.isMeta && !row.isCompactSummary) {
            for (const block of Array.isArray(row.message?.content) ? row.message.content : []) {
                const call = block?.type === "tool_result" && calls.get(block.tool_use_id);
                if (!call) continue;
                call.failed = block.is_error === true;
                call.shown = filesIn(JSON.stringify(block.content ?? "").slice(0, 60_000)).map(tail);
            }
            const text = promptText(row.message);
            if (text && !BUILT_IN_COMMAND_RE.test(text) && !/^(?:This session is being continued|\[Request interrupted|<local-command|<bash-)/.test(text)) session.events.push({ kind: "prompt", text, cwd });
        } else if (row.type === "assistant") {
            for (const block of Array.isArray(row.message?.content) ? row.message.content : []) {
                if (block?.type !== "tool_use") continue;
                const event = { kind: "tool", name: block.name, input: block.input, cwd, files: filesIn(inputText(block.input)).map(tail) };
                calls.set(block.id, event);
                session.events.push(event);
            }
        }
    }
    return session;
}

function extract() {
    const projects = resolve(option("--projects", join(homedir(), ".claude/projects")));
    const excluded = new Set((option("--exclude") ?? "").split(",").filter(Boolean));
    const seen = new Set(), sessions = [];
    for (const dir of readdirSync(projects).sort()) {
        // Benchmark arms run in temporary directories and are not real use.
        if (/-tmp-|plexer-bench/.test(dir)) continue;
        for (const file of readdirSync(join(projects, dir)).filter((f) => f.endsWith(".jsonl")).sort()) {
            if ([...excluded].some((id) => file.startsWith(id))) continue;
            const session = readSession(join(projects, dir, file), seen);
            if (session.root && session.events.some((e) => e.kind === "prompt")) sessions.push(session);
        }
    }
    const counts = new Map();
    for (const s of sessions) counts.set(s.root, (counts.get(s.root) ?? 0) + s.events.filter((e) => e.kind === "prompt").length);
    // Alternate by size, so both splits hold large and small repositories and neither shares one.
    const holdout = new Set([...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).filter((_, i) => i % 2).map(([root]) => root));
    for (const s of sessions) s.split = holdout.has(s.root) ? "holdout" : "tune";
    mkdirSync(dirname(DATA), { recursive: true });
    writeFileSync(DATA, JSON.stringify({ sessions }), { mode: 0o600 });
    console.log(`${sessions.length} sessions, ${[...counts.values()].reduce((a, b) => a + b, 0)} prompts, ${counts.size} repositories (${holdout.size} holdout) -> ${DATA}`);
}

function promptType(text) {
    if (text.startsWith("<")) return "app message";
    if (text.startsWith("/")) return "slash command";
    const words = text.split(/\s+/).length;
    return CODE_TERM_RE.test(text) ? "names code" : words <= 8 ? "up to 8 words" : words <= 25 ? "9-25 words" : "over 25 words";
}

const contextOf = (payload) => {
    try { return JSON.parse(payload)?.hookSpecificOutput?.additionalContext ?? ""; } catch { return ""; }
};

/** Scores context against the calls that followed. Files Claude had already opened do not count either way. */
function score(context, following, before) {
    const suggested = [...new Set(filesIn(context).map(tail))].filter((f) => !before.has(f));
    const opened = new Set(following.flatMap((e) => e.files));
    const links = [...context.matchAll(/([\w.@+/-]+\.\w+)(?::L\d+(?:-L?\d+)?)? \((\w+)\)/g)].map((m) => ({ kind: m[2], file: tail(m[1]) })).filter((l) => !before.has(l.file));
    return {
        bytes: Buffer.byteLength(context), suggested: suggested.length, opened: suggested.filter((f) => opened.has(f)).length,
        links: links.map((l) => [l.kind, opened.has(l.file)]),
    };
}

async function replayRepo(root, sessions, src) {
    process.env.PLEXER_NO_REFRESH = "1";
    process.env.PLEXER_NO_DAEMON = "1";
    process.env.PLEXER_TELEMETRY = "0";
    const load = (path) => import(pathToFileURL(join(src, path)).href);
    const { handlePreCompactHook, handleSessionStartHook, handleTurn0Hook } = await load("src/hooks/engine/turn0.js");
    const { handleHostPostTool, handleHostPreTool } = await load("src/hooks/adapters/claude.js");
    const { buildPostEditGuardAdvisory } = await load("src/hooks/engine/post-tool.js");
    const { loadGraphCached } = await load("src/context/graph-store.js");
    const rows = [];
    const sessionStore = new Map();
    // Indexes stay as they are. Treating them as current keeps a replay from writing to any repository.
    const opts = {
        captureStdout: true, sessionStore, envFlags: {}, awaitWarmLsp: false, scheduleRefresh() {}, onFileEdited() {},
        getGraph: (dir) => loadGraphCached(join(dir, "plexer")), probeDrift: () => ({ changed: [], added: [], removed: [] }),
    };
    for (const session of sessions) {
        const { events } = session, before = new Set();
        const base = { session_id: session.id };
        for (const [i, event] of events.entries()) {
            const input = { ...base, cwd: event.cwd ?? root };
            if (event.kind === "compact") {
                await handlePreCompactHook(input, opts);
                await handleSessionStartHook({ ...input, source: "compact" }, opts);
                before.clear();
            } else if (event.kind === "prompt") {
                const end = events.findIndex((e, j) => j > i && e.kind !== "tool");
                const following = events.slice(i + 1, end < 0 ? undefined : end);
                const context = contextOf(await handleTurn0Hook("claude", { ...input, prompt: event.text }, opts));
                rows.push({
                    hook: "prompt", session: session.id, index: i, type: promptType(event.text), hadContext: Boolean(event.hadContext),
                    afterCompact: events[i - 1]?.kind === "compact", readFiles: following.some((e) => e.files.length > 0), ...score(context, following, before),
                });
            } else {
                const following = events.slice(i + 1, i + 1 + FOLLOW_CALLS).filter((e) => e.kind === "tool");
                const call = { ...input, tool_name: event.name, tool_input: event.input };
                const seen = new Set([...before, ...event.files, ...(event.shown ?? [])]);
                const isEdit = /^(?:Edit|Write|MultiEdit)$/.test(event.name);
                if (/^(?:Bash|Grep|Read)$/.test(event.name)) {
                    const context = contextOf(handleHostPreTool("claude", call, opts));
                    if (context) rows.push({ hook: "search", nextIsPlexer: /\bplexer \w/.test(inputText(following[0]?.input)), ...score(context, following, seen) });
                }
                if (!event.failed && (event.name === "Bash" || isEdit)) {
                    let context;
                    if (isEdit) {
                        // The full hook marks the repository dirty on disk, so build only its message.
                        const file = resolve(input.cwd, String(event.input?.file_path ?? ""));
                        const state = sessionStore.get(session.id);
                        context = state && file.startsWith(`${root}/`) && existsSync(file)
                            ? buildPostEditGuardAdvisory(root, file, file.slice(root.length + 1), state, event.input, { ...opts, touchedOnly: true, maxBytes: 620 }).advisory : "";
                    } else context = contextOf(await handleHostPostTool("claude", { ...call, tool_response: { exit_code: 0 } }, opts));
                    if (context) rows.push({ hook: "edit", ...score(context, following, seen) });
                }
                for (const f of [...event.files, ...(event.shown ?? [])]) before.add(f);
            }
        }
    }
    return rows;
}

const pct = (part, whole) => (whole ? `${Math.round((100 * part) / whole)}%` : "-");
function summarize(rows) {
    const shown = rows.filter((r) => r.bytes > 0), sum = (key) => shown.reduce((n, r) => n + r[key], 0);
    return { events: rows.length, withContext: shown.length, bytes: sum("bytes"), suggested: sum("suggested"), opened: sum("opened"), anyOpened: shown.filter((r) => r.opened > 0).length };
}

function report(rows) {
    const prompts = rows.filter((r) => r.hook === "prompt");
    const groups = [
        ["prompts, Claude opened files", prompts.filter((r) => r.readFiles)],
        ["prompts, Claude opened none", prompts.filter((r) => !r.readFiles)],
        ["prompts, no plexer context then", prompts.filter((r) => !r.hadContext && r.readFiles)],
        ["prompts, first after compaction", prompts.filter((r) => r.afterCompact)],
        ...["app message", "slash command", "names code", "up to 8 words", "9-25 words", "over 25 words"].map((t) => [`  ${t}`, prompts.filter((r) => r.type === t)]),
        ["search hints", rows.filter((r) => r.hook === "search")],
        ["edit notes", rows.filter((r) => r.hook === "edit")],
    ].map(([label, group]) => ({ label, ...summarize(group) }));
    if (has("--json")) { console.log(JSON.stringify({ groups, rows })); return; }
    console.log("group                             events  context  bytes     files  opened       any opened");
    for (const g of groups) {
        console.log(`${g.label.padEnd(33)} ${String(g.events).padStart(6)}  ${String(g.withContext).padStart(7)}  ${String(g.bytes).padStart(8)}  ${String(g.suggested).padStart(5)}  ${`${g.opened} (${pct(g.opened, g.suggested)})`.padStart(11)}  ${`${g.anyOpened} (${pct(g.anyOpened, g.withContext)})`.padStart(10)}`);
    }
    const hints = rows.filter((r) => r.hook === "search" && r.bytes);
    console.log(`plexer was the next call after ${hints.filter((r) => r.nextIsPlexer).length} of ${hints.length} search hints`);
}

async function main() {
    if (has("--extract")) { extract(); return; }
    if (!existsSync(DATA)) throw new Error(`no dataset at ${DATA}; run with --extract first`);
    const src = resolve(option("--src", join(dirname(SELF), "..")));
    const split = option("--split", "tune");
    const sessions = JSON.parse(readFileSync(DATA, "utf8")).sessions.filter((s) => (split === "all" || s.split === split) && existsSync(s.root));
    const only = option("--root");
    if (only) { process.stdout.write(JSON.stringify(await replayRepo(only, sessions.filter((s) => s.root === only), src))); return; }
    const pending = [...new Set(sessions.map((s) => s.root))];
    const run = promisify(execFile), rows = [];
    await Promise.all(Array.from({ length: Math.max(1, Number(option("--jobs", "4"))) }, async () => {
        for (let root = pending.shift(); root; root = pending.shift()) {
            const args = [SELF, "--root", root, "--split", split, "--src", src, "--data", DATA];
            const { stdout } = await run(process.execPath, args, { maxBuffer: 1 << 28 });
            rows.push(...JSON.parse(stdout.slice(stdout.lastIndexOf("\n[") + 1)));
        }
    }));
    report(rows);
}

await main();
