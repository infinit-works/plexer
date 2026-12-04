/**
 * 6th Mechanical Dimension: `repo_integrity` ("Link Health & Contract Drift").
 *
 * Detectors:
 *  - `doc_drift`: broken `doc_link` artifact edges (plus standalone markdown link/span fallback)
 *  - `manifest_drift`: broken `manifest_link` / `workflow_link` / `asset_link` edges (plus manifest fallback)
 *  - `dependency_health`: unused declared runtime dependencies & undeclared phantom imports across
 *    JS/TS (`package.json`), Luau (`wally.toml`), Python (`pyproject.toml`), Rust (`Cargo.toml`), Go (`go.mod`)
 *  - `orphan_scripts`: `scripts/*` / `bin/*` files unreferenced by any manifest, workflow, doc, or code edge
 */
import { existsSync, readdirSync } from "node:fs";
import { builtinModules } from "node:module";
import { basename, dirname, extname, join, posix } from "node:path";
import { detectActiveAdapters, getAiHarnessEntrypointManifests } from "../graph/adapters.js";
import { listRepoFiles } from "../graph/source-files.js";
import { tryReadFileSync, tryStatSync } from "../util/fs.js";
import {
    getStrippedLinesForFile,
    matchesFileFilter,
    resolveZone,
} from "./graph-topology.js";
import { mintIssueId } from "./state.js";
import {
    hasInlineSuppression,
    loadPackageEntrypoints,
    SCORED_ZONES,
    stripCodeLines,
} from "./zones.js";

const NODE_BUILTINS = new Set([
    ...builtinModules,
    ...builtinModules.map((m) => (m.startsWith("node:") ? m.slice(5) : `node:${m}`)),
    "node:sqlite",
    "node:test",
    "node:sea",
]);

// Runtime-adjacent / build / grammar / plugin / ambient packages commonly declared without direct static imports
const NON_DIRECT_IMPORT_PKG_PATTERNS = [
    /^@types\//,
    /^@babel\//,
    /^@vitejs\//,
    /^@rollup\//,
    /^@eslint\//,
    /^@swc\//,
    /^@tailwindcss\//,
    /^eslint(?:$|[-/])/,
    /^prettier(?:$|[-/])/,
    /^typescript$/,
    /^ts-?node$/,
    /^tsx$/,
    /^vitest$/,
    /^jest(?:$|[-/])/,
    /^mocha$/,
    /^vite$/,
    /^webpack(?:$|[-/])/,
    /^rollup(?:$|[-/])/,
    /^esbuild$/,
    /^postcss(?:$|[-/])/,
    /^tailwindcss$/,
    /^autoprefixer$/,
    /^tree-sitter(?:-|$)/,
    /^babel-/,
    /^husky$/,
    /^lint-staged$/,
    /^rimraf$/,
    /^cross-env$/,
    /^nodemon$/,
    /^concurrently$/,
    /^dotenv$/,
    /^source-map-support$/,
    /^reflect-metadata$/,
    /^core-js$/,
    /^regenerator-runtime$/,
    /-plugin(?:-|$)/,
    /-loader$/,
    /-preset(?:-|$)/,
    /-cli$/,
];

const PY_STDLIB_COMMON = new Set([
    "abc", "argparse", "array", "ast", "asyncio", "atexit", "base64", "bisect", "builtins",
    "calendar", "cmath", "cmd", "codecs", "collections", "colorsys", "concurrent", "configparser",
    "contextlib", "contextvars", "copy", "copyreg", "csv", "ctypes", "curses", "dataclasses",
    "datetime", "decimal", "difflib", "dis", "doctest", "email", "encodings", "enum", "errno",
    "faulthandler", "fcntl", "filecmp", "fileinput", "fnmatch", "fractions", "ftplib", "functools",
    "gc", "getopt", "getpass", "gettext", "glob", "graphlib", "grp", "gzip", "hashlib", "heapq",
    "hmac", "html", "http", "imaplib", "importlib", "inspect", "io", "ipaddress", "itertools",
    "json", "keyword", "linecache", "locale", "logging", "lzma", "mailbox", "marshal", "math",
    "mimetypes", "mmap", "multiprocessing", "netrc", "numbers", "operator", "optparse", "os",
    "pathlib", "pdb", "pickle", "pkgutil", "platform", "plistlib", "poplib", "posix", "posixpath",
    "pprint", "profile", "pstats", "pty", "pwd", "queue", "quopri", "random", "re", "readline",
    "reprlib", "resource", "rlcompleter", "runpy", "sched", "secrets", "select", "selectors",
    "shelve", "shlex", "shutil", "signal", "site", "smtplib", "socket", "socketserver", "sqlite3",
    "ssl", "stat", "statistics", "string", "stringprep", "struct", "subprocess", "sys", "sysconfig",
    "syslog", "tarfile", "tempfile", "termios", "textwrap", "threading", "time", "timeit", "tkinter",
    "token", "tokenize", "tomllib", "trace", "traceback", "tracemalloc", "tty", "turtle", "types",
    "typing", "typing_extensions", "unicodedata", "unittest", "urllib", "uuid", "venv", "warnings",
    "wave", "weakref", "webbrowser", "winreg", "winsound", "wsgiref", "xml", "xmlrpc", "zipapp",
    "zipfile", "zipimport", "zlib", "zoneinfo", "__future__",
]);

const PYPI_IMPORT_ALIASES = {
    pyyaml: ["yaml"],
    pillow: ["pil"],
    "scikit-learn": ["sklearn"],
    beautifulsoup4: ["bs4"],
    "python-dotenv": ["dotenv"],
    "opencv-python": ["cv2"],
    "opencv-python-headless": ["cv2"],
    "python-dateutil": ["dateutil"],
    pycryptodome: ["crypto"],
    pymysql: ["pymysql"],
    "psycopg2-binary": ["psycopg2"],
    attrs: ["attr", "attrs"],
    pyjwt: ["jwt"],
    "ruamel.yaml": ["ruamel"],
    "google-protobuf": ["google"],
};

const RUST_BUILTIN_CRATES = new Set(["std", "core", "alloc", "proc_macro", "test", "crate", "self", "super"]);

const SKIP_WALK_DIRS = new Set([
    ".git", "node_modules", "plexer", ".plexer", "dist", "build", "out", "target",
    "__pycache__", ".venv", "venv", ".next", ".astro", "coverage", "vendor", "Packages", "DevPackages",
]);

const FIXTURE_PATH_SEG_RE = /(?:^|\/)(?:fixtures|__fixtures__|testdata|mocks)(?:\/|$)/i;
const JS_SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?|astro|svelte|vue)$/i;
const JS_IMPORT_MASKED_RE =
    /(?:(?:^|[;\n])\s*import\s+(?:[\s\S]{0,160}?\s+from\s+)?|(?:\bexport\s+(?:\*|\{[^}]*\})\s+from\s+)|(\brequire\s*\(\s*)|(\bimport\s*\(\s*))"__STR_(\d+)__"/g;
const SCRIPT_EXT_RE = /\.(?:[cm]?[jt]s|py|sh|bash|zsh|luau|lua|rb|ps1)$/i;

function normPosix(p) {
    return String(p || "").replace(/\\/g, "/").replace(/^\.\//, "");
}

function readJsonSafe(absPath) {
    const raw = tryReadFileSync(absPath, "utf8");
    if (raw === null) return null;
    try {
        return JSON.parse(raw);
    } catch (err) {
        if (err instanceof SyntaxError) return null;
        throw err;
    }
}

function tryReadDirEntries(absDir, withFileTypes = false) {
    if (!absDir) return [];
    try {
        return withFileTypes ? readdirSync(absDir, { withFileTypes: true }) : readdirSync(absDir);
    } catch (err) {
        if (err && typeof err === "object" && "code" in err) return [];
        throw err;
    }
}

function decodeUriPathSafe(raw) {
    if (!raw.includes("%")) return raw;
    try {
        return decodeURIComponent(raw);
    } catch (err) {
        if (err instanceof URIError) return raw;
        throw err;
    }
}

function isFixtureOrTestDriftPath(relPath, zoneMap, isExplicitlyScoped) {
    if (isExplicitlyScoped) return false;
    const norm = normPosix(relPath);
    if (FIXTURE_PATH_SEG_RE.test(norm)) return true;
    return resolveZone(zoneMap, norm) === "test";
}

function shouldInspectDriftPath(relPath, detectorName, zoneMap, ignoreRules, fileFilter, isExplicitlyScoped) {
    if (!relPath || !matchesFileFilter(fileFilter, relPath)) return false;
    if (isFixtureOrTestDriftPath(relPath, zoneMap, isExplicitlyScoped)) return false;
    if (ignoreRules.isIgnored(relPath, "integrity") || ignoreRules.isIgnored(relPath, detectorName)) return false;
    return true;
}

function extractEdgeSourcePath(edge, nodeById) {
    const srcNode = nodeById?.get(edge.source);
    return normPosix(srcNode?.path || edge.source || "");
}

function extractEdgeLine(edge) {
    if (Array.isArray(edge.sites) && edge.sites.length > 0 && Number.isFinite(Number(edge.sites[0]))) {
        return Math.max(1, Number(edge.sites[0]));
    }
    if (Number.isFinite(Number(edge.line))) return Math.max(1, Number(edge.line));
    return 1;
}

function isEdgeBroken(edge) {
    return edge?.broken === true || edge?.meta?.broken === true;
}

function edgeRawRef(edge) {
    return String(edge?.rawRef ?? edge?.meta?.rawRef ?? edge?.target ?? "").trim();
}

function edgeRefKind(edge, fallback) {
    return String(edge?.refKind ?? edge?.meta?.refKind ?? fallback);
}

function edgeReason(edge, fallback = "") {
    const r = edge?.reason ?? edge?.meta?.reason;
    return r ? String(r) : fallback;
}

function buildDocDriftIssue(srcPath, line, rawRef, refKind, reason, summary, suggestion) {
    return {
        id: mintIssueId("doc_drift", srcPath, `${refKind}_${rawRef}`),
        detector: "doc_drift",
        category: "integrity",
        dimension: "repo_integrity",
        tier: "T2",
        confidence: "high",
        severity: refKind === "span" || refKind === "symbol" ? "low" : "medium",
        file: srcPath,
        line,
        end_line: line,
        span: `L${line}-L${line}`,
        identifier: rawRef || `L${line}`,
        detail: { raw_ref: rawRef, ref_kind: refKind, reason: reason || null },
        summary,
        suggestion,
    };
}

function checkArtifactDocDriftEdges(docEdges, ctx, readLines, zoneMap, ignoreRules, fileFilter, isExplicitlyScoped, potentials, issues) {
    const seen = new Set();
    const touchedDocs = new Set();
    for (const edge of docEdges) {
        const srcPath = extractEdgeSourcePath(edge, ctx.nodeById);
        if (!shouldInspectDriftPath(srcPath, "doc_drift", zoneMap, ignoreRules, fileFilter, isExplicitlyScoped)) continue;
        touchedDocs.add(srcPath);
        if (!isEdgeBroken(edge)) continue;

        const line = extractEdgeLine(edge);
        const lines = readLines ? readLines(srcPath) || [] : [];
        if (lines.length > 0 && hasInlineSuppression(lines, line, "doc_drift")) continue;

        const rawRef = edgeRawRef(edge);
        const refKind = edgeRefKind(edge, "link");
        const reason = edgeReason(edge, "");
        const dedupKey = `${srcPath}::${refKind}::${rawRef}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);

        issues.push(
            buildDocDriftIssue(
                srcPath,
                line,
                rawRef,
                refKind,
                reason,
                `Broken documentation ${refKind} \`${rawRef}\` at ${srcPath}:L${line}${reason ? ` (${reason})` : ""}.`,
                `Update or remove stale reference \`${rawRef}\` in \`${srcPath}:L${line}\`.`,
            ),
        );
    }
    potentials.doc_drift += Math.max(touchedDocs.size, docEdges.length > 0 ? 1 : 0);
}

function collectMarkdownFilesFallback(rootDir) {
    if (!rootDir || !existsSync(rootDir)) return [];
    const catalog = listRepoFiles(rootDir);
    return catalog.byCategory.doc
        .filter((item) => /\.(?:md|mdx)$/i.test(item.relPath))
        .map((item) => item.relPath)
        .sort();
}

function resolveDocRelativeTarget(docRelPath, rawTarget) {
    const stripped = String(rawTarget || "").trim().replace(/^<|>$/g, "").split("#")[0].split("?")[0].trim();
    if (!stripped) return null;
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\$\{)/i.test(stripped)) return null;
    const cleaned = decodeUriPathSafe(stripped);
    if (cleaned.startsWith("/")) return cleaned.replace(/^\/+/, "");
    const baseDir = dirname(docRelPath);
    const joined = baseDir === "." ? cleaned : posix.join(baseDir, cleaned);
    return posix.normalize(joined);
}

function listTopLevelRepoDirs(rootDir) {
    const existingTopDirs = new Set();
    for (const ent of tryReadDirEntries(rootDir, true)) {
        if (ent.isDirectory() && !SKIP_WALK_DIRS.has(ent.name)) existingTopDirs.add(ent.name);
    }
    return existingTopDirs;
}

function getCachedFileLineCount(rootDir, rel, lineCountCache) {
    if (lineCountCache.has(rel)) return lineCountCache.get(rel);
    const txt = tryReadFileSync(join(rootDir, rel), "utf8");
    const count = txt === null ? -1 : txt.split("\n").length;
    lineCountCache.set(rel, count);
    return count;
}

function scanMarkdownLineLinks(rootDir, relPath, rawLine, lineNum, seen, issues) {
    const linkRe = /(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
    let lm;
    while ((lm = linkRe.exec(rawLine)) !== null) {
        const rawRef = lm[1];
        const resolved = resolveDocRelativeTarget(relPath, rawRef);
        if (!resolved || resolved.startsWith("..") || resolved.includes("*") || resolved.includes("<")) continue;
        const fallbackRaw = decodeUriPathSafe(rawRef.replace(/^\.\//, "").split("#")[0].split("?")[0]);
        if (existsSync(join(rootDir, resolved)) || existsSync(join(rootDir, fallbackRaw))) continue;
        const key = `${relPath}::md_link::${rawRef}`;
        if (seen.has(key)) continue;
        seen.add(key);
        issues.push(
            buildDocDriftIssue(
                relPath,
                lineNum,
                rawRef,
                "md_link",
                "target_missing",
                `Broken documentation link \`${rawRef}\` at ${relPath}:L${lineNum} (target does not exist).`,
                `Fix or remove the broken link \`${rawRef}\` in \`${relPath}:L${lineNum}\`.`,
            ),
        );
    }
}

function scanMarkdownLineSpans(rootDir, relPath, rawLine, lineNum, existingTopDirs, lineCountCache, seen, issues) {
    const spanRefRe = /`([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]{1,6}):L(\d+)(?:-L?(\d+))?`/g;
    let sm;
    while ((sm = spanRefRe.exec(rawLine)) !== null) {
        const refPath = normPosix(sm[1]);
        const topSeg = refPath.split("/")[0];
        if (!existingTopDirs.has(topSeg) || refPath.includes("*") || refPath.includes("...")) continue;
        const startLn = Number(sm[2]);
        const endLn = sm[3] ? Number(sm[3]) : startLn;
        const totalLines = getCachedFileLineCount(rootDir, refPath, lineCountCache);
        const reason =
            totalLines < 0
                ? "file_missing"
                : startLn > totalLines || endLn > totalLines
                  ? `line_out_of_range (file has ${totalLines} lines)`
                  : null;
        if (!reason) continue;
        const rawRef = `${refPath}:L${startLn}${sm[3] ? `-L${endLn}` : ""}`;
        const key = `${relPath}::span::${rawRef}`;
        if (seen.has(key)) continue;
        seen.add(key);
        issues.push(
            buildDocDriftIssue(
                relPath,
                lineNum,
                rawRef,
                "span",
                reason,
                `Stale documentation span \`${rawRef}\` at ${relPath}:L${lineNum} (${reason}).`,
                `Update the line reference \`${rawRef}\` in \`${relPath}:L${lineNum}\`.`,
            ),
        );
    }
}

function scanStandaloneMarkdownFile(rootDir, relPath, text, existingTopDirs, lineCountCache, seen, issues) {
    const lines = text.split("\n");
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        const trimmed = raw.trim();
        if (/^(?:```|~~~)/.test(trimmed)) {
            inFence = !inFence;
            continue;
        }
        if (inFence || !trimmed || hasInlineSuppression(lines, i + 1, "doc_drift")) continue;
        scanMarkdownLineLinks(rootDir, relPath, raw, i + 1, seen, issues);
        scanMarkdownLineSpans(rootDir, relPath, raw, i + 1, existingTopDirs, lineCountCache, seen, issues);
    }
}

function checkStandaloneDocDrift(rootDir, zoneMap, ignoreRules, fileFilter, isExplicitlyScoped, potentials, issues) {
    const mdFiles = collectMarkdownFilesFallback(rootDir);
    if (mdFiles.length === 0) return;

    const existingTopDirs = listTopLevelRepoDirs(rootDir);
    const lineCountCache = new Map();
    const seen = new Set();

    for (const relPath of mdFiles) {
        if (!shouldInspectDriftPath(relPath, "doc_drift", zoneMap, ignoreRules, fileFilter, isExplicitlyScoped)) continue;
        const text = tryReadFileSync(join(rootDir, relPath), "utf8");
        if (!text) continue;
        potentials.doc_drift += 1;
        scanStandaloneMarkdownFile(rootDir, relPath, text, existingTopDirs, lineCountCache, seen, issues);
    }
}

function buildArtifactManifestIssue(srcPath, edge, line) {
    const rawRef = edgeRawRef(edge);
    const refKind = edgeRefKind(edge, edge.relation || "manifest_link");
    const reason = edgeReason(edge, "target_missing");
    return {
        id: mintIssueId("manifest_drift", srcPath, `${edge.relation}_${rawRef}`),
        detector: "manifest_drift",
        category: "integrity",
        dimension: "repo_integrity",
        tier: "T2",
        confidence: "high",
        severity: "high",
        file: srcPath,
        line,
        end_line: line,
        span: `L${line}-L${line}`,
        identifier: rawRef || edge.relation,
        detail: { raw_ref: rawRef, ref_kind: refKind, relation: edge.relation, reason },
        summary: `Broken ${edge.relation.replace("_", " ")} \`${rawRef}\` in \`${srcPath}:L${line}\` (${reason}).`,
        suggestion: `Restore the missing target \`${rawRef}\` or update the reference in \`${srcPath}\`.`,
    };
}

function checkArtifactManifestDriftEdges(manifestEdges, ctx, readLines, zoneMap, ignoreRules, fileFilter, isExplicitlyScoped, potentials, issues) {
    const seen = new Set();
    const touchedSources = new Set();
    for (const edge of manifestEdges) {
        const srcPath = extractEdgeSourcePath(edge, ctx.nodeById);
        if (!shouldInspectDriftPath(srcPath, "manifest_drift", zoneMap, ignoreRules, fileFilter, isExplicitlyScoped)) continue;
        touchedSources.add(srcPath);
        if (!isEdgeBroken(edge)) continue;

        const line = extractEdgeLine(edge);
        const lines = readLines ? readLines(srcPath) || [] : [];
        if (lines.length > 0 && hasInlineSuppression(lines, line, "manifest_drift")) continue;

        const rawRef = edgeRawRef(edge);
        const key = `${srcPath}::${edge.relation}::${rawRef}`;
        if (seen.has(key)) continue;
        seen.add(key);

        issues.push(buildArtifactManifestIssue(srcPath, edge, line));
    }
    potentials.manifest_drift += Math.max(touchedSources.size, manifestEdges.length > 0 ? 1 : 0);
}

function pushManifestDriftIssue(srcPath, rawRef, refKind, line, seen, issues) {
    const key = `${srcPath}::${refKind}::${rawRef}`;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push({
        id: mintIssueId("manifest_drift", srcPath, `${refKind}_${rawRef}`),
        detector: "manifest_drift",
        category: "integrity",
        dimension: "repo_integrity",
        tier: "T2",
        confidence: "high",
        severity: "high",
        file: srcPath,
        line,
        end_line: line,
        span: `L${line}-L${line}`,
        identifier: rawRef,
        detail: { raw_ref: rawRef, ref_kind: refKind, reason: "target_missing" },
        summary: `Broken manifest reference \`${rawRef}\` (${refKind}) in \`${srcPath}\` — target file does not exist.`,
        suggestion: `Update \`${srcPath}\` to point to an existing file or restore \`${rawRef}\`.`,
    });
}

function checkManifestPathTargets(rootDir, manifestRel, refs, zoneMap, ignoreRules, fileFilter, isExplicitlyScoped, potentials, seen, issues) {
    if (!shouldInspectDriftPath(manifestRel, "manifest_drift", zoneMap, ignoreRules, fileFilter, isExplicitlyScoped)) return;
    potentials.manifest_drift += 1;
    const baseDir = dirname(manifestRel);
    for (const { ref, kind } of refs) {
        if (!ref || typeof ref !== "string") continue;
        const clean = normPosix(ref.trim());
        if (!clean || clean.includes("*") || clean.includes("${") || /^[a-z]+:\/\//i.test(clean)) continue;
        const candidates = baseDir === "." ? [clean] : [posix.normalize(posix.join(baseDir, clean)), clean];
        if (!candidates.some((c) => existsSync(join(rootDir, c)))) {
            pushManifestDriftIssue(manifestRel, ref, kind, 1, seen, issues);
        }
    }
}

function collectStringLeaves(val, kind, out) {
    if (typeof val === "string") {
        out.push({ ref: val, kind });
        return;
    }
    if (!val || typeof val !== "object") return;
    const items = Array.isArray(val) ? val : Object.values(val);
    for (const item of items) collectStringLeaves(item, kind, out);
}

function collectJsonPathRefs(node, keys, out) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
        for (const item of node) collectJsonPathRefs(item, keys, out);
        return;
    }
    for (const [k, v] of Object.entries(node)) {
        if (keys.has(k)) collectStringLeaves(v, k, out);
        else if (v && typeof v === "object") collectJsonPathRefs(v, keys, out);
    }
}

function checkPackageJsonManifestDrift(rootDir, zoneMap, ignoreRules, fileFilter, isExplicitlyScoped, potentials, seen, issues) {
    const pkgPath = join(rootDir, "package.json");
    if (!existsSync(pkgPath)) return;
    const pkg = readJsonSafe(pkgPath);
    if (!pkg) return;
    const refs = [];
    collectJsonPathRefs(pkg, new Set(["main", "module", "types", "typings", "bin", "exports"]), refs);
    const filtered = refs.filter(({ ref }) => {
        const c = normPosix(ref);
        if (pkg.scripts?.build && /^(?:dist|build|out)\//.test(c)) return false;
        return c.includes("/") || /\.[a-z0-9]+$/i.test(c);
    });
    checkManifestPathTargets(rootDir, "package.json", filtered, zoneMap, ignoreRules, fileFilter, isExplicitlyScoped, potentials, seen, issues);
}

function checkRojoProjectManifestDrift(rootDir, zoneMap, ignoreRules, fileFilter, isExplicitlyScoped, potentials, seen, issues) {
    for (const fname of tryReadDirEntries(rootDir)) {
        if (!fname.endsWith(".project.json")) continue;
        const proj = readJsonSafe(join(rootDir, fname));
        if (!proj) continue;
        const refs = [];
        collectJsonPathRefs(proj, new Set(["$path"]), refs);
        checkManifestPathTargets(rootDir, fname, refs, zoneMap, ignoreRules, fileFilter, isExplicitlyScoped, potentials, seen, issues);
    }
}

function checkAiHarnessManifestDrift(rootDir, adapters, zoneMap, ignoreRules, fileFilter, isExplicitlyScoped, potentials, seen, issues) {
    const { pluginManifests, hookManifests } = getAiHarnessEntrypointManifests(adapters);
    for (const rel of [...pluginManifests, ...hookManifests]) {
        const abs = join(rootDir, rel);
        if (!existsSync(abs)) continue;
        const parsed = readJsonSafe(abs);
        if (!parsed) continue;
        const refs = [];
        collectJsonPathRefs(parsed, new Set(["main", "entry", "script"]), refs);
        checkManifestPathTargets(rootDir, rel, refs, zoneMap, ignoreRules, fileFilter, isExplicitlyScoped, potentials, seen, issues);
    }
}

function checkWorkflowManifestDrift(rootDir, zoneMap, ignoreRules, fileFilter, isExplicitlyScoped, potentials, seen, issues) {
    const wfDir = join(rootDir, ".github", "workflows");
    if (!existsSync(wfDir)) return;
    const wfScriptRe = /\b(?:node|bash|sh|python3?|tsx)\s+(?:\.\/)?((?:scripts|bin|tools)\/[A-Za-z0-9_./-]+\.(?:[cm]?[jt]s|py|sh))\b/;
    for (const fname of tryReadDirEntries(wfDir)) {
        if (!/\.ya?ml$/i.test(fname)) continue;
        const wfRel = `.github/workflows/${fname}`;
        if (!shouldInspectDriftPath(wfRel, "manifest_drift", zoneMap, ignoreRules, fileFilter, isExplicitlyScoped)) continue;
        const txt = tryReadFileSync(join(wfDir, fname), "utf8");
        if (!txt) continue;
        potentials.manifest_drift += 1;
        const wfLines = txt.split("\n");
        for (let i = 0; i < wfLines.length; i++) {
            const m = wfScriptRe.exec(wfLines[i]);
            if (m && !existsSync(join(rootDir, m[1]))) {
                pushManifestDriftIssue(wfRel, m[1], "workflow_link", i + 1, seen, issues);
            }
        }
    }
}

function checkStandaloneManifestDrift(rootDir, zoneMap, ignoreRules, fileFilter, isExplicitlyScoped, potentials, issues) {
    if (!rootDir || !existsSync(rootDir)) return;
    const seen = new Set();
    checkPackageJsonManifestDrift(rootDir, zoneMap, ignoreRules, fileFilter, isExplicitlyScoped, potentials, seen, issues);
    const adapters = detectActiveAdapters(rootDir);
    if (adapters.roblox) {
        checkRojoProjectManifestDrift(rootDir, zoneMap, ignoreRules, fileFilter, isExplicitlyScoped, potentials, seen, issues);
    }
    checkAiHarnessManifestDrift(rootDir, adapters, zoneMap, ignoreRules, fileFilter, isExplicitlyScoped, potentials, seen, issues);
    checkWorkflowManifestDrift(rootDir, zoneMap, ignoreRules, fileFilter, isExplicitlyScoped, potentials, seen, issues);
}

function normalizeJsPackageName(spec) {
    if (!spec || typeof spec !== "string") return null;
    const s = spec.trim();
    if (!s || s.startsWith(".") || s.startsWith("/") || s.startsWith("#") || s.startsWith("~") || s.startsWith("@/")) {
        return null;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return null; // `node:`, `http:`, `data:`, `virtual:`, `bun:`
    if (NODE_BUILTINS.has(s)) return null;
    if (s.startsWith("@")) {
        const parts = s.split("/");
        return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
    }
    return s.split("/")[0] || null;
}

function parseJsoncSafe(raw) {
    const cleaned = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    try {
        return JSON.parse(cleaned);
    } catch (err) {
        if (err instanceof SyntaxError) return null;
        throw err;
    }
}

function loadTsConfigPathAliases(dirPath) {
    const prefixes = [];
    for (const cfgName of ["tsconfig.json", "jsconfig.json"]) {
        const raw = tryReadFileSync(join(dirPath, cfgName), "utf8");
        if (!raw) continue;
        const parsed = parseJsoncSafe(raw);
        const pathsObj = parsed?.compilerOptions?.paths;
        if (!pathsObj || typeof pathsObj !== "object") continue;
        for (const key of Object.keys(pathsObj)) {
            const p = key.replace(/\*.*$/, "");
            if (p) prefixes.push(p);
        }
    }
    return prefixes;
}

function findMatchingBraceEnd(text, openPos) {
    let depth = 0;
    for (let i = openPos; i < text.length; i++) {
        const ch = text[i];
        if (ch === "{") depth += 1;
        else if (ch === "}") {
            depth -= 1;
            if (depth === 0) return i;
        }
    }
    return -1;
}

function isTryBlockFollowedByCatch(text, openBracePos) {
    const prefix = text.slice(0, openBracePos);
    if (!/(?:^|[^\w$.])try\s*$/.test(prefix)) return false;
    const closePos = findMatchingBraceEnd(text, openBracePos);
    if (closePos < 0) return false;
    return /^\s*catch(?:\s*\(|\s*\{)/.test(text.slice(closePos + 1));
}

function isInsideTryBlock(text, offset) {
    let closeDepth = 0;
    for (let i = offset - 1; i >= 0; i--) {
        const ch = text[i];
        if (ch === "}") {
            closeDepth += 1;
            continue;
        }
        if (ch !== "{") continue;
        if (closeDepth > 0) {
            closeDepth -= 1;
            continue;
        }
        if (isTryBlockFollowedByCatch(text, i)) return true;
    }
    return false;
}

function collectJsImportsInSingleFile(fNode, lines, zone, importedPkgs, allImportedSpecs) {
    const capturedStrings = [];
    const maskedText = stripCodeLines(lines, {
        relPath: fNode.path,
        isJsTs: true,
        captureStrings: capturedStrings,
    }).join("\n");

    JS_IMPORT_MASKED_RE.lastIndex = 0;
    let m;
    while ((m = JS_IMPORT_MASKED_RE.exec(maskedText)) !== null) {
        const isRequireCall = Boolean(m[1]);
        const isDynamicImport = Boolean(m[2]);
        const spec = capturedStrings[Number(m[3])];
        const pkg = normalizeJsPackageName(spec);
        if (!pkg) continue;
        allImportedSpecs.add(pkg);
        if ((isDynamicImport || isRequireCall) && isInsideTryBlock(maskedText, m.index)) continue;
        if (!SCORED_ZONES.has(zone)) continue;
        let set = importedPkgs.get(pkg);
        if (!set) {
            set = new Set();
            importedPkgs.set(pkg, set);
        }
        set.add(fNode.path);
    }
}

function collectJsImportsFromFiles(fileNodes, readLines, zoneMap) {
    const importedPkgs = new Map(); // pkg -> Set<filePath> (required imports only)
    const allImportedSpecs = new Set();
    for (const fNode of fileNodes) {
        const ext = extname(fNode.path || "").toLowerCase();
        if (!JS_SOURCE_EXT_RE.test(ext)) continue;
        const lines = readLines ? readLines(fNode.path) || [] : [];
        if (lines.length === 0) continue;
        const zone = zoneMap?.get(fNode.path) || "production";
        collectJsImportsInSingleFile(fNode, lines, zone, importedPkgs, allImportedSpecs);
    }
    return { importedPkgs, allImportedSpecs };
}

function collectDeclaredPkgSet(pkg) {
    const declared = new Set([
        ...Object.keys(pkg.dependencies || {}),
        ...Object.keys(pkg.devDependencies || {}),
        ...Object.keys(pkg.peerDependencies || {}),
        ...Object.keys(pkg.optionalDependencies || {}),
    ]);
    if (pkg.name) declared.add(pkg.name);
    return declared;
}

function resolveAncestorPackageRels(rootDir, fileRel, dirPkgCache) {
    const manifests = [];
    let cur = dirname(normPosix(fileRel));
    while (true) {
        const key = cur || ".";
        if (!dirPkgCache.has(key)) {
            const relPkg = key === "." ? "package.json" : `${key}/package.json`;
            dirPkgCache.set(key, existsSync(join(rootDir, relPkg)) ? relPkg : null);
        }
        const hit = dirPkgCache.get(key);
        if (hit) manifests.push(hit);
        if (key === "." || !key) break;
        const next = dirname(key);
        if (next === key) break;
        cur = next;
    }
    return manifests;
}

function loadCachedPackageManifest(rootDir, pkgRel, pkgDataCache) {
    if (pkgDataCache.has(pkgRel)) return pkgDataCache.get(pkgRel);
    const parsed = readJsonSafe(join(rootDir, pkgRel));
    const entry = parsed && typeof parsed === "object"
        ? { pkg: parsed, declared: collectDeclaredPkgSet(parsed), isWorkspaceRoot: Boolean(parsed.workspaces) }
        : null;
    pkgDataCache.set(pkgRel, entry);
    return entry;
}

function reportUnusedRootJsDeps(pkg, allImportedSpecs, issues) {
    const runtimeDeps = Object.keys(pkg.dependencies || {});
    const scriptsJoined = Object.values(pkg.scripts || {}).join("\n");
    for (const dep of runtimeDeps) {
        if (NON_DIRECT_IMPORT_PKG_PATTERNS.some((re) => re.test(dep))) continue;
        if (allImportedSpecs.has(dep)) continue;
        const depShort = dep.startsWith("@") ? dep.split("/")[1] : dep;
        const depShortRe = depShort ? new RegExp(`\\b${depShort.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`) : null;
        if (scriptsJoined.includes(dep) || (depShortRe && depShortRe.test(scriptsJoined))) continue;
        issues.push({
            id: mintIssueId("dependency_health", "package.json", `unused_dep_${dep}`),
            detector: "dependency_health",
            category: "integrity",
            dimension: "repo_integrity",
            tier: "T2",
            confidence: "medium",
            severity: "low",
            file: "package.json",
            line: 1,
            end_line: 1,
            span: "L1-L1",
            identifier: dep,
            detail: { kind: "unused_dependency", package: dep, manifest: "package.json" },
            summary: `Declared runtime dependency \`${dep}\` in \`package.json\` is never imported across the repository.`,
            suggestion: `Remove \`${dep}\` from \`package.json\` dependencies if unused, or move it to \`devDependencies\`.`,
        });
    }
}

function isHostRuntimeModuleForFile(rootDir, impPkg, fileRel) {
    if (impPkg !== "sidecar_sdk") return false;
    const dir = dirname(normPosix(fileRel));
    return existsSync(join(rootDir, dir === "." ? "sidecar.json" : join(dir, "sidecar.json")));
}

function isJsImportDeclaredForFile(rootDir, impPkg, fileRel, dirPkgCache, pkgDataCache) {
    if (isHostRuntimeModuleForFile(rootDir, impPkg, fileRel)) {
        return { declared: true, manifestRel: null };
    }
    const ancestorRels = resolveAncestorPackageRels(rootDir, fileRel, dirPkgCache);
    if (ancestorRels.length === 0) return { declared: true, manifestRel: null };
    for (const pkgRel of ancestorRels) {
        const meta = loadCachedPackageManifest(rootDir, pkgRel, pkgDataCache);
        if (!meta) continue;
        if (meta.declared.has(impPkg) || meta.isWorkspaceRoot) {
            return { declared: true, manifestRel: pkgRel };
        }
    }
    return { declared: false, manifestRel: ancestorRels[0] };
}

function collectMissingJsFilesByManifest(rootDir, impPkg, files, dirPkgCache, pkgDataCache, ignoreRules) {
    const missingByManifest = new Map();
    for (const fileRel of [...files].sort()) {
        const check = isJsImportDeclaredForFile(rootDir, impPkg, fileRel, dirPkgCache, pkgDataCache);
        if (check.declared || !check.manifestRel) continue;
        if (ignoreRules.isIgnored(check.manifestRel, "integrity") || ignoreRules.isIgnored(check.manifestRel, "dependency_health")) {
            continue;
        }
        let list = missingByManifest.get(check.manifestRel);
        if (!list) {
            list = [];
            missingByManifest.set(check.manifestRel, list);
        }
        list.push(fileRel);
    }
    return missingByManifest;
}

function pushPhantomJsImportIssue(impPkg, manifestRel, missingFiles, ignoreRules, fileFilter, issues) {
    const firstFile = missingFiles[0];
    if (!matchesFileFilter(fileFilter, firstFile)) return;
    if (ignoreRules.isIgnored(firstFile, "integrity") || ignoreRules.isIgnored(firstFile, "dependency_health")) return;
    issues.push({
        id: mintIssueId("dependency_health", firstFile, `phantom_import_${impPkg}`),
        detector: "dependency_health",
        category: "integrity",
        dimension: "repo_integrity",
        tier: "T2",
        confidence: "high",
        severity: "high",
        file: firstFile,
        line: 1,
        end_line: 1,
        span: "L1-L1",
        identifier: impPkg,
        detail: { kind: "phantom_import", package: impPkg, manifest: manifestRel, files: missingFiles },
        summary: `Undeclared dependency \`${impPkg}\` imported by \`${firstFile}\`${missingFiles.length > 1 ? ` (+${missingFiles.length - 1} more)` : ""} is missing from \`${manifestRel}\`.`,
        suggestion: `Add \`${impPkg}\` to \`${manifestRel}\` dependencies or remove the broken import.`,
    });
}

function reportPhantomJsImports(rootDir, importedPkgs, tsAliases, dirPkgCache, pkgDataCache, ignoreRules, fileFilter, issues) {
    for (const [impPkg, files] of importedPkgs.entries()) {
        if (tsAliases.some((pfx) => impPkg === pfx.replace(/\/$/, "") || impPkg.startsWith(pfx))) continue;
        const missingByManifest = collectMissingJsFilesByManifest(rootDir, impPkg, files, dirPkgCache, pkgDataCache, ignoreRules);
        for (const [manifestRel, missingFiles] of missingByManifest.entries()) {
            pushPhantomJsImportIssue(impPkg, manifestRel, missingFiles, ignoreRules, fileFilter, issues);
        }
    }
}

function checkJsDependencyHealth(rootDir, ctx, readLines, zoneMap, ignoreRules, fileFilter, potentials, issues) {
    const hasJsFiles = ctx.fileNodes.some((f) => JS_SOURCE_EXT_RE.test(f.path || ""));
    if (!hasJsFiles) return;

    const rootPkgPath = join(rootDir, "package.json");
    const hasRootPkg = existsSync(rootPkgPath);
    const dirPkgCache = new Map();
    const pkgDataCache = new Map();
    const rootMeta = hasRootPkg ? loadCachedPackageManifest(rootDir, "package.json", pkgDataCache) : null;

    const { importedPkgs, allImportedSpecs } = collectJsImportsFromFiles(ctx.fileNodes, readLines, zoneMap);
    const tsAliases = loadTsConfigPathAliases(rootDir);

    if (
        rootMeta &&
        matchesFileFilter(fileFilter, "package.json") &&
        !ignoreRules.isIgnored("package.json", "integrity") &&
        !ignoreRules.isIgnored("package.json", "dependency_health")
    ) {
        const runtimeCount = Object.keys(rootMeta.pkg.dependencies || {}).length;
        potentials.dependency_health += Math.max(1, runtimeCount + importedPkgs.size);
        reportUnusedRootJsDeps(rootMeta.pkg, allImportedSpecs, issues);
    } else if (importedPkgs.size > 0) {
        potentials.dependency_health += importedPkgs.size;
    }

    reportPhantomJsImports(rootDir, importedPkgs, tsAliases, dirPkgCache, pkgDataCache, ignoreRules, fileFilter, issues);
}

function parseWallyDeclaredDeps(text) {
    const declared = new Set();
    let inDeps = false;
    for (const raw of text.split("\n")) {
        const t = raw.trim();
        if (t.startsWith("[")) {
            inDeps = /^\[(?:dependencies|server-dependencies)\]/i.test(t);
            continue;
        }
        if (!inDeps || !t || t.startsWith("#")) continue;
        const m = /^([A-Za-z0-9_-]+)\s*=/.exec(t);
        if (m) declared.add(m[1]);
    }
    return declared;
}

function collectReferencedWallyDeps(luauFiles, readLines, repoState) {
    const referenced = new Set();
    for (const fNode of luauFiles) {
        const stripped = getStrippedLinesForFile(fNode.path, readLines, repoState).join("\n");
        for (const m of stripped.matchAll(/\b(?:Packages|ServerPackages|DevPackages)\s*[.:]\s*([A-Za-z0-9_]+)/g)) {
            referenced.add(m[1].toLowerCase());
        }
        const rawText = (readLines ? readLines(fNode.path) || [] : []).join("\n");
        for (const m of rawText.matchAll(/\b(?:Packages|ServerPackages|DevPackages)\s*:\s*(?:WaitForChild|FindFirstChild)\s*\(\s*["']([^"']+)["']\s*\)/g)) {
            referenced.add(m[1].toLowerCase());
        }
    }
    return referenced;
}

function checkWallyDependencyHealth(rootDir, ctx, readLines, repoState, ignoreRules, fileFilter, potentials, issues) {
    const wallyPath = join(rootDir, "wally.toml");
    if (!existsSync(wallyPath) || !matchesFileFilter(fileFilter, "wally.toml")) return;
    if (ignoreRules.isIgnored("wally.toml", "integrity") || ignoreRules.isIgnored("wally.toml", "dependency_health")) return;
    const text = tryReadFileSync(wallyPath, "utf8");
    if (!text) return;

    const declared = parseWallyDeclaredDeps(text);
    const luauFiles = ctx.fileNodes.filter((f) => /\.(?:luau|lua)$/i.test(f.path || ""));
    if (declared.size === 0 || luauFiles.length === 0) return;

    potentials.dependency_health += declared.size;
    const referenced = collectReferencedWallyDeps(luauFiles, readLines, repoState);
    for (const dep of declared) {
        if (referenced.has(dep.toLowerCase())) continue;
        issues.push({
            id: mintIssueId("dependency_health", "wally.toml", `unused_wally_${dep}`),
            detector: "dependency_health",
            category: "integrity",
            dimension: "repo_integrity",
            tier: "T2",
            confidence: "medium",
            severity: "low",
            file: "wally.toml",
            line: 1,
            end_line: 1,
            span: "L1-L1",
            identifier: dep,
            detail: { kind: "unused_dependency", package: dep, manifest: "wally.toml" },
            summary: `Declared Wally dependency \`${dep}\` in \`wally.toml\` has no \`Packages.${dep}\` reference in Luau files.`,
            suggestion: `Remove \`${dep}\` from \`wally.toml\` if unused.`,
        });
    }
}

function addDeclaredPyPkg(declaredNorm, rawPkg) {
    const lower = rawPkg.toLowerCase();
    const norm = lower.replace(/[-.]/g, "_");
    declaredNorm.add(norm);
    const aliases = PYPI_IMPORT_ALIASES[lower] || PYPI_IMPORT_ALIASES[norm];
    if (!aliases) return;
    for (const alias of aliases) declaredNorm.add(alias.toLowerCase());
}

function parsePyprojectDeclaredDeps(text) {
    const declaredNorm = new Set();
    const projectSecM = /(?:^|\n)\[project\]\s*(?:#[^\n]*)?\n([\s\S]*?)(?=\n\[|$)/.exec(text);
    if (projectSecM) {
        const depBlockM = /^\s*dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(projectSecM[1]);
        if (depBlockM) {
            const uncommented = depBlockM[1].replace(/#[^\n]*/g, "");
            for (const m of uncommented.matchAll(/["']([A-Za-z0-9_.-]+)/g)) {
                addDeclaredPyPkg(declaredNorm, m[1]);
            }
        }
    }
    const poetrySecM = /(?:^|\n)\[tool\.poetry\.dependencies\]\s*(?:#[^\n]*)?\n([\s\S]*?)(?=\n\[|$)/.exec(text);
    if (poetrySecM) {
        for (const m of poetrySecM[1].matchAll(/^\s*([A-Za-z0-9_.-]+)\s*=/gm)) {
            if (m[1].toLowerCase() !== "python") addDeclaredPyPkg(declaredNorm, m[1]);
        }
    }
    return declaredNorm;
}

function collectLocalPyTopModules(pyFiles) {
    const localTopModules = new Set();
    for (const fNode of pyFiles) {
        const parts = normPosix(fNode.path).split("/");
        const first = parts[0] === "src" && parts.length > 1 ? parts[1] : parts[0];
        if (first) localTopModules.add(first.replace(/\.py$/, "").toLowerCase());
    }
    return localTopModules;
}

function collectImportedPyModules(pyFiles, readLines, zoneMap, localTopModules) {
    const imported = new Map();
    for (const fNode of pyFiles) {
        const zone = zoneMap?.get(fNode.path) || "production";
        if (!SCORED_ZONES.has(zone)) continue;
        const lines = readLines ? readLines(fNode.path) || [] : [];
        for (const raw of lines) {
            const m = /^(?:import\s+([A-Za-z_][A-Za-z0-9_]*)|from\s+([A-Za-z_][A-Za-z0-9_]*)\b)/.exec(raw.trim());
            if (!m) continue;
            const mod = (m[1] || m[2]).toLowerCase();
            if (PY_STDLIB_COMMON.has(mod) || localTopModules.has(mod)) continue;
            if (!imported.has(mod)) imported.set(mod, fNode.path);
        }
    }
    return imported;
}

function checkPyprojectDependencyHealth(rootDir, ctx, readLines, zoneMap, ignoreRules, fileFilter, potentials, issues) {
    const pyTomlPath = join(rootDir, "pyproject.toml");
    if (!existsSync(pyTomlPath) || !matchesFileFilter(fileFilter, "pyproject.toml")) return;
    if (ignoreRules.isIgnored("pyproject.toml", "integrity") || ignoreRules.isIgnored("pyproject.toml", "dependency_health")) return;
    const text = tryReadFileSync(pyTomlPath, "utf8");
    const pyFiles = ctx.fileNodes.filter((f) => /\.py$/i.test(f.path || ""));
    if (!text || pyFiles.length === 0) return;

    const declaredNorm = parsePyprojectDeclaredDeps(text);
    if (declaredNorm.size === 0) return;

    const localTopModules = collectLocalPyTopModules(pyFiles);
    const imported = collectImportedPyModules(pyFiles, readLines, zoneMap, localTopModules);
    potentials.dependency_health += Math.max(1, declaredNorm.size + imported.size);

    for (const [mod, firstFile] of imported.entries()) {
        if (declaredNorm.has(mod) || !matchesFileFilter(fileFilter, firstFile)) continue;
        issues.push({
            id: mintIssueId("dependency_health", firstFile, `phantom_py_${mod}`),
            detector: "dependency_health",
            category: "integrity",
            dimension: "repo_integrity",
            tier: "T2",
            confidence: "medium",
            severity: "medium",
            file: firstFile,
            line: 1,
            end_line: 1,
            span: "L1-L1",
            identifier: mod,
            detail: { kind: "phantom_import", package: mod, manifest: "pyproject.toml" },
            summary: `Python module \`${mod}\` imported in \`${firstFile}\` is not declared in \`pyproject.toml\`.`,
            suggestion: `Add \`${mod}\` to \`pyproject.toml\` dependencies if it is an external package.`,
        });
    }
}

function collectUsedRustCrates(rsFiles, readLines) {
    const usedCrates = new Set();
    for (const fNode of rsFiles) {
        const txt = (readLines ? readLines(fNode.path) || [] : []).join("\n");
        for (const m of txt.matchAll(/\b(?:use|extern\s+crate)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
            if (!RUST_BUILTIN_CRATES.has(m[1])) usedCrates.add(m[1]);
        }
        for (const m of txt.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)::[A-Za-z_]/g)) {
            if (!RUST_BUILTIN_CRATES.has(m[1])) usedCrates.add(m[1]);
        }
    }
    return usedCrates;
}

function checkCargoDependencyHealth(rootDir, ctx, readLines, ignoreRules, fileFilter, potentials, issues) {
    const cargoPath = join(rootDir, "Cargo.toml");
    if (!existsSync(cargoPath) || !matchesFileFilter(fileFilter, "Cargo.toml")) return;
    if (ignoreRules.isIgnored("Cargo.toml", "integrity") || ignoreRules.isIgnored("Cargo.toml", "dependency_health")) return;
    const text = tryReadFileSync(cargoPath, "utf8");
    const rsFiles = ctx.fileNodes.filter((f) => /\.rs$/i.test(f.path || ""));
    if (!text || rsFiles.length === 0) return;

    const depSec = /(?:^|\n)\[dependencies\]\s*(?:#[^\n]*)?\n([\s\S]*?)(?=\n\[|$)/.exec(text);
    if (!depSec) return;
    const declared = [...depSec[1].matchAll(/^\s*([A-Za-z0-9_-]+)\s*=/gm)].map((m) => m[1]);
    if (declared.length === 0) return;

    const usedCrates = collectUsedRustCrates(rsFiles, readLines);
    potentials.dependency_health += declared.length;
    for (const dep of declared) {
        if (usedCrates.has(dep.replace(/-/g, "_"))) continue;
        issues.push({
            id: mintIssueId("dependency_health", "Cargo.toml", `unused_crate_${dep}`),
            detector: "dependency_health",
            category: "integrity",
            dimension: "repo_integrity",
            tier: "T2",
            confidence: "medium",
            severity: "low",
            file: "Cargo.toml",
            line: 1,
            end_line: 1,
            span: "L1-L1",
            identifier: dep,
            detail: { kind: "unused_dependency", package: dep, manifest: "Cargo.toml" },
            summary: `Declared Cargo crate \`${dep}\` in \`Cargo.toml\` is never referenced in Rust source files.`,
            suggestion: `Remove unused crate \`${dep}\` from \`Cargo.toml\`.`,
        });
    }
}

const GO_MOD_VER_RE = /^([a-zA-Z0-9.-]+\.[a-zA-Z0-9.-]+\/[^\s]+)\s+v[^\s]+/;
const GO_MOD_SINGLE_REQ_RE = /^require\s+([a-zA-Z0-9.-]+\.[a-zA-Z0-9.-]+\/[^\s]+)\s+v[^\s]+/;

function maybePushDirectGoMod(line, raw, directMods) {
    if (/\/\/\s*indirect\b/.test(raw)) return;
    const m = GO_MOD_VER_RE.exec(line);
    if (m) directMods.push(m[1]);
}

function stepGoModLine(line, raw, blockKind, directMods) {
    if (blockKind) {
        if (line.startsWith(")")) return null;
        if (blockKind === "require") maybePushDirectGoMod(line, raw, directMods);
        return blockKind;
    }
    const blockStart = /^(require|replace|exclude|retract)\s*\((.*)$/.exec(line);
    if (blockStart) {
        const closedOnLine = blockStart[2].includes(")");
        if (closedOnLine && blockStart[1] === "require") maybePushDirectGoMod(blockStart[2].trim(), raw, directMods);
        return closedOnLine ? null : blockStart[1];
    }
    if (/^(?:replace|exclude|retract)\b/.test(line) || /\/\/\s*indirect\b/.test(raw)) return null;
    const singleReq = GO_MOD_SINGLE_REQ_RE.exec(line);
    if (singleReq) directMods.push(singleReq[1]);
    return null;
}

function parseDirectGoModRequires(text) {
    const directMods = [];
    let blockKind = null;
    for (const raw of text.split("\n")) {
        const line = raw.trim();
        if (!line || line.startsWith("//")) continue;
        blockKind = stepGoModLine(line, raw, blockKind, directMods);
    }
    return directMods;
}

function collectGoFileImports(goFiles, readLines) {
    const goImports = [];
    for (const fNode of goFiles) {
        const txt = (readLines ? readLines(fNode.path) || [] : []).join("\n");
        for (const m of txt.matchAll(/"([a-zA-Z0-9.-]+\.[a-zA-Z0-9.-]+\/[^"]+)"/g)) {
            goImports.push(m[1]);
        }
    }
    return goImports;
}

function checkGoModDependencyHealth(rootDir, ctx, readLines, ignoreRules, fileFilter, potentials, issues) {
    const goModPath = join(rootDir, "go.mod");
    if (!existsSync(goModPath) || !matchesFileFilter(fileFilter, "go.mod")) return;
    if (ignoreRules.isIgnored("go.mod", "integrity") || ignoreRules.isIgnored("go.mod", "dependency_health")) return;
    const text = tryReadFileSync(goModPath, "utf8");
    const goFiles = ctx.fileNodes.filter((f) => /\.go$/i.test(f.path || ""));
    if (!text || goFiles.length === 0) return;

    const directMods = parseDirectGoModRequires(text);
    if (directMods.length === 0) return;

    const goImports = collectGoFileImports(goFiles, readLines);
    potentials.dependency_health += directMods.length;
    for (const mod of directMods) {
        if (goImports.some((imp) => imp === mod || imp.startsWith(`${mod}/`))) continue;
        issues.push({
            id: mintIssueId("dependency_health", "go.mod", `unused_gomod_${mod}`),
            detector: "dependency_health",
            category: "integrity",
            dimension: "repo_integrity",
            tier: "T2",
            confidence: "medium",
            severity: "low",
            file: "go.mod",
            line: 1,
            end_line: 1,
            span: "L1-L1",
            identifier: mod,
            detail: { kind: "unused_dependency", package: mod, manifest: "go.mod" },
            summary: `Direct Go module \`${mod}\` in \`go.mod\` is never imported in Go source files.`,
            suggestion: `Run \`go mod tidy\` to prune unused dependencies from \`go.mod\`.`,
        });
    }
}

function addDiskScriptFiles(rootDir, subDir, zoneMap, scripts) {
    const absDir = join(rootDir, subDir);
    if (!existsSync(absDir)) return;
    for (const ent of tryReadDirEntries(absDir, true)) {
        if (!ent.isFile() || !SCRIPT_EXT_RE.test(ent.name)) continue;
        const rel = `${subDir}/${ent.name}`;
        const zone = zoneMap?.get(rel);
        if (zone !== "vendor" && zone !== "generated") scripts.add(rel);
    }
}

function collectScriptFilesInRepo(rootDir, ctx, zoneMap) {
    const scripts = new Set();
    for (const fNode of ctx.fileNodes || []) {
        const p = normPosix(fNode.path);
        const zone = zoneMap?.get(fNode.path) || "production";
        if (zone !== "vendor" && zone !== "generated" && /^(?:scripts|bin)\//.test(p)) scripts.add(p);
    }
    if (rootDir) {
        addDiskScriptFiles(rootDir, "scripts", zoneMap, scripts);
        addDiskScriptFiles(rootDir, "bin", zoneMap, scripts);
    }
    return [...scripts].sort();
}

function buildReferenceSources(rootDir, ctx, readLines) {
    const sources = [];
    const seen = new Set();
    const addFileText = (label, absPath) => {
        if (seen.has(label)) return;
        seen.add(label);
        const txt = tryReadFileSync(absPath, "utf8");
        if (txt) sources.push({ path: label, text: txt });
    };
    if (rootDir) {
        const catalog = listRepoFiles(rootDir);
        for (const cat of ["manifest", "workflow", "doc", "config"]) {
            for (const item of catalog.byCategory[cat]) addFileText(item.relPath, item.absPath);
        }
    }
    if (readLines) {
        for (const fNode of ctx.fileNodes || []) {
            const p = normPosix(fNode.path);
            if (seen.has(p)) continue;
            seen.add(p);
            const lines = readLines(fNode.path);
            if (lines && lines.length > 0) sources.push({ path: p, text: lines.join("\n") });
        }
    }
    return sources;
}

function collectLiveArtifactTargets(ctx) {
    const liveTargets = new Set(ctx.artifactLiveTargets || []);
    for (const edge of ctx.artifactEdges || []) {
        if (isEdgeBroken(edge)) continue;
        const tgtNode = ctx.nodeById?.get(edge.target);
        const tgtPath = normPosix(tgtNode?.path || edge.target || "");
        if (tgtPath) liveTargets.add(tgtPath);
    }
    return liveTargets;
}

function resolveScriptLineCount(rootDir, relPath, lines) {
    if (lines.length > 0) return lines.length;
    if (!rootDir) return 1;
    const st = tryStatSync(join(rootDir, relPath));
    if (!st) return 1;
    if (st.size === 0) return 0;
    const text = tryReadFileSync(join(rootDir, relPath), "utf8");
    return text ? text.split("\n").length : 1;
}

function isScriptReferencedExternally(relPath, base, refSources) {
    return refSources.some((src) => src.path !== relPath && (src.text.includes(relPath) || src.text.includes(base)));
}

function buildOrphanScriptIssue(relPath, base, lineCount) {
    return {
        id: mintIssueId("orphan_scripts", relPath, "orphan_script"),
        detector: "orphan_scripts",
        category: "integrity",
        dimension: "repo_integrity",
        tier: "T3",
        confidence: "medium",
        severity: "low",
        file: relPath,
        line: 1,
        end_line: Math.max(1, lineCount),
        span: `L1-L${Math.max(1, lineCount)}`,
        identifier: base,
        summary: `Orphaned script \`${relPath}\` is not referenced by any manifest, workflow, documentation, or code file.`,
        suggestion: `Wire \`${relPath}\` into \`package.json\` scripts / CI workflows, document its usage, or remove it if obsolete.`,
    };
}

function isKnownLiveOrSuppressedScript(relPath, lines, packageEntrypoints, liveTargets, ctx) {
    if (packageEntrypoints.has(relPath) || liveTargets.has(relPath)) return true;
    if (ctx.fileImportIn?.get(relPath)?.size > 0) return true;
    return lines.length > 0 && hasInlineSuppression(lines, 1, "orphan_scripts");
}

function checkOrphanScripts(rootDir, ctx, readLines, zoneMap, ignoreRules, fileFilter, potentials, issues) {
    const scriptFiles = collectScriptFilesInRepo(rootDir, ctx, zoneMap);
    if (scriptFiles.length === 0) return;

    const packageEntrypoints = rootDir ? loadPackageEntrypoints(rootDir) : new Set();
    const liveTargets = collectLiveArtifactTargets(ctx);
    let refSources = null;

    for (const relPath of scriptFiles) {
        if (!matchesFileFilter(fileFilter, relPath)) continue;
        if (ignoreRules.isIgnored(relPath, "integrity") || ignoreRules.isIgnored(relPath, "orphan_scripts")) continue;
        potentials.orphan_scripts += 1;

        const lines = readLines ? readLines(relPath) || [] : [];
        if (isKnownLiveOrSuppressedScript(relPath, lines, packageEntrypoints, liveTargets, ctx)) continue;

        if (refSources === null) refSources = buildReferenceSources(rootDir, ctx, readLines);
        const base = basename(relPath);
        if (isScriptReferencedExternally(relPath, base, refSources)) continue;

        const lineCount = resolveScriptLineCount(rootDir, relPath, lines);
        if (lineCount > 0) issues.push(buildOrphanScriptIssue(relPath, base, lineCount));
    }
}

/**
 * Run all `repo_integrity` detectors (`doc_drift`, `manifest_drift`, `dependency_health`, `orphan_scripts`).
 */
export function runRepoIntegrityChecks(ctx, readLines, zoneMap, ignoreRules, opts = {}) {
    const issues = [];
    const potentials = { doc_drift: 0, manifest_drift: 0, dependency_health: 0, orphan_scripts: 0 };

    const detFilter = opts.detectorFilter || null;
    const wantsDet = (name) => !detFilter || detFilter.size === 0 || detFilter.has(name) || detFilter.has("integrity") || detFilter.has("repo_integrity");
    const rootDir = opts.rootDir || null;
    const fileFilter = opts.fileFilter || null;
    const isExplicitlyScoped = opts.inScoped !== undefined ? Boolean(opts.inScoped) : Boolean(fileFilter);
    const repoState = opts.repoState || { strippedByFile: new Map() };

    const artifactEdges = ctx.artifactEdges || [];
    const docEdges = artifactEdges.filter((e) => e.relation === "doc_link");
    const manifestEdges = artifactEdges.filter(
        (e) => e.relation === "manifest_link" || e.relation === "workflow_link" || e.relation === "asset_link",
    );

    if (wantsDet("doc_drift")) {
        if (docEdges.length > 0) {
            checkArtifactDocDriftEdges(docEdges, ctx, readLines, zoneMap, ignoreRules, fileFilter, isExplicitlyScoped, potentials, issues);
        } else if (rootDir) {
            checkStandaloneDocDrift(rootDir, zoneMap, ignoreRules, fileFilter, isExplicitlyScoped, potentials, issues);
        }
    }

    if (wantsDet("manifest_drift")) {
        if (manifestEdges.length > 0) {
            checkArtifactManifestDriftEdges(manifestEdges, ctx, readLines, zoneMap, ignoreRules, fileFilter, isExplicitlyScoped, potentials, issues);
        } else if (rootDir) {
            checkStandaloneManifestDrift(rootDir, zoneMap, ignoreRules, fileFilter, isExplicitlyScoped, potentials, issues);
        }
    }

    if (wantsDet("dependency_health") && rootDir) {
        checkJsDependencyHealth(rootDir, ctx, readLines, zoneMap, ignoreRules, fileFilter, potentials, issues);
        checkWallyDependencyHealth(rootDir, ctx, readLines, repoState, ignoreRules, fileFilter, potentials, issues);
        checkPyprojectDependencyHealth(rootDir, ctx, readLines, zoneMap, ignoreRules, fileFilter, potentials, issues);
        checkCargoDependencyHealth(rootDir, ctx, readLines, ignoreRules, fileFilter, potentials, issues);
        checkGoModDependencyHealth(rootDir, ctx, readLines, ignoreRules, fileFilter, potentials, issues);
    }

    if (wantsDet("orphan_scripts")) {
        checkOrphanScripts(rootDir, ctx, readLines, zoneMap, ignoreRules, fileFilter, potentials, issues);
    }

    return { issues, potentials };
}
