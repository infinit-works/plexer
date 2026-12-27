/**
 * Live suite: Claude Code solves real commits' tasks, judged by the project's own tests.
 *
 *   node bench/live.js --prepare               finds candidate tasks and checks them (no model calls)
 *   node bench/live.js --live --sessions 24    runs them; stops at that many sessions
 *   node bench/live.js --report
 *
 * A task is a commit whose changed tests fail on its parent and pass on the commit. The prompt is the commit message.
 * Claude gets the parent, never sees the tests, and has no web tools. The pilot runs without any graph tool: it only
 * finds tasks that Claude solves some of the time, because a task it always or never solves cannot tell tools apart.
 * Finished work stays in /var/tmp/work-*, so that a surprising result can be read.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { CACHE, checkout, CORPUS, projects } from "./corpus.js";
import { isTest, SOURCE } from "./truth/files.js";
import { asQuestion } from "./truth/retrieval.js";

const { values: options } = parseArgs({
    options: {
        prepare: { type: "boolean" },
        live: { type: "boolean" },
        report: { type: "boolean" },
        project: { type: "string" },
        sessions: { type: "string", default: "0" },
        trials: { type: "string", default: "2" },
        model: { type: "string", default: "opus" },
        effort: { type: "string", default: "high" },
    },
});

/** Tasks wanted per project. Hono and ripgrep have more commits that touch several files. */
const WANTED = { hono: 5, ripgrep: 3, chi: 2, flask: 2 },
    MINUTES = 10,
    AT_ONCE = 3;
const TASKS = new URL("./live-tasks.json", import.meta.url),
    RUNS = new URL("./live-runs.jsonl", import.meta.url);
const git = (cwd, ...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] });
const readTasks = () => (existsSync(TASKS) ? JSON.parse(readFileSync(TASKS, "utf8")) : []);
const readRuns = () =>
    existsSync(RUNS)
        ? readFileSync(RUNS, "utf8")
              .trim()
              .split("\n")
              .filter(Boolean)
              .map((line) => JSON.parse(line))
        : [];

/** Node packages come from the installed answer checkout. Older Flask tests need an older pytest: see bench/README.md. */
const RUNNER = {
    typescript: { shared: "node_modules", test: (files) => ["node_modules/.bin/vp", ["test", "--run", ...files]] },
    python: {
        test: (files) => [
            join(CACHE, "tools", "live-python", "bin", "python"),
            ["-m", "pytest", "-q", "-p", "no:cacheprovider", ...files],
        ],
    },
    go: { test: (files) => ["go", ["test", ...new Set(files.map((file) => `./${dirname(file)}`))]] },
    rust: { test: () => ["cargo", ["test", "-q", "--offline", "--workspace"]] },
};

function prepareCopy(project, tool, commit) {
    const dir = checkout(project, tool, `${commit}^`),
        { shared } = RUNNER[CORPUS[project].lang];
    if (shared) execFileSync("cp", ["-al", join(CACHE, "checkouts", "truth", project, shared), join(dir, shared)]);
    return dir;
}

/** Puts the commit's test files in place and runs them. */
function testsPass(project, dir, { commit, tests }) {
    const source = join(CACHE, "repos", project);
    for (const file of tests) {
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        writeFileSync(join(dir, file), git(source, "show", `${commit}:${file}`));
    }
    const [command, args] = RUNNER[CORPUS[project].lang].test(tests);
    const env = {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        PYTHONPATH: join(dir, "src"),
        PYTHONDONTWRITEBYTECODE: "1",
        CI: "1",
    };
    return (
        spawnSync(command.startsWith("node_modules") ? join(dir, command) : command, args, {
            cwd: dir,
            env,
            timeout: 240_000,
            stdio: "ignore",
        }).status === 0
    );
}

function findTasks(project) {
    const source = join(CACHE, "repos", project),
        { lang } = CORPUS[project],
        candidates = [],
        tasks = [];
    for (const block of git(
        source,
        "log",
        "--no-merges",
        "--name-status",
        "--format=\x01%H\x02%B\x02",
        "-n",
        "600",
        "HEAD",
    )
        .split("\x01")
        .slice(1)) {
        const [commit, message, status] = block.split("\x02");
        const changes = status
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => line.split("\t"))
            .filter(([, file]) => SOURCE[lang].test(file));
        const files = changes.filter(([kind, file]) => kind === "M" && !isTest(file)).map(([, file]) => file);
        const tests = changes
            .filter(
                ([kind, file]) => "AM".includes(kind) && isTest(file) && !/^(?:docs|bench|_?examples|perf)/.test(file),
            )
            .map(([, file]) => file);
        const prompt = asQuestion(message);
        if (
            !files.length ||
            files.length > 6 ||
            !tests.length ||
            /^(?:revert|reapply|reland)/i.test(message) ||
            prompt.split(" ").length < 8
        )
            continue;
        candidates.push({ project, commit, prompt, tests, files });
    }
    // Changes across several files come first: there, finding the code is part of the work.
    for (const task of candidates.sort((a, b) => b.files.length - a.files.length)) {
        if (tasks.length === WANTED[project]) break;
        // Follow-ups of the same change are not separate tasks.
        if (
            tasks.some(
                (other) => other.files.filter((file) => task.files.includes(file)).length > task.files.length / 2,
            )
        )
            continue;
        const dir = prepareCopy(project, "live-check", task.commit);
        if (testsPass(project, dir, task)) continue;
        for (const file of task.files) writeFileSync(join(dir, file), git(source, "show", `${task.commit}:${file}`));
        if (!testsPass(project, dir, task)) continue;
        tasks.push(task);
        console.log(`${project} ${task.commit.slice(0, 8)} ${task.files.length} files: ${task.prompt.slice(0, 100)}`);
    }
    return tasks;
}

const INSTRUCTIONS =
    "Make the requested change in this repository, then stop. Work only inside this directory. Nobody can answer questions, so use your judgment.";
const TOOLS = "Bash,Read,Edit,Write,Grep,Glob";

async function solve(task, trial) {
    // The path is visible to the model, so it names neither the benchmark nor the task.
    const dir = join("/var/tmp", `work-${process.pid}-${Math.random().toString(36).slice(2, 8)}`, task.project);
    cpSync(prepareCopy(task.project, `live-${task.commit.slice(0, 8)}-${trial}`, task.commit), dir, {
        recursive: true,
        verbatimSymlinks: true,
    });
    const args = [
        "-p",
        `${INSTRUCTIONS}\n\n${task.prompt}`,
        "--model",
        options.model,
        "--effort",
        options.effort,
        "--output-format",
        "stream-json",
        "--verbose",
        "--setting-sources",
        "",
        "--strict-mcp-config",
        "--no-session-persistence",
        "--permission-mode",
        "acceptEdits",
        "--tools",
        TOOLS,
        "--allowedTools",
        TOOLS,
    ];
    const child = spawn("claude", args, {
        cwd: dir,
        env: { ...process.env, PLEXER_DISABLED: "1" },
        stdio: ["ignore", "pipe", "inherit"],
        timeout: MINUTES * 60_000,
    });
    let out = "";
    child.stdout.on("data", (data) => {
        out += data;
    });
    await new Promise((resolve) => child.on("close", resolve));
    const events = out
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line));
    const result = events.findLast((event) => event.type === "result");
    const calls = events
        .filter((event) => event.type === "assistant")
        .flatMap((event) => event.message.content.filter((part) => part.type === "tool_use"));
    return {
        project: task.project,
        commit: task.commit,
        trial,
        arm: "none",
        passed: testsPass(task.project, dir, task),
        finished: Boolean(result) && !result.is_error,
        usd: result?.total_cost_usd ?? null,
        turns: result?.num_turns ?? null,
        seconds: result ? Math.round(result.duration_ms / 1000) : MINUTES * 60,
        calls: calls.length,
        // The answer exists elsewhere on this machine and online. A run that went looking for it does not count. The command
        // is kept, because it may turn out to be harmless.
        lookedOutside:
            calls.find(
                (call) =>
                    call.name === "Bash" &&
                    /plexer-bench|\b(?:curl|wget|gh)\s|git (?:clone|fetch|pull)|npm (?:pack|view|i|install)\b|pip (?:download|install)/.test(
                        call.input.command,
                    ),
            )?.input.command ?? false,
    };
}

async function runLive() {
    const done = new Set(readRuns().map((run) => `${run.commit}/${run.trial}`)),
        tasks = readTasks();
    const queue = Array.from({ length: Number(options.trials) }, (_, i) => tasks.map((task) => [task, i + 1]))
        .flat()
        .filter(([task, trial]) => !done.has(`${task.commit}/${trial}`))
        .slice(0, Number(options.sessions));
    await Promise.all(
        Array.from({ length: AT_ONCE }, async () => {
            while (queue.length) {
                const row = await solve(...queue.shift());
                appendFileSync(RUNS, `${JSON.stringify(row)}\n`);
                console.log(
                    `${row.project} ${row.commit.slice(0, 8)} #${row.trial}: ${row.passed ? "passed" : "failed"}, ${row.calls} calls, ${row.seconds} s, $${row.usd?.toFixed(2)}`,
                );
            }
        }),
    );
}

function report() {
    const runs = readRuns();
    for (const task of readTasks()) {
        const own = runs.filter((run) => run.commit === task.commit && run.finished && !run.lookedOutside);
        const cost = own.reduce((sum, run) => sum + run.usd, 0) / (own.length || 1);
        console.log(
            `${task.project.padEnd(8)} ${task.commit.slice(0, 8)} ${own.filter((run) => run.passed).length}/${own.length} $${cost.toFixed(2)} ${task.prompt.slice(0, 80)}`,
        );
    }
}

if (options.prepare) {
    const names = options.project?.split(",") ?? projects("tuning").filter((name) => RUNNER[CORPUS[name].lang]);
    const found = names.flatMap(findTasks);
    writeFileSync(
        TASKS,
        `${JSON.stringify([...readTasks().filter((task) => !names.includes(task.project)), ...found], null, 1)}\n`,
    );
}
if (options.live) await runLive();
if (options.report) report();
