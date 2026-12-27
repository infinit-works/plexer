/** What the extractors of several languages share. */
import { mintId } from "../../util/id.js";

export const MAX_AST_DEPTH = 256;
const HEADER_STOP_TYPES = new Set([
    "=",
    "{",
    "type_initializer",
    "computed_getter",
    "willset_didset_block",
    "property_delegate",
    "getter",
    "setter",
]);

export const astLine = (node) => (node?.startPosition ? node.startPosition.row + 1 : undefined);

export function withSite(edge, nodeOrLine) {
    const line = typeof nodeOrLine === "number" ? nodeOrLine : astLine(nodeOrLine);
    if (typeof line === "number" && Number.isFinite(line) && line > 0) {
        edge.line = line;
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

export function findChild(node, ...types) {
    return node?.namedChildren.find(({ type }) => types.includes(type)) ?? null;
}
export const childText = (node, ...types) => findChild(node, ...types)?.text ?? null;
export const lastChildText = (node, type) => node?.namedChildren.findLast((one) => one.type === type)?.text ?? null;

export const bodyStartOrEnd = (node) => node.childForFieldName("body")?.startIndex ?? node.endIndex;
export const headerEndBefore = (node, ...types) => findChild(node, ...types)?.startIndex ?? node.endIndex;
export const pushEdge = (edges, edge, site) => edges.push(withSite(edge, site));
export const emitImportEdge = (spec, node, ctx, edges) => {
    if (spec) pushEdge(edges, { source: ctx.rel, relation: "imports", specifier: spec, file: ctx.rel }, node);
};

export function walkAst(node, visit, depth = 0) {
    if (!node || depth > MAX_AST_DEPTH || visit(node) === false) return;
    for (const child of node.namedChildren) walkAst(child, visit, depth + 1);
}

/** The first node of one of these types in a tree, the tree itself included. */
export function findDescendant(node, ...types) {
    if (!node || types.includes(node.type)) return node ?? null;
    for (const child of node.namedChildren) {
        const found = findDescendant(child, ...types);
        if (found) return found;
    }
    return null;
}

export function descendants(node, type) {
    const found = [];
    walkAst(node, (one) => {
        if (one.type === type) found.push(one);
    });
    return found;
}

export const unquote = (text) => text.replace(/^["'`]|["'`]$/g, "").trim();

export function collectImports(root, type, onNode) {
    const out = new Map();
    for (const node of descendants(root, type)) onNode(node, out);
    return out;
}

export function describeProp(name, node, ctx, typeKinds, requireClass = false) {
    if (!name) return null;
    const headerEnd = headerEndBeforeAssignOrBrace(node);
    if (typeKinds.has(ctx.enclosingKind ?? "file") && (!requireClass || ctx.enclosingClass))
        return { name, kind: "field", headerEnd, hashNode: node, owner: ctx.enclosingClass };
    return ctx.enclosingKind === null ? { name, kind: "variable", headerEnd, hashNode: node } : null;
}

export function pushSyntheticNode(out, edges, minted, ctx, opts) {
    const id = mintId(`${ctx.rel}#${[...ctx.scope, opts.name].join(".")}`, minted);
    out.push({
        id,
        name: opts.name,
        kind: opts.kind,
        path: ctx.rel,
        span: `L${opts.node.startPosition.row + 1}-L${(opts.endRow ?? opts.node.endPosition.row) + 1}`,
        signature: opts.signature,
        exported: opts.exported,
        body_hash: opts.bodyHash,
        summary: opts.summary ?? null,
        ...(opts.owner ? { owner: opts.owner } : {}),
    });
    ctx.definitions.add(id, opts.node, opts.nameNode);
    pushEdge(
        edges,
        { source: opts.parentId ?? ctx.parentId, relation: "contains", targetId: id, file: ctx.rel },
        opts.node,
    );
    return id;
}

export function buildSpec({ typeKinds, importTypes, importSpec, ...rest }) {
    const types = new Set(typeKinds),
        imports = new Set([importTypes ?? []].flat());
    return {
        isTypeDecl: (kind) => types.has(kind),
        collectImportedSymbols: () => new Map(),
        isImport: (node) => imports.has(node.type),
        emitImportEdges: (node, ctx, edges) => emitImportEdge(importSpec(node), node, ctx, edges),
        ...rest,
    };
}
