#!/usr/bin/env node
/**
 * Deterministic Offline Ground-Truth Extraction Benchmark (`bench/extract-ground-truth.js`).
 *
 * Evaluates 100% offline WASM Tree-sitter symbol & edge extraction across:
 *   - 9 depth-tier languages (TS, JS, TSX, Python, Go, Java, Kotlin, Swift, PHP, R)
 *   - Luau
 *   - 3 SFC containers (Vue, Svelte, Astro)
 *   - 5 breadth languages scheduled for depth promotion (Rust, C, C++, C#, Ruby, Elixir)
 *
 * Usage:
 *   node bench/extract-ground-truth.js [--json] [--gate] [--lang <name>] [--verbose]
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { buildGraph } from "../src/index.js";
import { loadGraphCached } from "../src/context/graph-store.js";
import { ARTIFACT_LINK_RELATIONS, isArtifactNode } from "../src/context/symbol-query.js";
import { FILE_NODE_KINDS } from "../src/util/fs.js";
import { stripOrdinals } from "../src/util/id.js";
import { spanRange } from "../src/util/spans.js";

const FIXTURES_ROOT = resolve(import.meta.dirname, "fixtures", "extract-gt");

export const EXTRACT_GT_THRESHOLDS = Object.freeze({
    symbolF1: 0.99,
    edgeF1: 0.99,
    callSiteExactRate: 0.99,
    falsePositiveRate: 0.01,
});

function round4(n) {
    return Number((Number.isFinite(n) ? n : 0).toFixed(4));
}

function f1Score(tp, fp, fn) {
    const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
    const recall = tp + fn > 0 ? tp / (tp + fn) : 1;
    const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
    return { precision, recall, f1 };
}

function ownerFromNodeId(id, path, name) {
    if (!id || !path || !id.startsWith(`${path}#`))
        return null;
    const tail = stripOrdinals(id.slice(path.length + 1));
    if (!name || !tail.endsWith(`.${name}`))
        return null;
    const prefix = tail.slice(0, tail.length - name.length - 1);
    return prefix || null;
}

function kindMatches(actualKind, expectedKind) {
    if (!expectedKind)
        return true;
    if (Array.isArray(expectedKind))
        return expectedKind.includes(actualKind);
    return actualKind === expectedKind;
}

function ownerMatches(node, expectedOwner) {
    if (expectedOwner === undefined)
        return true;
    const derived = ownerFromNodeId(node.id, node.path, node.name);
    if (expectedOwner === null)
        return !node.owner && !derived;
    if (node.owner === expectedOwner || derived === expectedOwner)
        return true;
    if (derived && derived.split(".").pop() === expectedOwner)
        return true;
    return false;
}

function nodeMatchesSpec(node, spec) {
    if (!node || !spec)
        return false;
    if (spec.path && node.path !== spec.path)
        return false;
    if (spec.anySymbol)
        return true;
    if (!spec.name)
        return node.kind === "file";
    if (node.name !== spec.name)
        return false;
    if (!kindMatches(node.kind, spec.kind))
        return false;
    if (!ownerMatches(node, spec.owner))
        return false;
    if (spec.startLine !== undefined) {
        const sr = spanRange(node.span);
        if (!sr || sr.start !== spec.startLine)
            return false;
    }
    return true;
}

function extractEdgeCallLines(edge) {
    if (!edge)
        return new Set();
    const lines = new Set();
    if (typeof edge.line === "number" && Number.isFinite(edge.line))
        lines.add(edge.line);
    if (Array.isArray(edge.sites)) {
        for (const ln of edge.sites) {
            if (typeof ln === "number" && Number.isFinite(ln))
                lines.add(ln);
        }
    }
    if (Array.isArray(edge.lines)) {
        for (const ln of edge.lines) {
            if (typeof ln === "number" && Number.isFinite(ln))
                lines.add(ln);
        }
    }
    if (Array.isArray(edge.callSites)) {
        for (const cs of edge.callSites) {
            const ln = typeof cs === "number" ? cs : cs?.line;
            if (typeof ln === "number" && Number.isFinite(ln))
                lines.add(ln);
        }
    }
    return lines;
}

function formatSpec(spec) {
    if (!spec)
        return "<null>";
    const head = spec.path ?? "?";
    if (!spec.name)
        return spec.anySymbol ? `${head}#*` : head;
    const sym = spec.owner ? `${spec.owner}.${spec.name}` : spec.name;
    const ln = spec.startLine !== undefined ? `@L${spec.startLine}` : "";
    return `${head}#${sym}${ln}`;
}

function artifactEndpointMatches(endpointId, spec, byId) {
    if (!spec)
        return false;
    const node = byId.get(endpointId);
    if (spec.name) {
        return Boolean(node && nodeMatchesSpec(node, spec));
    }
    if (spec.anyTarget)
        return true;
    return endpointId === spec.path || node?.path === spec.path;
}

function evaluateArtifactsSuite(gt, graph) {
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));

    // 1. Unified non-pruned file catalog nodes (all FILE_NODE_KINDS)
    const predFiles = graph.nodes.filter((n) => FILE_NODE_KINDS.has(n.kind));
    const expectedFiles = gt.files ?? [];
    const matchedPredIdx = new Set();
    const missingSymbols = [];
    let symbolTP = 0;

    for (const exp of expectedFiles) {
        const idx = predFiles.findIndex((p, i) =>
            !matchedPredIdx.has(i) &&
            p.path === exp.path &&
            (!exp.kind || kindMatches(p.kind, exp.kind))
        );
        if (idx !== -1) {
            matchedPredIdx.add(idx);
            symbolTP++;
        } else {
            missingSymbols.push(`${exp.path} [${exp.kind ?? "*"}]`);
        }
    }

    const extraSymbols = [];
    for (let i = 0; i < predFiles.length; i++) {
        if (!matchedPredIdx.has(i)) {
            const p = predFiles[i];
            extraSymbols.push(`${p.path} [${p.kind}]`);
        }
    }
    const symbolFP = extraSymbols.length;
    const symbolFN = missingSymbols.length;
    const symStats = f1Score(symbolTP, symbolFP, symbolFN);

    // 2. Cross-artifact & file edges (`doc_link`, `manifest_link`, `workflow_link`, `asset_link`)
    const predEdges = graph.edges.filter((e) => ARTIFACT_LINK_RELATIONS.has(e.relation));
    const expectedEdges = gt.edges ?? [];
    const matchedPredEdgeIdx = new Set();
    const missingEdges = [];
    let edgeTP = 0;

    for (const exp of expectedEdges) {
        const expBroken = Boolean(exp.broken);
        const idx = predEdges.findIndex((pe, pi) => {
            if (matchedPredEdgeIdx.has(pi))
                return false;
            if (pe.relation !== exp.relation)
                return false;
            if (Boolean(pe.broken) !== expBroken)
                return false;
            if (exp.reason !== undefined && pe.reason !== exp.reason)
                return false;
            return artifactEndpointMatches(pe.source, exp.source, byId)
                && artifactEndpointMatches(pe.target, exp.target, byId);
        });
        if (idx !== -1) {
            matchedPredEdgeIdx.add(idx);
            edgeTP++;
        } else {
            missingEdges.push(
                `${exp.relation}: ${formatSpec(exp.source)} -> ${formatSpec(exp.target)}` +
                `${expBroken ? ` [broken${exp.reason ? `:${exp.reason}` : ""}]` : ""}`
            );
        }
    }

    const extraEdges = [];
    for (let i = 0; i < predEdges.length; i++) {
        if (!matchedPredEdgeIdx.has(i)) {
            const e = predEdges[i];
            extraEdges.push(`${e.relation}: ${e.source} -> ${e.target}${e.broken ? ` [broken:${e.reason ?? ""}]` : ""}`);
        }
    }
    const edgeFP = extraEdges.length;
    const edgeFN = missingEdges.length;
    const edgeStats = f1Score(edgeTP, edgeFP, edgeFN);

    // 3. Negative traps (forbidden edges, excluded files like secrets/gitignored, no-broken-from guards)
    const negativeTraps = gt.negativeTraps ?? [];
    const trapViolationsList = [];
    for (const trap of negativeTraps) {
        if (trap.excludedPath) {
            const hitNode = graph.nodes.find((n) => n.path === trap.excludedPath || n.id === trap.excludedPath);
            if (hitNode)
                trapViolationsList.push(`excludedPath: ${hitNode.id} [${hitNode.kind}] (${trap.reason})`);
            continue;
        }
        if (trap.noBrokenFrom) {
            const hitBroken = predEdges.find((pe) => pe.source === trap.noBrokenFrom && pe.broken);
            if (hitBroken)
                trapViolationsList.push(`brokenEdge: ${hitBroken.source} -> ${hitBroken.target} (${trap.reason})`);
            continue;
        }
        const hit = predEdges.find((pe) => {
            if (trap.relation && pe.relation !== trap.relation)
                return false;
            if (trap.broken !== undefined && Boolean(pe.broken) !== Boolean(trap.broken))
                return false;
            return artifactEndpointMatches(pe.source, trap.source, byId)
                && artifactEndpointMatches(pe.target, trap.target, byId);
        });
        if (hit) {
            trapViolationsList.push(`${hit.relation}: ${hit.source} -> ${hit.target} (${trap.reason})`);
        }
    }
    const trapViolations = trapViolationsList.length;
    const negativeTrapsTotal = negativeTraps.length;
    const trueNegatives = Math.max(0, negativeTrapsTotal - trapViolations);
    const falsePositiveRate = edgeFP + trueNegatives > 0 ? edgeFP / (edgeFP + trueNegatives) : 0;

    return {
        language: gt.language,
        tier: gt.tier ?? "artifacts",
        symbolPrecision: round4(symStats.precision),
        symbolRecall: round4(symStats.recall),
        symbolF1: round4(symStats.f1),
        edgePrecision: round4(edgeStats.precision),
        edgeRecall: round4(edgeStats.recall),
        edgeF1: round4(edgeStats.f1),
        callSiteExactRate: 1,
        falsePositiveRate: round4(falsePositiveRate),
        trapViolations,
        negativeTrapsTotal,
        counts: {
            symbolTP,
            symbolFP,
            symbolFN,
            edgeTP,
            edgeFP,
            edgeFN,
            callSitesExact: 0,
            callSitesTotal: 0,
        },
        gaps: {
            missingSymbols,
            extraSymbols,
            missingEdges,
            extraEdges,
            missedCallSites: [],
            trapViolations: trapViolationsList,
        },
    };
}

function evaluateSuite(gt, graph) {
    if (gt.mode === "artifacts" || gt.language === "_artifacts")
        return evaluateArtifactsSuite(gt, graph);
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));

    // 1. Symbols (exclude trivial file nodes and segregated non-code artifact nodes)
    const predSymbols = graph.nodes.filter((n) => n.kind !== "file" && !isArtifactNode(n));
    const expectedSymbols = gt.symbols ?? [];
    const matchedPredSymIdx = new Set();
    const missingSymbols = [];
    let symbolTP = 0;

    for (const exp of expectedSymbols) {
        const idx = predSymbols.findIndex((p, i) => !matchedPredSymIdx.has(i) && nodeMatchesSpec(p, exp));
        if (idx !== -1) {
            matchedPredSymIdx.add(idx);
            symbolTP++;
        } else {
            missingSymbols.push(formatSpec(exp));
        }
    }

    const extraSymbols = [];
    for (let i = 0; i < predSymbols.length; i++) {
        if (!matchedPredSymIdx.has(i)) {
            const p = predSymbols[i];
            extraSymbols.push(`${p.id} [${p.kind}]`);
        }
    }
    const symbolFP = extraSymbols.length;
    const symbolFN = missingSymbols.length;
    const symStats = f1Score(symbolTP, symbolFP, symbolFN);

    // 2. Semantic edges (exclude trivial structural `contains` edges and segregated cross-artifact links)
    const predEdges = graph.edges.filter((e) => e.relation !== "contains" && !ARTIFACT_LINK_RELATIONS.has(e.relation));
    const expectedEdges = gt.edges ?? [];
    const matchedPredEdgeIdx = new Set();
    const matchedExpectedEdgeToPred = new Map();
    const missingEdges = [];
    let edgeTP = 0;

    for (let ei = 0; ei < expectedEdges.length; ei++) {
        const exp = expectedEdges[ei];
        const idx = predEdges.findIndex((pe, pi) => {
            if (matchedPredEdgeIdx.has(pi))
                return false;
            if (pe.relation !== exp.relation)
                return false;
            const srcNode = byId.get(pe.source);
            const tgtNode = byId.get(pe.target);
            return nodeMatchesSpec(srcNode, exp.source) && nodeMatchesSpec(tgtNode, exp.target);
        });
        if (idx !== -1) {
            matchedPredEdgeIdx.add(idx);
            matchedExpectedEdgeToPred.set(ei, predEdges[idx]);
            edgeTP++;
        } else {
            missingEdges.push(`${exp.relation}: ${formatSpec(exp.source)} -> ${formatSpec(exp.target)}${exp.hardCase ? ` [${exp.hardCase}]` : ""}`);
        }
    }

    // Implied / benign auxiliary edges that do not constitute false positives:
    // - `imports: A -> B` alongside `reexports: A -> B`
    // - unresolved external/stdlib bare specifiers (e.g. `typing`, `abc`, `ABC`) that are not local broken relative paths
    // - `references: S -> T` (or file -> T) when S (or file) already has a verified expected edge to T (or its file for namespace imports)
    const isBenignAuxiliaryEdge = (pe) => {
        if ((pe.relation === "imports" || pe.relation === "extends" || pe.relation === "implements") && !byId.has(pe.target)) {
            const looksLocal = pe.target.startsWith(".") || pe.target.includes("/") || pe.target.includes("\\");
            if (!looksLocal)
                return true;
        }
        if (pe.relation === "imports") {
            return expectedEdges.some((exp) =>
                exp.relation === "reexports" &&
                nodeMatchesSpec(byId.get(pe.source), exp.source) &&
                nodeMatchesSpec(byId.get(pe.target), exp.target)
            );
        }
        if (pe.relation === "references") {
            const srcNode = byId.get(pe.source);
            const tgtNode = byId.get(pe.target);
            if (!srcNode || !tgtNode || srcNode.kind === "file" || tgtNode.kind === "file")
                return false;
            return expectedEdges.some((exp) =>
                Boolean(exp.source?.name) &&
                Boolean(exp.target?.name) &&
                nodeMatchesSpec(srcNode, exp.source) &&
                nodeMatchesSpec(tgtNode, exp.target)
            );
        }
        return false;
    };

    const extraEdges = [];
    for (let i = 0; i < predEdges.length; i++) {
        if (!matchedPredEdgeIdx.has(i) && !isBenignAuxiliaryEdge(predEdges[i])) {
            const e = predEdges[i];
            extraEdges.push(`${e.relation}: ${e.source} -> ${e.target}`);
        }
    }
    const edgeFP = extraEdges.length;
    const edgeFN = missingEdges.length;
    const edgeStats = f1Score(edgeTP, edgeFP, edgeFN);

    // 3. Exact AST call-site line numbers
    let callSitesTotal = 0;
    let callSitesExact = 0;
    const missedCallSites = [];
    for (let ei = 0; ei < expectedEdges.length; ei++) {
        const exp = expectedEdges[ei];
        if (exp.relation !== "calls" || !Array.isArray(exp.callSiteLines) || exp.callSiteLines.length === 0)
            continue;
        const matchedEdge = matchedExpectedEdgeToPred.get(ei);
        const actualLines = extractEdgeCallLines(matchedEdge);
        for (const expectedLine of exp.callSiteLines) {
            callSitesTotal++;
            if (actualLines.has(expectedLine)) {
                callSitesExact++;
            } else {
                missedCallSites.push(
                    `${formatSpec(exp.source)} -> ${formatSpec(exp.target)} expected L${expectedLine} (got ${actualLines.size ? [...actualLines].join(",") : "none"})`
                );
            }
        }
    }
    const callSiteExactRate = callSitesTotal > 0 ? callSitesExact / callSitesTotal : 1;

    // 4. Negative traps & False Positive Rate
    const negativeTraps = gt.negativeTraps ?? [];
    const trapViolationsList = [];
    for (const trap of negativeTraps) {
        const hit = predEdges.find((pe) => {
            if (pe.relation !== trap.relation)
                return false;
            const srcNode = byId.get(pe.source);
            const tgtNode = byId.get(pe.target);
            return nodeMatchesSpec(srcNode, trap.source) && nodeMatchesSpec(tgtNode, trap.target);
        });
        if (hit) {
            trapViolationsList.push(`${trap.relation}: ${hit.source} -> ${hit.target} (${trap.reason})`);
        }
    }
    const trapViolations = trapViolationsList.length;
    const negativeTrapsTotal = negativeTraps.length;
    const trueNegatives = Math.max(0, negativeTrapsTotal - trapViolations);
    const falsePositiveRate = edgeFP + trueNegatives > 0 ? edgeFP / (edgeFP + trueNegatives) : 0;

    return {
        language: gt.language,
        tier: gt.tier,
        symbolPrecision: round4(symStats.precision),
        symbolRecall: round4(symStats.recall),
        symbolF1: round4(symStats.f1),
        edgePrecision: round4(edgeStats.precision),
        edgeRecall: round4(edgeStats.recall),
        edgeF1: round4(edgeStats.f1),
        callSiteExactRate: round4(callSiteExactRate),
        falsePositiveRate: round4(falsePositiveRate),
        trapViolations,
        negativeTrapsTotal,
        counts: {
            symbolTP,
            symbolFP,
            symbolFN,
            edgeTP,
            edgeFP,
            edgeFN,
            callSitesExact,
            callSitesTotal,
        },
        gaps: {
            missingSymbols,
            extraSymbols,
            missingEdges,
            extraEdges,
            missedCallSites,
            trapViolations: trapViolationsList,
        },
    };
}

function discoverSuites(filterLang) {
    if (!existsSync(FIXTURES_ROOT))
        throw new Error(`Missing extract-gt fixtures directory: ${FIXTURES_ROOT}`);
    const dirs = readdirSync(FIXTURES_ROOT, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
    const suites = [];
    for (const dirName of dirs) {
        const suiteDir = join(FIXTURES_ROOT, dirName);
        const gtPath = join(suiteDir, "ground-truth.json");
        if (!existsSync(gtPath))
            continue;
        const gt = JSON.parse(readFileSync(gtPath, "utf8"));
        if (filterLang && gt.language !== filterLang && dirName !== filterLang)
            continue;
        suites.push({ dirName, suiteDir, gt });
    }
    if (filterLang && suites.length === 0) {
        throw new Error(`No extract-gt suite found for language "${filterLang}"`);
    }
    return suites;
}

export async function runExtractGroundTruth({ lang = null, gate = false, json = false, verbose = false } = {}) {
    const suites = discoverSuites(lang);
    const perLanguage = {};
    const totals = {
        symbolTP: 0,
        symbolFP: 0,
        symbolFN: 0,
        edgeTP: 0,
        edgeFP: 0,
        edgeFN: 0,
        callSitesExact: 0,
        callSitesTotal: 0,
        trapViolations: 0,
        negativeTrapsTotal: 0,
    };

    for (const { suiteDir, gt } of suites) {
        const workDir = mkdtempSync(join(tmpdir(), `plexer-extract-gt-${gt.language}-`));
        try {
            cpSync(suiteDir, workDir, {
                recursive: true,
                filter: (src) => !src.endsWith("ground-truth.json"),
            });
            if (gt.syntheticFiles && typeof gt.syntheticFiles === "object") {
                for (const [rel, body] of Object.entries(gt.syntheticFiles)) {
                    const dest = join(workDir, rel);
                    mkdirSync(dirname(dest), { recursive: true });
                    writeFileSync(dest, body, "utf8");
                }
            }
            const buildRes = await buildGraph(workDir, { reuse: false, graphOnly: true });
            const graph = loadGraphCached(buildRes.contextDir);
            if (!graph)
                throw new Error(`Failed to load built graph for ${gt.language}`);
            const suiteRes = evaluateSuite(gt, graph);
            perLanguage[gt.language] = suiteRes;

            for (const key of Object.keys(totals)) {
                if (key in suiteRes.counts)
                    totals[key] += suiteRes.counts[key];
                else
                    totals[key] += suiteRes[key];
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    }

    const aggSym = f1Score(totals.symbolTP, totals.symbolFP, totals.symbolFN);
    const aggEdge = f1Score(totals.edgeTP, totals.edgeFP, totals.edgeFN);
    const aggCallSiteExactRate = totals.callSitesTotal > 0 ? totals.callSitesExact / totals.callSitesTotal : 1;
    const aggTrueNegatives = Math.max(0, totals.negativeTrapsTotal - totals.trapViolations);
    const aggFpr = totals.edgeFP + aggTrueNegatives > 0
        ? totals.edgeFP / (totals.edgeFP + aggTrueNegatives)
        : 0;

    const aggregate = {
        languages: Object.keys(perLanguage).length,
        symbolPrecision: round4(aggSym.precision),
        symbolRecall: round4(aggSym.recall),
        symbolF1: round4(aggSym.f1),
        edgePrecision: round4(aggEdge.precision),
        edgeRecall: round4(aggEdge.recall),
        edgeF1: round4(aggEdge.f1),
        callSiteExactRate: round4(aggCallSiteExactRate),
        falsePositiveRate: round4(aggFpr),
        trapViolations: totals.trapViolations,
        negativeTrapsTotal: totals.negativeTrapsTotal,
        counts: {
            symbolTP: totals.symbolTP,
            symbolFP: totals.symbolFP,
            symbolFN: totals.symbolFN,
            edgeTP: totals.edgeTP,
            edgeFP: totals.edgeFP,
            edgeFN: totals.edgeFN,
            callSitesExact: totals.callSitesExact,
            callSitesTotal: totals.callSitesTotal,
        },
    };

    const failures = [];
    if (aggregate.symbolF1 < EXTRACT_GT_THRESHOLDS.symbolF1)
        failures.push(`symbolF1=${aggregate.symbolF1} < ${EXTRACT_GT_THRESHOLDS.symbolF1}`);
    if (aggregate.edgeF1 < EXTRACT_GT_THRESHOLDS.edgeF1)
        failures.push(`edgeF1=${aggregate.edgeF1} < ${EXTRACT_GT_THRESHOLDS.edgeF1}`);
    if (aggregate.callSiteExactRate < EXTRACT_GT_THRESHOLDS.callSiteExactRate)
        failures.push(`callSiteExactRate=${aggregate.callSiteExactRate} < ${EXTRACT_GT_THRESHOLDS.callSiteExactRate}`);
    if (aggregate.falsePositiveRate > EXTRACT_GT_THRESHOLDS.falsePositiveRate)
        failures.push(`falsePositiveRate=${aggregate.falsePositiveRate} > ${EXTRACT_GT_THRESHOLDS.falsePositiveRate}`);
    if (aggregate.trapViolations > 0)
        failures.push(`trapViolations=${aggregate.trapViolations} > 0`);

    const result = {
        version: "1",
        thresholds: EXTRACT_GT_THRESHOLDS,
        aggregate,
        perLanguage,
        gate: {
            enforced: gate,
            passed: failures.length === 0,
            failures,
        },
    };

    if (!json) {
        console.log(`# Ground-Truth Extraction Benchmark (${aggregate.languages} languages)`);
        for (const [langName, r] of Object.entries(perLanguage)) {
            console.log(
                `  ${langName.padEnd(11)} [${r.tier.padEnd(7)}] ` +
                    `symF1=${r.symbolF1.toFixed(3)} (${r.counts.symbolTP}/${r.counts.symbolTP + r.counts.symbolFN}, FP=${r.counts.symbolFP}) | ` +
                    `edgeF1=${r.edgeF1.toFixed(3)} (${r.counts.edgeTP}/${r.counts.edgeTP + r.counts.edgeFN}, FP=${r.counts.edgeFP}) | ` +
                    `callSite=${r.callSiteExactRate.toFixed(3)} (${r.counts.callSitesExact}/${r.counts.callSitesTotal}) | ` +
                    `FPR=${r.falsePositiveRate.toFixed(4)} (traps=${r.trapViolations}/${r.negativeTrapsTotal})`
            );
            if (verbose) {
                for (const [k, items] of Object.entries(r.gaps)) {
                    if (items.length > 0)
                        console.log(`    ${k}: ${items.join(" ; ")}`);
                }
            }
        }
        console.log(
            `\nAggregate: symbolF1=${aggregate.symbolF1.toFixed(4)} | edgeF1=${aggregate.edgeF1.toFixed(4)} | ` +
                `callSiteExactRate=${aggregate.callSiteExactRate.toFixed(4)} | falsePositiveRate=${aggregate.falsePositiveRate.toFixed(4)} | ` +
                `traps=${aggregate.trapViolations}/${aggregate.negativeTrapsTotal}`
        );
        if (gate) {
            console.log(`Gate: ${result.gate.passed ? "PASS" : `FAIL (${failures.join("; ")})`}`);
        }
    }

    return result;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
    const args = process.argv.slice(2);
    const langIdx = args.indexOf("--lang");
    const lang = langIdx >= 0 ? args[langIdx + 1] : null;
    const gate = args.includes("--gate");
    const json = args.includes("--json");
    const verbose = args.includes("--verbose");
    const res = await runExtractGroundTruth({ lang, gate, json, verbose });
    if (json)
        console.log(JSON.stringify(res, null, 2));
    if (gate && !res.gate.passed)
        process.exit(1);
}
