/** The result of the live suite, over the tasks that all setups finished. Every comparison is within one task. */
import { bootstrapRange, mean, quantile } from "../stats.js";
import { resolveAgyPricing } from "./agy-runner.js";

const signed = (value) => `${value > 0 ? "+" : ""}${value}`;
const percent = (value) => `${signed(Math.round(value * 100))}%`;
const sum = (values) => values.reduce((a, b) => a + b, 0);
const line = (cells) => `| ${cells.join(" | ")} |`;
const table = ([head, ...rows]) => [line(head), line(head.map(() => "--:")), ...rows.map(line)].join("\n");

/** The tasks with a run for every setup, and those without. */
export function pairUp(tasks, runs, setups) {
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
const wallSeconds = (items, setup) => items.map((item) => item[setup].seconds ?? 0);
const wallMed = (items, setup) => quantile(wallSeconds(items, setup), 0.5);
const wallMean = (items, setup) => mean(wallSeconds(items, setup));

/** KV-cache hit rate = cacheRead / (cacheRead + input + cacheWrite5m + cacheWrite1h), or null if no prompt tokens. */
export function computeKvCacheHitRate(runs) {
    let cacheRead = 0;
    let promptTotal = 0;
    for (const run of runs ?? []) {
        const t = run?.tokens;
        if (!t) continue;
        const cr = Math.max(0, Number(t.cacheRead) || 0);
        const inp = Math.max(0, Number(t.input) || 0);
        const cw = Math.max(0, Number(t.cacheWrite5m) || 0) + Math.max(0, Number(t.cacheWrite1h) || 0);
        cacheRead += cr;
        promptTotal += cr + inp + cw;
    }
    return promptTotal > 0 ? cacheRead / promptTotal : null;
}

function addTokenBucketUsd(acc, tokens, rates) {
    const input = Math.max(0, Number(tokens?.input) || 0);
    const cacheWrite5m = Math.max(0, Number(tokens?.cacheWrite5m) || 0);
    const cacheWrite1h = Math.max(0, Number(tokens?.cacheWrite1h) || 0);
    const cacheRead = Math.max(0, Number(tokens?.cacheRead) || 0);
    const output = Math.max(0, Number(tokens?.output) || 0);
    const thinking = Math.min(output, Math.max(0, Number(tokens?.thinking) || 0));
    const nonThinkOut = Math.max(0, output - thinking);
    const cw1hRate = Number.isFinite(rates.cacheWrite1h) ? rates.cacheWrite1h : rates.cacheWrite;
    acc.thinking += (thinking * rates.output) / 1_000_000;
    acc.cacheRead += (cacheRead * rates.cacheRead) / 1_000_000;
    acc.inputAndCacheWrite +=
        (input * rates.uncachedInput + cacheWrite5m * rates.cacheWrite + cacheWrite1h * cw1hRate) / 1_000_000;
    acc.output += (nonThinkOut * rates.output) / 1_000_000;
}

function ratesForRun(run) {
    const pr = run?.pricingRates;
    if (pr && Number.isFinite(pr.uncachedInput) && Number.isFinite(pr.output)) return pr;
    if (run?.model) {
        const inferred = resolveAgyPricing(run.model);
        if (!inferred.unknownModel) return inferred;
    }
    return null;
}

/** USD split across thinking, cacheRead, uncached input + cacheWrite, and non-thinking output tokens. */
export function computeUsdBuckets(runs) {
    const acc = { thinking: 0, cacheRead: 0, inputAndCacheWrite: 0, output: 0 };
    let pricedRuns = 0;
    for (const run of runs ?? []) {
        if (!run?.tokens) continue;
        const byModel = run.pricingRates?.byModel;
        const breakdown = run.modelBreakdown;
        if (byModel && breakdown && typeof byModel === "object" && typeof breakdown === "object") {
            let usedAny = false;
            for (const [subModel, subTokens] of Object.entries(breakdown)) {
                const subRates = byModel[subModel];
                if (!subRates || !Number.isFinite(subRates.output)) continue;
                addTokenBucketUsd(acc, subTokens, subRates);
                usedAny = true;
            }
            if (usedAny) {
                pricedRuns += 1;
                continue;
            }
        }
        const rates = ratesForRun(run);
        if (!rates) continue;
        addTokenBucketUsd(acc, run.tokens, rates);
        pricedRuns += 1;
    }
    return pricedRuns > 0 ? acc : null;
}

/** Count paired tasks where `setup` strictly beats `none` on USD cost and wall-clock seconds. */
export function computeWinCounts(items, setup) {
    if (setup === "none" || !items?.[0]?.none) return null;
    let usdWins = 0;
    let wallWins = 0;
    for (const item of items) {
        if ((item[setup].usd ?? 0) < (item.none.usd ?? 0)) usdWins += 1;
        if ((item[setup].seconds ?? 0) < (item.none.seconds ?? 0)) wallWins += 1;
    }
    return { usdWins, wallWins, total: items.length };
}

/** Paired McNemar solve-outcome contingency counts against `none` (S->S, U->S, S->U, U->U). */
export function computeMcNemarFlips(items, setup) {
    if (setup === "none" || !items?.[0]?.none) return null;
    let ss = 0;
    let us = 0;
    let su = 0;
    let uu = 0;
    for (const item of items) {
        const basePass = Boolean(item.none.passed);
        const armPass = Boolean(item[setup].passed);
        if (basePass && armPass) ss += 1;
        else if (!basePass && armPass) us += 1;
        else if (basePass && !armPass) su += 1;
        else uu += 1;
    }
    return { ss, us, su, uu };
}

function summarizeMiddleTruncations(runs) {
    let sawField = false;
    let total = 0;
    for (const run of runs ?? []) {
        if (typeof run?.middleTruncations === "number") {
            sawField = true;
            total += run.middleTruncations;
        }
    }
    return sawField ? total : null;
}

function economicsRow(items, setup) {
    const setupRuns = items.map((item) => item[setup]);
    const kvHit = computeKvCacheHitRate(setupRuns);
    const buckets = computeUsdBuckets(setupRuns);
    const wins = computeWinCounts(items, setup);
    const flips = computeMcNemarFlips(items, setup);
    const truncs = summarizeMiddleTruncations(setupRuns);
    const bucketCell = buckets
        ? `$${buckets.thinking.toFixed(2)} / $${buckets.cacheRead.toFixed(2)} / $${buckets.inputAndCacheWrite.toFixed(2)} / $${buckets.output.toFixed(2)}`
        : "–";
    return [
        setup,
        kvHit === null ? "–" : `${(kvHit * 100).toFixed(1)}%`,
        bucketCell,
        wins ? `${wins.usdWins}/${wins.total}` : "–",
        wins ? `${wins.wallWins}/${wins.total}` : "–",
        flips ? `${flips.ss}/${flips.us}/${flips.su}/${flips.uu}` : "–",
        truncs === null ? "–" : String(truncs),
    ];
}

/** Each statistic compares a setup with no tool. */
const COMPARE = {
    solved: (setup) => (items) => solved(items, setup) - solved(items, "none"),
    cost: (setup) => (items) => {
        const base = cost(items, "none");
        return base > 0 ? cost(items, setup) / base - 1 : 0;
    },
    typicalTask: (setup) => (items) => {
        const ratios = items.map((item) =>
            item.none.usd > 0 && item[setup].usd > 0 ? Math.log(item[setup].usd / item.none.usd) : 0,
        );
        return Math.exp(mean(ratios)) - 1;
    },
    wallTime: (setup) => (items) => {
        const base = sum(wallSeconds(items, "none"));
        return base > 0 ? sum(wallSeconds(items, setup)) / base - 1 : 0;
    },
};

function compared(items, setup, name, show) {
    if (setup === "none" || !items[0]?.none) return "–";
    const statistic = COMPARE[name](setup),
        [low, high] = bootstrapRange(items, statistic, 10_000);
    return `${show(statistic(items))} (${show(low)} to ${show(high)})`;
}

function usage(items, setup) {
    const average = (read) => mean(items.map((item) => read(item[setup])));
    const thousand = (read) => `${(average(read) / 1000).toFixed(1)}k`;
    const hasTool = setup !== "none";
    const turnValues = items.map((item) => item[setup].turns).filter((v) => typeof v === "number");
    const avgTurns = turnValues.length ? mean(turnValues).toFixed(1) : "–";
    const totalDrift = sum(items.map((item) => item[setup].driftWarnings ?? 0));
    const tasksWithDrift = items.filter((item) => (item[setup].driftWarnings ?? 0) > 0).length;
    return [
        setup,
        avgTurns,
        average((run) => run.calls ?? 0).toFixed(1),
        average((run) => run.seconds ?? 0).toFixed(0),
        thousand(({ tokens }) => tokens.cacheRead ?? 0),
        thousand(({ tokens }) => (tokens.input ?? 0) + (tokens.cacheWrite5m ?? 0) + (tokens.cacheWrite1h ?? 0)),
        thousand(({ tokens }) => tokens.output ?? 0),
        thousand(({ tokens }) => tokens.thinking ?? 0),
        hasTool ? `${items.filter((item) => item[setup].toolUses).length}/${items.length}` : "–",
        hasTool ? `${items.filter((item) => item[setup].notes).length}/${items.length}` : "–",
        hasTool ? `${totalDrift} (${tasksWithDrift}/${items.length})` : "–",
        hasTool ? average((run) => run.setupSeconds ?? 0).toFixed(1) : "–",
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
        `${wallMed(items, setup).toFixed(0)}s`,
        `${wallMean(items, setup).toFixed(0)}s`,
        compared(items, setup, "wallTime", percent),
    ]);
    const projects = [...new Set(items.map(({ task }) => task.project))].map((project) => {
        const own = items.filter(({ task }) => task.project === project);
        return [
            project,
            ...setups.map(
                (s) =>
                    `${solved(own, s)}/${own.length}, $${cost(own, s).toFixed(2)}, ${wallMed(own, s).toFixed(0)}s med`,
            ),
        ];
    });
    const count = (key) => runs.filter((run) => run[key]).length;
    return [
        table([
            [
                "Setup",
                "Solved",
                "Against none",
                "Cost",
                "Against none",
                "Typical task",
                "Wall med",
                "Wall mean",
                "Wall vs none",
            ],
            ...main,
        ]),
        table([
            [
                "Setup",
                "Turns",
                "Calls",
                "Seconds",
                "From cache",
                "New input",
                "Output",
                "Thinking",
                "Called the tool",
                "Got its notes",
                "Drift warns",
                "Setup, s",
            ],
            ...setups.map((setup) => usage(items, setup)),
        ]),
        table([
            [
                "Setup",
                "KV hit",
                "USD (Think / CacheR / In+W / Out)",
                "USD wins",
                "Wall wins",
                "McNemar (S->S/U->S/S->U/U->U)",
                ">10KB truncs",
            ],
            ...setups.map((setup) => economicsRow(items, setup)),
        ]),
        table([["Project", ...setups], ...projects]),
        `Incomplete tasks: ${missing.join(", ") || "none"}. Technical errors: ${count("technical")}. Stopped by the time limit: ${count("timedOut")}. Leaks detected: ${count("leakDetected")}.`,
    ].join("\n\n");
}

function inferRunLabel(runs, fallback) {
    const model = runs.find((run) => !run.technical && run.model)?.model ?? runs.find((run) => run.model)?.model;
    return model || fallback;
}

function formatCompareCell(items, setup) {
    if (!items.length) return { solved: "0/0", cost: "–", wall: "–", tokens: "–", hooks: "–" };
    const totalCost = cost(items, setup);
    const costDelta = setup === "none" || !items[0]?.none ? "" : ` (${compared(items, setup, "cost", percent)})`;
    const wMed = wallMed(items, setup).toFixed(0);
    const wMean = wallMean(items, setup).toFixed(0);
    const wallDelta = setup === "none" || !items[0]?.none ? "" : ` (${compared(items, setup, "wallTime", percent)})`;
    const avgOut = (mean(items.map((item) => item[setup].tokens?.output ?? 0)) / 1000).toFixed(1);
    const avgThink = (mean(items.map((item) => item[setup].tokens?.thinking ?? 0)) / 1000).toFixed(1);
    const uses = items.filter((item) => item[setup].toolUses).length;
    const notes = items.filter((item) => item[setup].notes).length;
    const drift = sum(items.map((item) => item[setup].driftWarnings ?? 0));
    return {
        solved: `${solved(items, setup)}/${items.length}`,
        cost: `$${totalCost.toFixed(2)}${costDelta}`,
        wall: `${wMed}s / ${wMean}s${wallDelta}`,
        tokens: `${avgOut}k / ${avgThink}k`,
        hooks: setup === "none" ? "–" : `${uses}/${items.length} / ${notes}/${items.length} / ${drift}`,
    };
}

/** Side-by-side comparison table across two live run sets (for example Gemini Neon High vs Gemini Helium High). */
export function compareLive(tasks, runsA, runsB, { labelA, labelB, setups = ["none", "plexer", "codegraph"] } = {}) {
    const nameA = labelA || inferRunLabel(runsA, "Run A");
    const nameB = labelB || inferRunLabel(runsB, "Run B");
    const pairedA = pairUp(tasks, runsA, setups);
    const pairedB = pairUp(tasks, runsB, setups);
    if (!pairedA.complete.length && !pairedB.complete.length) return "no task is complete in either run";

    const mainRows = setups.map((setup) => {
        const a = formatCompareCell(pairedA.complete, setup);
        const b = formatCompareCell(pairedB.complete, setup);
        return [setup, a.solved, b.solved, a.cost, b.cost, a.wall, b.wall, a.tokens, b.tokens, a.hooks, b.hooks];
    });

    const projectNames = [...new Set([...pairedA.complete, ...pairedB.complete].map(({ task }) => task.project))];
    const projectRows = projectNames.map((project) => {
        const ownA = pairedA.complete.filter(({ task }) => task.project === project);
        const ownB = pairedB.complete.filter(({ task }) => task.project === project);
        const summarize = (own) =>
            own.length
                ? setups.map((s) => `${s}: ${solved(own, s)}/${own.length} $${cost(own, s).toFixed(2)}`).join("; ")
                : "–";
        return [project, summarize(ownA), summarize(ownB)];
    });

    const statsLine = (name, paired, runs) => {
        const tech = runs.filter((r) => r.technical).length;
        const timed = runs.filter((r) => r.timedOut).length;
        const leaks = runs.filter((r) => r.leakDetected).length;
        return `${name}: ${paired.complete.length}/${tasks.length} complete, ${tech} technical errors, ${timed} timed out, ${leaks} leaks.`;
    };

    return [
        table([
            [
                "Setup",
                `${nameA} Solved`,
                `${nameB} Solved`,
                `${nameA} Cost`,
                `${nameB} Cost`,
                `${nameA} Wall med/mean`,
                `${nameB} Wall med/mean`,
                `${nameA} Out/Think`,
                `${nameB} Out/Think`,
                `${nameA} Tool/Notes/Drift`,
                `${nameB} Tool/Notes/Drift`,
            ],
            ...mainRows,
        ]),
        table([["Project", nameA, nameB], ...projectRows]),
        [statsLine(nameA, pairedA, runsA), statsLine(nameB, pairedB, runsB)].join("\n"),
    ].join("\n\n");
}
