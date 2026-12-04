/**
 * Coupling, cycle, architectural layer, temporal co-change, directory shape,
 * package census, private import, and filename convention detectors.
 */
import { basename, dirname } from "node:path";
import { analyzeGitHistory } from "../blast/history.js";
import { parseLayerRuleEntry } from "../blast/layer-rules.js";
import { globToRegExp } from "../util/paths.js";
import { spanRange } from "../util/span.js";
import { classifyStemConvention } from "./concerns.js";
import {
    ENTRYPOINT_BASENAME_RE,
    findStronglyConnectedComponents,
    isEntrypointPath,
    matchesFileFilter,
    normalizeGraphShape,
    reconstructDirectedCycle,
    resolveZone,
} from "./graph-topology.js";
import { mintIssueId } from "./state.js";
import { hasInlineSuppression, hasRobloxManifest, SCORED_ZONES } from "./zones.js";

function addRuntimeImportEdgeIfScored(e, nodeById, adj, zoneMap) {
    if (e.typeOnly === true || e.relation !== "imports" || e.confidence === "inferred") return;
    const sPath = nodeById.get(e.source)?.path || (adj.has(e.source) ? e.source : null);
    const tPath = nodeById.get(e.target)?.path || (adj.has(e.target) ? e.target : null);
    if (!sPath || !tPath || sPath === tPath || !adj.has(sPath)) return;
    if (SCORED_ZONES.has(resolveZone(zoneMap, tPath))) adj.get(sPath).add(tPath);
}

function buildRuntimeScoredFileAdj(rawGraph, zoneMap = null, fileFilter = null) {
    const graph = normalizeGraphShape(rawGraph);
    const nodeById = new Map((graph.nodes || []).map((n) => [n.id, n]));
    const adj = new Map();
    for (const n of graph.nodes || []) {
        if (n.kind !== "file" || !SCORED_ZONES.has(resolveZone(zoneMap, n.path)) || !matchesFileFilter(fileFilter, n.path)) {
            continue;
        }
        adj.set(n.path, new Set());
    }
    for (const e of graph.edges || []) addRuntimeImportEdgeIfScored(e, nodeById, adj, zoneMap);
    const out = new Map();
    for (const [k, set] of adj.entries()) out.set(k, [...set]);
    return out;
}

/**
 * Detect circular file dependencies (`file_cycles`), skipping `e.typeOnly === true` edges.
 */
export function detectCircularDeps(graphOrAdj, zoneMap = null, fileFilter = null) {
    const adj = graphOrAdj instanceof Map ? graphOrAdj : buildRuntimeScoredFileAdj(graphOrAdj, zoneMap, fileFilter);
    const sccs = findStronglyConnectedComponents(adj);
    const out = [];
    for (const comp of sccs) {
        if (fileFilter && !comp.some((f) => matchesFileFilter(fileFilter, f))) continue;
        const ordered = reconstructDirectedCycle(comp, adj);
        const primary = comp[0];
        const cycleChain = [...ordered, ordered[0]].join(" → ");
        out.push({
            id: mintIssueId("file_cycles", primary, `cycle_${comp.length}`),
            detector: "file_cycles",
            category: "coupling",
            dimension: "file_health",
            tier: "T4",
            confidence: "high",
            severity: comp.length >= 3 ? "high" : "medium",
            file: primary,
            line: 1,
            end_line: 1,
            span: "L1-L1",
            identifier: `${comp.length}-file cycle`,
            cycle: ordered,
            summary: `Circular file dependency cycle (${comp.length} files): ${cycleChain}`,
            suggestion: `Break the cycle by extracting shared types/helpers into a leaf module or inverting one dependency edge in ${cycleChain}.`,
        });
    }
    return out;
}

/**
 * Detect circular directory cycles (`directory_cycles`) including 3+ node cycles via Tarjan SCC,
 * skipping `e.typeOnly === true` edges.
 */
export function detectDirectoryCycles(graphOrAdj, zoneMap = null, fileFilter = null) {
    const adj = graphOrAdj instanceof Map ? graphOrAdj : buildRuntimeScoredFileAdj(graphOrAdj, zoneMap, fileFilter);
    const dirAdj = new Map();
    const dirEdgeCounts = new Map();
    for (const [srcFile, targets] of adj.entries()) {
        const srcDir = dirname(srcFile);
        if (srcDir === ".") continue;
        if (!dirAdj.has(srcDir)) dirAdj.set(srcDir, new Set());
        for (const tgtFile of targets) {
            const tgtDir = dirname(tgtFile);
            if (tgtDir === "." || tgtDir === srcDir) continue;
            dirAdj.get(srcDir).add(tgtDir);
            if (!dirAdj.has(tgtDir)) dirAdj.set(tgtDir, new Set());
            const key = `${srcDir} -> ${tgtDir}`;
            dirEdgeCounts.set(key, (dirEdgeCounts.get(key) || 0) + 1);
        }
    }

    const dirAdjArr = new Map();
    for (const [d, set] of dirAdj.entries()) dirAdjArr.set(d, [...set].sort());
    const sccs = findStronglyConnectedComponents(dirAdjArr);
    const out = [];
    for (const comp of sccs) {
        if (comp.length === 2) {
            const [dirA, dirB] = comp;
            const abCount = dirEdgeCounts.get(`${dirA} -> ${dirB}`) || 0;
            const baCount = dirEdgeCounts.get(`${dirB} -> ${dirA}`) || 0;
            out.push({
                id: mintIssueId("directory_cycles", dirA, dirB),
                detector: "directory_cycles",
                category: "coupling",
                dimension: "file_health",
                tier: "T4",
                confidence: "high",
                severity: "medium",
                file: dirA,
                line: 1,
                end_line: 1,
                span: "L1-L1",
                identifier: `${dirA} <-> ${dirB}`,
                cycle: comp,
                summary: `Reciprocal directory coupling between \`${dirA}\` (${abCount} edges) and \`${dirB}\` (${baCount} edges).`,
                suggestion: `Establish a one-way layering direction between \`${dirA}\` and \`${dirB}\` or move shared contracts into a common lower-level directory.`,
            });
        } else if (comp.length >= 3) {
            const dirA = comp[0];
            const ordered = reconstructDirectedCycle(comp, dirAdjArr);
            const cycleChain = [...ordered, ordered[0]].join(" → ");
            out.push({
                id: mintIssueId("directory_cycles", dirA, comp.slice(1).join("->")),
                detector: "directory_cycles",
                category: "coupling",
                dimension: "file_health",
                tier: "T4",
                confidence: "high",
                severity: "high",
                file: dirA,
                line: 1,
                end_line: 1,
                span: "L1-L1",
                identifier: `${comp.length}-dir cycle`,
                cycle: ordered,
                summary: `Circular directory dependency cycle (${comp.length} directories): ${cycleChain}.`,
                suggestion: `Establish a DAG layering order across ${ordered.join(", ")} by extracting shared contracts into a lower-level directory.`,
            });
        }
    }
    return out;
}

function checkCycleAndDirectoryCouplingIssues(runtimeScoredFileAdj, potentials, issues) {
    potentials.file_cycles = Math.max(1, runtimeScoredFileAdj.size);
    issues.push(...detectCircularDeps(runtimeScoredFileAdj));
    potentials.directory_cycles = Math.max(1, runtimeScoredFileAdj.size);
    issues.push(...detectDirectoryCycles(runtimeScoredFileAdj));
}

function checkImportAffinityIssues(scoredFileAdj, fileImportIn, zoneMap, potentials, issues) {
    for (const [filePath, outs] of scoredFileAdj.entries()) {
        potentials.import_affinity_outliers += 1;
        const ownDir = dirname(filePath);
        if (ownDir === ".") continue;
        const ins = [...(fileImportIn.get(filePath) || [])].filter((s) => SCORED_ZONES.has(zoneMap.get(s) || "production"));
        const allPeers = [...outs, ...ins];
        if (allPeers.length < 4) continue;
        const byDir = new Map();
        for (const p of allPeers) {
            const d = dirname(p);
            byDir.set(d, (byDir.get(d) || 0) + 1);
        }
        if ((byDir.get(ownDir) || 0) > 0) continue;
        for (const [peerDir, count] of byDir.entries()) {
            if (peerDir === ownDir || peerDir === ".") continue;
            const ratio = count / allPeers.length;
            if (ratio >= 0.7 && count >= 4) {
                issues.push({
                    id: mintIssueId("import_affinity_outliers", filePath, peerDir),
                    detector: "import_affinity_outliers",
                    category: "coupling",
                    dimension: "code_quality",
                    tier: "T3",
                    confidence: "medium",
                    severity: "low",
                    file: filePath,
                    line: 1,
                    end_line: 1,
                    span: "L1-L1",
                    identifier: basename(filePath),
                    summary: `Import affinity outlier: ${Math.round(ratio * 100)}% (${count}/${allPeers.length}) of \`${filePath}\`'s edges connect to \`${peerDir}/\` (0 in \`${ownDir}/\`).`,
                    suggestion: `Consider moving \`${filePath}\` into \`${peerDir}/\` using \`plexer health move ${filePath} ${peerDir}/${basename(filePath)}\`.`,
                });
                break;
            }
        }
    }
}

const THIN_WRAPPER_DIR_NAMES = new Set(["utils", "util", "helpers", "helper", "common", "shared", "core", "internal", "misc"]);

function collectTrackedDirectoryHierarchy(fileNodes, zoneMap) {
    const filesByDir = new Map();
    const childDirsByParent = new Map();
    const allTrackedDirs = new Set();

    for (const fNode of fileNodes) {
        const zone = zoneMap.get(fNode.path) || "production";
        if (!SCORED_ZONES.has(zone)) continue;
        const d = dirname(fNode.path);
        let arr = filesByDir.get(d);
        if (!arr) {
            arr = [];
            filesByDir.set(d, arr);
        }
        arr.push(fNode.path);

        const parts = d === "." ? [] : d.split("/");
        for (let idx = 0; idx < parts.length; idx++) {
            const curDir = parts.slice(0, idx + 1).join("/");
            allTrackedDirs.add(curDir);
            const parentDir = idx === 0 ? "." : parts.slice(0, idx).join("/");
            allTrackedDirs.add(parentDir);
            let children = childDirsByParent.get(parentDir);
            if (!children) {
                children = new Set();
                childDirsByParent.set(parentDir, children);
            }
            children.add(curDir);
        }
    }
    return { filesByDir, childDirsByParent, allTrackedDirs };
}

function inspectSingleDirectoryShape(dir, filesByDir, childDirsByParent, issues) {
    const list = filesByDir.get(dir) || [];
    const directChildren = [...(childDirsByParent.get(dir) || [])];
    const fileCount = list.length;
    const childDirCount = directChildren.length;
    const combinedScore = fileCount + 3 * childDirCount;
    const repFile = list[0] || (filesByDir.get(directChildren[0]) || [])[0] || dir;

    if (fileCount > 25 || (fileCount >= 12 && childDirCount >= 10 && combinedScore >= 35)) {
        issues.push({
            id: mintIssueId("flat_dirs", dir, "overloaded_dir"),
            detector: "flat_dirs",
            category: "coupling",
            dimension: "file_health",
            tier: "T4",
            confidence: "medium",
            severity: "low",
            file: repFile,
            line: 1,
            end_line: 1,
            span: "L1-L1",
            identifier: dir,
            kind: "overload",
            summary: `Flat directory \`${dir}/\` holds ${fileCount} production files and ${childDirCount} subdirectories (combined fan-out score ${combinedScore}).`,
            suggestion: `Group cohesive domains inside \`${dir}/\` into focused subdirectories using \`plexer health move\`.`,
        });
        return;
    }

    if (childDirCount >= 4) {
        const sparseChildren = directChildren.filter(
            (cd) => (filesByDir.get(cd) || []).length <= 1 && (childDirsByParent.get(cd) || new Set()).size === 0,
        );
        if (sparseChildren.length >= 4 && sparseChildren.length / childDirCount >= 0.7) {
            issues.push({
                id: mintIssueId("flat_dirs", dir, "fragmented_dir"),
                detector: "flat_dirs",
                category: "coupling",
                dimension: "file_health",
                tier: "T3",
                confidence: "medium",
                severity: "low",
                file: repFile,
                line: 1,
                end_line: 1,
                span: "L1-L1",
                identifier: "fragmented_dir",
                kind: "fragmentation",
                summary: `Fragmented directory \`${dir}/\` has ${sparseChildren.length}/${childDirCount} child directories holding <= 1 file each.`,
                suggestion: `Consolidate sparse single-file subdirectories under \`${dir}/\` into cohesive modules.`,
            });
            return;
        }
    }

    if (dir === ".") return;
    const dirBase = basename(dir).toLowerCase();
    const parentDir = dirname(dir);
    const parentSiblingCount = (filesByDir.get(parentDir) || []).length + (childDirsByParent.get(parentDir) || new Set()).size;
    if (THIN_WRAPPER_DIR_NAMES.has(dirBase) && fileCount === 1 && childDirCount === 0 && parentSiblingCount >= 5) {
        issues.push({
            id: mintIssueId("flat_dirs", dir, "thin_wrapper_dir"),
            detector: "flat_dirs",
            category: "coupling",
            dimension: "file_health",
            tier: "T3",
            confidence: "medium",
            severity: "low",
            file: repFile,
            line: 1,
            end_line: 1,
            span: "L1-L1",
            identifier: "thin_wrapper_dir",
            kind: "thin_wrapper",
            summary: `Thin wrapper directory \`${dir}/\` contains only 1 file (\`${basename(repFile)}\`) inside \`${parentDir}/\`.`,
            suggestion: `Move \`${repFile}\` directly into \`${parentDir}/\` or its sole domain consumer using \`plexer health move\`.`,
        });
    }
}

function checkDirectoryShapeIssues(fileNodes, zoneMap, potentials, issues) {
    const { filesByDir, childDirsByParent, allTrackedDirs } = collectTrackedDirectoryHierarchy(fileNodes, zoneMap);
    potentials.flat_dirs = Math.max(1, allTrackedDirs.size || filesByDir.size);
    for (const dir of [...allTrackedDirs].sort()) {
        inspectSingleDirectoryShape(dir, filesByDir, childDirsByParent, issues);
    }
    return filesByDir;
}

function collectPrivateAccessIssuesForSymbol(fNode, targetDir, sym, ctx, zoneMap, seenPrivatePairs, issues) {
    const { nodeById, incomingByTarget } = ctx;
    const name = sym.name || "";
    for (const callerId of incomingByTarget.get(sym.id) || []) {
        const callerNode = nodeById.get(callerId);
        if (!callerNode || callerNode.path === fNode.path) continue;
        const callerZone = zoneMap.get(callerNode.path) || "production";
        if (!SCORED_ZONES.has(callerZone) || dirname(callerNode.path) === targetDir) continue;
        const pairKey = `${callerNode.path}::${sym.id}`;
        if (seenPrivatePairs.has(pairKey)) continue;
        seenPrivatePairs.add(pairKey);
        const callerRange = spanRange(callerNode.span) || { start: 1, end: 1 };
        issues.push({
            id: mintIssueId("private_imports", callerNode.path, `${name}_from_${fNode.path}`),
            detector: "private_imports",
            category: "coupling",
            dimension: "code_quality",
            tier: "T3",
            confidence: "medium",
            severity: "medium",
            file: callerNode.path,
            line: callerRange.start,
            end_line: callerRange.end,
            span: callerNode.span || "L1-L1",
            identifier: name,
            summary: `Cross-package private symbol access: \`${callerNode.path}\` imports/calls private symbol \`${name}\` from \`${fNode.path}\`.`,
            suggestion: `Promote \`${name}\` in \`${fNode.path}\` to a public API (remove leading \`_\`) or keep it encapsulated within \`${targetDir}/\`.`,
        });
    }
}

function checkPrivateSymbolAccessIssues(ctx, zoneMap, ignoreRules, potentials, issues) {
    const seenPrivatePairs = new Set();
    for (const fNode of ctx.fileNodes) {
        const zone = zoneMap.get(fNode.path) || "production";
        if (!SCORED_ZONES.has(zone) || ignoreRules.isIgnored(fNode.path, "coupling")) continue;
        const targetDir = dirname(fNode.path);
        for (const sym of ctx.symbolsByFile.get(fNode.path) || []) {
            const name = sym.name || "";
            if (!name.startsWith("_") || (name.startsWith("__") && name.endsWith("__"))) continue;
            if (name === "_" || name === "_G" || name === "_VERSION") continue;
            potentials.private_imports += 1;
            collectPrivateAccessIssuesForSymbol(fNode, targetDir, sym, ctx, zoneMap, seenPrivatePairs, issues);
        }
    }
}

function checkNamingInconsistencyIssues(filesByDir, potentials, issues) {
    potentials.naming_inconsistencies = Math.max(1, filesByDir.size);
    for (const [dir, list] of filesByDir.entries()) {
        if (list.length < 7) continue;
        const convBuckets = new Map();
        for (const filePath of list) {
            const base = basename(filePath);
            if (ENTRYPOINT_BASENAME_RE.test(base)) continue;
            const conv = classifyStemConvention(base);
            if (!conv) continue;
            let cList = convBuckets.get(conv);
            if (!cList) {
                cList = [];
                convBuckets.set(conv, cList);
            }
            cList.push(base);
        }
        if (convBuckets.size < 2) continue;
        const sortedConvs = [...convBuckets.entries()].sort((a, b) => b[1].length - a[1].length);
        const [majName, majFiles] = sortedConvs[0];
        const totalConvFiles = sortedConvs.reduce((s, [, fs]) => s + fs.length, 0);
        for (const [minName, minFiles] of sortedConvs.slice(1)) {
            if (minFiles.length >= 5 && minFiles.length / totalConvFiles >= 0.15) {
                issues.push({
                    id: mintIssueId("naming_inconsistencies", dir, `${majName}_vs_${minName}`),
                    detector: "naming_inconsistencies",
                    category: "coupling",
                    dimension: "file_health",
                    tier: "T3",
                    confidence: "medium",
                    severity: "low",
                    file: list[0],
                    line: 1,
                    end_line: 1,
                    span: "L1-L1",
                    identifier: `${dir} (${minName})`,
                    summary: `Directory \`${dir}/\` mixes filename conventions: ${majFiles.length} \`${majName}\` vs ${minFiles.length} \`${minName}\` (${minFiles.slice(0, 5).join(", ")}).`,
                    suggestion: `Standardize filenames in \`${dir}/\` on \`${majName}\` using \`plexer health move\`.`,
                });
            }
        }
    }
}

function classifyRobloxLayer(relPath) {
    const norm = relPath.replace(/\\/g, "/");
    if (/(?:^|\/)(?:Server|ServerScriptService|ServerStorage)\//i.test(norm) || /\.server\.(?:luau|lua)$/i.test(norm)) return "server";
    if (/(?:^|\/)(?:Client|StarterPlayer|StarterPlayerScripts|StarterCharacterScripts|StarterGui|ReplicatedFirst)\//i.test(norm) || /\.client\.(?:luau|lua)$/i.test(norm)) return "client";
    if (/(?:^|\/)(?:Shared|ReplicatedStorage)\//i.test(norm)) return "shared";
    return null;
}

function classifyConventionalLayer(relPath) {
    const norm = relPath.replace(/\\/g, "/");
    if (/^(?:src\/)?(?:util|utils|base|common)\//i.test(norm)) return { rank: 0, label: "foundational leaf (util/base)" };
    if (/^(?:bin|cli|app|src\/(?:cli|app|hosts|viewer|commands))\//i.test(norm)) return { rank: 2, label: "top-level entrypoint/UI (bin/cli/app/hosts/viewer)" };
    return null;
}

function matchConfiguredLayerIndex(relPath, layers) {
    const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
    for (let i = 0; i < layers.length; i++) {
        const prefix = String(layers[i] || "").trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
        if (!prefix) continue;
        if (norm === prefix || norm.startsWith(`${prefix}/`) || norm.includes(`/${prefix}/`)) return { index: i, prefix };
    }
    return null;
}

function parseConfiguredLayerList(config) {
    if (Array.isArray(config?.layers)) return config.layers;
    if (typeof config?.layers === "string") return config.layers.split(",").map((s) => s.trim()).filter(Boolean);
    return [];
}

function evaluateEdgeLayerViolations(srcFile, tgtFile, srcCustom, srcRoblox, srcConv, configuredLayers, isRobloxRepo, issues) {
    if (srcCustom) {
        const tgtCustom = matchConfiguredLayerIndex(tgtFile, configuredLayers);
        if (tgtCustom && srcCustom.index < tgtCustom.index) {
            issues.push({
                id: mintIssueId("layer_violation", srcFile, `${srcCustom.prefix}_to_${tgtCustom.prefix}_${tgtFile}`),
                detector: "layer_violation",
                category: "coupling",
                dimension: "security",
                tier: "T3",
                confidence: "high",
                severity: "high",
                file: srcFile,
                line: 1,
                end_line: 1,
                span: "L1-L1",
                identifier: `${srcCustom.prefix} -> ${tgtCustom.prefix}`,
                summary: `Upward architectural layer violation: lower layer \`${srcFile}\` (\`${srcCustom.prefix}\`) imports higher layer \`${tgtFile}\` (\`${tgtCustom.prefix}\`).`,
                suggestion: `Invert the dependency or move the shared contract from \`${tgtCustom.prefix}\` down into \`${srcCustom.prefix}\`.`,
            });
            return;
        }
    }
    if (isRobloxRepo && srcRoblox) {
        const tgtRoblox = classifyRobloxLayer(tgtFile);
        if (tgtRoblox && srcRoblox !== tgtRoblox) {
            const illegalRoblox =
                (srcRoblox === "shared" && (tgtRoblox === "server" || tgtRoblox === "client")) ||
                (srcRoblox === "client" && tgtRoblox === "server") ||
                (srcRoblox === "server" && tgtRoblox === "client");
            if (illegalRoblox) {
                issues.push({
                    id: mintIssueId("layer_violation", srcFile, `roblox_${srcRoblox}_to_${tgtRoblox}_${tgtFile}`),
                    detector: "layer_violation",
                    category: "coupling",
                    dimension: "security",
                    tier: "T3",
                    confidence: "high",
                    severity: "high",
                    file: srcFile,
                    line: 1,
                    end_line: 1,
                    span: "L1-L1",
                    identifier: `${srcRoblox} -> ${tgtRoblox}`,
                    summary: `Roblox DataModel boundary violation: \`${srcRoblox}\` module \`${srcFile}\` imports \`${tgtRoblox}\` module \`${tgtFile}\`.`,
                    suggestion: `Keep \`shared\` (\`ReplicatedStorage\`) free of \`client\`/\`server\` imports, and never cross-import between \`client\` and \`server\`.`,
                });
                return;
            }
        }
    }
    const tgtConv = classifyConventionalLayer(tgtFile);
    if (srcConv && tgtConv && srcConv.rank < tgtConv.rank) {
        issues.push({
            id: mintIssueId("layer_violation", srcFile, `leaf_to_top_${tgtFile}`),
            detector: "layer_violation",
            category: "coupling",
            dimension: "security",
            tier: "T3",
            confidence: "high",
            severity: "medium",
            file: srcFile,
            line: 1,
            end_line: 1,
            span: "L1-L1",
            identifier: `leaf -> entrypoint (${basename(tgtFile)})`,
            summary: `Upward layer violation: ${srcConv.label} \`${srcFile}\` imports ${tgtConv.label} \`${tgtFile}\`.`,
            suggestion: `Foundational \`util\`/\`base\` modules must have zero upward imports into CLI, app, host, or viewer layers.`,
        });
    }
}

function checkLayerViolationIssues(scoredFileAdj, config, ignoreRules, readLines, isRobloxRepo, potentials, issues) {
    potentials.layer_violation = Math.max(1, scoredFileAdj.size);
    const configuredLayers = parseConfiguredLayerList(config);
    for (const [srcFile, targets] of scoredFileAdj.entries()) {
        if (ignoreRules.isIgnored(srcFile, "layer_violation")) continue;
        const lines = readLines ? readLines(srcFile) || [] : [];
        if (lines.length > 0 && hasInlineSuppression(lines, 1, "layer_violation")) continue;
        const srcCustom = configuredLayers.length >= 2 ? matchConfiguredLayerIndex(srcFile, configuredLayers) : null;
        const srcRoblox = isRobloxRepo ? classifyRobloxLayer(srcFile) : null;
        const srcConv = classifyConventionalLayer(srcFile);
        for (const tgtFile of targets) {
            if (srcFile !== tgtFile) {
                evaluateEdgeLayerViolations(srcFile, tgtFile, srcCustom, srcRoblox, srcConv, configuredLayers, isRobloxRepo, issues);
            }
        }
    }
}

const LAYER_CHECK_RELATIONS = new Set(["imports", "calls", "references", "extends", "implements"]);

function compileLayerRuleSpecs(config, plan) {
    const rawRules = [];
    const entries = [
        ...(Array.isArray(config?.layer_rules) ? config.layer_rules : []),
        ...(Array.isArray(config?.layerRules) ? config.layerRules : []),
        ...(Array.isArray(plan?.policies) ? plan.policies : []),
        ...(Array.isArray(config?.policies) ? config.policies : []),
    ];
    for (const entry of entries) {
        const parsed = parseLayerRuleEntry(entry);
        if (!parsed) continue;
        const toList = Array.isArray(parsed.to) ? parsed.to : [parsed.to];
        for (const to of toList) {
            if (!rawRules.some((r) => r.from === parsed.from && r.to === to)) {
                rawRules.push({ from: parsed.from, to, allowTypeOnly: parsed.allowTypeOnly !== false, reason: parsed.reason || null });
            }
        }
    }
    return rawRules.map((r) => ({ ...r, fromRe: globToRegExp(r.from), toRe: globToRegExp(r.to) }));
}

function recordMatchingLayerRuleIssues(edge, sNode, srcPath, tgtPath, compiledRules, seenViolations, out) {
    for (const rule of compiledRules) {
        if ((edge.typeOnly === true && rule.allowTypeOnly !== false) || !rule.fromRe.test(srcPath) || !rule.toRe.test(tgtPath)) {
            continue;
        }
        const dedupKey = `${srcPath}::${tgtPath}::${rule.from}->${rule.to}`;
        if (seenViolations.has(dedupKey)) continue;
        seenViolations.add(dedupKey);
        const range = spanRange(sNode?.span) || { start: edge.line || 1, end: edge.line || 1 };
        const ln = edge.line || range.start || 1;
        out.push({
            id: mintIssueId("layer_violation", srcPath, `${rule.from}_to_${rule.to}_${tgtPath}`),
            detector: "layer_violation",
            category: "coupling",
            dimension: "security",
            tier: "T4",
            confidence: "high",
            severity: "high",
            file: srcPath,
            target_file: tgtPath,
            line: ln,
            end_line: ln,
            span: `L${ln}-L${ln}`,
            identifier: `${rule.from} -> ${rule.to}`,
            summary: `Layer boundary violation: \`${srcPath}\` (\`${rule.from}\`) ${edge.relation} \`${tgtPath}\` (\`${rule.to}\`)${rule.reason ? ` — ${rule.reason}` : ""}.`,
            suggestion: `Remove or invert the forbidden dependency from \`${srcPath}\` to \`${tgtPath}\` (${rule.from} -> ${rule.to}).`,
        });
    }
}

/**
 * Evaluate explicit glob `config.layer_rules` (`{ from, to, allowTypeOnly, reason }`)
 * and inline `forbid: <from> -> <to>` entries in `plan?.policies` across `graph.edges`.
 */
export function detectLayerViolations(rawGraph, zoneMap = null, config = null, fileFilter = null, plan = null, sharedNodeById = null) {
    const graph = normalizeGraphShape(rawGraph);
    const compiledRules = compileLayerRuleSpecs(config, plan);
    if (compiledRules.length === 0) return [];
    const nodeById = sharedNodeById || new Map((graph?.nodes || []).map((n) => [n.id, n]));
    const out = [];
    const seenViolations = new Set();
    for (const edge of graph?.edges || []) {
        if (!LAYER_CHECK_RELATIONS.has(edge.relation)) continue;
        const sNode = nodeById.get(edge.source);
        const tNode = nodeById.get(edge.target);
        const srcPath = (sNode?.path || "").replace(/\\/g, "/");
        const tgtPath = (tNode?.path || "").replace(/\\/g, "/");
        if (!srcPath || !tgtPath || srcPath === tgtPath) continue;
        if (!SCORED_ZONES.has(resolveZone(zoneMap, srcPath)) || !matchesFileFilter(fileFilter, srcPath)) continue;
        recordMatchingLayerRuleIssues(edge, sNode, srcPath, tgtPath, compiledRules, seenViolations, out);
    }
    return out;
}

function buildProdAndStaticPairIndex(graph, zoneMap, sharedNodeById = null) {
    const byId = sharedNodeById || new Map((graph?.nodes || []).map((n) => [n.id, n]));
    const prodFiles = new Set();
    for (const n of graph?.nodes || []) {
        if (n.kind === "file" && SCORED_ZONES.has(resolveZone(zoneMap, n.path))) prodFiles.add(n.path.replace(/\\/g, "/"));
    }
    const staticPairs = new Set();
    for (const e of graph?.edges || []) {
        if (e.relation === "contains") continue;
        const sf = (byId.get(e.source)?.path || (prodFiles.has(e.source) ? e.source : "")).replace(/\\/g, "/");
        const tf = (byId.get(e.target)?.path || (prodFiles.has(e.target) ? e.target : "")).replace(/\\/g, "/");
        if (sf && tf && sf !== tf) {
            staticPairs.add(`${sf}\0${tf}`);
            staticPairs.add(`${tf}\0${sf}`);
        }
    }
    return { prodFiles, staticPairs };
}

function recordPartnerTemporalCoupling(srcFile, partners, prodFiles, staticPairs, fileFilter, seenPairs, out) {
    for (const entry of partners || []) {
        const partnerFile = String(entry.partner || "").replace(/\\/g, "/");
        if (!prodFiles.has(partnerFile) || dirname(srcFile) === dirname(partnerFile)) continue;
        if (Number(entry.coCommits || 0) < 4 || Number(entry.couplingRatio || 0) < 0.65) continue;
        if (staticPairs.has(`${srcFile}\0${partnerFile}`)) continue;
        const [fileA, fileB] = [srcFile, partnerFile].sort();
        const pairKey = `${fileA}\0${fileB}`;
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);
        if (!matchesFileFilter(fileFilter, fileA) && !matchesFileFilter(fileFilter, fileB)) continue;
        out.push({
            id: mintIssueId("temporal_coupling", fileA, fileB),
            detector: "temporal_coupling",
            category: "coupling",
            dimension: "code_quality",
            tier: "T2",
            confidence: "medium",
            severity: "medium",
            file: fileA,
            partner_file: fileB,
            co_commits: entry.coCommits,
            coupling_ratio: entry.couplingRatio,
            line: 1,
            end_line: 1,
            span: "L1-L1",
            identifier: `${basename(fileA)} <-> ${basename(fileB)}`,
            summary: `Hidden temporal coupling: \`${fileA}\` and \`${fileB}\` co-changed in ${entry.coCommits} commits (${Math.round(entry.couplingRatio * 100)}% coupling) across different directories with 0 direct static graph edges.`,
            suggestion: `Extract the shared schema, constant, or contract linking \`${fileA}\` and \`${fileB}\` into an explicit imported module.`,
        });
    }
}

/**
 * Detect hidden temporal co-change coupling between production files in different directories.
 */
export function detectTemporalCoupling(rawGraph, rootDir, contextDir = null, zoneMap = null, config = null, fileFilter = null, opts = null) {
    if (!rootDir) return [];
    const graph = normalizeGraphShape(rawGraph);
    const history = opts?.gitHistory || config?.gitHistory || analyzeGitHistory(rootDir, contextDir);
    if (!history || !history.coChanges) return [];
    const { prodFiles, staticPairs } = buildProdAndStaticPairIndex(graph, zoneMap, opts?.nodeById || null);
    const out = [];
    const seenPairs = new Set();
    for (const [rawSrc, partners] of Object.entries(history.coChanges)) {
        const srcFile = rawSrc.replace(/\\/g, "/");
        if (prodFiles.has(srcFile)) recordPartnerTemporalCoupling(srcFile, partners, prodFiles, staticPairs, fileFilter, seenPairs, out);
    }
    return out;
}

function computeTransitiveReach(startFile, runtimeAdj) {
    const visited = new Set([startFile]);
    const queue = [startFile];
    let head = 0;
    while (head < queue.length) {
        const cur = queue[head++];
        for (const nxt of runtimeAdj.get(cur) || []) {
            if (!visited.has(nxt)) {
                visited.add(nxt);
                queue.push(nxt);
            }
        }
    }
    visited.delete(startFile);
    return visited;
}

function checkBarrelBloatIssues(ctx, runtimeScoredFileAdj, readLines, zoneMap, ignoreRules, issues) {
    const { symbolsByFile, fileImportIn } = ctx;
    for (const [filePath, directOuts] of runtimeScoredFileAdj.entries()) {
        if (directOuts.length < 3) continue;
        if (ignoreRules.isIgnored(filePath, "coupling") || ignoreRules.isIgnored(filePath, "package_census")) continue;
        const base = basename(filePath);
        const lines = readLines ? readLines(filePath) || [] : [];
        const reexportLines = lines.filter((l) => /^\s*(?:export\s+\*\s+from|export\s+\{[^}]*\}\s+from|from\s+\S+\s+import\s+\*)/.test(l)).length;
        const isBarrel = /^(?:index|init|mod|__init__)\.[a-z0-9]+$/i.test(base) || reexportLines >= 3;
        if (!isBarrel) continue;

        const importers = [...(fileImportIn.get(filePath) || [])].filter((s) => SCORED_ZONES.has(zoneMap.get(s) || "production"));
        const localSyms = symbolsByFile.get(filePath) || [];
        const transitive = computeTransitiveReach(filePath, runtimeScoredFileAdj);
        const isTransitiveBloat = importers.length > 0 && transitive.size >= 6 && transitive.size >= directOuts.length * 2 && reexportLines >= 2;
        const isPureWideBarrel = isEntrypointPath(filePath, localSyms) && reexportLines >= 4 && localSyms.length === 0 && directOuts.length >= 3;
        if ((isTransitiveBloat || isPureWideBarrel) && !hasInlineSuppression(lines, 1, "package_census")) {
            issues.push({
                id: mintIssueId("package_census", filePath, "barrel_bloat"),
                detector: "package_census",
                category: "coupling",
                dimension: "file_health",
                tier: "T3",
                confidence: "high",
                severity: transitive.size >= 12 ? "high" : "medium",
                file: filePath,
                line: 1,
                end_line: Math.max(1, lines.length),
                span: `L1-L${Math.max(1, lines.length)}`,
                identifier: base,
                kind: "barrel_bloat",
                detail: { direct_reexports: directOuts.length, transitive_modules: transitive.size, importers: importers.length },
                summary: `Barrel bloat: importing \`${filePath}\` (${directOuts.length} direct targets) transitively pulls in ${transitive.size} runtime modules across ${importers.length} importer(s).`,
                suggestion: `Import leaf modules directly instead of routing through the \`${filePath}\` barrel, or split heavy subgraphs out of the barrel.`,
            });
        }
    }
}

const ABSTRACT_SYMBOL_KINDS = new Set(["interface", "type", "protocol"]);

function countPackageAbstractSymbols(fPath, symbolsByFile, readLines) {
    const syms = symbolsByFile.get(fPath) || [];
    let total = syms.length;
    let abstractCount = syms.filter((s) => ABSTRACT_SYMBOL_KINDS.has(s.kind) || s.abstract).length;
    if (abstractCount === 0 && readLines) {
        for (const l of readLines(fPath) || []) {
            if (/^\s*export\s+(?:interface|type|abstract\s+class)\b/.test(l)) {
                abstractCount += 1;
                total += 1;
            }
        }
    }
    return { total, abstractCount };
}

function measurePackageCouplingMetrics(dirFiles, ctx, scoredFileAdj, readLines, zoneMap) {
    const dirSet = new Set(dirFiles);
    const afferentFiles = new Set();
    const efferentFiles = new Set();
    let internalEdges = 0;
    let totalSymbols = 0;
    let abstractSymbols = 0;
    for (const fPath of dirFiles) {
        for (const outFile of scoredFileAdj.get(fPath) || []) {
            if (dirSet.has(outFile)) internalEdges += 1;
            else efferentFiles.add(outFile);
        }
        for (const inFile of ctx.fileImportIn.get(fPath) || []) {
            if (SCORED_ZONES.has(zoneMap.get(inFile) || "production") && !dirSet.has(inFile)) afferentFiles.add(inFile);
        }
        const counts = countPackageAbstractSymbols(fPath, ctx.symbolsByFile, readLines);
        totalSymbols += counts.total;
        abstractSymbols += counts.abstractCount;
    }
    const ca = afferentFiles.size;
    const ce = efferentFiles.size;
    const instability = ca + ce > 0 ? ce / (ca + ce) : 0;
    const abstractness = totalSymbols > 0 ? Math.min(1, abstractSymbols / totalSymbols) : 0;
    const distance = Math.abs(abstractness + instability - 1);
    return { ca, ce, internalEdges, instability, abstractness, distance };
}

const INTERFACE_CAPABLE_EXT_RE = /\.(?:tsx?|mts|cts|java|cs|kt|kts|go|rs|swift|cpp|cc|hpp|php|scala)$/i;

function evaluateDirZoneOfPain(dir, dirFiles, ctx, scoredFileAdj, readLines, zoneMap, ignoreRules, issues) {
    if (dir === "." || dirFiles.length < 3) return;
    // Robert Martin's abstractness (`A = 0` Zone of Pain) only applies to languages with interface/abstract/trait constructs.
    // Do not penalize plain JS/Python/Luau directories that lack interfaces.
    if (!dirFiles.some((f) => INTERFACE_CAPABLE_EXT_RE.test(f))) return;
    const repFile = dirFiles[0];
    if (ignoreRules.isIgnored(repFile, "coupling") || ignoreRules.isIgnored(repFile, "package_census")) return;
    const m = measurePackageCouplingMetrics(dirFiles, ctx, scoredFileAdj, readLines, zoneMap);
    if (m.ca + m.ce === 0) return;
    if (m.ca >= 5 && m.instability <= 0.25 && m.abstractness <= 0.1 && m.distance >= 0.78 && m.internalEdges === 0) {
        issues.push({
            id: mintIssueId("package_census", repFile, `zone_of_pain_${dir}`),
            detector: "package_census",
            category: "coupling",
            dimension: "file_health",
            tier: "T3",
            confidence: "medium",
            severity: m.ca >= 8 ? "high" : "medium",
            file: repFile,
            line: 1,
            end_line: 1,
            span: "L1-L1",
            identifier: dir,
            kind: "zone_of_pain",
            detail: {
                directory: dir,
                afferent_coupling: m.ca,
                efferent_coupling: m.ce,
                instability: Number(m.instability.toFixed(2)),
                abstractness: Number(m.abstractness.toFixed(2)),
                distance: Number(m.distance.toFixed(2)),
                internal_edges: m.internalEdges,
            },
            summary: `Package \`${dir}/\` sits in the Zone of Pain (Ca=${m.ca}, Ce=${m.ce}, I=${m.instability.toFixed(2)}, A=${m.abstractness.toFixed(2)}, D=${m.distance.toFixed(2)}, 0 internal cohesion edges across ${dirFiles.length} files).`,
            suggestion: `Extract stable interfaces/contracts for \`${dir}/\` or split unrelated concrete modules in \`${dir}/\` into domain-aligned packages.`,
        });
    }
}

function checkPackageCensusIssues(ctx, filesByDir, scoredFileAdj, runtimeScoredFileAdj, readLines, zoneMap, ignoreRules, potentials, issues) {
    potentials.package_census = Math.max(1, filesByDir.size);
    for (const [dir, dirFiles] of filesByDir.entries()) {
        evaluateDirZoneOfPain(dir, dirFiles, ctx, scoredFileAdj, readLines, zoneMap, ignoreRules, issues);
    }
    checkBarrelBloatIssues(ctx, runtimeScoredFileAdj, readLines, zoneMap, ignoreRules, issues);
}

function buildScoredCouplingAdjacencies(ctx, zoneMap, ignoreRules) {
    const scoredFileAdj = new Map();
    const runtimeScoredFileAdj = new Map();
    for (const fNode of ctx.fileNodes) {
        const zone = zoneMap.get(fNode.path) || "production";
        if (!SCORED_ZONES.has(zone) || ignoreRules.isIgnored(fNode.path, "coupling")) continue;
        const outs = [...(ctx.fileImportOut.get(fNode.path) || [])].filter((t) => SCORED_ZONES.has(zoneMap.get(t) || "production"));
        const runtimeOuts = [...(ctx.runtimeFileImportOut.get(fNode.path) || [])].filter((t) => SCORED_ZONES.has(zoneMap.get(t) || "production"));
        scoredFileAdj.set(fNode.path, outs);
        runtimeScoredFileAdj.set(fNode.path, runtimeOuts);
    }
    return { scoredFileAdj, runtimeScoredFileAdj };
}

function appendExplicitLayerViolations(graph, ctx, zoneMap, config, ignoreRules, readLines, opts, issues) {
    const explicit = detectLayerViolations(graph, zoneMap, config, opts.fileFilter || null, opts.plan || null, ctx.nodeById)
        .filter((iss) => {
            if (ignoreRules.isIgnored(iss.file, "layer_violation")) return false;
            const lines = readLines ? readLines(iss.file) || [] : [];
            return !(lines.length > 0 && hasInlineSuppression(lines, iss.line || 1, "layer_violation"));
        });
    const existingIds = new Set(issues.map((i) => i.id));
    for (const lv of explicit) {
        if (!existingIds.has(lv.id)) {
            issues.push(lv);
            existingIds.add(lv.id);
        }
    }
}

export function runCouplingAndLayerGraphChecks(graph, ctx, readLines, zoneMap, ignoreRules, wantCoupling, config, opts, potentials, issues) {
    const { scoredFileAdj, runtimeScoredFileAdj } = buildScoredCouplingAdjacencies(ctx, zoneMap, ignoreRules);
    const isRobloxRepo =
        (opts.rootDir ? hasRobloxManifest(opts.rootDir) : false) ||
        ctx.fileNodes.some((f) => /\.(?:luau|lua)$/i.test(f.path || ""));
    checkCycleAndDirectoryCouplingIssues(runtimeScoredFileAdj, potentials, issues);
    checkLayerViolationIssues(runtimeScoredFileAdj, config, ignoreRules, readLines, isRobloxRepo, potentials, issues);
    appendExplicitLayerViolations(graph, ctx, zoneMap, config, ignoreRules, readLines, opts, issues);
    if (!wantCoupling) return;

    potentials.temporal_coupling = Math.max(1, scoredFileAdj.size);
    const wantTemporal = !opts.detectorFilter || opts.detectorFilter.has("temporal_coupling") || opts.detectorFilter.has("coupling");
    if (opts.rootDir && wantTemporal) {
        const tempIssues = detectTemporalCoupling(
            graph, opts.rootDir, opts.contextDir || null, zoneMap, config, opts.fileFilter || null,
            { gitHistory: opts.gitHistory || null, nodeById: ctx.nodeById },
        ).filter((iss) => !ignoreRules.isIgnored(iss.file, "coupling"));
        issues.push(...tempIssues);
    }
    checkImportAffinityIssues(scoredFileAdj, ctx.fileImportIn, zoneMap, potentials, issues);
    const filesByDir = checkDirectoryShapeIssues(ctx.fileNodes, zoneMap, potentials, issues);
    checkPackageCensusIssues(ctx, filesByDir, scoredFileAdj, runtimeScoredFileAdj, readLines, zoneMap, ignoreRules, potentials, issues);
    checkPrivateSymbolAccessIssues(ctx, zoneMap, ignoreRules, potentials, issues);
    checkNamingInconsistencyIssues(filesByDir, potentials, issues);
}
