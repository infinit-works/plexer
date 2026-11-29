/**
 * The cheap "has the working tree moved?" probe that gates the pre-query rebuild.
 *
 * Every plexer retrieval call runs this, so it has to be ~free on the common
 * unchanged path: a walk + one `stat` per source file, no reads, no parsing.
 * Measured at ~3ms for 280 files. Only files whose `(size, mtimeMs)` disagree
 * with the last build's record get read and hashed, which is what keeps a `touch`
 * or a `git checkout` of identical bytes from triggering a pointless rebuild.
 *
 * Git supplies the visible file set (`tracked + untracked - ignored`) when
 * available, but drift is still measured against bytes in the working tree:
 * an uncommitted, staged, or committed edit to an indexed file looks the same.
 *
 * `<outDir>/.cache/fingerprint.json` is a projection of the extraction cache
 * (`extract-cache.js`) minus the parse results, written by the same build. Keeping
 * it separate means the probe reads ~10KB instead of the multi-MB parse cache. The
 * two can only ever disagree by one sidecar going missing, and both directions
 * degrade safely: no fingerprint → "unknown, rebuild"; no parse cache → the
 * rebuild is just cold.
 */
import { appendFileSync, existsSync, lstatSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { collectMarkdownDocFiles } from "../ask/index-file.js";
import { registerGraphCacheClearer, statOf } from "../context/graph-store.js";
import { CACHE_DIR, envTruthy } from "../context/node-file.js";
import { SQLITE_SCHEMA_VERSION, getSqliteMeta, openSqliteStore, prepareStmt } from "../storage/sqlite-store.js";
import { dirVisitMode, shouldSkipDir, walkDir } from "../util/fs.js";
import { discoverManifestMounts, globToRegexBody } from "./manifest-mounts.js";
import { contentHash } from "../util/id.js";
import { parseJsonc } from "../util/jsonc.js";
import { pathUnderPrefix, relPosix, toPosixPath } from "../util/paths.js";
import { readSourceFile } from "../util/source.js";
import { acquireLockIn, buildConfigPath, readJson, readWalkConfig, releaseLockIn, resolveGitExcludePath, writeJsonAtomic } from "../util/state.js";
import { extractorStamp, pruneSidecars } from "./extractor-stamp.js";
import { containerLangOf, genericLangOf, languageOf } from "./languages.js";
import { listSourceStats } from "./source-files.js";
export const FINGERPRINT_PREFIX = "fingerprint";
const FINGERPRINT_VERSION = 1;
const fingerprintCache = new Map();
registerGraphCacheClearer((_outDir, opts) => {
    if (!opts?.keepFingerprint)
        fingerprintCache.clear();
});
/** The identity this plexer's prints are filed under. Unlike the extract memo, a
 * missing extractor identity is *not* disqualifying here: freshness is a claim about
 * source bytes, and a build with no memo is merely cold, never wrong. So stamp what
 * we can and fall back to a shared bucket. */
function stamp() {
    return extractorStamp() ?? "nostamp";
}
/** `<outDir>/.cache/fingerprint.<stamp>.json` — keyed by extractor identity for the
 * same reason the memo is (see {@link extractCachePath}): two plexer instances on one repo,
 * typically an `npx` MCP server and a locally installed hook binary, must not keep
 * invalidating each other's prints and forcing a cold rebuild on every call. */
function fingerprintPath(outDir) {
    return join(outDir, CACHE_DIR, `${FINGERPRINT_PREFIX}.${stamp()}.json`);
}
function fingerprintDeltaPath(outDir) {
    return join(outDir, CACHE_DIR, `${FINGERPRINT_PREFIX}.${stamp()}.delta.jsonl`);
}
function sameStatTuple(a, b) {
    if (!a && !b)
        return true;
    if (!a || !b)
        return false;
    return a.dev === b.dev && a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.size === b.size;
}
function sameSnapshotMap(a, b) {
    const keysA = a && typeof a === "object" ? Object.keys(a) : [];
    const keysB = b && typeof b === "object" ? Object.keys(b) : [];
    if (keysA.length !== keysB.length)
        return false;
    for (let i = 0; i < keysA.length; i++) {
        const k = keysA[i];
        const va = a[k];
        const vb = b[k];
        if (!va || !vb || va[0] !== vb[0] || va[1] !== vb[1] || va[2] !== vb[2])
            return false;
    }
    return true;
}
function applyFingerprintDeltaLines(record, deltaPath) {
    if (!existsSync(deltaPath))
        return 0;
    try {
        const raw = readFileSync(deltaPath, "utf8");
        if (!raw)
            return 0;
        let count = 0;
        const baseId = record.baseTs ?? 0;
        for (const line of raw.split("\n")) {
            if (!line)
                continue;
            const p = JSON.parse(line);
            if (!p || p.t !== baseId)
                continue;
            if (p.f)
                Object.assign(record.files, p.f);
            if (p.d)
                record.dirs = p.d;
            if (p.h !== undefined)
                record.configHash = p.h;
            if (p.c)
                record.configs = p.c;
            if (p.k)
                record.docs = p.k;
            count++;
        }
        return count;
    }
    catch {
        return 0;
    }
}
export function readFingerprint(outDir) {
    const fpPath = fingerprintPath(outDir);
    const deltaPath = fingerprintDeltaPath(outDir);
    const fpSt = statOf(fpPath);
    if (!fpSt) {
        fingerprintCache.delete(fpPath);
        return null;
    }
    const deltaSt = statOf(deltaPath);
    const cached = fingerprintCache.get(fpPath);
    let f;
    if (cached && sameStatTuple(cached.fpSt, fpSt) && sameStatTuple(cached.deltaSt, deltaSt)) {
        fingerprintCache.delete(fpPath);
        fingerprintCache.set(fpPath, cached);
        f = cached.value;
    }
    else {
        const parsed = readJson(fpPath);
        if (!parsed || parsed.version !== FINGERPRINT_VERSION || typeof parsed.files !== "object" || !parsed.files)
            return null;
        const applied = applyFingerprintDeltaLines(parsed, deltaPath);
        Object.defineProperty(parsed, "_deltaCount", { value: applied, enumerable: false, configurable: true, writable: true });
        if (fingerprintCache.size >= 16 && !fingerprintCache.has(fpPath)) {
            const oldest = fingerprintCache.keys().next().value;
            if (oldest !== undefined)
                fingerprintCache.delete(oldest);
        }
        fingerprintCache.delete(fpPath);
        fingerprintCache.set(fpPath, { fpSt, deltaSt, value: parsed });
        f = parsed;
    }
    if (!f || f.version !== FINGERPRINT_VERSION || typeof f.files !== "object" || !f.files)
        return null;
    if (f.extractor !== stamp())
        return null; // different extractor — re-extract, don't trust these prints
    return f;
}
const ROOT_DOT_RESOLVER_CONFIGS = [
    ".luaurc",
    ".jsconfig",
    ".gitignore",
    "tsconfig.json",
    "tsconfig.base.json",
    "tsconfig.app.json",
    "jsconfig.json",
    "package.json",
    "pnpm-workspace.yaml",
    "go.mod",
    "go.work",
    "pyproject.toml",
    "setup.py",
    "Cargo.toml",
    "composer.json",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "Package.swift",
    "pubspec.yaml",
    "foundry.toml",
    "remappings.txt",
    "build.zig",
    "wally.toml",
    "pesde.toml",
    "default.project.json",
];

const SCOPE_MARKER_FILENAMES = new Set([
    "package.json",
    "pnpm-workspace.yaml",
    "go.mod",
    "go.work",
    "pyproject.toml",
    "setup.py",
    "Cargo.toml",
    "composer.json",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "Package.swift",
    "pubspec.yaml",
    "foundry.toml",
    "remappings.txt",
    "build.zig",
]);

export function isResolverConfigFilename(b) {
    return (
        b === ".luaurc" ||
        b === ".jsconfig" ||
        b === ".gitignore" ||
        b.endsWith(".project.json") ||
        /^(?:ts|js)config(?:\..+)?\.json$/i.test(b) ||
        SCOPE_MARKER_FILENAMES.has(b) ||
        b === "wally.toml" ||
        b === "pesde.toml"
    );
}

export function resolveExtendedTsConfigTarget(configFile, extRaw) {
    if (typeof extRaw !== "string" || (!extRaw.startsWith(".") && !extRaw.startsWith("/")))
        return null;
    const candidate = resolve(dirname(configFile), extRaw);
    try {
        if (existsSync(candidate) && statSync(candidate).isFile())
            return candidate;
    }
    catch {
        /* ignore */
    }
    if (existsSync(`${candidate}.json`))
        return `${candidate}.json`;
    const nested = join(candidate, "tsconfig.json");
    return existsSync(nested) ? nested : null;
}

function collectTsConfigExtendsTargets(absSet) {
    const queue = [...absSet].filter((p) => {
        const b = basename(p);
        return b === ".jsconfig" || /^(?:ts|js)config(?:\..+)?\.json$/i.test(b);
    });
    const visited = new Set();
    while (queue.length > 0) {
        const cfgPath = queue.pop();
        const abs = resolve(cfgPath);
        if (visited.has(abs))
            continue;
        visited.add(abs);
        let parsed;
        try {
            parsed = parseJsonc(readFileSync(abs, "utf8"));
        }
        catch {
            continue;
        }
        if (!parsed || typeof parsed !== "object")
            continue;
        const exts = typeof parsed.extends === "string"
            ? [parsed.extends]
            : Array.isArray(parsed.extends)
                ? parsed.extends.filter((x) => typeof x === "string")
                : [];
        for (const extRaw of exts) {
            const target = resolveExtendedTsConfigTarget(abs, extRaw);
            if (!target)
                continue;
            const absTarget = resolve(target);
            if (!absSet.has(absTarget)) {
                absSet.add(absTarget);
                queue.push(absTarget);
            }
        }
    }
}

function collectAncestorLuauConfigs(filePath, absRoot, checkedLuauDirs, absSet) {
    let dir = dirname(resolve(filePath));
    while (dir && dir.length >= absRoot.length && !checkedLuauDirs.has(dir)) {
        checkedLuauDirs.add(dir);
        const luaurc = join(dir, ".luaurc");
        if (existsSync(luaurc)) absSet.add(resolve(luaurc));
        if (dir === absRoot) break;
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
}

/** Collect absolute paths to all resolver configs (including root/scope dotfiles & manifests). */
export function collectResolverConfigPaths(root, walkedFiles = [], scopes = [], outDir = null) {
    const absRoot = resolve(root);
    const absSet = new Set();
    const addIfExists = (p) => { if (p && existsSync(p)) absSet.add(resolve(p)); };
    for (const name of ROOT_DOT_RESOLVER_CONFIGS) addIfExists(join(absRoot, name));
    addIfExists(resolveGitExcludePath(absRoot));
    addIfExists(join(absRoot, "plexer", CACHE_DIR, "config.json"));
    if (outDir) addIfExists(buildConfigPath(absRoot, outDir));
    for (const s of scopes) {
        if (!s?.prefix) continue;
        addIfExists(join(absRoot, s.prefix, ".luaurc"));
        addIfExists(join(absRoot, s.prefix, ".jsconfig"));
    }
    const manifestMounts = discoverManifestMounts(absRoot);
    for (const mf of manifestMounts.manifestFiles) addIfExists(mf);
    const checkedLuauDirs = new Set();
    for (const f of walkedFiles) {
        if (isResolverConfigFilename(basename(f))) absSet.add(resolve(f));
        if (f.endsWith(".luau") || (manifestMounts.hasRojoProject && f.endsWith(".lua"))) {
            collectAncestorLuauConfigs(f, absRoot, checkedLuauDirs, absSet);
        }
    }
    collectTsConfigExtendsTargets(absSet);
    return [...absSet].sort();
}

/**
 * Resolve `<gitdir>/index` for both normal checkouts (`.git/` directory) and
 * linked worktrees (`.git` file with `gitdir: ...`), without spawning `git`.
 */
export function resolveGitIndexPath(absRoot) {
    const dotGit = join(absRoot, ".git");
    try {
        const st = lstatSync(dotGit);
        if (st.isDirectory()) {
            const idx = join(dotGit, "index");
            return existsSync(idx) ? idx : null;
        }
        if (st.isFile()) {
            const line = readFileSync(dotGit, "utf8").split(/\r?\n/).find((l) => l.startsWith("gitdir:"));
            if (!line)
                return null;
            const target = line.slice("gitdir:".length).trim();
            if (!target)
                return null;
            const gitdir = isAbsolute(target) ? target : resolve(absRoot, target);
            const idx = join(gitdir, "index");
            return existsSync(idx) ? idx : null;
        }
    }
    catch {
        /* absent or unreadable .git */
    }
    return null;
}

function parseGitignoreText(text, baseRel) {
    const rules = [];
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.replace(/(?<!\\)[ \t]+$/, "");
        if (!line)
            continue;
        if (line.startsWith("#"))
            continue;
        let body = line;
        let negated = false;
        if (body.startsWith("!")) {
            negated = true;
            body = body.slice(1);
        }
        else if (body.startsWith("\\#") || body.startsWith("\\!")) {
            body = body.slice(1);
        }
        body = body.replace(/^\\ /, " ").trim();
        if (!body)
            continue;
        if (body.endsWith("/")) {
            body = body.slice(0, -1);
            if (!body)
                continue;
        }
        const anchored = body.startsWith("/");
        if (anchored)
            body = body.slice(1);
        const hasSlash = anchored || body.includes("/");
        if (!body)
            continue;
        try {
            const re = new RegExp(`^${globToRegexBody(body)}$`);
            rules.push({ baseRel, negated, hasSlash, re });
        }
        catch {
            /* skip invalid glob line */
        }
    }
    return rules;
}

function readGitignoreRulesForDir(absDir, baseRel) {
    try {
        const p = join(absDir, ".gitignore");
        if (!existsSync(p))
            return [];
        return parseGitignoreText(readFileSync(p, "utf8"), baseRel);
    }
    catch {
        return [];
    }
}

function isDirIgnoredByRules(relPosixPath, name, rules) {
    let ignored = false;
    for (const r of rules) {
        let localRel = relPosixPath;
        if (r.baseRel) {
            const prefix = `${r.baseRel}/`;
            if (!relPosixPath.startsWith(prefix))
                continue;
            localRel = relPosixPath.slice(prefix.length);
        }
        const matched = r.hasSlash ? r.re.test(localRel) : r.re.test(name);
        if (matched)
            ignored = !r.negated;
    }
    return ignored;
}

export function collectWalkedDirs(rootDir, outDir) {
    const absRoot = resolve(rootDir);
    const absOut = outDir ? resolve(outDir) : null;
    const includeDirs = readWalkConfig(absRoot, outDir).includeDirs;
    const dirSet = new Set(["."]);

    const rootRules = [];
    const excludePath = resolveGitExcludePath(absRoot);
    if (excludePath) {
        try {
            rootRules.push(...parseGitignoreText(readFileSync(excludePath, "utf8"), ""));
        }
        catch {
            /* ignore unreadable exclude */
        }
    }

    const walk = (absDir, relDir, inheritedRules, parentMode = "include") => {
        const localRules = readGitignoreRulesForDir(absDir, relDir);
        const rules = localRules.length > 0 ? [...inheritedRules, ...localRules] : inheritedRules;
        let items;
        try {
            items = readdirSync(absDir, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const item of items) {
            if (!item.isDirectory())
                continue;
            const full = join(absDir, item.name);
            if (absOut && full === absOut)
                continue;
            const rel = relPosix(absRoot, full);
            if (!rel || rel === "." || rel.startsWith(".."))
                continue;
            const relPosixStr = toPosixPath(rel);
            const mode = dirVisitMode(relPosixStr, item.name, includeDirs, parentMode);
            if (mode === "skip")
                continue;
            if (rules.length > 0 && isDirIgnoredByRules(relPosixStr, item.name, rules))
                continue;
            dirSet.add(rel);
            walk(full, relPosixStr, rules, mode);
        }
    };
    walk(absRoot, "", rootRules, "include");
    return dirSet;
}
export function snapshotDirMtimes(rootDir, outDir) {
    const absRoot = resolve(rootDir);
    const dirs = {};
    for (const relDir of collectWalkedDirs(absRoot, outDir)) {
        try {
            dirs[relDir] = statSync(relDir === "." ? absRoot : join(absRoot, relDir)).mtimeMs;
        }
        catch {
            /* ignore unreadable dir */
        }
    }
    const gitIdx = resolveGitIndexPath(absRoot);
    if (gitIdx) {
        try {
            dirs[".git/index"] = statSync(gitIdx).mtimeMs;
        }
        catch {
            /* ignore */
        }
    }
    return dirs;
}

function collectResolverConfigSnapshots(absRoot, configPaths, preReadMap = null) {
    const configs = {};
    const excludeRaw = resolveGitExcludePath(absRoot);
    const excludeAbs = excludeRaw ? resolve(excludeRaw) : null;
    for (const absPath of configPaths) {
        const resolvedAbs = resolve(absPath);
        const rel = excludeAbs && resolvedAbs === excludeAbs ? ".git/info/exclude" : relPosix(absRoot, resolvedAbs);
        if (!rel || (rel !== ".git/info/exclude" && rel.startsWith("..")))
            continue;
        try {
            const st = statSync(resolvedAbs);
            if (!st.isFile())
                continue;
            const raw = preReadMap?.get(resolvedAbs) ?? readFileSync(resolvedAbs, "utf8");
            configs[rel] = [st.size, st.mtimeMs, contentHash(raw)];
        }
        catch {
            /* ignore absent/unreadable config */
        }
    }
    return configs;
}

function findResolverConfigsInDirs(absRoot, walkedDirs, outDir = null) {
    const absPaths = new Set(collectResolverConfigPaths(absRoot, [], [], outDir));
    for (const relDir of walkedDirs) {
        if (relDir === ".git/index")
            continue;
        const absDir = relDir === "." ? absRoot : join(absRoot, relDir);
        let items;
        try {
            items = readdirSync(absDir, { withFileTypes: true });
        }
        catch {
            continue;
        }
        for (const item of items) {
            if (!item.isFile())
                continue;
            if (isResolverConfigFilename(item.name)) {
                absPaths.add(resolve(absDir, item.name));
            }
        }
    }
    collectTsConfigExtendsTargets(absPaths);
    return [...absPaths].sort();
}

function loadEntriesFromSqlite(outDir) {
    const store = openSqliteStore(outDir, { create: false, readOnly: true });
    if (!store)
        return {};
    const out = {};
    try {
        if (getSqliteMeta(store, "schema_version") !== String(SQLITE_SCHEMA_VERSION))
            return {};
        const rows = prepareStmt(store, "SELECT path, size, mtime_ms, content_hash FROM files").all();
        for (const r of rows) {
            out[r.path] = {
                size: Number(r.size),
                mtimeMs: Number(r.mtime_ms),
                hash: String(r.content_hash),
            };
        }
    }
    catch {
        return {};
    }
    return out;
}

/** Project the extraction cache's entries into the probe sidecar. Best-effort:
 * the graph is already on disk when this runs, so a failed write costs the next
 * probe its fast path and nothing more. */
function recordDirMtimesIntoMap(dirs, dirSet, absRoot, skipExisting) {
    for (const relDir of dirSet) {
        if (skipExisting && relDir in dirs) continue;
        const mt = statSync(relDir === "." ? absRoot : join(absRoot, relDir), { throwIfNoEntry: false })?.mtimeMs;
        if (mt !== undefined) dirs[relDir] = mt;
    }
}

function collectFingerprintDirMtimes(dirSet, rootDir, outDir, preWalkDirMtimes) {
    if (!preWalkDirMtimes && !rootDir) return {};
    if (preWalkDirMtimes && typeof preWalkDirMtimes === "object") {
        const dirs = { ...preWalkDirMtimes };
        if (rootDir) recordDirMtimesIntoMap(dirs, dirSet, resolve(rootDir), true);
        return dirs;
    }
    const dirs = {};
    const absRoot = resolve(rootDir);
    for (const relDir of collectWalkedDirs(absRoot, outDir)) dirSet.add(relDir);
    recordDirMtimesIntoMap(dirs, dirSet, absRoot, false);
    const gitIdx = resolveGitIndexPath(absRoot);
    if (gitIdx) {
        const mt = statSync(gitIdx, { throwIfNoEntry: false })?.mtimeMs;
        if (mt !== undefined) dirs[".git/index"] = mt;
    }
    return dirs;
}

function applyIncrementalFpPlanPatch(record, existingPlan, absRoot, nextDirs, dirsSameRef, changedEntries, mtimeUpdates, deletedPaths, rootPrefix) {
    if (!existingPlan || existingPlan.absRoot !== absRoot || (deletedPaths && deletedPaths.length > 0))
        return null;
    let relToIdx = existingPlan.relToIdx;
    if (!relToIdx) {
        relToIdx = new Map();
        const items = existingPlan.fileItems;
        for (let i = 0; i < items.length; i++)
            relToIdx.set(items[i].rel, i);
        existingPlan.relToIdx = relToIdx;
    }
    const updateOne = (rel, size, mtimeMs, hash) => {
        const idx = relToIdx.get(rel);
        if (idx === undefined)
            return false;
        const abs = existingPlan.fileItems[idx].abs;
        existingPlan.fileItems[idx] = { rel, abs, size, mtimeMs, hash };
        return true;
    };
    for (const u of mtimeUpdates ?? []) {
        if (u?.rel && !updateOne(u.rel, u.size ?? 0, u.mtimeMs ?? 0, u.hash ?? ""))
            return null;
    }
    for (const [rel, entry] of Object.entries(changedEntries ?? {})) {
        if (entry && !updateOne(rel, entry.size ?? 0, entry.mtimeMs ?? 0, entry.hash ?? ""))
            return null;
    }
    if (nextDirs && !dirsSameRef) {
        const dirItems = [];
        for (const [relDir, expectedMtime] of Object.entries(nextDirs)) {
            const target = relDir === "."
                ? absRoot
                : relDir === ".git/index"
                    ? null
                    : (rootPrefix ? `${rootPrefix}${relDir}` : join(absRoot, relDir));
            dirItems.push({ relDir, target, expectedMtime });
        }
        existingPlan.dirItems = dirItems;
    }
    Object.defineProperty(record, "_probePlan", { value: existingPlan, enumerable: false, configurable: true, writable: true });
    return existingPlan;
}

function addParentDirsToSet(relPath, dirSet) {
    let d = dirname(relPath);
    while (d && d !== "." && !dirSet.has(d)) {
        dirSet.add(d);
        d = dirname(d);
    }
}

function buildFingerprintFilesAndDirs(outDir, entries, rootDir, preWalkDirMtimes, configOpts, existingFp, fastNoAddRemove) {
    let files;
    let dirSet = null;
    if (existingFp && !entries) {
        files = fastNoAddRemove && Array.isArray(configOpts?.deletedPaths) && configOpts.deletedPaths.length === 0
            ? existingFp.files
            : { ...existingFp.files };
        for (const del of configOpts?.deletedPaths ?? []) delete files[del];
        for (const u of configOpts?.mtimeUpdates ?? []) if (u?.rel) files[u.rel] = [u.size ?? 0, u.mtimeMs ?? 0, u.hash ?? ""];
        for (const [rel, entry] of Object.entries(configOpts?.changedEntries ?? {})) {
            if (entry) files[rel] = [entry.size ?? 0, entry.mtimeMs ?? 0, entry.hash ?? ""];
        }
        if (!fastNoAddRemove) {
            dirSet = new Set(["."]);
            for (const rel of Object.keys(files)) addParentDirsToSet(rel, dirSet);
        }
    } else {
        const sourceEntries = entries && typeof entries === "object" ? entries : loadEntriesFromSqlite(outDir);
        files = {};
        dirSet = fastNoAddRemove ? null : new Set(["."]);
        for (const [rel, e] of Object.entries(sourceEntries)) {
            files[rel] = Array.isArray(e) ? e : [e.size, e.mtimeMs, e.hash];
            if (dirSet) addParentDirsToSet(rel, dirSet);
        }
    }
    const dirs = fastNoAddRemove ? preWalkDirMtimes : collectFingerprintDirMtimes(dirSet, rootDir, outDir, preWalkDirMtimes);
    return { files, dirs, dirSet };
}

function resolveFingerprintMetaSnapshots(absRoot, dirs, dirSet, outDir, existingFp, fastNoAddRemove, configOpts) {
    if (!absRoot) return { configs: {}, docs: undefined, gitIndexPath: null };
    const gitIndexPath = fastNoAddRemove && existingFp && "gitIndexPath" in existingFp
        ? (existingFp.gitIndexPath ?? null)
        : resolveGitIndexPath(absRoot);
    let configs;
    if (configOpts?.configSnapshots && typeof configOpts.configSnapshots === "object") {
        configs = configOpts.configSnapshots;
    } else {
        const cfgPaths = Array.isArray(configOpts?.configFiles)
            ? configOpts.configFiles
            : findResolverConfigsInDirs(absRoot, Object.keys(dirs).length ? Object.keys(dirs) : (dirSet ?? ["."]), outDir);
        configs = collectResolverConfigSnapshots(absRoot, cfgPaths, configOpts?.configContents);
    }
    const docs = configOpts?.docSnapshots && typeof configOpts.docSnapshots === "object"
        ? configOpts.docSnapshots
        : collectResolverConfigSnapshots(absRoot, collectMarkdownDocFiles(absRoot).map((d) => d.absPath));
    return { configs, docs, gitIndexPath };
}

function appendFingerprintDeltaRecord(fpPath, deltaPath, existingFp, dirs, absRoot, configOpts) {
    const deltaFiles = {};
    for (const u of configOpts?.mtimeUpdates ?? []) if (u?.rel) deltaFiles[u.rel] = [u.size ?? 0, u.mtimeMs ?? 0, u.hash ?? ""];
    for (const [rel, entry] of Object.entries(configOpts?.changedEntries ?? {})) {
        if (entry) deltaFiles[rel] = [entry.size ?? 0, entry.mtimeMs ?? 0, entry.hash ?? ""];
    }
    const patch = { t: existingFp.baseTs, f: deltaFiles };
    if (Object.keys(dirs).length > 0 && dirs !== existingFp.dirs) { existingFp.dirs = dirs; patch.d = dirs; }
    if (configOpts?.configHash && configOpts.configHash !== existingFp.configHash) {
        existingFp.configHash = configOpts.configHash;
        patch.h = configOpts.configHash;
    }
    if (existingFp._probePlan && absRoot) {
        const rootPrefix = FAST_POSIX_SEP ? (absRoot.endsWith(FAST_POSIX_SEP) ? absRoot : `${absRoot}${FAST_POSIX_SEP}`) : null;
        applyIncrementalFpPlanPatch(existingFp, existingFp._probePlan, absRoot, existingFp.dirs ?? null, !patch.d, configOpts?.changedEntries, configOpts?.mtimeUpdates, configOpts?.deletedPaths, rootPrefix);
    }
    appendFileSync(deltaPath, `${JSON.stringify(patch)}\n`, "utf8");
    existingFp._deltaCount = (existingFp._deltaCount ?? 0) + 1;
    const fpSt = statOf(fpPath);
    const deltaSt = statOf(deltaPath);
    if (fpSt) {
        fingerprintCache.delete(fpPath);
        fingerprintCache.set(fpPath, { fpSt, deltaSt, value: existingFp });
    }
    return true;
}

export function writeFingerprint(outDir, entries, onlyDirs, rootDir, extensions, preWalkDirMtimes, configOpts) {
    const existingFp = configOpts?.existingFp && configOpts.existingFp.files ? configOpts.existingFp : null;
    const fastNoAddRemove = Boolean(configOpts?.noFileAddRemove && preWalkDirMtimes && typeof preWalkDirMtimes === "object");
    const { files, dirs, dirSet } = buildFingerprintFilesAndDirs(outDir, entries, rootDir, preWalkDirMtimes, configOpts, existingFp, fastNoAddRemove);
    const absRoot = rootDir ? resolve(rootDir) : null;
    const { configs, docs, gitIndexPath } = resolveFingerprintMetaSnapshots(absRoot, dirs, dirSet, outDir, existingFp, fastNoAddRemove, configOpts);
    try {
        const fpPath = fingerprintPath(outDir);
        const deltaPath = fingerprintDeltaPath(outDir);
        const changedKeysCount = (configOpts?.mtimeUpdates?.length ?? 0) + (configOpts?.changedEntries ? Object.keys(configOpts.changedEntries).length : 0);
        const canAppendDelta = Boolean(
            fastNoAddRemove && existingFp && !entries &&
            (!configOpts?.deletedPaths || configOpts.deletedPaths.length === 0) &&
            changedKeysCount <= 32 && (existingFp._deltaCount ?? 0) < 64 && existingFp.baseTs &&
            sameSnapshotMap(configs, existingFp.configs) && sameSnapshotMap(docs, existingFp.docs) && existsSync(fpPath)
        );
        if (canAppendDelta) return appendFingerprintDeltaRecord(fpPath, deltaPath, existingFp, dirs, absRoot, configOpts);

        try { unlinkSync(deltaPath); } catch { /* ignore */ }
        const baseTs = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
        const record = { version: FINGERPRINT_VERSION, extractor: stamp(), baseTs, files };
        if (Object.keys(dirs).length > 0) record.dirs = dirs;
        if (gitIndexPath) record.gitIndexPath = gitIndexPath;
        if (onlyDirs?.length > 0) record.onlyDirs = onlyDirs;
        if (extensions?.length > 0) record.extensions = extensions;
        if (Object.keys(configs).length > 0) record.configs = configs;
        if (docs !== undefined) record.docs = docs;
        if (configOpts?.configHash) record.configHash = configOpts.configHash;
        Object.defineProperty(record, "_deltaCount", { value: 0, enumerable: false, configurable: true, writable: true });
        writeJsonAtomic(fpPath, record, true);
        if (absRoot) {
            const rootPrefix = FAST_POSIX_SEP ? (absRoot.endsWith(FAST_POSIX_SEP) ? absRoot : `${absRoot}${FAST_POSIX_SEP}`) : null;
            if (fastNoAddRemove && existingFp?._probePlan) {
                applyIncrementalFpPlanPatch(record, existingFp._probePlan, absRoot, record.dirs ?? null, record.dirs === existingFp.dirs, configOpts?.changedEntries, configOpts?.mtimeUpdates, configOpts?.deletedPaths, rootPrefix);
            } else if (record.dirs) {
                getOrBuildDeltaProbePlan(record, absRoot, rootPrefix);
            }
        }
        const st = statOf(fpPath);
        if (st) {
            fingerprintCache.delete(fpPath);
            fingerprintCache.set(fpPath, { fpSt: st, deltaSt: null, value: record });
        }
        if (!configOpts?.skipPrune) pruneSidecars(join(outDir, CACHE_DIR), FINGERPRINT_PREFIX);
        return true;
    } catch {
        return false;
    }
}
/** `PLEXER_REFRESH=hash` — never trust a stat, confirm every file by its bytes. */
function alwaysHash() {
    return process.env.PLEXER_REFRESH === "hash";
}
/**
 * May a recorded `(size, mtimeMs, hash)` be trusted for the file `f` as it is on
 * disk now, without reading it?
 *
 * **The probe's rule only.** `buildGraph` deliberately does not use this: it reads
 * and hashes every file, every time. A stat may decide whether a query bothers
 * rebuilding; it may not decide what the rebuild itself looks at — otherwise
 * `plexer check` (which always re-hashes) can report drift that the `plexer build` it
 * recommends then refuses to repair. `PLEXER_REFRESH=hash` is the escape hatch for
 * the probe's blind spot: a same-length edit inside one mtime tick.
 *
 * An empty `hash` means the last build never got the bytes — always re-read.
 * A *parse* failure keeps its real hash, so it stays on the fast path: re-reading
 * bytes that failed to parse yesterday just fails to parse again.
 */
function statUnchanged(rec, f) {
    if (alwaysHash())
        return false;
    if (!rec.hash)
        return false;
    return rec.size === f.size && rec.mtimeMs === f.mtimeMs;
}
export function isClean(d) {
    return d.changed.length === 0 && d.added.length === 0 && d.removed.length === 0;
}
export function driftCount(d) {
    return d.changed.length + d.added.length + d.removed.length;
}
/**
 * Diff the working tree against the last build's fingerprint. Returns null when
 * there is no fingerprint to compare against (never built, or built by a version
 * that didn't write one) — callers should treat that as "unknown", not "clean".
 *
 * `PLEXER_REFRESH=hash` skips the stat fast path and hashes every file, for the
 * rare tooling that rewrites content while preserving size and mtime.
 */
function checkConfigSnapshots(absRoot, fpConfigs, drift, seenDrift, healedSnapshots = null) {
    if (!fpConfigs || typeof fpConfigs !== "object")
        return true;
    let allClean = true;
    for (const [rel, print] of Object.entries(fpConfigs)) {
        const [size, mtimeMs, hash] = print;
        const abs = rel === ".git/info/exclude" ? (resolveGitExcludePath(absRoot) ?? join(absRoot, rel)) : join(absRoot, rel);
        try {
            const st = statSync(abs);
            if (!alwaysHash() && st.size === size && st.mtimeMs === mtimeMs)
                continue;
            const now = contentHash(readFileSync(abs, "utf8"));
            if (now === hash) {
                if (healedSnapshots)
                    healedSnapshots[rel] = [st.size, st.mtimeMs, hash];
                continue;
            }
            allClean = false;
            if (drift && !seenDrift.has(`c:${rel}`)) {
                seenDrift.add(`c:${rel}`);
                drift.changed.push(rel);
            }
        }
        catch {
            allClean = false;
            if (drift && !seenDrift.has(`r:${rel}`)) {
                seenDrift.add(`r:${rel}`);
                drift.removed.push(rel);
            }
        }
    }
    return allClean;
}

function recordEntryDrift(f, fp, drift, seenDrift, healedFiles = null) {
    const print = fp.files[f.rel];
    if (!print) {
        seenDrift.add(`a:${f.rel}`);
        drift.added.push(f.rel);
        return;
    }
    const [size, mtimeMs, hash] = print;
    if (statUnchanged({ size, mtimeMs, hash }, f)) return;
    // Confirm suspected changes by bytes so touch/checkout restores stay free.
    let now;
    try {
        const source = readSourceFile(f.abs);
        if (source === null) {
            if (hash) {
                seenDrift.add(`c:${f.rel}`);
                drift.changed.push(f.rel);
            }
            return;
        }
        now = contentHash(source);
    } catch {
        return;
    }
    if (now !== hash) {
        seenDrift.add(`c:${f.rel}`);
        drift.changed.push(f.rel);
    } else if (healedFiles) {
        healedFiles[f.rel] = [f.size, f.mtimeMs, hash];
    }
}

function recordAddedSnapshotEntry(relPath, snapshotMap, drift, seen, seenDrift) {
    if (!relPath || relPath in snapshotMap) return;
    if (!seen.has(relPath) && !seenDrift.has(`a:${relPath}`)) {
        seenDrift.add(`a:${relPath}`);
        drift.added.push(relPath);
    }
}

function appendUntrackedConfigAndDocDrift(absRoot, outDir, fp, drift, seen, seenDrift, healedConfigs = null, healedDocs = null, walked = null) {
    if (fp.configs && typeof fp.configs === "object") {
        checkConfigSnapshots(absRoot, fp.configs, drift, seenDrift, healedConfigs);
        const cfgPaths = Array.isArray(walked)
            ? collectResolverConfigPaths(absRoot, walked, [], outDir)
            : findResolverConfigsInDirs(absRoot, collectWalkedDirs(absRoot, outDir), outDir);
        const excludeRaw = resolveGitExcludePath(absRoot);
        const excludeAbs = excludeRaw ? resolve(excludeRaw) : null;
        for (const absCfg of cfgPaths) {
            const resolvedAbs = resolve(absCfg);
            const relCfg = excludeAbs && resolvedAbs === excludeAbs ? ".git/info/exclude" : relPosix(absRoot, resolvedAbs);
            if (!relCfg || (relCfg !== ".git/info/exclude" && relCfg.startsWith(".."))) continue;
            recordAddedSnapshotEntry(relCfg, fp.configs, drift, seen, seenDrift);
        }
    }
    if (fp.docs && typeof fp.docs === "object") {
        checkConfigSnapshots(absRoot, fp.docs, drift, seenDrift, healedDocs);
        for (const { relPath } of collectMarkdownDocFiles(absRoot)) {
            recordAddedSnapshotEntry(relPath, fp.docs, drift, seen, seenDrift);
        }
    }
}

function isIndexedSourceName(fileName, extSet) {
    if (extSet && !extSet.has(extname(fileName).toLowerCase()))
        return false;
    return languageOf(fileName) !== null || genericLangOf(fileName) !== null || containerLangOf(fileName) !== null;
}

const FAST_POSIX_SEP = process.platform === "win32" ? null : "/";
const STAT_OPTS = { throwIfNoEntry: false };

function getOrBuildDeltaProbePlan(fp, absRoot, rootPrefix) {
    const cached = fp._probePlan;
    if (cached && cached.absRoot === absRoot)
        return cached;
    const dirItems = [];
    for (const [relDir, expectedMtime] of Object.entries(fp.dirs)) {
        const target = relDir === "."
            ? absRoot
            : relDir === ".git/index"
                ? null
                : (rootPrefix ? `${rootPrefix}${relDir}` : join(absRoot, relDir));
        dirItems.push({ relDir, target, expectedMtime });
    }
    const rawFiles = Object.entries(fp.files);
    const fileItems = new Array(rawFiles.length);
    for (let i = 0; i < rawFiles.length; i++) {
        const [rel, print] = rawFiles[i];
        const abs = rootPrefix ? `${rootPrefix}${rel}` : join(absRoot, rel);
        fileItems[i] = { rel, abs, size: print[0], mtimeMs: print[1], hash: print[2] };
    }
    const plan = { absRoot, dirItems, fileItems };
    Object.defineProperty(fp, "_probePlan", { value: plan, enumerable: false, configurable: true, writable: true });
    return plan;
}

function detectChangedFingerprintDirs(plan, fp, absRoot) {
    const changedDirs = [];
    let nextDirs = fp.dirs;
    for (const di of plan.dirItems) {
        try {
            if (di.relDir === ".git/index") {
                const target = fp.gitIndexPath ?? resolveGitIndexPath(absRoot);
                if (!target || statSync(target).mtimeMs !== di.expectedMtime) return null;
                continue;
            }
            const st = statSync(di.target);
            if (!st.isDirectory()) return null;
            if (st.mtimeMs === di.expectedMtime) continue;
            if (nextDirs === fp.dirs) nextDirs = { ...fp.dirs };
            changedDirs.push({ relDir: di.relDir, absDir: di.target, mtimeMs: st.mtimeMs });
            nextDirs[di.relDir] = st.mtimeMs;
            if (changedDirs.length > 16) return null;
        } catch {
            return null;
        }
    }
    return { changedDirs, nextDirs };
}

function scanChangedFingerprintDirFiles(changedDirs, fp, absOut, extSet, onlyDirs) {
    const changedDirNames = new Set();
    const scannedByDir = new Map();
    let docsDirTouched = false;
    for (const cd of changedDirs) {
        changedDirNames.add(cd.relDir);
        if (cd.relDir === "." || cd.relDir === "docs" || cd.relDir.startsWith("docs/")) docsDirTouched = true;
        let entries;
        try { entries = readdirSync(cd.absDir, { withFileTypes: true }); }
        catch { return null; }
        const filesInDir = new Map();
        for (const item of entries) {
            if (item.isDirectory()) {
                const subRel = cd.relDir === "." ? item.name : `${cd.relDir}/${item.name}`;
                if (!(subRel in fp.dirs)) {
                    if (join(cd.absDir, item.name) === absOut || shouldSkipDir(item.name)) continue;
                    return null;
                }
                continue;
            }
            if (!item.isFile()) continue;
            if (item.name === ".gitignore" || isResolverConfigFilename(item.name)) return null;
            if (!isIndexedSourceName(item.name, extSet)) continue;
            const relPath = cd.relDir === "." ? item.name : `${cd.relDir}/${item.name}`;
            if (onlyDirs && !onlyDirs.some((d) => pathUnderPrefix(relPath, d))) continue;
            filesInDir.set(relPath, join(cd.absDir, item.name));
        }
        scannedByDir.set(cd.relDir, filesInDir);
    }
    return { changedDirNames, scannedByDir, docsDirTouched };
}

function attachFastDriftWalkedGetter(drift, fp, absRoot, sourceStats, nextDirs, configsUnchanged, docsUnchanged) {
    Object.defineProperties(drift, {
        _walked: {
            enumerable: false, configurable: true,
            get() {
                const walked = sourceStats.map((s) => s.abs);
                if (fp.configs && typeof fp.configs === "object") {
                    for (const relCfg of Object.keys(fp.configs)) {
                        if (relCfg !== ".git/info/exclude" && !relCfg.startsWith("..")) walked.push(join(absRoot, relCfg));
                    }
                }
                Object.defineProperty(drift, "_walked", { value: walked, enumerable: false, configurable: true });
                return walked;
            },
        },
        _dirMtimes: { value: nextDirs, enumerable: false, configurable: true },
        _sourceStats: { value: sourceStats, enumerable: false, configurable: true },
        _configsUnchanged: { value: configsUnchanged, enumerable: false, configurable: true },
        _docsUnchanged: { value: docsUnchanged, enumerable: false, configurable: true },
        _noFileAddRemove: { value: drift.removed.length === 0, enumerable: false, configurable: true },
    });
}

function probeFastWithoutDirChanges(absRoot, fp, fileItems, nextDirs, canHeal, drift) {
    let firstDirtyIdx = -1;
    for (let i = 0; i < fileItems.length; i++) {
        const fi = fileItems[i];
        const st = fi.hash ? statSync(fi.abs, STAT_OPTS) : null;
        if (!fi.hash || !st || st.size !== fi.size || st.mtimeMs !== fi.mtimeMs) { firstDirtyIdx = i; break; }
    }
    if (firstDirtyIdx === -1) {
        const cfgClean = !fp.configs || typeof fp.configs !== "object" || checkConfigSnapshots(absRoot, fp.configs, null, null);
        const docsClean = !fp.docs || typeof fp.docs !== "object" || checkConfigSnapshots(absRoot, fp.docs, null, null);
        if (cfgClean && docsClean) return { clean: true, drift };
        firstDirtyIdx = fileItems.length;
    }
    const healedFiles = canHeal ? {} : null;
    const healedConfigs = canHeal && fp.configs && typeof fp.configs === "object" ? {} : null;
    const healedDocs = canHeal && fp.docs && typeof fp.docs === "object" ? {} : null;
    const sourceStats = fileItems.slice(0, firstDirtyIdx);
    const seenDrift = new Set();
    for (let i = firstDirtyIdx; i < fileItems.length; i++) {
        const fi = fileItems[i];
        const st = statSync(fi.abs, STAT_OPTS);
        if (!st) { seenDrift.add(`r:${fi.rel}`); drift.removed.push(fi.rel); continue; }
        if (fi.hash && st.size === fi.size && st.mtimeMs === fi.mtimeMs) { sourceStats.push(fi); continue; }
        sourceStats.push({ abs: fi.abs, rel: fi.rel, size: st.size, mtimeMs: st.mtimeMs });
        const source = readSourceFile(fi.abs);
        if (source === null || contentHash(source) !== fi.hash) {
            if (source !== null || fi.hash) { seenDrift.add(`c:${fi.rel}`); drift.changed.push(fi.rel); }
        } else if (healedFiles) {
            healedFiles[fi.rel] = [st.size, st.mtimeMs, fi.hash];
        }
    }
    const configsUnchanged = fp.configs && typeof fp.configs === "object"
        ? checkConfigSnapshots(absRoot, fp.configs, drift, seenDrift, healedConfigs) : true;
    const docsUnchanged = fp.docs && typeof fp.docs === "object"
        ? checkConfigSnapshots(absRoot, fp.docs, drift, seenDrift, healedDocs) : true;
    drift.changed.sort();
    attachFastDriftWalkedGetter(drift, fp, absRoot, sourceStats, nextDirs, configsUnchanged, docsUnchanged);
    return { drift, dirMtimes: nextDirs, healedFiles, healedConfigs, healedDocs };
}

function tryFastDeltaProbe(absRoot, outDir, fp, canHeal) {
    if (alwaysHash() || !fp.dirs || typeof fp.dirs !== "object" || !fp.files || envTruthy("PLEXER_NO_DELTA_PROBE")) return null;
    const onlyDirs = fp.onlyDirs?.length > 0 ? fp.onlyDirs : null;
    const extSet = Array.isArray(fp.extensions) && fp.extensions.length > 0
        ? new Set(fp.extensions.map((e) => { const t = String(e).trim().toLowerCase(); return t.startsWith(".") ? t : `.${t}`; }))
        : null;
    const rootPrefix = FAST_POSIX_SEP ? (absRoot.endsWith(FAST_POSIX_SEP) ? absRoot : `${absRoot}${FAST_POSIX_SEP}`) : null;
    const plan = getOrBuildDeltaProbePlan(fp, absRoot, rootPrefix);
    const dirCheck = detectChangedFingerprintDirs(plan, fp, absRoot);
    if (!dirCheck) return null;
    const { changedDirs, nextDirs } = dirCheck;
    const dirScan = scanChangedFingerprintDirFiles(changedDirs, fp, resolve(outDir), extSet, onlyDirs);
    if (!dirScan) return null;
    const { changedDirNames, scannedByDir, docsDirTouched } = dirScan;
    const drift = { changed: [], added: [], removed: [] };
    if (changedDirNames.size === 0) return probeFastWithoutDirChanges(absRoot, fp, plan.fileItems, nextDirs, canHeal, drift);

    const seen = new Set();
    const seenDrift = new Set();
    const healedFiles = canHeal ? {} : null;
    const healedConfigs = canHeal && fp.configs && typeof fp.configs === "object" ? {} : null;
    const healedDocs = canHeal && fp.docs && typeof fp.docs === "object" ? {} : null;
    const sourceStats = [];
    const walkedSet = new Set();
    for (const fi of plan.fileItems) {
        const rel = fi.rel;
        const slash = rel.lastIndexOf("/");
        const parentRel = slash < 0 ? "." : rel.slice(0, slash);
        if (changedDirNames.has(parentRel) && !scannedByDir.get(parentRel)?.has(rel)) {
            seenDrift.add(`r:${rel}`); drift.removed.push(rel); continue;
        }
        const st = statSync(fi.abs, STAT_OPTS);
        if (!st) { seenDrift.add(`r:${rel}`); drift.removed.push(rel); continue; }
        seen.add(rel);
        walkedSet.add(fi.abs);
        sourceStats.push({ abs: fi.abs, rel, size: st.size, mtimeMs: st.mtimeMs });
        if (fi.hash && st.size === fi.size && st.mtimeMs === fi.mtimeMs) continue;
        const source = readSourceFile(fi.abs);
        if (source === null || contentHash(source) !== fi.hash) {
            if (source !== null || fi.hash) { seenDrift.add(`c:${rel}`); drift.changed.push(rel); }
        } else if (healedFiles) {
            healedFiles[rel] = [st.size, st.mtimeMs, fi.hash];
        }
    }
    for (const filesInDir of scannedByDir.values()) {
        for (const [relPath, absPath] of filesInDir) {
            if (seen.has(relPath)) continue;
            const st = statSync(absPath, STAT_OPTS);
            if (!st) continue;
            seen.add(relPath);
            walkedSet.add(absPath);
            sourceStats.push({ abs: absPath, rel: relPath, size: st.size, mtimeMs: st.mtimeMs });
            seenDrift.add(`a:${relPath}`);
            drift.added.push(relPath);
        }
    }
    const configsUnchanged = fp.configs && typeof fp.configs === "object"
        ? checkConfigSnapshots(absRoot, fp.configs, drift, seenDrift, healedConfigs) : true;
    if (fp.configs && typeof fp.configs === "object") {
        for (const relCfg of Object.keys(fp.configs)) if (relCfg !== ".git/info/exclude" && !relCfg.startsWith("..")) walkedSet.add(join(absRoot, relCfg));
    }
    let docsUnchanged = fp.docs && typeof fp.docs === "object"
        ? checkConfigSnapshots(absRoot, fp.docs, drift, seenDrift, healedDocs) : true;
    if (fp.docs && typeof fp.docs === "object" && docsDirTouched) {
        for (const { relPath } of collectMarkdownDocFiles(absRoot)) {
            if (!(relPath in fp.docs) && !seen.has(relPath) && !seenDrift.has(`a:${relPath}`)) {
                docsUnchanged = false; seenDrift.add(`a:${relPath}`); drift.added.push(relPath);
            }
        }
    }
    drift.changed.sort(); drift.added.sort(); drift.removed.sort();
    Object.defineProperties(drift, {
        _walked: { value: [...walkedSet], enumerable: false, configurable: true },
        _dirMtimes: { value: nextDirs, enumerable: false, configurable: true },
        _sourceStats: { value: sourceStats, enumerable: false, configurable: true },
        _configsUnchanged: { value: configsUnchanged, enumerable: false, configurable: true },
        _docsUnchanged: { value: docsUnchanged, enumerable: false, configurable: true },
        _noFileAddRemove: { value: drift.added.length === 0 && drift.removed.length === 0, enumerable: false, configurable: true },
    });
    return { drift, dirMtimes: nextDirs, healedFiles, healedConfigs, healedDocs };
}

function runFullFallbackDriftProbe(root, absRoot, outDir, fp, canHeal) {
    const drift = { changed: [], added: [], removed: [] };
    const seen = new Set();
    const seenDrift = new Set();
    const healedFiles = canHeal ? {} : null;
    const healedConfigs = canHeal && fp.configs && typeof fp.configs === "object" ? {} : null;
    const healedDocs = canHeal && fp.docs && typeof fp.docs === "object" ? {} : null;
    const onlyDirs = fp.onlyDirs?.length > 0 ? new Set(fp.onlyDirs) : undefined;
    const extensions = Array.isArray(fp.extensions) && fp.extensions.length > 0 ? fp.extensions : undefined;
    const walkCfg = readWalkConfig(absRoot, outDir);
    const walked = walkDir(absRoot, walkCfg.includeDirs, { followSubmodules: walkCfg.followSubmodules, followNestedRepos: walkCfg.followNestedRepos });
    const dirMtimes = snapshotDirMtimes(absRoot, outDir);
    const sourceStats = listSourceStats(root, outDir, walked, onlyDirs, extensions);
    for (const f of sourceStats) { seen.add(f.rel); recordEntryDrift(f, fp, drift, seenDrift, healedFiles); }
    for (const rel of Object.keys(fp.files)) {
        if (!seen.has(rel)) { seenDrift.add(`r:${rel}`); drift.removed.push(rel); }
    }
    appendUntrackedConfigAndDocDrift(absRoot, outDir, fp, drift, seen, seenDrift, healedConfigs, healedDocs, walked);
    drift.changed.sort(); drift.added.sort(); drift.removed.sort();
    Object.defineProperties(drift, {
        _walked: { value: walked, enumerable: false, configurable: true },
        _dirMtimes: { value: dirMtimes, enumerable: false, configurable: true },
        _sourceStats: { value: sourceStats, enumerable: false, configurable: true },
    });
    return { drift, dirMtimes, healedFiles, healedConfigs, healedDocs };
}

function tryBestEffortHealCleanFingerprint(outDir, fpPath, fpStatBefore, fp, dirMtimes, healedFiles, healedConfigs, healedDocs) {
    const lockCache = join(outDir, CACHE_DIR);
    try {
        if (!acquireLockIn(lockCache)) return;
        try {
            const fpStatNow = statOf(fpPath);
            if (!fpStatBefore || !fpStatNow || fpStatBefore.dev !== fpStatNow.dev || fpStatBefore.ino !== fpStatNow.ino || fpStatBefore.mtimeMs !== fpStatNow.mtimeMs) return;
            const nextFiles = healedFiles && Object.keys(healedFiles).length > 0 ? { ...fp.files, ...healedFiles } : fp.files;
            const nextConfigs = healedConfigs && Object.keys(healedConfigs).length > 0 ? { ...fp.configs, ...healedConfigs } : fp.configs;
            const nextDocs = healedDocs && Object.keys(healedDocs).length > 0 ? { ...fp.docs, ...healedDocs } : fp.docs;
            const healedFp = {
                ...fp, dirs: dirMtimes,
                ...(fp.gitIndexPath ? { gitIndexPath: fp.gitIndexPath } : {}),
                files: nextFiles,
                ...(nextConfigs ? { configs: nextConfigs } : {}),
                ...(nextDocs ? { docs: nextDocs } : {}),
            };
            try { unlinkSync(fingerprintDeltaPath(outDir)); } catch { /* ignore */ }
            writeJsonAtomic(fpPath, healedFp, true);
            fingerprintCache.delete(fpPath);
        } finally {
            releaseLockIn(lockCache);
        }
    } catch { /* best-effort heal when cache dir is read-only */ }
}

export function probeDrift(root, outDir) {
    const fp = readFingerprint(outDir);
    if (!fp) return null;
    const absRoot = resolve(root);
    const fpPath = fingerprintPath(outDir);
    const fpStatBefore = statOf(fpPath);
    const canHeal = !alwaysHash() && !envTruthy("PLEXER_NO_REFRESH");
    const deltaAttempt = tryFastDeltaProbe(absRoot, outDir, fp, canHeal);
    if (deltaAttempt?.clean) return deltaAttempt.drift;
    const res = deltaAttempt ?? runFullFallbackDriftProbe(root, absRoot, outDir, fp, canHeal);
    if (canHeal && isClean(res.drift)) {
        tryBestEffortHealCleanFingerprint(outDir, fpPath, fpStatBefore, fp, res.dirMtimes, res.healedFiles, res.healedConfigs, res.healedDocs);
    }
    return res.drift;
}
