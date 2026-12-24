/**
 * Go depth-tier extraction module.
 */
import { contentHash, searchBody } from "../../util/id.js";
import { emitExtractedDefNode } from "./core.js";
import { goReceiverTypeOf, goReceiverVarOf } from "./bindings.js";
import * as H from "./lang-helpers.js";

const GO_MEMBER_CFG = {
    leaf: (n) => (n.type === "identifier" ? n.text : undefined),
    memberType: "selector_expression",
    objField: "operand",
    propField: "field",
    fallbackLast: true,
    partial: true,
};
const goImportSpecifier = (node) =>
    (node.childForFieldName("path") ?? node.namedChildren.at(-1))?.text.replace(/^["`]|["`]$/g, "") ?? null;

function collectGoImportedPackages(root) {
    return H.collectImports(root, "import_spec", (node, out) => {
        const specifier = goImportSpecifier(node);
        if (!specifier) return;
        const aliasNode = node.childForFieldName("name") ?? H.findChild(node, "package_identifier", "blank_identifier", "dot");
        const rawLocal = aliasNode ? aliasNode.text : specifier.split("/").pop()?.replace(/^v\d+$/, "") || specifier.split("/").slice(-2, -1)[0];
        if (rawLocal && rawLocal !== "_" && rawLocal !== ".") out.set(rawLocal, { specifier, isNamespace: true });
    });
}

function goTypeName(t, unwrap = false) {
    if (!t) return null;
    if (unwrap) {
        if (t.type === "type_elem" || t.type === "parenthesized_type") return goTypeName(t.namedChildren[0], true);
        if (t.type === "pointer_type") return goTypeName(t.namedChildren.at(-1), true);
        if (t.type === "generic_type") return goTypeName(t.childForFieldName("type") ?? t.namedChildren[0], true);
    }
    if (t.type === "type_identifier") return t.text;
    return t.type === "qualified_type" ? (t.childForFieldName("name")?.text ?? null) : null;
}

function goTypeArgsFromNode(typeNode) {
    if (!typeNode) return [];
    if (typeNode.type === "pointer_type" || typeNode.type === "parenthesized_type") return goTypeArgsFromNode(typeNode.namedChildren.at(-1));
    if (typeNode.type !== "generic_type") return [];
    const argsNode = typeNode.childForFieldName("type_arguments") ?? H.findChild(typeNode, "type_arguments");
    return (argsNode?.namedChildren ?? []).map((a) => goTypeName(a, true)).filter(Boolean);
}

function goDefName(node) {
    if (node.type === "method_declaration") {
        const name = node.childForFieldName("name")?.text;
        const recv = name ? goReceiverTypeOf(node) : null;
        return name ? (recv ? `${recv}.${name}` : name) : null;
    }
    return node.type === "function_declaration" || node.type === "type_spec" ? (node.childForFieldName("name")?.text ?? null) : null;
}

function collectGoExtras(root, ctx) {
    const sameFileCallables = new Set(
        (root.namedChildren ?? []).filter((c) => c.type === "function_declaration").map((c) => c.childForFieldName("name")?.text).filter(Boolean),
    );
    return H.collectScopedExtras(root, { sameFileCallables }, {
        defName: goDefName,
        onNode: (node, scopePath, _cls, state) => {
            if (node.type === "parameter_declaration" || node.type === "variadic_parameter_declaration") {
                const args = goTypeArgsFromNode(node.childForFieldName("type") ?? node.namedChildren.at(-1));
                for (const id of args.length ? node.namedChildren : []) {
                    if (id.type === "identifier") state.varTypeArgs.set(`${scopePath}|${id.text}`, args);
                }
            }
            else if (node.type === "short_var_declaration") {
                const names = node.childForFieldName("left")?.namedChildren ?? [];
                const exprs = node.childForFieldName("right")?.namedChildren ?? [];
                for (let i = 0; i < names.length && i < exprs.length; i++) {
                    const nameNode = names[i];
                    const rawExpr = exprs[i];
                    if (nameNode?.type !== "identifier" || nameNode.text === "_" || !rawExpr) continue;
                    const expr = rawExpr.type === "unary_expression" ? (H.findChild(rawExpr, "composite_literal") ?? rawExpr) : rawExpr;
                    if (expr.type === "composite_literal") H.setTypeArgs(state.varTypeArgs, scopePath, nameNode.text, goTypeArgsFromNode(expr.childForFieldName("type")));
                    else if (expr.type === "call_expression") H.recordRecvChain(expr, scopePath, nameNode.text, undefined, ctx, state, goSpec);
                }
            }
        },
    });
}

function describeGo(node, ctx) {
    const t = node.type;
    if (t === "function_declaration" || t === "method_declaration") {
        const name = node.childForFieldName("name")?.text;
        if (!name) return null;
        const headerEnd = H.bodyStartOrEnd(node);
        if (t === "function_declaration") return { name, kind: "function", headerEnd, hashNode: node };
        const recv = goReceiverTypeOf(node);
        return { name, idName: recv ? `${recv}.${name}` : name, ...(recv ? { owner: recv } : {}), kind: "method", headerEnd, hashNode: node };
    }
    if (t === "type_spec") {
        const name = node.childForFieldName("name")?.text;
        const type = name ? node.childForFieldName("type") : null;
        if (!name) return null;
        const kind = type?.type === "struct_type" ? "struct" : type?.type === "interface_type" ? "interface" : "type";
        return { name, kind, headerEnd: type && kind !== "type" ? type.startIndex : node.endIndex, hashNode: node };
    }
    if (t === "method_elem") {
        const name = H.childText(node, "field_identifier");
        return name ? { name, kind: "method", headerEnd: node.endIndex, hashNode: node } : null;
    }
    if (t === "field_declaration" && ctx.enclosingKind === "struct") {
        const name = node.childForFieldName("name")?.text;
        return name ? { name, kind: "field", headerEnd: node.endIndex, hashNode: node, owner: ctx.enclosingClass } : null;
    }
    if ((t === "const_spec" || t === "var_spec") && ctx.enclosingKind === null) {
        const name = node.childForFieldName("name")?.text;
        return name && name !== "_" ? { name, kind: t === "const_spec" ? "constant" : "variable", headerEnd: node.endIndex, hashNode: node } : null;
    }
    return null;
}

function extractGoHeritage(node, classId, ctx) {
    const edges = [];
    const typeNode = node.childForFieldName("type");
    const push = (t, site) => {
        const name = goTypeName(t);
        if (name) H.pushEdge(edges, { source: classId, relation: "extends", name, file: ctx.rel }, site);
    };
    if (typeNode?.type === "interface_type") {
        for (const elem of typeNode.namedChildren) {
            if (elem.type === "type_elem") elem.namedChildren.forEach((t) => push(t, t));
        }
    }
    else if (typeNode?.type === "struct_type") {
        for (const fd of H.findChild(typeNode, "field_declaration_list")?.namedChildren ?? []) {
            if (fd.type !== "field_declaration" || fd.childForFieldName("name")) continue;
            let t = fd.childForFieldName("type") ?? fd.namedChildren[0];
            if (t?.type === "pointer_type") t = t.namedChildren.at(-1);
            push(t, fd);
        }
    }
    return edges;
}

export const goSpec = H.buildSpec({
    kinds: { function_declaration: "function", method_declaration: "method" },
    callTypes: ["call_expression"],
    typeKinds: ["struct", "interface", "type"],
    importTypes: "import_spec",
    importSpec: goImportSpecifier,
    memberCfg: GO_MEMBER_CFG,
    typeParamOpts: { field: "type_parameters", containerType: "type_parameter_list", paramType: "type_parameter_declaration", idType: "identifier", allIds: true },
    describe: describeGo,
    collectImportedSymbols: collectGoImportedPackages,
    collectFileExtras: collectGoExtras,
    extractHeritage: extractGoHeritage,
    receiverVarFor: (node) => (node.type === "method_declaration" ? goReceiverVarOf(node) : undefined),
    handleCustomWalk: (node, ctx, out, edges, minted) => {
        const t = node.type;
        const isStructField = t === "field_declaration" && ctx.enclosingKind === "struct";
        const isPkgVar = (t === "const_spec" || t === "var_spec") && ctx.enclosingKind === null;
        if (!isStructField && !isPkgVar) return false;
        const names = node.childrenForFieldName("name").filter((n) => n?.text && n.text !== "_");
        if (names.length <= 1) return false;
        const kind = isStructField ? "field" : (t === "const_spec" ? "constant" : "variable");
        emitExtractedDefNode(node, {
            name: names[0].text, kind, headerEnd: node.endIndex, hashNode: node,
            ...(isStructField ? { owner: ctx.enclosingClass } : {}),
        }, ctx, out, edges, minted, goSpec);
        const raw = node.text;
        const bh = contentHash(raw), bt = searchBody(raw);
        for (let i = 1; i < names.length; i++) {
            H.pushSyntheticNode(out, edges, minted, ctx, {
                name: names[i].text, kind, node, signature: raw.replace(/\s+/g, " ").trim(),
                exported: /^\p{Lu}/u.test(names[i].text), bodyHash: bh, bodyText: bt,
                ...(isStructField ? { owner: ctx.enclosingClass } : {}),
            });
        }
        return true;
    },
    calleeName: (node, ctx) => {
        const fn = node.childForFieldName("function");
        if (!fn) return null;
        if (fn.type === "identifier") return { name: fn.text, viaMember: false, siteNode: fn };
        if (fn.type !== "selector_expression") return null;
        const field = fn.childForFieldName("field") ?? fn.namedChildren.at(-1);
        const operand = fn.childForFieldName("operand");
        return field ? H.memberCallee(field, operand, H.memberChain(operand, GO_MEMBER_CFG), ctx, goSpec) : null;
    },
    unwrapChainExpr: (expr) => H.unwrapCallChain(expr, { callType: "call_expression", memberType: "selector_expression", objField: "operand", propField: "field", fallbackLast: true }),
});
