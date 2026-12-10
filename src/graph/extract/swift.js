/**
 * Swift depth-tier extraction module.
 */
import { headerEndBeforeAssignOrBrace } from "./core.js";
import * as H from "./lang-helpers.js";

const SWIFT_TYPE_KINDS = new Set(["class", "struct", "enum", "interface", "module"]);
const SWIFT_DECL_KW_KIND = { extension: "module", struct: "struct", enum: "enum" };
const SWIFT_USER_TYPE_CFG = { wrappers: ["optional_type"], innerTypes: ["user_type", "optional_type"], targetTypes: ["user_type"] };

const swiftParseType = (node) => H.parseUserType(node, SWIFT_USER_TYPE_CFG);
const swiftInheritedType = (spec) => H.findLastChild(H.findChild(spec, "user_type"), "type_identifier");

function swiftDefName(node) {
    if (node.type === "class_declaration") {
        return node.children.some((c) => c.type === "extension")
            ? H.lastChildText(H.findChild(node, "user_type"), "type_identifier")
            : H.childText(node, "type_identifier");
    }
    if (node.type === "protocol_declaration") return H.childText(node, "type_identifier");
    if (node.type === "function_declaration" || node.type === "protocol_function_declaration") return H.childText(node, "simple_identifier");
    return node.type === "init_declaration" && node.parent?.parent ? swiftDefName(node.parent.parent) : null;
}

function swiftReturnTypeNode(fnNode) {
    const wrapped = H.findChild(H.findChild(fnNode, "function_result"), "user_type", "optional_type");
    if (wrapped) return wrapped;
    const arrowIdx = fnNode.children.findIndex((c) => c.type === "->");
    const after = arrowIdx >= 0 ? fnNode.children.slice(arrowIdx + 1).find((c) => c.type === "user_type" || c.type === "optional_type") : null;
    return after ?? H.findChild(fnNode, "user_type", "optional_type");
}

function collectSwiftExtras(root, ctx) {
    return H.collectScopedExtras(root, { extraReturnTypes: new Map() }, {
        defName: swiftDefName,
        isClass: (n) => n.type === "class_declaration" || n.type === "protocol_declaration",
        onNode: (node, scopePath, enclosingClass, state) => {
            if (node.type === "parameter") {
                H.setTypeArgs(state.varTypeArgs, scopePath, H.lastChildText(node, "simple_identifier"), swiftParseType(H.findChild(node, "user_type", "optional_type"))?.typeArgs);
            }
            else if (node.type === "property_declaration") {
                const pname = H.childText(H.findChild(node, "pattern"), "simple_identifier");
                if (!pname) return;
                const parsed = swiftParseType(H.findChild(H.findChild(node, "type_annotation"), "user_type", "optional_type"));
                const isField = node.parent?.type === "class_body" || node.parent?.type === "protocol_body";
                const target = isField ? (enclosingClass ?? scopePath) : scopePath;
                H.setTypeArgs(state.varTypeArgs, target, pname, parsed?.typeArgs, isField ? target : null, enclosingClass ? ["self", enclosingClass] : ["self"]);
                const initCall = H.findChild(node, "call_expression");
                if (initCall) H.recordRecvChain(initCall, target, pname, enclosingClass, ctx, state, swiftSpec);
            }
            else if ((node.type === "function_declaration" || node.type === "protocol_function_declaration") && !enclosingClass) {
                const fnName = H.childText(node, "simple_identifier");
                const ret = swiftParseType(swiftReturnTypeNode(node))?.typeName;
                if (fnName && ret) state.extraReturnTypes.set(fnName, ret);
            }
        },
    });
}

function swiftArity(node) {
    const params = node.children.filter((c) => c.type === "parameter");
    const defaults = node.children.filter((c) => c.type === "=").length;
    const arity = Math.max(0, params.length - defaults);
    return defaults > 0 || params.some((p) => p.children.some((c) => c.type === "...")) ? { arity, variadic: true } : { arity };
}

function describeSwift(node, ctx) {
    const t = node.type;
    if (t === "class_declaration") {
        const kw = node.children.find((c) => c.type === "class" || c.type === "struct" || c.type === "enum" || c.type === "actor" || c.type === "extension")?.type;
        const name = kw === "extension" ? H.lastChildText(H.findChild(node, "user_type"), "type_identifier") : H.childText(node, "type_identifier");
        return name ? { name, kind: SWIFT_DECL_KW_KIND[kw] ?? "class", headerEnd: H.headerEndBefore(node, "class_body", "enum_class_body"), hashNode: node } : null;
    }
    if (t === "protocol_declaration" || t === "typealias_declaration") {
        const name = H.childText(node, "type_identifier");
        if (!name) return null;
        return t === "protocol_declaration"
            ? { name, kind: "interface", headerEnd: H.headerEndBefore(node, "protocol_body"), hashNode: node }
            : { name, kind: "type", headerEnd: headerEndBeforeAssignOrBrace(node), hashNode: node };
    }
    if (t === "function_declaration" || t === "protocol_function_declaration") {
        const name = H.childText(node, "simple_identifier");
        if (!name) return null;
        const kind = t === "protocol_function_declaration" || SWIFT_TYPE_KINDS.has(ctx.enclosingKind ?? "file") ? "method" : "function";
        return { name, kind, headerEnd: H.headerEndBefore(node, "function_body"), hashNode: node, ...swiftArity(node) };
    }
    if (t === "init_declaration")
        return ctx.enclosingClass ? { name: ctx.enclosingClass, kind: "method", headerEnd: H.headerEndBefore(node, "function_body"), hashNode: node, ...swiftArity(node) } : null;
    if (t === "property_declaration")
        return H.describeProp(H.childText(H.findChild(node, "pattern"), "simple_identifier"), node, ctx, SWIFT_TYPE_KINDS, true);
    return null;
}

export const swiftSpec = H.buildSpec({
    kinds: {
        class_declaration: "class", protocol_declaration: "interface", function_declaration: "function",
        protocol_function_declaration: "method", init_declaration: "method", typealias_declaration: "type", property_declaration: "variable",
    },
    callTypes: ["call_expression"],
    typeKinds: SWIFT_TYPE_KINDS,
    importTypes: "import_declaration",
    importSpec: (node) => H.childText(node, "identifier"),
    nav: { unwrapWrappers: true, selfNodeType: "self_expression", selfName: "self", pascalKinds: ["class", "struct", "enum", "function"] },
    describe: describeSwift,
    collectFileExtras: collectSwiftExtras,
    collectNodeExtras: (node, desc, ctx) => {
        const extras = H.typeParamExtras(node, desc, SWIFT_TYPE_KINDS, { containerType: "type_parameters", paramType: "type_parameter", idType: "type_identifier" });
        if ((desc.kind === "function" || desc.kind === "method") && !ctx.bindings.getNodeReturnType?.(node)) {
            const ret = swiftParseType(swiftReturnTypeNode(node))?.typeName;
            if (ret) extras.returnType = ret;
        }
        return extras;
    },
    extractHeritage: (node, classId, ctx) => {
        const edges = [];
        let specIdx = 0;
        const isSwiftClass = node.children?.some((c) => c.type === "class");
        for (const child of node.namedChildren) {
            if (child.type !== "inheritance_specifier") continue;
            const t = swiftInheritedType(child);
            if (t) H.pushEdge(edges, { source: classId, relation: isSwiftClass && specIdx++ === 0 ? "extends" : "implements", name: t.text, file: ctx.rel }, t);
        }
        return edges;
    },
    isImplicitSelfCall: (callee, ctx) => Boolean(!callee.viaMember && !callee.kinds && ctx.enclosingClass && !/^[A-Z]/.test(callee.name)),
    argCount: (node) => {
        const suffix = H.findChild(node, "call_suffix");
        if (!suffix) return undefined;
        const args = H.findChild(suffix, "value_arguments")?.namedChildren.filter((c) => c.type === "value_argument").length ?? 0;
        return args + (H.findChild(suffix, "lambda_literal") ? 1 : 0);
    },
    firstClassSuperName: (node) => (node.children?.some((c) => c.type === "class") ? (swiftInheritedType(H.findChild(node, "inheritance_specifier"))?.text ?? null) : null),
});
