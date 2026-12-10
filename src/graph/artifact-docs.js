/**
 * Generic documentation & web/style link extractor (`doc_link`, `asset_link`, `mount_link`).
 * Handles Markdown/MDX/`llms.txt`, reStructuredText, AsciiDoc, HTML, and CSS/Sass/Less.
 */
import { extname, posix } from "node:path";
import { isCompoundIdentifierName } from "../util/id.js";
import {
    dirnameRel,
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
    "true", "false", "null", "undefined", "void", "never", "unknown", "boolean", "string",
    "number", "object", "array", "symbol", "bigint", "function", "class", "interface", "enum",
    "const", "return", "async", "await", "import", "export", "default", "module", "require",
    "error", "promise", "buffer", "stream", "event", "process", "console", "window", "document",
    "global", "json", "math", "date", "regexp", "proxy", "reflect", "uint8array", "int32array",
    "float32array", "float64array", "arraybuffer", "sharedarraybuffer", "weakmap", "weakset",
    "readme", "changelog", "license", "dockerfile", "makefile", "gitignore", "package",
    "stdout", "stderr", "stdin", "localhost", "utf8", "utf-8", "ascii", "base64", "sha256",
]);
const FRONTMATTER_ASSET_KEYS = new Set(["src", "image", "icon", "logo", "favicon", "ogimage", "cover", "banner"]);
const FRONTMATTER_LINK_KEYS = new Set([...FRONTMATTER_ASSET_KEYS, "link", "href", "file"]);
const HTML_ASSET_TAGS = new Set(["img", "source", "video", "audio"]);
const DOC_CLEAN_URL_SUFFIXES = [".md", ".mdx", "/index.md", "/index.mdx", "/README.md", "/readme.md"];
const IGNORED_DATA_ATTR_PREFIXES = ["testid", "test", "cy", "qa", "bs-", "aria-", "slot", "radix-", "headlessui-"];
const HTML_RAW_TAG_CLOSE_RE = { script: /<\/script(?:\s[^>]*)?>/i, style: /<\/style(?:\s[^>]*)?>/i };
const HTML_START_TAG_RE = /^<([A-Za-z][A-Za-z0-9:-]*)(?=[\s/>]|$)/;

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
    if (direct) return direct.id;
    for (const codePath of state.codeFilePaths) {
        const stem = posix.basename(codePath, posix.extname(codePath));
        if (stem === rawSym || (stem === "init" && posix.basename(posix.dirname(codePath)) === rawSym)) return codePath;
    }
    return null;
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
        const ignored = state.gitignore && (
            state.gitignore.isIgnored(inSite, false) || state.gitignore.isIgnored(inSite, true)
            || (!extname(inSite) && (state.gitignore.isIgnored(`${inSite}.md`, false) || state.gitignore.isIgnored(`${inSite}/index.md`, false)))
            || (site.publicDirs || []).some((pub) => state.gitignore.isIgnored(`${pub}/${stripped}`, false))
        );
        if (ignored) return { hit: null, normalized: siteNorm, ignoredRoute: true, siteSubRoute: stripped };
        const repoFallback = normalizeRepoRelPath("", stripped, true);
        return (isAssetHint ? tryPublic(site.publicDirs || []) : null)
            ?? tryDoc(siteNorm)
            ?? tryPublic(site.publicDirs || [])
            ?? tryDoc(repoFallback)
            ?? { hit: null, normalized: siteNorm ?? repoFallback, ignoredRoute: false, siteSubRoute: stripped };
    }

    const normalized = normalizeRepoRelPath(sourceDir, decodedPath, isRootRel);
    if (!normalized) return { hit: null, normalized: null, ignoredRoute: false };
    if (state.gitignore?.isIgnored(normalized, false)) return { hit: null, normalized, ignoredRoute: true };
    const hit = resolveDiskOrCodeTarget(state, normalized) ?? (extname(normalized) ? null : tryResolveWithSuffixes(state, normalized, DOC_CLEAN_URL_SUFFIXES, false));
    if (hit) return { hit, normalized, ignoredRoute: false };
    return (isRootRel && !site ? tryPublic(["public"]) : null) ?? { hit: null, normalized, ignoredRoute: false };
}

function resolveDocLink(state, sourceRel, sourceDir, rawTarget, lineNum, resolvedOnLine, opts = {}) {
    let effective = rawTarget;
    let isSelfRepoUrl = false;
    if (/^https?:\/\//i.test(String(rawTarget || "").trim())) {
        const unwrapped = unwrapSelfRepoRawOrBlobUrl(rawTarget, state.selfRepoSlugs);
        if (!unwrapped) return;
        effective = `/${unwrapped}`;
        isSelfRepoUrl = true;
    }
    if (hasExternalSchemeOrPlaceholder(effective)) return;
    const hashIdx = effective.indexOf("#");
    const cleanPath = (hashIdx >= 0 ? effective.slice(0, hashIdx) : effective).split("?")[0].trim();
    const anchor = hashIdx >= 0 ? effective.slice(hashIdx + 1) : "";
    if (!cleanPath) return;
    let decodedPath = cleanPath;
    try { decodedPath = decodeURIComponent(cleanPath); }
    catch { decodedPath = cleanPath; }

    const isAssetHint = Boolean(opts.isAsset || STATIC_ASSET_EXT_RE.test(decodedPath));
    const { hit, normalized, ignoredRoute, siteSubRoute } = resolveDocTargetWithSite(
        state, sourceDir, decodedPath, isSelfRepoUrl ? null : (opts.site ?? null), isAssetHint,
    );
    if (!normalized || normalized === sourceRel || normalized.startsWith("plexer/")) return;

    const refKind = opts.refKind ?? "md_link";
    const relation = isAssetHint && hit && STATIC_ASSET_EXT_RE.test(hit.target) ? "asset_link" : "doc_link";
    if (hit) {
        if (hit.kind !== "dir") resolvedOnLine.add(hit.target);
        const spanM = anchor && hit.kind !== "dir" ? /^L(\d+)(?:-L?(\d+))?$/i.exec(anchor) : null;
        if (spanM) {
            const check = validateLineRangeOnFile(state, hit.target, Number(spanM[1]), spanM[2] ? Number(spanM[2]) : Number(spanM[1]));
            if (!check.valid) {
                recordLink(state, sourceRel, hit.target, "doc_link", "extracted", lineNum, rawTarget, refKind, check.reason);
                return;
            }
        } else if (anchor && hit.kind !== "dir" && state.codeFilePaths.has(hit.target) && /^[A-Za-z_$][\w$.]*$/.test(anchor)) {
            const fileSyms = state.symbolsByFile.get(hit.target);
            const direct = fileSyms?.get(anchor) ?? (anchor.includes(".") ? fileSyms?.get(anchor.split(".").pop()) : null);
            if (direct?.length) {
                recordLink(state, sourceRel, direct[0].id, relation, "extracted", lineNum, rawTarget, refKind);
                return;
            }
            if (fileSyms?.size && !opts.softBroken) {
                recordLink(state, sourceRel, `${hit.target}#${anchor}`, relation, "extracted", lineNum, rawTarget, refKind, "missing_symbol");
                return;
            }
        }
        recordLink(state, sourceRel, hit.target, relation, "extracted", lineNum, rawTarget, refKind);
        return;
    }
    if (ignoredRoute) {
        const apiSymId = siteSubRoute ? tryResolveGeneratedApiSymbol(state, siteSubRoute, anchor) : null;
        if (apiSymId) recordLink(state, sourceRel, apiSymId, "doc_link", "inferred", lineNum, rawTarget, "doc_api_route");
    }
    else if (!opts.softBroken) {
        recordLink(state, sourceRel, normalized, isAssetHint ? "asset_link" : "doc_link", "extracted", lineNum, rawTarget, refKind, "missing_target");
    }
}

function resolveBacktickPathCandidate(state, sourceRel, sourceDir, token, lineNum, resolvedOnLine, softBroken) {
    const raw = token.trim().replace(/^[([{"']+|[)\]}"',;]+$/g, "");
    if (!raw || raw.length > 220 || raw.startsWith("-") || raw.startsWith("@") || /\s/.test(raw) || hasExternalSchemeOrPlaceholder(raw))
        return false;

    const lineM = /^(.+?):L?(\d+)(?:-L?(\d+))?$/i.exec(raw);
    const symM = !lineM ? /^(.+?\.[A-Za-z0-9]{1,8})[:#]([A-Za-z_$][\w$.]*)$/.exec(raw) : null;
    const filePart = lineM ? lineM[1] : (symM ? symM[1] : raw);
    const lineStart = lineM ? Number(lineM[2]) : null;
    const lineEnd = lineM ? (lineM[3] ? Number(lineM[3]) : lineStart) : null;
    const symPart = symM ? symM[2] : null;

    const slashIdx = filePart.indexOf("/");
    if (slashIdx > 0 && MIME_PREFIXES.has(filePart.slice(0, slashIdx).toLowerCase())) return false;
    const cleanFile = filePart.replace(/^\.\//, "").replace(/\/+$/, "");
    if (!cleanFile || cleanFile === ".." || cleanFile.startsWith("../") || cleanFile.startsWith("..\\") || cleanFile.startsWith("/") || cleanFile.startsWith("plexer/")) return false;
    if (!cleanFile.includes("/") && !KNOWN_FILE_EXT_RE.test(cleanFile)) return false;

    const repoNorm = normalizeRepoRelPath("", cleanFile, true);
    const localNorm = sourceDir ? normalizeRepoRelPath(sourceDir, cleanFile, false) : null;
    const hit = (repoNorm ? resolveDiskOrCodeTarget(state, repoNorm) : null)
        ?? (localNorm && localNorm !== repoNorm ? resolveDiskOrCodeTarget(state, localNorm) : null);

    if (hit) {
        if (hit.target === sourceRel && !lineStart && !symPart) return true;
        if (hit.kind !== "dir") resolvedOnLine.add(hit.target);
        if (lineStart !== null && hit.kind !== "dir" && !softBroken) {
            const check = validateLineRangeOnFile(state, hit.target, lineStart, lineEnd);
            if (!check.valid) {
                recordLink(state, sourceRel, hit.target, "doc_link", "extracted", lineNum, raw, "md_path", check.reason);
                return true;
            }
        }
        if (symPart && state.codeFilePaths.has(hit.target)) {
            const fileSyms = state.symbolsByFile.get(hit.target);
            const direct = fileSyms?.get(symPart) ?? (symPart.includes(".") ? fileSyms?.get(symPart.split(".").pop()) : null);
            if (direct?.length) { recordLink(state, sourceRel, direct[0].id, "doc_link", "extracted", lineNum, raw, "md_path"); return true; }
            if (fileSyms?.size && !softBroken) { recordLink(state, sourceRel, `${hit.target}#${symPart}`, "doc_link", "extracted", lineNum, raw, "md_path", "missing_symbol"); return true; }
        }
        recordLink(state, sourceRel, hit.target, "doc_link", "extracted", lineNum, raw, "md_path");
        return true;
    }

    if (softBroken || !repoNorm || !repoNorm.includes("/")) return false;
    const topSeg = repoNorm.slice(0, repoNorm.indexOf("/"));
    if (topSeg.startsWith(".") || !state.topLevelDirs.has(topSeg) || !KNOWN_FILE_EXT_RE.test(repoNorm) || state.gitignore?.isIgnored(repoNorm, false))
        return false;
    recordLink(state, sourceRel, repoNorm, "doc_link", "extracted", lineNum, raw, "md_path", "missing_target");
    return true;
}

function resolveBacktickSymbolCandidate(state, sourceRel, spanText, lineNum, recentResolvedFiles) {
    const trimmed = spanText.trim();
    if (!trimmed || trimmed.includes("/") || trimmed.includes(" ") || trimmed.length > 80) return;
    const hasParens = trimmed.endsWith("()");
    const ident = hasParens ? trimmed.slice(0, -2) : trimmed;
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)?$/.test(ident) || COMMON_NON_SYMBOL_WORDS.has(ident.toLowerCase()))
        return;

    let targetId = null;
    for (const filePath of recentResolvedFiles) {
        const fileSyms = state.symbolsByFile.get(filePath);
        const hits = fileSyms?.get(ident) ?? (ident.includes(".") ? fileSyms?.get(ident.split(".").pop()) : null);
        if (hits?.length === 1) { targetId = hits[0].id; break; }
    }
    if (!targetId) {
        if (ident.includes(".")) targetId = state.uniqueOwnerMember.get(ident)?.id ?? null;
        else if (hasParens || (ident.length >= 5 && isCompoundIdentifierName(ident)))
            targetId = resolveUniqueSymbol(state, ident)?.id ?? null;
    }
    if (targetId) recordLink(state, sourceRel, targetId, "doc_link", "inferred", lineNum, trimmed, "md_symbol");
}

function extractMarkdownFrontmatter(lines, mdCtx) {
    if (lines.length <= 1 || lines[0].trim() !== "---") return 0;
    const endIdx = lines.findIndex((l, idx) => idx > 0 && (l.trim() === "---" || l.trim() === "..."));
    if (endIdx <= 0) return 0;
    for (let i = 1; i < endIdx; i++) {
        const m = /^(?:-\s+)?([A-Za-z0-9_-]+)\s*:\s*['"]?([^'"\s][^'"]*)['"]?$/.exec(lines[i].replace(/(^|\s)#.*$/, "").trim());
        const key = m?.[1].toLowerCase();
        if (m && FRONTMATTER_LINK_KEYS.has(key) && m[2].trim()) {
            resolveDocLink(mdCtx.state, mdCtx.sourceRel, mdCtx.sourceDir, m[2].trim(), i + 1, mdCtx.paragraphFiles, {
                site: mdCtx.site, isAsset: FRONTMATTER_ASSET_KEYS.has(key), refKind: "md_frontmatter", softBroken: mdCtx.softBroken,
            });
        }
    }
    return endIdx + 1;
}

function emitMarkdownInclude(mdCtx, raw, lineNum, isSnippet) {
    const { state, sourceRel, sourceDir, site, softBroken, paragraphFiles } = mdCtx;
    if (!raw.startsWith("@/")) {
        resolveDocLink(state, sourceRel, sourceDir, raw, lineNum, paragraphFiles, { site, softBroken, refKind: "md_include" });
        return;
    }
    if (isSnippet) {
        const norm = normalizeRepoRelPath("", site?.rootDir ? `${site.rootDir}/${raw.slice(2)}` : raw.slice(2), true);
        if (norm) resolveDocLink(state, sourceRel, "", norm, lineNum, paragraphFiles, { site: null, softBroken, refKind: "md_include" });
        return;
    }
    resolveDocLink(state, sourceRel, sourceDir, site?.rootDir ? `/${raw.slice(2)}` : raw.slice(2), lineNum, paragraphFiles, { site, softBroken, refKind: "md_include" });
}

function extractMarkdownBacktickSpans(mdCtx, lineNoTargets, lineNum) {
    if (!lineNoTargets.includes("`")) return;
    const { state, sourceRel, sourceDir, softBroken, paragraphFiles } = mdCtx;
    const deferredSymbols = [];
    for (const m of lineNoTargets.matchAll(/(?<!`)`([^`\n]+)`(?!`)/g)) {
        const span = m[1].trim();
        if (!span || span.length > 220) continue;
        if (/\s/.test(span)) {
            for (const tok of span.split(/\s+/)) {
                if (tok.includes("/") || KNOWN_FILE_EXT_RE.test(tok.replace(/['",;)]+$/, "")))
                    resolveBacktickPathCandidate(state, sourceRel, sourceDir, tok, lineNum, paragraphFiles, softBroken);
            }
        }
        else if (!resolveBacktickPathCandidate(state, sourceRel, sourceDir, span, lineNum, paragraphFiles, softBroken)) {
            deferredSymbols.push(span);
        }
    }
    for (const sym of deferredSymbols) resolveBacktickSymbolCandidate(state, sourceRel, sym, lineNum, paragraphFiles);
}

function extractMarkdownLineLinks(mdCtx, line, lineNum) {
    const { state, sourceRel, sourceDir, site, softBroken, paragraphFiles } = mdCtx;
    const emit = (target, opts) => resolveDocLink(state, sourceRel, sourceDir, target, lineNum, paragraphFiles, { site, softBroken, ...opts });

    if (line.includes("@include:")) {
        for (const m of line.matchAll(/<!--\s*@include:\s*([^\s{#>]+)(?:\{[^}]*\})?(?:#[^\s>]+)?\s*-->/g))
            emitMarkdownInclude(mdCtx, m[1].trim(), lineNum, false);
    }
    const snipM = /^\s*<<<\s+([^\s{#\[]+)/.exec(line);
    if (snipM) { emitMarkdownInclude(mdCtx, snipM[1].trim(), lineNum, true); return; }
    if (line.includes("<")) {
        for (const m of line.matchAll(/<(img|source|video|audio|a|Frame|Card|Link)\b[^>]*?\b(src|srcset|href|link)\s*=\s*["']([^"']+)["']/gi)) {
            const attr = m[2].toLowerCase();
            const val = attr === "srcset" ? m[3].trim().split(/[\s,]+/)[0] : m[3].trim();
            const isAsset = attr === "src" || attr === "srcset" || HTML_ASSET_TAGS.has(m[1].toLowerCase());
            emit(val, { isAsset, refKind: isAsset ? "md_html_asset" : "md_html_link" });
        }
    }

    const lineNoTargets = line.includes("](")
        ? line.replace(/(!?\[[^\]\n]*\])\(([^)\n]+)\)/g, (_f, label, inside) => {
            const target = parseMarkdownLinkTarget(inside);
            if (target) emit(target, { isAsset: label.startsWith("!"), refKind: "md_link" });
            return label;
        })
        : line;
    const refDefM = /^\s{0,3}\[[^\]\n]+\]:\s*(\S+)/.exec(line);
    if (refDefM) {
        const target = parseMarkdownLinkTarget(refDefM[1]);
        if (target) emit(target, { refKind: "md_link" });
    }
    extractMarkdownBacktickSpans(mdCtx, lineNoTargets, lineNum);
}

function extractMdxImports(mdCtx, text) {
    const stmtRe = /(?:^|\n)[ \t]*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'](\.\.?\/[^"'\n]+)["']/g;
    for (const m of text.matchAll(stmtRe)) {
        const spec = m[1].trim();
        if (!spec) continue;
        const lineNum = text.slice(0, m.index + m[0].lastIndexOf(spec)).split("\n").length;
        resolveDocLink(mdCtx.state, mdCtx.sourceRel, mdCtx.sourceDir, spec, lineNum, new Set(), {
            site: mdCtx.site, isAsset: STATIC_ASSET_EXT_RE.test(spec), refKind: "mdx_import", softBroken: mdCtx.softBroken,
        });
    }
}

/** Extract all `doc_link` and `asset_link` edges from a Markdown, MDX, or `llms.txt` artifact. */
export function extractMarkdownLinks(state, sourceRel, content) {
    const lines = content.split(/\r?\n/);
    const mdCtx = {
        state,
        sourceRel,
        sourceDir: dirnameRel(sourceRel),
        site: findDocsSiteForPath(state.docsSites, sourceRel),
        softBroken: posix.basename(sourceRel).toLowerCase() === "changelog.md",
        paragraphFiles: new Set(),
    };
    const isMdx = sourceRel.toLowerCase().endsWith(".mdx");
    const startIdx = extractMarkdownFrontmatter(lines, mdCtx);

    let inFence = false;
    let fenceChar = "";
    let fenceLen = 0;
    const cleanMdxLines = isMdx ? new Array(lines.length).fill("") : null;

    for (let i = startIdx; i < lines.length; i++) {
        const line = lines[i];
        const fenceM = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
        if (fenceM) {
            if (!inFence) { inFence = true; fenceChar = fenceM[1][0]; fenceLen = fenceM[1].length; }
            else if (fenceM[1][0] === fenceChar && fenceM[1].length >= fenceLen && /^\s*$/.test(line.slice(fenceM[0].length))) inFence = false;
            continue;
        }
        if (inFence) continue;
        if (cleanMdxLines) cleanMdxLines[i] = line;
        if (!line.trim()) { mdCtx.paragraphFiles.clear(); continue; }
        extractMarkdownLineLinks(mdCtx, line, i + 1);
    }

    if (cleanMdxLines) extractMdxImports(mdCtx, cleanMdxLines.join("\n"));
}

function resolveSimpleTarget(state, sourceRel, sourceDir, rawRef, lineNum, opts = {}) {
    const trimmed = String(rawRef || "").trim();
    if (!trimmed || opts.skipPrefixes?.some((p) => trimmed.startsWith(p)) || hasExternalSchemeOrPlaceholder(trimmed)) return;
    const noHash = trimmed.split("#")[0].split("?")[0].trim();
    if (!noHash || noHash === "/") return;

    const stripped = noHash.replace(/^\/+/, "");
    const baseCands = noHash.startsWith("/")
        ? [stripped, `public/${stripped}`, `static/${stripped}`, ...(opts.trySourceDirOnRoot && sourceDir ? [normalizeRepoRelPath(sourceDir, stripped, false)] : [])]
        : [normalizeRepoRelPath(sourceDir, noHash, false), ...(sourceDir && opts.tryRepoRoot ? [normalizeRepoRelPath("", stripped, true)] : [])];

    const probeFn = opts.expandCands ?? ((base) => [base, ...(opts.probeExts ?? []).map((s) => `${base}${s}`)]);
    for (const base of baseCands) {
        if (!base || base === sourceRel) continue;
        for (const cand of probeFn(base)) {
            const hit = resolveDiskOrCodeTarget(state, cand);
            if (hit && hit.target !== sourceRel) {
                recordLink(state, sourceRel, hit.target, opts.relation ?? "doc_link", "extracted", lineNum, trimmed, opts.refKind ?? "doc_ref");
                return;
            }
        }
    }
    const primary = baseCands[0];
    if (opts.optional || !primary || primary === sourceRel || state.gitignore?.isIgnored(primary, false)) return;
    if (opts.brokenGuard && !opts.brokenGuard(trimmed, noHash)) return;
    recordLink(state, sourceRel, primary, opts.relation ?? "doc_link", "extracted", lineNum, trimmed, opts.refKind ?? "doc_ref", "missing_target");
}

function extractRegexDocRules(state, sourceRel, content, lineRule, inlineRules) {
    const sourceDir = dirnameRel(sourceRel);
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const topM = lineRule.re.exec(line);
        if (topM) {
            const { raw, opts } = lineRule.build(topM);
            resolveSimpleTarget(state, sourceRel, sourceDir, raw, i + 1, { tryRepoRoot: true, trySourceDirOnRoot: true, ...opts });
            continue;
        }
        for (const rule of inlineRules) {
            if (rule.guard && !line.includes(rule.guard)) continue;
            for (const m of line.matchAll(rule.re)) {
                const built = rule.build(m);
                if (built) resolveSimpleTarget(state, sourceRel, sourceDir, built.raw, i + 1, { trySourceDirOnRoot: true, ...built.opts });
            }
        }
    }
}

const RST_LINE_RULE = {
    re: /^\s*\.\.\s+(include|literalinclude|image|figure)::\s+(\S+)/i,
    build: (m) => ({ raw: m[2], opts: { relation: /image|figure/i.test(m[1]) ? "asset_link" : "doc_link", refKind: `rst_${m[1].toLowerCase()}` } }),
};
const RST_INLINE_RULES = [
    { guard: ":doc:", re: /:doc:`(?:[^`<]*<)?([^`<>]+)>?`/g, build: (m) => ({ raw: m[1].trim(), opts: { relation: "doc_link", refKind: "rst_doc", probeExts: [".rst", "/index.rst"], tryRepoRoot: true } }) },
];
const ADOC_LINE_RULE = { re: /^\s*include::([^\[\s]+)\[/, build: (m) => ({ raw: m[1], opts: { relation: "doc_link", refKind: "adoc_include" } }) };
const ADOC_INLINE_RULES = [
    { re: /\bxref:([^\[\s#]+)(?:#[^\[\s]*)?\[/g, build: (m) => ({ raw: m[1], opts: { relation: "doc_link", refKind: "adoc_xref", probeExts: [".adoc", ".asciidoc"], tryRepoRoot: true } }) },
    { re: /\bimage::?([^\[\s]+)\[/g, build: (m) => ({ raw: m[1], opts: { relation: "asset_link", refKind: "adoc_image", tryRepoRoot: true } }) },
    { re: /\blink:([^\[\s]+)\[/g, build: (m) => (/^https?:\/\//i.test(m[1]) ? null : { raw: m[1], opts: { relation: STATIC_ASSET_EXT_RE.test(m[1]) ? "asset_link" : "doc_link", refKind: "adoc_link", optional: true } }) },
];

export const extractRstLinks = (state, sourceRel, content) => extractRegexDocRules(state, sourceRel, content, RST_LINE_RULE, RST_INLINE_RULES);
export const extractAsciidocLinks = (state, sourceRel, content) => extractRegexDocRules(state, sourceRel, content, ADOC_LINE_RULE, ADOC_INLINE_RULES);

function stripCommentsPreserveNewlines(text, re) {
    return text.replace(re, (m) => m.replace(/[^\n]/g, " "));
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
            if (suffix.length < 2 || IGNORED_DATA_ATTR_PREFIXES.some((p) => (p.endsWith("-") ? suffix.startsWith(p) : suffix === p))) continue;
            push(state.htmlDataMounts, `data-${suffix}`, { file: sourceRel, line: lineNum, attr: `data-${suffix}` });
        }
    }
    if (state.htmlIdMounts && /\bid\s*=/i.test(line)) {
        for (const m of line.matchAll(/\bid\s*=\s*["']([A-Za-z][A-Za-z0-9_-]{3,})["']/gi)) {
            if (m[1].includes("-") || m[1].includes("_")) push(state.htmlIdMounts, m[1], { file: sourceRel, line: lineNum, id: m[1] });
        }
    }
}

function extractHtmlOpenTagSegments(line, s) {
    const segments = [];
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
                if (s.quote) { if (ch === s.quote) s.quote = ""; }
                else if (ch === '"' || ch === "'") s.quote = ch;
                else if (ch === ">") {
                    segments.push(line.slice(segStart, pos));
                    s.inTag = false;
                    if (s.pendingRawTag && line[pos - 2] !== "/") s.inRawTag = s.pendingRawTag;
                    s.pendingRawTag = null;
                    closed = true;
                    break;
                }
            }
            if (!closed && pos > segStart) segments.push(line.slice(segStart, pos));
            continue;
        }
        const lt = line.indexOf("<", pos);
        if (lt === -1) break;
        const startM = HTML_START_TAG_RE.exec(line.slice(lt));
        if (!startM) { pos = lt + 1; continue; }
        const tag = startM[1].toLowerCase();
        s.inTag = true; s.quote = ""; s.pendingRawTag = (tag === "script" || tag === "style") ? tag : null;
        pos = lt;
    }
    return segments.join(" ");
}

/** Extract `asset_link` / `doc_link` edges and DOM mount anchors from standalone `.html` / `.htm` files. */
export function extractHtmlLinks(state, sourceRel, content) {
    const lines = stripCommentsPreserveNewlines(content, /<!--[\s\S]*?-->/g).split(/\r?\n/);
    const sourceDir = dirnameRel(sourceRel);
    const tagAttrRe = /<(script|link|img|source|video|audio|a)\b[^>]*?\b(src|srcset|href|poster)\s*=\s*["']([^"']+)["']/gi;
    const scanState = { inRawTag: null, inTag: false, pendingRawTag: null, quote: "" };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const tagText = extractHtmlOpenTagSegments(line, scanState);
        if (tagText) recordHtmlMountAnchors(state, sourceRel, tagText, i + 1);
        if (!line.includes("<")) continue;
        for (const m of line.matchAll(tagAttrRe)) {
            const tag = m[1].toLowerCase();
            const attr = m[2].toLowerCase();
            const rawVal = m[3].trim();
            if (!rawVal) continue;
            const targets = attr === "srcset" ? rawVal.split(",").map((p) => p.trim().split(/\s+/)[0]).filter(Boolean) : [rawVal];
            const isAnchor = tag === "a";
            for (const target of targets) {
                const noExt = !extname(target.split(/[?#]/)[0]);
                resolveSimpleTarget(state, sourceRel, sourceDir, target, i + 1, {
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

/** Extract `asset_link` edges from standalone `.css` / `.scss` / `.sass` / `.less` files. */
export function extractCssLinks(state, sourceRel, content) {
    const ext = extname(sourceRel).toLowerCase();
    const isSass = ext === ".scss" || ext === ".sass";
    let cleaned = stripCommentsPreserveNewlines(content, /\/\*[\s\S]*?\*\//g);
    if (isSass || ext === ".less") cleaned = cleaned.replace(/(^|[ \t])\/\/[^\n]*/g, "$1");
    const lines = cleaned.split(/\r?\n/);
    const sourceDir = dirnameRel(sourceRel);

    const expandCss = (base, useSass) => {
        if (!useSass) return extname(base) ? [base] : [base, `${base}.css`, `${base}.less`];
        const dir = posix.dirname(base);
        const file = posix.basename(base);
        const pfx = dir === "." ? "" : `${dir}/`;
        if (!extname(file)) return [base, `${base}.scss`, `${base}.sass`, `${base}.css`, `${pfx}_${file}.scss`, `${pfx}_${file}.sass`, `${base}/index.scss`, `${base}/_index.scss`];
        return file.startsWith("_") ? [base] : [base, `${pfx}_${file}`];
    };
    const emitCss = (spec, lineNum, refKind, useSass) => resolveSimpleTarget(state, sourceRel, sourceDir, spec, lineNum, {
        relation: "asset_link", refKind, skipPrefixes: ["sass:", "pkg:"],
        expandCands: (base) => expandCss(base, useSass),
        brokenGuard: (s, noHash) => s.startsWith("./") || s.startsWith("../") || Boolean(extname(noHash)),
    });

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.includes("@import") || line.includes("@use") || line.includes("@forward")) {
            for (const m of line.matchAll(/@(import|use|forward)\s+(?:url\(\s*(?:(['"])([^'"]+)\2|([^)\s'"]+))\s*\)|(['"])([^'"]+)\5)/gi))
                emitCss((m[3] ?? m[4] ?? m[6] ?? "").trim(), i + 1, `css_${m[1].toLowerCase()}`, isSass);
        }
        if (line.includes("url(")) {
            for (const m of line.replace(/@import\s+url\([^)]*\)/gi, "").matchAll(/\burl\(\s*(?:(['"])([^'"]+)\1|([^)\s'"]+))\s*\)/gi)) {
                const spec = (m[2] ?? m[3] ?? "").trim();
                if (spec && !spec.startsWith("data:") && !spec.startsWith("#") && !spec.startsWith("var("))
                    emitCss(spec, i + 1, "css_url", false);
            }
        }
    }
}
