/**
 * Filesystem walking used by `init`/`check` to enumerate a repo's source files.
 */
import { closeSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { git } from "./git.js";
import { isLexicallyWithin, toPosixPath } from "./paths.js";

/** Resolve symlinks with `resolve(p)` fallback when the target does not exist. */
export function tryRealpath(p) {
    if (!p || typeof p !== "string")
        return null;
    try {
        return realpathSync(p);
    }
    catch {
        return resolve(p);
    }
}

/** True when `candidatePath` resides inside (or matches) `allowedRoot` after realpath resolution. */
export function isWithinRoot(candidatePath, allowedRoot, opts = {}) {
    if (!candidatePath || !allowedRoot)
        return false;
    const base = tryRealpath(allowedRoot);
    const target = tryRealpath(candidatePath);
    if (!base || !target)
        return false;
    return isLexicallyWithin(base, target, opts);
}
/** Safe directory-existence check (`false` on absent or non-directory paths). */
export function dirExists(p) {
    return Boolean(tryStatSync(p)?.isDirectory());
}

/** File-level node kinds materialized in `graph_nodes` (shared with `plexer viz`). */
export const FILE_NODE_KINDS = new Set(["file", "doc", "manifest", "workflow", "web", "asset", "config", "other"]);

/** Non-code file node kinds materialized via artifact/file-catalog persistence. */
export const NON_CODE_FILE_NODE_KINDS = new Set(["doc", "manifest", "workflow", "web", "asset", "config", "other"]);

/** True when a graph node represents a file or non-code artifact rather than a code symbol. */
export function isFileLikeNode(node) {
    return Boolean(node && (FILE_NODE_KINDS.has(node.kind) || node.artifact === true));
}

/** Close a file descriptor without throwing on already-closed or bad FDs. */
export function tryCloseSync(fd) {
    if (typeof fd !== "number" || fd < 0)
        return false;
    try {
        closeSync(fd);
        return true;
    }
    catch (err) {
        if (err && typeof err === "object" && "code" in err)
            return false;
        throw err;
    }
}

/** Unlink a path, returning `false` on filesystem errors (`ENOENT`, `EPERM`, etc.). */
export function tryUnlinkSync(filePath) {
    if (!filePath || typeof filePath !== "string")
        return false;
    try {
        unlinkSync(filePath);
        return true;
    }
    catch (err) {
        if (err && typeof err === "object" && "code" in err)
            return false;
        throw err;
    }
}

/** Remove a file or directory, returning `false` on filesystem errors. */
export function tryRmSync(targetPath, opts = { force: true }) {
    if (!targetPath || typeof targetPath !== "string")
        return false;
    try {
        rmSync(targetPath, opts);
        return true;
    }
    catch (err) {
        if (err && typeof err === "object" && "code" in err)
            return false;
        throw err;
    }
}

/** Stat a path, returning `null` when absent or inaccessible. */
export function tryStatSync(targetPath) {
    if (!targetPath || typeof targetPath !== "string")
        return null;
    try {
        return statSync(targetPath);
    }
    catch (err) {
        if (err && typeof err === "object" && "code" in err)
            return null;
        throw err;
    }
}

/** Lstat a path, returning `null` when absent or inaccessible. */
export function tryLstatSync(targetPath) {
    if (!targetPath || typeof targetPath !== "string")
        return null;
    try {
        return lstatSync(targetPath);
    }
    catch (err) {
        if (err && typeof err === "object" && "code" in err)
            return null;
        throw err;
    }
}

/** Read a UTF-8 file, returning `null` when absent or unreadable. */
export function tryReadFileSync(filePath, encoding = "utf8") {
    if (!filePath || typeof filePath !== "string")
        return null;
    try {
        return readFileSync(filePath, encoding);
    }
    catch (err) {
        if (err && typeof err === "object" && "code" in err)
            return null;
        throw err;
    }
}

/** Write UTF-8 text via a sibling temp file and atomic rename, cleaning up on failure. */
export function writeFileAtomic(absPath, content) {
    const tmp = `${absPath}.plexer-tmp-${process.pid}-${Date.now()}`;
    try {
        writeFileSync(tmp, content, "utf8");
        renameSync(tmp, absPath);
    }
    catch (err) {
        tryUnlinkSync(tmp);
        throw err;
    }
}

/** VCS metadata directories that are always skipped regardless of includes. */
export const VCS_DIRS = new Set([".git", ".hg", ".svn"]);

/** Directories that are VCS internals, dependencies, build outputs, or tool caches. */
export const SKIP_DIRS = new Set([
    // VCS internals
    ".git",
    ".hg",
    ".svn",
    // Dependencies, build outputs, and tool caches
    "node_modules",
    "dist",
    "build",
    "_build",
    "out",
    "target",
    "vendor",
    "coverage",
    "__pycache__",
    "venv",
    ".venv",
    ".tox",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".astro",
    ".cache",
    ".parcel-cache",
    ".turbo",
    ".gradle",
    ".terraform",
    ".dart_tool",
    ".zig-cache",
    "zig-out",
    ".stack-work",
    ".cabal-newstyle",
    ".graph",
    ".plexer",
]);

const ENV_TEMPLATE_FILE_RE = /^\.env\.(?:example|sample|template|defaults|dist|schema)$/i;
const SECRET_FILE_RE = /^(?:\.env(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.htpasswd)$/i;
const SECRET_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore)$/i;
const OS_JUNK_FILES = new Set([".DS_Store", "Thumbs.db"]);
const MINIFIED_BUNDLE_RE = /\.(?:min|bundle)\.(?:js|mjs|cjs|css)$/i;

/** True when `pathOrName` is a secret/credential file (`.env`, `.env.local`, `*.pem`, `*.key`, `id_rsa*`, etc.). */
export function isSecretFile(pathOrName) {
    if (!pathOrName || typeof pathOrName !== "string")
        return false;
    const base = basename(toPosixPath(pathOrName));
    if (!base || ENV_TEMPLATE_FILE_RE.test(base))
        return false;
    return SECRET_FILE_RE.test(base) || SECRET_EXT_RE.test(base);
}

/** True when `pathOrName` is a minified JS/CSS bundle. */
export function isMinifiedBundle(pathOrName) {
    return typeof pathOrName === "string" && MINIFIED_BUNDLE_RE.test(pathOrName);
}

function isPlexerInternalPath(relPosix) {
    return (
        relPosix === "plexer/.graph" ||
        relPosix.startsWith("plexer/.graph/") ||
        relPosix === "plexer/.cache" ||
        relPosix.startsWith("plexer/.cache/") ||
        relPosix.includes("/plexer/.graph/") ||
        relPosix.includes("/plexer/.cache/")
    );
}

function gitignoreGlobToRegexBody(pattern) {
    let rx = "";
    let i = 0;
    while (i < pattern.length) {
        if (pattern.slice(i, i + 4) === "/**/") {
            rx += "(?:/.+/|/)";
            i += 4;
        }
        else if (i === 0 && pattern.slice(0, 3) === "**/") {
            rx += "(?:.+/)?";
            i += 3;
        }
        else if (i + 3 === pattern.length && pattern.slice(i) === "/**") {
            rx += "(?:/.*)?";
            i += 3;
        }
        else if (pattern.slice(i, i + 2) === "**") {
            rx += ".*";
            i += 2;
        }
        else if (pattern[i] === "*") {
            rx += "[^/]*";
            i += 1;
        }
        else if (pattern[i] === "?") {
            rx += "[^/]";
            i += 1;
        }
        else {
            rx += pattern[i].replace(/[.+^${}()|[\]\\]/g, "\\$&");
            i += 1;
        }
    }
    return rx;
}

function compileGitignoreText(raw) {
    const rules = [];
    for (const rawLine of raw.split(/\r?\n/)) {
        const line = rawLine.replace(/(?<!\\)[ \t]+$/, "");
        if (!line || line.startsWith("#"))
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
        const dirOnly = body.endsWith("/");
        if (dirOnly)
            body = body.slice(0, -1);
        const anchored = body.startsWith("/");
        if (anchored)
            body = body.slice(1);
        const hasSlash = anchored || body.includes("/");
        if (!body)
            continue;
        try {
            const re = new RegExp(`^${gitignoreGlobToRegexBody(body)}$`);
            rules.push({ negated, hasSlash, dirOnly, re });
        }
        catch {
            /* skip invalid glob */
        }
    }
    return rules;
}

function applyGitignoreRulesToRel(relFromScope, baseName, isDir, rules) {
    let ignored = null;
    for (let i = 0; i < rules.length; i++) {
        const r = rules[i];
        if (r.dirOnly && !isDir)
            continue;
        const matched = r.hasSlash ? r.re.test(relFromScope) : r.re.test(baseName);
        if (matched)
            ignored = !r.negated;
    }
    return ignored;
}

/**
 * Hierarchical `.gitignore` matcher honoring `.gitignore` files at any nesting depth.
 */
export function createGitignoreMatcher(absRoot) {
    const rulesByDir = new Map();

    const loadDirRules = (relDir) => {
        const cached = rulesByDir.get(relDir);
        if (cached !== undefined)
            return cached;
        const p = relDir ? join(absRoot, relDir, ".gitignore") : join(absRoot, ".gitignore");
        let rules = [];
        if (existsSync(p)) {
            try {
                rules = compileGitignoreText(readFileSync(p, "utf8"));
            }
            catch {
                rules = [];
            }
        }
        rulesByDir.set(relDir, rules);
        return rules;
    };

    const isDirectIgnored = (relPosixPath, isDir = false) => {
        const clean = toPosixPath(relPosixPath).replace(/^\.\//, "").replace(/\/+$/, "");
        if (!clean || clean === ".")
            return false;
        const parts = clean.split("/");
        const baseName = parts[parts.length - 1];
        let ignored = false;

        const rootRules = loadDirRules("");
        if (rootRules.length > 0) {
            const m = applyGitignoreRulesToRel(clean, baseName, isDir, rootRules);
            if (m !== null)
                ignored = m;
        }

        let scope = "";
        for (let i = 0; i < parts.length - 1; i++) {
            scope = scope ? `${scope}/${parts[i]}` : parts[i];
            const scopeRules = loadDirRules(scope);
            if (scopeRules.length === 0)
                continue;
            const subRel = parts.slice(i + 1).join("/");
            const m = applyGitignoreRulesToRel(subRel, baseName, isDir, scopeRules);
            if (m !== null)
                ignored = m;
        }
        return ignored;
    };

    const isIgnored = (relPosixPath, isDir = false) => {
        const clean = toPosixPath(relPosixPath).replace(/^\.\//, "").replace(/\/+$/, "");
        if (!clean || clean === ".")
            return false;
        const parts = clean.split("/");
        let prefix = "";
        for (let i = 0; i < parts.length - 1; i++) {
            prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
            if (isDirectIgnored(prefix, true))
                return true;
        }
        return isDirectIgnored(clean, isDir);
    };

    return { isIgnored };
}

/** Files above this size are generated/vendored in practice, not hand-written code. */
export const MAX_FILE_BYTES = 1_000_000;
function appendNormalizedWalkEntry(raw, isExact, bareNames, pathPrefixes, exactFiles, ancestorDirs) {
    if (typeof raw !== "string") return;
    const norm = toPosixPath(raw).trim().replace(/^\.\//, "").replace(/\/+$/, "");
    if (!norm || norm === "." || norm.startsWith("..") || isAbsolute(norm)) return;
    if (isExact) exactFiles.add(norm);
    else if (norm.includes("/")) pathPrefixes.add(norm);
    else { bareNames.add(norm); return; }
    const parts = norm.split("/").filter(Boolean);
    for (let i = 1; i < parts.length; i++) ancestorDirs.add(parts.slice(0, i).join("/"));
}

function seedWalkIncludeSets(includes) {
    const pre = includes?._normalized ? includes : null;
    return {
        bareNames: new Set(pre ? pre.bareNames : []),
        pathPrefixes: new Set(pre ? pre.pathPrefixes : []),
        exactFiles: new Set(pre ? pre.exactFiles : []),
        ancestorDirs: new Set(pre ? pre.ancestorDirs : []),
    };
}

function ingestUnnormalizedWalkIncludes(includes, addEntry) {
    if (!includes || includes._normalized) return;
    if (includes instanceof Set || Array.isArray(includes)) {
        for (const entry of includes) addEntry(entry, false);
        return;
    }
    if (typeof includes !== "object") return;
    for (const entry of includes.bareNames ?? []) addEntry(entry, false);
    for (const entry of includes.pathPrefixes ?? includes.includePrefixes ?? []) addEntry(entry, false);
    for (const entry of includes.exactFiles ?? []) addEntry(entry, true);
}

/** Normalize bare names, relative directory prefixes, and exact files into a shared walk filter. */
export function normalizeWalkIncludes(includes, extraExactFiles = null) {
    if (includes?._normalized === true && !extraExactFiles) return includes;
    const { bareNames, pathPrefixes, exactFiles, ancestorDirs } = seedWalkIncludeSets(includes);
    const addEntry = (raw, isExact = false) => appendNormalizedWalkEntry(raw, isExact, bareNames, pathPrefixes, exactFiles, ancestorDirs);
    ingestUnnormalizedWalkIncludes(includes, addEntry);
    for (const f of extraExactFiles ?? []) addEntry(f, true);
    const sortedPrefixes = [...pathPrefixes].sort((a, b) => b.length - a.length || a.localeCompare(b));
    return { _normalized: true, bareNames, pathPrefixes: sortedPrefixes, exactFiles, ancestorDirs };
}

function findMatchingIncludePrefix(relPosixPath, normIncludes) {
    if (!normIncludes || normIncludes.pathPrefixes.length === 0)
        return null;
    for (const prefix of normIncludes.pathPrefixes) {
        if (relPosixPath === prefix || relPosixPath.startsWith(`${prefix}/`))
            return prefix;
    }
    return null;
}

/**
 * Determine how a directory `relDirPosix` should be visited during traversal:
 *   - `"include"`: walk normally (dir itself and non-skipped descendants)
 *   - `"traverse"`: descend only toward deeper mounted children or `exactFiles`
 *   - `"skip"`: prune directory completely
 */
export function dirVisitMode(relDirPosix, dirName, includes, parentMode = "include") {
    const norm = normalizeWalkIncludes(includes);
    const cleanRel = toPosixPath(relDirPosix || "").replace(/^\.\//, "").replace(/\/+$/, "");
    if (VCS_DIRS.has(dirName) || (cleanRel && isPlexerInternalPath(cleanRel)))
        return "skip";
    const matchedPrefix = cleanRel ? findMatchingIncludePrefix(cleanRel, norm) : null;
    if (matchedPrefix) {
        if (cleanRel === matchedPrefix)
            return "include";
        const tail = cleanRel.slice(matchedPrefix.length + 1);
        const prefixSegs = matchedPrefix.split("/").filter(Boolean);
        const tailSegs = tail.split("/").filter(Boolean);
        const hasSkippedTail = tailSegs.some((seg, i) => shouldSkipDirSegment(seg, norm.bareNames, [...prefixSegs, ...tailSegs.slice(0, i)]));
        return hasSkippedTail ? "skip" : "include";
    }
    if (cleanRel && norm.ancestorDirs.has(cleanRel))
        return "traverse";
    if (parentMode === "traverse")
        return "skip";
    const relSegs = cleanRel ? cleanRel.split("/").filter(Boolean) : [];
    const parentSegs = relSegs.length > 1 ? relSegs.slice(0, -1) : null;
    return shouldSkipDirSegment(dirName, norm.bareNames, parentSegs) ? "skip" : "include";
}

const CI_CONFIG_ROOTS = new Set([".github", ".gitlab", ".circleci", ".buildkite"]);
const CI_SKIP_DIRS = new Set([
    ...VCS_DIRS,
    "node_modules",
    "__pycache__",
    "venv",
    ".venv",
    ".tox",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".cache",
    ".parcel-cache",
    ".turbo",
    ".graph",
    ".plexer",
]);

function shouldSkipDirSegment(name, bareNames, parentSegments = null) {
    if (VCS_DIRS.has(name))
        return true;
    if (bareNames?.has(name))
        return false;
    if (parentSegments && parentSegments.length > 0 && CI_CONFIG_ROOTS.has(parentSegments[0]))
        return CI_SKIP_DIRS.has(name);
    return SKIP_DIRS.has(name);
}

/**
 * Whether a directory named `name` should be skipped when walking a repo tree:
 * VCS internals (`.git`, `.hg`, `.svn`), build/dependency/tool caches in {@link SKIP_DIRS}
 * not named in `includes`, or `plexer/.graph`/`plexer/.cache`. Repo config/CI/meta
 * dotfiles (`.github`, `.gitlab`, `.circleci`, `.husky`, `.vscode`, ...) are allowed.
 */
export function shouldSkipDir(name, includes, relPath = null) {
    const norm = normalizeWalkIncludes(includes);
    if (relPath) {
        return dirVisitMode(relPath, name, norm) === "skip";
    }
    return shouldSkipDirSegment(name, norm.bareNames);
}
/**
 * Directory `walkDir` actually enumerates.
 *
 * `path.resolve` does not follow a symlink, and git discovers the repo from the
 * child cwd. Unwrap a symlink-to-directory once so the walk runs inside the
 * target. Ordinary directories stay as `resolve(dir)` — not `realpath` — so a
 * macOS `/var/folders/…` scratch path is the path the caller handed us.
 *
 * A broken symlink throws instead of the `scandir ENOENT` `readdirSync` would
 * raise after git fails. Internal symlink policy is not decided here.
 */
function canonicalWalkRoot(dir) {
    const abs = resolve(dir);
    let st;
    try {
        st = lstatSync(abs);
    }
    catch {
        return abs;
    }
    if (!st.isSymbolicLink())
        return abs;
    let real;
    try {
        real = realpathSync(abs);
    }
    catch (err) {
        const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
        if (code === "ELOOP")
            throw new Error(`symbolic link loop: ${abs}`);
        throw new Error(`broken symbolic link: ${abs}`);
    }
    let realSt;
    try {
        realSt = statSync(real);
    }
    catch {
        throw new Error(`broken symbolic link: ${abs}`);
    }
    if (!realSt.isDirectory())
        return abs;
    return real;
}
function escapedCanonical(canonical, abs) {
    const rel = relative(canonical, abs);
    return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}
const recentStatCache = new Map();
/** Consume a stat entry captured during the most recent {@link walkDir} pass. */
export function takeCachedStat(abs) {
    const s = recentStatCache.get(abs);
    if (s) {
        recentStatCache.delete(abs);
        return s;
    }
    return null;
}
/** Keep emitted paths on the requested root so relative paths stay stable. */
function remapWalkPaths(requested, canonical, files) {
    if (requested === canonical)
        return files;
    const out = [];
    for (const abs of files) {
        if (escapedCanonical(canonical, abs))
            continue;
        const rel = relative(canonical, abs);
        if (rel === "")
            continue;
        const mapped = join(requested, rel);
        const st = recentStatCache.get(abs);
        if (st) {
            recentStatCache.delete(abs);
            recentStatCache.set(mapped, st);
        }
        out.push(mapped);
    }
    return out;
}
/**
 * Recursively list source files under `dir`. A directory symlink as the *input
 * root* is unwrapped once ({@link canonicalWalkRoot}); emitted paths are remapped
 * onto the caller-facing root so `relPosix` stays `src/foo.ts` rather than a
 * `../` escape through the physical path (macOS `/tmp` → `/private/tmp`).
 * Symlinks *inside* the tree are not followed: git still `lstat`s each listed
 * path, and the filesystem walk still requires `Dirent.isFile` / `isDirectory`.
 */
export function walkDir(dir, includes, opts = {}) {
    recentStatCache.clear();
    const requested = resolve(dir);
    const root = canonicalWalkRoot(requested);
    const files = gitVisibleFiles(root, includes, opts) ?? walkFilesystem(root, includes);
    return remapWalkPaths(requested, root, files);
}
/** Git's canonical working-tree file set, relative to `dir`. Tracked files are
 * deliberately included even when a later ignore rule matches them; `.gitignore`
 * only controls untracked files in Git, and plexer follows the same contract. */
function parseGitStageEntries(stdout) {
    const entries = new Map();
    for (const record of stdout.split("\0")) {
        if (!record || record.length < 2 || record[1] !== " ") continue;
        const tag = record[0];
        const body = record.slice(2);
        let rel;
        let gitlink = false;
        let nested = false;
        if (tag === "?") {
            nested = body.endsWith("/");
            rel = nested ? body.slice(0, -1) : body;
        } else {
            const tab = body.indexOf("\t");
            if (tab === -1) continue;
            gitlink = body.startsWith("160000 ");
            rel = body.slice(tab + 1);
        }
        if (!rel) continue;
        const prior = entries.get(rel);
        entries.set(rel, {
            gitlink: gitlink || prior?.gitlink === true,
            nested: nested || prior?.nested === true,
        });
    }
    return entries;
}

function collectGitStageFiles(entries, root, includes, opts, state) {
    const normIncludes = normalizeWalkIncludes(includes);
    const out = new Set();
    for (const [rel, entry] of entries) {
        const abs = resolve(root, rel);
        const relFromTop = relative(state.topRoot, abs);
        const isDirEntry = Boolean(entry.gitlink || entry.nested);
        if (skippedPath(relFromTop, normIncludes, isDirEntry)) continue;
        const followChild = (entry.gitlink && opts.followSubmodules === true) || (entry.nested && opts.followNestedRepos === true);
        if (followChild) {
            if (!existsSync(join(abs, ".git"))) continue;
            const childFiles = gitVisibleFiles(abs, normIncludes, opts, state) ?? walkFilesystem(abs, normIncludes, state.topRoot, toPosixPath(relFromTop));
            for (const file of childFiles) out.add(file);
        } else if (isIndexableFile(abs)) {
            out.add(abs);
        }
    }
    return [...out].sort();
}

function gitVisibleFiles(dir, includes, opts = {}, traversal) {
    const root = resolve(dir);
    const normIncludes = normalizeWalkIncludes(includes);
    if (opts.followSubmodules !== true && opts.followNestedRepos !== true) {
        return gitVisibleFilesShallow(root, normIncludes);
    }
    const state = traversal ?? { topRoot: root, activeRoots: new Set() };
    const rootKey = process.platform === "win32" ? root.toLowerCase() : root;
    if (state.activeRoots.has(rootKey)) return [];
    state.activeRoots.add(rootKey);
    const stdout = git(root, ["ls-files", "-t", "--stage", "--cached", "--others", "--exclude-standard", "-z", "--"]);
    if (stdout === null) {
        state.activeRoots.delete(rootKey);
        return null;
    }
    const entries = parseGitStageEntries(stdout);
    const files = collectGitStageFiles(entries, root, normIncludes, opts, state);
    state.activeRoots.delete(rootKey);
    return files;
}
function isIndexableFile(abs) {
    try {
        const stat = lstatSync(abs);
        if (stat.isFile() && stat.size <= MAX_FILE_BYTES) {
            recentStatCache.set(abs, { size: stat.size, mtimeMs: stat.mtimeMs });
            return true;
        }
        return false;
    }
    catch {
        // A tracked file deleted from the working tree is still printed by
        // `--cached`; absence means it is not part of the current source set.
        return false;
    }
}
/** The historical, non-recursive Git path. Kept separate so the default does
 * exactly the same command, filtering, ordering, and duplicate handling as it
 * did before submodule support existed. */
function gitVisibleFilesShallow(root, includes) {
    const normIncludes = normalizeWalkIncludes(includes);
    const stdout = git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--"]);
    if (stdout === null)
        return null;
    const out = [];
    for (const rel of stdout.split("\0")) {
        if (!rel || skippedPath(rel, normIncludes, false))
            continue;
        const abs = resolve(root, rel);
        if (isIndexableFile(abs))
            out.push(abs);
    }
    return out;
}
/**
 * Unified VCS/build/cache/minified/secret ignore check for a repo-relative path.
 * Allows repo config/CI/meta dotfiles (`.github/**`, `.gitlab/**`, `.circleci/**`,
 * `.husky/**`, `.vscode/**`, `.luaurc`, `.eslintrc*`, `.prettierrc*`, `.env.example`, etc.)
 * while skipping VCS internals, build/tool caches, minified bundles, and secret files.
 */
function skippedPath(path, includes, isDir = false) {
    const posix = toPosixPath(path).replace(/^\.\//, "");
    if (!posix)
        return false;
    if (isMinifiedBundle(posix) || isPlexerInternalPath(posix))
        return true;
    const norm = normalizeWalkIncludes(includes);
    const segments = posix.split("/").filter(Boolean);
    const lastSeg = segments[segments.length - 1] || "";
    const dirSegments = isDir ? segments : segments.slice(0, -1);
    if (!isDir && (isSecretFile(lastSeg) || OS_JUNK_FILES.has(lastSeg)))
        return true;
    if (dirSegments.some((seg) => VCS_DIRS.has(seg)))
        return true;
    if (!isDir && norm.exactFiles.has(posix))
        return false;
    const matchedPrefix = findMatchingIncludePrefix(posix, norm);
    if (matchedPrefix) {
        if (posix === matchedPrefix)
            return false;
        const tail = posix.slice(matchedPrefix.length + 1);
        const prefixSegs = matchedPrefix.split("/").filter(Boolean);
        const tailSegs = tail.split("/").filter(Boolean);
        const tailDirSegs = isDir ? tailSegs : tailSegs.slice(0, -1);
        return tailDirSegs.some((seg, i) => shouldSkipDirSegment(seg, norm.bareNames, [...prefixSegs, ...tailDirSegs.slice(0, i)]));
    }
    if (isDir && norm.ancestorDirs.has(posix))
        return false;
    return dirSegments.some((segment, i) => shouldSkipDirSegment(segment, norm.bareNames, dirSegments.slice(0, i)));
}
function shouldWalkRegularFile(full, name, childRel, parentMode, normIncludes, gitignore) {
    if (isSecretFile(name) || OS_JUNK_FILES.has(name) || isMinifiedBundle(name))
        return false;
    if (parentMode === "traverse" && !normIncludes.exactFiles.has(childRel))
        return false;
    const explicitInclude = normIncludes.exactFiles.has(childRel) || Boolean(findMatchingIncludePrefix(childRel, normIncludes));
    if (gitignore && !explicitInclude && gitignore.isIgnored(childRel, false))
        return false;
    try {
        const st = statSync(full);
        if (st.size > MAX_FILE_BYTES)
            return false;
        recentStatCache.set(full, { size: st.size, mtimeMs: st.mtimeMs });
        return true;
    }
    catch {
        return false;
    }
}

function walkFilesystem(dir, includes, rootDir = dir, relDir = "", parentMode = "include", gitignore = null) {
    const normIncludes = normalizeWalkIncludes(includes);
    const matcher = gitignore ?? createGitignoreMatcher(rootDir);
    const out = [];
    let entries;
    try {
        entries = readdirSync(dir, { withFileTypes: true });
    }
    catch {
        return out;
    }
    for (const entry of entries) {
        const full = join(dir, entry.name);
        const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            const mode = dirVisitMode(childRel, entry.name, normIncludes, parentMode);
            if (mode === "skip")
                continue;
            const explicitInclude = mode === "traverse"
                || normIncludes.bareNames.has(entry.name)
                || Boolean(findMatchingIncludePrefix(childRel, normIncludes));
            if (!explicitInclude && matcher.isIgnored(childRel, true))
                continue;
            out.push(...walkFilesystem(full, normIncludes, rootDir, childRel, mode, matcher));
        }
        else if (entry.isFile() && shouldWalkRegularFile(full, entry.name, childRel, parentMode, normIncludes, matcher)) {
            out.push(full);
        }
    }
    return out;
}

const graphCacheClearers = new Set();

/** Register a cache clearer invoked when `invalidateGraphCaches` runs. */
export function registerGraphCacheClearer(fn) {
    if (typeof fn === "function")
        graphCacheClearers.add(fn);
}

/** Run all registered graph cache clearers. */
export function runGraphCacheClearers(outDir, opts) {
    for (const clear of graphCacheClearers) {
        clear(outDir, opts);
    }
}

/** Read and parse JSON from `p`, returning `null` if absent or malformed. */
export function readJson(p) {
    let parsed = null;
    try {
        parsed = JSON.parse(readFileSync(p, "utf8"));
    }
    catch {
        /* absent or invalid JSON */
    }
    return parsed;
}

function resolveLinkedGitWorktreeExclude(root, dot) {
    const line = readFileSync(dot, "utf8").split("\n").find((l) => l.startsWith("gitdir:"));
    const target = line?.slice("gitdir:".length).trim();
    if (!target) return null;
    const gitdir = isAbsolute(target) ? target : resolve(root, target);
    const commondirFile = join(gitdir, "commondir");
    if (existsSync(commondirFile)) {
        const rel = readFileSync(commondirFile, "utf8").trim();
        const common = rel ? (isAbsolute(rel) ? rel : resolve(gitdir, rel)) : null;
        if (
            common && basename(common) === ".git" && existsSync(common) && statSync(common).isDirectory() &&
            basename(dirname(gitdir)) === "worktrees" &&
            realpathSync(join(common, "worktrees", basename(gitdir))) === realpathSync(gitdir)
        ) {
            return join(common, "info", "exclude");
        }
    }
    if (!existsSync(gitdir) || !statSync(gitdir).isDirectory()) return null;
    const relToRoot = relative(realpathSync(resolve(root)), realpathSync(gitdir));
    return relToRoot && !relToRoot.startsWith("..") && !isAbsolute(relToRoot) ? join(gitdir, "info", "exclude") : null;
}

/**
 * Resolve `<gitCommonDir>/info/exclude` for a Git checkout (standard `.git` dir,
 * linked worktree with `commondir`, or submodule `.git` file). Returns `null`
 * when `root` is not a Git repository root.
 */
/**
 * Resolve the active `.git` directory for a checkout (handles standard `.git/`
 * directories as well as linked worktree/submodule `.git` files with `gitdir:`).
 */
export function resolveGitDirPath(root) {
    if (!root || typeof root !== "string")
        return null;
    const dot = join(root, ".git");
    const st = tryLstatSync(dot);
    if (!st || st.isSymbolicLink())
        return null;
    if (st.isDirectory())
        return dot;
    if (!st.isFile())
        return null;
    const raw = tryReadFileSync(dot, "utf8");
    if (!raw)
        return null;
    const line = raw.split(/\r?\n/).find((l) => l.startsWith("gitdir:"));
    const target = line?.slice("gitdir:".length).trim();
    if (!target)
        return null;
    const gitdir = isAbsolute(target) ? target : resolve(root, target);
    const gitSt = tryStatSync(gitdir);
    return gitSt?.isDirectory() ? gitdir : null;
}

export function resolveGitExcludePath(root) {
    try {
        const dot = join(root, ".git");
        if (!existsSync(dot) || lstatSync(dot).isSymbolicLink()) return null;
        const st = statSync(dot);
        if (st.isDirectory()) return join(dot, "info", "exclude");
        return st.isFile() ? resolveLinkedGitWorktreeExclude(root, dot) : null;
    } catch (err) {
        if (err && typeof err === "object" && "code" in err && typeof err.code === "string") return null;
        throw err;
    }
}

function hasIgnoreLine(content, bareDir, entry) {
    return content.split(/\r?\n/).some((line) => {
        const value = line.trim();
        return value === entry || value === `${bareDir}/` || value === bareDir;
    });
}

/**
 * Append an anchored `/<bareDir>/` entry to `<root>`'s `.git/info/exclude` if not
 * already ignored in `.gitignore` or `.git/info/exclude`. Never creates or dirties
 * a tracked `.gitignore`, and skips non-git directories entirely.
 */
export function appendGitignoreEntry(root, bareDir, note) {
    const entry = `/${bareDir}/`;
    const gitignore = tryReadFileSync(join(root, ".gitignore"), "utf8");
    if (gitignore !== null && hasIgnoreLine(gitignore, bareDir, entry))
        return;
    const excludePath = resolveGitExcludePath(root);
    if (!excludePath)
        return;
    const current = tryReadFileSync(excludePath, "utf8") ?? "";
    if (hasIgnoreLine(current, bareDir, entry))
        return;
    const gap = current === "" ? "" : current.endsWith("\n") ? "\n" : "\n\n";
    try {
        mkdirSync(dirname(excludePath), { recursive: true });
        writeFileSync(excludePath, `${current}${gap}# ${note}\n${entry}\n`);
    }
    catch (err) {
        if (!(err && typeof err === "object" && "code" in err))
            throw err;
    }
}

/** Insert or refresh `key` in a Map-backed LRU cache, evicting the oldest entry past `maxSize`. */
export function lruMapSet(map, key, value, maxSize) {
    if (map.has(key))
        map.delete(key);
    else if (map.size >= maxSize) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined)
            map.delete(oldest);
    }
    map.set(key, value);
}
