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
            `<strong>Findings of plexer health in these files</strong> — ${plural(totalIssues, "finding")} in ${plural(r.healthHotspots.length, "file")}`,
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

const details = (summary, rows) => ["<details>", `<summary>${summary}</summary>`, "", ...rows, "</details>"];

function dependentSymbols({ modules }, symbols, evidence) {
    if (symbols === 0) return [];
    const rows = [];
    let left = MAX_SYMBOLS_LISTED;
    for (const mod of modules) {
        rows.push(
            `**${mod.label}** — ${plural(mod.symbols.length, "symbol")} in ${plural(mod.files.length, "file")}`,
            "",
        );
        for (const s of mod.symbols.slice(0, left)) {
            left--;
            rows.push(
                `- \`${escapeHtml(s.path)}:${escapeHtml(s.span)}\` — ${escapeHtml(s.name)} (${s.typeOnly ? `${escapeHtml(s.relation)} (type-only)` : escapeHtml(s.relation)}, depth ${s.depth})`,
            );
            const line = evidence(s)?.lines?.[0];
            if (line) {
                const snippet = `${line.n}: ${line.text.trim()}`;
                const fence = fenceFor(snippet);
                rows.push(`  ${fence}${snippet}${fence}`);
            }
        }
        rows.push("");
        if (left === 0) {
            rows.push(`…${plural(symbols - MAX_SYMBOLS_LISTED, "further symbol")} not listed.`);
            break;
        }
    }
    return details(`<strong>All ${plural(symbols, "dependent symbol")}</strong>, grouped by area`, rows);
}

function describeAreaTests(a) {
    const bits = a.behavioural > 0 ? [`${a.reached} of ${a.behavioural} reached`] : [];
    const count = a.testFiles.length;
    if (a.changedTestFiles.length)
        bits.push(
            `${plural(a.changedTestFiles.length, "test file")} changed here: ${a.changedTestFiles.map((f) => `\`${f}\``).join(", ")}`,
        );
    else if (count)
        bits.push(`${plural(count, "test file")} ${count === 1 ? "reaches" : "reach"} it, none changed here`);
    else if (a.behavioural > 0) bits.push("no test file reaches it");
    else bits.push("no function, method or class changed here");
    return bits.join(" · ");
}

function testSignal({ areas }) {
    if (areas.length === 0) return [];
    const states = ["changed", "stale", "none", "na"]
        .map((state) => [areas.filter((a) => a.tests === state).length, TEST_GLYPH[state]])
        .filter(([n]) => n > 0)
        .map((state) => state.join(" "))
        .join(" · ");
    const rows = [
        "_Reached = a node under a test path has a resolved edge into the changed symbol. It undercounts anything called indirectly — through a CLI, a spawned process or a dynamic import — so read a low ratio as “look here”, never as a coverage gate._",
        "",
    ];
    for (const a of areas) {
        rows.push(`- ${TEST_GLYPH[a.tests]} **${a.label}** — ${describeAreaTests(a)}`);
        if (a.unreached.length === 0) continue;
        const names = a.unreached.slice(0, 8).map((n) => `\`${n}\``);
        if (a.unreached.length > 8) names.push(`…${a.unreached.length - 8} more`);
        rows.push(`  - not reached: ${names.join(", ")}`);
    }
    return details(`<strong>Test signal</strong> per changed area — ${states}`, [...rows, ""]);
}

function testSuites({ testModules }) {
    if (testModules.length === 0) return [];
    const files = [...new Set(testModules.flatMap((m) => m.files))].sort();
    const rows = [
        `${plural(totalSymbols(testModules), "symbol")}, kept out of the diagram and the table so they cannot crowd out the areas a reviewer has to look at.`,
        "",
        ...files.slice(0, 20).map((f) => `- \`${f}\``),
    ];
    if (files.length > 20) rows.push(`- …${files.length - 20} more`);
    const verb = files.length === 1 ? "references" : "reference";
    return details(`${plural(files.length, "test suite")} also ${verb} this code`, [...rows, ""]);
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
    out.push(
        "",
        ...dependentSymbols(r, symbols, (s) => impactedEvidence(s, reach, read)),
        ...testSignal(r),
        ...testSuites(r),
    );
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

function impactedLines({ modules }, symbols) {
    if (symbols === 0) return ["no indexed dependents outside the changed files themselves", ""];
    const lines = [];
    let left = MAX_TEXT_REPORT_SYMBOLS;
    for (const [i, mod] of modules.entries()) {
        if (left === 0) {
            const rest = plural(symbols - MAX_TEXT_REPORT_SYMBOLS, "more symbol");
            lines.push(`… (+${rest} across ${plural(modules.length - i, "more area")} — use --format json)`, "");
            break;
        }
        const shown = mod.symbols.slice(0, Math.min(25, left));
        left -= shown.length;
        lines.push(
            `${mod.label} — ${plural(mod.symbols.length, "symbol")} in ${plural(mod.files.length, "file")}`,
            ...shown.map(
                (s) =>
                    `  ${s.relation}${s.typeOnly ? " (type-only)" : ""} ← ${s.name} (${s.path}:${s.span}) [depth ${s.depth}]`,
            ),
        );
        const hidden = mod.symbols.length - shown.length;
        if (hidden > 0) lines.push(`  …${plural(hidden, "more symbol")}`);
        lines.push("");
    }
    return lines;
}

function reviewerLines(reviewers) {
    if (!reviewers?.length) return [];
    const now = Date.now();
    const rows = reviewers.slice(0, MAX_REVIEWERS).map((p) => {
        const why = p.areas.length >= 3 ? `${p.areas.length} areas` : p.areas.join(", ");
        return `  ${mention(p)} — ${why} · ${plural(p.commits, "commit")}, last ${sinceLabel(p.last, now)}`;
    });
    return ["who to tag", ...rows, ""];
}

/** What else to look at: files that change together with these, layers and open findings. */
function warningLines({ coChanges, layerViolations, healthHotspots }) {
    const lines = [];
    if (coChanges?.length) {
        const rows = coChanges.slice(0, 8).map((c) => {
            const note = c.hasStaticEdge ? "" : " [no static edge]";
            return `  ${c.partner} ← ${c.source} — ${formatCoChangeCounts(c)}${note}`;
        });
        lines.push("Co-change warnings (untouched partners)", ...rows, "");
    }
    if (layerViolations?.length) {
        const rows = layerViolations.map((v) => {
            const reason = v.reason ? ` — ${v.reason}` : "";
            return `  ${v.sourceFile} → ${v.targetFile} (${v.relation}, rule ${v.ruleFrom} → ${v.ruleTo})${reason}`;
        });
        lines.push(`Layer boundary violations (${plural(layerViolations.length, "violation")})`, ...rows, "");
    }
    if (healthHotspots?.length) {
        const findings = healthHotspots.reduce((sum, h) => sum + h.count, 0);
        const rows = healthHotspots
            .slice(0, 8)
            .map((h) => `  ${h.file} [${h.role}] — ${plural(h.count, "finding")} (max ${h.max_tier})`);
        lines.push(
            `health hotspots (${plural(findings, "open finding")} in ${plural(healthHotspots.length, "file")})`,
            ...rows,
            "",
        );
    }
    return lines;
}

function cutTextReport(text) {
    if (Buffer.byteLength(text, "utf8") <= MAX_TEXT_REPORT_BYTES) return text;
    const footer = "… (truncated to 8 KB — use --format json)";
    const maxBody = MAX_TEXT_REPORT_BYTES - Buffer.byteLength(footer, "utf8") - 2;
    const kept = [];
    let bytes = 0;
    for (const line of text.trimEnd().split("\n")) {
        const size = Buffer.byteLength(line, "utf8") + 1;
        if (kept.length > 0 && bytes + size > maxBody) break;
        kept.push(line);
        bytes += size;
    }
    return `${kept.join("\n")}\n${footer}\n`;
}

export function textReport(r) {
    const symbols = totalSymbols(r.modules);
    const caveats = caveatLines(r);
    const tests = testLines(r);
    const title = `blast radius — ${r.basis} (${depthLabel(r.depth)})`;
    const changed = `  changed: ${plural(r.changed.length, "file")} in ${plural(r.areas.length, "area")}, ${plural(r.seeds.length, "seed symbol")}`;
    const hasDetails =
        symbols > 0 ||
        caveats.length > 0 ||
        [r.artifactLinks, r.coChanges, r.layerViolations, r.healthHotspots, r.reviewers, r.contractBreaks].some(
            (list) => list?.length > 0,
        ) ||
        r.risk?.untestedAreas > 0 ||
        r.risk?.staleAreas > 0 ||
        r.areas.some((a) => a.tests === "none" || a.tests === "stale");
    if (!hasDetails) {
        const none = "no indexed dependents outside the changed files themselves";
        return `${[title, `${changed} · impacted: 0 outside changed files`, none, ...tests].join("\n")}\n`;
    }

    const lines = [title, changed, `  impacted: ${plural(symbols, "symbol")} in ${plural(r.modules.length, "area")}`];
    const riskLine = riskSummaryLine(r, false);
    if (riskLine) lines.push(riskLine);
    if (r.contractBreaks?.length) lines.push(formatBreaks(r.contractBreaks, { maxBytes: MAX_BREAKS_BYTES }));
    lines.push("");
    for (const line of caveats) lines.push(line.replace("⚠️ ", "⚠ "), "");
    for (const a of r.areas) {
        lines.push(
            `${TEST_GLYPH[a.tests]} ${a.label} — ${plural(a.files.length, "changed file")}, ${a.reached}/${a.behavioural} reached by a test`,
        );
    }
    if (r.areas.length > 0) lines.push("");
    const linked = formatBlastArtifactLinksText(r.artifactLinks);
    if (linked.length > 0) lines.push(...linked, "");
    lines.push(...impactedLines(r, symbols));
    if (tests.length) lines.push(...tests, "");
    lines.push(...reviewerLines(r.reviewers), ...warningLines(r));
    return cutTextReport(lines.join("\n").replace(/\n+$/, "\n"));
}
