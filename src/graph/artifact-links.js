/**
 * Universal, portable cross-artifact link extractor and non-pruned file catalog.
 *
 * Uses the unified `listRepoFiles` catalog (VCS/build/cache/secret-only ignore policy)
 * to materialize ALL non-code repository files (`doc`, `manifest`, `workflow`, `web`,
 * `asset`, `config`, `other`) into `graph_nodes` and extract cross-artifact links
 * (`doc_link`, `manifest_link`, `workflow_link`, `asset_link`).
 *
 * Strictly segregated from default Turn-0 inline bytes & PageRank — callers consume these
 * edges only through opt-in surfaces (`callers --links`, `impact --links`, `blast`, `health`, `viz`).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, join, resolve } from "node:path";
import { FILE_NODE_KINDS, SKIP_DIRS } from "../util/fs.js";
import { contentHash } from "../util/id.js";
import { detectActiveAdapters } from "./adapters.js";
import { extractCodeAndScriptArtifactLinks } from "./artifact-code-links.js";
import {
    extractAsciidocLinks,
    extractCssLinks,
    extractHtmlLinks,
    extractMarkdownLinks,
    extractRstLinks,
} from "./artifact-docs.js";
import { extractManifestLinks } from "./artifact-manifests.js";
import {
    compareUtf16,
    createGitignoreMatcher,
    detectDocsSites,
    detectSelfRepoSlugs,
    makeArtifactNode,
    MAX_ARTIFACT_BYTES,
    MAX_MANIFEST_ARTIFACTS,
    MAX_MD_ARTIFACTS,
    MAX_NON_CODE_ARTIFACTS,
    MAX_WORKFLOW_ARTIFACTS,
} from "./artifact-shared.js";
import { extractWorkflowLinks } from "./artifact-workflows.js";
import { isManifestFileName, isWorkflowFilePath, listRepoFiles } from "./source-files.js";

export {
    FILE_NODE_KINDS,
    MAX_MD_ARTIFACTS,
    MAX_MANIFEST_ARTIFACTS,
    MAX_WORKFLOW_ARTIFACTS,
    MAX_NON_CODE_ARTIFACTS,
};

const BINARY_ASSET_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|tiff?|woff2?|ttf|otf|eot|mp4|webm|mov|mp3|wav|ogg|flac|pdf|wasm|gresources|glb|fbx|zip|gz|tar|tgz|br|zst|exe|dll|so|dylib|o|a|class|jar|pyc|sqlite|db)$/i;

function isProbablyBinaryBuffer(buf) {
    const checkLen = Math.min(buf.length, 512);
    for (let i = 0; i < checkLen; i++) {
        if (buf[i] === 0)
            return true;
    }
    return false;
}

/**
 * Discover all non-code repository files (`doc`, `manifest`, `workflow`, `web`, `asset`, `config`, `other`)
 * under `repoRoot` using the unified `listRepoFiles` catalog.
 */
export function collectArtifactFiles(repoRoot, opts = {}) {
    if (!repoRoot || !existsSync(repoRoot))
        return [];
    const catalog = opts.repoCatalog ?? listRepoFiles(repoRoot, {
        outDir: opts.outDir,
        walked: opts.walked,
        onlyDirs: opts.onlyDirs,
        maxNonCodeFiles: opts.maxNonCodeFiles ?? MAX_NON_CODE_ARTIFACTS,
    });
    return catalog.nonCode.map((item) => ({
        relPath: item.relPath,
        absPath: item.absPath,
        kind: item.kind,
    }));
}

/**
 * Read all discovered non-code repository files, producing content (for text files),
 * stat snapshots, a deterministic digest, and shared `repoFileSet`/`repoDirSet`/`adapters`.
 */
export function readArtifactFilesBundle(repoRoot, opts = {}) {
    if (!repoRoot || !existsSync(repoRoot)) {
        return {
            files: [],
            artifactSnapshots: {},
            artifactsDigest: "empty",
            repoFileSet: new Set(),
            repoDirSet: new Set(),
            adapters: { aiHarness: false, roblox: false, active: [] },
        };
    }
    const absRoot = resolve(repoRoot);
    const catalog = opts.repoCatalog ?? listRepoFiles(absRoot, {
        outDir: opts.outDir,
        walked: opts.walked,
        onlyDirs: opts.onlyDirs,
        maxNonCodeFiles: opts.maxNonCodeFiles ?? MAX_NON_CODE_ARTIFACTS,
    });
    const files = [];
    const artifactSnapshots = {};
    const hashItems = [];

    for (const item of catalog.nonCode) {
        try {
            const st = statSync(item.absPath);
            if (!st.isFile())
                continue;
            const isKnownBinary = BINARY_ASSET_EXT_RE.test(item.relPath);
            let content = null;
            let hash;
            if (!isKnownBinary && st.size <= MAX_ARTIFACT_BYTES) {
                const rawBuf = readFileSync(item.absPath);
                if (!isProbablyBinaryBuffer(rawBuf)) {
                    content = rawBuf.toString("utf8");
                    hash = contentHash(content);
                }
                else {
                    hash = contentHash(`${item.relPath}:${st.size}:${st.mtimeMs}`);
                }
            }
            else {
                hash = contentHash(`${item.relPath}:${st.size}:${st.mtimeMs}`);
            }
            artifactSnapshots[item.relPath] = [st.size, st.mtimeMs, hash];
            hashItems.push(`${item.relPath}\0${item.kind}\0${hash}`);
            files.push({
                relPath: item.relPath,
                absPath: item.absPath,
                kind: item.kind,
                content,
                size: st.size,
                mtimeMs: st.mtimeMs,
                hash,
            });
        }
        catch {
            /* skip unreadable file */
        }
    }
    const artifactsDigest = hashItems.length === 0 ? "empty" : contentHash(hashItems.join("\n"));
    return {
        files,
        artifactSnapshots,
        artifactsDigest,
        repoFileSet: catalog.fileSet,
        repoDirSet: catalog.dirSet,
        adapters: catalog.adapters,
    };
}

// ---------------------------------------------------------------------------
// Resolver State & Extraction Orchestration
// ---------------------------------------------------------------------------

function listTopLevelRepoDirs(absRoot) {
    const dirs = new Set();
    try {
        for (const ent of readdirSync(absRoot, { withFileTypes: true })) {
            if (!ent.isDirectory() || ent.isSymbolicLink())
                continue;
            if (ent.name === "plexer" || SKIP_DIRS.has(ent.name))
                continue;
            dirs.add(ent.name);
        }
    }
    catch {
        /* unreadable root yields empty top-level directory set */
    }
    return dirs;
}

function pushMapList(map, key, value) {
    const arr = map.get(key);
    if (!arr) map.set(key, [value]);
    else arr.push(value);
}

function extractUniqueMapEntries(listMap) {
    const unique = new Map();
    for (const [key, list] of listMap) {
        if (list.length === 1)
            unique.set(key, list[0]);
    }
    return unique;
}

function indexCodeNodesForResolver(codeNodes) {
    const codeNodeById = new Map();
    const codeFilePaths = new Set();
    const symbolsByFile = new Map();
    const exportedByName = new Map();
    const allByName = new Map();
    const ownerMemberByKey = new Map();

    for (let i = 0; i < codeNodes.length; i++) {
        const n = codeNodes[i];
        if (!n?.id)
            continue;
        codeNodeById.set(n.id, n);
        if (n.kind === "file") {
            if (n.path)
                codeFilePaths.add(n.path);
            continue;
        }
        if (!n.path || !n.name)
            continue;
        let fileSyms = symbolsByFile.get(n.path);
        if (!fileSyms)
            symbolsByFile.set(n.path, (fileSyms = new Map()));
        pushMapList(fileSyms, n.name, n);
        pushMapList(allByName, n.name, n);
        if (n.exported)
            pushMapList(exportedByName, n.name, n);
        if (n.owner)
            pushMapList(ownerMemberByKey, `${n.owner}.${n.name}`, n);
    }

    return {
        codeNodeById,
        codeFilePaths,
        symbolsByFile,
        uniqueExportedSymbolByName: extractUniqueMapEntries(exportedByName),
        uniqueSymbolByName: extractUniqueMapEntries(allByName),
        uniqueOwnerMember: extractUniqueMapEntries(ownerMemberByKey),
    };
}

function createDiskStatLookup(absRoot) {
    const cache = new Map();
    return (relPath) => {
        if (!relPath || relPath.startsWith("..") || isAbsolute(relPath))
            return false;
        const cached = cache.get(relPath);
        if (cached !== undefined)
            return cached;
        let kind = false;
        try {
            const st = statSync(join(absRoot, relPath));
            kind = st.isFile() ? "file" : st.isDirectory() ? "dir" : false;
        }
        catch {
            kind = false;
        }
        cache.set(relPath, kind);
        return kind;
    };
}

function createFileLineCounter(absRoot, codeNodeById) {
    const cache = new Map();
    return (relPath) => {
        const cached = cache.get(relPath);
        if (cached !== undefined)
            return cached;
        const spanMatch = /L\d+-L(\d+)/.exec(codeNodeById.get(relPath)?.span ?? "");
        if (spanMatch) {
            const cnt = Number(spanMatch[1]);
            cache.set(relPath, cnt);
            return cnt;
        }
        let cnt = null;
        try {
            cnt = readFileSync(join(absRoot, relPath), "utf8").split(/\r?\n/).length;
        }
        catch {
            cnt = null;
        }
        cache.set(relPath, cnt);
        return cnt;
    };
}

function createAssetMaterializer(absRoot, codeNodeById, artifactNodeById, diskStatKind) {
    return (relPath) => {
        if (!relPath || codeNodeById.has(relPath) || artifactNodeById.has(relPath))
            return;
        if (diskStatKind(relPath) !== "file")
            return;
        let content = null;
        let size = 0;
        try {
            const st = statSync(join(absRoot, relPath));
            size = st.size;
            if (!BINARY_ASSET_EXT_RE.test(relPath) && st.size <= 64_000) {
                const rawBuf = readFileSync(join(absRoot, relPath));
                if (!isProbablyBinaryBuffer(rawBuf))
                    content = rawBuf.toString("utf8");
            }
        }
        catch {
            content = null;
        }
        artifactNodeById.set(relPath, makeArtifactNode(relPath, "asset", content, { size }));
    };
}

function mergeEdgeSiteLine(existing, line) {
    if (!line)
        return;
    if (!existing.sites) {
        existing.sites = [line];
        return;
    }
    if (!existing.sites.includes(line)) {
        existing.sites.push(line);
        existing.sites.sort((a, b) => a - b);
    }
}

function createArtifactEdgeRecorder() {
    const edgeMap = new Map();
    const recordEdge = (source, target, relation, confidence, siteLine, meta) => {
        if (!source || !target || source === target)
            return;
        const key = `${source}\0${relation}\0${target}`;
        const existing = edgeMap.get(key);
        const line = Number.isInteger(siteLine) && siteLine > 0 ? siteLine : null;
        if (!existing) {
            edgeMap.set(key, {
                source,
                target,
                relation,
                confidence,
                ...(line ? { sites: [line] } : {}),
                rawRef: meta.rawRef,
                refKind: meta.refKind,
                broken: Boolean(meta.broken),
                ...(meta.reason ? { reason: meta.reason } : {}),
            });
            return;
        }
        mergeEdgeSiteLine(existing, line);
        if (meta.broken) {
            existing.broken = true;
            if (meta.reason) existing.reason = meta.reason;
            if (meta.rawRef) existing.rawRef = meta.rawRef;
        }
    };
    return { edgeMap, recordEdge };
}

function buildResolverState(absRoot, codeNodes, artifactFiles, catalogMeta) {
    const indexed = indexCodeNodesForResolver(codeNodes);
    const artifactNodeById = new Map();
    for (const af of artifactFiles) {
        if (!indexed.codeNodeById.has(af.relPath)) {
            artifactNodeById.set(
                af.relPath,
                makeArtifactNode(af.relPath, af.kind, af.content, { size: af.size, hash: af.hash }),
            );
        }
    }

    const diskStatKind = createDiskStatLookup(absRoot);
    const fileLineCount = createFileLineCounter(absRoot, indexed.codeNodeById);
    const ensureAssetNode = createAssetMaterializer(absRoot, indexed.codeNodeById, artifactNodeById, diskStatKind);
    const { edgeMap, recordEdge } = createArtifactEdgeRecorder();
    const adapters = catalogMeta.adapters ?? detectActiveAdapters(absRoot, catalogMeta.repoFileSet);

    return {
        absRoot,
        adapters,
        repoFileSet: catalogMeta.repoFileSet,
        repoDirSet: catalogMeta.repoDirSet,
        topLevelDirs: listTopLevelRepoDirs(absRoot),
        gitignore: createGitignoreMatcher(absRoot),
        docsSites: detectDocsSites(absRoot, adapters),
        selfRepoSlugs: detectSelfRepoSlugs(absRoot, adapters),
        ...indexed,
        artifactNodeById,
        diskStatKind,
        fileLineCount,
        ensureAssetNode,
        edgeMap,
        recordEdge,
    };
}

function dispatchArtifactExtractor(state, af) {
    if (typeof af.content !== "string")
        return;
    const ext = extname(af.relPath).toLowerCase();
    if (af.kind === "doc") {
        if (ext === ".rst") {
            extractRstLinks(state, af.relPath, af.content);
        }
        else if (ext === ".adoc" || ext === ".asciidoc") {
            extractAsciidocLinks(state, af.relPath, af.content);
        }
        else if (ext === ".md" || ext === ".mdx" || af.relPath.toLowerCase().endsWith("llms.txt")) {
            extractMarkdownLinks(state, af.relPath, af.content);
        }
        return;
    }
    if (af.kind === "web") {
        if (ext === ".html" || ext === ".htm") {
            extractHtmlLinks(state, af.relPath, af.content);
        }
        else if (ext === ".css" || ext === ".scss" || ext === ".sass" || ext === ".less") {
            extractCssLinks(state, af.relPath, af.content);
        }
        return;
    }
    if (af.kind === "manifest" || af.kind === "config") {
        extractManifestLinks(state, af.relPath, af.content, { kind: af.kind });
        return;
    }
    if (af.kind === "workflow") {
        extractWorkflowLinks(state, af.relPath, af.content);
    }
}

/**
 * Extract and resolve all non-code file nodes (`doc`, `manifest`, `workflow`, `web`, `asset`,
 * `config`, `other`) and cross-artifact edges (`doc_link`, `manifest_link`, `workflow_link`,
 * `asset_link`) for `repoRoot`.
 *
 * Non-pruned catalog invariant: EVERY discovered non-code repo file is materialized as a node
 * regardless of whether it currently has incoming or outgoing links.
 */
export function extractAndResolveArtifactLinks(repoRoot, codeNodes, opts = {}) {
    if (!repoRoot || !existsSync(repoRoot))
        return { nodes: [], edges: [] };
    const absRoot = resolve(repoRoot);
    let artifactFiles;
    let repoFileSet = opts.repoFileSet ?? null;
    let repoDirSet = opts.repoDirSet ?? null;
    let adapters = opts.adapters ?? null;

    if (Array.isArray(opts.artifactFiles)) {
        artifactFiles = opts.artifactFiles;
        if (!repoFileSet || !repoDirSet || !adapters) {
            const cat = listRepoFiles(absRoot, { outDir: opts.outDir, walked: opts.walked });
            repoFileSet ??= cat.fileSet;
            repoDirSet ??= cat.dirSet;
            adapters ??= cat.adapters;
        }
    }
    else {
        const bundle = readArtifactFilesBundle(absRoot, opts);
        artifactFiles = bundle.files;
        repoFileSet ??= bundle.repoFileSet;
        repoDirSet ??= bundle.repoDirSet;
        adapters ??= bundle.adapters;
    }

    const state = buildResolverState(absRoot, codeNodes ?? [], artifactFiles, {
        repoFileSet,
        repoDirSet,
        adapters,
    });

    for (const af of artifactFiles) {
        dispatchArtifactExtractor(state, af);
    }

    extractCodeAndScriptArtifactLinks(state, artifactFiles);

    if (Array.isArray(opts.existingEdges)) {
        for (let i = 0; i < opts.existingEdges.length; i++) {
            const e = opts.existingEdges[i];
            if ((e?.relation === "asset_link" || e?.relation === "manifest_link") && !e.broken && e.target) {
                state.ensureAssetNode(e.target);
            }
        }
    }

    const nodes = [...state.artifactNodeById.values()]
        .sort((a, b) => compareUtf16(a.id, b.id));
    const edges = [...state.edgeMap.values()].sort(
        (a, b) => compareUtf16(a.source, b.source) || compareUtf16(a.relation, b.relation) || compareUtf16(a.target, b.target),
    );
    return { nodes, edges };
}

export { isManifestFileName as isManifestFilename, isWorkflowFilePath as isWorkflowFilename };
