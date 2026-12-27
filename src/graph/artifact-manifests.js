/**
 * Generic manifest, config, build-system, and infrastructure link extractor (`manifest_link`, `asset_link`).
 */
import { basename, extname, isAbsolute } from "node:path";
import { parseJsonc } from "../util/jsonc.js";
import { globToRegExp } from "../util/paths.js";
import { resolvePreferredOwners } from "./artifact-code-links.js";
import {
    dirnameRel,
    emitResolvedManifestPath,
    emitShellCommandPaths,
    extractLocalPathsFromShellLine,
    findDocsSiteForConfig,
    findValueLine,
    hasExternalSchemeOrPlaceholder,
    isEphemeralOrGitignoredPath,
    KNOWN_FILE_EXT_RE,
    MIME_PREFIXES,
    normalizeRepoRelPath,
    recordLink,
    resolveDiskOrCodeTarget,
    resolveFileOrDirWithCommonExts,
    resolveManifestBaseDir,
    resolveUniqueSymbol,
    STATIC_ASSET_EXT_RE,
    stripPluginRootVar,
    stripQuotes,
    tryResolveWithSuffixes,
    unquoteMatching,
    unquotedChars,
} from "./artifact-shared.js";
import { GENERIC_ENV_VARS } from "./code-mentions.js";

const GENERIC_PATH_KEYS = new Set([
    "entrypoint",
    "entrypoints",
    "entry",
    "entries",
    "main",
    "module",
    "types",
    "typings",
    "logo",
    "favicon",
    "ogimage",
    "icon",
    "image",
    "script",
    "scripts",
    "file",
    "files",
    "path",
    "paths",
    "hooks",
    "readme",
    "tsconfig",
    "dir",
    "directory",
    "docs_dir",
    "custom_dir",
    "src",
    "source",
    "light",
    "dark",
    "extra_css",
    "extra_javascript",
    "link",
    "config",
    "dockerfile",
    "context",
    "lib",
    "bin",
    "testpaths",
    "include",
]);
const GENERIC_ASSET_KEYS = new Set([
    "logo",
    "favicon",
    "ogimage",
    "icon",
    "image",
    "light",
    "dark",
    "extra_css",
    "extra_javascript",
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
const WALK_SKIP_KEYS = new Set([
    "name",
    "version",
    "description",
    "license",
    "author",
    "homepage",
    "repository",
    "bugs",
    "keywords",
    "outdir",
    "declarationdir",
    "tsbuildinfofile",
    "integrity",
    "resolved",
]);
const WALK_DEP_MAP_KEYS = new Set([
    "dependencies",
    "devdependencies",
    "peerdependencies",
    "optionaldependencies",
    "overrides",
    "resolutions",
]);
const WALK_COMMAND_MAP_KEYS = new Set(["lint-staged", "scripts"]);
const WALK_GLOB_KEYS = new Set(["workspaces", "include", "files", "packages"]);
const WALK_TRY_EXT_KEYS = new Set(["main", "module", "types", "entrypoint", "entrypoints", "paths"]);
const SITE_DOC_SUFFIXES = [".md", ".mdx", "/index.md", "/index.mdx"];
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const LOCAL_SPEC_PREFIX_RE = /^(?:file|link|portal|workspace):/i;
const SEMVER_OR_RANGE_RE =
    /^(?:[~^><=*xX\s|]*\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?|latest|next|canary|beta|alpha|workspace:\*|workspace:\^|workspace:~)$/;
const HEX_HASH_RE = /^(?:sha(?:1|256|384|512)-)?[0-9a-f]{24,}$/i;
const YAML_BLOCK_SCALAR_RE = /^[|>][+-]?\d*$/;

const isSafeKey = (k) => Boolean(k) && !FORBIDDEN_KEYS.has(k);
const extractQuotedStrings = (raw) => [...raw.matchAll(/["']([^"']+)["']/g)].map((m) => m[1].trim()).filter(Boolean);

function parseJsoncObj(content) {
    try {
        const parsed = parseJsonc(content);
        return parsed && typeof parsed === "object" ? parsed : null;
    } catch (err) {
        if (err instanceof SyntaxError) return null;
        throw err;
    }
}

// ---------------------------------------------------------------------------
// Site-aware config target emitter
// ---------------------------------------------------------------------------

function resolveSiteConfigTarget(state, relPath, baseDir, rawVal, refKind, lineNum, opts = {}) {
    const trimmed = String(rawVal || "").trim();
    if (!trimmed || hasExternalSchemeOrPlaceholder(trimmed)) return;
    const site = opts.site ?? null;
    const isRootRel = trimmed.startsWith("/");
    const stripped = trimmed.replace(/^\/+/, "");
    const isAsset = Boolean(opts.isAsset || STATIC_ASSET_EXT_RE.test(trimmed));

    if (isRootRel && site) {
        const roots = isAsset
            ? [...(site.publicDirs || []), site.rootDir, ""]
            : [site.rootDir, ...(site.publicDirs || []), ""];
        for (const prefix of roots) {
            const cand = normalizeRepoRelPath(prefix, stripped, false);
            const hit = cand && cand !== relPath ? tryResolveWithSuffixes(state, cand, SITE_DOC_SUFFIXES, true) : null;
            if (hit) {
                recordLink(state, relPath, hit.target, "manifest_link", "extracted", lineNum, trimmed, refKind);
                return;
            }
        }
        const inSite = site.rootDir ? `${site.rootDir}/${stripped}` : stripped;
        if (
            !opts.optional &&
            !state.gitignore?.isIgnored(inSite, false) &&
            !state.gitignore?.isIgnored(inSite, true) &&
            !state.gitignore?.isIgnored(`${inSite}.md`, false)
        ) {
            recordLink(
                state,
                relPath,
                inSite,
                "manifest_link",
                "extracted",
                lineNum,
                trimmed,
                refKind,
                "missing_target",
            );
        }
        return;
    }
    if (site?.rootDir && !isRootRel) {
        const inSite = normalizeRepoRelPath(site.rootDir, trimmed, false);
        const siteHit = inSite ? resolveDiskOrCodeTarget(state, inSite) : null;
        if (siteHit && siteHit.target !== relPath) {
            recordLink(state, relPath, siteHit.target, "manifest_link", "extracted", lineNum, trimmed, refKind);
            return;
        }
    }
    emitResolvedManifestPath(state, relPath, baseDir, trimmed, refKind, lineNum, {
        optional: Boolean(opts.optional),
        tryExts: Boolean(opts.tryExts),
    });
}

// ---------------------------------------------------------------------------
// Lightweight TOML & YAML parsers (prototype-pollution safe)
// ---------------------------------------------------------------------------

/** How much deeper in lists and tables a character outside quotes leads. */
const depthOf = (ch) => (ch === "[" || ch === "{" ? 1 : ch === "]" || ch === "}" ? -1 : 0);

/** How many lists and tables a text leaves open. */
function openBrackets(text) {
    let depth = 0;
    for (const [ch] of unquotedChars(text)) depth += depthOf(ch);
    return depth;
}

function stripUnquotedComment(line, requireWhitespaceBeforeHash = true) {
    for (const [ch, i] of unquotedChars(line)) {
        if (ch === "#" && (!requireWhitespaceBeforeHash || i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
    }
    return line;
}

function countTripleQuoteToggles(line, delim) {
    let count = 0;
    for (let i = 0; i <= line.length - 3; i++) {
        if (line[i] === "\\" && delim === '"""') {
            i++;
            continue;
        }
        if (line.slice(i, i + 3) === delim) {
            count++;
            i += 2;
        }
    }
    return count;
}

const unquoteScalar = (raw) => unquoteMatching(raw.trim());

function splitTopLevelItems(raw, separator = ",") {
    const out = [];
    let start = 0,
        depth = 0;
    for (const [ch, i] of unquotedChars(raw)) {
        depth += depthOf(ch);
        if (ch === separator && depth <= 0) {
            const part = raw.slice(start, i).trim();
            if (part) out.push(part);
            start = i + 1;
        }
    }
    const tail = raw.slice(start).trim();
    if (tail) out.push(tail);
    return out;
}

function parseLightweightValue(raw, kvDelim) {
    const t = raw.trim();
    if (!t) return null;
    if (t.startsWith("[") && t.endsWith("]"))
        return splitTopLevelItems(t.slice(1, -1))
            .map((item) => parseLightweightValue(item, kvDelim))
            .filter((v) => v !== null);
    if (t.startsWith("{") && t.endsWith("}")) {
        const obj = Object.create(null);
        for (const pair of splitTopLevelItems(t.slice(1, -1))) {
            const sep = pair.indexOf(kvDelim);
            if (sep <= 0) continue;
            const k = unquoteScalar(pair.slice(0, sep));
            const v = isSafeKey(k) ? parseLightweightValue(pair.slice(sep + 1), kvDelim) : null;
            if (v !== null) obj[k] = v;
        }
        return obj;
    }
    return unquoteScalar(t);
}

/** Lightweight TOML parser handling sections, `[[array]]`, multi-line arrays, triple-quoted strings, and inline tables. */
export function parseLightweightToml(content) {
    const root = Object.create(null);
    let curTarget = root;
    let pendingKey = null;
    let pendingBuf = "";
    let pendingDepth = 0;
    let tripleQuote = null;

    const handleSectionHeader = (line) => {
        const secM = /^(\[\[?)([^\]]+)(\]\]?)$/.exec(line);
        if (!secM || secM[1].length !== secM[3].length) return false;
        const parts = splitTopLevelItems(secM[2], ".").map(unquoteScalar).filter(Boolean);
        const isArr = secM[1].length === 2;
        let cur = root;
        for (let i = 0; i < parts.length; i++) {
            const p = parts[i];
            if (!isSafeKey(p)) {
                cur = null;
                break;
            }
            const ex = Object.hasOwn(cur, p) ? cur[p] : undefined;
            if (i === parts.length - 1 && isArr) {
                const arr = Array.isArray(ex) ? ex : (cur[p] = []);
                arr.push((cur = Object.create(null)));
            } else if (Array.isArray(ex)) {
                cur = ex[ex.length - 1] ?? (ex.push(Object.create(null)), ex[0]);
            } else {
                cur = ex && typeof ex === "object" ? ex : (cur[p] = Object.create(null));
            }
        }
        curTarget = cur;
        return true;
    };

    for (const rawLine of content.split(/\r?\n/)) {
        if (tripleQuote) {
            if (countTripleQuoteToggles(rawLine, tripleQuote) % 2 === 1) tripleQuote = null;
            continue;
        }
        const line = stripUnquotedComment(rawLine, false).trim();
        if (!line) continue;
        if (pendingKey !== null) {
            if (/^\[/.test(rawLine) && handleSectionHeader(line)) {
                pendingKey = null;
                pendingBuf = "";
                pendingDepth = 0;
                continue;
            }
            pendingBuf += ` ${line}`;
            pendingDepth += openBrackets(line);
            if (pendingDepth <= 0) {
                if (curTarget && isSafeKey(pendingKey)) curTarget[pendingKey] = parseLightweightValue(pendingBuf, "=");
                pendingKey = null;
                pendingBuf = "";
                pendingDepth = 0;
            }
            continue;
        }
        if (handleSectionHeader(line)) continue;
        const kv = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*=\s*(.+)$/.exec(line);
        if (!kv) continue;
        const key = unquoteScalar(kv[1]);
        const rhs = kv[2].trim();
        if (rhs.startsWith('"""') || rhs.startsWith("'''")) {
            const delim = rhs.slice(0, 3);
            if (countTripleQuoteToggles(rhs.slice(3), delim) % 2 === 0) tripleQuote = delim;
            continue;
        }
        const depth = openBrackets(rhs);
        if ((rhs.startsWith("[") || rhs.startsWith("{")) && depth > 0) {
            pendingKey = key;
            pendingBuf = rhs;
            pendingDepth = depth;
        } else if (curTarget && isSafeKey(key)) {
            curTarget[key] = parseLightweightValue(rhs, "=");
        }
    }
    return root;
}

const YAML_ANCHOR_ONLY_RE = /^&[A-Za-z0-9_.-]+$/;

/** Lightweight YAML parser supporting block maps, block lists, block scalars, anchors, inline arrays, and inline objects. */
export function parseLightweightYaml(content) {
    const root = Object.create(null);
    const stack = [{ indent: -1, container: root, pendingKey: null }];
    let blockScalarIndent = -1;

    const openChild = (parent, child, childIndent) => {
        if (isSafeKey(parent.pendingKey)) parent.container[parent.pendingKey] = child;
        parent.pendingKey = null;
        stack.push({ indent: childIndent, container: child, pendingKey: null });
        return child;
    };
    const stripAnchorPrefix = (rest) => rest.replace(/^&[A-Za-z0-9_.-]+\s*/, "").trim();

    for (const rawLine of content.split(/\r?\n/)) {
        const rawTrim = rawLine.trim();
        const rawIndent = rawLine.length - rawLine.trimStart().length;
        if (blockScalarIndent >= 0) {
            if (!rawTrim || rawIndent > blockScalarIndent) continue;
            blockScalarIndent = -1;
        }
        const cleaned = stripUnquotedComment(rawLine, true);
        const trimmed = cleaned.trim();
        if (!trimmed || trimmed === "---" || trimmed === "...") continue;
        const indent = cleaned.length - cleaned.trimStart().length;
        while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();

        let top = stack[stack.length - 1];
        if (trimmed.startsWith("- ") || trimmed === "-") {
            const list = Array.isArray(top.container)
                ? top.container
                : top.pendingKey
                  ? openChild(top, [], indent - 1)
                  : null;
            if (!list) continue;
            const itemText = trimmed === "-" ? "" : stripAnchorPrefix(trimmed.slice(2).trim());
            const kv = /^([A-Za-z0-9_./@-]+|"[^"]+"|'[^']+')\s*:\s*(.*)$/.exec(itemText);
            if (!kv) {
                if (YAML_BLOCK_SCALAR_RE.test(itemText)) {
                    blockScalarIndent = indent;
                    continue;
                }
                if (itemText) list.push(parseLightweightValue(itemText, ":"));
                continue;
            }
            const k = unquoteScalar(kv[1]);
            const rawRest = kv[2].trim();
            const isBlockScalar = YAML_BLOCK_SCALAR_RE.test(rawRest);
            const rest = YAML_ANCHOR_ONLY_RE.test(rawRest) ? "" : stripAnchorPrefix(rawRest);
            const obj = Object.create(null);
            list.push(obj);
            if (isBlockScalar) blockScalarIndent = indent;
            else if (rest && !YAML_BLOCK_SCALAR_RE.test(rest) && isSafeKey(k))
                obj[k] = parseLightweightValue(rest, ":");
            stack.push({ indent, container: obj, pendingKey: !rest && !isBlockScalar ? k : null });
            continue;
        }
        if (top.pendingKey && !Array.isArray(top.container)) {
            openChild(top, Object.create(null), indent - 1);
            top = stack[stack.length - 1];
        }
        if (Array.isArray(top.container)) continue;
        const kv = /^([A-Za-z0-9_./@-][A-Za-z0-9_./@{} -]*|"[^"]+"|'[^']+')\s*:\s*(.*)$/.exec(trimmed);
        if (!kv) continue;
        const key = unquoteScalar(kv[1].trim());
        const rawRest = kv[2].trim();
        if (YAML_BLOCK_SCALAR_RE.test(rawRest)) {
            blockScalarIndent = indent;
            top.pendingKey = null;
            continue;
        }
        const rest = YAML_ANCHOR_ONLY_RE.test(rawRest) ? "" : stripAnchorPrefix(rawRest);
        if (!rest) top.pendingKey = key;
        else if (YAML_BLOCK_SCALAR_RE.test(rest)) {
            blockScalarIndent = indent;
            top.pendingKey = null;
        } else {
            if (isSafeKey(key)) top.container[key] = parseLightweightValue(rest, ":");
            top.pendingKey = null;
        }
    }
    return root;
}

// ---------------------------------------------------------------------------
// Unified manifest object walkers (verified-target + strict known-key)
// ---------------------------------------------------------------------------

function resolveVerifiedManifestCandidate(state, manifestRel, baseDir, rawValue, opts = {}) {
    if (typeof rawValue !== "string") return null;
    let trimmed = rawValue.trim();
    if (!trimmed || trimmed.length > 260) return null;
    if (opts.configDirSubstitute && trimmed.includes("${configDir}"))
        trimmed = trimmed.replace(/\$\{configDir\}/g, ".");
    if (/\s/.test(trimmed) || SEMVER_OR_RANGE_RE.test(trimmed) || HEX_HASH_RE.test(trimmed)) return null;
    const hadLocalPrefix = LOCAL_SPEC_PREFIX_RE.test(trimmed);
    const { stripped, hadPluginVar } = stripPluginRootVar(
        hadLocalPrefix ? trimmed.replace(LOCAL_SPEC_PREFIX_RE, "") : trimmed,
        state.adapters,
    );
    if (!stripped || stripped === "." || stripped === ".." || hasExternalSchemeOrPlaceholder(stripped)) return null;
    if (isAbsolute(stripped) && !hadPluginVar && !opts.allowSiteRoot) return null;
    const clean = stripped.replace(/^\.\//, "").replace(/\/+$/, "");
    if (!clean || clean === ".") return null;
    const slashIdx = clean.indexOf("/");
    if (slashIdx > 0 && MIME_PREFIXES.has(clean.slice(0, slashIdx).toLowerCase())) return null;
    if (
        !hadLocalPrefix &&
        !hadPluginVar &&
        !stripped.startsWith("./") &&
        !stripped.startsWith("../") &&
        !clean.includes("/") &&
        !KNOWN_FILE_EXT_RE.test(clean)
    )
        return null;

    const cands = new Set();
    const add = (c) => {
        if (c && c !== manifestRel) cands.add(c);
    };
    add(normalizeRepoRelPath(baseDir, stripped, hadPluginVar && !baseDir));
    if (opts.manifestDir && opts.manifestDir !== baseDir) add(normalizeRepoRelPath(opts.manifestDir, stripped, false));
    if (baseDir) add(normalizeRepoRelPath("", clean, true));
    if (opts.site?.rootDir) add(normalizeRepoRelPath(opts.site.rootDir, clean.replace(/^\/+/, ""), false));
    for (const cand of cands) {
        const hit = resolveFileOrDirWithCommonExts(state, cand, Boolean(opts.tryExts));
        if (hit && hit.target !== manifestRel) return hit;
    }
    return null;
}

/** Bounded generic repo-path-verified walker over parsed JSON/JSONC, YAML, or TOML objects. */
function walkManifestPaths(state, relPath, baseDir, lines, rootObj, opts = {}) {
    if (!rootObj || typeof rootObj !== "object") return;
    const manifestDir = dirnameRel(relPath);
    const lineCache = new Map();
    const quotedLineMap = new Map();
    for (let i = 0; i < lines.length; i++) {
        for (const m of lines[i].matchAll(/"([^"\n]{1,180})"|'([^'\n]{1,180})'/g)) {
            const val = m[1] ?? m[2];
            if (val && !quotedLineMap.has(val)) quotedLineMap.set(val, i + 1);
        }
    }
    const getLine = (needle) => {
        if (!needle) return 1;
        let hit = lineCache.get(needle);
        if (hit !== undefined) return hit;
        hit = quotedLineMap.get(needle) ?? findValueLine(lines, needle);
        lineCache.set(needle, hit);
        return hit;
    };
    let visited = 0;

    const expandGlob = (globSpec) => {
        const clean = globSpec.replace(/^\.\//, "").replace(/\/+$/, "");
        const rx = globToRegExp(baseDir ? `${baseDir}/${clean}` : clean);
        const hits = [];
        for (const [set, kind] of [
            [state.repoDirSet, "dir"],
            [state.repoFileSet, "file"],
        ]) {
            if (!set || (kind === "file" && hits.length > 0)) continue;
            for (const item of set) {
                if (hits.length >= 64) break;
                if (rx.test(item)) hits.push({ target: item, kind });
            }
        }
        return hits;
    };

    const walk = (node, depth, parentKey, inDepMap, inCmdMap) => {
        if (node === null || node === undefined || depth > 12 || visited >= 4000) return;
        visited++;
        if (typeof node === "string") {
            const lk = (parentKey || "").toLowerCase();
            if (WALK_SKIP_KEYS.has(lk)) return;
            const trimmed = node.trim();
            if (!trimmed || (inDepMap && !LOCAL_SPEC_PREFIX_RE.test(trimmed))) return;
            if ((inCmdMap || GENERIC_CMD_KEYS.has(lk)) && /\s/.test(trimmed)) {
                const lineNum = getLine(trimmed);
                for (const item of extractLocalPathsFromShellLine(trimmed, state, baseDir)) {
                    const hit = item.raw
                        ? resolveVerifiedManifestCandidate(state, relPath, baseDir, item.raw, {
                              ...opts,
                              manifestDir,
                              tryExts: true,
                          })
                        : null;
                    if (hit)
                        recordLink(
                            state,
                            relPath,
                            hit.target,
                            "manifest_link",
                            "extracted",
                            lineNum,
                            item.raw,
                            "manifest_walk",
                        );
                }
                return;
            }
            if (WALK_GLOB_KEYS.has(lk) && /[*?]/.test(trimmed) && !trimmed.startsWith("!")) {
                const lineNum = getLine(trimmed);
                for (const h of expandGlob(trimmed)) {
                    const cand =
                        h.kind === "dir" && lk === "workspaces"
                            ? (resolveDiskOrCodeTarget(state, `${h.target}/package.json`) ?? h)
                            : h;
                    if (cand.target !== relPath)
                        recordLink(
                            state,
                            relPath,
                            cand.target,
                            "manifest_link",
                            "extracted",
                            lineNum,
                            trimmed,
                            "manifest_glob",
                        );
                }
                return;
            }
            const unglob =
                (lk === "paths" || parentKey?.includes("*")) && trimmed.includes("*")
                    ? trimmed.split("*")[0].replace(/\/+$/, "")
                    : trimmed;
            const hit = resolveVerifiedManifestCandidate(state, relPath, baseDir, unglob, {
                ...opts,
                manifestDir,
                tryExts: Boolean(opts.tryExts || WALK_TRY_EXT_KEYS.has(lk)),
            });
            if (hit) {
                const rel =
                    STATIC_ASSET_EXT_RE.test(hit.target) && GENERIC_ASSET_KEYS.has(lk) ? "asset_link" : "manifest_link";
                recordLink(state, relPath, hit.target, rel, "extracted", getLine(trimmed), trimmed, "manifest_walk");
            }
            return;
        }
        if (Array.isArray(node)) {
            for (let i = 0; i < node.length && visited < 4000; i++)
                walk(node[i], depth + 1, parentKey, inDepMap, inCmdMap);
            return;
        }
        if (typeof node !== "object") return;
        const parentLower = parentKey?.toLowerCase();
        for (const [k, v] of Object.entries(node)) {
            if (visited >= 4000) break;
            const lk = k.toLowerCase();
            if (WALK_SKIP_KEYS.has(lk)) continue;
            if (
                (parentLower === "browser" || parentLower === "exports") &&
                (k.startsWith("./") || k.startsWith("../"))
            ) {
                const keyHit = resolveVerifiedManifestCandidate(state, relPath, baseDir, k, {
                    ...opts,
                    manifestDir,
                    tryExts: true,
                });
                if (keyHit)
                    recordLink(
                        state,
                        relPath,
                        keyHit.target,
                        "manifest_link",
                        "extracted",
                        getLine(k),
                        k,
                        "manifest_walk",
                    );
            }
            walk(v, depth + 1, k, inDepMap || WALK_DEP_MAP_KEYS.has(lk), inCmdMap || WALK_COMMAND_MAP_KEYS.has(lk));
        }
    };
    walk(rootObj, 0, "", false, false);
}

function emitManifestCommand(state, relPath, baseDir, lines, rawCmd, optional = false) {
    if (typeof rawCmd !== "string") return;
    const cmd = rawCmd.trim();
    const line = findValueLine(lines, cmd);
    if (/\s/.test(cmd)) {
        emitShellCommandPaths(state, relPath, baseDir, cmd, line, {
            refKind: "manifest_path",
            forceOptional: optional,
        });
        return;
    }
    const { stripped, hadPluginVar } = stripPluginRootVar(cmd, state.adapters);
    if (
        !hasExternalSchemeOrPlaceholder(stripped) &&
        (hadPluginVar || stripped.startsWith("./") || stripped.startsWith("../"))
    )
        emitResolvedManifestPath(state, relPath, baseDir, cmd, "manifest_path", line, { optional });
}

function emitManifestStrField(mCtx, lk, val, sectionKey) {
    const { state, relPath, baseDir, lines, site, isToml, isYaml } = mCtx;
    const trimmed = val.trim();
    if (!trimmed || (isToml && /[*?]/.test(trimmed))) return;
    if (!isToml && !isYaml) {
        const { stripped, hadPluginVar } = stripPluginRootVar(trimmed, state.adapters);
        const looksLocal =
            hadPluginVar ||
            stripped.startsWith("./") ||
            stripped.startsWith("../") ||
            stripped.startsWith("/") ||
            stripped.includes("/") ||
            KNOWN_FILE_EXT_RE.test(stripped);
        if (
            !looksLocal ||
            hasExternalSchemeOrPlaceholder(stripped) ||
            (isAbsolute(stripped) && !hadPluginVar && !(site && stripped.startsWith("/")))
        )
            return;
    } else if (isYaml && hasExternalSchemeOrPlaceholder(trimmed)) {
        return;
    }
    const rawTarget = isToml || isYaml ? trimmed : val;
    resolveSiteConfigTarget(state, relPath, baseDir, rawTarget, "manifest_path", findValueLine(lines, rawTarget), {
        site,
        isAsset: (isToml && lk === "src" && sectionKey.includes("logo")) || GENERIC_ASSET_KEYS.has(lk),
        optional: isToml
            ? (lk === "link" && /^\/api\b/i.test(trimmed)) || sectionKey === "workspace"
            : isYaml && lk === "logo" && !extname(trimmed),
        tryExts: isYaml
            ? lk === "logo" || lk === "favicon"
            : !isToml && (lk === "main" || lk === "entrypoint" || lk === "entrypoints"),
    });
}

function handleManifestStr(mCtx, lk, str, sec, nav) {
    if (mCtx.isYaml && nav && /\.(?:md|mdx)$/i.test(str.trim()))
        resolveSiteConfigTarget(
            mCtx.state,
            mCtx.relPath,
            mCtx.baseDir,
            str.trim(),
            "manifest_path",
            findValueLine(mCtx.lines, str.trim()),
            { site: mCtx.site },
        );
    else if (GENERIC_PATH_KEYS.has(lk)) emitManifestStrField(mCtx, lk, str, sec);
}

function emitJsonManifestCommandAndArgs(mCtx, node) {
    const { state, relPath, baseDir, lines } = mCtx;
    emitManifestCommand(state, relPath, baseDir, lines, node.command ?? node.cmd ?? node.run, false);
    if (!Array.isArray(node.args)) return;
    for (const arg of node.args) {
        const t = typeof arg === "string" ? arg.trim() : "";
        if (!t || t.startsWith("-")) continue;
        const { stripped, hadPluginVar } = stripPluginRootVar(t, state.adapters);
        if (hasExternalSchemeOrPlaceholder(stripped) || (isAbsolute(stripped) && !hadPluginVar)) continue;
        if (
            hadPluginVar ||
            stripped.startsWith("./") ||
            stripped.startsWith("../") ||
            (stripped.includes("/") &&
                KNOWN_FILE_EXT_RE.test(stripped) &&
                state.topLevelDirs.has(stripped.slice(0, stripped.indexOf("/"))))
        ) {
            emitResolvedManifestPath(state, relPath, baseDir, t, "manifest_path", findValueLine(lines, t));
        }
    }
}

function handleTomlYamlManifestEntry(mCtx, k, lk, v) {
    const { state, relPath, baseDir, lines, isToml, isYaml } = mCtx;
    if (
        isToml &&
        mCtx.state.adapters?.roblox &&
        (lk === "includereadme" || lk === "changelog") &&
        String(v) === "true"
    ) {
        emitResolvedManifestPath(
            state,
            relPath,
            baseDir,
            lk === "includereadme" ? "README.md" : "CHANGELOG.md",
            "manifest_path",
            findValueLine(lines, k),
            { optional: true },
        );
        return true;
    }
    if (isToml && mCtx.state.adapters?.roblox && lk === "classes" && Array.isArray(v)) {
        for (const name of v) {
            const hit = typeof name === "string" ? resolveUniqueSymbol(state, name) : null;
            if (hit)
                recordLink(
                    state,
                    relPath,
                    hit.id,
                    "manifest_link",
                    "inferred",
                    findValueLine(lines, name),
                    name,
                    "manifest_symbol",
                );
        }
        return true;
    }
    if ((GENERIC_CMD_KEYS.has(lk) || (isYaml && lk === "entry")) && typeof v === "string") {
        emitManifestCommand(state, relPath, baseDir, lines, v, true);
        return true;
    }
    return false;
}

function handleJsonManifestEntry(mCtx, k, lk, v) {
    if (k === "command" || k === "cmd" || k === "run" || k === "args") return true;
    if (lk === "aliases" && v && typeof v === "object" && !Array.isArray(v) && mCtx.state.adapters?.roblox) {
        for (const av of Object.values(v))
            if (typeof av === "string")
                emitResolvedManifestPath(
                    mCtx.state,
                    mCtx.relPath,
                    mCtx.baseDir,
                    av,
                    "luaurc_alias",
                    findValueLine(mCtx.lines, av),
                    { optional: false },
                );
        return true;
    }
    return false;
}

function walkManifestNode(mCtx, node, sectionKey, inNav, depth = 0, visited = new WeakSet()) {
    if (!node || typeof node !== "object" || depth > 16 || visited.has(node)) return;
    visited.add(node);
    if (Array.isArray(node)) {
        for (const x of node) walkManifestNode(mCtx, x, sectionKey, inNav, depth + 1, visited);
        return;
    }
    const isStructured = mCtx.isToml || mCtx.isYaml;
    if (!isStructured) emitJsonManifestCommandAndArgs(mCtx, node);

    for (const [k, v] of Object.entries(node)) {
        const lk = k.toLowerCase();
        const handled = isStructured
            ? handleTomlYamlManifestEntry(mCtx, k, lk, v)
            : handleJsonManifestEntry(mCtx, k, lk, v);
        if (handled) continue;
        if (typeof v === "string") {
            handleManifestStr(mCtx, lk, v, sectionKey, inNav);
            continue;
        }
        const nextNav = inNav || (mCtx.isYaml && lk === "nav");
        if (Array.isArray(v)) {
            for (const item of v) {
                if (typeof item === "string") handleManifestStr(mCtx, lk, item, sectionKey, nextNav);
                else if (item && typeof item === "object")
                    walkManifestNode(mCtx, item, lk, nextNav, depth + 1, visited);
            }
        } else if (v && typeof v === "object") {
            walkManifestNode(mCtx, v, lk, nextNav, depth + 1, visited);
        }
    }
}

function walkStrictManifest(state, relPath, baseDir, lines, rootObj, opts = {}) {
    const { site = null, format = "json" } = opts;
    const mCtx = { state, relPath, baseDir, lines, site, isToml: format === "toml", isYaml: format === "yaml" };
    walkManifestNode(mCtx, rootObj, "", false);
}

// ---------------------------------------------------------------------------
// Focused semantic manifest extractors
// ---------------------------------------------------------------------------

function emitNestedManifestMember(state, relPath, baseDir, rawMember, nestedFile, refKind, lineNum, opts = undefined) {
    const nestedCand = normalizeRepoRelPath(baseDir, `${rawMember}/${nestedFile}`, false);
    if (nestedCand && resolveDiskOrCodeTarget(state, nestedCand)) {
        recordLink(state, relPath, nestedCand, "manifest_link", "extracted", lineNum, rawMember, refKind);
        return;
    }
    emitResolvedManifestPath(state, relPath, baseDir, rawMember, refKind, lineNum, opts);
}

function collectLeaves(val, out, depth = 0, visited = new WeakSet()) {
    if (depth > 16) return;
    if (typeof val === "string") {
        if (!val.includes("*")) out.push(val);
        return;
    }
    if (!val || typeof val !== "object" || visited.has(val)) return;
    visited.add(val);
    if (Array.isArray(val)) {
        for (const x of val) collectLeaves(x, out, depth + 1, visited);
    } else {
        for (const v of Object.values(val)) collectLeaves(v, out, depth + 1, visited);
    }
}

function extractPackageJsonLinks(state, relPath, content, lines) {
    const parsed = parseJsoncObj(content);
    if (!parsed) return;
    const baseDir = dirnameRel(relPath);
    const emit = (p, refKind, opts) =>
        emitResolvedManifestPath(state, relPath, baseDir, p, refKind, findValueLine(lines, p), opts);
    for (const field of ["main", "module", "types", "typings"])
        if (typeof parsed[field] === "string") emit(parsed[field], "pkg_main", { tryExts: true });
    const registerBin = (binName, p) => {
        if (typeof p !== "string") return;
        const hit = emit(p, "pkg_bin");
        const cleanName = typeof binName === "string" ? binName.replace(/^@[^/]+\//, "").trim() : "";
        if (hit && cleanName.length >= 4) {
            if (!state.cliBinTargets) state.cliBinTargets = new Map();
            state.cliBinTargets.set(cleanName, { target: hit.target, file: hit.target, manifestRel: relPath });
        }
    };
    if (typeof parsed.bin === "string") registerBin(typeof parsed.name === "string" ? parsed.name : "", parsed.bin);
    else if (parsed.bin && typeof parsed.bin === "object") {
        for (const [binName, p] of Object.entries(parsed.bin)) registerBin(binName, p);
    }
    for (const [field, refKind, opts] of [
        ["exports", "pkg_exports", undefined],
        ["imports", "pkg_imports", { tryExts: true }],
    ]) {
        if (!parsed[field]) continue;
        const leaves = [];
        collectLeaves(parsed[field], leaves);
        for (const leaf of leaves) if (leaf.startsWith("./") || leaf.startsWith("../")) emit(leaf, refKind, opts);
    }
    for (const entry of Array.isArray(parsed.files) ? parsed.files : [])
        if (typeof entry === "string" && !entry.startsWith("!") && !/[*?[\]{}]/.test(entry)) emit(entry, "pkg_files");
    for (const [name, cmd] of Object.entries(
        parsed.scripts && typeof parsed.scripts === "object" ? parsed.scripts : {},
    ))
        if (typeof cmd === "string")
            emitShellCommandPaths(state, relPath, baseDir, cmd, findValueLine(lines, `"${name}"`), {
                refKind: "pkg_script",
                followPkgScripts: false,
            });
    const rest = { ...parsed };
    delete rest.scripts;
    walkManifestPaths(state, relPath, baseDir, lines, rest, { tryExts: true });
}

function extractRojoProjectLinks(state, relPath, content, lines) {
    const parsed = parseJsoncObj(content);
    if (!parsed) return;
    const baseDir = dirnameRel(relPath);
    const walk = (node, depth = 0, visited = new WeakSet()) => {
        if (!node || typeof node !== "object" || depth > 16 || visited.has(node)) return;
        visited.add(node);
        if (Array.isArray(node)) {
            for (const x of node) walk(x, depth + 1, visited);
            return;
        }
        for (const [k, v] of Object.entries(node)) {
            if (k === "$path") {
                if (typeof v === "string")
                    emitResolvedManifestPath(state, relPath, baseDir, v, "rojo_path", findValueLine(lines, v));
                else if (typeof v?.optional === "string")
                    emitResolvedManifestPath(
                        state,
                        relPath,
                        baseDir,
                        v.optional,
                        "rojo_path",
                        findValueLine(lines, v.optional),
                        { optional: true },
                    );
            } else if (v && typeof v === "object") walk(v, depth + 1, visited);
        }
    };
    walk(parsed);
}

function extractTsConfigLinks(state, relPath, content, lines) {
    const parsed = parseJsoncObj(content);
    if (!parsed) return;
    const baseDir = dirnameRel(relPath);
    const exts =
        typeof parsed.extends === "string" ? [parsed.extends] : Array.isArray(parsed.extends) ? parsed.extends : [];
    for (const rawExt of exts) {
        if (typeof rawExt !== "string") continue;
        const ext = rawExt.replace(/\$\{configDir\}/g, ".");
        if (!ext.startsWith("./") && !ext.startsWith("../")) continue;
        const norm = normalizeRepoRelPath(baseDir, ext);
        if (!norm) continue;
        const hit =
            resolveDiskOrCodeTarget(state, norm) ??
            resolveDiskOrCodeTarget(state, `${norm}.json`) ??
            resolveDiskOrCodeTarget(state, `${norm}/tsconfig.json`);
        recordLink(
            state,
            relPath,
            hit ? hit.target : norm,
            "manifest_link",
            "extracted",
            findValueLine(lines, rawExt),
            rawExt,
            "tsconfig_extends",
            hit ? null : "missing_target",
        );
    }
    for (const ref of Array.isArray(parsed.references) ? parsed.references : []) {
        if (typeof ref?.path === "string")
            emitResolvedManifestPath(
                state,
                relPath,
                baseDir,
                ref.path.replace(/\$\{configDir\}/g, "."),
                "tsconfig_ref",
                findValueLine(lines, ref.path),
            );
    }
    walkManifestPaths(state, relPath, baseDir, lines, parsed, { configDirSubstitute: true, tryExts: true });
}

function extractPyprojectLinks(state, relPath, content, lines) {
    const baseDir = dirnameRel(relPath);
    const doc = parseLightweightToml(content);
    for (const readme of [doc?.project?.readme, doc?.tool?.poetry?.readme]) {
        if (typeof readme === "string")
            emitResolvedManifestPath(state, relPath, baseDir, readme, "manifest_path", findValueLine(lines, readme));
    }
    for (const sec of [doc?.project?.scripts, doc?.project?.["gui-scripts"], doc?.tool?.poetry?.scripts]) {
        if (!sec || typeof sec !== "object") continue;
        for (const [binName, val] of Object.entries(sec)) {
            const m = typeof val === "string" ? /^([A-Za-z_][\w.]*):([A-Za-z_][\w.]*)$/.exec(val.trim()) : null;
            if (!m) continue;
            const modPath = m[1].replace(/\./g, "/");
            const cands = [`${modPath}.py`, `src/${modPath}.py`, `${modPath}/__init__.py`, `src/${modPath}/__init__.py`]
                .map((p) => normalizeRepoRelPath(baseDir, p))
                .filter(Boolean);
            const resolved =
                cands.map((c) => resolveDiskOrCodeTarget(state, c)).find((h) => h && h.kind !== "dir")?.target ?? null;
            const lineNum = findValueLine(lines, val);
            if (resolved) {
                const syms = state.symbolsByFile.get(resolved)?.get(m[2]);
                const targetId = syms?.length ? syms[0].id : resolved;
                recordLink(state, relPath, targetId, "manifest_link", "extracted", lineNum, val, "pyproject_script");
                if (binName && binName.length >= 3) {
                    if (!state.cliBinTargets) state.cliBinTargets = new Map();
                    state.cliBinTargets.set(binName, { target: targetId, file: resolved, manifestRel: relPath });
                }
            } else if (cands[0]) {
                recordLink(
                    state,
                    relPath,
                    cands[0],
                    "manifest_link",
                    "extracted",
                    lineNum,
                    val,
                    "pyproject_script",
                    "missing_target",
                );
            }
        }
    }
    walkManifestPaths(state, relPath, baseDir, lines, doc, {});
}

function extractCargoTomlLinks(state, relPath, content, lines) {
    const baseDir = dirnameRel(relPath);
    const doc = parseLightweightToml(content);
    for (const m of Array.isArray(doc?.workspace?.members) ? doc.workspace.members : []) {
        if (typeof m === "string" && !/[*?[\]{}]/.test(m))
            emitNestedManifestMember(
                state,
                relPath,
                baseDir,
                m,
                "Cargo.toml",
                "cargo_workspace_member",
                findValueLine(lines, m),
            );
    }
    for (const val of [doc?.package?.build, doc?.package?.readme]) {
        if (typeof val === "string")
            emitResolvedManifestPath(state, relPath, baseDir, val, "cargo_path", findValueLine(lines, val));
    }
    for (const sec of ["lib", "bin", "example", "test", "bench"]) {
        const items = Array.isArray(doc?.[sec]) ? doc[sec] : doc?.[sec] ? [doc[sec]] : [];
        for (const item of items) {
            if (typeof item?.path === "string")
                emitResolvedManifestPath(
                    state,
                    relPath,
                    baseDir,
                    item.path,
                    "cargo_path",
                    findValueLine(lines, item.path),
                );
        }
    }
    walkManifestPaths(state, relPath, baseDir, lines, doc, {});
}

function extractGoModOrWorkLinks(state, relPath, lines, isWork = false) {
    const baseDir = dirnameRel(relPath);
    let block = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].replace(/\/\/.*$/, "").trim();
        if (!line) continue;
        if (/^replace\s*\(/.test(line)) {
            block = "replace";
            continue;
        }
        if (isWork && /^use\s*\(/.test(line)) {
            block = "use";
            continue;
        }
        if (block && line === ")") {
            block = null;
            continue;
        }
        if (isWork && (block === "use" || /^use\s+/.test(line))) {
            const raw = stripQuotes(block === "use" ? line : line.replace(/^use\s+/, "")).trim();
            if (raw && raw !== "." && !hasExternalSchemeOrPlaceholder(raw))
                emitNestedManifestMember(state, relPath, baseDir, raw, "go.mod", "gowork_use", i + 1);
            continue;
        }
        const m =
            block === "replace"
                ? /=>\s+(\.\.?\/[^\s]+)$/.exec(line)
                : /^replace\s+\S+(?:\s+\S+)?\s+=>\s+(\.\.?\/[^\s]+)$/.exec(line);
        if (m) emitResolvedManifestPath(state, relPath, baseDir, m[1], "gomod_replace", i + 1);
    }
}

const CMAKE_KEYWORDS = new Set([
    "PUBLIC",
    "PRIVATE",
    "INTERFACE",
    "STATIC",
    "SHARED",
    "MODULE",
    "OBJECT",
    "IMPORTED",
    "ALIAS",
    "EXCLUDE_FROM_ALL",
    "WIN32",
    "MACOSX_BUNDLE",
    "SYSTEM",
    "BEFORE",
    "AFTER",
    "OPTIONAL",
    "RESULT_VARIABLE",
    "NO_POLICY_SCOPE",
]);
const CMAKE_SKIP_FIRST = new Set(["add_executable", "add_library", "target_include_directories"]);

function extractCMakeLinks(state, relPath, content) {
    const baseDir = dirnameRel(relPath);
    const cmdRe =
        /\b(add_subdirectory|include_directories|target_include_directories|add_executable|add_library|include)\s*\(([^)]*)\)/gi;
    for (const m of content.matchAll(cmdRe)) {
        const dir = m[1].toLowerCase();
        const lineNum = content.slice(0, m.index).split(/\r?\n/).length;
        const tokens = m[2].replace(/#.*$/gm, "").trim().split(/\s+/).map(stripQuotes).filter(Boolean);
        for (let i = CMAKE_SKIP_FIRST.has(dir) ? 1 : 0; i < tokens.length; i++) {
            if (CMAKE_KEYWORDS.has(tokens[i].toUpperCase())) continue;
            const tok = tokens[i].replace(/^\$\{(?:CMAKE_CURRENT|PROJECT)_SOURCE_DIR\}\/?/i, "");
            if (!tok || tok.includes("$") || tok.includes("<") || tok.startsWith("-")) continue;
            if (dir === "add_subdirectory") {
                emitNestedManifestMember(state, relPath, baseDir, tok, "CMakeLists.txt", "cmake_subdir", lineNum, {
                    optional: true,
                });
                continue;
            }
            const hit =
                resolveVerifiedManifestCandidate(state, relPath, baseDir, tok, { manifestDir: baseDir }) ??
                (dir === "include_directories" || dir === "target_include_directories"
                    ? resolveDiskOrCodeTarget(state, normalizeRepoRelPath(baseDir, tok, false))
                    : null);
            if (hit) recordLink(state, relPath, hit.target, "manifest_link", "extracted", lineNum, tok, `cmake_${dir}`);
        }
    }
}

function extractDockerComposeLinks(state, relPath, content, lines) {
    const baseDir = dirnameRel(relPath);
    const doc = parseLightweightYaml(content);
    for (const svc of Object.values(doc?.services ?? {})) {
        const build = svc?.build;
        if (typeof build === "string" && build !== "." && !hasExternalSchemeOrPlaceholder(build)) {
            emitResolvedManifestPath(state, relPath, baseDir, build, "docker_path", findValueLine(lines, build));
        } else if (build && typeof build === "object") {
            let ctx = baseDir;
            if (
                typeof build.context === "string" &&
                build.context !== "." &&
                !hasExternalSchemeOrPlaceholder(build.context)
            ) {
                emitResolvedManifestPath(
                    state,
                    relPath,
                    baseDir,
                    build.context,
                    "docker_path",
                    findValueLine(lines, build.context),
                );
                ctx = normalizeRepoRelPath(baseDir, build.context) ?? baseDir;
            }
            if (typeof build.dockerfile === "string" && !hasExternalSchemeOrPlaceholder(build.dockerfile))
                emitResolvedManifestPath(
                    state,
                    relPath,
                    ctx,
                    build.dockerfile,
                    "docker_path",
                    findValueLine(lines, build.dockerfile),
                );
        }
    }
    walkManifestPaths(state, relPath, baseDir, lines, doc, {});
}

function emitDockerfileEnvContracts(state, relPath, rawArgs, lineNum) {
    const envOwners = state.codeContracts?.envOwners;
    if (!envOwners || envOwners.size === 0) return;
    const keys = [];
    if (rawArgs.includes("=")) {
        for (const m of rawArgs.matchAll(/(?:^|\s)([A-Z][A-Z0-9_]{3,})=/g)) keys.push(m[1]);
    } else {
        const first = /^([A-Z][A-Z0-9_]{3,})(?:\s|$)/.exec(rawArgs.trim());
        if (first) keys.push(first[1]);
    }
    for (const key of keys) {
        if (GENERIC_ENV_VARS.has(key) || !key.includes("_")) continue;
        for (const codeRel of resolvePreferredOwners(envOwners.get(key), 3)) {
            recordLink(state, relPath, codeRel, "manifest_link", "inferred", lineNum, key, "docker_env");
        }
    }
}

function extractDockerfileLinks(state, relPath, lines) {
    const baseDir = dirnameRel(relPath);
    for (let i = 0; i < lines.length; i++) {
        const startLine = i + 1;
        let line = lines[i].trim();
        if (!line || line.startsWith("#")) continue;
        while (line.endsWith("\\") && i + 1 < lines.length) {
            line = `${line.slice(0, -1).trimEnd()} ${lines[++i].trim()}`;
        }
        const copyM = /^(?:COPY|ADD)\s+(.+)$/i.exec(line);
        if (copyM) {
            const rhs = copyM[1].trim();
            if (/\s--from=|^--from=/.test(rhs)) continue;
            const jsonArrM = /^\[(.+)\]$/.exec(rhs.replace(/^(?:--\S+\s+)*/, ""));
            const args = jsonArrM
                ? extractQuotedStrings(jsonArrM[1])
                : rhs
                      .split(/\s+/)
                      .filter((t) => t && !t.startsWith("--"))
                      .map(stripQuotes);
            for (let k = 0; k < args.length - 1; k++) {
                const src = args[k];
                if (!src || src === "." || src === "./" || /[*?[\]{}]/.test(src) || hasExternalSchemeOrPlaceholder(src))
                    continue;
                emitResolvedManifestPath(state, relPath, baseDir, src, "docker_path", startLine, {
                    optional: isEphemeralOrGitignoredPath(state, normalizeRepoRelPath(baseDir, src, false)),
                });
            }
            continue;
        }
        const envM = /^(?:ENV|ARG)\s+(.+)$/i.exec(line);
        if (envM) {
            emitDockerfileEnvContracts(state, relPath, envM[1], startLine);
            continue;
        }
        const epM = /^(?:ENTRYPOINT|CMD)\s+\[(.+)\]/i.exec(line);
        if (epM) {
            for (const item of extractQuotedStrings(epM[1])) {
                if (!item.startsWith("./") && !item.startsWith("../") && !item.includes("/")) continue;
                const clean = item.replace(/^\/(?:app|workspace)\//, "");
                if (!clean.startsWith("/"))
                    emitResolvedManifestPath(state, relPath, baseDir, clean, "docker_path", startLine, {
                        optional: true,
                    });
            }
            continue;
        }
        const shellEpM = /^(?:ENTRYPOINT|CMD)\s+(?!\[)(.+)$/i.exec(line);
        if (shellEpM) {
            emitShellCommandPaths(state, relPath, baseDir, shellEpM[1], startLine, {
                relation: "manifest_link",
                refKind: "docker_cmd",
                forceOptional: true,
            });
        }
    }
}

function extractTaskfileLinks(state, relPath, content, lines) {
    const baseDir = dirnameRel(relPath);
    const doc = parseLightweightYaml(content);
    const tasks = doc?.tasks;
    if (!tasks || typeof tasks !== "object") return;
    const emitCmd = (raw) => {
        if (typeof raw !== "string") return;
        const cmd = raw.trim();
        if (!cmd || cmd.startsWith("#")) return;
        emitShellCommandPaths(state, relPath, baseDir, cmd, findValueLine(lines, cmd), {
            relation: "workflow_link",
            refKind: "taskfile_cmd",
            forceOptional: true,
        });
    };
    for (const task of Object.values(tasks)) {
        if (!task || typeof task !== "object") continue;
        if (typeof task.cmd === "string") emitCmd(task.cmd);
        if (Array.isArray(task.cmds)) {
            for (const c of task.cmds) {
                if (typeof c === "string") emitCmd(c);
                else if (typeof c?.cmd === "string") emitCmd(c.cmd);
            }
        }
    }
}

const EXACT_MANIFEST_EXTRACTORS = {
    "package.json": extractPackageJsonLinks,
    "pyproject.toml": extractPyprojectLinks,
    "cargo.toml": extractCargoTomlLinks,
    "go.mod": (s, r, _c, l) => extractGoModOrWorkLinks(s, r, l, false),
    "go.work": (s, r, _c, l) => extractGoModOrWorkLinks(s, r, l, true),
    "cmakelists.txt": (s, r, c) => extractCMakeLinks(s, r, c),
    "taskfile.yml": extractTaskfileLinks,
    "taskfile.yaml": extractTaskfileLinks,
    makefile: (s, r, _c, l) => {
        const baseDir = dirnameRel(r);
        const allowSpaces = basename(r).toLowerCase() === "justfile";
        const recipeRe = allowSpaces ? /^(?:\t|  +)/ : /^\t/;
        for (let i = 0; i < l.length; i++) {
            if (!recipeRe.test(l[i])) continue;
            const startLine = i + 1;
            let cmd = l[i]
                .trim()
                .replace(/^[@+-]+/, "")
                .trim();
            while (cmd.endsWith("\\") && i + 1 < l.length) {
                cmd = `${cmd.slice(0, -1).trimEnd()} ${l[++i].trim()}`;
            }
            if (cmd && !cmd.startsWith("#"))
                emitShellCommandPaths(s, r, baseDir, cmd, startLine, { refKind: "makefile_cmd", forceOptional: true });
        }
    },
    codeowners: (s, r, _c, l) => {
        for (let i = 0; i < l.length; i++) {
            const pat = l[i].replace(/#.*$/, "").trim().split(/\s+/)[0];
            if (!pat || pat === "*" || /[*?[\]{}]/.test(pat)) continue;
            const clean = pat.replace(/^\/+/, "").replace(/\/+$/, "");
            if (clean) emitResolvedManifestPath(s, r, "", clean, "codeowners", i + 1, { optional: true });
        }
    },
};
EXACT_MANIFEST_EXTRACTORS.gnumakefile = EXACT_MANIFEST_EXTRACTORS.makefile;
EXACT_MANIFEST_EXTRACTORS.justfile = EXACT_MANIFEST_EXTRACTORS.makefile;

/** Extract all `manifest_link` / `asset_link` edges from any supported manifest or config artifact. */
export function extractManifestLinks(state, relPath, content, opts = {}) {
    const base = basename(relPath);
    const lower = base.toLowerCase();
    if (LOCKFILE_BASENAMES.has(lower)) return;
    const lines = content.split(/\r?\n/);

    const exact = EXACT_MANIFEST_EXTRACTORS[lower];
    if (exact) {
        exact(state, relPath, content, lines);
        return;
    }
    for (const [pred, fn] of [
        [() => lower.endsWith(".project.json") && state.adapters?.roblox, extractRojoProjectLinks],
        [() => /^(?:ts|js)config(?:\.[^/]+)?\.json$/i.test(base) || lower === ".jsconfig", extractTsConfigLinks],
        [() => /^(?:docker-)?compose(?:\.[^/]+)?\.ya?ml$/i.test(base), extractDockerComposeLinks],
        [() => /^dockerfile(?:\.[^/]+)?$/i.test(base), (s, r, _c, l) => extractDockerfileLinks(s, r, l)],
    ]) {
        if (pred()) {
            fn(state, relPath, content, lines);
            return;
        }
    }

    const fmt =
        lower.endsWith(".json") || lower.endsWith(".jsonc") || lower.endsWith(".json5") || lower === ".luaurc"
            ? "json"
            : lower.endsWith(".toml")
              ? "toml"
              : lower.endsWith(".yml") || lower.endsWith(".yaml")
                ? "yaml"
                : null;
    const parsed =
        fmt === "json"
            ? parseJsoncObj(content)
            : fmt === "toml"
              ? parseLightweightToml(content)
              : fmt === "yaml"
                ? parseLightweightYaml(content)
                : null;
    if (!parsed) return;

    const baseDir = fmt === "json" ? resolveManifestBaseDir(relPath, state.adapters) : dirnameRel(relPath);
    const site = findDocsSiteForConfig(state.docsSites, relPath);
    if (opts.kind !== "config") walkStrictManifest(state, relPath, baseDir, lines, parsed, { site, format: fmt });
    walkManifestPaths(state, relPath, baseDir, lines, parsed, { site });
}
