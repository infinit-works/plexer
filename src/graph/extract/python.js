/**
 * Python depth-tier extraction module.
 */
import {
    buildRecvChainFromExpr,
    emitExtractedDefNode,
    resolveCallFactoryMeta,
    resolveCallNamespaceMeta,
    resolveReceiverType,
    resolveReceiverTypeArgs,
    withSite,
} from "./core.js";
import { resolveRecvFactory } from "./bindings.js";
import { sameSyntaxNode } from "./shadow.js";

const PY_KINDS = {
    class_definition: "class",
    function_definition: "function",
};

const PY_CALL_TYPES = new Set(["call"]);

function pyImportSpecifier(node) {
    const m = node.childForFieldName("module_name") ??
        node.namedChildren.find((c) => c.type === "dotted_name" || c.type === "relative_import");
    return m?.text ?? null;
}

function pythonFromImportItems(node) {
    const items = [];
    const modNode = node.childForFieldName("module_name") ??
        node.namedChildren.find((c) => c.type === "dotted_name" || c.type === "relative_import");
    for (const child of node.namedChildren) {
        if (sameSyntaxNode(child, modNode) || child.type === "wildcard_import")
            continue;
        if (child.type === "aliased_import") {
            const orig = child.childForFieldName("name")?.text ?? child.namedChildren[0]?.text;
            const alias = child.childForFieldName("alias")?.text ?? child.namedChildren[1]?.text;
            if (orig)
                items.push({ name: orig, local: alias || orig });
        }
        else if (child.type === "dotted_name" || child.type === "identifier") {
            items.push({ name: child.text, local: child.text });
        }
    }
    return items;
}

function recordPyImportStatement(node, out) {
    for (const child of node.namedChildren) {
        if (child.type === "aliased_import") {
            const orig = child.childForFieldName("name")?.text ?? child.namedChildren[0]?.text;
            const alias = child.childForFieldName("alias")?.text ?? child.namedChildren[1]?.text;
            if (orig && alias)
                out.set(alias, { specifier: orig, isNamespace: true });
        }
        else if (child.type === "dotted_name") {
            const rootPkg = child.text.split(".")[0];
            out.set(child.text, { specifier: child.text, isNamespace: true });
            if (rootPkg && !out.has(rootPkg))
                out.set(rootPkg, { specifier: child.text, isNamespace: true });
        }
    }
}

function recordPyImportFromStatement(node, out) {
    const specifier = pyImportSpecifier(node);
    if (!specifier)
        return;
    const isBareRel = /^\.+$/.test(specifier);
    for (const item of pythonFromImportItems(node)) {
        const effectiveSpec = isBareRel ? `${specifier}${item.name}` : specifier;
        out.set(item.local, {
            name: item.name,
            specifier: effectiveSpec,
            ...(isBareRel ? { fallbackSpecifier: specifier } : {}),
        });
    }
}

function visitPyImportNode(node, out) {
    if (node.type === "import_statement") {
        recordPyImportStatement(node, out);
        return;
    }
    if (node.type === "import_from_statement") {
        recordPyImportFromStatement(node, out);
        return;
    }
    for (const child of node.namedChildren)
        visitPyImportNode(child, out);
}

function collectPythonImportedSymbols(root) {
    const out = new Map();
    visitPyImportNode(root, out);
    return out;
}

function collectPythonAllExports(root) {
    const names = new Set();
    for (const stmt of root.namedChildren) {
        const assign = stmt.type === "expression_statement" ? stmt.namedChildren[0] : stmt;
        if (assign?.type !== "assignment")
            continue;
        if (assign.childForFieldName("left")?.text !== "__all__")
            continue;
        const rhs = assign.childForFieldName("right");
        if (rhs?.type !== "list" && rhs?.type !== "tuple")
            continue;
        for (const el of rhs.namedChildren) {
            if (el.type === "string") {
                const sc = el.namedChildren.find((c) => c.type === "string_content")?.text ?? el.text.replace(/^['"]|['"]$/g, "");
                if (sc)
                    names.add(sc);
            }
        }
    }
    return names;
}

function collectPySubscriptArgs(n, aliases, typeArgs) {
    if (!n)
        return;
    if (n.type === "tuple" || n.type === "type_parameter") {
        for (const c of n.namedChildren ?? [])
            collectPySubscriptArgs(c, aliases, typeArgs);
        return;
    }
    const parsed = pyExtractTypeNameAndArgs(n, aliases);
    if (parsed?.typeName)
        typeArgs.push(parsed.typeName);
}

function pyExtractGenericTypeNameAndArgs(typeNode, aliases) {
    const baseNode = typeNode.type === "subscript" ? typeNode.childForFieldName("value") : typeNode.namedChildren[0];
    const baseInfo = pyExtractTypeNameAndArgs(baseNode, aliases);
    if (!baseInfo?.typeName)
        return null;
    const tp = typeNode.type === "subscript"
        ? typeNode.childForFieldName("subscript")
        : typeNode.namedChildren.find((c) => c.type === "type_parameter");
    const typeArgs = [];
    collectPySubscriptArgs(tp, aliases, typeArgs);
    return { typeName: baseInfo.typeName, typeArgs };
}

function pyExtractTypeNameAndArgs(typeNode, aliases) {
    if (!typeNode)
        return null;
    if (typeNode.type === "type")
        return pyExtractTypeNameAndArgs(typeNode.namedChildren[0], aliases);
    if (typeNode.type === "string") {
        const sc = typeNode.namedChildren.find((c) => c.type === "string_content")?.text ?? typeNode.text.replace(/^['"]|['"]$/g, "");
        return sc ? { typeName: aliases?.get(sc) ?? sc, typeArgs: [] } : null;
    }
    if (typeNode.type === "identifier")
        return { typeName: aliases?.get(typeNode.text) ?? typeNode.text, typeArgs: [] };
    if (typeNode.type === "attribute") {
        const attr = typeNode.childForFieldName("attribute") ?? typeNode.namedChildren.at(-1);
        return attr?.type === "identifier" ? { typeName: aliases?.get(attr.text) ?? attr.text, typeArgs: [] } : null;
    }
    if (typeNode.type === "generic_type" || typeNode.type === "subscript")
        return pyExtractGenericTypeNameAndArgs(typeNode, aliases);
    return null;
}

function pyInferReturnTypeFromBody(bodyNode, enclosingClass, aliases) {
    if (!bodyNode)
        return null;
    const found = new Set();
    const visit = (n) => {
        if (!n)
            return;
        if (n.type === "function_definition" || n.type === "class_definition" || n.type === "lambda")
            return;
        if (n.type === "return_statement") {
            const ret = n.namedChildren[0];
            if (ret?.type === "identifier" && ret.text === "self" && enclosingClass) {
                found.add(enclosingClass);
            }
            else if (ret?.type === "call") {
                const fn = ret.childForFieldName("function");
                const rawName = fn?.type === "identifier"
                    ? fn.text
                    : fn?.type === "attribute" ? (fn.childForFieldName("attribute") ?? fn.namedChildren.at(-1))?.text : null;
                if (rawName && /^[A-Z]/.test(rawName))
                    found.add(aliases?.get(rawName) ?? rawName);
            }
            return;
        }
        for (const c of n.namedChildren ?? [])
            visit(c);
    };
    visit(bodyNode);
    return found.size === 1 ? [...found][0] : null;
}

function recordPyAssignmentExtras(node, scopePath, enclosingClass, ctx, state) {
    const left = node.childForFieldName("left");
    const right = node.childForFieldName("right");
    if (left?.type !== "identifier")
        return;
    const ann = pyExtractTypeNameAndArgs(node.childForFieldName("type"), state.aliases);
    if (ann?.typeArgs?.length)
        state.varTypeArgs.set(`${scopePath}|${left.text}`, ann.typeArgs);
    if (right?.type !== "call")
        return;
    const fn = right.childForFieldName("function");
    if (fn?.type === "subscript") {
        const subInfo = pyExtractTypeNameAndArgs(fn, state.aliases);
        if (subInfo?.typeName)
            state.extraVarTypes.set(`${scopePath}|${left.text}`, subInfo.typeName);
        if (subInfo?.typeArgs?.length)
            state.varTypeArgs.set(`${scopePath}|${left.text}`, subInfo.typeArgs);
        return;
    }
    const ch = buildRecvChainFromExpr(right, {
        ...ctx,
        scope: scopePath ? scopePath.split(".") : [],
        enclosingClass,
        varTypeArgs: state.varTypeArgs,
        extraVarTypes: state.extraVarTypes,
        extraReturnTypes: state.extraReturnTypes,
        varRecvChains: state.varRecvChains,
    }, pythonSpec);
    if (ch)
        state.varRecvChains.set(`${scopePath}|${left.text}`, ch);
}

function visitPyExtrasNode(node, scopePath, enclosingClass, ctx, state) {
    if (node.type === "typed_parameter" || node.type === "typed_default_parameter") {
        const nameNode = node.childForFieldName("name") ?? node.namedChildren.find((c) => c.type === "identifier");
        const parsed = pyExtractTypeNameAndArgs(node.childForFieldName("type"), state.aliases);
        if (nameNode && parsed?.typeArgs?.length)
            state.varTypeArgs.set(`${scopePath}|${nameNode.text}`, parsed.typeArgs);
    }
    else if (node.type === "assignment") {
        recordPyAssignmentExtras(node, scopePath, enclosingClass, ctx, state);
    }
    else if (node.type === "function_definition" && !enclosingClass && !ctx.bindings.getNodeReturnType?.(node)) {
        const fnName = node.childForFieldName("name")?.text;
        const retField = node.childForFieldName("return_type");
        const parsed = fnName && retField ? pyExtractTypeNameAndArgs(retField, state.aliases) : null;
        if (parsed?.typeName)
            state.extraReturnTypes.set(fnName, parsed.typeName);
    }

    const isDef = node.type === "class_definition" || node.type === "function_definition";
    const dn = isDef ? node.childForFieldName("name")?.text : null;
    const nextScope = dn ? (scopePath ? `${scopePath}.${dn}` : dn) : scopePath;
    const nextCls = node.type === "class_definition" ? (dn ?? enclosingClass) : enclosingClass;
    for (const c of node.namedChildren ?? [])
        visitPyExtrasNode(c, nextScope, nextCls, ctx, state);
}

function collectPythonExtras(root, ctx) {
    const aliases = new Map();
    for (const [local, imp] of ctx.importedSymbols) {
        if (!imp.isNamespace && imp.name && local !== imp.name)
            aliases.set(local, imp.name);
    }
    const state = {
        pyAllExports: collectPythonAllExports(root),
        varTypeArgs: new Map(),
        extraVarTypes: new Map(),
        extraReturnTypes: new Map(),
        varRecvChains: new Map(),
        aliases,
    };
    visitPyExtrasNode(root, "", null, ctx, state);
    return {
        pyAllExports: state.pyAllExports,
        varTypeArgs: state.varTypeArgs,
        extraVarTypes: state.extraVarTypes,
        extraReturnTypes: state.extraReturnTypes,
        varRecvChains: state.varRecvChains,
    };
}

function pushPyGenericTypeParam(n, typeParams) {
    if (!n)
        return;
    if (n.type === "tuple") {
        for (const k of n.namedChildren ?? [])
            pushPyGenericTypeParam(k, typeParams);
    }
    else if (n.type === "identifier") {
        typeParams.push(n.text);
    }
}

function collectPyClassTypeParams(node) {
    const typeParams = [];
    for (const c of node.childForFieldName("superclasses")?.namedChildren ?? []) {
        if (c.type !== "subscript")
            continue;
        const val = c.childForFieldName("value");
        const base = val?.type === "identifier" ? val.text : val?.type === "attribute" ? val.childForFieldName("attribute")?.text : null;
        if (base === "Generic" || base === "Protocol")
            pushPyGenericTypeParam(c.childForFieldName("subscript"), typeParams);
    }
    return typeParams;
}

function pyCollectNodeExtras(node, desc, ctx) {
    const extras = {};
    if (desc.kind === "class") {
        const typeParams = collectPyClassTypeParams(node);
        if (typeParams.length > 0)
            extras.typeParams = typeParams;
    }
    if ((desc.kind === "function" || desc.kind === "method") && !ctx.bindings.getNodeReturnType?.(node)) {
        const retNode = node.childForFieldName("return_type");
        const parsed = retNode ? pyExtractTypeNameAndArgs(retNode, null) : null;
        const ret = parsed?.typeName ?? pyInferReturnTypeFromBody(node.childForFieldName("body"), ctx.enclosingClass, null);
        if (ret)
            extras.returnType = ret;
    }
    return extras;
}

function describePyModuleOrClassAttr(node, ctx) {
    if (node.type === "type_alias_statement") {
        const name = node.childForFieldName("name")?.text ?? node.namedChildren[0]?.text;
        return name ? { name, kind: "type", headerEnd: node.endIndex, hashNode: node } : null;
    }
    if (node.type !== "expression_statement")
        return null;
    const inClass = ctx.enclosingKind === "class" && node.parent?.type === "block" && node.parent?.parent?.type === "class_definition";
    const atTopLevel = ctx.enclosingKind === null && node.parent?.type === "module";
    if (!inClass && !atTopLevel)
        return null;
    const expr = node.namedChildren.length === 1 ? node.namedChildren[0] : null;
    if (expr?.type !== "assignment")
        return null;
    const left = expr.childForFieldName("left");
    if (left?.type !== "identifier")
        return null;
    const name = left.text;
    if (!name || name === "__all__" || (name.startsWith("__") && name.endsWith("__")))
        return null;
    const hasType = Boolean(expr.childForFieldName("type"));
    const isCall = expr.childForFieldName("right")?.type === "call";
    const isUpperConst = /^[A-Z][A-Z0-9_]*$/.test(name);
    if (inClass) {
        if (!hasType && !isCall && !isUpperConst)
            return null;
        return { name, kind: "field", headerEnd: expr.endIndex, hashNode: node };
    }
    if (!hasType && !isUpperConst)
        return null;
    return { name, kind: isUpperConst ? "constant" : "variable", headerEnd: expr.endIndex, hashNode: node };
}

function describePy(node, ctx) {
    const pyAttr = describePyModuleOrClassAttr(node, ctx);
    if (pyAttr)
        return pyAttr;
    const mapped = ctx.kinds[node.type];
    const name = mapped ? node.childForFieldName("name")?.text : null;
    if (!name)
        return null;
    const kind = mapped === "function" && ctx.enclosingKind === "class" ? "method" : mapped;
    const body = node.childForFieldName("body");
    return { name, kind, headerEnd: body ? body.startIndex : node.endIndex, hashNode: node };
}

function extractPyHeritage(node, classId, ctx) {
    const edges = [];
    for (const c of node.childForFieldName("superclasses")?.namedChildren ?? []) {
        if (c.type === "identifier") {
            edges.push(withSite({ source: classId, relation: "extends", name: c.text, file: ctx.rel }, c));
        }
        else if (c.type === "attribute") {
            const attr = c.childForFieldName("attribute") ?? c.namedChildren.at(-1);
            if (attr?.type === "identifier")
                edges.push(withSite({ source: classId, relation: "extends", name: attr.text, file: ctx.rel }, c));
        }
        else if (c.type === "subscript") {
            const val = c.childForFieldName("value");
            const b = val?.type === "identifier" ? val.text : val?.type === "attribute" ? val.childForFieldName("attribute")?.text : null;
            if (b && b !== "Generic" && b !== "Protocol")
                edges.push(withSite({ source: classId, relation: "extends", name: b, file: ctx.rel }, c));
        }
    }
    return edges;
}

function emitPythonInitReexports(node, spec, ctx, edges, filterByAll = false) {
    if (node.namedChildren.some((c) => c.type === "wildcard_import")) {
        edges.push(withSite({
            source: ctx.rel,
            relation: "reexports",
            specifier: spec,
            star: true,
            file: ctx.rel,
        }, node));
        return;
    }
    for (const item of pythonFromImportItems(node)) {
        if (filterByAll && !ctx.pyAllExports?.has(item.local))
            continue;
        const effectiveSpec = /^\.+$/.test(spec) ? `${spec}${item.name}` : spec;
        edges.push(withSite({
            source: ctx.rel,
            relation: "reexports",
            specifier: effectiveSpec,
            ...(/^\.+$/.test(spec) ? { fallbackSpecifier: spec } : {}),
            exportedName: item.local,
            localName: item.name,
            file: ctx.rel,
        }, node));
    }
}

function pyStringLiteralText(argNode) {
    if (!argNode || argNode.type !== "string")
        return null;
    const sc = argNode.namedChildren.find((c) => c.type === "string_content")?.text;
    if (sc !== undefined)
        return sc.trim();
    return argNode.text.replace(/^[rbuRBU]*(['"]{1,3})([\s\S]*)\1$/, "$2").trim();
}

function emitPyDynamicImportEdge(node, ctx, edges) {
    const fn = node.childForFieldName("function");
    if (!fn)
        return;
    const isDunderImport = fn.type === "identifier" && fn.text === "__import__";
    const isImportModule = (fn.type === "identifier" && fn.text === "import_module")
        || (fn.type === "attribute" && (fn.childForFieldName("attribute") ?? fn.namedChildren.at(-1))?.text === "import_module");
    if (!isDunderImport && !isImportModule)
        return;
    const args = node.childForFieldName("arguments")?.namedChildren ?? [];
    if (args.length === 0)
        return;
    let firstArg = args[0];
    if (firstArg?.type === "keyword_argument")
        firstArg = firstArg.childForFieldName("value");
    const spec = pyStringLiteralText(firstArg);
    if (!spec || /[\s/\\]/.test(spec))
        return;
    edges.push(withSite({ source: ctx.rel, relation: "imports", specifier: spec, file: ctx.rel }, firstArg));
}

function pyMemberReceiver(fn) {
    const step = (cur, depth) => {
        if (!cur || depth > 4)
            return undefined;
        if (cur.type === "call" && cur.childForFieldName("function")?.text === "super")
            return "super";
        if (cur.type === "identifier")
            return cur.text;
        if (cur.type === "attribute") {
            const inner = step(cur.childForFieldName("object"), depth + 1);
            const prop = cur.childForFieldName("attribute");
            return inner && prop ? `${inner}.${prop.text}` : undefined;
        }
        return undefined;
    };
    return step(fn.childForFieldName("object"), 0);
}

function unwrapPyChainExpr(expr) {
    if (!expr || expr.type !== "call")
        return null;
    const fn = expr.childForFieldName("function");
    if (!fn)
        return null;
    if (fn.type === "identifier")
        return { name: fn.text, viaMember: false };
    if (fn.type === "subscript") {
        const val = fn.childForFieldName("value");
        const parsed = pyExtractTypeNameAndArgs(fn, null);
        if (val?.type === "identifier")
            return { name: val.text, viaMember: false, typeArgs: parsed?.typeArgs };
        return null;
    }
    if (fn.type === "attribute") {
        const a = fn.childForFieldName("attribute") ?? fn.namedChildren.at(-1);
        const obj = fn.childForFieldName("object");
        return a && obj ? { name: a.text, viaMember: true, receiverExpr: obj } : null;
    }
    return null;
}

function pyReceiverExprName(expr) {
    if (!expr)
        return null;
    if (expr.type === "identifier")
        return expr.text;
    if (expr.type === "call" && expr.childForFieldName("function")?.text === "super")
        return "super";
    if (expr.type === "attribute") {
        const inner = pyReceiverExprName(expr.childForFieldName("object"));
        const prop = (expr.childForFieldName("attribute") ?? expr.namedChildren.at(-1))?.text;
        return inner && prop ? `${inner}.${prop}` : null;
    }
    return null;
}

function pyCalleeName(node, ctx) {
    const fn = node.childForFieldName("function");
    if (!fn)
        return null;
    if (fn.type === "identifier")
        return { name: fn.text, viaMember: false, siteNode: fn };
    if (fn.type === "subscript") {
        const val = fn.childForFieldName("value");
        if (val?.type === "identifier")
            return { name: val.text, viaMember: false, kinds: ["class", "function"], siteNode: val };
        if (val?.type === "attribute") {
            const a = val.childForFieldName("attribute") ?? val.namedChildren.at(-1);
            const recv = pyMemberReceiver(val);
            return a ? { name: a.text, viaMember: true, receiver: recv, kinds: ["class", "function"], siteNode: a } : null;
        }
        return null;
    }
    if (fn.type === "attribute") {
        const a = fn.childForFieldName("attribute") ?? fn.namedChildren.at(-1);
        if (!a)
            return null;
        const receiver = pyMemberReceiver(fn);
        if (receiver) {
            return {
                name: a.text,
                viaMember: true,
                receiver,
                siteNode: a,
                ...(receiver === "super" ? { isSuper: true } : {}),
            };
        }
        const obj = fn.childForFieldName("object");
        const recvChain = obj ? buildRecvChainFromExpr(obj, ctx, pythonSpec) : null;
        return { name: a.text, viaMember: true, recvChain: recvChain ?? undefined, siteNode: a };
    }
    return null;
}

function handlePyDecoratedDefinition(node, ctx, out, edges, minted) {
    if (node.type !== "decorated_definition")
        return false;
    const decorators = node.namedChildren.filter((c) => c.type === "decorator");
    const defChild = node.namedChildren.find((c) => c.type === "function_definition" || c.type === "class_definition");
    if (!defChild)
        return false;
    const desc = describePy(defChild, ctx);
    if (!desc)
        return false;
    emitExtractedDefNode(defChild, desc, ctx, out, edges, minted, pythonSpec, (defId) => {
        for (const dec of decorators) {
            const decCtx = { ...ctx, parentId: defId };
            for (const c of dec.namedChildren)
                ctx.walkFn(c, decCtx, out, edges, minted);
        }
    });
    return true;
}

function buildPyMemberRefPayload(name, receiver, ctx) {
    const recvType = resolveReceiverType(receiver, ctx, pythonSpec);
    const recvDefaultImp = recvType ? ctx.importedSymbols.get(recvType) : undefined;
    const recvFactory = !recvType ? resolveRecvFactory(receiver, ctx) : undefined;
    const { factoryName, factorySpec, factoryOwner, factoryIsDefault } = resolveCallFactoryMeta(recvFactory, ctx);
    const { nsImported, nsSpec, nsFallbackSpec, subModule } = resolveCallNamespaceMeta({ viaMember: true, receiver }, recvType, ctx, pythonSpec);
    const recvTypeArgs = recvType ? resolveReceiverTypeArgs(receiver, ctx) : undefined;
    if (!recvType && !factoryName && !nsSpec)
        return null;
    return {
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
    };
}

function emitPyMemberRefEdge(node, ctx, edges) {
    if (node.type !== "attribute")
        return;
    const parent = node.parent;
    if (parent?.type === "call" && parent.childForFieldName("function")?.id === node.id)
        return;
    if (parent?.type === "assignment" && parent.childForFieldName("left")?.id === node.id)
        return;
    const propNode = node.childForFieldName("attribute") ?? node.namedChildren.at(-1);
    const name = propNode?.type === "identifier" ? propNode.text : null;
    if (!name || (name.startsWith("__") && name.endsWith("__")))
        return;
    const receiver = pyMemberReceiver(node);
    const payload = receiver ? buildPyMemberRefPayload(name, receiver, ctx) : null;
    if (payload)
        edges.push(withSite(payload, propNode ?? node));
}

export const pythonSpec = {
    kinds: PY_KINDS,
    callTypes: PY_CALL_TYPES,
    isTypeDecl: (kind) => kind === "class",
    describe: describePy,
    collectImportedSymbols: collectPythonImportedSymbols,
    collectFileExtras: collectPythonExtras,
    collectNodeExtras: pyCollectNodeExtras,
    docstringText: (_node, nodeText) => nodeText,
    resolveNamespaceMeta: (nsImported) => {
        if (!nsImported.isNamespace && nsImported.specifier && nsImported.name) {
            return {
                nsSpec: /^\.+$/.test(nsImported.specifier)
                    ? `${nsImported.specifier}${nsImported.name}`
                    : `${nsImported.specifier}.${nsImported.name}`,
                nsFallbackSpec: nsImported.specifier,
            };
        }
        return null;
    },
    extractHeritage: extractPyHeritage,
    handleCustomWalk: handlePyDecoratedDefinition,
    onCallNode: emitPyDynamicImportEdge,
    isImport: (node) => node.type === "import_statement" || node.type === "import_from_statement",
    emitImportEdges: (node, ctx, edges) => {
        const spec = pyImportSpecifier(node);
        if (!spec)
            return;
        edges.push(withSite({ source: ctx.rel, relation: "imports", specifier: spec, file: ctx.rel }, node));
        if (node.type === "import_from_statement") {
            const isInitPy = ctx.rel === "__init__.py" || ctx.rel.endsWith("/__init__.py");
            const hasWildcard = node.namedChildren.some((c) => c.type === "wildcard_import");
            if (isInitPy || (ctx.pyAllExports && ctx.pyAllExports.size > 0)) {
                emitPythonInitReexports(node, spec, ctx, edges, !isInitPy);
            }
            else if (hasWildcard) {
                edges.push(withSite({
                    source: ctx.rel,
                    relation: "reexports",
                    specifier: spec,
                    star: true,
                    file: ctx.rel,
                }, node));
            }
            else if (/^\.+$/.test(spec)) {
                for (const item of pythonFromImportItems(node)) {
                    edges.push(withSite({
                        source: ctx.rel,
                        relation: "imports",
                        specifier: `${spec}${item.name}`,
                        optionalSubmodule: true,
                        file: ctx.rel,
                    }, node));
                }
            }
            else {
                // Support PEP 420 namespace packages (`from ns_pkg import submod` with no `__init__.py`)
                for (const item of pythonFromImportItems(node)) {
                    edges.push(withSite({
                        source: ctx.rel,
                        relation: "imports",
                        specifier: `${spec}.${item.name}`,
                        optionalSubmodule: true,
                        file: ctx.rel,
                    }, node));
                }
            }
        }
    },
    emitMemberRefEdge: emitPyMemberRefEdge,
    calleeName: pyCalleeName,
    unwrapChainExpr: unwrapPyChainExpr,
    receiverExprName: pyReceiverExprName,
    firstClassSuperName: (node) => {
        const sc = node.childForFieldName("superclasses")?.namedChildren.find((c) => c.type === "identifier" || c.type === "attribute" || c.type === "subscript");
        if (sc?.type === "subscript") {
            const v = sc.childForFieldName("value");
            return v?.type === "attribute" ? (v.childForFieldName("attribute")?.text ?? null) : (v?.text ?? null);
        }
        return sc?.type === "attribute" ? (sc.childForFieldName("attribute")?.text ?? null) : (sc?.text ?? null);
    },
};
