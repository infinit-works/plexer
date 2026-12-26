/**
 * `buildGraph` — build SQLite graph index, search index, and optional wiring.json / cards.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import { walkDir } from "../util/fs.js";
import { assertCacheTarget } from "../util/cache-target.js";
import { CACHE_DIR, contextDirFor, ensureGitignored, ensureSearchable, wiringPath } from "../context/node-file.js";
import { peekGraphCache, registerExternalNodesLookup, registerGraphCacheClearer, registerGraphLoadedHook } from "../context/graph-store.js";
import { contentHash } from "../util/id.js";
import { isDependencyPath, pathUnderPrefix, relPosix } from "../util/paths.js";
import { acquireLockIn, patchStats, readJson, releaseLockIn, resolveGitExcludePath } from "../util/state.js";
import { readWalkConfig } from "./walk-config.js";
import {
    emptyExtractCache, extractSourceFilesIncremental, extractorStamp, loadExtractCacheFiles,
    syncExtractStatsRevision, writeExtractCache, writeExtractCacheIncremental,
} from "./extract-cache.js";
import {
    collectResolverConfigPaths, isResolverConfigFilename, readFingerprint,
    snapshotDirMtimes, writeFingerprint,
} from "./fingerprint.js";
export { collectResolverConfigPaths, isResolverConfigFilename };
import { resolveGitDirs, seedGraph } from "./seed.js";
import { filterByOnlyDirs, listSourceStats } from "./source-files.js";
import { resolveEdges } from "./resolve.js";
import { isTsOrJsConfigName, readPackageConfigs, readTsConfigs } from "./resolve/configs.js";
import { compareUtf16, edgeOrder, writeGraphStreaming } from "../storage/wiring-io.js";
import { extractAndResolveArtifactLinks, readArtifactFilesBundle } from "./artifact-links.js";
import { buildSearchIndex } from "../ask/build-index.js";
import { collectMarkdownDocFiles } from "../ask/docs-md.js";
import { hasGitRepo, syncGitHistoryIndex } from "../storage/git-history.js";
import { isArtifactNode } from "../context/symbol-query.js";
import { scopeOf } from "../context/scopes.js";
import { discoverScopes } from "./scope-discovery.js";
import {
    checkpointSqliteStore, cleanupLegacyCacheFiles, computeNormalizedShingles,
    createAstShinglesBatchWriter, deleteAstShinglesOfFiles, getSqliteMeta,
    openSqliteStore, queryCodeAssetEdgesFromSqlite,
    readGraphCountsFromSqlite, readGraphEdgesFromSqlite, readGraphMetaFromSqlite, readGraphNodesFromSqlite,
    replaceArtifactsInSqlite, setSqliteMeta, setSqliteMetaMany, sqliteHasGraph, withSqliteTransaction, writeGraphToSqlite,
} from "../storage/sqlite-store.js";
import { prepareWorktreeDeltaIndex } from "../storage/worktree.js";

const RESOLVER_SCHEMA_VERSION = "v2-untyped-member";
const MIN_SCOPE_NODES = 5;

const SHINGLE_SYMBOL_KINDS = new Set(["function", "method", "class", "struct", "interface", "trait", "impl", "module"]);
const MIN_SHINGLE_TOKENS = 28;

const CMAKE_INC_KEYWORDS = new Set(["PUBLIC", "PRIVATE", "INTERFACE", "SYSTEM", "BEFORE", "AFTER"]);

function applyMinSubstanceGuard(scopes, nodes) {
    if (scopes.length <= 1) return scopes;
    const counts = new Map(scopes.map((s) => [s.prefix, 0]));
    for (const n of nodes) {
        if (n.kind === "file" || isArtifactNode(n)) continue;
        const pfx = scopeOf(n.path, scopes).prefix;
        counts.set(pfx, (counts.get(pfx) ?? 0) + 1);
    }
    const kept = scopes.filter((s) => s.prefix === "" || (counts.get(s.prefix) ?? 0) >= MIN_SCOPE_NODES);
    if (kept.length === 0) return [{ prefix: "", label: "", markers: [] }];
    return kept.length === 1 && kept[0].prefix === "" ? [{ prefix: "", label: "", markers: kept[0].markers }] : kept;
}

// ── Manifest / Resolver Config Readers ───────────────────────────────────────

const MAX_MD_DOC_BYTES = 1_000_000;
const MAX_SHINGLE_SCRATCH_LINES = 16_777_216;
const SHINGLE_RESET_THRESHOLD = 65_536;

function stripGoComment(rawLine) {
    let quote = null;
    for (let i = 0; i < rawLine.length; i++) {
        const ch = rawLine[i];
        if (quote) {
            if (ch === "\\" && quote === '"') i++;
            else if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "`") { quote = ch; continue; }
        if (ch === "/" && rawLine[i + 1] === "/" && (i === 0 || rawLine[i - 1] !== ":")) return rawLine.slice(0, i);
    }
    return rawLine;
}

function parseGoDirective(text, keyword, onItem) {
    const openRe = new RegExp(`^${keyword}\\s*\\($`), lineRe = new RegExp(`^${keyword}\\s+`);
    let inBlock = false;
    for (const rawLine of text.split(/\r?\n/)) {
        const line = stripGoComment(rawLine).trim();
        if (!line) continue;
        if (openRe.test(line)) { inBlock = true; continue; }
        if (inBlock && line === ")") { inBlock = false; continue; }
        if (inBlock || lineRe.test(line)) onItem(inBlock ? line : line.replace(lineRe, ""));
    }
}

function parseGoReplaces(text) {
    const replaces = [];
    parseGoDirective(text, "replace", (body) => {
        const m = body.match(/^(\S+)(?:\s+\S+)?\s*=>\s*(\S+)/);
        if (m && (m[2].startsWith(".") || m[2].startsWith("/"))) replaces.push({ old: m[1], local: m[2] });
    });
    return replaces;
}

function readGoModules(root, repoFiles) {
    const mods = [], workReplaces = [], goModPaths = new Set();
    for (const f of repoFiles) {
        const b = basename(f);
        if (b === "go.mod") { goModPaths.add(resolve(f)); continue; }
        if (b !== "go.work") continue;
        try {
            const raw = readFileSync(f, "utf8");
            workReplaces.push(...parseGoReplaces(raw));
            parseGoDirective(raw, "use", (item) => {
                const u = item.replace(/^["']|["']$/g, "").trim();
                const cand = u && resolve(dirname(f), u, "go.mod");
                if (cand && existsSync(cand)) goModPaths.add(cand);
            });
        } catch { /* skip unreadable go.work */ }
    }
    for (const f of goModPaths) {
        try {
            const raw = readFileSync(f, "utf8");
            let modPath = null;
            parseGoDirective(raw, "module", (item) => {
                if (!modPath) modPath = item.trim().replace(/^["`]|["`]$/g, "") || null;
            });
            if (!modPath) continue;
            const replaces = [...parseGoReplaces(raw), ...workReplaces];
            mods.push({ module: modPath, dir: relPosix(root, dirname(f)) || ".", ...(replaces.length ? { replaces } : {}) });
        } catch { /* skip unreadable go.mod */ }
    }
    return mods;
}

const joinRelDir = (dirPrefix, raw) => {
    const clean = raw.replace(/^\.\//, "");
    const norm = dirPrefix ? posix.normalize(`${dirPrefix}/${clean}`) : posix.normalize(clean);
    return norm && norm !== ".." && !norm.startsWith("../") && !norm.startsWith("..\\") && !norm.startsWith("/") ? norm : null;
};

function parseCargoManifest(raw, dirPrefix, out) {
    const cleanRaw = raw.replace(/#.*$/gm, "");
    const pkgSec = /(?:^|\n)\[package\][ \t]*(?:\r?\n)([\s\S]*?)(?=\n\[|$)/.exec(cleanRaw)?.[1] ?? "";
    let libName = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(pkgSec)?.[1]?.replace(/-/g, "_") ?? null;
    let libDir = dirPrefix ? `${dirPrefix}/src` : "src";
    let libFile = null;
    const addRoot = (customPath) => {
        const full = joinRelDir(dirPrefix, customPath);
        if (!full) return null;
        const d = posix.dirname(full);
        const rootDir = d === "." ? "" : d;
        out.cargoCrateRoots.push(rootDir);
        out.cargoCrateRootFiles.add(full);
        return { full, rootDir };
    };
    const libSec = /(?:^|\n)\[lib\][ \t]*(?:\r?\n)([\s\S]*?)(?=\n\[|$)/.exec(cleanRaw)?.[1];
    if (libSec) {
        const cn = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(libSec)?.[1];
        if (cn) libName = cn.replace(/-/g, "_");
        const cp = /^\s*path\s*=\s*["']([^"']+)["']/m.exec(libSec)?.[1];
        const r = cp ? addRoot(cp) : null;
        if (r) { libFile = r.full; libDir = r.rootDir; }
    }
    if (libName) out.cargoCrates.set(libName, libFile ? { dir: libDir, libFile } : libDir);
    for (const secM of cleanRaw.matchAll(/(?:^|\n)\[\[(?:bin|example|test|bench)\]\][ \t]*(?:\r?\n)([\s\S]*?)(?=\n\[|$)/g)) {
        const cp = /^\s*path\s*=\s*["']([^"']+)["']/m.exec(secM[1])?.[1];
        if (cp) addRoot(cp);
    }
}

function parsePyprojectManifest(raw, dirPrefix, out) {
    const cleanRaw = raw.replace(/#.*$/gm, "");
    const pushSub = (sub) => {
        const norm = joinRelDir(dirPrefix, sub.trim());
        if (norm) out.pythonRoots.push(norm);
    };
    for (const key of ["pythonpath", "where"]) {
        const m = new RegExp(`^\\s*${key}\\s*=\\s*\\[([^\\]]*)\\]`, "m").exec(cleanRaw);
        if (m) for (const s of m[1].matchAll(/["']([^"']+)["']/g)) pushSub(s[1]);
    }
    for (const sec of cleanRaw.matchAll(/(?:^|\n)\[tool\.poetry[^\]]*\][\s\S]*?(?=\n\[|$)/g)) {
        for (const fm of sec[0].matchAll(/\bfrom\s*=\s*["']([^"']+)["']/g)) pushSub(fm[1]);
    }
    for (const secRe of [/\[tool\.uv\.sources\]([\s\S]*?)(?=\n\[|$)/g, /\[tool\.poetry(?:\.group\.[^.\]]+)?\.dependencies\]([\s\S]*?)(?=\n\[|$)/g]) {
        for (const sec of cleanRaw.matchAll(secRe)) {
            for (const pm of sec[1].matchAll(/\bpath\s*=\s*["']([^"']+)["']/g)) {
                const cleaned = pm[1].trim().replace(/^\.\//, "").replace(/\/+$/, "");
                const joined = cleaned && joinRelDir(dirPrefix, cleaned);
                if (joined) out.pythonRoots.push(joined, `${joined}/src`);
            }
        }
    }
}

function parseCMakeManifest(raw, dirPrefix, out) {
    for (const m of raw.matchAll(/\b(include_directories|target_include_directories)\s*\(([^)]*)\)/gi)) {
        const tokens = m[2].replace(/#.*$/gm, "").trim().split(/\s+/).map((t) => t.replace(/^["']|["']$/g, "")).filter(Boolean);
        for (let i = m[1].toLowerCase() === "target_include_directories" ? 1 : 0; i < tokens.length; i++) {
            if (CMAKE_INC_KEYWORDS.has(tokens[i].toUpperCase())) continue;
            const tok = tokens[i].replace(/^\$\{(?:CMAKE_CURRENT_SOURCE_DIR|PROJECT_SOURCE_DIR)\}\/?/i, "");
            if (!tok || tok.includes("$") || tok.includes("<") || tok.startsWith("-")) continue;
            const norm = joinRelDir(dirPrefix, tok);
            if (norm) out.cIncludeDirs.push(norm === "." ? "" : norm);
        }
    }
}

const ECOSYSTEM_MANIFEST_PARSERS = {
    "Cargo.toml": parseCargoManifest,
    "composer.json": (raw, dirPrefix, out) => {
        const parsed = JSON.parse(raw);
        for (const sec of [parsed?.autoload?.["psr-4"], parsed?.["autoload-dev"]?.["psr-4"]]) {
            if (!sec || typeof sec !== "object") continue;
            for (const [ns, relDir] of Object.entries(sec)) {
                const first = Array.isArray(relDir) ? relDir[0] : relDir;
                if (typeof first === "string") {
                    const norm = joinRelDir(dirPrefix, first);
                    if (norm) out.composerPsr4.push({ prefix: ns, dir: norm });
                }
            }
        }
    },
    "pyproject.toml": parsePyprojectManifest,
    "Package.swift": (raw, dirPrefix, out) => {
        // The path comes after the dependencies, which have parentheses of their own.
        const target = /\.(executableT|testT|t)arget\s*\(\s*name\s*:\s*"([^"]+)"((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/g;
        for (const [, kind, name, rest] of raw.matchAll(target)) {
            const path = /path\s*:\s*"([^"]+)"/.exec(rest.replace(/\((?:[^()]|\([^()]*\))*\)/g, ""))?.[1] ?? `${kind === "testT" ? "Tests" : "Sources"}/${name}`;
            const norm = joinRelDir(dirPrefix, path);
            if (norm) out.swiftTargets.set(name, norm);
        }
    },
    "pubspec.yaml": (raw, dirPrefix, out) => {
        const m = /^\s*name\s*:\s*([A-Za-z0-9_]+)\s*$/m.exec(raw);
        if (m) out.dartPackages.set(m[1], dirPrefix || ".");
    },
    DESCRIPTION: (raw, dirPrefix, out) => {
        const name = /^Package:\s*([\w.]+)/m.exec(raw)?.[1];
        if (name) out.packageDirs.set(name, posix.join(dirPrefix, "R/"));
    },
    "remappings.txt": (raw, dirPrefix, out) => {
        for (const line of raw.split(/\r?\n/)) {
            const eq = line.indexOf("=");
            const prefix = eq > 0 ? line.slice(0, eq).trim() : "";
            const target = eq > 0 ? line.slice(eq + 1).trim() : "";
            const norm = target ? joinRelDir(dirPrefix, target) : null;
            if (prefix && norm) out.foundryRemappings.push({ prefix, target: norm });
        }
    },
    "foundry.toml": (raw, dirPrefix, out) => {
        const m = /^\s*remappings\s*=\s*\[([^\]]*)\]/m.exec(raw);
        if (!m) return;
        for (const s of m[1].matchAll(/["']([^"'=]+)=([^"']+)["']/g)) {
            const norm = joinRelDir(dirPrefix, s[2].trim());
            if (norm) out.foundryRemappings.push({ prefix: s[1].trim(), target: norm });
        }
    },
    "CMakeLists.txt": parseCMakeManifest,
};

const emptyEcoManifests = () => ({
    cargoCrates: new Map(), cargoCrateRoots: [], cargoCrateRootFiles: new Set(),
    composerPsr4: [], pythonRoots: [], swiftTargets: new Map(),
    dartPackages: new Map(), packageDirs: new Map(), foundryRemappings: [], cIncludeDirs: [],
});

function readEcosystemManifests(root, repoFiles) {
    const out = emptyEcoManifests();
    for (const f of repoFiles) {
        const parser = ECOSYSTEM_MANIFEST_PARSERS[basename(f)];
        if (!parser) continue;
        const dirRel = relPosix(root, dirname(f));
        try { parser(readFileSync(f, "utf8"), dirRel === "." ? "" : dirRel, out); } catch { /* skip */ }
    }
    out.composerPsr4.sort((a, b) => b.prefix.length - a.prefix.length);
    out.pythonRoots = [...new Set(out.pythonRoots)];
    out.cargoCrateRoots = [...new Set(out.cargoCrateRoots)];
    out.cIncludeDirs = [...new Set(out.cIncludeDirs)];
    return out;
}

function readResolverConfigBundle(root, repoFiles, scopes, outDir = null, priorBundle = null) {
    const absRoot = resolve(root);
    const configFiles = collectResolverConfigPaths(absRoot, repoFiles, scopes, outDir);
    const configContents = new Map(priorBundle?.configContents ?? []);
    const configSnapshots = { ...(priorBundle?.configSnapshots ?? {}) };
    const excludeRaw = resolveGitExcludePath(absRoot);
    const excludeAbs = excludeRaw ? resolve(excludeRaw) : null;
    const seen = new Set(), hashParts = [];
    for (const f of configFiles) {
        const abs = resolve(f);
        const rel = excludeAbs && abs === excludeAbs ? ".git/info/exclude" : relPosix(absRoot, abs);
        if (!rel || seen.has(rel)) continue;
        try {
            let raw = configContents.get(abs), snap = configSnapshots[rel];
            if (raw === undefined || !snap) {
                const st = statSync(abs);
                if (!st.isFile()) continue;
                raw = readFileSync(abs, "utf8");
                snap = [st.size, st.mtimeMs, contentHash(raw)];
                configContents.set(abs, raw);
                if (rel === ".git/info/exclude" || !(rel === ".." || rel.startsWith("../") || rel.startsWith("..\\"))) configSnapshots[rel] = snap;
            }
            hashParts.push(`${rel}:${snap[2]}`);
            seen.add(rel);
        } catch { /* ignore absent/unreadable config */ }
    }
    hashParts.sort(compareUtf16);
    return { configFiles, configContents, configSnapshots, hashParts };
}

function readMarkdownDocsBundle(root, includeDocs, opts = {}) {
    const docSnapshots = {}, markdownDocs = [], hashItems = [];
    for (const { relPath, absPath } of collectMarkdownDocFiles(resolve(root), opts)) {
        try {
            const st = statSync(absPath);
            if (!st.isFile()) continue;
            const oversized = st.size > MAX_MD_DOC_BYTES;
            const raw = oversized ? null : readFileSync(absPath, "utf8");
            const hash = oversized ? contentHash(`${relPath}:${st.size}:${st.mtimeMs}`) : contentHash(raw);
            docSnapshots[relPath] = [st.size, st.mtimeMs, hash];
            if (includeDocs !== false) {
                hashItems.push([relPath, hash]);
                if (!oversized) markdownDocs.push({ relPath, content: raw });
            }
        } catch { /* ignore unreadable doc */ }
    }
    const docsDigest = includeDocs === false ? "disabled"
        : hashItems.length === 0 ? "empty"
            : contentHash(hashItems.map(([rel, h]) => `${rel}\0${h}`).join("\n"));
    return { docsDigest, docSnapshots, markdownDocs };
}

function readAllManifestInputs(root, repoFiles) {
    const goFiles = [], tsFiles = [], pkgFiles = [], ecoFiles = [];
    for (let i = 0; i < repoFiles.length; i++) {
        const f = repoFiles[i], b = basename(f);
        if (b === "go.work" || b === "go.mod") goFiles.push(f);
        else if (isTsOrJsConfigName(b)) tsFiles.push(f);
        else if (b === "package.json") pkgFiles.push(f);
        else if (Object.hasOwn(ECOSYSTEM_MANIFEST_PARSERS, b)) ecoFiles.push(f);
    }
    return {
        goModules: goFiles.length ? readGoModules(root, goFiles) : [],
        tsConfigs: readTsConfigs(root, tsFiles),
        packageConfigs: pkgFiles.length ? readPackageConfigs(root, pkgFiles) : [],
        ecoManifests: ecoFiles.length ? readEcosystemManifests(root, ecoFiles) : emptyEcoManifests(),
    };
}

export function resolverConfigHash(root, repoFiles, scopes, goModules, opts = {}) {
    const bundle = opts.bundle ?? readResolverConfigBundle(root, repoFiles, scopes, opts.outDir);
    return contentHash(JSON.stringify({ schema: RESOLVER_SCHEMA_VERSION, scopes, goModules, configFiles: bundle.hashParts }));
}

export function computeRepoConfigHash(dir, nodes, opts = {}) {
    const root = resolve(dir);
    const outDir = contextDirFor(root, opts.contextDir);
    let walked = opts.walked;
    if (!Array.isArray(walked)) {
        const cfg = readWalkConfig(root, opts.contextDir);
        walked = walkDir(root, cfg.includeDirs, { followSubmodules: cfg.followSubmodules, followNestedRepos: cfg.followNestedRepos });
    }
    const onlyDirs = opts.onlyDirs?.size > 0 ? opts.onlyDirs : undefined;
    const scopes = applyMinSubstanceGuard(discoverScopes(root, filterByOnlyDirs(walked, root, onlyDirs), opts.contextDir), nodes);
    return resolverConfigHash(root, walked, scopes, readGoModules(root, walked), { outDir });
}

// ── In-Process Caches & Shared Build Persistence Helpers ─────────────────────

const priorNodesCache = new Map();
const resolvedEnvCache = new Map();

registerGraphCacheClearer((outDir, opts) => {
    if (opts?.keepPriorNodes) return;
    if (outDir != null) {
        const k = resolve(outDir);
        priorNodesCache.delete(k);
        resolvedEnvCache.delete(k);
    } else {
        priorNodesCache.clear();
        resolvedEnvCache.clear();
    }
});

registerExternalNodesLookup((absDir, graphVersion) => {
    const cached = priorNodesCache.get(absDir);
    return cached?.graphVersion === graphVersion ? cached.nodes : null;
});

registerGraphLoadedHook((absDir) => {
    priorNodesCache.delete(absDir);
    resolvedEnvCache.delete(absDir);
});

const buildNodePathMap = (nodes) => {
    const m = new Map();
    for (let i = 0; i < nodes.length; i++) m.set(nodes[i].id, nodes[i].path ?? "");
    return m;
};

function setCachedPriorNodes(outDir, graphVersion, nodes) {
    priorNodesCache.clear();
    priorNodesCache.set(resolve(outDir), { graphVersion, nodes });
}

function getOrLoadCachedPriorNodes(outDir, sqliteStore, graphVersion) {
    const key = resolve(outDir);
    const cached = priorNodesCache.get(key);
    if (cached?.graphVersion === graphVersion) return cached.nodes;
    const loaded = peekGraphCache(key);
    if (loaded?.graphVersion === graphVersion && Array.isArray(loaded.value?.nodes)) return loaded.value.nodes;
    const nodes = readGraphNodesFromSqlite(sqliteStore);
    setCachedPriorNodes(key, graphVersion, nodes);
    return nodes;
}

function cacheResolvedEnv(ctx, graphVersion, overrides = null) {
    const key = resolve(ctx.outDir);
    if (!resolvedEnvCache.has(key) && resolvedEnvCache.size >= 2) {
        resolvedEnvCache.delete(resolvedEnvCache.keys().next().value);
    }
    resolvedEnvCache.delete(key);
    resolvedEnvCache.set(key, {
        graphVersion, discoveredScopes: ctx.discoveredScopes, scopes: ctx.scopes,
        goModules: ctx.goModules, tsConfigs: ctx.tsConfigs, packageConfigs: ctx.packageConfigs,
        ecoManifests: ctx.ecoManifests, configBundle: ctx.configBundle, docsBundle: ctx.docsBundle,
        artifactBundle: ctx.artifactBundle, configHash: ctx.configHash, ...overrides,
    });
}

function buildGraphMeta(nodeCount, edgeCount, ctx, scopes, configHash, mountsMeta) {
    return {
        version: 1, nodeCount, edgeCount, languages: ctx.sortedLanguages, scopes,
        config_hash: configHash, ...(mountsMeta ? { manifestMounts: mountsMeta } : {}),
    };
}

function finalizeBuildPostCommit(ctx, opts) {
    const { sqliteStore, outDir, exportWiring, dbMeta } = ctx;
    if (exportWiring) exportWiringToDisk(sqliteStore, outDir, opts.graph);
    if (opts.checkpoint) checkpointSqliteStore(outDir, "PASSIVE");
    if (opts.cleanLegacy && !dbMeta.legacyCleaned) {
        cleanupLegacyCacheFiles(outDir);
        if (opts.markLegacyMeta) withSqliteTransaction(sqliteStore, () => setSqliteMeta(sqliteStore, "legacy_cleaned", "1"));
    }
    if (opts.syncStats) syncExtractStatsRevision(outDir);
    if (opts.shrinkDb) tryExecSqlitePragma(sqliteStore.db, "PRAGMA cache_size = -2000; PRAGMA shrink_memory;");
    saveBuildFingerprint(ctx, opts.fpEntries, opts.fpExtra);
    setCachedPriorNodes(outDir, opts.nextGraphVersion, opts.nodes);
    cacheResolvedEnv(ctx, opts.nextGraphVersion, opts.envOverrides);
}

function exportWiringToDisk(sqliteStore, outDir, graph) {
    const graphHash = writeGraphStreaming(graph, outDir, { alreadySorted: true });
    withSqliteTransaction(sqliteStore, () => setSqliteMetaMany(sqliteStore, { wiring_dirty: "0", graph_hash: graphHash }));
}

function saveBuildFingerprint(ctx, fpEntries, extra = null) {
    const cb = extra?.configBundle ?? ctx.configBundle;
    writeFingerprint(ctx.outDir, fpEntries, ctx.onlyDirs, ctx.root, ctx.extensions, ctx.preWalkDirMtimes, {
        configFiles: cb.configFiles, configContents: cb.configContents, configSnapshots: cb.configSnapshots,
        docSnapshots: ctx.docsBundle.docSnapshots, artifactSnapshots: ctx.artifactBundle.artifactSnapshots,
        configHash: extra?.configHash ?? ctx.configHash,
        ...extra?.fpOpts,
    });
}

function tryWriteSearchIndex(ctx, graph, opts) {
    try {
        buildSearchIndex(ctx.outDir, graph, { root: ctx.root, docsDigest: ctx.docsBundle.docsDigest, markdownDocs: ctx.docsBundle.markdownDocs, ...opts });
    } catch (err) {
        // The rollback restored the previous word index, which no longer matches the graph. The next build rewrites it.
        try { setSqliteMetaMany(ctx.sqliteStore, { docs_hash: "", search_ready: "0" }); } catch { /* ignore */ }
        ctx.errors.push(`search-index: ${err instanceof Error ? err.message : String(err)}`);
    }
}

function tryExecSqlitePragma(db, sql) {
    try { db.exec(sql); } catch { /* best-effort pragma */ }
}

function dedupeAndSortEdges(primaryEdges, secondaryEdges) {
    if (!secondaryEdges?.length) return primaryEdges;
    const seen = new Set(), out = [];
    for (const list of [primaryEdges, secondaryEdges]) {
        for (let i = 0; i < list.length; i++) {
            const e = list[i], k = `${e.source}\0${e.relation}\0${e.target}`;
            if (!seen.has(k)) { seen.add(k); out.push(e); }
        }
    }
    return out.sort(edgeOrder);
}

function readBuildDbMeta(sqliteStore) {
    const empty = { searchReady: false, stampMatch: false, docsHash: null, artifactsHash: null, graphHash: null, graphVersion: 0, wiringDirty: false, legacyCleaned: false };
    try {
        return {
            searchReady: getSqliteMeta(sqliteStore, "search_ready") === "1",
            stampMatch: getSqliteMeta(sqliteStore, "extractor_stamp") === (extractorStamp() ?? ""),
            docsHash: getSqliteMeta(sqliteStore, "docs_hash"),
            artifactsHash: getSqliteMeta(sqliteStore, "artifacts_hash"),
            graphHash: getSqliteMeta(sqliteStore, "graph_hash"),
            graphVersion: Number(getSqliteMeta(sqliteStore, "graph_version") ?? 0),
            wiringDirty: getSqliteMeta(sqliteStore, "wiring_dirty") === "1",
            legacyCleaned: getSqliteMeta(sqliteStore, "legacy_cleaned") === "1",
        };
    } catch { return empty; }
}

function buildInMemoryFingerprintEntries(existingFp, upserts, mtimeUpdates, deletedPaths) {
    if (!existingFp?.files || typeof existingFp.files !== "object") return null;
    const out = { ...existingFp.files };
    for (const del of deletedPaths ?? []) delete out[del];
    for (const u of mtimeUpdates ?? []) if (u?.rel) out[u.rel] = [u.size ?? 0, u.mtimeMs ?? 0, u.hash ?? ""];
    for (const [rel, entry] of Object.entries(upserts ?? {})) if (entry) out[rel] = [entry.size ?? 0, entry.mtimeMs ?? 0, entry.hash ?? ""];
    return out;
}

// ── AST Shingles ─────────────────────────────────────────────────────────────

let shingleLineStartsScratch = new Int32Array(1024);

function buildLineStartOffsets(raw) {
    let starts = shingleLineStartsScratch;
    starts[0] = 0;
    let count = 1, idx = raw.indexOf("\n");
    while (idx !== -1) {
        if (count >= starts.length) {
            const nextLen = Math.min(MAX_SHINGLE_SCRATCH_LINES, starts.length * 2);
            if (nextLen <= starts.length) break;
            const next = new Int32Array(nextLen);
            next.set(starts);
            starts = shingleLineStartsScratch = next;
        }
        starts[count++] = idx + 1;
        idx = raw.indexOf("\n", idx + 1);
    }
    return { starts, lineCount: count };
}

function groupShingleTargetsByPath(codeNodes, onlyPaths = null) {
    const byPath = new Map();
    for (let i = 0; i < codeNodes.length; i++) {
        const n = codeNodes[i];
        if (!n?.path || !SHINGLE_SYMBOL_KINDS.has(n.kind) || isArtifactNode(n) || (onlyPaths && !onlyPaths.has(n.path))) continue;
        const m = typeof n.span === "string" ? /^L?(\d+)(?:-L?(\d+))?$/.exec(n.span) : null;
        if (!m) continue;
        const startLine = Number(m[1]), endLine = m[2] ? Number(m[2]) : startLine;
        if (startLine < 1 || endLine <= startLine) continue;
        let list = byPath.get(n.path);
        if (!list) { list = []; byPath.set(n.path, list); }
        list.push({ node: n, startLine, endLine });
    }
    return byPath;
}

function emitFileShingles(rel, raw, items, emit) {
    const { starts, lineCount } = buildLineStartOffsets(raw);
    for (let i = 0; i < items.length; i++) {
        const { node, startLine, endLine } = items[i];
        const sIdx = Math.max(0, startLine - 1);
        if (sIdx >= lineCount) continue;
        const from = starts[sIdx], to = endLine < lineCount ? starts[endLine] : raw.length;
        if (to - from < 80) continue;
        const { tokenCount, hashes } = computeNormalizedShingles(raw, { startOffset: from, endOffset: to });
        if (tokenCount >= MIN_SHINGLE_TOKENS && hashes.length > 0) emit(rel, node, startLine, endLine, tokenCount, hashes);
    }
    if (shingleLineStartsScratch.length > SHINGLE_RESET_THRESHOLD) shingleLineStartsScratch = new Int32Array(1024);
}

function scanShingleTargets(root, targets, emit) {
    for (const [rel, items] of targets) {
        try { emitFileShingles(rel, readFileSync(join(root, rel), "utf8"), items, emit); } catch { /* skip unreadable */ }
    }
}

// ── Fast Paths: Unchanged & Artifact-Only Refresh ────────────────────────────

function runUnchangedSqliteBuild(ctx) {
    const { prior, sqliteStore, dbMeta, exportWiring, outDir, docsDirty, mtimeDirty, mtimeUpdates, configHash, extensions } = ctx;
    if ((exportWiring || !ctx.graphOnly) && prior.edges === null) prior.edges = readGraphEdgesFromSqlite(sqliteStore) ?? [];
    if (docsDirty) {
        if (prior.edges === null) prior.edges = [];
        tryWriteSearchIndex(ctx, prior, { dirtyPaths: [], deletedPaths: [] });
    }
    if (mtimeDirty && mtimeUpdates.length > 0) {
        writeExtractCacheIncremental(outDir, { updateStats: mtimeUpdates, skipLegacyCleanup: dbMeta.legacyCleaned });
    }
    if (exportWiring) {
        let diskMatches = false;
        if (dbMeta.graphHash) {
            try { diskMatches = contentHash(readFileSync(wiringPath(outDir), "utf8")) === dbMeta.graphHash; } catch { /* missing */ }
        }
        if (dbMeta.wiringDirty || !diskMatches) {
            exportWiringToDisk(sqliteStore, outDir, prior);
            checkpointSqliteStore(outDir, "PASSIVE");
        }
    }
    const existingFp = readFingerprint(outDir);
    const sortedExt = (arr) => JSON.stringify([...(arr ?? [])].sort(compareUtf16));
    const fpStale = mtimeDirty || docsDirty || !existingFp?.dirs || !existingFp?.docs || !existingFp?.artifacts ||
        existingFp?.configHash !== configHash || sortedExt(existingFp?.extensions) !== sortedExt(extensions);
    if (fpStale) saveBuildFingerprint(ctx, buildInMemoryFingerprintEntries(existingFp, null, mtimeUpdates, null));
    if (prior.edges === null) {
        const counts = readGraphCountsFromSqlite(sqliteStore);
        return { nodes: prior.nodes, edges: null, ...counts, graph: prior, graphPath: wiringPath(outDir) };
    }
    return { nodes: prior.nodes, edges: prior.edges, graph: prior, graphPath: wiringPath(outDir) };
}

function runArtifactOnlyRefreshBuild(ctx) {
    const { prior, sqliteStore, dbMeta, exportWiring, outDir, root, docsDirty, mtimeDirty, mtimeUpdates, artifactBundle } = ctx;
    const codeNodes = prior.nodes.filter((n) => !isArtifactNode(n));
    const art = extractAndResolveArtifactLinks(root, codeNodes, {
        artifactFiles: artifactBundle.files, repoFileSet: artifactBundle.repoFileSet,
        repoDirSet: artifactBundle.repoDirSet, adapters: artifactBundle.adapters,
        existingEdges: queryCodeAssetEdgesFromSqlite(sqliteStore), outDir,
    });
    const nodes = art.nodes.length > 0 ? [...codeNodes, ...art.nodes].sort((a, b) => compareUtf16(a.id, b.id)) : codeNodes;
    const pathById = buildNodePathMap(nodes);
    let counts = null, nextGraphVersion = dbMeta.graphVersion, nextMeta = { ...prior.meta, nodeCount: nodes.length };
    withSqliteTransaction(sqliteStore, () => {
        replaceArtifactsInSqlite(sqliteStore, art.nodes, art.edges, pathById);
        counts = readGraphCountsFromSqlite(sqliteStore);
        nextMeta = { ...prior.meta, nodeCount: counts.nodeCount, edgeCount: counts.edgeCount };
        nextGraphVersion = Number(getSqliteMeta(sqliteStore, "graph_version") ?? 0) + 1;
        setSqliteMetaMany(sqliteStore, {
            graph_meta_json: JSON.stringify(nextMeta), graph_version: String(nextGraphVersion),
            artifacts_hash: artifactBundle.artifactsDigest, wiring_dirty: "1", graph_hash: "",
            git_head: ctx.gitHead ?? "",
        });
        if (docsDirty) tryWriteSearchIndex(ctx, { meta: nextMeta, nodes, edges: [] }, { dirtyPaths: [], deletedPaths: [] });
    });
    if (mtimeDirty && mtimeUpdates.length > 0)
        writeExtractCacheIncremental(outDir, { updateStats: mtimeUpdates, skipLegacyCleanup: dbMeta.legacyCleaned });
    const edges = (exportWiring || !ctx.graphOnly) ? (readGraphEdgesFromSqlite(sqliteStore) ?? []) : null;
    const graph = { meta: nextMeta, nodes, edges: edges ?? [] };
    finalizeBuildPostCommit(ctx, {
        graph, checkpoint: true, nextGraphVersion, nodes,
        fpEntries: buildInMemoryFingerprintEntries(readFingerprint(outDir), null, mtimeUpdates, null),
    });
    return {
        nodes, edges, nodeCount: counts?.nodeCount ?? nodes.length, edgeCount: counts?.edgeCount ?? (edges?.length ?? 0),
        byKind: counts?.byKind ?? null, byRelation: counts?.byRelation ?? null, graph, graphPath: wiringPath(outDir),
    };
}

function stampDependencyNodes(nodes, manifestMounts) {
    const depPrefixes = manifestMounts?.dependencyPrefixes;
    for (const n of nodes) {
        if (n.path && (isDependencyPath(n.path) || depPrefixes?.some((p) => pathUnderPrefix(n.path, p)))) n.dependency = true;
        else if (n.dependency !== undefined) delete n.dependency;
    }
}

function buildManifestMountsMeta(manifestMounts) {
    const combined = [...(manifestMounts?.includePrefixes ?? []), ...(manifestMounts?.exactFiles ?? [])];
    return combined.length ? [...new Set(combined)].sort(compareUtf16) : undefined;
}

// ── Build From Changed Sources ───────────────────────────────────────────────

/** The definitions and raw edges of all files, extracted now or kept from the last build. */
function gatherExtraction(outDir, extractRes, cleanPaths) {
    const { nodes, rawEdges, entries } = extractRes;
    const fpEntries = {};
    const add = (rel, entry) => { fpEntries[rel] = [entry.size ?? 0, entry.mtimeMs ?? 0, entry.hash ?? ""]; };
    for (const [rel, entry] of Object.entries(entries)) if (entry) add(rel, entry);
    if (extractRes.mode === "sqlite") {
        for (const [rel, entry] of loadExtractCacheFiles(outDir, [...cleanPaths])) {
            for (const node of entry.nodes ?? []) nodes.push(node);
            for (const edge of entry.rawEdges ?? []) rawEdges.push(edge);
            add(rel, entry);
        }
    }
    Object.assign(extractRes, { nodes: [], rawEdges: [], entries: {} });
    return { codeNodes: nodes.sort((a, b) => compareUtf16(a.id, b.id)), rawEdges, changedEntries: entries, fpEntries };
}

function persistToSqlite(ctx, graph, codeNodes, changedEntries, finalConfigHash, shingles) {
    const { sqliteStore, outDir, isIncremental, mtimeUpdates, dbMeta, dirtyPaths, deletedPaths, artifactBundle, manifestMounts } = ctx;
    const { edges } = graph;
    let nextGraphVersion = dbMeta.graphVersion;
    tryExecSqlitePragma(sqliteStore.db, "PRAGMA cache_size = -2000;");
    withSqliteTransaction(sqliteStore, () => {
        if (isIncremental) {
            writeExtractCacheIncremental(outDir, {
                upsertEntries: changedEntries, updateStats: mtimeUpdates, deletePaths: deletedPaths, skipLegacyCleanup: dbMeta.legacyCleaned, skipNodesJson: true,
            });
        } else {
            writeExtractCache(outDir, { ...emptyExtractCache(), files: changedEntries }, {
                skipLegacyCleanup: dbMeta.legacyCleaned, skipCheckpoint: true, skipNodesJson: true,
            });
        }
        for (const path of Object.keys(changedEntries)) delete changedEntries[path];
        nextGraphVersion = writeGraphToSqlite(sqliteStore, graph);
        if (ctx.graphOnly && !ctx.exportWiring) edges.length = 0;
        if (isIncremental) deleteAstShinglesOfFiles(sqliteStore, [...dirtyPaths, ...deletedPaths]);
        const writer = createAstShinglesBatchWriter(sqliteStore, { clearAll: !isIncremental });
        for (const r of shingles.rows) writer.push(r.file, r.symbolId, r.kind, r.startLine, r.endLine, r.tokenCount, r.hashes);
        shingles.rows.length = 0;
        scanShingleTargets(ctx.root, shingles.pending, (rel, n, start, end, tokenCount, hashes) => writer.push(rel, n.id, n.kind, start, end, tokenCount, hashes));
        writer.flush();
        tryExecSqlitePragma(sqliteStore.db, "PRAGMA shrink_memory;");
        const canUpdateWords = isIncremental && dbMeta.searchReady;
        tryWriteSearchIndex(ctx, graph, {
            dirtyPaths: canUpdateWords ? dirtyPaths : undefined,
            deletedPaths: canUpdateWords ? deletedPaths : undefined,
            words: ctx.extractRes.words,
        });
        setSqliteMetaMany(sqliteStore, {
            config_hash: finalConfigHash, artifacts_hash: artifactBundle.artifactsDigest, wiring_dirty: "1", graph_hash: "",
            rojo_lua_mode: manifestMounts?.hasRojoProject ? "1" : "0",
            git_head: ctx.gitHead ?? "",
            ...(!dbMeta.legacyCleaned ? { legacy_cleaned: "1" } : {}),
        });
    });
    return nextGraphVersion;
}

function runResolutionBuild(ctx) {
    const { outDir, exportWiring, extractRes, cleanPaths, discoveredScopes, root, goModules, tsConfigs, packageConfigs, ecoManifests, configBundle, artifactBundle, manifestMounts } = ctx;
    const walked = ctx.walked ?? ctx.ensureWalked().walked;
    const { codeNodes, rawEdges, changedEntries, fpEntries } = gatherExtraction(outDir, extractRes, cleanPaths);
    stampDependencyNodes(codeNodes, manifestMounts);
    const finalScopes = applyMinSubstanceGuard(discoveredScopes, codeNodes);
    const sameScopes = finalScopes.length === ctx.scopes.length && finalScopes.every((s, i) => s.prefix === ctx.scopes[i].prefix);
    const finalBundle = sameScopes ? configBundle : readResolverConfigBundle(root, walked, finalScopes, outDir, configBundle);
    const finalConfigHash = sameScopes ? ctx.configHash : resolverConfigHash(root, walked, finalScopes, goModules, { bundle: finalBundle, outDir });
    if (finalBundle?.configContents instanceof Map) finalBundle.configContents = new Map();

    const codeEdges = resolveEdges(codeNodes, rawEdges, {
        goModules, root, scopes: finalScopes, tsConfigs, packageConfigs, configFiles: finalBundle.configFiles,
        dependencyPrefixes: manifestMounts?.dependencyPrefixes, repoFileSet: artifactBundle?.repoFileSet,
        adapters: artifactBundle?.adapters, ...ecoManifests,
    }).sort(edgeOrder);

    const fileSizeByRel = new Map();
    for (const file of ctx.files) fileSizeByRel.set(file.rel, file.size);
    // Reuse decoded source while scanning links. Files outside that scan's size
    // limit or beyond the buffer allowance still stream into SQLite directly.
    const shingles = { pending: groupShingleTargetsByPath(codeNodes, ctx.isIncremental ? ctx.dirtyPaths : null), rows: [] };
    let bufferedHashes = 0;
    const onCodeFileRead = (rel, raw) => {
        if (bufferedHashes >= 1_000_000) return;
        const items = shingles.pending.get(rel);
        if (!items) return;
        emitFileShingles(rel, raw, items, (file, node, startLine, endLine, tokenCount, hashes) => {
            shingles.rows.push({ file, symbolId: node.id, kind: node.kind, startLine, endLine, tokenCount, hashes });
            bufferedHashes += hashes.length;
        });
        shingles.pending.delete(rel);
    };
    const art = extractAndResolveArtifactLinks(root, codeNodes, {
        artifactFiles: artifactBundle.files, repoFileSet: artifactBundle.repoFileSet,
        repoDirSet: artifactBundle.repoDirSet, adapters: artifactBundle.adapters,
        existingEdges: codeEdges, fileSizeByRel, onCodeFileRead, outDir,
    });
    const nodes = art.nodes.length > 0 ? [...codeNodes, ...art.nodes].sort((a, b) => compareUtf16(a.id, b.id)) : codeNodes;
    const edges = art.edges.length > 0 ? dedupeAndSortEdges(codeEdges, art.edges) : codeEdges;
    const nodeCount = nodes.length, edgeCount = edges.length;
    const graph = { meta: buildGraphMeta(nodeCount, edgeCount, ctx, finalScopes, finalConfigHash, buildManifestMountsMeta(manifestMounts)), nodes, edges };
    const nextGraphVersion = persistToSqlite(ctx, graph, codeNodes, changedEntries, finalConfigHash, shingles);
    finalizeBuildPostCommit(ctx, {
        graph, checkpoint: !ctx.graphOnly, cleanLegacy: true, syncStats: true, shrinkDb: true,
        nextGraphVersion, nodes, fpEntries,
        fpExtra: { configBundle: finalBundle, configHash: finalConfigHash },
        envOverrides: { scopes: finalScopes, configBundle: finalBundle, configHash: finalConfigHash },
    });
    return { nodes, edges: ctx.graphOnly && !exportWiring ? null : edges, nodeCount, edgeCount, graph, graphPath: wiringPath(outDir) };
}

// ── Top-Level Orchestration (`buildGraph`) ───────────────────────────────────

async function waitForBuildLock(cache, token, timeoutMs = 5000) {
    const deadline = performance.now() + timeoutMs;
    while (!acquireLockIn(cache, token)) {
        if (performance.now() >= deadline) return false;
        await new Promise((r) => setTimeout(r, 25));
    }
    return true;
}

function readGitHeadSha(root) {
    try {
        const dirs = resolveGitDirs(root);
        if (!dirs) return null;
        const head = readFileSync(join(dirs.gitdir, "HEAD"), "utf8").trim();
        if (/^[0-9a-f]{40,64}$/i.test(head)) return head;
        if (!head.startsWith("ref:")) return null;
        const ref = head.slice(4).trim();
        for (const base of [dirs.gitdir, dirs.commonDir]) {
            const p = join(base, ref);
            if (existsSync(p)) return readFileSync(p, "utf8").trim() || null;
        }
        const packed = join(dirs.commonDir, "packed-refs");
        if (existsSync(packed)) {
            const hit = readFileSync(packed, "utf8").split(/\r?\n/).find((l) => l && !l.startsWith("#") && !l.startsWith("^") && l.endsWith(` ${ref}`));
            if (hit) return hit.split(" ")[0];
        }
    } catch { /* not a git repo or unborn HEAD */ }
    return null;
}

function resolveSeedAndDrift(root, outDir, opts) {
    let seed = { seeded: false, worktreeSqliteSeed: false, delta: null };
    if (opts.reuse !== false && !opts.skipSeed) {
        if (!sqliteHasGraph(outDir)) {
            const wt = prepareWorktreeDeltaIndex(root, { contextDir: opts.contextDir, computeDelta: true });
            if (wt.bootstrapped) seed = { seeded: true, from: wt.parentRoot, worktreeSqliteSeed: true, delta: wt.delta ?? null };
        }
        if (!seed.seeded) seed = { ...seedGraph(root, { contextDir: opts.contextDir }), worktreeSqliteSeed: false, delta: null };
    }
    let knownDrift = opts.knownDrift;
    if (knownDrift === undefined && seed.worktreeSqliteSeed && seed.delta?.parentHead && seed.delta?.worktreeHead) {
        let seededGitHead = null;
        try {
            const store = openSqliteStore(outDir, { create: false, readOnly: true });
            seededGitHead = getSqliteMeta(store, "git_head") || readGraphMetaFromSqlite(store)?.gitHead || null;
        } catch { /* fallback to safe scan */ }
        if (seededGitHead && seededGitHead === seed.delta.parentHead) {
            knownDrift = { added: seed.delta.added, changed: seed.delta.modified, removed: seed.delta.deleted };
        }
    }
    return { seed, knownDrift };
}

function resolveBuildEnvInputs(root, outDir, opts, prior, dbMeta, extractRes, ensureWalked, pre) {
    const cachedEnv = resolvedEnvCache.get(resolve(outDir));
    if (opts.configsUnchanged && opts.docsUnchanged && opts.artifactsUnchanged && opts.noFileAddRemove && opts.includeDocs !== false &&
        prior && cachedEnv?.artifactBundle && cachedEnv.graphVersion === dbMeta.graphVersion && prior.meta?.config_hash === cachedEnv.configHash) {
        return { ...cachedEnv, walked: null };
    }
    const w = ensureWalked();
    const discoveredScopes = pre.discoveredScopes ?? discoverScopes(root, w.repoFiles, opts.contextDir);
    const docsBundle = pre.docsBundle ?? readMarkdownDocsBundle(root, opts.includeDocs, { outDir, walked: w.walked });
    const artifactBundle = pre.artifactBundle ?? readArtifactFilesBundle(root, { outDir, walked: w.walked });
    const deletedSet = extractRes.deletedPaths instanceof Set ? extractRes.deletedPaths : new Set(extractRes.deletedPaths);
    const scopeNodes = discoveredScopes.length > 1 && extractRes.mode === "sqlite"
        ? [...(prior?.nodes ?? []).filter((n) => !isArtifactNode(n) && !extractRes.dirtyPaths.has(n.path) && !deletedSet.has(n.path)), ...extractRes.nodes]
        : extractRes.nodes;
    const scopes = applyMinSubstanceGuard(discoveredScopes, scopeNodes);
    const goModules = pre.goModules ?? readGoModules(root, w.walked);
    const tsConfigs = pre.tsConfigs ?? readTsConfigs(root, w.walked);
    const packageConfigs = pre.packageConfigs ?? readPackageConfigs(root, w.walked);
    const ecoManifests = pre.ecoManifests ?? readEcosystemManifests(root, w.walked);
    const configBundle = readResolverConfigBundle(root, w.walked, scopes, outDir);
    const configHash = resolverConfigHash(root, w.walked, scopes, goModules, { bundle: configBundle, outDir });
    return { walked: w.walked, discoveredScopes, docsBundle, artifactBundle, scopes, goModules, tsConfigs, packageConfigs, ecoManifests, configBundle, configHash };
}

function loadPriorGraphSummary({ outDir, sqliteStore, dbMeta, extractRes, langs, reuse, seedFrom, allowSeededPrior = false }) {
    if (reuse === false || (seedFrom && !allowSeededPrior)) return null;
    const sqlMeta = readGraphMetaFromSqlite(sqliteStore);
    if (!sqlMeta) return null;
    const nodes = getOrLoadCachedPriorNodes(outDir, sqliteStore, dbMeta.graphVersion);
    if (extractRes.usedKnownDrift && Array.isArray(sqlMeta.languages)) for (const l of sqlMeta.languages) langs.add(l);
    return { meta: sqlMeta, nodes, edges: null };
}

function writeBuildStatsAndHistory(root, outDir, built, sortedLanguages) {
    const nodeCount = built.nodeCount ?? built.nodes.length;
    patchStats(root, {
        dirty: false, staleCount: 0, syncing: false, syncedAt: new Date().toISOString(),
        nodeCount, edgeCount: built.edgeCount ?? (built.edges?.length ?? 0), languages: sortedLanguages, totalCount: nodeCount,
    });
}

async function finalizeGraphBuildOutput(root, outDir, opts, built, sortedLanguages) {
    const { graph, nodes, edges } = built;
    let cardStats = { written: 0, pruned: 0, files: [] };
    if (!opts.graphOnly) {
        const { writeCards, writeIndex } = await import("./cards.js");
        if (opts.cards === true) {
            ensureSearchable(root, outDir);
            cardStats = writeCards(graph, outDir);
            writeIndex(outDir, cardStats.files, graph);
        } else {
            const countsByPath = new Map();
            for (const n of nodes) if (n?.path && !isArtifactNode(n)) countsByPath.set(n.path, (countsByPath.get(n.path) ?? 0) + (n.kind !== "file" ? 1 : 0));
            writeIndex(outDir, [...countsByPath.entries()].sort((a, b) => compareUtf16(a[0], b[0])).map(([path, symbols]) => ({ path, symbols })), graph);
        }
        if (!opts.contextDir) writeBuildStatsAndHistory(root, outDir, built, sortedLanguages);
    }
    if (opts.gitHistory !== false && hasGitRepo(root)) {
        try { syncGitHistoryIndex(root, outDir); } catch { /* best-effort */ }
    }
    if (built.byKind && built.byRelation) return { cardsWritten: cardStats.written, byKind: built.byKind, byRelation: built.byRelation };
    const byKind = {}, byRelation = {};
    for (const n of nodes) byKind[n.kind] = (byKind[n.kind] ?? 0) + 1;
    for (const e of edges ?? []) byRelation[e.relation] = (byRelation[e.relation] ?? 0) + 1;
    return { cardsWritten: cardStats.written, byKind, byRelation };
}

function createWalkController(root, walkCfg, onlyDirs, opts) {
    let walked = Array.isArray(opts.walked) && (opts.artifactsUnchanged !== false || opts.knownDrift?._walkedFull === true) ? opts.walked : null;
    let repoFiles = walked ? filterByOnlyDirs(walked, root, onlyDirs) : null;
    const leftOut = [];
    const ensureWalked = () => {
        if (!walked) {
            walked = walkDir(root, walkCfg.includeDirs, { followSubmodules: walkCfg.followSubmodules, followNestedRepos: walkCfg.followNestedRepos, leftOut });
            repoFiles = filterByOnlyDirs(walked, root, onlyDirs);
        }
        return { walked, repoFiles };
    };
    return { ensureWalked, getWalked: () => walked, leftOut };
}

function selectAndRunBuildPath(buildCtx, isCodeUnchanged, artifactsDirty) {
    if (isCodeUnchanged && !artifactsDirty) return runUnchangedSqliteBuild(buildCtx);
    if (isCodeUnchanged && artifactsDirty) return runArtifactOnlyRefreshBuild(buildCtx);
    return runResolutionBuild(buildCtx);
}

export async function buildGraph(dir, opts = {}) {
    const root = resolve(dir);
    const outDir = contextDirFor(root, opts.contextDir);
    assertCacheTarget(root, outDir);
    const lockCache = join(outDir, CACHE_DIR);
    const delegated = opts._lockToken !== undefined;
    const token = delegated ? opts._lockToken : crypto.randomUUID();
    if (delegated) {
        const holder = readJson(join(lockCache, ".sync.lock"));
        if (!token || holder?.pid !== process.pid || holder.token !== token) throw new Error("Invalid graph lock handoff");
    } else if (!await waitForBuildLock(lockCache, token, opts.lockTimeoutMs ?? 5000)) {
        throw new Error(`timed out waiting for graph build lock: ${lockCache}`);
    }
    let extractRes = null;
    try {
        const preWalkDirMtimes = opts.dirMtimes && typeof opts.dirMtimes === "object" ? opts.dirMtimes : snapshotDirMtimes(root, outDir);
        const walkCfg = readWalkConfig(root, opts.contextDir);
        const onlyDirs = opts.onlyDirs?.length > 0 ? new Set(opts.onlyDirs) : undefined;
        const canDeferWalk = Boolean(opts.skipWalk && Array.isArray(opts.sourceStats) && opts.artifactsUnchanged !== false);
        const walker = createWalkController(root, walkCfg, onlyDirs, opts);
        if (!canDeferWalk) walker.ensureWalked();
        const files = Array.isArray(opts.sourceStats)
            ? opts.sourceStats
            : listSourceStats(root, outDir, walker.ensureWalked().repoFiles, onlyDirs, opts.extensions, { includeFixtures: opts.includeFixtures });
        const { seed, knownDrift } = resolveSeedAndDrift(root, outDir, opts);
        if (!opts.graphOnly) ensureGitignored(root, outDir);

        let sqliteStore = null, dbMeta = null, workerInitErr = null;
        const pre = {};
        extractRes = await extractSourceFilesIncremental(files, outDir, {
            reuse: opts.reuse, onProgress: opts.onProgress, hasRojoProject: walkCfg.manifestMounts?.hasRojoProject,
            rojoMountPrefixes: walkCfg.manifestMounts?.rojoMountPrefixes, knownDrift, countWords: true,
            onWorkersStarted: () => {
                try {
                    sqliteStore = openSqliteStore(outDir, { create: true });
                    dbMeta = readBuildDbMeta(sqliteStore);
                    if (!canDeferWalk) {
                        const w = walker.ensureWalked();
                        pre.discoveredScopes = discoverScopes(root, w.repoFiles, opts.contextDir);
                        pre.docsBundle = readMarkdownDocsBundle(root, opts.includeDocs, { outDir, walked: w.walked });
                        pre.artifactBundle = readArtifactFilesBundle(root, { outDir, walked: w.walked });
                        Object.assign(pre, readAllManifestInputs(root, w.walked));
                    }
                } catch (err) {
                    workerInitErr = err;
                    throw err;
                }
            },
        });
        if (workerInitErr) throw workerInitErr;
        if (extractRes.workerInitError) throw new Error(extractRes.workerInitError);
        const { langs, errors, parsed, reused, mtimeDirty, dirtyPaths, deletedPaths, cleanPaths, mtimeUpdates } = extractRes;
        errors.push(...walker.leftOut.map(([abs, message]) => `${relPosix(root, abs)}: ${message}`));
        if (!sqliteStore) { sqliteStore = openSqliteStore(outDir, { create: true }); dbMeta = readBuildDbMeta(sqliteStore); }
        if (!dbMeta) throw new Error("Failed to read SQLite build metadata");
        const prior = loadPriorGraphSummary({ outDir, sqliteStore, dbMeta, extractRes, langs, reuse: opts.reuse, seedFrom: seed.from, allowSeededPrior: Boolean(seed.worktreeSqliteSeed) });
        const sortedLanguages = [...langs].sort(compareUtf16);
        const env = resolveBuildEnvInputs(root, outDir, opts, prior, dbMeta, extractRes, walker.ensureWalked, pre);
        const artifactsDirty = dbMeta.artifactsHash !== env.artifactBundle.artifactsDigest;
        const isIncremental = opts.reuse !== false && (!seed.from || seed.worktreeSqliteSeed) && extractRes.mode === "sqlite" && dbMeta.stampMatch;
        const isCodeUnchanged = isIncremental && parsed === 0 && deletedPaths.length === 0 && dbMeta.searchReady && prior !== null && prior.meta?.config_hash === env.configHash;
        const buildCtx = {
            root, outDir, gitHead: readGitHeadSha(root), walked: env.walked ?? walker.getWalked(), ensureWalked: walker.ensureWalked,
            files, ...env, preWalkDirMtimes, extractRes, sortedLanguages, prior, sqliteStore, dbMeta,
            isIncremental, docsDirty: dbMeta.docsHash !== env.docsBundle.docsDigest, artifactsDirty, mtimeDirty, dirtyPaths, deletedPaths, cleanPaths, mtimeUpdates,
            graphOnly: Boolean(opts.graphOnly), exportWiring: Boolean(opts.exportWiring),
            manifestMounts: walkCfg.manifestMounts, onlyDirs, extensions: opts.extensions, errors,
        };
        const built = selectAndRunBuildPath(buildCtx, isCodeUnchanged, artifactsDirty);
        const { cardsWritten, byKind, byRelation } = await finalizeGraphBuildOutput(root, outDir, opts, built, sortedLanguages);
        return {
            contextDir: outDir, graphPath: built.graphPath, cards: cardsWritten, files: files.length,
            parsed, reused, seededFrom: seed.from, nodes: built.nodeCount ?? built.nodes.length,
            edges: built.edgeCount ?? (built.edges?.length ?? 0), byKind, byRelation, languages: sortedLanguages, errors,
        };
    } finally {
        if (!delegated) releaseLockIn(lockCache, process.pid, token);
    }
}
