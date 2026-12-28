/**
 * Generic documentation & web/style link extractor (`doc_link`, `asset_link`, `mount_link`).
 * Handles Markdown/MDX/`llms.txt`, reStructuredText, AsciiDoc, HTML, and CSS/Sass/Less.
 */
import { extname, posix } from "node:path";
import { isCompoundIdentifierName } from "../util/id.js";
import { isTestPath } from "../util/paths.js";
import { resolvePreferredOwners } from "./artifact-code-links.js";
import { parseLightweightYaml } from "./artifact-manifests.js";
import { GENERIC_ENV_VARS, SQL_KEYWORD_SKIP } from "./code-mentions.js";
import { normalizeRoutePath } from "./contract-facts.js";
import {
    dirnameRel,
    emitShellCommandPaths,
    findDocsSiteForPath,
    hasExternalSchemeOrPlaceholder,
    KNOWN_FILE_EXT_RE,
    MIME_PREFIXES,
    normalizeRepoRelPath,
    recordLink,
    resolveDiskOrCodeTarget,
    resolveUniqueSymbol,
    STATIC_ASSET_EXT_RE,
    tryResolveWithSuffixes,
    unwrapSelfRepoRawOrBlobUrl,
    validateLineRangeOnFile,
} from "./artifact-shared.js";

const COMMON_NON_SYMBOL_WORDS = new Set([
    "true",
    "false",
    "null",
    "undefined",
    "void",
    "never",
    "unknown",
    "boolean",
    "string",
    "number",
    "object",
    "array",
    "symbol",
    "bigint",
    "function",
    "class",
    "interface",
    "enum",
    "const",
    "return",
    "async",
    "await",
    "import",
    "export",
    "default",
    "module",
    "require",
    "error",
    "promise",
    "buffer",
    "stream",
    "event",
    "process",
    "console",
    "window",
    "document",
    "global",
    "json",
    "math",
    "date",
    "regexp",
    "proxy",
    "reflect",
    "uint8array",
    "int32array",
    "float32array",
    "float64array",
    "arraybuffer",
    "sharedarraybuffer",
    "weakmap",
    "weakset",
    "readme",
    "changelog",
    "license",
    "dockerfile",
    "makefile",
    "gitignore",
    "package",
    "stdout",
    "stderr",
    "stdin",
    "localhost",
    "utf8",
    "utf-8",
    "ascii",
    "base64",
    "sha256",
]);
const FRONTMATTER_ASSET_KEYS = new Set(["src", "image", "icon", "logo", "favicon", "ogimage", "cover", "banner"]);
const FRONTMATTER_LINK_KEYS = new Set([...FRONTMATTER_ASSET_KEYS, "link", "href", "file"]);
const HTML_ASSET_TAGS = new Set(["img", "source", "video", "audio"]);
const DOC_CLEAN_URL_SUFFIXES = [".md", ".mdx", "/index.md", "/index.mdx", "/README.md", "/readme.md"];
const IGNORED_DATA_ATTR_PREFIXES = ["testid", "test", "cy", "qa", "bs-", "aria-", "slot", "radix-", "headlessui-"];
const HTML_RAW_TAG_CLOSE_RE = { script: /<\/script(?:\s[^>]*)?>/i, style: /<\/style(?:\s[^>]*)?>/i };
const HTML_START_TAG_RE = /^<([A-Za-z][A-Za-z0-9:-]*)(?=[\s/>]|$)/;
const SHELL_FENCE_LANGS = new Set(["bash", "sh", "zsh", "shell", "console"]);
const CODE_FENCE_LANGS = new Set([
    "js",
    "javascript",
    "mjs",
    "cjs",
    "ts",
    "typescript",
    "tsx",
    "jsx",
    "py",
    "python",
    "go",
    "golang",
    "rs",
    "rust",
    "luau",
    "lua",
]);
const CONFIG_FENCE_LANGS = new Set(["json", "jsonc", "yaml", "yml", "toml", "env", "dotenv", "ini"]);
const FENCE_CODE_SUFFIXES = [
    ".js",
    ".ts",
    ".tsx",
    ".jsx",
    ".mjs",
    ".cjs",
    ".py",
    ".luau",
    ".lua",
    "/index.js",
    "/index.ts",
    "/init.luau",
    "/init.lua",
    "/__init__.py",
];
const FENCE_IMPORT_RE =
    /(?:(?:import|export)\s+(?:type\s+)?(?:[^"'\n]*?\s+from\s+)?|\brequire\s*\(\s*|\bimport\s*\(\s*)["'](\.\.?\/[^"'\n]+)["']/g;
const FENCE_PY_IMPORT_RE = /^\s*(?:from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\b|import\s+([A-Za-z_][A-Za-z0-9_.]*))/;
const FENCE_SYMBOL_CALL_RE = /\b(?:new\s+)?([A-Za-z_$][A-Za-z0-9_$]{4,60})\s*\(/g;
const FENCE_NAMED_IMPORT_RE = /\bimport\s*\{([^}\n]+)\}\s*from\b/g;
const ENV_IDENT_RE = /(?<![A-Za-z0-9_])([A-Z][A-Z0-9_]{4,})(?![A-Za-z0-9_])/g;
const CLI_FLAG_TOKEN_RE = /(?<![A-Za-z0-9_-])(--[a-z][a-z0-9-]{2,40})(?![A-Za-z0-9_-])/g;
const ROUTE_TOKEN_RE = /(?:^|[\s"'`(\[:])(\/[a-zA-Z0-9._:{}-]+(?:\/[a-zA-Z0-9._:{}-]+)+)/g;
const MAX_FENCE_SYMBOLS = 12;

function parseMarkdownLinkTarget(raw) {
    const t = raw.trim();
    if (!t) return null;
    if (t.startsWith("<")) {
        const end = t.indexOf(">");
        return end > 1 ? t.slice(1, end).trim() : null;
    }
    const ws = t.search(/\s/);
    return (ws > 0 ? t.slice(0, ws) : t).trim();
}

function tryResolveGeneratedApiSymbol(state, routePath, anchor) {
    const m = /^(?:api|reference|classes|modules)\/([A-Za-z_$][\w$.-]*)(?:\.(?:md|mdx|html))?$/i.exec(routePath);
    if (!m) return null;
    const rawSym = m[1];
    if (anchor && /^[A-Za-z_$][\w$]*$/.test(anchor)) {
        const qualified = state.uniqueOwnerMember.get(`${rawSym}.${anchor}`);
        if (qualified) return qualified.id;
    }
    const direct = resolveUniqueSymbol(state, rawSym);
    if (direct && direct.kind !== "variable" && direct.kind !== "constant") return direct.id;
    for (const codePath of state.codeFilePaths) {
        const stem = posix.basename(codePath, posix.extname(codePath));
        if (stem === rawSym || (stem === "init" && posix.basename(posix.dirname(codePath)) === rawSym)) return codePath;
    }
    return direct ? direct.id : null;
}

function resolveDocTargetWithSite(state, sourceDir, decodedPath, site, isAssetHint) {
    const isRootRel = decodedPath.startsWith("/");
    const stripped = decodedPath.replace(/^\/+/, "");
    const tryPublic = (dirs) => {
        for (const pub of dirs) {
            const norm = normalizeRepoRelPath(pub, stripped, false);
            if (!norm || state.gitignore?.isIgnored(norm, false)) continue;
            const hit = resolveDiskOrCodeTarget(state, norm);
            if (hit) return { hit, normalized: norm, ignoredRoute: false };
        }
        return null;
    };

    const tryDoc = (cand) => {
        const hit = cand ? tryResolveWithSuffixes(state, cand, DOC_CLEAN_URL_SUFFIXES, false) : null;
        return hit ? { hit, normalized: cand, ignoredRoute: false } : null;
    };

    if (isRootRel && site) {
        const siteNorm = normalizeRepoRelPath(site.rootDir, stripped, false);
        const inSite = site.rootDir ? `${site.rootDir}/${stripped}` : stripped;
        const ignored =
            state.gitignore &&
            (state.gitignore.isIgnored(inSite, false) ||
                state.gitignore.isIgnored(inSite, true) ||
                (!extname(inSite) &&
                    (state.gitignore.isIgnored(`${inSite}.md`, false) ||
                        state.gitignore.isIgnored(`${inSite}/index.md`, false))) ||
                (site.publicDirs || []).some((pub) => state.gitignore.isIgnored(`${pub}/${stripped}`, false)));
        if (ignored) return { hit: null, normalized: siteNorm, ignoredRoute: true, siteSubRoute: stripped };
        const repoFallback = normalizeRepoRelPath("", stripped, true);
        return (
            (isAssetHint ? tryPublic(site.publicDirs || []) : null) ??
            tryDoc(siteNorm) ??
            tryPublic(site.publicDirs || []) ??
            tryDoc(repoFallback) ?? {
                hit: null,
                normalized: siteNorm ?? repoFallback,
                ignoredRoute: false,
                siteSubRoute: stripped,
            }
        );
    }

    const normalized = normalizeRepoRelPath(sourceDir, decodedPath, isRootRel);
    if (!normalized) return { hit: null, normalized: null, ignoredRoute: false };
    if (state.gitignore?.isIgnored(normalized, false)) return { hit: null, normalized, ignoredRoute: true };
    const hit =
        resolveDiskOrCodeTarget(state, normalized) ??
        (extname(normalized) ? null : tryResolveWithSuffixes(state, normalized, DOC_CLEAN_URL_SUFFIXES, false));
    if (hit) return { hit, normalized, ignoredRoute: false };
    return (isRootRel && !site ? tryPublic(["public"]) : null) ?? { hit: null, normalized, ignoredRoute: false };
}

/** The path and the anchor of a link into the repository, or null for a link to somewhere else. */
function parseDocTarget(state, rawTarget) {
    let effective = rawTarget;
    const isUrl = /^https?:\/\//i.test(String(rawTarget || "").trim());
    if (isUrl) {
        const unwrapped = unwrapSelfRepoRawOrBlobUrl(rawTarget, state.selfRepoSlugs, state.repoFileSet);
        if (!unwrapped) return null;
        effective = `/${unwrapped}`;
    }
    const hasBrackets = /[[\]]/.test(effective);
    if (hasExternalSchemeOrPlaceholder(effective, { allowBrackets: hasBrackets })) return null;
    const hashIdx = effective.indexOf("#");
    let path = (hashIdx >= 0 ? effective.slice(0, hashIdx) : effective).split("?")[0].trim();
    if (!path) return null;
    try {
        path = decodeURIComponent(path);
    } catch {
        // A stray % is part of the name.
    }
    return { path, anchor: hashIdx >= 0 ? effective.slice(hashIdx + 1) : "", hasBrackets, isUrl };
}

/** What an anchor points to in a file: some lines or a symbol. With a reason if that is not there. */
function resolveAnchor(state, file, anchor) {
    const lines = /^L(\d+)(?:-L?(\d+))?$/i.exec(anchor);
    if (lines) {
        const { reason } = validateLineRangeOnFile(state, file, Number(lines[1]), Number(lines[2] ?? lines[1]));
        return { target: file, reason };
    }
    if (!state.codeFilePaths.has(file) || !/^[A-Za-z_$][\w$.]*$/.test(anchor)) return { target: file };
    const symbols = state.symbolsByFile.get(file);
    const found = symbols?.get(anchor) ?? symbols?.get(anchor.split(".").pop());
    if (found) return { target: found[0].id };
    return symbols ? { target: `${file}#${anchor}`, reason: "missing_symbol" } : { target: file };
}

function resolveDocLink(state, sourceRel, sourceDir, rawTarget, lineNum, resolvedOnLine, opts = {}) {
    const parsed = parseDocTarget(state, rawTarget);
    if (!parsed) return;
    const { path, anchor, hasBrackets, isUrl } = parsed;
    const isAssetHint = Boolean(opts.isAsset || STATIC_ASSET_EXT_RE.test(path));
    const { hit, normalized, ignoredRoute, siteSubRoute } = resolveDocTargetWithSite(
        state,
        sourceDir,
        path,
        isUrl ? null : (opts.site ?? null),
        isAssetHint,
    );
    if (!normalized || normalized === sourceRel || normalized.startsWith(state.outDirBasePrefix)) return;
    if (hasBrackets && !hit) return;

    const record = (target, relation, reason) =>
        recordLink(
            state,
            sourceRel,
            target,
            relation,
            "extracted",
            lineNum,
            rawTarget,
            opts.refKind ?? "md_link",
            reason,
        );
    if (hit) {
        const relation = isAssetHint && STATIC_ASSET_EXT_RE.test(hit.target) ? "asset_link" : "doc_link";
        if (hit.kind === "dir") return record(hit.target, relation);
        resolvedOnLine.add(hit.target);
        const { target, reason } = resolveAnchor(state, hit.target, anchor);
        if (reason === "line_out_of_range") record(target, "doc_link", reason);
        else if (reason && opts.softBroken) record(hit.target, relation);
        else record(target, relation, reason);
    } else if (ignoredRoute) {
        const apiSymId = siteSubRoute ? tryResolveGeneratedApiSymbol(state, siteSubRoute, anchor) : null;
        if (apiSymId)
            recordLink(state, sourceRel, apiSymId, "doc_link", "inferred", lineNum, rawTarget, "doc_api_route");
    } else if (!opts.softBroken) record(normalized, isAssetHint ? "asset_link" : "doc_link", "missing_target");
}

function resolveBacktickPathCandidate(state, sourceRel, sourceDir, token, lineNum, resolvedOnLine, softBroken) {
    const raw = token.trim().replace(/^[([{"']+|[)\]}"',;]+$/g, "");
    if (
        !raw ||
        raw.length > 220 ||
        raw.startsWith("-") ||
        raw.startsWith("@") ||
        /\s/.test(raw) ||
        hasExternalSchemeOrPlaceholder(raw)
    )
        return false;

    const lineM = /^(.+?):L?(\d+)(?:-L?(\d+))?$/i.exec(raw);
    const symM = !lineM ? /^(.+?\.[A-Za-z0-9]{1,8})[:#]([A-Za-z_$][\w$.]*)$/.exec(raw) : null;
    const filePart = lineM ? lineM[1] : symM ? symM[1] : raw;
    const lineStart = lineM ? Number(lineM[2]) : null;
    const lineEnd = lineM ? (lineM[3] ? Number(lineM[3]) : lineStart) : null;
    const symPart = symM ? symM[2] : null;

    const slashIdx = filePart.indexOf("/");
    if (slashIdx > 0 && MIME_PREFIXES.has(filePart.slice(0, slashIdx).toLowerCase())) return false;
    const cleanFile = filePart.replace(/^\.\//, "").replace(/\/+$/, "");
    if (
        !cleanFile ||
        cleanFile === ".." ||
        cleanFile.startsWith("../") ||
        cleanFile.startsWith("..\\") ||
        cleanFile.startsWith("/") ||
        cleanFile.startsWith(state.outDirBasePrefix)
    )
        return false;
    if (!cleanFile.includes("/") && !KNOWN_FILE_EXT_RE.test(cleanFile)) return false;

    const repoNorm = normalizeRepoRelPath("", cleanFile, true);
    const localNorm = sourceDir ? normalizeRepoRelPath(sourceDir, cleanFile, false) : null;
    const hit =
        (repoNorm ? resolveDiskOrCodeTarget(state, repoNorm) : null) ??
        (localNorm && localNorm !== repoNorm ? resolveDiskOrCodeTarget(state, localNorm) : null);

    if (hit) {
        if (hit.target === sourceRel && !lineStart && !symPart) return true;
        if (hit.kind !== "dir") resolvedOnLine.add(hit.target);
        if (lineStart !== null && hit.kind !== "dir" && !softBroken) {
            const check = validateLineRangeOnFile(state, hit.target, lineStart, lineEnd);
            if (!check.valid) {
                recordLink(
                    state,
                    sourceRel,
                    hit.target,
                    "doc_link",
                    "extracted",
                    lineNum,
                    raw,
                    "md_path",
                    check.reason,
                );
                return true;
            }
        }
        if (symPart && state.codeFilePaths.has(hit.target)) {
            const fileSyms = state.symbolsByFile.get(hit.target);
            const direct =
                fileSyms?.get(symPart) ?? (symPart.includes(".") ? fileSyms?.get(symPart.split(".").pop()) : null);
            if (direct?.length) {
                recordLink(state, sourceRel, direct[0].id, "doc_link", "extracted", lineNum, raw, "md_path");
                return true;
            }
            if (fileSyms?.size && !softBroken) {
                recordLink(
                    state,
                    sourceRel,
                    `${hit.target}#${symPart}`,
                    "doc_link",
                    "extracted",
                    lineNum,
                    raw,
                    "md_path",
                    "missing_symbol",
                );
                return true;
            }
        }
        recordLink(state, sourceRel, hit.target, "doc_link", "extracted", lineNum, raw, "md_path");
        return true;
    }

    if (softBroken || !repoNorm || !repoNorm.includes("/")) return false;
    const topSeg = repoNorm.slice(0, repoNorm.indexOf("/"));
    if (
        topSeg.startsWith(".") ||
        !state.topLevelDirs.has(topSeg) ||
        !KNOWN_FILE_EXT_RE.test(repoNorm) ||
        state.gitignore?.isIgnored(repoNorm, false)
    )
        return false;
    recordLink(state, sourceRel, repoNorm, "doc_link", "extracted", lineNum, raw, "md_path", "missing_target");
    return true;
}

function resolveBacktickSymbolCandidate(
    state,
    sourceRel,
    spanText,
    lineNum,
    paragraphFiles,
    sectionFiles = null,
    refKind = "md_symbol",
    allowSimple = false,
) {
    const trimmed = spanText.trim();
    if (!trimmed || trimmed.includes("/") || trimmed.includes(" ") || trimmed.length > 80) return;
    const hasParens = trimmed.endsWith("()");
    const ident = hasParens ? trimmed.slice(0, -2) : trimmed;
    if (
        !/^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)?$/.test(ident) ||
        COMMON_NON_SYMBOL_WORDS.has(ident.toLowerCase())
    )
        return;

    let targetId = null;
    for (const filePath of paragraphFiles) {
        const fileSyms = state.symbolsByFile.get(filePath);
        const hits = fileSyms?.get(ident) ?? (ident.includes(".") ? fileSyms?.get(ident.split(".").pop()) : null);
        if (hits?.length === 1) {
            targetId = hits[0].id;
            break;
        }
    }
    if (!targetId && sectionFiles?.size) {
        const sectionHits = [];
        for (const filePath of sectionFiles) {
            if (paragraphFiles.has(filePath)) continue;
            const fileSyms = state.symbolsByFile.get(filePath);
            const hits = fileSyms?.get(ident) ?? (ident.includes(".") ? fileSyms?.get(ident.split(".").pop()) : null);
            if (hits?.length === 1) sectionHits.push(hits[0].id);
        }
        if (sectionHits.length === 1) targetId = sectionHits[0];
    }
    if (!targetId) {
        if (ident.includes(".")) targetId = state.uniqueOwnerMember.get(ident)?.id ?? null;
        else if (hasParens || allowSimple || isCompoundIdentifierName(ident))
            targetId = resolveUniqueSymbol(state, ident)?.id ?? null;
    }
    if (targetId) recordLink(state, sourceRel, targetId, "doc_link", "inferred", lineNum, trimmed, refKind);
}

function emitDocContractEnv(state, sourceRel, key, lineNum, refKind) {
    if (!key || GENERIC_ENV_VARS.has(key) || !key.includes("_")) return false;
    const owners = resolvePreferredOwners(state.codeContracts?.envOwners?.get(key), 3);
    if (owners.length === 0) return false;
    for (const codeRel of owners) recordLink(state, sourceRel, codeRel, "doc_link", "inferred", lineNum, key, refKind);
    return true;
}

function emitDocContractCliFlag(state, sourceRel, flag, lineNum, refKind) {
    const owners = resolvePreferredOwners(state.codeContracts?.cliFlags?.get(flag), 3);
    if (owners.length === 0) return false;
    for (const codeRel of owners) recordLink(state, sourceRel, codeRel, "doc_link", "inferred", lineNum, flag, refKind);
    return true;
}

function emitDocContractRoute(state, sourceRel, rawRoute, lineNum, refKind) {
    const norm = normalizeRoutePath(rawRoute);
    if (!norm) return false;
    const owners = resolvePreferredOwners(state.codeContracts?.routeDefs?.get(norm), 3);
    if (owners.length === 0) return false;
    for (const codeRel of owners)
        recordLink(state, sourceRel, codeRel, "doc_link", "extracted", lineNum, rawRoute, refKind);
    return true;
}

function emitDocContractSqlTable(state, sourceRel, rawName, lineNum) {
    const lower = rawName.toLowerCase();
    if (!lower || COMMON_NON_SYMBOL_WORDS.has(lower) || SQL_KEYWORD_SKIP.has(lower)) return false;
    const owners = resolvePreferredOwners(state.codeContracts?.sqlDefs?.get(lower), 2);
    if (owners.length === 0) return false;
    for (const targetRel of owners)
        recordLink(state, sourceRel, targetRel, "doc_link", "inferred", lineNum, rawName, "doc_sql_table");
    return true;
}

function resolveBacktickContractAnchor(state, sourceRel, span, lineNum) {
    if (!state.codeContracts) return false;
    let matched = false;
    const routeM =
        /^(?:(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+)?(\/[a-zA-Z0-9._:{}$<>-]+(?:\/[a-zA-Z0-9._:{}$<>-]+)*)(?:\?.*)?$/i.exec(
            span,
        );
    if (routeM && emitDocContractRoute(state, sourceRel, routeM[1], lineNum, "doc_route")) matched = true;
    if (span.includes("--")) {
        for (const m of span.matchAll(CLI_FLAG_TOKEN_RE)) {
            if (emitDocContractCliFlag(state, sourceRel, m[1], lineNum, "doc_cli_flag")) matched = true;
        }
    }
    if (span.includes("_")) {
        for (const m of span.matchAll(ENV_IDENT_RE)) {
            if (emitDocContractEnv(state, sourceRel, m[1], lineNum, "doc_env_var")) matched = true;
        }
    }
    if (!matched && /^[A-Za-z_][A-Za-z0-9_]{2,60}$/.test(span)) {
        if (emitDocContractSqlTable(state, sourceRel, span, lineNum)) matched = true;
    }
    return matched;
}

function extractFenceShellLine(mdCtx, rawLine, lineNum) {
    const { state, sourceRel } = mdCtx;
    const trimmed = rawLine
        .trim()
        .replace(/^\$\s+/, "")
        .trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    emitShellCommandPaths(state, sourceRel, "", trimmed, lineNum, {
        relation: "doc_link",
        refKind: "md_fence_shell",
        writeRefKind: "md_fence_shell",
        pkgScriptRefKind: "md_fence_pkg_script",
        followPkgScripts: true,
        transitivePkgScripts: false,
        forceOptional: true,
    });
    if (trimmed.includes("--")) {
        for (const m of trimmed.matchAll(CLI_FLAG_TOKEN_RE))
            emitDocContractCliFlag(state, sourceRel, m[1], lineNum, "md_fence_cli_flag");
    }
    if (trimmed.includes("_")) {
        for (const m of trimmed.matchAll(ENV_IDENT_RE))
            emitDocContractEnv(state, sourceRel, m[1], lineNum, "md_fence_env");
    }
}

function resolveFenceImportPath(state, sourceRel, sourceDir, rawSpec, lineNum) {
    const localNorm = sourceDir ? normalizeRepoRelPath(sourceDir, rawSpec, false) : null;
    const repoNorm = normalizeRepoRelPath("", rawSpec.replace(/^\.\//, ""), true);
    const hit =
        (localNorm && localNorm !== sourceRel
            ? tryResolveWithSuffixes(state, localNorm, FENCE_CODE_SUFFIXES, false)
            : null) ??
        (repoNorm && repoNorm !== sourceRel
            ? tryResolveWithSuffixes(state, repoNorm, FENCE_CODE_SUFFIXES, false)
            : null);
    if (hit && hit.kind !== "dir" && hit.target !== sourceRel) {
        recordLink(state, sourceRel, hit.target, "doc_link", "extracted", lineNum, rawSpec, "md_fence_import");
    }
}

function extractFenceCodeLine(mdCtx, rawLine, lineNum, fenceState) {
    const { state, sourceRel, sourceDir } = mdCtx;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("--")) return;
    if (trimmed.includes("./") || trimmed.includes("../")) {
        for (const m of rawLine.matchAll(FENCE_IMPORT_RE))
            resolveFenceImportPath(state, sourceRel, sourceDir, m[1], lineNum);
    }
    if (fenceState.lang === "py" || fenceState.lang === "python") {
        const pyM = FENCE_PY_IMPORT_RE.exec(rawLine);
        const mod = pyM?.[1] ?? pyM?.[2];
        if (mod && !mod.startsWith(".")) {
            const modPath = mod.replace(/\./g, "/");
            for (const cand of [
                `${modPath}.py`,
                `src/${modPath}.py`,
                `${modPath}/__init__.py`,
                `src/${modPath}/__init__.py`,
            ]) {
                const hit = resolveDiskOrCodeTarget(state, cand);
                if (hit && hit.kind !== "dir") {
                    recordLink(state, sourceRel, hit.target, "doc_link", "extracted", lineNum, mod, "md_fence_import");
                    break;
                }
            }
        }
    }
    if (fenceState.symCount >= MAX_FENCE_SYMBOLS) return;
    const trySym = (name) => {
        if (fenceState.symCount >= MAX_FENCE_SYMBOLS || fenceState.seenSyms.has(name)) return;
        if (name.length < 5 || !isCompoundIdentifierName(name) || COMMON_NON_SYMBOL_WORDS.has(name.toLowerCase()))
            return;
        const sym = state.uniqueExportedSymbolByName.get(name);
        if (sym && sym.path !== sourceRel && (isTestPath(sourceRel) || !isTestPath(sym.path))) {
            fenceState.seenSyms.add(name);
            fenceState.symCount++;
            recordLink(state, sourceRel, sym.id, "doc_link", "inferred", lineNum, name, "md_fence_symbol");
        }
    };
    if (rawLine.includes("import") && rawLine.includes("{")) {
        for (const m of rawLine.matchAll(FENCE_NAMED_IMPORT_RE)) {
            for (const part of m[1].split(",")) {
                const name = part
                    .trim()
                    .split(/\s+as\s+/i)[0]
                    ?.replace(/^type\s+/, "")
                    .trim();
                if (name && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) trySym(name);
            }
        }
    }
    if (rawLine.includes("(")) {
        for (const m of rawLine.matchAll(FENCE_SYMBOL_CALL_RE)) trySym(m[1]);
    }
}

function extractFenceConfigLine(mdCtx, rawLine, lineNum) {
    const { state, sourceRel } = mdCtx;
    if (rawLine.includes("_")) {
        for (const m of rawLine.matchAll(ENV_IDENT_RE))
            emitDocContractEnv(state, sourceRel, m[1], lineNum, "md_fence_env");
    }
    if (rawLine.includes("/")) {
        for (const m of rawLine.matchAll(ROUTE_TOKEN_RE))
            emitDocContractRoute(state, sourceRel, m[1], lineNum, "md_fence_route");
    }
}

function extractMarkdownFrontmatter(lines, mdCtx) {
    if (lines.length <= 1 || lines[0].trim() !== "---") return 0;
    const endIdx = lines.findIndex((l, idx) => idx > 0 && (l.trim() === "---" || l.trim() === "..."));
    if (endIdx <= 0) return 0;
    const fmText = lines.slice(1, endIdx).join("\n");
    const parsed = parseLightweightYaml(fmText);
    const fmLines = lines.slice(1, endIdx);
    const findFmLine = (key, val) => {
        const lowerKey = key.toLowerCase();
        for (let idx = 0; idx < fmLines.length; idx++) {
            const raw = fmLines[idx].trim();
            if (raw.toLowerCase().startsWith(lowerKey) && raw.includes(val)) return idx + 2;
        }
        return 2;
    };
    const visit = (node) => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) {
            for (const item of node) visit(item);
            return;
        }
        for (const [k, v] of Object.entries(node)) {
            const key = k.toLowerCase();
            if (typeof v === "string" && FRONTMATTER_LINK_KEYS.has(key) && v.trim()) {
                resolveDocLink(
                    mdCtx.state,
                    mdCtx.sourceRel,
                    mdCtx.sourceDir,
                    v.trim(),
                    findFmLine(k, v.trim()),
                    mdCtx.paragraphFiles,
                    {
                        site: mdCtx.site,
                        isAsset: FRONTMATTER_ASSET_KEYS.has(key),
                        refKind: "md_frontmatter",
                        softBroken: mdCtx.softBroken,
                    },
                );
            } else if (v && typeof v === "object") visit(v);
        }
    };
    visit(parsed);
    return endIdx + 1;
}

function emitMarkdownInclude(mdCtx, raw, lineNum, isSnippet) {
    const { state, sourceRel, sourceDir, site, softBroken, paragraphFiles } = mdCtx;
    if (!raw.startsWith("@/")) {
        resolveDocLink(state, sourceRel, sourceDir, raw, lineNum, paragraphFiles, {
            site,
            softBroken,
            refKind: "md_include",
        });
        return;
    }
    if (isSnippet) {
        const norm = normalizeRepoRelPath("", site?.rootDir ? `${site.rootDir}/${raw.slice(2)}` : raw.slice(2), true);
        if (norm)
            resolveDocLink(state, sourceRel, "", norm, lineNum, paragraphFiles, {
                site: null,
                softBroken,
                refKind: "md_include",
            });
        return;
    }
    resolveDocLink(
        state,
        sourceRel,
        sourceDir,
        site?.rootDir ? `/${raw.slice(2)}` : raw.slice(2),
        lineNum,
        paragraphFiles,
        { site, softBroken, refKind: "md_include" },
    );
}

function extractMarkdownBacktickSpans(mdCtx, lineNoTargets, lineNum) {
    if (!lineNoTargets.includes("`")) return;
    const { state, sourceRel, sourceDir, softBroken, paragraphFiles, sectionFiles } = mdCtx;
    const deferredSymbols = [];
    for (const m of lineNoTargets.matchAll(/(?<!`)`([^`\n]+)`(?!`)/g)) {
        const span = m[1].trim();
        if (!span || span.length > 220) continue;
        if (/\s/.test(span)) {
            resolveBacktickContractAnchor(state, sourceRel, span, lineNum);
            const isExampleCmd =
                /(?:^|\s)(?:for example|e\.g\.|example:)/i.test(lineNoTargets) ||
                span.includes(";;") ||
                /["']/.test(span);
            for (const tok of span.split(/\s+/)) {
                if (tok.includes("/") || KNOWN_FILE_EXT_RE.test(tok.replace(/['",;)]+$/, "")))
                    resolveBacktickPathCandidate(
                        state,
                        sourceRel,
                        sourceDir,
                        tok,
                        lineNum,
                        paragraphFiles,
                        softBroken || isExampleCmd,
                    );
            }
        } else if (
            !resolveBacktickPathCandidate(state, sourceRel, sourceDir, span, lineNum, paragraphFiles, softBroken)
        ) {
            if (!resolveBacktickContractAnchor(state, sourceRel, span, lineNum)) deferredSymbols.push(span);
        }
    }
    for (const p of paragraphFiles) sectionFiles.add(p);
    for (const sym of deferredSymbols)
        resolveBacktickSymbolCandidate(state, sourceRel, sym, lineNum, paragraphFiles, sectionFiles);
}

function maskInlineCodeSpans(line) {
    if (!line.includes("`")) return line;
    let out = "",
        i = 0;
    while (i < line.length) {
        if (line[i] !== "`") {
            out += line[i++];
            continue;
        }
        let tickLen = 0;
        while (i + tickLen < line.length && line[i + tickLen] === "`") tickLen++;
        const closer = "`".repeat(tickLen);
        const end = line.indexOf(closer, i + tickLen);
        if (end < 0) {
            out += line.slice(i, i + tickLen);
            i += tickLen;
            continue;
        }
        out += " ".repeat(end + tickLen - i);
        i = end + tickLen;
    }
    return out;
}

function scanBalancedMdLinks(masked, rawLine, onLink) {
    const pieces = [];
    let cursor = 0;
    let pos = 0;
    while (pos < masked.length) {
        const sep = masked.indexOf("](", pos);
        if (sep < 0) break;
        const openBracket = masked.lastIndexOf("[", sep);
        if (openBracket < cursor) {
            pos = sep + 2;
            continue;
        }
        const isImg = openBracket > 0 && masked[openBracket - 1] === "!";
        const start = isImg ? openBracket - 1 : openBracket;
        let depth = 1,
            j = sep + 2;
        while (j < masked.length && depth > 0) {
            if (masked[j] === "\\") {
                j += 2;
                continue;
            }
            if (masked[j] === "(") depth++;
            else if (masked[j] === ")") depth--;
            j++;
        }
        if (depth !== 0) {
            pos = sep + 2;
            continue;
        }
        const inside = rawLine.slice(sep + 2, j - 1);
        onLink(isImg, inside);
        pieces.push(rawLine.slice(cursor, start), rawLine.slice(start, sep + 1));
        cursor = j;
        pos = j;
    }
    if (cursor === 0) return rawLine;
    pieces.push(rawLine.slice(cursor));
    return pieces.join("");
}

function extractMarkdownLineLinks(mdCtx, line, lineNum) {
    const { state, sourceRel, sourceDir, site, softBroken, paragraphFiles } = mdCtx;
    const emit = (target, opts) =>
        resolveDocLink(state, sourceRel, sourceDir, target, lineNum, paragraphFiles, { site, softBroken, ...opts });

    if (line.includes("@include:")) {
        for (const m of line.matchAll(/<!--\s*@include:\s*([^\s{#>]+)(?:\{[^}]*\})?(?:#[^\s>]+)?\s*-->/g))
            emitMarkdownInclude(mdCtx, m[1].trim(), lineNum, false);
    }
    const snipM = /^\s*<<<\s+([^\s{#\[]+)/.exec(line);
    if (snipM) {
        emitMarkdownInclude(mdCtx, snipM[1].trim(), lineNum, true);
        return;
    }
    const maskedLine = maskInlineCodeSpans(line);
    if (maskedLine.includes("<")) {
        for (const m of maskedLine.matchAll(
            /<(img|source|video|audio|a|Frame|Card|Link)\b[^>]*?\b(src|srcset|href|link)\s*=\s*["']([^"']+)["']/gi,
        )) {
            const attr = m[2].toLowerCase();
            const val = attr === "srcset" ? m[3].trim().split(/[\s,]+/)[0] : m[3].trim();
            const isAsset = attr === "src" || attr === "srcset" || HTML_ASSET_TAGS.has(m[1].toLowerCase());
            emit(val, { isAsset, refKind: isAsset ? "md_html_asset" : "md_html_link" });
        }
    }

    const lineNoTargets = maskedLine.includes("](")
        ? scanBalancedMdLinks(maskedLine, line, (isImg, inside) => {
              const target = parseMarkdownLinkTarget(inside);
              if (target) emit(target, { isAsset: isImg, refKind: "md_link" });
          })
        : line;
    const refDefM = /^\s{0,3}\[[^\]\n]+\]:\s*(\S+)/.exec(maskedLine);
    if (refDefM) {
        const target = parseMarkdownLinkTarget(refDefM[1]);
        if (target) emit(target, { refKind: "md_link" });
    }
    extractMarkdownBacktickSpans(mdCtx, lineNoTargets, lineNum);
    for (const p of paragraphFiles) mdCtx.sectionFiles.add(p);
}

function extractMdxImports(mdCtx, text) {
    const lineStarts = [0];
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) lineStarts.push(i + 1);
    const lineOf = (pos) => {
        let lo = 0,
            hi = lineStarts.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (lineStarts[mid] <= pos) lo = mid;
            else hi = mid - 1;
        }
        return lo + 1;
    };
    const stmtRe =
        /(?:^|\n)[ \t]*(?:import|export)\s+(?:type\s+)?(?:[^;'"\n]{0,200}(?:\n[^;'"\n]{0,200}){0,8}\s+from\s+)?["'](\.\.?\/[^"'\n]+)["']/g;
    for (const m of text.matchAll(stmtRe)) {
        const spec = m[1].trim();
        if (!spec) continue;
        const lineNum = lineOf(m.index + m[0].lastIndexOf(spec));
        resolveDocLink(mdCtx.state, mdCtx.sourceRel, mdCtx.sourceDir, spec, lineNum, new Set(), {
            site: mdCtx.site,
            isAsset: STATIC_ASSET_EXT_RE.test(spec),
            refKind: "mdx_import",
            softBroken: mdCtx.softBroken,
        });
    }
}

const SOFT_BROKEN_DOC_RE = /^(?:changelog|changes|history|release[-_]?notes|news)\.(?:md|mdx)$/i;

/** Extract all `doc_link` and `asset_link` edges from a Markdown, MDX, or `llms.txt` artifact. */
export function extractMarkdownLinks(state, sourceRel, content) {
    const lines = content.split(/\r?\n/);
    const mdCtx = {
        state,
        sourceRel,
        sourceDir: dirnameRel(sourceRel),
        site: findDocsSiteForPath(state.docsSites, sourceRel),
        softBroken: SOFT_BROKEN_DOC_RE.test(posix.basename(sourceRel)),
        paragraphFiles: new Set(),
        sectionFiles: new Set(),
    };
    const isMdx = sourceRel.toLowerCase().endsWith(".mdx");
    const startIdx = extractMarkdownFrontmatter(lines, mdCtx);

    let inFence = false;
    let fenceChar = "";
    let fenceLen = 0;
    let fenceState = null;
    const cleanMdxLines = isMdx ? new Array(lines.length).fill("") : null;

    for (let i = startIdx; i < lines.length; i++) {
        const line = lines[i];
        const fenceM = /^\s{0,3}(`{3,}|~{3,})\s*([^\s`~]*)/.exec(line);
        if (fenceM) {
            if (!inFence) {
                inFence = true;
                fenceChar = fenceM[1][0];
                fenceLen = fenceM[1].length;
                const lang = (fenceM[2] || "").toLowerCase().replace(/^language-/, "");
                const kind = SHELL_FENCE_LANGS.has(lang)
                    ? "shell"
                    : CODE_FENCE_LANGS.has(lang)
                      ? "code"
                      : CONFIG_FENCE_LANGS.has(lang)
                        ? "config"
                        : null;
                fenceState = kind ? { kind, lang, symCount: 0, seenSyms: new Set() } : null;
            } else if (
                fenceM[1][0] === fenceChar &&
                fenceM[1].length >= fenceLen &&
                /^\s*$/.test(line.slice(fenceM[0].length))
            ) {
                inFence = false;
                fenceState = null;
            }
            continue;
        }
        if (inFence) {
            if (fenceState?.kind === "shell") extractFenceShellLine(mdCtx, line, i + 1);
            else if (fenceState?.kind === "code") extractFenceCodeLine(mdCtx, line, i + 1, fenceState);
            else if (fenceState?.kind === "config") extractFenceConfigLine(mdCtx, line, i + 1);
            continue;
        }
        if (cleanMdxLines) cleanMdxLines[i] = line;
        if (!line.trim()) {
            mdCtx.paragraphFiles.clear();
            continue;
        }
        if (/^\s{0,3}#{1,6}\s+/.test(line)) {
            mdCtx.sectionFiles.clear();
            mdCtx.paragraphFiles.clear();
        }
        extractMarkdownLineLinks(mdCtx, line, i + 1);
    }

    if (cleanMdxLines) extractMdxImports(mdCtx, cleanMdxLines.join("\n"));
}

/** The nearest directory with a Sphinx `conf.py`: a path like `/guide/intro` in its pages starts there. */
function sphinxRootOf(state, sourceDir) {
    for (let dir = sourceDir; dir; dir = dirnameRel(dir))
        if (resolveDiskOrCodeTarget(state, `${dir}/conf.py`)) return dir;
    return resolveDiskOrCodeTarget(state, "conf.py") ? "" : null;
}

function resolveSimpleTarget(state, sourceRel, sourceDir, rawRef, lineNum, opts = {}) {
    const trimmed = String(rawRef || "").trim();
    if (!trimmed || opts.skipPrefixes?.some((p) => trimmed.startsWith(p)) || hasExternalSchemeOrPlaceholder(trimmed))
        return;
    const noHash = trimmed.split("#")[0].split("?")[0].trim();
    if (!noHash || noHash === "/") return;

    const stripped = noHash.replace(/^\/+/, "");
    const sphinxRoot = noHash.startsWith("/") && sourceRel.endsWith(".rst") ? sphinxRootOf(state, sourceDir) : null;
    const baseCands =
        sphinxRoot !== null
            ? [normalizeRepoRelPath(sphinxRoot, stripped, false)]
            : noHash.startsWith("/")
              ? [
                    stripped,
                    `public/${stripped}`,
                    `static/${stripped}`,
                    ...(opts.trySourceDirOnRoot && sourceDir ? [normalizeRepoRelPath(sourceDir, stripped, false)] : []),
                ]
              : [
                    normalizeRepoRelPath(sourceDir, noHash, false),
                    ...(sourceDir && opts.tryRepoRoot ? [normalizeRepoRelPath("", stripped, true)] : []),
                ];

    const probeFn = opts.expandCands ?? ((base) => [base, ...(opts.probeExts ?? []).map((s) => `${base}${s}`)]);
    for (const base of baseCands) {
        if (!base || base === sourceRel) continue;
        for (const cand of probeFn(base)) {
            const hit = resolveDiskOrCodeTarget(state, cand);
            if (hit && hit.target !== sourceRel) {
                recordLink(
                    state,
                    sourceRel,
                    hit.target,
                    opts.relation ?? "doc_link",
                    "extracted",
                    lineNum,
                    trimmed,
                    opts.refKind ?? "doc_ref",
                );
                return hit.target;
            }
        }
    }
    const primary = baseCands[0];
    if (opts.optional || !primary || primary === sourceRel || state.gitignore?.isIgnored(primary, false)) return null;
    if (opts.brokenGuard && !opts.brokenGuard(trimmed, noHash)) return null;
    recordLink(
        state,
        sourceRel,
        primary,
        opts.relation ?? "doc_link",
        "extracted",
        lineNum,
        trimmed,
        opts.refKind ?? "doc_ref",
        "missing_target",
    );
    return null;
}

function extractRegexDocRules(state, sourceRel, content, lineRule, inlineRules) {
    const sourceDir = dirnameRel(sourceRel);
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const topM = lineRule.re.exec(line);
        if (topM) {
            const { raw, opts } = lineRule.build(topM);
            resolveSimpleTarget(state, sourceRel, sourceDir, raw, i + 1, {
                tryRepoRoot: true,
                trySourceDirOnRoot: true,
                ...opts,
            });
            continue;
        }
        for (const rule of inlineRules) {
            if (rule.guard && !line.includes(rule.guard)) continue;
            for (const m of line.matchAll(rule.re)) {
                const built = rule.build(m);
                if (built)
                    resolveSimpleTarget(state, sourceRel, sourceDir, built.raw, i + 1, {
                        trySourceDirOnRoot: true,
                        ...built.opts,
                    });
            }
        }
    }
}

const RST_LINE_RULE = {
    re: /^\s*\.\.\s+(include|literalinclude|image|figure)::\s+(\S+)/i,
    build: (m) => ({
        raw: m[2],
        opts: {
            relation: /image|figure/i.test(m[1]) ? "asset_link" : "doc_link",
            refKind: `rst_${m[1].toLowerCase()}`,
        },
    }),
};
const RST_INLINE_RULES = [
    {
        guard: ":doc:",
        re: /:doc:`(?:[^`<]*<)?([^`<>]+)>?`/g,
        build: (m) => ({
            raw: m[1].trim(),
            opts: { relation: "doc_link", refKind: "rst_doc", probeExts: [".rst", "/index.rst"], tryRepoRoot: true },
        }),
    },
];
const ADOC_LINE_RULE = {
    re: /^\s*include::([^\[\s]+)\[/,
    build: (m) => ({ raw: m[1], opts: { relation: "doc_link", refKind: "adoc_include" } }),
};
const ADOC_INLINE_RULES = [
    {
        re: /\bxref:([^\[\s#]+)(?:#[^\[\s]*)?\[/g,
        build: (m) => ({
            raw: m[1],
            opts: { relation: "doc_link", refKind: "adoc_xref", probeExts: [".adoc", ".asciidoc"], tryRepoRoot: true },
        }),
    },
    {
        re: /\bimage::?([^\[\s]+)\[/g,
        build: (m) => ({ raw: m[1], opts: { relation: "asset_link", refKind: "adoc_image", tryRepoRoot: true } }),
    },
    {
        re: /\blink:([^\[\s]+)\[/g,
        build: (m) =>
            /^https?:\/\//i.test(m[1])
                ? null
                : {
                      raw: m[1],
                      opts: {
                          relation: STATIC_ASSET_EXT_RE.test(m[1]) ? "asset_link" : "doc_link",
                          refKind: "adoc_link",
                          optional: true,
                      },
                  },
    },
];

const RST_CODE_BLOCK_RE = /^(\s*)\.\.\s+(?:code-block|sourcecode|code|parsed-literal)::\s*([^\s]*)/i;
const RST_HIGHLIGHT_RE = /^\s*\.\.\s+highlight::\s*([^\s]+)/i;
const RST_MODULE_DIRECTIVE_RE = /^\s*\.\.\s+(?:[a-z]+:)?(?:currentmodule|module|automodule)::\s+([A-Za-z_][\w.]*)/i;
const RST_DATA_DIRECTIVE_RE = /^\s*\.\.\s+(?:[a-z]+:)?(?:data|const|envvar)::\s+([^\s(]+)/i;
const RST_OPTION_DIRECTIVE_RE = /^\s*\.\.\s+(?:[a-z]+:)?option::\s+(.+)/i;
const RST_SYMBOL_DIRECTIVE_RE =
    /^(\s*)\.\.\s+(?:[a-z]+:)?(autoclass|autofunction|automethod|autoattribute|autodata|autoexception|class|function|method|attribute|exception)::\s+([A-Za-z_][\w.]*)/i;
const RST_ROLE_RE =
    /(?<![A-Za-z0-9_]):(?:[a-z]+:)?(data|const|func|class|attr|meth|exc|obj|mod|envvar|option):`([^`\n]+)`/g;
const RST_HEADING_UNDERLINE_RE = /^([=\-~^"'+#*`])\1{2,}\s*$/;

function rstFenceKind(rawLang) {
    const lang = (rawLang || "").toLowerCase().replace(/^language-/, "");
    if (!lang || lang === "text" || lang === "none" || lang === "default") return { kind: "auto", lang: "" };
    if (SHELL_FENCE_LANGS.has(lang) || lang === "shell-session") return { kind: "shell", lang };
    if (CODE_FENCE_LANGS.has(lang) || lang === "python3" || lang === "pycon")
        return { kind: "code", lang: lang === "python3" || lang === "pycon" ? "python" : lang };
    if (CONFIG_FENCE_LANGS.has(lang)) return { kind: "config", lang };
    return null;
}

function isAllowedRstTarget(sourceRel, targetPath) {
    if (!targetPath || targetPath === sourceRel) return false;
    return isTestPath(sourceRel) || !isTestPath(targetPath);
}

function resolveRstModuleFile(state, modName, currentModPrefix = null) {
    const clean = String(modName || "")
        .replace(/^[~.]+/, "")
        .trim();
    if (!clean || !/^[A-Za-z_][\w.]*$/.test(clean)) return null;
    const modNames = [clean];
    if (currentModPrefix && !clean.includes(".") && clean !== currentModPrefix)
        modNames.push(`${currentModPrefix}.${clean}`);
    for (const candidateMod of modNames) {
        const modPath = candidateMod.replace(/\./g, "/");
        for (const cand of [
            `${modPath}.py`,
            `src/${modPath}.py`,
            `${modPath}/__init__.py`,
            `src/${modPath}/__init__.py`,
        ]) {
            const hit = resolveDiskOrCodeTarget(state, cand);
            if (hit && hit.kind !== "dir") return hit.target;
        }
    }
    return null;
}

function resolveRstLeafSymbol(rstCtx, leaf, lineNum, refKind, rawLabel, allowSimple) {
    const { state, sourceRel, paragraphFiles, sectionFiles, currentModuleFile } = rstCtx;
    if (!leaf || leaf.length > 80 || COMMON_NON_SYMBOL_WORDS.has(leaf.toLowerCase())) return false;
    const searchSets = [];
    if (currentModuleFile) searchSets.push([currentModuleFile]);
    if (paragraphFiles.size) searchSets.push(paragraphFiles);
    if (sectionFiles.size) searchSets.push(sectionFiles);
    for (const files of searchSets) {
        const hits = [];
        for (const filePath of files) {
            if (!isAllowedRstTarget(sourceRel, filePath)) continue;
            const found = state.symbolsByFile.get(filePath)?.get(leaf);
            if (found?.length === 1) hits.push(found[0]);
        }
        if (hits.length === 1) {
            recordLink(state, sourceRel, hits[0].id, "doc_link", "inferred", lineNum, rawLabel, refKind);
            return true;
        }
    }
    if (allowSimple || isCompoundIdentifierName(leaf)) {
        const unique = resolveUniqueSymbol(state, leaf);
        if (unique && isAllowedRstTarget(sourceRel, unique.path)) {
            paragraphFiles.add(unique.path);
            sectionFiles.add(unique.path);
            recordLink(state, sourceRel, unique.id, "doc_link", "inferred", lineNum, rawLabel, refKind);
            return true;
        }
    }
    return false;
}

function resolveRstDottedSymbol(rstCtx, rawTarget, lineNum, refKind, rawLabel = rawTarget) {
    const { state, sourceRel, paragraphFiles, sectionFiles, currentModulePrefix } = rstCtx;
    const target = String(rawTarget || "")
        .trim()
        .replace(/^[~.]+/, "")
        .replace(/\(\)$/, "");
    if (!target || target.length > 120) return false;
    const parts = target.split(".").filter(Boolean);
    if (!parts.length || parts.some((p) => !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(p))) return false;

    const rootLocalMod = parts.length >= 2 ? resolveRstModuleFile(state, parts[0], currentModulePrefix) : null;
    if (parts.length >= 3 && !rootLocalMod) return false;

    // 1. Try longest dotted prefix as a local module file and resolve the remaining symbol inside it.
    for (let split = parts.length - 1; split >= 1; split--) {
        const modFile = resolveRstModuleFile(state, parts.slice(0, split).join("."), currentModulePrefix);
        if (!modFile || !isAllowedRstTarget(sourceRel, modFile)) continue;
        const symTail = parts.slice(split).join(".");
        const fileSyms = state.symbolsByFile.get(modFile);
        const hits = fileSyms?.get(symTail) ?? (symTail.includes(".") ? fileSyms?.get(parts[parts.length - 1]) : null);
        if (hits?.length === 1) {
            paragraphFiles.add(modFile);
            sectionFiles.add(modFile);
            recordLink(state, sourceRel, hits[0].id, "doc_link", "extracted", lineNum, rawLabel, refKind);
            return true;
        }
    }

    // 2. Try `Owner.member` (last 2 segments) for methods/attributes like `~pkg.Service.handle`.
    if (parts.length >= 2) {
        const ownerMember = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
        const qualified = state.uniqueOwnerMember.get(ownerMember);
        if (qualified && isAllowedRstTarget(sourceRel, qualified.path)) {
            paragraphFiles.add(qualified.path);
            sectionFiles.add(qualified.path);
            recordLink(state, sourceRel, qualified.id, "doc_link", "inferred", lineNum, rawLabel, refKind);
            return true;
        }
    }

    // 3. Fall back to bare leaf lookup only for unqualified names or re-exports from a verified local package.
    if (parts.length === 1) return resolveRstLeafSymbol(rstCtx, parts[0], lineNum, refKind, rawLabel, true);
    if (rootLocalMod && !/^[A-Z]/.test(parts[parts.length - 2]))
        return resolveRstLeafSymbol(rstCtx, parts[parts.length - 1], lineNum, refKind, rawLabel, true);
    return false;
}

function parseSphinxRoleTarget(raw) {
    const trimmed = String(raw || "").trim();
    const angleM = /<([^<>]+)>\s*$/.exec(trimmed);
    return (angleM ? angleM[1] : trimmed).trim();
}

function extractRstInlineRoles(rstCtx, line, lineNum) {
    const { state, sourceRel, sourceDir, paragraphFiles, sectionFiles } = rstCtx;
    if (line.includes(":doc:")) {
        for (const m of line.matchAll(RST_INLINE_RULES[0].re)) {
            const built = RST_INLINE_RULES[0].build(m);
            if (built) {
                const hit = resolveSimpleTarget(state, sourceRel, sourceDir, built.raw, lineNum, {
                    trySourceDirOnRoot: true,
                    ...built.opts,
                });
                if (hit) paragraphFiles.add(hit);
            }
        }
    }
    if (!line.includes(":`")) return;
    for (const m of line.matchAll(RST_ROLE_RE)) {
        const role = m[1].toLowerCase();
        const raw = m[2].trim();
        const target = parseSphinxRoleTarget(raw);
        if (!target) continue;
        if (role === "envvar") {
            if (!emitDocContractEnv(state, sourceRel, target, lineNum, "rst_envvar") && target.includes("_")) {
                for (const em of target.matchAll(ENV_IDENT_RE))
                    emitDocContractEnv(state, sourceRel, em[1], lineNum, "rst_envvar");
            }
            continue;
        }
        if (role === "option") {
            for (const fm of target.matchAll(CLI_FLAG_TOKEN_RE))
                emitDocContractCliFlag(state, sourceRel, fm[1], lineNum, "rst_option");
            continue;
        }
        if (role === "mod") {
            const modFile = resolveRstModuleFile(state, target, rstCtx.currentModulePrefix);
            if (modFile && isAllowedRstTarget(sourceRel, modFile)) {
                paragraphFiles.add(modFile);
                sectionFiles.add(modFile);
                recordLink(state, sourceRel, modFile, "doc_link", "extracted", lineNum, raw, "rst_mod");
            }
            continue;
        }
        if (role === "data" || role === "const") {
            const clean = target.replace(/^[~.]+/, "");
            emitDocContractEnv(state, sourceRel, clean, lineNum, "rst_data");
            resolveRstDottedSymbol(rstCtx, target, lineNum, `rst_${role}`, raw);
            continue;
        }
        resolveRstDottedSymbol(rstCtx, target, lineNum, `rst_${role}`, raw);
    }
}

function extractRstInlineLiterals(rstCtx, line, lineNum) {
    if (!line.includes("``")) return;
    const { state, sourceRel, sourceDir, paragraphFiles, sectionFiles } = rstCtx;
    const deferredSymbols = [];
    for (const m of line.matchAll(/``([^`\n]+)``/g)) {
        const span = m[1].trim();
        if (!span || span.length > 220) continue;
        if (/\s/.test(span)) {
            resolveBacktickContractAnchor(state, sourceRel, span, lineNum);
            for (const tok of span.split(/\s+/)) {
                if (tok.includes("/") || KNOWN_FILE_EXT_RE.test(tok.replace(/['",;)]+$/, "")))
                    resolveBacktickPathCandidate(state, sourceRel, sourceDir, tok, lineNum, paragraphFiles, true);
            }
        } else if (!resolveBacktickPathCandidate(state, sourceRel, sourceDir, span, lineNum, paragraphFiles, true)) {
            if (!resolveBacktickContractAnchor(state, sourceRel, span, lineNum)) deferredSymbols.push(span);
        }
    }
    for (const p of paragraphFiles) sectionFiles.add(p);
    for (const sym of deferredSymbols) {
        const hasParens = sym.endsWith("()");
        const ident = hasParens ? sym.slice(0, -2) : sym;
        if (!/^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)?$/.test(ident)) continue;
        if (ident.includes(".")) {
            const qualified = state.uniqueOwnerMember.get(ident);
            if (qualified && isAllowedRstTarget(sourceRel, qualified.path)) {
                paragraphFiles.add(qualified.path);
                sectionFiles.add(qualified.path);
                recordLink(state, sourceRel, qualified.id, "doc_link", "inferred", lineNum, sym, "rst_symbol");
            }
        } else {
            resolveRstLeafSymbol(rstCtx, ident, lineNum, "rst_symbol", sym, hasParens);
        }
    }
}

function extractRstDirective(rstCtx, line, lineNum) {
    const { state, sourceRel, sourceDir, paragraphFiles, sectionFiles } = rstCtx;
    const topM = RST_LINE_RULE.re.exec(line);
    if (topM) {
        const { raw, opts } = RST_LINE_RULE.build(topM);
        const hit = resolveSimpleTarget(state, sourceRel, sourceDir, raw, lineNum, {
            tryRepoRoot: true,
            trySourceDirOnRoot: true,
            ...opts,
        });
        if (hit) {
            paragraphFiles.add(hit);
            sectionFiles.add(hit);
        }
        return true;
    }
    const hlM = RST_HIGHLIGHT_RE.exec(line);
    if (hlM) {
        rstCtx.defaultHighlight = rstFenceKind(hlM[1]);
        return true;
    }
    const modM = RST_MODULE_DIRECTIVE_RE.exec(line);
    if (modM) {
        const modName = modM[1];
        rstCtx.currentModulePrefix = modName;
        rstCtx.currentClass = null;
        const modFile = resolveRstModuleFile(state, modName);
        if (modFile && isAllowedRstTarget(sourceRel, modFile)) {
            rstCtx.currentModuleFile = modFile;
            paragraphFiles.add(modFile);
            sectionFiles.add(modFile);
            recordLink(state, sourceRel, modFile, "doc_link", "extracted", lineNum, modName, "rst_module");
        }
        return true;
    }
    const dataM = RST_DATA_DIRECTIVE_RE.exec(line);
    if (dataM) {
        const key = dataM[1].trim();
        emitDocContractEnv(state, sourceRel, key, lineNum, "rst_data");
        resolveRstDottedSymbol(rstCtx, key, lineNum, "rst_directive");
        return true;
    }
    const optM = RST_OPTION_DIRECTIVE_RE.exec(line);
    if (optM) {
        for (const fm of optM[1].matchAll(CLI_FLAG_TOKEN_RE))
            emitDocContractCliFlag(state, sourceRel, fm[1], lineNum, "rst_option");
        return true;
    }
    const symM = RST_SYMBOL_DIRECTIVE_RE.exec(line);
    if (symM) {
        const indent = symM[1].length;
        const kind = symM[2].toLowerCase();
        const name = symM[3];
        if (kind === "class" || kind === "autoclass") {
            rstCtx.currentClass = { name: name.split(".").pop(), indent };
            resolveRstDottedSymbol(rstCtx, name, lineNum, "rst_directive");
        } else if (
            (kind === "method" || kind === "automethod" || kind === "attribute" || kind === "autoattribute") &&
            !name.includes(".") &&
            rstCtx.currentClass &&
            indent > rstCtx.currentClass.indent
        ) {
            resolveRstDottedSymbol(rstCtx, `${rstCtx.currentClass.name}.${name}`, lineNum, "rst_directive", name);
        } else {
            if (rstCtx.currentClass && indent <= rstCtx.currentClass.indent) rstCtx.currentClass = null;
            resolveRstDottedSymbol(rstCtx, name, lineNum, "rst_directive");
        }
        return true;
    }
    return false;
}

function extractRstAutoBlockLine(rstCtx, line, lineNum, codeBlock) {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (/^[$%]\s+/.test(trimmed)) {
        extractFenceShellLine(rstCtx, trimmed.replace(/^[$%]\s+/, ""), lineNum);
        return;
    }
    if (trimmed.startsWith(">>> ")) {
        const pyLine = trimmed.slice(4);
        extractFenceCodeLine(rstCtx, pyLine, lineNum, { ...codeBlock, lang: "python" });
        return;
    }
    const lang = rstCtx.defaultHighlight?.lang || "python";
    extractFenceCodeLine(rstCtx, line, lineNum, { ...codeBlock, lang });
    if (trimmed.includes("--")) {
        for (const m of trimmed.matchAll(CLI_FLAG_TOKEN_RE))
            emitDocContractCliFlag(rstCtx.state, rstCtx.sourceRel, m[1], lineNum, "rst_code_cli_flag");
    }
    if (trimmed.includes("_")) {
        for (const m of trimmed.matchAll(ENV_IDENT_RE))
            emitDocContractEnv(rstCtx.state, rstCtx.sourceRel, m[1], lineNum, "rst_code_env");
    }
}

/** Extract `doc_link` and `asset_link` edges from reStructuredText / Sphinx documents. */
export function extractRstLinks(state, sourceRel, content) {
    const lines = content.split(/\r?\n/);
    const rstCtx = {
        state,
        sourceRel,
        sourceDir: dirnameRel(sourceRel),
        paragraphFiles: new Set(),
        sectionFiles: new Set(),
        currentModuleFile: null,
        currentModulePrefix: null,
        currentClass: null,
        defaultHighlight: null,
    };
    let codeBlock = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lineNum = i + 1;
        if (codeBlock) {
            if (!line.trim()) {
                codeBlock.sawBlank = true;
                continue;
            }
            const indent = line.search(/\S/);
            if (indent > codeBlock.dirIndent) {
                if (!codeBlock.inBody && !codeBlock.sawBlank && /^\s*:[A-Za-z0-9_-]+:/.test(line)) continue;
                codeBlock.inBody = true;
                if (codeBlock.kind === "shell") extractFenceShellLine(rstCtx, line, lineNum);
                else if (codeBlock.kind === "code") extractFenceCodeLine(rstCtx, line, lineNum, codeBlock);
                else if (codeBlock.kind === "config") extractFenceConfigLine(rstCtx, line, lineNum);
                else if (codeBlock.kind === "auto") extractRstAutoBlockLine(rstCtx, line, lineNum, codeBlock);
                continue;
            }
            codeBlock = null;
        }
        const cbM = RST_CODE_BLOCK_RE.exec(line);
        if (cbM) {
            const info = rstFenceKind(cbM[2]);
            codeBlock = {
                dirIndent: cbM[1].length,
                kind: info?.kind ?? null,
                lang: info?.lang ?? "",
                inBody: false,
                sawBlank: false,
                symCount: 0,
                seenSyms: new Set(),
            };
            continue;
        }
        if (!line.trim()) {
            rstCtx.paragraphFiles.clear();
            continue;
        }
        if (RST_HEADING_UNDERLINE_RE.test(line)) {
            rstCtx.sectionFiles.clear();
            rstCtx.paragraphFiles.clear();
            rstCtx.currentClass = null;
            if (rstCtx.currentModuleFile) rstCtx.sectionFiles.add(rstCtx.currentModuleFile);
            continue;
        }
        const trimmed = line.trim();
        if (extractRstDirective(rstCtx, line, lineNum)) continue;
        extractRstInlineRoles(rstCtx, line, lineNum);
        extractRstInlineLiterals(rstCtx, line, lineNum);
        for (const p of rstCtx.paragraphFiles) rstCtx.sectionFiles.add(p);
        if (trimmed.endsWith("::") && !trimmed.startsWith(".. ")) {
            const info = rstCtx.defaultHighlight ?? { kind: "auto", lang: "" };
            codeBlock = {
                dirIndent: line.search(/\S/),
                kind: info.kind,
                lang: info.lang,
                inBody: true,
                sawBlank: false,
                symCount: 0,
                seenSyms: new Set(),
            };
        }
    }
}

export const extractAsciidocLinks = (state, sourceRel, content) =>
    extractRegexDocRules(state, sourceRel, content, ADOC_LINE_RULE, ADOC_INLINE_RULES);

function stripDelimitedComments(text, openTok, closeTok) {
    if (!text.includes(openTok)) return text;
    let out = "",
        pos = 0;
    while (pos < text.length) {
        const start = text.indexOf(openTok, pos);
        if (start < 0) {
            out += text.slice(pos);
            break;
        }
        out += text.slice(pos, start);
        const end = text.indexOf(closeTok, start + openTok.length);
        if (end < 0) {
            out += text.slice(start);
            break;
        }
        const block = text.slice(start, end + closeTok.length);
        out += block.replace(/[^\n]/g, " ");
        pos = end + closeTok.length;
    }
    return out;
}

function stripCssLineComments(text) {
    let out = "",
        quote = null;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            out += ch;
            if (ch === "\\" && i + 1 < text.length) out += text[++i];
            else if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            out += ch;
            continue;
        }
        if (ch === "/" && text[i + 1] === "/") {
            const nl = text.indexOf("\n", i);
            if (nl < 0) break;
            i = nl - 1;
            continue;
        }
        out += ch;
    }
    return out;
}

function recordHtmlMountAnchors(state, sourceRel, line, lineNum) {
    const push = (map, key, entry) => {
        let list = map.get(key);
        if (!list) map.set(key, (list = []));
        if (!list.some((x) => x.file === entry.file && x.line === entry.line)) list.push(entry);
    };
    if (state.htmlDataMounts && line.includes("data-")) {
        for (const m of line.matchAll(/\bdata-([a-z][a-z0-9-]*)(?=\s*=|\s|>|\/|$)/gi)) {
            const suffix = m[1].toLowerCase();
            if (
                suffix.length < 2 ||
                IGNORED_DATA_ATTR_PREFIXES.some((p) => (p.endsWith("-") ? suffix.startsWith(p) : suffix === p))
            )
                continue;
            push(state.htmlDataMounts, `data-${suffix}`, { file: sourceRel, line: lineNum, attr: `data-${suffix}` });
        }
    }
    if (state.htmlIdMounts && /\bid\s*=/i.test(line)) {
        for (const m of line.matchAll(/\bid\s*=\s*["']([A-Za-z][A-Za-z0-9_-]{3,})["']/gi)) {
            if (m[1].includes("-") || m[1].includes("_"))
                push(state.htmlIdMounts, m[1], { file: sourceRel, line: lineNum, id: m[1] });
        }
    }
}

function extractHtmlOpenTagSegments(line, s, lineNum) {
    const segments = [];
    const completedTags = [];
    let pos = 0;
    while (pos < line.length) {
        if (s.inRawTag) {
            const closeM = HTML_RAW_TAG_CLOSE_RE[s.inRawTag].exec(line.slice(pos));
            if (!closeM) break;
            pos += closeM.index + closeM[0].length;
            s.inRawTag = null;
            continue;
        }
        if (s.inTag) {
            const segStart = pos;
            let closed = false;
            while (pos < line.length) {
                const ch = line[pos++];
                if (s.quote) {
                    if (ch === s.quote) s.quote = "";
                } else if (ch === '"' || ch === "'") s.quote = ch;
                else if (ch === ">") {
                    const chunk = line.slice(segStart, pos);
                    segments.push(chunk);
                    s.openTagBuf += chunk;
                    completedTags.push({ text: s.openTagBuf, line: s.openTagLine || lineNum });
                    s.openTagBuf = "";
                    s.openTagLine = 0;
                    s.inTag = false;
                    if (s.pendingRawTag && line[pos - 2] !== "/") s.inRawTag = s.pendingRawTag;
                    s.pendingRawTag = null;
                    closed = true;
                    break;
                }
            }
            if (!closed && pos > segStart) {
                const chunk = line.slice(segStart, pos);
                segments.push(chunk);
                s.openTagBuf += ` ${chunk}`;
            }
            continue;
        }
        const lt = line.indexOf("<", pos);
        if (lt === -1) break;
        const startM = HTML_START_TAG_RE.exec(line.slice(lt));
        if (!startM) {
            pos = lt + 1;
            continue;
        }
        const tag = startM[1].toLowerCase();
        s.inTag = true;
        s.quote = "";
        s.pendingRawTag = tag === "script" || tag === "style" ? tag : null;
        s.openTagBuf = "";
        s.openTagLine = lineNum;
        pos = lt;
    }
    return { tagText: segments.join(" "), completedTags };
}

/** Extract `asset_link` / `doc_link` edges and DOM mount anchors from standalone `.html` / `.htm` files. */
export function extractHtmlLinks(state, sourceRel, content) {
    const lines = stripDelimitedComments(content, "<!--", "-->").split(/\r?\n/);
    const sourceDir = dirnameRel(sourceRel);
    const tagAttrRe =
        /<(script|link|img|source|video|audio|a)\b[^>]*?\b(src|srcset|href|poster)\s*=\s*["']([^"']+)["']/gi;
    const scanState = { inRawTag: null, inTag: false, pendingRawTag: null, quote: "", openTagBuf: "", openTagLine: 0 };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const { tagText, completedTags } = extractHtmlOpenTagSegments(line, scanState, i + 1);
        if (tagText) recordHtmlMountAnchors(state, sourceRel, tagText, i + 1);
        for (const completed of completedTags) {
            for (const m of completed.text.matchAll(tagAttrRe)) {
                const tag = m[1].toLowerCase();
                const attr = m[2].toLowerCase();
                const rawVal = m[3].trim();
                if (!rawVal) continue;
                const targets =
                    attr === "srcset"
                        ? rawVal
                              .split(",")
                              .map((p) => p.trim().split(/\s+/)[0])
                              .filter(Boolean)
                        : [rawVal];
                const isAnchor = tag === "a";
                for (const target of targets) {
                    const noExt = !extname(target.split(/[?#]/)[0]);
                    resolveSimpleTarget(state, sourceRel, sourceDir, target, completed.line, {
                        relation: isAnchor && !STATIC_ASSET_EXT_RE.test(target) ? "doc_link" : "asset_link",
                        refKind: `html_${tag}_${attr}`,
                        probeExts: isAnchor && noExt ? [".html", ".htm", "/index.html"] : [],
                        optional: isAnchor && target.startsWith("/") && noExt,
                        trySourceDirOnRoot: true,
                    });
                }
            }
        }
    }
}

/** Extract `asset_link` edges from standalone `.css` / `.scss` / `.sass` / `.less` files. */
export function extractCssLinks(state, sourceRel, content) {
    const ext = extname(sourceRel).toLowerCase();
    const isSass = ext === ".scss" || ext === ".sass";
    let cleaned = stripDelimitedComments(content, "/*", "*/");
    if (isSass || ext === ".less") cleaned = stripCssLineComments(cleaned);
    const lines = cleaned.split(/\r?\n/);
    const sourceDir = dirnameRel(sourceRel);

    const expandCss = (base, useSass) => {
        if (!useSass) return extname(base) ? [base] : [base, `${base}.css`, `${base}.less`];
        const dir = posix.dirname(base);
        const file = posix.basename(base);
        const pfx = dir === "." ? "" : `${dir}/`;
        if (!extname(file))
            return [
                base,
                `${base}.scss`,
                `${base}.sass`,
                `${base}.css`,
                `${pfx}_${file}.scss`,
                `${pfx}_${file}.sass`,
                `${base}/index.scss`,
                `${base}/_index.scss`,
            ];
        return file.startsWith("_") ? [base] : [base, `${pfx}_${file}`];
    };
    const emitCss = (spec, lineNum, refKind, useSass) =>
        resolveSimpleTarget(state, sourceRel, sourceDir, spec, lineNum, {
            relation: "asset_link",
            refKind,
            skipPrefixes: ["sass:", "pkg:"],
            expandCands: (base) => expandCss(base, useSass),
            brokenGuard: (s, noHash) => s.startsWith("./") || s.startsWith("../") || Boolean(extname(noHash)),
        });

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.includes("@import") || line.includes("@use") || line.includes("@forward")) {
            for (const m of line.matchAll(
                /@(import|use|forward)\s+(?:url\(\s*(?:(['"])([^'"]+)\2|([^)\s'"]+))\s*\)|(['"])([^'"]+)\5)/gi,
            ))
                emitCss((m[3] ?? m[4] ?? m[6] ?? "").trim(), i + 1, `css_${m[1].toLowerCase()}`, isSass);
        }
        if (line.includes("url(")) {
            for (const m of line
                .replace(/@import\s+url\([^)]*\)/gi, "")
                .matchAll(/\burl\(\s*(?:(['"])([^'"]+)\1|([^)\s'"]+))\s*\)/gi)) {
                const spec = (m[2] ?? m[3] ?? "").trim();
                if (spec && !spec.startsWith("data:") && !spec.startsWith("#") && !spec.startsWith("var("))
                    emitCss(spec, i + 1, "css_url", false);
            }
        }
    }
}
