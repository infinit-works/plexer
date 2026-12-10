import { spanRange } from "../util/spans.js";
import { contentHash } from "../util/id.js";
import { extractFile, mintId, warmDepthGrammars } from "./extract.js";
import { astLine, withSite } from "./extract/core.js";
import { loadWasmLanguage, parseWasm } from "./generic.js";
import { formatParseTimeoutWarning } from "./parse-timeout.js";
import { CONTAINER_LANGS, containerExtensions, containerLangOf } from "./languages.js";

export { CONTAINER_LANGS, containerExtensions, containerLangOf };

const loaded = new Map();
const NON_JS_SCRIPT_TYPES = new Set(["application/ld+json", "application/json", "importmap", "speculationrules", "text/html", "text/template", "text/x-template", "text/plain", "text/css", "x-shader/x-vertex", "x-shader/x-fragment"]);
const WEB_ASSET_EXT_RE = /\.(?:css|scss|sass|less|styl|pcss|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|wasm)$/i;
const CODE_SCRIPT_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;
const ASSET_LINK_RELS = new Set(["stylesheet", "icon", "shortcut", "apple-touch-icon", "manifest", "preload", "modulepreload", "prefetch", "mask-icon"]);
const TEMPLATE_KEYWORDS = new Set(["true", "false", "null", "undefined", "this", "event", "arguments", "typeof", "instanceof", "return", "new", "if", "else", "for", "of", "in", "let", "const", "var", "await", "async", "slot", "component", "template"]);
const TEMPLATE_EXPR_NODE_TYPES = new Set(["raw_text_expr", "attribute_js_expr", "interpolation", "html_interpolation"]);

export async function warmContainerGrammars(langNames) {
    for (const name of new Set(langNames)) {
        if (loaded.has(name)) continue;
        const row = CONTAINER_LANGS.find((l) => l.name === name);
        if (!row) continue;
        await warmDepthGrammars(row.warmInner ?? [row.inner]);
        const language = await loadWasmLanguage(row.wasm);
        if (language) loaded.set(name, language);
    }
}

const shiftSpan = (span, lines) => { const r = spanRange(span); return r ? `L${r.start + lines}-L${r.end + lines}` : span; };
const shiftEdgeSites = (edge, shift) => !shift ? edge : {
    ...edge,
    ...(typeof edge.line === "number" && Number.isFinite(edge.line) ? { line: edge.line + shift } : {}),
    ...(Array.isArray(edge.sites) ? { sites: edge.sites.map((ln) => (typeof ln === "number" && Number.isFinite(ln) ? ln + shift : ln)) } : {}),
};

function readTagAttribute(tagNode, attrName) {
    const wanted = attrName.toLowerCase();
    for (const attr of tagNode?.namedChildren ?? []) {
        if (attr.type !== "attribute" || attr.namedChildren?.find((c) => c.type === "attribute_name")?.text?.toLowerCase() !== wanted) continue;
        const quoted = attr.namedChildren?.find((c) => c.type === "quoted_attribute_value");
        const val = quoted?.namedChildren?.find((c) => c.type === "attribute_value") ?? attr.namedChildren?.find((c) => c.type === "attribute_value");
        return { value: (val?.text ?? quoted?.text ?? "").replace(/^['"]|['"]$/g, "").trim(), node: attr };
    }
    return null;
}

function isLocalAssetSpec(raw) {
    if (typeof raw !== "string") return false;
    const t = raw.trim();
    if (!t || t.startsWith("#") || t.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(t) || /[{}$<>]/.test(t)) return false;
    const clean = t.split(/[?#]/)[0].trim();
    return clean.length > 0 && clean !== "/";
}

const pushAsset = (rawEdges, rel, spec, refKind, line, extra = null) =>
    rawEdges.push(withSite({ source: rel, relation: "asset_link", specifier: spec, rawRef: spec, refKind, file: rel, ...extra }, line));

function extractScriptBlocks(root, lang) {
    const out = [];
    const walk = (node) => {
        if (!node || node.type === "style_element") return;
        const isFront = Boolean(lang.frontmatterBlock && node.type === lang.frontmatterBlock);
        if (node.type === lang.block || isFront) {
            const st = isFront ? null : node.namedChildren?.find((c) => c.type === "start_tag");
            const typeVal = readTagAttribute(st, "type")?.value?.split(";")[0].trim().toLowerCase();
            if (typeVal && NON_JS_SCRIPT_TYPES.has(typeVal)) return;
            const langRaw = isFront ? "ts" : readTagAttribute(st, "lang")?.value?.toLowerCase();
            const innerLang = langRaw === "tsx" || langRaw === "jsx" ? "tsx" : ["ts", "typescript", "js", "javascript"].includes(langRaw) ? "typescript" : lang.inner;
            const bodyType = isFront ? lang.frontmatterBody : lang.body;
            for (const body of node.namedChildren ?? []) if (body.type === bodyType && body.endIndex > body.startIndex) out.push({ body, innerLang });
            return;
        }
        for (let i = 0; i < (node.namedChildCount ?? 0); i++) walk(node.namedChild(i));
    };
    walk(root);
    return out;
}

function collectStyleCssImports(styleNode, source, rel, rawEdges) {
    for (const body of styleNode.namedChildren ?? []) {
        if (body.type !== "raw_text" || body.endIndex <= body.startIndex) continue;
        const lines = source.slice(body.startIndex, body.endIndex).replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).split("\n");
        for (let idx = 0; idx < lines.length; idx++) {
            const line = lines[idx], ln = body.startPosition.row + idx + 1;
            if (line.includes("@import") || line.includes("@use") || line.includes("@forward")) {
                for (const m of line.matchAll(/@(import|use|forward)\s+(?:url\(\s*(?:(['"])([^'"]+)\2|([^)\s'"]+))\s*\)|(['"])([^'"]+)\5)/gi)) {
                    const spec = (m[3] ?? m[4] ?? m[6] ?? "").trim();
                    if (isLocalAssetSpec(spec)) pushAsset(rawEdges, rel, spec, `css_${m[1].toLowerCase()}`, ln);
                }
            }
            if (line.includes("url(")) {
                for (const m of line.replace(/@import\s+url\([^)]*\)/gi, "").matchAll(/\burl\(\s*(?:(['"])([^'"]+)\1|([^)\s'"]+))\s*\)/gi)) {
                    const spec = (m[2] ?? m[3] ?? "").trim();
                    if (spec && !spec.startsWith("data:") && !spec.startsWith("var(") && isLocalAssetSpec(spec)) pushAsset(rawEdges, rel, spec, "css_url", ln);
                }
            }
        }
    }
}

function emitTagAssetLinks(node, rel, rawEdges) {
    const tag = node.namedChildren?.find((c) => c.type === "tag_name")?.text?.toLowerCase();
    if (tag === "link") {
        const href = readTagAttribute(node, "href"), relVal = readTagAttribute(node, "rel")?.value;
        if (!href || !isLocalAssetSpec(href.value)) return;
        const clean = href.value.split(/[?#]/)[0];
        const follow = !relVal || relVal.toLowerCase().split(/\s+/).some((t) => ASSET_LINK_RELS.has(t)) || href.value.startsWith("./") || href.value.startsWith("../") || WEB_ASSET_EXT_RE.test(clean) || CODE_SCRIPT_EXT_RE.test(clean);
        if (follow) pushAsset(rawEdges, rel, href.value, "link_href", astLine(href.node), { preferCodeImport: CODE_SCRIPT_EXT_RE.test(clean) });
    } else if (tag === "img" || tag === "video" || tag === "source" || tag === "audio") {
        const src = readTagAttribute(node, "src"), srcset = readTagAttribute(node, "srcset"), poster = tag === "video" ? readTagAttribute(node, "poster") : null;
        if (src && isLocalAssetSpec(src.value)) pushAsset(rawEdges, rel, src.value, `${tag}_src`, astLine(src.node));
        if (srcset?.value) {
            for (const part of srcset.value.split(",")) {
                const target = part.trim().split(/\s+/)[0];
                if (target && isLocalAssetSpec(target)) pushAsset(rawEdges, rel, target, `${tag}_srcset`, astLine(srcset.node));
            }
        }
        if (poster && isLocalAssetSpec(poster.value)) pushAsset(rawEdges, rel, poster.value, "video_poster", astLine(poster.node));
    } else if (tag === "a") {
        const href = readTagAttribute(node, "href"), clean = href?.value?.split(/[?#]/)[0] ?? "";
        if (href && isLocalAssetSpec(href.value) && (href.value.startsWith("./") || href.value.startsWith("../") || WEB_ASSET_EXT_RE.test(clean) || /\.(?:html?|pdf|md|mdx)$/i.test(clean))) {
            pushAsset(rawEdges, rel, href.value, "anchor_href", astLine(href.node), { optionalAsset: true });
        }
    }
}

function collectContainerAssetLinks(node, source, rel, rawEdges) {
    if (!node || node.type === "frontmatter") return;
    if (node.type === "script_element") {
        const src = readTagAttribute(node.namedChildren?.find((c) => c.type === "start_tag"), "src");
        if (src && isLocalAssetSpec(src.value)) {
            const clean = src.value.split(/[?#]/)[0];
            pushAsset(rawEdges, rel, src.value, "script_src", astLine(src.node), { preferCodeImport: CODE_SCRIPT_EXT_RE.test(clean) || !WEB_ASSET_EXT_RE.test(clean) });
        }
        return;
    }
    if (node.type === "style_element") { collectStyleCssImports(node, source, rel, rawEdges); return; }
    if (node.type === "start_tag" || node.type === "self_closing_tag") emitTagAssetLinks(node, rel, rawEdges);
    for (let i = 0; i < (node.namedChildCount ?? 0); i++) collectContainerAssetLinks(node.namedChild(i), source, rel, rawEdges);
}

function collectTemplateMarkupEdges(root, rel, scriptSyms, rawEdges, importedByName = null) {
    const symByName = new Map(), impByName = new Map(), edgeSitesByKey = new Map();
    for (const s of scriptSyms) if (s.kind && s.name && !symByName.has(s.name)) symByName.set(s.name, s);
    for (const [loc, info] of importedByName instanceof Map ? importedByName : []) {
        if (info?.specifier && !impByName.has(loc)) impByName.set(loc, { name: info.isDefault ? loc : (info.name || loc), specifier: info.specifier, isDefault: info.isDefault, typeOnly: info.typeOnly });
    }
    for (const e of rawEdges) {
        if ((e.relation === "references" || e.relation === "calls") && e.name && e.specifier && !impByName.has(e.name)) {
            impByName.set(e.name, { name: e.name, specifier: e.specifier, isDefault: e.isDefault, typeOnly: e.typeOnly });
        }
    }
    const pushRef = (name, relation, siteNode) => {
        const imp = impByName.get(name), key = `${relation}\0${name}\0${imp?.specifier ?? ""}`, line = astLine(siteNode);
        const existing = edgeSitesByKey.get(key);
        if (existing) { if (line && !existing.sites.includes(line)) existing.sites.push(line); return; }
        const base = imp?.specifier
            ? { source: rel, relation, name: imp.name || name, specifier: imp.specifier, file: rel, ...(imp.isDefault ? { isDefault: true } : {}), ...(imp.typeOnly ? { typeOnly: true } : {}) }
            : symByName.has(name) ? { source: rel, relation, name, file: rel, sameFileOnly: true } : null;
        if (!base) return;
        const edge = withSite(base, line);
        edge.sites ??= [];
        edgeSitesByKey.set(key, edge);
        rawEdges.push(edge);
    };
    const visit = (node) => {
        if (!node || node.type === "script_element" || node.type === "style_element" || node.type === "frontmatter") return;
        if (node.type === "start_tag" || node.type === "self_closing_tag") {
            const tagNode = node.namedChildren?.find((c) => c.type === "tag_name"), raw = tagNode?.text?.trim();
            if (raw) {
                const cand = raw.includes("-") ? raw.split("-").filter(Boolean).map((p) => p[0].toUpperCase() + p.slice(1)).join("")
                    : raw.includes(".") ? raw.split(".")[0] : (/^[A-Z]/.test(raw) ? raw : null);
                if (cand) pushRef(cand, "references", tagNode ?? node);
            }
        }
        const isDir = node.type === "attribute_value" && (node.parent?.parent?.type === "directive_attribute" || node.parent?.parent?.parent?.type === "directive_attribute");
        if ((isDir || TEMPLATE_EXPR_NODE_TYPES.has(node.type)) && node.text) {
            const expr = node.text, isSingle = /^\s*[A-Za-z_$][\w$.]*\s*$/.test(expr.trim());
            for (const m of expr.matchAll(/\b([A-Za-z_$][\w$]*)(?:\s*\()?/g)) {
                if (m[1] && !TEMPLATE_KEYWORDS.has(m[1]) && (symByName.has(m[1]) || impByName.has(m[1]))) {
                    pushRef(m[1], m[0].endsWith("(") || isSingle ? "calls" : "references", node);
                }
            }
        }
        for (let i = 0; i < (node.namedChildCount ?? 0); i++) visit(node.namedChild(i));
    };
    visit(root);
}

export function extractContainer(rel, source, lang = containerLangOf(rel)) {
    const langSpec = typeof lang === "string" ? CONTAINER_LANGS.find((l) => l.name === lang) : lang;
    const nodes = [], rawEdges = [], residuals = [], warnings = [], parseMeta = {};
    const language = langSpec ? loaded.get(langSpec.name) : null;
    const root = language ? parseWasm(language, source, parseMeta) : null;
    if (parseMeta.timedOut) warnings.push(formatParseTimeoutWarning(rel, parseMeta.timeoutMs));
    if (root) {
        try {
            const minted = new Set([rel]), importedByName = new Map();
            for (const { body, innerLang } of extractScriptBlocks(root, langSpec)) {
                let inner;
                try { inner = extractFile(rel, source.slice(body.startIndex, body.endIndex), innerLang, { includeImportedSymbols: importedByName }); }
                catch { continue; }
                if (inner?.warning) warnings.push(inner.warning);
                const [scriptFile, ...symbols] = inner.nodes, shift = body.startPosition.row, renamed = new Map();
                if (scriptFile?.body_text) residuals.push(scriptFile.body_text);
                for (const node of symbols) {
                    const id = mintId(node.id, minted);
                    if (id !== node.id) renamed.set(node.id, id);
                    nodes.push({ ...node, id, span: shiftSpan(node.span, shift) });
                }
                for (const edge of inner.rawEdges) {
                    const src = renamed.get(edge.source) ?? edge.source;
                    const tgt = edge.targetId === undefined ? undefined : (renamed.get(edge.targetId) ?? edge.targetId);
                    const isAsset = edge.relation === "imports" && typeof edge.specifier === "string" && (edge.specifier.startsWith("./") || edge.specifier.startsWith("../") || edge.specifier.startsWith("/")) && WEB_ASSET_EXT_RE.test(edge.specifier.split(/[?#]/)[0]);
                    rawEdges.push(shiftEdgeSites({
                        ...edge, source: src, ...(tgt === undefined ? {} : { targetId: tgt }),
                        ...(isAsset ? { relation: "asset_link", rawRef: edge.specifier, refKind: "script_asset_import" } : {}),
                    }, shift));
                }
            }
            collectTemplateMarkupEdges(root, rel, nodes, rawEdges, importedByName);
            collectContainerAssetLinks(root, source, rel, rawEdges);
        } finally { root._tree?.delete?.(); }
    }
    nodes.unshift({
        id: rel, name: rel.split("/").pop() ?? rel, kind: "file", path: rel, span: `L1-L${Math.max(1, source.split("\n").length)}`,
        signature: null, exported: true, origin: "ast", body_hash: contentHash(source), chars: source.length,
        body_text: residuals.join("\n"), summary_state: "pending", summary: null, crux: null,
    });
    return { nodes, rawEdges, ...(warnings.length ? { warning: warnings[0] } : {}) };
}
