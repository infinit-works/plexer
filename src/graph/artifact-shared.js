/**
 * Shared generic primitives for cross-artifact discovery, docs-site auto-detection,
 * path resolution, edge emission, and POSIX shell path extraction.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, posix } from "node:path";
import { createGitignoreMatcher, isWithinRoot, resolveGitDirPath } from "../util/fs.js";
import { contentHash } from "../util/id.js";
import { compareUtf16, toPosixPath } from "../util/paths.js";
import {
    detectActiveAdapters,
    detectAdapterDocsSites,
    normalizeDocsDir,
    resolveAdapterManifestBaseDir,
    stripAdapterRootVar,
} from "./adapters.js";

export {
    createGitignoreMatcher,
    stripAdapterRootVar as stripPluginRootVar,
    resolveAdapterManifestBaseDir as resolveManifestBaseDir,
};

export const MAX_NON_CODE_ARTIFACTS = 5000;
export const MAX_ARTIFACT_BYTES = 512_000;

export const KNOWN_FILE_EXT_RE =
    /\.(?:[cm]?[jt]sx?|d\.ts|pyi?|go|rs|luau?|sh|bash|zsh|json|jsonc|json5|toml|ya?ml|md|mdx|rst|adoc|asciidoc|css|scss|sass|less|styl|pcss|html?|astro|vue|svelte|sql|proto|graphql|gql|rb|java|kts?|swift|php|c|h|cc|cpp|cxx|hpp|cs|zig|nix|exs?|dart|scala|ml|mli|tf|tfvars|hcl|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|wasm|txt|xml|csv|cfg|ini|conf|env|lock|gresources|cmake)$/i;
const SCRIPT_FILE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|sh|bash|zsh|rb|pl|lua|luau|php|ps1)$/i;
export const STATIC_ASSET_EXT_RE =
    /\.(?:svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|css|scss|sass|less|styl|pcss|wasm|mp4|webm|mp3|wav|ogg|pdf|gresources)$/i;
export const BINARY_ASSET_EXT_RE =
    /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|tiff?|woff2?|ttf|otf|eot|mp4|webm|mov|mp3|wav|ogg|flac|pdf|wasm|gresources|glb|fbx|zip|gz|tar|tgz|br|zst|exe|dll|so|dylib|o|a|class|jar|pyc|sqlite|db)$/i;
const EPHEMERAL_EXT_RE =
    /\.(?:rbxm|rbxmx|rbxl|rbxlx|zip|tar|tgz|gz|bz2|xz|whl|deb|rpm|dmg|exe|bin|out|log|tmp|bak|pid)$/i;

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
    "node",
    "node.exe",
    "bun",
    "tsx",
    "ts-node",
    "python",
    "python3",
    "sh",
    "bash",
    "zsh",
    "ruby",
    "perl",
    "luau",
    "lute",
    "php",
]);
const PKG_RUNNER_TOKENS = new Set(["npm", "pnpm", "yarn", "bun"]);
const SKIP_COMMANDS = new Set([
    "npm",
    "npx",
    "pnpm",
    "yarn",
    "git",
    "echo",
    "printf",
    "cd",
    "mkdir",
    "rm",
    "cp",
    "mv",
    "cat",
    "ls",
    "pwd",
    "export",
    "set",
    "unset",
    "true",
    "false",
    "exit",
    "test",
    "sleep",
    "curl",
    "wget",
    "grep",
    "rg",
    "sed",
    "awk",
    "find",
    "xargs",
    "sort",
    "uniq",
    "head",
    "tail",
    "wc",
    "tr",
    "cut",
    "tee",
    "chmod",
    "chown",
    "ln",
    "tar",
    "unzip",
    "zip",
    "gzip",
    "docker",
    "kubectl",
    "gh",
    "cargo",
    "go",
    "rustc",
    "pip",
    "pip3",
    "uv",
    "uvx",
    "pytest",
    "jest",
    "vitest",
    "mocha",
    "eslint",
    "prettier",
    "tsc",
    "biome",
    "ruff",
    "mypy",
    "flake8",
    "black",
    "make",
    "cmake",
    "ninja",
    "bazel",
    "gradle",
    "mvn",
    "dotnet",
    "swift",
    "zig",
    "nix",
    "brew",
    "apt",
    "apt-get",
    "pacman",
    "apk",
    "yum",
    "dnf",
    "sudo",
    "env",
    "which",
    "command",
    "exec",
    "plexer",
    "claude",
    "gemini",
    "codex",
]);
export const MIME_PREFIXES = new Set([
    "application",
    "text",
    "image",
    "audio",
    "video",
    "font",
    "multipart",
    "model",
    "message",
]);
const COMMON_RESOLVE_SUFFIXES = [
    ".js",
    ".ts",
    ".mjs",
    ".cjs",
    ".tsx",
    ".jsx",
    ".json",
    ".md",
    ".mdx",
    ".py",
    ".luau",
    ".lua",
    "/index.js",
    "/index.ts",
    "/index.mjs",
    "/index.md",
    "/index.mdx",
    "/init.luau",
    "/init.lua",
    "/__init__.py",
];
const DOCS_FRAMEWORK_MARKERS = [
    ["docs/.vitepress", "docs", ["docs/public", "public"]],
    [".vitepress", "", ["public"]],
    ["src/content/docs", "src/content/docs", ["public", "src/assets"]],
    ["website/docs", "website/docs", ["website/static", "website/public", "public"]],
    ["site/docs", "site/docs", ["site/static", "site/public", "public"]],
];

export const stripQuotes = (s) => s.replace(/^['"]|['"]$/g, "");
export const unquoteMatching = (s) => s.replace(/^(['"])(.*)\1$/, "$2");
export const dirnameRel = (relPath) => {
    const dir = posix.dirname(toPosixPath(relPath));
    return dir === "." ? "" : dir;
};

export const resolveUniqueSymbol = (state, name) =>
    state.uniqueExportedSymbolByName.get(name) ?? state.uniqueSymbolByName.get(name) ?? null;

export function recordLink(state, source, target, relation, confidence, lineNum, rawRef, refKind, reason = null) {
    state.recordEdge(
        source,
        target,
        relation,
        confidence,
        lineNum,
        reason ? { rawRef, refKind, broken: true, reason } : { rawRef, refKind, broken: false },
    );
}

export function readSmallTextStatus(absPath, maxBytes = 128_000) {
    try {
        const st = statSync(absPath);
        if (!st.isFile()) return { ok: false, reason: "not_file" };
        if (st.size > maxBytes) return { ok: false, reason: "too_large", size: st.size };
        return { ok: true, content: readFileSync(absPath, "utf8") };
    } catch (err) {
        if (err && typeof err === "object" && "code" in err) {
            return { ok: false, reason: err.code === "ENOENT" ? "enoent" : "error", err };
        }
        throw err;
    }
}

export function readSmallText(absPath, maxBytes = 128_000) {
    const res = readSmallTextStatus(absPath, maxBytes);
    return res.ok ? res.content : null;
}

function extractTomlSectionString(text, targetSection, key) {
    let section = "";
    const keyRe = new RegExp(`^${key}\\s*=\\s*["']([^"']+)["']`);
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.replace(/#.*$/, "").trim();
        const secM = /^\[+([^\]]+)\]+/.exec(line);
        if (secM) {
            section = secM[1].trim();
            continue;
        }
        const m = section === targetSection ? keyRe.exec(line) : null;
        if (m) return m[1].trim();
    }
    return null;
}

function pushDocsSite(sites, seenRoots, rootDir, publicDirs, siteUrl, configRel = null) {
    const normRoot = (rootDir || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    const rawUrl = typeof siteUrl === "string" ? siteUrl.trim().replace(/\/+$/, "") : "";
    const url = /^https?:\/\/[^/\s]+/i.test(rawUrl) ? rawUrl : null;
    const existing = seenRoots.get(normRoot);
    if (existing) {
        for (const pd of publicDirs) {
            if (pd && !existing.publicDirs.includes(pd)) existing.publicDirs.push(pd);
        }
        if (url && !existing.siteUrls.includes(url)) existing.siteUrls.push(url);
        if (configRel && !existing.configRels.includes(configRel)) existing.configRels.push(configRel);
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

/** Auto-detect documentation sites in `absRoot` sorted longest-`rootDir`-first. */
export function detectDocsSites(absRoot, adapters = null) {
    const effAdapters = adapters ?? detectActiveAdapters(absRoot);
    const sites = [];
    const seenRoots = new Map();
    const push = (rootDir, publicDirs, siteUrl = null, configRel = null) =>
        pushDocsSite(sites, seenRoots, rootDir, publicDirs, siteUrl, configRel);

    detectAdapterDocsSites(absRoot, effAdapters, {
        pushDocsSite,
        readSmallText,
        extractTomlSectionString,
        sites,
        seenRoots,
    });

    const bookText = readSmallText(join(absRoot, "book.toml"));
    if (bookText !== null) {
        const cleanSrc = normalizeDocsDir(extractTomlSectionString(bookText, "book", "src"), "src");
        if (cleanSrc !== null) {
            const absSrc = cleanSrc ? join(absRoot, cleanSrc) : absRoot;
            if (isWithinRoot(absSrc, absRoot) && existsSync(absSrc)) {
                push(cleanSrc, cleanSrc ? [`${cleanSrc}/assets`, "assets"] : ["assets"], null, "book.toml");
            }
        }
    }
    for (const mkName of ["mkdocs.yml", "mkdocs.yaml"]) {
        const mkText = readSmallText(join(absRoot, mkName));
        if (mkText === null) continue;
        const docsDir = normalizeDocsDir(/^docs_dir\s*:\s*['"]?([^'"#\n]+)['"]?/m.exec(mkText)?.[1], "docs");
        if (docsDir === null) continue;
        const absDocs = docsDir ? join(absRoot, docsDir) : absRoot;
        if (!isWithinRoot(absDocs, absRoot)) continue;
        const siteUrl = /^site_url\s*:\s*['"]?([^'"#\n]+)['"]?/m.exec(mkText)?.[1] ?? null;
        push(docsDir, docsDir ? [docsDir, `${docsDir}/assets`, "public"] : ["public"], siteUrl, mkName);
    }
    for (const [marker, rootDir, pubDirs] of DOCS_FRAMEWORK_MARKERS) {
        if (marker === ".vitepress" && seenRoots.has("docs")) continue;
        if (existsSync(join(absRoot, marker))) push(rootDir, pubDirs);
    }
    if (
        existsSync(join(absRoot, "docs")) &&
        !seenRoots.has("docs") &&
        ["index.md", "index.mdx", "README.md"].some((f) => existsSync(join(absRoot, "docs", f)))
    ) {
        push("docs", ["docs/public", "docs/static", "public"]);
    }
    sites.sort((a, b) => b.rootDir.length - a.rootDir.length || compareUtf16(a.rootDir, b.rootDir));
    return sites;
}

/** Detect this repository's own `owner/repo` slug(s) from local config files (GitHub, GitLab, Bitbucket, Codeberg). */
export function detectSelfRepoSlugs(absRoot, adapters = null) {
    const effAdapters = adapters ?? detectActiveAdapters(absRoot);
    const slugs = new Set();
    const addUrl = (raw) => {
        const m =
            typeof raw === "string"
                ? /(?:github\.com|gitlab\.com|bitbucket\.org|codeberg\.org)[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:[/?#]|$)/i.exec(
                      raw.trim(),
                  )
                : null;
        if (m) slugs.add(m[1].toLowerCase());
    };
    const pkgTxt = readSmallText(join(absRoot, "package.json"));
    if (pkgTxt) {
        try {
            const pkg = JSON.parse(pkgTxt);
            addUrl(typeof pkg?.repository === "string" ? pkg.repository : pkg?.repository?.url);
        } catch (err) {
            if (!(err instanceof SyntaxError)) throw err;
        }
    }
    const gitCfgFiles = [];
    const gitdir = resolveGitDirPath(absRoot);
    if (gitdir) {
        gitCfgFiles.push(join(gitdir, "config"));
        const commonRaw = readSmallText(join(gitdir, "commondir"));
        if (commonRaw) {
            const commonAbs = posix.isAbsolute(commonRaw.trim()) ? commonRaw.trim() : join(gitdir, commonRaw.trim());
            gitCfgFiles.push(join(commonAbs, "config"));
        }
    }
    for (const absCfg of [
        ...gitCfgFiles,
        ...[
            "Cargo.toml",
            "mkdocs.yml",
            "mkdocs.yaml",
            ...(effAdapters.roblox ? ["luaudocs.toml", "moonwave.toml"] : []),
        ].map((f) => join(absRoot, f)),
    ]) {
        const txt = readSmallText(absCfg);
        if (!txt) continue;
        for (const m of txt.matchAll(/(?:url|repo_url|repository|gitRepoUrl)\s*[:=]\s*['"]?([^'"\s#]+)/gi))
            addUrl(m[1]);
    }
    return slugs;
}

export function unwrapSelfRepoRawOrBlobUrl(rawUrl, selfRepoSlugs, repoFileSet = null) {
    if (!rawUrl || !selfRepoSlugs?.size) return null;
    const m =
        /^https?:\/\/(?:raw\.githubusercontent\.com\/([^/]+\/[^/]+)\/(.+)|(?:github\.com|gitlab\.com|codeberg\.org)\/([^/]+\/[^/]+)\/(?:-\/)?(?:blob|raw)\/(.+))$/i.exec(
            rawUrl.trim(),
        );
    const slug = (m?.[1] ?? m?.[3])?.toLowerCase();
    const rest = m?.[2] ?? m?.[4] ?? "";
    if (!slug || !selfRepoSlugs.has(slug) || !rest) return null;
    const parts = rest.split("/");
    if (repoFileSet && parts.length > 1) {
        for (let i = 1; i < parts.length; i++) {
            const cand = parts.slice(i).join("/").split(/[?#]/)[0];
            if (repoFileSet.has(cand)) return parts.slice(i).join("/");
        }
    }
    return parts.length > 1 ? parts.slice(1).join("/") : null;
}

export function findDocsSiteForPath(docsSites, relPath) {
    if (!Array.isArray(docsSites) || !docsSites.length) return null;
    const norm = toPosixPath(relPath).replace(/^\.\//, "");
    return docsSites.find((s) => !s.rootDir || norm === s.rootDir || norm.startsWith(`${s.rootDir}/`)) ?? null;
}

export function findDocsSiteForConfig(docsSites, configRel) {
    return Array.isArray(docsSites) && docsSites.length
        ? (docsSites.find((s) => s.configRels.includes(configRel)) ?? docsSites[0])
        : null;
}

export function normalizeRepoRelPath(baseDirRel, rawPath, repoRelative = false) {
    if (typeof rawPath !== "string" || /[\0-\x1f\x7f]/.test(rawPath)) return null;
    const cleaned = rawPath.trim().replace(/\\/g, "/");
    if (!cleaned || cleaned === "." || cleaned === "/") return null;
    const joined = cleaned.startsWith("/")
        ? cleaned.replace(/^\/+/, "")
        : repoRelative || !baseDirRel || baseDirRel === "."
          ? cleaned
          : `${baseDirRel}/${cleaned}`;
    const norm = posix.normalize(joined).replace(/^\.\//, "").replace(/\/+$/, "");
    return !norm || norm === "." || norm === ".." || norm.startsWith("../") || norm.startsWith("..\\") ? null : norm;
}

export function hasExternalSchemeOrPlaceholder(raw, opts = null) {
    if (!raw || typeof raw !== "string" || /[\0-\x1f\x7f]/.test(raw)) return true;
    const t = raw.trim();
    const badChars = opts?.allowBrackets ? /[<>{}$*?|"'`]/ : /[<>{}$*?[\]|"'`]/;
    return (
        !t ||
        t.startsWith("#") ||
        t.startsWith("//") ||
        t.startsWith("~") ||
        /^[a-z][a-z0-9+.-]*:/i.test(t) ||
        badChars.test(t) ||
        (!opts?.allowBrackets && t.includes("..."))
    );
}

export function resolveDiskOrCodeTarget(state, relPath) {
    if (!relPath) return null;
    if (state.codeNodeById.has(relPath)) return { target: relPath, kind: "code" };
    if (state.artifactNodeById.has(relPath)) return { target: relPath, kind: "artifact" };
    const kind = state.repoFileSet?.has(relPath)
        ? "file"
        : state.repoDirSet?.has(relPath)
          ? "dir"
          : state.diskStatKind(relPath);
    if (kind === "file") {
        state.ensureAssetNode(relPath);
        return { target: relPath, kind: "asset" };
    }
    return kind === "dir" ? { target: relPath, kind: "dir" } : null;
}

export function tryResolveWithSuffixes(state, baseRel, suffixes, allowDir = true) {
    if (!baseRel) return null;
    const direct = resolveDiskOrCodeTarget(state, baseRel);
    if (direct && (allowDir || direct.kind !== "dir")) return direct;
    if (!extname(baseRel)) {
        for (const sfx of suffixes) {
            const hit = resolveDiskOrCodeTarget(state, `${baseRel}${sfx}`);
            if (hit && (allowDir || hit.kind !== "dir")) return hit;
        }
    }
    return allowDir ? null : direct;
}

export function resolveFileOrDirWithCommonExts(state, relPath, tryExts = false) {
    return tryExts
        ? tryResolveWithSuffixes(state, relPath, COMMON_RESOLVE_SUFFIXES, true)
        : resolveDiskOrCodeTarget(state, relPath);
}

export function validateLineRangeOnFile(state, resolvedPath, lineStart, lineEnd) {
    if (!Number.isInteger(lineStart) || lineStart <= 0) return { valid: true };
    const total = state.fileLineCount(resolvedPath);
    return total !== null && (lineStart > total || (Number.isInteger(lineEnd) && lineEnd > total))
        ? { valid: false, reason: "line_out_of_range" }
        : { valid: true };
}

export function findValueLine(lines, needle, startLine = 0) {
    if (!needle || !lines.length) return 1;
    const quoted = JSON.stringify(needle);
    const singleQuoted = `'${needle}'`;
    for (let k = 0; k < lines.length; k++) {
        const idx = (startLine + k) % lines.length;
        if (lines[idx].includes(quoted) || lines[idx].includes(singleQuoted)) return idx + 1;
    }
    const esc = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const boundaryRe = new RegExp(`(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`);
    for (let k = 0; k < lines.length; k++) {
        const idx = (startLine + k) % lines.length;
        if (boundaryRe.test(lines[idx])) return idx + 1;
    }
    return 1;
}

export function isEphemeralOrGitignoredPath(state, relPath, ephemeralPaths = null) {
    if (!relPath) return true;
    if (ephemeralPaths && ephemeralPaths.has(relPath)) return true;
    return EPHEMERAL_EXT_RE.test(relPath) || Boolean(state.gitignore?.isIgnored(relPath, false));
}

export function emitResolvedManifestPath(state, manifestRel, baseDir, rawRef, refKind, lineNum, opts = {}) {
    if (typeof rawRef !== "string") return null;
    const trimmed = rawRef.trim();
    if (!trimmed) return null;
    const { stripped, hadPluginVar } = stripAdapterRootVar(trimmed, state.adapters);
    if (hasExternalSchemeOrPlaceholder(stripped) || (isAbsolute(stripped) && !hadPluginVar)) return null;
    const clean = stripped.replace(/^\.\//, "").replace(/\/+$/, "");
    const primaryNorm =
        clean && clean !== "." ? normalizeRepoRelPath(baseDir, stripped, hadPluginVar && !baseDir) : null;
    if (!primaryNorm || primaryNorm === manifestRel) return null;

    const fallbackNorm = baseDir ? normalizeRepoRelPath("", clean, true) : null;
    const tryExts = Boolean(opts.tryExts);
    const hit =
        resolveFileOrDirWithCommonExts(state, primaryNorm, tryExts) ??
        (fallbackNorm && fallbackNorm !== primaryNorm
            ? resolveFileOrDirWithCommonExts(state, fallbackNorm, tryExts)
            : null);
    if (hit) {
        const rel =
            opts.relation ??
            (STATIC_ASSET_EXT_RE.test(hit.target) && opts.assetIfStatic ? "asset_link" : "manifest_link");
        recordLink(state, manifestRel, hit.target, rel, "extracted", lineNum, trimmed, refKind);
        return hit;
    }
    if (!opts.optional && !isEphemeralOrGitignoredPath(state, primaryNorm, opts.ephemeralPaths))
        recordLink(
            state,
            manifestRel,
            primaryNorm,
            opts.relation ?? "manifest_link",
            "extracted",
            lineNum,
            trimmed,
            refKind,
            "missing_target",
        );
    return null;
}

export function makeArtifactNode(relPath, kind, content = null, opts = {}) {
    const isText = typeof content === "string";
    const lineCount = isText ? (content.length === 0 ? 0 : content.split(/\r?\n/).length) : undefined;
    const chars = isText ? content.length : Number.isFinite(opts.size) ? Number(opts.size) : 0;
    return {
        id: relPath,
        path: relPath,
        kind,
        name: basename(relPath),
        span: `L1-L${isText ? Math.max(1, lineCount) : 1}`,
        signature: null,
        exported: false,
        artifact: true,
        body_hash: opts.hash ?? contentHash(isText ? content : `${relPath}:${chars}`),
        chars,
        ...(isText ? { lineCount } : {}),
        summary: null,
    };
}

// ---------------------------------------------------------------------------
// Generic POSIX shell path & command analyzer
// ---------------------------------------------------------------------------

const RUNNER_EVAL_FLAGS = new Set(["-e", "--eval", "-p", "--print", "-c", "-m"]);
const RUNNER_VALUE_FLAGS = new Set([
    "-r",
    "--require",
    "--import",
    "--loader",
    "-I",
    "--settings",
    "--defs",
    "--env-file",
    "--env-file-if-exists",
]);
const FILE_COPY_OR_READ_CMDS = new Set(["tee", "cp", "mv", "cat", "grep"]);
const FILE_WRITE_CMDS = new Set(["tee", "cp", "mv"]);
const SHELL_REDIR_RE = /(?:^|\s)(?:>>?|<<?)\s*["']?([^\s"';&|<>]+)["']?/g;

/** The characters outside quotes, each with its place. In a shell, a backslash there takes the next one with it. */
export function* unquotedChars(text, isShell = false) {
    let quote = null;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (ch === "\\" && quote === '"') i++;
            else if (ch === quote) quote = null;
        } else if (ch === "\\" && isShell) i++;
        else if (ch === "'" || ch === '"') quote = ch;
        else yield [ch, i];
    }
}

export function stripShellComment(cmdLine) {
    for (const [ch, i] of unquotedChars(cmdLine, true)) {
        if (ch === "#" && (i === 0 || /\s/.test(cmdLine[i - 1]))) return cmdLine.slice(0, i);
    }
    return cmdLine;
}

function splitShellSegments(line) {
    const segs = [];
    let start = 0;
    for (const [ch, i] of unquotedChars(line, true)) {
        const isPair = (ch === "|" || ch === "&") && line[i + 1] === ch;
        if (i < start || !(isPair || ch === ";" || ch === "|")) continue;
        segs.push(line.slice(start, i));
        start = i + (isPair ? 2 : 1);
    }
    segs.push(line.slice(start));
    return segs.filter((seg) => seg.trim());
}

function unwrapCommandSubstitutions(cmdLine) {
    const subCmds = [];
    let quote = null;
    for (let i = 0; i < cmdLine.length; i++) {
        const ch = cmdLine[i];
        if (quote === "'") {
            if (ch === "'") quote = null;
            continue;
        }
        if (ch === "\\") {
            i++;
            continue;
        }
        if (ch === '"') {
            quote = quote === '"' ? null : '"';
            continue;
        }
        if (ch !== "$" || cmdLine[i + 1] !== "(") continue;
        let depth = 1,
            j = i + 2,
            innerQuote = null;
        while (j < cmdLine.length && depth > 0) {
            const c = cmdLine[j];
            if (innerQuote === "'") {
                if (c === "'") innerQuote = null;
                j++;
                continue;
            }
            if (c === "\\") {
                j += 2;
                continue;
            }
            if (c === "'" || c === '"') {
                innerQuote = innerQuote === c ? null : c;
                j++;
                continue;
            }
            if (c === "(") depth++;
            else if (c === ")") depth--;
            j++;
        }
        if (depth === 0) {
            const inner = cmdLine.slice(i + 2, j - 1).trim();
            if (inner) subCmds.push(inner);
            i = j - 1;
        }
    }
    return subCmds;
}

function recordEphemeralOutputs(tokens, baseDir, ephemeralPaths) {
    if (!ephemeralPaths) return;
    const addOut = (raw) => {
        const norm = normalizeRepoRelPath(baseDir, raw, false);
        if (norm) ephemeralPaths.add(norm);
        else if (!raw.includes("/") && !raw.includes("\\")) ephemeralPaths.add(raw);
    };
    const cmdBase = posix.basename((tokens[0] || "").replace(/\\/g, "/")).toLowerCase();
    const isArchiveOrChmod = cmdBase === "unzip" || cmdBase === "tar" || cmdBase === "chmod";
    for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        if ((tok === "-o" || tok === "--output" || tok === "-O") && tokens[i + 1]) addOut(tokens[i + 1]);
        else if (tok.startsWith("--output=")) addOut(tok.slice(9));
        else if (isArchiveOrChmod && i > 0 && !tok.startsWith("-")) {
            const norm = normalizeRepoRelPath(baseDir, tok, false);
            if (norm && !tok.includes("/")) ephemeralPaths.add(norm);
            if (cmdBase === "chmod" && tok.startsWith("./") && tok.length > 2 && !tok.slice(2).includes("/"))
                ephemeralPaths.add(tok.slice(2));
        }
    }
}

function isKnownRepoPathToken(stripped, state, baseDir, allowTopDirMatch) {
    if (!stripped || hasExternalSchemeOrPlaceholder(stripped) || isAbsolute(stripped)) return false;
    const norm = normalizeRepoRelPath(baseDir, stripped, false);
    if (norm && resolveDiskOrCodeTarget(state, norm)) return true;
    const repoNorm = baseDir ? normalizeRepoRelPath("", stripped, true) : norm;
    if (repoNorm && resolveDiskOrCodeTarget(state, repoNorm)) return true;
    if (!allowTopDirMatch || !stripped.includes("/")) return false;
    const top = stripped.slice(0, stripped.indexOf("/"));
    return (
        (state.topLevelDirs.has(top) || ARTIFACT_DOT_ROOTS.has(top)) &&
        (SCRIPT_FILE_EXT_RE.test(stripped) || KNOWN_FILE_EXT_RE.test(stripped))
    );
}

function parseLocalShellTok(tok, adapters) {
    const { stripped, hadPluginVar } = stripAdapterRootVar(tok, adapters);
    return hasExternalSchemeOrPlaceholder(stripped) || (isAbsolute(stripped) && !hadPluginVar)
        ? null
        : { stripped, hadPluginVar };
}

function pushKnownShellTok(segCtx, tok, refKind, allowTopDir) {
    const p = parseLocalShellTok(tok, segCtx.state.adapters);
    if (p && isKnownRepoPathToken(p.stripped, segCtx.state, segCtx.baseDir, allowTopDir))
        segCtx.results.push({ raw: tok, hadPluginVar: p.hadPluginVar, refKind, optional: true });
}

const NODE_PRELOAD = /^(?:-r|--require|--import|--(?:experimental-)?loader)(?:=(.*))?$/;

function extractRunnerScriptArg(segCtx, tokens, startIdx, cmdBase) {
    const node = cmdBase === "node" || cmdBase === "node.exe";
    for (let k = startIdx; k < tokens.length; k++) {
        const tok = tokens[k];
        if (RUNNER_EVAL_FLAGS.has(tok)) return;
        const preload = node && NODE_PRELOAD.exec(tok);
        if (preload) {
            const raw = preload[1] ?? tokens[++k];
            const p = raw && parseLocalShellTok(raw, segCtx.state.adapters);
            // Bare specifiers (including scoped packages) resolve through Node, not the repository.
            if (p && (p.hadPluginVar || /^\.{1,2}[\\/]/.test(p.stripped))) {
                segCtx.results.push({ raw, hadPluginVar: p.hadPluginVar, refKind: "run", optional: false });
            }
            continue;
        }
        if (tok.startsWith("-")) {
            if (RUNNER_VALUE_FLAGS.has(tok)) k++;
            continue;
        }
        const p = parseLocalShellTok(tok, segCtx.state.adapters);
        if (!p) return;
        if (
            p.hadPluginVar ||
            p.stripped.startsWith("./") ||
            p.stripped.startsWith("../") ||
            p.stripped.includes("/") ||
            SCRIPT_FILE_EXT_RE.test(p.stripped)
        )
            segCtx.results.push({ raw: tok, hadPluginVar: p.hadPluginVar, refKind: "run", optional: false });
        else if (isKnownRepoPathToken(p.stripped, segCtx.state, segCtx.baseDir, false))
            segCtx.results.push({ raw: tok, hadPluginVar: p.hadPluginVar, refKind: "run", optional: true });
        return;
    }
}

function tryExtractSpecialCmdArgs(segCtx, cmdBase, tokens, idx) {
    if (cmdBase === "git" && tokens[idx + 1] === "add") {
        for (let k = idx + 2; k < tokens.length; k++) {
            const tok = tokens[k];
            const p =
                !tok.startsWith("-") && tok !== "." && tok !== "--"
                    ? parseLocalShellTok(tok, segCtx.state.adapters)
                    : null;
            if (p) segCtx.results.push({ raw: tok, hadPluginVar: p.hadPluginVar, refKind: "write", optional: true });
        }
        return true;
    }
    if (cmdBase === "sed" && tokens.slice(idx + 1).some((t) => t === "-i" || t.startsWith("-i"))) {
        const last = tokens[tokens.length - 1];
        if (last && !last.startsWith("-")) pushKnownShellTok(segCtx, last, "write", true);
        return true;
    }
    if (FILE_COPY_OR_READ_CMDS.has(cmdBase)) {
        const refKind = FILE_WRITE_CMDS.has(cmdBase) ? "write" : "run";
        for (let k = idx + 1; k < tokens.length; k++)
            if (!tokens[k].startsWith("-")) pushKnownShellTok(segCtx, tokens[k], refKind, false);
        return true;
    }
    return SKIP_COMMANDS.has(cmdBase);
}

function extractGenericShellArgs(segCtx, tokens, idx) {
    const { state, baseDir, allowTopDirMatch, results } = segCtx;
    for (let k = idx + 1; k < tokens.length; k++) {
        const rawTok = tokens[k];
        const eq = rawTok.startsWith("-") ? rawTok.indexOf("=") : -1;
        const tok = !rawTok.startsWith("-") ? rawTok : eq > 1 && eq < rawTok.length - 1 ? rawTok.slice(eq + 1) : null;
        const p = tok ? parseLocalShellTok(tok, state.adapters) : null;
        if (!p) continue;
        if (p.hadPluginVar || p.stripped.startsWith("./") || p.stripped.startsWith("../")) {
            if (SCRIPT_FILE_EXT_RE.test(p.stripped) || KNOWN_FILE_EXT_RE.test(p.stripped))
                results.push({ raw: tok, hadPluginVar: p.hadPluginVar, refKind: "run", optional: false });
            continue;
        }
        if (!isKnownRepoPathToken(p.stripped, state, baseDir, allowTopDirMatch)) continue;
        const hit =
            resolveDiskOrCodeTarget(state, normalizeRepoRelPath(baseDir, p.stripped, false)) ??
            resolveDiskOrCodeTarget(state, normalizeRepoRelPath("", p.stripped, true));
        if (k === idx + 1 && hit?.kind === "dir" && !p.stripped.includes("/") && !p.stripped.includes(".")) continue;
        results.push({
            raw: tok,
            hadPluginVar: false,
            refKind: "run",
            optional: !hit && !SCRIPT_FILE_EXT_RE.test(p.stripped),
        });
    }
}

function extractPathsFromShellSegment(seg, segCtx) {
    const { state, baseDir, ephemeralPaths, results } = segCtx;
    for (const m of seg.matchAll(SHELL_REDIR_RE)) {
        if (m[1] && !m[1].startsWith("&") && !m[1].startsWith("/dev/") && !m[1].startsWith("$"))
            pushKnownShellTok(segCtx, m[1], "write", false);
    }
    const tokens = [
        ...seg
            .replace(SHELL_REDIR_RE, " ")
            .trim()
            .matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(\S+)/g),
    ].map((m) => m[1] ?? m[2] ?? m[3]);

    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx++;
    if (idx >= tokens.length) return;
    recordEphemeralOutputs(tokens.slice(idx), baseDir, ephemeralPaths);

    const cmdTok = tokens[idx];
    const cmdBase = posix.basename(cmdTok.replace(/\\/g, "/")).toLowerCase();
    const { stripped: cmdStripped, hadPluginVar: cmdHadVar } = stripAdapterRootVar(cmdTok, state.adapters);
    const cmdNorm = normalizeRepoRelPath(baseDir, cmdStripped, cmdHadVar && !baseDir);
    const cmdIsEphemeral = Boolean(cmdNorm && isEphemeralOrGitignoredPath(state, cmdNorm, ephemeralPaths));

    const isExplicitCmd = cmdHadVar || cmdStripped.startsWith("./") || cmdStripped.startsWith("../");
    if (
        (isExplicitCmd || (cmdStripped.includes("/") && isKnownRepoPathToken(cmdStripped, state, baseDir, true))) &&
        !hasExternalSchemeOrPlaceholder(cmdStripped) &&
        !cmdIsEphemeral
    ) {
        results.push({ raw: cmdTok, hadPluginVar: cmdHadVar, refKind: "run", optional: false });
    }

    if (PKG_RUNNER_TOKENS.has(cmdBase)) {
        const sub = tokens[idx + 1];
        if (sub === "run" && tokens[idx + 2] && !tokens[idx + 2].startsWith("-")) {
            results.push({ pkgScript: tokens[idx + 2] });
            return;
        }
        if (cmdBase === "npm" && sub === "test") {
            results.push({ pkgScript: "test" });
            return;
        }
    }

    const isSubRunner = (cmdBase === "deno" || cmdBase === "lune") && tokens[idx + 1] === "run";
    if (RUNNER_TOKENS.has(cmdBase) || isSubRunner) {
        extractRunnerScriptArg(segCtx, tokens, isSubRunner ? idx + 2 : idx + 1, cmdBase);
        return;
    }

    if (tryExtractSpecialCmdArgs(segCtx, cmdBase, tokens, idx)) return;
    extractGenericShellArgs(segCtx, tokens, idx);
}

export function extractLocalPathsFromShellLine(cmdLine, state, baseDir = "", opts = {}) {
    if (!cmdLine || typeof cmdLine !== "string") return [];
    const segCtx = {
        state,
        baseDir,
        allowTopDirMatch: opts.allowTopDirMatch !== false,
        ephemeralPaths: opts.ephemeralPaths ?? null,
        results: [],
    };
    const scanLine = (line) => {
        for (const seg of splitShellSegments(line)) extractPathsFromShellSegment(seg, segCtx);
    };
    const uncommented = stripShellComment(cmdLine);
    for (const subCmd of unwrapCommandSubstitutions(uncommented)) scanLine(subCmd);
    scanLine(uncommented);
    return segCtx.results;
}

export function lookupPackageJsonScripts(state, baseDir) {
    state.pkgScriptsCache ??= new Map();
    const key = baseDir || "";
    if (state.pkgScriptsCache.has(key)) return state.pkgScriptsCache.get(key);
    const pkgRel = key ? `${key}/package.json` : "package.json";
    let parsed = null;
    const txt = readSmallText(join(state.absRoot, pkgRel), MAX_ARTIFACT_BYTES);
    if (txt) {
        try {
            const raw = JSON.parse(txt);
            if (raw?.scripts && typeof raw.scripts === "object") parsed = { pkgRel, scripts: raw.scripts };
        } catch (err) {
            if (!(err instanceof SyntaxError)) throw err;
        }
    }
    state.pkgScriptsCache.set(key, parsed);
    return parsed;
}

export function emitShellCommandPaths(state, relPath, baseDir, shellCmd, lineNum, opts = {}) {
    const {
        relation,
        refKind = "manifest_path",
        writeRefKind = refKind,
        pkgScriptRefKind = refKind,
        transitivePkgScripts = false,
        followPkgScripts = true,
        forceOptional = false,
        ephemeralPaths = null,
    } = opts;
    for (const item of extractLocalPathsFromShellLine(shellCmd, state, baseDir, { ephemeralPaths })) {
        if (item.pkgScript) {
            if (!followPkgScripts) continue;
            const pkgInfo = lookupPackageJsonScripts(state, baseDir);
            if (!pkgInfo) continue;
            emitResolvedManifestPath(state, relPath, "", pkgInfo.pkgRel, pkgScriptRefKind, lineNum, {
                relation,
                optional: true,
            });
            const body = transitivePkgScripts ? pkgInfo.scripts?.[item.pkgScript] : null;
            if (typeof body === "string") {
                emitShellCommandPaths(state, relPath, baseDir, body, lineNum, {
                    relation,
                    refKind: pkgScriptRefKind,
                    writeRefKind: pkgScriptRefKind,
                    followPkgScripts: false,
                    forceOptional: true,
                    ephemeralPaths,
                });
            }
            continue;
        }
        if (item.raw) {
            emitResolvedManifestPath(
                state,
                relPath,
                baseDir,
                item.raw,
                item.refKind === "write" ? writeRefKind : refKind,
                lineNum,
                {
                    relation,
                    optional: Boolean(forceOptional || item.optional),
                    tryExts: true,
                    ephemeralPaths,
                },
            );
        }
    }
}
