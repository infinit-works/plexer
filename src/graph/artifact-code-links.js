/**
 * High-precision, verified-target-only code & script link extractor (`asset_link`, `doc_link`, `workflow_link`, `mount_link`).
 * Precision invariant: NEVER emits `broken: true` from code literals.
 */
import { extname, join, posix } from "node:path";
import { globToRegExp } from "../util/paths.js";
import {
    dirnameRel,
    hasCodeArtifactFastIndicator,
    KNOWN_FILE_EXT_RE,
    normalizeRepoRelPath,
    readSmallText,
    recordLink,
    resolveDiskOrCodeTarget,
    resolveUniqueSymbol,
    tryResolveWithSuffixes,
} from "./artifact-shared.js";

const MAX_CODE_SCAN_BYTES = 256_000;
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
const CODE_ENV_VAR_RE = /\b(?:process\.env\.([A-Z][A-Z0-9_]{4,})|import\.meta\.env\.([A-Z][A-Z0-9_]{4,})|process\.env\[["']([A-Z][A-Z0-9_]{4,})["']\]|os\.environ(?:\.get)?\s*[\[(]\s*["']([A-Z][A-Z0-9_]{4,})["']|os\.(?:getenv|Getenv|LookupEnv)\s*\(\s*["']([A-Z][A-Z0-9_]{4,})["']|env::var\s*\(\s*["']([A-Z][A-Z0-9_]{4,})["'])/g;
const GENERIC_ENV_VARS = new Set([
    "NODE_ENV", "PATH", "HOME", "USER", "PORT", "HOST", "DEBUG", "TMPDIR", "SHELL", "TERM", "LANG",
    "LOG_LEVEL", "API_KEY", "DATABASE_URL", "SECRET_KEY", "PUBLIC_URL", "BASE_URL", "AUTH_TOKEN",
    "ACCESS_TOKEN", "GITHUB_TOKEN", "GITHUB_ACTIONS", "GITHUB_WORKSPACE", "GITHUB_SHA", "GITHUB_REF",
    "CI_COMMIT_SHA", "PYTHONUNBUFFERED", "PYTHONPATH", "GOPATH", "CARGO_HOME", "RUST_LOG",
    "NO_COLOR", "FORCE_COLOR", "TERM_PROGRAM", "EDITOR", "VISUAL", "XDG_CONFIG_HOME", "XDG_CACHE_HOME",
]);
const ENV_CONTRACT_ARTIFACT_RE = /(?:^|\/)(?:\.env(?:\.[^/]+)?|docker-compose[^/]*\.ya?ml|compose[^/]*\.ya?ml|Dockerfile[^/]*|\.github\/workflows\/[^/]+\.ya?ml)$/i;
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
            if (fileTargets.length >= MAX_GLOB_EXPAND_TARGETS) break;
            if (f !== sourceRel && rx.test(f)) fileTargets.push(f);
        }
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
        hasPathJoin: content.includes("path.join(") || content.includes("path.resolve(") || content.includes("filepath.Join("),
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

    let inBlockComment = false;
    for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i];
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        const startsBlock = trimmed.startsWith("/*") || trimmed.startsWith("--[[");
        const endsBlock = trimmed.includes("*/") || trimmed.includes("]]");
        const onComment = inBlockComment || /^(?:\/\/|\/\*|\*|--|#|"""|''')/.test(trimmed);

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
        if (startsBlock && !endsBlock) inBlockComment = true;
        else if (inBlockComment && endsBlock) inBlockComment = false;
    }
}

function collectCodeEnvVars(envOwners, relPath, content) {
    if (!content.includes("env") && !content.includes("Env") && !content.includes("environ")) return;
    CODE_ENV_VAR_RE.lastIndex = 0;
    let m;
    while ((m = CODE_ENV_VAR_RE.exec(content)) !== null) {
        const key = m[1] || m[2] || m[3] || m[4] || m[5] || m[6];
        if (!key || GENERIC_ENV_VARS.has(key) || !key.includes("_")) continue;
        let set = envOwners.get(key);
        if (!set) envOwners.set(key, (set = new Set()));
        if (set.size <= 4) set.add(relPath);
    }
}

function emitEnvContractLinksForArtifacts(state, artifactFiles, envOwners) {
    const specificKeys = [];
    for (const [key, files] of envOwners) {
        if (files.size >= 1 && files.size <= 3) specificKeys.push(key);
    }
    if (specificKeys.length === 0) return;
    for (const af of artifactFiles) {
        if (typeof af.content !== "string" || !af.content) continue;
        const isEnvArtifact = ENV_CONTRACT_ARTIFACT_RE.test(af.relPath);
        const isEligibleKind = isEnvArtifact || af.kind === "workflow" || af.kind === "config" || af.kind === "doc";
        if (!isEligibleKind) continue;
        const hits = specificKeys.filter((k) => af.content.includes(k));
        if (hits.length === 0) continue;
        const lines = af.content.split(/\r?\n/);
        const rel = af.kind === "workflow" ? "workflow_link" : (af.kind === "doc" && !isEnvArtifact ? "doc_link" : "schema_link");
        for (const key of hits) {
            const keyRe = new RegExp(`(?<![A-Za-z0-9_])${key}(?![A-Za-z0-9_])`);
            let siteLine = 0;
            for (let li = 0; li < lines.length; li++) {
                if (keyRe.test(lines[li])) { siteLine = li + 1; break; }
            }
            if (!siteLine) continue;
            for (const codeRel of envOwners.get(key)) {
                recordLink(state, af.relPath, codeRel, rel, "inferred", siteLine, key, "env_contract");
            }
        }
    }
}

/** Extract verified-target-only file I/O, embed, dynamic-loader, env-contract, and doc-comment links across workflow scripts and code files. */
export function extractCodeAndScriptArtifactLinks(state, artifactFiles) {
    const scannedWorkflowScripts = new Set();
    const envOwners = new Map();
    for (const af of artifactFiles) {
        if (af.kind !== "workflow" || typeof af.content !== "string") continue;
        if (/\.(?:ya?ml|sh|bash|zsh)$/i.test(af.relPath) || af.relPath.startsWith(".husky/")) continue;
        scannedWorkflowScripts.add(af.relPath);
        scanSingleSourceForArtifactLinks(state, af.relPath, af.content, { isWorkflowScript: true });
    }
    for (const relPath of [...state.codeFilePaths].sort()) {
        if (scannedWorkflowScripts.has(relPath)) continue;
        const content = readSmallText(join(state.absRoot, relPath), MAX_CODE_SCAN_BYTES);
        if (content === null) continue;
        scanSingleSourceForArtifactLinks(state, relPath, content, { isWorkflowScript: false });
        emitDomMountLinksForCodeFile(state, relPath, content);
        collectCodeEnvVars(envOwners, relPath, content);
    }
    if (envOwners.size > 0 && Array.isArray(artifactFiles) && artifactFiles.length > 0) {
        emitEnvContractLinksForArtifacts(state, artifactFiles, envOwners);
    }
}
