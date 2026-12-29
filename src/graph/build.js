/**
 * `buildGraph` — build SQLite graph index, search index, and optional wiring.json / cards.
 */
import { isArtifactNode } from "../util/graph-types.js";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import { walkDir, registerGraphCacheClearer, readJson, resolveGitExcludePath } from "../util/fs.js";
import { assertCacheTarget } from "../util/cache-target.js";
import { CACHE_DIR, ensureGitignored, ensureSearchable, wiringPath } from "../context/node-file.js";
import { contextDirFor, compareUtf16, isDependencyPath, pathUnderPrefix, relPosix } from "../util/paths.js";
import { peekGraphCache, registerExternalNodesLookup, registerGraphLoadedHook } from "../context/graph-store.js";
import { contentHash } from "../util/id.js";
import { lap } from "../util/lap.js";
import { acquireLockIn, patchStats, releaseLockIn } from "../util/state.js";
import { readWalkConfig } from "./walk-config.js";
import {
    readExtraction,
    readKnownFiles,
    readResolveOptions,
    writeExtraction,
    writeResolveOptions,
} from "./extract-cache.js";
import { extractSourceFiles, luauMode } from "./extract-files.js";
import { languageLabelOf } from "../util/languages.js";
import { collectResolverConfigPaths, readFingerprint, snapshotDirMtimes, writeFingerprint } from "./fingerprint.js";

import { resolveGitDirs } from "../util/git.js";
import { seedGraph } from "./seed.js";
import { filterByOnlyDirs, listSourceStats } from "./source-files.js";
import { linkCode } from "./resolve.js";
import { isTsOrJsConfigName, readPackageConfigs, readTsConfigs } from "./resolve/configs.js";
import { edgeOrder, writeGraphStreaming } from "../storage/wiring-io.js";
import { plural } from "../util/spans.js";
import { extractAndResolveArtifactLinks, readArtifactFilesBundle } from "./artifact-links.js";
import { BETWEEN_DEFINITIONS, CODE_RELATIONS, findUpdate } from "./update.js";
import { buildSearchIndex } from "../ask/build-index.js";
import { collectMarkdownDocFiles } from "../ask/docs-md.js";
import { hasGitRepo } from "../util/git-history.js";
import { syncGitHistoryIndex } from "../storage/git-history.js";
import { scopeOf } from "../context/scopes.js";
import { discoverScopes } from "./scope-discovery.js";
import {
    checkpointSqliteStore,
    cleanupLegacyCacheFiles,
    computeFileShingles,
    createAstShinglesBatchWriter,
    deleteAstShinglesOfFiles,
    getSqliteMeta,
    openSqliteStore,
    readGraphCountsFromSqlite,
    readGraphEdgesFromSqlite,
    readGraphMetaFromSqlite,
    readGraphNodesFromSqlite,
    replaceCodeInSqlite,
    replaceDocsInSqlite,
    setSqliteMetaMany,
    sqliteHasGraph,
    withSqliteTransaction,
    writeGraphDiffToSqlite,
    writeGraphToSqlite,
} from "../storage/sqlite-store.js";
import { prepareWorktreeDeltaIndex } from "../storage/worktree.js";

const RESOLVER_SCHEMA_VERSION = "v2-untyped-member";
const MIN_SCOPE_NODES = 5;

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

const isSameScopes = (one, other) =>
    one.length === other.length && one.every(({ prefix }, i) => prefix === other[i].prefix);

// ── Manifest / Resolver Config Readers ───────────────────────────────────────

const MAX_MD_DOC_BYTES = 1_000_000;

function stripGoComment(rawLine) {
    let quote = null;
    for (let i = 0; i < rawLine.length; i++) {
        const ch = rawLine[i];
        if (quote) {
            if (ch === "\\" && quote === '"') i++;
            else if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "`") {
            quote = ch;
            continue;
        }
        if (ch === "/" && rawLine[i + 1] === "/" && (i === 0 || rawLine[i - 1] !== ":")) return rawLine.slice(0, i);
    }
    return rawLine;
}

function parseGoDirective(text, keyword, onItem) {
    const openRe = new RegExp(`^${keyword}\\s*\\($`),
        lineRe = new RegExp(`^${keyword}\\s+`);
    let inBlock = false;
    for (const rawLine of text.split(/\r?\n/)) {
        const line = stripGoComment(rawLine).trim();
        if (!line) continue;
        if (openRe.test(line)) {
            inBlock = true;
            continue;
        }
        if (inBlock && line === ")") {
            inBlock = false;
            continue;
        }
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
    const mods = [],
        workReplaces = [],
        goModPaths = new Set();
    for (const f of repoFiles) {
        const b = basename(f);
        if (b === "go.mod") {
            goModPaths.add(resolve(f));
            continue;
        }
        if (b !== "go.work") continue;
        try {
            const raw = readFileSync(f, "utf8");
            workReplaces.push(...parseGoReplaces(raw));
            parseGoDirective(raw, "use", (item) => {
                const u = item.replace(/^["']|["']$/g, "").trim();
                const cand = u && resolve(dirname(f), u, "go.mod");
                if (cand && existsSync(cand)) goModPaths.add(cand);
            });
        } catch {
            /* skip unreadable go.work */
        }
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
            mods.push({
                module: modPath,
                dir: relPosix(root, dirname(f)) || ".",
                ...(replaces.length ? { replaces } : {}),
            });
        } catch {
            /* skip unreadable go.mod */
        }
    }
    return mods;
}

const joinRelDir = (dirPrefix, raw) => {
    const clean = raw.replace(/^\.\//, "");
    const norm = dirPrefix ? posix.normalize(`${dirPrefix}/${clean}`) : posix.normalize(clean);
    return norm && norm !== ".." && !norm.startsWith("../") && !norm.startsWith("..\\") && !norm.startsWith("/")
        ? norm
        : null;
};

function parseCargoManifest(raw, dirPrefix, out) {
    const cleanRaw = raw.replace(/#.*$/gm, "");
    const pkgSec = /(?:^|\n)\[package\][ \t]*(?:\r?\n)([\s\S]*?)(?=\n\[|$)/.exec(cleanRaw)?.[1] ?? "";
    const rawPkgName = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(pkgSec)?.[1] ?? null;
    let libName = rawPkgName?.replace(/-/g, "_") ?? null;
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
        if (r) {
            libFile = r.full;
            libDir = r.rootDir;
        }
    }
    if (libName) {
        const entry = libFile ? { dir: libDir, libFile } : libDir;
        out.cargoCrates.set(libName, entry);
        out._cargoCratesByDir.set(dirPrefix, entry);
        if (rawPkgName) {
            out._cargoPkgToLib.set(rawPkgName, entry);
            out._cargoPkgToLib.set(rawPkgName.replace(/-/g, "_"), entry);
        }
    }
    for (const secM of cleanRaw.matchAll(
        /(?:^|\n)\[\[(?:bin|example|test|bench)\]\][ \t]*(?:\r?\n)([\s\S]*?)(?=\n\[|$)/g,
    )) {
        const cp = /^\s*path\s*=\s*["']([^"']+)["']/m.exec(secM[1])?.[1];
        if (cp) addRoot(cp);
    }
    const pushAlias = (rawAlias, pkg, rawPath) => {
        if (!pkg) return;
        const alias = rawAlias.replace(/-/g, "_");
        const depPath = rawPath ? joinRelDir(dirPrefix, rawPath) : null;
        out._cargoDepAliases.push({ alias, pkg, path: depPath === "." ? "" : depPath });
    };
    for (const depSec of cleanRaw.matchAll(
        /(?:^|\n)\[(?:(?:workspace|target\.[^\]]+)\.)?(?:(?:dev|build)-)?dependencies\][ \t]*(?:\r?\n)([\s\S]*?)(?=\n\[|$)/g,
    )) {
        for (const m of depSec[1].matchAll(/^\s*([A-Za-z0-9_-]+)\s*=\s*\{([^}]*)\}/gm)) {
            const pkg = /\bpackage\s*=\s*["']([^"']+)["']/.exec(m[2])?.[1] ?? null;
            const depPath = /\bpath\s*=\s*["']([^"']+)["']/.exec(m[2])?.[1] ?? null;
            pushAlias(m[1], pkg, depPath);
        }
    }
    for (const subSec of cleanRaw.matchAll(
        /(?:^|\n)\[(?:(?:workspace|target\.[^\]]+)\.)?(?:(?:dev|build)-)?dependencies\.([A-Za-z0-9_-]+)\][ \t]*(?:\r?\n)([\s\S]*?)(?=\n\[|$)/g,
    )) {
        const pkg = /^\s*package\s*=\s*["']([^"']+)["']/m.exec(subSec[2])?.[1] ?? null;
        const depPath = /^\s*path\s*=\s*["']([^"']+)["']/m.exec(subSec[2])?.[1] ?? null;
        pushAlias(subSec[1], pkg, depPath);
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
    for (const secRe of [
        /\[tool\.uv\.sources\]([\s\S]*?)(?=\n\[|$)/g,
        /\[tool\.poetry(?:\.group\.[^.\]]+)?\.dependencies\]([\s\S]*?)(?=\n\[|$)/g,
    ]) {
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
        const tokens = m[2]
            .replace(/#.*$/gm, "")
            .trim()
            .split(/\s+/)
            .map((t) => t.replace(/^["']|["']$/g, ""))
            .filter(Boolean);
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
        const target =
            /\.(executableT|testT|t)arget\s*\(\s*name\s*:\s*"([^"]+)"((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/g;
        for (const [, kind, name, rest] of raw.matchAll(target)) {
            const path =
                /path\s*:\s*"([^"]+)"/.exec(rest.replace(/\((?:[^()]|\([^()]*\))*\)/g, ""))?.[1] ??
                `${kind === "testT" ? "Tests" : "Sources"}/${name}`;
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
    cargoCrates: new Map(),
    cargoCrateRoots: [],
    cargoCrateRootFiles: new Set(),
    composerPsr4: [],
    pythonRoots: [],
    swiftTargets: new Map(),
    dartPackages: new Map(),
    packageDirs: new Map(),
    foundryRemappings: [],
    cIncludeDirs: [],
});

function readEcosystemManifests(root, repoFiles) {
    const out = emptyEcoManifests();
    out._cargoDepAliases = [];
    out._cargoCratesByDir = new Map();
    out._cargoPkgToLib = new Map();
    for (const f of repoFiles) {
        const parser = ECOSYSTEM_MANIFEST_PARSERS[basename(f)];
        if (!parser) continue;
        const dirRel = relPosix(root, dirname(f));
        try {
            parser(readFileSync(f, "utf8"), dirRel === "." ? "" : dirRel, out);
        } catch {
            /* skip */
        }
    }
    for (const { alias, pkg, path } of out._cargoDepAliases) {
        if (out.cargoCrates.has(alias)) continue;
        const target =
            (path !== null ? out._cargoCratesByDir.get(path) : null) ??
            out._cargoPkgToLib.get(pkg) ??
            out.cargoCrates.get(pkg.replace(/-/g, "_"));
        if (target) out.cargoCrates.set(alias, target);
    }
    delete out._cargoDepAliases;
    delete out._cargoCratesByDir;
    delete out._cargoPkgToLib;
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
    const seen = new Set(),
        hashParts = [];
    for (const f of configFiles) {
        const abs = resolve(f);
        const rel = excludeAbs && abs === excludeAbs ? ".git/info/exclude" : relPosix(absRoot, abs);
        if (!rel || seen.has(rel)) continue;
        try {
            let raw = configContents.get(abs),
                snap = configSnapshots[rel];
            if (raw === undefined || !snap) {
                const st = statSync(abs);
                if (!st.isFile()) continue;
                raw = readFileSync(abs, "utf8");
                snap = [st.size, st.mtimeMs, contentHash(raw)];
                configContents.set(abs, raw);
                if (rel === ".git/info/exclude" || !(rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")))
                    configSnapshots[rel] = snap;
            }
            hashParts.push(`${rel}:${snap[2]}`);
            seen.add(rel);
        } catch {
            /* ignore absent/unreadable config */
        }
    }
    hashParts.sort(compareUtf16);
    return { configFiles, configContents, configSnapshots, hashParts };
}

function readMarkdownDocsBundle(root, includeDocs, opts = {}) {
    const docSnapshots = {},
        markdownDocs = [],
        hashItems = [];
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
        } catch {
            /* ignore unreadable doc */
        }
    }
    const docsDigest =
        includeDocs === false
            ? "disabled"
            : hashItems.length === 0
              ? "empty"
              : contentHash(hashItems.map(([rel, h]) => `${rel}\0${h}`).join("\n"));
    return { docsDigest, docSnapshots, markdownDocs };
}

function readAllManifestInputs(root, repoFiles) {
    const goFiles = [],
        tsFiles = [],
        pkgFiles = [],
        ecoFiles = [];
    for (let i = 0; i < repoFiles.length; i++) {
        const f = repoFiles[i],
            b = basename(f);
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

function resolverConfigHash(root, repoFiles, scopes, goModules, opts = {}) {
    const bundle = opts.bundle ?? readResolverConfigBundle(root, repoFiles, scopes, opts.outDir);
    return contentHash(
        JSON.stringify({ schema: RESOLVER_SCHEMA_VERSION, scopes, goModules, configFiles: bundle.hashParts }),
    );
}

export function computeRepoConfigHash(dir, nodes, opts = {}) {
    const root = resolve(dir);
    const outDir = contextDirFor(root, opts.contextDir);
    let walked = opts.walked;
    if (!Array.isArray(walked)) {
        const cfg = readWalkConfig(root, opts.contextDir);
        walked = walkDir(root, cfg.includeDirs, {
            followSubmodules: cfg.followSubmodules,
            followNestedRepos: cfg.followNestedRepos,
        });
    }
    const onlyDirs = opts.onlyDirs?.size > 0 ? opts.onlyDirs : undefined;
    const scopes = applyMinSubstanceGuard(
        discoverScopes(root, filterByOnlyDirs(walked, root, onlyDirs), opts.contextDir),
        nodes,
    );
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
        graphVersion,
        discoveredScopes: ctx.discoveredScopes,
        scopes: ctx.scopes,
        goModules: ctx.goModules,
        tsConfigs: ctx.tsConfigs,
        packageConfigs: ctx.packageConfigs,
        ecoManifests: ctx.ecoManifests,
        configBundle: ctx.configBundle,
        docsBundle: ctx.docsBundle,
        artifactBundle: ctx.artifactBundle,
        configHash: ctx.configHash,
        ...overrides,
    });
}

function buildGraphMeta(nodeCount, edgeCount, ctx, scopes, configHash, mountsMeta) {
    return {
        version: 1,
        nodeCount,
        edgeCount,
        languages: ctx.sortedLanguages,
        scopes,
        config_hash: configHash,
        ...(mountsMeta ? { manifestMounts: mountsMeta } : {}),
    };
}

function finalizeBuildPostCommit(ctx, opts) {
    const { sqliteStore, outDir, exportWiring } = ctx;
    if (exportWiring) exportWiringToDisk(sqliteStore, outDir, opts.graph);
    if (opts.checkpoint) checkpointSqliteStore(outDir, "PASSIVE");
    if (opts.cleanLegacy) cleanupLegacyCacheFiles(outDir);
    if (opts.shrinkDb) tryExecSqlitePragma(sqliteStore.db, "PRAGMA cache_size = -2000; PRAGMA shrink_memory;");
    saveBuildFingerprint(ctx, opts.fpEntries, opts.fpExtra);
    setCachedPriorNodes(outDir, opts.nextGraphVersion, opts.nodes);
    cacheResolvedEnv(ctx, opts.nextGraphVersion, opts.envOverrides);
}

function exportWiringToDisk(sqliteStore, outDir, graph) {
    const graphHash = writeGraphStreaming(graph, outDir, { alreadySorted: true });
    withSqliteTransaction(sqliteStore, () =>
        setSqliteMetaMany(sqliteStore, { wiring_dirty: "0", graph_hash: graphHash }),
    );
}

function saveBuildFingerprint(ctx, entries, { configBundle = ctx.configBundle, configHash = ctx.configHash } = {}) {
    writeFingerprint(ctx.outDir, entries, {
        root: ctx.root,
        onlyDirs: ctx.onlyDirs,
        extensions: ctx.extensions,
        dirMtimes: ctx.preWalkDirMtimes,
        configHash,
        configs: configBundle.configSnapshots,
        docs: ctx.docsBundle.docSnapshots,
        artifacts: ctx.artifactBundle.artifactSnapshots,
    });
}

function tryWriteSearchIndex(ctx, graph, opts) {
    try {
        buildSearchIndex(ctx.outDir, graph, { root: ctx.root, ...ctx.docsBundle, ...opts });
    } catch (err) {
        // The rollback restored the previous word index, which no longer matches the graph. The next build rewrites it.
        try {
            setSqliteMetaMany(ctx.sqliteStore, { docs_hash: "", search_ready: "0" });
        } catch {
            /* ignore */
        }
        ctx.errors.push(`search-index: ${err instanceof Error ? err.message : String(err)}`);
    }
}

function tryExecSqlitePragma(db, sql) {
    try {
        db.exec(sql);
    } catch {
        /* best-effort pragma */
    }
}

function dedupeAndSortEdges(primaryEdges, secondaryEdges) {
    if (!secondaryEdges?.length) return primaryEdges;
    const seen = new Set(),
        out = [];
    for (const list of [primaryEdges, secondaryEdges]) {
        for (let i = 0; i < list.length; i++) {
            const e = list[i],
                k = `${e.source}\0${e.relation}\0${e.target}`;
            if (!seen.has(k)) {
                seen.add(k);
                out.push(e);
            }
        }
    }
    return out.sort(edgeOrder);
}

function readBuildDbMeta(sqliteStore) {
    const empty = {
        searchReady: false,
        docsHash: null,
        artifactsHash: null,
        graphHash: null,
        graphVersion: 0,
        wiringDirty: false,
        luauKey: null,
        shinglesGraphVersion: null,
    };
    try {
        return {
            searchReady: getSqliteMeta(sqliteStore, "search_ready") === "1",
            docsHash: getSqliteMeta(sqliteStore, "docs_hash"),
            artifactsHash: getSqliteMeta(sqliteStore, "artifacts_hash"),
            graphHash: getSqliteMeta(sqliteStore, "graph_hash"),
            graphVersion: Number(getSqliteMeta(sqliteStore, "graph_version") ?? 0),
            wiringDirty: getSqliteMeta(sqliteStore, "wiring_dirty") === "1",
            luauKey: getSqliteMeta(sqliteStore, "luau_key"),
            shinglesGraphVersion: getSqliteMeta(sqliteStore, "shingles_graph_version"),
        };
    } catch {
        return empty;
    }
}

const fingerprintEntry = ({ size, mtimeMs, hash }) => [size, mtimeMs, hash];

function withStatUpdates(fingerprint, statUpdates) {
    if (!fingerprint?.files || typeof fingerprint.files !== "object") return null;
    return {
        ...fingerprint.files,
        ...Object.fromEntries(statUpdates.map((file) => [file.rel, fingerprintEntry(file)])),
    };
}

// ── AST Shingles ─────────────────────────────────────────────────────────────

/** Replaces the shingles of the files `paths`, or of all files. Reuses shingles precomputed in workers when present. */
function replaceShingles({ root, sqliteStore, extraction }, codeNodes, paths) {
    if (paths) deleteAstShinglesOfFiles(sqliteStore, paths);
    const writer = createAstShinglesBatchWriter(sqliteStore, { clearAll: !paths });
    const precomputed = extraction?.shingles;
    const onlyPaths = paths ? new Set(paths) : null;
    const byPath = new Map();
    for (let i = 0; i < codeNodes.length; i++) {
        const n = codeNodes[i];
        if (!n?.path || isArtifactNode(n) || (onlyPaths && !onlyPaths.has(n.path))) continue;
        let list = byPath.get(n.path);
        if (!list) {
            list = [];
            byPath.set(n.path, list);
        }
        list.push(n);
    }
    for (const [rel, fileNodes] of byPath) {
        const ready = precomputed?.get(rel);
        if (ready) {
            for (let i = 0; i < ready.length; i++) {
                const s = ready[i];
                writer.push(rel, s.id, s.kind, s.startLine, s.endLine, s.tokenCount, s.blob);
            }
            continue;
        }
        try {
            const rows = computeFileShingles(readFileSync(join(root, rel), "utf8"), fileNodes);
            for (let i = 0; i < rows.length; i++) {
                const s = rows[i];
                writer.push(rel, s.id, s.kind, s.startLine, s.endLine, s.tokenCount, s.blob);
            }
        } catch {
            /* skip unreadable */
        }
    }
    writer.flush();
    precomputed?.clear();
}

// ── Nothing Changed ──────────────────────────────────────────────────────────

function runUnchangedSqliteBuild(ctx) {
    const { prior, sqliteStore, dbMeta, exportWiring, outDir, docsDirty, statUpdates, configHash, extensions } = ctx;
    if ((exportWiring || !ctx.graphOnly) && prior.edges === null)
        prior.edges = readGraphEdgesFromSqlite(sqliteStore) ?? [];
    if (ctx.wantShingles && !ctx.shinglesWereFresh) {
        withSqliteTransaction(sqliteStore, () => {
            replaceShingles(ctx, prior.nodes, null);
            setSqliteMetaMany(sqliteStore, { shingles_graph_version: String(dbMeta.graphVersion) });
        });
    }
    if (docsDirty) {
        if (prior.edges === null) prior.edges = [];
        tryWriteSearchIndex(ctx, prior, { dirtyPaths: [], deletedPaths: [] });
    }
    if (statUpdates.length) writeExtraction(sqliteStore, { statUpdates });
    if (exportWiring) {
        let diskMatches = false;
        if (dbMeta.graphHash) {
            try {
                diskMatches = contentHash(readFileSync(wiringPath(outDir), "utf8")) === dbMeta.graphHash;
            } catch {
                /* missing */
            }
        }
        if (dbMeta.wiringDirty || !diskMatches) {
            exportWiringToDisk(sqliteStore, outDir, prior);
            checkpointSqliteStore(outDir, "PASSIVE");
        }
    }
    const existingFp = readFingerprint(outDir);
    const sortedExt = (arr) => JSON.stringify([...(arr ?? [])].sort(compareUtf16));
    const fpStale =
        statUpdates.length > 0 ||
        docsDirty ||
        !existingFp?.dirs ||
        !existingFp?.docs ||
        !existingFp?.artifacts ||
        existingFp?.configHash !== configHash ||
        sortedExt(existingFp?.extensions) !== sortedExt(extensions);
    if (fpStale) saveBuildFingerprint(ctx, withStatUpdates(existingFp, statUpdates));
    if (prior.edges === null) {
        const counts = readGraphCountsFromSqlite(sqliteStore);
        return { nodes: prior.nodes, edges: null, ...counts, graph: prior, graphPath: wiringPath(outDir) };
    }
    return { nodes: prior.nodes, edges: prior.edges, graph: prior, graphPath: wiringPath(outDir) };
}

function stampDependencyNodes(nodes, manifestMounts) {
    const depPrefixes = manifestMounts?.dependencyPrefixes;
    for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        const isDep = Boolean(
            n.path && (isDependencyPath(n.path) || depPrefixes?.some((p) => pathUnderPrefix(n.path, p))),
        );
        if (isDep) {
            if (n.dependency !== true) nodes[i] = { ...n, dependency: true };
        } else if (n.dependency !== undefined) {
            const copy = { ...n };
            delete copy.dependency;
            nodes[i] = copy;
        }
    }
}

function buildManifestMountsMeta(manifestMounts) {
    const combined = [...(manifestMounts?.includePrefixes ?? []), ...(manifestMounts?.exactFiles ?? [])];
    return combined.length ? [...new Set(combined)].sort(compareUtf16) : undefined;
}

// ── Build From Changed Sources ───────────────────────────────────────────────

function groupPriorCodeNodes(priorNodes, clean) {
    if (!Array.isArray(priorNodes) || !clean?.size) return undefined;
    const byPath = new Map();
    for (let i = 0; i < priorNodes.length; i++) {
        const n = priorNodes[i];
        if (!n?.path || isArtifactNode(n) || !clean.has(n.path)) continue;
        let list = byPath.get(n.path);
        if (!list) {
            list = [];
            byPath.set(n.path, list);
        }
        list.push(n);
    }
    return byPath;
}

/**
 * The definitions and raw edges of all files, extracted now or kept from the last build, and what they mention by path.
 */
function gatherExtraction({ sqliteStore, extraction, clean, prior }) {
    const { nodes, rawEdges, entries } = extraction,
        fpEntries = {};
    for (const [rel, entry] of Object.entries(entries)) fpEntries[rel] = fingerprintEntry(entry);
    const nodesByPath = groupPriorCodeNodes(prior?.nodes, clean);
    for (const [rel, entry] of readExtraction(sqliteStore, clean, { nodesByPath })) {
        for (const node of entry.nodes) nodes.push(node);
        for (const edge of entry.rawEdges) rawEdges.push(edge);
        fpEntries[rel] = fingerprintEntry(entry);
    }
    Object.assign(extraction, { nodes: [], rawEdges: [], entries: {} });
    const { true: mentioning = [], false: linking = [] } = Object.groupBy(rawEdges, ({ mentions }) =>
        Boolean(mentions),
    );
    return {
        codeNodes: nodes.sort((a, b) => compareUtf16(a.id, b.id)),
        rawEdges: linking,
        mentions: new Map(mentioning.map(({ file, mentions }) => [file, mentions])),
        entries,
        fpEntries,
    };
}

function persistToSqlite(ctx, graph, { codeNodes, entries, configHash, resolveOptions, outsideNames }) {
    const { sqliteStore, isIncremental, statUpdates, dbMeta, dirtyPaths, deletedPaths, artifactBundle } = ctx;
    const { edges } = graph;
    let nextGraphVersion = dbMeta.graphVersion;
    tryExecSqlitePragma(sqliteStore.db, "PRAGMA cache_size = -16000;");
    withSqliteTransaction(sqliteStore, () => {
        writeExtraction(sqliteStore, { entries, statUpdates, deleted: deletedPaths, replaceAll: !isIncremental });
        for (const path of Object.keys(entries)) delete entries[path];
        nextGraphVersion = isIncremental
            ? writeGraphDiffToSqlite(sqliteStore, graph)
            : writeGraphToSqlite(sqliteStore, graph);
        if (ctx.graphOnly && !ctx.exportWiring) edges.length = 0;
        let nextShinglesVersion = "";
        if (ctx.wantShingles) {
            replaceShingles(
                ctx,
                codeNodes,
                isIncremental && ctx.shinglesWereFresh ? [...dirtyPaths, ...deletedPaths] : null,
            );
            nextShinglesVersion = String(nextGraphVersion);
        } else if (!isIncremental) {
            sqliteStore.db.exec("DELETE FROM ast_shingles;");
        } else if (dbMeta.shinglesGraphVersion !== "" && (dirtyPaths.size || deletedPaths.length)) {
            deleteAstShinglesOfFiles(sqliteStore, [...dirtyPaths, ...deletedPaths]);
        }
        tryExecSqlitePragma(sqliteStore.db, "PRAGMA cache_size = -2000; PRAGMA shrink_memory;");
        const canUpdateWords = isIncremental && dbMeta.searchReady;
        tryWriteSearchIndex(ctx, graph, {
            dirtyPaths: canUpdateWords ? dirtyPaths : undefined,
            deletedPaths: canUpdateWords ? deletedPaths : undefined,
            words: ctx.extraction.words,
        });
        ctx.extraction.words?.clear();
        setSqliteMetaMany(sqliteStore, {
            config_hash: configHash,
            artifacts_hash: artifactBundle.artifactsDigest,
            wiring_dirty: "1",
            graph_hash: "",
            luau_key: ctx.luauKey,
            outside_names: JSON.stringify(outsideNames),
            git_head: ctx.gitHead ?? "",
            shingles_graph_version: nextShinglesVersion,
        });
        writeResolveOptions(sqliteStore, resolveOptions);
    });
    return nextGraphVersion;
}

// ── Build From a Few Changed Files ───────────────────────────────────────────

function commitPartOfGraph(ctx, write, { dirtyPaths, markdownDocs, docsDigest, artifactsDigest }) {
    const {
        sqliteStore,
        statUpdates,
        extraction: { entries, nodes, words },
    } = ctx;
    return withSqliteTransaction(sqliteStore, () => {
        writeExtraction(sqliteStore, { entries, statUpdates });
        const built = write(sqliteStore);
        const hasDirty = Array.isArray(dirtyPaths) ? dirtyPaths.length > 0 : dirtyPaths.size > 0;
        let nextShinglesVersion = "";
        if (ctx.wantShingles) {
            if (hasDirty) replaceShingles(ctx, nodes, dirtyPaths);
            nextShinglesVersion = String(built.version);
        } else if (!hasDirty && ctx.shinglesWereFresh) {
            nextShinglesVersion = String(built.version);
        } else if (hasDirty && ctx.dbMeta.shinglesGraphVersion !== "") {
            deleteAstShinglesOfFiles(sqliteStore, dirtyPaths);
        }
        tryWriteSearchIndex(ctx, null, { words, dirtyPaths, dirtyNodes: nodes, markdownDocs, docsDigest });
        setSqliteMetaMany(sqliteStore, {
            artifacts_hash: artifactsDigest,
            wiring_dirty: "1",
            graph_hash: "",
            git_head: ctx.gitHead ?? "",
            shingles_graph_version: nextShinglesVersion,
        });
        return built;
    });
}

/** After an edit inside of definitions, with the same settings and docs. Null when it can matter to other files. */
function runEditBuild(ctx) {
    const { root, outDir, sqliteStore, extraction, clean, dirtyPaths, manifestMounts, dbMeta, statUpdates } = ctx,
        seen = readFingerprint(outDir);
    if (!seen || !dbMeta.searchReady) return null;
    stampDependencyNodes(extraction.nodes, manifestMounts);
    const update = findUpdate({ root, store: sqliteStore, edited: new Map(Object.entries(extraction.entries)), clean });
    lap("link the edited files");
    if (!update) return null;
    const { outsideNames, ...part } = update;
    const built = commitPartOfGraph(
        ctx,
        (store) => {
            setSqliteMetaMany(store, { outside_names: JSON.stringify(outsideNames) });
            return replaceCodeInSqlite(store, { relations: CODE_RELATIONS, ...part });
        },
        { dirtyPaths, docsDigest: dbMeta.docsHash, artifactsDigest: dbMeta.artifactsHash },
    );
    lap("write the changes");
    const changed = [...Object.entries(extraction.entries).map(([rel, entry]) => ({ rel, ...entry })), ...statUpdates];
    writeFingerprint(outDir, withStatUpdates(seen, changed), { ...seen, root, dirMtimes: ctx.preWalkDirMtimes });
    priorNodesCache.delete(resolve(outDir));
    const env = resolvedEnvCache.get(resolve(outDir));
    if (env?.graphVersion === dbMeta.graphVersion) env.graphVersion = built.version;
    return { ...built, edges: null, graphPath: wiringPath(outDir) };
}

/** After a change of settings or docs that does not matter to how imports are found. */
function runDocsBuild(ctx) {
    const { root, outDir, sqliteStore, prior, docsBundle, artifactBundle, exportWiring } = ctx;
    const { codeNodes, rawEdges, mentions, fpEntries } = gatherExtraction(ctx);
    const { edges: codeEdges } = linkCode(
        codeNodes,
        rawEdges.filter(({ types }) => !types),
        { ...readResolveOptions(sqliteStore, root), repoFileSet: artifactBundle.repoFileSet },
    );
    const art = linkArtifacts(ctx, codeNodes, codeEdges, mentions),
        edges = dedupeAndSortEdges(codeEdges, art.edges).filter(
            ({ relation }) => !BETWEEN_DEFINITIONS.includes(relation),
        );
    const built = commitPartOfGraph(
        ctx,
        (store) => replaceDocsInSqlite(store, { kept: BETWEEN_DEFINITIONS, nodes: art.nodes, edges }),
        { dirtyPaths: [], ...docsBundle, ...artifactBundle },
    );
    const nodes = [...codeNodes, ...art.nodes].sort((a, b) => compareUtf16(a.id, b.id));
    const graph = {
        meta: { ...prior.meta, nodeCount: built.nodeCount, edgeCount: built.edgeCount },
        nodes,
        edges: exportWiring || !ctx.graphOnly ? readGraphEdgesFromSqlite(sqliteStore) : null,
    };
    finalizeBuildPostCommit(ctx, {
        graph,
        checkpoint: true,
        nextGraphVersion: built.version,
        nodes,
        fpEntries: withStatUpdates({ files: fpEntries }, ctx.statUpdates),
    });
    return { ...built, nodes, edges: graph.edges, graph, graphPath: wiringPath(outDir) };
}

// ── Build Everything ─────────────────────────────────────────────────────────

function linkArtifacts(
    { root, artifactBundle: { files, repoFileSet, repoDirSet, adapters }, outDir },
    codeNodes,
    codeEdges,
    mentions,
) {
    return extractAndResolveArtifactLinks(root, codeNodes, {
        artifactFiles: files,
        repoFileSet,
        repoDirSet,
        adapters,
        existingEdges: codeEdges,
        mentions,
        outDir,
    });
}

function runResolutionBuild(ctx) {
    const {
        outDir,
        exportWiring,
        discoveredScopes,
        root,
        goModules,
        tsConfigs,
        packageConfigs,
        ecoManifests,
        configBundle,
        artifactBundle,
        manifestMounts,
    } = ctx;
    const { codeNodes, rawEdges, mentions, entries, fpEntries } = gatherExtraction(ctx);
    lap("read facts of unchanged files");
    stampDependencyNodes(codeNodes, manifestMounts);
    const finalScopes = applyMinSubstanceGuard(discoveredScopes, codeNodes);
    const sameScopes = isSameScopes(finalScopes, ctx.scopes);
    const walked = sameScopes ? ctx.walked : (ctx.walked ?? ctx.ensureWalked().walked);
    const finalBundle = sameScopes
        ? configBundle
        : readResolverConfigBundle(root, walked, finalScopes, outDir, configBundle);
    const finalConfigHash = sameScopes
        ? ctx.configHash
        : resolverConfigHash(root, walked, finalScopes, goModules, { bundle: finalBundle, outDir });
    if (finalBundle?.configContents instanceof Map) finalBundle.configContents = new Map();

    const resolveOptions = {
        goModules,
        root,
        scopes: finalScopes,
        discoveredScopes,
        tsConfigs,
        packageConfigs,
        configFiles: finalBundle.configFiles,
        dependencyPrefixes: manifestMounts?.dependencyPrefixes,
        ...ecoManifests,
    };
    const { edges: codeEdges, outsideNames } = linkCode(codeNodes, rawEdges, {
        ...resolveOptions,
        repoFileSet: artifactBundle?.repoFileSet,
        adapters: artifactBundle?.adapters,
    });
    rawEdges.length = 0;
    codeEdges.sort(edgeOrder);
    lap("link code");

    const art = linkArtifacts(ctx, codeNodes, codeEdges, mentions);
    mentions.clear();
    lap("link docs, settings and routes");
    const nodes =
        art.nodes.length > 0 ? [...codeNodes, ...art.nodes].sort((a, b) => compareUtf16(a.id, b.id)) : codeNodes;
    const edges = art.edges.length > 0 ? dedupeAndSortEdges(codeEdges, art.edges) : codeEdges;
    const nodeCount = nodes.length,
        edgeCount = edges.length;
    const graph = {
        meta: buildGraphMeta(
            nodeCount,
            edgeCount,
            ctx,
            finalScopes,
            finalConfigHash,
            buildManifestMountsMeta(manifestMounts),
        ),
        nodes,
        edges,
    };
    const nextGraphVersion = persistToSqlite(ctx, graph, {
        codeNodes,
        entries,
        configHash: finalConfigHash,
        resolveOptions,
        outsideNames,
    });
    lap("write index");
    finalizeBuildPostCommit(ctx, {
        graph,
        checkpoint: !ctx.graphOnly,
        cleanLegacy: !ctx.isIncremental,
        shrinkDb: true,
        nextGraphVersion,
        nodes,
        fpEntries,
        fpExtra: { configBundle: finalBundle, configHash: finalConfigHash },
        envOverrides: { scopes: finalScopes, configBundle: finalBundle, configHash: finalConfigHash },
    });
    return {
        nodes,
        edges: ctx.graphOnly && !exportWiring ? null : edges,
        nodeCount,
        edgeCount,
        graph,
        graphPath: wiringPath(outDir),
    };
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
            const hit = readFileSync(packed, "utf8")
                .split(/\r?\n/)
                .find((l) => l && !l.startsWith("#") && !l.startsWith("^") && l.endsWith(` ${ref}`));
            if (hit) return hit.split(" ")[0];
        }
    } catch {
        /* not a git repo or unborn HEAD */
    }
    return null;
}

function resolveSeedAndDrift(root, outDir, opts) {
    let seed = { seeded: false, worktreeSqliteSeed: false, delta: null };
    if (opts.reuse !== false && !opts.skipSeed) {
        if (!sqliteHasGraph(outDir)) {
            const wt = prepareWorktreeDeltaIndex(root, { contextDir: opts.contextDir, computeDelta: true });
            if (wt.bootstrapped)
                seed = { seeded: true, from: wt.parentRoot, worktreeSqliteSeed: true, delta: wt.delta ?? null };
        }
        if (!seed.seeded)
            seed = { ...seedGraph(root, { contextDir: opts.contextDir }), worktreeSqliteSeed: false, delta: null };
    }
    let knownDrift = opts.knownDrift;
    if (knownDrift === undefined && seed.worktreeSqliteSeed && seed.delta?.parentHead && seed.delta?.worktreeHead) {
        let seededGitHead = null;
        try {
            const store = openSqliteStore(outDir, { create: false, readOnly: true });
            seededGitHead = getSqliteMeta(store, "git_head") || readGraphMetaFromSqlite(store)?.gitHead || null;
        } catch {
            /* fallback to safe scan */
        }
        if (seededGitHead && seededGitHead === seed.delta.parentHead) {
            knownDrift = { added: seed.delta.added, changed: seed.delta.modified, removed: seed.delta.deleted };
        }
    }
    return { seed, knownDrift };
}

function tryReusePersistedEnv(root, outDir, sqliteStore, opts, prior, dbMeta, extraction) {
    if (
        !opts.configsUnchanged ||
        !opts.docsUnchanged ||
        !opts.artifactsUnchanged ||
        !opts.noFileAddRemove ||
        opts.includeDocs === false ||
        !prior ||
        !dbMeta.docsHash ||
        opts.onlyDirs?.length > 0 ||
        opts.extensions?.length > 0
    )
        return null;
    const fp = readFingerprint(outDir);
    if (!fp?.configs || !fp?.docs || !fp?.artifacts || fp.configHash !== prior.meta?.config_hash) return null;
    if (Object.keys(fp.artifacts).length >= 5000) return null;
    const saved = readResolveOptions(sqliteStore, root);
    if (!saved?.discoveredScopes || !saved.scopes || !saved.configFiles) return null;
    const kept =
        saved.discoveredScopes.length > 1
            ? (prior.nodes ?? []).filter((n) => !isArtifactNode(n) && extraction.clean.has(n.path))
            : [];
    const scopes = applyMinSubstanceGuard(saved.discoveredScopes, [...kept, ...extraction.nodes]);
    if (!isSameScopes(scopes, saved.scopes)) return null;
    const walked = opts.knownDrift?._walked;
    if (!Array.isArray(walked)) return null;
    const artifactBundle = readArtifactFilesBundle(root, { outDir, walked });
    if (artifactBundle.leftOut) return null;
    return {
        walked: null,
        discoveredScopes: saved.discoveredScopes,
        docsBundle: { docsDigest: dbMeta.docsHash, docSnapshots: fp.docs, markdownDocs: [] },
        artifactBundle,
        scopes,
        goModules: saved.goModules ?? [],
        tsConfigs: saved.tsConfigs ?? [],
        packageConfigs: saved.packageConfigs ?? [],
        ecoManifests: {
            cargoCrates: saved.cargoCrates ?? new Map(),
            cargoCrateRoots: saved.cargoCrateRoots ?? [],
            cargoCrateRootFiles: saved.cargoCrateRootFiles ?? new Set(),
            composerPsr4: saved.composerPsr4 ?? [],
            pythonRoots: saved.pythonRoots ?? [],
            swiftTargets: saved.swiftTargets ?? new Map(),
            dartPackages: saved.dartPackages ?? new Map(),
            packageDirs: saved.packageDirs ?? new Map(),
            foundryRemappings: saved.foundryRemappings ?? [],
            cIncludeDirs: saved.cIncludeDirs ?? [],
        },
        configBundle: {
            configFiles: saved.configFiles,
            configContents: new Map(),
            configSnapshots: fp.configs,
            hashParts: [],
        },
        configHash: fp.configHash,
    };
}

function resolveBuildEnvInputs(root, outDir, sqliteStore, opts, prior, dbMeta, extraction, ensureWalked, pre) {
    const cachedEnv = resolvedEnvCache.get(resolve(outDir));
    if (
        opts.configsUnchanged &&
        opts.docsUnchanged &&
        opts.artifactsUnchanged &&
        opts.noFileAddRemove &&
        opts.includeDocs !== false &&
        prior &&
        cachedEnv?.artifactBundle &&
        cachedEnv.graphVersion === dbMeta.graphVersion &&
        prior.meta?.config_hash === cachedEnv.configHash
    ) {
        return { ...cachedEnv, walked: null };
    }
    const persisted = tryReusePersistedEnv(root, outDir, sqliteStore, opts, prior, dbMeta, extraction);
    if (persisted) return persisted;
    const w = ensureWalked();
    const discoveredScopes = pre.discoveredScopes ?? discoverScopes(root, w.repoFiles, opts.contextDir);
    const docsBundle = pre.docsBundle ?? readMarkdownDocsBundle(root, opts.includeDocs, { outDir, walked: w.walked });
    const artifactBundle = pre.artifactBundle ?? readArtifactFilesBundle(root, { outDir, walked: w.walked });
    if (artifactBundle.leftOut)
        extraction.errors.push(
            `${plural(artifactBundle.leftOut, "document or settings file")} left out: only ${artifactBundle.files.length} are read for links to code`,
        );
    const kept =
        discoveredScopes.length > 1
            ? (prior?.nodes ?? []).filter((n) => !isArtifactNode(n) && extraction.clean.has(n.path))
            : [];
    const scopes = applyMinSubstanceGuard(discoveredScopes, [...kept, ...extraction.nodes]);
    const goModules = pre.goModules ?? readGoModules(root, w.walked);
    const tsConfigs = pre.tsConfigs ?? readTsConfigs(root, w.walked);
    const packageConfigs = pre.packageConfigs ?? readPackageConfigs(root, w.walked);
    const ecoManifests = pre.ecoManifests ?? readEcosystemManifests(root, w.walked);
    const configBundle = readResolverConfigBundle(root, w.walked, scopes, outDir);
    const configHash = resolverConfigHash(root, w.walked, scopes, goModules, { bundle: configBundle, outDir });
    return {
        walked: w.walked,
        discoveredScopes,
        docsBundle,
        artifactBundle,
        scopes,
        goModules,
        tsConfigs,
        packageConfigs,
        ecoManifests,
        configBundle,
        configHash,
    };
}

function loadPriorGraphSummary(outDir, sqliteStore, dbMeta) {
    const sqlMeta = readGraphMetaFromSqlite(sqliteStore);
    if (!sqlMeta) return null;
    return { meta: sqlMeta, nodes: getOrLoadCachedPriorNodes(outDir, sqliteStore, dbMeta.graphVersion), edges: null };
}

function writeBuildStatsAndHistory(root, outDir, built, sortedLanguages) {
    const nodeCount = built.nodeCount ?? built.nodes.length;
    patchStats(root, {
        dirty: false,
        staleCount: 0,
        syncing: false,
        syncedAt: new Date().toISOString(),
        nodeCount,
        edgeCount: built.edgeCount ?? built.edges?.length ?? 0,
        languages: sortedLanguages,
        totalCount: nodeCount,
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
            for (const n of nodes)
                if (n?.path && !isArtifactNode(n))
                    countsByPath.set(n.path, (countsByPath.get(n.path) ?? 0) + (n.kind !== "file" ? 1 : 0));
            writeIndex(
                outDir,
                [...countsByPath.entries()]
                    .sort((a, b) => compareUtf16(a[0], b[0]))
                    .map(([path, symbols]) => ({ path, symbols })),
                graph,
            );
        }
        if (!opts.contextDir) writeBuildStatsAndHistory(root, outDir, built, sortedLanguages);
    }
    if (opts.gitHistory !== false && hasGitRepo(root)) {
        try {
            syncGitHistoryIndex(root, outDir);
        } catch {
            /* best-effort */
        }
    }
    if (built.byKind && built.byRelation)
        return { cardsWritten: cardStats.written, byKind: built.byKind, byRelation: built.byRelation };
    const byKind = {},
        byRelation = {};
    for (const n of nodes) byKind[n.kind] = (byKind[n.kind] ?? 0) + 1;
    for (const e of edges ?? []) byRelation[e.relation] = (byRelation[e.relation] ?? 0) + 1;
    return { cardsWritten: cardStats.written, byKind, byRelation };
}

function createWalkController(root, walkCfg, onlyDirs, opts) {
    let walked =
        Array.isArray(opts.walked) && (opts.artifactsUnchanged !== false || opts.knownDrift?._walkedFull === true)
            ? opts.walked
            : null;
    let repoFiles = walked ? filterByOnlyDirs(walked, root, onlyDirs) : null;
    const leftOut = [];
    const ensureWalked = () => {
        if (!walked) {
            walked = walkDir(root, walkCfg.includeDirs, {
                followSubmodules: walkCfg.followSubmodules,
                followNestedRepos: walkCfg.followNestedRepos,
                leftOut,
            });
            repoFiles = filterByOnlyDirs(walked, root, onlyDirs);
        }
        return { walked, repoFiles };
    };
    return { ensureWalked, getWalked: () => walked, leftOut };
}

function runBuildWithSettings(ctx, readEnv) {
    const { isIncremental, outDir, sqliteStore, dbMeta, dirtyPaths, deletedPaths } = ctx;
    const prior = isIncremental ? loadPriorGraphSummary(outDir, sqliteStore, dbMeta) : null,
        env = readEnv(prior);
    lap("read settings and docs");
    const full = {
        ...ctx,
        ...env,
        prior,
        walked: env.walked ?? ctx.walked,
        docsDirty: dbMeta.docsHash !== env.docsBundle.docsDigest,
    };
    const isCodeUnchanged =
        prior &&
        !dirtyPaths.size &&
        !deletedPaths.length &&
        dbMeta.searchReady &&
        prior.meta?.config_hash === env.configHash;
    if (!isCodeUnchanged) return runResolutionBuild(full);
    return dbMeta.artifactsHash === env.artifactBundle.artifactsDigest
        ? runUnchangedSqliteBuild(full)
        : runDocsBuild(full);
}

/**
 * Whether only the content of some files changed, so that the settings and the resolved paths of before still count.
 */
const isEditOnly = ({ isIncremental, dirtyPaths, deletedPaths }, opts) =>
    isIncremental &&
    dirtyPaths.size > 0 &&
    !deletedPaths.length &&
    opts.graphOnly &&
    !opts.exportWiring &&
    opts.configsUnchanged &&
    opts.docsUnchanged &&
    opts.artifactsUnchanged &&
    opts.noFileAddRemove;

function readSettingsAhead(root, outDir, opts, { walked, repoFiles }) {
    return {
        discoveredScopes: discoverScopes(root, repoFiles, opts.contextDir),
        docsBundle: readMarkdownDocsBundle(root, opts.includeDocs, { outDir, walked }),
        artifactBundle: readArtifactFilesBundle(root, { outDir, walked }),
        ...readAllManifestInputs(root, walked),
    };
}

export async function buildGraph(dir, opts = {}) {
    const root = resolve(dir);
    const outDir = contextDirFor(root, opts.contextDir);
    assertCacheTarget(root, outDir);
    const lockCache = join(outDir, CACHE_DIR);
    if (opts._lockToken !== undefined) {
        const holder = readJson(join(lockCache, ".sync.lock"));
        if (!opts._lockToken || holder?.pid !== process.pid || holder.token !== opts._lockToken)
            throw new Error("Invalid graph lock handoff");
        return buildLocked(root, outDir, opts);
    }
    const token = crypto.randomUUID();
    if (!(await waitForBuildLock(lockCache, token, opts.lockTimeoutMs ?? 5000)))
        throw new Error(`timed out waiting for graph build lock: ${lockCache}`);
    try {
        return await buildLocked(root, outDir, opts);
    } finally {
        releaseLockIn(lockCache, process.pid, token);
    }
}

async function buildLocked(root, outDir, opts) {
    const preWalkDirMtimes =
        opts.dirMtimes && typeof opts.dirMtimes === "object" ? opts.dirMtimes : snapshotDirMtimes(root, outDir);
    const walkCfg = readWalkConfig(root, opts.contextDir);
    const onlyDirs = opts.onlyDirs?.length > 0 ? new Set(opts.onlyDirs) : undefined;
    const canDeferWalk = Boolean(opts.skipWalk && Array.isArray(opts.sourceStats) && opts.artifactsUnchanged !== false);
    const walker = createWalkController(root, walkCfg, onlyDirs, opts);
    if (!canDeferWalk) walker.ensureWalked();
    const files = Array.isArray(opts.sourceStats)
        ? opts.sourceStats
        : listSourceStats(root, outDir, walker.ensureWalked().repoFiles, onlyDirs, opts.extensions, {
              includeFixtures: opts.includeFixtures,
          });
    const { seed, knownDrift } = resolveSeedAndDrift(root, outDir, opts);
    if (!opts.graphOnly) ensureGitignored(root, outDir);

    const sqliteStore = openSqliteStore(outDir, { create: true }),
        dbMeta = readBuildDbMeta(sqliteStore);
    lap("find files, open index");
    const known = opts.reuse === false ? null : readKnownFiles(sqliteStore),
        isIncremental = known !== null;
    const shinglesWereFresh =
        isIncremental && dbMeta.graphVersion > 0 && dbMeta.shinglesGraphVersion === String(dbMeta.graphVersion);
    const wantShingles = Boolean(opts.computeShingles === true || shinglesWereFresh);
    const { isLuau, key: luauKey } = luauMode(walkCfg.manifestMounts);
    let pre = {};
    const extraction = await extractSourceFiles(files, known, {
        reuse: opts.reuse,
        countWords: true,
        computeShingles: wantShingles,
        preEncodeRawEdges: true,
        isLuau,
        luauChanged: dbMeta.luauKey !== luauKey,
        changed: knownDrift ? new Set([...knownDrift.changed, ...knownDrift.added]) : undefined,
        meanwhile: () => {
            if (!canDeferWalk) pre = readSettingsAhead(root, outDir, opts, walker.ensureWalked());
        },
    });
    lap("extract changed files");
    const { errors, clean, statUpdates } = extraction,
        paths = new Set(files.map(({ rel }) => rel));
    errors.push(...walker.leftOut.map(([abs, message]) => `${relPosix(root, abs)}: ${message}`));
    const dirtyPaths = new Set(Object.keys(extraction.entries)),
        deletedPaths = [...(known?.keys() ?? [])].filter((path) => !paths.has(path));
    const sortedLanguages = [...new Set(files.map(({ rel }) => languageLabelOf(rel)).filter(Boolean))].sort(
        compareUtf16,
    );
    const ctx = {
        root,
        outDir,
        gitHead: readGitHeadSha(root),
        ensureWalked: walker.ensureWalked,
        files,
        preWalkDirMtimes,
        extraction,
        clean,
        statUpdates,
        luauKey,
        sortedLanguages,
        sqliteStore,
        dbMeta,
        isIncremental,
        wantShingles,
        shinglesWereFresh,
        dirtyPaths,
        deletedPaths,
        graphOnly: Boolean(opts.graphOnly),
        exportWiring: Boolean(opts.exportWiring),
        manifestMounts: walkCfg.manifestMounts,
        onlyDirs,
        extensions: opts.extensions,
        errors,
    };
    const readEnv = (prior) =>
        resolveBuildEnvInputs(root, outDir, sqliteStore, opts, prior, dbMeta, extraction, walker.ensureWalked, pre);
    const built =
        (isEditOnly(ctx, opts) && runEditBuild(ctx)) ||
        runBuildWithSettings({ ...ctx, walked: walker.getWalked() }, readEnv);
    const { cardsWritten, byKind, byRelation } = await finalizeGraphBuildOutput(
        root,
        outDir,
        opts,
        built,
        sortedLanguages,
    );
    lap("finish");
    return {
        contextDir: outDir,
        graphPath: built.graphPath,
        cards: cardsWritten,
        files: files.length,
        parsed: dirtyPaths.size - extraction.shared,
        reused: clean.size + extraction.shared,
        seededFrom: seed.from,
        nodes: built.nodeCount ?? built.nodes.length,
        edges: built.edgeCount ?? built.edges?.length ?? 0,
        byKind,
        byRelation,
        languages: sortedLanguages,
        errors,
    };
}
