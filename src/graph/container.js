/**
 * Container tier — files that are not a language but a wrapper around one.
 *
 * A Vue/Svelte/Astro SFC is HTML-shaped, and script/frontmatter blocks go to
 * the depth-tier extractor while template markup contributes exact-line symbol
 * and component edges.
 */
import { spanRange } from "../util/span.js";
import { contentHash } from "../util/id.js";
import { extractFile, mintId, warmDepthGrammars } from "./extract.js";
import { astLine, withSite } from "./extract/core.js";
import { loadWasmLanguage, parseWasm } from "./generic.js";
import { formatParseTimeoutWarning } from "./parse-timeout.js";
import { CONTAINER_LANGS, containerExtensions, containerLangOf } from "./languages.js";

export { CONTAINER_LANGS, containerExtensions, containerLangOf };

const loaded = new Map();

/** Warm the container grammars this repo needs. */
export async function warmContainerGrammars(langNames) {
    for (const name of new Set(langNames)) {
        if (loaded.has(name))
            continue;
        const row = CONTAINER_LANGS.find((l) => l.name === name);
        if (!row)
            continue;
        await warmDepthGrammars(row.warmInner ?? [row.inner]);
        const language = await loadWasmLanguage(row.wasm);
        if (language)
            loaded.set(name, language);
    }
}

function shiftSpan(span, lines) {
    const range = spanRange(span);
    if (!range)
        return span;
    return `L${range.start + lines}-L${range.end + lines}`;
}

function shiftEdgeSites(edge, shift) {
    if (!shift)
        return edge;
    const shiftedLine = typeof edge.line === "number" && Number.isFinite(edge.line) ? edge.line + shift : undefined;
    const shiftedSites = Array.isArray(edge.sites)
        ? edge.sites.map((ln) => (typeof ln === "number" && Number.isFinite(ln) ? ln + shift : ln))
        : undefined;
    return {
        ...edge,
        ...(shiftedLine !== undefined ? { line: shiftedLine } : {}),
        ...(shiftedSites ? { sites: shiftedSites } : {}),
    };
}

function containerFileNode(rel, source, residual) {
    return {
        id: rel,
        name: rel.split("/").pop() ?? rel,
        kind: "file",
        path: rel,
        span: `L1-L${Math.max(1, source.split("\n").length)}`,
        signature: null,
        exported: true,
        origin: "ast",
        body_hash: contentHash(source),
        chars: source.length,
        body_text: residual,
        summary_state: "pending",
        summary: null,
        crux: null,
    };
}

const NON_JS_SCRIPT_TYPES = new Set([
    "application/ld+json",
    "application/json",
    "importmap",
    "speculationrules",
    "text/html",
    "text/template",
    "text/x-template",
    "text/plain",
    "text/css",
    "x-shader/x-vertex",
    "x-shader/x-fragment",
]);

const WEB_ASSET_EXT_RE = /\.(?:css|scss|sass|less|styl|pcss|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|wasm)$/i;
const CODE_SCRIPT_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;
const ASSET_LINK_RELS = new Set([
    "stylesheet",
    "icon",
    "shortcut",
    "apple-touch-icon",
    "manifest",
    "preload",
    "modulepreload",
    "prefetch",
    "mask-icon",
]);

function readTagAttribute(tagNode, attrName) {
    if (!tagNode)
        return null;
    const wanted = attrName.toLowerCase();
    for (const attr of tagNode.namedChildren ?? []) {
        if (attr.type !== "attribute")
            continue;
        const nameNode = attr.namedChildren?.find((c) => c.type === "attribute_name");
        if (nameNode?.text?.toLowerCase() !== wanted)
            continue;
        const quoted = attr.namedChildren?.find((c) => c.type === "quoted_attribute_value");
        const valNode = quoted?.namedChildren?.find((c) => c.type === "attribute_value") ??
            attr.namedChildren?.find((c) => c.type === "attribute_value");
        const value = (valNode?.text ?? quoted?.text ?? "").replace(/^['"]|['"]$/g, "").trim();
        return { value, node: attr };
    }
    return null;
}

function isLocalAssetSpecifier(raw) {
    if (typeof raw !== "string")
        return false;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//"))
        return false;
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed))
        return false;
    if (/[{}$<>]/.test(trimmed))
        return false;
    const clean = trimmed.split(/[?#]/)[0].trim();
    return clean.length > 0 && clean !== "/";
}

function isExecutableScriptTag(blockNode) {
    if (blockNode.type === "frontmatter")
        return true;
    const startTag = blockNode.namedChildren?.find((c) => c.type === "start_tag");
    const typeAttr = readTagAttribute(startTag, "type");
    if (!typeAttr || !typeAttr.value)
        return true;
    const lower = typeAttr.value.split(";")[0].trim().toLowerCase();
    return !NON_JS_SCRIPT_TYPES.has(lower);
}

function scriptBlockInnerLang(blockNode, defaultInner) {
    if (blockNode.type === "frontmatter")
        return "typescript";
    const startTag = blockNode.namedChildren?.find((c) => c.type === "start_tag");
    const langAttr = readTagAttribute(startTag, "lang");
    if (!langAttr)
        return defaultInner;
    const raw = langAttr.value.toLowerCase();
    if (raw === "tsx" || raw === "jsx")
        return "tsx";
    if (raw === "ts" || raw === "typescript" || raw === "js" || raw === "javascript")
        return "typescript";
    return defaultInner;
}

function blocks(root, lang) {
    const out = [];
    const walk = (node) => {
        if (!node)
            return;
        const isScript = node.type === lang.block;
        const isFrontmatter = Boolean(lang.frontmatterBlock && node.type === lang.frontmatterBlock);
        if (isScript || isFrontmatter) {
            if (!isExecutableScriptTag(node))
                return;
            const targetBodyType = isFrontmatter ? lang.frontmatterBody : lang.body;
            const innerLang = scriptBlockInnerLang(node, lang.inner);
            const kids = node.namedChildCount ?? 0;
            for (let j = 0; j < kids; j++) {
                const body = node.namedChild?.(j);
                if (body && body.type === targetBodyType && body.endIndex > body.startIndex)
                    out.push({ body, innerLang });
            }
            return;
        }
        if (node.type === "style_element")
            return;
        const n = node.namedChildCount ?? 0;
        for (let i = 0; i < n; i++)
            walk(node.namedChild?.(i));
    };
    walk(root);
    return out;
}

function stripCssCommentsPreserveNewlines(cssText) {
    return cssText.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

function collectCssAtRuleLinksOnLine(line, lineNum, rel, rawEdges) {
    if (!line.includes("@import") && !line.includes("@use") && !line.includes("@forward"))
        return;
    for (const m of line.matchAll(/@(import|use|forward)\s+(?:url\(\s*(?:(['"])([^'"]+)\2|([^)\s'"]+))\s*\)|(['"])([^'"]+)\5)/gi)) {
        const spec = (m[3] ?? m[4] ?? m[6] ?? "").trim();
        if (!isLocalAssetSpecifier(spec))
            continue;
        rawEdges.push(withSite({
            source: rel,
            relation: "asset_link",
            specifier: spec,
            rawRef: spec,
            refKind: `css_${m[1].toLowerCase()}`,
            file: rel,
        }, lineNum));
    }
}

function collectCssUrlLinksOnLine(line, lineNum, rel, rawEdges) {
    if (!line.includes("url("))
        return;
    const withoutAtImport = line.replace(/@import\s+url\([^)]*\)/gi, "");
    for (const m of withoutAtImport.matchAll(/\burl\(\s*(?:(['"])([^'"]+)\1|([^)\s'"]+))\s*\)/gi)) {
        const spec = (m[2] ?? m[3] ?? "").trim();
        if (!spec || spec.startsWith("data:") || spec.startsWith("var(") || !isLocalAssetSpecifier(spec))
            continue;
        rawEdges.push(withSite({
            source: rel,
            relation: "asset_link",
            specifier: spec,
            rawRef: spec,
            refKind: "css_url",
            file: rel,
        }, lineNum));
    }
}

function collectStyleCssImports(styleNode, source, rel, rawEdges) {
    const kids = styleNode.namedChildCount ?? 0;
    for (let j = 0; j < kids; j++) {
        const body = styleNode.namedChild?.(j);
        if (!body || body.type !== "raw_text" || body.endIndex <= body.startIndex)
            continue;
        const lines = stripCssCommentsPreserveNewlines(source.slice(body.startIndex, body.endIndex)).split("\n");
        const baseRow = body.startPosition.row;
        for (let idx = 0; idx < lines.length; idx++) {
            collectCssAtRuleLinksOnLine(lines[idx], baseRow + idx + 1, rel, rawEdges);
            collectCssUrlLinksOnLine(lines[idx], baseRow + idx + 1, rel, rawEdges);
        }
    }
}

function shouldFollowLinkTag(tagNode, hrefValue) {
    const relAttr = readTagAttribute(tagNode, "rel");
    if (!relAttr || !relAttr.value)
        return true;
    const relTokens = relAttr.value.toLowerCase().split(/\s+/).filter(Boolean);
    if (relTokens.some((t) => ASSET_LINK_RELS.has(t)))
        return true;
    const clean = hrefValue.split(/[?#]/)[0];
    return hrefValue.startsWith("./") || hrefValue.startsWith("../") || WEB_ASSET_EXT_RE.test(clean) || CODE_SCRIPT_EXT_RE.test(clean);
}

function pushSrcsetAssetEdges(rel, srcsetAttr, refKind, rawEdges) {
    const parts = srcsetAttr.value.split(",");
    for (const part of parts) {
        const target = part.trim().split(/\s+/)[0];
        if (!target || !isLocalAssetSpecifier(target))
            continue;
        rawEdges.push(withSite({
            source: rel,
            relation: "asset_link",
            specifier: target,
            rawRef: target,
            refKind,
            file: rel,
        }, astLine(srcsetAttr.node)));
    }
}

function emitScriptElementAssetLink(node, rel, rawEdges) {
    const startTag = node.namedChildren?.find((c) => c.type === "start_tag");
    const srcAttr = readTagAttribute(startTag, "src");
    if (!srcAttr || !isLocalAssetSpecifier(srcAttr.value))
        return;
    const clean = srcAttr.value.split(/[?#]/)[0];
    rawEdges.push(withSite({
        source: rel,
        relation: "asset_link",
        specifier: srcAttr.value,
        rawRef: srcAttr.value,
        refKind: "script_src",
        preferCodeImport: CODE_SCRIPT_EXT_RE.test(clean) || !WEB_ASSET_EXT_RE.test(clean),
        file: rel,
    }, astLine(srcAttr.node)));
}

function emitMediaTagAssetLinks(node, tagName, rel, rawEdges) {
    const srcAttr = readTagAttribute(node, "src");
    if (srcAttr && isLocalAssetSpecifier(srcAttr.value)) {
        rawEdges.push(withSite({
            source: rel,
            relation: "asset_link",
            specifier: srcAttr.value,
            rawRef: srcAttr.value,
            refKind: `${tagName}_src`,
            file: rel,
        }, astLine(srcAttr.node)));
    }
    const srcsetAttr = readTagAttribute(node, "srcset");
    if (srcsetAttr?.value)
        pushSrcsetAssetEdges(rel, srcsetAttr, `${tagName}_srcset`, rawEdges);
    if (tagName !== "video")
        return;
    const posterAttr = readTagAttribute(node, "poster");
    if (posterAttr && isLocalAssetSpecifier(posterAttr.value)) {
        rawEdges.push(withSite({
            source: rel,
            relation: "asset_link",
            specifier: posterAttr.value,
            rawRef: posterAttr.value,
            refKind: "video_poster",
            file: rel,
        }, astLine(posterAttr.node)));
    }
}

function emitContainerTagAssetLinks(node, rel, rawEdges) {
    const tagName = node.namedChildren?.find((c) => c.type === "tag_name")?.text?.toLowerCase();
    if (tagName === "link") {
        const hrefAttr = readTagAttribute(node, "href");
        if (!hrefAttr || !isLocalAssetSpecifier(hrefAttr.value) || !shouldFollowLinkTag(node, hrefAttr.value))
            return;
        const clean = hrefAttr.value.split(/[?#]/)[0];
        rawEdges.push(withSite({
            source: rel,
            relation: "asset_link",
            specifier: hrefAttr.value,
            rawRef: hrefAttr.value,
            refKind: "link_href",
            preferCodeImport: CODE_SCRIPT_EXT_RE.test(clean),
            file: rel,
        }, astLine(hrefAttr.node)));
        return;
    }
    if (tagName === "img" || tagName === "video" || tagName === "source" || tagName === "audio") {
        emitMediaTagAssetLinks(node, tagName, rel, rawEdges);
        return;
    }
    if (tagName !== "a")
        return;
    const hrefAttr = readTagAttribute(node, "href");
    if (!hrefAttr || !isLocalAssetSpecifier(hrefAttr.value))
        return;
    const clean = hrefAttr.value.split(/[?#]/)[0];
    if (hrefAttr.value.startsWith("./") || hrefAttr.value.startsWith("../") || WEB_ASSET_EXT_RE.test(clean) || /\.(?:html?|pdf|md|mdx)$/i.test(clean)) {
        rawEdges.push(withSite({
            source: rel,
            relation: "asset_link",
            specifier: hrefAttr.value,
            rawRef: hrefAttr.value,
            refKind: "anchor_href",
            optionalAsset: true,
            file: rel,
        }, astLine(hrefAttr.node)));
    }
}

function walkContainerAssetLinks(node, source, rel, rawEdges) {
    if (!node || node.type === "frontmatter")
        return;
    if (node.type === "script_element") {
        emitScriptElementAssetLink(node, rel, rawEdges);
        return;
    }
    if (node.type === "style_element") {
        collectStyleCssImports(node, source, rel, rawEdges);
        return;
    }
    if (node.type === "start_tag" || node.type === "self_closing_tag")
        emitContainerTagAssetLinks(node, rel, rawEdges);
    const n = node.namedChildCount ?? 0;
    for (let i = 0; i < n; i++)
        walkContainerAssetLinks(node.namedChild?.(i), source, rel, rawEdges);
}

function collectContainerAssetLinks(root, source, rel, rawEdges) {
    walkContainerAssetLinks(root, source, rel, rawEdges);
}

function kebabToPascal(tag) {
    return tag
        .split("-")
        .filter(Boolean)
        .map((part) => part[0].toUpperCase() + part.slice(1))
        .join("");
}

const TEMPLATE_KEYWORDS = new Set([
    "true", "false", "null", "undefined", "this", "event", "arguments", "typeof", "instanceof", "return", "new",
    "if", "else", "for", "of", "in", "let", "const", "var", "await", "async", "slot", "component", "template",
]);

function buildContainerRefMaps(scriptSyms, rawEdges) {
    const symByName = new Map();
    const impByName = new Map();
    for (const s of scriptSyms) {
        if (s.kind && s.name && !symByName.has(s.name))
            symByName.set(s.name, s);
    }
    for (const [localName, info] of rawEdges.importedByName instanceof Map ? rawEdges.importedByName : []) {
        if (info?.specifier && !impByName.has(localName)) {
            impByName.set(localName, {
                name: info.isDefault ? localName : (info.name || localName),
                specifier: info.specifier,
                isDefault: info.isDefault,
                typeOnly: info.typeOnly,
            });
        }
    }
    for (const e of rawEdges.rawEdges) {
        if ((e.relation === "references" || e.relation === "calls") && e.name && e.specifier && !impByName.has(e.name)) {
            impByName.set(e.name, { name: e.name, specifier: e.specifier, isDefault: e.isDefault, typeOnly: e.typeOnly });
        }
    }
    return { symByName, impByName };
}

function pushContainerTemplateRef(name, relation, siteNode, state) {
    const { rel, symByName, impByName, edgeSitesByKey, rawEdges } = state;
    const imp = impByName.get(name);
    const key = `${relation}\0${name}\0${imp?.specifier ?? ""}`;
    const line = astLine(siteNode);
    const existing = edgeSitesByKey.get(key);
    if (existing) {
        if (line && !existing.sites.includes(line))
            existing.sites.push(line);
        return;
    }
    if (imp?.specifier) {
        const edge = withSite({
            source: rel,
            relation,
            name: imp.name || name,
            specifier: imp.specifier,
            file: rel,
            ...(imp.isDefault ? { isDefault: true } : {}),
            ...(imp.typeOnly ? { typeOnly: true } : {}),
        }, line);
        if (!edge.sites) edge.sites = [];
        edgeSitesByKey.set(key, edge);
        rawEdges.push(edge);
        return;
    }
    if (symByName.get(name)) {
        const edge = withSite({ source: rel, relation, name, file: rel, sameFileOnly: true }, line);
        if (!edge.sites) edge.sites = [];
        edgeSitesByKey.set(key, edge);
        rawEdges.push(edge);
    }
}

function inspectTemplateExprText(exprText, siteNode, state) {
    if (!exprText)
        return;
    for (const m of exprText.matchAll(/\b([A-Za-z_$][\w$]*)(?:\s*\()?/g)) {
        const ident = m[1];
        if (!ident || TEMPLATE_KEYWORDS.has(ident))
            continue;
        const isCall = m[0].endsWith("(") || /^\s*[A-Za-z_$][\w$.]*\s*$/.test(exprText.trim());
        if (state.symByName.has(ident) || state.impByName.has(ident))
            pushContainerTemplateRef(ident, isCall ? "calls" : "references", siteNode, state);
    }
}

const TEMPLATE_EXPR_NODE_TYPES = new Set([
    "raw_text_expr",
    "attribute_js_expr",
    "interpolation",
    "html_interpolation",
]);

function visitContainerTemplateNode(node, insideScriptOrStyle, state) {
    if (!node || node.type === "script_element" || node.type === "style_element" || node.type === "frontmatter")
        return;
    if ((node.type === "start_tag" || node.type === "self_closing_tag") && !insideScriptOrStyle) {
        const tagNode = node.namedChildren?.find((c) => c.type === "tag_name");
        const rawTag = tagNode?.text?.trim();
        if (rawTag) {
            const candidate = rawTag.includes("-")
                ? kebabToPascal(rawTag)
                : rawTag.includes(".") ? rawTag.split(".")[0] : (/^[A-Z]/.test(rawTag) ? rawTag : null);
            if (candidate)
                pushContainerTemplateRef(candidate, "references", tagNode ?? node, state);
        }
    }
    const isDirectiveAttr = node.type === "attribute_value" &&
        (node.parent?.parent?.type === "directive_attribute" || node.parent?.parent?.parent?.type === "directive_attribute");
    if (isDirectiveAttr || TEMPLATE_EXPR_NODE_TYPES.has(node.type))
        inspectTemplateExprText(node.text, node, state);
    for (let i = 0; i < (node.namedChildCount ?? 0); i++)
        visitContainerTemplateNode(node.namedChild(i), insideScriptOrStyle, state);
}

function collectTemplateMarkupEdges(root, rel, scriptSyms, rawEdges, importedByName = null) {
    const { symByName, impByName } = buildContainerRefMaps(scriptSyms, { rawEdges, importedByName });
    visitContainerTemplateNode(root, false, { rel, symByName, impByName, edgeSitesByKey: new Map(), rawEdges });
}

function mergeContainerBlockResults(rel, script, innerLang, shift, minted, importedByName, nodes, rawEdges, residuals, warnings) {
    let inner;
    try {
        inner = extractFile(rel, script, innerLang, { includeImportedSymbols: importedByName });
    }
    catch {
        return;
    }
    if (inner?.warning && warnings)
        warnings.push(inner.warning);
    const [scriptFile, ...symbols] = inner.nodes;
    if (scriptFile?.body_text)
        residuals.push(scriptFile.body_text);
    const renamed = new Map();
    for (const node of symbols) {
        const id = mintId(node.id, minted);
        if (id !== node.id)
            renamed.set(node.id, id);
        nodes.push({ ...node, id, span: shiftSpan(node.span, shift) });
    }
    for (const edge of inner.rawEdges) {
        const source_ = renamed.get(edge.source) ?? edge.source;
        const targetId = edge.targetId === undefined ? undefined : (renamed.get(edge.targetId) ?? edge.targetId);
        if (
            edge.relation === "imports" &&
            typeof edge.specifier === "string" &&
            (edge.specifier.startsWith("./") || edge.specifier.startsWith("../") || edge.specifier.startsWith("/")) &&
            WEB_ASSET_EXT_RE.test(edge.specifier.split(/[?#]/)[0])
        ) {
            rawEdges.push(shiftEdgeSites({
                ...edge,
                source: source_,
                relation: "asset_link",
                rawRef: edge.specifier,
                refKind: "script_asset_import",
                ...(targetId === undefined ? {} : { targetId }),
            }, shift));
            continue;
        }
        rawEdges.push(shiftEdgeSites({
            ...edge,
            source: source_,
            ...(targetId === undefined ? {} : { targetId }),
        }, shift));
    }
}

/**
 * Extract one container file. Synchronous; needs the grammar pre-warmed.
 */
export function extractContainer(rel, source, lang = containerLangOf(rel)) {
    const langSpec = typeof lang === "string" ? CONTAINER_LANGS.find((l) => l.name === lang) : lang;
    const nodes = [];
    const rawEdges = [];
    const residuals = [];
    const warnings = [];
    const language = langSpec ? loaded.get(langSpec.name) : null;
    const parseMeta = {};
    const root = language ? parseWasm(language, source, parseMeta) : null;
    if (parseMeta.timedOut)
        warnings.push(formatParseTimeoutWarning(rel, parseMeta.timeoutMs));
    if (root) {
        try {
            const minted = new Set([rel]);
            const importedByName = new Map();
            for (const { body, innerLang } of blocks(root, langSpec)) {
                mergeContainerBlockResults(
                    rel,
                    source.slice(body.startIndex, body.endIndex),
                    innerLang,
                    body.startPosition.row,
                    minted,
                    importedByName,
                    nodes,
                    rawEdges,
                    residuals,
                    warnings,
                );
            }
            collectTemplateMarkupEdges(root, rel, nodes, rawEdges, importedByName);
            collectContainerAssetLinks(root, source, rel, rawEdges);
        }
        finally {
            root._tree?.delete?.();
        }
    }
    nodes.unshift(containerFileNode(rel, source, residuals.join("\n")));
    return { nodes, rawEdges, ...(warnings.length > 0 ? { warning: warnings[0] } : {}) };
}
