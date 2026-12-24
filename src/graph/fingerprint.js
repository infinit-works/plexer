/**
 * Cheap working-tree freshness probe (`probeDrift`, `readFingerprint`, `writeFingerprint`).
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { collectMarkdownDocFiles } from "../ask/index-file.js";
import { registerGraphCacheClearer, statOf } from "../context/graph-store.js";
import { CACHE_DIR, envTruthy } from "../context/node-file.js";
import { SQLITE_SCHEMA_VERSION, getSqliteMeta, openSqliteStore, prepareStmt } from "../storage/sqlite-store.js";
import { createGitignoreMatcher, dirVisitMode, tryRealpath, tryStatSync, tryUnlinkSync, walkDir } from "../util/fs.js";
import { resolveGitDirs } from "../util/git.js";
import { contentHash } from "../util/id.js";
import { parseJsonc } from "../util/jsonc.js";
import { isLexicallyWithin, matchGlob, pathUnderPrefix, relPosix, toPosixPath } from "../util/paths.js";
import { readSourceFile } from "../util/source.js";
import { acquireLockIn, buildConfigPath, readJson, releaseLockIn, resolveGitExcludePath, writeJsonAtomic } from "../util/state.js";
import { collectArtifactFiles } from "./artifact-links.js";
import { MAX_ARTIFACT_BYTES } from "./artifact-shared.js";
import { extractorStamp, pruneSidecars } from "./extractor-stamp.js";
import { discoverManifestMounts } from "./manifest-mounts.js";
import { isCodeSourceFile, listSourceStats } from "./source-files.js";
import { readWalkConfig } from "./walk-config.js";

const BINARY_ARTIFACT_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|tiff?|woff2?|ttf|otf|eot|mp4|webm|mov|mp3|wav|ogg|flac|pdf|wasm|gresources|glb|fbx|zip|gz|tar|tgz|br|zst|exe|dll|so|dylib|o|a|class|jar|pyc|sqlite|db)$/i;
const MAX_CONFIG_READ_BYTES = 2 * 1024 * 1024;

function hashSnapshotFile(absPath, rel, st, isArtifact = false, preReadMap = null) {
    if (preReadMap?.has(absPath)) return contentHash(preReadMap.get(absPath));
    if (isArtifact) {
        if (BINARY_ARTIFACT_EXT_RE.test(rel) || st.size > MAX_ARTIFACT_BYTES) {
            return contentHash(`${rel}:${st.size}:${st.mtimeMs}`);
        }
        const buf = readFileSync(absPath);
        for (let i = 0, n = Math.min(buf.length, 512); i < n; i++) {
            if (buf[i] === 0) return contentHash(`${rel}:${st.size}:${st.mtimeMs}`);
        }
        return contentHash(buf.toString("utf8"));
    }
    if (st.size > MAX_CONFIG_READ_BYTES) return contentHash(`${rel}:${st.size}:${st.mtimeMs}`);
    return contentHash(readFileSync(absPath, "utf8"));
}

export const FINGERPRINT_PREFIX = "fingerprint";
const FINGERPRINT_VERSION = 1;
const FAST_POSIX_SEP = process.platform === "win32" ? null : "/";
const STAT_OPTS = { throwIfNoEntry: false };
const META_KEYS = ["configs", "docs", "artifacts"];

const SCOPE_MARKER_FILENAMES = new Set([
    "package.json", "pnpm-workspace.yaml", "go.mod", "go.work", "pyproject.toml", "setup.py",
    "Cargo.toml", "composer.json", "pom.xml", "build.gradle", "build.gradle.kts",
    "Package.swift", "pubspec.yaml", "foundry.toml", "remappings.txt", "build.zig",
]);
const ROOT_DOT_RESOLVER_CONFIGS = [
    ".luaurc", ".jsconfig", ".gitignore", "tsconfig.json", "tsconfig.base.json", "tsconfig.app.json",
    "jsconfig.json", ...SCOPE_MARKER_FILENAMES, "wally.toml", "pesde.toml", "default.project.json",
];

const fingerprintCache = new Map();
registerGraphCacheClearer((_outDir, opts) => {
    if (!opts?.keepFingerprint) fingerprintCache.clear();
});

const stamp = () => extractorStamp() ?? "nostamp";
const fpFilePath = (outDir, ext = "json") => join(outDir, CACHE_DIR, `${FINGERPRINT_PREFIX}.${stamp()}.${ext}`);
const alwaysHash = () => process.env.PLEXER_REFRESH === "hash";
const rootPrefixOf = (absRoot) => (FAST_POSIX_SEP ? (absRoot.endsWith(FAST_POSIX_SEP) ? absRoot : `${absRoot}${FAST_POSIX_SEP}`) : null);

function sameStatTuple(a, b) {
    if (!a && !b) return true;
    if (!a || !b) return false;
    return a.dev === b.dev && a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

function sameSnapshotMap(a, b) {
    const ka = a && typeof a === "object" ? Object.keys(a) : [];
    const kb = b && typeof b === "object" ? Object.keys(b) : [];
    if (ka.length !== kb.length) return false;
    return ka.every((k) => a[k] && b[k] && a[k][0] === b[k][0] && a[k][1] === b[k][1] && a[k][2] === b[k][2]);
}

function cacheFingerprintEntry(fpPath, fpSt, deltaSt, value) {
    if (fingerprintCache.size >= 16 && !fingerprintCache.has(fpPath)) {
        const oldest = fingerprintCache.keys().next().value;
        if (oldest !== undefined) fingerprintCache.delete(oldest);
    }
    fingerprintCache.delete(fpPath);
    fingerprintCache.set(fpPath, { fpSt, deltaSt, value });
}

function forEachDeltaEntry(configOpts, fn) {
    for (const u of configOpts?.mtimeUpdates ?? []) {
        if (u?.rel && fn(u.rel, u.size ?? 0, u.mtimeMs ?? 0, u.hash ?? "") === false) return false;
    }
    for (const [rel, e] of Object.entries(configOpts?.changedEntries ?? {})) {
        if (e && fn(rel, e.size ?? 0, e.mtimeMs ?? 0, e.hash ?? "") === false) return false;
    }
    return true;
}

function applyFingerprintDeltaLines(record, deltaPath) {
    if (!existsSync(deltaPath)) return 0;
    try {
        const raw = readFileSync(deltaPath, "utf8");
        if (!raw) return 0;
        const baseId = record.baseTs ?? 0;
        const parsedLines = [];
        for (const line of raw.split("\n")) {
            if (!line) continue;
            const p = JSON.parse(line);
            if (p && p.t === baseId) parsedLines.push(p);
        }
        for (const p of parsedLines) {
            if (p.f) Object.assign(record.files, p.f);
            if (p.d) record.dirs = p.d;
            if (p.h !== undefined) record.configHash = p.h;
            if (p.c) record.configs = p.c;
            if (p.k) record.docs = p.k;
            if (p.a) record.artifacts = p.a;
        }
        return parsedLines.length;
    }
    catch (err) { if (err?.code || err instanceof SyntaxError) return 0; throw err; }
}

export function readFingerprint(outDir) {
    const fpPath = fpFilePath(outDir);
    const deltaPath = fpFilePath(outDir, "delta.jsonl");
    const fpSt = statOf(fpPath);
    if (!fpSt) { fingerprintCache.delete(fpPath); return null; }
    const deltaSt = statOf(deltaPath);
    const cached = fingerprintCache.get(fpPath);
    let f;
    if (cached && sameStatTuple(cached.fpSt, fpSt) && sameStatTuple(cached.deltaSt, deltaSt)) {
        cacheFingerprintEntry(fpPath, cached.fpSt, cached.deltaSt, cached.value);
        f = cached.value;
    }
    else {
        const parsed = readJson(fpPath);
        if (!parsed || parsed.version !== FINGERPRINT_VERSION || typeof parsed.files !== "object" || !parsed.files) return null;
        const applied = applyFingerprintDeltaLines(parsed, deltaPath);
        Object.defineProperty(parsed, "_deltaCount", { value: applied, enumerable: false, configurable: true, writable: true });
        cacheFingerprintEntry(fpPath, fpSt, deltaSt, parsed);
        f = parsed;
    }
    return f?.version === FINGERPRINT_VERSION && typeof f.files === "object" && f.files && f.extractor === stamp() ? f : null;
}

export function isResolverConfigFilename(b) {
    return b === ".luaurc" || b === ".jsconfig" || b === ".gitignore" || b === "CMakeLists.txt"
        || b === "wally.toml" || b === "pesde.toml" || b.endsWith(".project.json")
        || /^(?:ts|js)config(?:\..+)?\.json$/i.test(b) || SCOPE_MARKER_FILENAMES.has(b);
}

export function resolveExtendedTsConfigTarget(configFile, extRaw, absRoot = null) {
    if (typeof extRaw !== "string") return null;
    const norm = extRaw.replace(/\$\{configDir\}/g, ".");
    if (!norm.startsWith(".") && !norm.startsWith("/")) return null;
    const cand = resolve(dirname(configFile), norm);
    let target = null;
    if (tryStatSync(cand)?.isFile()) target = cand;
    else if (existsSync(`${cand}.json`)) target = `${cand}.json`;
    else {
        const nested = join(cand, "tsconfig.json");
        if (existsSync(nested)) target = nested;
    }
    if (!target) return null;
    if (absRoot) {
        const rootAbs = resolve(absRoot);
        const targetAbs = resolve(target);
        if (!isLexicallyWithin(rootAbs, targetAbs)) return null;
        const nmAbs = join(rootAbs, "node_modules");
        if (!isLexicallyWithin(nmAbs, targetAbs)) {
            const realRoot = tryRealpath(rootAbs) ?? rootAbs;
            const realTarget = tryRealpath(targetAbs);
            if (realTarget && !isLexicallyWithin(realRoot, realTarget)) return null;
        }
    }
    return target;
}

function collectTsConfigExtendsTargets(absSet, absRoot = null) {
    const queue = [...absSet].filter((p) => {
        const b = basename(p);
        return b === ".jsconfig" || /^(?:ts|js)config(?:\..+)?\.json$/i.test(b);
    });
    const visited = new Set();
    while (queue.length > 0) {
        const abs = resolve(queue.pop());
        if (visited.has(abs)) continue;
        visited.add(abs);
        let parsed;
        try { parsed = parseJsonc(readFileSync(abs, "utf8")); } catch { continue; }
        const exts = typeof parsed?.extends === "string"
            ? [parsed.extends]
            : (Array.isArray(parsed?.extends) ? parsed.extends.filter((x) => typeof x === "string") : []);
        for (const extRaw of exts) {
            const target = resolveExtendedTsConfigTarget(abs, extRaw, absRoot);
            const absTarget = target ? resolve(target) : null;
            if (absTarget && !absSet.has(absTarget)) { absSet.add(absTarget); queue.push(absTarget); }
        }
    }
}

export function collectResolverConfigPaths(root, walkedFiles = [], scopes = [], outDir = null) {
    const absRoot = resolve(root);
    const absSet = new Set();
    const add = (p) => { if (p && existsSync(p)) absSet.add(resolve(p)); };
    for (const name of ROOT_DOT_RESOLVER_CONFIGS) add(join(absRoot, name));
    add(resolveGitExcludePath(absRoot));
    add(join(absRoot, "plexer", CACHE_DIR, "config.json"));
    if (outDir) add(buildConfigPath(absRoot, outDir));
    for (const s of scopes) {
        if (!s?.prefix) continue;
        add(join(absRoot, s.prefix, ".luaurc"));
        add(join(absRoot, s.prefix, ".jsconfig"));
    }
    const manifestMounts = discoverManifestMounts(absRoot);
    for (const mf of manifestMounts.manifestFiles) add(mf);
    const checkedLuauDirs = new Set();
    for (const f of walkedFiles) {
        if (isResolverConfigFilename(basename(f))) absSet.add(resolve(f));
        if (!f.endsWith(".luau") && !(manifestMounts.hasRojoProject && f.endsWith(".lua"))) continue;
        for (let dir = dirname(resolve(f)); dir && isLexicallyWithin(absRoot, dir) && !checkedLuauDirs.has(dir);) {
            checkedLuauDirs.add(dir);
            add(join(dir, ".luaurc"));
            const parent = dirname(dir);
            if (dir === absRoot || parent === dir) break;
            dir = parent;
        }
    }
    collectTsConfigExtendsTargets(absSet, absRoot);
    return [...absSet].sort();
}

function resolveGitIndexPath(absRoot) {
    try {
        const dirs = resolveGitDirs(absRoot);
        if (!dirs) return null;
        const idx = join(dirs.gitdir, "index");
        return existsSync(idx) ? idx : null;
    }
    catch { /* absent or unreadable .git */ }
    return null;
}

function createExcludeAwareGitignore(absRoot) {
    const matcher = createGitignoreMatcher(absRoot);
    const excludePath = resolveGitExcludePath(absRoot);
    const excludeRules = [];
    if (excludePath) {
        try {
            for (const rawLine of readFileSync(excludePath, "utf8").split(/\r?\n/)) {
                const line = rawLine.replace(/(?<!\\)[ \t]+$/, "");
                if (!line || line.startsWith("#")) continue;
                const negated = line.startsWith("!");
                let body = (negated || line.startsWith("\\#") || line.startsWith("\\!") ? line.slice(1) : line);
                if (body.startsWith("\\ ")) body = body.slice(1);
                const dirOnly = body.endsWith("/");
                if (dirOnly) body = body.slice(0, -1);
                const anchored = body.startsWith("/");
                if (anchored) body = body.slice(1);
                if (!body) continue;
                excludeRules.push({ negated, dirOnly, hasSlash: anchored || body.includes("/"), pattern: body });
            }
        }
        catch { /* unreadable exclude */ }
    }
    if (!excludeRules.length) return (rel, isDir) => matcher.isIgnored(rel, isDir);
    return (rel, isDir) => {
        if (matcher.isIgnored(rel, isDir)) return true;
        const parts = rel.split("/").filter(Boolean);
        let ignored = false;
        for (let i = 0; i < parts.length; i++) {
            const prefix = parts.slice(0, i + 1).join("/");
            const segIsDir = i < parts.length - 1 || isDir;
            for (const r of excludeRules) {
                if ((!r.dirOnly || segIsDir) && (r.hasSlash ? matchGlob(r.pattern, prefix) : matchGlob(r.pattern, parts[i]))) ignored = !r.negated;
            }
            if (ignored && i < parts.length - 1) return true;
        }
        return ignored;
    };
}

function collectWalkedDirs(rootDir, outDir) {
    const absRoot = resolve(rootDir);
    const absOut = outDir ? resolve(outDir) : null;
    const includeDirs = readWalkConfig(absRoot, outDir).includeDirs;
    const isGitignored = createExcludeAwareGitignore(absRoot);
    const dirSet = new Set(["."]);
    const walk = (absDir, parentMode = "include") => {
        let items;
        try { items = readdirSync(absDir, { withFileTypes: true }); } catch { return; }
        for (const item of items) {
            if (!item.isDirectory()) continue;
            const full = join(absDir, item.name);
            if (absOut && full === absOut) continue;
            const rel = relPosix(absRoot, full);
            if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) continue;
            const relPosixStr = toPosixPath(rel);
            const mode = dirVisitMode(relPosixStr, item.name, includeDirs, parentMode);
            if (mode === "skip" || isGitignored(relPosixStr, true)) continue;
            dirSet.add(rel);
            walk(full, mode);
        }
    };
    walk(absRoot, "include");
    return dirSet;
}

export function snapshotDirMtimes(rootDir, outDir) {
    const absRoot = resolve(rootDir);
    const dirs = {};
    for (const relDir of collectWalkedDirs(absRoot, outDir)) {
        const mt = statSync(relDir === "." ? absRoot : join(absRoot, relDir), STAT_OPTS)?.mtimeMs;
        if (mt !== undefined) dirs[relDir] = mt;
    }
    const gitIdx = resolveGitIndexPath(absRoot);
    const idxMt = gitIdx ? tryStatSync(gitIdx)?.mtimeMs : undefined;
    if (idxMt !== undefined) dirs[".git/index"] = idxMt;
    return dirs;
}

function toConfigRelPath(absRoot, absPath, excludeAbs) {
    const resolvedAbs = resolve(absPath);
    const rel = excludeAbs && resolvedAbs === excludeAbs ? ".git/info/exclude" : relPosix(absRoot, resolvedAbs);
    return rel && (rel === ".git/info/exclude" || (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\"))) ? { resolvedAbs, rel } : null;
}

function collectResolverConfigSnapshots(absRoot, configPaths, preReadMap = null, isArtifact = false) {
    const configs = {};
    const excludeRaw = resolveGitExcludePath(absRoot);
    const excludeAbs = excludeRaw ? resolve(excludeRaw) : null;
    for (const absPath of configPaths) {
        const mapped = toConfigRelPath(absRoot, absPath, excludeAbs);
        if (!mapped) continue;
        try {
            const st = statSync(mapped.resolvedAbs);
            if (!st.isFile()) continue;
            configs[mapped.rel] = [st.size, st.mtimeMs, hashSnapshotFile(mapped.resolvedAbs, mapped.rel, st, isArtifact, preReadMap)];
        }
        catch { /* ignore absent/unreadable config */ }
    }
    return configs;
}

function findResolverConfigsInDirs(absRoot, walkedDirs, outDir = null) {
    const absPaths = new Set(collectResolverConfigPaths(absRoot, [], [], outDir));
    for (const relDir of walkedDirs) {
        if (relDir === ".git/index") continue;
        const absDir = relDir === "." ? absRoot : join(absRoot, relDir);
        let items;
        try { items = readdirSync(absDir, { withFileTypes: true }); } catch { continue; }
        for (const item of items) {
            if (item.isFile() && isResolverConfigFilename(item.name)) absPaths.add(resolve(absDir, item.name));
        }
    }
    collectTsConfigExtendsTargets(absPaths, absRoot);
    return [...absPaths].sort();
}

function loadEntriesFromSqlite(outDir) {
    const store = openSqliteStore(outDir, { create: false, readOnly: true });
    if (!store) return {};
    const out = {};
    try {
        if (getSqliteMeta(store, "schema_version") !== String(SQLITE_SCHEMA_VERSION)) return {};
        for (const r of prepareStmt(store, "SELECT path, size, mtime_ms, content_hash FROM files").all())
            out[r.path] = { size: Number(r.size), mtimeMs: Number(r.mtime_ms), hash: String(r.content_hash) };
    }
    catch { return {}; }
    return out;
}

function recordDirMtimesIntoMap(dirs, dirSet, absRoot, skipExisting) {
    for (const relDir of dirSet) {
        if (skipExisting && relDir in dirs) continue;
        const mt = statSync(relDir === "." ? absRoot : join(absRoot, relDir), STAT_OPTS)?.mtimeMs;
        if (mt !== undefined) dirs[relDir] = mt;
    }
}

function buildDirItems(dirs, absRoot, rootPrefix) {
    return Object.entries(dirs).map(([relDir, expectedMtime]) => ({
        relDir,
        target: relDir === "." ? absRoot : relDir === ".git/index" ? null : (rootPrefix ? `${rootPrefix}${relDir}` : join(absRoot, relDir)),
        expectedMtime,
    }));
}

function applyIncrementalFpPlanPatch(record, existingPlan, opts) {
    const { absRoot, nextDirs, dirsSameRef, configOpts, rootPrefix } = opts;
    if (!existingPlan || existingPlan.absRoot !== absRoot || configOpts?.deletedPaths?.length > 0) return null;
    if (!existingPlan.relToIdx) existingPlan.relToIdx = new Map(existingPlan.fileItems.map((fi, i) => [fi.rel, i]));
    const ok = forEachDeltaEntry(configOpts, (rel, size, mtimeMs, hash) => {
        const idx = existingPlan.relToIdx.get(rel);
        if (idx === undefined) return false;
        existingPlan.fileItems[idx] = { rel, abs: existingPlan.fileItems[idx].abs, size, mtimeMs, hash };
        return true;
    });
    if (!ok) return null;
    if (nextDirs && !dirsSameRef) existingPlan.dirItems = buildDirItems(nextDirs, absRoot, rootPrefix);
    Object.defineProperty(record, "_probePlan", { value: existingPlan, enumerable: false, configurable: true, writable: true });
    return existingPlan;
}

function addParentDirsToSet(relPath, dirSet) {
    for (let d = dirname(relPath); d && d !== "." && !dirSet.has(d); d = dirname(d)) dirSet.add(d);
}

function buildFingerprintFilesAndDirs(outDir, entries, rootDir, preWalkDirMtimes, configOpts, existingFp, fastNoAddRemove) {
    let files;
    const dirSet = fastNoAddRemove ? null : new Set(["."]);
    if (existingFp && !entries) {
        const deleted = configOpts?.deletedPaths;
        files = { ...existingFp.files };
        for (const del of deleted ?? []) delete files[del];
        forEachDeltaEntry(configOpts, (rel, size, mtimeMs, hash) => { files[rel] = [size, mtimeMs, hash]; });
        if (dirSet) for (const rel of Object.keys(files)) addParentDirsToSet(rel, dirSet);
    }
    else {
        const src = entries && typeof entries === "object" ? entries : loadEntriesFromSqlite(outDir);
        files = {};
        for (const [rel, e] of Object.entries(src)) {
            files[rel] = Array.isArray(e) ? e : [e.size, e.mtimeMs, e.hash];
            if (dirSet) addParentDirsToSet(rel, dirSet);
        }
    }
    let dirs;
    if (fastNoAddRemove) dirs = preWalkDirMtimes;
    else if (!preWalkDirMtimes && !rootDir) dirs = {};
    else if (preWalkDirMtimes && typeof preWalkDirMtimes === "object") {
        dirs = { ...preWalkDirMtimes };
        if (rootDir) recordDirMtimesIntoMap(dirs, dirSet, resolve(rootDir), true);
    }
    else {
        dirs = snapshotDirMtimes(rootDir, outDir);
        recordDirMtimesIntoMap(dirs, dirSet, resolve(rootDir), true);
    }
    return { files, dirs, dirSet };
}

function resolveFingerprintMetaSnapshots(absRoot, dirs, dirSet, outDir, existingFp, fastNoAddRemove, configOpts) {
    if (!absRoot) return { configs: {}, docs: undefined, artifacts: undefined, gitIndexPath: null };
    const gitIndexPath = fastNoAddRemove && existingFp && "gitIndexPath" in existingFp
        ? (existingFp.gitIndexPath ?? null) : resolveGitIndexPath(absRoot);
    const configs = configOpts?.configSnapshots && typeof configOpts.configSnapshots === "object"
        ? configOpts.configSnapshots
        : collectResolverConfigSnapshots(
            absRoot,
            Array.isArray(configOpts?.configFiles)
                ? configOpts.configFiles
                : findResolverConfigsInDirs(absRoot, Object.keys(dirs).length ? Object.keys(dirs) : (dirSet ?? ["."]), outDir),
            configOpts?.configContents,
        );
    const docs = configOpts?.docSnapshots && typeof configOpts.docSnapshots === "object"
        ? configOpts.docSnapshots
        : collectResolverConfigSnapshots(absRoot, collectMarkdownDocFiles(absRoot).map((d) => d.absPath));
    const artifacts = configOpts?.artifactSnapshots && typeof configOpts.artifactSnapshots === "object"
        ? configOpts.artifactSnapshots
        : collectResolverConfigSnapshots(absRoot, collectArtifactFiles(absRoot, { outDir }).map((a) => a.absPath), null, true);
    return { configs, docs, artifacts, gitIndexPath };
}

function appendFingerprintDeltaRecord(fpPath, deltaPath, existingFp, dirs, absRoot, configOpts) {
    const deltaFiles = {};
    forEachDeltaEntry(configOpts, (rel, size, mtimeMs, hash) => { deltaFiles[rel] = [size, mtimeMs, hash]; });
    const patch = { t: existingFp.baseTs, f: deltaFiles };
    const nextDirs = Object.keys(dirs).length > 0 && dirs !== existingFp.dirs ? dirs : null;
    if (nextDirs) patch.d = nextDirs;
    const nextConfigHash = configOpts?.configHash && configOpts.configHash !== existingFp.configHash ? configOpts.configHash : null;
    if (nextConfigHash) patch.h = nextConfigHash;
    appendFileSync(deltaPath, `${JSON.stringify(patch)}\n`, "utf8");
    if (nextDirs) existingFp.dirs = nextDirs;
    if (nextConfigHash) existingFp.configHash = nextConfigHash;
    if (existingFp._probePlan && absRoot) {
        applyIncrementalFpPlanPatch(existingFp, existingFp._probePlan, {
            absRoot, nextDirs: existingFp.dirs ?? null, dirsSameRef: !nextDirs, configOpts, rootPrefix: rootPrefixOf(absRoot),
        });
    }
    existingFp._deltaCount = (existingFp._deltaCount ?? 0) + 1;
    const fpSt = statOf(fpPath);
    if (fpSt) cacheFingerprintEntry(fpPath, fpSt, statOf(deltaPath), existingFp);
    return true;
}

function canAppendFingerprintDelta(fpPath, fastNoAddRemove, existingFp, entries, configOpts, meta) {
    if (!fastNoAddRemove || !existingFp || entries || !existingFp.baseTs) return false;
    if (configOpts?.deletedPaths?.length > 0 || (existingFp._deltaCount ?? 0) >= 64) return false;
    const changed = (configOpts?.mtimeUpdates?.length ?? 0) + (configOpts?.changedEntries ? Object.keys(configOpts.changedEntries).length : 0);
    return changed <= 32 && META_KEYS.every((k) => sameSnapshotMap(meta[k], existingFp[k])) && existsSync(fpPath);
}

function writeFullFingerprintRecord(fpPath, deltaPath, opts) {
    const { files, dirs, meta, onlyDirs, extensions, absRoot, fastNoAddRemove, existingFp, configOpts, outDir } = opts;
    tryUnlinkSync(deltaPath);
    const baseTs = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    const record = {
        version: FINGERPRINT_VERSION, extractor: stamp(), baseTs, files,
        ...(Object.keys(dirs).length > 0 ? { dirs } : {}),
        ...(meta.gitIndexPath ? { gitIndexPath: meta.gitIndexPath } : {}),
        ...(onlyDirs?.length > 0 ? { onlyDirs } : {}),
        ...(extensions?.length > 0 ? { extensions } : {}),
        ...(Object.keys(meta.configs).length > 0 ? { configs: meta.configs } : {}),
        ...(meta.docs !== undefined ? { docs: meta.docs } : {}),
        ...(meta.artifacts !== undefined ? { artifacts: meta.artifacts } : {}),
        ...(configOpts?.configHash ? { configHash: configOpts.configHash } : {}),
    };
    Object.defineProperty(record, "_deltaCount", { value: 0, enumerable: false, configurable: true, writable: true });
    writeJsonAtomic(fpPath, record, true);
    if (absRoot) {
        const rootPrefix = rootPrefixOf(absRoot);
        if (fastNoAddRemove && existingFp?._probePlan) {
            applyIncrementalFpPlanPatch(record, existingFp._probePlan, {
                absRoot, nextDirs: record.dirs ?? null, dirsSameRef: record.dirs === existingFp.dirs, configOpts, rootPrefix,
            });
        }
        else if (record.dirs) getOrBuildDeltaProbePlan(record, absRoot, rootPrefix);
    }
    const st = statOf(fpPath);
    if (st) cacheFingerprintEntry(fpPath, st, null, record);
    if (!configOpts?.skipPrune) pruneSidecars(join(outDir, CACHE_DIR), FINGERPRINT_PREFIX);
    return true;
}

export function writeFingerprint(outDir, entries, onlyDirs, rootDir, extensions, preWalkDirMtimes, configOpts) {
    const existingFp = configOpts?.existingFp?.files ? configOpts.existingFp : null;
    const fastNoAddRemove = Boolean(configOpts?.noFileAddRemove && preWalkDirMtimes && typeof preWalkDirMtimes === "object");
    const { files, dirs, dirSet } = buildFingerprintFilesAndDirs(outDir, entries, rootDir, preWalkDirMtimes, configOpts, existingFp, fastNoAddRemove);
    const absRoot = rootDir ? resolve(rootDir) : null;
    const meta = resolveFingerprintMetaSnapshots(absRoot, dirs, dirSet, outDir, existingFp, fastNoAddRemove, configOpts);
    if (absRoot && !fastNoAddRemove && meta.artifacts && typeof meta.artifacts === "object") {
        const artDirs = new Set();
        for (const rel of Object.keys(meta.artifacts)) addParentDirsToSet(rel, artDirs);
        recordDirMtimesIntoMap(dirs, artDirs, absRoot, true);
    }
    try {
        const fpPath = fpFilePath(outDir);
        const deltaPath = fpFilePath(outDir, "delta.jsonl");
        if (canAppendFingerprintDelta(fpPath, fastNoAddRemove, existingFp, entries, configOpts, meta))
            return appendFingerprintDeltaRecord(fpPath, deltaPath, existingFp, dirs, absRoot, configOpts);
        return writeFullFingerprintRecord(fpPath, deltaPath, {
            files, dirs, meta, onlyDirs, extensions, absRoot, fastNoAddRemove, existingFp, configOpts, outDir,
        });
    }
    catch (err) {
        if (err && typeof err === "object" && ("code" in err || "errcode" in err || err instanceof SyntaxError)) return false;
        throw err;
    }
}

export const isClean = (d) => d.changed.length === 0 && d.added.length === 0 && d.removed.length === 0;
export const driftCount = (d) => d.changed.length + d.added.length + d.removed.length;

function pushDriftOnce(drift, seenDrift, kind, rel) {
    const key = `${kind}:${rel}`;
    if (seenDrift?.has(key)) return false;
    seenDrift?.add(key);
    (kind === "c" ? drift.changed : kind === "a" ? drift.added : drift.removed).push(rel);
    return true;
}

function checkConfigSnapshots(absRoot, fpConfigs, drift, seenDrift, healedSnapshots = null, isArtifact = false) {
    if (!fpConfigs || typeof fpConfigs !== "object") return true;
    let allClean = true;
    for (const [rel, [size, mtimeMs, hash]] of Object.entries(fpConfigs)) {
        const abs = rel === ".git/info/exclude" ? (resolveGitExcludePath(absRoot) ?? join(absRoot, rel)) : join(absRoot, rel);
        try {
            const st = statSync(abs);
            if (!alwaysHash() && st.size === size && st.mtimeMs === mtimeMs) continue;
            if (hashSnapshotFile(abs, rel, st, isArtifact) === hash) {
                if (healedSnapshots) healedSnapshots[rel] = [st.size, st.mtimeMs, hash];
                continue;
            }
            allClean = false;
            if (drift) pushDriftOnce(drift, seenDrift, "c", rel);
        }
        catch {
            allClean = false;
            if (drift) pushDriftOnce(drift, seenDrift, "r", rel);
        }
    }
    return allClean;
}

function verifyStatChangedFileContent(fi, st, drift, seenDrift, healedFiles) {
    let source = null;
    try {
        source = readSourceFile(fi.abs);
    } catch (err) {
        if (err && typeof err === "object" && "code" in err) {
            pushDriftOnce(drift, seenDrift, "r", fi.rel);
            return;
        }
        throw err;
    }
    if (source === null || contentHash(source) !== fi.hash) {
        if (source !== null || fi.hash) pushDriftOnce(drift, seenDrift, "c", fi.rel);
    }
    else if (healedFiles) {
        healedFiles[fi.rel] = [st.size, st.mtimeMs, fi.hash];
    }
}

function checkAllMetaSnapshots(absRoot, fp, drift, seenDrift, heals) {
    const metaClean = {};
    for (const k of META_KEYS) {
        metaClean[k] = fp[k] && typeof fp[k] === "object"
            ? checkConfigSnapshots(absRoot, fp[k], drift, seenDrift, heals?.[k] ?? null, k === "artifacts") : true;
    }
    return metaClean;
}

function checkUntrackedMetaEntries(absRoot, outDir, fp, state, flags) {
    const { seen, seenDrift, drift, metaClean } = state;
    const addMissing = (key, rels) => {
        for (const rel of rels) {
            if (rel && !(rel in fp[key]) && !seen.has(rel) && pushDriftOnce(drift, seenDrift, "a", rel) && metaClean)
                metaClean[key] = false;
        }
    };
    if (flags.configs && fp.configs && typeof fp.configs === "object") {
        const cfgPaths = Array.isArray(flags.walked)
            ? collectResolverConfigPaths(absRoot, flags.walked, [], outDir)
            : findResolverConfigsInDirs(absRoot, collectWalkedDirs(absRoot, outDir), outDir);
        const excludeRaw = resolveGitExcludePath(absRoot);
        const excludeAbs = excludeRaw ? resolve(excludeRaw) : null;
        addMissing("configs", cfgPaths.map((p) => toConfigRelPath(absRoot, p, excludeAbs)?.rel));
    }
    if (flags.docs && fp.docs && typeof fp.docs === "object")
        addMissing("docs", collectMarkdownDocFiles(absRoot).map((d) => d.relPath));
    if (flags.artifacts && fp.artifacts && typeof fp.artifacts === "object")
        addMissing("artifacts", collectArtifactFiles(absRoot, { outDir, walked: flags.walked }).map((a) => a.relPath));
}

const isIndexedSourceName = (fileName, extSet) => (!extSet || extSet.has(extname(fileName).toLowerCase())) && isCodeSourceFile(fileName);

function getOrBuildDeltaProbePlan(fp, absRoot, rootPrefix) {
    if (fp._probePlan?.absRoot === absRoot) return fp._probePlan;
    const dirItems = buildDirItems(fp.dirs, absRoot, rootPrefix);
    const fileItems = Object.entries(fp.files).map(([rel, print]) => ({
        rel, abs: rootPrefix ? `${rootPrefix}${rel}` : join(absRoot, rel),
        size: print[0], mtimeMs: print[1], hash: print[2],
    }));
    const plan = { absRoot, dirItems, fileItems };
    Object.defineProperty(fp, "_probePlan", { value: plan, enumerable: false, configurable: true, writable: true });
    return plan;
}

function detectChangedFingerprintDirs(plan, fp, absRoot) {
    const changedDirs = [];
    let nextDirs = fp.dirs;
    for (const di of plan.dirItems) {
        if (di.relDir === ".git/index") {
            const target = fp.gitIndexPath ?? resolveGitIndexPath(absRoot);
            const mt = target ? statSync(target, STAT_OPTS)?.mtimeMs : undefined;
            if (mt === undefined || mt !== di.expectedMtime) return null;
            continue;
        }
        const st = statSync(di.target, STAT_OPTS);
        if (!st?.isDirectory()) return null;
        if (st.mtimeMs === di.expectedMtime) continue;
        if (nextDirs === fp.dirs) nextDirs = { ...fp.dirs };
        changedDirs.push({ relDir: di.relDir, absDir: di.target, mtimeMs: st.mtimeMs });
        nextDirs[di.relDir] = st.mtimeMs;
        if (changedDirs.length > 16) return null;
    }
    return { changedDirs, nextDirs };
}

function scanSingleChangedDir(cd, fp, absOut, extSet, onlyDirs, isGitignored, includeDirs) {
    let entries;
    try { entries = readdirSync(cd.absDir, { withFileTypes: true }); } catch { return null; }
    let docsDirTouched = cd.relDir === "." || cd.relDir === "docs" || cd.relDir.startsWith("docs/");
    let artifactsTouched = false;
    const filesInDir = new Map();
    for (const item of entries) {
        const relPath = cd.relDir === "." ? item.name : `${cd.relDir}/${item.name}`;
        if (item.isDirectory()) {
            if (relPath in fp.dirs || join(cd.absDir, item.name) === absOut || dirVisitMode(relPath, item.name, includeDirs) === "skip" || isGitignored(relPath, true)) continue;
            return null;
        }
        if (!item.isFile()) continue;
        if (item.name === ".gitignore") return null;
        if (isGitignored(relPath, false)) continue;
        if (isResolverConfigFilename(item.name)) return null;
        if (/\.(?:md|mdx)$/i.test(item.name)) docsDirTouched = true;
        if (!isCodeSourceFile(item.name)) {
            if (!fp.artifacts || !(relPath in fp.artifacts)) artifactsTouched = true;
            continue;
        }
        if (!isIndexedSourceName(item.name, extSet)) continue;
        if (onlyDirs && !onlyDirs.some((d) => pathUnderPrefix(relPath, d))) continue;
        filesInDir.set(relPath, join(cd.absDir, item.name));
    }
    return { filesInDir, docsDirTouched, artifactsTouched };
}

function buildSynthesizedWalkedPaths(fp, absRoot, sourceStats) {
    const seen = new Set();
    const walked = [];
    const pushAbs = (abs) => { if (!seen.has(abs)) { seen.add(abs); walked.push(abs); } };
    for (const s of sourceStats) pushAbs(s.abs);
    for (const key of META_KEYS) {
        if (!fp[key] || typeof fp[key] !== "object") continue;
        for (const rel of Object.keys(fp[key])) {
            if (rel !== ".git/info/exclude" && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\")) pushAbs(join(absRoot, rel));
        }
    }
    return walked;
}

function defineHidden(obj, map) {
    const props = {};
    for (const [k, v] of Object.entries(map)) props[k] = { value: v, enumerable: false, configurable: true, writable: true };
    Object.defineProperties(obj, props);
}

function attachDriftMetaProps(drift, opts) {
    defineHidden(drift, {
        _dirMtimes: opts.nextDirs, _sourceStats: opts.sourceStats,
        _configsUnchanged: opts.metaClean.configs, _docsUnchanged: opts.metaClean.docs,
        _artifactsUnchanged: opts.metaClean.artifacts, _noFileAddRemove: opts.noFileAddRemove,
    });
    if (opts.synthesizeWalked && opts.metaClean.configs && opts.metaClean.docs && opts.metaClean.artifacts && opts.fp.artifacts && typeof opts.fp.artifacts === "object") {
        Object.defineProperty(drift, "_walked", {
            enumerable: false, configurable: true,
            get() {
                const walked = buildSynthesizedWalkedPaths(opts.fp, opts.absRoot, opts.sourceStats);
                Object.defineProperty(drift, "_walked", { value: walked, enumerable: false, configurable: true });
                return walked;
            },
        });
    }
}

function createHealBuckets(canHeal, fp) {
    const heals = { files: canHeal ? {} : null };
    for (const k of META_KEYS) heals[k] = canHeal && fp[k] && typeof fp[k] === "object" ? {} : null;
    return heals;
}

function probeFastWithoutDirChanges(absRoot, fp, fileItems, nextDirs, canHeal, drift) {
    let firstDirtyIdx = fileItems.findIndex((fi) => {
        const st = fi.hash ? statSync(fi.abs, STAT_OPTS) : null;
        return !fi.hash || !st || st.size !== fi.size || st.mtimeMs !== fi.mtimeMs;
    });
    if (firstDirtyIdx === -1) {
        const metaClean = checkAllMetaSnapshots(absRoot, fp, null, null, null);
        if (META_KEYS.every((k) => metaClean[k])) return { clean: true, drift };
        firstDirtyIdx = fileItems.length;
    }
    const heals = createHealBuckets(canHeal, fp);
    const sourceStats = fileItems.slice(0, firstDirtyIdx);
    const seenDrift = new Set();
    for (let i = firstDirtyIdx; i < fileItems.length; i++) {
        const fi = fileItems[i];
        const st = statSync(fi.abs, STAT_OPTS);
        if (!st) { pushDriftOnce(drift, seenDrift, "r", fi.rel); continue; }
        if (fi.hash && st.size === fi.size && st.mtimeMs === fi.mtimeMs) { sourceStats.push(fi); continue; }
        sourceStats.push({ abs: fi.abs, rel: fi.rel, size: st.size, mtimeMs: st.mtimeMs });
        verifyStatChangedFileContent(fi, st, drift, seenDrift, heals.files);
    }
    const metaClean = checkAllMetaSnapshots(absRoot, fp, drift, seenDrift, heals);
    drift.changed.sort();
    attachDriftMetaProps(drift, { fp, absRoot, sourceStats, nextDirs, metaClean, noFileAddRemove: drift.removed.length === 0, synthesizeWalked: true });
    return { drift, dirMtimes: nextDirs, heals };
}

function probeChangedDirFiles(fileItems, changedDirNames, scannedByDir, state) {
    const { seen, seenDrift, drift, sourceStats, heals } = state;
    for (const fi of fileItems) {
        const slash = fi.rel.lastIndexOf("/");
        const parentRel = slash < 0 ? "." : fi.rel.slice(0, slash);
        if (changedDirNames.has(parentRel) && !scannedByDir.get(parentRel)?.has(fi.rel)) {
            pushDriftOnce(drift, seenDrift, "r", fi.rel); continue;
        }
        const st = statSync(fi.abs, STAT_OPTS);
        if (!st) { pushDriftOnce(drift, seenDrift, "r", fi.rel); continue; }
        seen.add(fi.rel);
        sourceStats.push({ abs: fi.abs, rel: fi.rel, size: st.size, mtimeMs: st.mtimeMs });
        if (!fi.hash || st.size !== fi.size || st.mtimeMs !== fi.mtimeMs)
            verifyStatChangedFileContent(fi, st, drift, seenDrift, heals.files);
    }
    for (const filesInDir of scannedByDir.values()) {
        for (const [relPath, absPath] of filesInDir) {
            if (seen.has(relPath)) continue;
            const st = statSync(absPath, STAT_OPTS);
            if (!st) continue;
            seen.add(relPath);
            sourceStats.push({ abs: absPath, rel: relPath, size: st.size, mtimeMs: st.mtimeMs });
            pushDriftOnce(drift, seenDrift, "a", relPath);
        }
    }
}

function tryFastDeltaProbe(absRoot, outDir, fp, canHeal) {
    if (alwaysHash() || !fp.dirs || typeof fp.dirs !== "object" || !fp.files || envTruthy("PLEXER_NO_DELTA_PROBE"))
        return null;
    const onlyDirs = fp.onlyDirs?.length > 0 ? fp.onlyDirs : null;
    const extSet = Array.isArray(fp.extensions) && fp.extensions.length > 0
        ? new Set(fp.extensions.map((e) => { const t = String(e).trim().toLowerCase(); return t.startsWith(".") ? t : `.${t}`; }))
        : null;
    const plan = getOrBuildDeltaProbePlan(fp, absRoot, rootPrefixOf(absRoot));
    const dirCheck = detectChangedFingerprintDirs(plan, fp, absRoot);
    if (!dirCheck) return null;
    const { changedDirs, nextDirs } = dirCheck;
    const drift = { changed: [], added: [], removed: [] };
    if (!changedDirs.length) return probeFastWithoutDirChanges(absRoot, fp, plan.fileItems, nextDirs, canHeal, drift);

    const isGitignored = createExcludeAwareGitignore(absRoot);
    const includeDirs = readWalkConfig(absRoot, outDir).includeDirs;
    const absOut = resolve(outDir);
    const changedDirNames = new Set();
    const scannedByDir = new Map();
    let docsDirTouched = false;
    let artifactsTouched = false;
    for (const cd of changedDirs) {
        changedDirNames.add(cd.relDir);
        const res = scanSingleChangedDir(cd, fp, absOut, extSet, onlyDirs, isGitignored, includeDirs);
        if (!res) return null;
        if (res.docsDirTouched) docsDirTouched = true;
        if (res.artifactsTouched) artifactsTouched = true;
        scannedByDir.set(cd.relDir, res.filesInDir);
    }
    const state = { seen: new Set(), seenDrift: new Set(), drift, sourceStats: [], heals: createHealBuckets(canHeal, fp) };
    probeChangedDirFiles(plan.fileItems, changedDirNames, scannedByDir, state);
    state.metaClean = checkAllMetaSnapshots(absRoot, fp, drift, state.seenDrift, state.heals);
    checkUntrackedMetaEntries(absRoot, outDir, fp, state, { configs: false, docs: docsDirTouched, artifacts: artifactsTouched });
    drift.changed.sort(); drift.added.sort(); drift.removed.sort();
    attachDriftMetaProps(drift, {
        fp, absRoot, sourceStats: state.sourceStats, nextDirs, metaClean: state.metaClean,
        noFileAddRemove: drift.added.length === 0 && drift.removed.length === 0, synthesizeWalked: false,
    });
    return { drift, dirMtimes: nextDirs, heals: state.heals };
}

function runFullFallbackDriftProbe(root, absRoot, outDir, fp, canHeal) {
    const drift = { changed: [], added: [], removed: [] };
    const seen = new Set();
    const seenDrift = new Set();
    const heals = createHealBuckets(canHeal, fp);
    const onlyDirs = fp.onlyDirs?.length > 0 ? new Set(fp.onlyDirs) : undefined;
    const extensions = Array.isArray(fp.extensions) && fp.extensions.length > 0 ? fp.extensions : undefined;
    const walkCfg = readWalkConfig(absRoot, outDir);
    const walked = walkDir(absRoot, walkCfg.includeDirs, {
        followSubmodules: walkCfg.followSubmodules, followNestedRepos: walkCfg.followNestedRepos,
    });
    const dirMtimes = snapshotDirMtimes(absRoot, outDir);
    const sourceStats = listSourceStats(root, outDir, walked, onlyDirs, extensions);
    for (const f of sourceStats) {
        seen.add(f.rel);
        const print = fp.files[f.rel];
        if (!print) { pushDriftOnce(drift, seenDrift, "a", f.rel); continue; }
        const [size, mtimeMs, hash] = print;
        if (!alwaysHash() && hash && size === f.size && mtimeMs === f.mtimeMs) continue;
        try { verifyStatChangedFileContent({ abs: f.abs, rel: f.rel, hash }, f, drift, seenDrift, heals.files); } catch { /* vanished */ }
    }
    for (const rel of Object.keys(fp.files)) {
        if (!seen.has(rel)) pushDriftOnce(drift, seenDrift, "r", rel);
    }
    checkAllMetaSnapshots(absRoot, fp, drift, seenDrift, heals);
    checkUntrackedMetaEntries(absRoot, outDir, fp, { seen, seenDrift, drift }, { configs: true, docs: true, artifacts: true, walked });
    drift.changed.sort(); drift.added.sort(); drift.removed.sort();
    defineHidden(drift, { _walked: walked, _walkedFull: true, _dirMtimes: dirMtimes, _sourceStats: sourceStats });
    return { drift, dirMtimes, heals };
}

function tryBestEffortHealCleanFingerprint(opts) {
    const { outDir, fpPath, fpStatBefore, deltaStatBefore, fp, dirMtimes, heals } = opts;
    const lockCache = join(outDir, CACHE_DIR);
    try {
        const lockToken = randomUUID();
        if (!acquireLockIn(lockCache, lockToken)) return;
        try {
            const fpStatNow = statOf(fpPath);
            if (!fpStatBefore || !fpStatNow || !sameStatTuple(fpStatBefore, fpStatNow)) return;
            const deltaPath = fpFilePath(outDir, "delta.jsonl");
            const deltaStatNow = statOf(deltaPath);
            if (!sameStatTuple(deltaStatBefore, deltaStatNow)) return;
            const mergeMap = (base, patch) => (patch && Object.keys(patch).length > 0 ? { ...base, ...patch } : base);
            const healedFp = { ...fp, dirs: dirMtimes, files: mergeMap(fp.files, heals.files) };
            for (const k of META_KEYS) {
                const next = mergeMap(fp[k], heals[k]);
                if (next) healedFp[k] = next;
            }
            if (deltaStatNow) tryUnlinkSync(deltaPath);
            writeJsonAtomic(fpPath, healedFp, true);
            fingerprintCache.delete(fpPath);
        }
        finally { releaseLockIn(lockCache, process.pid, lockToken); }
    }
    catch { /* best-effort heal when cache dir is read-only */ }
}

// Fingerprints are versioned separately, but all versions share one graph.
export function hasIncompatibleExtractor(outDir) {
    try {
        const store = openSqliteStore(outDir, { create: false, readOnly: true });
        const previous = store && getSqliteMeta(store, "extractor_stamp");
        return previous != null && previous !== (extractorStamp() ?? "");
    } catch (err) {
        if (err && /no such table/i.test(String(err.message ?? err))) return false;
        throw err;
    }
}

export function probeDrift(root, outDir) {
    const fp = readFingerprint(outDir);
    if (!fp || hasIncompatibleExtractor(outDir)) return null;
    const absRoot = resolve(root);
    const fpPath = fpFilePath(outDir);
    const fpStatBefore = statOf(fpPath);
    const deltaStatBefore = statOf(fpFilePath(outDir, "delta.jsonl"));
    const canHeal = !alwaysHash() && !envTruthy("PLEXER_NO_REFRESH");
    const deltaAttempt = tryFastDeltaProbe(absRoot, outDir, fp, canHeal);
    if (deltaAttempt?.clean) return deltaAttempt.drift;
    const res = deltaAttempt ?? runFullFallbackDriftProbe(root, absRoot, outDir, fp, canHeal);
    if (canHeal && isClean(res.drift)) {
        tryBestEffortHealCleanFingerprint({
            outDir, fpPath, fpStatBefore, deltaStatBefore, fp, dirMtimes: res.dirMtimes, heals: res.heals,
        });
    }
    return res.drift;
}
