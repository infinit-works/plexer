/**
 * Live suite: Claude Code does real commits' work without a tool, with Plexer and with codegraph. The project's own
 * tests judge the result.
 *
 *   node bench/live.js --prepare                           chooses the tasks and checks them (no sessions)
 *   node bench/live.js --dry                               goes through all setups without Claude
 *   node bench/live.js --check --model <id> --sessions 6    two sessions per setup on tasks that do not count
 *   node bench/live.js --live --model <id> --sessions 108  the comparison; continues where it stopped
 *   node bench/live.js --report
 *
 * See "The live suite" in bench/README.md for the rules. They were written down before the first session.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { reportLive } from "./live/report.js";
import { endRun, inSandbox, newRun } from "./live/sandbox.js";
import { setUp, solve } from "./live/session.js";
import { SETUPS, withSetup } from "./live/setups.js";
import { findTasks, prepareTask, sandboxFor, testsPass } from "./live/tasks.js";
import { seededRng } from "./stats.js";

const { values: options } = parseArgs({
    options: {
        prepare: { type: "boolean" },
        dry: { type: "boolean" },
        check: { type: "boolean" },
        live: { type: "boolean" },
        report: { type: "boolean" },
        project: { type: "string", default: "zod,click,cobra,clap" },
        sessions: { type: "string", default: "0" },
        model: { type: "string" },
        effort: { type: "string", default: "high" },
    },
});
const AT_ONCE = 3,
    /** Technical errors that may be repeated. */
    REPEATS = 4,
    /** Sessions of the comparison that may ever start, also those that a crash cut off: 36 tasks x 3 and the repeats. */
    MOST_STARTS = 112,
    /** Stop at this share of the plan's usage, so that the rest stays for other work. */
    PLAN_LIMIT = 0.95;
const file = (name) => new URL(`./live/${name}`, import.meta.url);
const TASKS = file("tasks.json"),
    CHECK_TASKS = file("check-tasks.json"),
    RUNS = file("runs.jsonl"),
    CHECK_RUNS = file("check-runs.jsonl"),
    /** One line per started session, written before it starts. */
    STARTS = file("starts.txt");
const readTasks = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : []);
const readRuns = (path) =>
    existsSync(path)
        ? readFileSync(path, "utf8")
              .split("\n")
              .filter(Boolean)
              .map((line) => JSON.parse(line))
        : [];

const countStarts = () => (existsSync(STARTS) ? readFileSync(STARTS, "utf8").split("\n").filter(Boolean).length : 0);

/** Every task with its setups one after another in random order, so that neither time nor load favors one. */
function planned(tasks) {
    const random = seededRng(36);
    const shuffled = (items) =>
        items
            .map((item) => [random(), item])
            .sort((a, b) => a[0] - b[0])
            .map(([, item]) => item);
    return shuffled(tasks).flatMap((task) => shuffled(Object.keys(SETUPS)).map((setup) => ({ task, setup })));
}

const describe = (row) =>
    [
        `${row.project} ${row.commit.slice(0, 8)} ${row.setup.padEnd(9)}`,
        row.technical ? "TECHNICAL ERROR" : row.passed ? "solved" : "not solved",
        `$${row.usd.toFixed(2)}, ${row.calls} calls (${row.toolUses} of the tool), ${row.notes} notes, ${row.seconds} s`,
        row.outside.length ? "READ: did it look outside?" : "",
    ].join("  ");

async function runSessions(tasks, path, limit) {
    if (!options.model) throw new Error("name the exact model with --model");
    const earlier = readRuns(path);
    const isDone = ({ task, setup }) =>
        earlier.some((run) => run.commit === task.commit && run.setup === setup && !run.technical);
    const queue = planned(tasks).filter((one) => !isDone(one));
    let left = limit,
        failures = earlier.filter((run) => run.technical).length;
    const work = async () => {
        while (queue.length && left > 0 && failures <= REPEATS) {
            left -= 1;
            const next = queue.shift();
            await prepareTask(next.task);
            if (path === RUNS) {
                if (countStarts() >= MOST_STARTS) throw new Error("all approved sessions are used");
                appendFileSync(STARTS, `${next.task.project} ${next.task.commit.slice(0, 8)} ${next.setup}\n`);
            }
            const { row, planUsed } = await solve({ ...next, model: options.model, effort: options.effort });
            appendFileSync(path, `${JSON.stringify(row)}\n`);
            console.log(describe(row), planUsed ? ` (${Math.round(planUsed * 100)}% of the plan used)` : "");
            if (planUsed >= PLAN_LIMIT) left = 0;
            if (!row.technical) continue;
            failures += 1;
            queue.push(next);
        }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, work));
    if (failures > REPEATS) throw new Error("too many technical errors, so this stopped");
}

/** Everything but Claude: the installation, the index, the isolation, and the tests with and without the real change. */
async function dryRun(task, setup) {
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

if (options.prepare) {
    const found = await Promise.all(options.project.split(",").map((name) => findTasks(name, console.log)));
    writeFileSync(TASKS, `${JSON.stringify(found.flat(), null, 1)}\n`);
}
if (options.dry) {
    for (const name of options.project.split(",")) {
        const task = readTasks(TASKS).find((one) => one.project === name);
        const [, look] = await Promise.all(Object.keys(SETUPS).map((setup) => dryRun(task, setup)));
        console.log(look);
    }
}
if (options.check) await runSessions(readTasks(CHECK_TASKS), CHECK_RUNS, Number(options.sessions));
if (options.live) await runSessions(readTasks(TASKS), RUNS, Number(options.sessions));
if (options.report) console.log(reportLive(readTasks(TASKS), readRuns(RUNS)));
