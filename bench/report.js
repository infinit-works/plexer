/** Turns job results into the Markdown tables that are printed and committed. */
import { CORPUS } from "./corpus.js";
import { loadDrift, scoreDrift } from "./drift.js";
import { SIZES } from "./retrieval.js";
import { bootstrapRange, mean, quantile } from "./stats.js";

const percent = (x) => (x === null || x === undefined || Number.isNaN(x) ? "–" : `${(100 * x).toFixed(0)}%`);
const table = (head, rows) => [head, head.map((_, i) => (i ? "--:" : ":--")), ...rows].map((cells) => `| ${cells.join(" | ")} |`).join("\n");
const unique = (xs) => [...new Set(xs)];
const time = (ms) => (ms === Infinity || ms === null ? "never" : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);

const range = (xs) => bootstrapRange(xs, mean).map((x) => Math.round(100 * x)).join("–");

function graphTables(jobs) {
    const byProject = unique(jobs.map((j) => j.project)), tools = unique(jobs.map((j) => j.tool));
    const at = (project, tool) => jobs.find((j) => j.project === project && j.tool === tool)?.result;
    const cells = (s, spread) => (s ? `${percent(s.f1)} (${percent(s.precision)} right, ${percent(s.recall)} found)${spread ? ` ±${Math.round(50 * (spread[1] - spread[0]))}` : ""}` : "–");
    const rows = (level) => byProject.map((project) => [`${project} (${CORPUS[project].lang})`, ...tools.map((tool) => cells(at(project, tool)?.[level], level === "file" && at(project, tool)?.spread))]);
    // Plexer's author owns the Luau projects, so they stay out of the average.
    const averaged = byProject.filter((project) => CORPUS[project].lang !== "luau");
    const average = (level) => ["**mean without Luau**", ...tools.map((tool) => { const all = averaged.map((p) => at(p, tool)?.[level].f1).filter((x) => x !== undefined); return `**${percent(mean(all))}**${all.length > 1 ? ` (${range(all)})` : ""}`; })];
    return `### Graph: which files use a definition?\n\n${table(["project", ...tools], [...rows("file"), average("file")])}\n\n### Graph: which functions use it?\n\n${table(["project", ...tools], [...rows("function"), average("function")])}`;
}

function retrievalTable(jobs) {
    const tools = unique(jobs.map((j) => j.tool)), projects = unique(jobs.map((j) => j.project)), out = [];
    for (const named of [false, true]) {
        const rows = [];
        for (const tool of tools) {
            const all = jobs.filter((j) => j.tool === tool).flatMap((j) => j.result.map((row) => ({ ...row, project: j.project })));
            for (const search of unique(all.map((row) => row.search))) {
                const mine = all.filter((row) => row.search === search && row.named === named);
                if (!mine.length) continue;
                rows.push([`${tool} \`${search}\`${mine[0].shipped ? "" : " (alternative)"}`, ...SIZES.map((_, i) => `${percent(mean(mine.map((r) => r.shown[i])))} (${range(mine.map((r) => r.shown[i]))})`), ...projects.map((p) => percent(mean(mine.filter((r) => r.project === p).map((r) => r.shown[2])))), percent(mean(mine.map((r) => r.whole))), `${(mean(mine.map((r) => r.bytes)) / 1024).toFixed(1)} KB`]);
            }
        }
        const count = jobs.filter((j) => j.tool === tools[0]).flatMap((j) => j.result).filter((r) => r.shipped && r.named === named).length;
        out.push(`### Retrieval: ${count} requests that ${named ? "name the code (easy)" : "do not name the code (main score)"}\n\n${table(["tool", ...SIZES.map((s) => `in ${s / 1024} KB`), ...projects.map((p) => `${p}, 8 KB`), "whole answer", "answer size"], rows)}`);
    }
    return out.join("\n\n");
}

function offTopicTable(jobs) {
    const rows = unique(jobs.map((j) => j.tool)).map((tool) => { const all = jobs.filter((j) => j.tool === tool).flatMap((j) => j.result); return [tool, `${all.filter((r) => !r.named).length} of ${all.length}`, mean(all.map((r) => r.named)).toFixed(1), `${(mean(all.map((r) => r.bytes)) / 1024).toFixed(1)} KB`]; });
    return `### Retrieval: requests that have nothing to do with the project\n\n${table(["tool", "named no code", "code files named", "answer size"], rows)}`;
}

function driftTables(jobs) {
    const rowsOf = (tool) => jobs.filter((j) => j.tool === tool).flatMap((j) => j.result.map((row) => ({ ...row, project: j.project })));
    const rows = rowsOf("plexer"), older = rowsOf("baseline"), projects = unique(jobs.map((j) => j.project));
    const fields = { claimed: "Plexer's explicit warnings", linked: "Plexer, any file it lists", search: "search for names no longer declared" };
    const line = (list, field, label) => {
        const s = scoreDrift(list, field);
        const spread = (key) => { const [low, high] = bootstrapRange(list, (drawn) => scoreDrift(drawn, field)[key] ?? 0, 400); return ` (${Math.round(100 * low)}–${Math.round(100 * high)})`; };
        return [label, s.broke ? `${s.warned} of ${s.broke}${spread("warnedShare")}` : "–", s.precision === null ? "–" : percent(s.precision) + spread("precision"), percent(s.recall), s.quiet ? `${s.alarms} of ${s.quiet}` : "–", ...projects.map((project) => { const p = scoreDrift(list.filter((r) => r.project === project), field); return p.broke ? `${p.warned}/${p.broke}` : "–"; })];
    };
    const score = (keep) => [
        ...Object.entries(fields).map(([field, label]) => line(rows.filter(keep), field, label)),
        ...(older.length ? [line(older.filter(keep), "claimed", "older Plexer's explicit warnings")] : []),
    ];
    const head = ["", "breaking edits caught", "named files that broke", "broken files named", "alarms on edits that broke nothing", ...projects.map((p) => `caught, ${p}`)];
    const isReal = (r) => r.kind === "real", isText = (r) => r.kind === "text", isMade = (r) => !isReal(r) && !isText(r);
    const real = rows.filter(isReal), text = rows.filter(isText), made = rows.filter(isMade);
    const kinds = unique(made.filter((r) => !r.harmless).map((r) => r.kind));
    const perKind = kinds.map((kind) => [kind, ...projects.map((project) => { const s = scoreDrift(made.filter((r) => r.kind === kind && r.project === project), "claimed"); return s.broke ? `${s.warned}/${s.broke}` : made.some((r) => r.kind === kind && r.project === project) ? "broke nothing" : "–"; })]);
    const quiet = rows.filter((r) => !r.broken.length && !r.unsure.length && !r.ownErrors), sizes = rows.map((r) => r.bytes);
    const history = projects.map((project) => { const { searched, broken, unreadable } = loadDrift(project); return `${project} ${broken} of ${searched}${unreadable ? ` (${unreadable} commits could not be checked)` : ""}`; });
    const notes = `Real edits that break another file are rare, so every one found was kept, but only 40 per project of the others: ${history.join(", ")}. Half of Plexer's notes are under ${quantile(sizes, 0.5)} bytes and 95% under ${Math.round(quantile(sizes, 0.95))}. It wrote something on ${quiet.filter((r) => r.bytes).length} of ${quiet.length} edits that broke nothing. ${rows.reduce((sum, r) => sum + r.unjudged, 0)} warnings named files that no checker covers.`;
    return [`### Drift: ${real.length} real edits from project history\n\n${notes}\n\n${table(head, score(isReal))}`, `### Drift: ${made.length} generated edits\n\n${table(head, score(isMade))}`, ...(text.length ? [`### Drift: ${text.length} real edits to settings, flags, routes and names used in text\n\n${table(head, score(isText))}`] : []), `### Drift: explicit warnings by kind of edit\n\n${table(["edit", ...projects], perKind)}`].join("\n\n");
}

function speedTable(jobs) {
    const steps = { build: "first index", ask: "one question", fresh: "answer correct after an edit", served: "question to a running server*", hook: "post-edit hook" };
    return `### Speed: typical time (slowest 5%)\n\n${table(["project", "tool", ...Object.values(steps), "peak memory"], jobs.flatMap(({ project, result }) => Object.entries(result).map(([tool, r]) => [project, tool, ...Object.keys(steps).map((step) => (r[step] ? `${time(r[step].p50)} (${time(r[step].p95)})` : "–")), `${r.build.mb} MB`])))}\n\n\\* Plexer's server has no explore, so this is ask, a shorter answer. codegraph runs codegraph_explore and codebase-memory search_graph.`;
}

export function renderReport(results, { seconds, sealed }) {
    const of = (suite) => results.filter((job) => job.suite === suite), parts = [];
    const spent = unique(results.map((job) => job.suite)).map((suite) => `${suite} ${of(suite).reduce((sum, job) => sum + job.seconds, 0)} s`).join(", ");
    if (of("graph").length) parts.push(graphTables(of("graph")));
    if (of("retrieval").length) parts.push(retrievalTable(of("retrieval")));
    if (of("offtopic").length) parts.push(offTopicTable(of("offtopic")));
    if (of("drift").length) parts.push(driftTables(of("drift")));
    if (of("speed").length) parts.push(speedTable(of("speed")));
    return `${sealed ? "Sealed projects." : "Tuning projects."} ${seconds} s (all processes together: ${spent}).\n\n${parts.join("\n\n")}\n`;
}
