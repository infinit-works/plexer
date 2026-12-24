/**
 * High-precision, verified-target-only code & script link extractor (`asset_link`, `doc_link`, `workflow_link`, `mount_link`).
 * Precision invariant: NEVER emits `broken: true` from code literals.
 */
import { extname, join, posix } from "node:path";
import { globToRegExp, isTestPath } from "../util/paths.js";
import {
    buildConstantIndex,
    collectMountedRouterPrefixes,
    extractArtifactEnvKeys,
    extractArtifactTopicRefs,
    extractGatewayRoutes,
    matchRouteDefsOnLine,
    normalizeHttpMethod,
    normalizeRoutePath,
    resolveExprValue,
    routeMethodKey,
} from "./contract-facts.js";
import {
    compareUtf16,
    dirnameRel,
    hasCodeArtifactFastIndicator,
    hasExternalSchemeOrPlaceholder,
    KNOWN_FILE_EXT_RE,
    MAX_ARTIFACT_BYTES,
    normalizeRepoRelPath,
    readSmallText,
    recordLink,
    resolveDiskOrCodeTarget,
    resolveUniqueSymbol,
    tryResolveWithSuffixes,
} from "./artifact-shared.js";

const MAX_GLOB_EXPAND_TARGETS = 48;
const JS_TS_WEB_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;
const CONST_PATH_RE = /^\s*(?:(?:export\s+)?(?:const|let|var)|local)?\s*([A-Z_][A-Z0-9_]{2,}|[a-zA-Z_][\w]*(?:File|Path|Out|Target|Template|Dir))\s*(?::[^=]+)?=\s*["']([^"'\n]{2,180})["']/;

const RUST_INCLUDE_STD_RE = /\binclude(?:_str|_bytes)?!\s*\(\s*"([^"\n]+)"\s*\)/g;
const RUST_INCLUDE_RAW_RE = /\binclude(?:_str|_bytes)?!\s*\(\s*r(#*)"([^"\n]+)"\1\s*\)/g;
const GO_EMBED_LINE_RE = /^\s*\/\/go:embed\s+(.+)$/;
const DYN_LOADER_RE = /\b(import\.meta\.glob|require\.context)\s*\(\s*["']([^"'\n]+)["']/g;
const IMPORT_META_URL_RE = /\bnew\s+URL\s*\(\s*["'](\.\.?\/[^"'\n]+)["']\s*,\s*import\.meta\.url\s*\)/g;
const MULTI_ARG_PATH_JOIN_RE = /\b(?:(?:os\.)?path\.(?:join|resolve)|filepath\.Join|join|resolve)\s*\(([^()\n]{4,200})\)/g;
const PATH_JOIN_BASE_IDENT_RE = /^(?:__dirname|__filename|import\.meta\.dirname|process\.cwd\(\)|root|repoRoot|baseDir|pkgRoot|workDir|cwd|dir|base|absRoot|outDir|ctxDir|BASE_DIR|ROOT_DIR|PROJECT_ROOT|REPO_ROOT)$/;
const CODE_ENV_VAR_RE = /\b(?:process\.env\.([A-Z][A-Z0-9_]{3,})|import\.meta\.env\.([A-Z][A-Z0-9_]{3,})|env\?\.([A-Z][A-Z0-9_]{3,})|process\.env\[["']([A-Z][A-Z0-9_]{3,})["']\]|os\.environ(?:\.get)?\s*[\[(]\s*["']([A-Z][A-Z0-9_]{3,})["']|os\.(?:getenv|Getenv|LookupEnv)\s*\(\s*["']([A-Z][A-Z0-9_]{3,})["']|env::var\s*\(\s*["']([A-Z][A-Z0-9_]{3,})["'])/g;
const CODE_ENV_EXPR_RE = /\b(?:process\.env|import\.meta\.env|env\?\.|env)\s*\[\s*([A-Za-z_]\w*(?:\(\))?)\s*\]|\b(?:os\.environ(?:\.get)?\s*[\[(]|os\.(?:getenv|Getenv|LookupEnv)\s*\(|env::var\s*\()\s*([A-Za-z_]\w*(?:\(\))?)/g;
export const GENERIC_ENV_VARS = new Set([
    "NODE_ENV", "PATH", "HOME", "USER", "PORT", "HOST", "DEBUG", "TMPDIR", "SHELL", "TERM", "LANG",
    "LOG_LEVEL", "API_KEY", "DATABASE_URL", "SECRET_KEY", "PUBLIC_URL", "BASE_URL", "AUTH_TOKEN",
    "ACCESS_TOKEN", "GITHUB_TOKEN", "GITHUB_ACTIONS", "GITHUB_WORKSPACE", "GITHUB_SHA", "GITHUB_REF",
    "CI_COMMIT_SHA", "PYTHONUNBUFFERED", "PYTHONPATH", "GOPATH", "CARGO_HOME", "RUST_LOG",
    "NO_COLOR", "FORCE_COLOR", "TERM_PROGRAM", "EDITOR", "VISUAL", "XDG_CONFIG_HOME", "XDG_CACHE_HOME",
]);
const GENERIC_CLI_FLAGS = new Set([
    "--help", "--version", "--verbose", "--quiet", "--debug", "--silent", "--color", "--no-color",
    "--stdin", "--stdout", "--stderr", "--watch", "--dev", "--prod", "--save", "--save-dev",
    "--global", "--frozen-lockfile", "--no-cache",
]);
const ENV_CONTRACT_ARTIFACT_RE = /(?:^|\/)(?:\.env(?:\.[^/]+)?|docker-compose[^/]*\.ya?ml|compose[^/]*\.ya?ml|\.github\/workflows\/[^/]+\.ya?ml)$/i;
const DOCKERFILE_BASENAME_RE = /(?:^|\/)dockerfile(?:\.[^/]+)?$/i;
const CLI_FLAG_LITERAL_RE = /["'`](--[a-z][a-z0-9-]{2,40})(?:["'`=\s<\[])/g;
const I18N_T_CALL_RE = /(?<![A-Za-z0-9_$])(?:i18n\.t|\$?t|translate)\s*\(\s*(["'`][^"'`\n]{3,160}["'`]|[A-Za-z_]\w*)/g;
const I18N_FMT_MSG_RE = /\bformatMessage\s*\(\s*\{[^}\n]{0,120}\bid\s*:\s*["'`]([A-Za-z0-9_.-]{3,120})["'`]/g;
const JSON_SCHEMA_REF_RE = /["'`]([^"'\n]{2,160}\.schema\.json|(?:[^"'\n]*\/)?schemas?\/[A-Za-z0-9_.-]+\.json)["'`]/gi;
const SCHEMA_CODE_EXT_RE = /\.(?:graphql|gql|proto)$/i;
const IO_CALL_RE = /\b(?:(?:fs\.)?(?:promises\.)?(?:readFileSync|writeFileSync|appendFileSync|copyFileSync|readFile|writeFile|createReadStream|createWriteStream|readdirSync|readdir|existsSync|chmodSync|symlinkSync)|Bun\.file|Bun\.write|os\.(?:ReadFile|Open|WriteFile|ReadDir)|ioutil\.ReadFile|(?:std::)?fs::(?:read_to_string|read_dir|read|write)|File\.(?:read|open|write)|IO\.read|file_get_contents|file_put_contents|fopen|scandir|os\.listdir|open|Path)\s*\(\s*(?:(?:path\.)?(?:join|resolve)\s*\(\s*(?:__dirname|import\.meta\.dirname|root|repoRoot|baseDir|pkgRoot)\s*,\s*)?(?:["']([^"'\n]+)["']|([A-Za-z_][A-Za-z0-9_]*))/g;
const IO_CALL_QUICK_RE = /\b(?:readFileSync|writeFileSync|appendFileSync|copyFileSync|readFile|writeFile|createReadStream|createWriteStream|readdirSync|readdir|existsSync|chmodSync|symlinkSync|Bun\.file|Bun\.write|ReadFile|Open|WriteFile|ReadDir|read_to_string|read_dir|read|write|file_get_contents|file_put_contents|fopen|scandir|listdir|open|Path)\s*\(/;
const DIR_CALL_RE = /\b(?:readdirSync|readdir|ReadDir|read_dir|listdir|scandir)\b/;
const PATH_PARENT_RE = /\bPath\s*\([^)]*\)(?:\.parent)*\s*\/\s*["']([^"'\n]+)["']/g;
const DIR_GLOB_RE = /\bDir\.glob\s*\(\s*["']([^"'\n]+)["']/g;
const GLOB_CHAR_RE = /[*?[\]]/;

const DOC_AT_TAG_RE = /@(?:within|see)\s+(?:\{@link\s+)?([^\s}\]]+)/g;
const DOC_LINK_TAG_RE = /\{@link\s+([^\s}|]+)\}/g;
const DOC_MD_LINK_RE = /\[[^\]\n]+\]\(([^)\s]+)\)/g;
const DOC_URL_SUFFIXES = [".md", ".mdx", "/index.md"];
const DOC_EXTS = new Set([".md", ".mdx", ".rst", ".adoc"]);

const camelToDataAttr = (camel) => {
    const kebab = camel ? camel.replace(/([A-Z])/g, "-$1").toLowerCase() : "";
    return kebab.length >= 2 ? `data-${kebab}` : null;
};

const DOM_DATA_MATCHERS = [
    ["[data-", /\[\s*(data-[a-z][a-z0-9-]*)(?:\s*[~|^$*]?=|\s*\])/gi, (s) => s.toLowerCase(), "html_data_mount"],
    ["Attribute", /\b(?:get|has|set|remove)Attribute\s*\(\s*["'](data-[a-z][a-z0-9-]*)["']/gi, (s) => s.toLowerCase(), "html_data_mount"],
    ["dataset", /\bdataset\s*(?:\?\.|\.)\s*([a-zA-Z_][a-zA-Z0-9_]*)\b/g, camelToDataAttr, "html_dataset_mount"],
    ["dataset", /\bdataset\s*\[\s*["']([a-zA-Z_][a-zA-Z0-9_-]*)["']\s*\]/g, (s) => (s.startsWith("data-") ? s.toLowerCase() : camelToDataAttr(s)), "html_dataset_mount"],
];
const DOM_ID_MATCHERS = [
    ["getElementById", /\bgetElementById\s*\(\s*["']([A-Za-z][A-Za-z0-9_-]{3,})["']\s*\)/g],
    ["querySelector", /\bquerySelector(?:All)?\s*\(\s*["'][^"']*#([A-Za-z][A-Za-z0-9_-]{3,})\b[^"']*["']/g],
];

export function emitDomMountLinksForCodeFile(state, codeRel, content) {
    const hasData = Boolean(state.htmlDataMounts?.size);
    const hasId = Boolean(state.htmlIdMounts?.size);
    if ((!hasData && !hasId) || !JS_TS_WEB_EXT_RE.test(codeRel)) return;
    const mayData = hasData && (content.includes("data-") || content.includes("dataset") || content.includes("Attribute"));
    const mayId = hasId && (content.includes("getElementById") || content.includes("querySelector"));
    if (!mayData && !mayId) return;

    const emitAnchors = (map, key, rawRef, refKind) => {
        const anchors = key ? map.get(key) : null;
        if (!anchors) return;
        for (const a of anchors) {
            if (a.file !== codeRel) recordLink(state, a.file, codeRel, "mount_link", "extracted", a.line, rawRef, refKind);
        }
    };
    for (const line of content.split(/\r?\n/)) {
        if (mayData) {
            for (const [guard, re, toKey, refKind] of DOM_DATA_MATCHERS) {
                if (!line.includes(guard)) continue;
                for (const m of line.matchAll(re)) {
                    const key = toKey(m[1]);
                    emitAnchors(state.htmlDataMounts, key, key, refKind);
                }
            }
        }
        if (mayId) {
            for (const [guard, re] of DOM_ID_MATCHERS) {
                if (!line.includes(guard)) continue;
                for (const m of line.matchAll(re)) emitAnchors(state.htmlIdMounts, m[1], `#${m[1]}`, "html_id_mount");
            }
        }
    }
}

function resolveVerifiedRepoTarget(state, sourceRel, sourceDir, rawPath, opts = {}) {
    if (!rawPath || typeof rawPath !== "string") return null;
    const clean = rawPath.trim().replace(/\\/g, "/");
    if (!clean || clean.startsWith("http://") || clean.startsWith("https://") || clean.startsWith("/") || clean.includes("${")) return null;
    if ((!opts.allowGlob && clean.includes("*")) || (!opts.allowDir && !clean.includes("/") && !KNOWN_FILE_EXT_RE.test(clean))) return null;

    const localNorm = sourceDir ? normalizeRepoRelPath(sourceDir, clean, false) : null;
    const repoNorm = normalizeRepoRelPath("", clean, true);
    const hit = (localNorm && localNorm !== sourceRel ? resolveDiskOrCodeTarget(state, localNorm) : null)
        ?? (repoNorm && repoNorm !== sourceRel ? resolveDiskOrCodeTarget(state, repoNorm) : null);
    return hit && (opts.allowDir || hit.kind !== "dir") ? hit : null;
}

function resolveGlobRepoTargets(state, sourceRel, sourceDir, rawGlob) {
    const clean = String(rawGlob || "").trim().replace(/\\/g, "/");
    if (!clean || clean.startsWith("http://") || clean.startsWith("https://") || clean.includes("${"))
        return { dirTarget: null, fileTargets: [] };
    const prefixRaw = clean.split(/[*?[\]{}]/)[0].replace(/\/+$/, "");
    const dirHit = prefixRaw && prefixRaw !== "." ? resolveVerifiedRepoTarget(state, sourceRel, sourceDir, prefixRaw, { allowDir: true }) : null;
    const joined = clean.startsWith("/")
        ? clean.replace(/^\/+/, "")
        : (sourceDir ? posix.normalize(posix.join(sourceDir, clean)) : posix.normalize(clean)).replace(/^\.\//, "");
    const fileTargets = [];
    if (joined && joined !== ".." && !joined.startsWith("../") && !joined.startsWith("..\\") && state.repoFileSet) {
        const rx = globToRegExp(joined);
        for (const f of state.repoFileSet) {
            if (f !== sourceRel && rx.test(f)) fileTargets.push(f);
        }
        if (fileTargets.length > 1) fileTargets.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        if (fileTargets.length > MAX_GLOB_EXPAND_TARGETS) fileTargets.length = MAX_GLOB_EXPAND_TARGETS;
    }
    return { dirTarget: dirHit?.kind === "dir" ? dirHit.target : null, fileTargets };
}

function extractMultiArgPathJoins(line, constMap) {
    let out = null;
    MULTI_ARG_PATH_JOIN_RE.lastIndex = 0;
    let m;
    while ((m = MULTI_ARG_PATH_JOIN_RE.exec(line)) !== null) {
        const parts = m[1].split(",").map((s) => s.trim()).filter(Boolean);
        if (parts.length < 2 || parts.length > 5) continue;
        const segs = [];
        let valid = true;
        for (let pi = 0; pi < parts.length; pi++) {
            const tok = parts[pi];
            if (pi === 0 && PATH_JOIN_BASE_IDENT_RE.test(tok)) continue;
            const lit = /^["']([^"'\n]{1,120})["']$/.exec(tok);
            const seg = lit ? lit[1] : (/^[A-Za-z_][A-Za-z0-9_]*$/.test(tok) ? constMap.get(tok) : null);
            if (!seg) { valid = false; break; }
            segs.push(seg);
        }
        if (!valid || segs.length < 2) continue;
        const joined = segs.join("/").replace(/\/+/g, "/");
        if (KNOWN_FILE_EXT_RE.test(joined)) (out ??= []).push({ raw: joined, refKind: "code_path_join", nonCodeOnly: true });
    }
    return out;
}

function extractFileIoTargetsOnLine(line, constMap, flags) {
    const hasParen = line.includes("(");
    const mayGoEmbed = flags ? flags.hasGoEmbed : line.includes("go:embed");
    if (!hasParen && !mayGoEmbed) return null;

    let out = null;

    if (hasParen && (!flags || flags.hasRustInclude)
        && (line.includes("include_str!") || line.includes("include_bytes!") || line.includes("include!("))) {
        for (const m of line.matchAll(RUST_INCLUDE_STD_RE)) (out ??= []).push({ raw: m[1], refKind: "rust_include" });
        for (const m of line.matchAll(RUST_INCLUDE_RAW_RE)) (out ??= []).push({ raw: m[2], refKind: "rust_include" });
    }
    if (mayGoEmbed && line.includes("go:embed")) {
        const goEmbed = GO_EMBED_LINE_RE.exec(line);
        if (goEmbed) {
            for (const tok of goEmbed[1].trim().split(/\s+/)) {
                const clean = tok.replace(/^all:/, "").replace(/^["']|["']$/g, "");
                if (clean) (out ??= []).push({ raw: clean, refKind: "go_embed", isGlob: GLOB_CHAR_RE.test(clean), allowDir: true });
            }
        }
    }
    if (hasParen && (!flags || flags.hasDynLoader)) {
        if (line.includes("import.meta.glob") || line.includes("require.context")) {
            for (const m of line.matchAll(DYN_LOADER_RE)) {
                const spec = m[2].trim();
                const isRec = m[1] === "import.meta.glob" ? spec.includes("**") : /,\s*true\b/.test(line.slice(m.index));
                (out ??= []).push({ raw: spec, refKind: isRec ? "dynamic_loader_recursive" : "dynamic_loader", isGlob: GLOB_CHAR_RE.test(spec), allowDir: true });
            }
        }
        if (line.includes("import.meta.url")) {
            for (const m of line.matchAll(IMPORT_META_URL_RE)) (out ??= []).push({ raw: m[1], refKind: "code_io", nonCodeOnly: true });
        }
    }
    if (hasParen && (!flags || flags.hasIoCall) && IO_CALL_QUICK_RE.test(line)) {
        IO_CALL_RE.lastIndex = 0;
        let m;
        while ((m = IO_CALL_RE.exec(line)) !== null) {
            const isDir = DIR_CALL_RE.test(m[0]);
            const raw = m[1] || (m[2] && constMap.get(m[2]));
            if (raw) (out ??= []).push({ raw, refKind: isDir ? "code_dir_io" : "code_io", allowDir: isDir });
        }
    }
    if (hasParen && (!flags || flags.hasPathParent) && line.includes("Path(") && line.includes("/")) {
        for (const m of line.matchAll(PATH_PARENT_RE)) (out ??= []).push({ raw: m[1], refKind: "code_io", allowDir: false });
    }
    if (hasParen && (!flags || flags.hasDirGlob) && line.includes("Dir.glob")) {
        for (const m of line.matchAll(DIR_GLOB_RE)) (out ??= []).push({ raw: m[1], refKind: "code_dir_io", isGlob: GLOB_CHAR_RE.test(m[1]), allowDir: true });
    }
    if (hasParen && (!flags || flags.hasPathJoin) && (line.includes("join(") || line.includes("resolve(") || line.includes("Join("))) {
        const joinedTargets = extractMultiArgPathJoins(line, constMap);
        if (joinedTargets) (out ??= []).push(...joinedTargets);
    }
    return out;
}

function resolveDocUrlAgainstSites(state, url) {
    if (!state.docsSites?.length) return null;
    const cleanUrl = url.split("#")[0].split("?")[0].replace(/\/+$/, "");
    for (const site of state.docsSites) {
        for (const prefix of site.siteUrls || []) {
            if (!cleanUrl.startsWith(prefix)) continue;
            const sub = cleanUrl.slice(prefix.length).replace(/^\/+/, "");
            const baseRel = sub ? normalizeRepoRelPath(site.rootDir, sub, false) : null;
            const hit = baseRel ? tryResolveWithSuffixes(state, baseRel, DOC_URL_SUFFIXES, false) : null;
            if (hit && hit.kind !== "dir") return hit.target;
        }
    }
    return null;
}

function extractDocCommentLinksOnLine(state, sourceRel, sourceDir, trimmed, lineNum) {
    const resolveSym = (rawSym) => {
        const clean = rawSym.trim().replace(/[.,;:)>`]+$/, "");
        if (!clean || clean.length > 80) return null;
        if (clean.includes(".") || clean.includes("#")) {
            const hit = state.uniqueOwnerMember.get(clean.replace("#", "."));
            if (hit && hit.path !== sourceRel) return hit.id;
        }
        const sym = resolveUniqueSymbol(state, clean);
        return sym && sym.path !== sourceRel ? sym.id : null;
    };
    const emitDoc = (target, rawRef, refKind) => {
        if (target && target !== sourceRel) recordLink(state, sourceRel, target, "doc_link", "inferred", lineNum, rawRef, refKind);
    };
    for (const m of trimmed.matchAll(DOC_AT_TAG_RE)) {
        const raw = m[1].trim();
        const target = (raw.includes("/") || /\.(?:md|mdx)$/i.test(raw))
            ? resolveVerifiedRepoTarget(state, sourceRel, sourceDir, raw)?.target
            : resolveSym(raw);
        emitDoc(target, raw, "doc_comment");
    }
    for (const m of trimmed.matchAll(DOC_LINK_TAG_RE)) emitDoc(resolveSym(m[1]), m[1], "doc_comment");
    if (!trimmed.includes("](")) return;
    for (const m of trimmed.matchAll(DOC_MD_LINK_RE)) {
        const raw = m[1].trim();
        if (/^https?:\/\//i.test(raw)) emitDoc(resolveDocUrlAgainstSites(state, raw), raw, "doc_comment_url");
        else if (/\.(?:md|mdx)(?:#|$)/i.test(raw)) emitDoc(resolveVerifiedRepoTarget(state, sourceRel, sourceDir, raw.split("#")[0])?.target, raw, "doc_comment");
    }
}

export function scanSingleSourceForArtifactLinks(state, sourceRel, content, opts = {}) {
    if (!content || !hasCodeArtifactFastIndicator(content)) return;
    const flags = {
        hasRustInclude: content.includes("include_str!") || content.includes("include_bytes!") || content.includes("include!("),
        hasGoEmbed: content.includes("go:embed"),
        hasDynLoader: content.includes("import.meta.glob") || content.includes("require.context") || content.includes("import.meta.url"),
        hasPathParent: content.includes("Path("),
        hasDirGlob: content.includes("Dir.glob"),
        hasPathJoin: content.includes("path.join(") || content.includes("path.resolve(") || content.includes("filepath.Join(")
            || /(?<![A-Za-z0-9_$.])(?:join|resolve)\s*\(/.test(content),
        hasIoCall: IO_CALL_QUICK_RE.test(content),
    };
    const hasAnyFileIo = flags.hasRustInclude || flags.hasGoEmbed || flags.hasDynLoader || flags.hasPathParent || flags.hasDirGlob || flags.hasPathJoin || flags.hasIoCall;
    const hasDocIndicators = content.includes("@within") || content.includes("@see") || content.includes("@link") || content.includes("](");
    if (!hasAnyFileIo && !hasDocIndicators) return;

    const lines = content.split(/\r?\n/);
    const sourceDir = dirnameRel(sourceRel);
    const constMap = new Map();
    if (flags.hasIoCall) {
        for (const line of lines) {
            if (!line.includes("=") || (!line.includes('"') && !line.includes("'"))) continue;
            const m = CONST_PATH_RE.exec(line);
            const val = m?.[2].trim();
            if (val && (val.includes("/") || KNOWN_FILE_EXT_RE.test(val))) constMap.set(m[1], val);
        }
    }
    const isWf = Boolean(opts.isWorkflowScript);
    const emitIo = (target, io, lineNum) => {
        if (!target || target === sourceRel || (io.nonCodeOnly && state.codeFilePaths.has(target))) return;
        const rel = isWf ? "workflow_link" : (DOC_EXTS.has(extname(target).toLowerCase()) ? "doc_link" : "asset_link");
        recordLink(state, sourceRel, target, rel, "extracted", lineNum, io.raw, isWf ? "script_io" : io.refKind);
    };

    let blockCommentClose = null;
    for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i];
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        let openClose = null;
        if (!blockCommentClose) {
            if (trimmed.startsWith("/*")) openClose = "*/";
            else if (trimmed.startsWith("--[[")) openClose = "]]";
            else if (sourceRel.endsWith(".py") && trimmed.startsWith('"""')) openClose = '"""';
            else if (sourceRel.endsWith(".py") && trimmed.startsWith("'''")) openClose = "'''";
        }
        const onComment = Boolean(blockCommentClose) || /^(?:\/\/|\/\*|\*|--|#|"""|''')/.test(trimmed);

        const targets = hasAnyFileIo ? extractFileIoTargetsOnLine(rawLine, constMap, flags) : null;
        for (let t = 0; targets && t < targets.length; t++) {
            const io = targets[t];
            if (!io.isGlob) {
                const hit = resolveVerifiedRepoTarget(state, sourceRel, sourceDir, io.raw, { allowDir: Boolean(io.allowDir) });
                if (hit) emitIo(hit.target, io, i + 1);
                continue;
            }
            const { dirTarget, fileTargets } = resolveGlobRepoTargets(state, sourceRel, sourceDir, io.raw);
            if (dirTarget) emitIo(dirTarget, io, i + 1);
            for (const ft of fileTargets) emitIo(ft, io, i + 1);
        }
        if (hasDocIndicators && onComment) extractDocCommentLinksOnLine(state, sourceRel, sourceDir, trimmed, i + 1);
        if (blockCommentClose) {
            if (trimmed.includes(blockCommentClose)) blockCommentClose = null;
        } else if (openClose) {
            const rest = trimmed.slice(openClose === "*/" ? 2 : openClose === "]]" ? 4 : 3);
            if (!rest.includes(openClose)) blockCommentClose = openClose;
        }
    }
}

export function resolvePreferredOwners(fileSet, maxOwners = 3) {
    if (!fileSet || fileSet.size === 0) return [];
    const nonTest = [];
    const all = [];
    for (const f of fileSet) {
        all.push(f);
        if (!isTestPath(f)) nonTest.push(f);
    }
    const chosen = nonTest.length > 0 ? nonTest : all;
    if (chosen.length === 0 || chosen.length > maxOwners) return [];
    return chosen.sort(compareUtf16);
}

function hasEnvVarIndicator(content) {
    return Boolean(content && (
        content.includes("process.env") || content.includes("import.meta.env")
        || content.includes("env?.") || content.includes("env[")
        || content.includes("os.environ") || content.includes("getenv")
        || content.includes("Getenv") || content.includes("LookupEnv")
        || content.includes("env::var")
    ));
}

function hasCliFlagIndicator(content) {
    if (!content || (!content.includes('"--') && !content.includes("'--") && !content.includes("`--"))) return false;
    return /["'`]--[a-z][a-z0-9-]{2,40}(?:["'`=\s<\[])/.test(content);
}

function hasI18nCallIndicator(content) {
    if (!content || (!content.includes("t(") && !content.includes("translate(") && !content.includes("formatMessage"))) return false;
    return content.includes("formatMessage")
        || /(?:^|[^A-Za-z0-9_$])(?:i18n\.t|\$?t|translate)\s*\(\s*(?:["'`]|[A-Za-z_]\w*)/.test(content);
}

function hasSchemaContractIndicator(relPath, content) {
    if (relPath && /\.(?:sql|prisma|graphql|gql|proto)$/i.test(relPath)) return true;
    if (!content) return false;
    if (
        content.includes(".schema.json")
        || content.includes("schemas/")
        || content.includes("schema/")
        || content.includes("openapi")
        || content.includes("swagger")
    ) return true;
    JSON_SCHEMA_REF_RE.lastIndex = 0;
    return content.includes(".json") && JSON_SCHEMA_REF_RE.test(content);
}

export function hasAnyCrossFileArtifactIndicator(relPath, content) {
    if (!content) return false;
    return hasHttpRouteIndicator(content)
        || hasEventBusIndicator(content)
        || hasSqlSchemaIndicator(content)
        || hasEnvVarIndicator(content)
        || hasCliFlagIndicator(content)
        || hasI18nCallIndicator(content)
        || hasSchemaContractIndicator(relPath, content);
}

const COMPOSED_ENV_KEY_RE = /^[A-Z][A-Z0-9]*_[A-Z0-9_]{2,}$/;

function collectCodeEnvVars(envOwners, relPath, content, consts = null) {
    const isPy = /\.pyi?$/i.test(relPath);
    const addOwner = (key) => {
        if (!key || GENERIC_ENV_VARS.has(key) || !key.includes("_")) return;
        let set = envOwners.get(key);
        if (!set) envOwners.set(key, (set = new Set()));
        if (set.size <= 8) set.add(relPath);
    };
    if (content.includes("env") || content.includes("Env") || content.includes("environ")) {
        CODE_ENV_VAR_RE.lastIndex = 0;
        let m;
        while ((m = CODE_ENV_VAR_RE.exec(content)) !== null) {
            addOwner(m[1] || m[2] || m[3] || m[4] || m[5] || m[6] || m[7]);
        }
        if (consts && consts.size > 0) {
            CODE_ENV_EXPR_RE.lastIndex = 0;
            while ((m = CODE_ENV_EXPR_RE.exec(content)) !== null) {
                const resolved = resolveExprValue(m[1] || m[2], consts, isPy);
                if (typeof resolved === "string" && COMPOSED_ENV_KEY_RE.test(resolved)) addOwner(resolved);
            }
        }
    }
}

function collectCodeCliFlags(cliFlags, relPath, content) {
    if (!hasCliFlagIndicator(content)) return;
    CLI_FLAG_LITERAL_RE.lastIndex = 0;
    let m;
    while ((m = CLI_FLAG_LITERAL_RE.exec(content)) !== null) {
        const flag = m[1];
        if (!flag || GENERIC_CLI_FLAGS.has(flag)) continue;
        let set = cliFlags.get(flag);
        if (!set) cliFlags.set(flag, (set = new Set()));
        if (set.size <= 8) set.add(relPath);
    }
}

function collectCodeI18nCalls(i18nCalls, relPath, content, consts = null) {
    if (!hasI18nCallIndicator(content)) return;
    const isPy = /\.pyi?$/i.test(relPath);
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.includes("(")) continue;
        const record = (key) => {
            if (!key || (!key.includes(".") && key.length < 8)) return;
            let list = i18nCalls.get(key);
            if (!list) i18nCalls.set(key, (list = []));
            if (list.length < 24 && !list.some((x) => x.relPath === relPath && x.line === i + 1)) {
                list.push({ relPath, line: i + 1 });
            }
        };
        if (line.includes("t(") || line.includes("translate(")) {
            I18N_T_CALL_RE.lastIndex = 0;
            let m;
            while ((m = I18N_T_CALL_RE.exec(line)) !== null) {
                const resolved = resolveExprValue(m[1], consts, isPy);
                if (resolved && /^[A-Za-z0-9_.-]{3,120}$/.test(resolved)) record(resolved);
            }
        }
        if (line.includes("formatMessage")) {
            I18N_FMT_MSG_RE.lastIndex = 0;
            let m;
            while ((m = I18N_FMT_MSG_RE.exec(line)) !== null) record(m[1]);
        }
    }
}

function collectCodeJsonSchemaRefs(schemaRefs, relPath, content) {
    if (!content.includes(".schema.json") && !content.includes("schema")) return;
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.includes(".json")) continue;
        JSON_SCHEMA_REF_RE.lastIndex = 0;
        let m;
        while ((m = JSON_SCHEMA_REF_RE.exec(line)) !== null) {
            const raw = m[1].trim();
            if (!raw || raw.includes("://") || hasExternalSchemeOrPlaceholder(raw)) continue;
            const base = posix.basename(raw.replace(/\\/g, "/")).toLowerCase();
            if (!base) continue;
            let list = schemaRefs.get(base);
            if (!list) schemaRefs.set(base, (list = []));
            if (list.length < 24 && !list.some((x) => x.relPath === relPath && x.line === i + 1 && x.raw === raw)) {
                list.push({ relPath, line: i + 1, raw });
            }
        }
    }
}

function emitEnvContractLinksForArtifacts(state, artifactFiles, envOwners) {
    const specificKeys = new Set();
    for (const [key, files] of envOwners) {
        if (resolvePreferredOwners(files, 3).length > 0) specificKeys.add(key);
    }
    if (specificKeys.size === 0) return;
    const envTokenRe = /\b[A-Z][A-Z0-9_]{3,}\b/g;
    for (const af of artifactFiles) {
        if (typeof af.content !== "string" || !af.content || DOCKERFILE_BASENAME_RE.test(af.relPath)) continue;
        const isEnvArtifact = ENV_CONTRACT_ARTIFACT_RE.test(af.relPath);
        const isEligibleKind = isEnvArtifact || af.kind === "workflow" || af.kind === "config" || af.kind === "manifest" || af.kind === "doc";
        if (!isEligibleKind) continue;
        const rel = af.kind === "workflow" ? "workflow_link" : (af.kind === "doc" && !isEnvArtifact ? "doc_link" : "schema_link");
        const emittedKeys = new Set();
        const parsedEnvKeys = af.kind !== "doc" ? extractArtifactEnvKeys(af.content) : null;
        if (parsedEnvKeys && parsedEnvKeys.size > 0) {
            for (const [key, siteLine] of parsedEnvKeys) {
                if (!specificKeys.has(key)) continue;
                emittedKeys.add(key);
                for (const codeRel of resolvePreferredOwners(envOwners.get(key), 3)) {
                    recordLink(state, af.relPath, codeRel, rel, "inferred", siteLine, key, "env_contract");
                }
            }
        }
        // Single O(artifactChars) tokenization pass to catch shell $VAR / prose mentions without O(artifacts * keys) scanning.
        const lines = af.content.split(/\r?\n/);
        const firstLineByKey = new Map();
        for (let li = 0; li < lines.length; li++) {
            const line = lines[li];
            if (!line || !line.includes("_")) continue;
            envTokenRe.lastIndex = 0;
            let m;
            while ((m = envTokenRe.exec(line)) !== null) {
                const tok = m[0];
                if (!emittedKeys.has(tok) && !firstLineByKey.has(tok) && specificKeys.has(tok)) {
                    firstLineByKey.set(tok, li + 1);
                }
            }
        }
        if (firstLineByKey.size === 0) continue;
        for (const key of [...firstLineByKey.keys()].sort(compareUtf16)) {
            const siteLine = firstLineByKey.get(key);
            for (const codeRel of resolvePreferredOwners(envOwners.get(key), 3)) {
                recordLink(state, af.relPath, codeRel, rel, "inferred", siteLine, key, "env_contract");
            }
        }
    }
}

export const ROUTE_CALL_RE = /(?:\b(fetcher|fetch|axios\.(get|post|put|patch|delete|request)|got(?:\.(get|post|put|patch|delete))?|http\.(Get|Post|NewRequest)|requests\.(get|post|put|patch|delete)|httpx\.(get|post|put|patch|delete)|client\.(get|post|put|patch|delete)|request)\s*\(\s*(?:["'`]([A-Z]+)["'`]\s*,\s*)?(["'`][^"'`\n]{4,180}["'`]|[A-Za-z_]\w*))/g;
const FETCH_METHOD_OPT_RE = /\bmethod\s*:\s*["'`](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)["'`]/i;
const PY_ROUTE_METHODS_RE = /\bmethods\s*=\s*[\[(]([^\]\)\n]{2,80})[\])]/;

function extractPyRouteMethods(line) {
    const mm = PY_ROUTE_METHODS_RE.exec(line);
    if (!mm) return [];
    return [...mm[1].matchAll(/["']([A-Za-z]+)["']/g)].map((x) => normalizeHttpMethod(x[1])).filter(Boolean);
}

function scanFetchMethodInWindow(lines, startLineIdx, startCol) {
    let depth = 0, seenOpen = false;
    const endLine = Math.min(lines.length, startLineIdx + 7);
    for (let li = startLineIdx; li < endLine; li++) {
        const seg = li === startLineIdx ? lines[li].slice(startCol) : lines[li];
        const mm = FETCH_METHOD_OPT_RE.exec(seg);
        if (mm) return normalizeHttpMethod(mm[1]);
        for (let ci = 0; ci < seg.length; ci++) {
            const ch = seg[ci];
            if (ch === "(") { depth++; seenOpen = true; }
            else if (ch === ")" && seenOpen) { depth--; if (depth === 0) return null; }
        }
    }
    return null;
}

export function normalizeRouteLiteral(raw) {
    return normalizeRoutePath(raw);
}

export function hasHttpRouteIndicator(content) {
    return Boolean(content && /(?:\/api\/|\/v\d+\/|\.route\(|HandleFunc\(|@(?:app|router|bp|blueprint)\.|(?:\.(?:get|post|put|patch|delete|del|all|handle|GET|POST|PUT|PATCH|DELETE)\s*\(\s*["'`]\/)|fetch(?:er)?\(|axios\.|got(?:\.\w+)?\(|superagent\.|ky\.|requests\.|httpx\.|http\.NewRequest\()/.test(content));
}

export function collectHttpRoutes(routeDefs, routeCalls, relPath, content, opts = null) {
    const mounted = opts?.mountedPrefixes?.get(relPath);
    const consts = opts?.consts ?? null;
    const routeDefsByMethod = opts?.routeDefsByMethod ?? null;
    const routeDefsAny = opts?.routeDefsAny ?? null;
    if (!mounted?.size && !hasHttpRouteIndicator(content)) return;
    const isPy = /\.pyi?$/i.test(relPath);
    const addToSet = (map, key) => {
        let set = map.get(key);
        if (!set) map.set(key, (set = new Set()));
        if (set.size <= 3) set.add(relPath);
    };
    const addDef = (rawPath, methods) => {
        const norm = normalizeRouteLiteral(rawPath);
        if (!norm || norm.split("/").filter(Boolean).length < 2) return;
        addToSet(routeDefs, norm);
        const list = Array.isArray(methods) ? methods.filter(Boolean) : (methods ? [methods] : []);
        if (list.length === 0) {
            if (routeDefsAny) addToSet(routeDefsAny, norm);
        } else if (routeDefsByMethod) {
            for (const meth of list) {
                const mk = routeMethodKey(meth, norm);
                if (mk) addToSet(routeDefsByMethod, mk);
            }
        }
    };
    const addCall = (rawPath, line, method) => {
        const origin = /^https?:\/\/[^/]+/.exec(rawPath)?.[0] ?? "", stripped = String(rawPath || "").slice(origin.length);
        const norm = normalizeRouteLiteral(stripped);
        if (!norm || norm.split("/").filter(Boolean).length < 2) return;
        let list = routeCalls.get(norm);
        if (!list) routeCalls.set(norm, (list = []));
        if (list.length < 24) list.push({ relPath, line, raw: stripped, origin, method: normalizeHttpMethod(method) });
    };
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const callRanges = [];
        ROUTE_CALL_RE.lastIndex = 0;
        let m;
        while ((m = ROUTE_CALL_RE.exec(line)) !== null) {
            callRanges.push([m.index, m.index + m[0].length]);
            const callee = m[1] || "";
            const isFetch = callee === "fetch" || callee === "fetcher";
            const explicitMethod = [m[2], m[3], m[4], m[5], m[6], m[7], m[8]]
                .map(normalizeHttpMethod)
                .find(Boolean) ?? null;
            const winMethod = explicitMethod ?? scanFetchMethodInWindow(lines, i, m.index);
            const method = winMethod ?? (isFetch ? "GET" : null);
            const resolved = resolveExprValue(m[9], consts, isPy);
            if (resolved && resolved.includes("/")) addCall(resolved, i + 1, method);
        }
        for (const def of matchRouteDefsOnLine(line, isPy)) {
            if (callRanges.some(([s, e]) => def.index >= s && def.index < e)) continue;
            let methods = def.methods.length > 0 ? [...def.methods] : (isPy ? extractPyRouteMethods(line) : []);
            if (def.verb === "route" && !isPy && methods.length === 0) {
                for (let li = i + 1; li < Math.min(lines.length, i + 5); li++) {
                    const nextTrim = lines[li].trim();
                    if (!nextTrim.startsWith(".")) break;
                    for (const cm of nextTrim.matchAll(/\.\s*(get|post|put|patch|delete|del|all|GET|POST|PUT|PATCH|DELETE)\s*\(/g)) {
                        const nm = normalizeHttpMethod(cm[1]);
                        if (nm && !methods.includes(nm)) methods.push(nm);
                    }
                }
            }
            addDef(def.path, methods);
            if (mounted?.size) {
                for (const pfx of mounted) addDef(`${pfx}${def.path.startsWith("/") ? def.path : `/${def.path}`}`, methods);
            }
        }
    }
}

export function emitHttpRouteLinks(state, routeDefs, routeCalls, routeDefsByMethod = null, routeDefsAny = null) {
    for (const [normRoute, calls] of routeCalls) {
        const fallbackHandlers = routeDefs.get(normRoute);
        const anyHandlers = routeDefsAny?.get(normRoute) ?? null;
        for (const call of calls) {
            let handlers;
            let usedMethod = false;
            if (call.method && routeDefsByMethod) {
                const mk = routeMethodKey(call.method, normRoute);
                const mHandlers = mk ? routeDefsByMethod.get(mk) : null;
                if (mHandlers && mHandlers.size > 0 && mHandlers.size <= 2) {
                    handlers = mHandlers;
                    usedMethod = true;
                } else {
                    // Only fall back to method-agnostic handlers (never cross-link POST to GET-only).
                    handlers = routeDefsAny ? anyHandlers : fallbackHandlers;
                }
            } else {
                handlers = fallbackHandlers;
            }
            if (!handlers || handlers.size === 0 || handlers.size > 2) continue;
            const rawRef = usedMethod ? `${call.method} ${call.raw}` : call.raw;
            for (const handlerRel of handlers) {
                if (handlerRel === call.relPath) continue;
                recordLink(state, call.relPath, handlerRel, "mount_link", "extracted", call.line, rawRef, "http_route");
            }
        }
    }
}

function emitGatewayRouteLinksForArtifacts(state, artifactFiles, routeDefs) {
    if (!routeDefs || routeDefs.size === 0) return;
    for (const af of artifactFiles) {
        if (typeof af.content !== "string" || !/\.conf$/i.test(af.relPath) || !af.content.includes("location")) continue;
        for (const { norm, raw, line } of extractGatewayRoutes(af.content)) {
            const handlers = routeDefs.get(norm);
            if (!handlers || handlers.size === 0 || handlers.size > 3) continue;
            for (const handlerRel of handlers) {
                recordLink(state, af.relPath, handlerRel, "mount_link", "extracted", line, raw, "gateway_route");
            }
        }
    }
}

const EVENT_EMIT_RE = /\.(?:emit|publish|dispatch|trigger|add)\s*\(\s*(["'`][A-Za-z][A-Za-z0-9_.:/-]{2,64}["'`]|[A-Za-z_]\w*)|\bnew\s+CustomEvent\s*\(\s*["'`]([A-Za-z][A-Za-z0-9_.:/-]{2,64})["'`]|([A-Za-z_]\w*)\s*:\s*Fire(?:Server|Client|AllClients)?\s*\(/g;
const EVENT_LISTEN_RE = /\.(?:on|once|addEventListener|subscribe|listen|consume)\s*\(\s*(["'`][A-Za-z][A-Za-z0-9_.:/-]{2,64}["'`]|[A-Za-z_]\w*)|([A-Za-z_]\w*)\s*\.\s*(?:OnServerEvent|OnClientEvent|Event)\s*:\s*(?:Connect|Once)\s*\(/g;
const GENERIC_EVENT_NAMES = new Set([
    "click", "change", "input", "submit", "error", "close", "end", "data", "open", "ready", "exit", "finish",
    "drain", "connect", "disconnect", "message", "load", "resize", "scroll", "keydown", "keyup", "keypress",
    "mousedown", "mouseup", "mousemove", "focus", "blur", "sigint", "sigterm", "uncaughtexception", "unhandledrejection",
    "warning", "pipe", "unpipe", "readable", "pause", "resume", "listening", "connection", "request", "response",
]);

export function hasEventBusIndicator(content) {
    return Boolean(content && /\.(?:emit|publish|subscribe|consume|addEventListener|on|once|add|OnServerEvent|OnClientEvent)\b|:Fire(?:Server|Client|AllClients)?\b|CustomEvent\s*\(/.test(content));
}

const GENERIC_ADD_RECEIVER_RE = /(?:^|[^A-Za-z0-9_$])(?:set|seen|visited|ids|keys|items|cache|map|list|tags|errors|warnings|results|out|added|removed|changed|matched|allowed|blocked|files|paths|names|nodes|edges)\s*\.add\s*\(/i;

export function collectEventChannels(emitters, listeners, relPath, content, opts = null) {
    if (!hasEventBusIndicator(content)) return;
    const consts = opts?.consts ?? null;
    const isPy = /\.pyi?$/i.test(relPath);
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        EVENT_EMIT_RE.lastIndex = 0;
        let m;
        while ((m = EVENT_EMIT_RE.exec(line)) !== null) {
            const raw = (m[1] ? resolveExprValue(m[1], consts, isPy) : (m[2] || m[3] || ""))?.trim() || "";
            if (!raw || raw.length < 3 || GENERIC_EVENT_NAMES.has(raw.toLowerCase())) continue;
            if (m[0].includes(".add(")) {
                const before = line.slice(Math.max(0, m.index - 24), m.index + m[0].length);
                if (!/[.:/-]/.test(raw) || GENERIC_ADD_RECEIVER_RE.test(before)) continue;
            }
            let list = emitters.get(raw);
            if (!list) emitters.set(raw, (list = []));
            if (list.length < 24) list.push({ relPath, line: i + 1, raw });
        }
        EVENT_LISTEN_RE.lastIndex = 0;
        while ((m = EVENT_LISTEN_RE.exec(line)) !== null) {
            const raw = (m[1] ? resolveExprValue(m[1], consts, isPy) : (m[2] || ""))?.trim() || "";
            if (!raw || raw.length < 3 || GENERIC_EVENT_NAMES.has(raw.toLowerCase())) continue;
            let set = listeners.get(raw);
            if (!set) listeners.set(raw, (set = new Set()));
            if (set.size <= 8) set.add(relPath);
        }
    }
}

function emitEventArtifactLinks(state, artifactFiles, emitters, listeners) {
    const ownersByTopic = new Map();
    const addOwner = (topic, rel) => {
        if (!topic || (!topic.includes(".") && !topic.includes(":"))) return;
        let set = ownersByTopic.get(topic);
        if (!set) ownersByTopic.set(topic, (set = new Set()));
        if (set.size <= 6) set.add(rel);
    };
    for (const [topic, list] of emitters) for (const item of list) addOwner(topic, item.relPath);
    for (const [topic, set] of listeners) for (const rel of set) addOwner(topic, rel);
    if (ownersByTopic.size === 0) return;
    for (const af of artifactFiles) {
        if (typeof af.content !== "string" || (af.kind !== "config" && af.kind !== "manifest" && af.kind !== "workflow")) continue;
        const refs = extractArtifactTopicRefs(af.content);
        for (const [topic, line] of refs) {
            const owners = ownersByTopic.get(topic);
            if (!owners || owners.size === 0 || owners.size > 6) continue;
            for (const codeRel of owners) {
                recordLink(state, af.relPath, codeRel, "schema_link", "extracted", line, topic, "event_contract");
            }
        }
    }
}

function emitMappedTargetLinks(state, sourceMap, targetMap, { relation, refKind, maxTargets, skipEdge = null }) {
    for (const [key, sources] of sourceMap) {
        const targets = targetMap.get(key);
        if (!targets || targets.size === 0 || targets.size > maxTargets) continue;
        const sortedTargets = [...targets].sort();
        for (const src of sources) {
            for (const targetRel of sortedTargets) {
                if (targetRel === src.relPath) continue;
                if (skipEdge && skipEdge(src.relPath, targetRel)) continue;
                recordLink(state, src.relPath, targetRel, relation, "extracted", src.line, src.raw, refKind);
            }
        }
    }
}

export function emitEventChannelLinks(state, emitters, listeners) {
    emitMappedTargetLinks(state, emitters, listeners, { relation: "mount_link", refKind: "event_channel", maxTargets: 8 });
}

const SQL_TABLE_DEF_RE = /\b(?:CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?|ALTER\s+TABLE\s+)(?:["'`[]?[A-Za-z_]\w*["'`\]]?\.)?["'`[]?([A-Za-z_][A-Za-z0-9_]{2,60})["'`\]]?|\b(?:pgTable|sqliteTable|mysqlTable)\s*\(\s*["'`]([A-Za-z_][A-Za-z0-9_]{2,60})["'`]|(?:__tablename__|this\.table|tableName)\s*[:=]\s*["'`]([A-Za-z_][A-Za-z0-9_]{2,60})["'`]|^\s*model\s+([A-Z][A-Za-z0-9_]{2,60})\s*\{/g;
const SQL_TABLE_REF_RE = /\b(?:FROM|JOIN|INTO|UPDATE)\s+(?:["'`[]?[A-Za-z_]\w*["'`\]]?\.)?["'`[]?([A-Za-z_][A-Za-z0-9_]{2,60})["'`\]]?(?=\s|$|[,;()])/gi;
const SQL_TABLE_REF_UPPER_RE = /\b(?:FROM|JOIN|INTO|UPDATE)\s+(?:["'`[]?[A-Za-z_]\w*["'`\]]?\.)?["'`[]?([A-Za-z_][A-Za-z0-9_]{2,60})["'`\]]?(?=\s|$|[,;()])/g;
const SQL_INDEX_ON_RE = /\bCREATE\s+(?:UNIQUE\s+)?INDEX\b[^;\n]*?\bON\s+(?:["'`[]?[A-Za-z_]\w*["'`\]]?\.)?["'`[]?([A-Za-z_][A-Za-z0-9_]{2,60})["'`\]]?(?=\s|$|[,;()])/gi;
const SQL_QUERY_CTX_RE = /["'`].*\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM|JOIN|CREATE\s+INDEX)\b|\b(?:exec|execute|query|prepare|cursor|sql)\b/i;
export const SQL_KEYWORD_SKIP = new Set(["select", "values", "where", "table", "index", "temp", "dual", "null", "true", "false", "this", "self", "only", "each", "both", "leading", "trailing"]);

export function hasSqlSchemaIndicator(content) {
    return Boolean(content && /\b(?:CREATE\s+(?:TEMP(?:ORARY)?\s+)?(?:TABLE|VIEW|INDEX)|ALTER\s+TABLE|pgTable|sqliteTable|mysqlTable|__tablename__|this\.table\s*=|SELECT\b[\s\S]{0,80}\bFROM\b|INSERT\s+INTO\b|UPDATE\s+[A-Za-z_]|DELETE\s+FROM\b)/i.test(content));
}

export function collectSqlSchemaTables(tableDefs, tableRefs, relPath, content, tableDefLines = null) {
    const isPrisma = relPath.endsWith(".prisma");
    const isSql = /\.(?:sql|prisma)$/i.test(relPath);
    if (!isPrisma && !hasSqlSchemaIndicator(content)) return;
    const recordDef = (key, lineNum) => {
        let set = tableDefs.get(key);
        if (!set) tableDefs.set(key, (set = new Set()));
        if (set.size <= 12) set.add(relPath);
        if (tableDefLines) {
            let lm = tableDefLines.get(key);
            if (!lm) tableDefLines.set(key, (lm = new Map()));
            if (!lm.has(relPath)) lm.set(relPath, lineNum);
        }
    };
    const recordRef = (key, raw, lineNum) => {
        let list = tableRefs.get(key);
        if (!list) tableRefs.set(key, (list = []));
        if (list.length < 32) list.push({ relPath, line: lineNum, raw });
        if (isSql) recordDef(key, lineNum);
    };
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (!trimmed || /^(?:\/\/|--|#|\/\*|\*)/.test(trimmed)) continue;
        SQL_TABLE_DEF_RE.lastIndex = 0;
        let m;
        while ((m = SQL_TABLE_DEF_RE.exec(line)) !== null) {
            if (m[4] && !isPrisma) continue;
            const raw = (m[1] || m[2] || m[3] || m[4] || "").trim();
            const key = raw.toLowerCase();
            if (!key || SQL_KEYWORD_SKIP.has(key)) continue;
            recordDef(key, i + 1);
        }
        if (/\bCREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(line)) {
            SQL_INDEX_ON_RE.lastIndex = 0;
            while ((m = SQL_INDEX_ON_RE.exec(line)) !== null) {
                const raw = (m[1] || "").trim();
                const key = raw.toLowerCase();
                if (key && !SQL_KEYWORD_SKIP.has(key)) recordRef(key, raw, i + 1);
            }
        }
        if (/\b(?:SELECT|INSERT|UPDATE|DELETE|JOIN|FROM|ALTER\s+TABLE)\b/i.test(line)) {
            const refRe = isSql || SQL_QUERY_CTX_RE.test(line) ? SQL_TABLE_REF_RE : SQL_TABLE_REF_UPPER_RE;
            refRe.lastIndex = 0;
            while ((m = refRe.exec(line)) !== null) {
                const raw = (m[1] || "").trim();
                const key = raw.toLowerCase();
                if (!key || SQL_KEYWORD_SKIP.has(key)) continue;
                recordRef(key, raw, i + 1);
            }
        }
    }
}

const isSqlOrPrismaFile = (p) => /\.(?:sql|prisma)$/i.test(p);

export function emitSqlSchemaLinks(state, tableDefs, tableRefs, tableDefLines = null) {
    emitMappedTargetLinks(state, tableRefs, tableDefs, {
        relation: "schema_link",
        refKind: "sql_table",
        maxTargets: 12,
        skipEdge: (srcRel, targetRel) => isSqlOrPrismaFile(srcRel) && isSqlOrPrismaFile(targetRel),
    });
    // Also link SQL artifact files (migrations/views/seeds) -> code ORM/repository owners for the same table
    for (const [table, defs] of tableDefs) {
        if (!defs || defs.size === 0 || defs.size > 12) continue;
        const sqlFiles = [...defs].filter(isSqlOrPrismaFile).sort();
        const codeOwners = [...defs].filter((p) => !isSqlOrPrismaFile(p)).sort();
        for (const sqlRel of sqlFiles) {
            const lineNum = tableDefLines?.get(table)?.get(sqlRel) ?? 1;
            for (const codeRel of codeOwners) {
                recordLink(state, sqlRel, codeRel, "schema_link", "extracted", lineNum, table, "sql_table");
            }
        }
    }
}

/** Extract verified-target-only file I/O, embed, dynamic-loader, env-contract, HTTP-route, event-channel, SQL-schema, CLI-flag, i18n, and doc-comment links across workflow scripts and code files. */
export function extractCodeAndScriptArtifactLinks(state, artifactFiles, onCodeFileRead = null) {
    const scannedWorkflowScripts = new Set();
    const envOwners = new Map();
    const routeDefs = new Map();
    const routeCalls = new Map();
    const eventEmitters = new Map();
    const eventListeners = new Map();
    const sqlDefs = new Map();
    const sqlDefLines = new Map();
    const sqlRefs = new Map();
    const cliFlags = new Map();
    const i18nCalls = new Map();
    const jsonSchemaRefs = new Map();
    const schemaSourceTexts = [];
    let needDocs = false, needI18n = false, needJsonSchema = false;
    for (const af of artifactFiles) {
        if (typeof af.content === "string" && /\.(?:sql|prisma)$/i.test(af.relPath)) {
            collectSqlSchemaTables(sqlDefs, sqlRefs, af.relPath, af.content, sqlDefLines);
        }
        if (af.kind === "doc") needDocs = true;
        if (af.relPath.toLowerCase().endsWith(".json")) {
            needJsonSchema = true;
            if (/(?:^|\/)(?:locales?|i18n|translations?|messages|lang)\/(?:[^/]+\/)?[^/]+\.json$/i.test(af.relPath)) needI18n = true;
        }
        if (af.kind !== "workflow" || typeof af.content !== "string") continue;
        if (/\.(?:ya?ml|sh|bash|zsh)$/i.test(af.relPath) || af.relPath.startsWith(".husky/")) continue;
        scannedWorkflowScripts.add(af.relPath);
        scanSingleSourceForArtifactLinks(state, af.relPath, af.content, { isWorkflowScript: true });
    }
    const needEnv = artifactFiles.length > 0;
    const scannedCodeFiles = [];
    for (const relPath of [...state.codeFilePaths].sort(compareUtf16)) {
        if (scannedWorkflowScripts.has(relPath)) continue;
        const content = readSmallText(join(state.absRoot, relPath), MAX_ARTIFACT_BYTES);
        if (content === null) continue;
        onCodeFileRead?.(relPath, content);
        if (SCHEMA_CODE_EXT_RE.test(relPath)) {
            schemaSourceTexts.push({ relPath, content });
            continue;
        }
        scannedCodeFiles.push({ relPath, content });
    }
    const constIdx = buildConstantIndex(scannedCodeFiles);
    const mountedPrefixes = collectMountedRouterPrefixes(scannedCodeFiles, constIdx);
    const routeDefsByMethod = new Map();
    const routeDefsAny = new Map();
    for (const { relPath, content } of scannedCodeFiles) {
        const consts = constIdx.constsByFile.get(relPath) ?? null;
        scanSingleSourceForArtifactLinks(state, relPath, content, { isWorkflowScript: false });
        emitDomMountLinksForCodeFile(state, relPath, content);
        if (needEnv) collectCodeEnvVars(envOwners, relPath, content, consts);
        collectHttpRoutes(routeDefs, routeCalls, relPath, content, { consts, mountedPrefixes, routeDefsByMethod, routeDefsAny });
        collectEventChannels(eventEmitters, eventListeners, relPath, content, { consts });
        collectSqlSchemaTables(sqlDefs, sqlRefs, relPath, content, sqlDefLines);
        if (needDocs) collectCodeCliFlags(cliFlags, relPath, content);
        if (needI18n) collectCodeI18nCalls(i18nCalls, relPath, content, consts);
        if (needJsonSchema) collectCodeJsonSchemaRefs(jsonSchemaRefs, relPath, content);
    }
    state.codeContracts = {
        envOwners, routeDefs, routeDefsByMethod, routeDefsAny, sqlDefs, cliFlags, i18nCalls, jsonSchemaRefs, schemaSourceTexts,
    };
    if (envOwners.size > 0 && Array.isArray(artifactFiles) && artifactFiles.length > 0) {
        emitEnvContractLinksForArtifacts(state, artifactFiles, envOwners);
    }
    if (routeDefs.size > 0 && routeCalls.size > 0) {
        emitHttpRouteLinks(state, routeDefs, routeCalls, routeDefsByMethod, routeDefsAny);
    }
    if (routeDefs.size > 0 && Array.isArray(artifactFiles) && artifactFiles.length > 0) {
        emitGatewayRouteLinksForArtifacts(state, artifactFiles, routeDefs);
    }
    if (eventEmitters.size > 0 && eventListeners.size > 0) {
        emitEventChannelLinks(state, eventEmitters, eventListeners);
    }
    if ((eventEmitters.size > 0 || eventListeners.size > 0) && Array.isArray(artifactFiles) && artifactFiles.length > 0) {
        emitEventArtifactLinks(state, artifactFiles, eventEmitters, eventListeners);
    }
    if (sqlDefs.size > 0 && sqlRefs.size > 0) {
        emitSqlSchemaLinks(state, sqlDefs, sqlRefs, sqlDefLines);
    }
}
