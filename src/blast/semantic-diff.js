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

function symbolsByKey(path, source) {
    const nodes = typeof source === "string" ? (extractAnyFile(path, source)?.nodes ?? []) : [];
    return new Map(nodes.filter((n) => !isFileLikeNode(n)).map((n) => [localSymbolKey(n), n]));
}

const describeSymbol = (key, node) => ({
    id: node.id,
    key,
    name: displaySymbolName(node),
    kind: node.kind,
    span: node.span,
    signature: node.signature || null,
    exported: Boolean(node.exported),
    defaultExport: Boolean(node.defaultExport),
});

/** What changed in a symbol that both versions have, or null. */
function describeChange(file, key, before, after) {
    const { signatureChanged, sigDelta, exportChanged, exportDelta } = computeSignatureAndExportDelta(before, after);
    const bodyChanged =
        before.body_hash && after.body_hash
            ? before.body_hash !== after.body_hash
            : rangesOverlapSpan(file.ranges, after.span) || rangesOverlapSpan(file.oldRanges, before.span);
    if (!bodyChanged && !signatureChanged && !exportChanged && before.kind === after.kind) return null;
    return {
        id: after.id,
        key,
        name: displaySymbolName(after),
        kind: after.kind,
        span: after.span,
        oldSpan: before.span,
        signature: after.signature || null,
        oldSignature: before.signature || null,
        signatureChanged,
        sigDelta,
        exported: Boolean(after.exported),
        oldExported: Boolean(before.exported),
        exportChanged,
        exportDelta,
    };
}

/** Whether a class changed only in members that are listed by themselves. */
function isChangedByMembersOnly(symbol, changed, ranges) {
    if (!CONTAINER_KINDS.has(symbol.kind) || symbol.signatureChanged || symbol.exportChanged) return false;
    const members = changed.filter(({ key }) => key.startsWith(`${symbol.key}.`)).map(({ span }) => spanRange(span));
    const { start, end } = spanRange(symbol.span);
    const isInMember = (hunk) => members.some((member) => hunk.start >= member.start && hunk.end <= member.end);
    return members.length > 0 && !ranges?.some((hunk) => hunk.start <= end && hunk.end >= start && !isInMember(hunk));
}

function compareFileSymbols(file, preSource, postSource) {
    const before = symbolsByKey(file.oldPath ?? file.path, preSource);
    const after = symbolsByKey(file.path, postSource);
    const added = [];
    const removed = [];
    const modified = [];
    for (const [key, node] of after) {
        const old = before.get(key);
        const change = old && describeChange(file, key, old, node);
        if (!old) added.push(describeSymbol(key, node));
        else if (change) modified.push(change);
    }
    for (const [key, node] of before) if (!after.has(key)) removed.push(describeSymbol(key, node));

    const changed = [...added, ...removed, ...modified];
    const bySpanStart = (a, b) => spanRange(a.span).start - spanRange(b.span).start || a.name.localeCompare(b.name);
    return {
        added: added.sort(bySpanStart),
        removed: removed.sort(bySpanStart),
        modified: modified.filter((m) => !isChangedByMembersOnly(m, changed, file.ranges)).sort(bySpanStart),
    };
}

const relationRank = ({ relation }) => CALLER_REL_RANK[relation] ?? 9;
const byCloseness = (a, b) =>
    a.depth - b.depth ||
    relationRank(a) - relationRank(b) ||
    a.path.localeCompare(b.path) ||
    a.name.localeCompare(b.name);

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
        if (!prev || (depth - prev.depth || relationRank({ relation }) - relationRank(prev)) < 0) {
            directMap.set(node.id, {
                id: node.id,
                name: node.name || basename(node.path),
                kind: node.kind,
                path: node.path,
                span: node.span || "L1-L1",
                relation,
                depth,
                ...(typeOnly ? { typeOnly: true } : {}),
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
    const callers = [...directMap.values()].filter((c) => !isOnlyImport(c)).sort(byCloseness);
    const directCallerCount = callers.filter((c) => c.depth === 1).length;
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

/** The texts of the changed files before and after, by path. Without `isCommitted`, the files after are those on the disk. */
function readImages(absRoot, files, baseRef, isCommitted, readFromDisk) {
    const prePaths = files.filter(({ status }) => status !== "added").map((f) => f.oldPath ?? f.path);
    const postPaths = files.filter(({ status }) => status !== "deleted").map((f) => f.path);
    return {
        before: baseRef ? readPreImageFilesBatch(absRoot, baseRef, prePaths) : new Map(),
        after: isCommitted
            ? readPreImageFilesBatch(absRoot, "HEAD", postPaths)
            : new Map(postPaths.map((path) => [path, readFromDisk(path)])),
    };
}

function describeFile(file, symbols, callers, coupledTests, driftLinks) {
    const { path, oldPath, status } = file;
    const isTest = isTestPath(path);
    return {
        path,
        ...(oldPath ? { oldPath } : {}),
        status,
        isTest,
        ...countHunkLines(file),
        ...symbols,
        ...callers,
        callers: callers.callers.slice(0, 6),
        coupledTests,
        uncovered: !isTest && status !== "deleted" && isCodeSourceFile(path) && coupledTests.length === 0,
        driftLinks: driftLinks.filter((l) => [path, oldPath ?? path].some((p) => l.target === p || l.source === p)),
    };
}

function summarize(files, callers, coupledTests, driftLinks) {
    const count = (itemsOf) => files.reduce((sum, file) => sum + itemsOf(file).length, 0);
    return {
        filesChanged: files.length,
        addedSymbols: count((f) => f.added),
        removedSymbols: count((f) => f.removed),
        modifiedSymbols: count((f) => f.modified),
        signatureChanges: count((f) => f.modified.filter((m) => m.signatureChanged)),
        exportChanges: count((f) => f.modified.filter((m) => m.exportChanged)),
        directCallers: callers.filter((c) => c.depth === 1).length,
        totalImpacted: callers.length,
        coupledTests: coupledTests.length,
        uncoveredProdFiles: files.filter((f) => f.uncovered).length,
        driftLinks: driftLinks.length,
    };
}

export async function computeSemanticDiff(rootDir, { base, contextDir, depth = 1, graph } = {}) {
    const absRoot = resolve(rootDir);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const ctxDir = contextDirFor(absRoot, contextDir);
    const parsedDepth = parseWalkDepth(depth, 1);
    const failed = (error) => ({ ok: false, error, files: [] });
    if (Number.isNaN(parsedDepth)) return failed("depth must be a positive integer or 'all'");
    if (base !== undefined && !refExists(absRoot, base)) return failed(`base ref "${base}" is not in this checkout`);
    const diff = changedFiles(absRoot, base);
    if (!diff) return failed(`could not read a diff in ${absRoot} — is this a git repository?`);

    const baseRef = diff.baseRef ?? (base ? resolveBaseRef(absRoot, base) : "HEAD");
    const activeGraph = graph ?? loadGraphCached(ctxDir);
    const basics = {
        ok: true,
        basis: diff.basis,
        baseRef,
        depth: parsedDepth,
        graphAvailable: Boolean(activeGraph),
    };
    if (diff.files.length === 0) {
        return {
            ...basics,
            files: [],
            summary: summarize([], [], [], []),
            topCallers: [],
            coupledTests: [],
            uncoveredProdFiles: [],
            driftLinks: [],
        };
    }

    await warmGrammars(diff.files.flatMap((f) => [f.path, f.oldPath]).filter(Boolean));
    if (activeGraph) await warmBlastGrammars(diff.files, activeGraph);
    const readRepoFile = (path, read) => {
        const safe = resolveSafeRepoFile(absRoot, realRoot, path, { maxBytes: MAX_SOURCE_READ_BYTES });
        return safe ? tryFsCall(null, () => read(safe.realFile)) : null;
    };
    const images = readImages(absRoot, diff.files, baseRef, base !== undefined, (path) =>
        readRepoFile(path, (file) => readFileSync(file, "utf8")),
    );
    const blast = activeGraph
        ? blastRadiusIn(activeGraph, ctxDir, diff.files, diff.basis, parsedDepth, {
              rootDir: absRoot,
              baseRef,
              preImageByPath: images.before,
              postRef: base !== undefined ? "HEAD" : null,
              includeHistory: false,
          })
        : null;
    const testLinks = activeGraph ? linkTestsForGraph(activeGraph) : null;
    const driftLinks = (blast?.artifactLinks ?? []).map(normalizeDriftLink);
    const textOf = (path) => readRepoFile(path, readUtf8Cached) ?? "";

    const closestCallers = new Map();
    const files = [...diff.files]
        .sort((a, b) => a.path.localeCompare(b.path))
        .map((file) => {
            const symbols = compareFileSymbols(
                file,
                images.before.get(file.oldPath ?? file.path),
                images.after.get(file.path),
            );
            const callers = collectFileCallers(activeGraph, blast, file, symbols, textOf);
            for (const c of callers.callers)
                if (!(closestCallers.get(c.id)?.depth <= c.depth)) closestCallers.set(c.id, c);
            const tests = collectFileCoupledTests(activeGraph, blast, testLinks, file, absRoot);
            return describeFile(file, symbols, callers, tests, driftLinks);
        });

    const topCallers = [...closestCallers.values()].sort(byCloseness);
    const coupledTests = [...new Set(files.flatMap((f) => f.coupledTests))].sort();
    return {
        ...basics,
        files,
        summary: summarize(files, topCallers, coupledTests, driftLinks),
        topCallers: topCallers.slice(0, 12),
        coupledTests,
        uncoveredProdFiles: files
            .filter((f) => f.uncovered)
            .map((f) => f.path)
            .sort(),
        contractBreaks: blast?.contractBreaks ?? [],
        unchecked: blast?.unchecked ?? [],
        driftLinks,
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
