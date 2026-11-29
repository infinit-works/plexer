/**
 * PHP depth-tier extraction module.
 */
import { buildRecvChainFromExpr, withSite } from "./core.js";
import { extractLeadingSummary } from "./ast.js";
import { phpClosureName } from "./bindings.js";
import { contentHash, mintId, searchBody } from "../../util/id.js";

const PHP_KINDS = {
    function_definition: "function",
    method_declaration: "method",
    class_declaration: "class",
    interface_declaration: "interface",
    trait_declaration: "trait",
    enum_declaration: "enum",
};

const PHP_CALL_TYPES = new Set([
    "function_call_expression",
    "member_call_expression",
    "nullsafe_member_call_expression",
    "scoped_call_expression",
    "object_creation_expression",
]);

const PHP_TYPE_KINDS = new Set(["class", "interface", "trait", "enum"]);

function phpUseClauseBinding(clause, prefix) {
    const names = clause.namedChildren.filter((c) => c.type === "name");
    const qualified = clause.namedChildren.find((c) => c.type === "qualified_name");
    let fqn;
    let importedName;
    if (qualified) {
        fqn = qualified.text.replace(/^\\/, "");
        importedName = fqn.replace(/^.*\\/, "");
    }
    else if (names[0]) {
        importedName = names[0].text;
        fqn = prefix ? `${prefix}\\${importedName}` : importedName;
    }
    else {
        return null;
    }
    const alias = qualified && names.length >= 1
        ? names[names.length - 1].text
        : names.length >= 2
            ? names[1].text
            : undefined;
    const local = alias ?? importedName;
    return { local, name: importedName, specifier: fqn };
}

function collectPhpUseDeclaration(decl, out) {
    const prefix = decl.namedChildren.find((c) => c.type === "namespace_name")?.text.replace(/\\$/, "") ?? "";
    const clauses = [];
    for (const child of decl.namedChildren) {
        if (child.type === "namespace_use_clause")
            clauses.push(child);
        if (child.type === "namespace_use_group") {
            for (const c of child.namedChildren) {
                if (c.type === "namespace_use_clause")
                    clauses.push(c);
            }
        }
    }
    for (const clause of clauses) {
        const binding = phpUseClauseBinding(clause, prefix);
        if (binding)
            out.set(binding.local, { name: binding.name, specifier: binding.specifier });
    }
}

function collectPhpImportedSymbols(root) {
    const out = new Map();
    const visitPhpNode = (node) => {
        if (node.type === "namespace_use_declaration") {
            collectPhpUseDeclaration(node, out);
            return;
        }
        for (const child of node.namedChildren)
            visitPhpNode(child);
    };
    visitPhpNode(root);
    return out;
}

const PHP_INCLUDE_EXPR_TYPES = new Set([
    "include_expression",
    "include_once_expression",
    "require_expression",
    "require_once_expression",
]);

function phpIncludeStringSpecifier(node) {
    const stack = [node];
    for (let i = 0; i < stack.length; i++) {
        const cur = stack[i];
        if (cur.type === "string" || cur.type === "encapsed_string") {
            const txt = cur.text.replace(/^['"]|['"]$/g, "").trim();
            if (txt)
                return txt.startsWith("/") ? `.${txt}` : txt;
        }
        for (const c of cur.namedChildren ?? [])
            stack.push(c);
    }
    return null;
}

function phpImportSpecifier(node) {
    if (PHP_INCLUDE_EXPR_TYPES.has(node.type))
        return phpIncludeStringSpecifier(node);
    const q = node.namedChildren.find((c) => c.type === "qualified_name" || c.type === "name");
    if (!q)
        return null;
    const itemName = q.text.replace(/^\\/, "");
    if (node.parent?.type === "namespace_use_group" && node.parent.parent?.type === "namespace_use_declaration") {
        const prefix = node.parent.parent.namedChildren.find((c) => c.type === "namespace_name")?.text.replace(/^\\|\\$/g, "") ?? "";
        if (prefix)
            return `${prefix}\\${itemName}`;
    }
    return itemName;
}

function phpCollectNodeExtras(node, desc, ctx) {
    if (desc.kind !== "method" && desc.kind !== "function")
        return {};
    const boundRet = ctx.bindings.getNodeReturnType?.(node);
    if ((boundRet === "self" || boundRet === "static" || boundRet === "$this") && ctx.enclosingClass) {
        return { returnType: ctx.enclosingClass };
    }
    return {};
}

function describePhp(node, ctx) {
    if (node.type === "anonymous_function" || node.type === "arrow_function") {
        const body = node.childForFieldName("body");
        return { name: phpClosureName(node), kind: "function", headerEnd: body ? body.startIndex : node.endIndex, hashNode: node };
    }
    if (node.type === "anonymous_class") {
        const body = node.childForFieldName("body");
        return { name: "{anonymous}", kind: "class", headerEnd: body ? body.startIndex : node.endIndex, hashNode: node };
    }
    const mapped = ctx.kinds[node.type];
    const name = mapped ? node.childForFieldName("name")?.text : null;
    if (!name)
        return null;
    const kind = mapped === "function" && ctx.enclosingKind === "enum" ? "method" : mapped;
    const body = node.childForFieldName("body");
    return { name, kind, headerEnd: body ? body.startIndex : node.endIndex, hashNode: node };
}

function extractPhpHeritage(node, classId, ctx) {
    const edges = [];
    for (const clause of node.namedChildren) {
        const relation = clause.type === "base_clause" ? "extends" : clause.type === "class_interface_clause" ? "implements" : null;
        if (!relation)
            continue;
        for (const t of clause.namedChildren) {
            if (t.type === "name" || t.type === "qualified_name") {
                const bare = t.text.replace(/^.*\\/, "");
                const imp = t.type === "name" ? ctx.importedSymbols.get(bare) : null;
                edges.push(withSite({
                    source: classId,
                    relation,
                    name: imp ? imp.name : bare,
                    ...(imp?.specifier ? { specifier: imp.specifier } : t.type === "qualified_name" ? { specifier: t.text.replace(/^\\/, "") } : {}),
                    file: ctx.rel,
                }, t));
            }
        }
    }
    return edges;
}

function phpAttributeClassRef(attr, ctx) {
    const nameNode = attr.childForFieldName("name") ??
        attr.namedChildren.find((c) => c.type === "name" || c.type === "qualified_name");
    if (!nameNode)
        return null;
    if (nameNode.type === "qualified_name") {
        const fqn = nameNode.text.replace(/^\\/, "");
        return { name: fqn.replace(/^.*\\/, ""), specifier: fqn };
    }
    const bare = nameNode.text;
    const imported = ctx.importedSymbols.get(bare);
    if (imported)
        return { name: imported.name, specifier: imported.specifier };
    return { name: bare };
}

function phpAttributeReferenceEdges(node, sourceId, ctx) {
    const edges = [];
    for (const child of node.namedChildren) {
        if (child.type !== "attribute_list")
            continue;
        for (const group of child.namedChildren) {
            if (group.type !== "attribute_group")
                continue;
            for (const attr of group.namedChildren) {
                if (attr.type !== "attribute")
                    continue;
                const ref = phpAttributeClassRef(attr, ctx);
                if (ref) {
                    edges.push(withSite({
                        source: sourceId,
                        relation: "references",
                        name: ref.name,
                        ...(ref.specifier ? { specifier: ref.specifier } : {}),
                        file: ctx.rel,
                    }, attr));
                }
            }
        }
    }
    return edges;
}

function phpName(node) {
    if (node.type === "name")
        return node.text;
    if (node.type === "qualified_name")
        return node.text.replace(/^.*\\/, "") || null;
    return null;
}

function phpObjReceiver(obj, depth = 0) {
    if (!obj || depth > 4)
        return undefined;
    if (obj.type === "variable_name")
        return obj.text === "$this" ? "this" : obj.text;
    if (obj.type === "member_access_expression") {
        const inner = phpObjReceiver(obj.childForFieldName("object"), depth + 1);
        const prop = obj.childForFieldName("name")?.text;
        return inner && prop ? `${inner}.${prop}` : undefined;
    }
    return undefined;
}

function phpScopeReceiver(scope) {
    if (!scope)
        return undefined;
    const text = scope.text;
    if (scope.type === "relative_scope" || text === "self" || text === "static" || text === "parent")
        return "self";
    if (scope.type === "name")
        return text;
    if (scope.type === "qualified_name")
        return text.replace(/^.*\\/, "");
    return undefined;
}

function unwrapPhpChainExpr(expr) {
    if (!expr)
        return null;
    if (expr.type === "function_call_expression") {
        const fn = expr.childForFieldName("function");
        const name = fn ? phpName(fn) : null;
        return name ? { name, viaMember: false } : null;
    }
    if (expr.type === "member_call_expression" || expr.type === "nullsafe_member_call_expression") {
        const nameNode = expr.childForFieldName("name");
        const obj = expr.childForFieldName("object");
        return nameNode && obj ? { name: nameNode.text, viaMember: true, receiverExpr: obj } : null;
    }
    if (expr.type === "scoped_call_expression") {
        const nameNode = expr.childForFieldName("name");
        const scope = expr.childForFieldName("scope");
        return nameNode && scope ? { name: nameNode.text, viaMember: true, receiverExpr: scope } : null;
    }
    return null;
}

function unwrapPhpCtorExpr(expr, ctx) {
    if (expr?.type !== "object_creation_expression")
        return null;
    const cls = expr.namedChildren.find((c) => c.type === "name" || c.type === "qualified_name");
    if (cls) {
        const bare = cls.text.replace(/^.*\\/, "");
        if ((bare === "self" || bare === "static") && ctx.enclosingClass)
            return { typeName: ctx.enclosingClass, typeArgs: [] };
        return bare ? { typeName: bare, typeArgs: [] } : null;
    }
    const rel = expr.namedChildren.find((c) => c.type === "relative_scope");
    if (rel && ctx.enclosingClass)
        return { typeName: ctx.enclosingClass, typeArgs: [] };
    return null;
}

function phpReceiverExprName(expr) {
    if (!expr)
        return null;
    if (expr.type === "relative_scope" || expr.text === "self" || expr.text === "static" || expr.text === "parent")
        return "self";
    if (expr.type === "name")
        return expr.text;
    if (expr.type === "qualified_name")
        return expr.text.replace(/^.*\\/, "");
    return phpObjReceiver(expr) ?? null;
}

function phpObjectCreationCallee(node, ctx) {
    const cls = node.namedChildren.find((c) => c.type === "name" || c.type === "qualified_name");
    if (cls) {
        const bare = cls.text.replace(/^.*\\/, "");
        if ((bare === "self" || bare === "static") && ctx.enclosingClass)
            return { name: ctx.enclosingClass, viaMember: false, kinds: ["class"], siteNode: node };
        return bare ? { name: bare, viaMember: false, kinds: ["class"], siteNode: node } : null;
    }
    const rel = node.namedChildren.find((c) => c.type === "relative_scope");
    return rel && ctx.enclosingClass
        ? { name: ctx.enclosingClass, viaMember: false, kinds: ["class"], siteNode: node }
        : null;
}

function phpCalleeName(node, ctx) {
    if (node.type === "object_creation_expression")
        return phpObjectCreationCallee(node, ctx);
    if (node.type === "function_call_expression") {
        const fn = node.childForFieldName("function");
        const name = fn ? phpName(fn) : null;
        return name ? { name, viaMember: false, siteNode: fn ?? node } : null;
    }
    const nameNode = node.childForFieldName("name");
    if (!nameNode)
        return null;
    if (node.type === "scoped_call_expression") {
        const scope = node.childForFieldName("scope");
        return {
            name: nameNode.text,
            viaMember: true,
            receiver: phpScopeReceiver(scope),
            siteNode: nameNode,
            ...(scope?.text === "parent" ? { isSuper: true } : {}),
        };
    }
    const obj = node.childForFieldName("object");
    const receiver = phpObjReceiver(obj);
    if (receiver)
        return { name: nameNode.text, viaMember: true, receiver, siteNode: nameNode };
    const recvChain = obj ? buildRecvChainFromExpr(obj, ctx, phpSpec) : null;
    return { name: nameNode.text, viaMember: true, recvChain: recvChain ?? undefined, siteNode: nameNode };
}

function phpCollapsedEnumName(node) {
    if (node.type !== "ERROR")
        return null;
    if (!node.namedChildren.some((c) => c.type === "enum_case"))
        return null;
    return node.namedChildren.find((c) => c.type === "name")?.text ?? null;
}

function phpCollapsedEnumHold(node) {
    return (node.type === "const_declaration" ||
        node.type === "function_definition" ||
        node.type === "method_declaration" ||
        node.type === "ERROR");
}

function phpCollapsedEnumClose(node) {
    return node.type === "ERROR" && node.text.trim() === "}";
}

function emitPhpCollapsedEnum(name, errorNode, group, ctx, out, edges, minted) {
    const last = group[group.length - 1];
    const id = mintId(`${ctx.rel}#${[...ctx.scope, name].join(".")}`, minted);
    const body = ctx.source.slice(errorNode.startIndex, last.endIndex);
    out.push({
        id,
        name,
        kind: "enum",
        path: ctx.rel,
        span: `L${errorNode.startPosition.row + 1}-L${last.endPosition.row + 1}`,
        signature: `enum ${name}`,
        exported: true,
        origin: "ast",
        body_hash: contentHash(body),
        body_text: searchBody(body),
        summary_state: "pending",
        summary: extractLeadingSummary(ctx.lines, errorNode.startPosition.row, body),
        crux: null,
    });
    edges.push(withSite({ source: ctx.parentId, relation: "contains", targetId: id, file: ctx.rel }, errorNode));
    const childCtx = {
        ...ctx,
        scope: [...ctx.scope, name],
        enclosingKind: "enum",
        parentId: id,
    };
    for (const g of group) {
        if (phpCollapsedEnumClose(g))
            continue;
        if (phpCollapsedEnumName(g)) {
            walkPhpChildren(g.namedChildren, childCtx, out, edges, minted, ctx.walkFn);
            continue;
        }
        ctx.walkFn(g, childCtx, out, edges, minted);
    }
}

function walkPhpChildren(children, ctx, out, edges, minted, walkFn) {
    for (let i = 0; i < children.length;) {
        const n = children[i];
        const enumName = phpCollapsedEnumName(n);
        if (enumName) {
            const group = [n];
            let j = i + 1;
            while (j < children.length && phpCollapsedEnumHold(children[j])) {
                const next = children[j];
                group.push(next);
                j++;
                if (phpCollapsedEnumClose(next))
                    break;
            }
            emitPhpCollapsedEnum(enumName, n, group, ctx, out, edges, minted);
            i = j;
            continue;
        }
        walkFn(n, ctx, out, edges, minted);
        i++;
    }
}

export const phpSpec = {
    kinds: PHP_KINDS,
    callTypes: PHP_CALL_TYPES,
    isTypeDecl: (kind) => PHP_TYPE_KINDS.has(kind),
    describe: describePhp,
    collectImportedSymbols: collectPhpImportedSymbols,
    collectNodeExtras: phpCollectNodeExtras,
    extractHeritage: extractPhpHeritage,
    extractDefEdges: phpAttributeReferenceEdges,
    walkNamedChildren: walkPhpChildren,
    isImport: (node) => (
        node.type === "namespace_use_clause" ||
        node.type === "include_expression" ||
        node.type === "include_once_expression" ||
        node.type === "require_expression" ||
        node.type === "require_once_expression"
    ),
    emitImportEdges: (node, ctx, edges) => {
        const spec = phpImportSpecifier(node);
        if (spec)
            edges.push(withSite({ source: ctx.rel, relation: "imports", specifier: spec, file: ctx.rel }, node));
    },
    emitSpecialStatementEdges: (node, ctx, edges) => {
        if (node.type === "include_expression" || node.type === "include_once_expression" ||
            node.type === "require_expression" || node.type === "require_once_expression") {
            const spec = phpImportSpecifier(node);
            if (spec)
                edges.push(withSite({ source: ctx.rel, relation: "imports", specifier: spec, file: ctx.rel }, node));
            return true;
        }
        return false;
    },
    handleCustomWalk: (node, ctx, _out, edges) => {
        if (node.type === "use_declaration") {
            for (const t of node.namedChildren) {
                if (t.type === "name" || t.type === "qualified_name") {
                    edges.push(withSite({ source: ctx.parentId, relation: "implements", name: t.text.replace(/^.*\\/, ""), file: ctx.rel }, t));
                }
            }
            return true;
        }
        return false;
    },
    calleeName: phpCalleeName,
    unwrapChainExpr: unwrapPhpChainExpr,
    unwrapCtorExpr: unwrapPhpCtorExpr,
    receiverExprName: phpReceiverExprName,
    firstClassSuperName: (node) => {
        const bc = node.namedChildren.find((c) => c.type === "base_clause")?.namedChildren[0];
        return bc ? bc.text.replace(/^.*\\/, "") : null;
    },
};
