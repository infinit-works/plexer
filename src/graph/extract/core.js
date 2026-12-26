/** Extracts the definitions, imports and uses of a file with the table of its language. */
import { Definitions, collectTypes } from "../types/collect.js";
import { TYPE_LANGUAGES } from "../types/languages.js";
import { basename } from "node:path";
import { contentHash, mintId } from "../../util/id.js";
import { extractLeadingSummary } from "./ast.js";
import { MAX_AST_DEPTH } from "./lang-helpers.js";
import { isExported } from "./visibility.js";
import { DEPTH_EXTENSIONS as EXTENSIONS, languageOf } from "../languages.js";
import { loadWasmLanguage, parsePlain } from "../generic.js";
import { rewrite } from "../rewrites.js";
import { formatParseTimeoutWarning } from "../parse-timeout.js";

const DEPTH_GRAMMARS = new Map();
const HEADER_STOP_TYPES = new Set([
    "=", "{", "type_initializer", "computed_getter", "willset_didset_block", "property_delegate", "getter", "setter",
]);
export async function warmDepthGrammars(langs = EXTENSIONS.map((e) => e.grammar)) {
    const need = [...new Set(langs)].filter((lang) => lang && !DEPTH_GRAMMARS.has(lang));
    if (!need.length) return;
    await Promise.all(need.map(async (lang) => {
        const language = await loadWasmLanguage(lang);
        if (language) DEPTH_GRAMMARS.set(lang, language);
    }));
}

export const astLine = (node) => (node?.startPosition ? node.startPosition.row + 1 : undefined);

export function withSite(edge, nodeOrLine) {
    const line = typeof nodeOrLine === "number" ? nodeOrLine : astLine(nodeOrLine);
    if (typeof line === "number" && Number.isFinite(line) && line > 0) {
        edge.line = line;
        edge.sites = [line];
    }
    return edge;
}

export function firstParenLineEnd(source, node) {
    const paren = source.indexOf("(", node.startIndex);
    if (paren < 0 || paren >= node.endIndex) return node.endIndex;
    const nl = source.indexOf("\n", paren);
    return nl >= 0 && nl < node.endIndex ? nl : node.endIndex;
}

export function headerEndBeforeAssignOrBrace(node) {
    for (const c of node.children ?? []) {
        if (HEADER_STOP_TYPES.has(c.type)) return c.startIndex;
    }
    return node.endIndex;
}

function stripLeadingDecorators(raw) {
    let i = 0;
    const n = raw.length;
    while (i < n) {
        while (i < n && /\s/.test(raw[i])) i++;
        if (i >= n || raw[i] !== "@" || /^@interface\b/.test(raw.slice(i))) break;
        const m = /^@[A-Za-z_][\w.]*/.exec(raw.slice(i));
        if (!m) break;
        i += m[0].length;
        let ws = i;
        while (ws < n && (raw[ws] === " " || raw[ws] === "\t")) ws++;
        if (ws < n && raw[ws] === "(") {
            let depth = 1;
            let quote = null;
            for (i = ws + 1; i < n && depth > 0; i++) {
                const ch = raw[i];
                if (quote) {
                    if (ch === "\\" && i + 1 < n) { i++; continue; }
                    if (ch === quote) quote = null;
                } else if (ch === '"' || ch === "'" || ch === "`") {
                    quote = ch;
                } else if (ch === "(") depth++;
                else if (ch === ")") depth--;
            }
        }
    }
    return raw.slice(i);
}

export function clean(raw) {
    const sig = stripLeadingDecorators(raw).replace(/\s+/g, " ").trim().replace(/(=>|[{:=])\s*$/, "").trim();
    if (!sig) return null;
    return sig.length > 240 ? `${sig.slice(0, 239)}…` : sig;
}

export function emitExtractedDefNode(node, desc, ctx, out, edges, minted, spec, preWalkHook = null) {
    const idPart = desc.idName ?? desc.name;
    const id = mintId(`${ctx.rel}#${[...ctx.scope, idPart].join(".")}`, minted);
    const owner = (desc.kind === "method" || desc.kind === "field")
        ? (desc.owner ?? ctx.enclosingClass ?? undefined)
        : undefined;
    const nodeText = desc.hashNode.text;
    const isDefaultExp = Boolean(desc.isDefaultExport || spec.isDefaultExportNode?.(node));
    const exported = typeof desc.exported === "boolean" ? desc.exported : (isDefaultExp || isExported(ctx.lang, node, desc.name, ctx));

    out.push({
        id,
        name: desc.name,
        kind: desc.kind,
        path: ctx.rel,
        span: `L${desc.hashNode.startPosition.row + 1}-L${desc.hashNode.endPosition.row + 1}`,
        signature: clean(ctx.source.slice(desc.hashNode.startIndex, desc.headerEnd)),
        exported,
        origin: "ast",
        body_hash: contentHash(nodeText),
        summary_state: "pending",
        summary: extractLeadingSummary(ctx.lines, desc.hashNode.startPosition.row, spec.docstringText?.(node, nodeText) ?? "", ctx.lang),
        crux: null,
        ...(owner !== undefined ? { owner } : {}),
        ...(desc.declaration ? { declaration: true } : {}),
        ...(isDefaultExp ? { defaultExport: true } : {}),
    });
    edges.push(withSite({ source: ctx.parentId, relation: "contains", targetId: id, file: ctx.rel }, desc.hashNode));
    ctx.definitions.add(id, node, desc.nameNode ?? node.childForFieldName("name"));
    preWalkHook?.(id);

    const childCtx = {
        ...ctx,
        scope: [...ctx.scope, idPart],
        enclosingKind: desc.kind,
        parentId: id,
        enclosingClass: spec.isTypeDecl?.(desc.kind) ? desc.name : (desc.owner ?? ctx.enclosingClass),
        ...(spec.deriveChildCtx?.(node, desc, ctx) ?? {}),
    };
    for (const child of node.namedChildren) walk(child, childCtx, out, edges, minted, spec);
    spec.postWalkDefNode?.(node, desc, id, childCtx, out, edges, minted);
    return id;
}

function walk(node, ctx, out, edges, minted, spec, depth = 0) {
    if (!node || depth > MAX_AST_DEPTH) return;
    if (spec.handleCustomWalk?.(node, ctx, out, edges, minted)) return;
    const desc = spec.describe(node, ctx);
    if (desc) { emitExtractedDefNode(node, desc, ctx, out, edges, minted, spec); return; }
    if (spec.isImport?.(node)) { spec.emitImportEdges(node, ctx, edges); return; }
    if (!spec.emitSpecialStatementEdges?.(node, ctx, edges) && spec.callTypes?.has(node.type)) spec.onCallNode(node, ctx, edges);
    const count = node.namedChildCount ?? 0;
    for (let i = 0; i < count; i++) walk(node.namedChild(i), ctx, out, edges, minted, spec, depth + 1);
}

function makeFileNode(rel, source, endLine, opts) {
    return {
        id: rel,
        name: basename(rel),
        kind: "file",
        path: rel,
        span: `L1-L${endLine}`,
        signature: null,
        exported: true,
        origin: "ast",
        body_hash: opts?.bodyHash ?? contentHash(source),
        chars: source.length,
        summary_state: "pending",
        summary: null,
        crux: null,
    };
}

export function createDepthExtractor(specsByLang) {
    return function extractFile(rel, source, lang = languageOf(rel), opts = null) {
        const grammar = DEPTH_GRAMMARS.get(lang);
        const failure = {};
        const root = grammar ? parsePlain(grammar, source, { failure, rewrite: (code, isBroken) => rewrite(code, lang, isBroken) }) : null;
        const spec = root ? specsByLang[lang] : null;
        if (!root || !spec) {
            return {
                nodes: [makeFileNode(rel, source, Math.max(1, source.split("\n").length), opts)],
                rawEdges: [],
                ...(failure.timeoutMs ? { warning: formatParseTimeoutWarning(rel, failure.timeoutMs) } : {}),
                ...(failure.error ? { warning: `${rel}: ${failure.error}` } : {}),
            };
        }
        const definitions = new Definitions();
        const importedSymbols = spec.collectImportedSymbols(root, lang, source);
        const nodes = [makeFileNode(rel, source, root.endPosition.row + 1, opts)];
        const rawEdges = [];
        const ctx = {
            rel, source, lines: source.split("\n"), lang, adapters: opts?.adapters ?? null,
            definitions, scope: [], enclosingKind: null, parentId: rel, enclosingClass: null,
            importedSymbols, exportedNames: new Set(), defaultExportNames: new Set(),
            walkFn: (n, c, o, e, m) => walk(n, c, o, e, m, spec),
        };
        if (spec.collectFileExtras) Object.assign(ctx, spec.collectFileExtras(root, ctx));
        spec.emitFileExtras?.(root, ctx, rawEdges);
        const minted = new Set([rel]);
        for (const child of root.namedChildren) walk(child, ctx, nodes, rawEdges, minted, spec);
        if (ctx.exportedNames.size > 0 || ctx.defaultExportNames.size > 0) {
            for (const n of nodes) {
                if (n.kind === "file" || n.id.slice(rel.length + 1).includes(".")) continue;
                if (ctx.exportedNames.has(n.name)) n.exported = true;
                if (ctx.defaultExportNames.has(n.name)) {
                    n.exported = true;
                    n.defaultExport = true;
                }
            }
        }
        rawEdges.push({ source: rel, relation: "uses", file: rel, lang, types: collectTypes(root, TYPE_LANGUAGES[lang], definitions, importedSymbols) });
        return { nodes, rawEdges };
    };
}
