export const BREADTH_UNQUOTE = (raw) => raw.replace(/^["'`]|["'`]$/g, "").trim();
export const CONTAINER_DEF_KINDS = new Set(["class", "struct", "interface", "enum", "module", "object"]);

export function walkBreadth(n, fn) {
    if (!n || fn(n) === false) return;
    for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
        const c = n.namedChild(i);
        if (c) walkBreadth(c, fn);
    }
}

export function firstBreadthDesc(n, type) {
    if (!n) return null;
    if (n.type === type) return n;
    for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
        const hit = firstBreadthDesc(n.namedChild(i), type);
        if (hit) return hit;
    }
    return null;
}

export function collectBreadthDesc(n, type, out = [], stopAt = null) {
    if (!n) return out;
    if (n.type === type) out.push(n);
    for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
        const c = n.namedChild(i);
        if (c && (!stopAt || !stopAt.has(c.type))) collectBreadthDesc(c, type, out, stopAt);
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
    if (ctx.fnBindingsCache.has(fn)) return ctx.fnBindingsCache.get(fn);
    const map = collectFn(fn, ctx);
    ctx.fnBindingsCache.set(fn, map);
    return map;
}
