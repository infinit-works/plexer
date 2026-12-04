/**
 * Shared generic primitives for cross-artifact discovery, hierarchical `.gitignore`,
 * docs-site auto-detection, path resolution, and POSIX shell path extraction.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, posix } from "node:path";
import { createGitignoreMatcher } from "../util/fs.js";
import { contentHash } from "../util/id.js";
import { toPosixPath } from "../util/paths.js";
import {
    detectActiveAdapters,
    detectAdapterDocsSites,
    resolveAdapterManifestBaseDir,
    stripAdapterRootVar,
} from "./adapters.js";

export { createGitignoreMatcher };

export const MAX_MD_ARTIFACTS = 5000;
export const MAX_MANIFEST_ARTIFACTS = 5000;
export const MAX_WORKFLOW_ARTIFACTS = 5000;
export const MAX_NON_CODE_ARTIFACTS = 5000;
export const MAX_ARTIFACT_BYTES = 512_000;

export const KNOWN_FILE_EXT_RE = /\.(?:[cm]?[jt]sx?|d\.ts|pyi?|go|rs|luau?|sh|bash|zsh|json|jsonc|json5|toml|ya?ml|md|mdx|rst|adoc|asciidoc|css|scss|sass|less|styl|pcss|html?|astro|vue|svelte|sql|proto|graphql|gql|rb|java|kts?|swift|php|c|h|cc|cpp|cxx|hpp|cs|zig|nix|exs?|dart|scala|ml|mli|tf|tfvars|hcl|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|wasm|txt|xml|csv|cfg|ini|conf|env|lock|gresources|cmake)$/i;

const SCRIPT_FILE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|sh|bash|zsh|rb|pl|lua|luau|php|ps1)$/i;

export const STATIC_ASSET_EXT_RE = /\.(?:svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|css|scss|sass|less|styl|pcss|wasm|mp4|webm|mp3|wav|ogg|pdf|gresources)$/i;

const ARTIFACT_DOT_ROOTS = new Set([
    ".github",
    ".gitlab",
    ".gemini",
    ".claude",
    ".claude-plugin",
    ".agents",
    ".luaudocs",
    ".husky",
    ".circleci",
    ".buildkite",
    ".vscode",
    ".vitepress",
    ".docusaurus",
    ".storybook",
]);

const RUNNER_TOKENS = new Set([
    "node", "bun", "tsx", "ts-node", "python", "python3", "sh", "bash", "zsh", "ruby", "perl", "luau", "lute", "php",
]);

const PKG_RUNNER_TOKENS = new Set(["npm", "pnpm", "yarn", "bun"]);

const SKIP_COMMANDS = new Set([
    "npm", "npx", "pnpm", "yarn", "git", "echo", "printf", "cd", "mkdir", "rm", "cp", "mv",
    "cat", "ls", "pwd", "export", "set", "unset", "true", "false", "exit", "test", "sleep",
    "curl", "wget", "grep", "rg", "sed", "awk", "find", "xargs", "sort", "uniq", "head", "tail",
    "wc", "tr", "cut", "tee", "chmod", "chown", "ln", "tar", "unzip", "zip", "gzip", "docker",
    "kubectl", "gh", "cargo", "go", "rustc", "pip", "pip3", "uv", "uvx", "pytest", "jest",
    "vitest", "mocha", "eslint", "prettier", "tsc", "biome", "ruff", "mypy", "flake8", "black",
    "make", "cmake", "ninja", "bazel", "gradle", "mvn", "dotnet", "swift", "zig", "nix", "brew",
    "apt", "apt-get", "pacman", "apk", "yum", "dnf", "sudo", "env", "which", "command", "exec",
    "plexer", "claude", "gemini", "codex",
]);

export const MIME_PREFIXES = new Set([
    "application", "text", "image", "audio", "video", "font", "multipart", "model", "message",
]);

const EPHEMERAL_EXT_RE = /\.(?:rbxm|rbxmx|rbxl|rbxlx|zip|tar|tgz|gz|bz2|xz|whl|deb|rpm|dmg|exe|bin|out|log|tmp|bak|pid)$/i;

export function compareUtf16(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}

function readSmallText(absPath) {
    try {
        const st = statSync(absPath);
        if (!st.isFile() || st.size > 128_000)
            return null;
        return readFileSync(absPath, "utf8");
    }
    catch {
        return null;
    }
}

function extractTomlSectionString(text, targetSection, key) {
    let section = "";
    const keyRe = new RegExp(`^${key}\\s*=\\s*["']([^"']+)["']`);
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.replace(/#.*$/, "").trim();
        if (!line)
            continue;
        const secM = /^\[+([^\]]+)\]+/.exec(line);
        if (secM) {
            section = secM[1].trim();
            continue;
        }
        if (section === targetSection) {
            const m = keyRe.exec(line);
            if (m)
                return m[1].trim();
        }
    }
    return null;
}

function normalizeSiteUrl(raw) {
    if (!raw || typeof raw !== "string")
        return null;
    const trimmed = raw.trim().replace(/\/+$/, "");
    if (!/^https?:\/\/[^/\s]+/i.test(trimmed))
        return null;
    return trimmed;
}

function pushDocsSite(sites, seenRoots, rootDir, publicDirs, siteUrl, configRel = null) {
    const normRoot = (rootDir || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    const existing = seenRoots.get(normRoot);
    const url = normalizeSiteUrl(siteUrl);
    if (existing) {
        for (const pd of publicDirs) {
            if (pd && !existing.publicDirs.includes(pd))
                existing.publicDirs.push(pd);
        }
        if (url && !existing.siteUrls.includes(url))
            existing.siteUrls.push(url);
        if (configRel && !existing.configRels.includes(configRel))
            existing.configRels.push(configRel);
        return;
    }
    const site = {
        rootDir: normRoot,
        publicDirs: publicDirs.filter(Boolean),
        siteUrls: url ? [url] : [],
        configRels: configRel ? [configRel] : [],
    };
    seenRoots.set(normRoot, site);
    sites.push(site);
}

function detectTomlDocsSites(absRoot, sites, seenRoots, adapters) {
    detectAdapterDocsSites(absRoot, adapters, {
        pushDocsSite,
        readSmallText,
        extractTomlSectionString,
        sites,
        seenRoots,
    });

    const bookPath = join(absRoot, "book.toml");
    const bookText = existsSync(bookPath) ? readSmallText(bookPath) : null;
    if (bookText !== null) {
        const src = extractTomlSectionString(bookText, "book", "src") || "src";
        const cleanSrc = src.replace(/^\.\//, "").replace(/\/+$/, "");
        if (existsSync(join(absRoot, cleanSrc))) {
            pushDocsSite(sites, seenRoots, cleanSrc, [`${cleanSrc}/assets`, "assets"], null, "book.toml");
        }
    }
}

function detectYamlAndFrameworkDocsSites(absRoot, sites, seenRoots) {
    for (const mkName of ["mkdocs.yml", "mkdocs.yaml"]) {
        const mkPath = join(absRoot, mkName);
        const mkText = existsSync(mkPath) ? readSmallText(mkPath) : null;
        if (mkText === null)
            continue;
        const dirM = /^docs_dir\s*:\s*['"]?([^'"#\n]+)['"]?/m.exec(mkText);
        const urlM = /^site_url\s*:\s*['"]?([^'"#\n]+)['"]?/m.exec(mkText);
        const docsDir = (dirM ? dirM[1].trim() : "docs").replace(/^\.\//, "").replace(/\/+$/, "");
        pushDocsSite(sites, seenRoots, docsDir, [docsDir, `${docsDir}/assets`, "public"], urlM?.[1] ?? null, mkName);
    }

    if (existsSync(join(absRoot, "docs", ".vitepress"))) {
        pushDocsSite(sites, seenRoots, "docs", ["docs/public", "public"], null, null);
    }
    else if (existsSync(join(absRoot, ".vitepress"))) {
        pushDocsSite(sites, seenRoots, "", ["public"], null, null);
    }

    if (existsSync(join(absRoot, "src", "content", "docs"))) {
        pushDocsSite(sites, seenRoots, "src/content/docs", ["public", "src/assets"], null, null);
    }

    for (const cand of ["website/docs", "site/docs"]) {
        if (existsSync(join(absRoot, cand))) {
            const parent = posix.dirname(cand);
            pushDocsSite(sites, seenRoots, cand, [`${parent}/static`, `${parent}/public`, "public"], null, null);
        }
    }

    if (existsSync(join(absRoot, "docs")) && !seenRoots.has("docs")) {
        const hasIndex = existsSync(join(absRoot, "docs", "index.md"))
            || existsSync(join(absRoot, "docs", "index.mdx"))
            || existsSync(join(absRoot, "docs", "README.md"));
        if (hasIndex) {
            pushDocsSite(sites, seenRoots, "docs", ["docs/public", "docs/static", "public"], null, null);
        }
    }
}

/**
 * Auto-detect documentation sites in `absRoot` from standard config files and directory markers.
 * Returns descriptors sorted longest-`rootDir`-first so lookups match the most specific site.
 */
export function detectDocsSites(absRoot, adapters = null) {
    const effAdapters = adapters ?? detectActiveAdapters(absRoot);
    const sites = [];
    const seenRoots = new Map();
    detectTomlDocsSites(absRoot, sites, seenRoots, effAdapters);
    detectYamlAndFrameworkDocsSites(absRoot, sites, seenRoots);
    sites.sort((a, b) => b.rootDir.length - a.rootDir.length || compareUtf16(a.rootDir, b.rootDir));
    return sites;
}

function parseGithubSlugFromUrl(raw) {
    if (!raw || typeof raw !== "string")
        return null;
    const m = /(?:github\.com[:/])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:[/?#]|$)/i.exec(raw.trim());
    return m ? m[1].toLowerCase() : null;
}

/**
 * Dynamically detect this repository's own `owner/repo` GitHub slug(s) from `.git/config`,
 * `package.json`, `Cargo.toml`, `luaudocs.toml`, or `mkdocs.yml` (zero hardcoded repos).
 */
export function detectSelfRepoSlugs(absRoot, adapters = null) {
    const effAdapters = adapters ?? detectActiveAdapters(absRoot);
    const slugs = new Set();
    const addUrl = (u) => {
        const s = parseGithubSlugFromUrl(u);
        if (s) slugs.add(s);
    };

    const gitCfg = readSmallText(join(absRoot, ".git", "config"));
    if (gitCfg) {
        for (const m of gitCfg.matchAll(/^\s*url\s*=\s*(.+)$/gm))
            addUrl(m[1]);
    }
    const pkgTxt = readSmallText(join(absRoot, "package.json"));
    if (pkgTxt) {
        try {
            const pkg = JSON.parse(pkgTxt);
            addUrl(typeof pkg?.repository === "string" ? pkg.repository : pkg?.repository?.url);
        }
        catch { /* skip malformed package.json repository field */ }
    }
    const cfgs = ["Cargo.toml", "mkdocs.yml", "mkdocs.yaml"];
    if (effAdapters.roblox)
        cfgs.push("luaudocs.toml", "moonwave.toml");
    for (const cfg of cfgs) {
        const txt = readSmallText(join(absRoot, cfg));
        if (!txt) continue;
        for (const m of txt.matchAll(/(?:url|repo_url|repository|gitRepoUrl)\s*[:=]\s*['"]?([^'"\s#]+)/gi))
            addUrl(m[1]);
    }
    return slugs;
}

export function unwrapSelfRepoRawOrBlobUrl(rawUrl, selfRepoSlugs) {
    if (!rawUrl || !selfRepoSlugs || selfRepoSlugs.size === 0)
        return null;
    const rawM = /^https?:\/\/raw\.githubusercontent\.com\/([^/]+\/[^/]+)\/[^/]+\/(.+)$/i.exec(rawUrl.trim());
    if (rawM && selfRepoSlugs.has(rawM[1].toLowerCase()))
        return rawM[2];
    const blobM = /^https?:\/\/github\.com\/([^/]+\/[^/]+)\/(?:blob|raw)\/[^/]+\/(.+)$/i.exec(rawUrl.trim());
    if (blobM && selfRepoSlugs.has(blobM[1].toLowerCase()))
        return blobM[2];
    return null;
}

export function findDocsSiteForPath(docsSites, relPath) {
    if (!Array.isArray(docsSites) || docsSites.length === 0)
        return null;
    const norm = toPosixPath(relPath).replace(/^\.\//, "");
    for (const site of docsSites) {
        if (!site.rootDir)
            return site;
        if (norm === site.rootDir || norm.startsWith(`${site.rootDir}/`))
            return site;
    }
    return null;
}

export function findDocsSiteForConfig(docsSites, configRel) {
    if (!Array.isArray(docsSites) || docsSites.length === 0)
        return null;
    for (const site of docsSites) {
        if (site.configRels.includes(configRel))
            return site;
    }
    return docsSites[0] ?? null;
}

export function normalizeRepoRelPath(baseDirRel, rawPath, repoRelative = false) {
    if (typeof rawPath !== "string")
        return null;
    const cleaned = rawPath.trim().replace(/\\/g, "/");
    if (!cleaned || cleaned === "." || cleaned === "/")
        return null;
    if (cleaned.startsWith("/")) {
        const norm = posix.normalize(cleaned.replace(/^\/+/, "")).replace(/^\.\//, "").replace(/\/+$/, "");
        if (!norm || norm === "." || norm.startsWith(".."))
            return null;
        return norm;
    }
    const base = repoRelative || !baseDirRel || baseDirRel === "." ? "" : baseDirRel;
    const joined = base ? `${base}/${cleaned}` : cleaned;
    const norm = posix.normalize(joined).replace(/^\.\//, "").replace(/\/+$/, "");
    if (!norm || norm === "." || norm.startsWith(".."))
        return null;
    return norm;
}

export function hasExternalSchemeOrPlaceholder(raw) {
    if (!raw || typeof raw !== "string")
        return true;
    const t = raw.trim();
    if (!t || t.startsWith("#") || t.startsWith("//") || t.startsWith("~"))
        return true;
    if (/^[a-z][a-z0-9+.-]*:/i.test(t))
        return true;
    if (/[<>{}$*?[\]|"'`]/.test(t) || t.includes("..."))
        return true;
    return false;
}

export function resolveDiskOrCodeTarget(state, relPath) {
    if (!relPath)
        return null;
    if (state.codeNodeById.has(relPath))
        return { target: relPath, kind: "code" };
    if (state.artifactNodeById.has(relPath))
        return { target: relPath, kind: "artifact" };
    if (state.repoFileSet?.has(relPath)) {
        state.ensureAssetNode(relPath);
        return { target: relPath, kind: "asset" };
    }
    if (state.repoDirSet?.has(relPath))
        return { target: relPath, kind: "dir" };
    const dk = state.diskStatKind(relPath);
    if (dk === "file") {
        state.ensureAssetNode(relPath);
        return { target: relPath, kind: "asset" };
    }
    if (dk === "dir")
        return { target: relPath, kind: "dir" };
    return null;
}

export function resolveFileOrDirWithCommonExts(state, relPath, tryExts = false) {
    const direct = resolveDiskOrCodeTarget(state, relPath);
    if (direct)
        return direct;
    if (tryExts && !extname(relPath)) {
        for (const ext of [".js", ".ts", ".mjs", ".cjs", ".tsx", ".jsx", ".json", ".md", ".mdx", ".py", ".luau", ".lua"]) {
            const hit = resolveDiskOrCodeTarget(state, `${relPath}${ext}`);
            if (hit)
                return hit;
        }
        for (const idx of ["index.js", "index.ts", "index.mjs", "index.md", "index.mdx", "init.luau", "init.lua", "__init__.py"]) {
            const hit = resolveDiskOrCodeTarget(state, `${relPath}/${idx}`);
            if (hit)
                return hit;
        }
    }
    return null;
}

export function validateLineRangeOnFile(state, resolvedPath, lineStart, lineEnd) {
    if (!Number.isInteger(lineStart) || lineStart <= 0)
        return { valid: true };
    const total = state.fileLineCount(resolvedPath);
    if (total === null)
        return { valid: true };
    if (lineStart > total || (Number.isInteger(lineEnd) && lineEnd > total)) {
        return { valid: false, reason: "line_out_of_range" };
    }
    return { valid: true };
}

export function findValueLine(lines, needle, startLine = 0) {
    if (!needle)
        return 1;
    const quoted = JSON.stringify(needle);
    for (let i = startLine; i < lines.length; i++) {
        if (lines[i].includes(quoted) || lines[i].includes(needle))
            return i + 1;
    }
    if (startLine > 0) {
        for (let i = 0; i < startLine; i++) {
            if (lines[i].includes(quoted) || lines[i].includes(needle))
                return i + 1;
        }
    }
    return 1;
}

export function stripPluginRootVar(raw, adapters = null) {
    return stripAdapterRootVar(raw, adapters);
}

export function resolveManifestBaseDir(manifestRel, adapters = null) {
    return resolveAdapterManifestBaseDir(manifestRel, adapters);
}

export function isEphemeralOrGitignoredPath(state, relPath, ephemeralPaths = null) {
    if (!relPath)
        return true;
    if (ephemeralPaths && (ephemeralPaths.has(relPath) || ephemeralPaths.has(posix.basename(relPath))))
        return true;
    if (EPHEMERAL_EXT_RE.test(relPath))
        return true;
    if (state.gitignore && state.gitignore.isIgnored(relPath, false))
        return true;
    return false;
}

export function emitResolvedManifestPath(state, manifestRel, baseDir, rawRef, refKind, lineNum, opts = {}) {
    if (typeof rawRef !== "string")
        return null;
    const trimmed = rawRef.trim();
    if (!trimmed)
        return null;
    const { stripped, hadPluginVar } = stripPluginRootVar(trimmed, state.adapters);
    if (hasExternalSchemeOrPlaceholder(stripped))
        return null;
    if (isAbsolute(stripped) && !hadPluginVar)
        return null;

    const clean = stripped.replace(/^\.\//, "").replace(/\/+$/, "");
    if (!clean || clean === ".")
        return null;

    const primaryNorm = normalizeRepoRelPath(baseDir, stripped, hadPluginVar && !baseDir);
    if (!primaryNorm || primaryNorm === manifestRel)
        return null;

    const fallbackNorm = baseDir ? normalizeRepoRelPath("", clean, true) : null;
    const hit = resolveFileOrDirWithCommonExts(state, primaryNorm, Boolean(opts.tryExts))
        ?? (fallbackNorm && fallbackNorm !== primaryNorm ? resolveFileOrDirWithCommonExts(state, fallbackNorm, Boolean(opts.tryExts)) : null);

    if (hit) {
        const rel = opts.relation ?? (STATIC_ASSET_EXT_RE.test(hit.target) && opts.assetIfStatic ? "asset_link" : "manifest_link");
        state.recordEdge(manifestRel, hit.target, rel, "extracted", lineNum, {
            rawRef: trimmed,
            refKind,
            broken: false,
        });
        return hit;
    }
    if (opts.optional || isEphemeralOrGitignoredPath(state, primaryNorm, opts.ephemeralPaths))
        return null;
    state.recordEdge(manifestRel, primaryNorm, opts.relation ?? "manifest_link", "extracted", lineNum, {
        rawRef: trimmed,
        refKind,
        broken: true,
        reason: "missing_target",
    });
    return null;
}

export function makeArtifactNode(relPath, kind, content = null, opts = {}) {
    const isText = typeof content === "string";
    const text = isText ? content : "";
    const lineCount = isText ? (text.length === 0 ? 0 : text.split(/\r?\n/).length) : undefined;
    const spanEnd = isText ? Math.max(1, lineCount) : 1;
    const chars = isText ? text.length : Number.isFinite(opts.size) ? Number(opts.size) : 0;
    const bodyHash = opts.hash ?? contentHash(isText ? text : `${relPath}:${chars}`);
    return {
        id: relPath,
        path: relPath,
        kind,
        name: basename(relPath),
        span: `L1-L${spanEnd}`,
        signature: null,
        exported: false,
        origin: "artifact",
        artifact: true,
        body_hash: bodyHash,
        chars,
        ...(isText ? { lineCount } : {}),
        summary_state: "pending",
        summary: null,
        crux: null,
    };
}

// ---------------------------------------------------------------------------
// Generic POSIX shell path & command analyzer
// ---------------------------------------------------------------------------

function tokenizeShellCommand(cmd) {
    const tokens = [];
    const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(\S+)/g;
    let m;
    while ((m = re.exec(cmd)) !== null) {
        tokens.push(m[1] ?? m[2] ?? m[3]);
    }
    return tokens;
}

const RUNNER_EVAL_FLAGS = new Set(["-e", "--eval", "-p", "--print", "-c", "-m"]);
const RUNNER_VALUE_FLAGS = new Set(["-r", "--require", "--import", "--loader", "-I", "--settings", "--defs"]);

function unwrapCommandSubstitutions(cmdLine) {
    const subCmds = [];
    let i = 0;
    while (i < cmdLine.length) {
        if (cmdLine[i] === "$" && cmdLine[i + 1] === "(") {
            let depth = 1;
            const start = i + 2;
            let j = start;
            while (j < cmdLine.length && depth > 0) {
                if (cmdLine[j] === "(") depth++;
                else if (cmdLine[j] === ")") depth--;
                j++;
            }
            if (depth === 0) {
                const inner = cmdLine.slice(start, j - 1).trim();
                if (inner) subCmds.push(inner);
                i = j;
                continue;
            }
        }
        i++;
    }
    return subCmds;
}

function addEphemeralOutputToken(rawTarget, baseDir, ephemeralPaths) {
    const norm = normalizeRepoRelPath(baseDir, rawTarget, false);
    if (norm) ephemeralPaths.add(norm);
    ephemeralPaths.add(posix.basename(rawTarget));
}

function recordArchiveOrChmodEphemeral(cmdBase, tok, baseDir, ephemeralPaths) {
    const norm = normalizeRepoRelPath(baseDir, tok, false);
    if (norm && !tok.includes("/")) ephemeralPaths.add(norm);
    if (cmdBase !== "chmod" || !tok.startsWith("./")) return;
    const stripped = tok.slice(2);
    if (stripped && !stripped.includes("/")) ephemeralPaths.add(stripped);
}

function recordEphemeralOutputsInTokens(tokens, baseDir, ephemeralPaths) {
    if (!ephemeralPaths)
        return;
    const cmdBase = posix.basename((tokens[0] || "").replace(/\\/g, "/")).toLowerCase();
    const isArchiveOrChmod = cmdBase === "unzip" || cmdBase === "tar" || cmdBase === "chmod";
    for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        if ((tok === "-o" || tok === "--output" || tok === "-O") && tokens[i + 1]) {
            addEphemeralOutputToken(tokens[i + 1], baseDir, ephemeralPaths);
        }
        else if (tok.startsWith("--output=")) {
            addEphemeralOutputToken(tok.slice(9), baseDir, ephemeralPaths);
        }
        else if (isArchiveOrChmod && i > 0 && !tok.startsWith("-")) {
            recordArchiveOrChmodEphemeral(cmdBase, tok, baseDir, ephemeralPaths);
        }
    }
}

function isKnownRepoPathToken(stripped, state, baseDir, allowTopDirMatch) {
    if (!stripped || hasExternalSchemeOrPlaceholder(stripped) || isAbsolute(stripped))
        return false;
    const norm = normalizeRepoRelPath(baseDir, stripped, false);
    if (norm && resolveDiskOrCodeTarget(state, norm))
        return true;
    const repoNorm = baseDir ? normalizeRepoRelPath("", stripped, true) : norm;
    if (repoNorm && resolveDiskOrCodeTarget(state, repoNorm))
        return true;
    if (!allowTopDirMatch || !stripped.includes("/"))
        return false;
    const top = stripped.slice(0, stripped.indexOf("/"));
    return (state.topLevelDirs.has(top) || ARTIFACT_DOT_ROOTS.has(top)) && (SCRIPT_FILE_EXT_RE.test(stripped) || KNOWN_FILE_EXT_RE.test(stripped));
}

function extractRunnerScriptToken(tokens, argStart, state, baseDir) {
    let skipNext = false;
    for (let k = argStart; k < tokens.length; k++) {
        const tok = tokens[k];
        if (skipNext) {
            skipNext = false;
            continue;
        }
        if (RUNNER_EVAL_FLAGS.has(tok))
            return null;
        if (tok.startsWith("-")) {
            if (RUNNER_VALUE_FLAGS.has(tok))
                skipNext = true;
            continue;
        }
        const { stripped, hadPluginVar } = stripPluginRootVar(tok, state.adapters);
        if (hasExternalSchemeOrPlaceholder(stripped) || (isAbsolute(stripped) && !hadPluginVar))
            return null;
        if (hadPluginVar || stripped.startsWith("./") || stripped.startsWith("../") || stripped.includes("/") || SCRIPT_FILE_EXT_RE.test(stripped)) {
            return { raw: tok, hadPluginVar, refKind: "run", optional: false };
        }
        if (isKnownRepoPathToken(stripped, state, baseDir, false)) {
            return { raw: tok, hadPluginVar, refKind: "run", optional: true };
        }
        return null;
    }
    return null;
}

const FILE_COPY_OR_READ_CMDS = new Set(["tee", "cp", "mv", "cat", "grep"]);
const FILE_WRITE_CMDS = new Set(["tee", "cp", "mv"]);

function extractGitAddTargets(tokens, startIdx, state, results) {
    for (let k = startIdx; k < tokens.length; k++) {
        const tok = tokens[k];
        if (tok.startsWith("-") || tok === "." || tok === "--") continue;
        const { stripped, hadPluginVar } = stripPluginRootVar(tok, state.adapters);
        if (!hasExternalSchemeOrPlaceholder(stripped) && (!isAbsolute(stripped) || hadPluginVar)) {
            results.push({ raw: tok, hadPluginVar, refKind: "write", optional: true });
        }
    }
}

function extractFileCopyOrReadTargets(cmdBase, tokens, startIdx, state, baseDir, results) {
    const refKind = FILE_WRITE_CMDS.has(cmdBase) ? "write" : "run";
    for (let k = startIdx; k < tokens.length; k++) {
        const tok = tokens[k];
        if (tok.startsWith("-")) continue;
        const { stripped, hadPluginVar } = stripPluginRootVar(tok, state.adapters);
        if (!hasExternalSchemeOrPlaceholder(stripped) && isKnownRepoPathToken(stripped, state, baseDir, false)) {
            results.push({ raw: tok, hadPluginVar, refKind, optional: true });
        }
    }
}

function extractFileMutatingOrReadTargets(cmdBase, tokens, idx, state, baseDir, results) {
    if (cmdBase === "git" && tokens[idx + 1] === "add") {
        extractGitAddTargets(tokens, idx + 2, state, results);
        return true;
    }
    if (cmdBase === "sed" && tokens.slice(idx + 1).some((t) => t === "-i" || t.startsWith("-i"))) {
        const last = tokens[tokens.length - 1];
        if (last && !last.startsWith("-")) {
            const { stripped, hadPluginVar } = stripPluginRootVar(last, state.adapters);
            if (isKnownRepoPathToken(stripped, state, baseDir, true)) {
                results.push({ raw: last, hadPluginVar, refKind: "write", optional: true });
            }
        }
        return true;
    }
    if (FILE_COPY_OR_READ_CMDS.has(cmdBase)) {
        extractFileCopyOrReadTargets(cmdBase, tokens, idx + 1, state, baseDir, results);
        return true;
    }
    return false;
}

function extractRedirectionTargets(seg, state, baseDir, results) {
    for (const m of seg.matchAll(/(?:^|\s)(?:>>?|<<?)\s*["']?([^\s"';&|<>]+)["']?/g)) {
        const tok = m[1];
        if (!tok || tok.startsWith("&") || tok.startsWith("/dev/") || tok.startsWith("$"))
            continue;
        const { stripped, hadPluginVar } = stripPluginRootVar(tok, state.adapters);
        if (!hasExternalSchemeOrPlaceholder(stripped) && isKnownRepoPathToken(stripped, state, baseDir, false)) {
            results.push({ raw: tok, hadPluginVar, refKind: "write", optional: true });
        }
    }
}

function extractPackageRunScript(cmdBase, tokens, idx, results) {
    if (!PKG_RUNNER_TOKENS.has(cmdBase))
        return false;
    const sub = tokens[idx + 1];
    if (sub === "run" && tokens[idx + 2] && !tokens[idx + 2].startsWith("-")) {
        results.push({ pkgScript: tokens[idx + 2] });
        return true;
    }
    if (cmdBase === "npm" && sub === "test") {
        results.push({ pkgScript: "test" });
        return true;
    }
    return false;
}

function unwrapToolArgToken(rawTok) {
    if (!rawTok.startsWith("-"))
        return rawTok;
    const eq = rawTok.indexOf("=");
    return eq > 1 && eq < rawTok.length - 1 ? rawTok.slice(eq + 1) : null;
}

function classifyGenericToolPathArg(tok, isFirstArg, state, baseDir, allowTopDirMatch) {
    const { stripped, hadPluginVar } = stripPluginRootVar(tok, state.adapters);
    if (hasExternalSchemeOrPlaceholder(stripped) || (isAbsolute(stripped) && !hadPluginVar))
        return null;
    if (hadPluginVar || stripped.startsWith("./") || stripped.startsWith("../")) {
        if (SCRIPT_FILE_EXT_RE.test(stripped) || KNOWN_FILE_EXT_RE.test(stripped))
            return { raw: tok, hadPluginVar, refKind: "run", optional: false };
        return null;
    }
    if (!isKnownRepoPathToken(stripped, state, baseDir, allowTopDirMatch))
        return null;
    const hit = resolveDiskOrCodeTarget(state, normalizeRepoRelPath(baseDir, stripped, false))
        ?? resolveDiskOrCodeTarget(state, normalizeRepoRelPath("", stripped, true));
    // Skip bare single-segment subcommand verbs (e.g. `rojo build`, `cargo test`) that happen to match a dir name
    if (isFirstArg && hit?.kind === "dir" && !stripped.includes("/") && !stripped.includes("."))
        return null;
    return { raw: tok, hadPluginVar: false, refKind: "run", optional: !hit && !SCRIPT_FILE_EXT_RE.test(stripped) };
}

function extractGenericToolPathArgs(tokens, idx, state, baseDir, allowTopDirMatch, results) {
    for (let k = idx + 1; k < tokens.length; k++) {
        const tok = unwrapToolArgToken(tokens[k]);
        if (!tok) continue;
        const entry = classifyGenericToolPathArg(tok, k === idx + 1, state, baseDir, allowTopDirMatch);
        if (entry) results.push(entry);
    }
}

function extractPathsFromShellSegment(seg, state, baseDir, allowTopDirMatch, ephemeralPaths, results) {
    extractRedirectionTargets(seg, state, baseDir, results);
    const cleanedSeg = seg.replace(/(?:^|\s)(?:>>?|<<?)\s*["']?[^\s"';&|<>]+["']?/g, " ").trim();
    const tokens = tokenizeShellCommand(cleanedSeg);
    if (tokens.length === 0)
        return;

    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]))
        idx++;
    if (idx >= tokens.length)
        return;

    recordEphemeralOutputsInTokens(tokens.slice(idx), baseDir, ephemeralPaths);

    const cmdTok = tokens[idx];
    const cmdBase = posix.basename(cmdTok.replace(/\\/g, "/")).toLowerCase();
    const { stripped: cmdStripped, hadPluginVar: cmdHadVar } = stripPluginRootVar(cmdTok, state.adapters);
    const cmdNorm = normalizeRepoRelPath(baseDir, cmdStripped, cmdHadVar && !baseDir);
    const cmdIsEphemeral = Boolean(cmdNorm && isEphemeralOrGitignoredPath(state, cmdNorm, ephemeralPaths));

    if ((cmdHadVar || cmdStripped.startsWith("./") || cmdStripped.startsWith("../") || isKnownRepoPathToken(cmdStripped, state, baseDir, true))
        && !hasExternalSchemeOrPlaceholder(cmdStripped) && !cmdIsEphemeral) {
        if (cmdHadVar || cmdStripped.startsWith("./") || cmdStripped.startsWith("../") || cmdStripped.includes("/")) {
            results.push({ raw: cmdTok, hadPluginVar: cmdHadVar, refKind: "run", optional: false });
        }
    }

    if (extractPackageRunScript(cmdBase, tokens, idx, results))
        return;

    const isSubcommandRunner = (cmdBase === "deno" || cmdBase === "lune") && tokens[idx + 1] === "run";
    if (RUNNER_TOKENS.has(cmdBase) || isSubcommandRunner || cmdIsEphemeral) {
        const hit = extractRunnerScriptToken(tokens, isSubcommandRunner ? idx + 2 : idx + 1, state, baseDir);
        if (hit)
            results.push(hit);
        return;
    }

    if (extractFileMutatingOrReadTargets(cmdBase, tokens, idx, state, baseDir, results))
        return;

    if (SKIP_COMMANDS.has(cmdBase))
        return;

    extractGenericToolPathArgs(tokens, idx, state, baseDir, allowTopDirMatch, results);
}

export function extractLocalPathsFromShellLine(cmdLine, state, baseDir = "", opts = {}) {
    if (!cmdLine || typeof cmdLine !== "string")
        return [];
    const allowTopDirMatch = opts.allowTopDirMatch !== false;
    const ephemeralPaths = opts.ephemeralPaths ?? null;
    const results = [];

    for (const subCmd of unwrapCommandSubstitutions(cmdLine)) {
        for (const subSeg of subCmd.split(/(?:&&|\|\||;|\|)/)) {
            extractPathsFromShellSegment(subSeg, state, baseDir, allowTopDirMatch, ephemeralPaths, results);
        }
    }

    const strippedLine = cmdLine.replace(/(^|\s)#.*$/, "");
    for (const seg of strippedLine.split(/(?:&&|\|\||;|\|)/)) {
        extractPathsFromShellSegment(seg, state, baseDir, allowTopDirMatch, ephemeralPaths, results);
    }
    return results;
}

export function lookupPackageJsonScripts(state, baseDir) {
    if (!state.pkgScriptsCache)
        state.pkgScriptsCache = new Map();
    const key = baseDir || "";
    if (state.pkgScriptsCache.has(key))
        return state.pkgScriptsCache.get(key);
    const pkgRel = key ? `${key}/package.json` : "package.json";
    const absPkg = join(state.absRoot, pkgRel);
    let parsed = null;
    if (existsSync(absPkg)) {
        try {
            const raw = JSON.parse(readFileSync(absPkg, "utf8"));
            if (raw && typeof raw.scripts === "object" && raw.scripts !== null) {
                parsed = { pkgRel, scripts: raw.scripts };
            }
        }
        catch {
            parsed = null;
        }
    }
    state.pkgScriptsCache.set(key, parsed);
    return parsed;
}
