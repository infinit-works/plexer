/**
 * Manifest-driven local dependency auto-inclusion (`discoverManifestMounts`).
 * Note: Must NOT import `../util/state.js` (which imports this module).
 */
import { existsSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import {
    createGitignoreMatcher, isWithinRoot, registerGraphCacheClearer,
    tryReadFileSync, tryStatSync,
} from "../util/fs.js";
import { parseJsonc } from "../util/jsonc.js";
import { isLexicallyWithin, pathUnderPrefix, toPosixPath } from "../util/paths.js";

const MAX_FILES_PER_MOUNT = 500;
const MAX_FILES_PER_ALIAS_MOUNT = 250;
const MAX_TOTAL_AUTO_MOUNT_FILES = 1500;
const MAX_COUNT_DEPTH = 12;
const MAX_MOUNT_CACHE_ENTRIES = 32;

const NEVER_AUTO_INCLUDE_SEGMENTS = new Set([
    "node_modules", ".git", ".hg", ".svn", "__pycache__", "venv", ".venv",
    "coverage", ".cache", "plexer", ".plexer",
]);
const SKIP_DIR_NAMES = new Set([
    "node_modules", "dist", "build", "_build", "out", "target",
    "vendor", "coverage", "__pycache__", "venv",
]);
const DEP_DIR_SEGMENTS = new Set([
    "vendor", "third_party", "third-party", "external", "submodules", "packages",
    "serverpackages", "devpackages", "robloxpackages", "roblox_packages", "luau_packages", "_index",
]);
const SOURCE_FILE_EXT_RE = /\.(?:luau?|tsx?|jsx?|mts|cts|mjs|cjs|rs|go|pyi?|java|kt|kts|swift|php|rb|c|cc|cpp|cxx|h|hh|hpp|hxx|h\+\+|c\+\+|inl|ipp|tpp|ixx|cs|scala|sc|ex|exs|sol|ml|mli|zig|dart|cljc?|cljs|bb|nix|vue|svelte|astro|sh|bash|zsh|sql|tf|tfvars|hcl|proto|graphql|gql|m|mm|hs|gleam|cu|cuh)$/i;
const WATCHED_ROOT_MANIFESTS = [
    ".gitignore", ".luaurc", "default.project.json", "tsconfig.json", "tsconfig.base.json",
    "tsconfig.app.json", "jsconfig.json", ".jsconfig", "package.json", "pnpm-workspace.yaml",
    "Cargo.toml", "go.mod", "pyproject.toml",
];

const mountCache = new Map();
registerGraphCacheClearer(() => mountCache.clear());

function readJsonSafe(absPath, useJsonc = false) {
    const raw = tryReadFileSync(absPath, "utf8");
    if (raw === null)
        return null;
    try {
        return useJsonc ? parseJsonc(raw) : JSON.parse(raw);
    }
    catch {
        return null;
    }
}

export function globToRegexBody(glob) {
    let out = "";
    for (let i = 0; i < glob.length; i++) {
        const ch = glob[i];
        if (ch === "*" && glob[i + 1] === "*") {
            const slash = glob[i + 2] === "/";
            out += slash ? "(?:.*/)?" : ".*";
            i += slash ? 2 : 1;
        }
        else if (ch === "*") out += "[^/]*";
        else if (ch === "?") out += "[^/]";
        else if ("\\^$.|+()[]{}".includes(ch)) out += `\\${ch}`;
        else out += ch;
    }
    return out;
}

const hasDeniedSegment = (rel) => rel.split("/").some((s) => NEVER_AUTO_INCLUDE_SEGMENTS.has(s));
const crossesSkippedSegment = (rel) => rel.split("/").filter(Boolean).some((s) => s.startsWith(".") || SKIP_DIR_NAMES.has(s));
const hasDependencySegment = (rel) => rel.split("/").filter(Boolean).some((s) => DEP_DIR_SEGMENTS.has(s.toLowerCase()));
const stripTrailingGlobWildcard = (raw) => String(raw || "")
    .replace(/\/\*\*?\/?$/, "").replace(/\/\*[^/]*$/, "").replace(/\*.*$/, "").replace(/\/+$/, "");

function resolveContainedTarget(absRoot, baseDirAbs, rawTarget) {
    if (typeof rawTarget !== "string")
        return null;
    const cleaned = rawTarget.trim();
    if (!cleaned || cleaned.includes("${") || (/^[a-z]+:\/\//i.test(cleaned) && !cleaned.startsWith("file://")))
        return null;
    const absTarget = resolve(baseDirAbs, cleaned.startsWith("file://") ? cleaned.slice(7) : cleaned);
    if (!isLexicallyWithin(absRoot, absTarget, { allowEqual: false }) || !isWithinRoot(absTarget, absRoot, { allowEqual: false }))
        return null;
    const rel = toPosixPath(relative(absRoot, absTarget)).replace(/\/+$/, "");
    if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel))
        return null;
    const normRel = posix.normalize(rel).replace(/^\.\//, "");
    if (!normRel || normRel === "." || normRel === ".." || normRel.startsWith("../") || normRel.startsWith("..\\") || hasDeniedSegment(normRel))
        return null;
    return { absTarget, relPosix: normRel };
}

function countMountFilesBounded(absTarget, limit) {
    const st = tryStatSync(absTarget);
    if (!st)
        return 0;
    if (st.isFile())
        return 1;
    if (!st.isDirectory())
        return 0;
    let count = 0;
    const visit = (dir, depth) => {
        if (count > limit || depth > MAX_COUNT_DEPTH)
            return;
        let entries;
        try { entries = readdirSync(dir, { withFileTypes: true }); }
        catch { return; }
        for (const e of entries) {
            if (count > limit)
                return;
            if (e.name.startsWith(".") || SKIP_DIR_NAMES.has(e.name) || NEVER_AUTO_INCLUDE_SEGMENTS.has(e.name))
                continue;
            if (e.isDirectory()) visit(join(dir, e.name), depth + 1);
            else if (e.isFile()) count += 1;
        }
    };
    visit(absTarget, 0);
    return count;
}

function recordManifestFile(state, absPath) {
    const res = resolve(absPath);
    const st = tryStatSync(res);
    if (!st?.isFile())
        return;
    state.manifestFiles.add(res);
    state.manifestMtimes.set(res, `${st.size}:${st.mtimeMs}`);
}

function addCandidate(state, absRoot, baseDirAbs, rawTarget, opts = {}) {
    const contained = resolveContainedTarget(absRoot, baseDirAbs, rawTarget);
    if (!contained)
        return null;
    const st = tryStatSync(contained.absTarget);
    if (!st || (!st.isFile() && !st.isDirectory()))
        return null;
    const isFile = st.isFile();
    if (isFile && opts.requireSourceExt && !SOURCE_FILE_EXT_RE.test(contained.relPosix))
        return null;
    if (opts.checkGitignore && state.gitignore.isIgnored(contained.relPosix, !isFile))
        return null;
    if (opts.isRojo)
        state.rojoMountTargets.add(contained.relPosix);
    if (opts.isDep || hasDependencySegment(contained.relPosix))
        state.dependencyTargets.add(contained.relPosix);
    if (crossesSkippedSegment(contained.relPosix)) {
        state.candidates.set(contained.relPosix, {
            relPosix: contained.relPosix,
            absTarget: contained.absTarget,
            isFile,
            limit: opts.limit ?? MAX_FILES_PER_MOUNT,
            priority: opts.priority ?? 10,
        });
    }
    return contained;
}

function walkRojoJsonTree(treeNode, projDirAbs, absRoot, state, depth = 0) {
    if (!treeNode || typeof treeNode !== "object" || depth > 16)
        return;
    if (typeof treeNode.$path === "string") {
        const contained = resolveContainedTarget(absRoot, projDirAbs, treeNode.$path);
        const st = contained ? tryStatSync(contained.absTarget) : null;
        if (st && (st.isFile() || st.isDirectory())) {
            const candOpts = { isRojo: true, isDep: hasDependencySegment(contained.relPosix), requireSourceExt: true, priority: 1 };
            const subProj = st.isDirectory() ? join(contained.absTarget, "default.project.json") : null;
            const visitedKey = subProj ? resolve(subProj) : null;
            if (subProj && existsSync(subProj) && !state.visitedRojoProjects.has(visitedKey)) {
                state.visitedRojoProjects.add(visitedKey);
                recordManifestFile(state, subProj);
                const subData = readJsonSafe(subProj, false);
                const before = state.rojoMountTargets.size + state.candidates.size;
                if (subData?.tree && typeof subData.tree === "object")
                    walkRojoJsonTree(subData.tree, contained.absTarget, absRoot, state, depth + 1);
                if (state.rojoMountTargets.size + state.candidates.size === before)
                    addCandidate(state, absRoot, projDirAbs, treeNode.$path, candOpts);
            }
            else {
                addCandidate(state, absRoot, projDirAbs, treeNode.$path, candOpts);
            }
        }
    }
    for (const [k, v] of Object.entries(treeNode)) {
        if (!k.startsWith("$") && v && typeof v === "object")
            walkRojoJsonTree(v, projDirAbs, absRoot, state, depth + 1);
    }
}

function extractRojoProjectMounts(absRoot, state) {
    let entries;
    try { entries = readdirSync(absRoot, { withFileTypes: true }); }
    catch { return; }
    const projectFiles = entries
        .filter((e) => e.isFile() && e.name.endsWith(".project.json"))
        .map((e) => e.name)
        .sort((a, b) => (a === "default.project.json" ? -1 : b === "default.project.json" ? 1 : a.localeCompare(b)));
    if (!projectFiles.length)
        return;
    state.hasRojoProject = true;
    for (const name of projectFiles) {
        const absProj = join(absRoot, name);
        state.visitedRojoProjects.add(resolve(absProj));
        recordManifestFile(state, absProj);
        const parsed = readJsonSafe(absProj, false);
        if (parsed?.tree && typeof parsed.tree === "object")
            walkRojoJsonTree(parsed.tree, absRoot, absRoot, state, 0);
    }
}

function extractLuaurcMounts(absRoot, state) {
    const rcPath = join(absRoot, ".luaurc");
    if (!existsSync(rcPath))
        return;
    recordManifestFile(state, rcPath);
    const aliases = readJsonSafe(rcPath, true)?.aliases;
    if (!aliases || typeof aliases !== "object")
        return;
    for (const target of Object.values(aliases)) {
        if (typeof target === "string") {
            addCandidate(state, absRoot, absRoot, target, {
                limit: MAX_FILES_PER_ALIAS_MOUNT, checkGitignore: true,
                isDep: hasDependencySegment(target), priority: 4,
            });
        }
    }
}

function enqueueTsConfigLinks(parsed, cfgDir, absRoot, queue, state) {
    for (const ref of Array.isArray(parsed.references) ? parsed.references : []) {
        if (typeof ref?.path !== "string")
            continue;
        addCandidate(state, absRoot, cfgDir, ref.path, { checkGitignore: true, priority: 3 });
        const refAbs = resolve(cfgDir, ref.path);
        const refCfg = tryStatSync(refAbs)?.isFile() ? refAbs : join(refAbs, "tsconfig.json");
        if (existsSync(refCfg) && isLexicallyWithin(absRoot, refCfg, { allowEqual: false }))
            queue.push(refCfg);
    }
    const exts = typeof parsed.extends === "string"
        ? [parsed.extends]
        : Array.isArray(parsed.extends) ? parsed.extends.filter((x) => typeof x === "string") : [];
    for (const ext of exts) {
        if (!ext.startsWith(".") && !ext.startsWith("/"))
            continue;
        const cand = resolve(cfgDir, ext);
        const hit = [cand, `${cand}.json`, join(cand, "tsconfig.json")]
            .find((c) => tryStatSync(c)?.isFile() && isLexicallyWithin(absRoot, c, { allowEqual: false }));
        if (hit)
            queue.push(hit);
    }
}

function extractTsConfigMounts(absRoot, state) {
    const queue = ["tsconfig.json", "tsconfig.base.json", "tsconfig.app.json", "jsconfig.json", ".jsconfig"]
        .map((n) => join(absRoot, n)).filter((p) => existsSync(p));
    const visited = new Set();
    for (let depth = 0; queue.length > 0 && depth < 16;) {
        const cfgPath = resolve(queue.shift());
        if (visited.has(cfgPath))
            continue;
        visited.add(cfgPath);
        depth += 1;
        recordManifestFile(state, cfgPath);
        const parsed = readJsonSafe(cfgPath, true);
        if (!parsed || typeof parsed !== "object")
            continue;
        const cfgDir = dirname(cfgPath);
        const baseUrl = typeof parsed.compilerOptions?.baseUrl === "string"
            ? resolve(cfgDir, parsed.compilerOptions.baseUrl) : cfgDir;
        const pathsObj = parsed.compilerOptions?.paths;
        if (pathsObj && typeof pathsObj === "object") {
            for (const targets of Object.values(pathsObj)) {
                for (const t of Array.isArray(targets) ? targets : []) {
                    const clean = stripTrailingGlobWildcard(t);
                    if (clean && clean !== ".")
                        addCandidate(state, absRoot, baseUrl, clean, { checkGitignore: true, requireSourceExt: true, priority: 3 });
                }
            }
        }
        enqueueTsConfigLinks(parsed, cfgDir, absRoot, queue, state);
    }
}

function expandOneLevelGlobTargets(absRoot, patternRaw) {
    const norm = toPosixPath(String(patternRaw || "").trim()).replace(/^\.\//, "").replace(/\/+$/, "");
    if (!norm || norm.startsWith("!") || norm === ".." || norm.startsWith("../") || norm.startsWith("..\\"))
        return [];
    if (!norm.includes("*"))
        return [norm];
    const m = /^([^?*]+)\/\*\*?$/.exec(norm);
    if (!m || !crossesSkippedSegment(m[1]) || hasDeniedSegment(m[1]))
        return [];
    const baseAbs = resolve(absRoot, m[1]);
    if (!isLexicallyWithin(absRoot, baseAbs, { allowEqual: false }))
        return [];
    let entries;
    try { entries = readdirSync(baseAbs, { withFileTypes: true }); }
    catch { return []; }
    return entries
        .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !NEVER_AUTO_INCLUDE_SEGMENTS.has(e.name))
        .map((e) => `${m[1]}/${e.name}`);
}

function collectLeafStrings(val, out) {
    if (typeof val === "string") { out.push(val); return; }
    if (!val || typeof val !== "object") return;
    for (const item of Array.isArray(val) ? val : Object.values(val))
        collectLeafStrings(item, out);
}

export function parsePnpmPackagesList(raw) {
    const lines = raw.split(/\r?\n/);
    const idx = lines.findIndex((l) => /^packages\s*:/.test(l.trim()));
    if (idx === -1) return null;
    const globs = [];
    for (let i = idx + 1; i < lines.length; i++) {
        if (!lines[i].trim()) continue;
        if (!/^\s*-\s*/.test(lines[i])) break;
        const val = lines[i].replace(/^\s*-\s*/, "").trim().replace(/^['"]|['"]$/g, "");
        if (val) globs.push(val);
    }
    return globs.length ? globs : null;
}

function readManifestText(absRoot, name, state) {
    const p = join(absRoot, name);
    if (!existsSync(p)) return null;
    recordManifestFile(state, p);
    return tryReadFileSync(p, "utf8");
}

function addGlobCandidates(absRoot, state, patterns) {
    for (const pat of patterns ?? []) {
        for (const t of expandOneLevelGlobTargets(absRoot, pat))
            addCandidate(state, absRoot, absRoot, t, { checkGitignore: true, priority: 2 });
    }
}

function extractPnpmWorkspaceMounts(absRoot, state) {
    const raw = readManifestText(absRoot, "pnpm-workspace.yaml", state);
    if (raw) addGlobCandidates(absRoot, state, parsePnpmPackagesList(raw));
}

function extractJsPackageMounts(absRoot, state) {
    const pkgPath = join(absRoot, "package.json");
    if (existsSync(pkgPath)) {
        recordManifestFile(state, pkgPath);
        const pkg = readJsonSafe(pkgPath, false);
        if (pkg && typeof pkg === "object") {
            addGlobCandidates(absRoot, state, Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces?.packages);
            if (pkg.imports && typeof pkg.imports === "object") {
                const leaves = [];
                collectLeafStrings(pkg.imports, leaves);
                for (const clean of leaves.map(stripTrailingGlobWildcard)) {
                    if (clean && clean !== ".") addCandidate(state, absRoot, absRoot, clean, { checkGitignore: true, requireSourceExt: true, priority: 3 });
                }
            }
            for (const secName of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
                for (const ver of Object.values(pkg[secName] ?? {})) {
                    const localM = typeof ver === "string" ? /^(?:file|link|portal):(.+)$/.exec(ver.trim()) : null;
                    if (localM) addCandidate(state, absRoot, absRoot, localM[1], { checkGitignore: true, isDep: true, priority: 2 });
                }
            }
        }
    }
    extractPnpmWorkspaceMounts(absRoot, state);
}

export function parseTomlArrayFromSection(rawText, sectionName, key) {
    const secLines = [];
    let inSection = false;
    for (const line of rawText.split(/\r?\n/)) {
        const clean = line.replace(/#.*$/, "");
        const hdr = /^\s*\[([^\]]+)\]\s*$/.exec(clean);
        if (hdr) { inSection = hdr[1].trim() === sectionName; continue; }
        if (inSection) secLines.push(clean);
    }
    const m = secLines.length ? new RegExp(`^\\s*${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`, "m").exec(secLines.join("\n")) : null;
    return m ? [...m[1].matchAll(/["']([^"']+)["']/g)].map((q) => q[1]).filter(Boolean) : [];
}

function extractCargoMounts(absRoot, state) {
    const raw = readManifestText(absRoot, "Cargo.toml", state);
    if (!raw) return;
    addGlobCandidates(absRoot, state, parseTomlArrayFromSection(raw, "workspace", "members"));
    for (const m of raw.replace(/#.*$/gm, "").matchAll(/\bpath\s*=\s*["']([^"']+)["']/g))
        addCandidate(state, absRoot, absRoot, m[1], { checkGitignore: true, isDep: true, priority: 2 });
}

function parseDirectGoModRequires(raw) {
    const directReqs = [];
    let inBlock = false;
    for (const line of raw.split(/\r?\n/)) {
        const t = line.trim();
        if (!t || t.startsWith("//")) continue;
        if (/^require\s*\($/.test(t)) { inBlock = true; continue; }
        if (inBlock && t === ")") { inBlock = false; continue; }
        if (inBlock) {
            if (!t.includes("// indirect") && t.split(/\s+/)[0]) directReqs.push(t.split(/\s+/)[0]);
            continue;
        }
        const single = /^require\s+(\S+)\s+\S+(.*)$/.exec(t);
        if (single && !single[2].includes("// indirect")) directReqs.push(single[1]);
    }
    return directReqs;
}

function extractGoModMounts(absRoot, state) {
    const raw = readManifestText(absRoot, "go.mod", state);
    if (!raw) return;
    for (const m of raw.matchAll(/=>\s*(\.{1,2}\/[^\s/][^\s]*|\.{1,2})(?:\s|$)/gm))
        addCandidate(state, absRoot, absRoot, m[1], { checkGitignore: true, isDep: true, priority: 2 });
    if (!existsSync(join(absRoot, "vendor", "modules.txt")) || state.gitignore.isIgnored("vendor", true)) return;
    const vendorCount = countMountFilesBounded(join(absRoot, "vendor"), MAX_FILES_PER_MOUNT);
    if (vendorCount > 0 && vendorCount <= MAX_FILES_PER_MOUNT)
        addCandidate(state, absRoot, absRoot, "vendor", { isDep: true, priority: 2 });
    else if (vendorCount > MAX_FILES_PER_MOUNT) {
        for (const modPath of parseDirectGoModRequires(raw))
            addCandidate(state, absRoot, absRoot, `vendor/${modPath}`, { checkGitignore: true, isDep: true, priority: 3 });
    }
}

function extractPyprojectMounts(absRoot, state) {
    const raw = readManifestText(absRoot, "pyproject.toml", state);
    if (!raw) return;
    const clean = raw.replace(/#.*$/gm, "");
    for (const re of [/\bpath\s*=\s*["']([^"']+)["']/g, /@\s*file:\/\/([^\s"']+)/g]) {
        for (const m of clean.matchAll(re))
            addCandidate(state, absRoot, absRoot, m[1], { checkGitignore: true, isDep: true, priority: 2 });
    }
    for (const key of ["packages", "where", "mypy_path", "extraPaths"]) {
        for (const m of clean.matchAll(new RegExp(`^\\s*${key}\\s*=\\s*(\\[[\\s\\S]*?\\]|["'][^"']+["'])`, "gm"))) {
            for (const q of m[1].matchAll(/["']([^"']+)["']/g))
                addCandidate(state, absRoot, absRoot, q[1], { checkGitignore: true, priority: 3 });
        }
    }
}

function finalizeDiscoveredMounts(state) {
    const ordered = [...state.candidates.values()].sort(
        (a, b) => a.priority - b.priority || (a.relPosix < b.relPosix ? -1 : a.relPosix > b.relPosix ? 1 : 0),
    );
    const includePrefixes = [];
    const exactFiles = [];
    let totalBudgetUsed = 0;
    for (const cand of ordered) {
        if (!cand.isFile && includePrefixes.some((p) => pathUnderPrefix(cand.relPosix, p)))
            continue;
        const remaining = MAX_TOTAL_AUTO_MOUNT_FILES - totalBudgetUsed;
        if (remaining <= 0)
            break;
        const cap = Math.min(cand.limit, remaining);
        const count = countMountFilesBounded(cand.absTarget, cap);
        if (count === 0 || count > cap)
            continue;
        totalBudgetUsed += count;
        (cand.isFile ? exactFiles : includePrefixes).push(cand.relPosix);
    }
    return {
        includePrefixes: includePrefixes.sort(),
        exactFiles: exactFiles.sort(),
        dependencyPrefixes: [...state.dependencyTargets].sort(),
        rojoMountPrefixes: [...state.rojoMountTargets].sort(),
        manifestFiles: [...state.manifestFiles].sort(),
        hasRojoProject: state.hasRojoProject,
    };
}

function isMountCacheFresh(entry) {
    if (!entry)
        return false;
    for (const [absPath, stamp] of entry.mtimes) {
        const st = tryStatSync(absPath);
        if ((st?.isFile() ? `${st.size}:${st.mtimeMs}` : "missing") !== stamp)
            return false;
    }
    return true;
}

export function discoverManifestMounts(rootDir, opts = {}) {
    if (!rootDir || typeof rootDir !== "string") {
        return { includePrefixes: [], exactFiles: [], dependencyPrefixes: [], rojoMountPrefixes: [], manifestFiles: [], hasRojoProject: false };
    }
    const absRoot = resolve(rootDir);
    if (!opts.noCache) {
        const cached = mountCache.get(absRoot);
        if (isMountCacheFresh(cached)) {
            mountCache.delete(absRoot);
            mountCache.set(absRoot, cached);
            return cached.result;
        }
    }
    const state = {
        gitignore: createGitignoreMatcher(absRoot),
        candidates: new Map(),
        dependencyTargets: new Set(),
        rojoMountTargets: new Set(),
        manifestFiles: new Set(),
        manifestMtimes: new Map(),
        visitedRojoProjects: new Set(),
        hasRojoProject: false,
    };
    for (const rootName of WATCHED_ROOT_MANIFESTS) {
        const p = resolve(join(absRoot, rootName));
        const st = tryStatSync(p);
        state.manifestMtimes.set(p, st?.isFile() ? `${st.size}:${st.mtimeMs}` : "missing");
    }
    extractRojoProjectMounts(absRoot, state);
    extractLuaurcMounts(absRoot, state);
    extractTsConfigMounts(absRoot, state);
    extractJsPackageMounts(absRoot, state);
    extractCargoMounts(absRoot, state);
    extractGoModMounts(absRoot, state);
    extractPyprojectMounts(absRoot, state);

    const result = finalizeDiscoveredMounts(state);
    if (!opts.noCache) {
        if (mountCache.size >= MAX_MOUNT_CACHE_ENTRIES) {
            const oldest = mountCache.keys().next().value;
            if (oldest !== undefined) mountCache.delete(oldest);
        }
        mountCache.set(absRoot, { result, mtimes: state.manifestMtimes });
    }
    return result;
}
