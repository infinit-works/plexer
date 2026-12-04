/**
 * High-precision, verified-target-only code & script link extractor (`asset_link`, `doc_link`, `workflow_link`).
 *
 * Extracts across all indexed languages:
 *  1. Static file I/O & directory loader targets: JS/TS (`fs` / `fs.promises`, `import.meta.dirname`,
 *     `new URL(..., import.meta.url)`, `Bun.file`/`Bun.write`, `import.meta.glob`, `require.context`),
 *     Go (`os.ReadFile`/`Open`/`WriteFile`/`ReadDir`, `ioutil.ReadFile`, `//go:embed` files/dirs/globs),
 *     Rust (`std::fs::read*`/`write`/`read_dir`, `include_str!`/`include_bytes!`/`include!` incl. raw strings),
 *     Python (`open`, `Path`, `os.listdir`), Ruby (`File.read`/`open`/`write`, `IO.read`),
 *     and PHP (`file_get_contents`/`file_put_contents`/`fopen`/`scandir`).
 *  2. Doc-comment links: `@within <Sym>`, `@see <Sym|path>`, `{@link <Sym>}`, relative doc links,
 *     and configured docs-site URL links resolved dynamically from the repo's own docs config.
 *
 * Precision invariant: NEVER emits `broken: true` from code literals — only emits edges when the
 * resolved target already exists in the repo, guaranteeing zero false-positive `doc_drift`/`manifest_drift`.
 */
import { readFileSync, statSync } from "node:fs";
import { extname, join, posix } from "node:path";
import { globToRegExp, toPosixPath } from "../util/paths.js";
import {
    KNOWN_FILE_EXT_RE,
    normalizeRepoRelPath,
    resolveDiskOrCodeTarget,
} from "./artifact-shared.js";

const MAX_CODE_SCAN_BYTES = 256_000;
const MAX_GLOB_EXPAND_TARGETS = 48;

const FAST_SCAN_INDICATORS = [
    "open(", "File", "include_str!", "include_bytes!", "include!(", "go:embed",
    "@within", "@see", "@link", "](", "Bun.file", "Bun.write",
    "readFile", "writeFile", "readdir", "ReadFile", "ReadDir", "os.Open",
    "fs::read", "fs::write", "Path(", "os.listdir", "file_get_contents",
    "file_put_contents", "fopen(", "scandir(", "IO.read", "Dir.glob",
    "import.meta.glob", "require.context", "import.meta.url",
];

const CONST_PATH_RE = /^\s*(?:(?:export\s+)?(?:const|let|var)|local)?\s*([A-Z_][A-Z0-9_]{2,}|[a-zA-Z_][\w]*(?:File|Path|Out|Target|Template|Dir))\s*(?::[^=]+)?=\s*["']([^"'\n]{2,180})["']/;

function hasAnyIndicator(content) {
    for (let i = 0; i < FAST_SCAN_INDICATORS.length; i++) {
        if (content.includes(FAST_SCAN_INDICATORS[i]))
            return true;
    }
    return false;
}

function resolveVerifiedRepoTarget(state, sourceRel, sourceDir, rawPath, opts = {}) {
    if (!rawPath || typeof rawPath !== "string")
        return null;
    const clean = rawPath.trim().replace(/\\/g, "/");
    if (!clean || clean.startsWith("http://") || clean.startsWith("https://") || clean.startsWith("/") || clean.includes("${"))
        return null;
    if (!opts.allowGlob && clean.includes("*"))
        return null;
    if (!opts.allowDir && !clean.includes("/") && !KNOWN_FILE_EXT_RE.test(clean))
        return null;

    const localNorm = sourceDir && sourceDir !== "." ? normalizeRepoRelPath(sourceDir, clean, false) : null;
    const repoNorm = normalizeRepoRelPath("", clean, true);
    const hit = (localNorm && localNorm !== sourceRel ? resolveDiskOrCodeTarget(state, localNorm) : null)
        ?? (repoNorm && repoNorm !== sourceRel ? resolveDiskOrCodeTarget(state, repoNorm) : null);
    if (!hit)
        return null;
    if (hit.kind === "dir" && !opts.allowDir)
        return null;
    return hit;
}

function resolveGlobRepoTargets(state, sourceRel, sourceDir, rawGlob) {
    const clean = String(rawGlob || "").trim().replace(/\\/g, "/");
    if (!clean || clean.startsWith("http://") || clean.startsWith("https://") || clean.includes("${"))
        return { dirTarget: null, fileTargets: [] };

    const prefixRaw = clean.split(/[*?[\]{}]/)[0].replace(/\/+$/, "");
    let dirTarget = null;
    if (prefixRaw && prefixRaw !== ".") {
        const hit = resolveVerifiedRepoTarget(state, sourceRel, sourceDir, prefixRaw, { allowDir: true });
        if (hit && hit.kind === "dir")
            dirTarget = hit.target;
    }

    const joined = clean.startsWith("/")
        ? clean.replace(/^\/+/, "")
        : (sourceDir && sourceDir !== "." ? posix.normalize(posix.join(sourceDir, clean)) : posix.normalize(clean)).replace(/^\.\//, "");
    const fileTargets = [];
    if (joined && !joined.startsWith("..") && state.repoFileSet) {
        const rx = globToRegExp(joined);
        for (const f of state.repoFileSet) {
            if (fileTargets.length >= MAX_GLOB_EXPAND_TARGETS)
                break;
            if (f !== sourceRel && rx.test(f))
                fileTargets.push(f);
        }
    }
    return { dirTarget, fileTargets };
}

function collectLocalPathConstants(lines) {
    const map = new Map();
    for (let i = 0; i < lines.length; i++) {
        const m = CONST_PATH_RE.exec(lines[i]);
        if (!m)
            continue;
        const val = m[2].trim();
        if (val.includes("/") || KNOWN_FILE_EXT_RE.test(val)) {
            map.set(m[1], val);
        }
    }
    return map;
}

function extractRustIncludeTargets(line, out) {
    if (!line.includes("include_str!") && !line.includes("include_bytes!") && !line.includes("include!("))
        return;
    // Standard quoted strings: include_str!("..."), include_bytes!("..."), include!("...")
    for (const m of line.matchAll(/\binclude(?:_str|_bytes)?!\s*\(\s*"([^"\n]+)"\s*\)/g)) {
        out.push({ raw: m[1], refKind: "rust_include" });
    }
    // Raw string literals: include_str!(r#"..."#), include_bytes!(r##"..."##), include!(r#"..."#)
    for (const m of line.matchAll(/\binclude(?:_str|_bytes)?!\s*\(\s*r(#*)"([^"\n]+)"\1\s*\)/g)) {
        out.push({ raw: m[2], refKind: "rust_include" });
    }
}

function extractGoEmbedTargets(line, out) {
    const goEmbed = /^\s*\/\/go:embed\s+(.+)$/.exec(line);
    if (!goEmbed)
        return;
    for (const tok of goEmbed[1].trim().split(/\s+/)) {
        const clean = tok.replace(/^all:/, "").replace(/^["']|["']$/g, "");
        if (!clean)
            continue;
        if (/[*?[\]]/.test(clean)) {
            out.push({ raw: clean, refKind: "go_embed", isGlob: true, allowDir: true });
        }
        else {
            out.push({ raw: clean, refKind: "go_embed", allowDir: true });
        }
    }
}

function extractDynamicLoaderTargets(line, out) {
    if (line.includes("import.meta.glob") || line.includes("require.context")) {
        for (const m of line.matchAll(/\b(import\.meta\.glob|require\.context)\s*\(\s*["']([^"'\n]+)["']/g)) {
            const spec = m[2].trim();
            const isRecursive = m[1] === "import.meta.glob" ? spec.includes("**") : /,\s*true\b/.test(line.slice(m.index));
            out.push({
                raw: spec,
                refKind: isRecursive ? "dynamic_loader_recursive" : "dynamic_loader",
                isGlob: /[*?[\]]/.test(spec),
                allowDir: true,
            });
        }
    }
    if (line.includes("import.meta.url")) {
        for (const m of line.matchAll(/\bnew\s+URL\s*\(\s*["'](\.\.?\/[^"'\n]+)["']\s*,\s*import\.meta\.url\s*\)/g)) {
            out.push({ raw: m[1], refKind: "code_io", nonCodeOnly: true });
        }
    }
}

function extractFileIoTargetsOnLine(line, constMap) {
    const out = [];

    extractRustIncludeTargets(line, out);
    extractGoEmbedTargets(line, out);
    extractDynamicLoaderTargets(line, out);

    // JS/TS (`fs`, `fs.promises`, `Bun.file`/`write`), Python (`open`, `Path`), Go (`os.ReadFile`/`Open`/`WriteFile`/`ReadDir`),
    // Rust (`std::fs::read*`/`write`/`read_dir`), Ruby (`File.read`/`open`/`write`, `IO.read`), PHP (`file_get_contents`/`fopen`/`scandir`)
    const ioCallRe = /\b(?:(?:fs\.)?(?:promises\.)?(?:readFileSync|writeFileSync|appendFileSync|copyFileSync|readFile|writeFile|createReadStream|createWriteStream|readdirSync|readdir)|Bun\.file|Bun\.write|os\.(?:ReadFile|Open|WriteFile|ReadDir)|ioutil\.ReadFile|(?:std::)?fs::(?:read_to_string|read_dir|read|write)|File\.(?:read|open|write)|IO\.read|file_get_contents|file_put_contents|fopen|scandir|os\.listdir|open|Path)\s*\(\s*(?:(?:path\.)?(?:join|resolve)\s*\(\s*(?:__dirname|import\.meta\.dirname|root|repoRoot|baseDir)\s*,\s*)?(?:["']([^"'\n]+)["']|([A-Za-z_][A-Za-z0-9_]*))/g;
    for (const m of line.matchAll(ioCallRe)) {
        const callHead = m[0];
        const isDirCall = /\b(?:readdirSync|readdir|ReadDir|read_dir|listdir|scandir)\b/.test(callHead);
        const lit = m[1];
        const ident = m[2];
        if (lit) {
            out.push({ raw: lit, refKind: isDirCall ? "code_dir_io" : "code_io", allowDir: isDirCall });
        }
        else if (ident && constMap.has(ident)) {
            out.push({ raw: constMap.get(ident), refKind: isDirCall ? "code_dir_io" : "code_io", allowDir: isDirCall });
        }
    }

    // Python `Path(__file__).parent / "sub/file.json"`
    if (line.includes("Path(") && line.includes("/")) {
        for (const m of line.matchAll(/\bPath\s*\([^)]*\)(?:\.parent)*\s*\/\s*["']([^"'\n]+)["']/g)) {
            out.push({ raw: m[1], refKind: "code_io", allowDir: false });
        }
    }

    // Ruby `Dir.glob("templates/*.erb")`
    if (line.includes("Dir.glob")) {
        for (const m of line.matchAll(/\bDir\.glob\s*\(\s*["']([^"'\n]+)["']/g)) {
            out.push({ raw: m[1], refKind: "code_dir_io", isGlob: /[*?[\]]/.test(m[1]), allowDir: true });
        }
    }

    return out;
}

function resolveDocUrlAgainstSites(state, url) {
    if (!state.docsSites || state.docsSites.length === 0)
        return null;
    const cleanUrl = url.split("#")[0].split("?")[0].replace(/\/+$/, "");
    for (const site of state.docsSites) {
        for (const prefix of site.siteUrls || []) {
            if (!cleanUrl.startsWith(prefix))
                continue;
            const sub = cleanUrl.slice(prefix.length).replace(/^\/+/, "");
            if (!sub)
                continue;
            const baseRel = normalizeRepoRelPath(site.rootDir, sub, false);
            if (!baseRel)
                continue;
            const hit = resolveDiskOrCodeTarget(state, baseRel)
                ?? resolveDiskOrCodeTarget(state, `${baseRel}.md`)
                ?? resolveDiskOrCodeTarget(state, `${baseRel}.mdx`)
                ?? resolveDiskOrCodeTarget(state, `${baseRel}/index.md`);
            if (hit && hit.kind !== "dir")
                return hit.target;
        }
    }
    return null;
}

function resolveCommentSymbol(state, sourceRel, rawSym) {
    const clean = rawSym.trim().replace(/[.,;:)>`]+$/, "");
    if (!clean || clean.length > 80)
        return null;
    if (clean.includes(".") || clean.includes("#")) {
        const norm = clean.replace("#", ".");
        const hit = state.uniqueOwnerMember.get(norm);
        if (hit && hit.path !== sourceRel)
            return hit.id;
    }
    const sym = state.uniqueExportedSymbolByName.get(clean) ?? state.uniqueSymbolByName.get(clean);
    if (sym && sym.path !== sourceRel)
        return sym.id;
    return null;
}

function isCommentLine(trimmed, inBlockComment) {
    if (inBlockComment)
        return true;
    return trimmed.startsWith("//")
        || trimmed.startsWith("/*")
        || trimmed.startsWith("*")
        || trimmed.startsWith("---")
        || trimmed.startsWith("--")
        || trimmed.startsWith("#")
        || trimmed.startsWith('"""')
        || trimmed.startsWith("'''");
}

function recordDocCommentEdge(state, sourceRel, target, rawRef, refKind, lineNum) {
    if (!target)
        return;
    state.recordEdge(sourceRel, target, "doc_link", "inferred", lineNum, {
        rawRef,
        refKind,
        broken: false,
    });
}

function extractDocCommentAtTagsOnLine(state, sourceRel, sourceDir, trimmed, lineNum) {
    for (const m of trimmed.matchAll(/@(?:within|see)\s+(?:\{@link\s+)?([^\s}\]]+)/g)) {
        const raw = m[1].trim();
        const target = (raw.includes("/") || /\.(?:md|mdx)$/i.test(raw))
            ? resolveVerifiedRepoTarget(state, sourceRel, sourceDir, raw)?.target
            : resolveCommentSymbol(state, sourceRel, raw);
        recordDocCommentEdge(state, sourceRel, target, raw, "doc_comment", lineNum);
    }
    for (const m of trimmed.matchAll(/\{@link\s+([^\s}|]+)\}/g)) {
        recordDocCommentEdge(state, sourceRel, resolveCommentSymbol(state, sourceRel, m[1]), m[1], "doc_comment", lineNum);
    }
}

function extractDocCommentMarkdownLinksOnLine(state, sourceRel, sourceDir, trimmed, lineNum) {
    if (!trimmed.includes("]("))
        return;
    for (const m of trimmed.matchAll(/\[[^\]\n]+\]\(([^)\s]+)\)/g)) {
        const raw = m[1].trim();
        if (/^https?:\/\//i.test(raw)) {
            const siteTarget = resolveDocUrlAgainstSites(state, raw);
            if (siteTarget && siteTarget !== sourceRel)
                recordDocCommentEdge(state, sourceRel, siteTarget, raw, "doc_comment_url", lineNum);
        }
        else if (/\.(?:md|mdx)(?:#|$)/i.test(raw)) {
            const hit = resolveVerifiedRepoTarget(state, sourceRel, sourceDir, raw.split("#")[0]);
            recordDocCommentEdge(state, sourceRel, hit?.target, raw, "doc_comment", lineNum);
        }
    }
}

function extractDocCommentLinksOnLine(state, sourceRel, sourceDir, trimmed, lineNum) {
    extractDocCommentAtTagsOnLine(state, sourceRel, sourceDir, trimmed, lineNum);
    extractDocCommentMarkdownLinksOnLine(state, sourceRel, sourceDir, trimmed, lineNum);
}

function recordIoTargetEdge(state, sourceRel, target, io, lineNum, isWorkflowScript) {
    if (!target || target === sourceRel)
        return;
    if (io.nonCodeOnly && state.codeFilePaths.has(target))
        return;
    const ext = extname(target).toLowerCase();
    const relation = isWorkflowScript
        ? "workflow_link"
        : (ext === ".md" || ext === ".mdx" || ext === ".rst" || ext === ".adoc") ? "doc_link" : "asset_link";
    state.recordEdge(sourceRel, target, relation, "extracted", lineNum, {
        rawRef: io.raw,
        refKind: isWorkflowScript ? "script_io" : io.refKind,
        broken: false,
    });
}

function emitFileIoEdgesOnLine(state, sourceRel, sourceDir, rawLine, constMap, lineNum, isWorkflowScript) {
    for (const io of extractFileIoTargetsOnLine(rawLine, constMap)) {
        if (io.isGlob) {
            const { dirTarget, fileTargets } = resolveGlobRepoTargets(state, sourceRel, sourceDir, io.raw);
            if (dirTarget)
                recordIoTargetEdge(state, sourceRel, dirTarget, io, lineNum, isWorkflowScript);
            for (const ft of fileTargets)
                recordIoTargetEdge(state, sourceRel, ft, io, lineNum, isWorkflowScript);
            continue;
        }
        const hit = resolveVerifiedRepoTarget(state, sourceRel, sourceDir, io.raw, {
            allowDir: Boolean(io.allowDir),
        });
        if (hit)
            recordIoTargetEdge(state, sourceRel, hit.target, io, lineNum, isWorkflowScript);
    }
}

function scanSingleSourceForArtifactLinks(state, sourceRel, content, opts = {}) {
    if (!content || !hasAnyIndicator(content))
        return;
    const lines = content.split(/\r?\n/);
    const sourceDir = posix.dirname(toPosixPath(sourceRel));
    const constMap = collectLocalPathConstants(lines);
    const isWorkflowScript = Boolean(opts.isWorkflowScript);
    let inBlockComment = false;

    for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i];
        const trimmed = rawLine.trim();
        if (!trimmed)
            continue;

        const startsBlock = trimmed.startsWith("/*") || trimmed.startsWith("--[[");
        const endsBlock = trimmed.includes("*/") || trimmed.includes("]]");
        const onComment = isCommentLine(trimmed, inBlockComment);

        emitFileIoEdgesOnLine(state, sourceRel, sourceDir, rawLine, constMap, i + 1, isWorkflowScript);
        if (onComment)
            extractDocCommentLinksOnLine(state, sourceRel, sourceDir, trimmed, i + 1);

        if (startsBlock && !endsBlock)
            inBlockComment = true;
        else if (inBlockComment && endsBlock)
            inBlockComment = false;
    }
}

/**
 * Extract verified-target-only file I/O, embed, dynamic-loader, and doc-comment links from
 * automation scripts (`.github/scripts/**`) and ALL indexed repository source files.
 */
export function extractCodeAndScriptArtifactLinks(state, artifactFiles) {
    const scannedWorkflowScripts = new Set();

    // 1. Always scan non-shell automation scripts loaded as workflow artifacts (e.g. .github/scripts/**/*.py)
    for (const af of artifactFiles) {
        if (af.kind !== "workflow" || typeof af.content !== "string")
            continue;
        if (/\.(?:ya?ml|sh|bash|zsh)$/i.test(af.relPath) || af.relPath.startsWith(".husky/"))
            continue;
        scannedWorkflowScripts.add(af.relPath);
        scanSingleSourceForArtifactLinks(state, af.relPath, af.content, { isWorkflowScript: true });
    }

    // 2. Scan ALL indexed code files across every supported language (bounded only by per-file byte limit)
    const candidates = [...state.codeFilePaths].sort();
    for (let i = 0; i < candidates.length; i++) {
        const relPath = candidates[i];
        if (scannedWorkflowScripts.has(relPath))
            continue;
        const absPath = join(state.absRoot, relPath);
        let content;
        try {
            const st = statSync(absPath);
            if (!st.isFile() || st.size > MAX_CODE_SCAN_BYTES)
                continue;
            content = readFileSync(absPath, "utf8");
        }
        catch {
            continue;
        }
        scanSingleSourceForArtifactLinks(state, relPath, content, { isWorkflowScript: false });
    }
}
