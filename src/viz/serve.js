/**
 * The `plexer viz` local server. Zero runtime dependencies: node:http serves
 * the viewer bundle, JSON endpoints, and an SSE channel that pings the browser
 * whenever `plexer/` changes on disk.
 *
 *   GET /                  viewer (index.html, app.js, style.css from viewerDir)
 *   GET /api/context-graph empty metadata envelope (blast graph in exported view)
 *   GET /api/code-graph    plexer/.graph/wiring.json passthrough (404 until generated)
 *   GET /api/source        repo-jailed source line excerpt for inspector preview
 *   GET /api/health        health snapshot + per-file findings from plexer/.health/state.json
 *   GET /events            SSE; fs.watch on the context dir, debounced 300ms
 */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, openSync, readdirSync, readFileSync, readSync, watch } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { deflateSync, gzipSync } from "node:zlib";
import { loadGraphCached } from "../context/graph-store.js";
import { sqliteHasGraph, sqliteWalRevision } from "../storage/sqlite-store.js";
import { computeScoreSnapshot } from "../health/scoring.js";
import { loadHealthConfig, loadHealthState, stateFilePath } from "../health/state.js";
import { buildZoneMap } from "../health/health.js";
import { buildCompactTreemapData, generateHealthTreemapHtml } from "../health/viz.js";
import { lruMapSet, resolveGitDirPath, SKIP_DIRS, tryCloseSync, tryLstatSync, tryReadFileSync, tryRealpath, tryStatSync } from "../util/fs.js";
import { git } from "../util/git.js";
import { relPosix, toPosixPath } from "../util/paths.js";
import { readSourceFile } from "../util/source.js";
import { fileReader, MAX_SOURCE_READ_BYTES } from "../util/span.js";

export const FILE_NODE_KINDS = new Set([
    "file",
    "doc",
    "manifest",
    "workflow",
    "web",
    "asset",
    "config",
    "other",
]);

const HEALTH_SEV_RANK = { critical: 4, high: 3, medium: 2, low: 1 };
const HEALTH_TIER_URGENCY = { T1: 4, T2: 3, T3: 2, T4: 1 };
const MAX_HEALTH_ISSUES_PER_FILE = 100;

function normalizeHealthRelPath(filePath) {
    return String(filePath ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
}

function recordHealthIssueForFile(byFile, iss) {
    const fileKey = normalizeHealthRelPath(iss.file);
    if (!fileKey) return;
    const entry = (byFile[fileKey] ??= {
        count: 0, total_issues: 0, max_severity: "low", max_tier: iss.tier || "T4",
        zone: iss.zone || "production", issues: [],
    });
    entry.count += 1;
    entry.total_issues = entry.count;
    if ((HEALTH_SEV_RANK[iss.severity] || 1) > (HEALTH_SEV_RANK[entry.max_severity] || 1))
        entry.max_severity = iss.severity || "medium";
    if ((HEALTH_TIER_URGENCY[iss.tier] || 0) > (HEALTH_TIER_URGENCY[entry.max_tier] || 0))
        entry.max_tier = iss.tier || "T2";
    entry.issues.push({
        id: iss.id, detector: iss.detector, tier: iss.tier, severity: iss.severity,
        span: iss.span, zone: iss.zone || entry.zone || "production", summary: iss.summary,
        ...(iss.suspect_hold ? { suspect_hold: true } : {}),
    });
}

export function buildVizHealthPayload(contextDir) {
    if (!contextDir || !existsSync(stateFilePath(contextDir))) return null;
    const state = loadHealthState(contextDir);
    const scores = computeScoreSnapshot(state);
    const byFile = Object.create(null);
    let openCount = 0;
    for (const iss of Object.values(state.issues || {})) {
        if (!iss || typeof iss !== "object" || iss.status !== "open" || iss.suppressed || typeof iss.file !== "string" || !iss.file) continue;
        openCount += 1;
        recordHealthIssueForFile(byFile, iss);
    }
    for (const entry of Object.values(byFile)) {
        if (entry.issues.length > 1) {
            entry.issues.sort((a, b) =>
                (HEALTH_SEV_RANK[b.severity] || 0) - (HEALTH_SEV_RANK[a.severity] || 0) ||
                (HEALTH_TIER_URGENCY[b.tier] || 0) - (HEALTH_TIER_URGENCY[a.tier] || 0),
            );
        }
        if (entry.issues.length > MAX_HEALTH_ISSUES_PER_FILE) {
            entry.issues.length = MAX_HEALTH_ISSUES_PER_FILE;
        }
    }
    const scanCount = Number(state.scan_count || 0);
    const scanned = scanCount > 0 || openCount > 0 || Object.keys(state.issues || {}).length > 0;
    return {
        scan_count: scanCount,
        scanned,
        open_count: openCount,
        scores: {
            strict: scores.strict,
            overall: scores.overall,
            objective: scores.objective,
            verified: scores.verified,
            wontfix_gap: Number(scores.wontfix_gap ?? 0),
            wontfix_count: Number(scores.wontfix_count ?? 0),
            scanned,
        },
        by_file: byFile,
    };
}
const PORT_ATTEMPTS = 10;
const MAX_SSE_CLIENTS = 32;
const WATCH_DEBOUNCE_MS = 300;
const SSE_HEARTBEAT_MS = 25000;
const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/i;
const LOOPBACK_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/i;
const SECRET_DIR_SEGMENTS = new Set([
    ".git",
    ".aws",
    ".ssh",
    ".gnupg",
    ".kube",
    ".docker",
    ".azure",
    ".gcloud",
    ".gem",
]);
const ENV_TEMPLATE_BASENAME_RE = /^\.env\.(?:example|sample|template|defaults|dist|schema)$/i;
const SECRET_BASENAME_RE = /^(?:\.env(?:$|[._-].*)|\.envrc(?:\..+)?|\.npmrc|\.pypirc|\.netrc|\.htpasswd|\.pgpass|\.my\.cnf|\.git-credentials|id_(?:rsa|ed25519|ecdsa|dsa).*)$/i;
const SECRET_DATA_BASENAME_RE = /^(?:credentials|secrets?)(?:$|(?:[._-][^./]+)*\.(?:json|jsonc|ya?ml|toml|ini|cfg|conf|xml|txt|env|properties|bak|local|prod|dev|staging))$/i;
const SECRET_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|ovpn|gpg|age)$/i;
const VIZ_WALK_SKIP_DIRS = new Set([
    ...SKIP_DIRS,
    ...SECRET_DIR_SEGMENTS,
    ".hg",
    ".svn",
    ".venv",
    ".next",
    ".nuxt",
    ".turbo",
    ".parcel-cache",
    ".cache",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".idea",
    ".vscode",
    "__snapshots__",
]);
const MAX_VIZ_REPO_WALK_FILES = 50_000;
const BINARY_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|tiff?|psd|pdf|zip|tar|gz|tgz|bz2|xz|7z|rar|woff2?|ttf|otf|eot|mp3|mp4|m4a|m4v|mov|avi|mkv|webm|wav|ogg|flac|wasm|sqlite3?|db|exe|dll|so|dylib|bin|class|pyc|pyo|o|a|obj|lib|rbxl|rbxm|icns|cur)$/i;
const WORKFLOW_PATH_RE = /(?:^|\/)(?:\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.ya?ml|\.circleci\/config\.ya?ml|jenkinsfile|azure-pipelines\.ya?ml|\.travis\.ya?ml|\.buildkite\/[^/]+\.ya?ml)$/i;
const MANIFEST_BASENAME_RE = /^(?:package\.json|package-lock\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|cargo\.toml|cargo\.lock|go\.mod|go\.sum|pyproject\.toml|setup\.py|setup\.cfg|requirements(?:[-.].+)?\.txt|pipfile(?:\.lock)?|poetry\.lock|gemfile(?:\.lock)?|composer\.(?:json|lock)|pom\.xml|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|cmakelists\.txt|makefile|dockerfile(?:\..+)?|docker-compose(?:\..+)?\.ya?ml|default\.project\.json|wally\.toml|wally\.lock|pesde\.toml|rokit\.toml|aftman\.toml|sidecar\.json|plugin\.json|manifest\.json|flake\.(?:nix|lock))$/i;
const DOC_EXT_RE = /\.(?:md|mdx|markdown|rst|adoc|txt|org|tex)$/i;
const DOC_BASENAME_RE = /^(?:readme|license|licence|copying|changelog|changes|history|contributing|code_of_conduct|security|authors|notice|codeowners)(?:\.[^.]+)?$/i;
const WEB_EXT_RE = /\.(?:html?|css|scss|sass|less|styl)$/i;
const ASSET_EXT_RE = /\.(?:svg|png|jpe?g|gif|webp|avif|ico|bmp|tiff?|woff2?|ttf|otf|eot|mp3|mp4|wav|ogg|webm|pdf|wasm|rbxl|rbxlx|rbxm|rbxmx)$/i;
const CONFIG_EXT_RE = /\.(?:jsonc?|ya?ml|toml|ini|cfg|conf|xml|properties|env\.example)$/i;
const CONFIG_BASENAME_RE = /^(?:\.gitignore|\.gitattributes|\.gitmodules|\.editorconfig|\.prettierrc.*|\.eslintrc.*|eslint\.config\..*|prettier\.config\..*|tsconfig.*\.json|jsconfig.*\.json|vite\.config\..*|vitest\.config\..*|jest\.config\..*|webpack\.config\..*|rollup\.config\..*|babel\.config\..*|\.babelrc.*|\.luaurc|stylua\.toml|selene\.toml|biome\.jsonc?|deno\.jsonc?)$/i;
const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|py[iw]?|rs|go|java|kt|kts|c|h|cc|hh|cpp|hpp|cxx|cs|rb|php|swift|luau?|sh|bash|zsh|fish|ps1|sql|graphql|gql|proto|vue|svelte|astro|ex|exs|erl|hrl|zig|nim|dart|scala|clj[sc]?|hs|ml|mli|fs|fsx|r|jl|pl|pm|awk|groovy|tf|hcl|sol|move|cairo)$/i;

export function classifyRepoFileKind(relPath) {
    const norm = toPosixPath(String(relPath ?? "")).replace(/^\.\//, "");
    const base = basename(norm);
    if (WORKFLOW_PATH_RE.test(norm)) return "workflow";
    if (MANIFEST_BASENAME_RE.test(base)) return "manifest";
    if (DOC_EXT_RE.test(base) || DOC_BASENAME_RE.test(base)) return "doc";
    if (WEB_EXT_RE.test(base)) return "web";
    if (ASSET_EXT_RE.test(base)) return "asset";
    if (CONFIG_BASENAME_RE.test(base) || CONFIG_EXT_RE.test(base)) return "config";
    if (CODE_EXT_RE.test(base)) return "file";
    return "other";
}

function isBinaryFile(relPath, absFile) {
    if (BINARY_EXT_RE.test(relPath)) return true;
    let fd = -1;
    try {
        fd = openSync(absFile, "r");
        const buf = Buffer.allocUnsafe(8192);
        const bytesRead = readSync(fd, buf, 0, buf.length, 0);
        if (bytesRead === 0) return false;
        // Allow UTF-16LE BOM (readSourceFile decodes it cleanly)
        if (bytesRead >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return false;
        // Reject UTF-16BE BOM or raw NUL bytes
        if (bytesRead >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return true;
        for (let i = 0; i < bytesRead; i++) {
            if (buf[i] === 0x00) return true;
        }
        return false;
    } catch {
        return false;
    } finally {
        tryCloseSync(fd);
    }
}

export function compileGitignoreRules(rootDir) {
    const raw = tryReadFileSync(join(rootDir, ".gitignore"), "utf8");
    if (!raw) return [];
    const rules = [];
    for (const rawLine of raw.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const negated = line.startsWith("!");
        let pat = negated ? line.slice(1).trim() : line;
        if (!pat) continue;
        const dirOnly = pat.endsWith("/");
        if (dirOnly) pat = pat.replace(/\/+$/, "");
        const anchored = pat.startsWith("/");
        if (anchored) pat = pat.slice(1);
        const hasSlash = pat.includes("/");
        const esc = pat
            .replace(/[.+^${}()|[\]\\]/g, "\\$&")
            .replace(/\/\*\*\//g, "\0SLASH_GLOBSTAR_SLASH\0")
            .replace(/\*\*\//g, "\0GLOBSTAR_SLASH\0")
            .replace(/\/\*\*$/g, "\0SLASH_GLOBSTAR_END\0")
            .replace(/\*\*/g, "\0GLOBSTAR\0")
            .replace(/\*/g, "[^/]*")
            .replace(/\?/g, "[^/]")
            .replace(/\0SLASH_GLOBSTAR_SLASH\0/g, "(?:/|/.+/)")
            .replace(/\0GLOBSTAR_SLASH\0/g, "(?:.*/)?")
            .replace(/\0SLASH_GLOBSTAR_END\0/g, "/.*")
            .replace(/\0GLOBSTAR\0/g, ".*");
        const re = anchored || hasSlash
            ? new RegExp(`^${esc}(?:$|/)`)
            : new RegExp(`(?:^|/)${esc}(?:$|/)`);
        rules.push({ negated, dirOnly, re });
    }
    return rules;
}

export function isIgnoredByGitignore(relPosixPath, isDir, rules) {
    if (!rules.length) return false;
    let ignored = false;
    for (let i = 0; i < rules.length; i++) {
        const r = rules[i];
        if (r.dirOnly && !isDir) continue;
        if (r.re.test(relPosixPath)) ignored = !r.negated;
    }
    return ignored;
}

function shouldSkipVizRepoPath(relPosixPath, contextRelPrefix) {
    if (!relPosixPath || relPosixPath === "." || relPosixPath.startsWith("..")) return true;
    if (isSensitiveSecretPath(relPosixPath)) return true;
    if (contextRelPrefix && (relPosixPath === contextRelPrefix || relPosixPath.startsWith(`${contextRelPrefix}/`))) {
        return true;
    }
    const segs = relPosixPath.split("/");
    for (let i = 0; i < segs.length - 1; i++) {
        if (VIZ_WALK_SKIP_DIRS.has(segs[i])) return true;
    }
    const base = segs[segs.length - 1];
    if (base === ".DS_Store" || base === "Thumbs.db") return true;
    return false;
}

function resolveContextRelPrefix(absRoot, contextDir) {
    if (!contextDir) return "";
    const relCtx = relPosix(absRoot, resolve(contextDir)).replace(/\/+$/, "");
    if (!relCtx || relCtx.startsWith("..") || isAbsolute(relCtx)) return "";
    return relCtx;
}

function collectGitRepoFiles(absRoot, contextRelPrefix, files) {
    if (!existsSync(join(absRoot, ".git"))) return false;
    const stdout = git(absRoot, ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--"]);
    if (stdout === null) return false;
    for (const raw of stdout.split("\0")) {
        if (!raw) continue;
        const rel = toPosixPath(raw).replace(/^\.\//, "");
        if (shouldSkipVizRepoPath(rel, contextRelPrefix)) continue;
        const st = tryLstatSync(resolve(absRoot, rel));
        if (!st?.isFile()) continue;
        files.add(rel);
        if (files.size >= MAX_VIZ_REPO_WALK_FILES) break;
    }
    return true;
}

function processRepoWalkEntry(ent, relDir, contextRelPrefix, rules, stack, files) {
    if (ent.isSymbolicLink()) return;
    const name = ent.name;
    const rel = relDir ? `${relDir}/${name}` : name;
    if (ent.isDirectory()) {
        if (VIZ_WALK_SKIP_DIRS.has(name) || SECRET_DIR_SEGMENTS.has(name.toLowerCase())) return;
        if (contextRelPrefix && (rel === contextRelPrefix || rel.startsWith(`${contextRelPrefix}/`))) return;
        if (isIgnoredByGitignore(rel, true, rules)) return;
        stack.push(rel);
        return;
    }
    if (!ent.isFile()) return;
    if (shouldSkipVizRepoPath(rel, contextRelPrefix)) return;
    if (isIgnoredByGitignore(rel, false, rules)) return;
    files.add(rel);
}

function walkRepoFilesFallback(absRoot, contextRelPrefix, files) {
    const rules = compileGitignoreRules(absRoot);
    const stack = [""];
    while (stack.length > 0 && files.size < MAX_VIZ_REPO_WALK_FILES) {
        const relDir = stack.pop();
        const absDir = relDir ? join(absRoot, relDir) : absRoot;
        let entries;
        try {
            entries = readdirSync(absDir, { withFileTypes: true });
        } catch {
            continue;
        }
        for (let i = 0; i < entries.length && files.size < MAX_VIZ_REPO_WALK_FILES; i++) {
            processRepoWalkEntry(entries[i], relDir, contextRelPrefix, rules, stack, files);
        }
    }
}

/**
 * Lightweight non-secret repo file inventory respecting `.gitignore` + VCS/build/secret ignores.
 * Uses `git ls-files` when a Git worktree is present, falling back to a bounded filesystem walk.
 */
export function collectRepoFileInventory(repoRoot, contextDir = null) {
    const files = new Set();
    if (!repoRoot) return files;
    const absRoot = resolve(repoRoot);
    if (!tryStatSync(absRoot)?.isDirectory()) return files;
    const contextRelPrefix = resolveContextRelPrefix(absRoot, contextDir);
    if (collectGitRepoFiles(absRoot, contextRelPrefix, files)) return files;
    walkRepoFilesFallback(absRoot, contextRelPrefix, files);
    return files;
}

/**
 * Defensive fallback: augment a loaded graph with any non-secret repo files missing from `graph.nodes`
 * (e.g. when viewing an older graph DB built before non-code repo file indexing).
 */
export function augmentGraphWithRepoFiles(graph, repoRoot, contextDir = null) {
    if (!graph || !repoRoot) return graph;
    const rawNodes = Array.isArray(graph.nodes) ? graph.nodes : [];
    const existingFilePaths = new Set();
    for (let i = 0; i < rawNodes.length; i++) {
        const n = rawNodes[i];
        if (n?.path && FILE_NODE_KINDS.has(n.kind)) {
            existingFilePaths.add(toPosixPath(n.path).replace(/^\.\//, ""));
        }
    }
    const inventory = collectRepoFileInventory(repoRoot, contextDir);
    if (inventory.size === 0) return graph;
    const added = [];
    for (const rel of inventory) {
        if (existingFilePaths.has(rel)) continue;
        added.push({
            id: rel,
            kind: classifyRepoFileKind(rel),
            name: basename(rel),
            path: rel,
            span: "",
            exported: false,
        });
    }
    if (added.length === 0) return graph;
    added.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return {
        ...graph,
        nodes: [...rawNodes, ...added],
    };
}

/**
 * True when a repo-relative path targets VCS internals, credential stores, `.env*`, or key files.
 * Unlike `isSensitiveOrDotPath`, legitimately indexed config/CI dotfiles (`.eslintrc.js`, `.github/...`)
 * remain readable when they are explicitly indexed in the codebase graph.
 */
export function isSensitiveSecretPath(relPath) {
    const raw = String(relPath ?? "").replace(/^\.\//, "");
    if (!raw) return true;
    const parts = raw.split(/[\\/]+/).filter(Boolean);
    if (parts.length === 0) return true;
    for (let i = 0; i < parts.length; i++) {
        const seg = parts[i].toLowerCase();
        if (SECRET_DIR_SEGMENTS.has(seg)) return true;
    }
    const base = parts[parts.length - 1];
    if (ENV_TEMPLATE_BASENAME_RE.test(base)) return false;
    return SECRET_BASENAME_RE.test(base) || SECRET_DATA_BASENAME_RE.test(base) || SECRET_EXT_RE.test(base);
}
const SECURITY_HEADERS = {
    "content-security-policy":
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-src 'self'; frame-ancestors 'none'",
    "cross-origin-resource-policy": "same-origin",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
};
const TREEMAP_FRAME_HEADERS = {
    "content-security-policy":
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'",
    "cross-origin-resource-policy": "same-origin",
    "x-content-type-options": "nosniff",
    "x-frame-options": "SAMEORIGIN",
    "cache-control": "no-store",
};
const STATIC_FILES = {
    "/": { file: "index.html", type: "text/html; charset=utf-8" },
    "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
    "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
    "/state.js": { file: "state.js", type: "text/javascript; charset=utf-8" },
    "/transport.js": { file: "transport.js", type: "text/javascript; charset=utf-8" },
    "/spatial.js": { file: "spatial.js", type: "text/javascript; charset=utf-8" },
    "/lod.js": { file: "lod.js", type: "text/javascript; charset=utf-8" },
    "/gl-renderer.js": { file: "gl-renderer.js", type: "text/javascript; charset=utf-8" },
    "/renderer.js": { file: "renderer.js", type: "text/javascript; charset=utf-8" },
    "/outline.js": { file: "outline.js", type: "text/javascript; charset=utf-8" },
    "/inspector.js": { file: "inspector.js", type: "text/javascript; charset=utf-8" },
    "/treemap.js": { file: "treemap.js", type: "text/javascript; charset=utf-8" },
    "/sidecar.js": { file: "sidecar.js", type: "text/javascript; charset=utf-8" },
    "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
};
function sendJson(res, status, body) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...SECURITY_HEADERS,
    });
    if (String(res.req?.method ?? "GET").toUpperCase() === "HEAD") {
        res.end();
        return;
    }
    res.end(payload);
}
function listen(server, port) {
    return new Promise((resolve, reject) => {
        const onListening = () => {
            server.removeListener("error", onError);
            resolve(true);
        };
        const onError = (err) => {
            server.removeListener("listening", onListening);
            if (err.code === "EADDRINUSE")
                resolve(false);
            else
                reject(err);
        };
        server.once("error", onError);
        server.listen(port, "127.0.0.1", onListening);
    });
}
function isPathAllowedInRepoInventory(relCheck, repoRoot, contextDir) {
    const graph = contextDir ? loadGraphCached(contextDir) : null;
    const isIndexed = graph?._nodesByPath
        ? graph._nodesByPath.has(relCheck)
        : Boolean(graph?.nodes?.some((n) => n.path === relCheck));
    if (isIndexed) return true;
    return collectRepoFileInventory(repoRoot, contextDir).has(relCheck);
}

function parseSourceLineRange(spanParam, totalLines, full) {
    let startLine = 1;
    let endLine = Math.min(totalLines, full ? 250 : 45);
    const m = /^[Ll]?(\d+)(?:[-:][Ll]?(\d+))?$/.exec(spanParam);
    if (m) {
        startLine = Math.max(1, Math.min(totalLines || 1, Number(m[1])));
        endLine = m[2]
            ? Math.max(startLine, Math.min(totalLines, Number(m[2])))
            : Math.min(totalLines, startLine + 34);
    }
    const maxLines = full ? 300 : 120;
    const cappedEnd = Math.min(totalLines, endLine, startLine + maxLines - 1);
    return { startLine, endLine, cappedEnd };
}

function buildSourceExcerptSuccess(relCheck, spanParam, raw, full) {
    if (raw.length === 0) {
        return {
            status: 200,
            body: {
                path: relCheck,
                span: spanParam || "0-0",
                startLine: 0,
                endLine: 0,
                spanEndLine: 0,
                totalLines: 0,
                truncated: false,
                lines: [],
            },
        };
    }
    const allLines = raw.split(/\r?\n/);
    if (allLines.length > 1 && allLines[allLines.length - 1] === "") {
        allLines.pop();
    }
    const totalLines = allLines.length;
    const { startLine, endLine, cappedEnd } = parseSourceLineRange(spanParam, totalLines, full);
    const lines = [];
    for (let ln = startLine; ln <= cappedEnd; ln++) {
        lines.push({ n: ln, text: allLines[ln - 1] ?? "" });
    }
    return {
        status: 200,
        body: {
            path: relCheck,
            span: spanParam || `${startLine}-${cappedEnd}`,
            startLine,
            endLine: cappedEnd,
            spanEndLine: endLine,
            totalLines,
            truncated: endLine > cappedEnd,
            lines,
        },
    };
}

function validateRealSourceFile(absFile, realRepoRoot, relCheck) {
    if (!existsSync(absFile)) {
        return { error: { status: 404, body: { error: "source file not found" } } };
    }
    const realFile = tryRealpath(absFile);
    const realRel = relPosix(realRepoRoot, realFile);
    if (!realRel || realRel.startsWith("..") || isAbsolute(realRel) || isSensitiveSecretPath(realRel)) {
        return { error: { status: 403, body: { error: "path outside repository root or restricted" } } };
    }
    const realStat = tryStatSync(realFile);
    if (!realStat?.isFile()) {
        return { error: { status: 404, body: { error: "source file not found" } } };
    }
    if (realStat.size > MAX_SOURCE_READ_BYTES) {
        return { error: { status: 413, body: { error: "source file too large or not a regular file" } } };
    }
    if (isBinaryFile(relCheck, realFile)) {
        return { error: { status: 415, body: { error: "binary file preview is not supported", binary: true } } };
    }
    return { realFile };
}

export function readJailedSourceExcerpt(repoRoot, realRepoRoot, contextDir, opts = {}) {
    const relPath = String(opts.relPath ?? "").trim();
    const spanParam = String(opts.spanParam ?? "").trim();
    const full = opts.full === true || opts.full === "1";
    if (!relPath) {
        return { status: 400, body: { error: "missing path parameter" } };
    }
    const absFile = resolve(repoRoot, relPath);
    const relCheck = relPosix(repoRoot, absFile);
    if (!relCheck || relCheck.startsWith("..") || isAbsolute(relCheck) || isSensitiveSecretPath(relCheck)) {
        return { status: 403, body: { error: "path outside repository root or restricted" } };
    }
    if (!isPathAllowedInRepoInventory(relCheck, repoRoot, contextDir)) {
        return { status: 403, body: { error: "file is not in the repository file inventory" } };
    }
    try {
        const checked = validateRealSourceFile(absFile, realRepoRoot, relCheck);
        if (checked.error) return checked.error;
        const raw = readSourceFile(checked.realFile);
        if (raw === null) {
            return { status: 500, body: { error: "unable to read source file" } };
        }
        return buildSourceExcerptSuccess(relCheck, spanParam, raw, full);
    } catch {
        return { status: 500, body: { error: "unable to read source file" } };
    }
}

const MAX_VIZ_PAYLOAD_CACHE = 8;
const codeGraphPayloadCache = new Map();
const treemapPayloadCache = new Map();
const treemapDataPayloadCache = new Map();

function internStringTable(table, indexMap, val) {
    const str = val == null ? "" : String(val);
    let idx = indexMap.get(str);
    if (idx === undefined) {
        idx = table.length;
        table.push(str);
        indexMap.set(str, idx);
    }
    return idx;
}

const COMPACT_CORE_NODE_KEYS = new Set(["id", "path", "kind", "name", "span", "signature", "summary", "exported", "chars"]);

function extractNodeExtraProps(nd) {
    let nodeExtra = null;
    for (const k in nd) {
        if (COMPACT_CORE_NODE_KEYS.has(k) || nd[k] === undefined || !Object.hasOwn(nd, k)) continue;
        (nodeExtra ??= {})[k] = nd[k];
    }
    return nodeExtra;
}

function encodeCompactNodesColumnar(rawNodes, paths, pathMap, kinds, kindMap) {
    const n = rawNodes.length;
    const nodeIdxById = new Map();
    const id = new Array(n);
    const pathIdx = new Array(n);
    const kindIdx = new Array(n);
    const name = new Array(n);
    const span = new Array(n);
    const sig = new Array(n);
    const sum = new Array(n);
    const exp = new Array(n);
    const chars = new Array(n);
    let hasSig = false, hasSum = false, hasChars = false, extra = null;
    for (let i = 0; i < n; i++) {
        const nd = rawNodes[i];
        id[i] = nd.id ?? "";
        nodeIdxById.set(id[i], i);
        pathIdx[i] = nd.path ? internStringTable(paths, pathMap, nd.path) : -1;
        kindIdx[i] = internStringTable(kinds, kindMap, nd.kind ?? "symbol");
        name[i] = nd.name ?? "";
        span[i] = nd.span ?? "";
        sig[i] = nd.signature ?? "";
        if (sig[i]) hasSig = true;
        sum[i] = nd.summary ?? "";
        if (sum[i]) hasSum = true;
        exp[i] = nd.exported ? 1 : 0;
        chars[i] = nd.chars ?? 0;
        if (chars[i]) hasChars = true;
        const nodeExtra = extractNodeExtraProps(nd);
        if (nodeExtra) (extra ??= {})[i] = nodeExtra;
    }
    const nodesCol = { n, id, pathIdx, kindIdx, name, span, exp };
    if (hasSig) nodesCol.sig = sig;
    if (hasSum) nodesCol.sum = sum;
    if (hasChars) nodesCol.chars = chars;
    if (extra) nodesCol.extra = extra;
    return { nodesCol, nodeIdxById };
}

function extractCompactEdgeMeta(e) {
    if (e.rawRef === undefined && e.refKind === undefined && e.reason === undefined) return null;
    const entry = {};
    if (e.rawRef !== undefined) entry.rawRef = e.rawRef;
    if (e.refKind !== undefined) entry.refKind = e.refKind;
    if (e.reason !== undefined) entry.reason = e.reason;
    return entry;
}

function recordCompactEdgeSparseFields(i, e, sIdx, tIdx, sparse) {
    if (sIdx === undefined) (sparse.extSrc ??= {})[i] = e.source;
    if (tIdx === undefined) (sparse.extTgt ??= {})[i] = e.target;
    if (Array.isArray(e.sites) && e.sites.length > 0) (sparse.sites ??= {})[i] = e.sites;
    if (e.broken) (sparse.broken ??= {})[i] = 1;
    const edgeMeta = extractCompactEdgeMeta(e);
    if (edgeMeta) (sparse.meta ??= {})[i] = edgeMeta;
}

function encodeCompactEdgesColumnar(rawEdges, nodeIdxById, rels, relMap, confs, confMap) {
    const m = rawEdges.length;
    const src = new Array(m), tgt = new Array(m), relIdx = new Array(m), confIdx = new Array(m), typeOnly = new Array(m);
    const sparse = { extSrc: null, extTgt: null, sites: null, broken: null, meta: null };
    let hasTypeOnly = false;
    for (let i = 0; i < m; i++) {
        const e = rawEdges[i];
        const sIdx = nodeIdxById.get(e.source);
        const tIdx = nodeIdxById.get(e.target);
        src[i] = sIdx ?? -1;
        tgt[i] = tIdx ?? -1;
        relIdx[i] = internStringTable(rels, relMap, e.relation ?? "calls");
        confIdx[i] = internStringTable(confs, confMap, e.confidence ?? "extracted");
        typeOnly[i] = e.typeOnly ? 1 : 0;
        if (typeOnly[i]) hasTypeOnly = true;
        recordCompactEdgeSparseFields(i, e, sIdx, tIdx, sparse);
    }
    const edgesCol = { m, src, tgt, relIdx, confIdx };
    if (sparse.extSrc) edgesCol.extSrc = sparse.extSrc;
    if (sparse.extTgt) edgesCol.extTgt = sparse.extTgt;
    if (hasTypeOnly) edgesCol.typeOnly = typeOnly;
    if (sparse.sites) edgesCol.sites = sparse.sites;
    if (sparse.broken) edgesCol.broken = sparse.broken;
    if (sparse.meta) edgesCol.meta = sparse.meta;
    return edgesCol;
}

/**
 * Encode a GraphV1 payload into compact columnar `plexer-cg-v2` JSON structure
 * deduplicating paths, kinds, relations, confidence tiers, and edge endpoints.
 */
export function encodeCompactCodeGraph(graph) {
    const rawNodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
    const rawEdges = Array.isArray(graph?.edges) ? graph.edges : [];
    const paths = [], pathMap = new Map(), kinds = [], kindMap = new Map();
    const rels = [], relMap = new Map(), confs = [], confMap = new Map();
    const { nodesCol, nodeIdxById } = encodeCompactNodesColumnar(rawNodes, paths, pathMap, kinds, kindMap);
    const edgesCol = encodeCompactEdgesColumnar(rawEdges, nodeIdxById, rels, relMap, confs, confMap);
    return { format: "plexer-cg-v2", meta: graph?.meta ?? {}, paths, kinds, rels, confs, nodes: nodesCol, edges: edgesCol };
}

function statStamp(filePath) {
    const st = tryStatSync(filePath);
    return st ? `${st.dev}:${st.ino}:${st.size}:${Math.round(st.mtimeMs)}` : "missing";
}

function makeVizEtag(prefix, revKey) {
    return `"${prefix}-${createHash("sha1").update(revKey).digest("hex").slice(0, 16)}"`;
}

function graphRevStamp(absDir) {
    if (sqliteHasGraph(absDir)) {
        const r = sqliteWalRevision(absDir);
        if (r)
            return `sql:${r.ino}:${r.size}:${Math.round(r.mtimeMs)}:${r.walSize}:${Math.round(r.walMtimeMs)}`;
    }
    return statStamp(join(absDir, ".graph", "wiring.json"));
}

/** Return cached compact columnar `/api/code-graph` JSON + gzip/deflate buffers and ETag. */
export function getCachedCodeGraphPayload(contextDir, repoRoot = null) {
    if (!contextDir) return null;
    const absDir = resolve(contextDir);
    const inferredRoot = repoRoot ? resolve(repoRoot) : (basename(absDir) === "plexer" ? dirname(absDir) : null);
    const cacheKey = inferredRoot ? `${absDir}|${inferredRoot}` : absDir;
    const rev = graphRevStamp(absDir);
    const hit = codeGraphPayloadCache.get(cacheKey);
    if (hit && hit.rev === rev) {
        codeGraphPayloadCache.delete(cacheKey);
        codeGraphPayloadCache.set(cacheKey, hit);
        return hit.value;
    }
    const parsed = loadGraphCached(absDir);
    if (!parsed) {
        lruMapSet(codeGraphPayloadCache, cacheKey, { rev, value: null }, MAX_VIZ_PAYLOAD_CACHE);
        return null;
    }
    const augmented = inferredRoot ? augmentGraphWithRepoFiles(parsed, inferredRoot, absDir) : parsed;
    const compact = encodeCompactCodeGraph(augmented);
    const json = JSON.stringify(compact);
    const gzip = gzipSync(json, { level: 6 });
    const deflate = deflateSync(json, { level: 6 });
    const value = {
        rev,
        format: "plexer-cg-v2",
        json,
        gzip,
        deflate,
        etag: makeVizEtag("cg2", rev),
    };
    lruMapSet(codeGraphPayloadCache, cacheKey, { rev, value }, MAX_VIZ_PAYLOAD_CACHE);
    return value;
}

export function treemapRevStamp(absRoot, absCtx) {
    const gitDir = resolveGitDirPath(absRoot);
    const commonRaw = gitDir ? tryReadFileSync(join(gitDir, "commondir"), "utf8")?.trim() : null;
    const packedRefsDir = gitDir && commonRaw
        ? (isAbsolute(commonRaw) ? commonRaw : resolve(gitDir, commonRaw))
        : gitDir;
    const gitStamp = gitDir
        ? `${statStamp(join(gitDir, "HEAD"))}|${statStamp(join(gitDir, "logs", "HEAD"))}|${statStamp(join(packedRefsDir, "packed-refs"))}`
        : "missing|missing|missing";
    return `${graphRevStamp(absCtx)}|${statStamp(join(absCtx, ".health", "state.json"))}|${statStamp(join(absCtx, ".health", "config.json"))}|${gitStamp}`;
}

/** Return cached `/api/treemap` HTML and ETag keyed by graph + health state/config + git stats. */
export function getCachedTreemapPayload(repoRoot, contextDir) {
    if (!repoRoot || !contextDir) return null;
    const absRoot = resolve(repoRoot);
    const absCtx = resolve(contextDir);
    const key = `${absRoot}|${absCtx}`;
    const rev = treemapRevStamp(absRoot, absCtx);
    const hit = treemapPayloadCache.get(key);
    if (hit && hit.rev === rev) {
        treemapPayloadCache.delete(key);
        treemapPayloadCache.set(key, hit);
        return hit.value;
    }
    const html = renderHealthTreemapHtml(absRoot, absCtx);
    const value = html ? { rev, html, etag: makeVizEtag("tm", rev) } : null;
    lruMapSet(treemapPayloadCache, key, { rev, value }, MAX_VIZ_PAYLOAD_CACHE);
    return value;
}

/** Return cached compact JSON `/api/treemap-data` payload and ETag keyed by graph + health + git stats. */
export function getCachedTreemapDataPayload(repoRoot, contextDir) {
    if (!repoRoot || !contextDir) return null;
    const absRoot = resolve(repoRoot);
    const absCtx = resolve(contextDir);
    const key = `${absRoot}|${absCtx}`;
    const rev = treemapRevStamp(absRoot, absCtx);
    const hit = treemapDataPayloadCache.get(key);
    if (hit && hit.rev === rev) {
        treemapDataPayloadCache.delete(key);
        treemapDataPayloadCache.set(key, hit);
        return hit.value;
    }
    const data = renderHealthTreemapData(absRoot, absCtx);
    if (!data) {
        lruMapSet(treemapDataPayloadCache, key, { rev, value: null }, MAX_VIZ_PAYLOAD_CACHE);
        return null;
    }
    const json = JSON.stringify(data);
    const gzip = gzipSync(json, { level: 6 });
    const deflate = deflateSync(json, { level: 6 });
    const value = { rev, data, json, gzip, deflate, etag: makeVizEtag("tmd", rev) };
    lruMapSet(treemapDataPayloadCache, key, { rev, value }, MAX_VIZ_PAYLOAD_CACHE);
    return value;
}

function etagMatches(req, etag) {
    const raw = String(req?.headers?.["if-none-match"] ?? "").trim();
    if (!raw) return false;
    if (raw === "*") return true;
    return raw.split(",").some((part) => part.trim().replace(/^W\//, "") === etag);
}

export function renderHealthTreemapData(repoRoot, contextDir) {
    if (!repoRoot || !contextDir) return null;
    const graph = loadGraphCached(contextDir);
    if (!graph) return null;
    const state = loadHealthState(contextDir);
    const config = loadHealthConfig(contextDir);
    const zoneMap = buildZoneMap(graph, config, repoRoot);
    const readLines = fileReader(repoRoot);
    return buildCompactTreemapData(contextDir, graph, state, zoneMap, readLines, { rootDir: repoRoot });
}

export function renderHealthTreemapHtml(repoRoot, contextDir) {
    if (!repoRoot || !contextDir)
        return null;
    const graph = loadGraphCached(contextDir);
    if (!graph)
        return null;
    const state = loadHealthState(contextDir);
    const config = loadHealthConfig(contextDir);
    const zoneMap = buildZoneMap(graph, config, repoRoot);
    const readLines = fileReader(repoRoot);
    const res = generateHealthTreemapHtml(contextDir, graph, state, zoneMap, readLines, {
        rootDir: repoRoot,
        write: false,
    });
    return res?.html || null;
}

function handleSourceApiRequest(parsedUrl, res, repoRoot, realRepoRoot, contextDir) {
    const { status, body } = readJailedSourceExcerpt(repoRoot, realRepoRoot, contextDir, {
        relPath: parsedUrl.searchParams.get("path") ?? "",
        spanParam: parsedUrl.searchParams.get("span") ?? "",
        full: parsedUrl.searchParams.get("full") === "1",
    });
    sendJson(res, status, body);
}

function handleVizEventsRequest(req, res, method, sseClients) {
    res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
        ...SECURITY_HEADERS,
    });
    if (method === "HEAD") {
        res.end();
        return;
    }
    res.write(": connected\n\n");
    while (sseClients.size >= MAX_SSE_CLIENTS) {
        const oldest = sseClients.values().next().value;
        if (!oldest) break;
        sseClients.delete(oldest);
        try {
            oldest.end();
        }
        catch {
            oldest.destroy?.();
        }
    }
    sseClients.add(res);
    const cleanup = () => sseClients.delete(res);
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
}

function acceptVizHttpRequest(req, res, boundPort) {
    const hostHeader = String(req.headers?.host ?? "").trim();
    const hostMatch = LOOPBACK_HOST_RE.exec(hostHeader);
    if (!hostMatch || (boundPort && Number(hostMatch[1] || 80) !== boundPort)) {
        sendJson(res, 403, { error: "forbidden Host header" });
        return null;
    }
    const secFetchSite = String(req.headers?.["sec-fetch-site"] ?? "").trim().toLowerCase();
    const originHeader = String(req.headers?.origin ?? "").trim();
    const originMatch = originHeader ? LOOPBACK_ORIGIN_RE.exec(originHeader) : null;
    const originPortMismatch = Boolean(originHeader) && (!originMatch || (boundPort && Number(originMatch[1] || 80) !== boundPort));
    if ((secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") || originPortMismatch) {
        sendJson(res, 403, { error: "cross-site requests are forbidden" });
        return null;
    }
    const method = String(req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
        sendJson(res, 405, { error: "method not allowed" });
        return null;
    }
    const rawTarget = String(req.url ?? "/");
    if (!rawTarget.startsWith("/") || rawTarget.startsWith("//")) {
        sendJson(res, 400, { error: "invalid request URL" });
        return null;
    }
    try {
        return { method, parsedUrl: new URL(rawTarget, "http://127.0.0.1") };
    } catch {
        sendJson(res, 400, { error: "invalid request URL" });
        return null;
    }
}

const staticAssetCache = new Map();

function serveVizStaticAsset(path, method, req, res, viewerDir) {
    const asset = Object.hasOwn(STATIC_FILES, path) ? STATIC_FILES[path] : null;
    if (!asset) return false;
    const file = join(viewerDir, asset.file);
    if (!existsSync(file)) {
        res.writeHead(404, { "content-type": "text/plain", ...SECURITY_HEADERS });
        res.end(method === "HEAD" ? undefined : "viewer bundle missing — run the package build");
        return true;
    }
    const st = tryStatSync(file);
    const stamp = st ? `${st.size}:${Math.round(st.mtimeMs)}` : "0";
    let cached = staticAssetCache.get(file);
    if (!cached || cached.stamp !== stamp) {
        const buf = readFileSync(file);
        cached = { stamp, buf, etag: makeVizEtag("st", `${file}|${stamp}`) };
        if (staticAssetCache.size > 64) staticAssetCache.clear();
        staticAssetCache.set(file, cached);
    }
    if (etagMatches(req, cached.etag)) {
        res.writeHead(304, { etag: cached.etag, "cache-control": "no-cache", ...SECURITY_HEADERS });
        res.end();
        return true;
    }
    res.writeHead(200, {
        "content-type": asset.type,
        "content-length": cached.buf.byteLength,
        "cache-control": "no-cache",
        etag: cached.etag,
        ...SECURITY_HEADERS,
    });
    res.end(method === "HEAD" ? undefined : cached.buf);
    return true;
}

function selectNegotiatedBody(req, cached) {
    const ae = String(req?.headers?.["accept-encoding"] ?? "").toLowerCase();
    if (cached.gzip && /\bgzip\b/.test(ae)) {
        return { body: cached.gzip, encoding: "gzip" };
    }
    if (cached.deflate && /\bdeflate\b/.test(ae)) {
        return { body: cached.deflate, encoding: "deflate" };
    }
    return { body: cached.json, encoding: null };
}

function sendCachedJsonResponse(req, method, res, cached) {
    if (etagMatches(req, cached.etag)) {
        res.writeHead(304, { etag: cached.etag, "cache-control": "no-cache", vary: "Accept-Encoding", ...SECURITY_HEADERS });
        res.end();
        return;
    }
    const { body, encoding } = selectNegotiatedBody(req, cached);
    const headers = {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-cache",
        vary: "Accept-Encoding",
        etag: cached.etag,
        ...SECURITY_HEADERS,
    };
    if (encoding) headers["content-encoding"] = encoding;
    res.writeHead(200, headers);
    res.end(method === "HEAD" ? undefined : body);
}

function serveTreemapHtmlApi(req, method, res, repoRoot, contextDir) {
    const cached = getCachedTreemapPayload(repoRoot, contextDir);
    if (!cached?.html) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8", ...TREEMAP_FRAME_HEADERS });
        res.end(method === "HEAD" ? undefined : "treemap unavailable — build index first");
        return;
    }
    if (etagMatches(req, cached.etag)) {
        res.writeHead(304, { ...TREEMAP_FRAME_HEADERS, "cache-control": "no-cache", etag: cached.etag });
        res.end();
        return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...TREEMAP_FRAME_HEADERS, "cache-control": "no-cache", etag: cached.etag });
    res.end(method === "HEAD" ? undefined : cached.html);
}

function serveTreemapDataApi(req, method, res, repoRoot, contextDir) {
    const cached = getCachedTreemapDataPayload(repoRoot, contextDir);
    if (!cached?.json) sendJson(res, 404, { error: "treemap unavailable — build index first" });
    else sendCachedJsonResponse(req, method, res, cached);
}

function dispatchVizApiRoute(parsedUrl, method, req, res, opts, repoRoot, realRepoRoot, sseClients, onGraphServed) {
    const path = parsedUrl.pathname;
    if (path === "/api/context-graph") { sendJson(res, 200, { nodes: [], edges: [], meta: { repoName: opts.repoName } }); return; }
    if (path === "/api/code-graph") {
        const cached = getCachedCodeGraphPayload(opts.contextDir, repoRoot);
        if (!cached) { sendJson(res, 404, { error: "no wiring graph in this context dir — run `plexer build` first" }); return; }
        onGraphServed?.(cached.rev);
        sendCachedJsonResponse(req, method, res, cached);
        return;
    }
    if (path === "/api/source") { handleSourceApiRequest(parsedUrl, res, repoRoot, realRepoRoot, opts.contextDir); return; }
    if (path === "/api/health") { sendJson(res, 200, buildVizHealthPayload(opts.contextDir) ?? { open_count: 0, by_file: {}, scores: null }); return; }
    if (path === "/api/treemap-data" || (path === "/api/treemap" && parsedUrl.searchParams.get("format") === "json")) {
        serveTreemapDataApi(req, method, res, repoRoot, opts.contextDir);
        return;
    }
    if (path === "/api/treemap") { serveTreemapHtmlApi(req, method, res, repoRoot, opts.contextDir); return; }
    if (path === "/events") { handleVizEventsRequest(req, res, method, sseClients); return; }
    res.writeHead(404, { "content-type": "text/plain", ...SECURITY_HEADERS });
    res.end(method === "HEAD" ? undefined : "not found");
}

function handleVizHttpRequest(req, res, opts, repoRoot, realRepoRoot, sseClients, boundPort, onGraphServed) {
    const validated = acceptVizHttpRequest(req, res, boundPort);
    if (!validated) return;
    if (serveVizStaticAsset(validated.parsedUrl.pathname, validated.method, req, res, opts.viewerDir)) return;
    dispatchVizApiRoute(validated.parsedUrl, validated.method, req, res, opts, repoRoot, realRepoRoot, sseClients, onGraphServed);
}

function edgeDeltaKey(e) {
    const siteCount = Array.isArray(e.sites) ? e.sites.length : 0;
    return `${e.source}\0${e.relation ?? ""}\0${e.target}\0${e.confidence ?? ""}\0${e.typeOnly ? 1 : 0}\0${siteCount}\0${e.broken ? 1 : 0}\0${e.rawRef ?? ""}\0${e.refKind ?? ""}\0${e.reason ?? ""}`;
}

function snapshotGraphForDelta(graph, rev) {
    if (!graph) return null;
    const nodesById = new Map();
    for (const n of graph.nodes ?? []) {
        nodesById.set(n.id, [
            n.id,
            n.path ?? "",
            n.kind ?? "",
            n.name ?? "",
            n.span ?? "",
            n.signature ?? "",
            n.summary ?? "",
            n.exported ? 1 : 0,
            n.chars ?? 0,
            n.lineCount ?? 0,
        ]);
    }
    const edgesByKey = new Map();
    for (const e of graph.edges ?? []) {
        edgesByKey.set(edgeDeltaKey(e), e);
    }
    return { rev, nodesById, edgesByKey };
}

function nodeSnapshotChanged(prev, n) {
    return prev[1] !== (n.path ?? "") || prev[2] !== (n.kind ?? "") || prev[3] !== (n.name ?? "") ||
        prev[4] !== (n.span ?? "") || prev[5] !== (n.signature ?? "") || prev[6] !== (n.summary ?? "") ||
        prev[7] !== (n.exported ? 1 : 0) || prev[8] !== (n.chars ?? 0) || prev[9] !== (n.lineCount ?? 0);
}

function diffGraphNodesForDelta(prevNodesById, nextNodes) {
    const addedNodes = [], updatedNodes = [], removedNodeIds = [], nextIds = new Set();
    for (const n of nextNodes ?? []) {
        nextIds.add(n.id);
        const prev = prevNodesById.get(n.id);
        if (!prev) addedNodes.push(n);
        else if (nodeSnapshotChanged(prev, n)) updatedNodes.push(n);
    }
    for (const id of prevNodesById.keys()) {
        if (!nextIds.has(id)) removedNodeIds.push(id);
    }
    return { addedNodes, updatedNodes, removedNodeIds };
}

function diffGraphEdgesForDelta(prevEdgesByKey, nextEdges) {
    const addedEdges = [], removedEdges = [], nextEdgeKeys = new Set();
    for (const e of nextEdges ?? []) {
        const key = edgeDeltaKey(e);
        nextEdgeKeys.add(key);
        if (!prevEdgesByKey.has(key)) addedEdges.push(e);
    }
    for (const [key, e] of prevEdgesByKey) {
        if (!nextEdgeKeys.has(key)) {
            const removed = { source: e.source, target: e.target, relation: e.relation };
            if (e.broken) removed.broken = true;
            if (e.rawRef !== undefined) removed.rawRef = e.rawRef;
            removedEdges.push(removed);
        }
    }
    return { addedEdges, removedEdges };
}

function computeGraphDelta(prevSnap, nextGraph, nextRev) {
    if (!prevSnap || !nextGraph) return null;
    const { addedNodes, updatedNodes, removedNodeIds } = diffGraphNodesForDelta(prevSnap.nodesById, nextGraph.nodes);
    const { addedEdges, removedEdges } = diffGraphEdgesForDelta(prevSnap.edgesByKey, nextGraph.edges);
    if (addedNodes.length + updatedNodes.length + removedNodeIds.length > 250 || addedEdges.length + removedEdges.length > 1000)
        return null;
    return { rev: nextRev, addedNodes, updatedNodes, removedNodeIds, addedEdges, removedEdges };
}

async function bindVizPortWithFallback(server, requestedPort) {
    if (requestedPort === 0) {
        if (await listen(server, 0)) {
            const addr = server.address();
            if (addr && typeof addr === "object" && addr.port) return addr.port;
        }
    }
    const basePort = Number.isInteger(requestedPort) && requestedPort > 0 && requestedPort <= 65535 ? requestedPort : 4400;
    for (let i = 0; i < PORT_ATTEMPTS && basePort + i <= 65535; i++) {
        const candidate = basePort + i;
        if (await listen(server, candidate)) return candidate;
    }
    const maxTried = Math.min(65535, basePort + PORT_ATTEMPTS - 1);
    throw new Error(`no free port in ${basePort}–${maxTried}`);
}

function broadcastVizSseFrame(sseClients, frame) {
    for (const client of sseClients) {
        if (client.destroyed || client.writableEnded) { sseClients.delete(client); continue; }
        try { client.write(frame); } catch { sseClients.delete(client); }
    }
}

function dirInodeKey(dir) {
    const st = tryStatSync(dir);
    return st ? `${st.dev}:${st.ino}` : null;
}

function closeWatcherSafe(watcher) {
    if (!watcher) return false;
    try {
        watcher.close();
        return true;
    } catch {
        return false;
    }
}

function watchDirSafe(watchers, dir, onEvent) {
    const ino = dirInodeKey(dir);
    const existing = watchers.get(dir);
    if (existing) {
        if (ino && existing.ino === ino) return true;
        closeWatcherSafe(existing.watcher);
        watchers.delete(dir);
    }
    if (!ino) return false;
    try {
        const w = watch(dir, (eventType, filename) => onEvent(eventType, filename));
        w.on("error", () => {
            closeWatcherSafe(w);
            if (watchers.get(dir)?.watcher === w) watchers.delete(dir);
        });
        watchers.set(dir, { watcher: w, ino });
        return true;
    } catch {
        return false;
    }
}

function createVizDeltaBroadcaster(opts, repoRoot, sseClients) {
    const state = {
        lastDeltaSnap: null,
        lastHealthStamp: statStamp(join(opts.contextDir, ".health", "state.json")),
        debounce: null,
    };
    const loadAugmentedGraph = () => {
        const g = loadGraphCached(opts.contextDir);
        return g ? augmentGraphWithRepoFiles(g, repoRoot, opts.contextDir) : null;
    };
    const refreshDeltaBaseline = (rev) => {
        if (state.lastDeltaSnap?.rev === rev) return;
        const g = loadAugmentedGraph();
        if (g) state.lastDeltaSnap = snapshotGraphForDelta(g, rev);
    };
    const emitDeltaOrChange = () => {
        if (sseClients.size === 0) return;
        const nextRev = graphRevStamp(resolve(opts.contextDir));
        const nextHealthStamp = statStamp(join(opts.contextDir, ".health", "state.json"));
        const healthChanged = nextHealthStamp !== state.lastHealthStamp;
        state.lastHealthStamp = nextHealthStamp;
        if (state.lastDeltaSnap && nextRev !== state.lastDeltaSnap.rev) {
            const nextGraph = loadAugmentedGraph();
            const delta = computeGraphDelta(state.lastDeltaSnap, nextGraph, nextRev);
            if (nextGraph) state.lastDeltaSnap = snapshotGraphForDelta(nextGraph, nextRev);
            if (delta) {
                broadcastVizSseFrame(sseClients, `event: delta\ndata: ${JSON.stringify({ ...delta, healthChanged })}\n\n`);
                return;
            }
        } else if (state.lastDeltaSnap && healthChanged) {
            broadcastVizSseFrame(sseClients, `event: delta\ndata: ${JSON.stringify({ rev: nextRev, addedNodes: [], updatedNodes: [], removedNodeIds: [], addedEdges: [], removedEdges: [], healthChanged: true })}\n\n`);
            return;
        }
        broadcastVizSseFrame(sseClients, "data: change\n\n");
    };
    const notifyChange = () => {
        clearTimeout(state.debounce);
        state.debounce = setTimeout(emitDeltaOrChange, WATCH_DEBOUNCE_MS);
        state.debounce.unref?.();
    };
    const clearPending = () => clearTimeout(state.debounce);
    return { refreshDeltaBaseline, notifyChange, clearPending };
}

function ensureAllVizWatchers(ctxDir, watchers, notifyChange) {
    const reensure = () => ensureAllVizWatchers(ctxDir, watchers, notifyChange);
    if (existsSync(ctxDir)) {
        watchDirSafe(watchers, ctxDir, () => { reensure(); notifyChange(); });
    } else {
        watchDirSafe(watchers, dirname(ctxDir), () => { reensure(); notifyChange(); });
    }
    for (const subDir of [join(ctxDir, ".graph"), join(ctxDir, ".health"), join(ctxDir, ".cache")]) {
        watchDirSafe(watchers, subDir, (eventType) => {
            if (eventType === "rename") reensure();
            notifyChange();
        });
    }
}

export async function startVizServer(opts) {
    const repoRoot = resolve(opts.root ?? dirname(opts.contextDir));
    const realRepoRoot = tryRealpath(repoRoot);
    const sseClients = new Set();
    let port = 0;
    const broadcaster = createVizDeltaBroadcaster(opts, repoRoot, sseClients);
    const server = createServer((req, res) => {
        try { handleVizHttpRequest(req, res, opts, repoRoot, realRepoRoot, sseClients, port, broadcaster.refreshDeltaBaseline); }
        catch {
            if (!res.headersSent) sendJson(res, 500, { error: "internal server error" });
            else res.destroy();
        }
    });
    port = await bindVizPortWithFallback(server, opts?.port);
    const watchers = new Map();
    ensureAllVizWatchers(opts.contextDir, watchers, broadcaster.notifyChange);
    const heartbeatTimer = setInterval(() => {
        if (sseClients.size > 0) broadcastVizSseFrame(sseClients, ": ping\n\n");
    }, SSE_HEARTBEAT_MS);
    heartbeatTimer.unref?.();
    let closePromise = null;
    return {
        url: `http://127.0.0.1:${port}`, port,
        close() {
            if (closePromise) return closePromise;
            broadcaster.clearPending();
            clearInterval(heartbeatTimer);
            for (const entry of watchers.values()) closeWatcherSafe(entry.watcher);
            watchers.clear();
            for (const client of sseClients) client.end();
            sseClients.clear();
            server.closeAllConnections?.();
            closePromise = new Promise((resolveClose, rejectClose) => server.close((err) => (err ? rejectClose(err) : resolveClose())));
            return closePromise;
        },
    };
}
