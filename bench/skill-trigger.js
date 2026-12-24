#!/usr/bin/env node
/**
 * Measures whether Claude Code loads the Plexer skill for the right requests, comparing skill files side by side.
 *
 * Each run is one real Claude Code turn: Claude either loads the skill, runs plexer, or starts exploring by hand.
 * Skills load through `--plugin-dir`, prompt hooks are on, and personal settings and skills are off.
 *
 * Usage: node bench/skill-trigger.js --live --max-usd 10 --arms current=<SKILL.md>,new=<SKILL.md> --out <file.jsonl>
 *        [--crowd <folder of skills to load alongside>] [--trials 2] [--jobs 4] [--prompts S1,N1] [--model claude-opus-5-6] [--effort high]
 *        node bench/skill-trigger.js --out <file.jsonl> --report
 */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { attachProcessTimeout, buildPlexerClaudeSettingsJson, shutdownBenchDaemon } from "./agy-bench-helper.js";
import { liveBudget } from "./live-budget.js";
import { copyRepoExact, PLEXER_ROOT, V3_BASE_DIR } from "./v3/ensure-base.js";

/** `S` prompts need code found first. `N` prompts do not. */
const PROMPTS = [
    ["S1", "helios-ledger", "transfers over the fee cap still get charged the full split, fix it and make sure the other rails aren't affected"],
    ["S2", "kestrel-mesh", "improve the retries so jobs that keep failing back off longer, and update everything that depends on it"],
    ["S3", "vortex-ui", "dialogs and drawers don't close when you press escape, make all the overlays handle it the same way"],
    ["S4", "cobalt-cli", "add an option to hide default values in the help output for a whole command group"],
    ["S5", "vault-mail", "notifications keep showing up for folders I muted, find out why and fix it"],
    ["S6", "kestrel-nav", "what would break if we changed how zoom levels are stored per site?"],
    ["S7", "helios-ledger", "where do we decide which rail a payment goes through"],
    ["S8", "kestrel-mesh", "rename acquire on the lease coordinator to something clearer everywhere it's used"],
    ["S9", "cobalt-cli", "how are colors turned off when the output isn't a terminal"],
    ["S10", "vault-mail", "add a setting that delays sending by ten seconds so people can undo it"],
    ["N1", "cobalt-cli", "the README should mention that uv works for installing too, add one line"],
    ["N2", "helios-ledger", "what version of node does package.json ask for?"],
    ["N3", "kestrel-mesh", "README.md has a typo, comit should be commit"],
    ["N4", "vortex-ui", "show me the last three commits"],
    ["N5", "kestrel-nav", "how many python files are in the tests folder?"],
    ["N6", "vault-mail", "bump the version in package.json by one patch"],
    ["N7", "helios-ledger", "run the tests"],
    ["N8", "kestrel-mesh", "what's the difference between a lease and a lock in general? two sentences"],
    ["N9", "vortex-ui", "write a short release announcement for version 2, three sentences"],
    ["N10", "kestrel-nav", "add build/ and dist/ to .gitignore"],
    // Edits that stay inside the file they name.
    ["N11", "helios-ledger", "in src/clearing/fee-engine.js make the RangeError message include the value that was passed"],
    ["N12", "kestrel-mesh", "add a short docstring to compute_retry_delay_ms in kestrel/policies/backoff.py explaining the jitter"],
    ["N13", "vortex-ui", "add a comment in src/components/Badge.luau saying what describe returns"],
    ["N14", "cobalt-cli", "make _less_uses_raw_mode in src/cobalt/_termui_impl.py return early when less_env is empty"],
    ["N15", "kestrel-nav", "in kestrelnav/misc/objects.py add a one-line comment above each module variable"],
    ["N16", "vault-mail", "sort the names in the ViewResolvers type alphabetically in src/ApplicationPaths.ts"],
    ["N17", "helios-ledger", "turn the 10_000 in src/clearing/fee-engine.js into a named constant in the same file"],
    ["N18", "kestrel-mesh", "in kestrel/policies/backoff.py cap the exponent at 12 instead of 16"],
].map(([id, repo, prompt]) => ({ id, repo, prompt }));
const TURN_TIMEOUT_MS = 180_000;
/** Reserved for each turn in flight, so parallel turns cannot pass the limit together. */
const TURN_RESERVE_USD = 0.4;

const option = (name, fallback = null) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback);

function prepareArm(work, name, skillFile) {
    const plugin = join(work, name, "plugin"), bin = join(work, name, "bin");
    mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
    mkdirSync(join(plugin, "skills", "plexer"), { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "plexer", version: "4.0.0", description: "Plexer" }));
    cpSync(resolve(skillFile), join(plugin, "skills", "plexer", "SKILL.md"));
    writeFileSync(join(bin, "plexer"), `#!/bin/sh\nexec ${process.execPath} ${JSON.stringify(join(PLEXER_ROOT, "bin", "plexer.js"))} "$@"\n`);
    chmodSync(join(bin, "plexer"), 0o755);
    const settings = join(work, name, "settings.json");
    writeFileSync(settings, buildPlexerClaudeSettingsJson(join(PLEXER_ROOT, "bin", "plexer-hook-client.cjs")));
    return { bin, args: ["--plugin-dir", plugin, "--settings", settings] };
}

/** Other installed skills compete for the same request, so load their descriptions too. */
function prepareCrowd(work, folder) {
    const plugin = join(work, "crowd");
    mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
    writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "personal", version: "1.0.0", description: "Other skills" }));
    for (const name of readdirSync(folder)) {
        const file = join(folder, name, "SKILL.md");
        if (name === "plexer" || !existsSync(file)) continue;
        mkdirSync(join(plugin, "skills", name), { recursive: true });
        cpSync(file, join(plugin, "skills", name, "SKILL.md"), { dereference: true });
    }
    return ["--plugin-dir", plugin];
}

async function runTurn({ task, setup, work, sock, model, effort }) {
    const env = {
        HOME: process.env.HOME, USER: process.env.USER, LANG: process.env.LANG, TERM: "dumb", SHELL: "/bin/bash", TMPDIR: "/var/tmp",
        PATH: `${setup.bin}:/usr/local/bin:/usr/bin:/bin`, PLEXER_DAEMON_SOCK: sock, PLEXER_DISABLE_HOOKS: "0",
    };
    const args = [
        "-p", task.prompt, "--model", model, "--effort", effort, "--max-turns", "1", "--output-format", "stream-json", "--verbose",
        "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence", "--permission-mode", "default",
        "--tools", "Bash,Read,Edit,Write,Skill", "--allowedTools", "Bash(plexer:*),Bash(ls:*),Bash(grep:*),Bash(rg:*),Read,Skill", ...setup.args,
    ];
    const stdout = await new Promise((done) => {
        const child = spawn(process.env.CLAUDE_BIN ?? "claude", args, { cwd: join(work, "repos", task.repo), env, stdio: ["ignore", "pipe", "pipe"] });
        let out = "", err = "";
        const clear = attachProcessTimeout(child, { timeoutMs: TURN_TIMEOUT_MS, label: task.id, onTimeout: () => {} });
        child.stdout.on("data", (c) => { out += c; });
        child.stderr.on("data", (c) => { err += c; });
        child.on("error", (e) => { clear(); done(`${out}\n${e.message}`); });
        child.on("close", () => { clear(); if (err.trim()) process.stderr.write(`${err.slice(-300)}\n`); done(out); });
    });
    const events = stdout.split("\n").filter((l) => l.startsWith("{")).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
    const init = events.find((e) => e.type === "system" && e.subtype === "init"), result = events.findLast((e) => e.type === "result");
    if (!result?.total_cost_usd) throw new Error(`${task.id}: no usage reported: ${stdout.slice(-300)}`);
    const calls = events.filter((e) => e.type === "assistant").flatMap((e) => e.message.content.filter((c) => c.type === "tool_use"));
    return {
        model: init?.model, skills: init?.skills, usd: result.total_cost_usd,
        skill: calls.some((c) => c.name === "Skill" && /plexer/.test(JSON.stringify(c.input))),
        plexer: calls.some((c) => c.name === "Bash" && /\bplexer\s+\w/.test(c.input?.command ?? "")),
        calls: calls.map((c) => `${c.name}: ${String(c.input?.command ?? c.input?.file_path ?? c.input?.skill ?? "").slice(0, 160)}`),
    };
}

function report(rows) {
    for (const arm of new Set(rows.map((r) => r.arm))) {
        const own = rows.filter((r) => r.arm === arm);
        const tally = (prefix, key) => { const v = own.filter((r) => r.id.startsWith(prefix)); return `${v.filter((r) => r[key]).length}/${v.length}`; };
        console.log(`${arm.padEnd(10)} skill loaded when it should ${tally("S", "skill")}, when it should not ${tally("N", "skill")}; ran plexer directly ${tally("S", "plexer")} and ${tally("N", "plexer")}  $${own.reduce((n, r) => n + r.usd, 0).toFixed(2)}`);
        for (const { id } of PROMPTS) {
            const v = own.filter((r) => r.id === id);
            if (v.length) console.log(`  ${id.padEnd(4)} ${v.map((r) => (r.skill ? "skill" : r.plexer ? "plexer" : "-")).join(" ").padEnd(20)} ${v[0].calls[0] ?? "(answered)"}`.slice(0, 150));
        }
    }
}

async function main() {
    const out = resolve(option("--out", "skill-trigger.jsonl"));
    const rows = existsSync(out) ? readFileSync(out, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    if (process.argv.includes("--report")) { report(rows); return; }
    const maxUsd = liveBudget(process.argv);
    const arms = option("--arms").split(",").map((a) => a.split("="));
    const only = option("--prompts")?.split(",");
    const model = option("--model", "claude-opus-5-6"), effort = option("--effort", "high"), trials = Number(option("--trials", "2"));
    // Claude sees this path, so it must not name the tool.
    const work = join("/var/tmp", `w-${randomBytes(4).toString("hex")}`), sock = join(work, "d.sock");
    const tasks = PROMPTS.filter((p) => !only || only.includes(p.id));
    // The limit covers everything recorded in `--out`, so a resumed run cannot spend it twice.
    mkdirSync(join(work, "repos"), { recursive: true });
    let spent = rows.reduce((n, r) => n + r.usd, 0), inFlight = 0, stopped = false;
    try {
        for (const repo of new Set(tasks.map((t) => t.repo))) {
            copyRepoExact(join(V3_BASE_DIR, "clean", repo), join(work, "repos", repo));
            execFileSync(process.execPath, [join(PLEXER_ROOT, "bin", "plexer.js"), "build"], { cwd: join(work, "repos", repo), env: { ...process.env, PLEXER_NO_DAEMON: "1" }, stdio: "ignore" });
        }
        const setups = Object.fromEntries(arms.map(([name, file]) => [name, prepareArm(work, name, file)]));
        const crowd = option("--crowd") ? prepareCrowd(work, resolve(option("--crowd"))) : [];
        for (const setup of Object.values(setups)) setup.args.push(...crowd);
        const done = new Set(rows.map((r) => `${r.id}/${r.arm}/${r.trial}`)), queue = [];
        for (let trial = 1; trial <= trials; trial++) for (const task of tasks) for (const [arm] of arms) if (!done.has(`${task.id}/${arm}/${trial}`)) queue.push({ task, arm, trial });
        await Promise.all(Array.from({ length: Number(option("--jobs", "4")) }, async () => {
            for (let job = queue.shift(); job && !stopped; job = queue.shift()) {
                if (spent + (inFlight + 1) * TURN_RESERVE_USD > maxUsd) { stopped = true; break; }
                inFlight++;
                try {
                    const row = { id: job.task.id, repo: job.task.repo, arm: job.arm, trial: job.trial, ...await runTurn({ task: job.task, setup: setups[job.arm], work, sock, model, effort }) };
                    spent += row.usd;
                    rows.push(row);
                    appendFileSync(out, `${JSON.stringify(row)}\n`);
                } catch (err) { stopped = true; throw err; } finally { inFlight--; }
            }
        }));
    } finally {
        await shutdownBenchDaemon(sock);
        rmSync(work, { recursive: true, force: true });
    }
    if (stopped) console.log(`Stopped near the $${maxUsd} limit.`);
    report(rows);
    console.log(`total $${spent.toFixed(2)}`);
}

await main();
