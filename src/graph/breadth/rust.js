/** The files that a Rust file names: `use`, `mod` and `include!`. */
import { descendants, findDescendant, MAX_AST_DEPTH } from "../extract/lang-helpers.js";
import { modulePath } from "../types/rust.js";
import { field, named } from "../types/nodes.js";

const STANDARD_CRATES = new Set(["std", "core", "alloc", "proc_macro", "test"]);

const stepsOf = (path) => (path ? path.text.split("::").map((step) => step.trim()).filter(Boolean) : []);

/** The paths in `a::{self, b as c, d::*}`: the steps, the name that it gets, and whether it stands for all names. */
function pathsIn(node, prefix = [], as = null) {
    switch (node?.type) {
        case "scoped_use_list": return named(field(node, "list")).flatMap((one) => pathsIn(one, [...prefix, ...stepsOf(field(node, "path"))]));
        case "use_list": return node.namedChildren.flatMap((one) => pathsIn(one, prefix));
        case "use_as_clause": return pathsIn(field(node, "path"), prefix, field(node, "alias").text);
        case "use_wildcard": return [{ steps: [...prefix, ...stepsOf(node.namedChildren[0])], star: true }];
        case "self": return [{ steps: prefix, as }];
        case "scoped_identifier": case "identifier": case "crate": case "super": return [{ steps: [...prefix, ...stepsOf(node)], as }];
        default: return [];
    }
}

/** The path in `include!("gen.rs")`. */
function includedPath(node) {
    if (field(node, "macro").text !== "include" || descendants(node, "identifier").length > 1) return null;
    const path = (findDescendant(node, "string_literal") ?? findDescendant(node, "raw_string_literal"))?.text.replace(/^r?#*"|"#*$/g, "").trim();
    return path && (path.startsWith(".") ? path : `./${path}`);
}

export function extractRustImports(root, rel, edges) {
    const seen = new Set();
    const visit = (node, modules, depth) => {
        const push = (edge) => edges.push({ source: rel, ...edge, file: rel, line: node.startPosition.row + 1 });
        if (depth > MAX_AST_DEPTH) return;
        if (node.type === "use_declaration") {
            for (const { steps, as, star } of pathsIn(field(node, "argument"))) {
                const specifier = steps.join("/"), localName = steps.at(-1);
                if (!specifier || STANDARD_CRATES.has(steps[0])) continue;
                if (!seen.has(specifier)) push({ relation: "imports", specifier });
                seen.add(specifier);
                if (node.namedChildren[0].type === "visibility_modifier") push({ relation: "reexports", specifier, exportedName: as ?? localName, localName, ...(star ? { star } : {}) });
            }
        } else if (node.type === "macro_invocation") {
            const specifier = includedPath(node);
            if (specifier) push({ relation: "imports", specifier, isRustInclude: true });
        } else if (node.type === "mod_item" && !field(node, "body")) {
            push({ relation: "imports", specifier: modulePath(node) ?? [...modules, field(node, "name").text].join("/"), isRustMod: true, ...(modules.length ? { rustModPrefix: modules } : {}) });
        } else {
            const inside = node.type === "mod_item" ? [...modules, field(node, "name").text] : modules;
            for (const child of node.namedChildren) visit(child, inside, depth + 1);
        }
    };
    visit(root, [], 0);
}
