/** The files that a Rust file names: `use`, `mod` and `include!`. */
import { modulePath } from "../types/rust.js";
import { firstBreadthDesc, MAX_BREADTH_AST_DEPTH } from "./shared.js";

const RUST_STD_CRATES = new Set(["std", "core", "alloc", "proc_macro", "test"]);

function expandRustUseTree(node, prefix, out, aliasAs = null, depth = 0) {
    if (!node || depth > MAX_BREADTH_AST_DEPTH) return;
    const flatten = (p, acc = [], d = 0) => {
        if (!p || d > MAX_BREADTH_AST_DEPTH) return acc;
        if (p.type === "scoped_identifier") {
            flatten(p.childForFieldName?.("path"), acc, d + 1);
            const nm = p.childForFieldName?.("name")?.text;
            if (nm) acc.push(nm);
        } else if (p.text) acc.push(p.text);
        return acc;
    };
    const emit = (parts, alias = aliasAs, isWildcard = false) => {
        if (!parts.length || RUST_STD_CRATES.has(parts[0])) return;
        const item = parts[parts.length - 1];
        out.push({ spec: parts.join("/"), localName: item, exportedName: alias || item, isWildcard });
    };
    if (node.type === "scoped_use_list") {
        const nextPfx = [...prefix, ...flatten(node.childForFieldName?.("path"))];
        const list = node.childForFieldName?.("list");
        for (let i = 0; i < (list?.namedChildCount ?? 0); i++) expandRustUseTree(list.namedChild(i), nextPfx, out, null, depth + 1);
    } else if (node.type === "use_list") {
        for (let i = 0; i < (node.namedChildCount ?? 0); i++) expandRustUseTree(node.namedChild(i), prefix, out, null, depth + 1);
    } else if (node.type === "use_as_clause") {
        expandRustUseTree(node.childForFieldName?.("path"), prefix, out, node.childForFieldName?.("alias")?.text ?? null, depth + 1);
    } else if (node.type === "use_wildcard") {
        emit([...prefix, ...(node.namedChildCount ? flatten(node.namedChild(0)) : [])], null, true);
    } else if (node.type === "self" && prefix.length) {
        emit(prefix, aliasAs, false);
    } else if (node.type === "scoped_identifier" || node.type === "identifier" || node.type === "crate" || node.type === "super") {
        emit([...prefix, ...flatten(node)], aliasAs, false);
    }
}

function recordRustUseDeclaration(n, rel, line, specsSeen, rawEdges) {
    const isPub = Boolean(n.namedChildren?.some((c) => c.type === "visibility_modifier" && c.text.trim().startsWith("pub")));
    const entries = [];
    expandRustUseTree(n.childForFieldName?.("argument"), [], entries, null);
    for (const item of entries) {
        if (!specsSeen.has(item.spec)) { specsSeen.add(item.spec); rawEdges.push({ source: rel, relation: "imports", specifier: item.spec, file: rel, line }); }
        if (isPub) rawEdges.push({ source: rel, relation: "reexports", specifier: item.spec, exportedName: item.exportedName, localName: item.localName, ...(item.isWildcard ? { star: true } : {}), file: rel, line });
    }
}

function recordRustIncludeMacro(n, rel, line, rawEdges) {
    if (n.childForFieldName?.("macro")?.text?.trim() !== "include") return;
    const tt = n.namedChildren?.find((c) => c.type === "token_tree");
    const strNode = tt && (firstBreadthDesc(tt, "string_literal") ?? firstBreadthDesc(tt, "raw_string_literal"));
    const raw = strNode?.text?.trim(), rawM = raw && /^r(#*)"([\s\S]*)"\1$/.exec(raw);
    const spec = rawM ? rawM[2].trim() : (raw?.startsWith('"') && raw.endsWith('"') && raw.length >= 2 ? raw.slice(1, -1).trim() : null);
    if (spec && !spec.includes("concat!") && !spec.includes("env!"))
        rawEdges.push({ source: rel, relation: "imports", specifier: spec.startsWith(".") ? spec : `./${spec}`, isRustInclude: true, file: rel, line });
}

export function extractRustImports(root, rel, rawEdges) {
    const specsSeen = new Set();
    const visit = (n, modPrefix, depth = 0) => {
        if (depth > MAX_BREADTH_AST_DEPTH) return;
        const line = n.startPosition.row + 1;
        if (n.type === "use_declaration") recordRustUseDeclaration(n, rel, line, specsSeen, rawEdges);
        else if (n.type === "macro_invocation") recordRustIncludeMacro(n, rel, line, rawEdges);
        else if (n.type === "mod_item") {
            const modules = [...modPrefix, n.childForFieldName("name").text];
            if (n.childForFieldName("body")) { for (const child of n.namedChildren) visit(child, modules, depth + 1); return; }
            const specifier = modulePath(n) ?? modules.join("/");
            rawEdges.push({ source: rel, relation: "imports", specifier, isRustMod: true, ...(modPrefix.length ? { rustModPrefix: modPrefix } : {}), file: rel, line });
        }
        else for (const child of n.namedChildren) visit(child, modPrefix, depth + 1);
    };
    visit(root, []);
}
