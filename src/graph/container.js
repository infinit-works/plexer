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

function scriptBlockInnerLang(blockNode, defaultInner) {
    if (blockNode.type === "frontmatter")
        return "typescript";
    const startTag = blockNode.namedChildren?.find((c) => c.type === "start_tag");
    if (!startTag)
        return defaultInner;
    for (const attr of startTag.namedChildren ?? []) {
        if (attr.type !== "attribute")
            continue;
        const nameNode = attr.namedChildren?.find((c) => c.type === "attribute_name");
        if (nameNode?.text?.toLowerCase() !== "lang")
            continue;
        const quoted = attr.namedChildren?.find((c) => c.type === "quoted_attribute_value");
        const valNode = quoted?.namedChildren?.find((c) => c.type === "attribute_value") ??
            attr.namedChildren?.find((c) => c.type === "attribute_value");
        const raw = (valNode?.text ?? quoted?.text ?? "").replace(/^['"]|['"]$/g, "").trim().toLowerCase();
        if (raw === "tsx" || raw === "jsx")
            return "tsx";
        if (raw === "ts" || raw === "typescript" || raw === "js" || raw === "javascript")
            return "typescript";
    }
    return defaultInner;
}

function blocks(root, lang) {
    const out = [];
    const n = root.namedChildCount ?? 0;
    for (let i = 0; i < n; i++) {
        const child = root.namedChild?.(i);
        if (!child)
            continue;
        const isScript = child.type === lang.block;
        const isFrontmatter = Boolean(lang.frontmatterBlock && child.type === lang.frontmatterBlock);
        if (!isScript && !isFrontmatter)
            continue;
        const targetBodyType = isFrontmatter ? lang.frontmatterBody : lang.body;
        const innerLang = scriptBlockInnerLang(child, lang.inner);
        const kids = child.namedChildCount ?? 0;
        for (let j = 0; j < kids; j++) {
            const body = child.namedChild?.(j);
            if (body && body.type === targetBodyType)
                out.push({ body, innerLang });
        }
    }
    return out;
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

function mergeContainerBlockResults(rel, script, innerLang, shift, minted, importedByName, nodes, rawEdges, residuals) {
    let inner;
    try {
        inner = extractFile(rel, script, innerLang, { includeImportedSymbols: importedByName });
    }
    catch {
        return;
    }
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
    const language = langSpec ? loaded.get(langSpec.name) : null;
    const root = language ? parseWasm(language, source) : null;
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
                );
            }
            collectTemplateMarkupEdges(root, rel, nodes, rawEdges, importedByName);
        }
        finally {
            root._tree?.delete?.();
        }
    }
    nodes.unshift(containerFileNode(rel, source, residuals.join("\n")));
    return { nodes, rawEdges };
}
