/**
 * Health output formatters (`text`, `json`, `sarif`, `tree`, `fix`, `review`, `trend`) and treemap builder (`src/health/format.js`).
 */
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { parseNodeSpan, plural } from "../util/spans.js";
import { HEALTH_DIMENSIONS } from "./scoring.js";
import { classifyZone, normPath, SEVERITY_ORDER } from "./store.js";

const DEFAULT_INFORMATION_URI = "https://github.com/infinit-works/plexer";

function resolvePackageInformationUri() {
    try {
        const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
        const rawRepo = typeof pkg?.repository === "string" ? pkg.repository : pkg?.repository?.url;
        if (typeof rawRepo === "string" && rawRepo.trim()) {
            const cleaned = rawRepo
                .trim()
                .replace(/^git\+/, "")
                .replace(/\.git$/i, "");
            if (/^https?:\/\//i.test(cleaned)) return cleaned;
        }
        if (typeof pkg?.homepage === "string" && pkg.homepage.trim()) {
            const cleaned = pkg.homepage.trim().replace(/#.*$/, "");
            if (/^https?:\/\//i.test(cleaned)) return cleaned;
        }
    } catch (err) {
        if (err instanceof SyntaxError || err?.code === "ENOENT" || err?.code === "EACCES" || err?.code === "EISDIR")
            return DEFAULT_INFORMATION_URI;
        throw err;
    }
    return DEFAULT_INFORMATION_URI;
}

const SARIF_INFORMATION_URI = resolvePackageInformationUri();
const SARIF_LEVEL = Object.freeze({ critical: "error", high: "error", medium: "warning", low: "note", info: "note" });
const AUTOFIXABLE_RULES = new Set([
    "debug_log",
    "unused_import",
    "over_exported",
    "commented_code",
    "unreachable_code",
    "identical_branch",
    "identical_branches",
    "dead_private_symbol",
    "test_only",
    "luau_deprecated_wait",
]);

const SPLITTABLE_FILE_RE = /\.(?:[cm]?[jt]sx?|pyi?)$/i;
const SPLIT_RULES = new Set(["low_cohesion", "file_bloat", "monolith_accretion"]);
const isAutofixableFinding = (f) =>
    Boolean(
        f && (f.autofixable === true || f.meta?.autofixable === true || AUTOFIXABLE_RULES.has(String(f.rule || ""))),
    );

const renderScoreBar = (score, width = 16) => {
    const filled = Math.max(0, Math.min(width, Math.round((score / 100) * width)));
    return `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
};
const fmtSpan = (f) => {
    const s = Number(f.line || 1),
        e = Number(f.endLine || s);
    return e > s ? `L${s}-L${e}` : `L${s}`;
};

function formatFindingBadges(f) {
    const badges = [];
    if (f.worsened === true) {
        badges.push(typeof f.previousMetric === "number" ? `[worsened from ${f.previousMetric}]` : "[worsened]");
    }
    if (isAutofixableFinding(f)) badges.push("[autofix]");
    const riskParts = [];
    const fanIn = Number(f.meta?.fanIn);
    const churn = Number(f.meta?.churn);
    if (Number.isFinite(fanIn) && fanIn > 0) riskParts.push(`callers=${fanIn}`);
    if (Number.isFinite(churn) && churn > 0) riskParts.push(`churn=${churn}`);
    if (f.meta?.uncovered === true) riskParts.push("uncovered");
    if (riskParts.length > 0) {
        badges.push(`(${riskParts.join(" ")})`);
    } else if (typeof f.riskScore === "number" && Number.isFinite(f.riskScore) && f.riskScore > 0) {
        badges.push(`(risk=${f.riskScore.toFixed(1)})`);
    }
    return badges.length > 0 ? ` ${badges.join(" ")}` : "";
}

const formatFindingLine = (f) =>
    `  [${String(f.severity || "medium")
        .toUpperCase()
        .padEnd(
            8,
        )}] ${f.rule} ${f.file}:${fmtSpan(f)}${f.symbol ? ` (${f.symbol})` : ""} — ${f.message}${formatFindingBadges(f)}`;

function summarizeGroupedFindings(findings, groupBy, maxTop = 25) {
    const buckets = new Map();
    for (const f of findings) {
        const key =
            groupBy === "file"
                ? f.file || "<unknown>"
                : groupBy === "category"
                  ? f.category || "<unknown>"
                  : f.rule || "<unknown>";
        let entry = buckets.get(key);
        if (!entry) buckets.set(key, (entry = { key, count: 0, bySeverity: {}, sample: f }));
        entry.count++;
        const sev = f.severity || "low";
        entry.bySeverity[sev] = (entry.bySeverity[sev] || 0) + 1;
    }
    return [...buckets.values()].sort((a, b) => b.count - a.count || a.key.localeCompare(b.key)).slice(0, maxTop);
}

function formatPreviousDeltaSuffix(prev) {
    if (!prev || typeof prev.deltaScore !== "number") return "";
    const parts = [];
    if (prev.deltaScore !== 0) parts.push(`${prev.deltaScore > 0 ? "+" : ""}${prev.deltaScore} vs prev`);
    if (typeof prev.deltaActive === "number" && prev.deltaActive !== 0) {
        parts.push(`${prev.deltaActive > 0 ? "+" : ""}${prev.deltaActive} active`);
    }
    return parts.length ? ` [${parts.join(", ")}]` : "";
}

function appendScoreHeaderLines(lines, result, { compact = false } = {}) {
    const sc = result.score ?? {};
    const modeLabel =
        result.mode === "check"
            ? `plexer health check (${result.basis || "diff"}, ${result.changedFilesCount ?? 0} file(s))`
            : `plexer health (${result.scope || "repo"})`;
    const waiverSuffix =
        (sc.waivedCount ?? 0) > 0 && typeof sc.lenient === "number" && sc.lenient > (sc.objective ?? 100)
            ? ` (${sc.lenient} if waived findings did not count)`
            : "";
    const deltaSuffix = formatPreviousDeltaSuffix(result.previousScore);
    lines.push(
        `${modeLabel} — Score ${sc.objective ?? 100}/100 (${sc.grade ?? "A"})${waiverSuffix}${deltaSuffix} · ${sc.activeCount ?? 0} active${sc.waivedCount ? ` · ${sc.waivedCount} waived` : ""} · ${result.durationMs ?? 0} ms`,
    );
    if (compact || !sc.dimensions) return;
    lines.push("");
    for (const d of HEALTH_DIMENSIONS) {
        const dim = sc.dimensions[d.id];
        if (!dim) continue;
        const waivedNote = dim.waivedCount > 0 ? ` (${dim.waivedCount} waived)` : "";
        lines.push(
            `  ${d.label.padEnd(23)} ${dim.score.toFixed(1).padStart(5)}  ${plural(dim.activeCount, "finding")}${waivedNote}`,
        );
    }
}

function computeCheckTriage(result, active, allFindings) {
    const hasIntroducedList = Array.isArray(result.introducedFindings);
    const isCheckTriage = result.mode === "check" && (typeof result.introducedCount === "number" || hasIntroducedList);
    const hasRegressionFlags = active.some((f) => typeof f.introduced === "boolean");
    const hasWaived = allFindings.some((f) => f.waived);
    const activeIntroduced = hasIntroducedList
        ? result.introducedFindings.filter((f) => !f.waived)
        : hasRegressionFlags
          ? active.filter((f) => f.introduced === true)
          : isCheckTriage && result.introducedCount > 0
            ? active
            : [];
    const activePreexisting = hasRegressionFlags
        ? active.filter((f) => f.introduced !== true)
        : hasIntroducedList
          ? active.filter((f) => !activeIntroduced.includes(f))
          : [];
    const triageIntroduced = !isCheckTriage
        ? 0
        : hasIntroducedList || (hasRegressionFlags && hasWaived)
          ? activeIntroduced.length
          : result.introducedCount;
    const fallbackPreexisting =
        typeof result.preExistingCount === "number" ? result.preExistingCount : activePreexisting.length;
    const triagePreexisting = !isCheckTriage
        ? 0
        : hasIntroducedList
          ? Math.max(0, active.length - activeIntroduced.length)
          : hasRegressionFlags && hasWaived
            ? activePreexisting.length
            : fallbackPreexisting;
    return {
        isCheckTriage,
        hasRegressionFlags,
        activeIntroduced,
        activePreexisting,
        triageIntroduced,
        triagePreexisting,
    };
}

function appendCheckTriageFindings(lines, triage, maxTop) {
    const { activeIntroduced, triagePreexisting } = triage;
    if (activeIntroduced.length === 0 && triagePreexisting === 0) {
        lines.push("No active findings.");
        return;
    }
    if (activeIntroduced.length === 0) {
        lines.push("No introduced findings.");
        lines.push(`  … ${triagePreexisting} pre-existing finding(s) collapsed (pass --include-preexisting to show)`);
        return;
    }
    const shown = activeIntroduced.slice(0, maxTop);
    lines.push(`Top ${shown.length} of ${activeIntroduced.length} introduced findings:`);
    for (const f of shown) lines.push(formatFindingLine(f));
    if (activeIntroduced.length > shown.length) {
        lines.push(
            `  … ${activeIntroduced.length - shown.length} more introduced finding(s) (pass --top ${activeIntroduced.length} or --format json)`,
        );
    }
    if (triagePreexisting > 0) {
        lines.push(`  … ${triagePreexisting} pre-existing finding(s) collapsed (pass --include-preexisting to show)`);
    }
}

function appendGroupedFindings(lines, active, groupBy, maxTop) {
    const groups = summarizeGroupedFindings(active, groupBy, maxTop);
    if (groups.length === 0) {
        lines.push("No active findings.");
        return;
    }
    lines.push(`Grouped by ${groupBy} (${groups.length} groups, ${active.length} active findings):`);
    for (const g of groups) {
        const sevParts = ["critical", "high", "medium", "low", "info"]
            .filter((s) => g.bySeverity[s])
            .map((s) => `${s}:${g.bySeverity[s]}`)
            .join(" ");
        const sample = g.sample ? ` — e.g. ${g.sample.file}:${fmtSpan(g.sample)}` : "";
        lines.push(`  ${String(g.count).padStart(4)}  ${g.key} (${sevParts})${sample}`);
    }
}

function appendActiveFindingsList(lines, ordered, maxTop) {
    if (ordered.length === 0) {
        lines.push("No active findings.");
        return;
    }
    const shown = ordered.slice(0, maxTop);
    lines.push(`Top ${shown.length} of ${ordered.length} active findings:`);
    for (const f of shown) lines.push(formatFindingLine(f));
    if (ordered.length > shown.length) {
        lines.push(
            `  … ${ordered.length - shown.length} more active finding(s) (pass --top ${ordered.length} or --format json)`,
        );
    }
}

function appendHealthFooters(lines, result) {
    if (result.review?.present && result.review.acceptedCount > 0) {
        lines.push(
            "",
            `Qualitative Review (decoupled, verified): ${result.review.acceptedCount} finding(s) across 5 lenses`,
        );
        const lensSummary = Object.entries(result.review.byLens ?? {})
            .filter(([, n]) => n > 0)
            .map(([k, n]) => `${k}:${n}`)
            .join(", ");
        if (lensSummary) lines.push(`  Lenses: ${lensSummary}`);
    }
    if (result.ratchet?.active) {
        const note = result.ratchet.scopeNote ? ` (${result.ratchet.scopeNote})` : "";
        const ratchetLine = result.ratchet.passed
            ? `Ratchet: PASS${note}`
            : `Ratchet: FAIL — ${(result.ratchet.reasons ?? []).join("; ") || "regression detected"}${note}`;
        lines.push("", ratchetLine);
    }
    if (result.failCheck?.failed) {
        lines.push(
            "",
            `FAIL: ${result.failCheck.breaches} active finding(s) at or above --fail-on ${result.failCheck.threshold}.`,
        );
    }
}

export function formatHealthText(
    result,
    { top = 25, summary = false, compact = false, groupBy = null, includePreexisting = false } = {},
) {
    const lines = [];
    appendScoreHeaderLines(lines, result, { compact: Boolean(compact) });
    const allFindings = result.findings ?? [];
    const active = allFindings.filter((f) => !f.waived);
    const triage = computeCheckTriage(result, active, allFindings);

    if (triage.isCheckTriage) {
        const autofixableCount = active.filter(isAutofixableFinding).length;
        const autofixText =
            autofixableCount > 0
                ? `${autofixableCount} autofixable (run \`plexer health fix --apply\`)`
                : "0 autofixable";
        lines.push(
            "",
            `Triage: ${triage.triageIntroduced} introduced · ${autofixText} · ${triage.triagePreexisting} pre-existing`,
        );
    } else {
        const autofixable = active.filter(isAutofixableFinding);
        if (autofixable.length > 0) {
            const ruleCounts = new Map();
            for (const f of autofixable) ruleCounts.set(f.rule, (ruleCounts.get(f.rule) || 0) + 1);
            const ruleBreakdown = [...ruleCounts.entries()]
                .sort((a, b) => b[1] - a[1])
                .slice(0, 4)
                .map(([r, n]) => `${r}:${n}`)
                .join(", ");
            lines.push(
                "",
                `Autofix: ${autofixable.length} finding(s) (${ruleBreakdown}) — run \`plexer health fix --apply\``,
            );
        }
        const splittableFiles = [
            ...new Set(
                active
                    .filter(
                        (f) => SPLIT_RULES.has(String(f.rule || "")) && SPLITTABLE_FILE_RE.test(String(f.file || "")),
                    )
                    .map((f) => f.file),
            ),
        ];
        if (splittableFiles.length > 0) {
            const sample = splittableFiles.slice(0, 3).join(", ");
            lines.push(
                `${autofixable.length > 0 ? "" : "\n"}Split: ${splittableFiles.length} oversized module(s) (${sample}) — run \`plexer refactor split-file <file> --by-cluster --apply\``,
            );
        }
    }

    const maxTop = Math.max(1, Number(top) || 25);
    if (groupBy) {
        lines.push("");
        const groupTarget = triage.isCheckTriage && !includePreexisting ? triage.activeIntroduced : active;
        appendGroupedFindings(lines, groupTarget, groupBy, maxTop);
        if (triage.isCheckTriage && !includePreexisting && triage.triagePreexisting > 0) {
            lines.push(
                `  … ${triage.triagePreexisting} pre-existing finding(s) collapsed (pass --include-preexisting to show)`,
            );
        }
    } else if (!summary) {
        lines.push("");
        if (triage.isCheckTriage && !includePreexisting) {
            appendCheckTriageFindings(lines, triage, maxTop);
        } else {
            const ordered =
                triage.isCheckTriage && triage.hasRegressionFlags
                    ? [...triage.activeIntroduced, ...triage.activePreexisting]
                    : active;
            appendActiveFindingsList(lines, ordered, maxTop);
        }
    }
    appendHealthFooters(lines, result);
    return `${lines.join("\n")}\n`;
}

export function formatHealthJson(result, { summary = false, groupBy = null, top = 25 } = {}) {
    if (summary || groupBy) {
        const active = (result.findings ?? []).filter((f) => !f.waived);
        const byRule = {};
        const byFile = {};
        for (const f of active) {
            byRule[f.rule] = (byRule[f.rule] || 0) + 1;
            byFile[f.file] = (byFile[f.file] || 0) + 1;
        }
        const topFiles = Object.entries(byFile)
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .slice(0, Math.max(1, Number(top) || 15))
            .map(([file, count]) => ({ file, count }));
        const isFiltered = Boolean(result.filtered || (result.score && active.length !== result.score.activeCount));
        const payload = {
            mode: result.mode,
            scope: result.scope,
            durationMs: result.durationMs,
            score: result.score,
            activeCount: active.length,
            ...(isFiltered ? { filtered: true, filteredCount: active.length } : {}),
            ...(result.filters ? { filters: result.filters } : {}),
            ...(result.mode === "check" && typeof result.introducedCount === "number"
                ? { introducedCount: result.introducedCount, preExistingCount: result.preExistingCount ?? 0 }
                : {}),
            byRule,
            topFiles,
            ...(groupBy
                ? {
                      groups: summarizeGroupedFindings(active, groupBy, Math.max(1, Number(top) || 25)).map(
                          ({ key, count, bySeverity }) => ({ key, count, bySeverity }),
                      ),
                  }
                : {}),
            ...(result.failCheck ? { failCheck: result.failCheck } : {}),
            ...(result.ratchet ? { ratchet: result.ratchet } : {}),
        };
        return `${JSON.stringify(payload, null, 2)}\n`;
    }
    return `${JSON.stringify(result, null, 2)}\n`;
}

export function formatHealthSarif(result) {
    const ruleMap = new Map(),
        results = [];
    for (const f of (result.findings ?? []).filter((x) => !x.waived)) {
        if (!ruleMap.has(f.rule)) {
            ruleMap.set(f.rule, {
                id: f.rule,
                name: f.rule,
                shortDescription: { text: `${f.category}: ${f.rule}` },
                properties: { category: f.category },
            });
        }
        results.push({
            ruleId: f.rule,
            level: SARIF_LEVEL[f.severity] ?? "warning",
            message: { text: f.message },
            locations: [
                {
                    physicalLocation: {
                        artifactLocation: { uri: f.file },
                        region: {
                            startLine: Math.max(1, Number(f.line) || 1),
                            endLine: Math.max(1, Number(f.endLine || f.line) || 1),
                        },
                    },
                },
            ],
            properties: { severity: f.severity, category: f.category, ...(f.symbol ? { symbol: f.symbol } : {}) },
        });
    }
    return `${JSON.stringify(
        {
            $schema: "https://json.schemastore.org/sarif-2.1.0.json",
            version: "2.1.0",
            runs: [
                {
                    tool: {
                        driver: {
                            name: "plexer health",
                            informationUri: SARIF_INFORMATION_URI,
                            rules: [...ruleMap.values()],
                        },
                    },
                    results,
                    properties: {
                        objectiveScore: result.score?.objective ?? 100,
                        waivedCount: result.score?.waivedCount ?? 0,
                    },
                },
            ],
        },
        null,
        2,
    )}\n`;
}

const makeDirNode = (name, path) => ({
    name,
    path,
    kind: "dir",
    loc: 0,
    file_count: 0,
    open_issues: 0,
    waived_issues: 0,
    fan_in: 0,
    fan_out: 0,
    total_churn: 0,
    children: [],
    _dirMap: new Map(),
});

export function buildTreemapData(
    graph,
    findings,
    scoreResult,
    { fanInByFile = new Map(), fanOutByFile = new Map(), gitHistory = null, scopeDir = "", scanned = true } = {},
) {
    const activeByFile = new Map(),
        waivedByFile = new Map();
    for (const f of findings ?? []) {
        const p = normPath(f.file);
        if (!p) continue;
        if (f.waived) {
            waivedByFile.set(p, (waivedByFile.get(p) || 0) + 1);
            continue;
        }
        let list = activeByFile.get(p);
        if (!list) activeByFile.set(p, (list = []));
        list.push(f);
    }
    const rootDir = makeDirNode(scopeDir || ".", scopeDir || "");
    const ensureDir = (dirPath) => {
        if (!dirPath || dirPath === "." || dirPath === scopeDir) return rootDir;
        const rel = scopeDir && dirPath.startsWith(`${scopeDir}/`) ? dirPath.slice(scopeDir.length + 1) : dirPath;
        let cur = rootDir,
            acc = scopeDir;
        for (const seg of rel.split("/").filter(Boolean)) {
            acc = acc ? `${acc}/${seg}` : seg;
            let next = cur._dirMap.get(seg);
            if (!next) {
                next = makeDirNode(seg, acc);
                cur._dirMap.set(seg, next);
                cur.children.push(next);
            }
            cur = next;
        }
        return cur;
    };

    const histFiles = gitHistory?.files ?? {};
    for (const n of graph?.nodes ?? []) {
        if (n.kind !== "file" || !n.path) continue;
        const p = normPath(n.path);
        if (scopeDir && p !== scopeDir && !p.startsWith(`${scopeDir}/`)) continue;
        const zone = classifyZone(p);
        if (zone === "vendor" || zone === "generated") continue;
        const span = parseNodeSpan(n);
        const loc = span ? span.end : Math.max(1, Math.round((n.chars || 40) / 40));
        const fileFindings = (activeByFile.get(p) ?? []).sort(
            (a, b) => (SEVERITY_ORDER[b.severity] ?? 0) - (SEVERITY_ORDER[a.severity] ?? 0) || a.line - b.line,
        );
        const churn = Number(histFiles[p]?.commits ?? 0);
        const parentDir = posix.dirname(p);
        ensureDir(parentDir === "." ? "" : parentDir).children.push({
            name: posix.basename(p),
            path: p,
            kind: "file",
            zone,
            loc,
            file_count: 1,
            open_issues: fileFindings.length,
            waived_issues: waivedByFile.get(p) || 0,
            fan_in: fanInByFile.get(p) || 0,
            fan_out: fanOutByFile.get(p) || 0,
            churn,
            total_churn: churn,
            issues: fileFindings.slice(0, 50).map((f) => ({
                rule: f.rule,
                category: f.category,
                severity: f.severity,
                span: fmtSpan(f),
                line: f.line,
                endLine: f.endLine,
                symbol: f.symbol,
                message: f.message,
                detector: f.rule,
                summary: f.message,
            })),
            ...(fileFindings.length > 50 ? { issues_truncated: fileFindings.length - 50 } : {}),
        });
    }

    const rollup = (node) => {
        if (node.kind === "file") return node;
        for (const ch of node.children) {
            rollup(ch);
            for (const k of ["loc", "file_count", "open_issues", "waived_issues", "fan_in", "fan_out", "total_churn"])
                node[k] += ch[k] || 0;
        }
        node.children.sort((a, b) => (b.open_issues || 0) - (a.open_issues || 0) || (b.loc || 0) - (a.loc || 0));
        delete node._dirMap;
        return node;
    };
    rollup(rootDir);

    const dimensions = Object.fromEntries(
        HEALTH_DIMENSIONS.map((d) => [d.id, scoreResult?.dimensions?.[d.id]?.score ?? 100]),
    );
    return {
        version: 2,
        meta: {
            scanned,
            scope: scopeDir || "repo",
            file_count: rootDir.file_count,
            loc: rootDir.loc,
            open_issues: rootDir.open_issues,
            waived_issues: scoreResult?.waivedCount ?? rootDir.waived_issues,
        },
        scores: {
            scanned,
            objective: scoreResult?.objective ?? 100,
            grade: scoreResult?.grade ?? "A",
            waived_count: scoreResult?.waivedCount ?? 0,
            active_count: scoreResult?.activeCount ?? rootDir.open_issues,
            dimensions,
        },
        tree: rootDir,
    };
}

export function formatHealthTree(treemapPayload, { depth = 2, sort = "issues", detail = false } = {}) {
    const tree = treemapPayload?.tree;
    if (!tree) return "No indexed files found.\n";
    const sc = treemapPayload.scores ?? {};
    const lines = [
        `plexer health tree (${treemapPayload.meta?.scope || "repo"}) — Score ${sc.objective ?? 100}/100 (${sc.grade ?? "A"}) · ${tree.file_count} files · ${tree.loc} LOC · ${tree.open_issues} active${sc.waived_count ? ` · ${sc.waived_count} waived` : ""}`,
        "",
    ];
    const metricOf = (n) =>
        (sort === "loc"
            ? n.loc
            : sort === "coupling"
              ? (n.fan_in || 0) + (n.fan_out || 0)
              : sort === "churn"
                ? n.total_churn
                : n.open_issues) || 0;
    const walk = (node, curDepth, indent) => {
        const listed = (node.children ?? []).filter((ch) => sort !== "issues" || ch.open_issues);
        for (const ch of listed.sort((a, b) => metricOf(b) - metricOf(a) || (b.loc || 0) - (a.loc || 0))) {
            const label = ch.kind === "dir" ? `${ch.name}/` : ch.name;
            lines.push(
                `${indent}${label.padEnd(Math.max(20, 34 - indent.length))} ${plural(ch.open_issues, "finding")} · ${ch.loc} lines · ←${ch.fan_in} →${ch.fan_out}${ch.total_churn ? ` · churn ${ch.total_churn}` : ""}`,
            );
            if (detail && ch.kind === "file" && ch.issues?.length > 0) {
                for (const iss of ch.issues.slice(0, 5))
                    lines.push(`${indent}  - [${iss.severity}] ${iss.rule} ${iss.span}: ${iss.message}`);
            }
            if (ch.kind === "dir" && curDepth < depth) walk(ch, curDepth + 1, `${indent}  `);
        }
    };
    walk(tree, 1, "  ");
    return `${lines.join("\n")}\n`;
}

export function formatHealthFix(fixResult) {
    if (!fixResult.ok && !fixResult.testsFailed) return `Error: ${fixResult.error}\n`;
    const statusLabel = fixResult.rolledBack ? "ROLLED BACK" : fixResult.applied ? "APPLIED" : "DRY-RUN";
    const lines = [
        `plexer health fix [${statusLabel}] (${(fixResult.fixers ?? []).join(", ")}) — ${fixResult.filesChanged} file(s), ${fixResult.totalEdits} edit(s)`,
    ];
    for (const c of fixResult.changes ?? [])
        lines.push(`  ${c.written ? "✓" : "~"} ${c.file} — ${c.edits} edit(s) [${c.rules.join(", ")}]`);
    if (fixResult.warnings?.length > 0) {
        lines.push("Warnings:");
        for (const w of fixResult.warnings) lines.push(`  ! ${w}`);
    }
    if (fixResult.skippedSyntaxErrors?.length > 0) {
        lines.push(`Skipped ${fixResult.skippedSyntaxErrors.length} file(s) due to syntax guard:`);
        for (const s of fixResult.skippedSyntaxErrors)
            lines.push(`  ! ${s.file}:L${s.line ?? "?"} (${s.rules.join(", ")})`);
    }
    if (fixResult.testSummary) lines.push(`Tests: ${fixResult.testSummary}`);
    if (fixResult.testsFailed) lines.push(`Error: ${fixResult.error || "Coupled tests failed after autofix."}`);
    if (fixResult.restoreErrors?.length > 0) {
        lines.push("Rollback errors:");
        for (const re of fixResult.restoreErrors) lines.push(`  ! ${re.file}: ${re.error}`);
    }
    if (!fixResult.applied && !fixResult.rolledBack && fixResult.filesChanged > 0)
        lines.push("Pass `--apply` to write these syntax-verified edits.");
    return `${lines.join("\n")}\n`;
}

export function formatHealthReview(reviewResult) {
    if (reviewResult?.ok === false) {
        return `${[`Error: ${reviewResult.error || "Review operation failed."}`, ...(reviewResult.rejected ?? []).map((r) => `  [rejected #${r.index}] ${r.reason}`)].join("\n")}\n`;
    }
    if (reviewResult.mode === "prepare") return reviewResult.prompt;
    if (reviewResult.mode === "import") {
        const lines = [
            `plexer health review --import — accepted ${reviewResult.acceptedCount} verified finding(s), rejected ${reviewResult.rejectedCount}`,
        ];
        for (const r of reviewResult.rejected ?? []) lines.push(`  [rejected #${r.index}] ${r.reason}`);
        for (const f of reviewResult.findings ?? [])
            lines.push(
                `  [${f.lens}/${f.severity}] ${f.file}:L${f.line}-L${f.endLine}${f.symbol ? ` (${f.symbol})` : ""} — ${f.message}`,
            );
        return `${lines.join("\n")}\n`;
    }
    if (!reviewResult.present) {
        return "No qualitative review imported yet. Run `plexer health review --prepare` to generate a 5-lens review packet, then `plexer health review --import <file>`.\n";
    }
    const lines = [
        `plexer health review — ${reviewResult.acceptedCount} verified finding(s) across 5 orthogonal lenses (decoupled from Objective Score)`,
        "",
    ];
    for (const f of reviewResult.findings ?? []) {
        lines.push(
            `  [${f.lens}/${f.severity}] ${f.file}:L${f.line}-L${f.endLine}${f.symbol ? ` (${f.symbol})` : ""} — ${f.message}`,
        );
        if (f.suggestion) lines.push(`      fix: ${f.suggestion}`);
    }
    return `${lines.join("\n")}\n`;
}

const activeFindingsOfRun = (r) => {
    if (typeof r?.activeCount === "number" && Number.isFinite(r.activeCount)) return r.activeCount;
    const total = Number(r?.findingsCount ?? 0) || 0;
    const waived = Number(r?.waivedCount ?? 0) || 0;
    return Math.max(0, total - waived);
};

const fmtSigned = (val, decimals = 1) => {
    const n = Number(val) || 0;
    const text = decimals > 0 ? n.toFixed(decimals) : String(Math.round(n));
    return n > 0 ? `+${text}` : text;
};

export function formatHealthTrend(trend) {
    const scope = trend?.scope || "repo";
    const runs = Array.isArray(trend?.runs) ? trend.runs : [];
    if (runs.length === 0) {
        return (
            [
                `plexer health trend (${scope}) — no saved health runs yet.`,
                "Run `plexer health` to record a baseline health snapshot.",
            ].join("\n") + "\n"
        );
    }
    const latest = trend.latest ?? runs[runs.length - 1];
    const previous = trend.previous ?? (runs.length >= 2 ? runs[runs.length - 2] : null);
    const scoreDelta =
        typeof trend.scoreDelta === "number" && Number.isFinite(trend.scoreDelta)
            ? trend.scoreDelta
            : previous
              ? Math.round((Number(latest?.objectiveScore ?? 0) - Number(previous?.objectiveScore ?? 0)) * 10) / 10
              : null;
    const findingsDelta =
        typeof trend.findingsDelta === "number" && Number.isFinite(trend.findingsDelta)
            ? trend.findingsDelta
            : previous
              ? activeFindingsOfRun(latest) - activeFindingsOfRun(previous)
              : null;
    const direction =
        trend.direction ||
        (runs.length < 2 ? "initial" : scoreDelta > 0.1 ? "improving" : scoreDelta < -0.1 ? "regressing" : "stable");

    const trajectory = runs.map((r) => Number(r?.objectiveScore ?? 0).toFixed(1)).join(" -> ");
    const scoreSummary =
        scoreDelta !== null ? `${trajectory} (${fmtSigned(scoreDelta, 1)})` : `${trajectory} (initial)`;
    const latestActive = activeFindingsOfRun(latest);
    const findingsSummary =
        findingsDelta !== null
            ? `${latestActive} active (${fmtSigned(findingsDelta, 0)} vs previous)`
            : `${latestActive} active (baseline)`;

    const lines = [
        `plexer health trend (${scope}) — ${direction} · ${runs.length} run(s)`,
        `  Score:    ${scoreSummary}`,
        `  Findings: ${findingsSummary}`,
        "",
        "  Run    Date        Commit   Score                    Active  Waived",
    ];
    for (let i = 0; i < runs.length; i++) {
        const r = runs[i];
        const runLabel = (r?.id != null ? `#${r.id}` : `#${i + 1}`).padEnd(6);
        const ts = Number(r?.createdAt);
        const dateStr = Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString().slice(0, 10) : "-         ";
        const sha = (r?.gitSha ? String(r.gitSha).slice(0, 7) : "-").padEnd(7);
        const sc = Number(r?.objectiveScore ?? 0);
        const bar = renderScoreBar(sc, 16);
        const act = String(activeFindingsOfRun(r)).padStart(6);
        const wv = String(Number(r?.waivedCount ?? 0) || 0).padStart(7);
        lines.push(`  ${runLabel} ${dateStr}  ${sha}  [${bar}] ${sc.toFixed(1).padStart(5)}  ${act} ${wv}`);
    }
    return `${lines.join("\n")}\n`;
}

export function formatHealthNext(result) {
    const sc = result?.score ?? {};
    const items = result?.items ?? [];
    const lines = [
        `plexer health next — Score ${sc.objective ?? 100}/100 (${sc.grade ?? "A"}) · ${items.length} priority target(s) of ${result?.totalActive ?? 0} active`,
    ];
    if (items.length === 0) {
        lines.push("  No actionable findings remain.");
        return `${lines.join("\n")}\n`;
    }
    lines.push("");
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const fixHint =
            it.autofixable && (it.autofixRule || it.topRule)
                ? ` · autofix: plexer health fix ${it.autofixRule || it.topRule} --apply`
                : SPLIT_RULES.has(it.topRule) && SPLITTABLE_FILE_RE.test(it.file)
                  ? ` · split: plexer refactor split-file ${it.file} --by-cluster --apply`
                  : "";
        lines.push(
            `${i + 1}. [${String(it.maxSeverity || "medium").toUpperCase()}] ${it.file}:${it.span} (${it.count} finding(s), roi=${it.roi})${fixHint}`,
        );
        for (const f of it.findings.slice(0, 3)) {
            lines.push(`   - ${f.rule}@${fmtSpan(f)}: ${f.message}`);
        }
        if (it.findings.length > 3) lines.push(`   - … (+${it.findings.length - 3} more in this file)`);
        lines.push(`   verify: plexer test ${it.file}`);
    }
    return `${lines.join("\n")}\n`;
}
