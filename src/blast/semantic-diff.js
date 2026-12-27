/**
 * AST-Semantic diff engine (`src/blast/semantic-diff.js`).
 * Compares BEFORE vs AFTER extracted symbols across git-changed files,
 * attaches signature/export deltas, direct caller blast, coupled test files
 * (flagging uncovered prod files), and doc/config/manifest drift links.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { loadGraphCached } from "../context/graph-store.js";
import { contextDirFor } from "../context/node-file.js";
import { isArtifactNode } from "../context/symbol-query.js";
import { linkTestsForGraph } from "../context/test-links.js";
import { extractAnyFile } from "../graph/extract-any.js";
import { warmGrammars } from "../graph/grammars.js";
import { isCodeSourceFile } from "../graph/source-files.js";
import { parseWalkDepth } from "../graph/traverse.js";
import { isFileLikeNode, tryFsCall, tryRealpath } from "../util/fs.js";
import { NON_SCHEMA_ARTIFACT_LINK_RELATIONS, isInterfaceDispatchEdge } from "../util/graph-types.js";
import { isTestPath } from "../util/paths.js";
import { readUtf8Cached } from "../util/read-cache.js";
import { MAX_SOURCE_READ_BYTES, resolveSafeRepoFile, spanRange } from "../util/spans.js";
import { truncateUtf8Bytes } from "../util/truncate.js";
import { blastRadiusIn, mentionsOne, warmBlastGrammars } from "./blast.js";
import { formatBreaks, uncheckedNote } from "./breaks.js";
import { changedFiles, readPreImageFilesBatch, refExists, resolveBaseRef } from "./diff.js";

const CALLER_REL_RANK = { calls: 0, reexports: 1, implements: 2, extends: 3, references: 4, imports: 5 };
const EXPORT_PREFIX_RE =
    /^(?:export\s+default\s+|export\s+|pub(?:\s*\([^)]*\))?\s+|public\s+|private\s+|protected\s+)/i;
const CONTAINER_KINDS = new Set(["class", "interface", "struct", "trait", "enum", "module", "impl"]);

function extractSymbolsFromSource(relPath, source) {
    if (!relPath || typeof source !== "string") return [];
    const extracted = extractAnyFile(relPath, source);
    if (!extracted?.nodes?.length) return [];
    return extracted.nodes.filter((n) => n && n.kind !== "file" && !isFileLikeNode(n));
}

function localSymbolKey(node) {
    const id = String(node.id || "");
    const hash = id.indexOf("#");
    if (hash >= 0 && hash + 1 < id.length) return id.slice(hash + 1);
    return node.owner ? `${node.owner}.${node.name}` : String(node.name || "");
}

function displaySymbolName(node) {
    if (node.owner && node.name && !String(node.name).includes(".")) return `${node.owner}.${node.name}`;
    return String(node.name || localSymbolKey(node));
}

function normalizeSigBody(sig) {
    if (!sig || typeof sig !== "string") return "";
    return sig.replace(/\s+/g, " ").trim().replace(EXPORT_PREFIX_RE, "").trim();
}

function exportStateOf(node) {
    if (node?.defaultExport) return "default export";
    return node?.exported ? "exported" : "private";
}

function computeSignatureAndExportDelta(before, after) {
    const oldBody = normalizeSigBody(before.signature);
    const newBody = normalizeSigBody(after.signature);
    let signatureChanged = Boolean(oldBody && newBody && oldBody !== newBody);
    let sigDelta = null;
    if (signatureChanged) {
        const oldParen = oldBody.indexOf("(");
        const newParen = newBody.indexOf("(");
        if (oldParen > 0 && newParen > 0 && oldBody.slice(0, oldParen).trim() === newBody.slice(0, newParen).trim()) {
            sigDelta = `${oldBody.slice(oldParen).trim()} -> ${newBody.slice(newParen).trim()}`;
        } else {
            const left = oldBody.length > 72 ? `${oldBody.slice(0, 69)}...` : oldBody;
            const right = newBody.length > 72 ? `${newBody.slice(0, 69)}...` : newBody;
            sigDelta = `${left} -> ${right}`;
        }
    }
    const oldExp = exportStateOf(before);
    const newExp = exportStateOf(after);
    const exportChanged = oldExp !== newExp;
    const exportDelta = exportChanged ? `${oldExp} -> ${newExp}` : null;
    return { signatureChanged, sigDelta, exportChanged, exportDelta };
}

function rangesOverlapSpan(ranges, span) {
    if (!Array.isArray(ranges) || !ranges.length || !span) return false;
    const r = spanRange(span);
    if (!r) return false;
    return ranges.some((h) => h.start <= r.end && h.end >= r.start);
}

function compareFileSymbols(file, preSource, postSource) {
    const prePath = file.oldPath ?? file.path;
    const beforeNodes =
        file.status === "added" || preSource == null ? [] : extractSymbolsFromSource(prePath, preSource);
    const afterNodes =
        file.status === "deleted" || postSource == null ? [] : extractSymbolsFromSource(file.path, postSource);

    const beforeMap = new Map();
    for (const n of beforeNodes) beforeMap.set(localSymbolKey(n), n);
    const afterMap = new Map();
    for (const n of afterNodes) afterMap.set(localSymbolKey(n), n);

    const added = [];
    const removed = [];
    const modifiedRaw = [];
    const changedKeys = new Set();

    for (const [key, after] of afterMap) {
        if (!beforeMap.has(key)) {
            changedKeys.add(key);
            added.push({
                id: after.id,
                key,
                name: displaySymbolName(after),
                kind: after.kind,
                span: after.span || "L1-L1",
                signature: after.signature || null,
                exported: Boolean(after.exported),
                defaultExport: Boolean(after.defaultExport),
            });
        }
    }

    for (const [key, before] of beforeMap) {
        if (!afterMap.has(key)) {
            changedKeys.add(key);
            removed.push({
                id: before.id,
                key,
                name: displaySymbolName(before),
                kind: before.kind,
                span: before.span || "L1-L1",
                signature: before.signature || null,
                exported: Boolean(before.exported),
                defaultExport: Boolean(before.defaultExport),
            });
        }
    }

    for (const [key, after] of afterMap) {
        const before = beforeMap.get(key);
        if (!before) continue;
        const { signatureChanged, sigDelta, exportChanged, exportDelta } = computeSignatureAndExportDelta(
            before,
            after,
        );
        const bodyChanged =
            before.body_hash && after.body_hash
                ? before.body_hash !== after.body_hash
                : rangesOverlapSpan(file.ranges, after.span) || rangesOverlapSpan(file.oldRanges, before.span);
        const kindChanged = before.kind !== after.kind;
        if (!bodyChanged && !signatureChanged && !exportChanged && !kindChanged) continue;
        changedKeys.add(key);
        modifiedRaw.push({
            id: after.id,
            key,
            name: displaySymbolName(after),
            kind: after.kind,
            span: after.span || "L1-L1",
            oldSpan: before.span || "L1-L1",
            signature: after.signature || null,
            oldSignature: before.signature || null,
            signatureChanged,
            sigDelta,
            exported: Boolean(after.exported),
            oldExported: Boolean(before.exported),
            exportChanged,
            exportDelta,
        });
    }

    // Drop redundant enclosing class/interface entry when only nested members changed
    const childSpansByPrefix = (parentKey) => {
        const prefix = `${parentKey}.`;
        const spans = [];
        for (const k of changedKeys) {
            if (!k.startsWith(prefix)) continue;
            const node = afterMap.get(k) ?? beforeMap.get(k);
            const r = spanRange(node?.span);
            if (r) spans.push(r);
        }
        return spans;
    };

    const modified = modifiedRaw.filter((m) => {
        if (!CONTAINER_KINDS.has(m.kind) || m.signatureChanged || m.exportChanged) return true;
        const childSpans = childSpansByPrefix(m.key);
        if (childSpans.length === 0) return true;
        const parentSpan = spanRange(m.span);
        if (!parentSpan || !file.ranges?.length) return false;
        const parentHunks = file.ranges.filter((h) => h.start <= parentSpan.end && h.end >= parentSpan.start);
        return parentHunks.some((h) => !childSpans.some((c) => h.start >= c.start && h.end <= c.end));
    });

    const bySpanStart = (a, b) =>
        (spanRange(a.span)?.start ?? 0) - (spanRange(b.span)?.start ?? 0) || a.name.localeCompare(b.name);
    added.sort(bySpanStart);
    removed.sort(bySpanStart);
    modified.sort(bySpanStart);
    return { added, removed, modified };
}

function collectFileCallers(graph, blast, file, symDiff, textOf) {
    const filePath = file.path;
    const prePath = file.oldPath ?? filePath;
    const directMap = new Map();
    const changedSyms = [...symDiff.added, ...symDiff.removed, ...symDiff.modified];
    const changedIds = new Set([
        filePath,
        prePath,
        ...changedSyms.flatMap(({ id, key }) => [id, `${filePath}#${key}`, `${prePath}#${key}`]),
    ]);

    const recordCaller = (node, relation, depth = 1, typeOnly = false) => {
        if (!node?.path || changedIds.has(node.id)) return;
        if (isTestPath(node.path) || isArtifactNode(node)) return;
        const prev = directMap.get(node.id);
        const rank = CALLER_REL_RANK[relation] ?? 9;
        if (!prev || depth < prev.depth || (depth === prev.depth && rank < prev._rank)) {
            directMap.set(node.id, {
                id: node.id,
                name: node.name || basename(node.path),
                kind: node.kind,
                path: node.path,
                span: node.span || "L1-L1",
                relation,
                depth,
                ...(typeOnly ? { typeOnly: true } : {}),
                _rank: rank,
            });
        }
    };

    const hitOrigins = blast?._hitOrigins instanceof Map ? blast._hitOrigins : null;
    if (blast?.modules?.length) {
        for (const mod of blast.modules) {
            if (!hitOrigins && !mod.from?.includes(filePath) && !mod.from?.includes(prePath)) continue;
            for (const s of mod.symbols ?? []) {
                if (hitOrigins) {
                    const orig = hitOrigins.get(s.id);
                    if (!orig || (!orig.has(filePath) && !orig.has(prePath))) continue;
                }
                recordCaller(s, s.relation, s.depth ?? 1, Boolean(s.typeOnly));
            }
        }
    }

    if (graph?.nodes?.length) {
        const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
        const targetIds = new Set(changedIds);
        const includeFileNode =
            changedSyms.length === 0 ||
            file.status === "deleted" ||
            file.status === "renamed" ||
            changedSyms.some((s) => s.exported || s.defaultExport || s.oldExported);
        if (!includeFileNode) for (const path of [filePath, prePath]) targetIds.delete(path);
        const inEdges = [];
        if (graph._inEdges) {
            for (const tid of targetIds) for (const e of graph._inEdges.get(tid) ?? []) inEdges.push(e);
        } else {
            for (const e of graph.edges ?? []) if (targetIds.has(e.target)) inEdges.push(e);
        }
        for (const e of inEdges) {
            if (
                !e ||
                e.relation === "contains" ||
                NON_SCHEMA_ARTIFACT_LINK_RELATIONS.has(e.relation) ||
                isInterfaceDispatchEdge(e)
            )
                continue;
            const src = byId.get(e.source);
            if (src) recordCaller(src, e.relation, 1, Boolean(e.typeOnly));
        }
    }

    const pathsWithSymbolCaller = new Set();
    for (const c of directMap.values()) {
        if (c.kind !== "file") pathsWithSymbolCaller.add(c.path);
    }
    // A file that imports something else from this one does not use what changed.
    const isOnlyImport = (c) =>
        c.kind === "file" &&
        c.relation === "imports" &&
        (pathsWithSymbolCaller.has(c.path) ||
            (changedSyms.length > 0 &&
                !mentionsOne(
                    changedSyms.map(({ name }) => name.split(".").pop()),
                    textOf(c.path),
                )));
    const filtered = [...directMap.values()].filter((c) => !isOnlyImport(c));
    const sorted = filtered.sort(
        (a, b) =>
            a.depth - b.depth || a._rank - b._rank || a.path.localeCompare(b.path) || a.name.localeCompare(b.name),
    );
    const directCallerCount = sorted.filter((c) => c.depth === 1).length;
    const callers = sorted.map(({ _rank, ...rest }) => rest);
    return { directCallerCount, totalCallerCount: callers.length, callers };
}

function collectFileCoupledTests(graph, blast, testLinks, file, absRoot) {
    const filePath = file.path;
    const prePath = file.oldPath ?? filePath;
    const tests = new Set();
    const keepIfReal = (tf) => {
        if (!tf || tf === filePath || !isTestPath(tf)) return;
        if (existsSync(join(absRoot, tf))) tests.add(tf);
    };

    if (testLinks) {
        for (const { testFile } of testLinks.testsForFile(filePath) ?? []) keepIfReal(testFile);
        if (prePath !== filePath) {
            for (const { testFile } of testLinks.testsForFile(prePath) ?? []) keepIfReal(testFile);
        }
    }
    const hitOrigins = blast?._hitOrigins instanceof Map ? blast._hitOrigins : null;
    for (const mod of blast?.testModules ?? []) {
        if (hitOrigins) {
            for (const s of mod.symbols ?? []) {
                const orig = hitOrigins.get(s.id);
                if (orig && (orig.has(filePath) || orig.has(prePath))) keepIfReal(s.path);
            }
        } else if (mod.from?.includes(filePath) || mod.from?.includes(prePath)) {
            for (const tf of mod.files ?? []) keepIfReal(tf);
        }
    }
    if (graph?._inEdges) {
        const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
        const pathNodes = graph._nodesByPath?.get(filePath) ?? [];
        const targets = new Set([filePath, ...pathNodes.map((n) => n.id)]);
        for (const tid of targets) {
            for (const e of graph._inEdges.get(tid) ?? []) {
                if (
                    e.relation === "contains" ||
                    NON_SCHEMA_ARTIFACT_LINK_RELATIONS.has(e.relation) ||
                    isInterfaceDispatchEdge(e)
                )
                    continue;
                const src = byId.get(e.source);
                if (src?.path && isTestPath(src.path)) keepIfReal(src.path);
            }
        }
    }
    return [...tests].sort();
}

function countHunkLines(file) {
    let added = 0;
    let deleted = 0;
    for (const h of file.hunks ?? []) {
        for (const l of h.lines ?? []) {
            if (l.sign === "+") added++;
            else if (l.sign === "-") deleted++;
        }
        if (Number.isFinite(h.droppedAdded) || Number.isFinite(h.droppedDeleted)) {
            added += h.droppedAdded || 0;
            deleted += h.droppedDeleted || 0;
        } else if (h.dropped > 0) {
            added += h.dropped;
        }
    }
    return { linesAdded: added, linesDeleted: deleted };
}

function normalizeDriftLink(l) {
    return {
        source: l.sourcePath ?? l.source,
        target: l.targetPath ?? l.target,
        relation: l.relation,
        ...(Array.isArray(l.sites) && l.sites.length ? { sites: l.sites } : {}),
        ...(l.via ? { via: l.via } : {}),
        ...(l.direction ? { direction: l.direction } : {}),
    };
}

export async function computeSemanticDiff(rootDir, { base, contextDir, depth = 1, graph } = {}) {
    const absRoot = resolve(rootDir);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const ctxDir = contextDirFor(absRoot, contextDir);
    const parsedDepth = parseWalkDepth(depth, 1);
    if (Number.isNaN(parsedDepth)) {
        return { ok: false, error: "depth must be a positive integer or 'all'", files: [] };
    }
    if (base !== undefined && !refExists(absRoot, base)) {
        return { ok: false, error: `base ref "${base}" is not in this checkout`, files: [] };
    }
    const diff = changedFiles(absRoot, base);
    if (!diff) {
        return { ok: false, error: `could not read a diff in ${absRoot} — is this a git repository?`, files: [] };
    }

    const effectiveBaseRef = diff.baseRef ?? (base ? resolveBaseRef(absRoot, base) : "HEAD");
    const activeGraph = graph ?? loadGraphCached(ctxDir);
    const emptySummary = {
        filesChanged: 0,
        addedSymbols: 0,
        removedSymbols: 0,
        modifiedSymbols: 0,
        signatureChanges: 0,
        exportChanges: 0,
        directCallers: 0,
        totalImpacted: 0,
        coupledTests: 0,
        uncoveredProdFiles: 0,
        driftLinks: 0,
    };

    if (diff.files.length === 0) {
        return {
            ok: true,
            basis: diff.basis,
            baseRef: effectiveBaseRef,
            depth: parsedDepth,
            graphAvailable: Boolean(activeGraph),
            files: [],
            summary: emptySummary,
            topCallers: [],
            coupledTests: [],
            uncoveredProdFiles: [],
            driftLinks: [],
        };
    }

    const allPaths = [];
    const prePaths = [];
    const postPaths = [];
    for (const f of diff.files) {
        if (f.path) allPaths.push(f.path);
        if (f.oldPath) allPaths.push(f.oldPath);
        if (f.status !== "added") prePaths.push(f.oldPath ?? f.path);
        if (f.status !== "deleted") postPaths.push(f.path);
    }

    await warmGrammars(allPaths);
    if (activeGraph) await warmBlastGrammars(diff.files, activeGraph);
    const preImageMap = effectiveBaseRef ? readPreImageFilesBatch(absRoot, effectiveBaseRef, prePaths) : new Map();
    const postImageMap = base !== undefined ? readPreImageFilesBatch(absRoot, "HEAD", postPaths) : null;

    const blast = activeGraph
        ? blastRadiusIn(activeGraph, ctxDir, diff.files, diff.basis, parsedDepth, {
              rootDir: absRoot,
              baseRef: effectiveBaseRef,
              preImageByPath: preImageMap,
              postRef: base !== undefined ? "HEAD" : null,
              includeHistory: false,
          })
        : null;
    const testLinks = activeGraph ? linkTestsForGraph(activeGraph) : null;

    const allDriftLinks = (blast?.artifactLinks ?? []).map(normalizeDriftLink);
    const aggregateCallerMap = new Map();
    const aggregateTests = new Set();
    const uncoveredProdFiles = [];
    const fileEntries = [];

    let addedSymbols = 0;
    let removedSymbols = 0;
    let modifiedSymbols = 0;
    let signatureChanges = 0;
    let exportChanges = 0;

    const sortedFiles = [...diff.files].sort((a, b) => a.path.localeCompare(b.path));
    for (const f of sortedFiles) {
        const prePath = f.oldPath ?? f.path;
        const preSource = f.status === "added" ? null : (preImageMap.get(prePath) ?? null);
        let postSource = null;
        if (f.status !== "deleted") {
            if (postImageMap) {
                postSource = postImageMap.get(f.path) ?? null;
            } else {
                const safe = resolveSafeRepoFile(absRoot, realRoot, f.path, { maxBytes: MAX_SOURCE_READ_BYTES });
                if (safe) {
                    try {
                        postSource = readFileSync(safe.realFile, "utf8");
                    } catch {
                        postSource = null;
                    }
                }
            }
        }

        const symDiff = compareFileSymbols(f, preSource, postSource);
        addedSymbols += symDiff.added.length;
        removedSymbols += symDiff.removed.length;
        modifiedSymbols += symDiff.modified.length;
        signatureChanges += symDiff.modified.filter((m) => m.signatureChanged).length;
        exportChanges += symDiff.modified.filter((m) => m.exportChanged).length;

        const { directCallerCount, totalCallerCount, callers } = collectFileCallers(
            activeGraph,
            blast,
            f,
            symDiff,
            (path) => {
                const safe = resolveSafeRepoFile(absRoot, realRoot, path, { maxBytes: MAX_SOURCE_READ_BYTES });
                return safe ? tryFsCall("", () => readUtf8Cached(safe.realFile)) : "";
            },
        );
        for (const c of callers) {
            const prev = aggregateCallerMap.get(c.id);
            if (!prev || c.depth < prev.depth) aggregateCallerMap.set(c.id, c);
        }

        const coupledTests = collectFileCoupledTests(activeGraph, blast, testLinks, f, absRoot);
        for (const tf of coupledTests) aggregateTests.add(tf);
        const isProdCode = !isTestPath(f.path) && f.status !== "deleted" && isCodeSourceFile(f.path);
        const uncovered = Boolean(isProdCode && coupledTests.length === 0);
        if (uncovered) uncoveredProdFiles.push(f.path);

        const fileDriftLinks = allDriftLinks.filter(
            (l) =>
                l.target === f.path ||
                l.source === f.path ||
                (f.oldPath && (l.target === f.oldPath || l.source === f.oldPath)),
        );
        const { linesAdded, linesDeleted } = countHunkLines(f);

        fileEntries.push({
            path: f.path,
            ...(f.oldPath ? { oldPath: f.oldPath } : {}),
            status: f.status,
            isTest: isTestPath(f.path),
            linesAdded,
            linesDeleted,
            added: symDiff.added,
            removed: symDiff.removed,
            modified: symDiff.modified,
            directCallerCount,
            totalCallerCount,
            callers: callers.slice(0, 6),
            coupledTests,
            uncovered,
            driftLinks: fileDriftLinks,
        });
    }

    const topCallers = [...aggregateCallerMap.values()].sort(
        (a, b) =>
            a.depth - b.depth ||
            (CALLER_REL_RANK[a.relation] ?? 9) - (CALLER_REL_RANK[b.relation] ?? 9) ||
            a.path.localeCompare(b.path) ||
            a.name.localeCompare(b.name),
    );
    const coupledTests = [...aggregateTests].sort();
    uncoveredProdFiles.sort();

    const directCallers = topCallers.filter((c) => c.depth === 1).length;
    const totalImpacted = topCallers.length;

    return {
        ok: true,
        basis: diff.basis,
        baseRef: effectiveBaseRef,
        depth: parsedDepth,
        graphAvailable: Boolean(activeGraph),
        files: fileEntries,
        summary: {
            filesChanged: fileEntries.length,
            addedSymbols,
            removedSymbols,
            modifiedSymbols,
            signatureChanges,
            exportChanges,
            directCallers,
            totalImpacted,
            coupledTests: coupledTests.length,
            uncoveredProdFiles: uncoveredProdFiles.length,
            driftLinks: allDriftLinks.length,
        },
        topCallers: topCallers.slice(0, 12),
        coupledTests,
        uncoveredProdFiles,
        contractBreaks: blast?.contractBreaks ?? [],
        unchecked: blast?.unchecked ?? [],
        driftLinks: allDriftLinks,
    };
}

const STATUS_CODE = {
    added: "A",
    deleted: "D",
    renamed: "R",
    copied: "C",
    typechange: "T",
    unmerged: "U",
    modified: "M",
};

function formatFileHeader(f) {
    const code = STATUS_CODE[f.status] ?? "M";
    const name = f.oldPath ? `${f.oldPath} -> ${f.path}` : f.path;
    const tags = [];
    if (f.directCallerCount > 0) tags.push(`callers: ${f.directCallerCount}`);
    if (f.coupledTests.length > 0) tags.push(`tests: ${f.coupledTests.length}`);
    else if (f.uncovered) tags.push("NO COUPLED TESTS");
    if (f.added.length === 0 && f.removed.length === 0 && f.modified.length === 0) {
        tags.push(`+${f.linesAdded}/-${f.linesDeleted}L`);
    }
    return tags.length ? `${code} ${name} (${tags.join(" · ")})` : `${code} ${name}`;
}

function formatSymbolLines(f) {
    const out = [];
    for (const s of f.added) {
        const exp = s.defaultExport ? " [default export]" : s.exported ? " [exported]" : "";
        out.push(`  + ${s.name} (${s.kind} ${s.span})${exp}`);
    }
    for (const s of f.modified) {
        const deltas = [];
        if (s.sigDelta) deltas.push(`sig: ${s.sigDelta}`);
        if (s.exportDelta) deltas.push(`export: ${s.exportDelta}`);
        const suffix = deltas.length ? ` ${deltas.join(", ")}` : "";
        out.push(`  ~ ${s.name} (${s.kind} ${s.span})${suffix}`);
    }
    for (const s of f.removed) {
        const exp = s.defaultExport ? " [default export]" : s.exported ? " [exported]" : "";
        out.push(`  - ${s.name} (${s.kind} ${s.span})${exp}`);
    }
    if (f.callers.length > 0) {
        const shown = f.callers
            .slice(0, 4)
            .map((c) => `${c.name} (${c.path}:${c.span})`)
            .join(", ");
        const extra = f.totalCallerCount > 4 ? ` +${f.totalCallerCount - 4} more` : "";
        out.push(`  callers: ${shown}${extra}`);
    }
    if (f.coupledTests.length > 0) {
        const shown = f.coupledTests.slice(0, 4).join(", ");
        const extra = f.coupledTests.length > 4 ? ` +${f.coupledTests.length - 4} more` : "";
        out.push(`  tests: ${shown}${extra}`);
    }
    return out;
}

export function formatSemanticDiff(res, { maxBytes = 6000 } = {}) {
    const budget = Math.max(120, Number(maxBytes) || 6000);
    if (!res || res.ok === false) {
        return truncateUtf8Bytes(`[plexer diff] error: ${res?.error || "unknown error"}`, budget, "...");
    }
    if (!res.files?.length) {
        return truncateUtf8Bytes(`[plexer diff] ${res.basis || "working tree"} · no changes`, budget, "...");
    }

    const s = res.summary;
    const statBits = [
        `${s.filesChanged} file${s.filesChanged === 1 ? "" : "s"}`,
        `+${s.addedSymbols} ~${s.modifiedSymbols} -${s.removedSymbols} syms`,
    ];
    if (s.signatureChanges > 0) statBits.push(`${s.signatureChanges} sig`);
    if (s.exportChanges > 0) statBits.push(`${s.exportChanges} export`);
    statBits.push(`${s.directCallers} caller${s.directCallers === 1 ? "" : "s"}`);
    statBits.push(`${s.coupledTests} test${s.coupledTests === 1 ? "" : "s"}`);

    const lines = [`[plexer diff] ${res.basis} · ${statBits.join(" · ")}`];

    if (res.uncoveredProdFiles?.length > 0) {
        const shown = res.uncoveredProdFiles.slice(0, 6).join(", ");
        const more = res.uncoveredProdFiles.length > 6 ? ` (+${res.uncoveredProdFiles.length - 6} more)` : "";
        lines.push(`! uncovered prod files (0 coupled tests): ${shown}${more}`);
    }

    if (res.contractBreaks?.length) lines.push(formatBreaks(res.contractBreaks, { maxBytes: budget / 2 }));
    if (res.unchecked?.length) lines.push(`! ${uncheckedNote(res.unchecked)}`);

    const footerLines = [];
    if (res.driftLinks?.length > 0) {
        const shown = res.driftLinks
            .slice(0, 5)
            .map((l) => {
                const site = l.sites?.[0] ? `:L${l.sites[0]}` : "";
                return `${l.source}${site} -> ${l.target} (${l.relation})`;
            })
            .join(", ");
        const more = res.driftLinks.length > 5 ? ` (+${res.driftLinks.length - 5} more)` : "";
        footerLines.push(`linked files: ${shown}${more}`);
    }

    const footerBytes = footerLines.reduce((acc, l) => acc + 1 + Buffer.byteLength(l, "utf8"), 0);
    const bodyBudget = Math.max(80, budget - footerBytes - 48);
    let used = lines.reduce((acc, l, idx) => acc + Buffer.byteLength(l, "utf8") + (idx > 0 ? 1 : 0), 0);
    let omittedFiles = 0;

    for (let i = 0; i < res.files.length; i++) {
        const f = res.files[i];
        const header = formatFileHeader(f);
        const hBytes = 1 + Buffer.byteLength(header, "utf8");
        if (used + hBytes > bodyBudget) {
            omittedFiles = res.files.length - i;
            break;
        }
        lines.push(header);
        used += hBytes;

        const details = formatSymbolLines(f);
        let omittedDetails = 0;
        for (let j = 0; j < details.length; j++) {
            const dl = details[j];
            const dBytes = 1 + Buffer.byteLength(dl, "utf8");
            if (used + dBytes > bodyBudget) {
                omittedDetails = details.length - j;
                break;
            }
            lines.push(dl);
            used += dBytes;
        }
        if (omittedDetails > 0) {
            const note = `  ... (+${omittedDetails} more item${omittedDetails === 1 ? "" : "s"})`;
            const nBytes = 1 + Buffer.byteLength(note, "utf8");
            if (used + nBytes <= bodyBudget) {
                lines.push(note);
                used += nBytes;
            }
        }
    }

    if (omittedFiles > 0) {
        const note = `... (+${omittedFiles} more file${omittedFiles === 1 ? "" : "s"})`;
        if (used + 1 + Buffer.byteLength(note, "utf8") <= budget - footerBytes) {
            lines.push(note);
        }
    }

    for (const fl of footerLines) {
        const cand = `${lines.join("\n")}\n${fl}`;
        if (Buffer.byteLength(cand, "utf8") <= budget) lines.push(fl);
    }

    const out = lines.join("\n");
    return Buffer.byteLength(out, "utf8") <= budget ? out : truncateUtf8Bytes(out, budget, "...");
}
