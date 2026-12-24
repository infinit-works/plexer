#!/usr/bin/env node
/**
 * Offline `plexer explore` gate: does one call show the hand-traced path, inside its byte budget?
 *
 * Usage: node bench/explore-eval.js [--split train|holdout|all] [--gate] [--json] [--verbose]
 */
import { join } from "node:path";
import { ask, formatAsk } from "../src/ask/ask.js";
import { DEFAULT_EXPLORE_BUDGET_BYTES, explore } from "../src/graph/explore.js";
import { wordRe } from "../src/util/spans.js";
import { EXPLORE_TASKS, OFF_TOPIC_QUESTIONS } from "./explore-tasks.js";
import { ensureV3Bases, PLEXER_ROOT, V3_BASE_DIR } from "./v3/ensure-base.js";

const GATE = { train: 0.7, holdout: 0.7 };
const flag = (name) => process.argv.includes(name);
const option = (name, fallback) => (flag(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback);

const split = option("--split", "all");
const tasks = EXPLORE_TASKS.filter((t) => split === "all" || t.split === split);
for (const repo of new Set(tasks.map((t) => t.repo))) if (repo !== "self") ensureV3Bases({ only: repo });

const rows = tasks.map((task) => {
    const dir = task.repo === "self" ? PLEXER_ROOT : join(V3_BASE_DIR, "indexed", task.repo);
    const shown = (text) => task.goldSymbols.filter((name) => wordRe(name).test(text));
    const startedAt = performance.now();
    const result = explore(dir, task.query);
    const ms = performance.now() - startedAt;
    // The echoed question must not count as an answer.
    const answer = result.text.replace(/^# explore: .*\n/, "");
    return {
        id: task.id, split: task.split, mode: result.mode, confident: result.confident, ms: Math.round(ms), bytes: Buffer.byteLength(result.text),
        found: shown(answer).length, gold: task.goldSymbols.length, missed: task.goldSymbols.filter((name) => !wordRe(name).test(answer)),
        askFound: shown(formatAsk(ask(dir, task.query, { source: true })).split("\n").slice(1).join("\n")).length, text: result.text,
    };
});
const recall = (list, key) => list.reduce((sum, r) => sum + r[key], 0) / Math.max(1, list.reduce((sum, r) => sum + r.gold, 0));
const summary = Object.fromEntries(["train", "holdout"].map((name) => [name, rows.filter((r) => r.split === name)]).filter(([, list]) => list.length)
    .map(([name, list]) => [name, { explore: recall(list, "found"), ask: recall(list, "askFound") }]));
const overBudget = rows.filter((r) => r.bytes > DEFAULT_EXPLORE_BUDGET_BYTES);
const repoDir = (repo) => (repo === "self" ? PLEXER_ROOT : join(V3_BASE_DIR, "indexed", repo));
const falseAnswers = OFF_TOPIC_QUESTIONS.filter(([repo, query]) => explore(repoDir(repo), query).confident);
const doubted = rows.filter((r) => r.mode === "flow" && !r.confident);
const passed = !overBudget.length && !falseAnswers.length && Object.entries(summary).every(([name, s]) => s.explore >= GATE[name] && s.explore > s.ask);

if (flag("--json")) console.log(JSON.stringify({ passed, summary, falseAnswers, rows: rows.map(({ text: _text, ...row }) => row) }, null, 2));
else {
    for (const r of rows) {
        console.log(`${r.id.padEnd(4)} ${r.split.padEnd(8)} ${r.mode.padEnd(7)} explore ${r.found}/${r.gold}  ask ${r.askFound}/${r.gold}  ${String(r.bytes).padStart(5)}B ${String(r.ms).padStart(4)}ms${r.missed.length ? `  missed: ${r.missed.join(", ")}` : ""}`);
        if (flag("--verbose")) console.log(`${r.text}\n`);
    }
    for (const [name, s] of Object.entries(summary)) console.log(`${name}: explore ${(s.explore * 100).toFixed(1)}%  ask ${(s.ask * 100).toFixed(1)}%  (gate ${GATE[name] * 100}%)`);
    console.log(`hook would answer ${rows.filter((r) => r.mode === "flow").length - doubted.length}/${rows.filter((r) => r.mode === "flow").length} questions${doubted.length ? ` (not ${doubted.map((r) => r.id).join(", ")})` : ""} and ${falseAnswers.length}/${OFF_TOPIC_QUESTIONS.length} off-topic ones (gate 0)`);
    console.log(`Gate: ${passed ? "PASS" : "FAIL"}`);
}
process.exit(flag("--gate") && !passed ? 1 : 0);
