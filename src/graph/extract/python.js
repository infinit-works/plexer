/** The definitions and imports of Python files. */
import { emitExtractedDefNode } from "./core.js";
import { addImports, loadOf, moduleOf, nameIn, namesIn, stringIn } from "../types/python.js";
import { field } from "../types/nodes.js";
import * as H from "./lang-helpers.js";

const KINDS = { class_definition: "class", function_definition: "function", type_alias_statement: "type" };
const IMPORTS = ["import_statement", "import_from_statement"];
const isConstant = (name) => /^[A-Z][A-Z0-9_]*$/.test(name);

/** The imports of the file itself, without those in a function or a class. */
function collectImportedSymbols(root) {
    const all = new Map();
    H.walkAst(root, (node) => {
        if (IMPORTS.includes(node.type)) addImports(node, all);
        return !/^(?:class|function)_definition$/.test(node.type);
    });
    return new Map(
        [...all].map(([local, known]) => {
            const [last, ...others] = known.map(({ place, ...imported }) => imported).toReversed();
            return [local, others.length ? { ...last, others } : last];
        }),
    );
}

/** The names in `__all__ = [...]` and `__all__ += [...]`, plus top-level class/def/type names. */
function collectFileExtras(root) {
    const lists = root.namedChildren.map((statement) =>
        field(statement.namedChildren[0], "left")?.text === "__all__"
            ? field(statement.namedChildren[0], "right")
            : null,
    );
    const declaredTopDefs = new Set();
    for (const stmt of root.namedChildren) {
        const def = stmt.type === "decorated_definition" ? field(stmt, "definition") : stmt;
        if (def && KINDS[def.type]) {
            const nm = nameIn(def)?.text;
            if (nm) declaredTopDefs.add(nm);
        }
    }
    return {
        allNames: new Set(
            lists
                .filter((list) => /^(?:list|tuple)$/.test(list?.type))
                .flatMap((list) => list.namedChildren.map(stringIn).filter(Boolean)),
        ),
        declaredTopDefs,
        moduleAssigned: new Set(),
    };
}

/** Module-level bindings (`LIMIT = 1`, `app = App()`, `Alias = ...`); in a class `name: T`, `LIMIT = 1`, `x = Column()`. */
function describeAssignment(node, ctx) {
    const isMember = ctx.enclosingKind === "class" && node.parent.parent?.type === "class_definition",
        [expression, ...more] = node.namedChildren;
    if (
        more.length ||
        expression.type !== "assignment" ||
        (!isMember && (ctx.enclosingKind !== null || node.parent.type !== "module"))
    )
        return null;
    const nameNode = field(expression, "left"),
        name = nameNode.text;
    if (nameNode.type !== "identifier" || name === "_" || /^__.*__$/.test(name)) return null;
    if (isMember) {
        if (!field(expression, "type") && !isConstant(name) && field(expression, "right")?.type !== "call") return null;
    } else {
        if (ctx.declaredTopDefs?.has(name) || ctx.moduleAssigned?.has(name)) return null;
        ctx.moduleAssigned?.add(name);
    }
    return {
        name,
        nameNode,
        kind: isMember ? "field" : isConstant(name) ? "constant" : "variable",
        headerEnd: expression.endIndex,
        hashNode: node,
    };
}

function describe(node, ctx) {
    if (node.type === "expression_statement") return describeAssignment(node, ctx);
    const kind = node.type === "function_definition" && ctx.enclosingKind === "class" ? "method" : KINDS[node.type];
    return (
        kind && {
            name: nameIn(node).text,
            nameNode: nameIn(node),
            kind,
            headerEnd: H.bodyStartOrEnd(node),
            hashNode: node,
        }
    );
}

// ── Modules that are loaded in an expression ─────────────────────────────────

/** The fixed start of `f"app.{name}"`, `"app." + name`, `"app.%s" % name` or `"app.{}".format(name)`. */
function fixedStart(node) {
    if (node.type === "string")
        return node.namedChildren
            .find(({ type }) => type === "string_content" || type === "interpolation")
            ?.text.trim()
            .split("{")[0];
    if (node.type === "binary_operator") {
        const operator = field(node, "operator").text;
        return /^[+%]$/.test(operator) ? stringIn(field(node, "left"))?.split(operator)[0] : null;
    }
    const called = node.type === "call" ? field(node, "function") : null;
    return field(called, "attribute")?.text === "format" ? stringIn(field(called, "object"))?.split("{")[0] : null;
}

/** `importlib.import_module("app.db")`, `__import__(f"app.{name}")` */
function onCallNode(node, ctx, edges) {
    const { loader, site, rawRef, target, resolve } = loadOf(node) ?? {},
        start = site && rawRef === null ? fixedStart(site) : null,
        prefixDir = start && resolve(start.slice(0, start.lastIndexOf(".") + 1));
    if (!(target ?? prefixDir) || /[\s/\\]/.test(rawRef ?? start)) return;
    const refKind = loader === "import_module" ? "py_import_module" : "py_dunder_import";
    const load = { source: ctx.rel, relation: "dynamic_load", file: ctx.rel };
    if (rawRef === null) {
        H.pushEdge(edges, { ...load, prefixDir, rawRef: site.text, refKind: `${refKind}_prefix` }, site);
        return;
    }
    H.emitImportEdge(target, site, ctx, edges);
    H.pushEdge(edges, { ...load, specifier: target, rawRef, refKind }, site);
}

function emitImportEdges(node, ctx, edges) {
    const specifier = moduleOf(node),
        isPackage = /(?:^|\/)__init__\.py$/.test(ctx.rel),
        isBare = /^\.+$/.test(specifier);
    const push = (edge) => H.pushEdge(edges, { source: ctx.rel, ...edge, file: ctx.rel }, node);
    H.emitImportEdge(specifier, node, ctx, edges);
    if (node.type !== "import_from_statement") return;
    if (H.findChild(node, "wildcard_import")) {
        push({ relation: "reexports", specifier, star: true });
        return;
    }
    for (const { name, local } of namesIn(node)) {
        const submodule = `${specifier}${isBare ? "" : "."}${name}`;
        if (isPackage || ctx.allNames.has(local))
            push({
                relation: "reexports",
                specifier: isBare ? submodule : specifier,
                exportedName: local,
                localName: name,
            });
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
                if (decorator.type === "decorator")
                    for (const one of decorator.namedChildren)
                        ctx.walkFn(one, { ...ctx, parentId: id }, out, edges, minted);
            }
        });
        return true;
    },
    onCallNode,
    emitImportEdges,
});
