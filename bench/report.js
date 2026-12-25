/** Turns job results into the Markdown tables that are printed and committed. */
import { CORPUS } from "./corpus.js";
import { scoreDrift } from "./drift.js";
import { SIZES } from "./retrieval.js";
import { bootstrapRange, mean } from "./stats.js";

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
    const average = (level) => ["**mean**", ...tools.map((tool) => `**${percent(mean(byProject.map((p) => at(p, tool)?.[level].f1)))}**`)];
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
                rows.push([`${tool} \`${search}\`${mine[0].shipped ? "" : " (alternative)"}`, ...SIZES.map((_, i) => `${percent(mean(mine.map((r) => r.shown[i])))} (${range(mine.map((r) => r.shown[i]))})`), ...projects.map((p) => percent(mean(mine.filter((r) => r.project === p).map((r) => r.shown[2])))), `${(mean(mine.map((r) => r.bytes)) / 1024).toFixed(1)} KB`]);
            }
        }
        const count = jobs.filter((j) => j.tool === tools[0]).flatMap((j) => j.result).filter((r) => r.shipped && r.named === named).length;
        out.push(`### Retrieval: ${count} requests that ${named ? "name the code (easy)" : "do not name the code (main score)"}\n\n${table(["tool", ...SIZES.map((s) => `in ${s / 1024} KB`), ...projects.map((p) => `${p}, 8 KB`), "answer size"], rows)}`);
    }
    return out.join("\n\n");
}

function driftTables(jobs) {
    const rows = jobs.flatMap((j) => j.result.map((row) => ({ ...row, project: j.project }))), projects = unique(jobs.map((j) => j.project));
    const fields = { claimed: "Plexer's explicit warnings", linked: "Plexer, any file it lists", search: "search for vanished names" };
    const score = (list) => Object.entries(fields).map(([field, label]) => {
        const s = scoreDrift(list, field);
        return [label, `${s.warned} of ${s.broke}`, percent(s.precision), percent(s.recall), s.quiet ? `${s.alarms} of ${s.quiet}` : "–"];
    });
    const head = ["", "breaking edits caught", "named files that broke", "broken files named", "alarms on edits that broke nothing"];
    const real = rows.filter((r) => r.kind === "real"), text = rows.filter((r) => r.kind === "text"), made = rows.filter((r) => !["real", "text"].includes(r.kind));
    const kinds = unique(made.filter((r) => !r.harmless).map((r) => r.kind));
    const perKind = kinds.map((kind) => [kind, ...projects.map((project) => { const s = scoreDrift(made.filter((r) => r.kind === kind && r.project === project), "claimed"); return s.broke ? `${s.warned}/${s.broke}` : "–"; })]);
    return [`### Drift: ${real.length} real edits from project history\n\n${table(head, score(real))}`, `### Drift: ${made.length} generated edits\n\n${table(head, score(made))}`, ...(text.length ? [`### Drift: ${text.length} real edits to settings, flags, routes and names used in text\n\n${table(head, score(text))}`] : []), `### Drift: explicit warnings by kind of edit\n\n${table(["edit", ...projects], perKind)}`].join("\n\n");
}

function speedTable(jobs) {
    const steps = { build: "first index", ask: "one question", fresh: "answer correct after an edit", served: "question to a running server", hook: "post-edit hook" };
    return `### Speed: typical time (slowest 5%)\n\n${table(["project", "tool", ...Object.values(steps), "peak memory"], jobs.flatMap(({ project, result }) => Object.entries(result).map(([tool, r]) => [project, tool, ...Object.keys(steps).map((step) => (r[step] ? `${time(r[step].p50)} (${time(r[step].p95)})` : "–")), `${r.build.mb} MB`])))}`;
}

export function renderReport(results, { seconds, sealed }) {
    const of = (suite) => results.filter((job) => job.suite === suite), parts = [];
    if (of("graph").length) parts.push(graphTables(of("graph")));
    if (of("retrieval").length) parts.push(retrievalTable(of("retrieval")));
    if (of("drift").length) parts.push(driftTables(of("drift")));
    if (of("speed").length) parts.push(speedTable(of("speed")));
    return `${sealed ? "Sealed projects." : "Tuning projects."} ${seconds} s.\n\n${parts.join("\n\n")}\n`;
}
