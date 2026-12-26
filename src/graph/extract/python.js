/** The definitions and imports of Python files. */
import { emitExtractedDefNode } from "./core.js";
import { typeAliasName } from "../types/python.js";
import { field, named } from "../types/nodes.js";
import * as H from "./lang-helpers.js";

const IMPORTS = ["import_statement", "import_from_statement"];
const isConstant = (name) => /^[A-Z][A-Z0-9_]*$/.test(name);
/** The text of a dotted name. It can continue on the next line after a backslash. */
const dotted = (node) => node?.text.replace(/[\\\s]+/g, "");
const moduleOf = (node) => dotted(field(node, "module_name") ?? H.findChild(node, "dotted_name"));

/** The text of a string without its quotes, or null when a part of it is computed. */
const stringIn = (node) => (node?.type === "string" && !H.findChild(node, "interpolation") ? (H.childText(node, "string_content") ?? "").trim() : null);

/** `a` and `b as c` in an import, with the name that the file uses. */
function* namesIn(node) {
    const source = field(node, "module_name");
    for (const one of node.namedChildren) {
        if (one === source || one.type === "wildcard_import") continue;
        const name = dotted(field(one, "name") ?? one), alias = field(one, "alias")?.text;
        yield { name, alias, local: alias ?? name };
    }
}

const collectImportedSymbols = (root) => H.collectImports(root, IMPORTS, (node, out) => {
    for (const { name, alias, local } of namesIn(node)) {
        if (node.type === "import_from_statement") out.set(local, { name, specifier: moduleOf(node) });
        else out.set(alias ?? name.split(".")[0], { specifier: alias ? name : name.split(".")[0], isNamespace: true });
    }
});

/** The names in `__all__ = [...]` and `__all__ += [...]`. */
function collectFileExtras(root) {
    const lists = root.namedChildren.map((statement) => field(statement.namedChildren[0], "left")?.text === "__all__" ? field(statement.namedChildren[0], "right") : null);
    return { allNames: new Set(lists.filter((list) => /^(?:list|tuple)$/.test(list?.type)).flatMap((list) => list.namedChildren.map(stringIn).filter(Boolean))) };
}

/** `LIMIT = 1` and `name: str`; in a class also `name = Column()`. */
function describeAssignment(node, ctx) {
    const isMember = ctx.enclosingKind === "class" && node.parent.parent?.type === "class_definition", [expression, ...more] = node.namedChildren;
    if (more.length || expression.type !== "assignment" || (!isMember && (ctx.enclosingKind !== null || node.parent.type !== "module"))) return null;
    const nameNode = field(expression, "left"), name = nameNode.text;
    if (nameNode.type !== "identifier" || /^__.*__$/.test(name)) return null;
    if (!field(expression, "type") && !isConstant(name) && !(isMember && field(expression, "right")?.type === "call")) return null;
    return { name, nameNode, kind: isMember ? "field" : isConstant(name) ? "constant" : "variable", headerEnd: expression.endIndex, hashNode: node };
}

function describe(node, ctx) {
    if (node.type === "expression_statement") return describeAssignment(node, ctx);
    if (node.type === "type_alias_statement") {
        const nameNode = typeAliasName(node);
        return { name: nameNode.text, nameNode, kind: "type", headerEnd: node.endIndex, hashNode: node };
    }
    const kind = node.type === "class_definition" ? "class" : node.type !== "function_definition" ? null : ctx.enclosingKind === "class" ? "method" : "function";
    return kind && { name: field(node, "name").text, kind, headerEnd: H.bodyStartOrEnd(node), hashNode: node };
}

// ── Modules that are loaded in an expression ─────────────────────────────────

/** The fixed start of `f"app.{name}"`, `"app." + name`, `"app.%s" % name` or `"app.{}".format(name)`. */
function fixedStart(node) {
    if (node.type === "string") return node.namedChildren.find(({ type }) => type === "string_content" || type === "interpolation")?.text.trim().split("{")[0];
    if (node.type === "binary_operator") {
        const operator = field(node, "operator").text;
        return /^[+%]$/.test(operator) ? stringIn(field(node, "left"))?.split(operator)[0] : null;
    }
    const called = node.type === "call" ? field(node, "function") : null;
    return field(called, "attribute")?.text === "format" ? stringIn(field(called, "object"))?.split("{")[0] : null;
}

/** `import_module("..db", package="app.web")` names `app.db`. */
function fromPackage(specifier, args) {
    const option = args.find((one) => one.type === "keyword_argument" && field(one, "name").text === "package");
    const from = stringIn(option ? field(option, "value") : args[1])?.split(".").filter(Boolean), up = /^\.+/.exec(specifier)?.[0].length - 1;
    return from && up <= from.length ? [...from.slice(0, from.length - up), specifier.slice(up + 1)].filter(Boolean).join(".") || specifier : specifier;
}

/** `importlib.import_module("app.db")`, `__import__(f"app.{name}")` */
function onCallNode(node, ctx, edges) {
    const called = field(node, "function"), loader = (field(called, "attribute") ?? called).text, args = named(field(node, "arguments"));
    if (loader !== "import_module" && (loader !== "__import__" || called.type !== "identifier") || !args.length) return;
    const site = args[0].type === "keyword_argument" ? field(args[0], "value") : args[0], rawRef = stringIn(site);
    const start = rawRef === null ? fixedStart(site) : null, specifier = rawRef ?? start?.slice(0, start.lastIndexOf(".") + 1);
    if (!specifier || /[\s/\\]/.test(rawRef ?? start)) return;
    const refKind = loader === "import_module" ? "py_import_module" : "py_dunder_import", target = refKind === "py_import_module" && specifier.startsWith(".") ? fromPackage(specifier, args) : specifier;
    const load = { source: ctx.rel, relation: "dynamic_load", file: ctx.rel };
    if (rawRef === null) { H.pushEdge(edges, { ...load, prefixDir: target, rawRef: site.text, refKind: `${refKind}_prefix` }, site); return; }
    H.emitImportEdge(target, site, ctx, edges);
    H.pushEdge(edges, { ...load, specifier: target, rawRef, refKind }, site);
}

function emitImportEdges(node, ctx, edges) {
    const specifier = moduleOf(node), isPackage = /(?:^|\/)__init__\.py$/.test(ctx.rel), isBare = /^\.+$/.test(specifier);
    const push = (edge) => H.pushEdge(edges, { source: ctx.rel, ...edge, file: ctx.rel }, node);
    H.emitImportEdge(specifier, node, ctx, edges);
    if (node.type !== "import_from_statement") return;
    if (H.findChild(node, "wildcard_import")) { push({ relation: "reexports", specifier, star: true }); return; }
    for (const { name, local } of namesIn(node)) {
        const submodule = `${specifier}${isBare ? "" : "."}${name}`;
        if (isPackage || ctx.allNames.has(local)) push({ relation: "reexports", specifier: isBare ? submodule : specifier, ...(isBare ? { fallbackSpecifier: specifier } : {}), exportedName: local, localName: name });
        else push({ relation: "imports", specifier: submodule, optionalSubmodule: true });
    }
}

export const pythonSpec = H.buildSpec({
    callTypes: new Set(["call"]),
    typeKinds: ["class"],
    importTypes: IMPORTS,
    describe,
    collectImportedSymbols,
    collectFileExtras,
    docstringText: (_node, nodeText) => nodeText,
    /** The calls in a decorator belong to what it decorates. */
    handleCustomWalk(node, ctx, out, edges, minted) {
        const defined = node.type === "decorated_definition" ? field(node, "definition") : null;
        if (!defined) return false;
        emitExtractedDefNode(defined, describe(defined, ctx), ctx, out, edges, minted, pythonSpec, (id) => {
            for (const decorator of node.namedChildren) {
                if (decorator.type === "decorator") for (const one of decorator.namedChildren) ctx.walkFn(one, { ...ctx, parentId: id }, out, edges, minted);
            }
        });
        return true;
    },
    onCallNode,
    emitImportEdges,
});
