import { closeSync, constants as fsConstants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { git } from "./git.js";
import { isLexicallyWithin, toPosixPath } from "./paths.js";

const isFsErr = (err) => Boolean(err && typeof err === "object" && "code" in err);

function safeRealpathSync(p) {
    try { return realpathSync(p); } catch { return null; }
}

function safeReadDanglingLink(cur) {
    try {
        const lst = lstatSync(cur);
        return lst.isSymbolicLink() ? readlinkSync(cur) : null;
    } catch (err) {
        if (isFsErr(err)) return null;
        throw err;
    }
}

function resolveRealpathWithMissingTail(p, depth = 0) {
    const abs = resolve(p);
    const direct = safeRealpathSync(abs);
    if (direct !== null || depth >= 40) return direct ?? abs;
    let cur = abs;
    const tail = [];
    while (true) {
        const linkTarget = safeReadDanglingLink(cur);
        if (linkTarget !== null) {
            const resolvedLink = resolve(dirname(cur), linkTarget);
            return resolveRealpathWithMissingTail(tail.length > 0 ? join(resolvedLink, ...tail.reverse()) : resolvedLink, depth + 1);
        }
        const parent = dirname(cur);
        if (parent === cur) return abs;
        tail.push(basename(cur));
        cur = parent;
        const realAnc = safeRealpathSync(cur);
        if (realAnc !== null) return join(realAnc, ...tail.reverse());
    }
}

export const tryRealpath = (p) => (p && typeof p === "string" ? resolveRealpathWithMissingTail(p, 0) : null);

export function isWithinRoot(candidatePath, allowedRoot, opts = {}) {
    if (!candidatePath || !allowedRoot) return false;
    const base = tryRealpath(allowedRoot), target = tryRealpath(candidatePath);
    return Boolean(base && target && isLexicallyWithin(base, target, opts));
}

export const dirExists = (p) => Boolean(tryStatSync(p)?.isDirectory());
export const NON_CODE_FILE_NODE_KINDS = new Set(["doc", "manifest", "workflow", "web", "asset", "config", "other"]);
export const FILE_NODE_KINDS = new Set(["file", ...NON_CODE_FILE_NODE_KINDS]);
export const isFileLikeNode = (node) => Boolean(node && (FILE_NODE_KINDS.has(node.kind) || node.artifact === true));

function tryFsCall(fallback, fn) {
    try { return fn(); } catch (err) { if (isFsErr(err)) return fallback; throw err; }
}

export const tryCloseSync = (fd) => (typeof fd === "number" && fd >= 0 ? tryFsCall(false, () => { closeSync(fd); return true; }) : false);
export const tryUnlinkSync = (p) => (p && typeof p === "string" ? tryFsCall(false, () => { unlinkSync(p); return true; }) : false);
export const tryRmSync = (p, opts = { force: true }) => (p && typeof p === "string" ? tryFsCall(false, () => { rmSync(p, opts); return true; }) : false);
export const tryStatSync = (p) => (p && typeof p === "string" ? tryFsCall(null, () => statSync(p)) : null);
export function statOf(p) {
    const s = tryStatSync(p);
    return s ? { dev: s.dev, ino: s.ino, mtimeMs: s.mtimeMs, size: s.size } : null;
}
export const tryLstatSync = (p) => (p && typeof p === "string" ? tryFsCall(null, () => lstatSync(p)) : null);
export const tryReadFileSync = (p, enc = "utf8") => (p && typeof p === "string" ? tryFsCall(null, () => readFileSync(p, enc)) : null);

export function copyFileReflinkSafe(src, dest) {
    try { copyFileSync(src, dest, fsConstants.COPYFILE_FICLONE); }
    catch { copyFileSync(src, dest); }
}

export function writeFileAtomic(absPath, content) {
    const tmp = `${absPath}.plexer-tmp-${process.pid}-${Date.now()}`;
    try { writeFileSync(tmp, content, "utf8"); renameSync(tmp, absPath); }
    catch (err) { tryUnlinkSync(tmp); throw err; }
}

export const VCS_DIRS = new Set([".git", ".hg", ".svn"]);
export const SKIP_DIRS = new Set([
    ...VCS_DIRS, "node_modules", "dist", "build", "_build", "out", "target", "vendor", "coverage",
    "__pycache__", "venv", ".venv", ".tox", ".pytest_cache", ".mypy_cache", ".ruff_cache",
    ".next", ".nuxt", ".svelte-kit", ".astro", ".cache", ".parcel-cache", ".turbo", ".gradle",
    ".terraform", ".dart_tool", ".zig-cache", "zig-out", ".stack-work", ".cabal-newstyle", ".graph", ".plexer",
]);
const MAX_FILE_BYTES = 1_000_000;

const ENV_TEMPLATE_FILE_RE = /^\.env\.(?:example|sample|template|defaults|dist|schema)$/i;
const SECRET_FILE_RE = /^(?:\.env(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.htpasswd)$/i;
const SECRET_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore)$/i;
const OS_JUNK_FILES = new Set([".DS_Store", "Thumbs.db"]);
const MINIFIED_BUNDLE_RE = /\.(?:min|bundle)\.(?:js|mjs|cjs|css)$/i;
const CI_CONFIG_ROOTS = new Set([".github", ".gitlab", ".circleci", ".buildkite"]);
const CI_SKIP_DIRS = new Set([...VCS_DIRS, "node_modules", "__pycache__", "venv", ".venv", ".tox", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".cache", ".parcel-cache", ".turbo", ".graph", ".plexer"]);

export function isSecretFile(pathOrName) {
    if (!pathOrName || typeof pathOrName !== "string") return false;
    const base = basename(toPosixPath(pathOrName));
    return Boolean(base && !ENV_TEMPLATE_FILE_RE.test(base) && (SECRET_FILE_RE.test(base) || SECRET_EXT_RE.test(base)));
}

export const isMinifiedBundle = (p) => typeof p === "string" && MINIFIED_BUNDLE_RE.test(p);

const isPlexerInternalPath = (rel) =>
    rel === "plexer/.graph" || rel.startsWith("plexer/.graph/") || rel === "plexer/.cache" || rel.startsWith("plexer/.cache/")
    || rel.includes("/plexer/.graph/") || rel.includes("/plexer/.cache/");

function gitignoreGlobToRegexBody(pattern) {
    let rx = "";
    for (let i = 0; i < pattern.length; ) {
        if (pattern.slice(i, i + 4) === "/**/") { rx += "(?:/.+/|/)"; i += 4; }
        else if (i === 0 && pattern.slice(0, 3) === "**/") { rx += "(?:.+/)?"; i += 3; }
        else if (i + 3 === pattern.length && pattern.slice(i) === "/**") { rx += "(?:/.*)?"; i += 3; }
        else if (pattern.slice(i, i + 2) === "**") { rx += ".*"; i += 2; }
        else if (pattern[i] === "*") { rx += "[^/]*"; i++; }
        else if (pattern[i] === "?") { rx += "[^/]"; i++; }
        else { rx += pattern[i++].replace(/[.+^${}()|[\]\\]/g, "\\$&"); }
    }
    return rx;
}

function compileGitignoreText(raw) {
    const rules = [];
    for (const rawLine of raw.split(/\r?\n/)) {
        const line = rawLine.replace(/(?<!\\)[ \t]+$/, "");
        if (!line || line.startsWith("#")) continue;
        let body = line, negated = false;
        if (body.startsWith("!")) { negated = true; body = body.slice(1); }
        else if (body.startsWith("\\#") || body.startsWith("\\!")) body = body.slice(1);
        body = body.replace(/^\\ /, " ").trim();
        if (!body) continue;
        const dirOnly = body.endsWith("/");
        if (dirOnly) body = body.slice(0, -1);
        const anchored = body.startsWith("/");
        if (anchored) body = body.slice(1);
        const hasSlash = anchored || body.includes("/");
        if (!body) continue;
        try { rules.push({ negated, hasSlash, dirOnly, re: new RegExp(`^${gitignoreGlobToRegexBody(body)}$`) }); }
        catch { /* skip invalid glob */ }
    }
    return rules;
}

function applyGitignoreRulesToRel(relFromScope, baseName, isDir, rules) {
    let ignored = null;
    for (const r of rules) {
        if (r.dirOnly && !isDir) continue;
        if (r.hasSlash ? r.re.test(relFromScope) : r.re.test(baseName)) ignored = !r.negated;
    }
    return ignored;
}

export function createGitignoreMatcher(absRoot) {
    const rulesByDir = new Map();
    const loadDirRules = (relDir) => {
        const cached = rulesByDir.get(relDir);
        if (cached !== undefined) return cached;
        const p = relDir ? join(absRoot, relDir, ".gitignore") : join(absRoot, ".gitignore");
        const raw = existsSync(p) ? tryReadFileSync(p, "utf8") : null;
        const rules = raw ? compileGitignoreText(raw) : [];
        rulesByDir.set(relDir, rules);
        return rules;
    };
    const isDirectIgnored = (relPosixPath, isDir = false) => {
        const clean = toPosixPath(relPosixPath).replace(/^\.\//, "").replace(/\/+$/, "");
        if (!clean || clean === ".") return false;
        const parts = clean.split("/");
        const baseName = parts[parts.length - 1];
        let ignored = false;
        const rootRules = loadDirRules("");
        if (rootRules.length > 0) { const m = applyGitignoreRulesToRel(clean, baseName, isDir, rootRules); if (m !== null) ignored = m; }
        let scope = "";
        for (let i = 0; i < parts.length - 1; i++) {
            scope = scope ? `${scope}/${parts[i]}` : parts[i];
            const scopeRules = loadDirRules(scope);
            if (scopeRules.length === 0) continue;
            const m = applyGitignoreRulesToRel(parts.slice(i + 1).join("/"), baseName, isDir, scopeRules);
            if (m !== null) ignored = m;
        }
        return ignored;
    };
    const isIgnored = (relPosixPath, isDir = false) => {
        const clean = toPosixPath(relPosixPath).replace(/^\.\//, "").replace(/\/+$/, "");
        if (!clean || clean === ".") return false;
        const parts = clean.split("/");
        let prefix = "";
        for (let i = 0; i < parts.length - 1; i++) {
            prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
            if (isDirectIgnored(prefix, true)) return true;
        }
        return isDirectIgnored(clean, isDir);
    };
    return { isIgnored };
}

export function normalizeWalkIncludes(includes, extraExactFiles = null) {
    if (includes?._normalized === true && !extraExactFiles) return includes;
    const pre = includes?._normalized ? includes : null;
    const bareNames = new Set(pre ? pre.bareNames : []);
    const pathPrefixes = new Set(pre ? pre.pathPrefixes : []);
    const exactFiles = new Set(pre ? pre.exactFiles : []);
    const ancestorDirs = new Set(pre ? pre.ancestorDirs : []);
    const add = (raw, isExact = false) => {
        if (typeof raw !== "string") return;
        const norm = toPosixPath(raw).trim().replace(/^\.\//, "").replace(/\/+$/, "");
        if (!norm || norm === "." || norm === ".." || norm.startsWith("../") || norm.startsWith("..\\") || isAbsolute(norm)) return;
        if (isExact) exactFiles.add(norm);
        else if (norm.includes("/")) pathPrefixes.add(norm);
        else { bareNames.add(norm); return; }
        const parts = norm.split("/").filter(Boolean);
        for (let i = 1; i < parts.length; i++) ancestorDirs.add(parts.slice(0, i).join("/"));
    };
    if (includes && !includes._normalized) {
        if (includes instanceof Set || Array.isArray(includes)) for (const e of includes) add(e, false);
        else if (typeof includes === "object") {
            for (const e of includes.bareNames ?? []) add(e, false);
            for (const e of includes.pathPrefixes ?? includes.includePrefixes ?? []) add(e, false);
            for (const e of includes.exactFiles ?? []) add(e, true);
        }
    }
    for (const f of extraExactFiles ?? []) add(f, true);
    return { _normalized: true, bareNames, pathPrefixes: [...pathPrefixes].sort((a, b) => b.length - a.length || a.localeCompare(b)), exactFiles, ancestorDirs };
}

function findMatchingIncludePrefix(rel, norm) {
    for (const p of norm?.pathPrefixes ?? []) if (rel === p || rel.startsWith(`${p}/`)) return p;
    return null;
}

function shouldSkipDirSegment(name, bareNames, parentSegments = null) {
    if (VCS_DIRS.has(name)) return true;
    if (bareNames?.has(name)) return false;
    if (parentSegments?.length > 0 && CI_CONFIG_ROOTS.has(parentSegments[0])) return CI_SKIP_DIRS.has(name);
    return SKIP_DIRS.has(name);
}

function isSkippedAfterIncludePrefix(rel, matched, norm, isDir) {
    if (rel === matched) return false;
    const pSegs = matched.split("/").filter(Boolean), tSegs = rel.slice(matched.length + 1).split("/").filter(Boolean);
    const tDirs = isDir ? tSegs : tSegs.slice(0, -1);
    return tDirs.some((seg, i) => shouldSkipDirSegment(seg, norm.bareNames, [...pSegs, ...tDirs.slice(0, i)]));
}

export function dirVisitMode(relDirPosix, dirName, includes, parentMode = "include") {
    const norm = normalizeWalkIncludes(includes);
    const cleanRel = toPosixPath(relDirPosix || "").replace(/^\.\//, "").replace(/\/+$/, "");
    if (VCS_DIRS.has(dirName) || (cleanRel && isPlexerInternalPath(cleanRel))) return "skip";
    const matched = cleanRel ? findMatchingIncludePrefix(cleanRel, norm) : null;
    if (matched) return isSkippedAfterIncludePrefix(cleanRel, matched, norm, true) ? "skip" : "include";
    if (cleanRel && norm.ancestorDirs.has(cleanRel)) return "traverse";
    if (parentMode === "traverse") return "skip";
    const relSegs = cleanRel ? cleanRel.split("/").filter(Boolean) : [];
    return shouldSkipDirSegment(dirName, norm.bareNames, relSegs.length > 1 ? relSegs.slice(0, -1) : null) ? "skip" : "include";
}

export function shouldSkipDir(name, includes, relPath = null) {
    const norm = normalizeWalkIncludes(includes);
    return relPath ? dirVisitMode(relPath, name, norm) === "skip" : shouldSkipDirSegment(name, norm.bareNames);
}

function canonicalWalkRoot(dir) {
    const abs = resolve(dir);
    const st = tryLstatSync(abs);
    if (!st?.isSymbolicLink()) return abs;
    let real;
    try { real = realpathSync(abs); } catch (err) {
        throw new Error(`${err?.code === "ELOOP" ? "symbolic link loop" : "broken symbolic link"}: ${abs}`);
    }
    const realSt = tryStatSync(real);
    if (!realSt) throw new Error(`broken symbolic link: ${abs}`);
    return realSt.isDirectory() ? real : abs;
}

const recentStatCache = new Map();
export function takeCachedStat(abs) {
    const s = recentStatCache.get(abs);
    if (s) { recentStatCache.delete(abs); return s; }
    return null;
}

function isIndexableFile(abs) {
    const stat = tryLstatSync(abs);
    if (!stat?.isFile() || stat.size > MAX_FILE_BYTES) return false;
    recentStatCache.set(abs, { size: stat.size, mtimeMs: stat.mtimeMs });
    return true;
}

function skippedPath(path, includes, isDir = false) {
    const posix = toPosixPath(path).replace(/^\.\//, "");
    if (!posix) return false;
    if (isMinifiedBundle(posix) || isPlexerInternalPath(posix)) return true;
    const norm = normalizeWalkIncludes(includes);
    const segs = posix.split("/").filter(Boolean);
    const lastSeg = segs[segs.length - 1] || "";
    const dirSegs = isDir ? segs : segs.slice(0, -1);
    if ((!isDir && (isSecretFile(lastSeg) || OS_JUNK_FILES.has(lastSeg))) || dirSegs.some((s) => VCS_DIRS.has(s))) return true;
    if (!isDir && norm.exactFiles.has(posix)) return false;
    const matched = findMatchingIncludePrefix(posix, norm);
    if (matched) return isSkippedAfterIncludePrefix(posix, matched, norm, isDir);
    if (isDir && norm.ancestorDirs.has(posix)) return false;
    return dirSegs.some((seg, i) => shouldSkipDirSegment(seg, norm.bareNames, dirSegs.slice(0, i)));
}

function gitVisibleFiles(dir, includes, opts = {}, traversal) {
    const root = resolve(dir);
    const norm = normalizeWalkIncludes(includes);
    if (opts.followSubmodules !== true && opts.followNestedRepos !== true) {
        const stdout = git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--"]);
        if (stdout === null) return null;
        const out = [];
        for (const rel of stdout.split("\0")) {
            if (!rel || skippedPath(rel, norm, false)) continue;
            const abs = resolve(root, rel);
            if (isIndexableFile(abs)) out.push(abs);
        }
        return out;
    }
    const state = traversal ?? { topRoot: root, activeRoots: new Set() };
    const rootKey = process.platform === "win32" ? root.toLowerCase() : root;
    if (state.activeRoots.has(rootKey)) return [];
    state.activeRoots.add(rootKey);
    const stdout = git(root, ["ls-files", "-t", "--stage", "--cached", "--others", "--exclude-standard", "-z", "--"]);
    if (stdout === null) { state.activeRoots.delete(rootKey); return null; }
    const entries = new Map();
    for (const rec of stdout.split("\0")) {
        if (rec.length < 2 || rec[1] !== " ") continue;
        const body = rec.slice(2);
        let rel, gitlink = false, nested = false;
        if (rec[0] === "?") { nested = body.endsWith("/"); rel = nested ? body.slice(0, -1) : body; }
        else { const tab = body.indexOf("\t"); if (tab === -1) continue; gitlink = body.startsWith("160000 "); rel = body.slice(tab + 1); }
        if (!rel) continue;
        const prior = entries.get(rel);
        entries.set(rel, { gitlink: gitlink || prior?.gitlink === true, nested: nested || prior?.nested === true });
    }
    const out = new Set();
    for (const [rel, ent] of entries) {
        const abs = resolve(root, rel);
        const relFromTop = relative(state.topRoot, abs);
        if (skippedPath(relFromTop, norm, Boolean(ent.gitlink || ent.nested))) continue;
        if ((ent.gitlink && opts.followSubmodules === true) || (ent.nested && opts.followNestedRepos === true)) {
            if (!existsSync(join(abs, ".git"))) continue;
            const child = gitVisibleFiles(abs, norm, opts, state) ?? walkFilesystem(abs, norm, state.topRoot, toPosixPath(relFromTop));
            for (const f of child) out.add(f);
        } else if (isIndexableFile(abs)) out.add(abs);
    }
    state.activeRoots.delete(rootKey);
    return [...out].sort();
}

function walkFilesystem(dir, includes, rootDir = dir, relDir = "", parentMode = "include", gitignore = null) {
    const norm = normalizeWalkIncludes(includes);
    const matcher = gitignore ?? createGitignoreMatcher(rootDir);
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
    const out = [];
    for (const ent of entries) {
        const full = join(dir, ent.name);
        const childRel = relDir ? `${relDir}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
            const mode = dirVisitMode(childRel, ent.name, norm, parentMode);
            if (mode === "skip") continue;
            const exp = mode === "traverse" || norm.bareNames.has(ent.name) || Boolean(findMatchingIncludePrefix(childRel, norm));
            if (!exp && matcher.isIgnored(childRel, true)) continue;
            out.push(...walkFilesystem(full, norm, rootDir, childRel, mode, matcher));
        } else if (ent.isFile()) {
            if (isSecretFile(ent.name) || OS_JUNK_FILES.has(ent.name) || isMinifiedBundle(ent.name)) continue;
            if (parentMode === "traverse" && !norm.exactFiles.has(childRel)) continue;
            const exp = norm.exactFiles.has(childRel) || Boolean(findMatchingIncludePrefix(childRel, norm));
            if (!exp && matcher.isIgnored(childRel, false)) continue;
            const st = tryStatSync(full);
            if (st && st.size <= MAX_FILE_BYTES) { recentStatCache.set(full, { size: st.size, mtimeMs: st.mtimeMs }); out.push(full); }
        }
    }
    return out;
}

export function walkDir(dir, includes, opts = {}) {
    recentStatCache.clear();
    const requested = resolve(dir);
    const root = canonicalWalkRoot(requested);
    const files = gitVisibleFiles(root, includes, opts) ?? walkFilesystem(root, includes);
    if (requested === root) return files;
    const out = [];
    for (const abs of files) {
        const rel = relative(root, abs);
        if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
        const mapped = join(requested, rel);
        const st = recentStatCache.get(abs);
        if (st) { recentStatCache.delete(abs); recentStatCache.set(mapped, st); }
        out.push(mapped);
    }
    return out;
}

const graphCacheClearers = new Set();
export const registerGraphCacheClearer = (fn) => { if (typeof fn === "function") graphCacheClearers.add(fn); };
export const runGraphCacheClearers = (outDir, opts) => { for (const clear of graphCacheClearers) clear(outDir, opts); };

export function readJson(p) {
    try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; }
}

export function resolveGitDirPath(root) {
    if (!root || typeof root !== "string") return null;
    const dot = join(root, ".git");
    const st = tryLstatSync(dot);
    if (!st || st.isSymbolicLink()) return null;
    if (st.isDirectory()) return dot;
    if (!st.isFile()) return null;
    const line = tryReadFileSync(dot, "utf8")?.split(/\r?\n/).find((l) => l.startsWith("gitdir:"));
    const target = line?.slice(7).trim();
    if (!target) return null;
    const gitdir = isAbsolute(target) ? target : resolve(root, target);
    return tryStatSync(gitdir)?.isDirectory() ? gitdir : null;
}

export function resolveGitExcludePath(root) {
    return tryFsCall(null, () => {
        const dot = join(root, ".git"), gitdir = resolveGitDirPath(root);
        if (!gitdir) return null;
        if (gitdir === dot) return join(dot, "info", "exclude");
        const commondirFile = join(gitdir, "commondir");
        if (existsSync(commondirFile)) {
            const rel = readFileSync(commondirFile, "utf8").trim();
            const common = rel ? (isAbsolute(rel) ? rel : resolve(gitdir, rel)) : null;
            if (common && basename(common) === ".git" && tryStatSync(common)?.isDirectory() && basename(dirname(gitdir)) === "worktrees"
                && realpathSync(join(common, "worktrees", basename(gitdir))) === realpathSync(gitdir)) {
                return join(common, "info", "exclude");
            }
        }
        const relToRoot = relative(realpathSync(resolve(root)), realpathSync(gitdir));
        return relToRoot && relToRoot !== ".." && !relToRoot.startsWith("../") && !relToRoot.startsWith("..\\") && !isAbsolute(relToRoot) ? join(gitdir, "info", "exclude") : null;
    });
}

const hasIgnoreLine = (content, bareDir, entry) => content.split(/\r?\n/).some((l) => { const v = l.trim(); return v === entry || v === `${bareDir}/` || v === bareDir; });

export function appendGitignoreEntry(root, bareDir, note) {
    const entry = `/${bareDir}/`;
    const gi = tryReadFileSync(join(root, ".gitignore"), "utf8");
    if (gi !== null && hasIgnoreLine(gi, bareDir, entry)) return;
    const excludePath = resolveGitExcludePath(root);
    if (!excludePath) return;
    const current = tryReadFileSync(excludePath, "utf8") ?? "";
    if (hasIgnoreLine(current, bareDir, entry)) return;
    const gap = current === "" ? "" : current.endsWith("\n") ? "\n" : "\n\n";
    tryFsCall(null, () => { mkdirSync(dirname(excludePath), { recursive: true }); writeFileSync(excludePath, `${current}${gap}# ${note}\n${entry}\n`); });
}

export function lruMapSet(map, key, value, maxSize) {
    if (map.has(key)) map.delete(key);
    else if (map.size >= maxSize) { const oldest = map.keys().next().value; if (oldest !== undefined) map.delete(oldest); }
    map.set(key, value);
}
