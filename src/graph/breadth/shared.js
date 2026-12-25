export const BREADTH_UNQUOTE = (raw) => raw.replace(/^["'`]|["'`]$/g, "").trim();
export const CONTAINER_DEF_KINDS = new Set(["class", "struct", "interface", "enum", "module", "object"]);
export const MAX_BREADTH_AST_DEPTH = 256;

export function walkBreadth(n, fn, depth = 0) {
    if (!n || depth > MAX_BREADTH_AST_DEPTH || fn(n) === false) return;
    for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
        const c = n.namedChild(i);
        if (c) walkBreadth(c, fn, depth + 1);
    }
}

export function firstBreadthDesc(n, type, depth = 0) {
    if (!n || depth > MAX_BREADTH_AST_DEPTH) return null;
    if (n.type === type) return n;
    for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
        const hit = firstBreadthDesc(n.namedChild(i), type, depth + 1);
        if (hit) return hit;
    }
    return null;
}

export function collectBreadthDesc(n, type, out = [], stopAt = null, depth = 0) {
    if (!n || depth > MAX_BREADTH_AST_DEPTH) return out;
    if (n.type === type) out.push(n);
    for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
        const c = n.namedChild(i);
        if (c && (!stopAt || !stopAt.has(c.type))) collectBreadthDesc(c, type, out, stopAt, depth + 1);
    }
    return out;
}

export function enclosingContainerDef(defs, atIndex) {
    let best = null, bestLen = Infinity;
    for (const d of defs) {
        if (CONTAINER_DEF_KINDS.has(d.kind) && d.startIndex <= atIndex && atIndex <= d.endIndex) {
            const len = d.endIndex - d.startIndex;
            if (len < bestLen) { bestLen = len; best = d; }
        }
    }
    return best;
}

export function pushHeritageEdge(defs, rawEdges, rel, node, relation, targetName) {
    const name = targetName?.trim();
    if (!name) return;
    const owner = enclosingContainerDef(defs, node.startIndex);
    rawEdges.push({ source: owner ? owner.id : rel, relation, file: rel, name, line: node.startPosition.row + 1 });
}

export function resolveBreadthNodeBindings(node, ctx, fnTypeA, fnTypeB, collectFn) {
    let fn = node?.parent;
    while (fn && fn.type !== fnTypeA && fn.type !== fnTypeB) fn = fn.parent;
    if (!fn) return null;
    // The parser wraps a syntax node in a new object on each access. Only its id stays the same.
    if (ctx.fnBindingsCache.has(fn.id)) return ctx.fnBindingsCache.get(fn.id);
    const map = collectFn(fn, ctx);
    ctx.fnBindingsCache.set(fn.id, map);
    return map;
}
