/** The definitions and imports of Python files. */
import { contentHash } from "../../util/id.js";
import { clean, emitExtractedDefNode } from "./core.js";
import { addImports, loadOf, moduleOf, nameIn, namesIn, stringIn } from "../types/python.js";
import { field } from "../types/nodes.js";
import * as H from "./lang-helpers.js";

const KINDS = { class_definition: "class", function_definition: "function", type_alias_statement: "type" };
const IMPORTS = ["import_statement", "import_from_statement"];
const CONDITIONAL_CONTAINERS = new Set([
    "block",
    "if_statement",
    "elif_clause",
    "else_clause",
    "try_statement",
    "except_clause",
    "finally_clause",
]);
const PATTERN_TARGETS = new Set(["pattern_list", "tuple_pattern", "list_pattern", "parenthesized_expression"]);
const isConstant = (name) => /^[A-Z][A-Z0-9_]*$/.test(name);
const isMainGuard = (node) =>
    node?.type === "if_statement" && Boolean(field(node, "condition")?.text.includes("__name__"));

function moduleLevelStatus(node) {
    let cur = node.parent,
        conditional = false;
    while (cur && cur.type !== "module") {
        if (!CONDITIONAL_CONTAINERS.has(cur.type) || isMainGuard(cur)) return { ok: false, conditional: false };
        if (cur.type !== "block") conditional = true;
        cur = cur.parent;
    }
    return { ok: cur?.type === "module", conditional };
}

function collectPatternIdentifiers(node, out) {
    if (!node) return;
    if (node.type === "identifier") {
        out.push(node);
        return;
    }
    if (PATTERN_TARGETS.has(node.type)) {
        for (const child of node.namedChildren) collectPatternIdentifiers(child, out);
    }
}

function extractModuleAssignmentTargets(assignment) {
    const targets = [];
    let cur = assignment;
    while (cur?.type === "assignment") {
        collectPatternIdentifiers(field(cur, "left"), targets);
        const right = field(cur, "right");
        if (right?.type === "assignment") cur = right;
        else return { targets, rhs: right };
    }
    return { targets, rhs: null };
}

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
    const scanTopDefs = (container) => {
        for (const stmt of container.namedChildren) {
            const def = stmt.type === "decorated_definition" ? field(stmt, "definition") : stmt;
            if (def && KINDS[def.type]) {
                const nm = nameIn(def)?.text;
                if (nm) declaredTopDefs.add(nm);
            } else if (CONDITIONAL_CONTAINERS.has(stmt.type) && !isMainGuard(stmt)) {
                scanTopDefs(stmt);
            }
        }
    };
    scanTopDefs(root);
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
    if (node.type === "import_statement") {
        for (const { name } of namesIn(node)) H.emitImportEdge(name, node, ctx, edges);
        return;
    }
    const specifier = moduleOf(node),
        isPackage = /(?:^|\/)__init__\.py$/.test(ctx.rel),
        isBare = /^\.+$/.test(specifier);
    const push = (edge) => H.pushEdge(edges, { source: ctx.rel, ...edge, file: ctx.rel }, node);
    H.emitImportEdge(specifier, node, ctx, edges);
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
    /** The calls in a decorator belong to what it decorates; chained/unpacked/conditional module bindings emit each name. */
    handleCustomWalk(node, ctx, out, edges, minted) {
        const defined = node.type === "decorated_definition" ? field(node, "definition") : null;
        if (defined) {
            emitExtractedDefNode(defined, describe(defined, ctx), ctx, out, edges, minted, pythonSpec, (id) => {
                for (const decorator of node.namedChildren) {
                    if (decorator.type === "decorator")
                        for (const one of decorator.namedChildren)
                            ctx.walkFn(one, { ...ctx, parentId: id }, out, edges, minted);
                }
            });
            return true;
        }
        if (node.type !== "expression_statement" || ctx.enclosingKind !== null) return false;
        const [expression, ...more] = node.namedChildren;
        if (more.length || expression?.type !== "assignment") return false;
        const status = moduleLevelStatus(node);
        if (!status.ok) return false;
        const { targets, rhs } = extractModuleAssignmentTargets(expression);
        if (
            !targets.length ||
            (!status.conditional && targets.length === 1 && field(expression, "left")?.type === "identifier")
        )
            return false;
        const bodyHash = contentHash(node.text),
            signature = clean(ctx.source.slice(node.startIndex, expression.endIndex));
        for (const nameNode of targets) {
            const name = nameNode.text;
            if (
                name === "_" ||
                /^__.*__$/.test(name) ||
                ctx.declaredTopDefs?.has(name) ||
                ctx.moduleAssigned?.has(name) ||
                (status.conditional && ctx.importedSymbols?.has(name))
            )
                continue;
            ctx.moduleAssigned?.add(name);
            H.pushSyntheticNode(out, edges, minted, ctx, {
                name,
                nameNode,
                kind: isConstant(name) ? "constant" : "variable",
                node,
                signature: signature ?? name,
                exported: !name.startsWith("_"),
                bodyHash,
            });
        }
        if (rhs) ctx.walkFn(rhs, ctx, out, edges, minted);
        return true;
    },
    onCallNode,
    emitImportEdges,
});
