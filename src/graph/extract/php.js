/**
 * PHP depth-tier extraction module.
 */
import { extractLeadingSummary } from "./ast.js";
import { phpClosureName } from "./bindings.js";
import { contentHash, searchBody } from "../../util/id.js";
import * as H from "./lang-helpers.js";

const PHP_INCLUDE_TYPES = new Set(["include_expression", "include_once_expression", "require_expression", "require_once_expression"]);
const PHP_ENUM_HOLD_TYPES = new Set(["const_declaration", "function_definition", "method_declaration", "ERROR"]);
const PHP_SELF_RETS = new Set(["self", "static", "$this"]);
const PHP_MEMBER_CFG = {
    leaf: (n) => (n.type === "variable_name" ? (n.text === "$this" ? "this" : n.text) : undefined),
    memberType: "member_access_expression",
    objField: "object",
    propField: "name",
};

const stripNs = (s) => s.replace(/^.*\\/, "");
const trimLeadNs = (s) => s.replace(/^\\/, "");
const phpName = (n) => (n?.type === "name" ? n.text : n?.type === "qualified_name" ? (stripNs(n.text) || null) : null);

function collectPhpImportedSymbols(root) {
    return H.collectImports(root, "namespace_use_declaration", (node, out) => {
        const prefix = H.childText(node, "namespace_name")?.replace(/\\$/, "") ?? "";
        const clauses = node.namedChildren.flatMap((c) =>
            c.type === "namespace_use_clause" ? [c] : c.type === "namespace_use_group" ? c.namedChildren.filter((k) => k.type === "namespace_use_clause") : []);
        for (const clause of clauses) {
            const names = clause.namedChildren.filter((c) => c.type === "name");
            const qualified = H.findChild(clause, "qualified_name");
            const fqn = qualified ? trimLeadNs(qualified.text) : names[0] ? (prefix ? `${prefix}\\${names[0].text}` : names[0].text) : null;
            if (!fqn) continue;
            const importedName = qualified ? stripNs(fqn) : names[0].text;
            const alias = qualified && names.length >= 1 ? names[names.length - 1].text : names[1]?.text;
            out.set(alias ?? importedName, { name: importedName, specifier: fqn });
        }
    });
}

function phpImportSpecifier(node) {
    if (PHP_INCLUDE_TYPES.has(node.type)) {
        let found = null;
        H.walkAst(node, (cur) => {
            if (found) return false;
            if (cur.type === "string" || cur.type === "encapsed_string") {
                const txt = cur.text.replace(/^['"]|['"]$/g, "").trim();
                if (txt) {
                    found = txt.startsWith("/") ? `.${txt}` : txt;
                    return false;
                }
            }
        });
        return found;
    }
    const q = H.findChild(node, "qualified_name", "name");
    if (!q) return null;
    const itemName = trimLeadNs(q.text);
    const parent = node.parent?.type === "namespace_use_group" && node.parent.parent?.type === "namespace_use_declaration" ? node.parent.parent : null;
    const prefix = parent ? (H.childText(parent, "namespace_name")?.replace(/^\\|\\$/g, "") ?? "") : "";
    return prefix ? `${prefix}\\${itemName}` : itemName;
}

function phpResolveTypeRef(nameNode, ctx) {
    if (!nameNode) return null;
    if (nameNode.type === "qualified_name") {
        const fqn = trimLeadNs(nameNode.text);
        return { name: stripNs(fqn), specifier: fqn };
    }
    if (nameNode.type !== "name") return null;
    const imp = ctx.importedSymbols.get(nameNode.text);
    return imp ? { name: imp.name, ...(imp.specifier ? { specifier: imp.specifier } : {}) } : { name: nameNode.text };
}

function describePhp(node, ctx) {
    if (node.type === "anonymous_function" || node.type === "arrow_function")
        return { name: phpClosureName(node), kind: "function", headerEnd: H.bodyStartOrEnd(node), hashNode: node };
    if (node.type === "anonymous_class")
        return { name: "{anonymous}", kind: "class", headerEnd: H.bodyStartOrEnd(node), hashNode: node };
    const mapped = ctx.kinds[node.type];
    const name = mapped ? node.childForFieldName("name")?.text : null;
    return name ? { name, kind: mapped === "function" && ctx.enclosingKind === "enum" ? "method" : mapped, headerEnd: H.bodyStartOrEnd(node), hashNode: node } : null;
}

function phpScopeReceiver(scope) {
    if (!scope) return undefined;
    if (scope.type === "relative_scope" || scope.text === "self" || scope.text === "static" || scope.text === "parent") return "self";
    return scope.type === "name" ? scope.text : scope.type === "qualified_name" ? stripNs(scope.text) : undefined;
}

function phpCtorTypeName(node, ctx) {
    const cls = H.findChild(node, "name", "qualified_name");
    if (cls) {
        const bare = stripNs(cls.text);
        return (bare === "self" || bare === "static") && ctx.enclosingClass ? ctx.enclosingClass : (bare || null);
    }
    return H.findChild(node, "relative_scope") && ctx.enclosingClass ? ctx.enclosingClass : null;
}

function phpCalleeName(node, ctx) {
    if (node.type === "object_creation_expression") {
        const name = phpCtorTypeName(node, ctx);
        return name ? { name, viaMember: false, kinds: ["class"], siteNode: node } : null;
    }
    if (node.type === "function_call_expression") {
        const fn = node.childForFieldName("function");
        const name = phpName(fn);
        return name ? { name, viaMember: false, siteNode: fn ?? node } : null;
    }
    const nameNode = node.childForFieldName("name");
    if (!nameNode) return null;
    if (node.type === "scoped_call_expression") {
        const scope = node.childForFieldName("scope");
        return { name: nameNode.text, viaMember: true, receiver: phpScopeReceiver(scope), siteNode: nameNode, ...(scope?.text === "parent" ? { isSuper: true } : {}) };
    }
    const obj = node.childForFieldName("object");
    return H.memberCallee(nameNode, obj, H.memberChain(obj, PHP_MEMBER_CFG), ctx, phpSpec);
}

const phpCollapsedEnumName = (n) => (n.type === "ERROR" && H.findChild(n, "enum_case") ? H.childText(n, "name") : null);
const phpCollapsedEnumClose = (n) => n.type === "ERROR" && n.text.trim() === "}";

function walkPhpChildren(children, ctx, out, edges, minted, walkFn) {
    for (let i = 0; i < children.length;) {
        const n = children[i];
        const enumName = phpCollapsedEnumName(n);
        if (!enumName) {
            walkFn(n, ctx, out, edges, minted);
            i++;
            continue;
        }
        const group = [n];
        let j = i + 1;
        while (j < children.length && PHP_ENUM_HOLD_TYPES.has(children[j].type)) {
            group.push(children[j]);
            if (phpCollapsedEnumClose(children[j++])) break;
        }
        const last = group.at(-1);
        const body = ctx.source.slice(n.startIndex, last.endIndex);
        const id = H.pushSyntheticNode(out, edges, minted, ctx, {
            name: enumName, kind: "enum", node: n, endRow: last.endPosition.row, signature: `enum ${enumName}`,
            exported: true, bodyHash: contentHash(body), bodyText: searchBody(body), summary: extractLeadingSummary(ctx.lines, n.startPosition.row, body),
        });
        const childCtx = { ...ctx, scope: [...ctx.scope, enumName], enclosingKind: "enum", enclosingClass: enumName, parentId: id };
        for (const g of group) {
            if (phpCollapsedEnumClose(g)) continue;
            if (phpCollapsedEnumName(g)) walkPhpChildren(g.namedChildren, childCtx, out, edges, minted, walkFn);
            else walkFn(g, childCtx, out, edges, minted);
        }
        i = j;
    }
}

export const phpSpec = H.buildSpec({
    kinds: {
        function_definition: "function", method_declaration: "method", class_declaration: "class",
        interface_declaration: "interface", trait_declaration: "trait", enum_declaration: "enum",
    },
    callTypes: ["function_call_expression", "member_call_expression", "nullsafe_member_call_expression", "scoped_call_expression", "object_creation_expression"],
    typeKinds: ["class", "interface", "trait", "enum"],
    importTypes: ["namespace_use_clause", ...PHP_INCLUDE_TYPES],
    importSpec: phpImportSpecifier,
    describe: describePhp,
    collectImportedSymbols: collectPhpImportedSymbols,
    collectNodeExtras: (node, desc, ctx) => (
        (desc.kind === "method" || desc.kind === "function") && ctx.enclosingClass && PHP_SELF_RETS.has(ctx.bindings.getNodeReturnType?.(node))
            ? { returnType: ctx.enclosingClass }
            : {}
    ),
    extractHeritage: (node, classId, ctx) => {
        const edges = [];
        for (const clause of node.namedChildren) {
            const relation = clause.type === "base_clause" ? "extends" : clause.type === "class_interface_clause" ? "implements" : null;
            if (!relation) continue;
            for (const t of clause.namedChildren) {
                const ref = phpResolveTypeRef(t, ctx);
                if (ref) H.pushEdge(edges, { source: classId, relation, ...ref, file: ctx.rel }, t);
            }
        }
        return edges;
    },
    extractDefEdges: (node, sourceId, ctx) => {
        const edges = [];
        for (const list of node.namedChildren.filter((c) => c.type === "attribute_list")) {
            H.walkAst(list, (attr) => {
                if (attr.type !== "attribute") return;
                const ref = phpResolveTypeRef(attr.childForFieldName("name") ?? H.findChild(attr, "name", "qualified_name"), ctx);
                if (ref) H.pushEdge(edges, { source: sourceId, relation: "references", ...ref, file: ctx.rel }, attr);
                return false;
            });
        }
        return edges;
    },
    walkNamedChildren: walkPhpChildren,
    handleCustomWalk: (node, ctx, _out, edges) => {
        if (node.type !== "use_declaration") return false;
        for (const t of node.namedChildren) {
            if (t.type === "name" || t.type === "qualified_name")
                H.pushEdge(edges, { source: ctx.parentId, relation: "implements", name: stripNs(t.text), file: ctx.rel }, t);
        }
        return true;
    },
    calleeName: phpCalleeName,
    unwrapChainExpr: (expr) => {
        if (!expr) return null;
        if (expr.type === "function_call_expression") {
            const name = phpName(expr.childForFieldName("function"));
            return name ? { name, viaMember: false } : null;
        }
        const recvField = expr.type === "scoped_call_expression" ? "scope" : (expr.type === "member_call_expression" || expr.type === "nullsafe_member_call_expression") ? "object" : null;
        const nameNode = recvField ? expr.childForFieldName("name") : null;
        const recvExpr = recvField ? expr.childForFieldName(recvField) : null;
        return nameNode && recvExpr ? { name: nameNode.text, viaMember: true, receiverExpr: recvExpr } : null;
    },
    unwrapCtorExpr: (expr, ctx) => {
        const typeName = expr?.type === "object_creation_expression" ? phpCtorTypeName(expr, ctx) : null;
        return typeName ? { typeName, typeArgs: [] } : null;
    },
    receiverExprName: (expr) => phpScopeReceiver(expr) ?? H.memberChain(expr, PHP_MEMBER_CFG) ?? null,
    firstClassSuperName: (node) => {
        const bc = H.findChild(node, "base_clause")?.namedChildren[0];
        return bc ? stripNs(bc.text) : null;
    },
});
