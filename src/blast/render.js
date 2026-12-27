import { formatBreaks, uncheckedNote } from "./breaks.js";
import { fileReader, impactedEvidence, plural, reachTerms } from "./evidence.js";
import { MAX_REVIEWERS, mention, sinceLabel } from "./owners.js";

const MAX_MODULE_BOXES = 5;
const MAX_TABLE_ROWS = 6;
const MAX_SYMBOLS_LISTED = 60;
const MAX_OWNER_ROWS = 8;
const MAX_TEXT_REPORT_SYMBOLS = 60;
const MAX_TEXT_REPORT_BYTES = 8192;
const MAX_BREAKS_BYTES = 2000,
    MAX_TESTS_LISTED = 10;

const VIZ = {
    reachedFill: "#D9EDF3",
    reachedStroke: "#3AA7C9",
    reachedInk: "#0E313C",
    tailFill: "#EEF2F3",
    tailStroke: "#9AA4A9",
    tailInk: "#3A4247",
};
const TEST_GLYPH = { changed: "✓", stale: "⚠", none: "✗", na: "–" };

const escapeHtml = (text) =>
    String(text ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
const escapeMdCell = (text) => escapeHtml(text).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
const escapeLabel = (text) =>
    String(text ?? "")
        .replace(/%%/g, "%\u200b%")
        .replace(/&/g, "#amp;")
        .replace(/"/g, "#quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/[`|[\]{}()]/g, (ch) => `#${ch.charCodeAt(0)};`)
        .replace(/\r?\n/g, " ");
const label = (...lines) => `"${lines.map(escapeLabel).join("<br/>")}"`;
const fenceFor = (text) => {
    const matches = String(text ?? "").match(/`+/g);
    const maxLen = matches ? Math.max(...matches.map((m) => m.length)) : 2;
    return "`".repeat(Math.max(3, maxLen + 1));
};
const depthLabel = (depth) => (Number.isFinite(depth) ? `depth ${depth}` : "full closure");
const totalSymbols = (mods) => mods.reduce((n, m) => n + m.symbols.length, 0);
const coChangePct = (c) => Math.round((c.couplingRatio ?? (c.totalCommits ? c.coCommits / c.totalCommits : 0)) * 100);
const formatCoChangeCounts = (c) =>
    c.totalCommits > 0
        ? `${c.coCommits}/${c.totalCommits} (${coChangePct(c)}%)`
        : `${c.coCommits} shared (${coChangePct(c)}%)`;

export function mermaidDiagram(r) {
    const shown = r.modules.slice(0, MAX_MODULE_BOXES);
    if (shown.length === 0) return null;
    const hidden = r.modules.slice(MAX_MODULE_BOXES);
    const lines = [
        "flowchart TB",
        ...shown.map((m, i) => `  A${i}((${label(m.label, plural(m.symbols.length, "symbol"))}))`),
    ];
    if (hidden.length > 0) {
        lines.push(`  AX((${label(plural(hidden.length, "smaller area"), plural(totalSymbols(hidden), "symbol"))}))`);
    }
    lines.push(
        `  classDef reached fill:${VIZ.reachedFill},stroke:${VIZ.reachedStroke},stroke-width:1.5px,color:${VIZ.reachedInk};`,
        `  class ${shown.map((_, i) => `A${i}`).join(",")} reached;`,
    );
    if (hidden.length > 0) {
        lines.push(
            `  classDef tail fill:${VIZ.tailFill},stroke:${VIZ.tailStroke},stroke-width:1px,color:${VIZ.tailInk};`,
            "  class AX tail;",
        );
    }
    return lines.join("\n");
}

function riskSummaryLine(r, markdown = false) {
    if (!r.risk) return null;
    const { score, level, siteCount, untestedAreas, staleAreas } = r.risk;
    const bits = [`${score}/100`];
    if (siteCount > 0) bits.push(plural(siteCount, "AST site"));
    if (untestedAreas > 0) bits.push(plural(untestedAreas, "untested area"));
    else if (staleAreas > 0) bits.push(`${staleAreas} stale test area${staleAreas === 1 ? "" : "s"}`);
    return markdown
        ? `Risk: **${String(level || "low").toUpperCase()}** (${bits.join(" · ")})`
        : `  risk: ${level} (${bits.join(", ")})`;
}

/** What the diff broke, one row for each cause. */
function breaksList({ contractBreaks }) {
    if (!contractBreaks?.length) return null;
    return [
        "",
        ...formatBreaks(contractBreaks, { maxBytes: MAX_BREAKS_BYTES })
            .split("\n")
            .map((line) => `- ${escapeHtml(line)}`),
        "",
    ].join("\n");
}

function appendDetails(out, summaryHtml, rows) {
    out.push("", "<details>", `<summary>${summaryHtml}</summary>`, "", ...rows, "", "</details>");
}

function formatArtifactLinkSite(link) {
    const line = Array.isArray(link.sites) && link.sites.length > 0 ? `:L${link.sites[0]}` : "";
    const src = `${link.sourcePath ?? link.source}${line}`;
    const via = (link.hop ?? 1) >= 2 && link.via ? ` (via: ${link.via})` : "";
    if (link.direction === "out" && (link.targetPath || link.target)) {
        return `${src} → ${link.targetPath ?? link.target}${via}`;
    }
    return `${src}${via}`;
}

function formatBlastArtifactLinksText(artifactLinks) {
    if (!Array.isArray(artifactLinks) || artifactLinks.length === 0) return [];
    if (artifactLinks.length <= 3) {
        return [
            `doc/config links: ${artifactLinks.map((l) => `${formatArtifactLinkSite(l)} (${l.relation})`).join(", ")}`,
        ];
    }
    const runtime = artifactLinks.filter((l) => l.relation !== "doc_link");
    const docs = artifactLinks.filter((l) => l.relation === "doc_link");
    const out = [`doc/config links (${artifactLinks.length}):`];
    const fmtGroup = (lbl, list) =>
        `  ${lbl}: ${list.slice(0, 5).map(formatArtifactLinkSite).join(", ")}${list.length > 5 ? ` (+${list.length - 5} more)` : ""}`;
    if (runtime.length > 0) out.push(fmtGroup("configs/workflows/assets", runtime));
    if (docs.length > 0) out.push(fmtGroup("docs", docs));
    return out;
}

function appendMarkdownExtraSections(out, r) {
    if (r.artifactLinks?.length) {
        const rows = r.artifactLinks
            .slice(0, 16)
            .map((l) => `- \`${formatArtifactLinkSite(l)}\` → \`${l.targetPath ?? l.target}\` (${l.relation})`);
        if (r.artifactLinks.length > 16) rows.push(`- …${r.artifactLinks.length - 16} more`);
        appendDetails(out, `<strong>Doc/config links</strong> — ${plural(r.artifactLinks.length, "reference")}`, rows);
    }
    if (r.coChanges?.length) {
        const rows = r.coChanges.map(
            (c) =>
                `- **\`${escapeHtml(c.partner)}\`** ← \`${escapeHtml(c.source)}\` — ${formatCoChangeCounts(c)}${!c.hasStaticEdge ? " `[no static edge]`" : ""}`,
        );
        appendDetails(
            out,
            `<strong>Co-change warnings (untouched partners)</strong> — ${plural(r.coChanges.length, "file")}`,
            rows,
        );
    }
    if (r.layerViolations?.length) {
        const rows = r.layerViolations.map(
            (v) =>
                `- **\`${escapeHtml(v.sourceFile)}\`** → **\`${escapeHtml(v.targetFile)}\`** (${escapeHtml(v.relation)}, rule \`${escapeHtml(v.ruleFrom)}\` → \`${escapeHtml(v.ruleTo)}\`)${v.reason ? ` — ${escapeHtml(v.reason)}` : ""}`,
        );
        appendDetails(
            out,
            `<strong>Layer boundary violations</strong> — ${plural(r.layerViolations.length, "violation")}`,
            rows,
        );
    }
    if (r.healthHotspots?.length) {
        const totalIssues = r.healthHotspots.reduce((acc, h) => acc + h.count, 0);
        const rows = r.healthHotspots.flatMap((h) => [
            `- **\`${escapeHtml(h.file)}\`** (${escapeHtml(h.role)}, ${plural(h.count, "finding")}, max ${escapeHtml(h.max_tier)})`,
            ...h.issues.map(
                (iss) =>
                    `  - \`[${escapeHtml(iss.tier)} · ${escapeHtml(iss.detector)}]\` \`${escapeHtml(iss.span || "L1")}\` — ${escapeHtml(iss.summary)}`,
            ),
        ]);
        appendDetails(
            out,
            `<strong>Health hotspots on touched/impacted files</strong> — ${plural(totalIssues, "open finding")} across ${plural(r.healthHotspots.length, "file")}`,
            rows,
        );
    }
}

function headline(r, symbols) {
    const areas = plural(r.areas.length, "area");
    return symbols === 0
        ? `**Nothing outside this diff depends on it.** ${areas} changed; no indexed dependents at ${depthLabel(r.depth)}.`
        : `**${areas} changed → ${plural(r.modules.length, "area")} can be affected.** ${plural(symbols, "dependent symbol")}, ${depthLabel(r.depth)}.`;
}

function testHeadline(r) {
    if (r.areas.length === 0) return null;
    const byState = (s) => r.areas.filter((a) => a.tests === s);
    const [none, stale, changed] = [byState("none"), byState("stale"), byState("changed")];
    const parts = [];
    if (none.length) parts.push(`**no test reaches ${none.map((a) => a.label).join(", ")}**`);
    if (stale.length)
        parts.push(
            `${stale.map((a) => a.label).join(", ")} ${stale.length === 1 ? "has tests" : "have tests"} the diff did not touch`,
        );
    if (changed.length)
        parts.push(`${plural(changed.length, "area")} updated ${changed.length === 1 ? "its" : "their"} tests`);
    return parts.length ? `Tests: ${parts.join("; ")}.` : null;
}

function impactTable(r) {
    const shown = r.modules.slice(0, MAX_TABLE_ROWS);
    const hidden = r.modules.slice(MAX_TABLE_ROWS);
    const areaOf = new Map();
    for (const a of r.areas) for (const f of a.files) areaOf.set(f, a.label);
    const rows = ["| Can be affected | Symbols | Nearest hop | Reached from |", "| --- | --: | --- | --- |"];
    for (const mod of shown) {
        const nearest = mod.symbols[0];
        const hop = nearest
            ? `\`${escapeMdCell(nearest.path)}:${escapeMdCell(nearest.span)}\` ${escapeMdCell(nearest.name)} — ${escapeMdCell(nearest.relation)}, depth ${nearest.depth}`
            : "—";
        const names = [...new Set(mod.from.map((f) => areaOf.get(f) ?? f))];
        const from =
            names.length === 0
                ? "—"
                : names.length <= 2
                  ? names.map(escapeMdCell).join(", ")
                  : `${names.slice(0, 2).map(escapeMdCell).join(", ")} +${names.length - 2}`;
        rows.push(`| ${escapeMdCell(mod.label)} | ${mod.symbols.length} | ${hop} | ${from} |`);
    }
    if (hidden.length > 0) {
        rows.push(
            `| _${plural(hidden.length, "smaller area")}_ | ${totalSymbols(hidden)} | ${hidden
                .slice(0, 3)
                .map((m) => escapeMdCell(m.label))
                .join(", ")}${hidden.length > 3 ? ", …" : ""} | see below |`,
        );
    }
    return rows;
}

function tagLine(r) {
    const people = r.reviewers ?? [];
    if (people.length === 0) return null;
    const total = r.areas.length + r.modules.length;
    const bits = people.map(
        (p) =>
            `${p.handle !== undefined ? `@${p.handle}` : `**${p.name}**`} — ${p.areas.length >= 3 ? `${p.areas.length} of ${total} areas` : p.areas.join(", ")}`,
    );
    return `Tag: ${bits.join(" · ")}`;
}

function ownerSection(r) {
    if (r.reviewers === undefined) return [];
    const rows = [
        ...r.areas.map((a) => ({ label: a.label, side: "changed", owners: a.owners })),
        ...r.modules.map((m) => ({ label: m.label, side: "affected", owners: m.owners })),
    ];
    const named = rows.filter((row) => (row.owners?.length ?? 0) > 0);
    if (named.length === 0) return [];
    const now = Date.now();
    const people = new Set(rows.flatMap((row) => (row.owners ?? []).map((o) => o.handle ?? o.name)));
    const ordered = [...named, ...rows.filter((row) => (row.owners?.length ?? 0) === 0)];
    const fmtCell = (owners) =>
        !owners?.length
            ? "_only you — nobody else has touched these files_"
            : owners
                  .map(
                      (o) =>
                          `${escapeMdCell(mention(o))} — ${plural(o.commits, "commit")}, last ${sinceLabel(o.last, now)}`,
                  )
                  .join(" · ");
    const out = [
        "<details>",
        `<summary><strong>Who knows this code</strong> — ${plural(people.size, "person", "people")} across ${plural(rows.length, "area")}</summary>`,
        "",
        "| Area | Who knows it |",
        "| --- | --- |",
        ...ordered
            .slice(0, MAX_OWNER_ROWS)
            .map((row) => `| **${escapeMdCell(row.label)}** · ${escapeMdCell(row.side)} | ${fmtCell(row.owners)} |`),
    ];
    if (ordered.length > MAX_OWNER_ROWS)
        out.push(`| _…${plural(ordered.length - MAX_OWNER_ROWS, "further area")}_ | |`);
    out.push(
        "",
        "_Ownership is git history over each area's own files, weighted towards recent work (120-day half-life). Merge commits and bots are dropped, and you are dropped from your own PR. A name with no `@` has no GitHub handle in its commit email — tag them by hand, or add a `.mailmap` entry. A suggestion from history, not a CODEOWNERS rule._",
        "",
        "</details>",
    );
    return out;
}

function detailSections(r, symbols, evidence) {
    const out = [];
    if (symbols > 0) {
        const rows = [];
        let listed = 0;
        for (const mod of r.modules) {
            rows.push(
                `**${mod.label}** — ${plural(mod.symbols.length, "symbol")} in ${plural(mod.files.length, "file")}`,
                "",
            );
            for (const s of mod.symbols) {
                if (listed >= MAX_SYMBOLS_LISTED) break;
                listed++;
                rows.push(
                    `- \`${escapeHtml(s.path)}:${escapeHtml(s.span)}\` — ${escapeHtml(s.name)} (${s.typeOnly ? `${escapeHtml(s.relation)} (type-only)` : escapeHtml(s.relation)}, depth ${s.depth})`,
                );
                const [line] = evidence?.(s)?.lines ?? [];
                if (line) {
                    const snippet = `${line.n}: ${line.text.trim()}`;
                    const fence = fenceFor(snippet);
                    rows.push(`  ${fence}${snippet}${fence}`);
                }
            }
            rows.push("");
            if (listed >= MAX_SYMBOLS_LISTED) {
                rows.push(`…${plural(symbols - listed, "further symbol")} not listed.`);
                break;
            }
        }
        out.push(
            "<details>",
            `<summary><strong>All ${plural(symbols, "dependent symbol")}</strong>, grouped by area</summary>`,
            "",
            ...rows,
            "</details>",
        );
    }
    if (r.areas.length > 0) {
        const states = ["changed", "stale", "none", "na"]
            .map((s) => {
                const n = r.areas.filter((a) => a.tests === s).length;
                return n > 0 ? `${n} ${TEST_GLYPH[s]}` : "";
            })
            .filter(Boolean)
            .join(" · ");
        const rows = [
            "_Reached = a node under a test path has a resolved edge into the changed symbol. It undercounts anything called indirectly — through a CLI, a spawned process or a dynamic import — so read a low ratio as “look here”, never as a coverage gate._",
            "",
        ];
        for (const a of r.areas) {
            const bits = a.behavioural > 0 ? [`${a.reached} of ${a.behavioural} reached`] : [];
            if (a.changedTestFiles.length)
                bits.push(
                    `${plural(a.changedTestFiles.length, "test file")} changed here: ${a.changedTestFiles.map((f) => `\`${f}\``).join(", ")}`,
                );
            else if (a.testFiles.length)
                bits.push(
                    `${plural(a.testFiles.length, "test file")} ${a.testFiles.length === 1 ? "reaches" : "reach"} it, none changed here`,
                );
            else if (a.behavioural > 0) bits.push("no test file reaches it");
            else bits.push("no function, method or class changed here");
            rows.push(`- ${TEST_GLYPH[a.tests]} **${a.label}** — ${bits.join(" · ")}`);
            if (a.unreached.length) {
                rows.push(
                    `  - not reached: ${a.unreached
                        .slice(0, 8)
                        .map((n) => `\`${n}\``)
                        .join(", ")}${a.unreached.length > 8 ? `, …${a.unreached.length - 8} more` : ""}`,
                );
            }
        }
        out.push(
            "<details>",
            `<summary><strong>Test signal</strong> per changed area — ${states}</summary>`,
            "",
            ...rows,
            "",
            "</details>",
        );
    }
    if (r.testModules.length > 0) {
        const files = new Set(r.testModules.flatMap((m) => m.files));
        const rows = [
            `${plural(totalSymbols(r.testModules), "symbol")}, kept out of the diagram and the table so they cannot crowd out the areas a reviewer has to look at.`,
            "",
            ...[...files]
                .sort()
                .slice(0, 20)
                .map((f) => `- \`${f}\``),
            ...(files.size > 20 ? [`- …${files.size - 20} more`] : []),
        ];
        out.push(
            "<details>",
            `<summary>${plural(files.size, "test suite")} also ${files.size === 1 ? "references" : "reference"} this code</summary>`,
            "",
            ...rows,
            "",
            "</details>",
        );
    }
    return out;
}

function caveatLines(r) {
    const out = [];
    const deleted = r.deleted ?? [];
    const unindexed = r.unindexed ?? [];
    if (deleted.length > 0) {
        const covered = new Set([...(r.modules ?? []), ...(r.testModules ?? [])].flatMap((m) => m.from ?? []));
        const unresolved = deleted.filter((p) => !covered.has(p));
        if (unresolved.length > 0) {
            out.push(
                `⚠️ ${plural(unresolved.length, "deleted file")} (${unresolved.slice(0, 5).map(escapeHtml).join(", ")}) — no indexed or pre-image dependents were resolved for these deleted files.`,
            );
        }
    }
    if (unindexed.length > 0) {
        out.push(
            `⚠️ ${plural(unindexed.length, "changed file")} not in the graph (${unindexed.slice(0, 5).map(escapeHtml).join(", ")}) — no parser claims the extension, or the index predates the file.`,
        );
    }
    if (r.unchecked?.length) out.push(`⚠️ ${uncheckedNote(r.unchecked)}`);
    return out;
}

export function markdownReport(r, opts = {}) {
    const symbols = totalSymbols(r.modules);
    const out = ["### 🌱 plexer blast radius", "", headline(r, symbols)];
    for (const line of [riskSummaryLine(r, true), breaksList(r), testHeadline(r), tagLine(r)]) {
        if (line) out.push(line);
    }
    if (symbols > 0) {
        const diagram = mermaidDiagram(r);
        if (diagram) out.push("", "```mermaid", diagram, "```");
        out.push("", ...impactTable(r));
    }
    const owners = ownerSection(r);
    if (owners.length > 0) out.push("", ...owners);
    const reach = reachTerms(r.seeds, r.changed);
    const read = fileReader(opts.root);
    out.push("", ...detailSections(r, symbols, (s) => impactedEvidence(s, reach, read)));
    const caveats = caveatLines(r);
    if (caveats.length > 0) out.push("", ...caveats);
    appendMarkdownExtraSections(out, r);
    out.push(
        "",
        `<sub>\`plexer blast\` · ${r.basis} · ${depthLabel(r.depth)} · ${plural(r.changed.length, "changed file")}</sub>`,
    );
    return `${out.join("\n")}\n`;
}

/** The tests that reach what changed. */
function testLines({ areas, testModules }) {
    const files = [
        ...new Set([
            ...areas.flatMap(({ testFiles }) => testFiles ?? []),
            ...testModules.flatMap((module) => module.files),
        ]),
    ];
    const more = files.length > MAX_TESTS_LISTED ? ` (+${files.length - MAX_TESTS_LISTED} more)` : "";
    return files.length ? [`tests (${files.length}): ${files.slice(0, MAX_TESTS_LISTED).join(", ")}${more}`] : [];
}

export function textReport(r) {
    const symbols = totalSymbols(r.modules);
    const hasDetails =
        symbols > 0 ||
        (r.artifactLinks?.length ?? 0) > 0 ||
        (r.coChanges?.length ?? 0) > 0 ||
        (r.layerViolations?.length ?? 0) > 0 ||
        (r.healthHotspots?.length ?? 0) > 0 ||
        (r.reviewers?.length ?? 0) > 0 ||
        (r.contractBreaks?.length ?? 0) > 0 ||
        (r.risk?.untestedAreas ?? 0) > 0 ||
        (r.risk?.staleAreas ?? 0) > 0 ||
        (r.areas ?? []).some((a) => a.tests === "none" || a.tests === "stale") ||
        caveatLines(r).length > 0;
    if (!hasDetails) {
        const lines = [
            `blast radius — ${r.basis} (${depthLabel(r.depth)})`,
            `  changed: ${plural(r.changed.length, "file")} in ${plural(r.areas.length, "area")}, ${plural(r.seeds.length, "seed symbol")} · impacted: 0 outside changed files`,
            "no indexed dependents outside the changed files themselves",
        ];
        lines.push(...testLines(r));
        return `${lines.join("\n")}\n`;
    }
    const lines = [
        `blast radius — ${r.basis} (${depthLabel(r.depth)})`,
        `  changed: ${plural(r.changed.length, "file")} in ${plural(r.areas.length, "area")}, ${plural(r.seeds.length, "seed symbol")}`,
        `  impacted: ${plural(symbols, "symbol")} in ${plural(r.modules.length, "area")}`,
    ];
    const riskLine = riskSummaryLine(r, false);
    if (riskLine) lines.push(riskLine);
    if (r.contractBreaks?.length) lines.push(formatBreaks(r.contractBreaks, { maxBytes: MAX_BREAKS_BYTES }));
    lines.push("");
    for (const line of caveatLines(r)) lines.push(line.replace(/⚠️ /, "⚠ "), "");
    for (const a of r.areas) {
        lines.push(
            `${TEST_GLYPH[a.tests]} ${a.label} — ${plural(a.files.length, "changed file")}, ${a.reached}/${a.behavioural} reached by a test`,
        );
    }
    if (r.areas.length > 0) lines.push("");
    const artLines = formatBlastArtifactLinksText(r.artifactLinks);
    if (artLines.length > 0) lines.push(...artLines, "");

    let listed = 0;
    for (let mIdx = 0; mIdx < r.modules.length; mIdx++) {
        const mod = r.modules[mIdx];
        const rem = MAX_TEXT_REPORT_SYMBOLS - listed;
        if (rem <= 0) {
            lines.push(
                `… (+${plural(symbols - listed, "more symbol")} across ${plural(r.modules.length - mIdx, "more area")} — use --format json)`,
                "",
            );
            break;
        }
        const cap = Math.min(25, rem);
        lines.push(`${mod.label} — ${plural(mod.symbols.length, "symbol")} in ${plural(mod.files.length, "file")}`);
        for (const s of mod.symbols.slice(0, cap)) {
            lines.push(
                `  ${s.typeOnly ? `${s.relation} (type-only)` : s.relation} ← ${s.name} (${s.path}:${s.span}) [depth ${s.depth}]`,
            );
            listed++;
        }
        if (mod.symbols.length > cap) lines.push(`  …${plural(mod.symbols.length - cap, "more symbol")}`);
        lines.push("");
    }
    if (symbols === 0) lines.push("no indexed dependents outside the changed files themselves", "");
    const tests = testLines(r);
    if (tests.length) lines.push(...tests, "");
    if (r.reviewers?.length) {
        const now = Date.now();
        lines.push(
            "who to tag",
            ...r.reviewers.slice(0, MAX_REVIEWERS).map((p) => {
                const why = p.areas.length >= 3 ? `${p.areas.length} areas` : p.areas.join(", ");
                return `  ${mention(p)} — ${why} · ${plural(p.commits, "commit")}, last ${sinceLabel(p.last, now)}`;
            }),
            "",
        );
    }
    if (r.coChanges?.length) {
        lines.push(
            "Co-change warnings (untouched partners)",
            ...r.coChanges
                .slice(0, 8)
                .map(
                    (c) =>
                        `  ${c.partner} ← ${c.source} — ${formatCoChangeCounts(c)}${!c.hasStaticEdge ? " [no static edge]" : ""}`,
                ),
            "",
        );
    }
    if (r.layerViolations?.length) {
        lines.push(
            `Layer boundary violations (${plural(r.layerViolations.length, "violation")})`,
            ...r.layerViolations.map(
                (v) =>
                    `  ${v.sourceFile} → ${v.targetFile} (${v.relation}, rule ${v.ruleFrom} → ${v.ruleTo})${v.reason ? ` — ${v.reason}` : ""}`,
            ),
            "",
        );
    }
    if (r.healthHotspots?.length) {
        const totalIssues = r.healthHotspots.reduce((acc, h) => acc + h.count, 0);
        lines.push(
            `health hotspots (${plural(totalIssues, "open finding")} in ${plural(r.healthHotspots.length, "file")})`,
            ...r.healthHotspots
                .slice(0, 8)
                .map((h) => `  ${h.file} [${h.role}] — ${plural(h.count, "finding")} (max ${h.max_tier})`),
            "",
        );
    }

    const out = lines.join("\n").replace(/\n+$/, "\n");
    if (Buffer.byteLength(out, "utf8") <= MAX_TEXT_REPORT_BYTES) return out;
    const footer = "… (truncated to 8 KB — use --format json)";
    const maxBody = MAX_TEXT_REPORT_BYTES - Buffer.byteLength(footer, "utf8") - 2;
    const kept = [];
    let bytes = 0;
    for (const ln of out.trimEnd().split("\n")) {
        const lb = Buffer.byteLength(ln, "utf8") + 1;
        if (kept.length > 0 && bytes + lb > maxBody) break;
        kept.push(ln);
        bytes += lb;
    }
    return `${kept.join("\n")}\n${footer}\n`;
}
