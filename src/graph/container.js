import { contentHash } from "../util/id.js";
import { extractFile, warmDepthGrammars } from "./extract.js";
import { astLine, withSite } from "./extract/core.js";
import { loadWasmLanguage, parsePlain } from "./generic.js";
import { USE } from "./types/collect.js";
import { formatParseTimeoutWarning } from "./parse-timeout.js";
import { CONTAINER_LANGS, containerExtensions, containerLangOf } from "./languages.js";

export { CONTAINER_LANGS, containerExtensions, containerLangOf };

const loaded = new Map();
const NON_JS_SCRIPT_TYPES = new Set(["application/ld+json", "application/json", "importmap", "speculationrules", "text/html", "text/template", "text/x-template", "text/plain", "text/css", "x-shader/x-vertex", "x-shader/x-fragment"]);
const WEB_ASSET_EXT_RE = /\.(?:css|scss|sass|less|styl|pcss|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|wasm)$/i;
const CODE_SCRIPT_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;
const ASSET_LINK_RELS = new Set(["stylesheet", "icon", "shortcut", "apple-touch-icon", "manifest", "preload", "modulepreload", "prefetch", "mask-icon"]);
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

function lineNumberAt(offsets, pos) {
    let lo = 0, hi = offsets.length - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (offsets[mid] <= pos) lo = mid;
        else hi = mid - 1;
    }
    return lo + 1;
}

function buildLineOffsets(text) {
    const offsets = [0];
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) offsets.push(i + 1);
    return offsets;
}

function stripJsStringLiterals(expr) {
    let out = "";
    for (let i = 0; i < expr.length; i++) {
        const ch = expr[i];
        if (ch === "'" || ch === '"' || ch === "`") {
            const q = ch;
            out += " ";
            for (i++; i < expr.length; i++) {
                if (expr[i] === "\\") { out += expr[i] === "\n" ? "\n" : "  "; i++; continue; }
                if (expr[i] === q) { out += " "; break; }
                out += expr[i] === "\n" ? "\n" : " ";
            }
        } else {
            out += ch;
        }
    }
    return out;
}

function collectStyleCssImports(styleNode, source, rel, rawEdges) {
    for (const body of styleNode.namedChildren ?? []) {
        if (body.type !== "raw_text" || body.endIndex <= body.startIndex) continue;
        const cssText = source.slice(body.startIndex, body.endIndex).replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
        const offsets = buildLineOffsets(cssText);
        const baseRow = body.startPosition.row;
        const importSpans = [];
        if (/@(?:import|use|forward)\b/i.test(cssText)) {
            for (const m of cssText.matchAll(/@(import|use|forward)\s+(?:url\(\s*(?:(['"])([^'"]+)\2|([^)\s'"]+))\s*\)|(['"])([^'"]+)\5)/gi)) {
                const spec = (m[3] ?? m[4] ?? m[6] ?? "").trim();
                const ln = baseRow + lineNumberAt(offsets, m.index);
                if (isLocalAssetSpec(spec)) pushAsset(rawEdges, rel, spec, `css_${m[1].toLowerCase()}`, ln);
                if (m[1].toLowerCase() === "import" && /\burl\(/i.test(m[0])) importSpans.push([m.index, m.index + m[0].length]);
            }
        }
        if (cssText.includes("url(")) {
            for (const m of cssText.matchAll(/\burl\(\s*(?:(['"])([^'"]+)\1|([^)\s'"]+))\s*\)/gi)) {
                if (importSpans.some(([s, e]) => m.index >= s && m.index < e)) continue;
                const spec = (m[2] ?? m[3] ?? "").trim();
                const ln = baseRow + lineNumberAt(offsets, m.index);
                if (spec && !spec.startsWith("data:") && !spec.startsWith("var(") && isLocalAssetSpec(spec)) pushAsset(rawEdges, rel, spec, "css_url", ln);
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

/**
 * Adds what the markup uses of the scripts: `<UserCard>`, `{{ cart.total() }}` and `@click="save"`. `names` are the
 * definitions of the scripts.
 */
function collectTemplateUses(root, types, names) {
    const uses = (types.uses[""] ??= []), known = new Set(), variables = types.defs[""]?.fields ?? {};
    const add = (term) => types.terms.push(term) - 1;
    const use = (text, isCall, node) => {
        const [first, ...members] = text.split("."), isDefinition = names.has(first);
        let term = isDefinition || Object.hasOwn(types.imports, first) ? add([isDefinition ? "def" : "name", first]) : null;
        const record = (isLast, isMember) => {
            const flags = (isLast && isCall ? USE.CALL : 0) | (isMember ? USE.MEMBER : 0), key = `${astLine(node)} ${flags} ${text}`;
            if (!known.has(key)) uses.push(astLine(node), flags, term);
            known.add(key);
        };
        if (term !== null) record(members.length === 0, false);
        else if (Object.hasOwn(variables, first)) term = variables[first];
        else return;
        members.forEach((member, i) => {
            term = add(["get", term, member]);
            record(i === members.length - 1, true);
        });
    };
    const visit = (node) => {
        if (node.type === "script_element" || node.type === "style_element" || node.type === "frontmatter") return;
        if (node.type === "start_tag" || node.type === "self_closing_tag") {
            const tag = node.namedChildren.find((c) => c.type === "tag_name"), name = tag?.text.trim() ?? "";
            if (name.includes("-")) use(name.replace(/(?:^|-)(\w)/g, (_all, letter) => letter.toUpperCase()), false, tag);
            else if (/^[A-Z]|\./.test(name)) use(name.split(".")[0], false, tag);
        }
        const directive = node.type === "attribute_value" ? [node.parent?.parent, node.parent?.parent?.parent].find((n) => n?.type === "directive_attribute") : null;
        if (directive || TEMPLATE_EXPR_NODE_TYPES.has(node.type)) {
            const code = stripJsStringLiterals(node.text), isHandler = directive && /^\s*(?:@|v-on:|on:|on[A-Z]|\()/.test(directive.text) && /^\s*[\w$.]+\s*$/.test(code);
            for (const [, text, isCall] of code.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*)(?![\w$]|\s*:(?!:))\s*(\()?/g)) use(text.replaceAll("?", ""), Boolean(isCall || isHandler), node);
        }
        for (const child of node.namedChildren) visit(child);
    };
    visit(root);
}

/** The scripts of a file as one module: everything around them becomes blank, so each line keeps its number. */
function scriptsOnly(source, blocks) {
    let text = "", end = 0;
    for (const { body } of blocks) {
        text += source.slice(end, body.startIndex).replace(/[^\n]/g, " ") + source.slice(body.startIndex, body.endIndex);
        end = body.endIndex;
    }
    return text;
}

/** An import such as `./logo.svg` in a script is a link to that file. A query such as `?component` makes it code. */
function asAssetLink(edge) {
    const [path, query = ""] = (edge.specifier ?? "").split("?");
    const isAsset = edge.relation === "imports" && /^\.{0,2}\//.test(path) && WEB_ASSET_EXT_RE.test(path.split("#")[0]) && !/(?:^|&)(?:component|inline)(?:=|&|$)/i.test(query);
    return isAsset ? { ...edge, relation: "asset_link", rawRef: edge.specifier, refKind: "script_asset_import" } : edge;
}

export function extractContainer(rel, source, lang = containerLangOf(rel)) {
    const langSpec = typeof lang === "string" ? CONTAINER_LANGS.find((l) => l.name === lang) : lang;
    const nodes = [], rawEdges = [], warnings = [], failure = {};
    const language = langSpec ? loaded.get(langSpec.name) : null;
    if (langSpec && !language) warnings.push(`container grammar not warmed: ${langSpec.name}`);
    const root = language ? parsePlain(language, source, { failure }) : null;
    if (failure.timeoutMs) warnings.push(formatParseTimeoutWarning(rel, failure.timeoutMs));
    if (root) {
        const blocks = extractScriptBlocks(root, langSpec);
        if (blocks.length) {
            const script = extractFile(rel, scriptsOnly(source, blocks), blocks.some((b) => b.innerLang === "tsx") ? "tsx" : blocks[0].innerLang);
            if (script.warning) warnings.push(script.warning);
            nodes.push(...script.nodes.slice(1));
            rawEdges.push(...script.rawEdges.map(asAssetLink));
            const { types } = script.rawEdges.find((edge) => edge.types) ?? {};
            if (types) collectTemplateUses(root, types, new Set(nodes.filter((node) => node.id === `${rel}#${node.name}`).map((node) => node.name)));
        }
        collectContainerAssetLinks(root, source, rel, rawEdges);
    }
    nodes.unshift({
        id: rel, name: rel.split("/").pop() ?? rel, kind: "file", path: rel, span: `L1-L${Math.max(1, source.split("\n").length)}`,
        signature: null, exported: true, origin: "ast", body_hash: contentHash(source), chars: source.length,
        summary_state: "pending", summary: null, crux: null,
    });
    return { nodes, rawEdges, ...(warnings.length ? { warning: warnings[0] } : {}) };
}
