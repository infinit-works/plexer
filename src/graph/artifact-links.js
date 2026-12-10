/**
 * Universal, portable cross-artifact link extractor and non-pruned file catalog.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, join, resolve } from "node:path";
import { FILE_NODE_KINDS, SKIP_DIRS } from "../util/fs.js";
import { contentHash } from "../util/id.js";
import { detectActiveAdapters } from "./adapters.js";
import {
    emitDomMountLinksForCodeFile,
    extractCodeAndScriptArtifactLinks,
    scanSingleSourceForArtifactLinks,
} from "./artifact-code-links.js";
import {
    extractAsciidocLinks,
    extractCssLinks,
    extractHtmlLinks,
    extractMarkdownLinks,
    extractRstLinks,
} from "./artifact-docs.js";
import { extractManifestLinks, parseLightweightToml, parseLightweightYaml } from "./artifact-manifests.js";
import {
    compareUtf16,
    createGitignoreMatcher,
    detectDocsSites,
    detectSelfRepoSlugs,
    hasCodeArtifactFastIndicator,
    lookupPackageJsonScripts,
    makeArtifactNode,
    MAX_ARTIFACT_BYTES,
    MAX_MANIFEST_ARTIFACTS,
    MAX_MD_ARTIFACTS,
    MAX_NON_CODE_ARTIFACTS,
    MAX_WORKFLOW_ARTIFACTS,
    readSmallText,
} from "./artifact-shared.js";
import { extractWorkflowLinks } from "./artifact-workflows.js";
import { isManifestFileName, isWorkflowFilePath, listRepoFiles } from "./source-files.js";

export const ARTIFACT_RELATION_PRECEDENCE = Object.freeze({
    manifest_link: 4, workflow_link: 3, doc_link: 2, asset_link: 1,
});

export {
    FILE_NODE_KINDS, MAX_MD_ARTIFACTS, MAX_MANIFEST_ARTIFACTS, MAX_WORKFLOW_ARTIFACTS, MAX_NON_CODE_ARTIFACTS,
    parseLightweightToml, parseLightweightYaml, lookupPackageJsonScripts,
    isManifestFileName as isManifestFilename, isWorkflowFilePath as isWorkflowFilename,
};

const BINARY_ASSET_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|tiff?|woff2?|ttf|otf|eot|mp4|webm|mov|mp3|wav|ogg|flac|pdf|wasm|gresources|glb|fbx|zip|gz|tar|tgz|br|zst|exe|dll|so|dylib|o|a|class|jar|pyc|sqlite|db)$/i;
const INSPECT_RELATIONS = ["manifest_link", "workflow_link", "doc_link", "asset_link", "mount_link"];
const INSPECT_RELATION_SET = new Set(INSPECT_RELATIONS);
const SCRIPT_PATH_RE = /(?:^|\/)(?:scripts|bin)\/[^/]+$/i;
const SCRIPT_REF_RELATIONS = new Set([...INSPECT_RELATIONS, "imports", "dynamic_load"]);

const pushMapList = (map, key, val) => {
    const arr = map.get(key);
    if (!arr) map.set(key, [val]);
    else arr.push(val);
};
const objKeys = (obj) => (obj && typeof obj === "object" ? Object.keys(obj) : []);

function readTextIfNotBinary(absPath, relPath, size, maxBytes) {
    if (BINARY_ASSET_EXT_RE.test(relPath) || size > maxBytes) return null;
    const buf = readFileSync(absPath);
    for (let i = 0, n = Math.min(buf.length, 512); i < n; i++) if (buf[i] === 0) return null;
    return buf.toString("utf8");
}

function getRepoCatalog(absRoot, opts, defaultMax = undefined) {
    return opts.repoCatalog ?? listRepoFiles(absRoot, {
        outDir: opts.outDir, walked: opts.walked, onlyDirs: opts.onlyDirs,
        ...(opts.maxNonCodeFiles !== undefined || defaultMax !== undefined ? { maxNonCodeFiles: opts.maxNonCodeFiles ?? defaultMax } : {}),
    });
}

/** Discover all non-code repository files under `repoRoot`. */
export function collectArtifactFiles(repoRoot, opts = {}) {
    if (!repoRoot || !existsSync(repoRoot)) return [];
    return getRepoCatalog(repoRoot, opts, MAX_NON_CODE_ARTIFACTS).nonCode.map(({ relPath, absPath, kind }) => ({ relPath, absPath, kind }));
}

/** Read all discovered non-code repository files, stat snapshots, digest, and catalog metadata. */
export function readArtifactFilesBundle(repoRoot, opts = {}) {
    if (!repoRoot || !existsSync(repoRoot)) {
        return {
            files: [], artifactSnapshots: {}, artifactsDigest: "empty",
            repoFileSet: new Set(), repoDirSet: new Set(), adapters: { aiHarness: false, roblox: false, active: [] },
        };
    }
    const catalog = getRepoCatalog(resolve(repoRoot), opts, MAX_NON_CODE_ARTIFACTS);
    const files = [];
    const artifactSnapshots = {};
    const hashItems = [];
    for (const item of catalog.nonCode) {
        try {
            const st = statSync(item.absPath);
            if (!st.isFile()) continue;
            const content = readTextIfNotBinary(item.absPath, item.relPath, st.size, MAX_ARTIFACT_BYTES);
            const hash = content !== null ? contentHash(content) : contentHash(`${item.relPath}:${st.size}:${st.mtimeMs}`);
            artifactSnapshots[item.relPath] = [st.size, st.mtimeMs, hash];
            hashItems.push(`${item.relPath}\0${item.kind}\0${hash}`);
            files.push({ relPath: item.relPath, absPath: item.absPath, kind: item.kind, content, size: st.size, mtimeMs: st.mtimeMs, hash });
        }
        catch { /* skip unreadable file */ }
    }
    return {
        files, artifactSnapshots,
        artifactsDigest: hashItems.length === 0 ? "empty" : contentHash(hashItems.join("\n")),
        repoFileSet: catalog.fileSet, repoDirSet: catalog.dirSet, adapters: catalog.adapters,
    };
}

function buildResolverState(absRoot, codeNodes, artifactFiles, catalogMeta) {
    const codeNodeById = new Map();
    const codeFilePaths = new Set();
    const symbolsByFile = new Map();
    const exportedByName = new Map();
    const allByName = new Map();
    const ownerMemberByKey = new Map();

    for (const n of codeNodes) {
        if (!n?.id) continue;
        codeNodeById.set(n.id, n);
        if (n.kind === "file") { if (n.path) codeFilePaths.add(n.path); continue; }
        if (!n.path || !n.name) continue;
        let fileSyms = symbolsByFile.get(n.path);
        if (!fileSyms) symbolsByFile.set(n.path, (fileSyms = new Map()));
        pushMapList(fileSyms, n.name, n);
        pushMapList(allByName, n.name, n);
        if (n.exported) pushMapList(exportedByName, n.name, n);
        if (n.owner) pushMapList(ownerMemberByKey, `${n.owner}.${n.name}`, n);
    }
    const uniqueEntries = (m) => new Map([...m].filter(([, list]) => list.length === 1).map(([k, list]) => [k, list[0]]));

    const artifactNodeById = new Map();
    for (const af of artifactFiles) {
        if (!codeNodeById.has(af.relPath))
            artifactNodeById.set(af.relPath, makeArtifactNode(af.relPath, af.kind, af.content, { size: af.size, hash: af.hash }));
    }

    const memoize = (fn) => {
        const cache = new Map();
        return (k) => {
            if (cache.has(k)) return cache.get(k);
            const v = fn(k);
            cache.set(k, v);
            return v;
        };
    };
    const diskStatKind = memoize((relPath) => {
        if (!relPath || relPath === ".." || relPath.startsWith("../") || relPath.startsWith("..\\") || isAbsolute(relPath)) return false;
        try {
            const st = statSync(join(absRoot, relPath));
            return st.isFile() ? "file" : st.isDirectory() ? "dir" : false;
        }
        catch { return false; }
    });
    const fileLineCount = memoize((relPath) => {
        const spanM = /L\d+-L(\d+)/.exec(codeNodeById.get(relPath)?.span ?? "");
        if (spanM) return Number(spanM[1]);
        try { return readFileSync(join(absRoot, relPath), "utf8").split(/\r?\n/).length; }
        catch { return null; }
    });

    const ensureAssetNode = (relPath) => {
        if (!relPath || codeNodeById.has(relPath) || artifactNodeById.has(relPath) || diskStatKind(relPath) !== "file") return;
        let content = null;
        let size = 0;
        try {
            const st = statSync(join(absRoot, relPath));
            size = st.size;
            content = readTextIfNotBinary(join(absRoot, relPath), relPath, st.size, 64_000);
        }
        catch { content = null; }
        artifactNodeById.set(relPath, makeArtifactNode(relPath, "asset", content, { size }));
    };

    const edgeMap = new Map();
    const recordEdge = (source, target, relation, confidence, siteLine, meta) => {
        if (!source || !target || source === target) return;
        const relRank = ARTIFACT_RELATION_PRECEDENCE[relation] ?? 0;
        const key = relRank > 0 ? `${source}\0${target}` : `${source}\0${relation}\0${target}`;
        const existing = edgeMap.get(key);
        const line = Number.isInteger(siteLine) && siteLine > 0 ? siteLine : null;
        if (!existing) {
            edgeMap.set(key, {
                source, target, relation, confidence, ...(line ? { sites: [line] } : {}),
                rawRef: meta.rawRef, refKind: meta.refKind, broken: Boolean(meta.broken), ...(meta.reason ? { reason: meta.reason } : {}),
            });
            return;
        }
        if (line) {
            if (!existing.sites) existing.sites = [line];
            else if (!existing.sites.includes(line)) { existing.sites.push(line); existing.sites.sort((a, b) => a - b); }
        }
        const existingRank = ARTIFACT_RELATION_PRECEDENCE[existing.relation] ?? 0;
        if (relRank > existingRank) {
            existing.relation = relation; existing.confidence = confidence;
            if (meta.rawRef) existing.rawRef = meta.rawRef;
            if (meta.refKind) existing.refKind = meta.refKind;
            existing.broken = Boolean(meta.broken);
            if (meta.reason) existing.reason = meta.reason; else delete existing.reason;
        }
        else if (relRank === existingRank && meta.broken) {
            existing.broken = true;
            if (meta.reason) existing.reason = meta.reason;
            if (meta.rawRef) existing.rawRef = meta.rawRef;
        }
    };

    const topLevelDirs = new Set();
    try {
        for (const ent of readdirSync(absRoot, { withFileTypes: true })) {
            if (ent.isDirectory() && !ent.isSymbolicLink() && ent.name !== "plexer" && !SKIP_DIRS.has(ent.name))
                topLevelDirs.add(ent.name);
        }
    }
    catch { /* unreadable root yields empty set */ }

    const adapters = catalogMeta.adapters ?? detectActiveAdapters(absRoot, catalogMeta.repoFileSet);
    return {
        absRoot, adapters, repoFileSet: catalogMeta.repoFileSet, repoDirSet: catalogMeta.repoDirSet,
        topLevelDirs, gitignore: createGitignoreMatcher(absRoot),
        docsSites: detectDocsSites(absRoot, adapters), selfRepoSlugs: detectSelfRepoSlugs(absRoot, adapters),
        codeNodeById, codeFilePaths, symbolsByFile,
        uniqueExportedSymbolByName: uniqueEntries(exportedByName),
        uniqueSymbolByName: uniqueEntries(allByName),
        uniqueOwnerMember: uniqueEntries(ownerMemberByKey),
        artifactNodeById, htmlDataMounts: new Map(), htmlIdMounts: new Map(),
        diskStatKind, fileLineCount, ensureAssetNode, edgeMap, recordEdge,
    };
}

function dispatchArtifactExtractor(state, af) {
    if (typeof af.content !== "string") return;
    const ext = extname(af.relPath).toLowerCase();
    if (af.kind === "doc") {
        if (ext === ".rst") extractRstLinks(state, af.relPath, af.content);
        else if (ext === ".adoc" || ext === ".asciidoc") extractAsciidocLinks(state, af.relPath, af.content);
        else if (ext === ".md" || ext === ".mdx" || /llms(?:-full)?\.txt$/i.test(af.relPath)) extractMarkdownLinks(state, af.relPath, af.content);
    }
    else if (af.kind === "web") {
        if (ext === ".html" || ext === ".htm") extractHtmlLinks(state, af.relPath, af.content);
        else if (ext === ".css" || ext === ".scss" || ext === ".sass" || ext === ".less") extractCssLinks(state, af.relPath, af.content);
    }
    else if (af.kind === "manifest" || af.kind === "config") extractManifestLinks(state, af.relPath, af.content, { kind: af.kind });
    else if (af.kind === "workflow") extractWorkflowLinks(state, af.relPath, af.content);
}

function finalizeArtifactResult(state, existingEdges) {
    if (Array.isArray(existingEdges)) {
        for (const e of existingEdges) {
            if ((e?.relation === "asset_link" || e?.relation === "manifest_link") && !e.broken && e.target)
                state.ensureAssetNode(e.target);
        }
    }
    return {
        nodes: [...state.artifactNodeById.values()].sort((a, b) => compareUtf16(a.id, b.id)),
        edges: [...state.edgeMap.values()].sort(
            (a, b) => compareUtf16(a.source, b.source) || compareUtf16(a.relation, b.relation) || compareUtf16(a.target, b.target),
        ),
    };
}

/** Extract and resolve all non-code file nodes and cross-artifact edges for `repoRoot`. */
export function extractAndResolveArtifactLinks(repoRoot, codeNodes, opts = {}) {
    if (!repoRoot || !existsSync(repoRoot)) return { nodes: [], edges: [] };
    const absRoot = resolve(repoRoot);
    let { repoFileSet = null, repoDirSet = null, adapters = null } = opts;
    const src = Array.isArray(opts.artifactFiles)
        ? (!repoFileSet || !repoDirSet || !adapters ? listRepoFiles(absRoot, { outDir: opts.outDir, walked: opts.walked }) : null)
        : readArtifactFilesBundle(absRoot, opts);
    const artifactFiles = Array.isArray(opts.artifactFiles) ? opts.artifactFiles : src.files;
    repoFileSet ??= src?.repoFileSet ?? src?.fileSet;
    repoDirSet ??= src?.repoDirSet ?? src?.dirSet;
    adapters ??= src?.adapters;

    const nodesArr = codeNodes ?? [];
    let matchedCode = null;
    if (artifactFiles.length === 0) {
        const hasExistingAsset = Array.isArray(opts.existingEdges)
            && opts.existingEdges.some((e) => (e?.relation === "asset_link" || e?.relation === "manifest_link") && !e.broken && e.target);
        matchedCode = [];
        const fileSizeByRel = opts.fileSizeByRel instanceof Map ? opts.fileSizeByRel : null;
        const onCodeFileRead = typeof opts.onCodeFileRead === "function" ? opts.onCodeFileRead : null;
        const seen = new Set();
        for (const n of nodesArr) {
            if (n?.kind !== "file" || !n.path || seen.has(n.path)) continue;
            seen.add(n.path);
            let content = null;
            if (fileSizeByRel) {
                const knownSize = fileSizeByRel.get(n.path);
                if (knownSize !== undefined && knownSize > 256_000) continue;
                try { content = readFileSync(join(absRoot, n.path), "utf8"); }
                catch { continue; }
            }
            else if ((content = readSmallText(join(absRoot, n.path), 256_000)) === null) continue;
            if (onCodeFileRead) onCodeFileRead(n.path, content);
            if (hasCodeArtifactFastIndicator(content)) matchedCode.push({ relPath: n.path, content });
        }
        if (matchedCode.length === 0 && !hasExistingAsset) return { nodes: [], edges: [] };
        matchedCode.sort((a, b) => compareUtf16(a.relPath, b.relPath));
    }

    const state = buildResolverState(absRoot, nodesArr, artifactFiles, { repoFileSet, repoDirSet, adapters });
    if (matchedCode) {
        for (const m of matchedCode) scanSingleSourceForArtifactLinks(state, m.relPath, m.content, { isWorkflowScript: false });
    }
    else {
        for (const af of artifactFiles) dispatchArtifactExtractor(state, af);
        extractCodeAndScriptArtifactLinks(state, artifactFiles);
    }
    return finalizeArtifactResult(state, opts.existingEdges);
}

/** Fast single-file artifact link extraction for dirty code files during incremental refresh. */
export function extractCodeFileArtifactEdgesOnly(repoRoot, codeNodes, targetRelPaths, opts = {}) {
    const rels = Array.isArray(targetRelPaths)
        ? targetRelPaths
        : (targetRelPaths && typeof targetRelPaths !== "string" && typeof targetRelPaths[Symbol.iterator] === "function" ? [...targetRelPaths] : []);
    if (!repoRoot || rels.length === 0) return [];
    const absRoot = resolve(repoRoot);
    const matched = [];
    for (const relPath of rels) {
        const content = readSmallText(join(absRoot, relPath), 512 * 1024);
        if (content !== null && hasCodeArtifactFastIndicator(content)) matched.push({ relPath, content });
    }
    if (matched.length === 0) return [];
    const state = buildResolverState(absRoot, codeNodes ?? [], [], {
        repoFileSet: opts.repoFileSet ?? new Set(), repoDirSet: opts.repoDirSet ?? new Set(), adapters: opts.adapters ?? null,
    });
    for (const m of matched) {
        scanSingleSourceForArtifactLinks(state, m.relPath, m.content, { isWorkflowScript: false });
        emitDomMountLinksForCodeFile(state, m.relPath, m.content);
    }
    return [...state.edgeMap.values()];
}

/** Inspect cross-artifact links from an existing graph or freshly extracted from `repoRoot`. */
export function inspectArtifactLinks(repoRoot, graphOrNodes = null, opts = {}) {
    const edges = (graphOrNodes && !Array.isArray(graphOrNodes) && Array.isArray(graphOrNodes.edges))
        ? graphOrNodes.edges.filter((e) => INSPECT_RELATION_SET.has(e?.relation))
        : extractAndResolveArtifactLinks(repoRoot, Array.isArray(graphOrNodes) ? graphOrNodes : (Array.isArray(graphOrNodes?.nodes) ? graphOrNodes.nodes : []), opts).edges;
    const relMap = (fn) => Object.fromEntries(INSPECT_RELATIONS.map((r) => [r, fn(r)]));
    const byRelation = relMap(() => []);
    const brokenByRelation = relMap(() => []);
    const broken = [];
    for (const e of edges) {
        if (!byRelation[e.relation]) continue;
        byRelation[e.relation].push(e);
        if (e.broken) { broken.push(e); brokenByRelation[e.relation].push(e); }
    }
    return {
        edges, byRelation, broken, brokenByRelation,
        summary: {
            total: edges.length, broken: broken.length,
            byRelation: relMap((r) => byRelation[r].length),
            brokenByRelation: relMap((r) => brokenByRelation[r].length),
        },
    };
}

function parseSingleManifestDeps(relPath, content) {
    const base = relPath.toLowerCase().slice(relPath.lastIndexOf("/") + 1);
    const make = (ecosystem, dependencies, devDependencies = [], peerDependencies = [], optionalDependencies = []) =>
        ({ file: relPath, ecosystem, dependencies, devDependencies, peerDependencies, optionalDependencies });

    if (base === "package.json") {
        const pkg = JSON.parse(content);
        return pkg && typeof pkg === "object"
            ? make("npm", objKeys(pkg.dependencies), objKeys(pkg.devDependencies), objKeys(pkg.peerDependencies), objKeys(pkg.optionalDependencies))
            : null;
    }
    if (base === "pyproject.toml" || base === "cargo.toml" || base === "wally.toml") {
        const doc = parseLightweightToml(content);
        if (base === "cargo.toml") return make("rust", objKeys(doc?.dependencies), objKeys(doc?.["dev-dependencies"]), [], objKeys(doc?.["build-dependencies"]));
        if (base === "wally.toml") return make("luau", [...objKeys(doc?.dependencies), ...objKeys(doc?.["server-dependencies"])], objKeys(doc?.["dev-dependencies"]));
        const projDeps = Array.isArray(doc?.project?.dependencies)
            ? doc.project.dependencies.map((r) => /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(String(r ?? ""))?.[1]).filter(Boolean)
            : [];
        const poetryDeps = objKeys(doc?.tool?.poetry?.dependencies).filter((k) => k.toLowerCase() !== "python");
        return make("python", [...new Set([...projDeps, ...poetryDeps])], objKeys(doc?.tool?.poetry?.["dev-dependencies"]));
    }
    if (base === "go.mod") {
        const deps = [];
        let inBlock = false;
        for (const rawLine of content.split(/\r?\n/)) {
            const isIndirect = /\/\/\s*indirect\b/.test(rawLine);
            const line = rawLine.replace(/\/\/.*$/, "").trim();
            if (!line) continue;
            if (/^require\s*\($/.test(line)) { inBlock = true; continue; }
            if (inBlock && line === ")") { inBlock = false; continue; }
            const m = (inBlock ? /^(\S+)\s+v\S+/ : /^require\s+(\S+)\s+v\S+/).exec(line);
            if (m && !isIndirect) deps.push(m[1]);
        }
        return make("go", deps);
    }
    return null;
}

/** Inspect declared package dependencies across `package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, and `wally.toml`. */
export function inspectManifestDependencies(repoRoot, opts = {}) {
    if (!repoRoot || !existsSync(repoRoot)) return { manifests: [], allDeclared: new Set() };
    const catalog = getRepoCatalog(resolve(repoRoot), opts);
    const manifests = [];
    const allDeclared = new Set();
    for (const item of [...(catalog.byCategory.manifest ?? []), ...(catalog.byCategory.config ?? [])]) {
        const content = readSmallText(item.absPath, MAX_ARTIFACT_BYTES);
        if (content === null) continue;
        try {
            const parsed = parseSingleManifestDeps(item.relPath, content);
            if (!parsed) continue;
            manifests.push(parsed);
            for (const d of [...parsed.dependencies, ...parsed.devDependencies, ...parsed.peerDependencies, ...parsed.optionalDependencies])
                allDeclared.add(d);
        }
        catch { /* skip malformed manifest */ }
    }
    return { manifests, allDeclared };
}

/** Inspect repository scripts (`scripts/*`, `bin/*`, `package.json` scripts) and identify unreferenced script files. */
export function inspectRepoScripts(repoRoot, graphOrNodes = null, opts = {}) {
    if (!repoRoot || !existsSync(repoRoot)) return { scriptFiles: [], packageScripts: [], orphanScripts: [] };
    const absRoot = resolve(repoRoot);
    const catalog = getRepoCatalog(absRoot, opts);
    const edges = (graphOrNodes && !Array.isArray(graphOrNodes) && Array.isArray(graphOrNodes.edges))
        ? graphOrNodes.edges
        : extractAndResolveArtifactLinks(absRoot, Array.isArray(graphOrNodes) ? graphOrNodes : [], { ...opts, repoCatalog: catalog }).edges;
    const refsByTarget = new Map();
    for (const e of edges) {
        if (e && !e.broken && SCRIPT_REF_RELATIONS.has(e.relation) && e.target)
            pushMapList(refsByTarget, e.target, { source: e.source, relation: e.relation });
    }
    const scriptFiles = [];
    const orphanScripts = [];
    for (const item of catalog.all) {
        if (!SCRIPT_PATH_RE.test(item.relPath)) continue;
        const referencedBy = refsByTarget.get(item.relPath) ?? [];
        scriptFiles.push({ path: item.relPath, referenced: referencedBy.length > 0, referencedBy });
        if (referencedBy.length === 0) orphanScripts.push(item.relPath);
    }
    const packageScripts = [];
    for (const item of catalog.byCategory.manifest ?? []) {
        const txt = item.relPath.toLowerCase().endsWith("package.json") ? readSmallText(item.absPath, MAX_ARTIFACT_BYTES) : null;
        if (!txt) continue;
        try {
            const pkg = JSON.parse(txt);
            for (const [name, command] of Object.entries(pkg?.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {}))
                if (typeof command === "string") packageScripts.push({ file: item.relPath, name, command });
        }
        catch { /* skip malformed package.json */ }
    }
    return { scriptFiles, packageScripts, orphanScripts };
}
