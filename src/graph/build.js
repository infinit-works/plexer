/**
 * `buildGraph` — build SQLite graph index, ask index, and optional wiring.json / cards.
 */
import { existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import { isFileLikeNode, walkDir } from "../util/fs.js";
import { assertCacheTarget } from "../util/cache-target.js";
import { parseJsonc } from "../util/jsonc.js";
import { CACHE_DIR, contextDirFor, ensureGitignored, ensureSearchable, wiringPath } from "../context/node-file.js";
import { peekGraphCache, registerExternalNodesLookup, registerGraphCacheClearer, registerGraphLoadedHook } from "../context/graph-store.js";
import { contentHash, ensureMapSet, GENERIC_MEMBER_NAMES } from "../util/id.js";
import { isDependencyPath, pathUnderPrefix, relPosix, toPosixPath } from "../util/paths.js";
import { acquireLockIn, patchStats, readJson, releaseLockIn, resolveGitExcludePath } from "../util/state.js";
import { readWalkConfig } from "./walk-config.js";
import {
    emptyExtractCache, extractSourceFilesIncremental, extractorStamp, loadExtractCacheFiles,
    syncExtractStatsRevision, writeExtractCache, writeExtractCacheIncremental,
} from "./extract-cache.js";
import {
    collectResolverConfigPaths, isResolverConfigFilename, readFingerprint,
    resolveExtendedTsConfigTarget, snapshotDirMtimes, writeFingerprint,
} from "./fingerprint.js";
export { collectResolverConfigPaths, isResolverConfigFilename };
import { resolveGitDirs, seedGraph } from "./seed.js";
import { filterByOnlyDirs, listSourceStats } from "./source-files.js";
import { resolveEdges } from "./resolve.js";
import { compareUtf16, edgeOrder, writeGraphStreaming } from "../storage/wiring-io.js";
import { extractAndResolveArtifactLinks, extractCodeFileArtifactEdgesOnly, readArtifactFilesBundle } from "./artifact-links.js";
import { hasAnyCrossFileArtifactIndicator } from "./artifact-code-links.js";
import { MAX_ARTIFACT_BYTES, readSmallTextStatus } from "./artifact-shared.js";
import { collectMarkdownDocFiles, computeStaticPagerankArray, writeAskIndex } from "../ask/index-file.js";
import { hasGitRepo, syncGitHistoryIndex } from "../ask/git-history.js";
import { ARTIFACT_LINK_RELATIONS, isArtifactNode } from "../context/symbol-query.js";
import { scopeOf } from "../context/scopes.js";
import { discoverScopes } from "./scope-discovery.js";
import {
    checkpointSqliteStore, cleanupLegacyCacheFiles, computeNormalizedShingles,
    createAstShinglesBatchWriter, createBatchInserter, encodeShingleHashes, getSqliteMeta,
    openSqliteStore, padBucketArgs, prepareStmt, queryCodeAssetEdgesFromSqlite,
    queryNodesByPathFromSqlite, readGraphCountsFromSqlite, readGraphEdgesFromSqlite,
    readGraphMetaFromSqlite, readGraphNodesFromSqlite, replaceArtifactsInSqlite,
    hasIncomingArtifact, replaceAstShinglesForFiles, setSqliteMeta, setSqliteMetaMany, sqliteHasGraph,
    updateGraphConeInSqlite, withSqliteTransaction, writeGraphToSqlite,
} from "../storage/sqlite-store.js";
import { prepareWorktreeDeltaIndex } from "../storage/worktree.js";

const RESOLVER_SCHEMA_VERSION = "v2-untyped-member";
const MIN_SCOPE_NODES = 5;
const CLASSLIKE_KINDS = new Set(["class", "interface", "trait", "struct"]);
const BARREL_LEAF_STEMS = new Set(["index", "__init__", "init", "mod"]);
const CONTEXT_STRUCTURAL_RELATIONS = new Set(["reexports", "extends", "implements", "imports"]);
const CONE_ARTIFACT_SCAN_REF_KINDS = new Set([
    "code_io", "code_dir_io", "code_path_join", "rust_include", "go_embed",
    "dynamic_loader", "dynamic_loader_recursive", "doc_comment", "doc_comment_url",
]);
const SHINGLE_SYMBOL_KINDS = new Set(["function", "method", "class", "struct", "interface", "trait", "impl", "module"]);
const MIN_SHINGLE_TOKENS = 28;
const WEB_CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;
const HTML_ARTIFACT_EXT_RE = /\.(?:html?|ejs|hbs|njk|twig|jinja2?)$/i;
const DOM_MOUNT_INDICATOR_RE = /\b(?:getElementById|querySelector(?:All)?|dataset|getAttribute|setAttribute|hasAttribute)\b|data-[a-z0-9_-]+/i;
const SUPPORTED_STEM_EXT_RE = /\.(?:d\.(?:ts|mts|cts)|tsx|jsx|mts|cts|ts|mjs|cjs|js|pyi|py|go|java|kt|kts|swift|php|r|rs|c|h|cpp|cc|cxx|hpp|hh|hxx|h\+\+|c\+\+|inl|ipp|tpp|ixx|rb|cs|scala|sc|ex|exs|sol|ml|mli|zig|dart|clj|cljs|cljc|bb|nix|lua|luau|vue|svelte|astro|sh|bash|zsh|sql|tf|tfvars|hcl|proto|graphql|gql|m|mm|hs|gleam|cu|cuh)$/i;
const BUILTIN_HIERARCHY_SKIP = new Set([
    "map", "set", "weakmap", "weakset", "error", "typeerror", "rangeerror", "syntaxerror",
    "array", "object", "promise", "date", "regexp", "buffer", "string", "number", "boolean",
    "uint8array", "int8array", "uint16array", "int16array", "uint32array", "int32array",
    "float32array", "float64array", "bigint64array", "biguint64array", "arraybuffer",
    "dataview", "url", "urlsearchparams", "eventtarget", "eventemitter", "stream",
    "readable", "writable", "transform", "duplex", "abortcontroller", "abortsignal",
]);
const TS_CONFIG_PRIORITY = new Map([
    ["tsconfig.json", 0], ["tsconfig.app.json", 1], ["jsconfig.json", 2],
    [".jsconfig", 3], ["tsconfig.base.json", 4],
]);
const CMAKE_INC_KEYWORDS = new Set(["PUBLIC", "PRIVATE", "INTERFACE", "SYSTEM", "BEFORE", "AFTER"]);
const SYM_DEP_BUCKETS = [4, 16, 64, 256];
const SYM_DEP_PLACEHOLDERS = new Map(SYM_DEP_BUCKETS.map((sz) => [sz, Array(sz).fill("?").join(",")]));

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
const isBuildArtifactRel = (e) => ARTIFACT_LINK_RELATIONS.has(e.relation) || (e.relation === "schema_link" && Boolean(e.refKind));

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

const isTsOrJsConfigName = (b) => b === ".jsconfig" || /^(?:ts|js)config(?:\.[^/]+)?\.json$/i.test(b);
const expandConfigDir = (raw) => (typeof raw === "string" && raw.includes("${configDir}") ? raw.replace(/\$\{configDir\}/g, ".") : raw);

function rebaseTsConfigPathsMap(pathsMap, absFromBase, absToBase) {
    if (!pathsMap || typeof pathsMap !== "object") return null;
    const rebased = {};
    for (const [pattern, targets] of Object.entries(pathsMap)) {
        if (!Array.isArray(targets)) continue;
        rebased[pattern] = targets.map((raw) => {
            if (typeof raw !== "string" || !raw) return raw;
            const t = expandConfigDir(raw);
            if (!t || t.startsWith("/") || t.includes("${") || absFromBase === absToBase) return t;
            let rel = relPosix(absToBase, resolve(absFromBase, t)) || ".";
            if (t.endsWith("/") && rel !== "." && !rel.endsWith("/")) rel += "/";
            return rel;
        });
    }
    return rebased;
}

function mergeTsConfigExtends(abs, exts, parsedCache, resolvedCache, absRoot, visited) {
    let baseAbs = null, paths = null, pathsBaseAbs = null;
    for (const extRaw of exts) {
        const extPath = resolveExtendedTsConfigTarget(abs, extRaw, absRoot);
        const parent = extPath && resolveTsConfigChain(extPath, parsedCache, resolvedCache, absRoot, visited);
        if (!parent) continue;
        if (parent.absBaseUrl) baseAbs = parent.absBaseUrl;
        if (!parent.paths || typeof parent.paths !== "object") continue;
        const targetBase = parent.absBaseUrl ?? dirname(resolve(extPath));
        if (!paths) { paths = { ...parent.paths }; pathsBaseAbs = targetBase; }
        else paths = { ...paths, ...rebaseTsConfigPathsMap(parent.paths, targetBase, pathsBaseAbs ?? targetBase) };
    }
    return { baseAbs, paths, pathsBaseAbs };
}

function resolveTsConfigChain(filePath, parsedCache, resolvedCache, absRoot = null, visited = new Set()) {
    const abs = resolve(filePath);
    if (resolvedCache.has(abs)) return resolvedCache.get(abs);
    if (visited.has(abs)) return null;
    visited.add(abs);
    let parsed = parsedCache.get(abs);
    if (parsed === undefined) {
        try { parsed = parseJsonc(readFileSync(abs, "utf8")); } catch { parsed = null; }
        parsedCache.set(abs, parsed);
    }
    if (!parsed || typeof parsed !== "object") { visited.delete(abs); return null; }

    const exts = typeof parsed.extends === "string"
        ? [parsed.extends]
        : (Array.isArray(parsed.extends) ? parsed.extends.filter((x) => typeof x === "string") : []);
    const inh = mergeTsConfigExtends(abs, exts, parsedCache, resolvedCache, absRoot, visited);
    visited.delete(abs);

    const cfgDir = dirname(abs);
    const ownBase = typeof parsed.compilerOptions?.baseUrl === "string" ? expandConfigDir(parsed.compilerOptions.baseUrl) : null;
    const absBaseUrl = ownBase !== null ? resolve(cfgDir, ownBase) : inh.baseAbs;
    const anchor = absBaseUrl ?? cfgDir;
    let mergedPaths = inh.paths ? rebaseTsConfigPathsMap(inh.paths, inh.pathsBaseAbs ?? cfgDir, anchor) : null;
    if (parsed.compilerOptions?.paths && typeof parsed.compilerOptions.paths === "object") {
        const own = rebaseTsConfigPathsMap(parsed.compilerOptions.paths, cfgDir, anchor);
        mergedPaths = mergedPaths ? { ...mergedPaths, ...own } : own;
    }
    const result = { absBaseUrl, baseUrl: absBaseUrl ? (relPosix(cfgDir, absBaseUrl) || ".") : null, paths: mergedPaths };
    resolvedCache.set(abs, result);
    return result;
}

function readTsConfigs(root, repoFiles) {
    const absRoot = resolve(root);
    const configs = [], seen = new Set(), parsedCache = new Map(), resolvedCache = new Map();
    const dotJsCfg = join(root, ".jsconfig");
    const candidates = existsSync(dotJsCfg) ? [...repoFiles, dotJsCfg] : repoFiles;
    for (const f of candidates) {
        const b = basename(f);
        if (!isTsOrJsConfigName(b)) continue;
        const abs = resolve(f);
        if (seen.has(abs)) continue;
        seen.add(abs);
        const cfg = resolveTsConfigChain(abs, parsedCache, resolvedCache, absRoot);
        if (!cfg) continue;
        configs.push({
            dir: relPosix(root, dirname(abs)), baseUrl: cfg.baseUrl, paths: cfg.paths,
            _priority: TS_CONFIG_PRIORITY.get(b) ?? 5, _name: b,
        });
    }
    configs.sort((a, b) => b.dir.length - a.dir.length || compareUtf16(a.dir, b.dir) || a._priority - b._priority || compareUtf16(a._name, b._name));
    return configs.map(({ dir, baseUrl, paths }) => ({ dir, baseUrl, paths }));
}

function readPackageConfigs(root, repoFiles) {
    const pkgs = [];
    for (const f of repoFiles) {
        if (basename(f) !== "package.json") continue;
        try {
            const p = JSON.parse(readFileSync(f, "utf8"));
            if (!p || typeof p !== "object") continue;
            const str = (v) => (typeof v === "string" ? v : null);
            pkgs.push({
                dir: relPosix(root, dirname(f)), name: str(p.name), main: str(p.main),
                module: str(p.module), types: str(p.types) ?? str(p.typings),
                exports: p.exports ?? null, imports: p.imports ?? null,
            });
        } catch { /* skip unreadable package.json */ }
    }
    return pkgs.sort((a, b) => b.dir.length - a.dir.length || compareUtf16(a.dir, b.dir));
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
        for (const tm of raw.matchAll(/\.(?:executableT|t)arget\s*\(\s*name\s*:\s*"([^"]+)"([^)]*)\)/g)) {
            const relT = /path\s*:\s*"([^"]+)"/.exec(tm[2])?.[1] ?? `Sources/${tm[1]}`;
            const norm = joinRelDir(dirPrefix, relT);
            if (norm) out.swiftTargets.set(tm[1], norm);
        }
    },
    "pubspec.yaml": (raw, dirPrefix, out) => {
        const m = /^\s*name\s*:\s*([A-Za-z0-9_]+)\s*$/m.exec(raw);
        if (m) out.dartPackages.set(m[1], dirPrefix || ".");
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
    dartPackages: new Map(), foundryRemappings: [], cIncludeDirs: [],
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
    for (const { relPath, absPath } of collectMarkdownDocFiles(resolve(root), undefined, opts)) {
        try {
            const st = statSync(absPath);
            if (!st.isFile()) continue;
            const oversized = st.size > MAX_MD_DOC_BYTES;
            const raw = oversized ? null : readFileSync(absPath, "utf8");
            const hash = oversized ? contentHash(`${relPath}:${st.size}:${st.mtimeMs}`) : contentHash(raw);
            docSnapshots[relPath] = [st.size, st.mtimeMs, hash];
            if (includeDocs !== false) {
                hashItems.push([relPath, hash]);
                if (!oversized) markdownDocs.push({ relPath, absPath, content: raw, hash });
            }
        } catch { /* ignore unreadable doc */ }
    }
    const docsDigest = includeDocs === false ? "disabled"
        : hashItems.length === 0 ? "empty"
            : contentHash(hashItems.map(([rel, h]) => `${rel}\0${h}`).join("\n"));
    if (opts.priorDocsHash && docsDigest === opts.priorDocsHash) {
        for (let i = 0; i < markdownDocs.length; i++) markdownDocs[i] = { ...markdownDocs[i], content: null };
    }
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

// ── Symbol Dependency Index & Dirty Cone ─────────────────────────────────────

const stripStemExt = (p) => toPosixPath(p).replace(SUPPORTED_STEM_EXT_RE, "").replace(/\.[^./]+$/, "").replace(/^\.\//, "").toLowerCase();
const isRelImportSpec = (s) => s === "." || s === ".." || s.startsWith("./") || s.startsWith("../");
const cleanImportSpec = (s) => (typeof s === "string" ? s.split(/[?#]/)[0].replace(/\\/g, "/").replace(/\/+$/, "") : "");

function normalizeRelativeSpec(sourceFile, clean) {
    const baseDir = posix.dirname(toPosixPath(sourceFile));
    return posix.normalize(baseDir === "." ? clean : `${baseDir}/${clean}`).replace(/\/+$/, "");
}

function addBarrelOrLeafStemKeys(keys, parts, prefix) {
    if (!parts.length) return "";
    const last = parts[parts.length - 1].toLowerCase();
    if (BARREL_LEAF_STEMS.has(last) && parts.length >= 2) {
        const parent = parts[parts.length - 2].toLowerCase();
        keys.add(`${prefix}${parent}/${last}`);
        keys.add(`${prefix}${parent}`);
    } else keys.add(`${prefix}${last}`);
    return last;
}

function addSpecifierStemDepKeys(keys, specifier, prefix = "spec_stem:", sourceFile = null) {
    const clean = cleanImportSpec(specifier);
    if (!clean) return;
    if (sourceFile && isRelImportSpec(clean)) {
        const norm = normalizeRelativeSpec(sourceFile, clean);
        if (!norm || norm === "." || norm === "..") {
            for (const barrel of BARREL_LEAF_STEMS) keys.add(`spec_rel:${barrel}`);
            return;
        }
        const relNoExt = norm.replace(SUPPORTED_STEM_EXT_RE, "").replace(/^\.\//, "").toLowerCase();
        if (!relNoExt) return;
        keys.add(`spec_rel:${relNoExt}`);
        const slash = relNoExt.lastIndexOf("/");
        if (slash > 0 && BARREL_LEAF_STEMS.has(relNoExt.slice(slash + 1))) keys.add(`spec_rel:${relNoExt.slice(0, slash)}`);
        return;
    }
    const noExt = clean.replace(SUPPORTED_STEM_EXT_RE, "");
    const last = addBarrelOrLeafStemKeys(keys, noExt.split("/").filter(Boolean), prefix);
    if (!clean.includes("/") && noExt.includes(".")) {
        const dotTail = noExt.replace(/^\.+/, "").split(".").filter(Boolean).pop()?.toLowerCase();
        if (dotTail && dotTail !== last) keys.add(`${prefix}${dotTail}`);
    }
}

function addFilePathStemDepKeys(keys, filePath) {
    if (!filePath) return;
    const relNoExt = stripStemExt(filePath);
    if (relNoExt) keys.add(`spec_rel:${relNoExt}`);
    const parts = relNoExt.split("/").filter(Boolean);
    const last = addBarrelOrLeafStemKeys(keys, parts, "spec_stem:");
    if (BARREL_LEAF_STEMS.has(last) && parts.length >= 2) keys.add(`spec_rel:${parts.slice(0, -1).join("/")}`);
}

function recordNodeDepInto(n, sink) {
    const p = n.path ?? "";
    if (p.endsWith(".go")) sink.add(`dir:${posix.dirname(toPosixPath(p))}`);
    if (p.endsWith(".luau") || n.luauMode) {
        sink.add("lang:luau");
        const b = basename(p).toLowerCase();
        if (b === "init.luau" || b === "index.luau" || b === "init.lua") sink.add("luau_barrel");
    }
    if (CLASSLIKE_KINDS.has(n.kind) && n.name) sink.add(`class:${n.name.toLowerCase()}`);
}

function addDynamicLoadDepKeys(sink, e, filePath) {
    if (e.specifier) addSpecifierStemDepKeys(sink, e.specifier, "spec_stem:", filePath);
    const rawPrefix = String(e.prefixDir ?? "").trim().replace(/\\/g, "/");
    if (!rawPrefix) return;
    const normFile = toPosixPath(filePath);
    const addNorm = (val) => {
        const norm = val.replace(/^\.\//, "").replace(/\/+$/, "").toLowerCase();
        if (norm && norm !== "." && norm !== ".." && !norm.startsWith("../") && !norm.startsWith("..\\")) sink.add(`dyn_dir:${norm}`);
    };
    if (/\.pyi?$/i.test(normFile)) {
        const cleaned = rawPrefix.replace(/^\.+|\.+$/g, "").replace(/\./g, "/");
        if (rawPrefix.startsWith(".")) {
            let baseDir = posix.dirname(normFile);
            for (let i = 1; i < (rawPrefix.match(/^\.+/)?.[0].length ?? 1); i++) baseDir = posix.dirname(baseDir);
            addNorm(cleaned ? (baseDir === "." ? cleaned : posix.normalize(`${baseDir}/${cleaned}`)) : (baseDir === "." ? "" : baseDir));
        } else if (cleaned) {
            const lower = cleaned.replace(/\/+$/, "").toLowerCase();
            sink.add(`dyn_dir:${lower}`);
            sink.add(`dyn_dir:src/${lower}`);
            sink.add(`dyn_dir:lib/${lower}`);
        }
        return;
    }
    const baseDir = posix.dirname(normFile);
    addNorm(rawPrefix.startsWith("/") ? posix.normalize(rawPrefix.replace(/^\/+/, "")) : posix.normalize(baseDir === "." ? rawPrefix : `${baseDir}/${rawPrefix}`));
}

function recordRawEdgeSymbolDepsInto(e, sink) {
    const p = e.file;
    if (e.relation === "imports" || e.relation === "reexports") {
        if (e.relation === "reexports") {
            sink.add(`barrel:${p}`);
            if (p.endsWith(".luau") || p.endsWith(".lua")) sink.add("luau_barrel");
        }
        if (e.specifier) addSpecifierStemDepKeys(sink, e.specifier, "spec_stem:", p);
        if (e.fallbackSpecifier) addSpecifierStemDepKeys(sink, e.fallbackSpecifier, "spec_stem:", p);
    } else if (e.relation === "dynamic_load") {
        addDynamicLoadDepKeys(sink, e, p);
    }
    if (!e.name) return;
    const lower = e.name.toLowerCase();
    if (e.relation === "extends" || e.relation === "implements") {
        sink.add(`sym:${lower}`);
        sink.add(`impl_of:${lower}`);
    } else if (e.recvType) {
        const rt = e.recvType.toLowerCase();
        sink.add(`type_user:${rt}`);
        sink.add(`sym:${rt}`);
        if (!GENERIC_MEMBER_NAMES.has(lower)) sink.add(`sym:${lower}`);
    } else if (!e.viaMember || (lower.length >= 4 && !GENERIC_MEMBER_NAMES.has(lower))) {
        sink.add(`sym:${lower}`);
    }
}

function addNodeDepsByPath(nodes, targetPaths, nodePathById, nodesByPath, pathById, depsByPath) {
    const addNode = (n) => { if (!isArtifactNode(n)) recordNodeDepInto(n, ensureMapSet(depsByPath, n.path)); };
    if (targetPaths && nodePathById && nodesByPath) {
        for (const p of targetPaths) for (const n of nodesByPath.get(p) ?? []) addNode(n);
        return;
    }
    for (const n of nodes) {
        if (!nodePathById) pathById.set(n.id, n.path ?? "");
        if (!targetPaths || targetPaths.has(n.path)) addNode(n);
    }
}

function buildSymbolDepsByPath(nodes, rawEdges, resolvedEdges, targetPaths = null, nodePathById = null, nodesByPath = null) {
    const pathById = nodePathById ?? new Map();
    const depsByPath = new Map();
    addNodeDepsByPath(nodes, targetPaths, nodePathById, nodesByPath, pathById, depsByPath);
    for (const e of rawEdges) {
        if (e.file && (!targetPaths || targetPaths.has(e.file))) recordRawEdgeSymbolDepsInto(e, ensureMapSet(depsByPath, e.file));
    }
    for (const e of resolvedEdges) {
        if (isBuildArtifactRel(e)) continue;
        const srcPath = pathById.get(e.source), tgtPath = pathById.get(e.target);
        if (srcPath && tgtPath && srcPath !== tgtPath && (!targetPaths || targetPaths.has(srcPath))) {
            ensureMapSet(depsByPath, srcPath).add(`file:${tgtPath}`);
        }
    }
    return depsByPath;
}

function querySymDepsChunked(store, items, sqlTemplate, onRow) {
    const list = [...items];
    for (let off = 0; off < list.length; off += 256) {
        const slice = list.slice(off, off + 256);
        const bucket = SYM_DEP_BUCKETS.find((b) => slice.length <= b) ?? 256;
        const rows = prepareStmt(store, sqlTemplate.replace("?", SYM_DEP_PLACEHOLDERS.get(bucket))).all(...padBucketArgs(slice, bucket));
        for (let i = 0; i < rows.length; i++) onRow(rows[i]);
    }
}

function querySymbolDepSources(store, depKeys) {
    const out = new Set();
    querySymDepsChunked(store, depKeys, "SELECT DISTINCT source_path FROM symbol_deps WHERE dep_key IN (?)", (r) => out.add(r.source_path));
    return out;
}

function querySymbolDepKeysForSources(store, sourcePaths) {
    const bySource = new Map();
    querySymDepsChunked(store, sourcePaths, "SELECT source_path, dep_key FROM symbol_deps WHERE source_path IN (?)", (r) => {
        ensureMapSet(bySource, r.source_path).add(r.dep_key);
    });
    return bySource;
}

function recordNodeSeedKeys(n, seedKeys) {
    if (!n) return false;
    const isLuau = Boolean(n.path?.endsWith(".luau") || n.luauMode);
    if (isFileLikeNode(n) || !n.name) return isLuau;
    const lower = n.name.toLowerCase();
    seedKeys.add(`sym:${lower}`);
    const sepIdx = Math.max(lower.lastIndexOf("."), lower.lastIndexOf(":"), lower.lastIndexOf("#"));
    if (sepIdx >= 0) seedKeys.add(`sym:${lower.slice(sepIdx + 1)}`);
    if (n.owner) seedKeys.add(`type_user:${n.owner.toLowerCase()}`);
    if (CLASSLIKE_KINDS.has(n.kind)) { seedKeys.add(`type_user:${lower}`); seedKeys.add(`impl_of:${lower}`); }
    return isLuau;
}

function addPathSeedKeys(p, seedKeys) {
    seedKeys.add(`file:${p}`);
    if (p.endsWith(".go")) seedKeys.add(`dir:${posix.dirname(toPosixPath(p))}`);
    addFilePathStemDepKeys(seedKeys, p);
    let dir = posix.dirname(toPosixPath(p).toLowerCase());
    while (dir && dir !== "." && dir !== "/") {
        seedKeys.add(`dyn_dir:${dir}`);
        const parts = dir.split("/");
        for (let i = 1; i < parts.length; i++) seedKeys.add(`dyn_dir:${parts.slice(i).join("/")}`);
        dir = posix.dirname(dir);
    }
    return p.endsWith(".luau") || p.endsWith(".lua");
}

function collectDirtyEdgeSeedHints(store, dirtyOrDeleted, dirtyEntries, seedKeys) {
    if (dirtyOrDeleted.size > 0) {
        for (const keys of querySymbolDepKeysForSources(store, dirtyOrDeleted).values()) {
            for (const k of keys) if (k.startsWith("impl_of:")) seedKeys.add(`type_user:${k.slice(8)}`);
        }
    }
    for (const entry of Object.values(dirtyEntries)) {
        for (const e of entry?.rawEdges ?? []) {
            if ((e.relation === "extends" || e.relation === "implements") && e.name) seedKeys.add(`type_user:${e.name.toLowerCase()}`);
        }
    }
}

function collectInitialDirtySeedKeys({ store, dirtyOrDeleted, priorNodes, dirtyNodes, dirtyEntries, seedKeys, priorNodesByPath = null }) {
    let touchesLuau = false;
    const recordList = (list) => { for (const n of list) if (recordNodeSeedKeys(n, seedKeys)) touchesLuau = true; };
    for (const p of dirtyOrDeleted) if (addPathSeedKeys(p, seedKeys)) touchesLuau = true;
    if (priorNodesByPath) {
        for (const p of dirtyOrDeleted) recordList(priorNodesByPath.get(p) ?? []);
    } else if (dirtyOrDeleted.size <= 32) {
        for (const p of dirtyOrDeleted) recordList(queryNodesByPathFromSqlite(store, p));
    } else {
        for (const n of priorNodes) if (dirtyOrDeleted.has(n.path) && recordNodeSeedKeys(n, seedKeys)) touchesLuau = true;
    }
    recordList(dirtyNodes);
    collectDirtyEdgeSeedHints(store, dirtyOrDeleted, dirtyEntries, seedKeys);
    return touchesLuau;
}

function expandBarrelConeHops(store, initialFrontier, dirtyOrDeleted, currentPathSet, conePaths) {
    let frontier = initialFrontier;
    const visitedBarrels = new Set(dirtyOrDeleted);
    for (let hop = 0; hop < 6 && frontier.length > 0; hop++) {
        const nextKeys = new Set();
        for (const [src, keys] of querySymbolDepKeysForSources(store, frontier)) {
            if (!visitedBarrels.has(src) && (keys.has(`barrel:${src}`) || keys.has("luau_barrel"))) {
                visitedBarrels.add(src);
                nextKeys.add(`file:${src}`);
            }
        }
        if (nextKeys.size === 0) break;
        const nextFrontier = [];
        for (const depSrc of querySymbolDepSources(store, nextKeys)) {
            if (currentPathSet.has(depSrc) && !conePaths.has(depSrc)) { conePaths.add(depSrc); nextFrontier.push(depSrc); }
        }
        frontier = nextFrontier;
    }
}

const pathStemIndexes = new WeakMap();

function getPathStemIndex(store, currentPathSet) {
    // Match paths in order too, since collisions retain candidate order.
    const cached = pathStemIndexes.get(store.db);
    if (cached && cached.paths.length === currentPathSet.size) {
        let i = 0;
        for (const path of currentPathSet) {
            if (cached.paths[i] !== path) break;
            i++;
        }
        if (i === cached.paths.length) return cached;
    }
    const byRel = new Map(), byStem = new Map();
    const pushArr = (m, k, v) => { let a = m.get(k); if (!a) m.set(k, (a = [])); a.push(v); };
    for (const p of currentPathSet) {
        const noExt = stripStemExt(p);
        if (!noExt) continue;
        pushArr(byRel, noExt, p);
        const parts = noExt.split("/").filter(Boolean), last = parts[parts.length - 1];
        if (BARREL_LEAF_STEMS.has(last) && parts.length >= 2) {
            pushArr(byRel, parts.slice(0, -1).join("/"), p);
            pushArr(byStem, parts[parts.length - 2], p);
        } else if (last) pushArr(byStem, last, p);
    }
    const index = { paths: [...currentPathSet], byRel, byStem };
    pathStemIndexes.set(store.db, index);
    return index;
}

function matchDirtyImportSpecifier(src, spec, currentPathSet, idx, addCandidate) {
    const clean = cleanImportSpec(spec);
    if (!clean) return;
    if (isRelImportSpec(clean)) {
        const norm = normalizeRelativeSpec(src, clean);
        if (currentPathSet.has(norm)) addCandidate(norm);
        for (const t of idx.byRel.get(norm.replace(SUPPORTED_STEM_EXT_RE, "").replace(/^\.\//, "").toLowerCase()) ?? []) addCandidate(t);
        return;
    }
    const noExt = clean.replace(SUPPORTED_STEM_EXT_RE, "").toLowerCase();
    for (const t of idx.byRel.get(noExt) ?? []) addCandidate(t);
    const stemHits = idx.byStem.get(noExt.split("/").filter(Boolean).pop());
    if (stemHits && stemHits.length <= 12) for (const t of stemHits) addCandidate(t);
}

function addClassLookupKey(raw, classLookupKeys) {
    const cls = raw.includes(":") ? raw.slice(raw.indexOf(":") + 1) : raw;
    if (!BUILTIN_HIERARCHY_SKIP.has(cls)) { classLookupKeys.add(`class:${cls}`); classLookupKeys.add(`impl_of:${cls}`); }
}

function resolveDirtyRawEdgeTargets(src, rawEdges, currentPathSet, getPathIndex, addCandidate, classLookupKeys) {
    for (const e of rawEdges) {
        if (e.relation === "imports" || e.relation === "reexports") {
            const idx = getPathIndex();
            matchDirtyImportSpecifier(src, e.specifier, currentPathSet, idx, addCandidate);
            if (e.fallbackSpecifier) matchDirtyImportSpecifier(src, e.fallbackSpecifier, currentPathSet, idx, addCandidate);
        } else if ((e.relation === "extends" || e.relation === "implements") && e.name) {
            addClassLookupKey(e.name.toLowerCase(), classLookupKeys);
        } else if (e.recvType) {
            addClassLookupKey(e.recvType.toLowerCase(), classLookupKeys);
        }
    }
}

function processStoredHopDeps({ src, keys, hop, currentPathSet, contextPaths, addCandidate, classLookupKeys }) {
    const isBarrel = keys.has(`barrel:${src}`);
    for (const k of keys) {
        if (k.startsWith("file:")) {
            if (hop > 1 && !isBarrel) continue;
            const target = k.slice(5);
            if (hop === 0 || isBarrel) addCandidate(target);
            else if (target && currentPathSet.has(target)) contextPaths.add(target);
        } else if (k.startsWith("impl_of:") || k.startsWith("type_user:") || k.startsWith("class:")) {
            addClassLookupKey(k, classLookupKeys);
        }
    }
    return src.endsWith(".luau") || keys.has("lang:luau");
}

function stepContextFrontierHop({ store, ctxFrontier, currentPathSet, expandedCtx, contextPaths, hop = 0, dirtyEntries = null, getPathIndex = null }) {
    const classLookupKeys = new Set(), nextFrontier = new Set();
    let foundLuau = false;
    const addCandidate = (t) => {
        if (currentPathSet.has(t) && !expandedCtx.has(t)) { expandedCtx.add(t); contextPaths.add(t); nextFrontier.add(t); }
    };
    for (const [src, keys] of querySymbolDepKeysForSources(store, ctxFrontier)) {
        if (processStoredHopDeps({ src, keys, hop, currentPathSet, contextPaths, addCandidate, classLookupKeys })) foundLuau = true;
    }
    if (dirtyEntries && getPathIndex) {
        for (const src of ctxFrontier) {
            const rawEdges = dirtyEntries[src]?.rawEdges;
            if (!rawEdges?.length) continue;
            if (src.endsWith(".luau") || src.endsWith(".lua")) foundLuau = true;
            resolveDirtyRawEdgeTargets(src, rawEdges, currentPathSet, getPathIndex, addCandidate, classLookupKeys);
        }
    }
    if (classLookupKeys.size > 0) for (const clsPath of querySymbolDepSources(store, classLookupKeys)) addCandidate(clsPath);
    return { nextFrontier, foundLuau };
}

const symbolInterfaceKey = (n) => `${n.id}\0${n.name}\0${n.kind}\0${n.exported ? 1 : 0}\0${n.owner ?? ""}\0${n.arity ?? ""}\0${n.variadic ? 1 : 0}\0${n.returnType ?? ""}\0${Array.isArray(n.typeParams) ? n.typeParams.join(",") : ""}\0${n.companionName ?? ""}\0${n.declaration ? 1 : 0}`;

function hasStructuralDirtyEdge(store, dirtyPaths, dirtyEntries) {
    for (const p of dirtyPaths) {
        if (p.endsWith(".go") || p.endsWith(".luau") || p.endsWith(".lua")) return true;
        for (const e of dirtyEntries?.[p]?.rawEdges ?? []) {
            if (e.relation === "reexports" || e.relation === "extends" || e.relation === "implements") return true;
        }
    }
    for (const keys of querySymbolDepKeysForSources(store, dirtyPaths).values()) {
        for (const k of keys) if (k.startsWith("barrel:") || k.startsWith("impl_of:") || k === "luau_barrel") return true;
    }
    return false;
}

function hasDirtyInterfaceOrHierarchyChange(store, dirtyPaths, deletedPaths, dirtyNodes, dirtyEntries, priorNodesByPath) {
    if (deletedPaths.length > 0 || hasStructuralDirtyEdge(store, dirtyPaths, dirtyEntries)) return true;
    const nextByPath = new Map();
    for (const n of dirtyNodes) {
        if (n?.path && !isFileLikeNode(n)) ensureMapSet(nextByPath, n.path).add(symbolInterfaceKey(n));
    }
    for (const p of dirtyPaths) {
        const prevList = priorNodesByPath ? (priorNodesByPath.get(p) ?? []) : queryNodesByPathFromSqlite(store, p);
        if (prevList.length === 0) return true;
        const prevSet = new Set();
        for (const n of prevList) if (n && !isFileLikeNode(n)) prevSet.add(symbolInterfaceKey(n));
        const nextSet = nextByPath.get(p) ?? new Set();
        if (prevSet.size !== nextSet.size) return true;
        for (const k of nextSet) if (!prevSet.has(k)) return true;
    }
    return false;
}

function computeDirtyConeAndContext(store, dirtyPaths, deletedPaths, priorNodes, dirtyNodes, dirtyEntries, currentPathSet, priorNodesByPath = null) {
    const dirtyOrDeleted = new Set([...dirtyPaths, ...deletedPaths]);
    const conePaths = new Set(dirtyPaths);
    const bodyOnlyEdit = dirtyPaths.size > 0 && !hasDirtyInterfaceOrHierarchyChange(store, dirtyPaths, deletedPaths, dirtyNodes, dirtyEntries, priorNodesByPath);
    let touchesLuau = false;
    if (!bodyOnlyEdit) {
        const seedKeys = new Set();
        touchesLuau = collectInitialDirtySeedKeys({ store, dirtyOrDeleted, priorNodes, dirtyNodes, dirtyEntries, seedKeys, priorNodesByPath });
        const barrelFrontier = [];
        for (const src of querySymbolDepSources(store, seedKeys)) {
            if (currentPathSet.has(src)) { conePaths.add(src); barrelFrontier.push(src); }
        }
        if (barrelFrontier.length > 0) expandBarrelConeHops(store, barrelFrontier, dirtyOrDeleted, currentPathSet, conePaths);
    }
    const contextPaths = new Set(conePaths), expandedCtx = new Set(conePaths);
    let ctxFrontier = new Set(conePaths);
    let pathIndex = null;
    const getPathIndex = () => (pathIndex ??= getPathStemIndex(store, currentPathSet));
    for (let hop = 0; hop < 6 && ctxFrontier.size > 0; hop++) {
        const step = stepContextFrontierHop({ store, ctxFrontier, currentPathSet, expandedCtx, contextPaths, hop, dirtyEntries, getPathIndex });
        if (step.foundLuau) touchesLuau = true;
        ctxFrontier = step.nextFrontier;
    }
    if (touchesLuau) {
        for (const f of querySymbolDepSources(store, ["lang:luau"])) if (currentPathSet.has(f)) contextPaths.add(f);
    }
    return { conePaths, contextPaths };
}

function clearSymbolDepsTable(store) {
    if (store.db.prepare("SELECT 1 FROM symbol_deps LIMIT 1").get())
        store.db.exec("DROP INDEX IF EXISTS idx_symbol_deps_dep; DELETE FROM symbol_deps;");
}

function updateSymbolDepsInTx(store, depsByPath, replaceAll, deletePaths = []) {
    if (replaceAll) clearSymbolDepsTable(store);
    else {
        const delStmt = prepareStmt(store, "DELETE FROM symbol_deps WHERE source_path = ?");
        for (const p of deletePaths) delStmt.run(p);
        for (const p of depsByPath.keys()) delStmt.run(p);
    }
    const batch = createBatchInserter(store, "INSERT OR IGNORE INTO symbol_deps(source_path, dep_key)", 2, replaceAll ? 2000 : 32);
    for (const [src, keys] of depsByPath) for (const k of keys) batch.push(src, k);
    batch.flush();
    if (replaceAll) store.db.exec("CREATE INDEX IF NOT EXISTS idx_symbol_deps_dep ON symbol_deps(dep_key);");
    setSqliteMeta(store, "symbol_deps_ready", "1");
}

function streamFullSymbolDepsInTx(store, nodes, fullRawEdges, resolvedEdges, pathById) {
    clearSymbolDepsTable(store);
    const batch = createBatchInserter(store, "INSERT OR IGNORE INTO symbol_deps(source_path, dep_key)", 2, 3000);
    let curPath = null;
    const seen = new Set();
    const sink = { add(k) { if (!seen.has(k)) { seen.add(k); batch.push(curPath, k); } } };
    const forPath = (p) => { if (p !== curPath) { curPath = p; seen.clear(); } return sink; };
    for (let i = 0; i < nodes.length; i++) if (!isArtifactNode(nodes[i])) recordNodeDepInto(nodes[i], forPath(nodes[i].path ?? ""));
    curPath = null; seen.clear();
    for (let i = 0; i < fullRawEdges.length; i++) if (fullRawEdges[i].file) recordRawEdgeSymbolDepsInto(fullRawEdges[i], forPath(fullRawEdges[i].file));
    fullRawEdges.length = 0;
    curPath = null; seen.clear();
    for (let i = 0; i < resolvedEdges.length; i++) {
        const e = resolvedEdges[i];
        if (isBuildArtifactRel(e)) continue;
        const srcPath = pathById.get(e.source), tgtPath = pathById.get(e.target);
        if (srcPath && tgtPath && srcPath !== tgtPath) forPath(srcPath).add(`file:${tgtPath}`);
    }
    batch.flush();
    store.db.exec("CREATE INDEX IF NOT EXISTS idx_symbol_deps_dep ON symbol_deps(dep_key);");
    setSqliteMeta(store, "symbol_deps_ready", "1");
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
    if (!cached || cached.graphVersion !== graphVersion) return null;
    cached.nodePathById = null;
    cached.nodesByPath = null;
    return cached.nodes;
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

function setCachedPriorNodes(outDir, graphVersion, nodes, nodePathById = null, nodesByPath = null) {
    priorNodesCache.clear();
    priorNodesCache.set(resolve(outDir), { graphVersion, nodes, nodePathById, nodesByPath });
}

function getOrLoadCachedPriorNodes(outDir, sqliteStore, graphVersion) {
    const key = resolve(outDir);
    const cached = priorNodesCache.get(key);
    if (cached && cached.graphVersion === graphVersion) {
        return { nodes: cached.nodes, nodePathById: cached.nodePathById ?? null, nodesByPath: cached.nodesByPath ?? null };
    }
    const gEntry = peekGraphCache(key);
    if (gEntry && gEntry.graphVersion === graphVersion && Array.isArray(gEntry.value?.nodes)) {
        return { nodes: gEntry.value.nodes, nodePathById: null, nodesByPath: gEntry.value._nodesByPath ?? null };
    }
    const nodes = readGraphNodesFromSqlite(sqliteStore);
    setCachedPriorNodes(key, graphVersion, nodes);
    return { nodes, nodePathById: null, nodesByPath: null };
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
    setCachedPriorNodes(outDir, opts.nextGraphVersion, opts.nodes, opts.pathById, opts.nodesByPath);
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

function tryWriteAskIndex(ctx, graph, opts) {
    try {
        writeAskIndex(ctx.outDir, graph, {
            root: ctx.root, alreadySorted: true,
            docsDigest: ctx.docsBundle.docsDigest, markdownDocs: ctx.docsBundle.markdownDocs, ...opts,
        });
    } catch (err) {
        // Savepoint rollback restored prior ask tables; clear ask freshness metadata so outer tx does not claim they match the new graph_version.
        if (ctx.sqliteStore) {
            try { setSqliteMetaMany(ctx.sqliteStore, { docs_hash: "", vocab_ready: "0" }); } catch { /* ignore */ }
        }
        ctx.errors.push(`ask-index: ${err instanceof Error ? err.message : String(err)}`);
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
    const empty = { vocabReady: false, depsReady: false, stampMatch: false, docsHash: null, artifactsHash: null, graphHash: null, graphVersion: 0, wiringDirty: false, legacyCleaned: false };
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

// ── AST Shingles (Unified for Full, Precomputed & Dirty Cone) ────────────────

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
        tryWriteAskIndex(ctx, prior, { dirtyPaths: [], deletedPaths: [] });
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
        if (docsDirty) tryWriteAskIndex(ctx, { meta: nextMeta, nodes, edges: [] }, { dirtyPaths: [], deletedPaths: [] });
    });
    if (mtimeDirty && mtimeUpdates.length > 0)
        writeExtractCacheIncremental(outDir, { updateStats: mtimeUpdates, skipLegacyCleanup: dbMeta.legacyCleaned });
    const edges = (exportWiring || !ctx.graphOnly) ? (readGraphEdgesFromSqlite(sqliteStore) ?? []) : null;
    const graph = { meta: nextMeta, nodes, edges: edges ?? [] };
    finalizeBuildPostCommit(ctx, {
        graph, checkpoint: true, nextGraphVersion, nodes, pathById,
        fpEntries: buildInMemoryFingerprintEntries(readFingerprint(outDir), null, mtimeUpdates, null),
    });
    return {
        nodes, edges, nodeCount: counts?.nodeCount ?? nodes.length, edgeCount: counts?.edgeCount ?? (edges?.length ?? 0),
        byKind: counts?.byKind ?? null, byRelation: counts?.byRelation ?? null, graph, graphPath: wiringPath(outDir),
    };
}

// ── Dirty Cone Incremental Build Path ────────────────────────────────────────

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

function ensureUtf16SortedNodes(nodes) {
    for (let i = 1; i < nodes.length; i++) {
        if (compareUtf16(nodes[i - 1].id, nodes[i].id) > 0) {
            return [...nodes].sort((a, b) => compareUtf16(a.id, b.id));
        }
    }
    return nodes;
}

function mergeSortedNodes(priorNodes, dirtyPlusDeleted, sortedDirtyNodes) {
    const base = ensureUtf16SortedNodes(priorNodes);
    const nDirty = sortedDirtyNodes.length;
    const out = new Array(base.length + nDirty);
    let w = 0, j = 0;
    let lastPath, skip = false;
    for (let i = 0; i < base.length; i++) {
        const pn = base[i];
        if (i === 0 || lastPath !== pn.path) {
            lastPath = pn.path;
            skip = dirtyPlusDeleted.has(lastPath);
        }
        if (skip) continue;
        while (j < nDirty) {
            const cmp = compareUtf16(sortedDirtyNodes[j].id, pn.id);
            if (cmp < 0) out[w++] = sortedDirtyNodes[j++];
            else if (cmp === 0) { out[w++] = sortedDirtyNodes[j++]; skip = true; break; }
            else break;
        }
        if (skip) { skip = dirtyPlusDeleted.has(lastPath); continue; }
        out[w++] = pn;
    }
    while (j < nDirty) out[w++] = sortedDirtyNodes[j++];
    out.length = w;
    return out;
}

function loadConeSubsetRawEdges(outDir, conePaths, contextPaths, dirtyPaths, baseRawEdges) {
    const toLoad = [...contextPaths].filter((p) => !dirtyPaths.has(p));
    const subset = [...baseRawEdges];
    for (const [p, entry] of loadExtractCacheFiles(outDir, toLoad, { rawEdgesOnly: true })) {
        const raw = entry.rawEdges ?? [];
        const isCone = conePaths.has(p);
        for (let i = 0; i < raw.length; i++) if (isCone || CONTEXT_STRUCTURAL_RELATIONS.has(raw[i].relation)) subset.push(raw[i]);
    }
    return subset;
}

function collectPriorConeNodeSets(ctx, conePaths, dirtyNewIdSet) {
    const { sqliteStore, prior, dirtyPaths, deletedPaths } = ctx;
    const deletedSet = new Set(deletedPaths);
    const priorConeNodeIds = new Set(), removedNodeIds = new Set(), prevTouchedNodes = [];
    const visit = (n, inConeOrDel, isTouched) => {
        if (inConeOrDel) priorConeNodeIds.add(n.id);
        if (!isTouched) return;
        prevTouchedNodes.push(n);
        if (!dirtyNewIdSet.has(n.id)) removedNodeIds.add(n.id);
    };
    if (!prior.nodesByPath && conePaths.size + deletedPaths.length + dirtyPaths.size > 64) {
        for (let i = 0; i < prior.nodes.length; i++) {
            const n = prior.nodes[i];
            visit(n, conePaths.has(n.path) || deletedSet.has(n.path), deletedSet.has(n.path) || dirtyPaths.has(n.path));
        }
        return { priorConeNodeIds, removedNodeIds, prevTouchedNodes, queriedCleanConeNodes: null };
    }
    const queriedCleanConeNodes = prior.nodesByPath ? null : new Map();
    for (const p of new Set([...conePaths, ...deletedPaths, ...dirtyPaths])) {
        const list = prior.nodesByPath ? prior.nodesByPath.get(p) : queryNodesByPathFromSqlite(sqliteStore, p);
        if (queriedCleanConeNodes && conePaths.has(p) && !dirtyPaths.has(p)) queriedCleanConeNodes.set(p, list);
        if (!list) continue;
        const inConeOrDel = conePaths.has(p) || deletedSet.has(p);
        const isTouched = deletedSet.has(p) || dirtyPaths.has(p);
        for (let i = 0; i < list.length; i++) visit(list[i], inConeOrDel, isTouched);
    }
    return { priorConeNodeIds, removedNodeIds, prevTouchedNodes, queriedCleanConeNodes };
}

function collectConeNodeIds(conePaths, dirtyPaths, sortedDirty, nodes, srcMap) {
    const ids = new Set();
    if (!srcMap) {
        for (let i = 0; i < nodes.length; i++) if (conePaths.has(nodes[i].path)) ids.add(nodes[i].id);
        return ids;
    }
    for (const p of conePaths) {
        if (dirtyPaths.has(p)) continue;
        for (const n of srcMap.get(p) ?? []) ids.add(n.id);
    }
    for (let i = 0; i < sortedDirty.length; i++) if (conePaths.has(sortedDirty[i].path)) ids.add(sortedDirty[i].id);
    return ids;
}

function mergeConeFullEdges(prior, art, priorConeNodeIds, removedNodeIds, newConeEdges, sqliteStore) {
    if (prior.edges === null) prior.edges = readGraphEdgesFromSqlite(sqliteStore) ?? [];
    const priorArtIds = new Set(prior.nodes.filter(isArtifactNode).map((n) => n.id));
    const nextArtIds = new Set(art.nodes.map((n) => n.id));
    const removedArtIds = new Set([...priorArtIds].filter((id) => !nextArtIds.has(id)));
    const keptPrior = prior.edges.filter((e) => {
        if (priorConeNodeIds.has(e.source) || removedNodeIds.has(e.target)) return false;
        if (e.relation === "workflow_link" || e.relation === "mount_link") return false;
        if (e.relation === "schema_link") return !(Boolean(e.refKind) || priorArtIds.has(e.source) || removedArtIds.has(e.target));
        if (e.relation !== "doc_link" && e.relation !== "asset_link" && e.relation !== "manifest_link") return true;
        if (priorArtIds.has(e.source) || removedArtIds.has(e.target)) return false;
        return !((e.relation === "asset_link" || e.relation === "doc_link") && CONE_ARTIFACT_SCAN_REF_KINDS.has(e.refKind));
    });
    return dedupeAndSortEdges([...keptPrior, ...newConeEdges], art.edges);
}

function dirtyCodeMayTouchDomMounts(ctx, dirtyPaths, sqliteStore) {
    if (getSqliteMeta(sqliteStore, "has_mount_links") !== "0") {
        if (hasIncomingArtifact(sqliteStore, dirtyPaths, { mountsOnly: true })) return true;
    }
    const metaWeb = getSqliteMeta(sqliteStore, "has_web_nodes");
    const hasHtml = Boolean(
        (metaWeb !== "0" && metaWeb === "1") ||
        ctx.artifactBundle?.files?.some((f) => HTML_ARTIFACT_EXT_RE.test(f.relPath ?? "")) ||
        (metaWeb !== "0" && prepareStmt(sqliteStore, "SELECT 1 FROM graph_nodes WHERE kind = 'web' LIMIT 1").get()),
    );
    if (!hasHtml) return false;
    for (const rel of dirtyPaths) {
        if (!WEB_CODE_EXT_RE.test(rel)) continue;
        try { if (DOM_MOUNT_INDICATOR_RE.test(readFileSync(join(ctx.root, rel), "utf8"))) return true; }
        catch (err) { if (err?.code !== "ENOENT") return true; }
    }
    return false;
}

const artifactEdgeKey = (e) => {
    let meta = null;
    if (e.meta_json) {
        try { meta = JSON.parse(e.meta_json); } catch { meta = null; }
    }
    const broken = e.broken !== undefined ? Boolean(e.broken) : Boolean(meta?.broken);
    const refKind = e.refKind ?? meta?.refKind ?? "";
    const reason = e.reason ?? meta?.reason ?? "";
    const sitesArr = Array.isArray(e.sites) ? e.sites : (Array.isArray(meta?.sites) ? meta.sites : null);
    const sites = sitesArr ? sitesArr.join(",") : "";
    return `${e.source}\0${e.relation}\0${e.target}\0${broken ? 1 : 0}\0${refKind}\0${reason}\0${sites}`;
};

function dirtyCodeTouchesCrossFileArtifact(ctx, dirtyPaths, sqliteStore) {
    const incomingContractStmt = prepareStmt(
        sqliteStore,
        `SELECT 1 FROM graph_edges WHERE target_path = ? AND (
            relation IN ('mount_link','schema_link')
            OR (relation IN ('doc_link','manifest_link','workflow_link','asset_link') AND (
                meta_json LIKE '%"env_contract"%' OR meta_json LIKE '%"docker_env"%'
                OR meta_json LIKE '%"doc_cli_flag"%' OR meta_json LIKE '%"doc_env_var"%'
                OR meta_json LIKE '%"doc_route"%' OR meta_json LIKE '%"doc_sql_table"%'
                OR meta_json LIKE '%"md_fence_%' OR meta_json LIKE '%"i18n_key"%'
            ))
        ) LIMIT 1`,
    );
    for (const rel of dirtyPaths) {
        if (incomingContractStmt.get(rel)) return true;
        const readRes = readSmallTextStatus(join(ctx.root, rel), MAX_ARTIFACT_BYTES);
        if (!readRes.ok) {
            if (readRes.reason !== "enoent") return true;
            continue;
        }
        if (hasAnyCrossFileArtifactIndicator(rel, readRes.content)) return true;
    }
    return false;
}

function dirtyCodeHasArtifactDelta(ctx, { codeNodes, removedNodeIds, prevTouchedNodes, sortedDirty, dirtyNewIdSet, newConeEdges }) {
    const { dirtyPaths, deletedPaths, sqliteStore } = ctx;
    if (ctx.artifactsDirty || deletedPaths.length > 0 || removedNodeIds.size > 0) return true;
    const collectNames = (list) => {
        const s = new Set();
        for (let i = 0; i < list.length; i++) if (list[i] && !isFileLikeNode(list[i]) && list[i].name) s.add(`${list[i].path}\0${list[i].name}`);
        return s;
    };
    const prevNames = collectNames(prevTouchedNodes), nextNames = collectNames(sortedDirty);
    const sigChanged = prevNames.size !== nextNames.size || [...nextNames].some((k) => !prevNames.has(k));
    if (sigChanged) {
        if (hasIncomingArtifact(sqliteStore, dirtyPaths)) return true;
        const hasSchemaArtifacts = Boolean(
            ctx.artifactBundle?.files?.some((f) => /\.(?:graphql|gql|proto|ya?ml|json|sql|prisma)$/i.test(f.relPath ?? ""))
            || prepareStmt(sqliteStore, "SELECT 1 FROM graph_nodes WHERE kind IN ('config','manifest','other') AND (path LIKE '%.graphql' OR path LIKE '%.gql' OR path LIKE '%.proto' OR path LIKE '%.yaml' OR path LIKE '%.yml' OR path LIKE '%.schema.json') LIMIT 1").get(),
        );
        if (hasSchemaArtifacts) return true;
    }
    const priorArtStmt = prepareStmt(
        sqliteStore,
        "SELECT source, relation, target, meta_json FROM graph_edges WHERE source_path = ? AND (relation IN ('doc_link','manifest_link','workflow_link','asset_link','mount_link') OR (relation = 'schema_link' AND meta_json LIKE '%\"refKind\":\"%'))",
    );
    const priorKeys = new Set();
    for (const rel of dirtyPaths) for (const r of priorArtStmt.all(rel)) priorKeys.add(artifactEdgeKey(r));
    if (dirtyCodeMayTouchDomMounts(ctx, dirtyPaths, sqliteStore)) return true;
    if (dirtyCodeTouchesCrossFileArtifact(ctx, dirtyPaths, sqliteStore)) return true;
    const freshEdges = extractCodeFileArtifactEdgesOnly(ctx.root, codeNodes, [...dirtyPaths], {
        repoFileSet: ctx.artifactBundle?.repoFileSet, repoDirSet: ctx.artifactBundle?.repoDirSet, adapters: ctx.artifactBundle?.adapters,
    });
    const nextKeys = new Set(freshEdges.map(artifactEdgeKey));
    for (const e of newConeEdges) {
        if (dirtyNewIdSet.has(e.source) && isBuildArtifactRel(e) && e.relation !== "dynamic_load") nextKeys.add(artifactEdgeKey(e));
    }
    return priorKeys.size !== nextKeys.size || [...nextKeys].some((k) => !priorKeys.has(k));
}

function buildConeResolvedGraph(ctx, conePaths, contextPaths, dirtyPlusDeleted, includeFullEdges = true) {
    const { sqliteStore, outDir, prior, extractRes, dirtyPaths, goModules, root, scopes, tsConfigs, packageConfigs, ecoManifests, configBundle, artifactBundle, sortedLanguages, configHash, manifestMounts } = ctx;
    const subsetRawEdges = loadConeSubsetRawEdges(outDir, conePaths, contextPaths, dirtyPaths, extractRes.rawEdges);
    const mountsMeta = buildManifestMountsMeta(manifestMounts);
    const sortedDirty = [...extractRes.nodes].sort((a, b) => compareUtf16(a.id, b.id));
    const hasArtNodes = getSqliteMeta(sqliteStore, "has_artifact_nodes") !== "0";
    const priorCodeNodes = hasArtNodes ? prior.nodes.filter((n) => !isArtifactNode(n)) : prior.nodes;
    const sameMounts = JSON.stringify(mountsMeta ?? null) === JSON.stringify(prior.meta?.manifestMounts ?? null);
    if (sameMounts) stampDependencyNodes(sortedDirty, manifestMounts);
    const codeNodes = mergeSortedNodes(priorCodeNodes, dirtyPlusDeleted, sortedDirty);
    if (!sameMounts) stampDependencyNodes(codeNodes, manifestMounts);

    const skipLuau = !sortedLanguages.some((l) => /lua/i.test(l)) && !sortedDirty.some((n) => n.path?.endsWith(".luau") || n.path?.endsWith(".lua") || n.luauMode);
    const resolvedSubset = resolveEdges(codeNodes, subsetRawEdges, {
        goModules, root, scopes, tsConfigs, packageConfigs, configFiles: configBundle?.configFiles,
        dependencyPrefixes: manifestMounts?.dependencyPrefixes, repoFileSet: artifactBundle?.repoFileSet,
        adapters: artifactBundle?.adapters, coneOnly: true, conePaths, contextPaths, skipLuau, ...ecoManifests,
    });
    const dirtyNewIdSet = new Set(sortedDirty.map((n) => n.id));
    const { priorConeNodeIds, removedNodeIds, prevTouchedNodes, queriedCleanConeNodes } = collectPriorConeNodeSets(ctx, conePaths, dirtyNewIdSet);
    const coneNodeIds = collectConeNodeIds(conePaths, dirtyPaths, sortedDirty, codeNodes, prior.nodesByPath ?? queriedCleanConeNodes);
    const newConeEdges = resolvedSubset.filter((e) => coneNodeIds.has(e.source));
    const skipArtifacts = !dirtyCodeHasArtifactDelta(ctx, { codeNodes, removedNodeIds, prevTouchedNodes, sortedDirty, dirtyNewIdSet, newConeEdges });
    const art = skipArtifacts
        ? { nodes: hasArtNodes ? prior.nodes.filter(isArtifactNode) : [], edges: [], skipped: true }
        : extractAndResolveArtifactLinks(root, codeNodes, {
            artifactFiles: artifactBundle?.files, repoFileSet: artifactBundle?.repoFileSet,
            repoDirSet: artifactBundle?.repoDirSet, adapters: artifactBundle?.adapters,
            existingEdges: [...queryCodeAssetEdgesFromSqlite(sqliteStore).filter((e) => !priorConeNodeIds.has(e.source) && !removedNodeIds.has(e.target)), ...newConeEdges],
            outDir,
        });
    const nodes = art.nodes.length > 0 ? [...codeNodes, ...art.nodes].sort((a, b) => compareUtf16(a.id, b.id)) : codeNodes;
    const edges = !includeFullEdges ? null
        : art.skipped
            ? dedupeAndSortEdges((prior.edges ?? readGraphEdgesFromSqlite(sqliteStore) ?? []).filter((e) => (!priorConeNodeIds.has(e.source) || (ARTIFACT_LINK_RELATIONS.has(e.relation) && e.relation !== "dynamic_load") || (e.relation === "schema_link" && Boolean(e.refKind))) && !removedNodeIds.has(e.target)), newConeEdges)
            : mergeConeFullEdges(prior, art, priorConeNodeIds, removedNodeIds, newConeEdges, sqliteStore);
    const graph = { meta: buildGraphMeta(nodes.length, edges ? edges.length : (prior.meta?.edgeCount ?? 0), ctx, scopes, configHash, mountsMeta), nodes, edges: edges ?? [] };
    return { nodes, edges, graph, subsetRawEdges, newConeEdges, removedNodeIds, sortedDirty, prevTouchedNodes, queriedCleanConeNodes, art };
}

function appendDirtyNodesToPathMap(targetMap, list, filterSet = null, priorMap = null) {
    for (let i = 0; i < list.length; i++) {
        const n = list[i];
        if (!n.path || (filterSet && !filterSet.has(n.path))) continue;
        let bucket = targetMap.get(n.path);
        if (!bucket) { bucket = []; targetMap.set(n.path, bucket); }
        else if (priorMap && priorMap.get(n.path) === bucket) { bucket = [...bucket]; targetMap.set(n.path, bucket); }
        bucket.push(n);
    }
}

function buildConePathLookup(prior, nodes, sortedDirty, removedNodeIds, queriedCleanConeNodes, skipFullMap) {
    if (!skipFullMap) {
        const m = buildNodePathMap(nodes);
        return { cachedNodePathById: m, nextNodePathById: m };
    }
    if (prior.nodePathById instanceof Map) {
        const deletedSet = new Set(removedNodeIds);
        const overlay = new Map();
        for (const n of sortedDirty) overlay.set(n.id, n.path ?? "");
        const lookup = {
            get(id) {
                if (overlay.has(id)) return overlay.get(id);
                if (deletedSet.has(id)) return undefined;
                return prior.nodePathById.get(id);
            },
            set(id, p) { deletedSet.delete(id); overlay.set(id, p); },
        };
        const applyPathOverlay = () => {
            for (const id of removedNodeIds) prior.nodePathById.delete(id);
            for (const [id, p] of overlay) prior.nodePathById.set(id, p);
        };
        return { cachedNodePathById: prior.nodePathById, nextNodePathById: lookup, applyPathOverlay };
    }
    const local = new Map();
    for (const n of sortedDirty) local.set(n.id, n.path ?? "");
    if (queriedCleanConeNodes) for (const list of queriedCleanConeNodes.values()) for (const n of list) local.set(n.id, n.path ?? "");
    return {
        cachedNodePathById: null,
        applyPathOverlay: null,
        nextNodePathById: {
            get(id) {
                const hit = local.get(id);
                if (hit !== undefined) return hit;
                const hash = typeof id === "string" ? id.indexOf("#") : -1;
                return hash > 0 ? id.slice(0, hash) : (typeof id === "string" ? id : "");
            },
            set(id, p) { local.set(id, p); },
        },
    };
}

function updateConeNodeIndexMaps(prior, coneRes, dirtyPaths, deletedPaths, conePaths, skipFullMap = false) {
    const { nodes, sortedDirty, removedNodeIds, queriedCleanConeNodes } = coneRes;
    const { cachedNodePathById, nextNodePathById, applyPathOverlay } = buildConePathLookup(prior, nodes, sortedDirty, removedNodeIds, queriedCleanConeNodes, skipFullMap);
    const nextNodesByPath = prior.nodesByPath ? new Map(prior.nodesByPath) : null;
    let depNodesByPath = nextNodesByPath;
    if (nextNodesByPath) {
        for (const p of [...deletedPaths, ...dirtyPaths]) nextNodesByPath.delete(p);
        for (const [p, list] of nextNodesByPath) {
            if (!list.some(isArtifactNode)) continue;
            const filtered = list.filter((n) => !isArtifactNode(n));
            if (filtered.length > 0) nextNodesByPath.set(p, filtered); else nextNodesByPath.delete(p);
        }
        appendDirtyNodesToPathMap(nextNodesByPath, sortedDirty, null, prior.nodesByPath);
        appendDirtyNodesToPathMap(nextNodesByPath, nodes.filter(isArtifactNode), null, prior.nodesByPath);
    } else if (queriedCleanConeNodes) {
        depNodesByPath = queriedCleanConeNodes;
        appendDirtyNodesToPathMap(depNodesByPath, sortedDirty, conePaths);
    }
    return { nextNodePathById, cachedNodePathById, nextNodesByPath, depNodesByPath, applyPathOverlay };
}

function persistDirtyConeToSqlite(ctx, coneRes, coneDeps, nextNodePathById, sqlOnlyFast) {
    const { sqliteStore, outDir, extractRes, mtimeUpdates, deletedPaths, dirtyPaths, configHash, root, artifactBundle } = ctx;
    const { nodes, graph, newConeEdges, removedNodeIds, sortedDirty, prevTouchedNodes, art } = coneRes;
    const dirtyShingles = [];
    scanShingleTargets(root, groupShingleTargetsByPath(sortedDirty, dirtyPaths), (file, node, startLine, endLine, tokenCount, hashes) => {
        dirtyShingles.push({ file, symbolId: node.id, kind: node.kind, startLine, endLine, tokenCount, shingleHashesBlob: encodeShingleHashes(hashes) });
    });
    let fastCounts = null, nextGraphVersion = ctx.dbMeta.graphVersion;
    withSqliteTransaction(sqliteStore, () => {
        writeExtractCacheIncremental(outDir, {
            upsertEntries: extractRes.entries, updateStats: mtimeUpdates, deletePaths: deletedPaths,
            skipLegacyCleanup: ctx.dbMeta.legacyCleaned, skipNodesJson: true,
        });
        updateSymbolDepsInTx(sqliteStore, coneDeps, false, deletedPaths);
        nextGraphVersion = updateGraphConeInSqlite(sqliteStore, {
            meta: graph.meta, allNodes: nodes, dirtyNodes: sortedDirty, nodePathById: nextNodePathById,
            dirtyPaths, deletedPaths, conePaths: coneRes.conePaths, newConeEdges, removedNodeIds,
            trackEdgeDelta: sqlOnlyFast && Boolean(ctx.skipAggregateCounts), preserveArtifactLinks: Boolean(art?.skipped),
        });
        if (!art?.skipped) {
            replaceArtifactsInSqlite(sqliteStore, art?.nodes ?? [], art?.edges ?? [], nextNodePathById);
        }
        replaceAstShinglesForFiles(sqliteStore, [...dirtyPaths, ...deletedPaths], dirtyShingles);
        if (sqlOnlyFast && !ctx.skipAggregateCounts) {
            fastCounts = readGraphCountsFromSqlite(sqliteStore);
            graph.meta.nodeCount = fastCounts.nodeCount;
            graph.meta.edgeCount = fastCounts.edgeCount;
            setSqliteMeta(sqliteStore, "graph_meta_json", JSON.stringify(graph.meta));
        } else if (!sqlOnlyFast) {
            graph.meta.nodeCount = nodes.length;
            if (coneRes.edges) graph.meta.edgeCount = coneRes.edges.length;
            setSqliteMeta(sqliteStore, "graph_meta_json", JSON.stringify(graph.meta));
        }
        setSqliteMetaMany(sqliteStore, {
            config_hash: configHash, artifacts_hash: artifactBundle.artifactsDigest, wiring_dirty: "1", graph_hash: "",
            rojo_lua_mode: ctx.manifestMounts?.hasRojoProject ? "1" : "0",
            git_head: ctx.gitHead ?? "",
        });
        tryWriteAskIndex(ctx, graph, { dirtyPaths, deletedPaths, dirtyNodes: sortedDirty, prevTouchedNodes });
    });
    return { fastCounts, nextGraphVersion };
}

function tryBuildDirtyConePath(ctx) {
    const { sqliteStore, graphOnly, exportWiring, dirtyPaths, deletedPaths, prior, extractRes, files, outDir, configHash } = ctx;
    const dirtyPlusDeleted = new Set([...dirtyPaths, ...deletedPaths]);
    const canDirtyCone = ctx.reuse !== false && (!ctx.seedFrom || ctx.worktreeSqliteSeed) && extractRes.mode === "sqlite" &&
        prior !== null && prior.meta?.config_hash === configHash && ctx.dbMeta.depsReady && ctx.dbMeta.stampMatch &&
        dirtyPlusDeleted.size > 0 && dirtyPlusDeleted.size <= Math.max(4, Math.floor(files.length * 0.75));
    if (!canDirtyCone) return null;
    const currentPathSet = new Set(files.map((f) => f.rel));
    const { conePaths, contextPaths } = computeDirtyConeAndContext(sqliteStore, dirtyPaths, deletedPaths, prior.nodes, extractRes.nodes, extractRes.entries, currentPathSet, prior.nodesByPath);
    if (conePaths.size > Math.max(8, Math.floor(files.length * 0.75))) return null;

    const sqlOnlyFast = Boolean(!exportWiring && graphOnly && dirtyPaths.size <= 32 && ctx.dbMeta.vocabReady);
    const coneRes = buildConeResolvedGraph(ctx, conePaths, contextPaths, dirtyPlusDeleted, !sqlOnlyFast);
    coneRes.conePaths = conePaths;
    const { nextNodePathById, cachedNodePathById, nextNodesByPath, depNodesByPath, applyPathOverlay } = updateConeNodeIndexMaps(prior, coneRes, dirtyPaths, deletedPaths, conePaths, Boolean(coneRes.art?.skipped));
    const coneDeps = buildSymbolDepsByPath(coneRes.nodes, coneRes.subsetRawEdges, coneRes.newConeEdges, conePaths, nextNodePathById, depNodesByPath);
    const { fastCounts, nextGraphVersion } = persistDirtyConeToSqlite(ctx, coneRes, coneDeps, nextNodePathById, sqlOnlyFast);
    applyPathOverlay?.();

    const existingFp = readFingerprint(outDir);
    const hasExistingFp = Boolean(existingFp?.files && typeof existingFp.files === "object");
    finalizeBuildPostCommit(ctx, {
        graph: coneRes.graph, checkpoint: !sqlOnlyFast || dirtyPaths.size > 4, cleanLegacy: true, markLegacyMeta: true, syncStats: true,
        nextGraphVersion, nodes: coneRes.nodes, pathById: cachedNodePathById, nodesByPath: nextNodesByPath,
        fpEntries: hasExistingFp ? null : buildInMemoryFingerprintEntries(existingFp, extractRes.entries, ctx.mtimeUpdates, deletedPaths),
        fpExtra: {
            fpOpts: {
                noFileAddRemove: Boolean(ctx.noFileAddRemove && deletedPaths.length === 0),
                skipPrune: Boolean(existingFp), existingFp: hasExistingFp ? existingFp : null,
                changedEntries: extractRes.entries, mtimeUpdates: ctx.mtimeUpdates, deletedPaths,
            },
        },
    });
    const graphPath = wiringPath(outDir);
    return sqlOnlyFast
        ? { nodes: coneRes.nodes, edges: null, nodeCount: fastCounts?.nodeCount ?? coneRes.nodes.length, edgeCount: fastCounts?.edgeCount ?? coneRes.graph.meta.edgeCount, byKind: fastCounts?.byKind ?? {}, byRelation: fastCounts?.byRelation ?? {}, graph: coneRes.graph, graphPath }
        : { nodes: coneRes.nodes, edges: coneRes.edges, graph: coneRes.graph, graphPath };
}

// ── Full Resolution Build Path ───────────────────────────────────────────────

function prepareFullBuildInputs(outDir, extractRes, cleanPaths) {
    let rawNodes = extractRes.nodes, fullRawEdges = extractRes.rawEdges, fullEntries = extractRes.entries;
    if (extractRes.mode === "sqlite") {
        rawNodes = [...extractRes.nodes];
        fullRawEdges = [...extractRes.rawEdges];
        fullEntries = { ...extractRes.entries };
        for (const [rel, entry] of loadExtractCacheFiles(outDir, [...cleanPaths])) {
            rawNodes.push(...(entry.nodes ?? []));
            fullRawEdges.push(...(entry.rawEdges ?? []));
            fullEntries[rel] = entry;
        }
    }
    const compactFpEntries = {};
    for (const rel in fullEntries) {
        if (Object.hasOwn(fullEntries, rel) && fullEntries[rel]) {
            const e = fullEntries[rel];
            compactFpEntries[rel] = [e.size ?? 0, e.mtimeMs ?? 0, e.hash ?? ""];
        }
    }
    extractRes.nodes = [];
    extractRes.rawEdges = [];
    extractRes.entries = {};
    const nodes = rawNodes.sort((a, b) => compareUtf16(a.id, b.id));
    return { nodes, fullRawEdges, fullEntries, compactFpEntries };
}

function persistFullBuildToSqlite(ctx, graph, codeNodes, fullRawEdges, fullEntries, finalConfigHash, shingles) {
    const { sqliteStore, outDir, extractRes, dbMeta, dirtyPaths, deletedPaths, artifactBundle, manifestMounts } = ctx;
    const { nodes, edges } = graph;
    const pathById = buildNodePathMap(nodes);
    const pageranks = computeStaticPagerankArray(codeNodes, edges);
    let nextGraphVersion = dbMeta.graphVersion;
    let hasArtifactNodes = false, hasWebNodes = false;
    for (let i = 0; i < nodes.length; i++) {
        if (!hasArtifactNodes && isArtifactNode(nodes[i])) hasArtifactNodes = true;
        if (nodes[i]?.kind === "web") { hasWebNodes = true; hasArtifactNodes = true; break; }
    }
    const hasMountLinks = edges.some((e) => e?.relation === "mount_link");
    tryExecSqlitePragma(sqliteStore.db, "PRAGMA cache_size = -2000;");
    withSqliteTransaction(sqliteStore, () => {
        writeExtractCache(outDir, { ...emptyExtractCache(), files: fullEntries }, {
            skipLegacyCleanup: dbMeta.legacyCleaned, skipCheckpoint: true, skipNodesJson: true,
        });
        for (const k in fullEntries) if (Object.hasOwn(fullEntries, k)) delete fullEntries[k];
        streamFullSymbolDepsInTx(sqliteStore, codeNodes, fullRawEdges, edges, pathById);
        nextGraphVersion = writeGraphToSqlite(sqliteStore, graph);
        pathById.clear();
        if (ctx.graphOnly && !ctx.exportWiring) edges.length = 0;
        const writer = createAstShinglesBatchWriter(sqliteStore, { clearAll: true });
        if (writer) {
            for (const r of shingles.rows) writer.push(r.file, r.symbolId, r.kind, r.startLine, r.endLine, r.tokenCount, r.hashes);
            shingles.rows.length = 0;
            scanShingleTargets(ctx.root, shingles.pending, (rel, n, s, e, tc, h) => writer.push(rel, n.id, n.kind, s, e, tc, h));
            writer.flush();
        }
        tryExecSqlitePragma(sqliteStore.db, "PRAGMA shrink_memory;");
        const useIncrementalAsk = extractRes.mode === "sqlite" && dbMeta.vocabReady;
        tryWriteAskIndex(ctx, graph, {
            dirtyPaths: useIncrementalAsk ? dirtyPaths : undefined,
            deletedPaths: useIncrementalAsk ? deletedPaths : undefined,
            pageranks, askNodeMeta: extractRes.askNodeMeta, workerVocabCounts: extractRes.workerVocabCounts,
        });
        extractRes.askNodeMeta = null;
        extractRes.workerVocabCounts = null;
        setSqliteMetaMany(sqliteStore, {
            config_hash: finalConfigHash, artifacts_hash: artifactBundle.artifactsDigest, wiring_dirty: "1", graph_hash: "",
            rojo_lua_mode: manifestMounts?.hasRojoProject ? "1" : "0",
            has_artifact_nodes: hasArtifactNodes ? "1" : "0",
            has_web_nodes: hasWebNodes ? "1" : "0",
            has_mount_links: hasMountLinks ? "1" : "0",
            git_head: ctx.gitHead ?? "",
            ...(!dbMeta.legacyCleaned ? { legacy_cleaned: "1" } : {}),
        });
    });
    return { nextGraphVersion, pathById: null };
}

function runFullResolutionBuildPath(ctx) {
    const { outDir, exportWiring, extractRes, cleanPaths, discoveredScopes, root, goModules, tsConfigs, packageConfigs, ecoManifests, configBundle, artifactBundle, sortedLanguages, sqliteStore, dbMeta, manifestMounts } = ctx;
    const walked = ctx.walked ?? ctx.ensureWalked().walked;
    const { nodes: codeNodes, fullRawEdges, fullEntries, compactFpEntries } = prepareFullBuildInputs(outDir, extractRes, cleanPaths);
    stampDependencyNodes(codeNodes, manifestMounts);
    const finalScopes = applyMinSubstanceGuard(discoveredScopes, codeNodes);
    const sameScopes = finalScopes.length === ctx.scopes.length && finalScopes.every((s, i) => s.prefix === ctx.scopes[i].prefix);
    const finalBundle = sameScopes ? configBundle : readResolverConfigBundle(root, walked, finalScopes, outDir, configBundle);
    const finalConfigHash = sameScopes ? ctx.configHash : resolverConfigHash(root, walked, finalScopes, goModules, { bundle: finalBundle, outDir });
    if (finalBundle?.configContents instanceof Map) finalBundle.configContents = new Map();

    const codeEdges = resolveEdges(codeNodes, fullRawEdges, {
        goModules, root, scopes: finalScopes, tsConfigs, packageConfigs, configFiles: finalBundle.configFiles,
        dependencyPrefixes: manifestMounts?.dependencyPrefixes, repoFileSet: artifactBundle?.repoFileSet,
        adapters: artifactBundle?.adapters, ...ecoManifests,
    }).sort(edgeOrder);

    const fileSizeByRel = new Map();
    for (const file of ctx.files) fileSizeByRel.set(file.rel, file.size);
    // Reuse decoded source while scanning links. Files outside that scan's size
    // limit or beyond the buffer allowance still stream into SQLite directly.
    const shingles = { pending: groupShingleTargetsByPath(codeNodes), rows: [] };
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
    const { nextGraphVersion, pathById } = persistFullBuildToSqlite(ctx, graph, codeNodes, fullRawEdges, fullEntries, finalConfigHash, shingles);
    finalizeBuildPostCommit(ctx, {
        graph, checkpoint: !ctx.graphOnly, cleanLegacy: true, syncStats: true, shrinkDb: true,
        nextGraphVersion, nodes, pathById, fpEntries: compactFpEntries,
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
    const docsBundle = pre.docsBundle ?? readMarkdownDocsBundle(root, opts.includeDocs, { outDir, walked: w.walked, priorDocsHash: dbMeta?.docsHash });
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
    const cachedPrior = getOrLoadCachedPriorNodes(outDir, sqliteStore, dbMeta.graphVersion);
    if (extractRes.usedKnownDrift && Array.isArray(sqlMeta.languages)) for (const l of sqlMeta.languages) langs.add(l);
    return { meta: sqlMeta, nodes: cachedPrior.nodes, nodePathById: cachedPrior.nodePathById, nodesByPath: cachedPrior.nodesByPath, edges: null };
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
    const ensureWalked = () => {
        if (!walked) {
            walked = walkDir(root, walkCfg.includeDirs, { followSubmodules: walkCfg.followSubmodules, followNestedRepos: walkCfg.followNestedRepos });
            repoFiles = filterByOnlyDirs(walked, root, onlyDirs);
        }
        return { walked, repoFiles };
    };
    return { ensureWalked, getWalked: () => walked };
}

function selectAndRunBuildPath(buildCtx, isCodeUnchanged, artifactsDirty) {
    if (isCodeUnchanged && !artifactsDirty) return runUnchangedSqliteBuild(buildCtx);
    if (isCodeUnchanged && artifactsDirty) return runArtifactOnlyRefreshBuild(buildCtx);
    return tryBuildDirtyConePath(buildCtx) ?? runFullResolutionBuildPath(buildCtx);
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
            rojoMountPrefixes: walkCfg.manifestMounts?.rojoMountPrefixes, knownDrift, collectAskPayloads: true,
            onWorkersStarted: () => {
                try {
                    sqliteStore = openSqliteStore(outDir, { create: true });
                    dbMeta = readBuildDbMeta(sqliteStore);
                    if (!canDeferWalk) {
                        const w = walker.ensureWalked();
                        pre.discoveredScopes = discoverScopes(root, w.repoFiles, opts.contextDir);
                        pre.docsBundle = readMarkdownDocsBundle(root, opts.includeDocs, { outDir, walked: w.walked, priorDocsHash: dbMeta?.docsHash });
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
        if (!sqliteStore) { sqliteStore = openSqliteStore(outDir, { create: true }); dbMeta = readBuildDbMeta(sqliteStore); }
        if (!dbMeta) throw new Error("Failed to read SQLite build metadata");
        const prior = loadPriorGraphSummary({ outDir, sqliteStore, dbMeta, extractRes, langs, reuse: opts.reuse, seedFrom: seed.from, allowSeededPrior: Boolean(seed.worktreeSqliteSeed) });
        const sortedLanguages = [...langs].sort(compareUtf16);
        const env = resolveBuildEnvInputs(root, outDir, opts, prior, dbMeta, extractRes, walker.ensureWalked, pre);
        const artifactsDirty = dbMeta.artifactsHash !== env.artifactBundle.artifactsDigest;
        const isCodeUnchanged = opts.reuse !== false && (!seed.from || seed.worktreeSqliteSeed) && extractRes.mode === "sqlite" && parsed === 0 &&
            deletedPaths.length === 0 && dbMeta.vocabReady && dbMeta.depsReady && prior !== null && prior.meta?.config_hash === env.configHash;
        const buildCtx = {
            root, outDir, gitHead: readGitHeadSha(root), walked: env.walked ?? walker.getWalked(), ensureWalked: walker.ensureWalked,
            files, ...env, preWalkDirMtimes, extractRes, sortedLanguages, prior, sqliteStore, dbMeta,
            docsDirty: dbMeta.docsHash !== env.docsBundle.docsDigest, artifactsDirty, mtimeDirty, dirtyPaths, deletedPaths, cleanPaths, mtimeUpdates,
            graphOnly: Boolean(opts.graphOnly), exportWiring: Boolean(opts.exportWiring),
            noFileAddRemove: Boolean(opts.noFileAddRemove), skipAggregateCounts: Boolean(opts.skipAggregateCounts),
            manifestMounts: walkCfg.manifestMounts, reuse: opts.reuse, seedFrom: seed.from, worktreeSqliteSeed: Boolean(seed.worktreeSqliteSeed), onlyDirs, extensions: opts.extensions, errors,
        };
        const built = selectAndRunBuildPath(buildCtx, isCodeUnchanged, artifactsDirty);
        const { cardsWritten, byKind, byRelation } = await finalizeGraphBuildOutput(root, outDir, opts, built, sortedLanguages);
        const semantic = opts.semantic && await (await import("../ask/semantic.js")).buildAskEmbeddings(root, {
            contextDir: outDir, semanticModel: opts.semanticModel, semanticEndpoint: opts.semanticEndpoint,
        });
        return {
            ...(semantic ? { semantic } : {}),
            contextDir: outDir, graphPath: built.graphPath, cards: cardsWritten, files: files.length,
            parsed, reused, seededFrom: seed.from, nodes: built.nodeCount ?? built.nodes.length,
            edges: built.edgeCount ?? (built.edges?.length ?? 0), byKind, byRelation, languages: sortedLanguages, errors,
        };
    } finally {
        try {
            const cleanupErrors = [];
            for (const fp of extractRes?.askNodeMeta?.chunkFiles ?? []) {
                if (!fp) continue;
                try { unlinkSync(fp); }
                catch (err) { if (err?.code !== "ENOENT") cleanupErrors.push(err); }
            }
            if (cleanupErrors.length > 0 && extractRes?.errors) {
                for (const err of cleanupErrors) extractRes.errors.push(`chunk-cleanup: ${err instanceof Error ? err.message : String(err)}`);
            }
        } finally {
            if (!delegated) releaseLockIn(lockCache, process.pid, token);
        }
    }
}
