/**
 * Shared repository file discovery and categorization (`listRepoFiles`, `listSourceFiles`, `listSourceStats`).
 *
 * Shared between `build.js`, `fingerprint.js`, `artifact-links.js`, `ask/docs-md.js`, and
 * `health/repo-integrity.js` so every subsystem observes the exact same ignore policy and file catalog.
 */
import { existsSync, statSync } from "node:fs";
import { basename, extname, posix, resolve, sep } from "node:path";
import { FILE_NODE_KINDS, NON_CODE_FILE_NODE_KINDS, takeCachedStat, walkDir } from "../util/fs.js";
import { pathUnderPrefix, relPosix } from "../util/paths.js";
import { readWalkConfig } from "../util/state.js";
import { detectActiveAdapters, isAdapterManifestFilename } from "./adapters.js";
import {
    containerExtensions,
    containerLangOf,
    depthExtensions,
    genericExtensions,
    genericLangOf,
    languageOf,
} from "./languages.js";

export { FILE_NODE_KINDS, NON_CODE_FILE_NODE_KINDS };

export const DEFAULT_MAX_NON_CODE_FILES = 5000;

const DOC_EXT_RE = /\.(?:md|mdx|rst|adoc|asciidoc)$/i;
const DOC_BASENAMES = new Set([
    "llms.txt",
    "readme",
    "changelog",
    "changes",
    "history",
    "license",
    "licence",
    "notice",
    "authors",
    "contributors",
    "copying",
    "contributing",
    "security",
]);

const GENERIC_MANIFEST_NAMES = new Set([
    "package.json",
    "composer.json",
    "pyproject.toml",
    "cargo.toml",
    "go.mod",
    "go.work",
    "cmakelists.txt",
    "mkdocs.yml",
    "mkdocs.yaml",
    "book.toml",
    "typedoc.json",
    "wrangler.toml",
    "wrangler.jsonc",
    "deno.json",
    "deno.jsonc",
    "bunfig.toml",
    "codeowners",
    "makefile",
    "gnumakefile",
    "justfile",
    "taskfile.yml",
    "taskfile.yaml",
    "pubspec.yaml",
    "package.swift",
    "foundry.toml",
    "remappings.txt",
    "gemfile",
    "podfile",
    "pom.xml",
    "meson.build",
    "build.bazel",
    "module.bazel",
    "workspace",
    "workspace.bazel",
    "vercel.json",
    "netlify.toml",
    "fly.toml",
    "renovate.json",
    "renovate.json5",
    "turbo.json",
    "nx.json",
    "pnpm-workspace.yaml",
    "lerna.json",
    "biome.json",
    "biome.jsonc",
    ".jsconfig",
]);

const WEB_EXT_RE = /\.(?:html?|css|scss|sass|less|styl|pcss)$/i;
const ASSET_EXT_RE = /\.(?:svg|png|jpe?g|gif|webp|avif|ico|bmp|tiff?|woff2?|ttf|otf|eot|mp4|webm|mov|mp3|wav|ogg|flac|pdf|wasm|gresources|glb|gltf|fbx)$/i;
const CONFIG_EXT_RE = /\.(?:json|jsonc|json5|ya?ml|toml|ini|cfg|conf|properties|xml|lock|lockb)$/i;
const CONFIG_BASENAMES = new Set([
    ".editorconfig",
    ".gitignore",
    ".gitattributes",
    ".gitmodules",
    ".dockerignore",
    ".npmignore",
    ".prettierignore",
    ".eslintignore",
    ".browserslistrc",
    ".nvmrc",
    ".node-version",
    ".python-version",
    ".ruby-version",
    ".tool-versions",
    ".eslintrc",
    ".prettierrc",
    ".babelrc",
    ".stylelintrc",
    ".npmrc.example",
    ".env.example",
    ".env.sample",
    ".env.template",
    ".env.defaults",
    ".env.dist",
    ".env.schema",
]);

function compareUtf16(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}

/** True when `relPosixPath` is a CI workflow, action, git hook, or automation script path. */
export function isWorkflowFilePath(relPosixPath) {
    if (!relPosixPath)
        return false;
    const lower = relPosixPath.toLowerCase();
    return /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(lower)
        || /^\.github\/actions\/.+\/action\.ya?ml$/i.test(lower)
        || /^\.github\/scripts\/.+$/i.test(lower)
        || /^\.husky\/[^/_][^/]*$/.test(relPosixPath)
        || lower === ".gitlab-ci.yml"
        || /^\.gitlab\/.+\.ya?ml$/i.test(lower)
        || lower === ".circleci/config.yml"
        || /^\.circleci\/.+\.ya?ml$/i.test(lower)
        || /^azure-pipelines(?:\.[^/]+)?\.ya?ml$/i.test(lower)
        || /^\.buildkite\/[^/]+\.ya?ml$/i.test(lower)
        || lower === ".pre-commit-config.yaml"
        || lower === ".pre-commit-config.yml"
        || lower === "lefthook.yml"
        || lower === ".lefthook.yml";
}

/** True when `fileName` is a manifest or build-system file (generic or active-adapter). */
export function isManifestFileName(fileName, adapters = null) {
    if (!fileName)
        return false;
    const base = basename(fileName);
    const lower = base.toLowerCase();
    if (GENERIC_MANIFEST_NAMES.has(lower))
        return true;
    if (/^(?:ts|js)config(?:\.[^/]+)?\.json$/i.test(base))
        return true;
    if (/^(?:docker-)?compose(?:\.[^/]+)?\.ya?ml$/i.test(base))
        return true;
    if (/^dockerfile(?:\.[^/]+)?$/i.test(base))
        return true;
    if (/^(?:build|settings)\.gradle(?:\.kts)?$/i.test(base))
        return true;
    if (adapters && isAdapterManifestFilename(base, adapters))
        return true;
    return false;
}

/** True when `path` is claimed by a Tree-sitter code grammar (depth, breadth, or container). */
export function isCodeSourceFile(path) {
    return languageOf(path) !== null || genericLangOf(path) !== null || containerLangOf(path) !== null;
}

/** Classify any repo-relative POSIX path into one of the 8 unified repo file categories. */
export function classifyRepoFileKind(relPosixPath, adapters = null) {
    if (!relPosixPath)
        return "other";
    if (isWorkflowFilePath(relPosixPath))
        return "workflow";
    if (isCodeSourceFile(relPosixPath))
        return "code";
    const base = posix.basename(relPosixPath);
    const lower = base.toLowerCase();
    if (DOC_EXT_RE.test(lower) || DOC_BASENAMES.has(lower))
        return "doc";
    if (isManifestFileName(base, adapters))
        return "manifest";
    if (WEB_EXT_RE.test(lower))
        return "web";
    if (ASSET_EXT_RE.test(lower))
        return "asset";
    if (CONFIG_EXT_RE.test(lower) || CONFIG_BASENAMES.has(lower) || base.startsWith("."))
        return "config";
    return "other";
}

/** Every extension plexer has a parser for (depth + breadth + container), sorted
 * and de-duped — the authoritative answer to "what does `-e` actually support". */
export function supportedExtensions() {
    return [...new Set([...depthExtensions(), ...genericExtensions(), ...containerExtensions()])].sort();
}

/** Normalize a user-supplied extension: ensure a leading dot, lower-case. */
function normExt(e) {
    const t = e.trim().toLowerCase();
    return t.startsWith(".") ? t : `.${t}`;
}

/**
 * The subset of user-supplied `-e` extensions that no parser claims (depth or breadth).
 * The CLI warns on whatever this returns so an unsupported extension is never a quiet no-op.
 */
export function unsupportedExtensions(exts) {
    const supported = new Set(supportedExtensions());
    return exts.filter((e) => !supported.has(normExt(e)));
}

/** Keep only files whose repo-relative path is at or under one of `onlyDirs`.
 * No-op when `onlyDirs` is empty/absent. The whitelist is carried in the graph
 * itself (the fingerprint records it at build time), never in the source repo,
 * so a build and the query-path freshness probe read the identical set. */
export function filterByOnlyDirs(files, root, onlyDirs) {
    if (!onlyDirs || onlyDirs.size === 0)
        return files;
    const dirs = [...onlyDirs];
    return files.filter((abs) => {
        const rel = relPosix(root, abs);
        return dirs.some((d) => pathUnderPrefix(rel, d));
    });
}

function addAncestorDirs(relPath, dirSet) {
    let dir = posix.dirname(relPath);
    while (dir && dir !== "." && dir !== "/") {
        if (dirSet.has(dir))
            break;
        dirSet.add(dir);
        dir = posix.dirname(dir);
    }
}

const NON_CODE_CAP_PRIORITY = ["workflow", "manifest", "doc", "web", "config", "asset", "other"];

/**
 * Unified repository file discovery returning categorized files
 * (`code`, `doc`, `manifest`, `workflow`, `web`, `asset`, `config`, `other`),
 * plus precomputed `fileSet`, `dirSet`, and active ecosystem `adapters`.
 */
function resolveRepoWalkList(absRoot, absOutDir, opts) {
    if (Array.isArray(opts.walked))
        return opts.walked;
    const walkCfg = opts.includeDirs !== undefined
        ? {
            includeDirs: opts.includeDirs,
            followSubmodules: Boolean(opts.followSubmodules),
            followNestedRepos: Boolean(opts.followNestedRepos),
        }
        : readWalkConfig(absRoot, absOutDir);
    return walkDir(absRoot, walkCfg.includeDirs, {
        followSubmodules: walkCfg.followSubmodules,
        followNestedRepos: walkCfg.followNestedRepos,
    });
}

function collectNormalizedRepoEntries(filtered, absRoot) {
    const rawEntries = [];
    const fileSet = new Set();
    const dirSet = new Set();
    for (let i = 0; i < filtered.length; i++) {
        const absPath = resolve(filtered[i]);
        const relPath = relPosix(absRoot, absPath);
        if (!relPath || relPath.startsWith("..") || relPath === "." || fileSet.has(relPath))
            continue;
        fileSet.add(relPath);
        addAncestorDirs(relPath, dirSet);
        rawEntries.push({ absPath, relPath });
    }
    rawEntries.sort((a, b) => compareUtf16(a.relPath, b.relPath));
    return { rawEntries, fileSet, dirSet };
}

function selectCappedNonCodeFiles(byCategory, maxNonCode) {
    const nonCode = [];
    let remaining = maxNonCode;
    for (const cat of NON_CODE_CAP_PRIORITY) {
        if (remaining <= 0)
            break;
        const bucket = byCategory[cat];
        if (bucket.length <= remaining) {
            nonCode.push(...bucket);
            remaining -= bucket.length;
        }
        else {
            nonCode.push(...bucket.slice(0, remaining));
            remaining = 0;
        }
    }
    nonCode.sort((a, b) => compareUtf16(a.relPath, b.relPath));
    return nonCode;
}

export function listRepoFiles(root, opts = {}) {
    const empty = {
        all: [],
        nonCode: [],
        byCategory: { code: [], doc: [], manifest: [], workflow: [], web: [], asset: [], config: [], other: [] },
        fileSet: new Set(),
        dirSet: new Set(),
        adapters: { aiHarness: false, roblox: false, active: [] },
    };
    if (!root || !existsSync(root))
        return empty;

    const absRoot = resolve(root);
    const absOutDir = opts.outDir ? resolve(opts.outDir) : resolve(absRoot, "plexer");
    const outPrefix = absOutDir.endsWith(sep) ? absOutDir : `${absOutDir}${sep}`;
    const walked = resolveRepoWalkList(absRoot, absOutDir, opts);
    const filtered = filterByOnlyDirs(
        walked.filter((f) => f !== absOutDir && !f.startsWith(outPrefix)),
        absRoot,
        opts.onlyDirs,
    );
    const { rawEntries, fileSet, dirSet } = collectNormalizedRepoEntries(filtered, absRoot);
    const adapters = opts.adapters ?? detectActiveAdapters(absRoot, fileSet);
    const byCategory = { code: [], doc: [], manifest: [], workflow: [], web: [], asset: [], config: [], other: [] };
    const all = [];
    for (let i = 0; i < rawEntries.length; i++) {
        const item = rawEntries[i];
        const category = classifyRepoFileKind(item.relPath, adapters);
        const entry = { absPath: item.absPath, relPath: item.relPath, category, kind: category === "code" ? "file" : category };
        all.push(entry);
        byCategory[category].push(entry);
    }
    const maxNonCode = Number.isFinite(opts.maxNonCodeFiles) ? opts.maxNonCodeFiles : DEFAULT_MAX_NON_CODE_FILES;
    const nonCode = selectCappedNonCodeFiles(byCategory, maxNonCode);
    return { all, nonCode, byCategory, fileSet, dirSet, adapters };
}

export function listSourceFiles(root, outDir, repoFiles, onlyDirs, extensions) {
    if (!repoFiles) {
        const walkCfg = readWalkConfig(resolve(root), outDir);
        repoFiles = walkDir(root, walkCfg.includeDirs, {
            followSubmodules: walkCfg.followSubmodules,
            followNestedRepos: walkCfg.followNestedRepos,
        });
    }
    const outPrefix = outDir.endsWith(sep) ? outDir : `${outDir}${sep}`;
    const extSet = extensions && extensions.length > 0 ? new Set(extensions.map(normExt)) : null;
    // A file is a source file if a depth-tier grammar (languageOf), a breadth-tier
    // grammar (genericLangOf) or a container (containerLangOf) claims its extension.
    // All three must agree here or `build` and `check` would enumerate different sets.
    return filterByOnlyDirs(repoFiles.filter((f) => f !== outDir && !f.startsWith(outPrefix) &&
        (!extSet || extSet.has(extname(f).toLowerCase())) &&
        isCodeSourceFile(f)), root, onlyDirs);
}

/**
 * {@link listSourceFiles} plus each file's `(size, mtimeMs)` — the currency of
 * both the freshness probe and the extraction cache. Files that vanish between
 * the walk and the stat are dropped (same fail-soft posture as `walkDir`).
 */
export function listSourceStats(root, outDir, repoFiles, onlyDirs, extensions) {
    const out = [];
    for (const abs of listSourceFiles(root, outDir, repoFiles, onlyDirs, extensions)) {
        let s = takeCachedStat(abs);
        if (!s) {
            try {
                s = statSync(abs);
            }
            catch {
                continue;
            }
        }
        out.push({ abs, rel: relPosix(root, abs), size: s.size, mtimeMs: s.mtimeMs });
    }
    return out;
}
