/**
 * `buildGraph` — build `plexer/.graph/wiring.json`, `.cache/ask-index.json`, and
 * per-file markdown cards from a code repository ($0, offline, deterministic).
 *
 * File parsing is memoized per file (`extract-cache.js`): a file whose bytes haven't
 * changed replays its last parse instead of re-running tree-sitter, so a rebuild
 * costs only the files that changed while producing output byte-identical to a
 * cold build.
 */
import { existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import { isFileLikeNode, walkDir } from "../util/fs.js";
import { parseJsonc } from "../util/jsonc.js";
import { CACHE_DIR, contextDirFor, ensureGitignored, ensureSearchable, wiringPath } from "../context/node-file.js";
import { peekGraphCache, registerExternalNodesLookup, registerGraphCacheClearer, registerGraphLoadedHook } from "../context/graph-store.js";
import { contentHash, ensureMapSet, GENERIC_MEMBER_NAMES } from "../util/id.js";
import { isDependencyPath, pathUnderPrefix, relPosix, toPosixPath } from "../util/paths.js";
import { acquireLockIn, patchStats, readJson, readWalkConfig, releaseLockIn, resolveGitExcludePath } from "../util/state.js";
import {
    emptyExtractCache,
    extractSourceFilesIncremental,
    extractorStamp,
    loadExtractCacheFiles,
    syncExtractStatsRevision,
    writeExtractCache,
    writeExtractCacheIncremental,
} from "./extract-cache.js";
import {
    collectResolverConfigPaths,
    isResolverConfigFilename,
    readFingerprint,
    resolveExtendedTsConfigTarget,
    snapshotDirMtimes,
    writeFingerprint,
} from "./fingerprint.js";
export { collectResolverConfigPaths, isResolverConfigFilename };
import { seedGraph } from "./seed.js";
import { filterByOnlyDirs, listSourceStats } from "./source-files.js";
import { resolveEdges } from "./resolve.js";
import { compareUtf16, edgeOrder, writeGraphStreaming } from "./write.js";
import { writeCards, writeIndex } from "./cards.js";
import { extractAndResolveArtifactLinks, readArtifactFilesBundle } from "./artifact-links.js";
import { collectMarkdownDocFiles, computeStaticPagerankArray, writeAskIndex } from "../ask/index-file.js";
import { ARTIFACT_LINK_RELATIONS, isArtifactNode } from "../context/symbol-query.js";
import { scopeOf } from "../context/scopes.js";
import { discoverScopes } from "./scope-discovery.js";
import { analyzeGitHistory } from "../util/git-history.js";
import {
    checkpointSqliteStore,
    cleanupLegacyCacheFiles,
    createBatchInserter,
    getSqliteMeta,
    openSqliteStore,
    padBucketArgs,
    prepareStmt,
    queryCodeAssetEdgesFromSqlite,
    queryNodesByPathFromSqlite,
    readGraphCountsFromSqlite,
    readGraphEdgesFromSqlite,
    readGraphMetaFromSqlite,
    readGraphNodesFromSqlite,
    replaceArtifactsInSqlite,
    setSqliteMeta,
    setSqliteMetaMany,
    updateGraphConeInSqlite,
    withSqliteTransaction,
    writeGraphToSqlite,
} from "../storage/sqlite-store.js";
const RESOLVER_SCHEMA_VERSION = "v2-untyped-member";
/** Minimum non-file node count for a discovered sub-scope to stand on its own.
 * A scope with fewer nodes than this is folded into the root scope. */
const MIN_SCOPE_NODES = 5;
/** Merge scopes with too few non-file nodes into the root scope, then
 * re-apply the canonical single-scope collapse if only root is left. */
function applyMinSubstanceGuard(scopes, nodes) {
    if (scopes.length <= 1)
        return scopes;
    const counts = new Map();
    for (const scope of scopes)
        counts.set(scope.prefix, 0);
    for (const node of nodes) {
        if (node.kind === "file" || isArtifactNode(node))
            continue;
        const scope = scopeOf(node.path, scopes);
        counts.set(scope.prefix, (counts.get(scope.prefix) ?? 0) + 1);
    }
    const kept = scopes.filter((s) => s.prefix === "" || (counts.get(s.prefix) ?? 0) >= MIN_SCOPE_NODES);
    if (kept.length === 0)
        return [{ prefix: "", label: "", markers: [] }];
    if (kept.length === 1 && kept[0].prefix === "") {
        return [{ prefix: "", label: "", markers: kept[0].markers }];
    }
    return kept;
}
/** Every Go module in the repo: each `go.mod`'s declared `module` path and the repo
 * directory it lives in (posix, `.` for the root). Found anywhere in the tree, so a
 * monorepo whose module is in a subdir (e.g. `backend/go.mod`) resolves too. */
function parseGoReplaces(text) {
    const replaces = [];
    let inReplace = false;
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.replace(/\/\/.*$/, "").trim();
        if (!line)
            continue;
        if (/^replace\s*\($/.test(line)) {
            inReplace = true;
            continue;
        }
        if (inReplace && line === ")") {
            inReplace = false;
            continue;
        }
        const m = (inReplace ? line : line.replace(/^replace\s+/, "")).match(/^(\S+)(?:\s+\S+)?\s*=>\s*(\S+)/);
        if ((inReplace || /^replace\s+/.test(line)) && m && (m[2].startsWith(".") || m[2].startsWith("/"))) {
            replaces.push({ old: m[1], local: m[2] });
        }
    }
    return replaces;
}
function parseGoWorkUses(text) {
    const uses = [];
    let inUse = false;
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.replace(/\/\/.*$/, "").trim();
        if (!line)
            continue;
        if (/^use\s*\($/.test(line)) {
            inUse = true;
            continue;
        }
        if (inUse && line === ")") {
            inUse = false;
            continue;
        }
        if (inUse) {
            const cleaned = line.replace(/^["']|["']$/g, "").trim();
            if (cleaned)
                uses.push(cleaned);
        }
        else if (/^use\s+/.test(line)) {
            const cleaned = line.replace(/^use\s+/, "").replace(/^["']|["']$/g, "").trim();
            if (cleaned)
                uses.push(cleaned);
        }
    }
    return uses;
}

function readGoModules(root, repoFiles) {
    const mods = [];
    const workReplaces = [];
    const goModPaths = new Set();
    for (const f of repoFiles) {
        if (basename(f) === "go.mod") {
            goModPaths.add(resolve(f));
            continue;
        }
        if (basename(f) !== "go.work")
            continue;
        try {
            const rawWork = readFileSync(f, "utf8");
            workReplaces.push(...parseGoReplaces(rawWork));
            const workDir = dirname(f);
            for (const useDir of parseGoWorkUses(rawWork)) {
                const candMod = resolve(workDir, useDir, "go.mod");
                if (existsSync(candMod))
                    goModPaths.add(candMod);
            }
        }
        catch {
            /* skip unreadable go.work */
        }
    }
    for (const f of goModPaths) {
        try {
            const raw = readFileSync(f, "utf8");
            const m = raw.match(/^\s*module\s+(\S+)/m);
            if (!m)
                continue;
            const rel = relPosix(root, dirname(f));
            const replaces = [...parseGoReplaces(raw), ...workReplaces];
            mods.push({ module: m[1], dir: rel === "" ? "." : rel, ...(replaces.length ? { replaces } : {}) });
        }
        catch {
            /* unreadable go.mod — skip this module */
        }
    }
    return mods;
}
function readTsConfigFile(filePath) {
    let parsed = null;
    try {
        parsed = parseJsonc(readFileSync(filePath, "utf8"));
    }
    catch {
        /* ignore invalid/unreadable tsconfig.json */
    }
    return parsed;
}

const TS_CONFIG_PRIORITY = new Map([
    ["tsconfig.json", 0],
    ["tsconfig.app.json", 1],
    ["jsconfig.json", 2],
    [".jsconfig", 3],
    ["tsconfig.base.json", 4],
]);

function isTsOrJsConfigName(b) {
    return (
        b === ".jsconfig" ||
        /^(?:ts|js)config(?:\.[^/]+)?\.json$/i.test(b)
    );
}

function expandTsConfigDirVar(raw, cfgDirAbs) {
    if (typeof raw !== "string" || !raw.includes("${configDir}"))
        return raw;
    return raw.replace(/\$\{configDir\}/g, ".");
}

function rebaseTsConfigPathsMap(pathsMap, absFromBase, absToBase) {
    if (!pathsMap || typeof pathsMap !== "object")
        return null;
    const rebased = {};
    for (const [pattern, targets] of Object.entries(pathsMap)) {
        if (!Array.isArray(targets))
            continue;
        rebased[pattern] = targets.map((rawTarget) => {
            if (typeof rawTarget !== "string" || !rawTarget)
                return rawTarget;
            const t = expandTsConfigDirVar(rawTarget, absFromBase);
            if (!t || t.startsWith("/") || t.includes("${"))
                return t;
            if (absFromBase === absToBase)
                return t;
            const trailingSlash = t.endsWith("/");
            const absTarget = resolve(absFromBase, t);
            let rel = relPosix(absToBase, absTarget) || ".";
            if (trailingSlash && rel !== "." && !rel.endsWith("/"))
                rel += "/";
            return rel;
        });
    }
    return rebased;
}

function readTsConfigExtendsList(parsed) {
    if (typeof parsed.extends === "string")
        return [parsed.extends];
    if (Array.isArray(parsed.extends))
        return parsed.extends.filter((x) => typeof x === "string");
    return [];
}

function mergeInheritedTsConfigs(abs, extEntries, parsedCache, resolvedCache, visited) {
    let inheritedBaseAbs = null;
    let inheritedPaths = null;
    let inheritedPathsBaseAbs = null;

    for (const extRaw of extEntries) {
        const extPath = resolveExtendedTsConfigTarget(abs, extRaw);
        if (!extPath) continue;
        const parent = resolveTsConfigChain(extPath, parsedCache, resolvedCache, visited);
        if (!parent) continue;
        if (parent.absBaseUrl)
            inheritedBaseAbs = parent.absBaseUrl;
        if (!parent.paths || typeof parent.paths !== "object")
            continue;
        const targetBase = parent.absBaseUrl ?? dirname(resolve(extPath));
        if (!inheritedPaths) {
            inheritedPaths = { ...parent.paths };
            inheritedPathsBaseAbs = targetBase;
        }
        else {
            const targetAnchor = inheritedPathsBaseAbs ?? targetBase;
            inheritedPaths = { ...inheritedPaths, ...rebaseTsConfigPathsMap(parent.paths, targetBase, targetAnchor) };
        }
    }
    return { inheritedBaseAbs, inheritedPaths, inheritedPathsBaseAbs };
}

function resolveTsConfigChain(filePath, parsedCache, resolvedCache, visited = new Set()) {
    const abs = resolve(filePath);
    if (resolvedCache.has(abs))
        return resolvedCache.get(abs);
    if (visited.has(abs))
        return null;
    visited.add(abs);

    let parsed = parsedCache.get(abs);
    if (parsed === undefined) {
        parsed = readTsConfigFile(abs);
        parsedCache.set(abs, parsed);
    }
    if (!parsed || typeof parsed !== "object")
        return null;

    const extEntries = readTsConfigExtendsList(parsed);
    const { inheritedBaseAbs, inheritedPaths, inheritedPathsBaseAbs } = mergeInheritedTsConfigs(
        abs, extEntries, parsedCache, resolvedCache, visited,
    );
    visited.delete(abs);

    const ownBaseRaw = parsed.compilerOptions?.baseUrl;
    const ownBase = typeof ownBaseRaw === "string" ? expandTsConfigDirVar(ownBaseRaw, dirname(abs)) : null;
    const absBaseUrl = typeof ownBase === "string" ? resolve(dirname(abs), ownBase) : inheritedBaseAbs;
    const effectivePathsAnchor = absBaseUrl ?? dirname(abs);

    let mergedPaths = inheritedPaths
        ? rebaseTsConfigPathsMap(inheritedPaths, inheritedPathsBaseAbs ?? dirname(abs), effectivePathsAnchor)
        : null;
    if (parsed.compilerOptions?.paths && typeof parsed.compilerOptions.paths === "object") {
        const ownPathsExpanded = rebaseTsConfigPathsMap(parsed.compilerOptions.paths, dirname(abs), effectivePathsAnchor);
        mergedPaths = mergedPaths ? { ...mergedPaths, ...ownPathsExpanded } : ownPathsExpanded;
    }

    const result = {
        absBaseUrl,
        baseUrl: absBaseUrl ? (relPosix(dirname(abs), absBaseUrl) || ".") : null,
        paths: mergedPaths,
    };
    resolvedCache.set(abs, result);
    return result;
}

function readTsConfigs(root, repoFiles) {
    const configs = [];
    const seen = new Set();
    const candidates = [...repoFiles];
    for (const dotJsCfg of [join(root, ".jsconfig")]) {
        if (existsSync(dotJsCfg))
            candidates.push(dotJsCfg);
    }
    const parsedCache = new Map();
    const resolvedCache = new Map();

    for (const f of candidates) {
        const b = basename(f);
        if (!isTsOrJsConfigName(b))
            continue;
        const abs = resolve(f);
        if (seen.has(abs))
            continue;
        seen.add(abs);
        const resolvedCfg = resolveTsConfigChain(abs, parsedCache, resolvedCache);
        if (!resolvedCfg)
            continue;
        const dir = relPosix(root, dirname(abs));
        configs.push({
            dir,
            baseUrl: resolvedCfg.baseUrl,
            paths: resolvedCfg.paths,
            _priority: TS_CONFIG_PRIORITY.get(b) ?? 5,
            _name: b,
        });
    }
    configs.sort(
        (a, b) =>
            b.dir.length - a.dir.length ||
            compareUtf16(a.dir, b.dir) ||
            a._priority - b._priority ||
            compareUtf16(a._name, b._name)
    );
    return configs.map(({ dir, baseUrl, paths }) => ({ dir, baseUrl, paths }));
}
function readPackageConfigs(root, repoFiles) {
    const pkgs = [];
    for (const f of repoFiles) {
        if (basename(f) !== "package.json")
            continue;
        try {
            const parsed = JSON.parse(readFileSync(f, "utf8"));
            if (!parsed || typeof parsed !== "object")
                continue;
            const dir = relPosix(root, dirname(f));
            pkgs.push({
                dir,
                name: typeof parsed.name === "string" ? parsed.name : null,
                main: typeof parsed.main === "string" ? parsed.main : null,
                module: typeof parsed.module === "string" ? parsed.module : null,
                types: typeof parsed.types === "string" ? parsed.types : (typeof parsed.typings === "string" ? parsed.typings : null),
                exports: parsed.exports ?? null,
                imports: parsed.imports ?? null,
            });
        }
        catch {
            /* ignore invalid/unreadable package.json */
        }
    }
    pkgs.sort((a, b) => b.dir.length - a.dir.length || compareUtf16(a.dir, b.dir));
    return pkgs;
}
function parseCargoManifest(raw, dirPrefix, out) {
    const pkgSec = /\[package\]([\s\S]*?)(?:\n\[|$)/.exec(raw)?.[1] ?? "";
    const nameM = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(pkgSec);
    let libName = nameM ? nameM[1].replace(/-/g, "_") : null;
    let libDir = dirPrefix ? `${dirPrefix}/src` : "src";
    let libFile = null;

    const libSec = /(?:^|\n)\[lib\]([^\n]*(?:\n[\s\S]*?)?)(?=\n\[|$)/.exec(raw)?.[1];
    if (libSec) {
        const customName = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(libSec)?.[1];
        if (customName)
            libName = customName.replace(/-/g, "_");
        const customPath = /^\s*path\s*=\s*["']([^"']+)["']/m.exec(libSec)?.[1];
        if (customPath) {
            const clean = customPath.replace(/^\.\//, "");
            libFile = dirPrefix ? posix.normalize(`${dirPrefix}/${clean}`) : posix.normalize(clean);
            const d = posix.dirname(libFile);
            libDir = d === "." ? "" : d;
            out.cargoCrateRoots.push(libDir);
            out.cargoCrateRootFiles.add(libFile);
        }
    }
    if (libName) {
        out.cargoCrates.set(libName, libFile ? { dir: libDir, libFile } : libDir);
    }

    for (const secM of raw.matchAll(/(?:^|\n)\[\[(?:bin|example|test|bench)\]\]([^\n]*(?:\n[\s\S]*?)?)(?=\n\[|$)/g)) {
        const customPath = /^\s*path\s*=\s*["']([^"']+)["']/m.exec(secM[1])?.[1];
        if (!customPath)
            continue;
        const clean = customPath.replace(/^\.\//, "");
        const full = dirPrefix ? posix.normalize(`${dirPrefix}/${clean}`) : posix.normalize(clean);
        const d = posix.dirname(full);
        out.cargoCrateRoots.push(d === "." ? "" : d);
        out.cargoCrateRootFiles.add(full);
    }
}

function parseComposerManifest(raw, dirPrefix, out) {
    const parsed = JSON.parse(raw);
    for (const sec of [parsed?.autoload?.["psr-4"], parsed?.["autoload-dev"]?.["psr-4"]]) {
        if (!sec || typeof sec !== "object")
            continue;
        for (const [ns, relDir] of Object.entries(sec)) {
            const firstDir = Array.isArray(relDir) ? relDir[0] : relDir;
            if (typeof firstDir === "string") {
                const trimmed = firstDir.replace(/^\.\//, "");
                out.composerPsr4.push({ prefix: ns, dir: dirPrefix ? `${dirPrefix}/${trimmed}` : trimmed });
            }
        }
    }
}

function pushPyRootWithSrc(dirPrefix, rawPath, out) {
    const cleaned = rawPath.trim().replace(/^\.\//, "").replace(/\/+$/, "");
    if (!cleaned)
        return;
    const joined = dirPrefix ? posix.normalize(`${dirPrefix}/${cleaned}`) : posix.normalize(cleaned);
    if (!joined || joined.startsWith(".."))
        return;
    out.pythonRoots.push(joined);
    out.pythonRoots.push(`${joined}/src`);
}

function parsePyprojectManifest(raw, dirPrefix, out) {
    for (const key of ["pythonpath", "where"]) {
        const m = new RegExp(`^\\s*${key}\\s*=\\s*\\[([^\\]]*)\\]`, "m").exec(raw);
        if (!m)
            continue;
        for (const s of m[1].matchAll(/["']([^"']+)["']/g)) {
            const sub = s[1].replace(/^\.\//, "");
            out.pythonRoots.push(dirPrefix ? `${dirPrefix}/${sub}` : sub);
        }
    }
    for (const fm of raw.matchAll(/\bfrom\s*=\s*["']([^"']+)["']/g)) {
        const sub = fm[1].replace(/^\.\//, "");
        out.pythonRoots.push(dirPrefix ? `${dirPrefix}/${sub}` : sub);
    }
    // Parse `[tool.uv.sources]` and Poetry `[tool.poetry.dependencies]` `{ path = "..." }` local packages
    for (const secRe of [
        /\[tool\.uv\.sources\]([\s\S]*?)(?=\n\[|$)/g,
        /\[tool\.poetry(?:\.group\.[^.\]]+)?\.dependencies\]([\s\S]*?)(?=\n\[|$)/g,
    ]) {
        for (const sec of raw.matchAll(secRe)) {
            for (const pm of sec[1].matchAll(/\bpath\s*=\s*["']([^"']+)["']/g)) {
                pushPyRootWithSrc(dirPrefix, pm[1], out);
            }
        }
    }
}

const CMAKE_INC_KEYWORDS = new Set(["PUBLIC", "PRIVATE", "INTERFACE", "SYSTEM", "BEFORE", "AFTER"]);

function parseCMakeManifest(raw, dirPrefix, out) {
    for (const m of raw.matchAll(/\b(include_directories|target_include_directories)\s*\(([^)]*)\)/gi)) {
        const directive = m[1].toLowerCase();
        const tokens = m[2].replace(/#.*$/gm, "").trim().split(/\s+/).map((t) => t.replace(/^["']|["']$/g, "")).filter(Boolean);
        const start = directive === "target_include_directories" ? 1 : 0;
        for (let i = start; i < tokens.length; i++) {
            let tok = tokens[i];
            if (CMAKE_INC_KEYWORDS.has(tok.toUpperCase()))
                continue;
            tok = tok.replace(/^\$\{CMAKE_CURRENT_SOURCE_DIR\}\/?/i, "").replace(/^\$\{PROJECT_SOURCE_DIR\}\/?/i, "");
            if (!tok || tok.includes("$") || tok.includes("<") || tok.startsWith("-"))
                continue;
            const norm = dirPrefix ? posix.normalize(`${dirPrefix}/${tok}`) : posix.normalize(tok);
            if (norm && !norm.startsWith(".."))
                out.cIncludeDirs.push(norm === "." ? "" : norm);
        }
    }
}

function parseSwiftManifest(raw, dirPrefix, out) {
    for (const tm of raw.matchAll(/\.(?:executableT|t)arget\s*\(\s*name\s*:\s*"([^"]+)"([^)]*)\)/g)) {
        const name = tm[1];
        const pathM = /path\s*:\s*"([^"]+)"/.exec(tm[2]);
        const relT = pathM ? pathM[1] : `Sources/${name}`;
        out.swiftTargets.set(name, dirPrefix ? `${dirPrefix}/${relT}` : relT);
    }
}

function parseRemappingsManifest(raw, dirPrefix, out) {
    for (const line of raw.split(/\r?\n/)) {
        const eq = line.indexOf("=");
        if (eq <= 0)
            continue;
        const prefix = line.slice(0, eq).trim();
        const target = line.slice(eq + 1).trim();
        if (prefix && target)
            out.foundryRemappings.push({ prefix, target: dirPrefix ? `${dirPrefix}/${target}` : target });
    }
}

function parseFoundryManifest(raw, dirPrefix, out) {
    const m = /^\s*remappings\s*=\s*\[([^\]]*)\]/m.exec(raw);
    if (!m)
        return;
    for (const s of m[1].matchAll(/["']([^"'=]+)=([^"']+)["']/g)) {
        const target = s[2].trim();
        out.foundryRemappings.push({ prefix: s[1].trim(), target: dirPrefix ? `${dirPrefix}/${target}` : target });
    }
}

const ECOSYSTEM_MANIFEST_PARSERS = {
    "Cargo.toml": parseCargoManifest,
    "composer.json": parseComposerManifest,
    "pyproject.toml": parsePyprojectManifest,
    "Package.swift": parseSwiftManifest,
    "pubspec.yaml": (raw, dirPrefix, out) => {
        const m = /^\s*name\s*:\s*([A-Za-z0-9_]+)\s*$/m.exec(raw);
        if (m)
            out.dartPackages.set(m[1], dirPrefix || ".");
    },
    "remappings.txt": parseRemappingsManifest,
    "foundry.toml": parseFoundryManifest,
    "CMakeLists.txt": parseCMakeManifest,
};

function emptyEcoManifests() {
    return {
        cargoCrates: new Map(),
        cargoCrateRoots: [],
        cargoCrateRootFiles: new Set(),
        composerPsr4: [],
        pythonRoots: [],
        swiftTargets: new Map(),
        dartPackages: new Map(),
        foundryRemappings: [],
        cIncludeDirs: [],
    };
}

function readEcosystemManifests(root, repoFiles) {
    const out = emptyEcoManifests();
    for (const f of repoFiles) {
        const parser = ECOSYSTEM_MANIFEST_PARSERS[basename(f)];
        if (!parser)
            continue;
        const dirRel = relPosix(root, dirname(f));
        const dirPrefix = dirRel === "." || dirRel === "" ? "" : dirRel;
        try {
            parser(readFileSync(f, "utf8"), dirPrefix, out);
        }
        catch {
            /* skip unreadable manifest */
        }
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
    const seen = new Set();
    const hashParts = [];

    for (const f of configFiles) {
        const abs = resolve(f);
        const rel = excludeAbs && abs === excludeAbs ? ".git/info/exclude" : relPosix(absRoot, abs);
        if (!rel || seen.has(rel))
            continue;
        try {
            let raw = configContents.get(abs);
            let snap = configSnapshots[rel];
            if (raw === undefined || !snap) {
                const st = statSync(abs);
                if (!st.isFile())
                    continue;
                raw = readFileSync(abs, "utf8");
                const hash = contentHash(raw);
                configContents.set(abs, raw);
                snap = [st.size, st.mtimeMs, hash];
                if (rel === ".git/info/exclude" || !rel.startsWith("..")) {
                    configSnapshots[rel] = snap;
                }
            }
            hashParts.push(`${rel}:${snap[2]}`);
            seen.add(rel);
        }
        catch {
            /* ignore absent/unreadable config */
        }
    }
    hashParts.sort(compareUtf16);
    return { configFiles, configContents, configSnapshots, hashParts };
}

function readMarkdownDocsBundle(root, includeDocs, opts = {}) {
    const absRoot = resolve(root);
    const mdFiles = collectMarkdownDocFiles(absRoot, undefined, opts);
    const docSnapshots = {};
    const markdownDocs = [];
    const hashItems = [];
    for (const { relPath, absPath } of mdFiles) {
        try {
            const st = statSync(absPath);
            if (!st.isFile())
                continue;
            const raw = readFileSync(absPath, "utf8");
            const hash = contentHash(raw);
            docSnapshots[relPath] = [st.size, st.mtimeMs, hash];
            if (includeDocs !== false) {
                hashItems.push([relPath, hash]);
                markdownDocs.push({ relPath, absPath, content: raw, hash });
            }
        }
        catch {
            /* ignore unreadable doc */
        }
    }
    const docsDigest = includeDocs === false
        ? "disabled"
        : hashItems.length === 0
            ? "empty"
            : contentHash(hashItems.map(([rel, hash]) => `${rel}\0${hash}`).join("\n"));
    return { docsDigest, docSnapshots, markdownDocs };
}

const ECO_MANIFEST_NAMES = new Set([
    "Cargo.toml",
    "composer.json",
    "pyproject.toml",
    "Package.swift",
    "pubspec.yaml",
    "remappings.txt",
    "foundry.toml",
    "CMakeLists.txt",
]);

function readAllManifestInputs(root, repoFiles) {
    const goFiles = [];
    const tsConfigFiles = [];
    const pkgJsonFiles = [];
    const ecoFiles = [];
    for (let i = 0; i < repoFiles.length; i++) {
        const f = repoFiles[i];
        const b = basename(f);
        if (b === "go.work" || b === "go.mod")
            goFiles.push(f);
        else if (isTsOrJsConfigName(b))
            tsConfigFiles.push(f);
        else if (b === "package.json")
            pkgJsonFiles.push(f);
        else if (ECO_MANIFEST_NAMES.has(b))
            ecoFiles.push(f);
    }
    return {
        goModules: goFiles.length ? readGoModules(root, goFiles) : [],
        tsConfigs: readTsConfigs(root, tsConfigFiles),
        packageConfigs: pkgJsonFiles.length ? readPackageConfigs(root, pkgJsonFiles) : [],
        ecoManifests: ecoFiles.length
            ? readEcosystemManifests(root, ecoFiles)
            : emptyEcoManifests(),
    };
}

export function resolverConfigHash(root, repoFiles, scopes, goModules, opts = {}) {
    const bundle = opts.bundle ?? readResolverConfigBundle(root, repoFiles, scopes, opts.outDir);
    return contentHash(JSON.stringify({ schema: RESOLVER_SCHEMA_VERSION, scopes, goModules, configFiles: bundle.hashParts }));
}

/** Recompute the canonical resolver `config_hash` for `dir` against an extracted node set. */
export function computeRepoConfigHash(dir, nodes, opts = {}) {
    const root = resolve(dir);
    const outDir = contextDirFor(root, opts.contextDir);
    let walked = opts.walked;
    if (!Array.isArray(walked)) {
        const walkCfg = readWalkConfig(root, opts.contextDir);
        walked = walkDir(root, walkCfg.includeDirs, {
            followSubmodules: walkCfg.followSubmodules,
            followNestedRepos: walkCfg.followNestedRepos,
        });
    }
    const onlyDirs = opts.onlyDirs && opts.onlyDirs.size > 0 ? opts.onlyDirs : undefined;
    const repoFiles = filterByOnlyDirs(walked, root, onlyDirs);
    const discoveredScopes = discoverScopes(root, repoFiles, opts.contextDir);
    const scopes = applyMinSubstanceGuard(discoveredScopes, nodes);
    const goModules = readGoModules(root, walked);
    return resolverConfigHash(root, walked, scopes, goModules, { outDir });
}

const CLASSLIKE_KINDS = new Set(["class", "interface", "trait", "struct"]);
const SUPPORTED_STEM_EXT_RE = /\.(?:d\.(?:ts|mts|cts)|tsx|jsx|mts|cts|ts|mjs|cjs|js|pyi|py|go|java|kt|kts|swift|php|r|rs|c|h|cpp|cc|cxx|hpp|hh|hxx|h\+\+|c\+\+|inl|ipp|tpp|ixx|rb|cs|scala|sc|ex|exs|sol|ml|mli|zig|dart|clj|cljs|cljc|bb|nix|lua|luau|vue|svelte|astro|sh|bash|zsh|sql|tf|tfvars|hcl|proto|graphql|gql|m|mm|hs|gleam|cu|cuh)$/i;

const BARREL_LEAF_STEMS = new Set(["index", "__init__", "init", "mod"]);

function addRelativeSpecifierDepKeys(keys, clean, sourceFile) {
    const baseDir = posix.dirname(toPosixPath(sourceFile));
    const joined = baseDir === "." ? clean : `${baseDir}/${clean}`;
    const normalized = posix.normalize(joined).replace(/\/+$/, "");
    if (!normalized || normalized === "." || normalized === "..") {
        for (const barrel of BARREL_LEAF_STEMS)
            keys.add(`spec_rel:${barrel}`);
        return;
    }
    const relNoExt = normalized.replace(SUPPORTED_STEM_EXT_RE, "").replace(/^\.\//, "").toLowerCase();
    if (!relNoExt)
        return;
    keys.add(`spec_rel:${relNoExt}`);
    const slash = relNoExt.lastIndexOf("/");
    const leaf = slash >= 0 ? relNoExt.slice(slash + 1) : relNoExt;
    if (slash > 0 && BARREL_LEAF_STEMS.has(leaf))
        keys.add(`spec_rel:${relNoExt.slice(0, slash)}`);
}

function addNamedSpecifierDepKeys(keys, clean, prefix) {
    const noExt = clean.replace(SUPPORTED_STEM_EXT_RE, "");
    const parts = noExt.split("/").filter(Boolean);
    if (parts.length === 0)
        return;
    const last = parts[parts.length - 1].toLowerCase();
    if (BARREL_LEAF_STEMS.has(last) && parts.length >= 2) {
        const parent = parts[parts.length - 2].toLowerCase();
        keys.add(`${prefix}${parent}/${last}`);
        keys.add(`${prefix}${parent}`);
    }
    else {
        keys.add(`${prefix}${last}`);
    }
    if (!clean.includes("/") && noExt.includes(".")) {
        const dotTail = noExt.replace(/^\.+/, "").split(".").filter(Boolean).pop()?.toLowerCase();
        if (dotTail && dotTail !== last)
            keys.add(`${prefix}${dotTail}`);
    }
}

function addSpecifierStemDepKeys(keys, specifier, prefix = "spec_stem:", sourceFile = null) {
    if (!specifier || typeof specifier !== "string")
        return;
    const clean = specifier.split(/[?#]/)[0].replace(/\\/g, "/").replace(/\/+$/, "");
    if (!clean)
        return;
    const isRelPath = clean === "." || clean === ".." || clean.startsWith("./") || clean.startsWith("../");
    if (isRelPath && sourceFile) {
        addRelativeSpecifierDepKeys(keys, clean, sourceFile);
        return;
    }
    addNamedSpecifierDepKeys(keys, clean, prefix);
}

function addFilePathStemDepKeys(keys, filePath) {
    if (!filePath)
        return;
    const posixPath = toPosixPath(filePath);
    const noExt = posixPath.replace(SUPPORTED_STEM_EXT_RE, "").replace(/\.[^./]+$/, "");
    const relNoExt = noExt.replace(/^\.\//, "").toLowerCase();
    if (relNoExt)
        keys.add(`spec_rel:${relNoExt}`);
    const parts = noExt.split("/").filter(Boolean);
    if (parts.length === 0)
        return;
    const last = parts[parts.length - 1].toLowerCase();
    if ((last === "index" || last === "__init__" || last === "init" || last === "mod") && parts.length >= 2) {
        const parent = parts[parts.length - 2].toLowerCase();
        keys.add(`spec_rel:${parts.slice(0, -1).join("/").toLowerCase()}`);
        keys.add(`spec_stem:${parent}/${last}`);
        keys.add(`spec_stem:${parent}`);
    }
    else {
        keys.add(`spec_stem:${last}`);
    }
}

function recordNodeSymbolDeps(n, depsByPath) {
    if (isArtifactNode(n))
        return;
    const s = ensureMapSet(depsByPath, n.path);
    if (n.path.endsWith(".go"))
        s.add(`dir:${posix.dirname(toPosixPath(n.path))}`);
    if (n.path.endsWith(".luau") || n.luauMode) {
        s.add("lang:luau");
        const b = basename(n.path).toLowerCase();
        if (b === "init.luau" || b === "index.luau" || b === "init.lua")
            s.add("luau_barrel");
    }
    if (CLASSLIKE_KINDS.has(n.kind) && n.name)
        s.add(`class:${n.name.toLowerCase()}`);
}

function recordRawEdgeSymbolDeps(e, depsByPath) {
    const p = e.file;
    const s = ensureMapSet(depsByPath, p);
    if (e.relation === "imports" || e.relation === "reexports") {
        if (e.relation === "reexports") {
            s.add(`barrel:${p}`);
            if (p.endsWith(".luau") || p.endsWith(".lua"))
                s.add("luau_barrel");
        }
        if (e.specifier)
            addSpecifierStemDepKeys(s, e.specifier, "spec_stem:", p);
        if (e.fallbackSpecifier)
            addSpecifierStemDepKeys(s, e.fallbackSpecifier, "spec_stem:", p);
    }
    if (!e.name)
        return;
    const lower = e.name.toLowerCase();
    if (e.relation === "extends" || e.relation === "implements") {
        s.add(`sym:${lower}`);
        s.add(`impl_of:${lower}`);
    }
    else if (e.recvType) {
        const rt = e.recvType.toLowerCase();
        s.add(`type_user:${rt}`);
        s.add(`sym:${rt}`);
        if (!GENERIC_MEMBER_NAMES.has(lower))
            s.add(`sym:${lower}`);
    }
    else if (!e.viaMember || (lower.length >= 4 && !GENERIC_MEMBER_NAMES.has(lower))) {
        s.add(`sym:${lower}`);
    }
}

function populateTargetNodeSymbolDeps(nodes, targetPaths, nodePathById, nodesByPath, pathById, depsByPath) {
    if (targetPaths && nodePathById && nodesByPath) {
        for (const p of targetPaths) {
            const list = nodesByPath.get(p);
            if (!list)
                continue;
            for (let i = 0; i < list.length; i++)
                recordNodeSymbolDeps(list[i], depsByPath);
        }
        return;
    }
    for (const n of nodes) {
        if (!nodePathById)
            pathById.set(n.id, n.path ?? "");
        if (!targetPaths || targetPaths.has(n.path))
            recordNodeSymbolDeps(n, depsByPath);
    }
}

function buildSymbolDepsByPath(nodes, rawEdges, resolvedEdges, targetPaths = null, nodePathById = null, nodesByPath = null) {
    const pathById = nodePathById ?? new Map();
    const depsByPath = new Map();
    populateTargetNodeSymbolDeps(nodes, targetPaths, nodePathById, nodesByPath, pathById, depsByPath);
    for (const e of rawEdges) {
        if (e.file && (!targetPaths || targetPaths.has(e.file)))
            recordRawEdgeSymbolDeps(e, depsByPath);
    }
    for (const e of resolvedEdges) {
        if (ARTIFACT_LINK_RELATIONS.has(e.relation))
            continue;
        const srcPath = pathById.get(e.source);
        const tgtPath = pathById.get(e.target);
        if (!srcPath || !tgtPath || srcPath === tgtPath)
            continue;
        if (!targetPaths || targetPaths.has(srcPath))
            ensureMapSet(depsByPath, srcPath).add(`file:${tgtPath}`);
    }
    return depsByPath;
}

const SYM_DEP_BUCKETS = [4, 16, 64, 256];
const SYM_DEP_PLACEHOLDERS = new Map(SYM_DEP_BUCKETS.map((sz) => [sz, Array.from({ length: sz }, () => "?").join(",")]));

function pickSymDepBucket(n) {
    if (n <= 4) return 4;
    if (n <= 16) return 16;
    if (n <= 64) return 64;
    return 256;
}

function querySymbolDepSources(store, depKeys) {
    const out = new Set();
    const list = [...depKeys];
    for (let off = 0; off < list.length; off += 256) {
        const slice = list.slice(off, off + 256);
        const bucket = pickSymDepBucket(slice.length);
        const rows = prepareStmt(
            store,
            `SELECT DISTINCT source_path FROM symbol_deps WHERE dep_key IN (${SYM_DEP_PLACEHOLDERS.get(bucket)})`,
        ).all(...padBucketArgs(slice, bucket));
        for (const r of rows)
            out.add(r.source_path);
    }
    return out;
}

function querySymbolDepKeysForSources(store, sourcePaths) {
    const bySource = new Map();
    const list = [...sourcePaths];
    for (let off = 0; off < list.length; off += 256) {
        const slice = list.slice(off, off + 256);
        const bucket = pickSymDepBucket(slice.length);
        const rows = prepareStmt(
            store,
            `SELECT source_path, dep_key FROM symbol_deps WHERE source_path IN (${SYM_DEP_PLACEHOLDERS.get(bucket)})`,
        ).all(...padBucketArgs(slice, bucket));
        for (const r of rows) {
            let s = bySource.get(r.source_path);
            if (!s) {
                s = new Set();
                bySource.set(r.source_path, s);
            }
            s.add(r.dep_key);
        }
    }
    return bySource;
}

function recordNodeSeedKeys(n, seedKeys) {
    if (!n)
        return false;
    const isLuau = Boolean(n.path?.endsWith(".luau") || n.luauMode);
    if (isFileLikeNode(n) || !n.name)
        return isLuau;
    const lower = n.name.toLowerCase();
    seedKeys.add(`sym:${lower}`);
    const sepIdx = Math.max(lower.lastIndexOf("."), lower.lastIndexOf(":"), lower.lastIndexOf("#"));
    if (sepIdx >= 0)
        seedKeys.add(`sym:${lower.slice(sepIdx + 1)}`);
    if (n.owner)
        seedKeys.add(`type_user:${n.owner.toLowerCase()}`);
    if (CLASSLIKE_KINDS.has(n.kind)) {
        seedKeys.add(`type_user:${lower}`);
        seedKeys.add(`impl_of:${lower}`);
    }
    return isLuau;
}

function collectPriorDirtyNodeSeeds(store, dirtyOrDeleted, priorNodes, priorNodesByPath, seedKeys) {
    let touchesLuau = false;
    const recordList = (list) => {
        for (let i = 0; i < list.length; i++) {
            if (recordNodeSeedKeys(list[i], seedKeys))
                touchesLuau = true;
        }
    };
    if (priorNodesByPath) {
        for (const p of dirtyOrDeleted) {
            const list = priorNodesByPath.get(p);
            if (list) recordList(list);
        }
        return touchesLuau;
    }
    if (dirtyOrDeleted.size <= 32) {
        for (const p of dirtyOrDeleted)
            recordList(queryNodesByPathFromSqlite(store, p));
        return touchesLuau;
    }
    for (const n of priorNodes) {
        if (dirtyOrDeleted.has(n.path) && recordNodeSeedKeys(n, seedKeys))
            touchesLuau = true;
    }
    return touchesLuau;
}

function collectEdgeSeedHints(store, dirtyOrDeleted, dirtyEntries, seedKeys) {
    if (dirtyOrDeleted.size > 0) {
        for (const keys of querySymbolDepKeysForSources(store, dirtyOrDeleted).values()) {
            for (const k of keys) {
                if (k.startsWith("impl_of:"))
                    seedKeys.add(`type_user:${k.slice("impl_of:".length)}`);
            }
        }
    }
    for (const entry of Object.values(dirtyEntries)) {
        for (const e of entry?.rawEdges ?? []) {
            if ((e.relation === "extends" || e.relation === "implements") && e.name)
                seedKeys.add(`type_user:${e.name.toLowerCase()}`);
        }
    }
}

function collectInitialDirtySeedKeys(store, dirtyOrDeleted, priorNodes, dirtyNodes, dirtyEntries, seedKeys, priorNodesByPath = null) {
    let touchesLuau = false;
    for (const p of dirtyOrDeleted) {
        seedKeys.add(`file:${p}`);
        if (p.endsWith(".go")) seedKeys.add(`dir:${posix.dirname(toPosixPath(p))}`);
        if (p.endsWith(".luau") || p.endsWith(".lua")) touchesLuau = true;
        addFilePathStemDepKeys(seedKeys, p);
    }
    if (collectPriorDirtyNodeSeeds(store, dirtyOrDeleted, priorNodes, priorNodesByPath, seedKeys))
        touchesLuau = true;
    for (const n of dirtyNodes) {
        if (recordNodeSeedKeys(n, seedKeys))
            touchesLuau = true;
    }
    collectEdgeSeedHints(store, dirtyOrDeleted, dirtyEntries, seedKeys);
    return touchesLuau;
}

function expandBarrelConeHops(store, initialFrontier, dirtyOrDeleted, currentPathSet, conePaths) {
    let frontier = initialFrontier;
    const visitedBarrels = new Set(dirtyOrDeleted);
    for (let hop = 0; hop < 6 && frontier.length > 0; hop++) {
        const depMap = querySymbolDepKeysForSources(store, frontier);
        const nextKeys = new Set();
        for (const [src, keys] of depMap) {
            if (visitedBarrels.has(src))
                continue;
            if (keys.has(`barrel:${src}`) || keys.has("luau_barrel")) {
                visitedBarrels.add(src);
                nextKeys.add(`file:${src}`);
            }
        }
        if (nextKeys.size === 0)
            break;
        const nextFrontier = [];
        for (const depSrc of querySymbolDepSources(store, nextKeys)) {
            if (currentPathSet.has(depSrc) && !conePaths.has(depSrc)) {
                conePaths.add(depSrc);
                nextFrontier.push(depSrc);
            }
        }
        frontier = nextFrontier;
    }
}

function addContextPathCandidate(target, currentPathSet, expandedCtx, contextPaths, nextFrontier) {
    if (currentPathSet.has(target) && !expandedCtx.has(target)) {
        expandedCtx.add(target);
        contextPaths.add(target);
        nextFrontier.add(target);
    }
}

function stepContextFrontierHop(store, ctxFrontier, currentPathSet, expandedCtx, contextPaths) {
    const depMap = querySymbolDepKeysForSources(store, ctxFrontier);
    const classLookupKeys = new Set();
    const nextFrontier = new Set();
    let foundLuau = false;
    for (const [src, keys] of depMap) {
        if (src.endsWith(".luau") || keys.has("lang:luau"))
            foundLuau = true;
        for (const k of keys) {
            if (k.startsWith("file:")) {
                addContextPathCandidate(k.slice(5), currentPathSet, expandedCtx, contextPaths, nextFrontier);
            }
            else if (k.startsWith("impl_of:") || k.startsWith("type_user:") || k.startsWith("class:")) {
                const cls = k.slice(k.indexOf(":") + 1);
                classLookupKeys.add(`class:${cls}`);
                classLookupKeys.add(`impl_of:${cls}`);
            }
        }
    }
    if (classLookupKeys.size > 0) {
        for (const clsPath of querySymbolDepSources(store, classLookupKeys))
            addContextPathCandidate(clsPath, currentPathSet, expandedCtx, contextPaths, nextFrontier);
    }
    return { nextFrontier, foundLuau };
}

function computeDirtyConeAndContext(store, dirtyPaths, deletedPaths, priorNodes, dirtyNodes, dirtyEntries, currentPathSet, priorNodesByPath = null) {
    const dirtyOrDeleted = new Set([...dirtyPaths, ...deletedPaths]);
    const conePaths = new Set(dirtyPaths);
    const seedKeys = new Set();
    let touchesLuau = collectInitialDirtySeedKeys(store, dirtyOrDeleted, priorNodes, dirtyNodes, dirtyEntries, seedKeys, priorNodesByPath);

    // 1-hop dependents (+ propagate through re-export barrels up to 3 hops so barrel chains stay sound)
    const barrelFrontier = [];
    for (const src of querySymbolDepSources(store, seedKeys)) {
        if (!currentPathSet.has(src))
            continue;
        conePaths.add(src);
        barrelFrontier.push(src);
    }
    if (barrelFrontier.length > 0)
        expandBarrelConeHops(store, barrelFrontier, dirtyOrDeleted, currentPathSet, conePaths);

    // Expand contextPaths for buildResolutionIndex (transitive imports/reexports + class ancestors + luau)
    const contextPaths = new Set(conePaths);
    let ctxFrontier = new Set(conePaths);
    const expandedCtx = new Set(conePaths);
    for (let hop = 0; hop < 6 && ctxFrontier.size > 0; hop++) {
        const step = stepContextFrontierHop(store, ctxFrontier, currentPathSet, expandedCtx, contextPaths);
        if (step.foundLuau)
            touchesLuau = true;
        ctxFrontier = step.nextFrontier;
    }

    if (touchesLuau) {
        for (const luauFile of querySymbolDepSources(store, ["lang:luau"])) {
            if (currentPathSet.has(luauFile))
                contextPaths.add(luauFile);
        }
    }
    return { conePaths, contextPaths };
}

function updateSymbolDepsInTx(store, depsByPath, replaceAll, deletePaths = []) {
    let hadExisting = false;
    if (replaceAll) {
        hadExisting = Boolean(store.db.prepare("SELECT 1 FROM symbol_deps LIMIT 1").get());
        if (hadExisting)
            store.db.exec("DROP INDEX IF EXISTS idx_symbol_deps_dep; DELETE FROM symbol_deps;");
    }
    else {
        const delStmt = prepareStmt(store, "DELETE FROM symbol_deps WHERE source_path = ?");
        for (const p of deletePaths)
            delStmt.run(p);
        for (const p of depsByPath.keys())
            delStmt.run(p);
    }
    const batch = createBatchInserter(store, "INSERT OR IGNORE INTO symbol_deps(source_path, dep_key)", 2, replaceAll ? 2000 : 32);
    for (const [src, keys] of depsByPath) {
        for (const k of keys)
            batch.push(src, k);
    }
    batch.flush();
    if (replaceAll) {
        store.db.exec("CREATE INDEX IF NOT EXISTS idx_symbol_deps_dep ON symbol_deps(dep_key);");
    }
    setSqliteMeta(store, "symbol_deps_ready", "1");
}
function computeFileSymbolCounts(nodes) {
    const countsByPath = new Map();
    for (const n of nodes) {
        if (!n?.path || isArtifactNode(n))
            continue;
        if (!countsByPath.has(n.path))
            countsByPath.set(n.path, 0);
        if (n.kind !== "file")
            countsByPath.set(n.path, countsByPath.get(n.path) + 1);
    }
    return [...countsByPath.entries()]
        .sort((a, b) => compareUtf16(a[0], b[0]))
        .map(([path, symbols]) => ({ path, symbols }));
}

function recordBuildStatsAndHistory(root, outDir, built, sortedLanguages) {
    const { nodes, edges } = built;
    const nodeCount = built.nodeCount ?? nodes.length;
    patchStats(root, {
        dirty: false,
        staleCount: 0,
        syncing: false,
        syncedAt: new Date().toISOString(),
        nodeCount,
        edgeCount: built.edgeCount ?? (edges?.length ?? 0),
        languages: sortedLanguages,
        totalCount: nodeCount,
    });
    if (existsSync(join(root, ".git")) && !existsSync(join(outDir, CACHE_DIR, "git-history.json"))) {
        try {
            analyzeGitHistory(root, outDir);
        }
        catch {
            /* best-effort co-change cache warm */
        }
    }
}

function finalizeGraphBuildOutput(root, outDir, opts, built, sortedLanguages) {
    const { graph, nodes, edges } = built;
    let cardStats = { written: 0, pruned: 0, files: [] };
    if (!opts.graphOnly) {
        if (opts.cards === true) {
            ensureSearchable(root, outDir);
            cardStats = writeCards(graph, outDir);
            writeIndex(outDir, cardStats.files, graph);
        }
        else {
            writeIndex(outDir, computeFileSymbolCounts(nodes), graph);
        }
        if (!opts.contextDir)
            recordBuildStatsAndHistory(root, outDir, built, sortedLanguages);
    }
    if (built.byKind && built.byRelation) {
        return { cardsWritten: cardStats.written, byKind: built.byKind, byRelation: built.byRelation };
    }
    const byKind = {};
    for (const n of nodes)
        byKind[n.kind] = (byKind[n.kind] ?? 0) + 1;
    const byRelation = {};
    for (const e of edges ?? [])
        byRelation[e.relation] = (byRelation[e.relation] ?? 0) + 1;
    return { cardsWritten: cardStats.written, byKind, byRelation };
}
const MAX_PRIOR_NODES_CACHE = 1;
const priorNodesCache = new Map();
const MAX_RESOLVED_ENV_CACHE = 2;
const resolvedEnvCache = new Map();
registerGraphCacheClearer((outDir, opts) => {
    if (opts?.keepPriorNodes)
        return;
    if (outDir !== undefined && outDir !== null) {
        const k = resolve(outDir);
        priorNodesCache.delete(k);
        resolvedEnvCache.delete(k);
    }
    else {
        priorNodesCache.clear();
        resolvedEnvCache.clear();
    }
});

function buildNodePathMap(nodes) {
    const m = new Map();
    for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        m.set(n.id, n.path ?? "");
    }
    return m;
}

function setCachedPriorNodes(outDir, graphVersion, nodes, nodePathById = null, nodesByPath = null) {
    const key = resolve(outDir);
    if (!priorNodesCache.has(key) && priorNodesCache.size >= MAX_PRIOR_NODES_CACHE) {
        const oldest = priorNodesCache.keys().next().value;
        if (oldest !== undefined)
            priorNodesCache.delete(oldest);
    }
    priorNodesCache.delete(key);
    priorNodesCache.set(key, {
        graphVersion,
        nodes,
        nodePathById,
        nodesByPath,
    });
}

function getOrLoadCachedPriorNodes(outDir, sqliteStore, graphVersion) {
    const key = resolve(outDir);
    const cached = priorNodesCache.get(key);
    if (cached && cached.graphVersion === graphVersion) {
        priorNodesCache.delete(key);
        priorNodesCache.set(key, cached);
        cached.nodePathById ??= buildNodePathMap(cached.nodes);
        return { nodes: cached.nodes, nodePathById: cached.nodePathById, nodesByPath: cached.nodesByPath ?? null };
    }
    const gEntry = peekGraphCache(key);
    if (gEntry && gEntry.graphVersion === graphVersion && Array.isArray(gEntry.value?.nodes)) {
        const g = gEntry.value;
        const nodes = g.nodes;
        const nodePathById = buildNodePathMap(nodes);
        return { nodes, nodePathById, nodesByPath: g._nodesByPath ?? null };
    }
    const nodes = readGraphNodesFromSqlite(sqliteStore);
    const nodePathById = buildNodePathMap(nodes);
    setCachedPriorNodes(key, graphVersion, nodes, nodePathById, null);
    return { nodes, nodePathById, nodesByPath: null };
}

registerExternalNodesLookup((absDir, graphVersion) => {
    const cached = priorNodesCache.get(absDir);
    if (cached && cached.graphVersion === graphVersion) {
        cached.nodePathById = null;
        cached.nodesByPath = null;
        return cached.nodes;
    }
    return null;
});

registerGraphLoadedHook((absDir) => {
    priorNodesCache.delete(absDir);
    const env = resolvedEnvCache.get(absDir);
    if (env?.configBundle?.configContents) {
        env.configBundle.configContents = new Map();
    }
});

function setCachedResolvedEnv(outDir, env) {
    const key = resolve(outDir);
    if (!resolvedEnvCache.has(key) && resolvedEnvCache.size >= MAX_RESOLVED_ENV_CACHE) {
        const oldest = resolvedEnvCache.keys().next().value;
        if (oldest !== undefined)
            resolvedEnvCache.delete(oldest);
    }
    resolvedEnvCache.delete(key);
    resolvedEnvCache.set(key, env);
}

function dedupeAndSortEdges(primaryEdges, secondaryEdges) {
    if (!secondaryEdges || secondaryEdges.length === 0)
        return primaryEdges;
    const seen = new Set();
    const out = [];
    for (let i = 0; i < primaryEdges.length; i++) {
        const e = primaryEdges[i];
        const k = `${e.source}\0${e.relation}\0${e.target}`;
        if (!seen.has(k)) {
            seen.add(k);
            out.push(e);
        }
    }
    for (let i = 0; i < secondaryEdges.length; i++) {
        const e = secondaryEdges[i];
        const k = `${e.source}\0${e.relation}\0${e.target}`;
        if (!seen.has(k)) {
            seen.add(k);
            out.push(e);
        }
    }
    return out.sort(edgeOrder);
}

function readBuildDbMeta(sqliteStore) {
    try {
        return {
            vocabReady: getSqliteMeta(sqliteStore, "vocab_ready") === "1" || Boolean(getSqliteMeta(sqliteStore, "vocab_json")),
            depsReady: getSqliteMeta(sqliteStore, "symbol_deps_ready") === "1",
            stampMatch: getSqliteMeta(sqliteStore, "extractor_stamp") === (extractorStamp() ?? ""),
            docsHash: getSqliteMeta(sqliteStore, "docs_hash"),
            artifactsHash: getSqliteMeta(sqliteStore, "artifacts_hash"),
            graphHash: getSqliteMeta(sqliteStore, "graph_hash"),
            graphVersion: Number(getSqliteMeta(sqliteStore, "graph_version") ?? 0),
            wiringDirty: getSqliteMeta(sqliteStore, "wiring_dirty") === "1",
            legacyCleaned: getSqliteMeta(sqliteStore, "legacy_cleaned") === "1",
        };
    }
    catch {
        return {
            vocabReady: false,
            depsReady: false,
            stampMatch: false,
            docsHash: null,
            artifactsHash: null,
            graphHash: null,
            graphVersion: 0,
            wiringDirty: false,
            legacyCleaned: false,
        };
    }
}

function wiringDiskMatchesHash(outDir, dbGraphHash) {
    if (!dbGraphHash)
        return false;
    try {
        return contentHash(readFileSync(wiringPath(outDir), "utf8")) === dbGraphHash;
    }
    catch {
        return false;
    }
}

function buildInMemoryFingerprintEntries(existingFp, upserts, mtimeUpdates, deletedPaths) {
    if (!existingFp?.files || typeof existingFp.files !== "object")
        return null;
    const out = { ...existingFp.files };
    for (const del of deletedPaths ?? []) {
        delete out[del];
    }
    for (const u of mtimeUpdates ?? []) {
        if (u?.rel)
            out[u.rel] = [u.size ?? 0, u.mtimeMs ?? 0, u.hash ?? ""];
    }
    for (const [rel, entry] of Object.entries(upserts ?? {})) {
        if (entry)
            out[rel] = [entry.size ?? 0, entry.mtimeMs ?? 0, entry.hash ?? ""];
    }
    return out;
}

function runUnchangedSqliteBuild(ctx) {
    const { prior, sqliteStore, dbMeta, exportWiring, outDir, root, docsDirty, mtimeDirty, mtimeUpdates, configHash, configBundle, docsBundle, artifactBundle, onlyDirs, extensions, preWalkDirMtimes, errors } = ctx;
    if ((exportWiring || !ctx.graphOnly) && prior.edges === null) {
        prior.edges = readGraphEdgesFromSqlite(sqliteStore) ?? [];
    }
    if (docsDirty) {
        if (prior.edges === null)
            prior.edges = [];
        try {
            writeAskIndex(outDir, prior, {
                dirtyPaths: [],
                deletedPaths: [],
                root,
                alreadySorted: true,
                docsDigest: docsBundle.docsDigest,
                markdownDocs: docsBundle.markdownDocs,
            });
        }
        catch (err) {
            errors.push(`ask-index: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    if (mtimeDirty && mtimeUpdates.length > 0)
        writeExtractCacheIncremental(outDir, { updateStats: mtimeUpdates, skipLegacyCleanup: dbMeta.legacyCleaned });
    if (exportWiring && (dbMeta.wiringDirty || !wiringDiskMatchesHash(outDir, dbMeta.graphHash))) {
        const graphHash = writeGraphStreaming(prior, outDir, { alreadySorted: true });
        withSqliteTransaction(sqliteStore, () => {
            setSqliteMetaMany(sqliteStore, { wiring_dirty: "0", graph_hash: graphHash });
        });
        checkpointSqliteStore(outDir, "PASSIVE");
    }
    const existingFp = readFingerprint(outDir);
    const fpStale =
        mtimeDirty ||
        docsDirty ||
        !existingFp?.dirs ||
        !existingFp?.docs ||
        !existingFp?.artifacts ||
        existingFp?.configHash !== configHash ||
        JSON.stringify(existingFp?.extensions ?? []) !== JSON.stringify(extensions ?? []);
    if (fpStale) {
        const fpEntries = buildInMemoryFingerprintEntries(existingFp, null, mtimeUpdates, null);
        writeFingerprint(outDir, fpEntries, onlyDirs, root, extensions, preWalkDirMtimes, {
            configFiles: configBundle.configFiles,
            configContents: configBundle.configContents,
            configSnapshots: configBundle.configSnapshots,
            docSnapshots: docsBundle.docSnapshots,
            artifactSnapshots: artifactBundle.artifactSnapshots,
            configHash,
        });
    }
    if (prior.edges === null) {
        const counts = readGraphCountsFromSqlite(sqliteStore);
        return {
            nodes: prior.nodes,
            edges: null,
            nodeCount: counts.nodeCount,
            edgeCount: counts.edgeCount,
            byKind: counts.byKind,
            byRelation: counts.byRelation,
            graph: prior,
            graphPath: wiringPath(outDir),
        };
    }
    return { nodes: prior.nodes, edges: prior.edges, graph: prior, graphPath: wiringPath(outDir) };
}

function runArtifactOnlyRefreshBuild(ctx) {
    const { prior, sqliteStore, dbMeta, exportWiring, outDir, root, docsDirty, mtimeDirty, mtimeUpdates, configHash, configBundle, docsBundle, artifactBundle, onlyDirs, extensions, preWalkDirMtimes, errors } = ctx;
    const codeNodes = prior.nodes.filter((n) => !isArtifactNode(n));
    const existingCodeAssetEdges = queryCodeAssetEdgesFromSqlite(sqliteStore);
    const art = extractAndResolveArtifactLinks(root, codeNodes, {
        artifactFiles: artifactBundle.files,
        repoFileSet: artifactBundle.repoFileSet,
        repoDirSet: artifactBundle.repoDirSet,
        adapters: artifactBundle.adapters,
        existingEdges: existingCodeAssetEdges,
        outDir,
    });
    const nodes = art.nodes.length > 0
        ? [...codeNodes, ...art.nodes].sort((a, b) => compareUtf16(a.id, b.id))
        : codeNodes;
    const pathById = buildNodePathMap(nodes);
    let counts = null;
    let nextGraphVersion = dbMeta.graphVersion;
    let nextMeta = { ...prior.meta, nodeCount: nodes.length };

    withSqliteTransaction(sqliteStore, () => {
        replaceArtifactsInSqlite(sqliteStore, art.nodes, art.edges, pathById);
        counts = readGraphCountsFromSqlite(sqliteStore);
        nextMeta = { ...prior.meta, nodeCount: counts.nodeCount, edgeCount: counts.edgeCount };
        nextGraphVersion = Number(getSqliteMeta(sqliteStore, "graph_version") ?? 0) + 1;
        setSqliteMetaMany(sqliteStore, {
            graph_meta_json: JSON.stringify(nextMeta),
            graph_version: String(nextGraphVersion),
            artifacts_hash: artifactBundle.artifactsDigest,
            wiring_dirty: "1",
            graph_hash: "",
        });
        if (docsDirty) {
            try {
                writeAskIndex(outDir, { meta: nextMeta, nodes, edges: [] }, {
                    dirtyPaths: [],
                    deletedPaths: [],
                    root,
                    alreadySorted: true,
                    docsDigest: docsBundle.docsDigest,
                    markdownDocs: docsBundle.markdownDocs,
                });
            }
            catch (err) {
                errors.push(`ask-index: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
    });

    if (mtimeDirty && mtimeUpdates.length > 0)
        writeExtractCacheIncremental(outDir, { updateStats: mtimeUpdates, skipLegacyCleanup: dbMeta.legacyCleaned });

    const needEdges = Boolean(exportWiring || !ctx.graphOnly);
    const edges = needEdges ? (readGraphEdgesFromSqlite(sqliteStore) ?? []) : null;
    const graph = { meta: nextMeta, nodes, edges: edges ?? [] };
    if (exportWiring) {
        const graphHash = writeGraphStreaming(graph, outDir, { alreadySorted: true });
        withSqliteTransaction(sqliteStore, () => {
            setSqliteMetaMany(sqliteStore, { wiring_dirty: "0", graph_hash: graphHash });
        });
    }
    checkpointSqliteStore(outDir, "PASSIVE");

    const existingFp = readFingerprint(outDir);
    const fpEntries = buildInMemoryFingerprintEntries(existingFp, null, mtimeUpdates, null);
    writeFingerprint(outDir, fpEntries, onlyDirs, root, extensions, preWalkDirMtimes, {
        configFiles: configBundle.configFiles,
        configContents: configBundle.configContents,
        configSnapshots: configBundle.configSnapshots,
        docSnapshots: docsBundle.docSnapshots,
        artifactSnapshots: artifactBundle.artifactSnapshots,
        configHash,
    });
    setCachedPriorNodes(outDir, nextGraphVersion, nodes, pathById);
    setCachedResolvedEnv(outDir, {
        graphVersion: nextGraphVersion,
        discoveredScopes: ctx.discoveredScopes,
        scopes: ctx.scopes,
        goModules: ctx.goModules,
        tsConfigs: ctx.tsConfigs,
        packageConfigs: ctx.packageConfigs,
        ecoManifests: ctx.ecoManifests,
        configBundle,
        docsBundle,
        artifactBundle,
        configHash,
    });
    return {
        nodes,
        edges,
        nodeCount: counts?.nodeCount ?? nodes.length,
        edgeCount: counts?.edgeCount ?? (edges?.length ?? 0),
        byKind: counts?.byKind ?? null,
        byRelation: counts?.byRelation ?? null,
        graph,
        graphPath: wiringPath(outDir),
    };
}

function isDependencyNodePath(relPath, depPrefixes) {
    if (!relPath)
        return false;
    if (isDependencyPath(relPath))
        return true;
    return Boolean(depPrefixes?.some((p) => pathUnderPrefix(relPath, p)));
}

function stampDependencyNodes(nodes, manifestMounts) {
    const depPrefixes = manifestMounts?.dependencyPrefixes;
    for (const n of nodes) {
        if (isDependencyNodePath(n.path, depPrefixes)) {
            n.dependency = true;
        }
        else if (n.dependency !== undefined) {
            delete n.dependency;
        }
    }
}

function buildManifestMountsMeta(manifestMounts) {
    const combined = [
        ...(manifestMounts?.includePrefixes ?? []),
        ...(manifestMounts?.exactFiles ?? []),
    ];
    if (combined.length === 0)
        return undefined;
    return [...new Set(combined)].sort(compareUtf16);
}

function mergeSortedNodes(priorNodes, dirtyPlusDeleted, sortedDirtyNodes) {
    const nDirty = sortedDirtyNodes.length;
    const out = new Array(priorNodes.length + nDirty);
    let w = 0;
    let j = 0;
    for (let i = 0; i < priorNodes.length; i++) {
        const pn = priorNodes[i];
        if (dirtyPlusDeleted.has(pn.path))
            continue;
        while (j < nDirty && compareUtf16(sortedDirtyNodes[j].id, pn.id) <= 0) {
            out[w++] = sortedDirtyNodes[j++];
        }
        out[w++] = pn;
    }
    while (j < nDirty)
        out[w++] = sortedDirtyNodes[j++];
    out.length = w;
    return out;
}

function sameStringArray(a, b) {
    if (a === b)
        return true;
    const la = a?.length ?? 0;
    const lb = b?.length ?? 0;
    if (la !== lb)
        return false;
    for (let i = 0; i < la; i++) {
        if (a[i] !== b[i])
            return false;
    }
    return true;
}

function loadConeSubsetRawEdges(outDir, contextPaths, dirtyPaths, baseRawEdges) {
    const contextToLoad = [];
    for (const p of contextPaths) {
        if (!dirtyPaths.has(p))
            contextToLoad.push(p);
    }
    const loadedContext = loadExtractCacheFiles(outDir, contextToLoad, { rawEdgesOnly: true });
    const subsetRawEdges = [...baseRawEdges];
    for (const entry of loadedContext.values())
        subsetRawEdges.push(...(entry.rawEdges ?? []));
    return subsetRawEdges;
}

function visitPriorConeList(list, inConeOrDel, isTouched, dirtyNewIdSet, priorConeNodeIds, prevTouchedNodes, removedNodeIds) {
    if (!list) return;
    for (let i = 0; i < list.length; i++) {
        const n = list[i];
        if (inConeOrDel) priorConeNodeIds.add(n.id);
        if (!isTouched) continue;
        prevTouchedNodes.push(n);
        if (!dirtyNewIdSet.has(n.id)) removedNodeIds.add(n.id);
    }
}

function collectPriorConeNodeSets(ctx, conePaths, dirtyNewIdSet) {
    const { sqliteStore, prior, dirtyPaths, deletedPaths } = ctx;
    const deletedSet = new Set(deletedPaths);
    const priorConeNodeIds = new Set();
    const removedNodeIds = new Set();
    const prevTouchedNodes = [];
    if (!prior.nodesByPath && conePaths.size + deletedPaths.length + dirtyPaths.size > 64) {
        for (let i = 0; i < prior.nodes.length; i++) {
            const n = prior.nodes[i];
            const inConeOrDel = conePaths.has(n.path) || deletedSet.has(n.path);
            const isTouched = deletedSet.has(n.path) || dirtyPaths.has(n.path);
            visitPriorConeList([n], inConeOrDel, isTouched, dirtyNewIdSet, priorConeNodeIds, prevTouchedNodes, removedNodeIds);
        }
        return { priorConeNodeIds, removedNodeIds, prevTouchedNodes, queriedCleanConeNodes: null };
    }
    const queriedCleanConeNodes = prior.nodesByPath ? null : new Map();
    const touchedPriorPaths = new Set([...conePaths, ...deletedPaths, ...dirtyPaths]);
    for (const p of touchedPriorPaths) {
        const list = prior.nodesByPath ? prior.nodesByPath.get(p) : queryNodesByPathFromSqlite(sqliteStore, p);
        if (queriedCleanConeNodes && conePaths.has(p) && !dirtyPaths.has(p))
            queriedCleanConeNodes.set(p, list);
        visitPriorConeList(list, conePaths.has(p) || deletedSet.has(p), deletedSet.has(p) || dirtyPaths.has(p), dirtyNewIdSet, priorConeNodeIds, prevTouchedNodes, removedNodeIds);
    }
    return { priorConeNodeIds, removedNodeIds, prevTouchedNodes, queriedCleanConeNodes };
}

function collectConeNodeIds(conePaths, dirtyPaths, sortedDirty, nodes, priorNodesByPath, queriedCleanConeNodes) {
    const coneNodeIds = new Set();
    const srcMap = priorNodesByPath ?? queriedCleanConeNodes;
    if (!srcMap) {
        for (let i = 0; i < nodes.length; i++) {
            if (conePaths.has(nodes[i].path)) coneNodeIds.add(nodes[i].id);
        }
        return coneNodeIds;
    }
    for (const p of conePaths) {
        if (dirtyPaths.has(p)) continue;
        const list = srcMap.get(p);
        if (!list) continue;
        for (let i = 0; i < list.length; i++) coneNodeIds.add(list[i].id);
    }
    for (let i = 0; i < sortedDirty.length; i++) {
        if (conePaths.has(sortedDirty[i].path)) coneNodeIds.add(sortedDirty[i].id);
    }
    return coneNodeIds;
}

const CONE_ARTIFACT_SCAN_REF_KINDS = new Set([
    "code_io", "code_dir_io", "rust_include", "go_embed",
    "dynamic_loader", "dynamic_loader_recursive",
    "doc_comment", "doc_comment_url",
]);

function mergeConeCodeNodes(prior, dirtyPlusDeleted, sortedDirty, manifestMounts, mountsMeta) {
    const priorCodeNodes = prior.nodes.filter((n) => !isArtifactNode(n));
    if (sameStringArray(mountsMeta, prior.meta?.manifestMounts)) {
        stampDependencyNodes(sortedDirty, manifestMounts);
        return mergeSortedNodes(priorCodeNodes, dirtyPlusDeleted, sortedDirty);
    }
    const merged = mergeSortedNodes(priorCodeNodes, dirtyPlusDeleted, sortedDirty);
    stampDependencyNodes(merged, manifestMounts);
    return merged;
}

function shouldKeepPriorConeEdge(e, priorConeNodeIds, removedNodeIds, priorArtIds, removedArtIds) {
    if (priorConeNodeIds.has(e.source) || removedNodeIds.has(e.target))
        return false;
    if (e.relation === "workflow_link")
        return false;
    if (e.relation !== "doc_link" && e.relation !== "asset_link" && e.relation !== "manifest_link")
        return true;
    if (priorArtIds.has(e.source) || removedArtIds.has(e.target))
        return false;
    if ((e.relation === "asset_link" || e.relation === "doc_link") && CONE_ARTIFACT_SCAN_REF_KINDS.has(e.refKind))
        return false;
    return true;
}

function mergeConeFullEdges(prior, art, priorConeNodeIds, removedNodeIds, newConeEdges, sqliteStore) {
    if (prior.edges === null)
        prior.edges = readGraphEdgesFromSqlite(sqliteStore) ?? [];
    const priorArtIds = new Set(prior.nodes.filter(isArtifactNode).map((n) => n.id));
    const nextArtIds = new Set(art.nodes.map((n) => n.id));
    const removedArtIds = new Set([...priorArtIds].filter((id) => !nextArtIds.has(id)));
    const keptPrior = prior.edges.filter((e) =>
        shouldKeepPriorConeEdge(e, priorConeNodeIds, removedNodeIds, priorArtIds, removedArtIds),
    );
    return dedupeAndSortEdges([...keptPrior, ...newConeEdges], art.edges);
}

function buildConeResolvedGraph(ctx, conePaths, contextPaths, dirtyPlusDeleted, includeFullEdges = true) {
    const { sqliteStore, outDir, prior, extractRes, dirtyPaths, goModules, root, scopes, tsConfigs, packageConfigs, ecoManifests, configBundle, artifactBundle, sortedLanguages, configHash, manifestMounts } = ctx;
    const subsetRawEdges = loadConeSubsetRawEdges(outDir, contextPaths, dirtyPaths, extractRes.rawEdges);
    const mountsMeta = buildManifestMountsMeta(manifestMounts);
    const sortedDirty = [...extractRes.nodes].sort((a, b) => compareUtf16(a.id, b.id));
    const codeNodes = mergeConeCodeNodes(prior, dirtyPlusDeleted, sortedDirty, manifestMounts, mountsMeta);
    const skipLuau = !sortedLanguages.some((l) => /lua/i.test(l)) && !sortedDirty.some((n) => n.path?.endsWith(".luau") || n.path?.endsWith(".lua") || n.luauMode);
    const resolvedSubset = resolveEdges(codeNodes, subsetRawEdges, {
        goModules, root, scopes, tsConfigs, packageConfigs, configFiles: configBundle?.configFiles,
        dependencyPrefixes: manifestMounts?.dependencyPrefixes,
        repoFileSet: artifactBundle?.repoFileSet,
        coneOnly: true,
        conePaths,
        contextPaths,
        skipLuau,
        ...ecoManifests,
    });
    const dirtyNewIdSet = new Set(sortedDirty.map((n) => n.id));
    const { priorConeNodeIds, removedNodeIds, prevTouchedNodes, queriedCleanConeNodes } = collectPriorConeNodeSets(ctx, conePaths, dirtyNewIdSet);
    const coneNodeIds = collectConeNodeIds(conePaths, dirtyPaths, sortedDirty, codeNodes, prior.nodesByPath, queriedCleanConeNodes);
    const newConeEdges = resolvedSubset.filter((e) => coneNodeIds.has(e.source));
    const cleanCodeAssetEdges = queryCodeAssetEdgesFromSqlite(sqliteStore).filter(
        (e) => !priorConeNodeIds.has(e.source) && !removedNodeIds.has(e.target),
    );
    const art = extractAndResolveArtifactLinks(root, codeNodes, {
        artifactFiles: artifactBundle?.files,
        repoFileSet: artifactBundle?.repoFileSet,
        repoDirSet: artifactBundle?.repoDirSet,
        adapters: artifactBundle?.adapters,
        existingEdges: [...cleanCodeAssetEdges, ...newConeEdges],
        outDir,
    });
    const nodes = art.nodes.length > 0
        ? [...codeNodes, ...art.nodes].sort((a, b) => compareUtf16(a.id, b.id))
        : codeNodes;
    const edges = includeFullEdges
        ? mergeConeFullEdges(prior, art, priorConeNodeIds, removedNodeIds, newConeEdges, sqliteStore)
        : null;
    const graph = {
        meta: {
            version: 1,
            nodeCount: nodes.length,
            edgeCount: edges ? edges.length : (prior.meta?.edgeCount ?? 0),
            languages: sortedLanguages,
            scopes,
            config_hash: configHash,
            ...(mountsMeta ? { manifestMounts: mountsMeta } : {}),
        },
        nodes,
        edges: edges ?? [],
    };
    return { nodes, edges, graph, subsetRawEdges, newConeEdges, removedNodeIds, sortedDirty, prevTouchedNodes, queriedCleanConeNodes, art };
}

function appendDirtyNodesToPathMap(targetMap, sortedDirty, filterSet = null, priorMap = null) {
    for (let i = 0; i < sortedDirty.length; i++) {
        const n = sortedDirty[i];
        if (!n.path || (filterSet && !filterSet.has(n.path)))
            continue;
        let list = targetMap.get(n.path);
        if (!list) {
            list = [];
            targetMap.set(n.path, list);
        }
        else if (priorMap && priorMap.get(n.path) === list) {
            list = [...list];
            targetMap.set(n.path, list);
        }
        list.push(n);
    }
}

function updateConeNodeIndexMaps(prior, nodes, sortedDirty, removedNodeIds, dirtyPaths, deletedPaths, conePaths, queriedCleanConeNodes) {
    const nextNodePathById = buildNodePathMap(nodes);
    const nextNodesByPath = prior.nodesByPath ? new Map(prior.nodesByPath) : null;
    let depNodesByPath = nextNodesByPath;
    if (nextNodesByPath) {
        for (const p of deletedPaths) nextNodesByPath.delete(p);
        for (const p of dirtyPaths) nextNodesByPath.delete(p);
        for (const [p, list] of nextNodesByPath) {
            if (list.some(isArtifactNode)) {
                const filtered = list.filter((n) => !isArtifactNode(n));
                if (filtered.length > 0)
                    nextNodesByPath.set(p, filtered);
                else
                    nextNodesByPath.delete(p);
            }
        }
        appendDirtyNodesToPathMap(nextNodesByPath, sortedDirty, null, prior.nodesByPath);
        appendDirtyNodesToPathMap(nextNodesByPath, nodes.filter(isArtifactNode), null, prior.nodesByPath);
    }
    else if (queriedCleanConeNodes) {
        depNodesByPath = queriedCleanConeNodes;
        appendDirtyNodesToPathMap(depNodesByPath, sortedDirty, conePaths);
    }
    return { nextNodePathById, nextNodesByPath, depNodesByPath };
}

function persistDirtyConeToSqlite(ctx, coneRes, coneDeps, nextNodePathById, sqlOnlyFast) {
    const { sqliteStore, outDir, extractRes, mtimeUpdates, deletedPaths, dirtyPaths, configHash, root, docsBundle, artifactBundle, errors } = ctx;
    const { nodes, graph, newConeEdges, removedNodeIds, sortedDirty, prevTouchedNodes, art } = coneRes;
    let fastCounts = null;
    let nextGraphVersion = ctx.dbMeta.graphVersion;
    withSqliteTransaction(sqliteStore, () => {
        writeExtractCacheIncremental(outDir, {
            upsertEntries: extractRes.entries,
            updateStats: mtimeUpdates,
            deletePaths: deletedPaths,
            skipLegacyCleanup: ctx.dbMeta.legacyCleaned,
            skipNodesJson: true,
        });
        updateSymbolDepsInTx(sqliteStore, coneDeps, false, deletedPaths);
        nextGraphVersion = updateGraphConeInSqlite(sqliteStore, {
            meta: graph.meta, allNodes: nodes, dirtyNodes: sortedDirty, nodePathById: nextNodePathById,
            dirtyPaths, deletedPaths, conePaths: coneRes.conePaths, newConeEdges, removedNodeIds,
            trackEdgeDelta: sqlOnlyFast && Boolean(ctx.skipAggregateCounts),
        });
        replaceArtifactsInSqlite(sqliteStore, art?.nodes ?? [], art?.edges ?? [], nextNodePathById);
        if (sqlOnlyFast && !ctx.skipAggregateCounts) {
            fastCounts = readGraphCountsFromSqlite(sqliteStore);
            graph.meta.nodeCount = fastCounts.nodeCount;
            graph.meta.edgeCount = fastCounts.edgeCount;
            setSqliteMeta(sqliteStore, "graph_meta_json", JSON.stringify(graph.meta));
        }
        else if (!sqlOnlyFast) {
            graph.meta.nodeCount = nodes.length;
            if (coneRes.edges) graph.meta.edgeCount = coneRes.edges.length;
            setSqliteMeta(sqliteStore, "graph_meta_json", JSON.stringify(graph.meta));
        }
        setSqliteMetaMany(sqliteStore, {
            config_hash: configHash, artifacts_hash: artifactBundle.artifactsDigest, wiring_dirty: "1", graph_hash: "",
            rojo_lua_mode: ctx.manifestMounts?.hasRojoProject ? "1" : "0",
        });
        try {
            writeAskIndex(outDir, graph, {
                dirtyPaths, deletedPaths, dirtyNodes: sortedDirty, prevTouchedNodes, root,
                alreadySorted: true, docsDigest: docsBundle.docsDigest, markdownDocs: docsBundle.markdownDocs,
            });
        }
        catch (err) {
            errors.push(`ask-index: ${err instanceof Error ? err.message : String(err)}`);
        }
    });
    return { fastCounts, nextGraphVersion };
}

function finalizeDirtyConeCaches(ctx, coneRes, nextGraphVersion, nextNodePathById, nextNodesByPath, sqlOnlyFast) {
    const { sqliteStore, outDir, exportWiring, dirtyPaths, deletedPaths, extractRes, mtimeUpdates, onlyDirs, root, extensions, preWalkDirMtimes, configBundle, docsBundle, artifactBundle, configHash } = ctx;
    if (exportWiring) {
        const graphHash = writeGraphStreaming(coneRes.graph, outDir, { alreadySorted: true });
        withSqliteTransaction(sqliteStore, () => setSqliteMetaMany(sqliteStore, { wiring_dirty: "0", graph_hash: graphHash }));
    }
    if (!sqlOnlyFast || dirtyPaths.size > 4)
        checkpointSqliteStore(outDir, "PASSIVE");
    if (!ctx.dbMeta.legacyCleaned) {
        cleanupLegacyCacheFiles(outDir);
        withSqliteTransaction(sqliteStore, () => setSqliteMeta(sqliteStore, "legacy_cleaned", "1"));
    }
    syncExtractStatsRevision(outDir);
    const existingFp = readFingerprint(outDir);
    const hasExistingFp = Boolean(existingFp?.files && typeof existingFp.files === "object");
    const fpEntries = hasExistingFp ? null : buildInMemoryFingerprintEntries(existingFp, extractRes.entries, mtimeUpdates, deletedPaths);
    writeFingerprint(outDir, fpEntries, onlyDirs, root, extensions, preWalkDirMtimes, {
        configFiles: configBundle.configFiles, configContents: configBundle.configContents,
        configSnapshots: configBundle.configSnapshots, docSnapshots: docsBundle.docSnapshots,
        artifactSnapshots: artifactBundle.artifactSnapshots, configHash,
        noFileAddRemove: Boolean(ctx.noFileAddRemove && deletedPaths.length === 0),
        skipPrune: Boolean(existingFp), existingFp: hasExistingFp ? existingFp : null,
        changedEntries: extractRes.entries, mtimeUpdates, deletedPaths,
    });
    setCachedPriorNodes(outDir, nextGraphVersion, coneRes.nodes, nextNodePathById, nextNodesByPath);
    setCachedResolvedEnv(outDir, {
        graphVersion: nextGraphVersion, discoveredScopes: ctx.discoveredScopes, scopes: ctx.scopes,
        goModules: ctx.goModules, tsConfigs: ctx.tsConfigs, packageConfigs: ctx.packageConfigs,
        ecoManifests: ctx.ecoManifests, configBundle, docsBundle, artifactBundle, configHash,
    });
}

function tryBuildDirtyConePath(ctx) {
    const { sqliteStore, graphOnly, exportWiring, dirtyPaths, deletedPaths, prior, extractRes, currentPathSet, files, outDir, configHash } = ctx;
    const dirtyPlusDeleted = new Set([...dirtyPaths, ...deletedPaths]);
    const canDirtyCone =
        ctx.reuse !== false && !ctx.seedFrom && extractRes.mode === "sqlite" && prior !== null &&
        prior.meta?.config_hash === configHash && ctx.dbMeta.depsReady && ctx.dbMeta.stampMatch &&
        dirtyPlusDeleted.size > 0 && dirtyPlusDeleted.size <= Math.max(4, Math.floor(files.length * 0.75));
    if (!canDirtyCone)
        return null;
    const { conePaths, contextPaths } = computeDirtyConeAndContext(
        sqliteStore, dirtyPaths, deletedPaths, prior.nodes, extractRes.nodes, extractRes.entries, currentPathSet, prior.nodesByPath,
    );
    if (conePaths.size > Math.max(8, Math.floor(files.length * 0.75)))
        return null;
    const sqlOnlyFast = Boolean(!exportWiring && graphOnly && dirtyPaths.size <= 32 && ctx.dbMeta.vocabReady);
    const coneRes = buildConeResolvedGraph(ctx, conePaths, contextPaths, dirtyPlusDeleted, !sqlOnlyFast);
    coneRes.conePaths = conePaths;
    const { nextNodePathById, nextNodesByPath, depNodesByPath } = updateConeNodeIndexMaps(
        prior, coneRes.nodes, coneRes.sortedDirty, coneRes.removedNodeIds, dirtyPaths, deletedPaths, conePaths, coneRes.queriedCleanConeNodes,
    );
    const coneDeps = buildSymbolDepsByPath(coneRes.nodes, coneRes.subsetRawEdges, coneRes.newConeEdges, conePaths, nextNodePathById, depNodesByPath);
    const { fastCounts, nextGraphVersion } = persistDirtyConeToSqlite(ctx, coneRes, coneDeps, nextNodePathById, sqlOnlyFast);
    finalizeDirtyConeCaches(ctx, coneRes, nextGraphVersion, nextNodePathById, nextNodesByPath, sqlOnlyFast);
    const graphPath = wiringPath(outDir);
    if (sqlOnlyFast) {
        return {
            nodes: coneRes.nodes, edges: null,
            nodeCount: fastCounts?.nodeCount ?? coneRes.nodes.length,
            edgeCount: fastCounts?.edgeCount ?? coneRes.graph.meta.edgeCount,
            byKind: fastCounts?.byKind ?? {}, byRelation: fastCounts?.byRelation ?? {},
            graph: coneRes.graph, graphPath,
        };
    }
    return { nodes: coneRes.nodes, edges: coneRes.edges, graph: coneRes.graph, graphPath };
}

function collectFullBuildInputs(outDir, extractRes, cleanPaths) {
    if (extractRes.mode !== "sqlite")
        return { nodes: extractRes.nodes, fullRawEdges: extractRes.rawEdges, fullEntries: extractRes.entries };
    const cleanMap = loadExtractCacheFiles(outDir, [...cleanPaths]);
    const nodes = [...extractRes.nodes];
    const fullRawEdges = [...extractRes.rawEdges];
    const fullEntries = { ...extractRes.entries };
    for (const [rel, entry] of cleanMap) {
        nodes.push(...(entry.nodes ?? []));
        fullRawEdges.push(...(entry.rawEdges ?? []));
        fullEntries[rel] = entry;
    }
    return { nodes, fullRawEdges, fullEntries };
}

function prepareFullBuildExtractionCache(outDir, extractRes, cleanPaths) {
    const { nodes: rawNodes, fullRawEdges, fullEntries } = collectFullBuildInputs(outDir, extractRes, cleanPaths);
    const compactFpEntries = {};
    for (const rel in fullEntries) {
        if (!Object.hasOwn(fullEntries, rel)) continue;
        const entry = fullEntries[rel];
        if (entry)
            compactFpEntries[rel] = [entry.size ?? 0, entry.mtimeMs ?? 0, entry.hash ?? ""];
    }
    extractRes.nodes = [];
    extractRes.rawEdges = [];
    extractRes.entries = {};
    const nodes = extractRes.mode === "sqlite"
        ? [...rawNodes].sort((a, b) => compareUtf16(a.id, b.id))
        : rawNodes.sort((a, b) => compareUtf16(a.id, b.id));
    if (extractRes.mode === "sqlite") rawNodes.length = 0;
    return { nodes, fullRawEdges, fullEntries, compactFpEntries };
}

function createContiguousDepWriter(batch) {
    let curPath = null;
    const seen = new Set();
    let curAdapter = null;
    const setCurPath = (p) => {
        if (p !== curPath) {
            curPath = p;
            seen.clear();
        }
    };
    curAdapter = {
        add(k) {
            if (!seen.has(k)) {
                seen.add(k);
                batch.push(curPath, k);
            }
        },
    };
    return {
        forPath: (p) => { setCurPath(p); return curAdapter; },
        pushDep: (p, k) => {
            setCurPath(p);
            if (!seen.has(k)) {
                seen.add(k);
                batch.push(p, k);
            }
        },
        reset: () => { curPath = null; seen.clear(); },
    };
}

function recordRawEdgeSymbolDepsInto(e, sink) {
    const p = e.file;
    if (e.relation === "imports" || e.relation === "reexports") {
        if (e.relation === "reexports") {
            sink.add(`barrel:${p}`);
            if (p.endsWith(".luau") || p.endsWith(".lua"))
                sink.add("luau_barrel");
        }
        if (e.specifier)
            addSpecifierStemDepKeys(sink, e.specifier, "spec_stem:", p);
        if (e.fallbackSpecifier)
            addSpecifierStemDepKeys(sink, e.fallbackSpecifier, "spec_stem:", p);
    }
    if (!e.name)
        return;
    const lower = e.name.toLowerCase();
    if (e.relation === "extends" || e.relation === "implements") {
        sink.add(`sym:${lower}`);
        sink.add(`impl_of:${lower}`);
    }
    else if (e.recvType) {
        const rt = e.recvType.toLowerCase();
        sink.add(`type_user:${rt}`);
        sink.add(`sym:${rt}`);
        if (!GENERIC_MEMBER_NAMES.has(lower))
            sink.add(`sym:${lower}`);
    }
    else if (!e.viaMember || (lower.length >= 4 && !GENERIC_MEMBER_NAMES.has(lower))) {
        sink.add(`sym:${lower}`);
    }
}

function recordCodeNodeSymbolDeps(nodes, writer) {
    for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (isArtifactNode(n))
            continue;
        const p = n.path ?? "";
        const sink = writer.forPath(p);
        if (p.endsWith(".go")) sink.add(`dir:${posix.dirname(toPosixPath(p))}`);
        if (p.endsWith(".luau") || n.luauMode) {
            sink.add("lang:luau");
            const b = basename(p).toLowerCase();
            if (b === "init.luau" || b === "index.luau" || b === "init.lua") sink.add("luau_barrel");
        }
        if (CLASSLIKE_KINDS.has(n.kind) && n.name) sink.add(`class:${n.name.toLowerCase()}`);
    }
}

function recordResolvedEdgeSymbolDeps(resolvedEdges, pathById, writer) {
    for (let i = 0; i < resolvedEdges.length; i++) {
        const e = resolvedEdges[i];
        if (ARTIFACT_LINK_RELATIONS.has(e.relation))
            continue;
        const srcPath = pathById.get(e.source);
        const tgtPath = pathById.get(e.target);
        if (srcPath && tgtPath && srcPath !== tgtPath)
            writer.pushDep(srcPath, `file:${tgtPath}`);
    }
}

function tryExecSqlitePragma(db, sql) {
    try {
        db.exec(sql);
    }
    catch { /* best-effort sqlite cache pragma */ }
}

function streamFullSymbolDepsInTx(store, nodes, fullRawEdges, resolvedEdges, pathById) {
    const hadExisting = Boolean(store.db.prepare("SELECT 1 FROM symbol_deps LIMIT 1").get());
    if (hadExisting)
        store.db.exec("DROP INDEX IF EXISTS idx_symbol_deps_dep; DELETE FROM symbol_deps;");
    const batch = createBatchInserter(store, "INSERT OR IGNORE INTO symbol_deps(source_path, dep_key)", 2, 1024);
    const writer = createContiguousDepWriter(batch);
    recordCodeNodeSymbolDeps(nodes, writer);
    writer.reset();
    for (let i = 0; i < fullRawEdges.length; i++) {
        const e = fullRawEdges[i];
        if (e.file) recordRawEdgeSymbolDepsInto(e, writer.forPath(e.file));
    }
    fullRawEdges.length = 0;
    writer.reset();
    recordResolvedEdgeSymbolDeps(resolvedEdges, pathById, writer);
    batch.flush();
    store.db.exec("CREATE INDEX IF NOT EXISTS idx_symbol_deps_dep ON symbol_deps(dep_key);");
    setSqliteMeta(store, "symbol_deps_ready", "1");
}

function persistFullBuildToSqlite(ctx, graph, nodes, codeNodes, edges, fullRawEdges, fullEntries, finalConfigHash) {
    const { sqliteStore, outDir, extractRes, dbMeta, dirtyPaths, deletedPaths, docsBundle, artifactBundle, manifestMounts, errors } = ctx;
    const pathById = buildNodePathMap(nodes);
    const pageranks = computeStaticPagerankArray(codeNodes, edges);
    let nextGraphVersion = dbMeta.graphVersion;
    const writeOutRefs = { pathById };
    tryExecSqlitePragma(sqliteStore.db, "PRAGMA cache_size = -2000;");
    withSqliteTransaction(sqliteStore, () => {
        writeExtractCache(outDir, { ...emptyExtractCache(), files: fullEntries }, {
            skipLegacyCleanup: dbMeta.legacyCleaned, skipCheckpoint: true, skipNodesJson: true,
        });
        for (const k in fullEntries) {
            if (Object.hasOwn(fullEntries, k)) delete fullEntries[k];
        }
        streamFullSymbolDepsInTx(sqliteStore, codeNodes, fullRawEdges, edges, pathById);
        nextGraphVersion = writeGraphToSqlite(sqliteStore, graph, writeOutRefs);
        if (ctx.graphOnly && !ctx.exportWiring) edges.length = 0;
        try {
            writeAskIndex(outDir, graph, {
                dirtyPaths: extractRes.mode === "sqlite" && dbMeta.vocabReady ? dirtyPaths : undefined,
                deletedPaths: extractRes.mode === "sqlite" && dbMeta.vocabReady ? deletedPaths : undefined,
                pageranks, root: ctx.root, alreadySorted: true,
                docsDigest: docsBundle.docsDigest, markdownDocs: docsBundle.markdownDocs,
                askNodeMeta: extractRes.askNodeMeta, workerVocabCounts: extractRes.workerVocabCounts,
            });
        }
        catch (err) {
            errors.push(`ask-index: ${err instanceof Error ? err.message : String(err)}`);
        }
        extractRes.askNodeMeta = null;
        extractRes.workerVocabCounts = null;
        setSqliteMetaMany(sqliteStore, {
            config_hash: finalConfigHash, artifacts_hash: artifactBundle.artifactsDigest, wiring_dirty: "1", graph_hash: "",
            rojo_lua_mode: manifestMounts?.hasRojoProject ? "1" : "0",
            ...(!dbMeta.legacyCleaned ? { legacy_cleaned: "1" } : {}),
        });
    });
    return { nextGraphVersion, pathById: writeOutRefs.pathById };
}

function runFullResolutionBuildPath(ctx) {
    const { outDir, exportWiring, extractRes, cleanPaths, discoveredScopes, root, goModules, tsConfigs, packageConfigs, ecoManifests, configBundle, docsBundle, artifactBundle, sortedLanguages, sqliteStore, dbMeta, onlyDirs, extensions, preWalkDirMtimes, manifestMounts } = ctx;
    const walked = ctx.walked ?? ctx.ensureWalked().walked;
    const { nodes: codeNodes, fullRawEdges, fullEntries, compactFpEntries } = prepareFullBuildExtractionCache(outDir, extractRes, cleanPaths);
    stampDependencyNodes(codeNodes, manifestMounts);
    const finalScopes = applyMinSubstanceGuard(discoveredScopes, codeNodes);
    const sameScopes = finalScopes.length === ctx.scopes.length && finalScopes.every((s, idx) => s.prefix === ctx.scopes[idx].prefix);
    const finalBundle = sameScopes ? configBundle : readResolverConfigBundle(root, walked, finalScopes, outDir, configBundle);
    const finalConfigHash = sameScopes ? ctx.configHash : resolverConfigHash(root, walked, finalScopes, goModules, { bundle: finalBundle, outDir });
    if (finalBundle?.configContents instanceof Map) finalBundle.configContents = new Map();
    const codeEdges = resolveEdges(codeNodes, fullRawEdges, {
        goModules, root, scopes: finalScopes, tsConfigs, packageConfigs, configFiles: finalBundle.configFiles,
        dependencyPrefixes: manifestMounts?.dependencyPrefixes,
        repoFileSet: artifactBundle?.repoFileSet,
        ...ecoManifests,
    }).sort(edgeOrder);
    const art = extractAndResolveArtifactLinks(root, codeNodes, {
        artifactFiles: artifactBundle.files,
        repoFileSet: artifactBundle.repoFileSet,
        repoDirSet: artifactBundle.repoDirSet,
        adapters: artifactBundle.adapters,
        existingEdges: codeEdges,
        outDir,
    });
    const nodes = art.nodes.length > 0
        ? [...codeNodes, ...art.nodes].sort((a, b) => compareUtf16(a.id, b.id))
        : codeNodes;
    const edges = art.edges.length > 0 ? dedupeAndSortEdges(codeEdges, art.edges) : codeEdges;
    const edgeCount = edges.length;
    const nodeCount = nodes.length;
    const mountsMeta = buildManifestMountsMeta(manifestMounts);
    const graph = {
        meta: {
            version: 1, nodeCount, edgeCount, languages: sortedLanguages, scopes: finalScopes,
            config_hash: finalConfigHash, ...(mountsMeta ? { manifestMounts: mountsMeta } : {}),
        },
        nodes, edges,
    };
    const { nextGraphVersion, pathById } = persistFullBuildToSqlite(ctx, graph, nodes, codeNodes, edges, fullRawEdges, fullEntries, finalConfigHash);
    const graphPath = wiringPath(outDir);
    setCachedPriorNodes(outDir, nextGraphVersion, nodes, pathById);
    setCachedResolvedEnv(outDir, {
        graphVersion: nextGraphVersion, discoveredScopes, scopes: finalScopes,
        goModules, tsConfigs, packageConfigs, ecoManifests, configBundle: finalBundle, docsBundle, artifactBundle, configHash: finalConfigHash,
    });
    if (exportWiring) {
        const graphHash = writeGraphStreaming(graph, outDir, { alreadySorted: true });
        withSqliteTransaction(sqliteStore, () => setSqliteMetaMany(sqliteStore, { wiring_dirty: "0", graph_hash: graphHash }));
    }
    if (!ctx.graphOnly) checkpointSqliteStore(outDir, "PASSIVE");
    if (!dbMeta.legacyCleaned) cleanupLegacyCacheFiles(outDir);
    syncExtractStatsRevision(outDir);
    tryExecSqlitePragma(sqliteStore.db, "PRAGMA cache_size = -2000; PRAGMA shrink_memory;");
    writeFingerprint(outDir, compactFpEntries, onlyDirs, root, extensions, preWalkDirMtimes, {
        configFiles: finalBundle.configFiles, configContents: finalBundle.configContents,
        configSnapshots: finalBundle.configSnapshots, docSnapshots: docsBundle.docSnapshots,
        artifactSnapshots: artifactBundle.artifactSnapshots, configHash: finalConfigHash,
    });
    return { nodes, edges: ctx.graphOnly && !exportWiring ? null : edges, nodeCount, edgeCount, graph, graphPath };
}

async function waitForBuildLock(cache, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        if (acquireLockIn(cache))
            return true;
        if (Date.now() >= deadline)
            return false;
        await new Promise((r) => setTimeout(r, 25));
    }
}

function resolveBuildEnvInputs(root, outDir, opts, prior, dbMeta, extractRes, ensureWalked, pre) {
    const cachedEnv = resolvedEnvCache.get(resolve(outDir));
    const canReuseResolvedEnv = Boolean(
        opts.configsUnchanged && opts.docsUnchanged && opts.artifactsUnchanged && opts.noFileAddRemove && opts.includeDocs !== false &&
        prior && cachedEnv && cachedEnv.artifactBundle && cachedEnv.graphVersion === dbMeta.graphVersion && prior.meta?.config_hash === cachedEnv.configHash,
    );
    if (canReuseResolvedEnv) return { ...cachedEnv, walked: null };

    const w = ensureWalked();
    const discoveredScopes = pre.discoveredScopes ?? discoverScopes(root, w.repoFiles, opts.contextDir);
    const docsBundle = pre.docsBundle ?? readMarkdownDocsBundle(root, opts.includeDocs, { outDir, walked: w.walked });
    const artifactBundle = pre.artifactBundle ?? readArtifactFilesBundle(root, { outDir, walked: w.walked });
    let scopeNodes = extractRes.nodes;
    if (discoveredScopes.length > 1 && extractRes.mode === "sqlite") {
        scopeNodes = [...(prior?.nodes ?? []).filter((n) => !isArtifactNode(n) && !extractRes.dirtyPaths.has(n.path) && !extractRes.deletedPaths.includes(n.path)), ...extractRes.nodes];
    }
    const scopes = applyMinSubstanceGuard(discoveredScopes, scopeNodes);
    const goModules = pre.goModules ?? readGoModules(root, w.walked);
    const tsConfigs = pre.tsConfigs ?? readTsConfigs(root, w.walked);
    const packageConfigs = pre.packageConfigs ?? readPackageConfigs(root, w.walked);
    const ecoManifests = pre.ecoManifests ?? readEcosystemManifests(root, w.walked);
    const configBundle = readResolverConfigBundle(root, w.walked, scopes, outDir);
    const configHash = resolverConfigHash(root, w.walked, scopes, goModules, { bundle: configBundle, outDir });
    return { walked: w.walked, discoveredScopes, docsBundle, artifactBundle, scopes, goModules, tsConfigs, packageConfigs, ecoManifests, configBundle, configHash };
}

function cleanupLeftoverAskChunks(extractRes) {
    const leftoverChunks = extractRes?.askNodeMeta?.chunkFiles;
    if (!Array.isArray(leftoverChunks) || leftoverChunks.length === 0)
        return;
    for (const fp of leftoverChunks) {
        if (!fp) continue;
        try { unlinkSync(fp); } catch (err) { if (err?.code !== "ENOENT") throw err; }
    }
    leftoverChunks.length = 0;
}

function loadPriorGraphSummary(outDir, sqliteStore, dbMeta, extractRes, langs, reuse, seedFrom) {
    if (reuse === false || seedFrom) return null;
    const sqlMeta = readGraphMetaFromSqlite(sqliteStore);
    if (!sqlMeta) return null;
    const cachedPrior = getOrLoadCachedPriorNodes(outDir, sqliteStore, dbMeta.graphVersion);
    if (extractRes.usedKnownDrift && Array.isArray(sqlMeta.languages)) {
        for (const l of sqlMeta.languages) langs.add(l);
    }
    return { meta: sqlMeta, nodes: cachedPrior.nodes, nodePathById: cachedPrior.nodePathById, nodesByPath: cachedPrior.nodesByPath, edges: null };
}

function createWalkController(root, walkCfg, onlyDirs, opts) {
    const trustSuppliedWalked = Array.isArray(opts.walked) && (opts.artifactsUnchanged !== false || opts.knownDrift?._walkedFull === true);
    let walked = trustSuppliedWalked ? opts.walked : null;
    let repoFiles = walked ? filterByOnlyDirs(walked, root, onlyDirs) : null;
    const ensureWalked = () => {
        if (!walked) {
            walked = walkDir(root, walkCfg.includeDirs, { followSubmodules: walkCfg.followSubmodules, followNestedRepos: walkCfg.followNestedRepos });
            repoFiles = filterByOnlyDirs(walked, root, onlyDirs);
        }
        return { walked, repoFiles };
    };
    return { ensureWalked, getWalked: () => walked };
}

export async function buildGraph(dir, opts = {}) {
    const root = resolve(dir);
    const outDir = contextDirFor(root, opts.contextDir);
    const lockCache = join(outDir, CACHE_DIR);
    const heldBySelf = Boolean(opts._lockHeld) || readJson(join(lockCache, ".sync.lock"))?.pid === process.pid;
    const acquiredLock = heldBySelf ? false : await waitForBuildLock(lockCache, opts.lockTimeoutMs ?? 5000);
    if (!heldBySelf && !acquiredLock)
        throw new Error(`timed out waiting for graph build lock: ${lockCache}`);
    let extractRes = null;
    try {
        const preWalkDirMtimes = opts.dirMtimes && typeof opts.dirMtimes === "object" ? opts.dirMtimes : snapshotDirMtimes(root, outDir);
        const walkCfg = readWalkConfig(root, opts.contextDir);
        const onlyDirs = opts.onlyDirs && opts.onlyDirs.length > 0 ? new Set(opts.onlyDirs) : undefined;
        const canDeferWalk = Boolean(opts.skipWalk && Array.isArray(opts.sourceStats) && opts.artifactsUnchanged !== false);
        const walker = createWalkController(root, walkCfg, onlyDirs, opts);
        if (!canDeferWalk) walker.ensureWalked();
        const files = Array.isArray(opts.sourceStats) ? opts.sourceStats : listSourceStats(root, outDir, walker.ensureWalked().repoFiles, undefined, opts.extensions);
        const currentPathSet = new Set(files.map((f) => f.rel));
        const seed = (opts.reuse === false || opts.skipSeed) ? { seeded: false } : seedGraph(root, { contextDir: opts.contextDir });
        if (!opts.graphOnly) ensureGitignored(root, outDir);

        let sqliteStore = null;
        let dbMeta = null;
        const pre = {};
        const prepareSharedBuildInputs = () => {
            sqliteStore = openSqliteStore(outDir, { create: true });
            dbMeta = readBuildDbMeta(sqliteStore);
            if (!canDeferWalk) {
                const w = walker.ensureWalked();
                pre.discoveredScopes = discoverScopes(root, w.repoFiles, opts.contextDir);
                pre.docsBundle = readMarkdownDocsBundle(root, opts.includeDocs);
                pre.artifactBundle = readArtifactFilesBundle(root, { outDir, walked: w.walked });
                Object.assign(pre, readAllManifestInputs(root, w.walked));
            }
        };
        extractRes = await extractSourceFilesIncremental(files, outDir, {
            reuse: opts.reuse, onProgress: opts.onProgress, hasRojoProject: walkCfg.manifestMounts?.hasRojoProject,
            rojoMountPrefixes: walkCfg.manifestMounts?.rojoMountPrefixes, knownDrift: opts.knownDrift,
            collectAskPayloads: true, onWorkersStarted: prepareSharedBuildInputs,
        });
        const { langs, errors, parsed, reused, mtimeDirty, dirtyPaths, deletedPaths, cleanPaths, mtimeUpdates } = extractRes;
        if (!sqliteStore) {
            sqliteStore = openSqliteStore(outDir, { create: true });
            dbMeta = readBuildDbMeta(sqliteStore);
        }
        const prior = loadPriorGraphSummary(outDir, sqliteStore, dbMeta, extractRes, langs, opts.reuse, seed.from);
        const sortedLanguages = [...langs].sort(compareUtf16);
        const env = resolveBuildEnvInputs(root, outDir, opts, prior, dbMeta, extractRes, walker.ensureWalked, pre);
        const artifactsDirty = dbMeta.artifactsHash !== env.artifactBundle.artifactsDigest;
        const isCodeUnchanged = opts.reuse !== false && !seed.from && extractRes.mode === "sqlite" && parsed === 0 &&
            deletedPaths.length === 0 && dbMeta.vocabReady && dbMeta.depsReady && prior !== null && prior.meta?.config_hash === env.configHash;
        const isSqliteUnchanged = isCodeUnchanged && !artifactsDirty;
        const buildCtx = {
            root, outDir, walked: env.walked ?? walker.getWalked(), ensureWalked: walker.ensureWalked, files, currentPathSet,
            ...env, preWalkDirMtimes, extractRes, sortedLanguages, prior, sqliteStore, dbMeta,
            docsDirty: dbMeta.docsHash !== env.docsBundle.docsDigest, artifactsDirty, mtimeDirty, dirtyPaths, deletedPaths, cleanPaths, mtimeUpdates,
            graphOnly: Boolean(opts.graphOnly), exportWiring: Boolean(opts.exportWiring),
            noFileAddRemove: Boolean(opts.noFileAddRemove), skipAggregateCounts: Boolean(opts.skipAggregateCounts),
            manifestMounts: walkCfg.manifestMounts, reuse: opts.reuse, seedFrom: seed.from, onlyDirs, extensions: opts.extensions, errors,
        };
        const built = isSqliteUnchanged
            ? runUnchangedSqliteBuild(buildCtx)
            : isCodeUnchanged && artifactsDirty
                ? runArtifactOnlyRefreshBuild(buildCtx)
                : (tryBuildDirtyConePath(buildCtx) ?? runFullResolutionBuildPath(buildCtx));
        const { cardsWritten, byKind, byRelation } = finalizeGraphBuildOutput(root, outDir, opts, built, sortedLanguages);
        return {
            contextDir: outDir, graphPath: built.graphPath, cards: cardsWritten, files: files.length,
            parsed, reused, seededFrom: seed.from, nodes: built.nodeCount ?? built.nodes.length,
            edges: built.edgeCount ?? (built.edges?.length ?? 0), byKind, byRelation, languages: sortedLanguages, errors,
        };
    }
    finally {
        cleanupLeftoverAskChunks(extractRes);
        if (acquiredLock) releaseLockIn(lockCache);
    }
}
