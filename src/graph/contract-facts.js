/**
 * Universal, deterministic, bounded semantic contract fact extractor (`src/graph/contract-facts.js`).
 *
 * Shared single source of truth for:
 *  1. Graph extraction: bounded constant propagation (local + 1-hop unique imports + simple template/concat
 *     expressions), mounted HTTP sub-router prefixes, composed event/queue topics, composed env vars,
 *     composed i18n keys, CLI entrypoint binary contracts, and Nginx/gateway route normalization.
 *  2. Stop-gate semantic re-extraction: comparing before/after contract snapshots on edited code files
 *     against coupled runtime/schema/infra/locale artifacts with zero benchmark-specific rules.
 */
import { readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { isWithinRoot, tryStatSync } from "../util/fs.js";
import { stripShellComment as stripHashCommentOutsideQuotes } from "./artifact-shared.js";

const JS_CONST_LIT_RE =
    /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*["']([^"'\n]{1,140})["']\s*;?/;
const JS_CONST_TMPL_RE = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*`([^`\n]{1,180})`\s*;?/;
const JS_CONST_CONCAT_RE =
    /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*([A-Za-z_]\w*)\s*\+\s*["']([^"'\n]{1,120})["']\s*;?/;
const PY_CONST_LIT_RE = /^\s*([A-Z][A-Z0-9_]{1,64})\s*(?::[^=]+)?=\s*["']([^"'\n]{1,140})["']/;
const PY_CONST_FSTR_RE = /^\s*([A-Z][A-Z0-9_]{1,64})\s*(?::[^=]+)?=\s*f["']([^"'\n]{1,180})["']/;

const JS_NAMED_IMPORT_RE = /^\s*import\s*\{([^}\n]+)\}\s*from\s*["']([^"'\n]+)["']/;
const JS_DEFAULT_IMPORT_RE = /^\s*import\s+([A-Za-z_]\w*)\s+from\s*["']([^"'\n]+)["']/;
const PY_FROM_IMPORT_RE = /^\s*from\s+([A-Za-z_][\w.]*)\s+import\s+([^\n#]+)/;

const JS_FN_RETURN_TMPL_RE =
    /\b(?:export\s+)?function\s+([A-Za-z_]\w*)\s*\(\s*\)\s*\{\s*return\s+`([^`\n]{1,180})`\s*;?\s*\}/g;
const JS_FN_RETURN_LIT_RE =
    /\b(?:export\s+)?function\s+([A-Za-z_]\w*)\s*\(\s*\)\s*\{\s*return\s+["']([^"'\n]{1,140})["']\s*;?\s*\}/g;

const GENERIC_ROUTE_PATHS = new Set(["/health/check", "/api/health", "/api/status", "/v1/health"]);
const HTTP_METHOD_MAP = Object.freeze({
    get: "GET",
    post: "POST",
    put: "PUT",
    patch: "PATCH",
    delete: "DELETE",
    del: "DELETE",
    all: "ALL",
    head: "HEAD",
    options: "OPTIONS",
});
const HTTP_CLIENT_RECEIVERS = new Set([
    "axios",
    "got",
    "requests",
    "httpx",
    "client",
    "http",
    "https",
    "api",
    "fetcher",
    "superagent",
    "ky",
    "agent",
    "undici",
    "urllib",
    "session",
    "rest",
    "fetch",
]);

/** Whether a receiver is named like an HTTP client. Its last word says what it is: `apiClient`, `axiosInstance`, but not `apiRouter`. */
function isHttpClientName(name) {
    const words = name
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .toLowerCase()
        .split(/[^a-z0-9]+/);
    return HTTP_CLIENT_RECEIVERS.has(words.filter((word) => word && word !== "instance").pop());
}

const ROUTE_DEF_RE =
    /(?:(?:([A-Za-z_$][\w$]*)\s*\.\s*(get|post|put|patch|delete|del|all|route|handle|HandleFunc|GET|POST|PUT|PATCH|DELETE)\s*\(\s*)|@(?:app|router|bp|blueprint)\.(route|get|post|put|patch|delete)\s*\(\s*)["'`](\/(?:[a-zA-Z0-9._:{}$<>-]+(?:\/[a-zA-Z0-9._:{}$<>-]+)*)?)["'`]/g;

/** Match HTTP route definitions on a single source line, rejecting known HTTP client receivers (shared single source of truth). */
export function matchRouteDefsOnLine(line, isPy = false) {
    const out = [];
    if (!line || (!line.includes("(") && !line.includes("@"))) return out;
    for (const m of line.matchAll(ROUTE_DEF_RE)) {
        const recv = m[1] ?? "";
        const verb = m[2] || m[3] || "";
        // Go's `http.HandleFunc`/`http.Handle` define routes, whereas `http.Get`/`http.Post` are HTTP client calls.
        if (isHttpClientName(recv) && !(recv === "http" && (verb === "HandleFunc" || verb === "Handle"))) continue;
        const methods = [];
        const directMethod = normalizeHttpMethod(verb);
        if (directMethod) methods.push(directMethod);
        else if (verb === "route" && !isPy) {
            const tail = line.slice(m.index + m[0].length);
            for (const cm of tail.matchAll(
                /\)\s*\.\s*(get|post|put|patch|delete|del|all|GET|POST|PUT|PATCH|DELETE)\s*\(/g,
            )) {
                const nm = normalizeHttpMethod(cm[1]);
                if (nm && !methods.includes(nm)) methods.push(nm);
            }
        }
        out.push({ path: m[4], methods, verb, index: m.index, endIndex: m.index + m[0].length });
    }
    return out;
}

export function normalizeHttpMethod(raw) {
    if (!raw) return null;
    const key = String(raw).trim().toLowerCase();
    return HTTP_METHOD_MAP[key] ?? null;
}

export function routeMethodKey(method, normPath) {
    const m = normalizeHttpMethod(method);
    return m && normPath ? `${m} ${normPath}` : null;
}

/** Writes `:id`, `:id(\d+)`, `{id}`, `${id}`, and `<id>` path parameters as `:param`. */
export function normalizeRouteParams(path) {
    return path.replace(/\/(?::[A-Za-z_]\w*(?:\([^)]*\))?|\$?\{[^}]+\}|<[^>]+>)/g, "/:param");
}

export function normalizeRoutePath(raw) {
    let clean = String(raw || "")
        .split(/[?#]/)[0]
        .trim();
    if (!clean) return "";
    // Strip regex anchors from gateway/nginx location rules (e.g., ^/api/v3/foo/[^/]+/bar$)
    clean = clean.replace(/^\^/, "").replace(/\$$/, "");
    clean = clean.replace(/\/\(\?:[^)]+\)|\/\([^)]+\)|\/\[\^\/\]\+|\/\[[^\]]+\]\+|\/\\d\+|\/\.\+/g, "/:param");
    clean = clean.replace(/\/+$/, "");
    if (!clean.startsWith("/") || clean.length < 4 || GENERIC_ROUTE_PATHS.has(clean)) return "";
    return normalizeRouteParams(clean);
}

function resolveImportFile(fromRel, spec, fileSet) {
    if (!spec || !fileSet) return null;
    if (spec.startsWith("./") || spec.startsWith("../")) {
        const baseDir = posix.dirname(fromRel);
        const joined = posix.normalize(baseDir === "." ? spec : posix.join(baseDir, spec));
        const cands = [
            joined,
            `${joined}.js`,
            `${joined}.ts`,
            `${joined}.mjs`,
            `${joined}.cjs`,
            `${joined}.tsx`,
            `${joined}.jsx`,
            `${joined}/index.js`,
            `${joined}/index.ts`,
            `${joined}/index.mjs`,
            `${joined}/index.cjs`,
            `${joined}/index.tsx`,
            `${joined}/index.jsx`,
        ];
        return cands.find((c) => fileSet.has(c)) ?? null;
    }
    if (/^[A-Za-z_][\w.]*$/.test(spec) && spec.includes(".")) {
        const modPath = spec.replace(/\./g, "/");
        const cands = [
            `${modPath}.py`,
            `${modPath}.pyi`,
            `src/${modPath}.py`,
            `src/${modPath}.pyi`,
            `${modPath}/__init__.py`,
            `src/${modPath}/__init__.py`,
        ];
        return cands.find((c) => fileSet.has(c)) ?? null;
    }
    return null;
}

/** The names in `limit, type Key as Name`, each with the one it gets in the file. */
function importedNames(list) {
    return list.split(",").map((part) => {
        const text = part.trim().replace(/^type\s+/, ""),
            [, name = text, local = text] = /^([A-Za-z_]\w*)\s+as\s+([A-Za-z_]\w*)$/.exec(text) ?? [];
        return [name, local];
    });
}

const JS_HOLE_RE = /\$\{([A-Za-z_]\w*)\}/g,
    PY_HOLE_RE = /\{([A-Za-z_]\w*)\}/g;

/** A template with the values of its names. A name without a value can only be a part of a path: `/orders/:param`. */
function interpolateTemplate(raw, consts, holes) {
    let unresolved = false;
    const out = raw.replace(holes, (_, name) => {
        if (consts?.has(name.trim())) return consts.get(name.trim());
        unresolved = true;
        return ":param";
    });
    return !unresolved || (out.startsWith("/") && !/^\/:param(?:\/:param)*$/.test(out)) ? out : null;
}

const JS_MOUNT_RE = /\.\s*use\s*\(\s*([^,\n]+?)\s*,\s*([A-Za-z_]\w*)(?:\s*\([^)\n]*\))?\s*\)/g;
const PY_MOUNT_RE =
    /\.\s*(?:include_router|register_blueprint)\s*\(\s*([A-Za-z_]\w*)\s*,\s*(?:prefix|url_prefix)\s*=\s*([^),\n]+)/g;
const IS_IDENTIFIER = /^[A-Za-z_]\w*$/;

/**
 * The constants in a file, and what it needs to know those of others:
 *
 *   known      `[name, text]`, with the name `load()` for what a function returns
 *   pending    those that are put together from others
 *   imports    `[module, names]`, each name as `[name there, name here]`
 *   mounts     `[prefix, router]`, for a router from another file that gets a prefix here: `app.use("/api", users)`
 */
export function constantsIn(path, content, lines = content.split(/\r?\n/)) {
    const isPy = path.endsWith(".py"),
        known = new Map(),
        pending = [],
        imports = [],
        mounts = [];
    const add = (module, names) => {
        const usable = names.filter(([, local]) => IS_IDENTIFIER.test(local));
        if (usable.length && /^\.\.?\/|^[A-Za-z_][\w.]*\.[\w.]*$/.test(module)) imports.push([module, usable]);
    };
    const readConstant = (line) => {
        const text = (isPy ? PY_CONST_LIT_RE : JS_CONST_LIT_RE).exec(line);
        if (text) {
            known.set(text[1], text[2]);
            return;
        }
        const template = (isPy ? PY_CONST_FSTR_RE : JS_CONST_TMPL_RE).exec(line),
            sum = template || isPy ? null : JS_CONST_CONCAT_RE.exec(line);
        if (template) pending.push({ name: template[1], kind: "tmpl", raw: template[2], isPy });
        else if (sum) pending.push({ name: sum[1], kind: "concat", lhs: sum[2], rhs: sum[3] });
    };
    for (const line of lines) {
        if (line.includes("=")) readConstant(line);
        if (!line.includes("import")) continue;
        const named = JS_NAMED_IMPORT_RE.exec(line),
            whole = JS_DEFAULT_IMPORT_RE.exec(line),
            python = PY_FROM_IMPORT_RE.exec(line);
        if (named) add(named[2], importedNames(named[1]));
        else if (whole) add(whole[2], [["default", whole[1]]]);
        else if (python) add(python[1], importedNames(python[2].replace(/[()]/g, "")));
    }
    if (!isPy && content.includes("return")) {
        for (const [, name, text] of content.matchAll(JS_FN_RETURN_LIT_RE)) known.set(`${name}()`, text);
        for (const [, name, raw] of content.matchAll(JS_FN_RETURN_TMPL_RE))
            pending.push({ name: `${name}()`, kind: "tmpl", raw, isPy });
    }
    const local = new Set(imports.flatMap(([, names]) => names.map(([, name]) => name)));
    for (const [, prefix, router] of local.size ? content.matchAll(JS_MOUNT_RE) : [])
        if (local.has(router)) mounts.push([prefix, router]);
    for (const [, router, prefix] of local.size ? content.matchAll(PY_MOUNT_RE) : [])
        if (local.has(router)) mounts.push([prefix, router]);
    return { known: [...known], pending, imports, mounts };
}

function propagateImportedConstants(constsByFile, importsByFile) {
    for (const [relPath, imports] of importsByFile) {
        const consts = constsByFile.get(relPath);
        for (const [localName, ref] of imports) {
            const targetConsts = constsByFile.get(ref.file);
            if (!targetConsts) continue;
            if (!consts.has(localName) && targetConsts.has(ref.importedName)) {
                consts.set(localName, targetConsts.get(ref.importedName));
            }
            const fnKey = `${ref.importedName}()`;
            if (!consts.has(`${localName}()`) && targetConsts.has(fnKey)) {
                consts.set(`${localName}()`, targetConsts.get(fnKey));
            }
        }
    }
}

function resolvePendingConstants(constsByFile, pendingByFile) {
    for (const [relPath, pending] of pendingByFile) {
        const consts = constsByFile.get(relPath);
        for (const item of pending) {
            if (consts.has(item.name)) continue;
            if (item.kind === "tmpl") {
                const val = interpolateTemplate(item.raw, consts, item.isPy ? PY_HOLE_RE : JS_HOLE_RE);
                if (val !== null) consts.set(item.name, val);
            } else if (item.kind === "concat" && consts.has(item.lhs)) {
                consts.set(item.name, `${consts.get(item.lhs)}${item.rhs}`);
            }
        }
    }
}

/**
 * The constants of all files with those that they import, from files with what `constantsIn` gives for each. Two rounds are enough for a
 * constant that is put together from an imported one. Returns `{ constsByFile, importsByFile }`, both by path and then by name.
 */
export function buildConstantIndex(files) {
    const paths = new Set(files.map(({ relPath }) => relPath)),
        constsByFile = new Map(),
        importsByFile = new Map(),
        pendingByFile = new Map();
    for (const { relPath, known = [], pending, imports = [] } of files) {
        constsByFile.set(relPath, new Map(known));
        const found = imports
            .map(([module, names]) => [resolveImportFile(relPath, module, paths), names])
            .filter(([file]) => file);
        importsByFile.set(
            relPath,
            new Map(
                found.flatMap(([file, names]) => names.map(([importedName, local]) => [local, { file, importedName }])),
            ),
        );
        if (pending) pendingByFile.set(relPath, pending);
    }
    for (let round = 0; round < 2; round++) {
        propagateImportedConstants(constsByFile, importsByFile);
        resolvePendingConstants(constsByFile, pendingByFile);
    }
    return { constsByFile, importsByFile };
}

/** Resolve a single argument expression (string literal, identifier, template literal, or `fn()`). */
export function resolveExprValue(rawExpr, consts, isPy = false) {
    const expr = String(rawExpr || "").trim();
    if (!expr) return null;
    const litM = /^["']([^"'\n]+)["']$/.exec(expr);
    if (litM) return litM[1];
    if (/^[A-Za-z_]\w*(?:\(\))?$/.test(expr) && consts?.has(expr)) return consts.get(expr);
    if (!isPy && expr.startsWith("`") && expr.endsWith("`")) {
        return interpolateTemplate(expr.slice(1, -1), consts, /\$\{([^}]+)\}/g);
    }
    if (
        isPy &&
        expr.length >= 3 &&
        (expr[0] === "f" || expr[0] === "F") &&
        (expr[1] === '"' || expr[1] === "'") &&
        expr[expr.length - 1] === expr[1]
    ) {
        return interpolateTemplate(expr.slice(2, -1), consts, PY_HOLE_RE);
    }
    const concatM = /^([A-Za-z_]\w*)\s*\+\s*["']([^"'\n]+)["']$/.exec(expr);
    if (concatM && consts?.has(concatM[1])) return `${consts.get(concatM[1])}${concatM[2]}`;
    return null;
}

/** The prefixes that routers get in other files, as in `app.use(PREFIX, createRouter())` or `app.include_router(users, prefix=PREFIX)`, by the path of the router. */
export function collectMountedRouterPrefixes(files, { constsByFile, importsByFile }) {
    const prefixes = new Map();
    for (const { relPath, mounts = [] } of files) {
        for (const [expression, router] of mounts) {
            const file = importsByFile.get(relPath).get(router)?.file,
                prefix = resolveExprValue(expression, constsByFile.get(relPath), relPath.endsWith(".py"))
                    ?.trim()
                    .replace(/\/+$/, "");
            if (!file || !prefix?.startsWith("/")) continue;
            if (!prefixes.has(file)) prefixes.set(file, new Set());
            if (prefixes.get(file).size < 8) prefixes.get(file).add(prefix);
        }
    }
    return prefixes;
}

/** Extract normalized route paths from Nginx/Caddy/gateway config files (`location ...`). */
export function extractGatewayRoutes(content) {
    const out = [];
    const lines = String(content || "").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const m = /^\s*location\s+(?:=|\^~|~\*|~)?\s*([^\s{;]+)/.exec(lines[i]);
        if (!m) continue;
        const norm = normalizeRoutePath(m[1]);
        if (norm) out.push({ norm, raw: m[1], line: i + 1 });
    }
    return out;
}

/** Extract all env-var names declared or substituted (`${VAR:-default}` / `VAR: ...`) in YAML/Dockerfile/TF/env files. */
export function extractArtifactEnvKeys(content) {
    const keys = new Map(); // key -> firstLine
    const lines = String(content || "").split(/\r?\n/);
    const subRe = /\$\{([A-Z][A-Z0-9_]{3,})(?::?[-+?][^}]*)?\}/g;
    const assignRe = /(?:^|[\s,])(?:ENV\s+|ARG\s+|export\s+)?([A-Z][A-Z0-9_]{3,})\s*(?:=|:)/g;
    for (let i = 0; i < lines.length; i++) {
        const line = stripHashCommentOutsideQuotes(lines[i]);
        if (!line.trim()) continue;
        for (const m of line.matchAll(subRe)) {
            if (m[1].includes("_") && !keys.has(m[1])) keys.set(m[1], i + 1);
        }
        for (const m of line.matchAll(assignRe)) {
            if (m[1].includes("_") && !keys.has(m[1])) keys.set(m[1], i + 1);
        }
    }
    return keys;
}

/** Extract dotted/namespaced topic/queue names referenced in YAML/JSON infra/alert/K8s files. */
export function extractArtifactTopicRefs(content) {
    const topics = new Map(); // topic -> firstLine
    const lines = String(content || "").split(/\r?\n/);
    const kvRe =
        /^\s*["']?(?:topic|queue|channel|subject|event|routing_key)["']?\s*:\s*["']?([A-Za-z][A-Za-z0-9_.:/-]{3,80})["']?/i;
    for (let i = 0; i < lines.length; i++) {
        const m = kvRe.exec(lines[i]);
        if (m && (m[1].includes(".") || m[1].includes(":") || m[1].includes("/"))) {
            if (!topics.has(m[1])) topics.set(m[1], i + 1);
        }
    }
    return topics;
}

const MAX_CONTRACT_DEP_BYTES = 64_000;

function readSafeRepoDep(rootDir, relCandidates) {
    for (const rel of relCandidates) {
        if (!rel || rel.startsWith("..") || rel.startsWith("/")) continue;
        const abs = resolve(rootDir, rel);
        if (!isWithinRoot(abs, rootDir)) continue;
        const st = tryStatSync(abs);
        if (!st?.isFile() || st.size > MAX_CONTRACT_DEP_BYTES) continue;
        try {
            return readFileSync(abs, "utf8");
        } catch {
            return null;
        }
    }
    return null;
}

function copyImportedBindings(list, depConsts, consts) {
    for (const [name, local] of importedNames(list))
        if (depConsts.has(name) && !consts.has(local)) consts.set(local, depConsts.get(name));
}

function parseDepLiteralConsts(depSrc, re) {
    const depConsts = new Map();
    for (const dl of depSrc.split(/\r?\n/)) {
        const m = re.exec(dl);
        if (m) depConsts.set(m[1], m[2]);
    }
    return depConsts;
}

function resolvePyImportCandidates(modSpec, baseDir) {
    if (modSpec.startsWith(".")) {
        const dots = /^(\.+)(.*)$/.exec(modSpec);
        const up = "../".repeat(Math.max(0, dots[1].length - 1));
        const tail = dots[2] ? dots[2].replace(/\./g, "/") : "";
        const joined = posix.normalize(baseDir === "." ? `${up}${tail}` : posix.join(baseDir, `${up}${tail}`));
        return [`${joined}.py`, `${joined}.pyi`, `${joined}/__init__.py`];
    }
    const modPath = modSpec.replace(/\./g, "/");
    const candidates = [`${modPath}.py`, `${modPath}.pyi`, `${modPath}/__init__.py`];
    const top = baseDir !== "." ? baseDir.split("/")[0] : "";
    if (top) candidates.push(`${top}/${modPath}.py`, `${top}/${modPath}.pyi`, `${top}/${modPath}/__init__.py`);
    return candidates;
}

const MAX_SNAPSHOT_ONE_HOP_IMPORTS = 16;
const JS_MODULE_SUFFIXES = [
    "",
    ".js",
    ".ts",
    ".mjs",
    ".cjs",
    ".tsx",
    ".jsx",
    "/index.js",
    "/index.ts",
    "/index.mjs",
    "/index.cjs",
    "/index.tsx",
    "/index.jsx",
];

/** Texts of the files a source imports by relative path. `missing` is true when one of them does not exist yet. */
export function readImportedFiles(rootDir, relPath, text) {
    const isPy = /\.pyi?$/i.test(relPath),
        baseDir = posix.dirname(relPath);
    const specifiers = isPy
        ? [...text.matchAll(/^\s*from\s+(\.{1,3}[A-Za-z0-9_.]*)\s+import\b/gm)]
        : [...text.matchAll(/(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'](\.{1,2}\/[^"'\n]+)["']/g)];
    const texts = [];
    let missing = false;
    for (const [, spec] of specifiers.slice(0, MAX_SNAPSHOT_ONE_HOP_IMPORTS)) {
        const target = posix.normalize(posix.join(baseDir, spec));
        const candidates = isPy
            ? resolvePyImportCandidates(spec, baseDir)
            : [...JS_MODULE_SUFFIXES.map((suffix) => target + suffix), target.replace(/\.([mc]?)js$/, ".$1ts")];
        const found = readSafeRepoDep(rootDir, candidates);
        if (found === null) missing = true;
        else texts.push({ relPath: target, content: found });
    }
    return { texts, missing };
}

function loadSnapshotOneHopConsts(rootDir, baseDir, lines, isPy, consts) {
    let loaded = 0;
    for (const line of lines) {
        if (loaded >= MAX_SNAPSHOT_ONE_HOP_IMPORTS) break;
        if (!isPy) {
            const jm = JS_NAMED_IMPORT_RE.exec(line);
            if (!jm || (!jm[2].startsWith("./") && !jm[2].startsWith("../"))) continue;
            const joined = posix.normalize(baseDir === "." ? jm[2] : posix.join(baseDir, jm[2]));
            const depSrc = readSafeRepoDep(
                rootDir,
                JS_MODULE_SUFFIXES.map((suffix) => joined + suffix),
            );
            if (!depSrc) continue;
            loaded++;
            copyImportedBindings(jm[1], parseDepLiteralConsts(depSrc, JS_CONST_LIT_RE), consts);
        } else {
            const pm = /^\s*from\s+(\.{1,3}[A-Za-z0-9_.]*|[A-Za-z_][\w.]*)\s+import\s+([^\n#]+)/.exec(line);
            if (!pm) continue;
            const depSrc = readSafeRepoDep(rootDir, resolvePyImportCandidates(pm[1], baseDir));
            if (!depSrc) continue;
            loaded++;
            copyImportedBindings(pm[2].replace(/[()]/g, ""), parseDepLiteralConsts(depSrc, PY_CONST_LIT_RE), consts);
        }
    }
}

/** An environment variable whose name is in a constant or comes from a function. */
export const CODE_ENV_EXPR_RE =
    /\b(?:process\.env|import\.meta\.env|env\?\.|env)\s*\[\s*([A-Za-z_]\w*(?:\(\))?)\s*\]|\b(?:os\.environ(?:\.get)?\s*[\[(]|os\.(?:getenv|Getenv|LookupEnv)\s*\(|env::var\s*\()\s*([A-Za-z_]\w*(?:\(\))?)/g;

function collectSnapshotEnvKeys(src, consts, isPy = false) {
    const envKeys = new Set();
    for (const m of src.matchAll(/\b(?:process\.env\.|import\.meta\.env\.|env\?\.)([A-Z][A-Z0-9_]{3,})\b/g)) {
        if (m[1].includes("_")) envKeys.add(m[1]);
    }
    for (const m of src.matchAll(
        /\b(?:process\.env|os\.environ(?:\.get)?|os\.getenv|os\.Getenv|os\.LookupEnv|env::var)\s*[\[(]\s*["']([A-Z][A-Z0-9_]{3,})["']/g,
    )) {
        if (m[1].includes("_")) envKeys.add(m[1]);
    }
    if (consts?.size > 0) {
        for (const m of src.matchAll(CODE_ENV_EXPR_RE)) {
            const expr = m[1] || m[2];
            const val = resolveExprValue(expr, consts, isPy);
            if (val && /^[A-Z][A-Z0-9_]{3,}$/.test(val) && val.includes("_")) envKeys.add(val);
        }
    }
    return envKeys;
}

function collectSnapshotSurface(src, isPy = false, mountPrefixes = []) {
    const cliFlags = new Set();
    const requiredCliFlags = new Set();
    const httpPaths = new Set();
    const httpMethods = new Set();
    const requiredGuards = new Set();
    const schemaCols = new Set();

    for (const m of src.matchAll(/["'](--[a-z][a-z0-9-]{1,30})["']/g)) cliFlags.add(m[1]);
    for (const m of src.matchAll(
        /add_argument\s*\(\s*(?:["']-\w["']\s*,\s*)?["'](--[a-z][a-z0-9-]{1,30})["'](?:[^()]|\([^()]*\)){0,300}?\brequired\s*=\s*True\b/g,
    )) {
        cliFlags.add(m[1]);
        requiredCliFlags.add(m[1]);
    }
    for (const m of src.matchAll(/\.(?:requiredOption)\s*\(\s*["'][^"'\n]*(--[a-z][a-z0-9-]{1,30})/g)) {
        cliFlags.add(m[1]);
        requiredCliFlags.add(m[1]);
    }
    for (const line of src.split(/\r?\n/)) {
        for (const def of matchRouteDefsOnLine(line, isPy)) {
            const full = mountPrefixes.length ? mountPrefixes.map((prefix) => prefix + def.path) : [def.path];
            for (const n of full.map(normalizeRoutePath).filter(Boolean)) {
                httpPaths.add(n);
                for (const meth of def.methods.length ? def.methods : ["ANY"]) httpMethods.add(`${meth} ${n}`);
            }
        }
    }
    for (const m of src.matchAll(
        /(?:throw\s+new\s+\w*Error|raise\s+\w*Error)\s*\(\s*["'`]([A-Za-z_][A-Za-z0-9_-]{2,40})\s+(?:is\s+required|must\s+be|missing|required)/gi,
    )) {
        requiredGuards.add(m[1]);
    }
    for (const m of src.matchAll(/["'](--[a-z][a-z0-9-]{1,30})\s+(?:is\s+required|required|must\s+be)["']/gi)) {
        cliFlags.add(m[1]);
        requiredCliFlags.add(m[1]);
    }
    for (const m of src.matchAll(
        /(?:^|[^A-Za-z0-9_])(?:(?:[A-Z0-9_]*_)?(?:COLUMNS|FIELDS)|(?:columns|fields))\s*=\s*[\[(]([^\]\)\n]{4,300})[\])]/g,
    )) {
        for (const q of m[1].matchAll(/["']([a-zA-Z_][a-zA-Z0-9_]{2,40})["']/g)) schemaCols.add(q[1]);
    }
    return { cliFlags, requiredCliFlags, httpPaths, httpMethods, requiredGuards, schemaCols };
}

/**
 * Extract a compact semantic contract snapshot from a single code file for Stop-gate delta verification.
 * Pure, deterministic, regex-based, bounded; constant propagation covers JS/TS/Python, while HTTP/CLI/env patterns also match Go/Rust syntax.
 */
export function extractCodeContractSnapshot(text, relPath = "", opts = null) {
    const src = String(text || "");
    const consts = new Map();
    if (opts?.preloadedConsts instanceof Map) {
        for (const [k, v] of opts.preloadedConsts) consts.set(k, v);
    } else if (opts?.preloadedConsts && typeof opts.preloadedConsts === "object") {
        for (const [k, v] of Object.entries(opts.preloadedConsts)) if (typeof v === "string") consts.set(k, v);
    }
    const isPy = /\.pyi?$/i.test(relPath);
    const lines = src.split(/\r?\n/);

    for (const line of lines) {
        const cm = isPy ? PY_CONST_LIT_RE.exec(line) : JS_CONST_LIT_RE.exec(line);
        if (cm) consts.set(cm[1], cm[2]);
    }
    if (opts?.rootDir && relPath && !opts?.preloadedConsts) {
        loadSnapshotOneHopConsts(opts.rootDir, posix.dirname(relPath), lines, isPy, consts);
    }
    for (const line of lines) {
        const tm = isPy ? PY_CONST_FSTR_RE.exec(line) : JS_CONST_TMPL_RE.exec(line);
        if (!tm) continue;
        const v = interpolateTemplate(tm[2], consts, isPy ? PY_HOLE_RE : JS_HOLE_RE);
        if (v) consts.set(tm[1], v);
    }
    if (!isPy && src.includes("return")) {
        for (const fm of src.matchAll(JS_FN_RETURN_TMPL_RE)) {
            const v = interpolateTemplate(fm[2], consts, JS_HOLE_RE);
            if (v) consts.set(`${fm[1]}()`, v);
        }
    }

    const envKeys = collectSnapshotEnvKeys(src, consts, isPy);
    const { cliFlags, requiredCliFlags, httpPaths, httpMethods, requiredGuards, schemaCols } = collectSnapshotSurface(
        src,
        isPy,
        opts?.mountPrefixes,
    );
    return { envKeys, cliFlags, requiredCliFlags, httpPaths, httpMethods, requiredGuards, schemaCols };
}

/**
 * Compute semantic contract delta between beforeText and afterText of an edited code file.
 * Returns null if no contract-relevant change occurred (prevents false positives on internal refactors & compat aliases).
 */
export function diffCodeContractSnapshots(beforeText, afterText, relPath = "", opts = null) {
    if (!beforeText || !afterText || beforeText === afterText) return null;
    const beforeOpts =
        opts && ("beforeDeps" in opts || opts.skipBeforeDiskDeps)
            ? { ...opts, rootDir: opts.beforeRootDir ?? null, preloadedConsts: opts.beforeDeps ?? null }
            : opts;
    const b = extractCodeContractSnapshot(beforeText, relPath, beforeOpts);
    const a = extractCodeContractSnapshot(afterText, relPath, opts);

    const diffSet = (from, to) => [...from].filter((x) => !to.has(x));
    const removedEnvKeys = diffSet(b.envKeys, a.envKeys);
    const addedEnvKeys = diffSet(a.envKeys, b.envKeys);
    const removedCliFlags = diffSet(b.cliFlags, a.cliFlags);
    const addedCliFlags = diffSet(a.cliFlags, b.cliFlags);
    const addedRequiredCliFlags = diffSet(a.requiredCliFlags, b.requiredCliFlags);
    const removedHttpMethods = diffSet(b.httpMethods, a.httpMethods);
    const removedHttpPaths = diffSet(b.httpPaths, a.httpPaths);
    const addedRequiredFields = diffSet(a.requiredGuards, b.requiredGuards);
    const addedSchemaCols = diffSet(a.schemaCols, b.schemaCols);
    const removedSchemaCols = diffSet(b.schemaCols, a.schemaCols);

    const hasChange = Boolean(
        removedEnvKeys.length ||
            removedCliFlags.length ||
            addedCliFlags.length ||
            addedRequiredCliFlags.length ||
            removedHttpPaths.length ||
            removedHttpMethods.length ||
            addedRequiredFields.length ||
            addedSchemaCols.length ||
            removedSchemaCols.length,
    );
    if (!hasChange) return null;
    return {
        removedEnvKeys: removedEnvKeys.slice(0, 6),
        addedEnvKeys: addedEnvKeys.slice(0, 6),
        removedCliFlags: removedCliFlags.slice(0, 6),
        addedCliFlags: addedCliFlags.slice(0, 6),
        addedRequiredCliFlags: addedRequiredCliFlags.slice(0, 6),
        removedHttpPaths: removedHttpPaths.slice(0, 6),
        removedHttpMethods: removedHttpMethods.slice(0, 6),
        addedRequiredFields: addedRequiredFields.slice(0, 6),
        addedSchemaCols: addedSchemaCols.slice(0, 6),
        removedSchemaCols: removedSchemaCols.slice(0, 6),
    };
}
