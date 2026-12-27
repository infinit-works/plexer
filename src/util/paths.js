import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// An explicit alternate home must stay isolated from the caller's Codex installation.
export function codexHome(home) {
    const custom = process.env.CODEX_HOME;
    return custom?.trim() && resolve(home) === resolve(homedir()) ? resolve(custom) : join(home, ".codex");
}

/** Text in the order of its UTF-16 code units, the same on every computer. */
export const compareUtf16 = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export const CACHE_DIR = ".cache";
export const toPosixPath = (p) => (sep === "/" ? p : p.split(sep).join("/"));
export function relPosix(from, to) {
    // Walkers usually supply normalized absolute paths with a common root.
    if (
        sep === "/" &&
        typeof from === "string" &&
        typeof to === "string" &&
        from.startsWith("/") &&
        to.startsWith(from) &&
        to[from.length] === "/" &&
        !/\/\.{0,2}(?:\/|$)/.test(to)
    ) {
        return to.slice(from.length + 1);
    }
    return toPosixPath(relative(from, to));
}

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
    let out = toPosixPath(p).replace(/\/+/g, "/").replace(/^\/+/, "");
    while (out.startsWith("./")) out = out.slice(2);
    out = stripTrailingSlashes(out);
    return out === "." ? "" : out;
}

export function pathUnderPrefix(path, prefix) {
    const matchOne = (p) => p === "" || path === p || path.startsWith(`${p}/`);
    return Array.isArray(prefix) ? prefix.length === 0 || prefix.some(matchOne) : matchOne(prefix);
}

export const ENV_TEMPLATE_BASENAME_RE = /^\.env\.(?:example|sample|template|defaults|dist|schema)$/i;
const SENSITIVE_BASENAME_RE =
    /^(?:\.env(?:$|[._-]|rc$)|\.npmrc$|\.pypirc$|\.netrc$|\.htpasswd$|\.pgpass$|\.my\.cnf$|\.git-credentials$|id_(?:rsa|ed25519|ecdsa|dsa))/i;
const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|ovpn|gpg|age)$/i;
export const SENSITIVE_DIR_SEGMENTS = new Set([".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure", ".gcloud"]);

export function isSensitivePath(relOrAbs) {
    const parts = String(relOrAbs ?? "")
        .replace(/^\.\//, "")
        .split(/[\\/]+/)
        .filter(Boolean);
    if (parts.length === 0) return false;
    for (let i = 0; i < parts.length; i++) {
        const lower = parts[i].toLowerCase();
        if (SENSITIVE_DIR_SEGMENTS.has(lower)) return true;
        if (lower === ".git" && (parts[i + 1]?.toLowerCase() === "config" || parts[i + 1]?.toLowerCase() === "hooks"))
            return true;
    }
    const base = parts[parts.length - 1];
    return !ENV_TEMPLATE_BASENAME_RE.test(base) && (SENSITIVE_BASENAME_RE.test(base) || SENSITIVE_EXT_RE.test(base));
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

function collapseGlobStars(pat) {
    let out = String(pat || "")
        .trim()
        .replace(/\\/g, "/")
        .replace(/^\.\//, "");
    out = out.replace(/\*{3,}/g, "**");
    while (out.includes("/**/**/")) out = out.replaceAll("/**/**/", "/**/");
    while (out.startsWith("**/**/")) out = out.slice(3);
    while (out.endsWith("/**/**")) out = out.slice(0, -3);
    return out;
}

function globToRegexBody(pattern) {
    const pat = collapseGlobStars(pattern);
    let rx = "";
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
    return rx;
}

// Backtracking-free glob matcher (`*`, `?`, `**`, `/**/`, leading `**/`, trailing `/**`).
export function matchGlob(pattern, text) {
    const pat = collapseGlobStars(pattern);
    const str = String(text ?? "");
    const pLen = pat.length;
    const sLen = str.length;
    const memo = new Uint8Array((pLen + 1) * (sLen + 1)); // 0=unvisited, 1=false, 2=true
    const match = (pi, si) => {
        if (pi === pLen) return si === sLen;
        const k = pi * (sLen + 1) + si;
        if (memo[k] !== 0) return memo[k] === 2;
        let ok = false;
        if (pat.startsWith("/**/", pi)) {
            if (si < sLen && str[si] === "/") {
                if (match(pi + 4, si + 1)) ok = true;
                else {
                    for (let j = si + 1; j < sLen; j++) {
                        if (str[j] === "/" && match(pi + 4, j + 1)) {
                            ok = true;
                            break;
                        }
                    }
                }
            }
        } else if (pi === 0 && pat.startsWith("**/")) {
            if (match(3, si)) ok = true;
            else {
                for (let j = si; j < sLen; j++) {
                    if (str[j] === "/" && match(3, j + 1)) {
                        ok = true;
                        break;
                    }
                }
            }
        } else if (pi + 3 === pLen && pat.startsWith("/**", pi)) {
            ok = si === sLen || str[si] === "/";
        } else if (pat.startsWith("**", pi)) {
            ok = match(pi + 2, si) || (si < sLen && match(pi, si + 1));
        } else if (pat[pi] === "*") {
            ok = match(pi + 1, si) || (si < sLen && str[si] !== "/" && match(pi, si + 1));
        } else if (pat[pi] === "?") {
            ok = si < sLen && str[si] !== "/" && match(pi + 1, si + 1);
        } else {
            ok = si < sLen && pat[pi] === str[si] && match(pi + 1, si + 1);
        }
        memo[k] = ok ? 2 : 1;
        return ok;
    };
    return match(0, 0);
}

export function globToRegExp(globPat) {
    let pat = collapseGlobStars(globPat);
    if (!pat) return /^$/;
    if (!pat.includes("*") && !pat.includes("?")) {
        const clean = stripTrailingSlashes(pat);
        return clean ? new RegExp(`^${clean.replace(/[.+^${}()|[\]\\]/g, "\\$&")}(?:/.*)?$`) : /^$/;
    }
    if (pat.endsWith("/")) pat += "**";
    return new RegExp(`^${globToRegexBody(pat)}$`);
}

const GENERIC_VENDOR_PATH_RE =
    /(?:^|\/)(?:vendor|third_party|third-party|external|submodules|_Index|roblox_packages|luau_packages)\//i;
const LUAU_VENDOR_PATH_RE = /(?:^|\/)(?:Packages|ServerPackages|DevPackages|RobloxPackages)\//;
const NESTED_FIXTURE_SUBPROJECT_RE =
    /(?:^|\/)(?:(?:bench|benchmarks|test|tests|__tests__|spec|specs)\/(?:fixtures|__fixtures__|testdata|__testdata__)|(?:__fixtures__|fixtures)\/[^/]+)\//i;
const FIXTURE_MARKER_FILES = [".git", ".plexer-fixture", ".fixture-root"];

export const isDependencyPath = (path) => {
    const p = String(path || "");
    return GENERIC_VENDOR_PATH_RE.test(p) || (LUAU_VENDOR_PATH_RE.test(p) && /\.luau?$/i.test(p));
};

export const isTestPath = (path) => {
    const p = String(path || "");
    if (/(?:^|\/)specs?\/[^/]*(?:openapi|asyncapi|swagger)[^/]*\.(?:ya?ml|json)$/i.test(p)) return false;
    return /(?:^|\/)(?:__tests__|tests?|testdata|specs?|bench|benchmarks?|fixtures?|__mocks__|mocks?)\/|\.(?:test|spec|bench|mock)\.[a-z0-9]+$|_(?:test|spec|bench|mock)\.(?:go|py|rb|rs|luau|lua|ts|js|tsx|jsx|mjs|cjs)$|(?:^|\/)(?:test_[^/]+|mock_[^/]+|conftest)\.(?:py|go|rb|rs|luau|lua|ts|js)$/i.test(
        p,
    );
};
export const isGeneratedPath = (path) =>
    /\.pb\.(?:go|ts|js|cc|h)$|_pb2(?:_grpc)?\.py$|\.(?:min|bundle)\.(?:js|mjs|cjs|css)$|(?:^|\/|\.)(?:generated|__generated__|gen)\.[a-z0-9]+$|(?:\b|^)(?:generated|__generated__)\//i.test(
        path || "",
    );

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
            marked = FIXTURE_MARKER_FILES.some(
                (mf) => !(opts.followNestedRepos && mf === ".git") && existsSync(join(absRoot, cur, mf)),
            );
            cache.set(cur, marked);
        }
        if (marked) return true;
    }
    return false;
}

export function fileUriToPath(uri) {
    if (!uri || typeof uri !== "string") return null;
    if (!uri.startsWith("file://")) return uri;
    try {
        return fileURLToPath(uri);
    } catch {
        try {
            const decoded = decodeURIComponent(new URL(uri).pathname);
            return /^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded;
        } catch {
            const raw = uri.slice(7);
            try {
                return decodeURIComponent(raw);
            } catch {
                return raw;
            }
        }
    }
}

export function isLexicallyWithin(rootAbs, candidateAbs, { allowEqual = true } = {}) {
    if (!rootAbs || !candidateAbs) return false;
    const rel = relative(resolve(rootAbs), resolve(candidateAbs));
    return rel === ""
        ? allowEqual
        : rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel);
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
