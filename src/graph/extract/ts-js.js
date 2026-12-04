/**
 * TypeScript / JavaScript / TSX / JSX depth-tier extraction module.
 */
import {
    DEF_KIND,
    buildRecvChainFromExpr,
    resolveCallFactoryMeta,
    resolveCallNamespaceMeta,
    resolveReceiverType,
    resolveReceiverTypeArgs,
    withSite,
} from "./core.js";
import { resolveRecvFactory } from "./bindings.js";
import { tsDefaultExported } from "./visibility.js";

const TS_KINDS = {
    class_declaration: "class",
    abstract_class_declaration: "class",
    function_declaration: "function",
    generator_function_declaration: "function",
    function_signature: "function",
    method_definition: "method",
    method_signature: "method",
    abstract_method_signature: "method",
    interface_declaration: "interface",
    type_alias_declaration: "type",
    enum_declaration: "enum",
    internal_module: "module",
    module_declaration: "module",
};

const TS_CALL_TYPES = new Set(["call_expression", "new_expression"]);

const FUNCTION_VALUE_TYPES = new Set([
    "arrow_function",
    "function",
    "function_expression",
    "generator_function",
]);

const TS_TYPE_KINDS = new Set(["class", "interface", "struct"]);

function unwrapExpr(node) {
    let cur = node;
    while (cur && (
        cur.type === "await_expression" ||
        cur.type === "parenthesized_expression" ||
        cur.type === "as_expression" ||
        cur.type === "satisfies_expression" ||
        cur.type === "type_assertion" ||
        cur.type === "non_null_expression"
    )) {
        cur = cur.childForFieldName("expression") ?? cur.namedChildren[0] ?? null;
    }
    return cur;
}

function tsTypeNameAndArgs(typeNode, aliases) {
    if (!typeNode)
        return null;
    if (typeNode.type === "type_annotation" || typeNode.type === "parenthesized_type")
        return tsTypeNameAndArgs(typeNode.namedChildren[0] ?? null, aliases);
    if (typeNode.type === "type_identifier") {
        const name = aliases?.get(typeNode.text) ?? typeNode.text;
        return { typeName: name, typeArgs: [] };
    }
    if (typeNode.type === "nested_type_identifier") {
        const tail = typeNode.namedChildren.findLast((c) => c.type === "type_identifier")?.text;
        return tail ? { typeName: aliases?.get(tail) ?? tail, typeArgs: [] } : null;
    }
    if (typeNode.type === "generic_type") {
        const baseNode = typeNode.childForFieldName("name");
        const baseName = baseNode?.type === "nested_type_identifier"
            ? baseNode.namedChildren.findLast((c) => c.type === "type_identifier")?.text
            : baseNode?.text;
        if (!baseName)
            return null;
        const argsNode = typeNode.childForFieldName("type_arguments");
        const typeArgs = [];
        for (const arg of argsNode?.namedChildren ?? []) {
            const parsed = tsTypeNameAndArgs(arg, aliases);
            if (parsed?.typeName)
                typeArgs.push(parsed.typeName);
        }
        return { typeName: aliases?.get(baseName) ?? baseName, typeArgs };
    }
    return null;
}

function tsNewTypeNameAndArgs(value, aliases) {
    const rhs = unwrapExpr(value);
    if (rhs?.type !== "new_expression")
        return null;
    const ctor = rhs.childForFieldName("constructor");
    let typeName = null;
    if (ctor?.type === "identifier")
        typeName = aliases?.get(ctor.text) ?? ctor.text;
    else if (ctor?.type === "member_expression")
        typeName = ctor.childForFieldName("property")?.text ?? null;
    if (!typeName)
        return null;
    const argsNode = rhs.childForFieldName("type_arguments") ?? rhs.namedChildren.find((c) => c.type === "type_arguments");
    const typeArgs = [];
    for (const arg of argsNode?.namedChildren ?? []) {
        const parsed = tsTypeNameAndArgs(arg, aliases);
        if (parsed?.typeName)
            typeArgs.push(parsed.typeName);
    }
    return { typeName, typeArgs };
}

function tsInferReturnTypeFromBody(bodyNode, enclosingClass, aliases) {
    if (!bodyNode)
        return null;
    const found = new Set();
    const visit = (n) => {
        if (!n)
            return;
        if (FUNCTION_VALUE_TYPES.has(n.type) || n.type === "function_declaration" || n.type === "generator_function_declaration" || n.type === "class_declaration")
            return;
        if (n.type === "return_statement") {
            const retExpr = unwrapExpr(n.namedChildren[0]);
            if (retExpr?.type === "this" && enclosingClass) {
                found.add(enclosingClass);
            }
            else if (retExpr?.type === "new_expression") {
                const nt = tsNewTypeNameAndArgs(retExpr, aliases);
                if (nt?.typeName)
                    found.add(nt.typeName);
            }
            return;
        }
        for (const c of n.namedChildren ?? [])
            visit(c);
    };
    visit(bodyNode);
    return found.size === 1 ? [...found][0] : null;
}

function tsDefName(node) {
    if (TS_KINDS[node.type])
        return node.childForFieldName("name")?.text ?? null;
    if ((node.type === "variable_declarator" || node.type === "public_field_definition") &&
        FUNCTION_VALUE_TYPES.has(node.childForFieldName("value")?.type)) {
        return node.childForFieldName("name")?.text ?? null;
    }
    return null;
}

function recordTsVarDeclaratorExtras(node, scopePath, enclosingClass, ctx, state) {
    const nameNode = node.childForFieldName("name");
    const val = node.childForFieldName("value");
    if (nameNode?.type !== "identifier" || (val && FUNCTION_VALUE_TYPES.has(val.type)))
        return;
    const ann = tsTypeNameAndArgs(node.childForFieldName("type"), state.aliases);
    const newInfo = tsNewTypeNameAndArgs(val, state.aliases);
    const args = ann?.typeArgs?.length ? ann.typeArgs : newInfo?.typeArgs;
    if (args?.length)
        state.varTypeArgs.set(`${scopePath}|${nameNode.text}`, args);
    const unwrapped = val ? unwrapExpr(val) : null;
    if (unwrapped?.type !== "call_expression")
        return;
    const ch = buildRecvChainFromExpr(unwrapped, {
        ...ctx,
        scope: scopePath ? scopePath.split(".") : [],
        enclosingClass,
        varTypeArgs: state.varTypeArgs,
        extraReturnTypes: state.extraReturnTypes,
        varRecvChains: state.varRecvChains,
    }, tsJsSpec);
    if (ch)
        state.varRecvChains.set(`${scopePath}|${nameNode.text}`, ch);
}

function recordTsParamAndFieldExtras(node, scopePath, enclosingClass, state) {
    if (node.type === "required_parameter" || node.type === "optional_parameter") {
        let pat = node.childForFieldName("pattern");
        if (pat?.type === "assignment_pattern")
            pat = pat.childForFieldName("left");
        if (pat?.type !== "identifier")
            return;
        const ann = tsTypeNameAndArgs(node.childForFieldName("type"), state.aliases);
        if (ann?.typeArgs?.length)
            state.varTypeArgs.set(`${scopePath}|${pat.text}`, ann.typeArgs);
        return;
    }
    if (node.type !== "public_field_definition" || !enclosingClass)
        return;
    const fname = node.childForFieldName("name")?.text;
    const val = node.childForFieldName("value");
    if (!fname || (val && FUNCTION_VALUE_TYPES.has(val.type)))
        return;
    const ann = tsTypeNameAndArgs(node.childForFieldName("type"), state.aliases);
    const newInfo = tsNewTypeNameAndArgs(val, state.aliases);
    const args = ann?.typeArgs?.length ? ann.typeArgs : newInfo?.typeArgs;
    if (!args?.length)
        return;
    state.varTypeArgs.set(`${scopePath}|this.${fname}`, args);
    state.varTypeArgs.set(`${scopePath}|${enclosingClass}.${fname}`, args);
}

function recordTsFnReturnExtra(node, enclosingClass, ctx, state) {
    const fnName = node.childForFieldName("name")?.text;
    const existingRet = ctx.bindings.getNodeReturnType?.(node);
    if (!fnName || (existingRet && existingRet !== "this"))
        return;
    const retNode = node.childForFieldName("return_type");
    const isThisType = retNode?.namedChildren?.[0]?.type === "this_type" || retNode?.text?.replace(/^:\s*/, "").trim() === "this";
    const inferred = isThisType && enclosingClass
        ? enclosingClass
        : tsInferReturnTypeFromBody(node.childForFieldName("body"), enclosingClass, state.aliases);
    if (inferred && !enclosingClass)
        state.extraReturnTypes.set(fnName, inferred);
}

const TS_FN_DECL_TYPES = new Set(["function_declaration", "generator_function_declaration", "method_definition"]);

function visitTsExtrasNode(node, scopePath, enclosingClass, ctx, state) {
    if (node.type === "variable_declarator")
        recordTsVarDeclaratorExtras(node, scopePath, enclosingClass, ctx, state);
    else if (node.type === "required_parameter" || node.type === "optional_parameter" || node.type === "public_field_definition")
        recordTsParamAndFieldExtras(node, scopePath, enclosingClass, state);
    else if (TS_FN_DECL_TYPES.has(node.type))
        recordTsFnReturnExtra(node, enclosingClass, ctx, state);

    const dn = tsDefName(node);
    const nextScope = dn ? (scopePath ? `${scopePath}.${dn}` : dn) : scopePath;
    const nextCls = (node.type === "class_declaration" || node.type === "abstract_class_declaration")
        ? (dn ?? enclosingClass)
        : enclosingClass;
    for (const c of node.namedChildren ?? [])
        visitTsExtrasNode(c, nextScope, nextCls, ctx, state);
}

function collectTsExtras(root, ctx) {
    const aliases = new Map();
    for (const [local, imp] of ctx.importedSymbols) {
        if (!imp.isDefault && !imp.isNamespace && imp.name && local !== imp.name)
            aliases.set(local, imp.name);
    }
    const state = {
        varTypeArgs: new Map(),
        extraReturnTypes: new Map(),
        varRecvChains: new Map(),
        aliases,
    };
    visitTsExtrasNode(root, "", null, ctx, state);
    return { varTypeArgs: state.varTypeArgs, extraReturnTypes: state.extraReturnTypes, varRecvChains: state.varRecvChains };
}

function collectTsTypeParamsList(node) {
    const tp = node.childForFieldName("type_parameters") ?? node.namedChildren.find((c) => c.type === "type_parameters");
    if (!tp)
        return null;
    const typeParams = [];
    for (const p of tp.namedChildren ?? []) {
        if (p.type !== "type_parameter")
            continue;
        const tn = p.childForFieldName("name")?.text ?? p.namedChildren.find((c) => c.type === "type_identifier")?.text;
        if (tn)
            typeParams.push(tn);
    }
    return typeParams.length > 0 ? typeParams : null;
}

function resolveTsExtraFnNode(node, desc) {
    if (desc.kind !== DEF_KIND.FUNCTION && desc.kind !== DEF_KIND.METHOD)
        return null;
    if (FUNCTION_VALUE_TYPES.has(node.type))
        return node;
    if (node.type === "variable_declarator" || node.type === "public_field_definition")
        return node.childForFieldName("value");
    return node;
}

function tsCollectNodeExtras(node, desc, ctx) {
    const extras = {};
    const typeParams = collectTsTypeParamsList(node);
    if (typeParams)
        extras.typeParams = typeParams;
    const boundRet = ctx.bindings.getNodeReturnType?.(node);
    const fnNode = !boundRet || boundRet === "this" ? resolveTsExtraFnNode(node, desc) : null;
    if (!fnNode)
        return extras;
    const retNode = fnNode.childForFieldName("return_type");
    const isThisAnn = retNode?.namedChildren?.[0]?.type === "this_type" ||
        retNode?.text?.replace(/^:\s*/, "").trim() === "this";
    if (isThisAnn && ctx.enclosingClass) {
        extras.returnType = ctx.enclosingClass;
    }
    else if (!boundRet) {
        const inferred = tsInferReturnTypeFromBody(fnNode.childForFieldName("body"), ctx.enclosingClass, null);
        if (inferred)
            extras.returnType = inferred;
    }
    return extras;
}

function isTsStatementTypeKeyword(node, keyword) {
    const trimmed = node.text.trim();
    const re = keyword === "import" ? /^import\s+type\b/ : /^export\s+type\b/;
    if (re.test(trimmed))
        return true;
    return Boolean(node.children?.some((c) => !c.isNamed && c.type === "type"));
}

function isTsTypeSpecifier(spec) {
    if (spec.children?.some((c) => !c.isNamed && c.type === "type"))
        return true;
    return /^type\s+(?!as\b)/.test(spec.text.trim());
}

function isTsTypeOnlyImport(node) {
    if (isTsStatementTypeKeyword(node, "import"))
        return true;
    const clause = node.namedChildren.find((c) => c.type === "import_clause");
    if (!clause)
        return false;
    if (clause.namedChildren.some((c) => c.type === "identifier" || c.type === "namespace_import"))
        return false;
    const named = clause.namedChildren.find((c) => c.type === "named_imports");
    if (!named)
        return false;
    const specs = named.namedChildren.filter((c) => c.type === "import_specifier");
    return specs.length > 0 && specs.every((s) => isTsTypeSpecifier(s));
}

function tsImportSpecifier(node) {
    if (node.type === "import_alias") {
        const str = node.namedChildren.find((c) => c.type === "import_require_clause")?.namedChildren.find((c) => c.type === "string");
        if (!str)
            return null;
        return str.namedChildren.find((c) => c.type === "string_fragment")?.text ?? str.text.replace(/^['"]|['"]$/g, "");
    }
    const str = node.namedChildren.find((c) => c.type === "string");
    if (!str)
        return null;
    const frag = str.namedChildren.find((c) => c.type === "string_fragment");
    return frag?.text ?? str.text.replace(/^['"]|['"]$/g, "");
}

function tsStringArgText(argNode) {
    if (!argNode || argNode.type !== "string")
        return null;
    const frag = argNode.namedChildren.find((c) => c.type === "string_fragment");
    return frag?.text ?? argNode.text.replace(/^['"]|['"]$/g, "");
}

function extractMetaUrlSpecifier(expr) {
    if (!expr)
        return null;
    let target = expr;
    if (target.type === "member_expression") {
        const prop = target.childForFieldName("property");
        if (prop?.text === "href")
            target = target.childForFieldName("object");
        else
            return null;
    }
    if (target?.type !== "new_expression")
        return null;
    const ctor = target.childForFieldName("constructor");
    if (ctor?.type !== "identifier" || ctor.text !== "URL")
        return null;
    const args = target.childForFieldName("arguments")?.namedChildren ?? [];
    if (args.length < 2)
        return null;
    const rawSpec = tsStringArgText(args[0]);
    if (!rawSpec || !(rawSpec.startsWith("./") || rawSpec.startsWith("../")))
        return null;
    const baseExpr = args[1]?.text?.replace(/\s+/g, "") ?? "";
    if (baseExpr !== "import.meta.url")
        return null;
    return { spec: rawSpec, siteNode: args[0] };
}

function isParentModuleLoaderForUrl(urlNode) {
    let expr = urlNode;
    if (expr.parent?.type === "member_expression" && expr.parent.childForFieldName("object")?.id === expr.id) {
        const prop = expr.parent.childForFieldName("property");
        if (prop?.text === "href")
            expr = expr.parent;
    }
    const parent = expr.parent;
    if (!parent || parent.type !== "arguments")
        return false;
    const callOrNew = parent.parent;
    if (!callOrNew)
        return false;
    if (callOrNew.type === "new_expression") {
        const ctor = callOrNew.childForFieldName("constructor");
        return ctor?.type === "identifier" && (ctor.text === "Worker" || ctor.text === "SharedWorker");
    }
    if (callOrNew.type === "call_expression") {
        const fn = callOrNew.childForFieldName("function");
        return Boolean(fn && (fn.type === "import" || fn.text === "import"));
    }
    return false;
}

function tsCallImportSpecifier(node) {
    const fn = node.childForFieldName("function");
    if (!fn)
        return null;
    const isRequire = fn.type === "identifier" && fn.text === "require";
    const isDynamicImport = fn.type === "import" || fn.text === "import";
    const fnText = fn.type === "member_expression" ? fn.text.replace(/\s+/g, "") : "";
    const isResolveCall = fnText === "require.resolve" || fnText === "import.meta.resolve";
    if (!isRequire && !isDynamicImport && !isResolveCall)
        return null;
    const args = node.childForFieldName("arguments");
    const firstArg = args?.namedChildren[0];
    const strSpec = tsStringArgText(firstArg);
    if (strSpec)
        return strSpec;
    if (isDynamicImport)
        return extractMetaUrlSpecifier(firstArg)?.spec ?? null;
    return null;
}

function unwrapCallExpression(node) {
    if (!node)
        return null;
    if (node.type === "call_expression")
        return node;
    if (node.type === "await_expression") {
        const inner = node.namedChildren[0];
        if (inner?.type === "call_expression")
            return inner;
    }
    return null;
}

export function isRequireDeclarator(node) {
    if (node.type !== "variable_declarator")
        return false;
    const call = unwrapCallExpression(node.childForFieldName("value"));
    return Boolean(call && tsCallImportSpecifier(call));
}

function collectTsImportBindings(node, specifier, out, stmtTypeOnly = false) {
    if (node.type === "import_clause") {
        const defId = node.namedChildren.find((c) => c.type === "identifier");
        if (defId) {
            out.set(defId.text, {
                name: "default",
                local: defId.text,
                specifier,
                isDefault: true,
                ...(stmtTypeOnly ? { typeOnly: true } : {}),
            });
        }
        const nsImport = node.namedChildren.find((c) => c.type === "namespace_import");
        const nsId = nsImport?.namedChildren.find((c) => c.type === "identifier");
        if (nsId) {
            out.set(nsId.text, {
                local: nsId.text,
                specifier,
                isNamespace: true,
                ...(stmtTypeOnly ? { typeOnly: true } : {}),
            });
        }
    }
    if (node.type === "import_specifier") {
        const name = node.childForFieldName("name")?.text;
        const local = node.childForFieldName("alias")?.text ?? name;
        const typeOnly = stmtTypeOnly || isTsTypeSpecifier(node);
        if (name && local) {
            out.set(local, {
                name,
                specifier,
                ...(typeOnly ? { typeOnly: true } : {}),
            });
        }
        return;
    }
    for (const child of node.namedChildren)
        collectTsImportBindings(child, specifier, out, stmtTypeOnly);
}

function collectTsObjectRequireProps(nameNode, specifier, out) {
    for (const prop of nameNode.namedChildren) {
        if (prop.type === "shorthand_property_identifier_pattern" || prop.type === "shorthand_property_identifier") {
            out.set(prop.text, { name: prop.text, specifier });
        }
        else if (prop.type === "object_assignment_pattern") {
            const left = prop.childForFieldName("left");
            if (left?.text)
                out.set(left.text, { name: left.text, specifier });
        }
        else if (prop.type === "pair_pattern") {
            const key = prop.childForFieldName("key")?.text;
            const val = prop.childForFieldName("value");
            const local = (val?.type === "identifier" ? val.text : val?.childForFieldName("left")?.text) ?? key;
            if (key && local)
                out.set(local, { name: key, specifier });
        }
    }
}

function collectTsRequireBindings(node, out) {
    let value = node.childForFieldName("value");
    let memberProp = null;
    if (value?.type === "member_expression") {
        memberProp = value.childForFieldName("property")?.text ?? null;
        value = value.childForFieldName("object");
    }
    const call = unwrapCallExpression(value);
    const specifier = call ? tsCallImportSpecifier(call) : null;
    const nameNode = specifier ? node.childForFieldName("name") : null;
    if (!nameNode)
        return;
    if (nameNode.type === "identifier") {
        if (memberProp)
            out.set(nameNode.text, { name: memberProp, local: nameNode.text, specifier });
        else
            out.set(nameNode.text, { name: "default", local: nameNode.text, specifier, isDefault: true });
        return;
    }
    if (nameNode.type === "object_pattern" && !memberProp)
        collectTsObjectRequireProps(nameNode, specifier, out);
}

function collectTsImportedSymbols(root) {
    const out = new Map();
    const visitImportNode = (node) => {
        if (node.type === "import_statement") {
            const specifier = tsImportSpecifier(node);
            if (!specifier)
                return;
            const stmtTypeOnly = isTsStatementTypeKeyword(node, "import");
            collectTsImportBindings(node, specifier, out, stmtTypeOnly);
            return;
        }
        if (node.type === "import_alias") {
            const alias = node.namedChildren[0]?.type === "identifier" ? node.namedChildren[0].text : null;
            const reqClause = node.namedChildren.find((c) => c.type === "import_require_clause");
            const str = reqClause?.namedChildren.find((c) => c.type === "string");
            const spec = str ? (str.namedChildren.find((c) => c.type === "string_fragment")?.text ?? str.text.replace(/^['"]|['"]$/g, "")) : null;
            if (alias && spec)
                out.set(alias, { name: "default", local: alias, specifier: spec, isDefault: true });
            return;
        }
        if (node.type === "variable_declarator") {
            collectTsRequireBindings(node, out);
        }
        for (const child of node.namedChildren)
            visitImportNode(child);
    };
    visitImportNode(root);
    return out;
}

function unwrapTsReactHocFn(value) {
    if (!value)
        return null;
    if (FUNCTION_VALUE_TYPES.has(value.type))
        return value;
    if (value.type !== "call_expression")
        return null;
    const fn = value.childForFieldName("function");
    const fnName = fn?.type === "identifier"
        ? fn.text
        : fn?.type === "member_expression" ? fn.childForFieldName("property")?.text : null;
    if (fnName !== "memo" && fnName !== "forwardRef")
        return null;
    const firstArg = value.childForFieldName("arguments")?.namedChildren[0];
    return firstArg && FUNCTION_VALUE_TYPES.has(firstArg.type) ? firstArg : unwrapTsReactHocFn(firstArg);
}

function describeTsDefaultExport(node) {
    const isFnOrClass = FUNCTION_VALUE_TYPES.has(node.type) ||
        node.type === "function_declaration" ||
        node.type === "generator_function_declaration" ||
        node.type === "class_declaration" ||
        node.type === "abstract_class_declaration";
    if (!isFnOrClass || node.childForFieldName("name") || node.parent?.type !== "export_statement")
        return null;
    if (!node.parent.children.some((c) => c.type === "default"))
        return null;
    const isClass = node.type === "class_declaration" || node.type === "abstract_class_declaration";
    const body = node.childForFieldName("body");
    return { name: "default", kind: isClass ? "class" : "function", headerEnd: body ? body.startIndex : node.endIndex, hashNode: node };
}

function describeTsVarDeclarator(node) {
    const value = node.childForFieldName("value");
    const fnVal = unwrapTsReactHocFn(value);
    const name = fnVal ? node.childForFieldName("name")?.text : null;
    if (name && fnVal) {
        const vbody = fnVal.childForFieldName("body");
        return { name, kind: "function", headerEnd: vbody ? vbody.startIndex : node.endIndex, hashNode: node };
    }
    const declName = node.childForFieldName("name")?.text;
    const expStmt = node.parent?.parent;
    const reqCall = value ? unwrapCallExpression(value) : null;
    if (declName && expStmt?.type === "export_statement" && (!reqCall || !tsCallImportSpecifier(reqCall))) {
        return {
            name: declName,
            kind: /^[A-Z][A-Z0-9_]*$/.test(declName) ? "constant" : "variable",
            headerEnd: value ? value.startIndex : node.endIndex,
            hashNode: node,
            exported: true,
        };
    }
    return null;
}

function describeTsPublicField(node, ctx) {
    const value = node.childForFieldName("value");
    const name = node.childForFieldName("name")?.text;
    if (!name)
        return null;
    if (value && FUNCTION_VALUE_TYPES.has(value.type)) {
        const vbody = value.childForFieldName("body");
        return { name, kind: "method", headerEnd: vbody ? vbody.startIndex : node.endIndex, hashNode: node };
    }
    if (ctx.enclosingClass && (value || node.childForFieldName("type"))) {
        return { name, kind: "field", headerEnd: value ? value.startIndex : node.endIndex, hashNode: node, owner: ctx.enclosingClass };
    }
    return null;
}

const TS_MODULE_EXPORT_RHS_TYPES = new Set([
    ...FUNCTION_VALUE_TYPES,
    "class",
    "class_declaration",
    "function_declaration",
    "generator_function_declaration",
]);

function describeTsModuleExportsAssign(node, right) {
    if (!TS_MODULE_EXPORT_RHS_TYPES.has(right.type))
        return null;
    const isClass = right.type === "class" || right.type === "class_declaration";
    const rName = right.childForFieldName("name")?.text;
    const vbody = right.childForFieldName("body");
    return {
        name: rName || "default",
        kind: isClass ? "class" : "function",
        headerEnd: vbody ? vbody.startIndex : node.endIndex,
        hashNode: node,
        isDefaultExport: true,
    };
}

function describeTsExportOrMethodAssign(node, ctx) {
    const left = node.childForFieldName("left");
    const right = node.childForFieldName("right");
    if (left?.type !== "member_expression" || !right)
        return null;
    if (left.text === "module.exports")
        return describeTsModuleExportsAssign(node, right);
    const prop = left.childForFieldName("property")?.text;
    if (!prop || prop === "exports" || !/^[A-Za-z_$][\w$]*$/.test(prop))
        return null;
    const objText = left.childForFieldName("object")?.text;
    const isDirectExportAssign = objText === "exports" || objText === "module.exports";
    if (!FUNCTION_VALUE_TYPES.has(right.type)) {
        if (isDirectExportAssign && ctx.enclosingKind === null && right.type !== "call_expression") {
            return {
                name: prop,
                kind: /^[A-Z][A-Z0-9_]*$/.test(prop) ? "constant" : "variable",
                headerEnd: right.startIndex,
                hashNode: node,
                exported: true,
            };
        }
        return null;
    }
    const rawOwner = objText && !isDirectExportAssign && objText !== "this"
        ? objText.replace(/^(?:module\.)?exports\./, "").replace(/\.prototype$/, "")
        : undefined;
    const owner = rawOwner && rawOwner !== "exports" && rawOwner !== "module" ? rawOwner : undefined;
    const vbody = right.childForFieldName("body");
    return {
        name: prop,
        ...(owner && /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(owner) ? { idName: `${owner}.${prop}`, owner, kind: "method" } : { kind: "function" }),
        headerEnd: vbody ? vbody.startIndex : node.endIndex,
        hashNode: node,
    };
}

function describeTsAssignedFn(node, ctx) {
    if (node.type === "variable_declarator")
        return describeTsVarDeclarator(node);
    if (node.type === "public_field_definition")
        return describeTsPublicField(node, ctx);
    if (node.type === "assignment_expression")
        return describeTsExportOrMethodAssign(node, ctx);
    return null;
}

function describeTsCliCommandAction(node, ctx) {
    if (node.type !== "call_expression" || node.parent?.type !== "expression_statement" || ctx.scope.length !== 0)
        return null;
    const outerFn = node.childForFieldName("function");
    const outerProp = outerFn?.type === "member_expression" ? outerFn.childForFieldName("property")?.text : null;
    if (outerProp !== "action" && outerProp !== "handler")
        return null;
    const actionCb = node.childForFieldName("arguments")?.namedChildren.find((c) => FUNCTION_VALUE_TYPES.has(c.type));
    if (!actionCb)
        return null;
    let cur = outerFn.childForFieldName("object");
    let cmdName = null;
    while (cur?.type === "call_expression") {
        const m = cur.childForFieldName("function");
        if (m?.type === "member_expression" && m.childForFieldName("property")?.text === "command") {
            const firstArg = cur.childForFieldName("arguments")?.namedChildren[0];
            if (firstArg?.type === "string") {
                const rawCmd = firstArg.text.replace(/^['"`]|['"`]$/g, "").trim();
                cmdName = /^([A-Za-z][\w-]*)/.exec(rawCmd)?.[1] ?? null;
            }
            break;
        }
        cur = m?.type === "member_expression" ? m.childForFieldName("object") : null;
    }
    if (!cmdName)
        return null;
    const vbody = actionCb.childForFieldName("body");
    return {
        name: cmdName,
        idName: `Command.${cmdName}`,
        owner: "Command",
        kind: "method",
        headerEnd: vbody ? vbody.startIndex : node.endIndex,
        hashNode: node,
    };
}

function describeTs(node, ctx) {
    const special = describeTsDefaultExport(node) ?? describeTsAssignedFn(node, ctx) ?? describeTsCliCommandAction(node, ctx);
    if (special)
        return special;
    if (node.type === "function_signature") {
        const inAmbient = ctx.rel.endsWith(".d.ts") || node.parent?.type === "ambient_declaration" || ctx.enclosingKind === "module";
        if (!inAmbient)
            return null;
    }
    const mapped = ctx.kinds[node.type];
    const name = mapped ? node.childForFieldName("name")?.text : null;
    if (!name)
        return null;
    const body = node.childForFieldName("body") ?? (node.type === "type_alias_declaration" ? node.childForFieldName("value") : null);
    return { name, kind: mapped, headerEnd: body ? body.startIndex : node.endIndex, hashNode: node };
}

function tsHeritageTargetName(t) {
    const nameNode = t.type === "generic_type" ? t.childForFieldName("name") : t;
    if (nameNode?.type === "identifier" || nameNode?.type === "type_identifier")
        return nameNode.text;
    if (nameNode?.type === "member_expression")
        return nameNode.childForFieldName("property")?.text ?? null;
    if (nameNode?.type === "nested_type_identifier")
        return nameNode.namedChildren.findLast((c) => c.type === "type_identifier")?.text ?? null;
    return null;
}

function extractTsHeritageEdges(node, classId, ctx) {
    const edges = [];
    const heritage = node.namedChildren.find((c) => c.type === "class_heritage");
    const directExtends = node.namedChildren.find((c) => c.type === "extends_type_clause");
    const clauses = [...(heritage?.namedChildren ?? []), ...(directExtends ? [directExtends] : [])];
    for (const clause of clauses) {
        const relation = clause.type === "implements_clause" ? "implements" : (clause.type === "extends_clause" || clause.type === "extends_type_clause") ? "extends" : null;
        if (!relation)
            continue;
        for (const t of clause.namedChildren) {
            const name = tsHeritageTargetName(t);
            if (name)
                edges.push(withSite({ source: classId, relation, name, file: ctx.rel }, t));
        }
    }
    return edges;
}

function tsDecoratorReferenceEdges(node, sourceId, ctx) {
    const edges = [];
    const decorators = [];
    for (const c of node.namedChildren) {
        if (c.type === "decorator")
            decorators.push(c);
    }
    if (node.parent?.type === "export_statement") {
        for (const c of node.parent.namedChildren) {
            if (c.type === "decorator")
                decorators.push(c);
        }
    }
    for (let prev = node.previousNamedSibling; prev?.type === "decorator"; prev = prev.previousNamedSibling)
        decorators.push(prev);
    for (const c of decorators) {
        const expr = c.namedChildren[0];
        const fn = expr?.type === "call_expression" ? expr.childForFieldName("function") : expr;
        const name = fn?.type === "identifier"
            ? fn.text
            : fn?.type === "member_expression" ? fn.childForFieldName("property")?.text : null;
        if (name) {
            const imp = ctx.importedSymbols.get(name);
            edges.push(withSite({
                source: sourceId,
                relation: "references",
                name: imp ? (imp.isDefault ? name : imp.name) : name,
                ...(imp?.specifier ? { specifier: imp.specifier } : {}),
                file: ctx.rel,
            }, c));
        }
    }
    return edges;
}

function memberCallReceiver(fn) {
    const step = (cur, depth) => {
        if (!cur || depth > 4)
            return undefined;
        if (cur.type === "this")
            return "this";
        if (cur.type === "super")
            return "super";
        if (cur.type === "identifier")
            return cur.text;
        if (cur.type === "member_expression") {
            const inner = step(cur.childForFieldName("object"), depth + 1);
            const prop = cur.childForFieldName("property");
            return inner && prop ? `${inner}.${prop.text}` : undefined;
        }
        return undefined;
    };
    return step(fn.childForFieldName("object"), 0);
}

function unwrapTsChainExpr(expr) {
    const cur = unwrapExpr(expr);
    if (!cur || cur.type !== "call_expression")
        return null;
    const fn = cur.childForFieldName("function");
    if (!fn)
        return null;
    if (fn.type === "identifier")
        return { name: fn.text, viaMember: false };
    if (fn.type === "member_expression") {
        const prop = fn.childForFieldName("property") ?? fn.namedChildren.at(-1);
        const obj = fn.childForFieldName("object");
        return prop && obj ? { name: prop.text, viaMember: true, receiverExpr: obj } : null;
    }
    return null;
}

function unwrapTsCtorExpr(expr, ctx) {
    const nt = tsNewTypeNameAndArgs(expr, null);
    if (!nt?.typeName)
        return null;
    const imp = ctx.importedSymbols.get(nt.typeName);
    return {
        typeName: imp ? (imp.isDefault ? nt.typeName : imp.name) : nt.typeName,
        typeArgs: nt.typeArgs,
    };
}

function tsReceiverExprName(expr) {
    const cur = unwrapExpr(expr);
    if (!cur)
        return null;
    if (cur.type === "this")
        return "this";
    if (cur.type === "super")
        return "super";
    if (cur.type === "identifier")
        return cur.text;
    if (cur.type === "member_expression") {
        const inner = tsReceiverExprName(cur.childForFieldName("object"));
        const prop = cur.childForFieldName("property")?.text;
        return inner && prop ? `${inner}.${prop}` : null;
    }
    return null;
}

function tsCalleeName(node, ctx) {
    if (node.type === "new_expression") {
        const ctor = node.childForFieldName("constructor");
        if (ctor?.type === "identifier")
            return { name: ctor.text, viaMember: false, kinds: ["class", "function"], siteNode: ctor };
        if (ctor?.type === "member_expression") {
            const prop = ctor.childForFieldName("property");
            return prop
                ? { name: prop.text, viaMember: true, receiver: memberCallReceiver(ctor), kinds: ["class", "function"], siteNode: prop }
                : null;
        }
        return null;
    }
    const fn = node.childForFieldName("function");
    if (!fn)
        return null;
    if (fn.type === "identifier")
        return { name: fn.text, viaMember: false, siteNode: fn };
    if (fn.type === "member_expression") {
        const p = fn.childForFieldName("property") ?? fn.namedChildren.at(-1);
        if (!p)
            return null;
        const obj = fn.childForFieldName("object");
        const receiver = memberCallReceiver(fn);
        if (receiver) {
            return {
                name: p.text,
                viaMember: true,
                receiver,
                siteNode: p,
                ...(receiver === "super" ? { isSuper: true } : {}),
            };
        }
        const recvChain = obj ? buildRecvChainFromExpr(obj, ctx, tsJsSpec) : null;
        return { name: p.text, viaMember: true, recvChain: recvChain ?? undefined, siteNode: p };
    }
    return null;
}

function emitTsExternalExportEdges(node, spec, exportClause, specifiers, isExportType, ctx, edges) {
    const allSpecsTypeOnly = specifiers.length > 0 && specifiers.every((s) => isTsTypeSpecifier(s));
    const importTypeOnly = isExportType || allSpecsTypeOnly;
    edges.push(withSite({ source: ctx.rel, relation: "imports", specifier: spec, file: ctx.rel, ...(importTypeOnly ? { typeOnly: true } : {}) }, node));
    if (exportClause) {
        for (const s of specifiers) {
            const orig = s.childForFieldName("name")?.text;
            const alias = s.childForFieldName("alias")?.text;
            const specTypeOnly = isExportType || isTsTypeSpecifier(s);
            if (orig) {
                edges.push(withSite({
                    source: ctx.rel,
                    relation: "reexports",
                    specifier: spec,
                    exportedName: alias || orig,
                    localName: orig,
                    file: ctx.rel,
                    ...(specTypeOnly ? { typeOnly: true } : {}),
                }, s));
            }
        }
        return;
    }
    const nsExport = node.namedChildren.find((c) => c.type === "namespace_export");
    const hasStar = Boolean(nsExport) || node.children.some((c) => c.type === "*");
    if (!hasStar)
        return;
    const nsName = nsExport
        ? (nsExport.namedChildren.find((c) => c.type === "identifier")?.text ?? nsExport.text.replace(/^\*\s+as\s+/, "").trim())
        : null;
    if (nsExport && !nsName)
        return;
    edges.push(withSite({
        source: ctx.rel,
        relation: "reexports",
        specifier: spec,
        ...(nsName ? { exportedName: nsName } : {}),
        star: true,
        file: ctx.rel,
        ...(isExportType ? { typeOnly: true } : {}),
    }, node));
}

function emitTsLocalReexportClauseEdges(specifiers, isExportType, ctx, edges) {
    for (const s of specifiers) {
        const orig = s.childForFieldName("name")?.text;
        const alias = s.childForFieldName("alias")?.text;
        const imported = orig ? ctx.importedSymbols.get(orig) : undefined;
        if (imported) {
            const specTypeOnly = Boolean(imported.typeOnly || isExportType || isTsTypeSpecifier(s));
            edges.push(withSite({
                source: ctx.rel,
                relation: "reexports",
                specifier: imported.specifier,
                exportedName: alias || orig,
                localName: imported.isDefault ? orig : imported.name,
                ...(imported.isDefault ? { isDefault: true } : {}),
                file: ctx.rel,
                ...(specTypeOnly ? { typeOnly: true } : {}),
            }, s));
        }
        else if (orig && alias === "default") {
            ctx.defaultExportNames.add(orig);
        }
    }
}

function emitTsDefaultReexportEdge(node, isExportType, ctx, edges) {
    const val = node.childForFieldName("value");
    if (val?.type !== "identifier")
        return;
    ctx.defaultExportNames.add(val.text);
    const imported = ctx.importedSymbols.get(val.text);
    if (!imported)
        return;
    edges.push(withSite({
        source: ctx.rel,
        relation: "reexports",
        specifier: imported.specifier,
        exportedName: "default",
        localName: imported.isDefault ? val.text : imported.name,
        ...(imported.isDefault ? { isDefault: true } : {}),
        file: ctx.rel,
        ...(imported.typeOnly || isExportType ? { typeOnly: true } : {}),
    }, node));
}

function emitTsExportEdges(node, ctx, edges) {
    const isExportType = isTsStatementTypeKeyword(node, "export");
    const spec = tsImportSpecifier(node);
    const exportClause = node.namedChildren.find((c) => c.type === "export_clause");
    const specifiers = exportClause ? exportClause.namedChildren.filter((c) => c.type === "export_specifier") : [];
    if (spec) {
        emitTsExternalExportEdges(node, spec, exportClause, specifiers, isExportType, ctx, edges);
        return;
    }
    if (exportClause) {
        emitTsLocalReexportClauseEdges(specifiers, isExportType, ctx, edges);
        return;
    }
    if (node.children.some((c) => c.type === "default"))
        emitTsDefaultReexportEdge(node, isExportType, ctx, edges);
}

function emitTsDynamicImportEdges(node, ctx, edges) {
    const dynSpec = tsCallImportSpecifier(node);
    if (!dynSpec)
        return;
    edges.push(withSite({ source: ctx.rel, relation: "imports", specifier: dynSpec, file: ctx.rel }, node));
    if (ctx.enclosingKind !== null)
        return;
    const p = node.parent;
    if (p?.type === "call_expression" && p.childForFieldName("function")?.id === node.id) {
        edges.push(withSite({ source: ctx.rel, relation: "reexports", specifier: dynSpec, star: true, file: ctx.rel }, node));
        return;
    }
    if (p?.type === "assignment_expression" && p.childForFieldName("right")?.id === node.id) {
        const left = p.childForFieldName("left");
        const prop = left?.type === "member_expression" ? left.childForFieldName("property")?.text : null;
        if (!prop)
            return;
        edges.push(withSite({
            source: ctx.rel,
            relation: "reexports",
            specifier: dynSpec,
            ...(prop !== "exports" ? { exportedName: prop } : {}),
            star: true,
            file: ctx.rel,
        }, node));
    }
}

function emitTypeIdentifierRefs(rootNode, ctx, edges) {
    const walkTypes = (t) => {
        if (t.type === "type_identifier" && (t.text.length > 1 || ctx.importedSymbols.has(t.text))) {
            const imp = ctx.importedSymbols.get(t.text);
            if (imp && !imp.isNamespace) {
                edges.push(withSite({
                    source: ctx.parentId,
                    relation: "references",
                    name: imp.isDefault ? t.text : imp.name,
                    specifier: imp.specifier,
                    ...(imp.isDefault ? { isDefault: true } : {}),
                    ...(imp.typeOnly ? { typeOnly: true } : {}),
                    file: ctx.rel,
                }, t));
            }
            else if (!imp) {
                edges.push(withSite({
                    source: ctx.parentId,
                    relation: "references",
                    name: t.text,
                    file: ctx.rel,
                }, t));
            }
        }
        for (const c of t.namedChildren ?? [])
            walkTypes(c);
    };
    walkTypes(rootNode);
}

function emitJsxTagRef(node, ctx, edges) {
    const nameNode = node.childForFieldName("name");
    if (nameNode?.type === "identifier" && /^[A-Z]/.test(nameNode.text)) {
        const imp = ctx.importedSymbols.get(nameNode.text);
        edges.push(withSite({
            source: ctx.parentId,
            relation: "references",
            name: imp ? (imp.isDefault ? nameNode.text : imp.name) : nameNode.text,
            ...(imp?.specifier ? { specifier: imp.specifier } : {}),
            ...(imp?.isDefault ? { isDefault: true } : {}),
            file: ctx.rel,
        }, node));
    }
    else if (nameNode?.type === "member_expression") {
        const obj = nameNode.childForFieldName("object");
        const prop = nameNode.childForFieldName("property");
        if (obj?.type === "identifier" && prop) {
            const imp = ctx.importedSymbols.get(obj.text);
            edges.push(withSite({
                source: ctx.parentId,
                relation: "references",
                name: prop.text,
                ...(imp?.specifier ? { specifier: imp.specifier } : {}),
                file: ctx.rel,
            }, node));
        }
    }
}

function emitJsxAndTypeRefs(node, ctx, edges) {
    if (node.type === "jsx_opening_element" || node.type === "jsx_self_closing_element") {
        emitJsxTagRef(node, ctx, edges);
        return true;
    }
    if (node.type === "type_arguments") {
        emitTypeIdentifierRefs(node, ctx, edges);
        return true;
    }
    if (node.type === "type_annotation" && (node.parent?.type === "variable_declarator" || node.parent?.type === "public_field_definition")) {
        emitTypeIdentifierRefs(node, ctx, edges);
    }
    return false;
}

function emitCjsObjectReexportEdges(right, ctx, edges) {
    for (const p of right.namedChildren) {
        let expName = null;
        let localId = null;
        if (p.type === "shorthand_property_identifier") {
            expName = p.text;
            localId = p.text;
        }
        else if (p.type === "pair") {
            expName = p.childForFieldName("key")?.text?.replace(/^['"]|['"]$/g, "") ?? null;
            const val = p.childForFieldName("value");
            if (val?.type === "identifier")
                localId = val.text;
        }
        if (!localId)
            continue;
        ctx.defaultExportNames.add(localId);
        const imp = ctx.importedSymbols.get(localId);
        if (imp?.specifier) {
            edges.push(withSite({
                source: ctx.rel,
                relation: "reexports",
                specifier: imp.specifier,
                exportedName: expName ?? localId,
                localName: imp.isDefault ? localId : imp.name,
                ...(imp.isDefault ? { isDefault: true } : {}),
                file: ctx.rel,
            }, p));
        }
    }
}

function emitCjsModuleExportsReexport(node, ctx, edges) {
    const left = node.childForFieldName("left");
    const right = node.childForFieldName("right");
    if (left?.type !== "member_expression" || left.text !== "module.exports")
        return;
    if (right?.type === "identifier") {
        ctx.defaultExportNames.add(right.text);
        const imp = ctx.importedSymbols.get(right.text);
        if (imp?.specifier) {
            edges.push(withSite({
                source: ctx.rel,
                relation: "reexports",
                specifier: imp.specifier,
                exportedName: "default",
                localName: imp.isDefault ? right.text : imp.name,
                ...(imp.isDefault ? { isDefault: true } : {}),
                file: ctx.rel,
            }, node));
        }
        return;
    }
    if (right?.type === "object")
        emitCjsObjectReexportEdges(right, ctx, edges);
}

function emitTsSpecialStatementEdges(node, ctx, edges) {
    if (node.type === "export_statement") {
        emitTsExportEdges(node, ctx, edges);
        return true;
    }
    if (node.type === "assignment_expression" && ctx.enclosingKind === null)
        emitCjsModuleExportsReexport(node, ctx, edges);
    return emitJsxAndTypeRefs(node, ctx, edges);
}

function emitTsMemberRefEdge(node, ctx, edges) {
    if (node.type !== "member_expression")
        return;
    const parent = node.parent;
    if (parent?.type === "call_expression" && parent.childForFieldName("function")?.id === node.id)
        return;
    if (parent?.type === "assignment_expression" && parent.childForFieldName("left")?.id === node.id)
        return;
    const propNode = node.childForFieldName("property");
    const name = propNode?.type === "property_identifier" ? propNode.text : null;
    if (!name)
        return;
    const receiver = memberCallReceiver(node);
    if (!receiver)
        return;
    const recvType = resolveReceiverType(receiver, ctx, tsJsSpec);
    const recvDefaultImp = recvType ? ctx.importedSymbols.get(recvType) : undefined;
    const recvFactory = !recvType ? resolveRecvFactory(receiver, ctx) : undefined;
    const { factoryName, factorySpec, factoryOwner, factoryIsDefault } = resolveCallFactoryMeta(recvFactory, ctx);
    const { nsImported, nsSpec, nsFallbackSpec, subModule } = resolveCallNamespaceMeta({ viaMember: true, receiver }, recvType, ctx);
    const recvTypeArgs = recvType ? resolveReceiverTypeArgs(receiver, ctx) : undefined;
    if (!recvType && !factoryName && !nsSpec)
        return;
    edges.push(withSite({
        source: ctx.parentId,
        relation: "references",
        name,
        viaMember: true,
        file: ctx.rel,
        ...(recvType ? { recvType } : {}),
        ...(recvTypeArgs?.length ? { recvTypeArgs } : {}),
        ...(recvDefaultImp?.isDefault ? { recvSpecifier: recvDefaultImp.specifier, recvIsDefault: true } : {}),
        ...(nsSpec ? { specifier: nsSpec } : {}),
        ...(nsFallbackSpec ? { fallbackSpecifier: nsFallbackSpec } : {}),
        ...(subModule ? { subModule } : {}),
        ...(factoryName ? { factoryName } : {}),
        ...(factorySpec ? { factorySpecifier: factorySpec } : {}),
        ...(factoryOwner ? { factoryOwner } : {}),
        ...(factoryIsDefault ? { factoryIsDefault: true } : {}),
        ...(nsImported?.typeOnly ? { typeOnly: true } : {}),
    }, propNode ?? node));
}

function collectTsStringArgSpecs(firstArg) {
    if (firstArg.type === "string") {
        const s = tsStringArgText(firstArg);
        return s ? [{ spec: s, siteNode: firstArg }] : [];
    }
    if (firstArg.type !== "array")
        return [];
    const specs = [];
    for (const el of firstArg.namedChildren ?? []) {
        const s = tsStringArgText(el);
        if (s) specs.push({ spec: s, siteNode: el });
    }
    return specs;
}

function emitSingleTsGlobOrContextSpec(fnText, spec, siteNode, args, ctx, edges) {
    if (!spec || spec.startsWith("!"))
        return;
    if (fnText === "import.meta.glob" && !/[*?[\]{}]/.test(spec)) {
        edges.push(withSite({ source: ctx.rel, relation: "imports", specifier: spec, file: ctx.rel }, siteNode));
        return;
    }
    const prefix = spec.split(/[*?[\]{}]/)[0].replace(/\/+$/, "");
    if (!prefix || prefix === ".")
        return;
    const isRecursive = fnText === "import.meta.glob" ? spec.includes("**") : args[1]?.text?.trim() === "true";
    edges.push(withSite({
        source: ctx.rel,
        relation: "asset_link",
        specifier: prefix,
        rawRef: spec,
        refKind: isRecursive ? "dynamic_loader_recursive" : "dynamic_loader",
        optionalAsset: true,
        file: ctx.rel,
    }, siteNode));
}

function emitTsGlobOrContextEdges(node, ctx, edges) {
    const fn = node.childForFieldName("function");
    if (fn?.type !== "member_expression")
        return;
    const fnText = fn.text.replace(/\s+/g, "");
    if (fnText !== "import.meta.glob" && fnText !== "require.context")
        return;
    const args = node.childForFieldName("arguments")?.namedChildren ?? [];
    if (!args[0])
        return;
    for (const { spec, siteNode } of collectTsStringArgSpecs(args[0]))
        emitSingleTsGlobOrContextSpec(fnText, spec, siteNode, args, ctx, edges);
}

function emitTsMetaUrlOrWorkerImportEdge(node, ctx, edges) {
    const ctor = node.childForFieldName("constructor");
    if (ctor?.type !== "identifier")
        return;
    const args = node.childForFieldName("arguments")?.namedChildren ?? [];
    if (ctor.text === "URL") {
        const metaUrl = extractMetaUrlSpecifier(node);
        if (!metaUrl || isParentModuleLoaderForUrl(node))
            return;
        edges.push(withSite({
            source: ctx.rel,
            relation: "asset_link",
            specifier: metaUrl.spec,
            rawRef: metaUrl.spec,
            refKind: "meta_url_ref",
            optionalAsset: true,
            file: ctx.rel,
        }, metaUrl.siteNode));
        return;
    }
    if (ctor.text === "Worker" || ctor.text === "SharedWorker") {
        const rawSpec = tsStringArgText(args[0]);
        if (rawSpec && (rawSpec.startsWith("./") || rawSpec.startsWith("../") || rawSpec.startsWith("/"))) {
            edges.push(withSite({ source: ctx.rel, relation: "imports", specifier: rawSpec, file: ctx.rel }, args[0]));
            return;
        }
        const metaUrl = extractMetaUrlSpecifier(args[0]);
        if (metaUrl) {
            edges.push(withSite({ source: ctx.rel, relation: "imports", specifier: metaUrl.spec, file: ctx.rel }, metaUrl.siteNode));
        }
    }
}

function emitTsTripleSlashReferences(_root, ctx, edges) {
    const lines = ctx.lines ?? [];
    const maxScan = Math.min(lines.length, 60);
    for (let i = 0; i < maxScan; i++) {
        const trimmed = lines[i].trim();
        if (!trimmed)
            continue;
        if (!trimmed.startsWith("///")) {
            if (!trimmed.startsWith("//") && !trimmed.startsWith("/*") && !trimmed.startsWith("*"))
                break;
            continue;
        }
        const m = /^\/\/\/\s*<reference\s+(path|types)\s*=\s*["']([^"']+)["']\s*\/>/i.exec(trimmed);
        if (!m)
            continue;
        const kind = m[1].toLowerCase();
        const spec = m[2].trim();
        if (!spec)
            continue;
        edges.push({
            source: ctx.rel,
            relation: "imports",
            specifier: spec,
            typeOnly: true,
            ...(kind === "types" ? { optionalSubmodule: true } : {}),
            file: ctx.rel,
            line: i + 1,
        });
    }
}

export const tsJsSpec = {
    kinds: TS_KINDS,
    callTypes: TS_CALL_TYPES,
    isRequireDeclarator,
    isTypeDecl: (kind) => TS_TYPE_KINDS.has(kind),
    isDefaultExportNode: (node) => tsDefaultExported(node),
    describe: describeTs,
    collectImportedSymbols: collectTsImportedSymbols,
    collectFileExtras: collectTsExtras,
    emitFileExtras: emitTsTripleSlashReferences,
    collectNodeExtras: tsCollectNodeExtras,
    extractHeritage: extractTsHeritageEdges,
    extractDefEdges: tsDecoratorReferenceEdges,
    handleCustomWalk: (node, ctx, out, edges, minted) => {
        if (node.type !== "decorator")
            return false;
        const expr = node.namedChildren[0];
        if (expr?.type === "call_expression") {
            const args = expr.childForFieldName("arguments");
            if (args)
                ctx.walkFn(args, ctx, out, edges, minted);
        }
        return true;
    },
    isImport: (node) => node.type === "import_statement" || node.type === "import_alias",
    emitImportEdges: (node, ctx, edges) => {
        const spec = tsImportSpecifier(node);
        if (!spec)
            return;
        const typeOnly = isTsTypeOnlyImport(node);
        edges.push(withSite({
            source: ctx.rel,
            relation: "imports",
            specifier: spec,
            file: ctx.rel,
            ...(typeOnly ? { typeOnly: true } : {}),
        }, node));
    },
    emitSpecialStatementEdges: emitTsSpecialStatementEdges,
    onCallNode: (node, ctx, edges) => {
        if (node.type === "call_expression") {
            emitTsDynamicImportEdges(node, ctx, edges);
            emitTsGlobOrContextEdges(node, ctx, edges);
        }
        else if (node.type === "new_expression") {
            emitTsMetaUrlOrWorkerImportEdge(node, ctx, edges);
        }
    },
    emitMemberRefEdge: emitTsMemberRefEdge,
    calleeName: tsCalleeName,
    unwrapChainExpr: unwrapTsChainExpr,
    unwrapCtorExpr: unwrapTsCtorExpr,
    receiverExprName: tsReceiverExprName,
};
