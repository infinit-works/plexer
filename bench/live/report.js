/** The result of the live suite, over the tasks that all setups finished. Every comparison is within one task. */
import { bootstrapRange, mean } from "../stats.js";

const signed = (value) => `${value > 0 ? "+" : ""}${value}`;
const percent = (value) => `${signed(Math.round(value * 100))}%`;
const sum = (values) => values.reduce((a, b) => a + b, 0);
const line = (cells) => `| ${cells.join(" | ")} |`;
const table = ([head, ...rows]) => [line(head), line(head.map(() => "--:")), ...rows.map(line)].join("\n");

/** The tasks with a run for every setup, and those without. */
function pairUp(tasks, runs, setups) {
    const complete = [],
        missing = [];
    for (const task of tasks) {
        const own = runs.filter((run) => run.commit === task.commit && !run.technical);
        const item = Object.fromEntries(setups.map((setup) => [setup, own.find((run) => run.setup === setup)]));
        if (setups.every((setup) => item[setup])) complete.push({ task, ...item });
        else missing.push(`${task.project} ${task.commit.slice(0, 8)}`);
    }
    return { complete, missing };
}

const cost = (items, setup) => sum(items.map((item) => item[setup].usd));
const solved = (items, setup) => items.filter((item) => item[setup].passed).length;
/** Each statistic compares a setup with no tool. */
const COMPARE = {
    solved: (setup) => (items) => solved(items, setup) - solved(items, "none"),
    cost: (setup) => (items) => cost(items, setup) / cost(items, "none") - 1,
    typicalTask: (setup) => (items) =>
        Math.exp(mean(items.map((item) => Math.log(item[setup].usd / item.none.usd)))) - 1,
};

function compared(items, setup, name, show) {
    if (setup === "none") return "–";
    const statistic = COMPARE[name](setup),
        [low, high] = bootstrapRange(items, statistic, 10_000);
    return `${show(statistic(items))} (${show(low)} to ${show(high)})`;
}

function usage(items, setup) {
    const average = (read) => mean(items.map((item) => read(item[setup])));
    const thousand = (read) => `${(average(read) / 1000).toFixed(1)}k`;
    const hasTool = setup !== "none";
    return [
        setup,
        average((run) => run.turns ?? 0).toFixed(1),
        average((run) => run.calls).toFixed(1),
        average((run) => run.seconds).toFixed(0),
        thousand(({ tokens }) => tokens.cacheRead),
        thousand(({ tokens }) => tokens.input + tokens.cacheWrite5m + tokens.cacheWrite1h),
        thousand(({ tokens }) => tokens.output),
        hasTool ? `${items.filter((item) => item[setup].toolUses).length}/${items.length}` : "–",
        hasTool ? `${items.filter((item) => item[setup].notes).length}/${items.length}` : "–",
        hasTool ? average((run) => run.setupSeconds).toFixed(1) : "–",
    ];
}

export function reportLive(tasks, runs, setups = ["none", "plexer", "codegraph"]) {
    const { complete: items, missing } = pairUp(tasks, runs, setups);
    if (!items.length) return "no task is complete";
    const main = setups.map((setup) => [
        setup,
        `${solved(items, setup)}/${items.length}`,
        compared(items, setup, "solved", signed),
        `$${cost(items, setup).toFixed(2)}`,
        compared(items, setup, "cost", percent),
        compared(items, setup, "typicalTask", percent),
    ]);
    const projects = [...new Set(items.map(({ task }) => task.project))].map((project) => {
        const own = items.filter(({ task }) => task.project === project);
        return [project, ...setups.map((s) => `${solved(own, s)}/${own.length}, $${cost(own, s).toFixed(2)}`)];
    });
    const count = (key) => runs.filter((run) => run[key]).length;
    return [
        table([["Setup", "Solved", "Against none", "Cost", "Against none", "Typical task"], ...main]),
        table([
            [
                "Setup",
                "Turns",
                "Calls",
                "Seconds",
                "From cache",
                "New input",
                "Output",
                "Called the tool",
                "Got its notes",
                "Setup, s",
            ],
            ...setups.map((setup) => usage(items, setup)),
        ]),
        table([["Project", ...setups], ...projects]),
        `Incomplete tasks: ${missing.join(", ") || "none"}. Technical errors: ${count("technical")}. Stopped by the time limit: ${count("timedOut")}.`,
    ].join("\n\n");
}
