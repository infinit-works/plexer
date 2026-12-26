/** What the extractors of several languages share. */
import { headerEndBeforeAssignOrBrace, withSite } from "./core.js";
import { mintId } from "../../util/id.js";

export const MAX_AST_DEPTH = 256;

export function findChild(node, ...types) {
    if (!node?.namedChildCount) return null;
    for (let i = 0; i < node.namedChildCount; i++) {
        const c = node.namedChild(i);
        if (c && types.includes(c.type)) return c;
    }
    return null;
}
export function findLastChild(node, type) {
    for (let i = (node?.namedChildCount ?? 0) - 1; i >= 0; i--) {
        const c = node.namedChild(i);
        if (c?.type === type) return c;
    }
    return null;
}
export const childText = (node, ...types) => findChild(node, ...types)?.text ?? null;
export const lastChildText = (node, type) => findLastChild(node, type)?.text ?? null;

export const bodyStartOrEnd = (node) => node.childForFieldName("body")?.startIndex ?? node.endIndex;
export const headerEndBefore = (node, ...types) => findChild(node, ...types)?.startIndex ?? node.endIndex;
export const pushEdge = (edges, edge, site) => edges.push(withSite(edge, site));
export const emitImportEdge = (spec, node, ctx, edges) => {
    if (spec) pushEdge(edges, { source: ctx.rel, relation: "imports", specifier: spec, file: ctx.rel }, node);
};

export function walkAst(node, visit, depth = 0) {
    if (!node || depth > MAX_AST_DEPTH || visit(node) === false) return;
    const count = node.namedChildCount ?? 0;
    for (let i = 0; i < count; i++) walkAst(node.namedChild(i), visit, depth + 1);
}

/** The first node of a type in a tree, the tree itself included. */
export function findDescendant(node, type) {
    if (!node || node.type === type) return node ?? null;
    for (const child of node.namedChildren) {
        const found = findDescendant(child, type);
        if (found) return found;
    }
    return null;
}

export function descendants(node, type) {
    const found = [];
    walkAst(node, (one) => { if (one.type === type) found.push(one); });
    return found;
}

export const unquote = (text) => text.replace(/^["'`]|["'`]$/g, "").trim();

export function collectImports(root, types, onNode) {
    const out = new Map();
    const match = Array.isArray(types) ? (t) => types.includes(t) : (t) => t === types;
    walkAst(root, (node) => {
        if (!match(node.type)) return;
        onNode(node, out);
        return false;
    });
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
        id, name: opts.name, kind: opts.kind, path: ctx.rel,
        span: `L${opts.node.startPosition.row + 1}-L${(opts.endRow ?? opts.node.endPosition.row) + 1}`,
        signature: opts.signature, exported: opts.exported, origin: "ast",
        body_hash: opts.bodyHash, summary_state: "pending",
        summary: opts.summary ?? null, crux: null, ...(opts.owner ? { owner: opts.owner } : {}),
    });
    ctx.definitions.add(id, opts.node, opts.nameNode);
    pushEdge(edges, { source: opts.parentId ?? ctx.parentId, relation: "contains", targetId: id, file: ctx.rel }, opts.node);
    return id;
}

export function buildSpec({ typeKinds, importTypes, importSpec, ...rest }) {
    const types = new Set(typeKinds), imports = new Set([importTypes ?? []].flat());
    return {
        isTypeDecl: (kind) => types.has(kind),
        collectImportedSymbols: () => new Map(),
        isImport: (node) => imports.has(node.type),
        emitImportEdges: (node, ctx, edges) => emitImportEdge(importSpec(node), node, ctx, edges),
        ...rest,
    };
}
