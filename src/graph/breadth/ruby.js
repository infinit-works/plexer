import { collectBreadthDesc, firstBreadthDesc, walkBreadth } from "./shared.js";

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

/** `attr_reader :name` defines the method `name`, and `attr_writer :name` only `name=`. */
export function extractRubyAttributes(root, mkDef) {
    walkBreadth(root, (n) => {
        const method = n.type === "call" ? n.childForFieldName("method")?.text : null;
        if (!/^attr_(?:accessor|reader|writer)$/.test(method)) return;
        for (const symbol of collectBreadthDesc(n.childForFieldName("arguments"), "simple_symbol")) mkDef(symbol.text.slice(1).trim() + (method === "attr_writer" ? "=" : ""), "property", symbol, rubyEnclosingClass(n));
    });
}
