import { collectBreadthDesc, firstBreadthDesc, pushHeritageEdge, resolveBreadthNodeBindings, walkBreadth } from "./shared.js";

const RUBY_CONTAINERS = new Set(["class", "module", "singleton_class"]);

export const rubyNodeConstName = (node) =>
    !node ? null : (node.type === "scope_resolution" ? (node.childForFieldName?.("name")?.text?.trim() ?? node.text.trim()) : (node.text?.trim() || null));

function rubyEnclosingClass(node) {
    for (let cur = node?.parent; cur; cur = cur.parent) {
        if (cur.type === "class" || cur.type === "module") return rubyNodeConstName(cur.childForFieldName?.("name"));
    }
    return null;
}

export function extractRubyImports(n, specs) {
    if (n.type !== "call") return;
    const m = n.childForFieldName?.("method")?.text;
    if (m !== "require" && m !== "require_relative" && m !== "load" && m !== "autoload") return;
    const args = n.childForFieldName?.("arguments");
    if (!args) return;
    const strNode = m === "autoload"
        ? (args.namedChild(1)?.type === "string" ? args.namedChild(1) : null)
        : (() => {
            for (let i = 0; i < args.namedChildCount; i++) {
                const ch = args.namedChild(i);
                if (ch?.type === "string") return ch;
                if (ch) break;
            }
            return null;
        })();
    const str = strNode ? (firstBreadthDesc(strNode, "string_content")?.text?.trim() ?? null) : null;
    if (str) specs.push(m === "require_relative" && !str.startsWith(".") ? `./${str}` : str);
}

export function collectRubyVisibility(root) {
    const privateRanges = [], privateNamesByBody = [];
    const walkContainer = (container) => {
        const body = container?.namedChildren?.find((c) => c.type === "body_statement") ?? null;
        if (!body) {
            for (let i = 0; i < (container?.namedChildCount ?? 0); i++) if (RUBY_CONTAINERS.has(container.namedChild(i)?.type)) walkContainer(container.namedChild(i));
            return;
        }
        let privStart = null;
        const bodyPrivateNames = new Set();
        const bodyDirectRanges = [];
        for (let i = 0; i < body.namedChildCount; i++) {
            const stmt = body.namedChild(i);
            if (!stmt) continue;
            if (RUBY_CONTAINERS.has(stmt.type)) {
                if (privStart !== null) { bodyDirectRanges.push({ start: privStart, end: stmt.startIndex }); privStart = stmt.endIndex; }
                walkContainer(stmt);
                continue;
            }
            if (stmt.type === "identifier") {
                const txt = stmt.text.trim();
                if ((txt === "private" || txt === "protected") && privStart === null) privStart = stmt.endIndex;
                else if (txt === "public" && privStart !== null) { bodyDirectRanges.push({ start: privStart, end: stmt.startIndex }); privStart = null; }
            } else if (stmt.type === "call") {
                const m = stmt.childForFieldName?.("method")?.text;
                if (m !== "private" && m !== "protected") continue;
                const args = stmt.childForFieldName?.("arguments");
                for (let j = 0; j < (args?.namedChildCount ?? 0); j++) {
                    const a = args.namedChild(j);
                    if (a?.type === "simple_symbol") bodyPrivateNames.add(a.text.replace(/^:/, "").trim());
                    else if (a?.type === "method" && a.childForFieldName?.("name")?.text) bodyPrivateNames.add(a.childForFieldName("name").text);
                }
            }
        }
        if (privStart !== null) bodyDirectRanges.push({ start: privStart, end: body.endIndex });
        for (const r of bodyDirectRanges) if (r.end > r.start) privateRanges.push(r);
        if (bodyPrivateNames.size) privateNamesByBody.push({ start: body.startIndex, end: body.endIndex, names: bodyPrivateNames });
    };
    walkContainer(root);
    return { privateRanges, privateNamesByBody };
}

export function createRubyExtractorContext(root) {
    const fnReturns = new Map(), fnBindingsCache = new WeakMap();
    walkBreadth(root, (n) => {
        if (n.type !== "method" && n.type !== "singleton_method") return;
        const name = n.childForFieldName?.("name")?.text, owner = rubyEnclosingClass(n);
        const body = n.childForFieldName?.("body"), last = body?.namedChildCount ? body.namedChild(body.namedChildCount - 1) : null;
        const expr = last?.type === "return" ? last.namedChild?.(0) : last;
        if (!name || !expr) return;
        let rt = null;
        if (expr.type === "self" || (expr.type === "identifier" && expr.text === "new" && owner)) rt = owner;
        else if (expr.type === "call" && expr.childForFieldName?.("method")?.text === "new") {
            const recv = expr.childForFieldName?.("receiver");
            rt = recv?.type === "constant" || recv?.type === "scope_resolution" ? rubyNodeConstName(recv) : (!recv ? owner : null);
        }
        if (rt) fnReturns.set(owner ? `${owner}.${name}` : name, rt);
    });
    return { fnReturns, fnBindingsCache };
}

function collectRubyFnBindings(fnNode) {
    const vars = new Map();
    walkBreadth(fnNode, (n) => {
        if ((n.type === "method" || n.type === "singleton_method") && n !== fnNode) return false;
        if (n.type !== "assignment") return;
        const left = n.childForFieldName?.("left"), right = n.childForFieldName?.("right");
        if (left?.type === "identifier" && right?.type === "call" && right.childForFieldName?.("method")?.text === "new") {
            const recv = right.childForFieldName?.("receiver");
            if (recv?.type === "constant" || recv?.type === "scope_resolution") {
                const t = rubyNodeConstName(recv);
                if (t) vars.set(left.text, t);
            }
        }
    });
    return vars;
}

const getBindings = (node, ctx) => resolveBreadthNodeBindings(node, ctx, "method", "singleton_method", collectRubyFnBindings);

export function createRubyCallResolver(ctx) {
    return (nameNode) => {
        const parent = nameNode.parent;
        if (parent?.type !== "call") return null;
        const recv = parent.childForFieldName?.("receiver");
        if (!recv) { const cls = rubyEnclosingClass(nameNode); return cls ? { viaMember: true, recvType: cls, implicitSelf: true } : null; }
        if (recv.type === "constant" || recv.type === "scope_resolution") {
            const qual = rubyNodeConstName(recv);
            return qual ? { viaMember: true, recvType: qual, ...(nameNode.text === "new" ? { isCtor: true } : {}) } : { viaMember: true };
        }
        if (recv.type === "self") { const cls = rubyEnclosingClass(nameNode); return cls ? { viaMember: true, recvType: cls } : { viaMember: true }; }
        if (recv.type === "identifier") { const t = getBindings(nameNode, ctx)?.get(recv.text); return t ? { viaMember: true, recvType: t } : { viaMember: true }; }
        if (recv.type === "call") {
            const chain = [];
            let cur = recv;
            for (let d = 0; cur?.type === "call" && d < 8; d++) {
                const m = cur.childForFieldName?.("method")?.text;
                if (!m) return { viaMember: true };
                chain.unshift(m);
                cur = cur.childForFieldName?.("receiver");
            }
            const base = cur?.type === "constant" || cur?.type === "scope_resolution" ? rubyNodeConstName(cur)
                : cur?.type === "self" ? rubyEnclosingClass(nameNode)
                    : cur?.type === "identifier" ? getBindings(nameNode, ctx)?.get(cur.text) : null;
            return base && chain.length ? { viaMember: true, recvChain: { recvType: base, chain } } : { viaMember: true };
        }
        return { viaMember: true };
    };
}

export function extractRubyExtras(root, rel, defs, mkDef, rawEdges) {
    walkBreadth(root, (n) => {
        if (n.type === "superclass") {
            pushHeritageEdge(defs, rawEdges, rel, n, "extends", rubyNodeConstName(n.namedChildren.find((c) => c.type === "scope_resolution" || c.type === "constant")));
            return;
        }
        if (n.type !== "call") return;
        const m = n.childForFieldName?.("method")?.text, args = n.childForFieldName?.("arguments");
        if (m === "include" || m === "extend" || m === "prepend") {
            for (let i = 0; i < (args?.namedChildCount ?? 0); i++) {
                const ch = args.namedChild(i);
                if (ch?.type === "constant" || ch?.type === "scope_resolution") pushHeritageEdge(defs, rawEdges, rel, n, "implements", rubyNodeConstName(ch));
            }
        } else if (m === "attr_reader" || m === "attr_writer" || m === "attr_accessor") {
            const owner = rubyEnclosingClass(n);
            for (const sym of collectBreadthDesc(args, "simple_symbol")) {
                const prop = sym.text.replace(/^:/, "").trim();
                if (prop) mkDef(prop, "property", sym, owner);
            }
        }
    });
}
