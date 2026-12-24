#!/usr/bin/env node
/**
 * Four-arm Claude Code micro benchmark: no tool, old plexer, new plexer, CodeGraph.
 *
 * Unlike `run-ab.js`, each tool is wired the way its installer wires it. Skills load through `--plugin-dir`, so
 * the description has to trigger on its own, and each arm's PATH holds only its own tool.
 *
 * Setup in --work: `plexer-old/` (a worktree of the baseline commit), `codegraph-install/` (npm prefix), `cginst/`
 * (a repository after CodeGraph's own project install), `bases/<repo>` (CodeGraph index), and `bases-old/<repo>` and
 * `bases-new/<repo>` (index built by that arm's plexer).
 *
 * Usage: node bench/v3/micro-claude.js --work <dir> --out <file.jsonl> --live --max-usd 25
 *        [--trials 2] [--arms cold,old,new,codegraph] [--tasks F1,O1] [--model claude-opus-5-6] [--effort high]
 *        node bench/v3/micro-claude.js --out <file.jsonl> --report
 */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { attachProcessTimeout, buildPlexerClaudeSettingsJson, shutdownBenchDaemon } from "../agy-bench-helper.js";
import { computeApiCostUsd } from "../cost-model.js";
import { createSpendQueue, liveBudget } from "../live-budget.js";
import { copyRepoExact, PLEXER_ROOT, V3_BASE_DIR } from "./ensure-base.js";
import { FLOW_TASKS, gradeFlowAnswer, verifyFlowHoldoutLockFile } from "./flow-tasks.js";
import { BASE_BENCH_PROMPT } from "./run-ab.js";
import { gradeTextRubric, V3_TASKS, verifyHoldoutLockFile } from "./tasks.js";

const ARMS = ["cold", "old", "new", "codegraph"];
const EXISTING_TASK_IDS = ["P2", "O6", "O1", "NC2"];
const TASKS = [...FLOW_TASKS, ...EXISTING_TASK_IDS.map((id) => V3_TASKS.find((t) => t.id === id))];
const TURN_TIMEOUT_MS = 420_000;
const LOCAL_TOOLS = "Bash,Read,Edit,Write,Skill,ToolSearch";

const option = (name, fallback = null) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback);
const list = (name, fallback) => option(name)?.split(",") ?? fallback;

function writeExecutable(path, body) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    chmodSync(path, 0o755);
}

/** Per-arm PATH entry, settings, plugin, and instructions, matching each tool's own installer. */
function prepareArm(arm, work) {
    const home = join(work, "arms", arm);
    rmSync(home, { recursive: true, force: true });
    mkdirSync(join(home, "bin"), { recursive: true });
    const args = [];
    let instructions = "";
    if (arm === "old" || arm === "new") {
        const pkg = arm === "old" ? join(work, "plexer-old") : PLEXER_ROOT;
        writeExecutable(join(home, "bin", "plexer"), `#!/bin/sh\nexec ${process.execPath} ${JSON.stringify(join(pkg, "bin", "plexer.js"))} "$@"\n`);
        const plugin = join(home, "plugin");
        mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
        writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "plexer", version: "4.0.0", description: "Plexer" }));
        cpSync(join(pkg, "SKILL.md"), join(plugin, "skills", "plexer", "SKILL.md"), { recursive: true });
        const settings = join(home, "settings.json");
        writeFileSync(settings, buildPlexerClaudeSettingsJson(join(pkg, "bin", "plexer-hook-client.cjs")));
        args.push("--plugin-dir", plugin, "--settings", settings);
    } else if (arm === "codegraph") {
        const cli = join(work, "codegraph-install", "node_modules", ".bin", "codegraph");
        writeExecutable(join(home, "bin", "codegraph"), `#!/bin/sh\nexec ${JSON.stringify(cli)} "$@"\n`);
        const command = join(home, "bin", "codegraph");
        writeFileSync(join(home, "mcp.json"), JSON.stringify({ mcpServers: { codegraph: { type: "stdio", command, args: ["serve", "--mcp"], alwaysLoad: true } } }));
        writeFileSync(join(home, "settings.json"), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `${command} prompt-hook` }] }] } }));
        instructions = readFileSync(join(work, "cginst", ".claude", "CLAUDE.md"), "utf8");
        args.push("--mcp-config", join(home, "mcp.json"), "--settings", join(home, "settings.json"));
    }
    return { args, bin: join(home, "bin"), instructions };
}

function materialize(task, arm, work, dir) {
    // An index built by another plexer version is rebuilt on first use, which outlasts the prompt hook's time limit.
    const base = arm === "cold" ? join(V3_BASE_DIR, "clean", task.repo) : join(work, arm === "codegraph" ? "bases" : `bases-${arm}`, task.repo);
    copyRepoExact(base, dir);
    if (arm === "codegraph") execFileSync("git", ["checkout", "-q", "--", "."], { cwd: dir, stdio: "ignore" });
}

function grade(task, answer, dir, env) {
    if (task.kind === "flow") return gradeFlowAnswer(task, answer);
    if (!task.heldOutTest) {
        const rubric = gradeTextRubric(task, answer);
        return { passed: rubric.passed, score: rubric.matchedGroups / rubric.totalGroups, missed: rubric.missedGroups.map((g) => g[0]), fileHits: rubric.fileHits };
    }
    const testPath = join(dir, task.heldOutTest.relPath);
    mkdirSync(dirname(testPath), { recursive: true });
    writeFileSync(testPath, task.heldOutTest.content);
    try {
        execFileSync(task.heldOutTest.cmd[0], task.heldOutTest.cmd.slice(1), { cwd: dir, env, timeout: 45_000, stdio: "pipe" });
        return { passed: true, score: 1 };
    } catch (err) {
        return { passed: false, score: 0, detail: String(err.stderr || err.message).slice(-400) };
    }
}

function readStream(stdout, arm) {
    const events = stdout.split("\n").filter((l) => l.startsWith("{")).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
    const init = events.find((e) => e.type === "system" && e.subtype === "init") ?? {};
    const result = events.findLast((e) => e.type === "result") ?? {};
    const messages = events.filter((e) => e.type === "assistant").map((e) => e.message);
    const calls = [...new Map(messages.flatMap((m) => m.content.filter((c) => c.type === "tool_use")).map((c) => [c.id, c])).values()];
    const last = messages.at(-1)?.usage ?? {};
    const ownTool = arm === "codegraph" ? /\bcodegraph\s+\w/ : /\bplexer\s+\w/;
    const usesTool = (c) => c.name.startsWith("mcp__codegraph") || (c.name === "Bash" && ownTool.test(c.input?.command ?? ""));
    const usage = result.usage ?? {};
    return {
        init: { model: init.model, tools: init.tools, skills: init.skills, plugins: init.plugins?.map((p) => p.name), mcp: init.mcp_servers?.map((s) => `${s.name}:${s.status}`) },
        answer: result.result ?? "", isError: Boolean(result.is_error) || !result.type, usd: result.total_cost_usd ?? 0, turns: result.num_turns, wallMs: result.duration_ms,
        inputTokens: (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0), outputTokens: usage.output_tokens ?? 0,
        listUsd: computeApiCostUsd({
            uncachedInputTokens: usage.input_tokens ?? 0, cacheReadTokens: usage.cache_read_input_tokens ?? 0,
            cacheWriteTokens: usage.cache_creation_input_tokens ?? 0, cacheWrite1hTokens: usage.cache_creation?.ephemeral_1h_input_tokens ?? 0, totalModelOutputTokens: usage.output_tokens ?? 0,
        }, init.model).totalUsd,
        finalContext: (last.input_tokens ?? 0) + (last.cache_read_input_tokens ?? 0) + (last.cache_creation_input_tokens ?? 0),
        promptHookBytes: sum(events.filter((e) => e.subtype === "hook_response" && e.hook_event === "UserPromptSubmit"), (e) => Buffer.byteLength(e.stdout ?? "")),
        toolCalls: calls.length, ownToolCalls: calls.filter(usesTool).length, skillLoaded: calls.some((c) => c.name === "Skill"),
        callLog: calls.map((c) => `${c.name}: ${String(c.input?.command ?? c.input?.query ?? c.input?.file_path ?? c.input?.skill ?? "").replace(/\s+/g, " ").slice(0, 220)}`),
    };
}

async function runOnce({ task, arm, trial, setup, work, model, effort }) {
    const id = randomBytes(5).toString("hex");
    // The model sees this path, so it must not name the tool or the arm.
    const dir = join("/var/tmp", `repo-${id}`);
    const sock = join(work, `d-${id}.sock`);
    materialize(task, arm, work, dir);
    const usesPlexer = arm === "old" || arm === "new";
    const env = {
        HOME: process.env.HOME, USER: process.env.USER, LANG: process.env.LANG, TERM: "dumb", SHELL: "/bin/bash", TMPDIR: "/var/tmp",
        PATH: `${setup.bin}:/usr/local/bin:/usr/bin:/bin`, PYTHONDONTWRITEBYTECODE: "1",
        PLEXER_DAEMON_SOCK: sock, CODEGRAPH_TELEMETRY: "0", DO_NOT_TRACK: "1",
        ...(usesPlexer ? { PLEXER_DISABLE_HOOKS: "0" } : { PLEXER_DISABLED: "1" }),
    };
    const args = [
        "-p", task.prompt, "--model", model, "--effort", effort, "--output-format", "stream-json", "--verbose",
        "--include-hook-events", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence",
        "--permission-mode", "acceptEdits", "--tools", LOCAL_TOOLS, "--allowedTools", "Bash,Read,Edit,Write,Skill,ToolSearch,mcp__codegraph",
        "--append-system-prompt", `<!-- run ${id} -->\n${BASE_BENCH_PROMPT}\n${setup.instructions}`, ...setup.args,
    ];
    try {
        const stdout = await new Promise((done) => {
            const child = spawn(process.env.CLAUDE_BIN ?? "claude", args, { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
            let out = "", err = "";
            const clear = attachProcessTimeout(child, { timeoutMs: TURN_TIMEOUT_MS, label: `${task.id}/${arm}`, onTimeout: () => {} });
            child.stdout.on("data", (c) => { out += c; });
            child.stderr.on("data", (c) => { err += c; });
            child.on("error", (e) => { clear(); done(`${out}\n${e.message}`); });
            child.on("close", () => { clear(); if (err.trim()) process.stderr.write(`${err.slice(-400)}\n`); done(out); });
        });
        writeFileSync(join(work, "logs", `${task.id}-${arm}-${trial}-${id}.jsonl`), stdout);
        const run = readStream(stdout, arm);
        return { task: task.id, kind: task.kind, repo: task.repo, arm, trial, ...run, grade: grade(task, run.answer, dir, env) };
    } finally {
        await shutdownBenchDaemon(sock);
        rmSync(dir, { recursive: true, force: true });
    }
}

const sum = (rows, pick) => rows.reduce((total, r) => total + pick(r), 0);

function report(rows) {
    const arms = ARMS.filter((arm) => rows.some((r) => r.arm === arm));
    const line = (label, subset) => {
        console.log(`\n${label}`);
        const baseline = subset.filter((r) => r.arm === "cold");
        for (const arm of arms) {
            const own = subset.filter((r) => r.arm === arm);
            if (!own.length) continue;
            const versus = (pick) => (baseline.length === own.length ? `${((sum(own, pick) / sum(baseline, pick) - 1) * 100).toFixed(0).padStart(4)}%` : "    ");
            console.log(`  ${arm.padEnd(10)} pass ${own.filter((r) => r.grade.passed).length}/${own.length}  score ${(sum(own, (r) => r.grade.score) / own.length * 100).toFixed(1).padStart(5)}%  $${sum(own, (r) => r.usd).toFixed(2)} ${versus((r) => r.usd)}  input ${(sum(own, (r) => r.inputTokens) / 1000).toFixed(0).padStart(5)}k ${versus((r) => r.inputTokens)}  calls ${String(sum(own, (r) => r.toolCalls)).padStart(3)} ${versus((r) => r.toolCalls)}  time ${(sum(own, (r) => r.wallMs) / 1000).toFixed(0).padStart(4)}s ${versus((r) => r.wallMs)}  end context ${(sum(own, (r) => r.finalContext) / own.length / 1000).toFixed(1)}k  used tool ${own.filter((r) => r.ownToolCalls > 0).length}/${own.length}  skill ${own.filter((r) => r.skillLoaded).length}`);
        }
    };
    line("All tasks", rows);
    for (const [label, kinds] of [["Flow questions", ["flow"]], ["Blast radius", ["blast"]], ["Code edit", ["O1"]], ["Negative control", ["NC2"]]]) line(label, rows.filter((r) => kinds.includes(r.kind) || kinds.includes(r.task)));
    console.log("\nPer task: mean score, mean USD");
    for (const id of new Set(rows.map((r) => r.task))) {
        console.log(`  ${id.padEnd(4)} ${arms.map((arm) => { const own = rows.filter((r) => r.task === id && r.arm === arm); return own.length ? `${arm} ${(sum(own, (r) => r.grade.score) / own.length * 100).toFixed(0)}% $${(sum(own, (r) => r.usd) / own.length).toFixed(3)}` : `${arm} -`; }).join("  |  ")}`);
    }
}

async function main() {
    const out = resolve(option("--out", "micro-claude.jsonl"));
    const previous = existsSync(out) ? readFileSync(out, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    if (process.argv.includes("--report")) return report(previous);
    for (const lock of [verifyFlowHoldoutLockFile(), verifyHoldoutLockFile()]) if (!lock.ok) throw new Error(lock.error);
    const maxUsd = liveBudget(process.argv);
    const work = resolve(option("--work"));
    const arms = list("--arms", ARMS), taskIds = list("--tasks", TASKS.map((t) => t.id)), trials = Number(option("--trials", "2"));
    const model = option("--model", "claude-opus-5-6"), effort = option("--effort", "high");
    mkdirSync(join(work, "logs"), { recursive: true });
    const setups = Object.fromEntries(arms.map((arm) => [arm, prepareArm(arm, work)]));
    const done = new Set(previous.map((r) => `${r.task}/${r.arm}/${r.trial}`));
    const budget = createSpendQueue(maxUsd);
    let slot = 0;
    for (let trial = 1; trial <= trials; trial++) {
        for (const task of TASKS.filter((t) => taskIds.includes(t.id))) {
            const shift = slot++ % arms.length;
            for (const arm of [...arms.slice(shift), ...arms.slice(0, shift)]) {
                if (done.has(`${task.id}/${arm}/${trial}`)) continue;
                const row = await budget.run(async () => {
                    const run = await runOnce({ task, arm, trial, setup: setups[arm], work, model, effort });
                    return { ...run, apiCostUsd: run.usd, incomplete: run.isError };
                });
                if (!row) { console.log(`Stopped at $${budget.spent.toFixed(2)} of $${maxUsd}.`); return; }
                if (row.isError) throw new Error(`${task.id}/${arm} failed: ${row.answer.slice(0, 300)}`);
                appendFileSync(out, `${JSON.stringify(row)}\n`);
                console.log(`${task.id}/${arm}/t${trial} score ${(row.grade.score * 100).toFixed(0)}% $${row.usd.toFixed(3)} calls ${row.toolCalls} own ${row.ownToolCalls} ${(row.wallMs / 1000).toFixed(0)}s  total $${budget.spent.toFixed(2)}`);
            }
        }
    }
}

await main();
