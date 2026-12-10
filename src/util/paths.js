import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const CACHE_DIR = ".cache";
export const toPosixPath = (p) => (sep === "/" ? p : p.split(sep).join("/"));
export const relPosix = (from, to) => toPosixPath(relative(from, to));

export function stripTrailingSlashes(path) {
    let end = path.length;
    while (end > 0 && path[end - 1] === "/") end--;
    return path.slice(0, end);
}

export function normalizePathPrefix(p) {
    if (Array.isArray(p)) {
        const list = p.map(normalizePathPrefix).filter(Boolean);
        return list.length === 1 ? list[0] : list;
    }
    let out = toPosixPath(p);
    while (out.startsWith("./")) out = out.slice(2);
    out = stripTrailingSlashes(out);
    return out === "." ? "" : out;
}

export function pathUnderPrefix(path, prefix) {
    const matchOne = (p) => p === "" || path === p || path.startsWith(`${p}/`);
    return Array.isArray(prefix) ? (prefix.length === 0 || prefix.some(matchOne)) : matchOne(prefix);
}

export function contextDirFor(root, override) {
    const chosen = override || process.env.PLEXER_DIR?.trim();
    return chosen ? (isAbsolute(chosen) ? chosen : join(root, chosen)) : join(root, "plexer");
}

export function pushMap(map, key, value) {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
}

export function globToRegExp(globPat) {
    let pat = String(globPat || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (!pat) return /^$/;
    if (!pat.includes("*") && !pat.includes("?")) {
        const clean = stripTrailingSlashes(pat);
        return clean ? new RegExp(`^${clean.replace(/[.+^${}()|[\]\\]/g, "\\$&")}(?:/.*)?$`) : /^$/;
    }
    if (pat.endsWith("/")) pat += "**";
    let rx = "^";
    for (let i = 0; i < pat.length; ) {
        if (pat.slice(i, i + 4) === "/**/") { rx += "(?:/.+/|/)"; i += 4; }
        else if (i === 0 && pat.slice(0, 3) === "**/") { rx += "(?:.+/)?"; i += 3; }
        else if (i + 3 === pat.length && pat.slice(i) === "/**") { rx += "(?:/.*)?"; i += 3; }
        else if (pat.slice(i, i + 2) === "**") { rx += ".*"; i += 2; }
        else if (pat[i] === "*") { rx += "[^/]*"; i++; }
        else if (pat[i] === "?") { rx += "[^/]"; i++; }
        else { rx += pat[i++].replace(/[.+^${}()|[\]\\]/g, "\\$&"); }
    }
    return new RegExp(`${rx}$`);
}

const GENERIC_VENDOR_PATH_RE = /(?:^|\/)(?:vendor|third_party|third-party|external|submodules|_Index|roblox_packages|luau_packages)\//i;
const LUAU_VENDOR_PATH_RE = /(?:^|\/)(?:Packages|ServerPackages|DevPackages|RobloxPackages)\//;
const NESTED_FIXTURE_SUBPROJECT_RE = /(?:^|\/)(?:(?:bench|benchmarks|test|tests|__tests__|spec|specs)\/(?:fixtures|__fixtures__|testdata|__testdata__)|(?:__fixtures__|fixtures)\/[^/]+)\//i;
const FIXTURE_MARKER_FILES = [".git", ".plexer-fixture", ".fixture-root"];

export const isDependencyPath = (path) => {
    const p = String(path || "");
    return GENERIC_VENDOR_PATH_RE.test(p) || (LUAU_VENDOR_PATH_RE.test(p) && /\.luau?$/i.test(p));
};

export const isTestPath = (path) => /(?:^|\/)(?:__tests__|tests?|testdata|specs?|bench|benchmarks?|fixtures?|__mocks__|mocks?)\/|\.(?:test|spec|bench|mock)\.[a-z0-9]+$|_(?:test|spec|bench|mock)\.(?:go|py|rb|rs|luau|lua|ts|js|tsx|jsx|mjs|cjs)$|(?:^|\/)(?:test_[^/]+|mock_[^/]+|conftest)\.(?:py|go|rb|rs|luau|lua|ts|js)$/i.test(path || "");
export const isGeneratedPath = (path) => /\.pb\.(?:go|ts|js|cc|h)$|_pb2(?:_grpc)?\.py$|\.(?:min|bundle)\.(?:js|mjs|cjs|css)$|(?:^|\/|\.)(?:generated|__generated__|gen)\.[a-z0-9]+$|(?:\b|^)(?:generated|__generated__)\//i.test(path || "");

export function isNestedFixtureSubprojectPath(relPosixPath, absRoot = null, opts = {}) {
    if (!relPosixPath || opts.includeFixtures === true) return false;
    const norm = String(relPosixPath).replace(/\\/g, "/").replace(/^\.\//, "");
    if (NESTED_FIXTURE_SUBPROJECT_RE.test(norm)) return true;
    if (!absRoot || !norm.includes("/")) return false;
    const cache = opts._markerCache ?? new Map();
    const parts = norm.split("/");
    let cur = "";
    for (let i = 0; i < parts.length - 1; i++) {
        cur = cur ? `${cur}/${parts[i]}` : parts[i];
        let marked = cache.get(cur);
        if (marked === undefined) {
            marked = FIXTURE_MARKER_FILES.some((mf) => !(opts.followNestedRepos && mf === ".git") && existsSync(join(absRoot, cur, mf)));
            cache.set(cur, marked);
        }
        if (marked) return true;
    }
    return false;
}

export function fileUriToPath(uri) {
    if (!uri || typeof uri !== "string") return null;
    if (!uri.startsWith("file://")) return uri;
    try { return fileURLToPath(uri); } catch {
        try {
            const decoded = decodeURIComponent(new URL(uri).pathname);
            return /^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded;
        } catch { return uri.slice(7); }
    }
}

export function isLexicallyWithin(rootAbs, candidateAbs, { allowEqual = true } = {}) {
    if (!rootAbs || !candidateAbs) return false;
    const rel = relative(resolve(rootAbs), resolve(candidateAbs));
    return rel === "" ? allowEqual : rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel);
}

const MODULE_INDEX_SUFFIXES = {
    ".luau": ["init.luau", "init.client.luau", "init.server.luau"],
    ".lua": ["init.lua", "init.luau"],
    ".ts": ["index.ts", "index.tsx"],
    ".tsx": ["index.tsx", "index.ts"],
    ".js": ["index.js", "index.jsx", "index.mjs"],
    ".jsx": ["index.jsx", "index.js"],
    ".mjs": ["index.mjs", "index.js"],
    ".py": ["__init__.py"],
    ".rs": ["mod.rs"],
};

/** Resolve `Foo.ext` -> `Foo/init.luau` / `Foo/index.ts` / `Foo/__init__.py` when unambiguous. */
export function resolveModuleIndexPath(fileQuery, hasCandidate) {
    if (!fileQuery || typeof hasCandidate !== "function") return null;
    const clean = String(fileQuery).replace(/\\/g, "/").replace(/\/+$/, "");
    const m = /^(.+)(\.[a-z0-9]+)$/i.exec(clean);
    if (!m) return null;
    const [, stem, ext] = m;
    const baseName = stem.split("/").pop()?.toLowerCase() ?? "";
    if (baseName === "init" || baseName === "index" || baseName === "__init__" || baseName === "mod") return null;
    const candidates = MODULE_INDEX_SUFFIXES[ext.toLowerCase()];
    if (!candidates) return null;
    for (const idxFile of candidates) {
        const cand = `${stem}/${idxFile}`;
        if (hasCandidate(cand)) return cand;
    }
    return null;
}
