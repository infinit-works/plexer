/**
 * Cheap working-tree freshness probe (`probeDrift`, `readFingerprint`, `writeFingerprint`).
 */
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { collectMarkdownDocFiles } from "../ask/docs-md.js";
import {
    registerGraphCacheClearer,
    statOf,
    createGitignoreMatcher,
    dirVisitMode,
    isIndexableFile,
    lruMapSet,
    normalizeWalkIncludes,
    tryReadFileSync,
    tryStatSync,
    walkDir,
    readJson,
    resolveGitExcludePath,
} from "../util/fs.js";
import { CACHE_DIR, envTruthy } from "../context/node-file.js";
import { SQLITE_SCHEMA_VERSION, getSqliteMeta, openSqliteStore, prepareStmt } from "../storage/sqlite-store.js";
import { resolveGitDirs } from "../util/git.js";
import { contentHash } from "../util/id.js";
import { parseJsonc } from "../util/jsonc.js";
import { isLexicallyWithin, pathUnderPrefix, relPosix } from "../util/paths.js";
import { readSourceFileCached as readSourceFile } from "../util/read-cache.js";
import { acquireLockIn, buildConfigPath, releaseLockIn, writeJsonAtomic } from "../util/state.js";
import { collectArtifactFiles } from "./artifact-links.js";
import { BINARY_ASSET_EXT_RE, MAX_ARTIFACT_BYTES } from "./artifact-shared.js";
import { extractorStamp, pruneSidecars } from "./extractor-stamp.js";
import { discoverManifestMounts } from "./manifest-mounts.js";
import { isTsOrJsConfigName, resolveExtendedTsConfigTarget } from "./resolve/configs.js";
import { isCodeSourceFile, listSourceStats } from "./source-files.js";
import { readWalkConfig } from "./walk-config.js";

const MAX_CONFIG_READ_BYTES = 2 * 1024 * 1024;

function hashSnapshotFile(absPath, rel, st, isArtifact = false) {
    if (isArtifact) {
        if (BINARY_ASSET_EXT_RE.test(rel) || st.size > MAX_ARTIFACT_BYTES) {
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
const STAT_OPTS = { throwIfNoEntry: false };
const META_KEYS = ["configs", "docs", "artifacts"];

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
    "DESCRIPTION",
]);
const ROOT_DOT_RESOLVER_CONFIGS = [
    ".luaurc",
    ".jsconfig",
    ".gitignore",
    "tsconfig.json",
    "tsconfig.base.json",
    "tsconfig.app.json",
    "jsconfig.json",
    ...SCOPE_MARKER_FILENAMES,
    "wally.toml",
    "pesde.toml",
    "default.project.json",
];

const fingerprintCache = new Map();
registerGraphCacheClearer((_outDir, opts) => {
    if (!opts?.keepFingerprint) fingerprintCache.clear();
});

const stamp = () => extractorStamp() ?? "nostamp";
const fpFilePath = (outDir) => join(outDir, CACHE_DIR, `${FINGERPRINT_PREFIX}.${stamp()}.json`);
const alwaysHash = () => process.env.PLEXER_REFRESH === "hash";

function sameStatTuple(a, b) {
    if (!a && !b) return true;
    if (!a || !b) return false;
    return a.dev === b.dev && a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

function cacheFingerprint(fpPath, st, value) {
    lruMapSet(fingerprintCache, fpPath, { st, value }, 16);
    return value;
}

export function readFingerprint(outDir) {
    const fpPath = fpFilePath(outDir),
        st = statOf(fpPath),
        cached = fingerprintCache.get(fpPath);
    if (!st) {
        fingerprintCache.delete(fpPath);
        return null;
    }
    if (cached && sameStatTuple(cached.st, st)) return cacheFingerprint(fpPath, st, cached.value);
    const parsed = readJson(fpPath);
    return parsed?.files && typeof parsed.files === "object" ? cacheFingerprint(fpPath, st, parsed) : null;
}

function isResolverConfigFilename(b) {
    return (
        b === ".luaurc" ||
        isTsOrJsConfigName(b) ||
        b === ".gitignore" ||
        b === "CMakeLists.txt" ||
        b === "wally.toml" ||
        b === "pesde.toml" ||
        b.endsWith(".project.json") ||
        SCOPE_MARKER_FILENAMES.has(b)
    );
}

function collectTsConfigExtendsTargets(absSet, absRoot = null) {
    const queue = [...absSet].filter((p) => isTsOrJsConfigName(basename(p)));
    const visited = new Set();
    while (queue.length > 0) {
        const abs = resolve(queue.pop());
        if (visited.has(abs)) continue;
        visited.add(abs);
        let parsed;
        try {
            parsed = parseJsonc(readFileSync(abs, "utf8"));
        } catch {
            continue;
        }
        const exts =
            typeof parsed?.extends === "string"
                ? [parsed.extends]
                : Array.isArray(parsed?.extends)
                  ? parsed.extends.filter((x) => typeof x === "string")
                  : [];
        for (const extRaw of exts) {
            const target = resolveExtendedTsConfigTarget(abs, extRaw, absRoot);
            const absTarget = target ? resolve(target) : null;
            if (absTarget && !absSet.has(absTarget)) {
                absSet.add(absTarget);
                queue.push(absTarget);
            }
        }
    }
}

export function collectResolverConfigPaths(root, walkedFiles = [], scopes = [], outDir = null) {
    const absRoot = resolve(root);
    const absSet = new Set();
    const add = (p) => {
        if (p && existsSync(p)) absSet.add(resolve(p));
    };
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
        for (let dir = dirname(resolve(f)); dir && isLexicallyWithin(absRoot, dir) && !checkedLuauDirs.has(dir); ) {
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
    } catch {
        /* absent or unreadable .git */
    }
    return null;
}

function createExcludeAwareGitignore(absRoot) {
    const excludePath = resolveGitExcludePath(absRoot);
    return createGitignoreMatcher(absRoot, excludePath ? (tryReadFileSync(excludePath, "utf8") ?? "") : "").isIgnored;
}

function compileFastGlob(pattern) {
    let pat = String(pattern || "")
        .trim()
        .replace(/\\/g, "/")
        .replace(/^\.\//, "")
        .replace(/\*{3,}/g, "**");
    while (pat.includes("/**/**/")) pat = pat.replaceAll("/**/**/", "/**/");
    while (pat.startsWith("**/**/")) pat = pat.slice(3);
    while (pat.endsWith("/**/**")) pat = pat.slice(0, -3);
    if (!pat.includes("*") && !pat.includes("?")) return (text) => text === pat;
    let rx = "^";
    for (let i = 0; i < pat.length; ) {
        if (pat.slice(i, i + 4) === "/**/") {
            rx += "(?:/.+/|/)";
            i += 4;
        } else if (i === 0 && pat.slice(0, 3) === "**/") {
            rx += "(?:.+/)?";
            i += 3;
        } else if (i + 3 === pat.length && pat.slice(i) === "/**") {
            rx += "(?:/.*)?";
            i += 3;
        } else if (pat.slice(i, i + 2) === "**") {
            rx += ".*";
            i += 2;
        } else if (pat[i] === "*") {
            rx += "[^/]*";
            i++;
        } else if (pat[i] === "?") {
            rx += "[^/]";
            i++;
        } else {
            rx += pat[i++].replace(/[.+^${}()|[\]\\]/g, "\\$&");
        }
    }
    const re = new RegExp(`${rx}$`);
    return (text) => re.test(text);
}

function compileDirIgnoreRules(raw) {
    const rules = [];
    for (const rawLine of raw.split(/\r?\n/)) {
        const line = rawLine.replace(/(?<!\\)[ \t]+$/, "");
        if (!line || line.startsWith("#")) continue;
        let body = line,
            negated = false;
        if (body.startsWith("!")) {
            negated = true;
            body = body.slice(1);
        } else if (body.startsWith("\\#") || body.startsWith("\\!") || body.startsWith("\\ ")) body = body.slice(1);
        if (!body) continue;
        if (body.endsWith("/")) body = body.slice(0, -1);
        const anchored = body.startsWith("/");
        if (anchored) body = body.slice(1);
        if (!body) continue;
        rules.push({ negated, hasSlash: anchored || body.includes("/"), match: compileFastGlob(body) });
    }
    return rules;
}

function collectWalkedDirs(rootDir, outDir) {
    const absRoot = resolve(rootDir);
    const absOut = outDir ? resolve(outDir) : null;
    const includeDirs = normalizeWalkIncludes(readWalkConfig(absRoot, outDir).includeDirs);
    const excludePath = resolveGitExcludePath(absRoot);
    const rootIgnoreRaw = `${excludePath ? (tryReadFileSync(excludePath, "utf8") ?? "") : ""}\n${tryReadFileSync(join(absRoot, ".gitignore"), "utf8") ?? ""}`;
    const rootRules = compileDirIgnoreRules(rootIgnoreRaw);
    const dirSet = new Set(["."]);

    const isDirIgnoredTopDown = (relPosixStr, baseName, activeScopes) => {
        let ignored = false;
        for (let s = 0; s < activeScopes.length; s++) {
            const { prefixLen, rules } = activeScopes[s];
            const relFromScope = prefixLen === 0 ? relPosixStr : relPosixStr.slice(prefixLen);
            for (let i = 0; i < rules.length; i++) {
                const r = rules[i];
                if (r.match(r.hasSlash ? relFromScope : baseName)) ignored = !r.negated;
            }
        }
        return ignored;
    };

    const walk = (absDir, relPrefix, parentMode, activeScopes) => {
        let items;
        try {
            items = readdirSync(absDir, { withFileTypes: true });
        } catch {
            return;
        }
        let scopes = activeScopes;
        if (relPrefix && items.some((it) => it.name === ".gitignore" && it.isFile())) {
            const subRaw = tryReadFileSync(join(absDir, ".gitignore"), "utf8");
            if (subRaw) {
                const subRules = compileDirIgnoreRules(subRaw);
                if (subRules.length > 0)
                    scopes = [...activeScopes, { prefixLen: relPrefix.length + 1, rules: subRules }];
            }
        }
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (!item.isDirectory()) continue;
            const full = join(absDir, item.name);
            if (absOut && full === absOut) continue;
            const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
            const mode = dirVisitMode(absRoot, rel, item.name, includeDirs, parentMode);
            if (mode === "skip" || isDirIgnoredTopDown(rel, item.name, scopes)) continue;
            dirSet.add(rel);
            walk(full, rel, mode, scopes);
        }
    };
    walk(absRoot, "", "include", rootRules.length > 0 ? [{ prefixLen: 0, rules: rootRules }] : []);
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
    return rel && (rel === ".git/info/exclude" || (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\")))
        ? { resolvedAbs, rel }
        : null;
}

function loadEntriesFromSqlite(outDir) {
    const store = openSqliteStore(outDir, { create: false, readOnly: true });
    if (!store) return {};
    const out = {};
    try {
        if (getSqliteMeta(store, "schema_version") !== String(SQLITE_SCHEMA_VERSION)) return {};
        for (const r of prepareStmt(store, "SELECT path, size, mtime_ms, content_hash FROM files").all())
            out[r.path] = [Number(r.size), Number(r.mtime_ms), String(r.content_hash)];
    } catch {
        return {};
    }
    return out;
}

function addParentDirsToSet(relPath, dirSet) {
    for (let d = dirname(relPath); d && d !== "." && !dirSet.has(d); d = dirname(d)) dirSet.add(d);
}

/** The state of the working tree that a build has seen, so that later commands can tell whether it changed. */
export function writeFingerprint(
    outDir,
    entries,
    { root, onlyDirs, extensions, dirMtimes, configHash, configs, docs, artifacts },
) {
    const files = entries ?? loadEntriesFromSqlite(outDir),
        dirs = { ...dirMtimes },
        dirSet = new Set(["."]);
    for (const rel of [...Object.keys(files), ...Object.keys(artifacts)]) addParentDirsToSet(rel, dirSet);
    for (const relDir of dirSet) {
        const mt = relDir in dirs ? undefined : statSync(join(root, relDir), STAT_OPTS)?.mtimeMs;
        if (mt !== undefined) dirs[relDir] = mt;
    }
    const gitIndexPath = resolveGitIndexPath(root),
        record = {
            files,
            dirs,
            configs,
            docs,
            artifacts,
            configHash,
            ...(gitIndexPath ? { gitIndexPath } : {}),
            ...(onlyDirs?.length > 0 ? { onlyDirs } : {}),
            ...(extensions?.length > 0 ? { extensions } : {}),
        };
    try {
        const fpPath = fpFilePath(outDir);
        writeJsonAtomic(fpPath, record, true);
        const st = statOf(fpPath);
        if (st) cacheFingerprint(fpPath, st, record);
        pruneSidecars(join(outDir, CACHE_DIR), FINGERPRINT_PREFIX);
        return true;
    } catch (err) {
        if (err && typeof err === "object" && ("code" in err || "errcode" in err || err instanceof SyntaxError))
            return false;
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
        const abs =
            rel === ".git/info/exclude" ? (resolveGitExcludePath(absRoot) ?? join(absRoot, rel)) : join(absRoot, rel);
        try {
            const st = statSync(abs);
            if (!alwaysHash() && st.size === size && st.mtimeMs === mtimeMs) continue;
            if (hashSnapshotFile(abs, rel, st, isArtifact) === hash) {
                if (healedSnapshots) healedSnapshots[rel] = [st.size, st.mtimeMs, hash];
                continue;
            }
            allClean = false;
            if (drift) pushDriftOnce(drift, seenDrift, "c", rel);
        } catch {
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
    } else if (healedFiles) {
        healedFiles[fi.rel] = [st.size, st.mtimeMs, fi.hash];
    }
}

function checkAllMetaSnapshots(absRoot, fp, drift, seenDrift, heals) {
    const metaClean = {};
    for (const k of META_KEYS) {
        metaClean[k] =
            fp[k] && typeof fp[k] === "object"
                ? checkConfigSnapshots(absRoot, fp[k], drift, seenDrift, heals?.[k] ?? null, k === "artifacts")
                : true;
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
        const cfgPaths = collectResolverConfigPaths(absRoot, flags.walked, [], outDir);
        const excludeRaw = resolveGitExcludePath(absRoot);
        const excludeAbs = excludeRaw ? resolve(excludeRaw) : null;
        addMissing(
            "configs",
            cfgPaths.map((p) => toConfigRelPath(absRoot, p, excludeAbs)?.rel),
        );
    }
    if (flags.docs && fp.docs && typeof fp.docs === "object")
        addMissing(
            "docs",
            collectMarkdownDocFiles(absRoot).map((d) => d.relPath),
        );
    if (flags.artifacts && fp.artifacts && typeof fp.artifacts === "object")
        addMissing(
            "artifacts",
            collectArtifactFiles(absRoot, { outDir, walked: flags.walked }).map((a) => a.relPath),
        );
}

const isIndexedSourceName = (fileName, extSet) =>
    (!extSet || extSet.has(extname(fileName).toLowerCase())) && isCodeSourceFile(fileName);

function getOrBuildDeltaProbePlan(fp, absRoot) {
    if (fp._probePlan?.absRoot === absRoot) return fp._probePlan;
    const plan = {
        absRoot,
        dirItems: Object.entries(fp.dirs).map(([relDir, expectedMtime]) => ({
            relDir,
            target: join(absRoot, relDir),
            expectedMtime,
        })),
        fileItems: Object.entries(fp.files).map(([rel, [size, mtimeMs, hash]]) => ({
            rel,
            abs: join(absRoot, rel),
            size,
            mtimeMs,
            hash,
        })),
    };
    defineHidden(fp, { _probePlan: plan });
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

function scanSingleChangedDir(absRoot, cd, fp, absOut, extSet, onlyDirs, isGitignored, includeDirs) {
    let entries;
    try {
        entries = readdirSync(cd.absDir, { withFileTypes: true });
    } catch {
        return null;
    }
    let docsDirTouched = cd.relDir === "." || cd.relDir === "docs" || cd.relDir.startsWith("docs/");
    let artifactsTouched = false;
    const filesInDir = new Map();
    for (const item of entries) {
        const relPath = cd.relDir === "." ? item.name : `${cd.relDir}/${item.name}`;
        if (item.isDirectory()) {
            if (
                relPath in fp.dirs ||
                join(cd.absDir, item.name) === absOut ||
                dirVisitMode(absRoot, relPath, item.name, includeDirs) === "skip" ||
                isGitignored(relPath, true)
            )
                continue;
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
        const abs = join(cd.absDir, item.name);
        if (isIndexableFile(abs)) filesInDir.set(relPath, abs);
    }
    return { filesInDir, docsDirTouched, artifactsTouched };
}

function buildSynthesizedWalkedPaths(fp, absRoot, sourceStats) {
    const seen = new Set();
    const walked = [];
    const pushAbs = (abs) => {
        if (!seen.has(abs)) {
            seen.add(abs);
            walked.push(abs);
        }
    };
    for (const s of sourceStats) pushAbs(s.abs);
    for (const key of META_KEYS) {
        if (!fp[key] || typeof fp[key] !== "object") continue;
        for (const rel of Object.keys(fp[key])) {
            if (rel !== ".git/info/exclude" && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\"))
                pushAbs(join(absRoot, rel));
        }
    }
    return walked;
}

function defineHidden(obj, map) {
    const props = {};
    for (const [k, v] of Object.entries(map))
        props[k] = { value: v, enumerable: false, configurable: true, writable: true };
    Object.defineProperties(obj, props);
}

function attachDriftMetaProps(drift, opts) {
    defineHidden(drift, {
        _dirMtimes: opts.nextDirs,
        _sourceStats: opts.sourceStats,
        _configsUnchanged: opts.metaClean.configs,
        _docsUnchanged: opts.metaClean.docs,
        _artifactsUnchanged: opts.metaClean.artifacts,
        _noFileAddRemove: opts.noFileAddRemove,
    });
    if (
        opts.synthesizeWalked &&
        opts.metaClean.configs &&
        opts.metaClean.docs &&
        opts.metaClean.artifacts &&
        opts.fp.artifacts &&
        typeof opts.fp.artifacts === "object"
    ) {
        Object.defineProperty(drift, "_walked", {
            enumerable: false,
            configurable: true,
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
        if (!st) {
            pushDriftOnce(drift, seenDrift, "r", fi.rel);
            continue;
        }
        if (fi.hash && st.size === fi.size && st.mtimeMs === fi.mtimeMs) {
            sourceStats.push(fi);
            continue;
        }
        sourceStats.push({ abs: fi.abs, rel: fi.rel, size: st.size, mtimeMs: st.mtimeMs });
        verifyStatChangedFileContent(fi, st, drift, seenDrift, heals.files);
    }
    const metaClean = checkAllMetaSnapshots(absRoot, fp, drift, seenDrift, heals);
    drift.changed.sort();
    attachDriftMetaProps(drift, {
        fp,
        absRoot,
        sourceStats,
        nextDirs,
        metaClean,
        noFileAddRemove: drift.removed.length === 0,
        synthesizeWalked: true,
    });
    return { drift, dirMtimes: nextDirs, heals };
}

function probeChangedDirFiles(fileItems, changedDirNames, scannedByDir, state) {
    const { seen, seenDrift, drift, sourceStats, heals } = state;
    for (const fi of fileItems) {
        const slash = fi.rel.lastIndexOf("/");
        const parentRel = slash < 0 ? "." : fi.rel.slice(0, slash);
        if (changedDirNames.has(parentRel) && !scannedByDir.get(parentRel)?.has(fi.rel)) {
            pushDriftOnce(drift, seenDrift, "r", fi.rel);
            continue;
        }
        const st = statSync(fi.abs, STAT_OPTS);
        if (!st) {
            pushDriftOnce(drift, seenDrift, "r", fi.rel);
            continue;
        }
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
    if (alwaysHash() || !fp.dirs || typeof fp.dirs !== "object" || !fp.files) return null;
    const onlyDirs = fp.onlyDirs?.length > 0 ? fp.onlyDirs : null;
    const extSet =
        Array.isArray(fp.extensions) && fp.extensions.length > 0
            ? new Set(
                  fp.extensions.map((e) => {
                      const t = String(e).trim().toLowerCase();
                      return t.startsWith(".") ? t : `.${t}`;
                  }),
              )
            : null;
    const ignoreFiles = Object.entries(fp.configs ?? {}).filter(
        ([rel]) => basename(rel) === ".gitignore" || rel === ".git/info/exclude",
    );
    // Any folder can have other files now.
    if (!checkConfigSnapshots(absRoot, Object.fromEntries(ignoreFiles), null)) return null;
    const plan = getOrBuildDeltaProbePlan(fp, absRoot);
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
        const res = scanSingleChangedDir(absRoot, cd, fp, absOut, extSet, onlyDirs, isGitignored, includeDirs);
        if (!res) return null;
        if (res.docsDirTouched) docsDirTouched = true;
        if (res.artifactsTouched) artifactsTouched = true;
        scannedByDir.set(cd.relDir, res.filesInDir);
    }
    const state = {
        seen: new Set(),
        seenDrift: new Set(),
        drift,
        sourceStats: [],
        heals: createHealBuckets(canHeal, fp),
    };
    probeChangedDirFiles(plan.fileItems, changedDirNames, scannedByDir, state);
    state.metaClean = checkAllMetaSnapshots(absRoot, fp, drift, state.seenDrift, state.heals);
    // A folder `build` beside it can be code now.
    if (drift.removed.some((rel) => isResolverConfigFilename(basename(rel)))) return null;
    checkUntrackedMetaEntries(absRoot, outDir, fp, state, {
        configs: false,
        docs: docsDirTouched,
        artifacts: artifactsTouched,
    });
    drift.changed.sort();
    drift.added.sort();
    drift.removed.sort();
    attachDriftMetaProps(drift, {
        fp,
        absRoot,
        sourceStats: state.sourceStats,
        nextDirs,
        metaClean: state.metaClean,
        noFileAddRemove: drift.added.length === 0 && drift.removed.length === 0,
        synthesizeWalked: false,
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
        followSubmodules: walkCfg.followSubmodules,
        followNestedRepos: walkCfg.followNestedRepos,
    });
    const dirMtimes = snapshotDirMtimes(absRoot, outDir);
    const sourceStats = listSourceStats(root, outDir, walked, onlyDirs, extensions);
    for (const f of sourceStats) {
        seen.add(f.rel);
        const print = fp.files[f.rel];
        if (!print) {
            pushDriftOnce(drift, seenDrift, "a", f.rel);
            continue;
        }
        const [size, mtimeMs, hash] = print;
        if (!alwaysHash() && hash && size === f.size && mtimeMs === f.mtimeMs) continue;
        try {
            verifyStatChangedFileContent({ abs: f.abs, rel: f.rel, hash }, f, drift, seenDrift, heals.files);
        } catch {
            /* vanished */
        }
    }
    for (const rel of Object.keys(fp.files)) {
        if (!seen.has(rel)) pushDriftOnce(drift, seenDrift, "r", rel);
    }
    checkAllMetaSnapshots(absRoot, fp, drift, seenDrift, heals);
    checkUntrackedMetaEntries(
        absRoot,
        outDir,
        fp,
        { seen, seenDrift, drift },
        { configs: true, docs: true, artifacts: true, walked },
    );
    drift.changed.sort();
    drift.added.sort();
    drift.removed.sort();
    defineHidden(drift, { _walked: walked, _walkedFull: true, _dirMtimes: dirMtimes, _sourceStats: sourceStats });
    return { drift, dirMtimes, heals };
}

function tryBestEffortHealCleanFingerprint(opts) {
    const { outDir, fpPath, fpStatBefore, fp, dirMtimes, heals } = opts;
    const lockCache = join(outDir, CACHE_DIR);
    try {
        const lockToken = randomUUID();
        if (!acquireLockIn(lockCache, lockToken)) return;
        try {
            const fpStatNow = statOf(fpPath);
            if (!fpStatBefore || !fpStatNow || !sameStatTuple(fpStatBefore, fpStatNow)) return;
            const mergeMap = (base, patch) => (patch && Object.keys(patch).length > 0 ? { ...base, ...patch } : base);
            const healedFp = { ...fp, dirs: dirMtimes, files: mergeMap(fp.files, heals.files) };
            for (const k of META_KEYS) {
                const next = mergeMap(fp[k], heals[k]);
                if (next) healedFp[k] = next;
            }
            writeJsonAtomic(fpPath, healedFp, true);
            fingerprintCache.delete(fpPath);
        } finally {
            releaseLockIn(lockCache, process.pid, lockToken);
        }
    } catch {
        /* best-effort heal when cache dir is read-only */
    }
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
    const canHeal = !alwaysHash() && !envTruthy("PLEXER_NO_REFRESH");
    const deltaAttempt = tryFastDeltaProbe(absRoot, outDir, fp, canHeal);
    if (deltaAttempt?.clean) return deltaAttempt.drift;
    const res = deltaAttempt ?? runFullFallbackDriftProbe(root, absRoot, outDir, fp, canHeal);
    if (canHeal && isClean(res.drift)) {
        tryBestEffortHealCleanFingerprint({
            outDir,
            fpPath,
            fpStatBefore,
            fp,
            dirMtimes: res.dirMtimes,
            heals: res.heals,
        });
    }
    return res.drift;
}
