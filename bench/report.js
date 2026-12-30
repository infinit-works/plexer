/** Turns job results into the Markdown report that is printed and committed. */
import { CORPUS } from "./corpus.js";
import { loadDrift, scoreDrift, WAYS } from "./drift.js";
import { summary as graphSummary } from "./graph.js";
import { SIZES } from "./retrieval.js";
import { bootstrapRange, mean, quantile, seededRng } from "./stats.js";
import { TOOLS } from "./tools/index.js";
import { BASELINE } from "./tools/plexer.js";

const percent = (x) => (x === null || x === undefined || Number.isNaN(x) ? "–" : `${(100 * x).toFixed(0)}%`);
const table = (head, rows) =>
    [head, head.map((_, i) => (i ? "--:" : ":--")), ...rows].map((cells) => `| ${cells.join(" | ")} |`).join("\n");
const unique = (xs) => [...new Set(xs)];
const time = (ms) =>
    ms === Infinity || ms === null ? "never" : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;

const SMALL_SAMPLE = 6;
const formatRange = ([low, high]) => [low, high].map((x) => Math.round(100 * x)).join("–");
const minMax = (xs) => [Math.min(...xs), Math.max(...xs)];

/** 95% range of a mean; falls back to min-max when there are <= 6 items so small project sets are not resampled noisily. */
export const range = (xs) => formatRange(xs.length <= SMALL_SAMPLE ? minMax(xs) : bootstrapRange(xs, mean));

/**
 * 95% range of a macro-average across a fixed set of projects by resampling definitions inside each project.
 * Keeps project composition fixed instead of resampling 4-6 project means.
 */
export function hierarchicalRange(projectRows, metricOf = (drawn) => graphSummary(drawn).f1, draws = 400) {
    const active = projectRows.filter((rows) => rows?.length);
    if (!active.length) return [0, 0];
    const random = seededRng(7);
    const results = Array.from({ length: draws }, () =>
        mean(active.map((rows) => metricOf(rows.map(() => rows[Math.floor(random() * rows.length)])))),
    ).sort((a, b) => a - b);
    return [results[Math.floor(draws * 0.025)], results[Math.floor(draws * 0.975)]];
}

/** Formats the interval for a macro-average across projects: hierarchical definition bootstrap when rows exist, else min-max for <= 6 projects. */
export function macroInterval(values, projectRows = null) {
    if (values.length <= 1) return "";
    if (values.length <= SMALL_SAMPLE) {
        if (projectRows && projectRows.length === values.length && projectRows.every((rows) => rows?.length))
            return ` (${formatRange(hierarchicalRange(projectRows))})`;
        return ` (${formatRange(minMax(values))} min–max)`;
    }
    return ` (${formatRange(bootstrapRange(values, mean))})`;
}

/** The names used in the tables. */
const LABEL = { plexer: "Plexer", baseline: `Plexer ${BASELINE}`, text: "no graph" };
const label = (tool) => LABEL[tool] ?? tool;

/** One line per main score, losses first: Plexer as shipped against the best other tool, at whichever setting suits that tool best. */
function summary(of) {
    const rivals = (jobs) => unique(jobs.map((j) => j.tool)).filter((tool) => !["plexer", "baseline"].includes(tool)),
        lines = [];
    const add = (what, ours, others) => {
        if (ours === null || ours === undefined || Number.isNaN(ours)) return;
        const valid = others.filter(([val]) => val !== null && val !== undefined && !Number.isNaN(val));
        const [best] = valid.sort((a, b) => b[0] - a[0]);
        if (best) lines.push([ours - best[0], [what, percent(ours), `${percent(best[0])}, ${best[1]}`]]);
    };
    const compareAnswers = (what, jobs, keep, valueOf) => {
        const score = (tool, search) =>
            mean(
                jobs
                    .filter((j) => j.tool === tool)
                    .flatMap((j) => j.result)
                    .filter((r) => r.search === search && keep(r))
                    .map(valueOf)
                    .filter((v) => v !== null && v !== undefined),
            );
        const searches = (tool) =>
            unique(jobs.filter((j) => j.tool === tool).flatMap((j) => j.result.map((r) => r.search)));
        add(
            what,
            score("plexer", TOOLS.plexer.defaultSearch),
            rivals(jobs).flatMap((tool) =>
                searches(tool).map((search) => [score(tool, search), `${label(tool)} \`${search}\``]),
            ),
        );
    };
    const graph = of("graph"),
        asked = of("retrieval"),
        plain = of("plain"),
        edits = of("drift")
            .filter((j) => j.tool === "plexer")
            .flatMap((j) => j.result)
            .filter((r) => r.by === "tool");
    for (const lang of ["", "luau"]) {
        const some = graph.filter((j) => (CORPUS[j.project].lang === "luau") === Boolean(lang));
        const score = (tool) => mean(some.filter((j) => j.tool === tool).map((j) => j.result.file.f1));
        if (some.length)
            add(
                `Files that use a definition${lang ? ", Luau" : ""}`,
                score("plexer"),
                rivals(some).map((tool) => [score(tool), label(tool)]),
            );
    }
    const nonLuau = graph.filter((j) => CORPUS[j.project].lang !== "luau");
    if (nonLuau.length) {
        const valScore = (tool) =>
            mean(nonLuau.filter((j) => j.tool === tool && j.result.values?.all > 0).map((j) => j.result.values.f1));
        add(
            "Module-level values (file-level F1)",
            valScore("plexer"),
            rivals(nonLuau).map((tool) => [valScore(tool), label(tool)]),
        );
        const allDefScore = (tool) =>
            mean(
                nonLuau.filter((j) => j.tool === tool && j.result.all?.file?.all > 0).map((j) => j.result.all.file.f1),
            );
        add(
            "All definitions including module-level values (file-level F1)",
            allDefScore("plexer"),
            rivals(nonLuau).map((tool) => [allDefScore(tool), label(tool)]),
        );
    }
    if (asked.length) {
        for (const named of [false, true])
            for (const [idx, size] of SIZES.entries())
                compareAnswers(
                    `Code to change named or printed in ${size / 1024} KB, request ${named ? "names it" : "does not name it"}`,
                    asked,
                    (r) => r.named === named,
                    (r) => r.shown[idx],
                );
        for (const [idx, size] of SIZES.entries())
            compareAnswers(
                `Code-ready (>=50% source) in ${size / 1024} KB, request does not name it`,
                asked,
                (r) => !r.named && Array.isArray(r.codeReady),
                (r) => r.codeReady[idx],
            );
        compareAnswers(
            "Source of the code to change printed in 8 KB, request does not name it",
            asked,
            (r) => !r.named,
            (r) => r.printed,
        );
    }
    if (plain.length) {
        for (const [idx, size] of SIZES.entries())
            compareAnswers(
                `Everyday questions with a right place named or printed in ${size / 1024} KB`,
                plain,
                (r) => r.kind,
                (r) => r.shown[idx],
            );
        compareAnswers(
            "Everyday questions with a right place printed in 8 KB",
            plain,
            (r) => r.kind,
            (r) => r.printed,
        );
        compareAnswers(
            "Unrelated requests that named no code",
            plain,
            (r) => !r.kind,
            (r) => Number(!r.named),
        );
    }
    if (edits.length)
        for (const [what, keep] of [
            ["Real", (r) => r.kind === "real"],
            ["Generated", (r) => !["real", "text"].includes(r.kind)],
        ]) {
            const some = edits.filter(keep),
                [ours, search] = ["claimed", "touched"].map((field) => scoreDrift(some, field)),
                other = "search for names on changed declarations";
            lines.push([
                ours.warnedShare - search.warnedShare,
                [
                    `${what} breaking edits that get a warning`,
                    percent(ours.warnedShare),
                    `${percent(search.warnedShare)}, ${other}`,
                ],
            ]);
            lines.push([
                ours.precision - search.precision,
                [
                    `Files named for ${what.toLowerCase()} edits that really broke`,
                    percent(ours.precision),
                    `${percent(search.precision)}, ${other}`,
                ],
            ]);
        }
    if (lines.length < 2 || !rivals(graph).length) return [];
    return [
        `### Where Plexer loses, and where it wins\n\n${table(
            ["", "Plexer", "best other"],
            lines.sort((a, b) => a[0] - b[0]).map(([, cells]) => cells),
        )}`,
    ];
}

function graphTables(jobs) {
    const byProject = unique(jobs.map((j) => j.project)),
        tools = unique(jobs.map((j) => j.tool));
    const at = (project, tool) => jobs.find((j) => j.project === project && j.tool === tool)?.result;
    const cells = (s, spread) =>
        s && (s.all === undefined || s.all > 0)
            ? `${percent(s.f1)} (${percent(s.precision)} right, ${percent(s.recall)} found)${spread ? ` ±${Math.round(50 * (spread[1] - spread[0]))}` : ""}`
            : "–";
    const rows = (pick, withSpread = false) =>
        byProject.map((project) => [
            `${project} (${CORPUS[project].lang})`,
            ...tools.map((tool) => {
                const res = at(project, tool);
                return cells(pick(res), withSpread && res?.spread);
            }),
        ]);
    // Plexer's author owns the Luau projects, so they stay out of the average.
    const averaged = byProject.filter((project) => CORPUS[project].lang !== "luau");
    const average = (pick, pickRows) => [
        "**mean without Luau**",
        ...tools.map((tool) => {
            const entries = averaged
                .map((p) => at(p, tool))
                .filter((res) => {
                    const s = pick(res);
                    return s && (s.all === undefined || s.all > 0);
                });
            const all = entries.map((res) => pick(res).f1);
            if (!all.length) return "–";
            const perProjectRows = pickRows ? entries.map(pickRows) : null;
            return `**${percent(mean(all))}**${macroInterval(all, perProjectRows)}`;
        }),
    ];
    const kinds = {
        calls: "calls",
        types: "uses of types",
        "repeated names": "names defined more than once",
        "module-level values": "uses of module-level values",
    };
    const found = Object.entries(kinds).map(([kind, text]) => [
        text,
        ...tools.map((tool) => {
            const all = averaged.map((p) => at(p, tool)?.strata[kind]).filter(Boolean),
                sum = (key) => all.reduce((n, s) => n + s[key], 0);
            return percent(sum("hit") / sum("all"));
        }),
    ]);
    const names = tools.map(label);
    const hasValues = jobs.some((j) => j.result.values?.all > 0);
    const hasAllDefs = jobs.some((j) => j.result.all?.file?.all > 0);
    const sections = [
        `### Graph: which files use a definition?\n\n${table(
            ["project", ...names],
            [
                ...rows((r) => r?.file, true),
                average(
                    (r) => r?.file,
                    (r) => r?.defRows?.file,
                ),
            ],
        )}`,
        `### Graph: which functions use it?\n\n${table(
            ["project", ...names],
            [
                ...rows((r) => r?.function),
                average(
                    (r) => r?.function,
                    (r) => r?.defRows?.function,
                ),
            ],
        )}`,
        ...(hasValues
            ? [
                  `### Graph: module-level values (file-level F1)\n\n${table(
                      ["project", ...names],
                      [
                          ...rows((r) => r?.values),
                          average(
                              (r) => r?.values,
                              (r) => r?.defRows?.values,
                          ),
                      ],
                  )}`,
              ]
            : []),
        ...(hasAllDefs
            ? [
                  `### Graph: all definitions including module-level values (file-level F1)\n\n${table(
                      ["project", ...names],
                      [
                          ...rows((r) => r?.all?.file),
                          average(
                              (r) => r?.all?.file,
                              (r) => r?.defRows?.all,
                          ),
                      ],
                  )}`,
              ]
            : []),
        `### Graph: share of files found, by kind of use, without Luau\n\n${table(["", ...names], found)}`,
    ];
    return sections.join("\n\n");
}

function retrievalTable(jobs) {
    const tools = unique(jobs.map((j) => j.tool)),
        projects = unique(jobs.map((j) => j.project)),
        out = [];
    for (const named of [false, true]) {
        const rows = [];
        for (const tool of tools) {
            const all = jobs
                .filter((j) => j.tool === tool)
                .flatMap((j) => j.result.map((row) => ({ ...row, project: j.project })));
            for (const search of unique(all.map((row) => row.search))) {
                const mine = all.filter((row) => row.search === search && row.named === named);
                if (!mine.length) continue;
                const ready = mine.some((r) => Array.isArray(r.codeReady))
                    ? SIZES.map((_, i) =>
                          percent(mean(mine.map((r) => r.codeReady?.[i]).filter((v) => v !== undefined))),
                      ).join(" / ")
                    : "–";
                rows.push([
                    `${label(tool)} \`${search}\`${mine[0].shipped ? "" : " (alternative)"}`,
                    ...SIZES.map(
                        (_, i) =>
                            `${percent(mean(mine.map((r) => r.shown[i])))} (${range(mine.map((r) => r.shown[i]))})`,
                    ),
                    ready,
                    ...projects.map((p) => percent(mean(mine.filter((r) => r.project === p).map((r) => r.shown[2])))),
                    percent(mean(mine.map((r) => r.printed))),
                    percent(mean(mine.map((r) => r.whole))),
                    `${(mean(mine.map((r) => r.bytes)) / 1024).toFixed(1)} KB`,
                ]);
            }
        }
        const asked = jobs.filter((j) => j.tool === tools[0]).flatMap((j) => j.result),
            count = asked.filter((r) => r.search === asked[0].search && r.named === named).length;
        out.push(
            `### Retrieval: ${count} requests that ${named ? "name the code (easy)" : "do not name the code (main score)"}\n\n${table(["tool", ...SIZES.map((s) => `in ${s / 1024} KB`), "code-ready (2/4/8 KB)", ...projects.map((p) => `${p}, 8 KB`), "source printed, 8 KB", "whole answer", "answer size"], rows)}`,
        );
    }
    return out.join("\n\n");
}

function plainTables(jobs) {
    const tools = unique(jobs.map((j) => j.tool)),
        projects = unique(jobs.map((j) => j.project));
    const all = jobs.flatMap((j) => j.result.map((row) => ({ ...row, project: j.project, tool: j.tool })));
    const searches = tools.flatMap((tool) =>
        unique(all.filter((r) => r.tool === tool).map((r) => r.search)).map((search) => ({
            name: `${label(tool)} \`${search}\``,
            rows: all.filter((r) => r.tool === tool && r.search === search),
        })),
    );
    const kinds = unique(all.map((r) => r.kind).filter(Boolean)),
        size = (rows) => `${(mean(rows.map((r) => r.bytes)) / 1024).toFixed(1)} KB`;
    const asked = searches.map(({ name, rows }) => {
        const mine = rows.filter((r) => r.kind),
            shown = (some) => percent(mean(some.map((r) => r.shown[2]))),
            ready = mine.some((r) => Array.isArray(r.codeReady))
                ? SIZES.map((_, i) =>
                      percent(mean(mine.map((r) => r.codeReady?.[i]).filter((v) => v !== undefined))),
                  ).join(" / ")
                : "–";
        return [
            name,
            ...SIZES.map(
                (_, i) => `${percent(mean(mine.map((r) => r.shown[i])))} (${range(mine.map((r) => r.shown[i]))})`,
            ),
            ready,
            ...projects.map((p) => shown(mine.filter((r) => r.project === p))),
            ...kinds.map((kind) => shown(mine.filter((r) => r.kind === kind))),
            percent(mean(mine.map((r) => r.printed))),
            size(mine),
        ];
    });
    const unrelated = searches.map(({ name, rows }) => {
        const mine = rows.filter((r) => !r.kind);
        return [
            name,
            `${mine.filter((r) => !r.named).length} of ${mine.length}`,
            mean(mine.map((r) => r.named)).toFixed(1),
            size(mine),
            `${mine.filter((r) => r.bytes < 1024).length} of ${mine.length}`,
        ];
    });
    const count = all.filter((r) => r.kind && r.tool === tools[0] && r.search === all[0].search).length;
    return `### Retrieval: ${count} everyday questions, one right place is enough\n\n${table(["tool", ...SIZES.map((s) => `in ${s / 1024} KB`), "code-ready (2/4/8 KB)", ...projects.map((p) => `${p}, 8 KB`), ...kinds.map((k) => `${k}, 8 KB`), "declaration printed, 8 KB", "answer size"], asked)}\n\n### Retrieval: requests that have nothing to do with the project\n\nPrimary score: **named no code** (a short answer that still names unrelated code files fails).\n\n${table(["tool", "named no code", "code files named", "answer size", "under 1 KB (secondary)"], unrelated)}`;
}

function driftTables(jobs) {
    const rowsOf = (tool) =>
        jobs.filter((j) => j.tool === tool).flatMap((j) => j.result.map((row) => ({ ...row, project: j.project })));
    const byAnyWay = rowsOf("plexer"),
        rows = byAnyWay.filter((r) => r.by === "tool"),
        older = rowsOf("baseline").filter((r) => r.by === "tool"),
        projects = unique(jobs.map((j) => j.project));
    const fields = {
        claimed: "Plexer's explicit warnings",
        linked: "Plexer, any file it lists",
        search: "search for names no longer declared",
        touched: "search for names on changed declarations",
    };
    const line = (list, field, label) => {
        const s = scoreDrift(list, field);
        const spread = (key) => {
            const [low, high] = bootstrapRange(list, (drawn) => scoreDrift(drawn, field)[key] ?? 0, 400);
            return ` (${Math.round(100 * low)}–${Math.round(100 * high)}%)`;
        };
        return [
            label,
            s.broke ? `${s.warned} of ${s.broke}${spread("warnedShare")}` : "–",
            s.precision === null ? "–" : percent(s.precision) + spread("precision"),
            percent(s.recall),
            s.quiet ? `${s.alarms} of ${s.quiet}` : "–",
            ...projects.map((project) => {
                const p = scoreDrift(
                    list.filter((r) => r.project === project),
                    field,
                );
                return p.broke ? `${p.warned}/${p.broke}` : "–";
            }),
        ];
    };
    const score = (keep) => [
        ...Object.entries(fields).map(([field, label]) => line(rows.filter(keep), field, label)),
        ...(older.length ? [line(older.filter(keep), "claimed", `${label("baseline")}, explicit warnings`)] : []),
    ];
    const head = [
        "",
        "breaking edits caught",
        "named files that broke",
        "broken files named",
        "alarms on edits that broke nothing",
        ...projects.map((p) => `caught, ${p}`),
    ];
    const isReal = (r) => r.kind === "real",
        isText = (r) => r.kind === "text",
        isMade = (r) => !isReal(r) && !isText(r);
    const real = rows.filter(isReal),
        text = rows.filter(isText),
        made = rows.filter(isMade);
    const kinds = unique(made.filter((r) => !r.harmless).map((r) => r.kind));
    const perKind = kinds.map((kind) => [
        kind,
        ...projects.map((project) => {
            const s = scoreDrift(
                made.filter((r) => r.kind === kind && r.project === project),
                "claimed",
            );
            return s.broke
                ? `${s.warned}/${s.broke}`
                : made.some((r) => r.kind === kind && r.project === project)
                  ? "broke nothing"
                  : "–";
        }),
    ]);
    const quiet = real.filter((r) => !r.broken.length && !r.unsure.length && !r.ownErrors),
        sizes = rows.map((r) => r.bytes).filter(Boolean);
    const neither =
        rows.filter((r) => !r.broken.length).length -
        rows.filter((r) => !r.broken.length && !r.unsure.length && !r.ownErrors).length;
    const history = projects.map((project) => {
        const { searched, broken, unreadable } = loadDrift(project);
        return `${project} ${broken} of ${searched}${unreadable ? ` (${unreadable} commits could not be checked)` : ""}`;
    });
    const notes = [
        'Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit.',
        `Breaking edits are rare: ${history.join(", ")} edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others.`,
        `Plexer wrote something on ${rows.filter((r) => r.bytes).length} of all ${rows.length} edits below. Half of those notes are under ${Math.round(quantile(sizes, 0.5))} bytes and 95% under ${Math.round(quantile(sizes, 0.95))}. Of the real edits that broke nothing, ${quiet.filter((r) => r.bytes).length} of ${quiet.length} got a note.`,
        `${neither} edits count neither as breaking nor as harmless, because the checker could not tell. In ${rows.filter((r) => r.ownErrors).length} edits the edited file has errors of its own, which can keep a checker from reading others. There, ${rows.filter((r) => r.ownErrors).reduce((sum, r) => sum + r.claimed.filter((file) => !r.broken.includes(file)).length, 0)} files that Plexer named and the checker did not count neither as right nor as wrong. ${rows.reduce((sum, r) => sum + r.unjudged, 0)} warnings named files that no checker covers.`,
    ].join(" ");
    const wayLabel = {
        tool: "the edit tool (Claude)",
        script: "a script (Claude)",
        "script and tests": "a script and tests (Claude)",
        "agy-tool": "Antigravity edit tool",
        "agy-script": "Antigravity shell script",
    };
    return [
        `### Drift: ${real.length} real edits from project history\n\n${notes}\n\n${table(head, score(isReal))}`,
        `### Drift: ${made.length} generated edits\n\n${table(head, score(isMade))}`,
        `### Drift: by edit method and host (Claude vs Antigravity)\n\nPlexer's explicit final-state warnings. "And tests" means that the command ran on until Plexer had read the new code. Antigravity replays \`agy-pre-invocation\` -> \`agy-pre-tool\` -> \`agy-post-tool\` -> \`agy-pre-invocation\` -> \`agy-stop\` without \`originalFile\`.\n\n${table(
            head,
            [
                ["real", isReal],
                ["generated", isMade],
            ].flatMap(([kind, keep]) =>
                WAYS.filter((by) => byAnyWay.some((r) => r.by === by)).map((by) =>
                    line(
                        byAnyWay.filter((r) => r.by === by && keep(r)),
                        "claimed",
                        `${kind}, by ${wayLabel[by] ?? by}`,
                    ),
                ),
            ),
        )}`,
        ...(text.length
            ? [
                  `### Drift: ${text.length} real edits to settings, flags, routes and names used in text\n\n${table(head, score(isText))}`,
              ]
            : []),
        `### Drift: explicit warnings by kind of edit\n\n${table(["edit", ...projects], perKind)}`,
    ].join("\n\n");
}

function speedTable(jobs) {
    const coreSteps = {
        build: "first index",
        ask: "one question, from the shell",
        fresh: "answer correct after an edit",
        served: "question to a running server*",
    };
    const hookSteps = {
        promptHook: "Claude prompt",
        hook: "Claude edit (add)",
        inside: "Claude edit (inside)",
        rename: "Claude edit (rename)",
        large: "Claude edit (largest file)",
        stopHook: "Claude stop",
        agyPreInvocation: "Antigravity pre-invocation",
        agyPostTool: "Antigravity post-tool",
        agyStop: "Antigravity stop",
    };
    const formatStep = (step, metric) => {
        if (!metric) return "–";
        const extra = step === "served" && metric.kb !== undefined ? `, ${metric.kb.toFixed(1)} KB` : "";
        return `${time(metric.p50)} (${time(metric.slowest)}${extra})`;
    };
    const core = table(
        ["project", "tool", ...Object.values(coreSteps), "peak memory while indexing"],
        jobs.flatMap(({ project, result }) =>
            Object.entries(result).map(([tool, r]) => [
                project,
                label(tool),
                ...Object.keys(coreSteps).map((step) => formatStep(step, r[step])),
                `${r.build.mb} MB`,
            ]),
        ),
    );
    const hookRows = jobs.flatMap(({ project, result }) =>
        Object.entries(result)
            .filter(([, r]) => Object.keys(hookSteps).some((step) => r[step]))
            .map(([tool, r]) => [
                project,
                label(tool),
                ...Object.keys(hookSteps).map((step) => formatStep(step, r[step])),
            ]),
    );
    const hooksSection = hookRows.length
        ? `\n\n### Speed: hook timings, typical time (slowest run)\n\n${table(["project", "tool", ...Object.values(hookSteps)], hookRows)}`
        : "";
    return `### Speed: typical time (slowest run)\n\n${core}${hooksSection}\n\nRuns per cell: 5 first indexes, 10 questions, 5 edits, 20 post-edit hooks, 10 prompt/stop hooks. The slowest run varies a lot, even between two copies of the same Plexer.\n\n- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.\n- **After an edit**, Plexer runs \`callers\`, which refreshes the index. codegraph runs \`sync\` and \`callers\`; codebase-memory \`index_repository\` and \`trace_path\`. In a session their servers can also watch the files themselves.\n- **\\* Running server:** median output size in KB is shown alongside latency because each server returns a different payload size (Plexer \`explore\`, codegraph \`codegraph_explore\`, codebase-memory \`search_graph\`).`;
}

function shadowTables(jobs) {
    const rows = jobs.map(({ project, result }) => {
        const lang = CORPUS[project]?.lang ?? result.checker?.lang ?? "";
        const checker = result.checker?.version ?? result.checker?.tool ?? "–";
        const s = result.staticOnly;
        const c = result.combined;
        const editLift = (c?.warned ?? 0) - (s?.warned ?? 0);
        const editLiftTag = editLift > 0 ? ` (+${editLift})` : editLift < 0 ? ` (${editLift})` : "";
        const fileLift = (c?.right ?? 0) - (s?.right ?? 0);
        const fileLiftTag = fileLift > 0 ? ` (+${fileLift})` : fileLift < 0 ? ` (${fileLift})` : "";
        const lat = result.latencyMs;
        const sync = result.hookSyncMs;
        const latCell =
            lat?.p50 != null
                ? `${time(lat.p50)} / ${time(lat.p95)}${lat.timeouts ? ` (${lat.timeouts} timeout)` : ""}`
                : "–";
        const syncCell = sync?.p50 != null ? `${sync.p50.toFixed(1)} ms` : "–";
        return [
            lang ? `${project} (${lang})` : project,
            checker,
            syncCell,
            latCell,
            s?.broke ? `${s.warned} of ${s.broke} (${percent(s.warnedShare)})` : "–",
            c?.broke ? `${c.warned} of ${c.broke} (${percent(c.warnedShare)})${editLiftTag}` : "–",
            s?.files && c?.files ? `${percent(s.recall)} -> ${percent(c.recall)}${fileLiftTag}` : "–",
            c?.precision != null ? percent(c.precision) : "–",
            result.harmless ? `${result.harmless.shadowAlarms} of ${result.harmless.quiet}` : "–",
            result.harmless ? `${result.harmless.totalAlarms} of ${result.harmless.quiet}` : "–",
        ];
    });
    const head = [
        "project",
        "checker",
        "hook sync p50",
        "shadow p50 / p95",
        "static-only caught",
        "static + shadow caught",
        "broken files recall",
        "static + shadow precision",
        "shadow harmless FA",
        "total harmless FA",
    ];
    const note =
        "Opt-in native shadow-checker suite (`--suite shadow`). Runs isolated checkers from `~/.cache/plexer-bench/native-checkers/` asynchronously via `LspPool` + `lsp-delta.js` (`PostToolUse` + `Stop` drain) without modifying default `PATH` or `--suite drift`.";
    return `### Shadow: native type-checker lift over pure-static drift\n\n${note}\n\n${table(head, rows)}`;
}

const LEGEND = `How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.`;

export function renderReport(results, { seconds, sealed, versions = "" }) {
    const of = (suite) => results.filter((job) => job.suite === suite),
        parts = [];
    const spent = unique(results.map((job) => job.suite))
        .map((suite) => `${suite} ${of(suite).reduce((sum, job) => sum + job.seconds, 0)} s`)
        .join(", ");
    if (of("graph").length) parts.push(graphTables(of("graph")));
    if (of("retrieval").length) parts.push(retrievalTable(of("retrieval")));
    if (of("plain").length) parts.push(plainTables(of("plain")));
    if (of("drift").length) parts.push(driftTables(of("drift")));
    if (of("shadow").length) parts.push(shadowTables(of("shadow")));
    if (of("speed").length) parts.push(speedTable(of("speed")));
    return `${sealed ? "Sealed projects." : "Tuning projects."} ${seconds} s (all processes together: ${spent}).\n\n${[LEGEND, versions, ...summary(of), ...parts].filter(Boolean).join("\n\n")}\n`;
}
