/**
 * Shared repository file discovery and categorization (`listRepoFiles`, `listSourceFiles`, `listSourceStats`).
 */
import { existsSync, statSync } from "node:fs";
import { basename, extname, posix, resolve, sep } from "node:path";
import { FILE_NODE_KINDS, NON_CODE_FILE_NODE_KINDS, takeCachedStat, walkDir } from "../util/fs.js";
import { compareUtf16, isNestedFixtureSubprojectPath, pathUnderPrefix, relPosix } from "../util/paths.js";
import { detectActiveAdapters, isAdapterManifestFilename } from "./adapters.js";
import {
    containerExtensions,
    containerLangOf,
    depthExtensions,
    genericExtensions,
    genericLangOf,
    languageOf,
} from "../util/languages.js";
import { readWalkConfig } from "./walk-config.js";

export { FILE_NODE_KINDS, NON_CODE_FILE_NODE_KINDS, isNestedFixtureSubprojectPath };
const DEFAULT_MAX_NON_CODE_FILES = 5000;

const DOC_EXT_RE = /\.(?:md|mdx|rst|adoc|asciidoc)$/i;
const WEB_EXT_RE = /\.(?:html?|css|scss|sass|less|styl|pcss)$/i;
const ASSET_EXT_RE =
    /\.(?:svg|png|jpe?g|gif|webp|avif|ico|bmp|tiff?|woff2?|ttf|otf|eot|mp4|webm|mov|mp3|wav|ogg|flac|pdf|wasm|gresources|glb|gltf|fbx)$/i;
const CONFIG_EXT_RE =
    /\.(?:json|jsonc|json5|ya?ml|toml|ini|cfg|conf|properties|xml|lock|lockb|prisma|graphql|gql|proto)$/i;
const WORKFLOW_LOWER_RE =
    /^(?:\.github\/workflows\/[^/]+\.ya?ml|\.github\/actions\/.+\/action\.ya?ml|\.github\/scripts\/.+|\.gitlab-ci\.yml|\.gitlab\/.+\.ya?ml|\.circleci\/config\.yml|\.circleci\/.+\.ya?ml|azure-pipelines(?:\.[^/]+)?\.ya?ml|\.buildkite\/[^/]+\.ya?ml|\.pre-commit-config\.ya?ml|\.?lefthook\.yml)$/i;
const MANIFEST_PATTERN_RE =
    /^(?:(?:ts|js)config(?:\.[^/]+)?\.json|(?:docker-)?compose(?:\.[^/]+)?\.ya?ml|dockerfile(?:\.[^/]+)?|(?:build|settings)\.gradle(?:\.kts)?)$/i;
const FIXTURE_DIR_RE = /(?:^|\/)(?:fixtures|__fixtures__|testdata|__testdata__)(?:\/|$)/i;

const DOC_BASENAMES = new Set([
    "llms.txt",
    "llms-full.txt",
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
const NON_CODE_CAP_PRIORITY = ["workflow", "manifest", "doc", "web", "config", "asset", "other"];

const normExt = (e) => {
    const t = e.trim().toLowerCase();
    return t.startsWith(".") ? t : `.${t}`;
};

function isWorkflowFilePath(relPosixPath) {
    if (!relPosixPath) return false;
    return WORKFLOW_LOWER_RE.test(relPosixPath.toLowerCase()) || /^\.husky\/[^/_][^/]*$/.test(relPosixPath);
}

function isManifestFileName(fileName, adapters = null) {
    if (!fileName) return false;
    const base = basename(fileName);
    return (
        GENERIC_MANIFEST_NAMES.has(base.toLowerCase()) ||
        MANIFEST_PATTERN_RE.test(base) ||
        Boolean(adapters && isAdapterManifestFilename(base, adapters))
    );
}

export function isCodeSourceFile(path) {
    return languageOf(path) !== null || genericLangOf(path) !== null || containerLangOf(path) !== null;
}

export function classifyRepoFileKind(relPosixPath, adapters = null) {
    if (!relPosixPath) return "other";
    if (isWorkflowFilePath(relPosixPath)) return "workflow";
    if (isCodeSourceFile(relPosixPath)) return "code";
    const base = posix.basename(relPosixPath);
    const lower = base.toLowerCase();
    if (DOC_EXT_RE.test(lower) || DOC_BASENAMES.has(lower)) return "doc";
    if (isManifestFileName(base, adapters)) return "manifest";
    if (WEB_EXT_RE.test(lower)) return "web";
    if (ASSET_EXT_RE.test(lower)) return "asset";
    if (CONFIG_EXT_RE.test(lower) || CONFIG_BASENAMES.has(lower) || base.startsWith(".")) return "config";
    return "other";
}

export function supportedExtensions() {
    return [...new Set([...depthExtensions(), ...genericExtensions(), ...containerExtensions()])].sort();
}

export function unsupportedExtensions(exts) {
    const supported = new Set(supportedExtensions());
    return exts.filter((e) => !supported.has(normExt(e)));
}

function hasExplicitFixtureOptIn(onlyDirs, includeDirs) {
    if (process.env.PLEXER_INCLUDE_FIXTURES === "1") return true;
    const hasFixture = (items) => {
        if (!items || typeof items === "string" || typeof items[Symbol.iterator] !== "function") return false;
        for (const d of items) {
            const norm = String(d ?? "")
                .replace(/\\/g, "/")
                .replace(/^\/+|\/+$/g, "");
            if (norm && FIXTURE_DIR_RE.test(norm)) return true;
        }
        return false;
    };
    return (
        hasFixture(onlyDirs) ||
        hasFixture(includeDirs) ||
        Boolean(
            includeDirs &&
                typeof includeDirs === "object" &&
                (hasFixture(includeDirs.pathPrefixes) ||
                    hasFixture(includeDirs.bareNames) ||
                    hasFixture(includeDirs.exactFiles)),
        )
    );
}

function filterOutNestedFixtureSubprojects(files, absRoot, opts = {}) {
    if (opts.includeFixtures === true || hasExplicitFixtureOptIn(opts.onlyDirs, opts.includeDirs)) return files;
    const markerCache = new Map();
    return files.filter(
        (abs) =>
            !isNestedFixtureSubprojectPath(relPosix(absRoot, abs), absRoot, {
                followNestedRepos: opts.followNestedRepos,
                _markerCache: markerCache,
            }),
    );
}

export function filterByOnlyDirs(files, root, onlyDirs) {
    if (!onlyDirs || onlyDirs.size === 0) return files;
    const dirs = [...onlyDirs];
    return files.filter((abs) => {
        const rel = relPosix(root, abs);
        return dirs.some((d) => pathUnderPrefix(rel, d));
    });
}

function emptyByCategory() {
    return { code: [], doc: [], manifest: [], workflow: [], web: [], asset: [], config: [], other: [] };
}

function collectNormalizedRepoEntries(filtered, absRoot) {
    const rawEntries = [];
    const fileSet = new Set();
    const dirSet = new Set();
    for (const abs of filtered) {
        const absPath = resolve(abs);
        const relPath = relPosix(absRoot, absPath);
        if (
            !relPath ||
            relPath === ".." ||
            relPath.startsWith("../") ||
            relPath.startsWith("..\\") ||
            relPath === "." ||
            fileSet.has(relPath)
        )
            continue;
        fileSet.add(relPath);
        for (
            let dir = posix.dirname(relPath);
            dir && dir !== "." && dir !== "/" && !dirSet.has(dir);
            dir = posix.dirname(dir)
        )
            dirSet.add(dir);
        rawEntries.push({ absPath, relPath });
    }
    rawEntries.sort((a, b) => compareUtf16(a.relPath, b.relPath));
    return { rawEntries, fileSet, dirSet };
}

export function listRepoFiles(root, opts = {}) {
    if (!root || !existsSync(root)) {
        return {
            all: [],
            nonCode: [],
            byCategory: emptyByCategory(),
            fileSet: new Set(),
            dirSet: new Set(),
            adapters: { aiHarness: false, roblox: false, active: [] },
        };
    }
    const absRoot = resolve(root);
    const absOutDir = opts.outDir ? resolve(opts.outDir) : resolve(absRoot, "plexer");
    const outPrefix = absOutDir.endsWith(sep) ? absOutDir : `${absOutDir}${sep}`;
    const walkCfg =
        opts.includeDirs !== undefined
            ? {
                  includeDirs: opts.includeDirs,
                  followSubmodules: Boolean(opts.followSubmodules),
                  followNestedRepos: Boolean(opts.followNestedRepos),
                  includeFixtures: opts.includeFixtures,
              }
            : readWalkConfig(absRoot, absOutDir);
    const walked = Array.isArray(opts.walked)
        ? opts.walked
        : walkDir(absRoot, walkCfg.includeDirs, {
              followSubmodules: walkCfg.followSubmodules,
              followNestedRepos: walkCfg.followNestedRepos,
          });
    const filtered = filterOutNestedFixtureSubprojects(
        filterByOnlyDirs(
            walked.filter((f) => f !== absOutDir && !f.startsWith(outPrefix)),
            absRoot,
            opts.onlyDirs,
        ),
        absRoot,
        {
            onlyDirs: opts.onlyDirs,
            includeDirs: walkCfg.includeDirs,
            includeFixtures: opts.includeFixtures ?? walkCfg.includeFixtures,
            followNestedRepos: opts.followNestedRepos ?? walkCfg.followNestedRepos,
        },
    );
    const { rawEntries, fileSet, dirSet } = collectNormalizedRepoEntries(filtered, absRoot);
    const adapters = opts.adapters ?? detectActiveAdapters(absRoot, fileSet);
    const byCategory = emptyByCategory();
    const all = rawEntries.map(({ absPath, relPath }) => {
        const category = classifyRepoFileKind(relPath, adapters);
        const entry = { absPath, relPath, category, kind: category === "code" ? "file" : category };
        byCategory[category].push(entry);
        return entry;
    });
    const nonCode = [];
    const totalNonCode = NON_CODE_CAP_PRIORITY.reduce((sum, cat) => sum + byCategory[cat].length, 0);
    let remaining = Number.isFinite(opts.maxNonCodeFiles) ? opts.maxNonCodeFiles : DEFAULT_MAX_NON_CODE_FILES;
    for (const cat of NON_CODE_CAP_PRIORITY) {
        if (remaining <= 0) break;
        const slice = byCategory[cat].length <= remaining ? byCategory[cat] : byCategory[cat].slice(0, remaining);
        nonCode.push(...slice);
        remaining -= slice.length;
    }
    nonCode.sort((a, b) => compareUtf16(a.relPath, b.relPath));
    return { all, nonCode, nonCodeTruncated: totalNonCode > nonCode.length, byCategory, fileSet, dirSet, adapters };
}

export function listSourceFiles(root, outDir, repoFiles, onlyDirs, extensions, opts = {}) {
    const absRoot = resolve(root);
    const absOut = resolve(outDir);
    const walkCfg = readWalkConfig(absRoot, absOut);
    const walked =
        repoFiles ??
        walkDir(absRoot, walkCfg.includeDirs, {
            followSubmodules: walkCfg.followSubmodules,
            followNestedRepos: walkCfg.followNestedRepos,
        });
    const outPrefix = absOut.endsWith(sep) ? absOut : `${absOut}${sep}`;
    const extSet = extensions?.length > 0 ? new Set(extensions.map(normExt)) : null;
    const scoped = filterByOnlyDirs(
        walked.filter(
            (f) =>
                f !== absOut &&
                !f.startsWith(outPrefix) &&
                (!extSet || extSet.has(extname(f).toLowerCase())) &&
                isCodeSourceFile(f),
        ),
        absRoot,
        onlyDirs,
    );
    return filterOutNestedFixtureSubprojects(scoped, absRoot, {
        onlyDirs,
        includeDirs: walkCfg.includeDirs,
        includeFixtures: opts.includeFixtures ?? walkCfg.includeFixtures,
        followNestedRepos: opts.followNestedRepos ?? walkCfg.followNestedRepos,
    });
}

export function listSourceStats(root, outDir, repoFiles, onlyDirs, extensions, opts = {}) {
    const absRoot = resolve(root);
    const out = [];
    for (const abs of listSourceFiles(absRoot, outDir, repoFiles, onlyDirs, extensions, opts)) {
        let s = takeCachedStat(abs);
        if (!s) {
            try {
                s = statSync(abs);
            } catch {
                continue;
            }
        }
        out.push({ abs, rel: relPosix(absRoot, abs), size: s.size, mtimeMs: s.mtimeMs });
    }
    return out;
}
