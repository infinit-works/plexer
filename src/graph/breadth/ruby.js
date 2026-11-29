import { collectBreadthDesc, pushHeritageEdge, resolveBreadthNodeBindings } from "./shared.js";

export function rubyNodeConstName(node) {
    if (!node)
        return null;
    if (node.type === "scope_resolution")
        return node.childForFieldName?.("name")?.text?.trim() ?? node.text.trim();
    return node.text?.trim() || null;
}

export function extractRubyImports(n, specs) {
    if (n.type !== "call")
        return;
    const m = n.childForFieldName?.("method")?.text;
    if (m !== "require" && m !== "require_relative" && m !== "load" && m !== "autoload")
        return;
    const args = n.childForFieldName?.("arguments");
    const strNodes = collectBreadthDesc(args, "string_content");
    const str = (m === "autoload" ? strNodes[1] : strNodes[0])?.text?.trim();
    if (str)
        specs.push(m === "require_relative" && !str.startsWith(".") ? `./${str}` : str);
}

function recordRubyVisibilityCall(stmt, privateNames) {
    const m = stmt.childForFieldName?.("method")?.text;
    if (m !== "private" && m !== "protected")
        return;
    const args = stmt.childForFieldName?.("arguments");
    for (let j = 0; j < (args?.namedChildCount ?? 0); j++) {
        const a = args.namedChild(j);
        if (a?.type === "simple_symbol")
            privateNames.add(a.text.replace(/^:/, "").trim());
        else if (a?.type === "method") {
            const mn = a.childForFieldName?.("name")?.text;
            if (mn)
                privateNames.add(mn);
        }
    }
}

const RUBY_CONTAINER_TYPES = new Set(["class", "module", "singleton_class"]);

function scanRubyBodyVisibility(body, privateRanges, privateNames) {
    let privStart = null;
    for (let i = 0; i < body.namedChildCount; i++) {
        const stmt = body.namedChild(i);
        if (!stmt)
            continue;
        if (RUBY_CONTAINER_TYPES.has(stmt.type)) {
            walkRubyContainer(stmt, privateRanges, privateNames);
            continue;
        }
        if (stmt.type === "identifier") {
            const txt = stmt.text.trim();
            if ((txt === "private" || txt === "protected") && privStart === null)
                privStart = stmt.endIndex;
            else if (txt === "public" && privStart !== null) {
                privateRanges.push({ start: privStart, end: stmt.startIndex });
                privStart = null;
            }
        }
        else if (stmt.type === "call") {
            recordRubyVisibilityCall(stmt, privateNames);
        }
    }
    if (privStart !== null)
        privateRanges.push({ start: privStart, end: body.endIndex });
}

function walkRubyContainer(container, privateRanges, privateNames) {
    const body = container?.namedChildren?.find((c) => c.type === "body_statement") ?? null;
    if (!body) {
        for (let i = 0; i < (container?.namedChildCount ?? 0); i++) {
            const c = container.namedChild(i);
            if (RUBY_CONTAINER_TYPES.has(c?.type))
                walkRubyContainer(c, privateRanges, privateNames);
        }
        return;
    }
    scanRubyBodyVisibility(body, privateRanges, privateNames);
}

export function collectRubyVisibility(root) {
    const privateRanges = [];
    const privateNames = new Set();
    walkRubyContainer(root, privateRanges, privateNames);
    return { privateRanges, privateNames };
}

function rubyEnclosingClass(node) {
    for (let cur = node?.parent; cur; cur = cur.parent) {
        if (cur.type === "class" || cur.type === "module")
            return rubyNodeConstName(cur.childForFieldName?.("name"));
    }
    return null;
}

function inferRubyMethodReturnType(methodNode, owner) {
    const body = methodNode.childForFieldName?.("body");
    if (!body || body.namedChildCount === 0)
        return null;
    const last = body.namedChild(body.namedChildCount - 1);
    const expr = last?.type === "return" ? last.namedChild?.(0) : last;
    if (!expr)
        return null;
    if (expr.type === "self")
        return owner;
    if (expr.type === "identifier" && expr.text === "new" && owner)
        return owner;
    if (expr.type === "call") {
        const recv = expr.childForFieldName?.("receiver");
        const m = expr.childForFieldName?.("method")?.text;
        if (m === "new" && (recv?.type === "constant" || recv?.type === "scope_resolution"))
            return rubyNodeConstName(recv);
        if (!recv && m === "new" && owner)
            return owner;
    }
    return null;
}

export function createRubyExtractorContext(root) {
    const fnReturns = new Map();
    const fnBindingsCache = new WeakMap();
    const visit = (n) => {
        if (n.type === "method" || n.type === "singleton_method") {
            const name = n.childForFieldName?.("name")?.text;
            const owner = rubyEnclosingClass(n);
            const rt = inferRubyMethodReturnType(n, owner);
            if (name && rt)
                fnReturns.set(owner ? `${owner}.${name}` : name, rt);
        }
        for (let i = 0; i < (n.namedChildCount ?? 0); i++)
            visit(n.namedChild(i));
    };
    visit(root);
    return { fnReturns, fnBindingsCache };
}

function collectRubyFnBindings(fnNode) {
    const vars = new Map();
    const scan = (n) => {
        if ((n.type === "method" || n.type === "singleton_method") && n !== fnNode)
            return;
        if (n.type === "assignment") {
            const left = n.childForFieldName?.("left");
            const right = n.childForFieldName?.("right");
            if (left?.type === "identifier" && right?.type === "call") {
                const recv = right.childForFieldName?.("receiver");
                const m = right.childForFieldName?.("method")?.text;
                if (m === "new" && (recv?.type === "constant" || recv?.type === "scope_resolution")) {
                    const t = rubyNodeConstName(recv);
                    if (t)
                        vars.set(left.text, t);
                }
            }
        }
        for (let i = 0; i < (n.namedChildCount ?? 0); i++)
            scan(n.namedChild(i));
    };
    scan(fnNode);
    return vars;
}

function resolveRubyNodeBindings(node, ctx) {
    return resolveBreadthNodeBindings(node, ctx, "method", "singleton_method", (fn) => collectRubyFnBindings(fn));
}

function unwindRubyCallChain(recv, nameNode, ctx) {
    const chain = [];
    let cur = recv;
    for (let depth = 0; cur?.type === "call" && depth < 8; depth++) {
        const m = cur.childForFieldName?.("method")?.text;
        if (!m)
            return null;
        chain.unshift(m);
        cur = cur.childForFieldName?.("receiver");
    }
    if (!cur || chain.length === 0)
        return null;
    if (cur.type === "constant" || cur.type === "scope_resolution") {
        const cls = rubyNodeConstName(cur);
        return cls ? { recvType: cls, chain } : null;
    }
    if (cur.type === "self") {
        const cls = rubyEnclosingClass(nameNode);
        return cls ? { recvType: cls, chain } : null;
    }
    if (cur.type === "identifier") {
        const t = resolveRubyNodeBindings(nameNode, ctx)?.get(cur.text);
        if (t)
            return { recvType: t, chain };
    }
    return null;
}

export function createRubyCallResolver(ctx) {
    return (nameNode) => {
        const parent = nameNode.parent;
        if (parent?.type !== "call")
            return null;
        const recv = parent.childForFieldName?.("receiver");
        if (!recv) {
            const cls = rubyEnclosingClass(nameNode);
            return cls ? { viaMember: true, recvType: cls, implicitSelf: true } : null;
        }
        if (recv.type === "constant" || recv.type === "scope_resolution") {
            const qual = rubyNodeConstName(recv);
            if (!qual)
                return { viaMember: true };
            if (nameNode.text === "new")
                return { viaMember: true, recvType: qual, isCtor: true };
            return { viaMember: true, recvType: qual };
        }
        if (recv.type === "self") {
            const cls = rubyEnclosingClass(nameNode);
            return cls ? { viaMember: true, recvType: cls } : { viaMember: true };
        }
        if (recv.type === "call") {
            const recvChain = unwindRubyCallChain(recv, nameNode, ctx);
            return recvChain ? { viaMember: true, recvChain } : { viaMember: true };
        }
        if (recv.type === "identifier") {
            const t = resolveRubyNodeBindings(nameNode, ctx)?.get(recv.text);
            return t ? { viaMember: true, recvType: t } : { viaMember: true };
        }
        return { viaMember: true };
    };
}

function recordRubyCallExtras(n, rel, defs, mkDef, rawEdges) {
    const m = n.childForFieldName?.("method")?.text;
    const args = n.childForFieldName?.("arguments");
    if (m === "include" || m === "extend" || m === "prepend") {
        for (let i = 0; i < (args?.namedChildCount ?? 0); i++) {
            const ch = args.namedChild(i);
            if (ch?.type === "constant" || ch?.type === "scope_resolution")
                pushHeritageEdge(defs, rawEdges, rel, n, "implements", rubyNodeConstName(ch));
        }
    }
    else if (m === "attr_reader" || m === "attr_writer" || m === "attr_accessor") {
        const owner = rubyEnclosingClass(n);
        for (const sym of collectBreadthDesc(args, "simple_symbol")) {
            const prop = sym.text.replace(/^:/, "").trim();
            if (prop)
                mkDef(prop, "property", n, owner);
        }
    }
}

function visitRubyExtraNode(n, rel, defs, mkDef, rawEdges) {
    if (n.type === "superclass") {
        const sup = rubyNodeConstName(n.namedChildren.find((c) => c.type === "scope_resolution" || c.type === "constant"));
        pushHeritageEdge(defs, rawEdges, rel, n, "extends", sup);
    }
    else if (n.type === "call") {
        recordRubyCallExtras(n, rel, defs, mkDef, rawEdges);
    }
    for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
        const c = n.namedChild(i);
        if (c)
            visitRubyExtraNode(c, rel, defs, mkDef, rawEdges);
    }
}

export function extractRubyExtras(root, rel, defs, mkDef, rawEdges) {
    visitRubyExtraNode(root, rel, defs, mkDef, rawEdges);
}
