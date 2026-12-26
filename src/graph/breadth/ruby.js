import { collectBreadthDesc, firstBreadthDesc, walkBreadth } from "./shared.js";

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

/** `attr_reader :name` defines the method `name`, and `attr_writer :name` only `name=`. */
export function extractRubyAttributes(root, mkDef) {
    walkBreadth(root, (n) => {
        const method = n.type === "call" ? n.childForFieldName("method")?.text : null;
        if (!/^attr_(?:accessor|reader|writer)$/.test(method)) return;
        for (const symbol of collectBreadthDesc(n.childForFieldName("arguments"), "simple_symbol")) mkDef(symbol.text.slice(1).trim() + (method === "attr_writer" ? "=" : ""), "property", symbol, rubyEnclosingClass(n));
    });
}
