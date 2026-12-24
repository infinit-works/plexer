/**
 * Universal, portable cross-artifact link extractor and non-pruned file catalog.
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { isWithinRoot, SKIP_DIRS } from "../util/fs.js";
import { contentHash } from "../util/id.js";
import { parseJsonc } from "../util/jsonc.js";
import { detectActiveAdapters } from "./adapters.js";
import { buildConstantIndex, collectMountedRouterPrefixes } from "./contract-facts.js";
import {
    collectEventChannels,
    collectHttpRoutes,
    collectSqlSchemaTables,
    emitDomMountLinksForCodeFile,
    emitEventChannelLinks,
    emitHttpRouteLinks,
    emitSqlSchemaLinks,
    extractCodeAndScriptArtifactLinks,
    hasEventBusIndicator,
    hasHttpRouteIndicator,
    hasSqlSchemaIndicator,
    scanSingleSourceForArtifactLinks,
} from "./artifact-code-links.js";
import {
    extractAsciidocLinks,
    extractCssLinks,
    extractHtmlLinks,
    extractMarkdownLinks,
    extractRstLinks,
} from "./artifact-docs.js";
import { extractManifestLinks, parseLightweightToml } from "./artifact-manifests.js";
import { extractSchemaAndI18nArtifactLinks } from "./artifact-schemas.js";
import {
    compareUtf16,
    createGitignoreMatcher,
    detectDocsSites,
    detectSelfRepoSlugs,
    hasCodeArtifactFastIndicator,
    makeArtifactNode,
    MAX_ARTIFACT_BYTES,
    MAX_NON_CODE_ARTIFACTS,
    readSmallText,
    recordLink,
} from "./artifact-shared.js";
import { extractWorkflowLinks } from "./artifact-workflows.js";
import { listRepoFiles } from "./source-files.js";

export const ARTIFACT_RELATION_PRECEDENCE = Object.freeze({
    manifest_link: 4, workflow_link: 3, doc_link: 2, asset_link: 1,
});

const BINARY_ASSET_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|tiff?|woff2?|ttf|otf|eot|mp4|webm|mov|mp3|wav|ogg|flac|pdf|wasm|gresources|glb|fbx|zip|gz|tar|tgz|br|zst|exe|dll|so|dylib|o|a|class|jar|pyc|sqlite|db)$/i;
const INSPECT_RELATIONS = ["manifest_link", "workflow_link", "doc_link", "asset_link", "mount_link", "schema_link"];
const INSPECT_RELATION_SET = new Set(INSPECT_RELATIONS);
const SCRIPT_PATH_RE = /(?:^|\/)(?:scripts|bin)\/[^/]+$/i;
const SCRIPT_REF_RELATIONS = new Set([...INSPECT_RELATIONS, "imports", "dynamic_load"]);

const pushMapList = (map, key, val) => {
    const arr = map.get(key);
    if (!arr) map.set(key, [val]);
    else arr.push(val);
};
const objKeys = (obj) => (obj && typeof obj === "object" ? Object.keys(obj) : []);

const isFsErr = (err) => Boolean(err && typeof err === "object" && "code" in err);

function readTextIfNotBinary(absPath, relPath, size, maxBytes) {
    if (BINARY_ASSET_EXT_RE.test(relPath) || size > maxBytes) return null;
    const sampleLen = Math.min(size, 512);
    if (sampleLen > 0) {
        const fd = openSync(absPath, "r");
        try {
            const sample = Buffer.allocUnsafe(sampleLen);
            const n = readSync(fd, sample, 0, sampleLen, 0);
            for (let i = 0; i < n; i++) if (sample[i] === 0) return null;
        } finally {
            closeSync(fd);
        }
    }
    return readFileSync(absPath, "utf8");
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
        catch (err) { if (!isFsErr(err)) throw err; }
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
            const absTarget = join(absRoot, relPath);
            if (!isWithinRoot(absTarget, absRoot, { allowEqual: false })) return false;
            const st = statSync(absTarget);
            return st.isFile() ? "file" : st.isDirectory() ? "dir" : false;
        }
        catch (err) { if (isFsErr(err)) return false; throw err; }
    });
    const fileLineCount = memoize((relPath) => {
        const spanM = /L\d+-L(\d+)/.exec(codeNodeById.get(relPath)?.span ?? "");
        if (spanM) return Number(spanM[1]);
        try {
            const absTarget = join(absRoot, relPath);
            if (!isWithinRoot(absTarget, absRoot, { allowEqual: false })) return null;
            const st = statSync(absTarget);
            if (!st.isFile() || st.size > MAX_ARTIFACT_BYTES) return null;
            const txt = readTextIfNotBinary(absTarget, relPath, st.size, MAX_ARTIFACT_BYTES);
            return txt !== null ? txt.split(/\r?\n/).length : null;
        }
        catch (err) { if (isFsErr(err)) return null; throw err; }
    });

    const ensureAssetNode = (relPath) => {
        if (!relPath || codeNodeById.has(relPath) || artifactNodeById.has(relPath) || diskStatKind(relPath) !== "file") return;
        let content = null;
        let size = 0;
        try {
            const absTarget = join(absRoot, relPath);
            if (!isWithinRoot(absTarget, absRoot, { allowEqual: false })) return;
            const st = statSync(absTarget);
            size = st.size;
            content = readTextIfNotBinary(absTarget, relPath, st.size, 64_000);
        }
        catch (err) { if (!isFsErr(err)) throw err; content = null; }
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

    const outDirBase = catalogMeta.outDir ? basename(resolve(catalogMeta.outDir)) : "plexer";
    const topLevelDirs = new Set();
    try {
        for (const ent of readdirSync(absRoot, { withFileTypes: true })) {
            if (ent.isDirectory() && !ent.isSymbolicLink() && ent.name !== outDirBase && ent.name !== "plexer" && !SKIP_DIRS.has(ent.name))
                topLevelDirs.add(ent.name);
        }
    }
    catch (err) { if (!isFsErr(err)) throw err; }

    const adapters = catalogMeta.adapters ?? detectActiveAdapters(absRoot, catalogMeta.repoFileSet);
    return {
        absRoot, outDirBasePrefix: `${outDirBase}/`, adapters, repoFileSet: catalogMeta.repoFileSet, repoDirSet: catalogMeta.repoDirSet,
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

function emitCliBinConsumerLinks(state, artifactFiles) {
    const bins = state.cliBinTargets;
    if (!bins || bins.size === 0 || !Array.isArray(artifactFiles)) return;
    const matchers = [...bins.keys()]
        .filter((name) => name.length >= 4)
        .sort(compareUtf16)
        .map((binName) => {
            const escaped = binName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            return { binName, info: bins.get(binName), binRe: new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`) };
        });
    if (matchers.length === 0) return;
    for (const af of artifactFiles) {
        if (typeof af.content !== "string" || (af.kind !== "manifest" && af.kind !== "config" && af.kind !== "workflow")) continue;
        const hits = matchers.filter((m) => m.info && af.relPath !== m.info.manifestRel && af.content.includes(m.binName));
        if (hits.length === 0) continue;
        const lines = af.content.split(/\r?\n/);
        const edgeRel = af.kind === "workflow" ? "workflow_link" : "manifest_link";
        for (const { binName, info, binRe } of hits) {
            let siteLine = 0;
            let inCmdBlockUntil = -1;
            for (let i = 0; i < lines.length; i++) {
                const l = lines[i];
                const trimmed = l.trim();
                if (!trimmed || trimmed.startsWith("#")) continue;
                const noComment = l.replace(/\s+#.*$/, "");
                if (/\b(?:CMD|ENTRYPOINT|command|entrypoint|args|run)\b/i.test(noComment)) {
                    if (binRe.test(noComment)) { siteLine = i + 1; break; }
                    if (/:\s*$/.test(noComment.trim())) inCmdBlockUntil = i + 6;
                } else if (i <= inCmdBlockUntil) {
                    if (/^\s*-\s+/.test(noComment) && binRe.test(noComment)) { siteLine = i + 1; break; }
                    if (trimmed && !trimmed.startsWith("- ")) inCmdBlockUntil = -1;
                }
            }
            if (!siteLine) continue;
            recordLink(state, af.relPath, info.target, edgeRel, "extracted", siteLine, binName, "cli_bin_exec");
        }
    }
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
    const onCodeFileRead = typeof opts.onCodeFileRead === "function" ? opts.onCodeFileRead : null;
    let matchedCode = null;
    if (artifactFiles.length === 0) {
        const hasExistingAsset = Array.isArray(opts.existingEdges)
            && opts.existingEdges.some((e) => (e?.relation === "asset_link" || e?.relation === "manifest_link") && !e.broken && e.target);
        matchedCode = [];
        const fileSizeByRel = opts.fileSizeByRel instanceof Map ? opts.fileSizeByRel : null;
        const seen = new Set();
        for (const n of nodesArr) {
            if (n?.kind !== "file" || !n.path || seen.has(n.path)) continue;
            seen.add(n.path);
            let content = null;
            if (fileSizeByRel) {
                const knownSize = fileSizeByRel.get(n.path);
                if (knownSize !== undefined && knownSize > MAX_ARTIFACT_BYTES) continue;
                try {
                    const absPath = join(absRoot, n.path);
                    if (!isWithinRoot(absPath, absRoot, { allowEqual: false })) continue;
                    content = readFileSync(absPath, "utf8");
                }
                catch (err) { if (isFsErr(err)) continue; throw err; }
            }
            else if ((content = readSmallText(join(absRoot, n.path), MAX_ARTIFACT_BYTES)) === null) continue;
            if (onCodeFileRead) onCodeFileRead(n.path, content);
            if (hasCodeArtifactFastIndicator(content) || hasHttpRouteIndicator(content) || hasEventBusIndicator(content) || hasSqlSchemaIndicator(content) || /\.(?:graphql|gql|proto)$/i.test(n.path)) matchedCode.push({ relPath: n.path, content });
        }
        if (matchedCode.length === 0 && !hasExistingAsset) return { nodes: [], edges: [] };
        matchedCode.sort((a, b) => compareUtf16(a.relPath, b.relPath));
    }

    const state = buildResolverState(absRoot, nodesArr, artifactFiles, { repoFileSet, repoDirSet, adapters, outDir: opts.outDir });
    if (matchedCode) {
        const routeDefs = new Map(), routeDefsByMethod = new Map(), routeDefsAny = new Map(), routeCalls = new Map();
        const eventEmitters = new Map(), eventListeners = new Map();
        const sqlDefs = new Map(), sqlDefLines = new Map(), sqlRefs = new Map();
        const envOwners = new Map(), cliFlags = new Map(), i18nCalls = new Map(), jsonSchemaRefs = new Map();
        const schemaSourceTexts = [];
        const codeFiles = matchedCode.filter((m) => !/\.(?:graphql|gql|proto)$/i.test(m.relPath));
        const constIdx = buildConstantIndex(codeFiles);
        const mountedPrefixes = collectMountedRouterPrefixes(codeFiles, constIdx);
        for (const m of matchedCode) {
            if (/\.(?:graphql|gql|proto)$/i.test(m.relPath)) {
                schemaSourceTexts.push(m);
                continue;
            }
            const consts = constIdx.constsByFile.get(m.relPath) ?? null;
            scanSingleSourceForArtifactLinks(state, m.relPath, m.content, { isWorkflowScript: false });
            collectHttpRoutes(routeDefs, routeCalls, m.relPath, m.content, { consts, mountedPrefixes, routeDefsByMethod, routeDefsAny });
            collectEventChannels(eventEmitters, eventListeners, m.relPath, m.content, { consts });
            collectSqlSchemaTables(sqlDefs, sqlRefs, m.relPath, m.content, sqlDefLines);
        }
        state.codeContracts = { envOwners, routeDefs, routeDefsByMethod, routeDefsAny, sqlDefs, cliFlags, i18nCalls, jsonSchemaRefs, schemaSourceTexts };
        if (routeDefs.size > 0 && routeCalls.size > 0) emitHttpRouteLinks(state, routeDefs, routeCalls, routeDefsByMethod, routeDefsAny);
        if (eventEmitters.size > 0 && eventListeners.size > 0) emitEventChannelLinks(state, eventEmitters, eventListeners);
        if (sqlDefs.size > 0 && sqlRefs.size > 0) emitSqlSchemaLinks(state, sqlDefs, sqlRefs, sqlDefLines);
        if (schemaSourceTexts.length > 0) extractSchemaAndI18nArtifactLinks(state, []);
    }
    else {
        for (const af of artifactFiles) if (af.kind === "web") dispatchArtifactExtractor(state, af);
        extractCodeAndScriptArtifactLinks(state, artifactFiles, onCodeFileRead);
        for (const af of artifactFiles) if (af.kind !== "web") dispatchArtifactExtractor(state, af);
        emitCliBinConsumerLinks(state, artifactFiles);
        extractSchemaAndI18nArtifactLinks(state, artifactFiles);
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
        const content = readSmallText(join(absRoot, relPath), MAX_ARTIFACT_BYTES);
        if (content !== null && hasCodeArtifactFastIndicator(content)) {
            matched.push({ relPath, content });
        }
    }
    if (matched.length === 0) return [];
    const state = buildResolverState(absRoot, codeNodes ?? [], [], {
        repoFileSet: opts.repoFileSet ?? new Set(), repoDirSet: opts.repoDirSet ?? new Set(), adapters: opts.adapters ?? null, outDir: opts.outDir,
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
    const make = (ecosystem, dependencies, devDependencies = [], peerDependencies = [], optionalDependencies = [], buildDependencies = []) =>
        ({ file: relPath, ecosystem, dependencies, devDependencies, peerDependencies, optionalDependencies, buildDependencies });

    if (base === "package.json") {
        const pkg = parseJsonc(content);
        return pkg && typeof pkg === "object"
            ? make("npm", objKeys(pkg.dependencies), objKeys(pkg.devDependencies), objKeys(pkg.peerDependencies), objKeys(pkg.optionalDependencies))
            : null;
    }
    if (base === "pyproject.toml" || base === "cargo.toml" || base === "wally.toml") {
        const doc = parseLightweightToml(content);
        if (base === "cargo.toml") {
            return make(
                "rust",
                [...new Set([...objKeys(doc?.dependencies), ...objKeys(doc?.workspace?.dependencies)])],
                objKeys(doc?.["dev-dependencies"]),
                [],
                [],
                objKeys(doc?.["build-dependencies"]),
            );
        }
        if (base === "wally.toml") return make("luau", [...objKeys(doc?.dependencies), ...objKeys(doc?.["server-dependencies"])], objKeys(doc?.["dev-dependencies"]));
        const parsePyList = (arr) => (Array.isArray(arr)
            ? arr.filter((r) => typeof r === "string").map((r) => /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(r)?.[1]).filter(Boolean)
            : []);
        const projDeps = parsePyList(doc?.project?.dependencies);
        const groupDeps = [];
        for (const arr of Object.values(doc?.["dependency-groups"] ?? {})) groupDeps.push(...parsePyList(arr));
        const poetryDeps = objKeys(doc?.tool?.poetry?.dependencies).filter((k) => k.toLowerCase() !== "python");
        return make("python", [...new Set([...projDeps, ...poetryDeps])], [...new Set([...objKeys(doc?.tool?.poetry?.["dev-dependencies"]), ...groupDeps])]);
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
            for (const d of [...parsed.dependencies, ...parsed.devDependencies, ...parsed.peerDependencies, ...parsed.optionalDependencies, ...(parsed.buildDependencies ?? [])])
                allDeclared.add(d);
        }
        catch (err) { if (!(err instanceof SyntaxError)) throw err; }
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
        catch (err) { if (!(err instanceof SyntaxError)) throw err; }
    }
    return { scriptFiles, packageScripts, orphanScripts };
}
