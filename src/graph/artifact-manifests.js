/**
 * Generic manifest, config, build-system, and infrastructure link extractor (`manifest_link`, `asset_link`).
 *
 * Combines a bounded repo-path-verified walker (`walkManifestPaths`) over JSON/JSONC,
 * YAML (block lists/maps + inline arrays/objects), and TOML (sections, multi-line arrays,
 * inline tables) with focused semantic extractors only where syntax differs or strict
 * broken-link validation applies (`package.json`, `tsconfig`, `pyproject.toml`, `Cargo.toml`,
 * `go.mod`, `go.work`, `CMakeLists.txt`, `Dockerfile*`, `docker-compose*`, `Makefile`/`Justfile`,
 * `CODEOWNERS`, and active-adapter Rojo `*.project.json`).
 */
import { basename, extname, isAbsolute, posix } from "node:path";
import { parseJsonc } from "../util/jsonc.js";
import { globToRegExp, toPosixPath } from "../util/paths.js";
import {
    emitResolvedManifestPath,
    extractLocalPathsFromShellLine,
    findDocsSiteForConfig,
    findValueLine,
    hasExternalSchemeOrPlaceholder,
    isEphemeralOrGitignoredPath,
    KNOWN_FILE_EXT_RE,
    lookupPackageJsonScripts,
    MIME_PREFIXES,
    normalizeRepoRelPath,
    resolveDiskOrCodeTarget,
    resolveFileOrDirWithCommonExts,
    resolveManifestBaseDir,
    STATIC_ASSET_EXT_RE,
    stripPluginRootVar,
} from "./artifact-shared.js";

const GENERIC_PATH_KEYS = new Set([
    "entrypoint", "entrypoints", "entry", "entries", "main", "module", "types", "typings",
    "logo", "favicon", "ogimage", "icon", "image", "script", "scripts", "file", "files",
    "path", "paths", "hooks", "readme", "tsconfig", "dir", "directory", "docs_dir",
    "custom_dir", "src", "source", "light", "dark", "extra_css", "extra_javascript",
    "link", "config", "dockerfile", "context", "lib", "bin", "testpaths", "include",
]);

const GENERIC_ASSET_KEYS = new Set([
    "logo", "favicon", "ogimage", "icon", "image", "light", "dark", "extra_css", "extra_javascript",
]);

const GENERIC_CMD_KEYS = new Set(["command", "run", "cmd"]);

const LOCKFILE_BASENAMES = new Set([
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lock",
    "bun.lockb",
    "cargo.lock",
    "poetry.lock",
    "uv.lock",
    "wally.lock",
    "gemfile.lock",
    "composer.lock",
    "pipfile.lock",
    "flake.lock",
]);

const WALK_MAX_DEPTH = 12;
const WALK_MAX_NODES = 4000;
const WALK_MAX_GLOB_MATCHES = 64;
const LOCAL_SPEC_PREFIX_RE = /^(?:file|link|portal|workspace):/i;
const SEMVER_OR_RANGE_RE = /^(?:[~^><=*xX\s|]*\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?|latest|next|canary|beta|alpha|workspace:\*|workspace:\^|workspace:~)$/;
const HEX_HASH_RE = /^(?:sha(?:1|256|384|512)-)?[0-9a-f]{24,}$/i;
const WALK_SKIP_KEYS = new Set([
    "name", "version", "description", "license", "author", "homepage", "repository", "bugs",
    "keywords", "outdir", "declarationdir", "tsbuildinfofile", "integrity", "resolved",
]);
const WALK_DEP_MAP_KEYS = new Set([
    "dependencies", "devdependencies", "peerdependencies", "optionaldependencies", "overrides", "resolutions",
]);
const WALK_COMMAND_MAP_KEYS = new Set(["lint-staged", "scripts"]);

// ---------------------------------------------------------------------------
// Generic site-aware config path emitter
// ---------------------------------------------------------------------------

function resolveSiteDocCandidate(state, cand) {
    const direct = resolveDiskOrCodeTarget(state, cand);
    if (direct || extname(cand))
        return direct;
    return resolveDiskOrCodeTarget(state, `${cand}.md`)
        ?? resolveDiskOrCodeTarget(state, `${cand}.mdx`)
        ?? resolveDiskOrCodeTarget(state, `${cand}/index.md`)
        ?? resolveDiskOrCodeTarget(state, `${cand}/index.mdx`);
}

function resolveRootRelSiteTarget(state, relPath, trimmed, stripped, site, isAsset, refKind, lineNum, optional) {
    const searchRoots = isAsset
        ? [...(site.publicDirs || []), site.rootDir, ""]
        : [site.rootDir, ...(site.publicDirs || []), ""];
    for (const rootPrefix of searchRoots) {
        const cand = normalizeRepoRelPath(rootPrefix, stripped, false);
        if (!cand || cand === relPath)
            continue;
        const hit = resolveSiteDocCandidate(state, cand);
        if (hit) {
            state.recordEdge(relPath, hit.target, "manifest_link", "extracted", lineNum, {
                rawRef: trimmed,
                refKind,
                broken: false,
            });
            return;
        }
    }
    const inSite = site.rootDir ? `${site.rootDir}/${stripped}` : stripped;
    if (optional || state.gitignore?.isIgnored(inSite, false) || state.gitignore?.isIgnored(inSite, true)
        || state.gitignore?.isIgnored(`${inSite}.md`, false)) {
        return;
    }
    state.recordEdge(relPath, inSite, "manifest_link", "extracted", lineNum, {
        rawRef: trimmed,
        refKind,
        broken: true,
        reason: "missing_target",
    });
}

function resolveSiteConfigTarget(state, relPath, baseDir, rawVal, refKind, lineNum, opts = {}) {
    const trimmed = String(rawVal || "").trim();
    if (!trimmed || hasExternalSchemeOrPlaceholder(trimmed))
        return;

    const site = opts.site ?? null;
    const isRootRel = trimmed.startsWith("/");
    const stripped = trimmed.replace(/^\/+/, "");
    const isAsset = Boolean(opts.isAsset || STATIC_ASSET_EXT_RE.test(trimmed));

    if (isRootRel && site) {
        resolveRootRelSiteTarget(state, relPath, trimmed, stripped, site, isAsset, refKind, lineNum, Boolean(opts.optional));
        return;
    }

    if (site && site.rootDir && !isRootRel) {
        const inSite = normalizeRepoRelPath(site.rootDir, trimmed, false);
        const siteHit = inSite ? resolveDiskOrCodeTarget(state, inSite) : null;
        if (siteHit && siteHit.target !== relPath) {
            state.recordEdge(relPath, siteHit.target, "manifest_link", "extracted", lineNum, {
                rawRef: trimmed,
                refKind,
                broken: false,
            });
            return;
        }
    }

    emitResolvedManifestPath(state, relPath, baseDir, trimmed, refKind, lineNum, {
        optional: Boolean(opts.optional),
        tryExts: Boolean(opts.tryExts),
    });
}

// ---------------------------------------------------------------------------
// Bounded generic repo-path-verified walker (JSON/JSONC, YAML, TOML)
// ---------------------------------------------------------------------------

function stripUnquotedComment(line) {
    let quote = null;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote) {
            if (ch === "\\" && quote === '"') {
                i++;
                continue;
            }
            if (ch === quote)
                quote = null;
        }
        else if (ch === '"' || ch === "'") {
            quote = ch;
        }
        else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
            return line.slice(0, i);
        }
    }
    return line;
}

const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isSafeObjectKey(key) {
    return Boolean(key) && !FORBIDDEN_OBJECT_KEYS.has(key);
}

function advanceScanQuoteState(ch, state) {
    if (state.quote) {
        if (ch === "\\" && state.quote === '"')
            return "escape";
        if (ch === state.quote)
            state.quote = null;
        return "in_quote";
    }
    if (ch === '"' || ch === "'") {
        state.quote = ch;
        return "in_quote";
    }
    return "open";
}

function splitTopLevelItems(raw, delim = ",") {
    const out = [];
    const scan = { quote: null };
    let depth = 0;
    let start = 0;
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        const mode = advanceScanQuoteState(ch, scan);
        if (mode === "escape") { i++; continue; }
        if (mode === "in_quote") continue;
        if (ch === "[" || ch === "{") depth++;
        else if (ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
        else if (ch === delim && depth === 0) {
            const part = raw.slice(start, i).trim();
            if (part) out.push(part);
            start = i + 1;
        }
    }
    const tail = raw.slice(start).trim();
    if (tail) out.push(tail);
    return out;
}

function unquoteScalar(raw) {
    const t = raw.trim();
    if (t.length >= 2 && ((t[0] === '"' && t[t.length - 1] === '"') || (t[0] === "'" && t[t.length - 1] === "'"))) {
        return t.slice(1, -1);
    }
    return t;
}

function parseInlineObject(inner, kvDelim) {
    const obj = Object.create(null);
    for (const pair of splitTopLevelItems(inner)) {
        const sep = pair.indexOf(kvDelim);
        if (sep <= 0)
            continue;
        const k = unquoteScalar(pair.slice(0, sep));
        if (!isSafeObjectKey(k))
            continue;
        const v = parseLightweightValue(pair.slice(sep + 1), kvDelim);
        if (v !== null)
            obj[k] = v;
    }
    return obj;
}

function parseLightweightValue(raw, kvDelim) {
    const t = raw.trim();
    if (!t)
        return null;
    if (t.startsWith("[") && t.endsWith("]")) {
        return splitTopLevelItems(t.slice(1, -1))
            .map((item) => parseLightweightValue(item, kvDelim))
            .filter((v) => v !== null);
    }
    if (t.startsWith("{") && t.endsWith("}")) {
        return parseInlineObject(t.slice(1, -1), kvDelim);
    }
    return unquoteScalar(t);
}

function ensureTomlSectionTarget(rootObj, sectionPath, isArrayTable) {
    const parts = sectionPath.split(".").map((s) => unquoteScalar(s.trim())).filter(Boolean);
    let cur = rootObj;
    for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        if (!isSafeObjectKey(p))
            return null;
        const existing = Object.hasOwn(cur, p) ? cur[p] : undefined;
        if (i === parts.length - 1 && isArrayTable) {
            const arr = Array.isArray(existing) ? existing : (cur[p] = []);
            const item = Object.create(null);
            arr.push(item);
            return item;
        }
        if (Array.isArray(existing)) {
            cur = existing[existing.length - 1] ?? (existing.push(Object.create(null)), existing[0]);
            continue;
        }
        if (!existing || typeof existing !== "object")
            cur[p] = Object.create(null);
        cur = cur[p];
    }
    return cur;
}

function countTomlBrackets(str) {
    let delta = 0;
    const scan = { quote: null };
    for (let i = 0; i < str.length; i++) {
        const ch = str[i];
        const mode = advanceScanQuoteState(ch, scan);
        if (mode === "escape") { i++; continue; }
        if (mode === "in_quote") continue;
        if (ch === "[" || ch === "{") delta++;
        else if (ch === "]" || ch === "}") delta--;
    }
    return delta;
}

function consumeTomlPendingLine(line, parserState) {
    parserState.pendingBuf += ` ${line}`;
    parserState.pendingDepth += countTomlBrackets(line);
    if (parserState.pendingDepth <= 0) {
        if (parserState.curTarget && isSafeObjectKey(parserState.pendingKey)) {
            parserState.curTarget[parserState.pendingKey] = parseLightweightValue(parserState.pendingBuf, "=");
        }
        parserState.pendingKey = null;
        parserState.pendingBuf = "";
        parserState.pendingDepth = 0;
    }
}

function handleTomlStatementLine(line, root, parserState) {
    const arrTableM = /^\[\[([^\]]+)\]\]$/.exec(line);
    if (arrTableM) {
        parserState.curTarget = ensureTomlSectionTarget(root, arrTableM[1].trim(), true);
        return;
    }
    const tableM = /^\[([^\]]+)\]$/.exec(line);
    if (tableM) {
        parserState.curTarget = ensureTomlSectionTarget(root, tableM[1].trim(), false);
        return;
    }
    const kv = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*=\s*(.+)$/.exec(line);
    if (!kv)
        return;
    const key = unquoteScalar(kv[1]);
    const rhs = kv[2].trim();
    const depth = countTomlBrackets(rhs);
    if ((rhs.startsWith("[") || rhs.startsWith("{")) && depth > 0) {
        parserState.pendingKey = key;
        parserState.pendingBuf = rhs;
        parserState.pendingDepth = depth;
        return;
    }
    if (parserState.curTarget && isSafeObjectKey(key)) {
        parserState.curTarget[key] = parseLightweightValue(rhs, "=");
    }
}

/** Lightweight TOML parser handling sections, `[[array]]`, multi-line arrays, and inline tables `{ path = "..." }`. */
export function parseLightweightToml(content) {
    const root = Object.create(null);
    const parserState = { curTarget: root, pendingKey: null, pendingBuf: "", pendingDepth: 0 };
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = stripUnquotedComment(lines[i]).trim();
        if (!line)
            continue;
        if (parserState.pendingKey !== null) {
            consumeTomlPendingLine(line, parserState);
        }
        else {
            handleTomlStatementLine(line, root, parserState);
        }
    }
    return root;
}

const YAML_BLOCK_SCALAR_RE = /^[|>][+-]?\d*$/;

function ensureYamlListTarget(stack, indent) {
    const top = stack[stack.length - 1];
    if (Array.isArray(top.container))
        return top.container;
    if (!top.pendingKey)
        return null;
    const list = [];
    if (isSafeObjectKey(top.pendingKey))
        top.container[top.pendingKey] = list;
    top.pendingKey = null;
    stack.push({ indent: indent - 1, container: list, pendingKey: null });
    return list;
}

function handleYamlListEntry(trimmed, indent, stack) {
    const list = ensureYamlListTarget(stack, indent);
    if (!list)
        return;
    const itemText = trimmed === "-" ? "" : trimmed.slice(2).trim();
    const kv = /^([A-Za-z0-9_./@-]+|"[^"]+"|'[^']+')\s*:\s*(.*)$/.exec(itemText);
    if (!kv) {
        if (itemText)
            list.push(parseLightweightValue(itemText, ":"));
        return;
    }
    const k = unquoteScalar(kv[1]);
    const rest = kv[2].trim();
    const obj = Object.create(null);
    list.push(obj);
    if (!rest || YAML_BLOCK_SCALAR_RE.test(rest)) {
        stack.push({ indent, container: obj, pendingKey: YAML_BLOCK_SCALAR_RE.test(rest) ? null : k });
        return;
    }
    if (isSafeObjectKey(k))
        obj[k] = parseLightweightValue(rest, ":");
    stack.push({ indent, container: obj, pendingKey: null });
}

function handleYamlKeyValueLine(trimmed, indent, stack) {
    let top = stack[stack.length - 1];
    if (top.pendingKey && !Array.isArray(top.container)) {
        const childObj = Object.create(null);
        if (isSafeObjectKey(top.pendingKey))
            top.container[top.pendingKey] = childObj;
        top.pendingKey = null;
        stack.push({ indent: indent - 1, container: childObj, pendingKey: null });
        top = stack[stack.length - 1];
    }
    if (Array.isArray(top.container))
        return;
    const kv = /^([A-Za-z0-9_./@ -]+|"[^"]+"|'[^']+')\s*:\s*(.*)$/.exec(trimmed);
    if (!kv)
        return;
    const key = unquoteScalar(kv[1].trim());
    const rest = kv[2].trim();
    if (!rest) {
        top.pendingKey = key;
    }
    else if (YAML_BLOCK_SCALAR_RE.test(rest)) {
        top.pendingKey = null;
    }
    else {
        if (isSafeObjectKey(key))
            top.container[key] = parseLightweightValue(rest, ":");
        top.pendingKey = null;
    }
}

/** Lightweight YAML parser supporting block maps, block lists, inline arrays `[a, b]`, and inline objects `{ k: v }`. */
export function parseLightweightYaml(content) {
    const root = Object.create(null);
    const stack = [{ indent: -1, container: root, pendingKey: null }];
    const lines = content.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
        const cleaned = stripUnquotedComment(lines[i]);
        const trimmed = cleaned.trim();
        if (!trimmed || trimmed === "---" || trimmed === "...")
            continue;
        const indent = cleaned.length - cleaned.trimStart().length;
        while (stack.length > 1 && indent <= stack[stack.length - 1].indent) {
            stack.pop();
        }
        if (trimmed.startsWith("- ") || trimmed === "-") {
            handleYamlListEntry(trimmed, indent, stack);
        }
        else {
            handleYamlKeyValueLine(trimmed, indent, stack);
        }
    }
    return root;
}

function stripLocalSpecPrefix(raw) {
    if (LOCAL_SPEC_PREFIX_RE.test(raw)) {
        return { value: raw.replace(LOCAL_SPEC_PREFIX_RE, ""), hadLocalPrefix: true };
    }
    return { value: raw, hadLocalPrefix: false };
}

function collectGlobMatches(sourceSet, rx, kind, hits) {
    if (!sourceSet)
        return;
    for (const item of sourceSet) {
        if (hits.length >= WALK_MAX_GLOB_MATCHES)
            break;
        if (rx.test(item))
            hits.push({ target: item, kind });
    }
}

function expandSimpleGlobAgainstRepo(state, baseDir, globSpec) {
    const clean = globSpec.replace(/^\.\//, "").replace(/\/+$/, "");
    const joined = baseDir ? `${baseDir}/${clean}` : clean;
    const rx = globToRegExp(joined);
    const hits = [];
    collectGlobMatches(state.repoDirSet, rx, "dir", hits);
    if (hits.length === 0)
        collectGlobMatches(state.repoFileSet, rx, "file", hits);
    return hits;
}

function normalizeManifestCandidateInput(state, rawValue, opts) {
    if (typeof rawValue !== "string")
        return null;
    let trimmed = rawValue.trim();
    if (!trimmed || trimmed.length > 260)
        return null;
    if (opts.configDirSubstitute && trimmed.includes("${configDir}"))
        trimmed = trimmed.replace(/\$\{configDir\}/g, ".");
    if (/\s/.test(trimmed) || SEMVER_OR_RANGE_RE.test(trimmed) || HEX_HASH_RE.test(trimmed))
        return null;
    const { value: unprefixed, hadLocalPrefix } = stripLocalSpecPrefix(trimmed);
    const { stripped, hadPluginVar } = stripPluginRootVar(unprefixed, state.adapters);
    if (!stripped || stripped === "." || stripped === ".." || hasExternalSchemeOrPlaceholder(stripped))
        return null;
    if (isAbsolute(stripped) && !hadPluginVar && !opts.allowSiteRoot)
        return null;
    const clean = stripped.replace(/^\.\//, "").replace(/\/+$/, "");
    if (!clean || clean === ".")
        return null;
    const slashIdx = clean.indexOf("/");
    if (slashIdx > 0 && MIME_PREFIXES.has(clean.slice(0, slashIdx).toLowerCase()))
        return null;
    const hasPathStructure = hadLocalPrefix || hadPluginVar || stripped.startsWith("./")
        || stripped.startsWith("../") || clean.includes("/") || KNOWN_FILE_EXT_RE.test(clean);
    return hasPathStructure ? { stripped, clean, hadPluginVar } : null;
}

function collectManifestCandidatePaths(manifestRel, baseDir, stripped, clean, hadPluginVar, opts) {
    const candidates = [];
    const pushCand = (c) => {
        if (c && c !== manifestRel && !candidates.includes(c))
            candidates.push(c);
    };
    pushCand(normalizeRepoRelPath(baseDir, stripped, hadPluginVar && !baseDir));
    if (opts.manifestDir && opts.manifestDir !== baseDir)
        pushCand(normalizeRepoRelPath(opts.manifestDir, stripped, false));
    if (baseDir)
        pushCand(normalizeRepoRelPath("", clean, true));
    if (opts.site?.rootDir)
        pushCand(normalizeRepoRelPath(opts.site.rootDir, clean.replace(/^\/+/, ""), false));
    return candidates;
}

function resolveVerifiedManifestCandidate(state, manifestRel, baseDir, rawValue, opts = {}) {
    const parsed = normalizeManifestCandidateInput(state, rawValue, opts);
    if (!parsed)
        return null;
    const candidates = collectManifestCandidatePaths(
        manifestRel, baseDir, parsed.stripped, parsed.clean, parsed.hadPluginVar, opts,
    );
    for (const cand of candidates) {
        const hit = resolveFileOrDirWithCommonExts(state, cand, Boolean(opts.tryExts));
        if (hit && hit.target !== manifestRel)
            return hit;
    }
    return null;
}

const WALK_GLOB_KEYS = new Set(["workspaces", "include", "files", "packages"]);
const WALK_TRY_EXT_KEYS = new Set(["main", "module", "types", "entrypoint", "entrypoints", "paths"]);

function walkManifestCommandString(ctx, trimmed) {
    const lineNum = findValueLine(ctx.lines, trimmed);
    for (const item of extractLocalPathsFromShellLine(trimmed, ctx.state, ctx.baseDir)) {
        if (!item.raw)
            continue;
        const hit = resolveVerifiedManifestCandidate(ctx.state, ctx.relPath, ctx.baseDir, item.raw, {
            ...ctx.opts,
            manifestDir: ctx.effManifestDir,
            tryExts: true,
        });
        if (hit) {
            ctx.state.recordEdge(ctx.relPath, hit.target, "manifest_link", "extracted", lineNum, {
                rawRef: item.raw,
                refKind: "manifest_walk",
                broken: false,
            });
        }
    }
}

function walkManifestGlobString(ctx, lk, trimmed) {
    const lineNum = findValueLine(ctx.lines, trimmed);
    for (const h of expandSimpleGlobAgainstRepo(ctx.state, ctx.baseDir, trimmed)) {
        const pkgCand = h.kind === "dir" && lk === "workspaces"
            ? (resolveDiskOrCodeTarget(ctx.state, `${h.target}/package.json`) ?? h)
            : h;
        if (pkgCand.target !== ctx.relPath) {
            ctx.state.recordEdge(ctx.relPath, pkgCand.target, "manifest_link", "extracted", lineNum, {
                rawRef: trimmed,
                refKind: "manifest_glob",
                broken: false,
            });
        }
    }
}

function walkManifestStringValue(ctx, value, parentKey, inDepMap, inCommandMap) {
    const lk = (parentKey || "").toLowerCase();
    if (WALK_SKIP_KEYS.has(lk))
        return;
    const trimmed = value.trim();
    if (!trimmed || (inDepMap && !LOCAL_SPEC_PREFIX_RE.test(trimmed)))
        return;
    if ((inCommandMap || GENERIC_CMD_KEYS.has(lk)) && /\s/.test(trimmed)) {
        walkManifestCommandString(ctx, trimmed);
        return;
    }
    if (WALK_GLOB_KEYS.has(lk) && /[*?]/.test(trimmed) && !trimmed.startsWith("!")) {
        walkManifestGlobString(ctx, lk, trimmed);
        return;
    }
    const unglobbed = (lk === "paths" || parentKey?.includes("*")) && trimmed.includes("*")
        ? trimmed.split("*")[0].replace(/\/+$/, "")
        : trimmed;
    const hit = resolveVerifiedManifestCandidate(ctx.state, ctx.relPath, ctx.baseDir, unglobbed, {
        ...ctx.opts,
        manifestDir: ctx.effManifestDir,
        tryExts: Boolean(ctx.opts.tryExts || WALK_TRY_EXT_KEYS.has(lk)),
    });
    if (hit) {
        const isAsset = STATIC_ASSET_EXT_RE.test(hit.target) && GENERIC_ASSET_KEYS.has(lk);
        ctx.state.recordEdge(ctx.relPath, hit.target, isAsset ? "asset_link" : "manifest_link", "extracted", findValueLine(ctx.lines, trimmed), {
            rawRef: trimmed,
            refKind: "manifest_walk",
            broken: false,
        });
    }
}

function maybeRecordManifestMapKeyPath(ctx, parentKey, key) {
    const parentLower = parentKey?.toLowerCase();
    if ((parentLower !== "browser" && parentLower !== "exports") || (!key.startsWith("./") && !key.startsWith("../")))
        return;
    const keyHit = resolveVerifiedManifestCandidate(ctx.state, ctx.relPath, ctx.baseDir, key, {
        ...ctx.opts,
        manifestDir: ctx.effManifestDir,
        tryExts: true,
    });
    if (keyHit) {
        ctx.state.recordEdge(ctx.relPath, keyHit.target, "manifest_link", "extracted", findValueLine(ctx.lines, key), {
            rawRef: key,
            refKind: "manifest_walk",
            broken: false,
        });
    }
}

function walkManifestNode(ctx, node, depth, parentKey, inDepMap, inCommandMap) {
    if (node === null || node === undefined || depth > WALK_MAX_DEPTH || ctx.budget.visited >= WALK_MAX_NODES)
        return;
    ctx.budget.visited++;
    if (typeof node === "string") {
        walkManifestStringValue(ctx, node, parentKey, inDepMap, inCommandMap);
        return;
    }
    if (Array.isArray(node)) {
        for (let i = 0; i < node.length && ctx.budget.visited < WALK_MAX_NODES; i++)
            walkManifestNode(ctx, node[i], depth + 1, parentKey, inDepMap, inCommandMap);
        return;
    }
    if (typeof node !== "object")
        return;
    const entries = Object.entries(node);
    for (let i = 0; i < entries.length && ctx.budget.visited < WALK_MAX_NODES; i++) {
        const [k, v] = entries[i];
        const lk = k.toLowerCase();
        if (WALK_SKIP_KEYS.has(lk))
            continue;
        maybeRecordManifestMapKeyPath(ctx, parentKey, k);
        walkManifestNode(ctx, v, depth + 1, k, inDepMap || WALK_DEP_MAP_KEYS.has(lk), inCommandMap || WALK_COMMAND_MAP_KEYS.has(lk));
    }
}

/**
 * Bounded generic repo-path-verified walker over parsed JSON/JSONC, YAML, or TOML objects.
 * Walks string values up to depth 12 / 4000 nodes and emits verified `manifest_link` / `asset_link`
 * edges ONLY when targets actually exist in the repo file/dir set (near-zero false positives).
 */
export function walkManifestPaths(state, relPath, baseDir, lines, rootObj, opts = {}) {
    if (!rootObj || typeof rootObj !== "object")
        return;
    const manifestDir = posix.dirname(toPosixPath(relPath));
    const ctx = {
        state,
        relPath,
        baseDir,
        lines,
        opts,
        effManifestDir: manifestDir === "." ? "" : manifestDir,
        budget: { visited: 0 },
    };
    walkManifestNode(ctx, rootObj, 0, "", false, false);
}

// ---------------------------------------------------------------------------
// Generic JSON/JSONC walker (plugin.json, hooks.json, mcp_config, .luaurc, typedoc, darklua, ...)
// ---------------------------------------------------------------------------

function emitManifestCommandLinks(state, relPath, baseDir, lines, rawCmd, opts = {}) {
    if (typeof rawCmd !== "string")
        return;
    const cmd = rawCmd.trim();
    const line = opts.lineNum ?? findValueLine(lines, cmd);
    if (/\s/.test(cmd)) {
        for (const item of extractLocalPathsFromShellLine(cmd, state, baseDir)) {
            if (item.pkgScript) {
                const pkgInfo = lookupPackageJsonScripts(state, baseDir);
                if (pkgInfo) {
                    emitResolvedManifestPath(state, relPath, "", pkgInfo.pkgRel, "manifest_path", line, { optional: true });
                }
                continue;
            }
            emitResolvedManifestPath(state, relPath, baseDir, item.raw, "manifest_path", line, {
                optional: Boolean(item.optional || opts.optional),
                tryExts: true,
            });
        }
        return;
    }
    const { stripped, hadPluginVar } = stripPluginRootVar(cmd, state.adapters);
    if (!hasExternalSchemeOrPlaceholder(stripped) && (hadPluginVar || stripped.startsWith("./") || stripped.startsWith("../"))) {
        emitResolvedManifestPath(state, relPath, baseDir, cmd, "manifest_path", line, { optional: Boolean(opts.optional) });
    }
}

function isLocalManifestArg(trimmed, state) {
    if (!trimmed || trimmed.startsWith("-"))
        return false;
    const { stripped, hadPluginVar } = stripPluginRootVar(trimmed, state.adapters);
    if (hasExternalSchemeOrPlaceholder(stripped) || (isAbsolute(stripped) && !hadPluginVar))
        return false;
    if (hadPluginVar || stripped.startsWith("./") || stripped.startsWith("../"))
        return true;
    return stripped.includes("/") && KNOWN_FILE_EXT_RE.test(stripped)
        && state.topLevelDirs.has(stripped.slice(0, stripped.indexOf("/")));
}

function emitManifestArgsLinks(state, relPath, baseDir, lines, args) {
    if (!Array.isArray(args))
        return;
    for (const arg of args) {
        if (typeof arg !== "string")
            continue;
        const trimmed = arg.trim();
        if (isLocalManifestArg(trimmed, state)) {
            emitResolvedManifestPath(state, relPath, baseDir, trimmed, "manifest_path", findValueLine(lines, trimmed));
        }
    }
}

function emitManifestStringPathField(state, relPath, baseDir, lines, key, val, opts = {}) {
    const lk = key.toLowerCase();
    if (!GENERIC_PATH_KEYS.has(lk))
        return;
    const { stripped, hadPluginVar } = stripPluginRootVar(val.trim(), state.adapters);
    const looksLikeLocalPath = hadPluginVar || stripped.startsWith("./") || stripped.startsWith("../")
        || stripped.startsWith("/") || stripped.includes("/") || KNOWN_FILE_EXT_RE.test(stripped);
    if (looksLikeLocalPath && !hasExternalSchemeOrPlaceholder(stripped) && (!isAbsolute(stripped) || hadPluginVar || (opts.site && stripped.startsWith("/")))) {
        resolveSiteConfigTarget(state, relPath, baseDir, val, "manifest_path", findValueLine(lines, val), {
            site: opts.site,
            isAsset: GENERIC_ASSET_KEYS.has(lk),
            optional: Boolean(opts.optional),
            tryExts: lk === "main" || lk === "entrypoint" || lk === "entrypoints",
        });
    }
}

function emitRobloxAliasesMap(state, relPath, baseDir, lines, aliasMap) {
    for (const aliasVal of Object.values(aliasMap)) {
        if (typeof aliasVal === "string") {
            emitResolvedManifestPath(state, relPath, baseDir, aliasVal, "luaurc_alias", findValueLine(lines, aliasVal), {
                optional: false,
            });
        }
    }
}

function walkGenericManifestEntry(state, relPath, baseDir, lines, key, val, opts) {
    const lk = key.toLowerCase();
    if (lk === "aliases" && val && typeof val === "object" && !Array.isArray(val) && state.adapters?.roblox) {
        emitRobloxAliasesMap(state, relPath, baseDir, lines, val);
        return;
    }
    if (typeof val === "string") {
        emitManifestStringPathField(state, relPath, baseDir, lines, key, val, opts);
        return;
    }
    if (Array.isArray(val) && GENERIC_PATH_KEYS.has(lk)) {
        for (const item of val) {
            if (typeof item === "string")
                emitManifestStringPathField(state, relPath, baseDir, lines, key, item, opts);
            else if (item && typeof item === "object")
                walkGenericManifestObject(state, relPath, baseDir, lines, item, opts);
        }
        return;
    }
    if (val && typeof val === "object")
        walkGenericManifestObject(state, relPath, baseDir, lines, val, opts);
}

function walkGenericManifestObject(state, relPath, baseDir, lines, obj, opts = {}) {
    if (!obj || typeof obj !== "object")
        return;
    if (Array.isArray(obj)) {
        for (const item of obj)
            walkGenericManifestObject(state, relPath, baseDir, lines, item, opts);
        return;
    }
    emitManifestCommandLinks(state, relPath, baseDir, lines, obj.command ?? obj.cmd ?? obj.run);
    emitManifestArgsLinks(state, relPath, baseDir, lines, obj.args);
    for (const [k, v] of Object.entries(obj)) {
        if (k === "command" || k === "cmd" || k === "run" || k === "args")
            continue;
        walkGenericManifestEntry(state, relPath, baseDir, lines, k, v, opts);
    }
}

function extractGenericJsoncLinks(state, relPath, content, lines, strictKnownKeys = true) {
    let parsed;
    try {
        parsed = parseJsonc(content);
    }
    catch {
        return;
    }
    if (!parsed || typeof parsed !== "object")
        return;
    const baseDir = resolveManifestBaseDir(relPath, state.adapters);
    const site = findDocsSiteForConfig(state.docsSites, relPath);
    if (strictKnownKeys) {
        walkGenericManifestObject(state, relPath, baseDir, lines, parsed, { site });
    }
    walkManifestPaths(state, relPath, baseDir, lines, parsed, { site });
}

// ---------------------------------------------------------------------------
// Generic TOML & YAML structured key-value path/command walker
// ---------------------------------------------------------------------------

function extractTomlStringArrayValues(raw) {
    const out = [];
    for (const m of raw.matchAll(/["']([^"']+)["']/g)) {
        if (m[1].trim())
            out.push(m[1].trim());
    }
    return out;
}

function emitSymbolListRefs(state, relPath, names, lineNum) {
    for (const name of names) {
        const hit = state.uniqueExportedSymbolByName.get(name) ?? state.uniqueSymbolByName.get(name);
        if (hit) {
            state.recordEdge(relPath, hit.id, "manifest_link", "inferred", lineNum, {
                rawRef: name,
                refKind: "manifest_symbol",
                broken: false,
            });
        }
    }
}

function handleTomlPathValue(state, relPath, baseDir, lineNum, section, site, key, rhs) {
    if (rhs.startsWith("[")) {
        for (const v of extractTomlStringArrayValues(rhs)) {
            resolveSiteConfigTarget(state, relPath, baseDir, v, "manifest_path", lineNum, {
                site,
                isAsset: GENERIC_ASSET_KEYS.has(key),
            });
        }
        return rhs.includes("]") ? null : key;
    }
    const strM = /^["']([^"']+)["']$/.exec(rhs);
    if (!strM || /[*?]/.test(strM[1]))
        return null;
    const val = strM[1].trim();
    const isLogoSrc = key === "src" && section.includes("logo");
    resolveSiteConfigTarget(state, relPath, baseDir, val, "manifest_path", lineNum, {
        site,
        isAsset: isLogoSrc || GENERIC_ASSET_KEYS.has(key),
        optional: key === "link" && /^\/api\b/i.test(val),
    });
    return null;
}

function handleTomlKeyValue(state, relPath, baseDir, lines, lineNum, section, site, key, rhs) {
    if ((key === "includereadme" || key === "changelog") && rhs === "true") {
        const target = key === "includereadme" ? "README.md" : "CHANGELOG.md";
        emitResolvedManifestPath(state, relPath, baseDir, target, "manifest_path", lineNum, { optional: true });
        return null;
    }
    if (key === "classes" && rhs.startsWith("[")) {
        emitSymbolListRefs(state, relPath, extractTomlStringArrayValues(rhs), lineNum);
        return rhs.includes("]") ? null : "classes";
    }
    if (GENERIC_CMD_KEYS.has(key)) {
        const m = /^["']([^"']+)["']$/.exec(rhs);
        if (m) emitManifestCommandLinks(state, relPath, baseDir, lines, m[1], { lineNum, optional: true });
        return null;
    }
    if (!GENERIC_PATH_KEYS.has(key))
        return null;
    return handleTomlPathValue(state, relPath, baseDir, lineNum, section, site, key, rhs);
}

function emitPendingTomlArrayLine(state, relPath, baseDir, site, section, pendingArrayKey, line, lineNum) {
    for (const v of extractTomlStringArrayValues(line)) {
        if (pendingArrayKey === "classes")
            emitSymbolListRefs(state, relPath, [v], lineNum);
        else
            resolveSiteConfigTarget(state, relPath, baseDir, v, "manifest_path", lineNum, { site, optional: section === "workspace" });
    }
    return line.includes("]") ? null : pendingArrayKey;
}

function scanStrictTomlManifestLines(state, relPath, baseDir, lines, site) {
    let section = "";
    let pendingArrayKey = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].replace(/#.*$/, "").trim();
        if (!line)
            continue;
        const secMatch = /^\[+([^\]]+)\]+/.exec(line);
        if (secMatch) {
            section = secMatch[1].trim().toLowerCase();
            pendingArrayKey = null;
            continue;
        }
        if (pendingArrayKey) {
            pendingArrayKey = emitPendingTomlArrayLine(state, relPath, baseDir, site, section, pendingArrayKey, line, i + 1);
            continue;
        }
        const kv = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
        if (kv)
            pendingArrayKey = handleTomlKeyValue(state, relPath, baseDir, lines, i + 1, section, site, kv[1].toLowerCase(), kv[2].trim());
    }
}

function extractStructuredConfigLinks(state, relPath, content, lines, strictKnownKeys, strictScanner, parser) {
    const dir = posix.dirname(toPosixPath(relPath));
    const baseDir = dir === "." ? "" : dir;
    const site = findDocsSiteForConfig(state.docsSites, relPath);
    if (strictKnownKeys)
        strictScanner(state, relPath, baseDir, lines, site);
    walkManifestPaths(state, relPath, baseDir, lines, parser(content), { site });
}

const YAML_LIST_PATH_KEYS = new Set(["nav", "extra_css", "extra_javascript", "files", "paths"]);

function handleYamlListItem(state, relPath, baseDir, site, activeListKey, rawItem, lineNum) {
    const item = rawItem.replace(/^['"]|['"]$/g, "");
    if (activeListKey === "nav") {
        const colon = item.indexOf(":");
        const val = (colon >= 0 ? item.slice(colon + 1) : item).trim().replace(/^['"]|['"]$/g, "");
        if (val && /\.(?:md|mdx)$/i.test(val))
            resolveSiteConfigTarget(state, relPath, baseDir, val, "manifest_path", lineNum, { site });
        return;
    }
    if (item && !item.includes(":")) {
        resolveSiteConfigTarget(state, relPath, baseDir, item, "manifest_path", lineNum, {
            site,
            isAsset: GENERIC_ASSET_KEYS.has(activeListKey),
        });
    }
}

function handleStrictYamlKvValue(state, relPath, baseDir, lines, site, activeListKey, key, rest, lineNum) {
    const val = rest.replace(/^['"]|['"]$/g, "").trim();
    if (GENERIC_CMD_KEYS.has(key) || key === "entry") {
        emitManifestCommandLinks(state, relPath, baseDir, lines, val, { lineNum, optional: true });
        return;
    }
    if (activeListKey === "nav" && /\.(?:md|mdx)$/i.test(val)) {
        resolveSiteConfigTarget(state, relPath, baseDir, val, "manifest_path", lineNum, { site });
        return;
    }
    if (GENERIC_PATH_KEYS.has(key) && val && !hasExternalSchemeOrPlaceholder(val)) {
        resolveSiteConfigTarget(state, relPath, baseDir, val, "manifest_path", lineNum, {
            site,
            isAsset: GENERIC_ASSET_KEYS.has(key),
            tryExts: key === "logo" || key === "favicon",
            optional: key === "logo" && !extname(val),
        });
    }
}

function scanStrictYamlManifestLines(state, relPath, baseDir, lines, site) {
    let activeListKey = null;
    let activeListIndent = -1;
    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i].replace(/(^|\s)#.*$/, "");
        const indent = raw.length - raw.trimStart().length;
        const trimmed = raw.trim();
        if (!trimmed)
            continue;
        if (activeListKey && indent <= activeListIndent) {
            activeListKey = null;
            activeListIndent = -1;
        }
        if (activeListKey && trimmed.startsWith("- ")) {
            handleYamlListItem(state, relPath, baseDir, site, activeListKey, trimmed.slice(2).trim(), i + 1);
            continue;
        }
        const kv = /^(?:-\s+)?([A-Za-z0-9_ -]+)\s*:\s*(.*)$/.exec(trimmed);
        if (!kv)
            continue;
        const key = kv[1].trim().toLowerCase();
        const rest = kv[2].trim();
        if (!rest) {
            if (YAML_LIST_PATH_KEYS.has(key)) {
                activeListKey = key;
                activeListIndent = indent;
            }
            continue;
        }
        handleStrictYamlKvValue(state, relPath, baseDir, lines, site, activeListKey, key, rest, i + 1);
    }
}

// ---------------------------------------------------------------------------
// Focused semantic adapters (where format syntax differs from generic KV)
// ---------------------------------------------------------------------------

function collectPackageExportsLeaves(val, out) {
    if (typeof val === "string") {
        if (!val.includes("*"))
            out.push(val);
        return;
    }
    if (Array.isArray(val)) {
        for (const item of val)
            collectPackageExportsLeaves(item, out);
        return;
    }
    if (val && typeof val === "object") {
        for (const v of Object.values(val))
            collectPackageExportsLeaves(v, out);
    }
}

function emitPackageBinField(state, relPath, dirPrefix, binField, lines) {
    if (typeof binField === "string") {
        emitResolvedManifestPath(state, relPath, dirPrefix, binField, "pkg_bin", findValueLine(lines, binField));
        return;
    }
    if (!binField || typeof binField !== "object")
        return;
    for (const p of Object.values(binField)) {
        if (typeof p === "string")
            emitResolvedManifestPath(state, relPath, dirPrefix, p, "pkg_bin", findValueLine(lines, p));
    }
}

function emitPackageSubpathLeaves(state, relPath, dirPrefix, mapField, refKind, lines, opts = undefined) {
    if (!mapField)
        return;
    const leaves = [];
    collectPackageExportsLeaves(mapField, leaves);
    for (const leaf of leaves) {
        if (leaf.startsWith("./") || leaf.startsWith("../"))
            emitResolvedManifestPath(state, relPath, dirPrefix, leaf, refKind, findValueLine(lines, leaf), opts);
    }
}

function emitPackageBinAndExports(state, relPath, dirPrefix, parsed, lines) {
    emitPackageBinField(state, relPath, dirPrefix, parsed.bin, lines);
    emitPackageSubpathLeaves(state, relPath, dirPrefix, parsed.exports, "pkg_exports", lines);
    if (parsed.imports && typeof parsed.imports === "object")
        emitPackageSubpathLeaves(state, relPath, dirPrefix, parsed.imports, "pkg_imports", lines, { tryExts: true });
    if (!Array.isArray(parsed.files))
        return;
    for (const entry of parsed.files) {
        if (typeof entry === "string" && !entry.startsWith("!") && !/[*?[\]{}]/.test(entry))
            emitResolvedManifestPath(state, relPath, dirPrefix, entry, "pkg_files", findValueLine(lines, entry));
    }
}

function emitPackageScriptsLinks(state, relPath, dirPrefix, scripts, lines) {
    if (!scripts || typeof scripts !== "object")
        return;
    for (const [scriptName, cmd] of Object.entries(scripts)) {
        if (typeof cmd !== "string")
            continue;
        const line = findValueLine(lines, `"${scriptName}"`);
        for (const item of extractLocalPathsFromShellLine(cmd, state, dirPrefix)) {
            if (item.raw) {
                emitResolvedManifestPath(state, relPath, dirPrefix, item.raw, "pkg_script", line, {
                    tryExts: true,
                    optional: Boolean(item.optional),
                });
            }
        }
    }
}

function extractPackageJsonLinks(state, relPath, content, lines) {
    let parsed;
    try { parsed = JSON.parse(content); }
    catch { return; }
    if (!parsed || typeof parsed !== "object")
        return;
    const baseDir = posix.dirname(toPosixPath(relPath));
    const dirPrefix = baseDir === "." ? "" : baseDir;
    for (const field of ["main", "module", "types", "typings"]) {
        if (typeof parsed[field] === "string") {
            emitResolvedManifestPath(state, relPath, dirPrefix, parsed[field], "pkg_main", findValueLine(lines, parsed[field]), { tryExts: true });
        }
    }
    emitPackageBinAndExports(state, relPath, dirPrefix, parsed, lines);
    emitPackageScriptsLinks(state, relPath, dirPrefix, parsed.scripts, lines);
    // Bounded generic path walk catches `release.versions`, `lint-staged`, `jest`/`vitest`,
    // `$schema`, `workspaces`, `browser`, `sideEffects`, local `file:`/`link:`/`workspace:` deps, etc.
    const rest = { ...parsed };
    delete rest.scripts;
    walkManifestPaths(state, relPath, dirPrefix, lines, rest, { tryExts: true });
}

function walkRojoProjectNode(state, relPath, baseDir, lines, node) {
    if (!node || typeof node !== "object")
        return;
    if (Array.isArray(node)) {
        for (const item of node) walkRojoProjectNode(state, relPath, baseDir, lines, item);
        return;
    }
    for (const [k, v] of Object.entries(node)) {
        if (k === "$path") {
            if (typeof v === "string")
                emitResolvedManifestPath(state, relPath, baseDir, v, "rojo_path", findValueLine(lines, v));
            else if (v && typeof v === "object" && typeof v.optional === "string")
                emitResolvedManifestPath(state, relPath, baseDir, v.optional, "rojo_path", findValueLine(lines, v.optional), { optional: true });
            continue;
        }
        if (v && typeof v === "object")
            walkRojoProjectNode(state, relPath, baseDir, lines, v);
    }
}

function extractRojoProjectLinks(state, relPath, content, lines) {
    let parsed;
    try { parsed = parseJsonc(content); }
    catch { return; }
    if (!parsed || typeof parsed !== "object")
        return;
    const dir = posix.dirname(toPosixPath(relPath));
    walkRojoProjectNode(state, relPath, dir === "." ? "" : dir, lines, parsed);
}

function emitTsConfigExtends(state, relPath, baseDir, lines, extendsField) {
    const exts = typeof extendsField === "string"
        ? [extendsField]
        : Array.isArray(extendsField) ? extendsField.filter((x) => typeof x === "string") : [];
    for (const rawExt of exts) {
        const ext = rawExt.replace(/\$\{configDir\}/g, ".");
        if (!ext.startsWith("./") && !ext.startsWith("../"))
            continue;
        const line = findValueLine(lines, rawExt);
        const norm = normalizeRepoRelPath(baseDir, ext);
        if (!norm)
            continue;
        const hit = resolveDiskOrCodeTarget(state, norm)
            ?? resolveDiskOrCodeTarget(state, `${norm}.json`)
            ?? resolveDiskOrCodeTarget(state, `${norm}/tsconfig.json`);
        state.recordEdge(relPath, hit ? hit.target : norm, "manifest_link", "extracted", line, {
            rawRef: rawExt,
            refKind: "tsconfig_extends",
            broken: !hit,
            ...(hit ? {} : { reason: "missing_target" }),
        });
    }
}

function extractTsConfigLinks(state, relPath, content, lines) {
    let parsed;
    try { parsed = parseJsonc(content); }
    catch { return; }
    if (!parsed || typeof parsed !== "object")
        return;
    const dir = posix.dirname(toPosixPath(relPath));
    const baseDir = dir === "." ? "" : dir;
    emitTsConfigExtends(state, relPath, baseDir, lines, parsed.extends);
    if (Array.isArray(parsed.references)) {
        for (const ref of parsed.references) {
            if (typeof ref?.path !== "string")
                continue;
            const resolvedRef = ref.path.replace(/\$\{configDir\}/g, ".");
            emitResolvedManifestPath(state, relPath, baseDir, resolvedRef, "tsconfig_ref", findValueLine(lines, ref.path));
        }
    }
    walkManifestPaths(state, relPath, baseDir, lines, parsed, { configDirSubstitute: true, tryExts: true });
}

const PYPROJECT_SCRIPT_SECTIONS = new Set(["project.scripts", "project.gui-scripts", "tool.poetry.scripts"]);

function resolvePyprojectScriptEntry(state, relPath, baseDir, line, lineNum) {
    const entryMatch = /^[A-Za-z0-9_.-]+\s*=\s*["']([A-Za-z_][\w.]*):([A-Za-z_][\w.]*)["']/.exec(line);
    if (!entryMatch)
        return;
    const modPath = entryMatch[1].replace(/\./g, "/");
    const attr = entryMatch[2];
    const rawRef = `${entryMatch[1]}:${attr}`;
    const candidates = [
        normalizeRepoRelPath(baseDir, `${modPath}.py`),
        normalizeRepoRelPath(baseDir, `src/${modPath}.py`),
        normalizeRepoRelPath(baseDir, `${modPath}/__init__.py`),
        normalizeRepoRelPath(baseDir, `src/${modPath}/__init__.py`),
    ].filter(Boolean);

    let resolvedFile = null;
    for (const c of candidates) {
        const hit = resolveDiskOrCodeTarget(state, c);
        if (hit && hit.kind !== "dir") {
            resolvedFile = hit.target;
            break;
        }
    }
    if (resolvedFile) {
        const syms = state.symbolsByFile.get(resolvedFile)?.get(attr);
        const targetId = syms && syms.length > 0 ? syms[0].id : resolvedFile;
        state.recordEdge(relPath, targetId, "manifest_link", "extracted", lineNum, {
            rawRef,
            refKind: "pyproject_script",
            broken: false,
        });
    }
    else if (candidates[0]) {
        state.recordEdge(relPath, candidates[0], "manifest_link", "extracted", lineNum, {
            rawRef,
            refKind: "pyproject_script",
            broken: true,
            reason: "missing_target",
        });
    }
}

function extractPyprojectLinks(state, relPath, content, lines) {
    const dir = posix.dirname(toPosixPath(relPath));
    const baseDir = dir === "." ? "" : dir;
    let section = "";

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].replace(/#.*$/, "").trim();
        if (!line)
            continue;
        const secMatch = /^\[+([^\]]+)\]+/.exec(line);
        if (secMatch) {
            section = secMatch[1].trim();
            continue;
        }
        if (section === "project" || section === "tool.poetry") {
            const readmeMatch = /^readme\s*=\s*["']([^"']+)["']/.exec(line);
            if (readmeMatch)
                emitResolvedManifestPath(state, relPath, baseDir, readmeMatch[1], "manifest_path", i + 1);
            continue;
        }
        if (PYPROJECT_SCRIPT_SECTIONS.has(section))
            resolvePyprojectScriptEntry(state, relPath, baseDir, line, i + 1);
    }

    const parsed = parseLightweightToml(content);
    walkManifestPaths(state, relPath, baseDir, lines, parsed, {});
}

function emitNestedManifestMember(state, relPath, baseDir, rawMember, nestedFile, refKind, lineNum) {
    const nestedCand = normalizeRepoRelPath(baseDir, `${rawMember}/${nestedFile}`, false);
    if (nestedCand && resolveDiskOrCodeTarget(state, nestedCand)) {
        state.recordEdge(relPath, nestedCand, "manifest_link", "extracted", lineNum, {
            rawRef: rawMember,
            refKind,
            broken: false,
        });
        return;
    }
    emitResolvedManifestPath(state, relPath, baseDir, rawMember, refKind, lineNum);
}

function emitCargoWorkspaceMember(state, relPath, baseDir, member, lineNum) {
    if (member && !/[*?[\]{}]/.test(member))
        emitNestedManifestMember(state, relPath, baseDir, member, "Cargo.toml", "cargo_workspace_member", lineNum);
}

const CARGO_TARGET_SECTIONS = new Set(["lib", "bin", "example", "test", "bench"]);

function handleCargoTomlSectionLine(state, relPath, baseDir, section, line, lineNum) {
    if (section === "workspace") {
        const memM = /^members\s*=\s*(\[.*)$/.exec(line);
        if (!memM)
            return false;
        for (const m of extractTomlStringArrayValues(memM[1]))
            emitCargoWorkspaceMember(state, relPath, baseDir, m, lineNum);
        return !memM[1].includes("]");
    }
    if (CARGO_TARGET_SECTIONS.has(section)) {
        const pathM = /^path\s*=\s*["']([^"']+)["']/.exec(line);
        if (pathM) emitResolvedManifestPath(state, relPath, baseDir, pathM[1], "cargo_path", lineNum);
        return false;
    }
    if (section === "package") {
        const buildM = /^(?:build|readme)\s*=\s*["']([^"']+)["']/.exec(line);
        if (buildM) emitResolvedManifestPath(state, relPath, baseDir, buildM[1], "cargo_path", lineNum);
    }
    return false;
}

function extractCargoTomlLinks(state, relPath, content, lines) {
    const dir = posix.dirname(toPosixPath(relPath));
    const baseDir = dir === "." ? "" : dir;
    let section = "";
    let inMembers = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].replace(/#.*$/, "").trim();
        if (!line)
            continue;
        const secMatch = /^\[+([^\]]+)\]+/.exec(line);
        if (secMatch) {
            section = secMatch[1].trim();
            inMembers = false;
            continue;
        }
        if (inMembers) {
            for (const m of extractTomlStringArrayValues(line))
                emitCargoWorkspaceMember(state, relPath, baseDir, m, i + 1);
            if (line.includes("]")) inMembers = false;
            continue;
        }
        inMembers = handleCargoTomlSectionLine(state, relPath, baseDir, section, line, i + 1);
    }
    walkManifestPaths(state, relPath, baseDir, lines, parseLightweightToml(content), {});
}

function emitGoWorkUseTarget(state, relPath, baseDir, raw, lineNum) {
    if (raw && raw !== "." && !hasExternalSchemeOrPlaceholder(raw))
        emitNestedManifestMember(state, relPath, baseDir, raw, "go.mod", "gowork_use", lineNum);
}

function handleGoModOrWorkLine(state, relPath, baseDir, isWork, block, line, lineNum) {
    if (/^replace\s*\(/.test(line)) return "replace";
    if (isWork && /^use\s*\(/.test(line)) return "use";
    if (block && line === ")") return null;
    if (isWork && (block === "use" || /^use\s+/.test(line))) {
        const raw = (block === "use" ? line : line.replace(/^use\s+/, "")).replace(/^["']|["']$/g, "").trim();
        emitGoWorkUseTarget(state, relPath, baseDir, raw, lineNum);
        return block;
    }
    const m = block === "replace"
        ? /=>\s+(\.\.?\/[^\s]+)$/.exec(line)
        : /^replace\s+\S+(?:\s+\S+)?\s+=>\s+(\.\.?\/[^\s]+)$/.exec(line);
    if (m) emitResolvedManifestPath(state, relPath, baseDir, m[1], "gomod_replace", lineNum);
    return block;
}

function extractGoModOrWorkLinks(state, relPath, lines, isWork = false) {
    const dir = posix.dirname(toPosixPath(relPath));
    const baseDir = dir === "." ? "" : dir;
    let block = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].replace(/\/\/.*$/, "").trim();
        if (line)
            block = handleGoModOrWorkLine(state, relPath, baseDir, isWork, block, line, i + 1);
    }
}

const CMAKE_KEYWORDS = new Set([
    "PUBLIC", "PRIVATE", "INTERFACE", "STATIC", "SHARED", "MODULE", "OBJECT", "IMPORTED",
    "ALIAS", "EXCLUDE_FROM_ALL", "WIN32", "MACOSX_BUNDLE", "SYSTEM", "BEFORE", "AFTER",
    "OPTIONAL", "RESULT_VARIABLE", "NO_POLICY_SCOPE",
]);
const CMAKE_SKIP_FIRST_ARG = new Set(["add_executable", "add_library", "target_include_directories"]);

function emitCMakeDirectiveToken(state, relPath, baseDir, directive, rawTok, lineNum) {
    if (CMAKE_KEYWORDS.has(rawTok.toUpperCase()))
        return;
    const tok = rawTok.replace(/^\$\{CMAKE_CURRENT_SOURCE_DIR\}\/?/i, "").replace(/^\$\{PROJECT_SOURCE_DIR\}\/?/i, "");
    if (!tok || tok.includes("$") || tok.includes("<") || tok.startsWith("-"))
        return;
    if (directive === "add_subdirectory") {
        const subCmake = normalizeRepoRelPath(baseDir, `${tok}/CMakeLists.txt`, false);
        if (subCmake && resolveDiskOrCodeTarget(state, subCmake)) {
            state.recordEdge(relPath, subCmake, "manifest_link", "extracted", lineNum, {
                rawRef: tok, refKind: "cmake_subdir", broken: false,
            });
            return;
        }
        emitResolvedManifestPath(state, relPath, baseDir, tok, "cmake_subdir", lineNum, { optional: true });
        return;
    }
    const hit = resolveVerifiedManifestCandidate(state, relPath, baseDir, tok, { manifestDir: baseDir });
    if (hit) {
        state.recordEdge(relPath, hit.target, "manifest_link", "extracted", lineNum, {
            rawRef: tok, refKind: `cmake_${directive}`, broken: false,
        });
        return;
    }
    if (directive === "include_directories" || directive === "target_include_directories") {
        const dirNorm = normalizeRepoRelPath(baseDir, tok, false);
        const dirHit = dirNorm ? resolveDiskOrCodeTarget(state, dirNorm) : null;
        if (dirHit) {
            state.recordEdge(relPath, dirHit.target, "manifest_link", "extracted", lineNum, {
                rawRef: tok, refKind: `cmake_${directive}`, broken: false,
            });
        }
    }
}

function extractCMakeLinks(state, relPath, content) {
    const dir = posix.dirname(toPosixPath(relPath));
    const baseDir = dir === "." ? "" : dir;
    const cmdRe = /\b(add_subdirectory|include_directories|target_include_directories|add_executable|add_library|include)\s*\(([^)]*)\)/gi;
    let m;
    while ((m = cmdRe.exec(content)) !== null) {
        const directive = m[1].toLowerCase();
        const lineNum = content.slice(0, m.index).split(/\r?\n/).length;
        const tokens = m[2].replace(/#.*$/gm, "").trim().split(/\s+/)
            .map((t) => t.replace(/^["']|["']$/g, "")).filter(Boolean);
        const startIdx = CMAKE_SKIP_FIRST_ARG.has(directive) ? 1 : 0;
        for (let i = startIdx; i < tokens.length; i++)
            emitCMakeDirectiveToken(state, relPath, baseDir, directive, tokens[i], lineNum);
    }
}

function handleDockerComposeLine(state, relPath, baseDir, currentContext, trimmed, lineNum) {
    const ctxM = /^context\s*:\s*['"]?([^'"]+)['"]?$/.exec(trimmed);
    if (ctxM) {
        const val = ctxM[1].trim();
        if (val === ".") return baseDir;
        if (!hasExternalSchemeOrPlaceholder(val)) {
            emitResolvedManifestPath(state, relPath, baseDir, val, "docker_path", lineNum);
            return normalizeRepoRelPath(baseDir, val) ?? baseDir;
        }
        return currentContext;
    }
    const buildM = /^build\s*:\s*['"]?([^'"]+)['"]?$/.exec(trimmed);
    if (buildM) {
        const val = buildM[1].trim();
        if (val && val !== "." && !hasExternalSchemeOrPlaceholder(val))
            emitResolvedManifestPath(state, relPath, baseDir, val, "docker_path", lineNum);
        return baseDir;
    }
    const dfM = /^dockerfile\s*:\s*['"]?([^'"]+)['"]?$/.exec(trimmed);
    if (dfM) {
        const val = dfM[1].trim();
        if (val && !hasExternalSchemeOrPlaceholder(val))
            emitResolvedManifestPath(state, relPath, currentContext, val, "docker_path", lineNum);
    }
    return currentContext;
}

function extractDockerComposeLinks(state, relPath, content, lines) {
    const dir = posix.dirname(toPosixPath(relPath));
    const baseDir = dir === "." ? "" : dir;
    let currentContext = baseDir;
    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].replace(/#.*$/, "").trim();
        if (trimmed)
            currentContext = handleDockerComposeLine(state, relPath, baseDir, currentContext, trimmed, i + 1);
    }
    walkManifestPaths(state, relPath, baseDir, lines, parseLightweightYaml(content), {});
}

function emitDockerfileCopyArgs(state, relPath, baseDir, rawBody, lineNum) {
    const toks = rawBody.split(/\s+/).filter(Boolean);
    if (toks.some((t) => t.startsWith("--from=")))
        return;
    const args = toks.filter((t) => !t.startsWith("--"));
    for (let k = 0; k < args.length - 1; k++) {
        const src = args[k].replace(/^["']|["']$/g, "");
        if (!src || src === "." || src === "./" || /[*?[\]{}]/.test(src) || hasExternalSchemeOrPlaceholder(src))
            continue;
        emitResolvedManifestPath(state, relPath, baseDir, src, "docker_path", lineNum, {
            optional: isEphemeralOrGitignoredPath(state, normalizeRepoRelPath(baseDir, src, false)),
        });
    }
}

function emitDockerfileEntrypointArgs(state, relPath, baseDir, rawList, lineNum) {
    for (const item of extractTomlStringArrayValues(rawList)) {
        if (!item.startsWith("./") && !item.startsWith("../") && !item.includes("/"))
            continue;
        const clean = item.replace(/^\/app\//, "").replace(/^\/workspace\//, "");
        if (!clean.startsWith("/"))
            emitResolvedManifestPath(state, relPath, baseDir, clean, "docker_path", lineNum, { optional: true });
    }
}

function extractDockerfileLinks(state, relPath, lines) {
    const dir = posix.dirname(toPosixPath(relPath));
    const baseDir = dir === "." ? "" : dir;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line || line.startsWith("#"))
            continue;
        const copyM = /^(?:COPY|ADD)\s+(.+)$/i.exec(line);
        if (copyM) {
            emitDockerfileCopyArgs(state, relPath, baseDir, copyM[1], i + 1);
            continue;
        }
        const epM = /^(?:ENTRYPOINT|CMD)\s+\[(.+)\]/i.exec(line);
        if (epM)
            emitDockerfileEntrypointArgs(state, relPath, baseDir, epM[1], i + 1);
    }
}

function extractMakefileOrJustfileLinks(state, relPath, lines) {
    const dir = posix.dirname(toPosixPath(relPath));
    const baseDir = dir === "." ? "" : dir;
    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        if (!/^(?:\t|  +)/.test(raw))
            continue;
        const cmd = raw.trim().replace(/^[@+-]+/, "").trim();
        if (!cmd || cmd.startsWith("#"))
            continue;
        for (const item of extractLocalPathsFromShellLine(cmd, state, baseDir)) {
            if (item.pkgScript) {
                const pkgInfo = lookupPackageJsonScripts(state, baseDir);
                if (pkgInfo) {
                    emitResolvedManifestPath(state, relPath, "", pkgInfo.pkgRel, "makefile_cmd", i + 1, { optional: true });
                }
                continue;
            }
            emitResolvedManifestPath(state, relPath, baseDir, item.raw, "makefile_cmd", i + 1, {
                optional: true,
                tryExts: true,
            });
        }
    }
}

function extractCodeownersLinks(state, relPath, lines) {
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].replace(/#.*$/, "").trim();
        if (!line)
            continue;
        const pat = line.split(/\s+/)[0];
        if (!pat || pat === "*" || /[*?[\]{}]/.test(pat))
            continue;
        const clean = pat.replace(/^\/+/, "").replace(/\/+$/, "");
        if (!clean)
            continue;
        emitResolvedManifestPath(state, relPath, "", clean, "codeowners", i + 1, { optional: true });
    }
}

const EXACT_MANIFEST_EXTRACTORS = {
    "package.json": (s, r, c, l) => extractPackageJsonLinks(s, r, c, l),
    "pyproject.toml": (s, r, c, l) => extractPyprojectLinks(s, r, c, l),
    "cargo.toml": (s, r, c, l) => extractCargoTomlLinks(s, r, c, l),
    "go.mod": (s, r, _c, l) => extractGoModOrWorkLinks(s, r, l, false),
    "go.work": (s, r, _c, l) => extractGoModOrWorkLinks(s, r, l, true),
    "cmakelists.txt": (s, r, c) => extractCMakeLinks(s, r, c),
    "makefile": (s, r, _c, l) => extractMakefileOrJustfileLinks(s, r, l),
    "gnumakefile": (s, r, _c, l) => extractMakefileOrJustfileLinks(s, r, l),
    "justfile": (s, r, _c, l) => extractMakefileOrJustfileLinks(s, r, l),
    "codeowners": (s, r, _c, l) => extractCodeownersLinks(s, r, l),
};

function dispatchGenericManifestByExt(state, relPath, lower, content, lines, isManifestKind) {
    if (lower.endsWith(".json") || lower.endsWith(".jsonc") || lower.endsWith(".json5") || lower === ".luaurc") {
        extractGenericJsoncLinks(state, relPath, content, lines, isManifestKind);
    }
    else if (lower.endsWith(".toml")) {
        extractStructuredConfigLinks(state, relPath, content, lines, isManifestKind, scanStrictTomlManifestLines, parseLightweightToml);
    }
    else if (lower.endsWith(".yml") || lower.endsWith(".yaml")) {
        extractStructuredConfigLinks(state, relPath, content, lines, isManifestKind, scanStrictYamlManifestLines, parseLightweightYaml);
    }
}

/**
 * Extract all `manifest_link` / `asset_link` edges from any supported manifest or config artifact.
 */
export function extractManifestLinks(state, relPath, content, opts = {}) {
    const base = basename(relPath);
    const lower = base.toLowerCase();
    if (LOCKFILE_BASENAMES.has(lower))
        return;
    const lines = content.split(/\r?\n/);
    const exact = EXACT_MANIFEST_EXTRACTORS[lower];
    if (exact) {
        exact(state, relPath, content, lines);
        return;
    }
    if (lower.endsWith(".project.json") && state.adapters?.roblox) {
        extractRojoProjectLinks(state, relPath, content, lines);
        return;
    }
    if (/^(?:ts|js)config(?:\.[^/]+)?\.json$/i.test(base) || lower === ".jsconfig") {
        extractTsConfigLinks(state, relPath, content, lines);
        return;
    }
    if (/^(?:docker-)?compose(?:\.[^/]+)?\.ya?ml$/i.test(base)) {
        extractDockerComposeLinks(state, relPath, content, lines);
        return;
    }
    if (/^dockerfile(?:\.[^/]+)?$/i.test(base)) {
        extractDockerfileLinks(state, relPath, lines);
        return;
    }
    dispatchGenericManifestByExt(state, relPath, lower, content, lines, opts.kind !== "config");
}
