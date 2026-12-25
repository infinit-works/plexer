/**
 * Blast radius of a diff: joins git changed line ranges (`diff.js`) with incoming
 * graph edges (`traverse.js`) by seeding innermost changed symbols + file nodes.
 */
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { loadGraphCached } from "../context/graph-store.js";
import { contextDirFor } from "../context/node-file.js";
import { collectCoupledEdges, computeInDegree, isArtifactNode } from "../context/symbol-query.js";
import { canonicalFileStem } from "../context/test-links.js";
import { extractAnyFile, warmGrammarsFor } from "../graph/extract-any.js";
import { reachable } from "../graph/languages.js";
import { outsideNames } from "../graph/types/names.js";
import { artifactLinksForTarget, collectTransitiveIncomingArtifactLinks, impactOfMany, parseWalkDepth } from "../graph/traverse.js";
import { isFileLikeNode, tryRealpath } from "../util/fs.js";
import { NON_SCHEMA_ARTIFACT_LINK_RELATIONS, isInterfaceDispatchEdge, qualifiedName } from "../util/graph-types.js";
import { analyzeGitHistory, queryCochangePartners, untouchedCoChanges } from "../storage/git-history.js";
import { GENERIC_MEMBER_NAMES } from "../util/id.js";
import { globToRegExp, isTestPath, pushMap, toPosixPath } from "../util/paths.js";
import { readUtf8Cached } from "../util/read-cache.js";
import { MAX_SOURCE_READ_BYTES, resolveSafeRepoFile } from "../util/spans.js";
import { readJson } from "../util/state.js";
import { buildConfidenceTiers } from "../util/confidence.js";
import { detectBreakingContracts } from "./oracle/callers.js";
import { changedFiles, readPreImageFile, readPreImageFilesBatch, refExists, resolveBaseRef } from "./diff.js";
import { escapeRegExp, spanRange } from "./evidence.js";
import { parseLayerRuleEntry } from "./layer-rules.js";
import { dirLabel, moduleIndex, parentDir, shortLabel } from "./modules.js";
import { resolveEdgeEvidenceForHit, scoreBlastRisk } from "./risk.js";

const BARREL_FILE_RE = /^(?:index|init(?:\.(?:client|server))?|mod|__init__)\.[a-z0-9]+$/i;
const TS_JS_PY_EXT = /\.(?:[cm]?[jt]sx?|pyi?|vue|svelte|astro)$/i;
const TS_TYPE_FILE_EXT = /\.(?:[cm]?tsx?|vue|svelte|astro)$/i;
const PRE_DECL_LIKE_RE = /(?:\b(?:export|pub|function|def|fn|func|class|interface|struct|trait|enum|type|local|module\.exports|exports)\b|=>)/;
const PREIMAGE_ARROW_RE = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$]\w*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$]\w*)\s*=>/;
const PREIMAGE_GO_FUNC_RE = /^\s*func\s+(?:\([^)]+\)\s*)?([A-Za-z_]\w*)/;
const PREIMAGE_PY_DECL_RE = /^\s*(?:async\s+)?(?:(def)|(class))\s+([A-Za-z_]\w*)/;
const PREIMAGE_GENERIC_DECL_RE = /^\s*(?:export\s+(?:default\s+)?)?(?:pub(?:\s*\([^)]*\))?\s+)?(?:async\s+)?(?:(function\*?|def|fn)|(class|struct|interface|trait|enum|type))\s+([A-Za-z_$]\w*)/;
const ARTIFACT_OR_SCHEMA_PATH_RE = /\.(?:sql|prisma|proto|graphql|gql|ya?ml|json|html?|md|mdx|toml|xml)$/i;
const MAX_DEP_BARREL_HOPS = 6;
const MAX_AREAS = 5;
const BLAST_TEST_TIER_RANK = { symbol_call: 3, module_import: 2, stem_companion: 1 };
const POST_EDIT_REL_RANK = { calls: 0, reexports: 1, implements: 2, extends: 3, references: 4, imports: 5 };
const TEST_SOFT_DRIFT_RELATIONS = new Set(["dynamic_load", "mount_link", "manifest_link"]);

const isBlastWalkEdge = (e) => e.relation !== "contains" && !NON_SCHEMA_ARTIFACT_LINK_RELATIONS.has(e.relation);
const isTestOnly = (mod) => mod.files.length > 0 && mod.files.every((f) => isTestPath(f));
const emptyIndex = () => ({ conceptOf: () => null });

function blastGraphStamp(graph) {
    const nodes = graph?.nodes ?? [];
    const edges = graph?.edges ?? [];
    return `${nodes.length}\0${edges.length}\0${nodes[0]?.id ?? ""}\0${nodes[nodes.length - 1]?.id ?? ""}\0${edges[0]?.source ?? ""}\0${edges[edges.length - 1]?.target ?? ""}`;
}

function seedsForFile(symbols, ranges) {
    if (!symbols?.length) return [];
    const hit = new Map();
    for (const r of ranges) {
        const anchor = r.rawStart ?? r.start;
        const overlapping = r.pureDeletion
            ? symbols.filter((s) => (anchor === 0 ? s.start === 1 : s.start <= anchor && anchor < s.end))
            : symbols.filter((s) => s.start <= r.end && s.end >= r.start);
        for (const s of overlapping) {
            if (!overlapping.some((o) => o !== s && o.start >= s.start && o.end <= s.end && (o.start > s.start || o.end < s.end))) {
                hit.set(s.node.id, s.node);
            }
        }
    }
    return [...hit.values()];
}

function findFileNodeInBucket(list) {
    if (!list) return undefined;
    let fallback;
    for (let i = 0; i < list.length; i++) {
        if (list[i].kind === "file") return list[i];
        if (!fallback && isFileLikeNode(list[i])) fallback = list[i];
    }
    return fallback;
}

function nodesForBlastPath(graph, filePath) {
    const byPath = graph._nodesByPath?.get(filePath);
    return Array.isArray(byPath) ? byPath : (graph.nodes ?? []).filter((n) => n.path === filePath);
}

function buildIndexedBlastGraphView(graph, byId, nodesByPath, inEdges, outEdges) {
    const outCache = new Map();
    const symCache = new Map();
    const impCache = new Map();
    let goDirs = null;
    let unresolved = null;
    const getGoDirs = () => {
        if (goDirs) return goDirs;
        goDirs = new Map();
        for (const n of graph.nodes) {
            if (n.kind === "file" && n.path.endsWith(".go") && !n.path.endsWith("_test.go")) {
                pushMap(goDirs, posix.dirname(toPosixPath(n.path)), n.path);
            }
        }
        return goDirs;
    };
    return {
        byId,
        fileNodes: {
            has: (p) => findFileNodeInBucket(nodesByPath.get(p)) !== undefined,
            get: (p) => findFileNodeInBucket(nodesByPath.get(p)),
        },
        goFilesByDir: { has: (d) => getGoDirs().has(d), get: (d) => getGoDirs().get(d) },
        symbolsByFile: {
            get(p) {
                if (symCache.has(p)) return symCache.get(p);
                const list = nodesByPath.get(p);
                const syms = list ? list.reduce((acc, n) => {
                    if (!isFileLikeNode(n)) {
                        const b = spanRange(n.span);
                        if (b) acc.push({ node: n, ...b });
                    }
                    return acc;
                }, []) : undefined;
                symCache.set(p, syms);
                return syms;
            },
        },
        primeEdgesBySource(sourceIds) {
            if (outEdges || !sourceIds?.length) return;
            const wanted = new Set();
            for (const id of sourceIds) if (id && !outCache.has(id)) { wanted.add(id); outCache.set(id, []); }
            if (wanted.size === 0) return;
            for (let i = 0; i < graph.edges.length; i++) {
                const e = graph.edges[i];
                if (isBlastWalkEdge(e) && wanted.has(e.source)) outCache.get(e.source).push(e);
            }
        },
        edgesBySource: {
            get(s) {
                let list = outCache.get(s);
                if (list !== undefined) return list;
                list = outEdges
                    ? (outEdges.get(s)?.filter(isBlastWalkEdge) ?? [])
                    : graph.edges.filter((e) => e.source === s && isBlastWalkEdge(e));
                outCache.set(s, list);
                return list;
            },
        },
        importersByTarget: {
            get(t) {
                let list = impCache.get(t);
                if (list !== undefined) return list;
                list = inEdges.get(t)?.filter((e) => e.relation === "imports" || e.relation === "reexports") ?? [];
                impCache.set(t, list);
                return list;
            },
        },
        incomingTargets: { has: (t) => (inEdges.get(t) ?? []).some(isBlastWalkEdge) },
        get unresolvedImports() {
            if (unresolved) return unresolved;
            unresolved = [];
            for (const list of inEdges.values()) {
                for (let i = 0; i < list.length; i++) {
                    if (list[i].relation === "imports" && !byId.has(list[i].target)) unresolved.push(list[i]);
                }
            }
            return unresolved;
        },
    };
}

function buildScanBlastGraphView(graph, byId) {
    const fileNodes = new Map(), goFilesByDir = new Map(), symbolsByFile = new Map();
    const edgesBySource = new Map(), importersByTarget = new Map(), incomingTargets = new Set(), unresolvedImports = [];
    for (const n of graph.nodes) {
        if (isArtifactNode(n)) {
            if (n.path && !fileNodes.has(n.path)) fileNodes.set(n.path, n);
        } else if (n.kind === "file") {
            fileNodes.set(n.path, n);
            if (n.path.endsWith(".go") && !n.path.endsWith("_test.go")) pushMap(goFilesByDir, posix.dirname(toPosixPath(n.path)), n.path);
        } else {
            const b = spanRange(n.span);
            if (b) pushMap(symbolsByFile, n.path, { node: n, ...b });
        }
    }
    for (const e of graph.edges) {
        if (!isBlastWalkEdge(e)) continue;
        pushMap(edgesBySource, e.source, e);
        incomingTargets.add(e.target);
        if (e.relation === "imports" || e.relation === "reexports") pushMap(importersByTarget, e.target, e);
        if (e.relation === "imports" && !byId.has(e.target)) unresolvedImports.push(e);
    }
    return { byId, fileNodes, goFilesByDir, symbolsByFile, edgesBySource, importersByTarget, incomingTargets, unresolvedImports };
}

function indexBlastGraphNodes(graph) {
    const stamp = blastGraphStamp(graph);
    const cached = graph._blastIndex;
    if (cached && cached.stamp === stamp) return cached.idx;
    const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    const outDesc = Object.getOwnPropertyDescriptor(graph, "_outEdges");
    const outEdges = outDesc && outDesc.get === undefined && graph._outEdges ? graph._outEdges : null;
    const idx = graph._nodesByPath && graph._inEdges
        ? buildIndexedBlastGraphView(graph, byId, graph._nodesByPath, graph._inEdges, outEdges)
        : buildScanBlastGraphView(graph, byId);
    Object.defineProperty(graph, "_blastIndex", {
        value: { stamp, idx },
        enumerable: false, configurable: true, writable: true,
    });
    return idx;
}

function baseRefFromBasis(rootDir, basis, explicitBaseRef) {
    if (explicitBaseRef) return explicitBaseRef;
    if (!rootDir || typeof basis !== "string") return null;
    if (basis === "working tree vs HEAD" || basis === "working tree" || basis === "working-tree") return "HEAD";
    if (basis === "HEAD~1...HEAD") return "HEAD~1";
    const m = /^(.+)\.\.\.HEAD$/.exec(basis);
    return m?.[1] ? (resolveBaseRef(rootDir, m[1]) ?? m[1]) : null;
}

const stripImportExtAndIndex = (p) =>
    toPosixPath(p)
        .replace(/\.(?:[cm]?[jt]sx?|pyi?|go|rs|java|rb|lua|luau|sol|ex|exs|dart|scala|sc|cs|ml|mli|zig|clj[cs]?|bb|nix|vue|svelte|astro)$/i, "")
        .replace(/\/(?:index|__init__|mod|init(?:\.(?:client|server))?)$/i, "");

function stripConfiguredAliasPrefix(spec, aliases) {
    if (!aliases || !spec) return spec;
    const list = Array.isArray(aliases) ? aliases : [...aliases];
    for (const prefix of list) {
        if (!prefix || typeof prefix !== "string") continue;
        const norm = prefix.replace(/\*+$/, "");
        if (norm && spec.startsWith(norm)) return spec.slice(norm.length).replace(/^\/+/, "");
    }
    return spec;
}

export function importSpecMatchesPath(sourceFile, spec, targetPath, opts = {}) {
    if (!spec || !targetPath) return false;
    const normTarget = toPosixPath(targetPath);
    const targetNoExt = stripImportExtAndIndex(normTarget);
    const normSpec = toPosixPath(spec).replace(/::/g, "/");
    if (normSpec === normTarget || normSpec === targetNoExt) return true;
    if (normSpec.startsWith(".")) {
        if (!normSpec.startsWith("./") && !normSpec.startsWith("../") && normSpec !== "." && normSpec !== "..") {
            const dm = /^(\.+)(.*)$/.exec(normSpec);
            if (dm) {
                let baseDir = posix.dirname(toPosixPath(sourceFile));
                for (let up = 1; up < dm[1].length; up++) baseDir = posix.dirname(baseDir);
                const rest = dm[2].replace(/\./g, "/");
                const cleanPy = posix.normalize(rest ? posix.join(baseDir, rest) : baseDir).replace(/^\.\//, "");
                return cleanPy === normTarget || stripImportExtAndIndex(cleanPy) === targetNoExt;
            }
        }
        const joined = posix.normalize(posix.join(posix.dirname(toPosixPath(sourceFile)), normSpec)).replace(/^\.\//, "");
        return joined === normTarget || stripImportExtAndIndex(joined) === targetNoExt;
    }
    const strippedAlias = stripConfiguredAliasPrefix(normSpec, opts.aliases);
    if (strippedAlias.startsWith("@") && strippedAlias === normSpec) return false;
    const noExt = stripImportExtAndIndex(strippedAlias);
    const cleanSpec = noExt.includes("/") ? noExt : noExt.replace(/\./g, "/");
    if (!cleanSpec || cleanSpec === "index") return false;
    return targetNoExt === cleanSpec || targetNoExt.endsWith(`/${cleanSpec}`);
}

function unresolvedImportTargetsForPath(unresolvedImports, targetPath) {
    const seen = new Set();
    const out = [];
    for (const e of unresolvedImports) {
        if (!seen.has(e.target) && importSpecMatchesPath(e.source, e.target, targetPath)) {
            seen.add(e.target);
            out.push({ id: e.target, name: basename(e.target), kind: "file", path: targetPath, span: "L1-L1", wholeFile: true });
        }
    }
    return out;
}

function findBlockEndLine(lines, startIdx, isPython) {
    if (isPython) {
        const baseIndent = lines[startIdx].match(/^\s*/)[0].length;
        let last = startIdx;
        for (let i = startIdx + 1; i < lines.length; i++) {
            const trimmed = lines[i].trim();
            if (!trimmed || trimmed.startsWith("#")) continue;
            if (lines[i].match(/^\s*/)[0].length <= baseIndent) break;
            last = i;
        }
        return last + 1;
    }
    let depth = 0, opened = false;
    const limit = Math.min(lines.length, startIdx + 300);
    for (let i = startIdx; i < limit; i++) {
        for (const ch of lines[i]) {
            if (ch === "{") { depth++; opened = true; }
            else if (ch === "}" && opened && --depth <= 0) return i + 1;
        }
        if (i === startIdx && !opened) return startIdx + 1;
    }
    return startIdx + 1;
}

function extractFallbackPreImageNodes(relPath, source) {
    const lines = source.split("\n");
    const isPy = /\.pyi?$/i.test(relPath);
    const out = [{ id: relPath, name: basename(relPath), kind: "file", path: relPath, span: `L1-L${lines.length}` }];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const am = PREIMAGE_ARROW_RE.exec(line);
        const gm = !am ? PREIMAGE_GO_FUNC_RE.exec(line) : null;
        const dm = !am && !gm ? (isPy ? PREIMAGE_PY_DECL_RE : PREIMAGE_GENERIC_DECL_RE).exec(line) : null;
        let decl = null;
        if (am) decl = { name: am[1], kind: "function" };
        else if (gm) decl = { name: gm[1], kind: "function" };
        else if (dm?.[3]) decl = { name: dm[3], kind: !dm[2] ? "function" : (!isPy && (dm[2] === "interface" || dm[2] === "trait") ? "interface" : "class") };
        if (!decl) continue;
        out.push({ id: `${relPath}#${decl.name}`, name: decl.name, kind: decl.kind, path: relPath, span: `L${i + 1}-L${findBlockEndLine(lines, i, isPy)}`, signature: line.trim() });
    }
    return out;
}

function shouldParseModifiedPreImage(file, prePath, postSyms, idx) {
    if (!file.oldRanges?.length) return false;
    if (file.hunks?.some((h) => h.dropped > 0 || h.lines?.some((l) => l.sign === "-" && PRE_DECL_LIKE_RE.test(l.text)))) return true;
    if (postSyms.length === 0) return true;
    const fileSyms = idx.symbolsByFile.get(prePath) ?? [];
    for (const r of file.oldRanges) {
        if (fileSyms.some((s) => Math.abs(r.start - s.start) <= 1 || Math.abs(r.end - s.end) <= 1 || (r.start <= s.end && r.end >= s.start && !postSyms.some((p) => p.id === s.node.id)))) {
            return true;
        }
    }
    return false;
}

function collectPreImageSeeds(prePath, preRanges, idx, rootDir, baseRef, preImageByPath) {
    const preSource = preImageByPath?.has(prePath)
        ? preImageByPath.get(prePath)
        : (rootDir && baseRef ? readPreImageFile(rootDir, baseRef, prePath) : null);
    if (!preSource) return [];
    const parsedNodes = extractAnyFile(prePath, preSource)?.nodes ?? [];
    const preNodes = parsedNodes.length > 1 ? parsedNodes : extractFallbackPreImageNodes(prePath, preSource);
    const symEntries = [];
    for (const n of preNodes) {
        if (n.kind === "file") continue;
        const b = spanRange(n.span);
        if (b) symEntries.push({ node: n, ...b });
    }
    const matched = preRanges === null ? symEntries.map((s) => s.node) : seedsForFile(symEntries, preRanges);
    return matched.map((n) => {
        const gNode = idx.byId.get(n.id);
        if (!gNode || (n.exported === gNode.exported && n.defaultExport === gNode.defaultExport)) return n;
        return { ...n, ...(gNode.exported !== undefined ? { exported: gNode.exported } : {}), ...(gNode.defaultExport !== undefined ? { defaultExport: gNode.defaultExport } : {}) };
    });
}

function resolveFileWalkSeeds(file, idx, rootDir, baseRef, preImageByPath) {
    const prePath = file.status === "renamed" ? (file.oldPath ?? file.path) : file.path;
    const hasSamePkgSiblings = prePath.endsWith(".go") && idx.goFilesByDir.has(posix.dirname(toPosixPath(prePath)));
    const isIndexed = idx.fileNodes.has(file.path) || idx.fileNodes.has(prePath) || idx.incomingTargets.has(prePath) || hasSamePkgSiblings;
    const unresolvedSpecs = file.status === "deleted" || file.status === "renamed"
        ? unresolvedImportTargetsForPath(idx.unresolvedImports, prePath)
        : [];
    if (file.status === "deleted") {
        const staleFileNode = idx.fileNodes.get(prePath);
        const staleSyms = (idx.symbolsByFile.get(prePath) ?? []).map((s) => s.node);
        const preSyms = (isIndexed || unresolvedSpecs.length > 0) ? collectPreImageSeeds(prePath, null, idx, rootDir, baseRef, preImageByPath) : [];
        if (!staleFileNode && !staleSyms.length && !preSyms.length && !unresolvedSpecs.length) return null;
        const symMap = new Map();
        for (const s of [...staleSyms, ...preSyms]) if (!symMap.has(s.id)) symMap.set(s.id, s);
        const allDeletedSyms = [...symMap.values()];
        const fallbackNode = staleFileNode ?? { id: prePath, name: basename(prePath), kind: "file", path: prePath, span: "L1-L1", wholeFile: true };
        return {
            displaySeeds: allDeletedSyms.length ? allDeletedSyms : [fallbackNode],
            walkList: [...allDeletedSyms, staleFileNode ?? { id: prePath, name: basename(prePath), kind: "file", path: prePath, span: "L1-L1" }, ...unresolvedSpecs],
            seedPath: prePath, prePath, fileNode: staleFileNode ?? null, unresolvedSpecs,
            missingPreSyms: allDeletedSyms.filter((s) => !idx.byId.has(s.id)),
        };
    }
    const fileNode = idx.fileNodes.get(file.path) ?? idx.fileNodes.get(prePath);
    if (!fileNode && unresolvedSpecs.length === 0) return "unindexed";
    const postSyms = fileNode && file.ranges.length > 0 ? seedsForFile(idx.symbolsByFile.get(fileNode.path), file.ranges) : [];
    const postIds = new Set(postSyms.map((s) => s.id));
    let preSyms = [];
    if (file.status === "modified" && shouldParseModifiedPreImage(file, prePath, postSyms, idx)) {
        preSyms = collectPreImageSeeds(prePath, file.oldRanges, idx, rootDir, baseRef, preImageByPath);
    } else if (file.status === "renamed" && (file.oldRanges?.length || unresolvedSpecs.length > 0)) {
        preSyms = collectPreImageSeeds(prePath, file.oldRanges?.length ? file.oldRanges : null, idx, rootDir, baseRef, preImageByPath);
    }
    const extraPreSyms = preSyms.filter((p) => !postIds.has(p.id) && (idx.byId.has(p.id) || idx.incomingTargets.has(p.id) || (file.oldRanges?.length ?? 0) > 0));
    const allSyms = [...postSyms, ...extraPreSyms];
    const displaySeeds = allSyms.length ? allSyms : (fileNode ? [{ ...fileNode, wholeFile: true }] : unresolvedSpecs);
    const walkMap = new Map(allSyms.map((s) => [s.id, s]));
    const shouldSeedFileNode = Boolean(fileNode && (
        allSyms.length === 0 || file.status === "renamed" || allSyms.some((s) => {
            const gn = idx.byId.get(s.id);
            return s.exported || s.defaultExport || gn?.exported || gn?.defaultExport || /^(?:class|interface|struct|type|enum)$/.test(s.kind);
        })
    ));
    if (shouldSeedFileNode) walkMap.set(fileNode.id, fileNode);
    if (prePath !== fileNode?.path && idx.incomingTargets.has(prePath)) {
        walkMap.set(prePath, { id: prePath, name: basename(prePath), kind: "file", path: prePath, span: "L1-L1" });
    }
    for (const u of unresolvedSpecs) if (!walkMap.has(u.id)) walkMap.set(u.id, u);
    return { displaySeeds, walkList: [...walkMap.values()], seedPath: fileNode?.path ?? prePath, prePath, fileNode: fileNode ?? null, unresolvedSpecs, missingPreSyms: preSyms.filter((p) => !idx.byId.has(p.id)) };
}

function symbolOwnerName(sym) {
    if (sym.owner) return sym.owner;
    const hash = sym.id?.indexOf("#") ?? -1;
    if (hash === -1) return null;
    const tail = sym.id.slice(hash + 1);
    const dot = tail.lastIndexOf(".");
    return dot > 0 ? tail.slice(0, dot) : null;
}

function collectCandidateDepFiles(targetIds, prePath, filePath, idx) {
    const depFiles = new Set(), barrelFiles = new Set(), visited = new Set(), queue = [];
    // A Go import names a package, and its link goes to one file of it.
    const siblings = prePath.endsWith(".go") ? (idx.goFilesByDir.get(posix.dirname(toPosixPath(prePath))) ?? []) : [];
    for (const tid of [...targetIds, ...siblings]) if (tid && !visited.has(tid)) { visited.add(tid); queue.push({ target: tid, hops: 0 }); }
    for (let head = 0; head < queue.length; head++) {
        const { target, hops } = queue[head];
        for (const edge of idx.importersByTarget.get(target) ?? []) {
            const src = edge.source;
            if (!src || src === prePath || src === filePath) continue;
            depFiles.add(src);
            if (hops < MAX_DEP_BARREL_HOPS && (edge.relation === "reexports" || BARREL_FILE_RE.test(basename(src)))) {
                barrelFiles.add(src);
                if (!visited.has(src)) { visited.add(src); queue.push({ target: src, hops: hops + 1 }); }
            }
        }
    }
    for (const sibling of siblings) if (sibling !== prePath && sibling !== filePath) depFiles.add(sibling);
    return { depFiles: [...depFiles], barrelFiles };
}

function extractDepRaw(depFile, rootDir, depCache) {
    if (depCache.has(depFile)) return depCache.get(depFile);
    const absRoot = resolve(rootDir);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const safe = resolveSafeRepoFile(absRoot, realRoot, depFile, { maxBytes: MAX_SOURCE_READ_BYTES });
    let depSource = null;
    try { depSource = safe ? readUtf8Cached(safe.realFile) : null; } catch { depSource = null; }
    if (depSource === null) { depCache.set(depFile, null); return null; }
    const extracted = extractAnyFile(depFile, depSource);
    const nodes = extracted?.nodes ?? [];
    const localNames = new Set(nodes.filter((n) => n.kind !== "file" && n.name).map((n) => n.name));
    const entry = { depSource, nodes, rawEdges: (extracted?.rawEdges ?? []).flatMap((e) => (e.types ? [...outsideNames(e)] : e)), localNames };
    depCache.set(depFile, entry);
    return entry;
}

function buildMissingSymbolMeta(missingPreSyms) {
    const missingNames = new Set(), missingQuals = new Set(), missingMethodOwners = new Map();
    const ownerWordReByName = new Map(), missingTypeNames = new Set();
    let hasDefaultMissing = false;
    for (const p of missingPreSyms) {
        if (!p.name) continue;
        missingNames.add(p.name);
        if (p.defaultExport) hasDefaultMissing = true;
        if (/^(?:interface|type|class|struct|enum)$/.test(p.kind)) missingTypeNames.add(p.name);
        const owner = symbolOwnerName(p);
        if (owner) {
            missingQuals.add(`${owner}.${p.name}`);
            pushMap(missingMethodOwners, p.name, owner);
            if (!ownerWordReByName.has(owner)) ownerWordReByName.set(owner, new RegExp(`\\b${escapeRegExp(owner)}\\b`));
        }
    }
    return { missingNames, missingQuals, missingMethodOwners, ownerWordReByName, missingTypeNames, hasDefaultMissing };
}

/** Whether a Go import can name the package of a file. The root package has the name of the module, which has a host. */
function isGoImportOf(specifier, path) {
    const dir = posix.dirname(path);
    return path.endsWith(".go") && (dir === "." ? /^[^/]+\./.test(specifier) : specifier === dir || specifier.endsWith(`/${dir}`));
}

function matchesMissingRawEdge(e, depFile, depSource, depLocalNames, meta, targetPaths, barrelFiles, isSameGoPkg) {
    const leafName = e.name ? e.name.split(/[.:]/).pop() : "";
    const recvHint = e.recvType ?? e.receiver ?? null;
    const nameHit = Boolean(e.name && (
        meta.missingNames.has(e.name) || (leafName && meta.missingNames.has(leafName))
        || meta.missingQuals.has(e.name) || (recvHint && meta.missingQuals.has(`${recvHint}.${e.name}`))
    ));
    if (e.specifier) {
        const specMatches = targetPaths.some((p) => importSpecMatchesPath(depFile, e.specifier, p) || isGoImportOf(e.specifier, p))
            || [...barrelFiles].some((b) => importSpecMatchesPath(depFile, e.specifier, b));
        return specMatches && ((Boolean(e.isDefault) && meta.hasDefaultMissing) || nameHit);
    }
    if (!nameHit) return false;
    const isMember = Boolean(e.viaMember || recvHint);
    if (!isMember && !isSameGoPkg && depLocalNames.has(e.name)) return false;
    const isHeritage = e.relation === "extends" || e.relation === "implements";
    if (GENERIC_MEMBER_NAMES.has(leafName.toLowerCase()) && !isHeritage) {
        const owners = meta.missingMethodOwners.get(leafName) ?? [];
        const ok = e.recvType ? owners.includes(e.recvType) : owners.some((own) => e.receiver === own || meta.ownerWordReByName.get(own)?.test(depSource));
        if (!ok) return false;
    }
    return !(TS_JS_PY_EXT.test(depFile) && !isMember && !isHeritage && !/\bimport\s+\*/.test(depSource));
}

function scanDepLinesForMissing(depFile, depSource, names, idx, targetPaths, barrelFiles, relation = "references") {
    if (!names?.size) return [];
    const terms = new Set(names);
    for (const m of depSource.matchAll(/\bimport\s*(?:type\s*)?\{([^}]+)\}\s*from\s*["']([^"']+)["']/g)) {
        const spec = m[2];
        if (!targetPaths.some((p) => importSpecMatchesPath(depFile, spec, p)) && ![...barrelFiles].some((b) => importSpecMatchesPath(depFile, spec, b))) continue;
        for (const item of m[1].split(",")) {
            const parts = item.trim().replace(/^type\s+/, "").split(/\s+as\s+/);
            if (parts.length === 2 && parts[0] && parts[1] && names.has(parts[0].trim())) terms.add(parts[1].trim());
        }
    }
    const nameList = [...terms].filter((n) => !GENERIC_MEMBER_NAMES.has(n.toLowerCase()));
    if (!nameList.length) return [];
    const joined = nameList.map(escapeRegExp).join("|");
    const wordRe = new RegExp(`\\b(?:${joined})\\b`);
    const callRe = new RegExp(`\\b(?:${joined})\\s*\\(`);
    const lines = depSource.split("\n");
    const symEntries = idx.symbolsByFile.get(depFile) ?? [];
    const fileNode = idx.fileNodes.get(depFile) ?? null;
    const out = new Map();
    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (!trimmed || /^(?:\/\/|#|\/\*|\*|--|;|import\b|export\s+(?:\*|\{)|from\s+\S+\s+import\b|use\s+)/.test(trimmed) || !wordRe.test(lines[i])) continue;
        let best = null;
        for (const s of symEntries) {
            if (s.start <= i + 1 && i + 1 <= s.end && (!best || (s.end - s.start) < (best.end - best.start))) best = s;
        }
        const hitNode = best?.node ?? fileNode;
        if (hitNode && !out.has(hitNode.id)) out.set(hitNode.id, { node: hitNode, relation: callRe.test(lines[i]) ? "calls" : relation, typeOnly: false });
    }
    return [...out.values()];
}

function findRecoveredDepMatches(depFile, rootDir, depCache, missingPreSyms, targetPaths, barrelFiles, idx, isSameGoPkg) {
    const depEntry = extractDepRaw(depFile, rootDir, depCache);
    if (!depEntry) return [];
    const meta = buildMissingSymbolMeta(missingPreSyms);
    if (depEntry.nodes.length <= 1 && depEntry.rawEdges.length === 0) {
        return scanDepLinesForMissing(depFile, depEntry.depSource, meta.missingNames, idx, targetPaths, barrelFiles, "calls");
    }
    const matched = new Map();
    for (const e of depEntry.rawEdges) {
        if (!/^(?:calls|references|extends|implements)$/.test(e.relation)) continue;
        if (!matchesMissingRawEdge(e, depFile, depEntry.depSource, depEntry.localNames, meta, targetPaths, barrelFiles, isSameGoPkg)) continue;
        const hitNode = idx.byId.get(e.source) ?? idx.fileNodes.get(depFile);
        if (!hitNode) continue;
        const prev = matched.get(hitNode.id);
        const typeOnly = Boolean(e.typeOnly);
        if (!prev || (prev.typeOnly && !typeOnly) || (e.relation === "calls" && prev.relation !== "calls" && (!typeOnly || prev.typeOnly))) {
            matched.set(hitNode.id, { node: hitNode, relation: e.relation, typeOnly });
        }
    }
    if (TS_TYPE_FILE_EXT.test(depFile) && meta.missingTypeNames.size > 0) {
        for (const m of scanDepLinesForMissing(depFile, depEntry.depSource, meta.missingTypeNames, idx, targetPaths, barrelFiles, "references")) {
            if (!matched.has(m.node.id) && m.node.kind !== "file") matched.set(m.node.id, m);
        }
    }
    return [...matched.values()];
}

function toImpacted(h, typeOnly = false, edgeMeta = null) {
    const isTypeOnly = Boolean(h.typeOnly || typeOnly);
    return {
        id: h.node.id, name: h.node.name, kind: h.node.kind, path: h.node.path, span: h.node.span,
        relation: h.relation, depth: h.depth,
        ...(edgeMeta ? { siteCount: edgeMeta.siteCount, confidence: edgeMeta.confidence } : {}),
        ...(isTypeOnly ? { typeOnly: true } : {}),
    };
}

function mergeBlastHit(merged, hit, filePath) {
    const prev = merged.get(hit.id);
    if (!prev) { merged.set(hit.id, { hit, from: new Set([filePath]) }); return; }
    prev.from.add(filePath);
    const combinedTypeOnly = Boolean(prev.hit.typeOnly && hit.typeOnly);
    if (hit.depth < prev.hit.depth || (hit.depth === prev.hit.depth && hit.relation === "calls" && prev.hit.relation !== "calls" && (!hit.typeOnly || combinedTypeOnly))) {
        prev.hit = combinedTypeOnly ? hit : { ...hit, typeOnly: undefined };
    }
    if (!combinedTypeOnly) delete prev.hit.typeOnly;
}

function isHitTypeOnly(h, seedIds, edgesBySource, typeOnlyByNodeId) {
    const srcEdges = edgesBySource.get(h.node.id) ?? [];
    for (const e of srcEdges) {
        if (e.typeOnly) continue;
        if (seedIds.has(e.target) && typeOnlyByNodeId.get(e.target) !== true) return false;
        if (h.depth > 1 && typeOnlyByNodeId.get(e.target) === false) return false;
    }
    if (h.typeOnly === true) return true;
    const targetMatches = srcEdges.filter((e) =>
        h.depth === 1 ? seedIds.has(e.target) || (h.via && e.target === h.via.id) : h.via ? e.target === h.via.id : seedIds.has(e.target),
    );
    return (targetMatches.length > 0 && targetMatches.every((e) => Boolean(e.typeOnly)))
        || Boolean(h.depth > 1 && h.via && typeOnlyByNodeId.get(h.via.id) === true);
}

function mergeRecoveredPreImageHits(graph, idx, file, resolved, depth, rootDir, depCache, merged) {
    if (!rootDir || !resolved.missingPreSyms.length) return;
    const targetIds = [resolved.fileNode?.id, file.path, resolved.prePath, ...resolved.unresolvedSpecs.map((u) => u.id)];
    const { depFiles, barrelFiles } = collectCandidateDepFiles(targetIds, resolved.prePath, file.path, idx);
    if (!depFiles.length) return;
    const targetPaths = [...new Set([resolved.prePath, file.path].filter(Boolean))];
    const preDir = posix.dirname(toPosixPath(resolved.prePath));
    const allMatches = [];
    for (const depFile of depFiles) {
        const isSameGoPkg = resolved.prePath.endsWith(".go") && depFile.endsWith(".go") && posix.dirname(toPosixPath(depFile)) === preDir;
        for (const match of findRecoveredDepMatches(depFile, rootDir, depCache, resolved.missingPreSyms, targetPaths, barrelFiles, idx, isSameGoPkg)) {
            mergeBlastHit(merged, toImpacted({ node: match.node, relation: match.relation, depth: 1, typeOnly: match.typeOnly }, match.typeOnly), file.path);
            allMatches.push(match);
        }
    }
    if (depth <= 1 || !allMatches.length) return;
    const seedNodes = [], seedTypeOnly = new Map();
    for (const m of allMatches) {
        const prev = seedTypeOnly.get(m.node.id);
        if (prev === undefined) { seedNodes.push(m.node); seedTypeOnly.set(m.node.id, Boolean(m.typeOnly)); }
        else if (prev && !m.typeOnly) seedTypeOnly.set(m.node.id, false);
    }
    const subHits = impactOfMany(graph, seedNodes, depth - 1, "in");
    if (subHits.length && idx.primeEdgesBySource) idx.primeEdgesBySource(subHits.map((sh) => sh.node?.id).filter(Boolean));
    const subSeeds = new Set(seedTypeOnly.keys());
    const subTypeOnly = new Map(seedTypeOnly);
    for (const sh of subHits) {
        if (!sh.node || subSeeds.has(sh.node.id)) continue;
        const tOnly = isHitTypeOnly(sh, subSeeds, idx.edgesBySource, subTypeOnly);
        subTypeOnly.set(sh.node.id, tOnly);
        const edgeMeta = sh.via ? resolveEdgeEvidenceForHit(sh.node.id, sh.via.id, idx.edgesBySource) : null;
        mergeBlastHit(merged, toImpacted({ ...sh, depth: sh.depth + 1 }, tOnly, edgeMeta), file.path);
    }
}

function collectNeededPreImagePaths(changed, idx) {
    const paths = [];
    for (const file of changed) {
        const prePath = file.status === "renamed" ? (file.oldPath ?? file.path) : file.path;
        if (!prePath) continue;
        const hasUnresolved = () => unresolvedImportTargetsForPath(idx.unresolvedImports, prePath).length > 0;
        let needed = false;
        if (file.status === "deleted") {
            const hasSamePkg = prePath.endsWith(".go") && idx.goFilesByDir.has(posix.dirname(toPosixPath(prePath)));
            needed = idx.fileNodes.has(file.path) || idx.fileNodes.has(prePath) || idx.incomingTargets.has(prePath) || hasSamePkg || hasUnresolved();
        } else if (file.status === "renamed") {
            needed = Boolean(file.oldRanges?.length) || hasUnresolved();
        } else if (file.status === "modified" && file.oldRanges?.length) {
            const fileNode = idx.fileNodes.get(file.path) ?? idx.fileNodes.get(prePath);
            const postSyms = fileNode && file.ranges.length > 0 ? seedsForFile(idx.symbolsByFile.get(fileNode.path), file.ranges) : [];
            needed = shouldParseModifiedPreImage(file, prePath, postSyms, idx);
        }
        if (needed) paths.push(prePath);
    }
    return paths;
}

function collectBlastSeedsAndImpacts(graph, changed, depth, opts = {}, basis = "") {
    const idx = indexBlastGraphNodes(graph);
    const rootDir = opts.rootDir ?? null;
    const baseRef = baseRefFromBasis(rootDir, basis, opts.baseRef);
    const prePaths = rootDir && baseRef ? collectNeededPreImagePaths(changed, idx) : [];
    const preImageByPath = opts.preImageByPath ?? (prePaths.length > 0 ? readPreImageFilesBatch(rootDir, baseRef, prePaths) : null);
    const seeds = [], unindexed = [], deleted = [];
    const depCache = new Map(), seedNodes = new Map(), merged = new Map();
    for (const file of changed) {
        if (file.status === "deleted") deleted.push(file.path);
        const resolved = resolveFileWalkSeeds(file, idx, rootDir, baseRef, preImageByPath);
        if (resolved === "unindexed") { unindexed.push(file.path); continue; }
        if (!resolved) continue;
        const { displaySeeds, walkList, seedPath } = resolved;
        for (const node of displaySeeds) {
            seeds.push({ id: node.id, name: node.name, kind: node.kind, path: node.path, span: node.span, wholeFile: Boolean(node.wholeFile) || isFileLikeNode(node) });
        }
        const seedIds = new Set(walkList.map((s) => s.id));
        seedNodes.set(seedPath, walkList);
        const hits = impactOfMany(graph, walkList, depth, "in");
        if (hits.length && idx.primeEdgesBySource) idx.primeEdgesBySource(hits.map((h) => h.node?.id).filter(Boolean));
        const typeOnlyByNodeId = new Map();
        for (const h of hits) {
            if (!h.node) continue;
            const typeOnly = isHitTypeOnly(h, seedIds, idx.edgesBySource, typeOnlyByNodeId);
            typeOnlyByNodeId.set(h.node.id, typeOnly);
            const edgeMeta = h.via ? resolveEdgeEvidenceForHit(h.node.id, h.via.id, idx.edgesBySource) : null;
            mergeBlastHit(merged, toImpacted(h, typeOnly, edgeMeta), file.path);
        }
        mergeRecoveredPreImageHits(graph, idx, file, resolved, depth, rootDir, depCache, merged);
    }
    return { seeds, unindexed, deleted, seedNodes, merged, idx };
}

function collectBlastArtifactLinks(graph, changed, seeds, impacted = []) {
    if (!graph || (!changed?.length && !seeds?.length)) return [];
    const byId = graph._byId ?? new Map((graph.nodes ?? []).map((n) => [n.id, n]));
    const targetIds = new Set(), changedIds = new Set(), changedArtifactIds = new Set();
    const isArt = (n, p) => Boolean((n && (isArtifactNode(n) || /^(?:schema|table|model)$/.test(n.kind))) || (typeof p === "string" && ARTIFACT_OR_SCHEMA_PATH_RE.test(p)));
    const addArt = (id, p) => {
        if (!isArt(id ? byId.get(id) : null, p)) return;
        if (id) changedArtifactIds.add(id);
        if (p) changedArtifactIds.add(p);
    };
    const addChangedPath = (p) => {
        if (!p) return;
        targetIds.add(p);
        changedIds.add(p);
        addArt(p, p);
        for (const n of nodesForBlastPath(graph, p)) if (n?.id) { targetIds.add(n.id); changedIds.add(n.id); addArt(n.id, n.path ?? p); }
    };
    for (const c of changed ?? []) { addChangedPath(c?.path); addChangedPath(c?.oldPath); }
    for (const s of seeds ?? []) { if (s?.id) { targetIds.add(s.id); changedIds.add(s.id); } if (s?.path) { targetIds.add(s.path); changedIds.add(s.path); } addArt(s?.id, s?.path); }
    for (const h of impacted ?? []) { if (h?.id) targetIds.add(h.id); if (h?.path) targetIds.add(h.path); }
    if (!targetIds.size) return [];
    const rawLinks = artifactLinksForTarget(graph, targetIds, { direction: "in", includeBroken: false, transitive: true, includeSchema: true });
    if (changedArtifactIds.size) {
        for (const l of artifactLinksForTarget(graph, changedArtifactIds, { direction: "out", includeBroken: false, includeSchema: true })) {
            rawLinks.push({ ...l, direction: "out" });
        }
    }
    const changedCodeIds = new Set([...changedIds].filter((id) => !changedArtifactIds.has(id)));
    if (changedCodeIds.size) {
        for (const l of artifactLinksForTarget(graph, changedCodeIds, { direction: "out", includeBroken: false, includeSchema: true })) {
            if (l.relation === "schema_link" || l.relation === "mount_link") {
                rawLinks.push({ ...l, direction: "out" });
            }
        }
    }
    const out = [], seen = new Map();
    for (const l of rawLinks) {
        const sourcePath = l.sourceNode?.path ?? l.source;
        const targetPath = l.targetNode?.path ?? l.target;
        if (!sourcePath || sourcePath === targetPath) continue;
        const entry = {
            source: l.source, sourcePath, target: l.target, targetPath, relation: l.relation,
            ...(l.sites ? { sites: l.sites } : {}), ...(l.rawRef ? { rawRef: l.rawRef } : {}),
            ...(l.refKind ? { refKind: l.refKind } : {}), ...(l.hop ? { hop: l.hop } : {}),
            ...(l.via ? { via: l.via } : {}), ...(l.direction ? { direction: l.direction } : {}),
        };
        const key = `${sourcePath}\0${targetPath}\0${l.relation}`;
        const prevIdx = seen.get(key);
        if (prevIdx !== undefined) {
            if ((entry.hop ?? 1) < (out[prevIdx].hop ?? 1)) out[prevIdx] = entry;
            continue;
        }
        seen.set(key, out.length);
        out.push(entry);
    }
    return out;
}

function getBlastFileStemIndex(graph) {
    const stamp = blastGraphStamp(graph);
    const cached = graph._blastStemIndex;
    if (cached && cached.stamp === stamp) return cached.byStem;
    const byStem = new Map();
    const record = (p) => {
        const s = canonicalFileStem(p);
        if (!s || s.length < 2) return;
        let bucket = byStem.get(s);
        if (!bucket) byStem.set(s, (bucket = { prod: [], tests: [] }));
        (isTestPath(p) ? bucket.tests : bucket.prod).push(p);
    };
    if (graph._nodesByPath) {
        for (const [p, list] of graph._nodesByPath) {
            for (let i = 0; i < list.length; i++) if (list[i].kind === "file") { record(p); break; }
        }
    } else {
        for (let i = 0; i < graph.nodes.length; i++) if (graph.nodes[i].kind === "file") record(graph.nodes[i].path);
    }
    Object.defineProperty(graph, "_blastStemIndex", {
        value: { stamp, byStem },
        enumerable: false, configurable: true, writable: true,
    });
    return byStem;
}

function rankBestStemCandidates(candidates, tPath) {
    if (!candidates?.length) return [];
    if (candidates.length === 1) return candidates;
    const testSegs = toPosixPath(posix.dirname(tPath)).split("/").filter((s) => s && s !== "." && !/^(?:__tests__|tests?|specs?|bench|benchmarks?)$/i.test(s));
    let bestSim = -1, matched = [];
    for (const c of candidates) {
        const srcSegs = toPosixPath(posix.dirname(c)).split("/").filter((s) => s && s !== "." && !/^(?:src|lib|app|pkg)$/.test(s));
        let sim = 0;
        for (let i = 0; i < Math.min(srcSegs.length, testSegs.length); i++) {
            if (srcSegs[srcSegs.length - 1 - i] === testSegs[testSegs.length - 1 - i]) sim++;
            else break;
        }
        if (sim > bestSim) { bestSim = sim; matched = [c]; }
        else if (sim === bestSim) matched.push(c);
    }
    return matched.length === 1 || bestSim >= 1 ? matched : [];
}

function recordRankedTestLink(table, key, prodPath, testPath, kind) {
    if (!key || !testPath || isTestPath(prodPath)) return;
    let m = table.get(key);
    if (!m) table.set(key, (m = new Map()));
    const prev = m.get(testPath);
    if (!prev || BLAST_TEST_TIER_RANK[kind] > BLAST_TEST_TIER_RANK[prev]) m.set(testPath, kind);
}

function buildBlastIncomingEdges(graph, { nodeById, seedIdSet, seedProdPaths, idx, inDegree, incoming }) {
    const addTest = (targetId, sourceId) => {
        const srcPath = nodeById.get(sourceId)?.path;
        if (!srcPath || !isTestPath(srcPath)) return;
        let at = incoming.get(targetId);
        if (!at) incoming.set(targetId, (at = new Set()));
        at.add(srcPath);
    };
    if (graph._inEdges) {
        for (const id of seedIdSet) {
            const list = (graph._inEdges.get(id) ?? []).filter((e) => !NON_SCHEMA_ARTIFACT_LINK_RELATIONS.has(e.relation));
            inDegree.set(id, list.length);
            for (const e of list) addTest(id, e.source);
        }
        return graph._inEdges;
    }
    const seedFileIds = new Set([...seedProdPaths].map((p) => idx?.fileNodes?.get(p)?.id).filter(Boolean));
    const localIn = new Map(), barrelIds = new Set();
    for (const e of graph.edges) {
        if (NON_SCHEMA_ARTIFACT_LINK_RELATIONS.has(e.relation)) continue;
        const isSeed = seedIdSet.has(e.target), isSeedFile = seedFileIds.has(e.target);
        if (!isSeed && !isSeedFile) continue;
        pushMap(localIn, e.target, e);
        if (isSeedFile && e.relation === "imports") {
            const bNode = nodeById.get(e.source);
            if (bNode?.kind === "file" && !isTestPath(bNode.path)) barrelIds.add(bNode.id);
        }
        if (isSeed) { inDegree.set(e.target, (inDegree.get(e.target) ?? 0) + 1); addTest(e.target, e.source); }
    }
    if (barrelIds.size) {
        for (const e of graph.edges) {
            if (barrelIds.has(e.target)) pushMap(localIn, e.target, e);
        }
    }
    return localIn;
}

function collectDirectBlastTestLinks({ seedIdSet, effectiveInEdges, nodeById, symbolTests, fileTests }) {
    for (const id of seedIdSet) {
        const tgtNode = nodeById.get(id);
        if (!tgtNode || isTestPath(tgtNode.path)) continue;
        for (const e of effectiveInEdges.get(id) ?? []) {
            if (e.relation === "contains" || NON_SCHEMA_ARTIFACT_LINK_RELATIONS.has(e.relation) || isInterfaceDispatchEdge(e)) continue;
            const srcNode = nodeById.get(e.source);
            if (!srcNode?.path || isArtifactNode(srcNode) || !isTestPath(srcNode.path)) continue;
            if (e.relation === "imports" || isFileLikeNode(tgtNode)) {
                recordRankedTestLink(fileTests, tgtNode.path, tgtNode.path, srcNode.path, "module_import");
            } else {
                recordRankedTestLink(symbolTests, tgtNode.id, tgtNode.path, srcNode.path, "symbol_call");
            }
        }
    }
}

function collectBarrelTestLinks({ seedProdPaths, effectiveInEdges, nodeById, idx, fileTests }) {
    for (const prodPath of seedProdPaths) {
        const fileNode = idx?.fileNodes?.get(prodPath);
        if (!fileNode) continue;
        const prodStem = canonicalFileStem(prodPath);
        for (const e of effectiveInEdges.get(fileNode.id) ?? []) {
            if (e.relation !== "imports") continue;
            const barrelNode = nodeById.get(e.source);
            if (!barrelNode || barrelNode.kind !== "file" || isTestPath(barrelNode.path)) continue;
            const isBarrel = BARREL_FILE_RE.test(basename(barrelNode.path));
            const barrelImports = (idx.edgesBySource.get(barrelNode.id) ?? []).filter((oe) => oe.relation === "imports").length;
            for (const be of effectiveInEdges.get(barrelNode.id) ?? []) {
                const tNode = nodeById.get(be.source);
                if (tNode?.path && isTestPath(tNode.path) && (prodStem === canonicalFileStem(tNode.path) || (isBarrel && barrelImports <= 4))) {
                    recordRankedTestLink(fileTests, prodPath, prodPath, tNode.path, "module_import");
                }
            }
        }
    }
}

function collectStemCompanionTestLinks(graph, seedProdPaths, fileTests) {
    const seedStems = new Set([...seedProdPaths].map(canonicalFileStem).filter((s) => s && s.length >= 2));
    if (!seedStems.size) return;
    const byStem = getBlastFileStemIndex(graph);
    for (const stem of seedStems) {
        const bucket = byStem.get(stem);
        if (!bucket?.tests.length) continue;
        for (const tPath of bucket.tests) {
            for (const c of rankBestStemCandidates(bucket.prod, tPath)) {
                if (seedProdPaths.has(c)) recordRankedTestLink(fileTests, c, c, tPath, "stem_companion");
            }
        }
    }
}

function collectBlastTestIncoming(graph, seedNodes, idx) {
    const nodeById = idx?.byId ?? graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    const inDegree = new Map(), incoming = new Map();
    const seedIdSet = new Set(), seedProdPaths = new Set();
    for (const [path, list] of seedNodes) {
        if (!isTestPath(path)) seedProdPaths.add(path);
        for (const n of list) seedIdSet.add(n.id);
    }
    const effectiveInEdges = buildBlastIncomingEdges(graph, { nodeById, seedIdSet, seedProdPaths, idx, inDegree, incoming });
    const testStamp = blastGraphStamp(graph);
    if (graph._testLinks && (graph._testLinksStamp === testStamp || (graph._testLinksStamp === undefined && graph._testLinksNodeLen === graph.nodes.length && graph._testLinksEdgeLen === graph.edges.length))) {
        return { inDegree, incoming, testLinks: graph._testLinks };
    }
    const symbolTests = new Map(), fileTests = new Map();
    collectDirectBlastTestLinks({ seedIdSet, effectiveInEdges, nodeById, symbolTests, fileTests });
    collectBarrelTestLinks({ seedProdPaths, effectiveInEdges, nodeById, idx, fileTests });
    collectStemCompanionTestLinks(graph, seedProdPaths, fileTests);
    return {
        inDegree, incoming,
        testLinks: {
            testsForSymbol(symbolId, filePath = null, includeFileLevel = true) {
                const merged = new Map(symbolTests.get(symbolId) ?? []);
                const resolvedPath = filePath ?? nodeById.get(symbolId)?.path ?? null;
                if (includeFileLevel && resolvedPath) {
                    for (const [tf, kind] of fileTests.get(resolvedPath) ?? []) {
                        const prev = merged.get(tf);
                        if (!prev || BLAST_TEST_TIER_RANK[kind] > BLAST_TEST_TIER_RANK[prev]) merged.set(tf, kind);
                    }
                }
                return [...merged.entries()].map(([testFile, kind]) => ({ testFile, kind }));
            },
        },
    };
}

function sharedConcept(paths, index) {
    const concepts = new Set(paths.map((p) => index.conceptOf(p)));
    const [only] = concepts;
    return concepts.size === 1 && only ? shortLabel(only) : null;
}

const hubLabel = (names, fallback) => {
    const [head] = names.filter(Boolean);
    return head ? shortLabel(head) : fallback;
};

function coarsen(groups, max) {
    const depth = (dir) => dir.split("/").length;
    while (groups.size > max) {
        const keys = [...groups.keys()].sort((a, b) => depth(b) - depth(a) || groups.get(a).length - groups.get(b).length);
        const pick = keys.find((k) => groups.has(parentDir(k)) && parentDir(k) !== "") ?? keys.find((k) => parentDir(k) !== "");
        if (!pick) return;
        const parent = parentDir(pick);
        groups.set(parent, [...(groups.get(parent) ?? []), ...groups.get(pick)]);
        groups.delete(pick);
    }
}

function groupByModule(impacted, changed, origins, modules) {
    const changedPaths = new Set(changed.map((c) => c.path));
    const byKey = new Map();
    for (const hit of impacted) {
        if (changedPaths.has(hit.path)) continue;
        const key = modules.conceptOf(hit.path) ?? dirLabel(hit.path);
        let mod = byKey.get(key);
        if (!mod) byKey.set(key, (mod = { label: key, labelSource: "symbol", key, files: [], symbols: [], from: [] }));
        mod.symbols.push(hit);
        if (!mod.files.includes(hit.path)) mod.files.push(hit.path);
    }
    for (const mod of byKey.values()) {
        mod.from = [...new Set(mod.symbols.flatMap((s) => [...(origins.get(s.id) ?? [])]))].sort();
        mod.files.sort();
        mod.symbols.sort((a, b) => a.depth - b.depth || a.path.localeCompare(b.path));
        const concept = sharedConcept(mod.files, modules);
        mod.label = concept ?? hubLabel(mod.symbols.map((s) => s.name), mod.key);
        mod.labelSource = concept ? "concept" : "symbol";
    }
    const bySize = (a, b) => b.symbols.length - a.symbols.length || a.label.localeCompare(b.label);
    const all = [...byKey.values()];
    return { modules: all.filter((m) => !isTestOnly(m)).sort(bySize), testModules: all.filter(isTestOnly).sort(bySize) };
}

function changedAreas(graph, changed, seedNodes, index, modules, blastIdx = null) {
    const changedTests = new Set(changed.filter((c) => isTestPath(c.path)).map((c) => c.path));
    const { inDegree, incoming, testLinks } = collectBlastTestIncoming(graph, seedNodes, blastIdx);
    const groups = new Map();
    for (const path of seedNodes.keys()) if (!isTestPath(path)) pushMap(groups, dirLabel(path), path);
    coarsen(groups, MAX_AREAS);
    const byKey = new Map(), reachByArea = new Map();
    for (const [dir, paths] of groups) {
        const area = {
            label: dir, labelSource: "symbol", key: dir, files: [], seeds: 0, tests: "none",
            testFiles: [], changedTestFiles: [], companionTestFiles: [], reached: 0, behavioural: 0, unreached: [], seedNames: [],
        };
        const addAreaTest = (tf, isComp = false) => {
            if (!area.testFiles.includes(tf)) area.testFiles.push(tf);
            if (changedTests.has(tf) && !area.changedTestFiles.includes(tf)) area.changedTestFiles.push(tf);
            if (isComp && !area.companionTestFiles.includes(tf)) area.companionTestFiles.push(tf);
        };
        const cands = [];
        for (const path of paths) {
            const nodes = seedNodes.get(path) ?? [];
            area.files.push(path);
            area.seeds += nodes.length;
            for (const node of nodes) {
                const behavioural = node.kind === "function" || node.kind === "method" || node.kind === "class";
                const from = incoming.get(node.id) ?? new Set();
                for (const t of from) addAreaTest(t);
                for (const { testFile, kind } of testLinks?.testsForSymbol(node.id, path, true) ?? []) {
                    addAreaTest(testFile, kind === "module_import" || kind === "stem_companion");
                }
                cands.push({ name: node.name, behavioural, degree: inDegree.get(node.id) ?? 0 });
                if (behavioural) {
                    area.behavioural++;
                    if (from.size > 0) area.reached++;
                    else area.unreached.push(node.name);
                }
            }
        }
        area.seedNames = cands.sort((a, b) => Number(b.behavioural) - Number(a.behavioural) || b.degree - a.degree || a.name.localeCompare(b.name)).map((c) => c.name);
        const concept = sharedConcept(area.files, index);
        area.label = concept ?? hubLabel(area.seedNames, area.key);
        area.labelSource = concept ? "concept" : "symbol";
        area.files.sort(); area.testFiles.sort(); area.changedTestFiles.sort(); area.companionTestFiles.sort();
        area.tests = area.behavioural === 0 ? "na" : area.changedTestFiles.length ? "changed" : area.testFiles.length ? "stale" : "none";
        const fileSet = new Set(area.files);
        reachByArea.set(area, modules.filter((m) => m.from.some((f) => fileSet.has(f))).length);
        byKey.set(dir, area);
    }
    return [...byKey.values()].sort((a, b) => (reachByArea.get(b) ?? 0) - (reachByArea.get(a) ?? 0) || b.files.length - a.files.length || a.label.localeCompare(b.label));
}

function collectBlastHealthHotspots(contextDir, changed, impacted) {
    const stateFile = contextDir ? join(contextDir, ".health", "state.json") : "";
    const state = stateFile && existsSync(stateFile) ? readJson(stateFile) : null;
    if (!state || typeof state !== "object") return [];
    const changedSet = new Set(changed.map((c) => c.path));
    const impactedSet = new Set(impacted.filter((i) => i.depth === 1 && !changedSet.has(i.path)).map((i) => i.path));
    const byFile = new Map();
    const tierRank = (t) => Number.parseInt(String(t || "T1").replace(/^T/i, ""), 10) || 1;
    for (const iss of Object.values(state.issues || {})) {
        if (iss.status !== "open" || iss.suppressed || !iss.file) continue;
        const role = changedSet.has(iss.file) ? "changed" : impactedSet.has(iss.file) ? "impacted" : null;
        if (!role) continue;
        let entry = byFile.get(iss.file);
        if (!entry) byFile.set(iss.file, (entry = { file: iss.file, role, count: 0, max_tier: "T1", issues: [] }));
        entry.count++;
        if (tierRank(iss.tier) > tierRank(entry.max_tier)) entry.max_tier = iss.tier || "T2";
        if (entry.issues.length < 5) {
            entry.issues.push({ id: iss.id, detector: iss.detector, tier: iss.tier, severity: iss.severity, span: iss.span, summary: iss.summary });
        }
    }
    return [...byFile.values()].sort((a, b) => (a.role === "changed" ? 0 : 1) - (b.role === "changed" ? 0 : 1) || b.count - a.count || a.file.localeCompare(b.file));
}

function loadLayerRules(contextDir, opts = {}) {
    if (Array.isArray(opts.layerRules)) return opts.layerRules.map(parseLayerRuleEntry).filter(Boolean);
    if (Array.isArray(opts.layer_rules)) return opts.layer_rules.map(parseLayerRuleEntry).filter(Boolean);
    if (!contextDir) return [];
    const cfg = existsSync(join(contextDir, ".health", "config.json")) ? readJson(join(contextDir, ".health", "config.json")) : null;
    const plan = existsSync(join(contextDir, ".health", "plan.json")) ? readJson(join(contextDir, ".health", "plan.json")) : null;
    return [
        ...(Array.isArray(cfg?.layer_rules) ? cfg.layer_rules : []),
        ...(Array.isArray(cfg?.layerRules) ? cfg.layerRules : []),
        ...(Array.isArray(plan?.policies) ? plan.policies : []),
        ...(Array.isArray(cfg?.policies) ? cfg.policies : []),
    ].map(parseLayerRuleEntry).filter(Boolean);
}

function collectLayerViolations(graph, changed, rules) {
    if (!Array.isArray(rules) || !rules.length || !graph?.edges || !graph?.nodes) return [];
    const changedSet = new Set(changed.filter((c) => c.status !== "deleted").map((c) => c.path));
    if (!changedSet.size) return [];
    const compiled = [];
    for (const raw of rules) {
        const rule = parseLayerRuleEntry(raw);
        const toList = rule ? (Array.isArray(rule.to) ? rule.to : rule.to ? [rule.to] : []) : [];
        if (!rule?.from || !toList.length) continue;
        compiled.push({
            ruleFrom: rule.from, fromRe: globToRegExp(rule.from),
            toRes: toList.map((t) => ({ ruleTo: t, re: globToRegExp(t) })),
            allowTypeOnly: Boolean(rule.allowTypeOnly), reason: rule.reason,
        });
    }
    if (!compiled.length) return [];
    const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    const violations = [], seen = new Set();
    for (const e of graph.edges) {
        if (!isBlastWalkEdge(e)) continue;
        const src = byId.get(e.source)?.path ?? (byId.has(e.source) ? e.source : null);
        const tgt = byId.get(e.target)?.path ?? (byId.has(e.target) ? e.target : null);
        if (!src || !tgt || src === tgt || !changedSet.has(src)) continue;
        const nSrc = toPosixPath(src).replace(/^\.\//, ""), nTgt = toPosixPath(tgt).replace(/^\.\//, "");
        for (const rule of compiled) {
            if ((rule.allowTypeOnly && e.typeOnly) || !rule.fromRe.test(nSrc)) continue;
            for (const { ruleTo, re } of rule.toRes) {
                if (!re.test(nTgt)) continue;
                const key = `${src}\0${tgt}\0${rule.ruleFrom}\0${ruleTo}`;
                if (seen.has(key)) continue;
                seen.add(key);
                violations.push({ sourceFile: src, targetFile: tgt, relation: e.relation, ruleFrom: rule.ruleFrom, ruleTo, reason: rule.reason ?? `${rule.ruleFrom} cannot depend on ${ruleTo}` });
            }
        }
    }
    return violations.sort((a, b) => a.sourceFile.localeCompare(b.sourceFile) || a.targetFile.localeCompare(b.targetFile) || a.ruleFrom.localeCompare(b.ruleFrom) || a.ruleTo.localeCompare(b.ruleTo));
}

/**
 * `blastRadiusIn` reads old versions of changed files, and the files that used what is gone. Call this first: loading a
 * grammar takes a promise.
 */
export async function warmBlastGrammars(files, graph) {
    const changed = files.filter((f) => f.status !== "added").map((f) => f.oldPath ?? f.path);
    const oneOfEachType = new Map(graph.nodes.filter((n) => n.kind === "file").map((n) => [posix.extname(n.path), n.path])).values();
    await warmGrammarsFor([...changed, ...[...oneOfEachType].filter((path) => changed.some((from) => reachable(path, from)))]);
}

function blastRadiusFromDir(dir, rawOpts) {
    const root = resolve(dir);
    const dirOpts = rawOpts && typeof rawOpts === "object" && !Array.isArray(rawOpts) ? rawOpts : {};
    const contextDir = contextDirFor(root, dirOpts.contextDir);
    const loaded = loadGraphCached(contextDir);
    if (!loaded) throw new Error(`no graph found at ${contextDir} — run \`plexer build\` first`);
    if (dirOpts.base !== undefined && !refExists(root, dirOpts.base)) throw new Error(`base ref "${dirOpts.base}" is not in this checkout`);
    const diff = changedFiles(root, dirOpts.base);
    if (!diff) throw new Error(`could not read a diff in ${root} — is this a git repository?`);
    const parsedDepth = parseWalkDepth(dirOpts.depth, 2);
    if (Number.isNaN(parsedDepth)) throw new RangeError("depth must be a positive integer or 'all'");
    return blastRadiusIn(loaded, contextDir, diff.files, diff.basis, parsedDepth, {
        rootDir: root, baseRef: diff.baseRef, layerRules: dirOpts.layerRules ?? dirOpts.layer_rules,
        gitHistory: dirOpts.gitHistory, includeHistory: dirOpts.includeHistory, since: dirOpts.since,
    });
}

export function regroupBlastReport(report, graph, opts = {}) {
    if (!report) return report;
    const index = opts.modules ?? emptyIndex();
    const origins = report._hitOrigins instanceof Map
        ? report._hitOrigins
        : new Map((report.impacted ?? []).map((h) => [h.id, new Set((report.changed ?? []).map((c) => c.path))]));
    const grouped = groupByModule(report.impacted ?? [], report.changed ?? [], origins, index);
    report.modules = grouped.modules;
    report.testModules = grouped.testModules;
    if (graph) {
        const seedNodes = new Map();
        for (const s of report.seeds ?? []) {
            if (!s?.path) continue;
            pushMap(seedNodes, s.path, s);
        }
        report.areas = changedAreas(graph, report.changed ?? [], seedNodes, index, grouped.modules, indexBlastGraphNodes(graph));
    }
    report.risk = scoreBlastRisk({
        changed: report.changed ?? [],
        impacted: report.impacted ?? [],
        areas: report.areas ?? [],
        layerViolations: report.layerViolations,
        coChanges: report.coChanges,
        artifactLinks: report.artifactLinks,
    });
    report.confidenceTiers = buildConfidenceTiers({
        impacted: report.impacted ?? [],
        artifactLinks: report.artifactLinks,
        contractBreaks: report.contractBreaks ?? opts?.contractBreaks,
        tests: [...new Set((report.areas || []).flatMap((a) => a.testFiles || []))],
        changedFiles: (report.changed || []).map((c) => c.path),
    });
    return report;
}

export function blastRadius(graph, changed, basis = "working tree", opts = { depth: 2 }) {
    if (typeof graph === "string") return blastRadiusFromDir(graph, changed);
    const parsedDepth = parseWalkDepth(opts?.depth, 2);
    if (Number.isNaN(parsedDepth)) throw new RangeError("depth must be a positive integer or 'all'");
    const { seeds, unindexed, deleted, seedNodes, merged, idx } = collectBlastSeedsAndImpacts(graph, changed, parsedDepth, opts, basis);
    const impacted = [...merged.values()].map((m) => m.hit);
    const origins = new Map([...merged].map(([id, m]) => [id, m.from]));
    const index = opts.modules ?? emptyIndex();
    const grouped = groupByModule(impacted, changed, origins, index);
    const res = {
        basis, depth: parsedDepth, changed, unindexed, deleted, seeds, impacted,
        modules: grouped.modules, testModules: grouped.testModules,
        areas: changedAreas(graph, changed, seedNodes, index, grouped.modules, idx),
    };
    Object.defineProperty(res, "_hitOrigins", { value: origins, enumerable: false, configurable: true });
    const artifactLinks = collectBlastArtifactLinks(graph, changed, seeds, impacted);
    if (artifactLinks.length) res.artifactLinks = artifactLinks;
    if (opts?.gitHistory) {
        const coChanges = untouchedCoChanges(opts.gitHistory, changed.map((c) => c.path), graph);
        if (coChanges.length) res.coChanges = coChanges;
    }
    const directRules = opts?.layerRules ?? opts?.layer_rules;
    if (Array.isArray(directRules) && directRules.length) {
        const violations = collectLayerViolations(graph, changed, directRules);
        if (violations.length) res.layerViolations = violations;
    }
    if (!opts?.skipRisk) {
        res.risk = scoreBlastRisk({ changed, impacted, areas: res.areas, layerViolations: res.layerViolations, coChanges: res.coChanges, artifactLinks: res.artifactLinks });
    }
    if (Array.isArray(opts?.contractBreaks) && opts.contractBreaks.length) res.contractBreaks = opts.contractBreaks;
    res.confidenceTiers = buildConfidenceTiers({
        impacted: res.impacted,
        artifactLinks: res.artifactLinks,
        contractBreaks: opts?.contractBreaks,
        tests: [...new Set((res.areas || []).flatMap((a) => a.testFiles || []))],
        changedFiles: (res.changed || []).map((c) => c.path),
    });
    return res;
}

function collectBlastContractBreaks(graph, rootDir, changed, baseRef, { preImageByPath = null, postRef = null } = {}) {
    if (!graph || !rootDir || !Array.isArray(changed) || changed.length === 0) return [];
    const modified = changed.filter((c) => c && c.path && c.status !== "added" && c.status !== "deleted");
    if (modified.length === 0) return [];
    const absRoot = resolve(rootDir);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const effBase = baseRef || "HEAD";
    const prePaths = modified.map((c) => c.oldPath ?? c.path);
    const preMap = preImageByPath ?? readPreImageFilesBatch(absRoot, effBase, prePaths);
    if (!preMap || preMap.size === 0) return [];
    const postMap = postRef ? readPreImageFilesBatch(absRoot, postRef, modified.map((c) => c.path)) : null;
    const out = [];
    for (const c of modified) {
        const rawPreKey = (c.oldPath ?? c.path).replace(/^\/+/, "").replace(/^\.\//, "");
        const beforeText = preMap.get(c.oldPath ?? c.path) ?? preMap.get(rawPreKey);
        if (typeof beforeText !== "string" || !beforeText) continue;
        let afterText = null;
        if (postMap) {
            const rawPostKey = c.path.replace(/^\/+/, "").replace(/^\.\//, "");
            afterText = postMap.get(c.path) ?? postMap.get(rawPostKey) ?? null;
        } else {
            const safe = resolveSafeRepoFile(absRoot, realRoot, c.path, { maxBytes: MAX_SOURCE_READ_BYTES });
            if (safe) {
                try { afterText = readUtf8Cached(safe.realFile); } catch { afterText = null; }
            }
        }
        if (typeof afterText !== "string" || !afterText || afterText === beforeText) continue;
        try {
            const findings = detectBreakingContracts(absRoot, c.path, beforeText, afterText, graph);
            if (Array.isArray(findings) && findings.length) out.push(...findings);
        } catch { /* best-effort */ }
    }
    return out;
}

export function blastRadiusIn(graph, contextDir, changed, basisOrOpts, depthArg, optsArg = {}) {
    const bagMode = basisOrOpts !== null && typeof basisOrOpts === "object";
    const opts = bagMode ? basisOrOpts : optsArg;
    const basis = bagMode ? (opts.basis ?? "working-tree") : basisOrOpts;
    const parsedDepth = parseWalkDepth(bagMode ? opts.depth : depthArg, 2);
    if (Number.isNaN(parsedDepth)) throw new RangeError("depth must be a positive integer or 'all'");
    const absCtx = contextDir ? resolve(contextDir) : null;
    const rootDir = opts.rootDir ?? graph?.repoRoot ?? (absCtx && basename(absCtx) === "plexer" ? dirname(absCtx) : null);
    const postRef = opts.postRef !== undefined ? opts.postRef : (typeof basis === "string" && basis.endsWith("...HEAD") ? "HEAD" : null);
    const preImageByPath = opts.preImageByPath ?? null;
    const contractBreaks = Array.isArray(opts.contractBreaks)
        ? opts.contractBreaks
        : collectBlastContractBreaks(graph, rootDir, changed, opts.baseRef, { preImageByPath, postRef });
    const res = blastRadius(graph, changed, basis, {
        depth: parsedDepth,
        modules: moduleIndex(contextDir),
        rootDir,
        baseRef: opts.baseRef,
        preImageByPath,
        skipRisk: true,
        ...(contractBreaks.length ? { contractBreaks } : {}),
    });
    const hotspots = collectBlastHealthHotspots(contextDir, changed, res.impacted);
    if (hotspots.length) res.healthHotspots = hotspots;
    const history = opts.includeHistory === false
        ? null
        : (opts.gitHistory ?? (rootDir && existsSync(rootDir) ? analyzeGitHistory(rootDir, contextDir, opts.since ? { since: opts.since } : undefined) : null));
    if (history) {
        if (history.head) Object.defineProperty(res, "_headSha", { value: history.head, enumerable: false, configurable: true });
        const coChanges = untouchedCoChanges(history, changed.map((c) => c.path), graph);
        if (coChanges.length) res.coChanges = coChanges;
    }
    if (opts.includeHistory !== false && contextDir && (!res.coChanges || res.coChanges.length === 0)) {
        try {
            const sqlCo = queryCochangePartners(contextDir, changed.map((c) => c.path), { limit: 6, graph });
            if (sqlCo.length > 0) {
                res.coChanges = sqlCo.map((c) => ({
                    source: c.source ?? c.partnerOf,
                    partner: c.partner ?? c.file,
                    coCommits: Number(c.coCommits ?? c.sharedCommits) || 0,
                    totalCommits: Number(c.totalCommits) || 0,
                    couplingRatio: Number(c.couplingRatio ?? c.score) || 0,
                    hasStaticEdge: Boolean(c.hasStaticEdge),
                }));
            }
        } catch { /* SQLite co-change lookup is best-effort */ }
    }
    const rules = loadLayerRules(contextDir, opts);
    if (rules.length) {
        const violations = collectLayerViolations(graph, changed, rules);
        if (violations.length) res.layerViolations = violations;
    }
    res.risk = scoreBlastRisk({ changed, impacted: res.impacted, areas: res.areas, layerViolations: res.layerViolations, coChanges: res.coChanges, artifactLinks: res.artifactLinks });
    return res;
}

function normalizePostEditDiffRanges(diffLines) {
    const ranges = [];
    for (const item of Array.isArray(diffLines) ? diffLines : []) {
        let s, e;
        if (typeof item === "number") s = e = Math.floor(item);
        else if (Array.isArray(item) && item.length) { s = Number(item[0]); e = Number(item[1] ?? item[0]); }
        else if (item && typeof item === "object") { s = Number(item.start ?? item.line); e = Number(item.end ?? s); }
        if (Number.isFinite(s) && Number.isFinite(e) && s >= 1) ranges.push({ start: Math.min(s, e), end: Math.max(s, e) });
    }
    return ranges;
}

function readSnippetAtLine(absRoot, realRoot, relFile, line, lineCache) {
    if (!absRoot || !relFile) return "";
    let lines = lineCache.get(relFile);
    if (lines === undefined) {
        const safe = resolveSafeRepoFile(absRoot, realRoot, relFile, { maxBytes: MAX_SOURCE_READ_BYTES });
        try { lines = safe ? readUtf8Cached(safe.realFile).split(/\r?\n/) : null; }
        catch { lines = null; }
        lineCache.set(relFile, lines);
    }
    if (!lines || line < 1 || line > lines.length) return "";
    const trimmed = String(lines[line - 1] ?? "").trim();
    return trimmed.length > 120 ? `${trimmed.slice(0, 117)}…` : trimmed;
}

function isIgnoredTestDriftLinkLocal(editedIsTest, relation, refKind = "") {
    if (!editedIsTest) return false;
    return TEST_SOFT_DRIFT_RELATIONS.has(relation) || String(refKind || "").startsWith("dynamic_import");
}

function isIgnoredPostEditDriftEdge(e, editedIsTest, isIncoming, byId) {
    const refKind = String(e.refKind ?? e.meta?.refKind ?? "");
    if (isIgnoredTestDriftLinkLocal(editedIsTest, e.relation, refKind)) return true;
    if (e.relation === "dynamic_load" && !isIncoming && refKind.startsWith("dynamic_import")) {
        const srcPath = byId.get(e.source)?.path ?? (typeof e.source === "string" ? e.source.split("#")[0] : "");
        if (isTestPath(srcPath)) return true;
    }
    return false;
}

export function computeSymbolPostEditImpact(graph, repoRoot, opts = {}) {
    const absRoot = repoRoot ? resolve(repoRoot) : process.cwd();
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const rawFile = opts.file ? String(opts.file) : "";
    const relFile = rawFile ? toPosixPath(isAbsolute(rawFile) ? relative(absRoot, rawFile) : rawFile).replace(/^\.\//, "") : "";
    const limit = Math.max(1, Number(opts.limit) || 5);
    if (!relFile || !graph?.nodes?.length) {
        return { file: relFile, symbols: [], callers: [], tests: [], driftLinks: [], confidenceTiers: buildConfidenceTiers() };
    }

    const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    const pathNodes = nodesForBlastPath(graph, relFile);
    const fileNode = findFileNodeInBucket(pathNodes);
    const fileSyms = pathNodes.filter((n) => !isFileLikeNode(n) && n.span).map((n) => ({ node: n, ...(spanRange(n.span) ?? { start: 1, end: 1 }) }));
    let seedNodes;
    if (Array.isArray(opts.symbols) && opts.symbols.length) {
        const wanted = new Set(opts.symbols.map((s) => (typeof s === "string" ? s : s?.id || s?.name)).filter(Boolean));
        const matched = fileSyms.map((s) => s.node).filter((n) => {
            const qual = qualifiedName(n);
            return wanted.has(n.id) || wanted.has(n.name) || (qual && wanted.has(qual));
        });
        seedNodes = matched.length ? matched : null;
    }
    if (!seedNodes) {
        const ranges = normalizePostEditDiffRanges(opts.diffLines);
        if (ranges.length) seedNodes = seedsForFile(fileSyms, ranges);
        else {
            const sorted = [...fileSyms].sort((a, b) => a.start - b.start).map((s) => s.node);
            const exp = sorted.filter((n) => n.exported);
            seedNodes = (exp.length ? exp : sorted).slice(0, Math.max(limit, 8));
        }
    }
    const fileTargetSet = new Set(seedNodes.map((n) => n.id));
    if (fileNode?.id) fileTargetSet.add(fileNode.id);
    fileTargetSet.add(relFile);

    const coupledEdges = collectCoupledEdges(graph, fileTargetSet, {
        direction: "both", includeInterfaceDispatch: Boolean(opts.includeInterfaceDispatch), includeBroken: false,
    });
    const inDegree = computeInDegree(graph);
    const lineCache = new Map();

    const callers = [], seenCallers = new Set();
    const rankedTests = new Map();
    const recordTest = (p, tier) => { if (p && p !== relFile && tier > (rankedTests.get(p) ?? -1)) rankedTests.set(p, tier); };
    const driftLinks = [], driftByKey = new Map();
    const pushDrift = (target, relation, kind, hop = 1) => {
        if (!target || target === relFile) return;
        const key = `${target}\0${relation}`;
        const prev = driftByKey.get(key);
        if (!prev) {
            const rec = { target, relation, kind, hop };
            driftByKey.set(key, rec);
            driftLinks.push(rec);
        } else if (hop < prev.hop) {
            prev.hop = hop;
        }
    };

    const editedIsTest = isTestPath(relFile);
    for (const e of coupledEdges) {
        const isDriftRel = NON_SCHEMA_ARTIFACT_LINK_RELATIONS.has(e.relation) || e.relation === "dynamic_load" || e.relation === "schema_link";
        if (isDriftRel) {
            if (!e.broken) {
                const isIncoming = fileTargetSet.has(e.target);
                if (isIgnoredPostEditDriftEdge(e, editedIsTest, isIncoming, byId)) continue;
                const otherId = isIncoming ? e.source : e.target;
                const otherNode = byId.get(otherId);
                const kind = e.refKind ?? (e.relation === "dynamic_load" ? "dynamic_loader" : e.relation === "mount_link" ? "mount" : (otherNode?.kind && otherNode.kind !== "file" ? otherNode.kind : "artifact"));
                pushDrift(otherNode?.path ?? otherId, e.relation, kind);
            }
            continue;
        }
        if (!fileTargetSet.has(e.target) || e.relation === "contains") continue;
        const srcNode = byId.get(e.source);
        if (!srcNode?.path || isArtifactNode(srcNode)) continue;
        if (isTestPath(srcNode.path)) { recordTest(srcNode.path, e.relation === "imports" ? 2 : 3); continue; }
        if (fileTargetSet.has(e.source) || srcNode.path === relFile) continue;
        const line = (Array.isArray(e.sites) && e.sites[0]) || e.line || spanRange(srcNode.span)?.start || 1;
        const key = `${srcNode.path}:${line}:${srcNode.name}`;
        if (seenCallers.has(key)) continue;
        seenCallers.add(key);
        callers.push({
            symbol: srcNode.name || basename(srcNode.path), file: srcNode.path, line,
            snippet: readSnippetAtLine(absRoot, realRoot, srcNode.path, line, lineCache), relation: e.relation,
            ...(e.typeOnly ? { typeOnly: true } : {}),
            _rank: POST_EDIT_REL_RANK[e.relation] ?? 9, _deg: inDegree.get(srcNode.id) ?? 0,
        });
    }
    if (!isTestPath(relFile)) {
        const stem = canonicalFileStem(relFile);
        if (stem) {
            const bucket = getBlastFileStemIndex(graph).get(stem);
            for (const tf of bucket?.tests ?? []) recordTest(tf, 1);
        }
    }
    for (const l of collectTransitiveIncomingArtifactLinks(graph, fileTargetSet, byId)) {
        if (isIgnoredTestDriftLinkLocal(editedIsTest, l.relation, l.refKind)) continue;
        const otherNode = l.direction === "out" ? l.targetNode : l.sourceNode;
        const otherPath = l.direction === "out" ? (l.targetNode?.path ?? l.target) : (l.sourceNode?.path ?? l.source);
        pushDrift(otherPath, l.relation, l.refKind ?? (otherNode?.kind && otherNode.kind !== "file" ? otherNode.kind : "artifact"), l.hop ?? 1);
    }

    const allSortedCallers = callers.sort((a, b) => a._rank - b._rank || b._deg - a._deg || a.file.localeCompare(b.file) || a.line - b.line).map(({ _rank, _deg, ...rest }) => rest);
    const allCoupledTests = [...rankedTests.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([p]) => p);
    const allSortedDriftLinks = driftLinks.sort((a, b) => (a.hop ?? 1) - (b.hop ?? 1) || a.relation.localeCompare(b.relation) || a.target.localeCompare(b.target));
    const confidenceTiers = buildConfidenceTiers({
        impacted: allSortedCallers,
        artifactLinks: allSortedDriftLinks,
        tests: allCoupledTests,
        changedFiles: [relFile],
    });
    const sortedCallers = allSortedCallers.slice(0, limit);
    const coupledTests = allCoupledTests.slice(0, limit);
    const sortedDriftLinks = allSortedDriftLinks.slice(0, limit);

    return {
        file: relFile,
        symbols: seedNodes.map((n) => ({ name: n.name, kind: n.kind, span: n.span || "L1-L1" })),
        callers: sortedCallers,
        tests: coupledTests,
        driftLinks: sortedDriftLinks,
        confidenceTiers,
    };
}
