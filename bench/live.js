/**
 * Live suite: Claude Code or Antigravity (`agy`) does real commits' work without a tool, with Plexer and with
 * codegraph. The project's own tests judge the result.
 *
 *   node bench/live.js --prepare                                              chooses tasks and checks them
 *   node bench/live.js --prepare --fresh --exclude-tasks bench/live/tasks.json --tasks bench/live/tasks-fresh.json
 *   node bench/live.js --dry                                                  root Claude dry run
 *   node bench/live.js --agent agy --tasks bench/live/tasks-12.json --dry     non-root agy dry run
 *   node bench/live.js --check --model <id> --sessions 6                      check setups on non-counted tasks
 *   node bench/live.js --live --model <id> --sessions 108                     the comparison; continues where it stopped
 *   node bench/live.js --report [--tasks <path>] [--runs <path>]
 *   node bench/live.js --compare <runsA>,<runsB> [--tasks <path>]
 *
 * See "The live suite" in bench/README.md for the rules. They were written down before the first session.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { dryRunAgy, isAgyModel, parsePlexerEnvOverrides, solveAgy } from "./live/agy-runner.js";
import { dryRunCodex, isCodexModel, solveCodex } from "./live/codex-runner.js";
import { compareLive, reportLive } from "./live/report.js";
import { endRun, inSandbox, newRun } from "./live/sandbox.js";
import { setUp, solve } from "./live/session.js";
import { SETUPS, withSetup } from "./live/setups.js";
import { findTasks, prepareTask, sandboxFor, testsPass } from "./live/tasks.js";
import { seededRng } from "./stats.js";

const explicitEffort = process.argv.some((arg) => arg === "--effort" || arg.startsWith("--effort="));
const { values: options } = parseArgs({
    options: {
        prepare: { type: "boolean" },
        fresh: { type: "boolean" },
        "exclude-tasks": { type: "string" },
        dry: { type: "boolean" },
        check: { type: "boolean" },
        live: { type: "boolean" },
        report: { type: "boolean" },
        compare: { type: "string" },
        agent: { type: "string" },
        project: { type: "string" },
        tasks: { type: "string" },
        runs: { type: "string" },
        setups: { type: "string", default: "none,plexer,codegraph" },
        concurrency: { type: "string" },
        sessions: { type: "string", default: "0" },
        model: { type: "string" },
        effort: { type: "string", default: "high" },
        "plexer-env": { type: "string", multiple: true },
    },
});

const plexerEnv = parsePlexerEnvOverrides(options["plexer-env"]);

const REPEATS = 4;
const DEFAULT_MOST_STARTS = 112;
const PLAN_LIMIT = 0.95;

const liveFile = (name) => fileURLToPath(new URL(`./live/${name}`, import.meta.url));
const DEFAULT_TASKS = liveFile("tasks.json"),
    DEFAULT_CHECK_TASKS = liveFile("check-tasks.json"),
    DEFAULT_RUNS = liveFile("runs.jsonl"),
    DEFAULT_CHECK_RUNS = liveFile("check-runs.jsonl"),
    DEFAULT_STARTS = liveFile("starts.txt");

const resolveAgent = () => {
    if (options.agent) {
        if (!["claude", "agy", "codex"].includes(options.agent)) {
            throw new Error(`--agent must be "claude", "agy", or "codex", got "${options.agent}"`);
        }
        return options.agent;
    }
    if (options.model && isAgyModel(options.model)) return "agy";
    if (options.model && isCodexModel(options.model)) return "codex";
    return "claude";
};

const parseSetups = () => {
    const names = options.setups
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    for (const name of names) {
        if (!SETUPS[name]) throw new Error(`unknown setup "${name}" (expected: ${Object.keys(SETUPS).join(", ")})`);
    }
    return names;
};

const resolveConcurrency = (agent, tasks) => {
    if (options.concurrency) {
        const n = Number(options.concurrency);
        if (!Number.isInteger(n) || n < 1) throw new Error(`invalid --concurrency: ${options.concurrency}`);
        return n;
    }
    if (
        (agent === "agy" || agent === "codex") &&
        tasks.some((task) => task.project === "clap" || task.project === "zod")
    )
        return 2;
    return 3;
};

const readTasks = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : []);
const readRuns = (path) =>
    existsSync(path)
        ? readFileSync(path, "utf8")
              .split("\n")
              .filter(Boolean)
              .map((line) => JSON.parse(line))
        : [];

const startsPathFor = (runsPath) =>
    resolve(runsPath) === resolve(DEFAULT_RUNS) ? DEFAULT_STARTS : `${resolve(runsPath)}.starts.txt`;

const countStarts = (startsPath) =>
    existsSync(startsPath) ? readFileSync(startsPath, "utf8").split("\n").filter(Boolean).length : 0;

/** Every task with its setups one after another in random order, so that neither time nor load favors one. */
function planned(tasks, setups) {
    const random = seededRng(36);
    const shuffled = (items) =>
        items
            .map((item) => [random(), item])
            .sort((a, b) => a[0] - b[0])
            .map(([, item]) => item);
    return shuffled(tasks).flatMap((task) => shuffled(setups).map((setup) => ({ task, setup })));
}

const describe = (row) =>
    [
        `${row.project} ${row.commit.slice(0, 8)} ${row.setup.padEnd(9)}`,
        row.technical ? "TECHNICAL ERROR" : row.passed ? "solved" : "not solved",
        `$${row.usd.toFixed(2)}, ${row.calls} calls (${row.toolUses} of the tool), ${row.notes} notes${row.driftWarnings ? ` (${row.driftWarnings} drift)` : ""}, ${row.seconds} s`,
        row.leakDetected ? "LEAK DETECTED!" : "",
        row.outside?.length ? "READ: did it look outside?" : "",
    ]
        .filter(Boolean)
        .join("  ");

async function runSessions(tasks, runsPath, limit, { agent, setups, enforceStarts }) {
    if (!options.model) throw new Error("name the exact model with --model");
    const earlier = readRuns(runsPath);
    const isDone = ({ task, setup }) =>
        earlier.some((run) => run.commit === task.commit && run.setup === setup && !run.technical);
    const queue = planned(tasks, setups).filter((one) => !isDone(one));
    const startsPath = startsPathFor(runsPath);
    const mostStarts =
        resolve(runsPath) === resolve(DEFAULT_RUNS) ? DEFAULT_MOST_STARTS : tasks.length * setups.length + REPEATS;
    const concurrency = resolveConcurrency(agent, tasks);
    let left = limit,
        failures = earlier.filter((run) => run.technical).length;

    const work = async () => {
        while (queue.length && left > 0 && failures <= REPEATS) {
            left -= 1;
            const next = queue.shift();
            if (agent === "claude") await prepareTask(next.task);
            if (enforceStarts) {
                if (countStarts(startsPath) >= mostStarts) throw new Error("all approved sessions are used");
                appendFileSync(startsPath, `${next.task.project} ${next.task.commit.slice(0, 8)} ${next.setup}\n`);
            }
            const { row, planUsed } =
                agent === "agy"
                    ? await solveAgy({
                          ...next,
                          model: options.model,
                          effort: options.effort,
                          explicitEffort,
                          plexerEnv,
                      })
                    : agent === "codex"
                      ? await solveCodex({
                            ...next,
                            model: options.model,
                            effort: options.effort,
                            plexerEnv,
                        })
                      : await solve({ ...next, model: options.model, effort: options.effort });
            appendFileSync(runsPath, `${JSON.stringify(row)}\n`);
            console.log(describe(row), planUsed ? ` (${Math.round(planUsed * 100)}% of the plan used)` : "");
            if (planUsed >= PLAN_LIMIT) left = 0;
            if (!row.technical) continue;
            failures += 1;
            queue.push(next);
        }
    };
    await Promise.all(Array.from({ length: concurrency }, work));
    if (failures > REPEATS) throw new Error("too many technical errors, so this stopped");
}

/** Everything but Claude: the installation, the index, the isolation, and the tests with and without the real change. */
async function dryRunClaude(task, setup) {
    await prepareTask(task);
    const run = newRun(),
        { layers, options: sandbox } = sandboxFor(task);
    const { seconds, changed } = await setUp(run, task, setup);
    const look =
        "ls -A /root /home/user /tmp /var/tmp; ps ax | tail -n +2 | wc -l; git log --oneline | head -2; claude --version";
    const { stdout } = await inSandbox(run, layers, ["sh", "-c", look], withSetup(sandbox, setup));
    const before = await testsPass(task, run),
        after = await testsPass(task, run, { solved: true });
    endRun(run);
    const isRight = !before.passed && after.passed && !changed;
    console.log(
        `${isRight ? "ok " : "BAD"} ${task.project} ${task.commit.slice(0, 8)} ${setup.padEnd(9)} ready in ${seconds.toFixed(1)} s ${changed}`,
    );
    return stdout;
}

async function runDryDirectAll(agentName, tasks, setups) {
    const concurrency = resolveConcurrency(agentName, tasks);
    const pairs = tasks.flatMap((task) => setups.map((setup) => ({ task, setup })));
    let failed = 0;
    const queue = [...pairs];
    const work = async () => {
        while (queue.length) {
            const { task, setup } = queue.shift();
            const res =
                agentName === "codex"
                    ? await dryRunCodex(task, setup, { checkTests: true, plexerEnv })
                    : await dryRunAgy(task, setup, {
                          model: options.model || "gemini-4-neon-high",
                          checkTests: true,
                          plexerEnv,
                      });
            if (!res.ok) failed += 1;
            console.log(
                `${res.ok ? "ok " : "BAD"} ${task.project.padEnd(5)} ${task.commit.slice(0, 8)} ${setup.padEnd(9)} setup=${res.setupSeconds.toFixed(1)}s before=${res.beforePassed ? "PASS(bad)" : "fail"} after=${res.afterPassed ? "pass" : "FAIL(bad)"}${res.changed ? ` dirty=${res.changed}` : ""}`,
            );
            if (!res.ok) {
                if (res.beforePassed) console.error("  before passed unexpectedly:\n", res.beforeTail);
                if (!res.afterPassed) console.error("  after failed unexpectedly:\n", res.afterTail);
            }
        }
    };
    await Promise.all(Array.from({ length: concurrency }, work));
    console.log(`\nDry summary: ${pairs.length - failed}/${pairs.length} task-arm pairs OK.`);
    if (failed > 0) process.exitCode = 1;
}

const agent = resolveAgent();
const setups = parseSetups();
const tasksPath = options.tasks ? resolve(options.tasks) : options.check ? DEFAULT_CHECK_TASKS : DEFAULT_TASKS;
const runsPath = options.runs ? resolve(options.runs) : options.check ? DEFAULT_CHECK_RUNS : DEFAULT_RUNS;

if (options.prepare) {
    const excludeCommits = new Set();
    if (options["exclude-tasks"]) {
        for (const task of readTasks(resolve(options["exclude-tasks"]))) excludeCommits.add(task.commit);
    }
    if (options.fresh) {
        for (const task of readTasks(DEFAULT_TASKS)) excludeCommits.add(task.commit);
        if (options.tasks) {
            for (const task of readTasks(tasksPath)) excludeCommits.add(task.commit);
        }
    }
    const direct =
        agent === "agy" || agent === "codex" || (typeof process.getuid === "function" && process.getuid() !== 0);
    const projectList = (
        options.project ?? (agent === "agy" || agent === "codex" ? "zod,click,clap" : "zod,click,cobra,clap")
    ).split(",");
    const found = await Promise.all(
        projectList.map((name) => findTasks(name.trim(), console.log, { excludeCommits, direct })),
    );
    writeFileSync(tasksPath, `${JSON.stringify(found.flat(), null, 1)}\n`);
}
if (options.dry) {
    const allTasks = readTasks(tasksPath);
    if (agent === "agy" || agent === "codex") {
        const filter = options.project ? new Set(options.project.split(",").map((s) => s.trim())) : null;
        const selected = filter ? allTasks.filter((task) => filter.has(task.project)) : allTasks;
        await runDryDirectAll(agent, selected, setups);
    } else {
        for (const name of (options.project ?? "zod,click,cobra,clap").split(",")) {
            const task = allTasks.find((one) => one.project === name.trim());
            if (!task) continue;
            const [, look] = await Promise.all(setups.map((setup) => dryRunClaude(task, setup)));
            console.log(look);
        }
    }
}
if (options.check) {
    await runSessions(readTasks(tasksPath), runsPath, Number(options.sessions), {
        agent,
        setups,
        enforceStarts: false,
    });
}
if (options.live) {
    await runSessions(readTasks(tasksPath), runsPath, Number(options.sessions), {
        agent,
        setups,
        enforceStarts: true,
    });
}
if (options.report) {
    console.log(reportLive(readTasks(tasksPath), readRuns(runsPath), setups));
}
if (options.compare) {
    const [pathA, pathB] = options.compare.split(",").map((p) => p.trim());
    if (!pathA || !pathB) throw new Error("--compare requires two comma-separated runs.jsonl paths: <runsA>,<runsB>");
    const absA = resolve(pathA);
    const absB = resolve(pathB);
    console.log(
        compareLive(readTasks(tasksPath), readRuns(absA), readRuns(absB), {
            labelA: undefined,
            labelB: undefined,
            setups,
        }) || `${basename(absA)} vs ${basename(absB)}: no data`,
    );
}
