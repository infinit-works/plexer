/**
 * Generic documentation & docs-site link extractor (`doc_link`, `asset_link`).
 *
 * Handles `.md`, `.mdx`, and `llms.txt` across standard docs dirs and auto-detected docs sites
 * (LuauDocs `.luaudocs/`, VitePress, Docusaurus, MkDocs, Moonwave, Astro Starlight, mdBook),
 * including YAML frontmatter links, site-root clean URLs, `public/` static assets,
 * `<!--@include: ...-->` / `<<<` snippet includes, HTML/JSX media tags, MDX imports,
 * gitignored generated API route resolution, and backtick path/span/symbol references.
 */
import { extname, posix } from "node:path";
import { isCompoundIdentifierName } from "../util/id.js";
import { toPosixPath } from "../util/paths.js";
import {
    findDocsSiteForPath,
    hasExternalSchemeOrPlaceholder,
    KNOWN_FILE_EXT_RE,
    MIME_PREFIXES,
    normalizeRepoRelPath,
    resolveDiskOrCodeTarget,
    STATIC_ASSET_EXT_RE,
    unwrapSelfRepoRawOrBlobUrl,
    validateLineRangeOnFile,
} from "./artifact-shared.js";

const COMMON_NON_SYMBOL_WORDS = new Set([
    "true", "false", "null", "undefined", "void", "never", "unknown", "boolean", "string",
    "number", "object", "array", "symbol", "bigint", "function", "class", "interface", "enum",
    "const", "return", "async", "await", "import", "export", "default", "module", "require",
    "error", "promise", "buffer", "stream", "event", "process", "console", "window", "document",
    "global", "json", "math", "date", "regexp", "proxy", "reflect", "uint8array", "int32array",
    "float32array", "float64array", "arraybuffer", "sharedarraybuffer", "weakmap", "weakset",
    "readme", "changelog", "license", "dockerfile", "makefile", "gitignore", "package",
    "stdout", "stderr", "stdin", "localhost", "utf8", "utf-8", "ascii", "base64", "sha256",
]);

const FRONTMATTER_LINK_KEYS = new Set([
    "link", "href", "src", "file", "image", "icon", "logo", "favicon", "ogimage", "cover", "banner",
]);

function parseMarkdownLinkTarget(rawInsideParens) {
    let t = rawInsideParens.trim();
    if (!t)
        return null;
    if (t.startsWith("<")) {
        const end = t.indexOf(">");
        if (end <= 1)
            return null;
        return t.slice(1, end).trim();
    }
    const ws = t.search(/\s/);
    if (ws > 0)
        t = t.slice(0, ws);
    return t.trim();
}

function parseAnchorLineSpan(anchor) {
    if (!anchor)
        return null;
    const m = /^L(\d+)(?:-L?(\d+))?$/i.exec(anchor);
    if (!m)
        return null;
    return {
        start: Number(m[1]),
        end: m[2] ? Number(m[2]) : Number(m[1]),
    };
}

function tryResolveDocCleanUrlCandidates(state, baseRel) {
    if (!baseRel)
        return null;
    const direct = resolveDiskOrCodeTarget(state, baseRel);
    if (direct && direct.kind !== "dir")
        return direct;
    if (!extname(baseRel)) {
        for (const suf of [".md", ".mdx", "/index.md", "/index.mdx", "/README.md", "/readme.md"]) {
            const hit = resolveDiskOrCodeTarget(state, `${baseRel}${suf}`);
            if (hit && hit.kind !== "dir")
                return hit;
        }
    }
    return direct;
}

function tryResolveGeneratedApiSymbol(state, routePath, anchor) {
    const m = /^(?:api|reference|classes|modules)\/([A-Za-z_$][\w$.-]*)(?:\.(?:md|mdx|html))?$/i.exec(routePath);
    if (!m)
        return null;
    const rawSym = m[1];
    if (anchor && /^[A-Za-z_$][\w$]*$/.test(anchor)) {
        const qualified = state.uniqueOwnerMember.get(`${rawSym}.${anchor}`);
        if (qualified)
            return qualified.id;
    }
    const direct = state.uniqueExportedSymbolByName.get(rawSym) ?? state.uniqueSymbolByName.get(rawSym);
    if (direct)
        return direct.id;
    for (const codePath of state.codeFilePaths) {
        const stem = posix.basename(codePath, posix.extname(codePath));
        if (stem === rawSym || (stem === "init" && posix.basename(posix.dirname(codePath)) === rawSym)) {
            return codePath;
        }
    }
    return null;
}

function isRouteGitignoredInSite(state, site, strippedRel) {
    if (!state.gitignore || !site)
        return false;
    const inSite = site.rootDir ? `${site.rootDir}/${strippedRel}` : strippedRel;
    if (state.gitignore.isIgnored(inSite, false) || state.gitignore.isIgnored(inSite, true))
        return true;
    if (!extname(inSite)) {
        if (state.gitignore.isIgnored(`${inSite}.md`, false) || state.gitignore.isIgnored(`${inSite}/index.md`, false))
            return true;
    }
    for (const pub of site.publicDirs || []) {
        const inPub = `${pub}/${strippedRel}`;
        if (state.gitignore.isIgnored(inPub, false))
            return true;
    }
    return false;
}

function tryResolveSitePublicAsset(state, site, stripped) {
    for (const pub of site.publicDirs || []) {
        const pubNorm = normalizeRepoRelPath(pub, stripped, false);
        if (!pubNorm || state.gitignore?.isIgnored(pubNorm, false))
            continue;
        const pubHit = resolveDiskOrCodeTarget(state, pubNorm);
        if (pubHit)
            return { hit: pubHit, normalized: pubNorm, ignoredRoute: false };
    }
    return null;
}

function resolveSiteRootRelativeTarget(state, stripped, site, isAssetHint) {
    const siteNorm = normalizeRepoRelPath(site.rootDir, stripped, false);
    if (isRouteGitignoredInSite(state, site, stripped)) {
        return { hit: null, normalized: siteNorm, ignoredRoute: true, siteSubRoute: stripped };
    }
    if (isAssetHint) {
        const pubAsset = tryResolveSitePublicAsset(state, site, stripped);
        if (pubAsset)
            return pubAsset;
    }
    const siteHit = siteNorm ? tryResolveDocCleanUrlCandidates(state, siteNorm) : null;
    if (siteHit)
        return { hit: siteHit, normalized: siteNorm, ignoredRoute: false };
    const pubHit = tryResolveSitePublicAsset(state, site, stripped);
    if (pubHit)
        return pubHit;
    const repoFallback = normalizeRepoRelPath("", stripped, true);
    const repoHit = repoFallback ? tryResolveDocCleanUrlCandidates(state, repoFallback) : null;
    if (repoHit)
        return { hit: repoHit, normalized: repoFallback, ignoredRoute: false };
    return { hit: null, normalized: siteNorm ?? repoFallback, ignoredRoute: false, siteSubRoute: stripped };
}

function resolveDocTargetWithSite(state, sourceDir, decodedPath, site, isAssetHint = false) {
    const isRootRel = decodedPath.startsWith("/");
    const stripped = decodedPath.replace(/^\/+/, "");
    if (isRootRel && site)
        return resolveSiteRootRelativeTarget(state, stripped, site, isAssetHint);

    const normalized = normalizeRepoRelPath(sourceDir, decodedPath, isRootRel);
    if (!normalized)
        return { hit: null, normalized: null, ignoredRoute: false };
    if (state.gitignore?.isIgnored(normalized, false))
        return { hit: null, normalized, ignoredRoute: true };

    const hit = resolveDiskOrCodeTarget(state, normalized)
        ?? (extname(normalized) ? null : tryResolveDocCleanUrlCandidates(state, normalized));
    if (hit)
        return { hit, normalized, ignoredRoute: false };
    if (isRootRel && !site) {
        const pubNorm = normalizeRepoRelPath("public", stripped, false);
        const pubHit = pubNorm ? resolveDiskOrCodeTarget(state, pubNorm) : null;
        if (pubHit)
            return { hit: pubHit, normalized: pubNorm, ignoredRoute: false };
    }
    return { hit: null, normalized, ignoredRoute: false };
}

function parseDocLinkTarget(rawTarget, selfRepoSlugs) {
    let effectiveTarget = rawTarget;
    let isSelfRepoUrl = false;
    if (/^https?:\/\//i.test(String(rawTarget || "").trim())) {
        const unwrapped = unwrapSelfRepoRawOrBlobUrl(rawTarget, selfRepoSlugs);
        if (!unwrapped) return null;
        effectiveTarget = `/${unwrapped}`;
        isSelfRepoUrl = true;
    }
    if (hasExternalSchemeOrPlaceholder(effectiveTarget))
        return null;
    const hashIdx = effectiveTarget.indexOf("#");
    const pathNoHash = hashIdx >= 0 ? effectiveTarget.slice(0, hashIdx) : effectiveTarget;
    const anchor = hashIdx >= 0 ? effectiveTarget.slice(hashIdx + 1) : "";
    const qIdx = pathNoHash.indexOf("?");
    const cleanPath = (qIdx >= 0 ? pathNoHash.slice(0, qIdx) : pathNoHash).trim();
    if (!cleanPath)
        return null;
    let decodedPath = cleanPath;
    try {
        decodedPath = decodeURIComponent(cleanPath);
    }
    catch {
        decodedPath = cleanPath;
    }
    return { decodedPath, anchor, isSelfRepoUrl };
}

function recordResolvedDocHit(state, sourceRel, hit, anchor, rawTarget, refKind, relation, lineNum, resolvedFilesOnLine) {
    if (hit.kind !== "dir")
        resolvedFilesOnLine.add(hit.target);
    const spanCheck = parseAnchorLineSpan(anchor);
    if (spanCheck && hit.kind !== "dir") {
        const check = validateLineRangeOnFile(state, hit.target, spanCheck.start, spanCheck.end);
        if (!check.valid) {
            state.recordEdge(sourceRel, hit.target, "doc_link", "extracted", lineNum, {
                rawRef: rawTarget, refKind, broken: true, reason: check.reason,
            });
            return;
        }
    }
    state.recordEdge(sourceRel, hit.target, relation, "extracted", lineNum, {
        rawRef: rawTarget, refKind, broken: false,
    });
}

function resolveDocLink(state, sourceRel, sourceDir, rawTarget, lineNum, resolvedFilesOnLine, opts = {}) {
    const parsed = parseDocLinkTarget(rawTarget, state.selfRepoSlugs);
    if (!parsed)
        return;
    const { decodedPath, anchor, isSelfRepoUrl } = parsed;
    const site = isSelfRepoUrl ? null : (opts.site ?? null);
    const isAssetHint = Boolean(opts.isAsset || STATIC_ASSET_EXT_RE.test(decodedPath));
    const { hit, normalized, ignoredRoute, siteSubRoute } = resolveDocTargetWithSite(
        state, sourceDir, decodedPath, site, isAssetHint,
    );
    if (!normalized || normalized === sourceRel || normalized.startsWith("plexer/"))
        return;
    const refKind = opts.refKind ?? "md_link";
    const relation = isAssetHint && hit && STATIC_ASSET_EXT_RE.test(hit.target) ? "asset_link" : "doc_link";
    if (hit) {
        recordResolvedDocHit(state, sourceRel, hit, anchor, rawTarget, refKind, relation, lineNum, resolvedFilesOnLine);
        return;
    }
    if (ignoredRoute) {
        const apiSymId = siteSubRoute ? tryResolveGeneratedApiSymbol(state, siteSubRoute, anchor) : null;
        if (apiSymId) {
            state.recordEdge(sourceRel, apiSymId, "doc_link", "inferred", lineNum, {
                rawRef: rawTarget, refKind: "doc_api_route", broken: false,
            });
        }
        return;
    }
    if (opts.softBroken)
        return;
    state.recordEdge(sourceRel, normalized, isAssetHint ? "asset_link" : "doc_link", "extracted", lineNum, {
        rawRef: rawTarget, refKind, broken: true, reason: "missing_target",
    });
}

function parseBacktickPathAndSuffix(token) {
    let raw = token.trim().replace(/^[([{"']+|[)\]}"',;]+$/g, "");
    if (!raw || raw.length > 220)
        return null;
    if (raw.startsWith("-") || raw.startsWith("@") || hasExternalSchemeOrPlaceholder(raw))
        return null;
    if (/\s/.test(raw))
        return null;

    let filePart = raw;
    let lineStart = null;
    let lineEnd = null;
    let symPart = null;

    const lineSpanMatch = /^(.+?):L?(\d+)(?:-L?(\d+))?$/i.exec(raw);
    if (lineSpanMatch) {
        filePart = lineSpanMatch[1];
        lineStart = Number(lineSpanMatch[2]);
        lineEnd = lineSpanMatch[3] ? Number(lineSpanMatch[3]) : lineStart;
    }
    else {
        const symMatch = /^(.+?\.[A-Za-z0-9]{1,8})[:#]([A-Za-z_$][\w$.]*)$/.exec(raw);
        if (symMatch) {
            filePart = symMatch[1];
            symPart = symMatch[2];
        }
    }

    const slashIdx = filePart.indexOf("/");
    if (slashIdx > 0) {
        const firstSeg = filePart.slice(0, slashIdx).toLowerCase();
        if (MIME_PREFIXES.has(firstSeg))
            return null;
    }
    const cleanFile = filePart.replace(/^\.\//, "").replace(/\/+$/, "");
    if (!cleanFile || cleanFile.startsWith("..") || cleanFile.startsWith("/") || cleanFile.startsWith("plexer/"))
        return null;
    if (!cleanFile.includes("/") && !KNOWN_FILE_EXT_RE.test(cleanFile))
        return null;
    return { raw, cleanFile, lineStart, lineEnd, symPart };
}

function tryRecordBacktickSymbolHit(state, sourceRel, target, raw, symPart, lineNum, softBroken) {
    const fileSyms = state.symbolsByFile.get(target);
    const direct = fileSyms?.get(symPart)
        ?? (symPart.includes(".") ? fileSyms?.get(symPart.split(".").pop()) : null);
    if (direct && direct.length > 0) {
        state.recordEdge(sourceRel, direct[0].id, "doc_link", "extracted", lineNum, {
            rawRef: raw,
            refKind: "md_path",
            broken: false,
        });
        return true;
    }
    if (fileSyms && fileSyms.size > 0 && !softBroken) {
        state.recordEdge(sourceRel, `${target}#${symPart}`, "doc_link", "extracted", lineNum, {
            rawRef: raw,
            refKind: "md_path",
            broken: true,
            reason: "missing_symbol",
        });
        return true;
    }
    return false;
}

function recordResolvedBacktickHit(state, sourceRel, hit, parsed, lineNum, resolvedFilesOnLine, softBroken) {
    const { raw, lineStart, lineEnd, symPart } = parsed;
    if (hit.target === sourceRel && !lineStart && !symPart)
        return true;
    if (hit.kind !== "dir")
        resolvedFilesOnLine.add(hit.target);

    if (lineStart !== null && hit.kind !== "dir" && !softBroken) {
        const check = validateLineRangeOnFile(state, hit.target, lineStart, lineEnd);
        if (!check.valid) {
            state.recordEdge(sourceRel, hit.target, "doc_link", "extracted", lineNum, {
                rawRef: raw,
                refKind: "md_path",
                broken: true,
                reason: check.reason,
            });
            return true;
        }
    }
    if (symPart && state.codeFilePaths.has(hit.target)) {
        if (tryRecordBacktickSymbolHit(state, sourceRel, hit.target, raw, symPart, lineNum, softBroken))
            return true;
    }
    state.recordEdge(sourceRel, hit.target, "doc_link", "extracted", lineNum, {
        rawRef: raw,
        refKind: "md_path",
        broken: false,
    });
    return true;
}

function resolveBacktickPathCandidate(state, sourceRel, sourceDir, token, lineNum, resolvedFilesOnLine, softBroken) {
    const parsed = parseBacktickPathAndSuffix(token);
    if (!parsed)
        return false;
    const { raw, cleanFile } = parsed;

    const repoNorm = normalizeRepoRelPath("", cleanFile, true);
    const localNorm = sourceDir && sourceDir !== "." ? normalizeRepoRelPath(sourceDir, cleanFile, false) : null;
    const hit = (repoNorm ? resolveDiskOrCodeTarget(state, repoNorm) : null)
        ?? (localNorm && localNorm !== repoNorm ? resolveDiskOrCodeTarget(state, localNorm) : null);

    if (hit)
        return recordResolvedBacktickHit(state, sourceRel, hit, parsed, lineNum, resolvedFilesOnLine, softBroken);

    if (softBroken || !repoNorm || !repoNorm.includes("/"))
        return false;
    const topSeg = repoNorm.slice(0, repoNorm.indexOf("/"));
    if (topSeg.startsWith(".") || !state.topLevelDirs.has(topSeg) || !KNOWN_FILE_EXT_RE.test(repoNorm))
        return false;
    if (state.gitignore?.isIgnored(repoNorm, false))
        return false;

    state.recordEdge(sourceRel, repoNorm, "doc_link", "extracted", lineNum, {
        rawRef: raw,
        refKind: "md_path",
        broken: true,
        reason: "missing_target",
    });
    return true;
}

function resolveBacktickSymbolCandidate(state, sourceRel, spanText, lineNum, recentResolvedFiles) {
    const trimmed = spanText.trim();
    if (!trimmed || trimmed.includes("/") || trimmed.includes(" ") || trimmed.length > 80)
        return;
    const hasParens = trimmed.endsWith("()");
    const ident = hasParens ? trimmed.slice(0, -2) : trimmed;
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)?$/.test(ident))
        return;
    if (COMMON_NON_SYMBOL_WORDS.has(ident.toLowerCase()))
        return;

    for (const filePath of recentResolvedFiles) {
        const fileSyms = state.symbolsByFile.get(filePath);
        if (!fileSyms)
            continue;
        const leaf = ident.includes(".") ? ident.split(".").pop() : ident;
        const hits = fileSyms.get(ident) ?? fileSyms.get(leaf);
        if (hits && hits.length === 1) {
            state.recordEdge(sourceRel, hits[0].id, "doc_link", "inferred", lineNum, {
                rawRef: trimmed,
                refKind: "md_symbol",
                broken: false,
            });
            return;
        }
    }

    if (ident.includes(".")) {
        const ownerHit = state.uniqueOwnerMember.get(ident);
        if (ownerHit) {
            state.recordEdge(sourceRel, ownerHit.id, "doc_link", "inferred", lineNum, {
                rawRef: trimmed,
                refKind: "md_symbol",
                broken: false,
            });
        }
        return;
    }

    if (!hasParens && (ident.length < 5 || !isCompoundIdentifierName(ident)))
        return;
    const uniq = state.uniqueExportedSymbolByName.get(ident) ?? state.uniqueSymbolByName.get(ident);
    if (uniq) {
        state.recordEdge(sourceRel, uniq.id, "doc_link", "inferred", lineNum, {
            rawRef: trimmed,
            refKind: "md_symbol",
            broken: false,
        });
    }
}

function extractFrontmatterLinks(state, sourceRel, sourceDir, lines, site, resolvedFiles, softBroken) {
    if (lines.length <= 1 || lines[0].trim() !== "---")
        return 0;
    let endIdx = 0;
    for (let i = 1; i < lines.length; i++) {
        const t = lines[i].trim();
        if (t === "---" || t === "...") {
            endIdx = i + 1;
            break;
        }
    }
    if (endIdx === 0)
        return 0;

    for (let i = 1; i < endIdx - 1; i++) {
        const stripped = lines[i].replace(/(^|\s)#.*$/, "").trim();
        if (!stripped)
            continue;
        const m = /^(?:-\s+)?([A-Za-z0-9_-]+)\s*:\s*['"]?([^'"\s][^'"]*)['"]?$/.exec(stripped);
        if (!m)
            continue;
        const key = m[1].toLowerCase();
        const val = m[2].trim();
        if (!FRONTMATTER_LINK_KEYS.has(key) || !val)
            continue;
        const isAsset = key === "src" || key === "image" || key === "icon" || key === "logo" || key === "favicon" || key === "ogimage" || key === "cover" || key === "banner";
        resolveDocLink(state, sourceRel, sourceDir, val, i + 1, resolvedFiles, {
            site,
            isAsset,
            refKind: "md_frontmatter",
            softBroken,
        });
    }
    return endIdx;
}

function stepMarkdownFenceState(line, fence) {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (!fenceMatch)
        return false;
    const fc = fenceMatch[1][0];
    const fl = fenceMatch[1].length;
    if (!fence.inFence) {
        fence.inFence = true;
        fence.char = fc;
        fence.len = fl;
    }
    else if (fc === fence.char && fl >= fence.len && /^\s*$/.test(line.slice(fenceMatch[0].length))) {
        fence.inFence = false;
    }
    return true;
}

function extractVitePressIncludeComments(state, sourceRel, sourceDir, line, lineNum, site, resolvedFilesOnLine, softBroken) {
    if (!line.includes("@include:"))
        return;
    for (const m of line.matchAll(/<!--\s*@include:\s*([^\s{#>]+)(?:\{[^}]*\})?(?:#[^\s>]+)?\s*-->/g)) {
        let target = m[1].trim();
        if (target.startsWith("@/"))
            target = site?.rootDir ? `/${target.slice(2)}` : target.slice(2);
        resolveDocLink(state, sourceRel, sourceDir, target, lineNum, resolvedFilesOnLine, {
            site, refKind: "md_include", softBroken,
        });
    }
}

function extractVitePressSnippetLine(state, sourceRel, sourceDir, line, lineNum, site, resolvedFilesOnLine, softBroken) {
    const snipM = /^\s*<<<\s+([^\s{#\[]+)/.exec(line);
    if (!snipM)
        return false;
    const raw = snipM[1].trim();
    if (raw.startsWith("@/")) {
        const target = site?.rootDir ? `${site.rootDir}/${raw.slice(2)}` : raw.slice(2);
        const norm = normalizeRepoRelPath("", target, true);
        if (norm)
            resolveDocLink(state, sourceRel, "", norm, lineNum, resolvedFilesOnLine, { site: null, refKind: "md_include", softBroken });
    }
    else {
        resolveDocLink(state, sourceRel, sourceDir, raw, lineNum, resolvedFilesOnLine, { site, refKind: "md_include", softBroken });
    }
    return true;
}

const HTML_ASSET_TAGS = new Set(["img", "source", "video", "audio"]);

function extractInlineHtmlDocLinks(state, sourceRel, sourceDir, line, lineNum, site, resolvedFilesOnLine, softBroken) {
    if (!line.includes("<"))
        return;
    for (const m of line.matchAll(/<(img|source|video|audio|a|Frame|Card|Link)\b[^>]*?\b(src|srcset|href|link)\s*=\s*["']([^"']+)["']/gi)) {
        const tag = m[1].toLowerCase();
        const attr = m[2].toLowerCase();
        const val = attr === "srcset" ? m[3].trim().split(/[\s,]+/)[0] : m[3].trim();
        const isAsset = attr === "src" || attr === "srcset" || HTML_ASSET_TAGS.has(tag);
        resolveDocLink(state, sourceRel, sourceDir, val, lineNum, resolvedFilesOnLine, {
            site, isAsset, refKind: isAsset ? "md_html_asset" : "md_html_link", softBroken,
        });
    }
}

function extractDocDirectiveAndHtmlLinks(state, sourceRel, sourceDir, line, lineNum, site, resolvedFilesOnLine, softBroken) {
    extractVitePressIncludeComments(state, sourceRel, sourceDir, line, lineNum, site, resolvedFilesOnLine, softBroken);
    if (extractVitePressSnippetLine(state, sourceRel, sourceDir, line, lineNum, site, resolvedFilesOnLine, softBroken))
        return true;
    extractInlineHtmlDocLinks(state, sourceRel, sourceDir, line, lineNum, site, resolvedFilesOnLine, softBroken);
    if (sourceRel.toLowerCase().endsWith(".mdx") && /^\s*import\s+/.test(line)) {
        const impM = /^\s*import\s+(?:[\s\S]*?\s+from\s+)?["'](\.\.?\/[^"']+)["']/.exec(line);
        if (impM) {
            resolveDocLink(state, sourceRel, sourceDir, impM[1], lineNum, resolvedFilesOnLine, {
                site, isAsset: STATIC_ASSET_EXT_RE.test(impM[1]), refKind: "mdx_import", softBroken,
            });
        }
    }
    return false;
}

function extractBacktickCandidatesOnLine(state, sourceRel, sourceDir, lineText, lineNum, resolvedFilesOnLine, softBroken) {
    if (!lineText.includes("`"))
        return [];
    const deferredSymbols = [];
    for (const m of lineText.matchAll(/(?<!`)`([^`\n]+)`(?!`)/g)) {
        const spanText = m[1].trim();
        if (!spanText || spanText.length > 220)
            continue;
        if (/\s/.test(spanText)) {
            for (const tok of spanText.split(/\s+/)) {
                if (tok.includes("/") || KNOWN_FILE_EXT_RE.test(tok.replace(/['",;)]+$/, ""))) {
                    resolveBacktickPathCandidate(state, sourceRel, sourceDir, tok, lineNum, resolvedFilesOnLine, softBroken);
                }
            }
            continue;
        }
        const matchedPath = resolveBacktickPathCandidate(state, sourceRel, sourceDir, spanText, lineNum, resolvedFilesOnLine, softBroken);
        if (!matchedPath)
            deferredSymbols.push(spanText);
    }
    return deferredSymbols;
}

function processMarkdownLine(state, sourceRel, sourceDir, line, lineNum, paragraphFiles, site, softBroken) {
    const resolvedFilesOnLine = new Set();

    if (extractDocDirectiveAndHtmlLinks(state, sourceRel, sourceDir, line, lineNum, site, resolvedFilesOnLine, softBroken)) {
        for (const f of resolvedFilesOnLine)
            paragraphFiles.add(f);
        return;
    }

    let lineWithoutLinkTargets = line;
    if (line.includes("](")) {
        lineWithoutLinkTargets = line.replace(/(!?\[[^\]\n]*\])\(([^)\n]+)\)/g, (_full, labelPart, rawInside) => {
            const target = parseMarkdownLinkTarget(rawInside);
            if (target) {
                resolveDocLink(state, sourceRel, sourceDir, target, lineNum, resolvedFilesOnLine, {
                    site,
                    isAsset: labelPart.startsWith("!"),
                    refKind: "md_link",
                    softBroken,
                });
            }
            return labelPart;
        });
    }

    const refDefMatch = /^\s{0,3}\[[^\]\n]+\]:\s*(\S+)/.exec(line);
    if (refDefMatch) {
        const target = parseMarkdownLinkTarget(refDefMatch[1]);
        if (target) {
            resolveDocLink(state, sourceRel, sourceDir, target, lineNum, resolvedFilesOnLine, {
                site,
                refKind: "md_link",
                softBroken,
            });
        }
    }

    for (const f of resolvedFilesOnLine)
        paragraphFiles.add(f);

    const deferredSymbols = extractBacktickCandidatesOnLine(
        state, sourceRel, sourceDir, lineWithoutLinkTargets, lineNum, resolvedFilesOnLine, softBroken,
    );
    for (const f of resolvedFilesOnLine)
        paragraphFiles.add(f);
    for (const symText of deferredSymbols)
        resolveBacktickSymbolCandidate(state, sourceRel, symText, lineNum, paragraphFiles);
}

function extractMdxMultilineImports(state, sourceRel, sourceDir, lines, startIdx, site, softBroken) {
    const fence = { inFence: false, char: "", len: 0 };
    const cleanLines = new Array(lines.length).fill("");
    for (let i = startIdx; i < lines.length; i++) {
        const line = lines[i];
        if (stepMarkdownFenceState(line, fence) || fence.inFence)
            continue;
        cleanLines[i] = line;
    }
    const text = cleanLines.join("\n");
    const stmtRe = /(?:^|\n)[ \t]*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'](\.\.?\/[^"'\n]+)["']/g;
    let m;
    while ((m = stmtRe.exec(text)) !== null) {
        const spec = m[1].trim();
        if (!spec)
            continue;
        const specIdx = m.index + m[0].lastIndexOf(spec);
        const lineNum = text.slice(0, specIdx).split("\n").length;
        const resolvedFiles = new Set();
        resolveDocLink(state, sourceRel, sourceDir, spec, lineNum, resolvedFiles, {
            site,
            isAsset: STATIC_ASSET_EXT_RE.test(spec),
            refKind: "mdx_import",
            softBroken,
        });
    }
}

/**
 * Extract all `doc_link` and `asset_link` edges from a Markdown, MDX, or `llms.txt` artifact.
 */
export function extractMarkdownLinks(state, sourceRel, content) {
    const lines = content.split(/\r?\n/);
    const sourceDir = posix.dirname(toPosixPath(sourceRel));
    const site = findDocsSiteForPath(state.docsSites, sourceRel);
    const softBroken = posix.basename(sourceRel).toLowerCase() === "changelog.md";
    const fence = { inFence: false, char: "", len: 0 };
    const paragraphFiles = new Set();
    const startIdx = extractFrontmatterLinks(state, sourceRel, sourceDir, lines, site, paragraphFiles, softBroken);

    for (let i = startIdx; i < lines.length; i++) {
        const line = lines[i];
        if (stepMarkdownFenceState(line, fence) || fence.inFence)
            continue;
        if (!line.trim()) {
            paragraphFiles.clear();
            continue;
        }
        processMarkdownLine(state, sourceRel, sourceDir, line, i + 1, paragraphFiles, site, softBroken);
    }

    if (sourceRel.toLowerCase().endsWith(".mdx")) {
        extractMdxMultilineImports(state, sourceRel, sourceDir, lines, startIdx, site, softBroken);
    }
}

function buildSimpleDocCandidates(sourceDir, noHash, tryRepoRoot) {
    const isRootRel = noHash.startsWith("/");
    const stripped = noHash.replace(/^\/+/, "");
    const cands = [];
    if (isRootRel) {
        cands.push(stripped, `public/${stripped}`, `static/${stripped}`);
        if (sourceDir && sourceDir !== ".")
            cands.push(normalizeRepoRelPath(sourceDir, stripped, false));
        return cands;
    }
    cands.push(normalizeRepoRelPath(sourceDir, noHash, false));
    if (sourceDir && sourceDir !== "." && tryRepoRoot)
        cands.push(normalizeRepoRelPath("", stripped, true));
    return cands;
}

function findFirstSimpleDocHit(state, sourceRel, cands, extraExts) {
    for (const base of cands) {
        if (!base || base === sourceRel)
            continue;
        const direct = resolveDiskOrCodeTarget(state, base);
        if (direct) return direct;
        for (const sfx of extraExts) {
            const hit = resolveDiskOrCodeTarget(state, `${base}${sfx}`);
            if (hit && hit.target !== sourceRel) return hit;
        }
    }
    return null;
}

function resolveSimpleDocOrAssetTarget(state, sourceRel, sourceDir, rawRef, lineNum, opts = {}) {
    const trimmed = String(rawRef || "").trim();
    if (!trimmed || hasExternalSchemeOrPlaceholder(trimmed))
        return;
    const noHash = trimmed.split("#")[0].split("?")[0].trim();
    if (!noHash || noHash === "/")
        return;
    const cands = buildSimpleDocCandidates(sourceDir, noHash, Boolean(opts.tryRepoRoot));
    const hit = findFirstSimpleDocHit(state, sourceRel, cands, opts.probeExts ?? []);
    if (hit) {
        state.recordEdge(sourceRel, hit.target, opts.relation ?? "doc_link", "extracted", lineNum, {
            rawRef: trimmed,
            refKind: opts.refKind ?? "doc_ref",
            broken: false,
        });
        return;
    }
    if (opts.optional || !cands[0] || cands[0] === sourceRel)
        return;
    if (state.gitignore?.isIgnored(cands[0], false))
        return;
    state.recordEdge(sourceRel, cands[0], opts.relation ?? "doc_link", "extracted", lineNum, {
        rawRef: trimmed,
        refKind: opts.refKind ?? "doc_ref",
        broken: true,
        reason: "missing_target",
    });
}

/**
 * Extract `doc_link` / `asset_link` edges from reStructuredText (`.rst`) files
 * (`.. include::`, `.. literalinclude::`, `:doc:`, `.. image::`, `.. figure::`).
 */
export function extractRstLinks(state, sourceRel, content) {
    const lines = content.split(/\r?\n/);
    const sourceDir = posix.dirname(toPosixPath(sourceRel));
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lineNum = i + 1;
        const incM = /^\s*\.\.\s+(include|literalinclude|image|figure)::\s+(\S+)/i.exec(line);
        if (incM) {
            const kind = incM[1].toLowerCase();
            const isAsset = kind === "image" || kind === "figure";
            resolveSimpleDocOrAssetTarget(state, sourceRel, sourceDir, incM[2], lineNum, {
                relation: isAsset ? "asset_link" : "doc_link",
                refKind: `rst_${kind}`,
                tryRepoRoot: true,
            });
            continue;
        }
        if (line.includes(":doc:")) {
            for (const m of line.matchAll(/:doc:`(?:[^`<]*<)?([^`<>]+)>?`/g)) {
                resolveSimpleDocOrAssetTarget(state, sourceRel, sourceDir, m[1].trim(), lineNum, {
                    relation: "doc_link",
                    refKind: "rst_doc",
                    probeExts: [".rst", "/index.rst"],
                    tryRepoRoot: true,
                });
            }
        }
    }
}

/**
 * Extract `doc_link` / `asset_link` edges from AsciiDoc (`.adoc` / `.asciidoc`) files
 * (`include::[]`, `xref:`, `link:`, `image::[]`).
 */
export function extractAsciidocLinks(state, sourceRel, content) {
    const lines = content.split(/\r?\n/);
    const sourceDir = posix.dirname(toPosixPath(sourceRel));
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lineNum = i + 1;
        const incM = /^\s*include::([^\[\s]+)\[/.exec(line);
        if (incM) {
            resolveSimpleDocOrAssetTarget(state, sourceRel, sourceDir, incM[1], lineNum, {
                relation: "doc_link",
                refKind: "adoc_include",
                tryRepoRoot: true,
            });
            continue;
        }
        for (const m of line.matchAll(/\bxref:([^\[\s#]+)(?:#[^\[\s]*)?\[/g)) {
            resolveSimpleDocOrAssetTarget(state, sourceRel, sourceDir, m[1], lineNum, {
                relation: "doc_link",
                refKind: "adoc_xref",
                probeExts: [".adoc", ".asciidoc"],
                tryRepoRoot: true,
            });
        }
        for (const m of line.matchAll(/\bimage::?([^\[\s]+)\[/g)) {
            resolveSimpleDocOrAssetTarget(state, sourceRel, sourceDir, m[1], lineNum, {
                relation: "asset_link",
                refKind: "adoc_image",
                tryRepoRoot: true,
            });
        }
        for (const m of line.matchAll(/\blink:([^\[\s]+)\[/g)) {
            if (!/^https?:\/\//i.test(m[1])) {
                resolveSimpleDocOrAssetTarget(state, sourceRel, sourceDir, m[1], lineNum, {
                    relation: STATIC_ASSET_EXT_RE.test(m[1]) ? "asset_link" : "doc_link",
                    refKind: "adoc_link",
                    optional: true,
                });
            }
        }
    }
}

function stripCommentsPreserveNewlines(text, re) {
    return text.replace(re, (m) => m.replace(/[^\n]/g, " "));
}

/**
 * Extract `asset_link` / `doc_link` edges from standalone `.html` / `.htm` files
 * (`<script src>`, `<link href>`, `<img src|srcset>`, `<source src|srcset>`, `<video>`, `<audio>`, `<a href>`).
 */
export function extractHtmlLinks(state, sourceRel, content) {
    const cleaned = stripCommentsPreserveNewlines(content, /<!--[\s\S]*?-->/g);
    const lines = cleaned.split(/\r?\n/);
    const sourceDir = posix.dirname(toPosixPath(sourceRel));
    const tagAttrRe = /<(script|link|img|source|video|audio|a)\b[^>]*?\b(src|srcset|href|poster)\s*=\s*["']([^"']+)["']/gi;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.includes("<"))
            continue;
        for (const m of line.matchAll(tagAttrRe)) {
            const tag = m[1].toLowerCase();
            const attr = m[2].toLowerCase();
            const rawVal = m[3].trim();
            if (!rawVal)
                continue;
            const targets = attr === "srcset"
                ? rawVal.split(",").map((part) => part.trim().split(/\s+/)[0]).filter(Boolean)
                : [rawVal];
            const isAnchor = tag === "a";
            for (const target of targets) {
                const relation = isAnchor && !STATIC_ASSET_EXT_RE.test(target) ? "doc_link" : "asset_link";
                resolveSimpleDocOrAssetTarget(state, sourceRel, sourceDir, target, i + 1, {
                    relation,
                    refKind: `html_${tag}_${attr}`,
                    probeExts: isAnchor && !extname(target.split(/[?#]/)[0]) ? [".html", ".htm", "/index.html"] : [],
                    optional: isAnchor && target.startsWith("/") && !extname(target.split(/[?#]/)[0]),
                });
            }
        }
    }
}

function expandSassProbePaths(base, probePaths) {
    const dir = posix.dirname(base);
    const file = posix.basename(base);
    const prefix = dir === "." ? "" : `${dir}/`;
    if (!extname(file)) {
        probePaths.push(
            `${base}.scss`, `${base}.sass`, `${base}.css`,
            `${prefix}_${file}.scss`, `${prefix}_${file}.sass`,
            `${base}/index.scss`, `${base}/_index.scss`,
        );
    }
    else if (!file.startsWith("_")) {
        probePaths.push(`${prefix}_${file}`);
    }
}

function buildCssProbePaths(baseCands, sourceRel, isSass) {
    const probePaths = [];
    for (const base of baseCands) {
        if (!base || base === sourceRel)
            continue;
        probePaths.push(base);
        if (isSass) expandSassProbePaths(base, probePaths);
        else if (!extname(base)) probePaths.push(`${base}.css`, `${base}.less`);
    }
    return probePaths;
}

function resolveCssImportTarget(state, sourceRel, sourceDir, rawSpec, lineNum, refKind, isSass) {
    const spec = String(rawSpec || "").trim();
    if (!spec || spec.startsWith("sass:") || spec.startsWith("pkg:") || hasExternalSchemeOrPlaceholder(spec))
        return;
    const noHash = spec.split("#")[0].split("?")[0].trim();
    if (!noHash || noHash === "/")
        return;
    const stripped = noHash.replace(/^\/+/, "");
    const baseCands = noHash.startsWith("/")
        ? [stripped, `public/${stripped}`, `static/${stripped}`]
        : [normalizeRepoRelPath(sourceDir, noHash, false)];

    for (const cand of buildCssProbePaths(baseCands, sourceRel, isSass)) {
        const hit = resolveDiskOrCodeTarget(state, cand);
        if (hit && hit.target !== sourceRel) {
            state.recordEdge(sourceRel, hit.target, "asset_link", "extracted", lineNum, {
                rawRef: spec, refKind, broken: false,
            });
            return;
        }
    }

    // Only emit broken edge for explicit relative paths or paths with a known file extension
    const primary = baseCands[0];
    if (!primary || primary === sourceRel || state.gitignore?.isIgnored(primary, false))
        return;
    if (spec.startsWith("./") || spec.startsWith("../") || extname(noHash)) {
        state.recordEdge(sourceRel, primary, "asset_link", "extracted", lineNum, {
            rawRef: spec, refKind, broken: true, reason: "missing_target",
        });
    }
}

/**
 * Extract `asset_link` edges from standalone `.css` / `.scss` / `.sass` / `.less` files
 * (`@import`, `@use`, `@forward`, `url(...)`).
 */
export function extractCssLinks(state, sourceRel, content) {
    const ext = extname(sourceRel).toLowerCase();
    const isSass = ext === ".scss" || ext === ".sass";
    let cleaned = stripCommentsPreserveNewlines(content, /\/\*[\s\S]*?\*\//g);
    if (isSass || ext === ".less") {
        cleaned = cleaned.replace(/(^|[ \t])\/\/[^\n]*/g, "$1");
    }
    const lines = cleaned.split(/\r?\n/);
    const sourceDir = posix.dirname(toPosixPath(sourceRel));

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lineNum = i + 1;

        if (line.includes("@import") || line.includes("@use") || line.includes("@forward")) {
            for (const m of line.matchAll(/@(import|use|forward)\s+(?:url\(\s*(?:(['"])([^'"]+)\2|([^)\s'"]+))\s*\)|(['"])([^'"]+)\5)/gi)) {
                const directive = m[1].toLowerCase();
                const spec = (m[3] ?? m[4] ?? m[6] ?? "").trim();
                resolveCssImportTarget(state, sourceRel, sourceDir, spec, lineNum, `css_${directive}`, isSass);
            }
        }
        if (line.includes("url(")) {
            const withoutAtImport = line.replace(/@import\s+url\([^)]*\)/gi, "");
            for (const m of withoutAtImport.matchAll(/\burl\(\s*(?:(['"])([^'"]+)\1|([^)\s'"]+))\s*\)/gi)) {
                const spec = (m[2] ?? m[3] ?? "").trim();
                if (!spec || spec.startsWith("data:") || spec.startsWith("#") || spec.startsWith("var("))
                    continue;
                resolveCssImportTarget(state, sourceRel, sourceDir, spec, lineNum, "css_url", false);
            }
        }
    }
}
