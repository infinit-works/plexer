/**
 * Python depth-tier extraction module.
 */
import { emitExtractedDefNode, resolveCallFactoryMeta, resolveCallNamespaceMeta, resolveReceiverType, resolveReceiverTypeArgs } from "./core.js";
import { resolveRecvFactory } from "./bindings.js";
import { sameSyntaxNode } from "./shadow.js";
import * as H from "./lang-helpers.js";

const PY_MEMBER_CFG = {
    leaf: (n) => (n.type === "identifier" ? n.text : n.type === "call" && n.childForFieldName("function")?.text === "super" ? "super" : undefined),
    memberType: "attribute",
    objField: "object",
    propField: "attribute",
    fallbackLast: true,
};

const pyAttrNode = (n) => n.childForFieldName("attribute") ?? n.namedChildren.at(-1);
const pyImportModNode = (node) => node.childForFieldName("module_name") ?? H.findChild(node, "dotted_name", "relative_import");
const pyImportSpecifier = (node) => pyImportModNode(node)?.text ?? null;
const pyAliased = (n) => ({ orig: n.childForFieldName("name")?.text ?? n.namedChildren[0]?.text, alias: n.childForFieldName("alias")?.text ?? n.namedChildren[1]?.text });

function pyStringText(node, strict = false) {
    if (node?.type !== "string" || (strict && H.findChild(node, "interpolation"))) return null;
    const sc = H.childText(node, "string_content");
    if (sc !== null) return strict ? sc.trim() : sc;
    return strict ? node.text.replace(/^[rbuRBU]*(['"]{1,3})([\s\S]*)\1$/, "$2").trim() : node.text.replace(/^['"]|['"]$/g, "");
}

function pythonFromImportItems(node) {
    const items = [];
    const modNode = pyImportModNode(node);
    for (const child of node.namedChildren) {
        if (sameSyntaxNode(child, modNode) || child.type === "wildcard_import") continue;
        if (child.type === "aliased_import") {
            const { orig, alias } = pyAliased(child);
            if (orig) items.push({ name: orig, local: alias || orig });
        }
        else if (child.type === "dotted_name" || child.type === "identifier") items.push({ name: child.text, local: child.text });
    }
    return items;
}

function collectPythonImportedSymbols(root) {
    return H.collectImports(root, ["import_statement", "import_from_statement"], (node, out) => {
        if (node.type === "import_statement") {
            for (const child of node.namedChildren) {
                if (child.type === "aliased_import") {
                    const { orig, alias } = pyAliased(child);
                    if (orig && alias) out.set(alias, { specifier: orig, isNamespace: true });
                }
                else if (child.type === "dotted_name") {
                    const rootPkg = child.text.split(".")[0];
                    out.set(child.text, { specifier: child.text, isNamespace: true });
                    if (rootPkg && !out.has(rootPkg)) out.set(rootPkg, { specifier: child.text, isNamespace: true });
                }
            }
            return;
        }
        const specifier = pyImportSpecifier(node);
        if (!specifier) return;
        const isBareRel = /^\.+$/.test(specifier);
        for (const item of pythonFromImportItems(node)) {
            out.set(item.local, {
                name: item.name, specifier: isBareRel ? `${specifier}${item.name}` : specifier,
                ...(isBareRel ? { fallbackSpecifier: specifier } : {}),
            });
        }
    });
}

function pyExtractTypeNameAndArgs(typeNode, aliases) {
    if (!typeNode) return null;
    if (typeNode.type === "type") return pyExtractTypeNameAndArgs(typeNode.namedChildren[0], aliases);
    const leafName = typeNode.type === "string" ? pyStringText(typeNode)
        : typeNode.type === "identifier" ? typeNode.text
            : typeNode.type === "attribute" && pyAttrNode(typeNode)?.type === "identifier" ? pyAttrNode(typeNode).text : null;
    if (leafName) return { typeName: aliases?.get(leafName) ?? leafName, typeArgs: [] };
    if (typeNode.type !== "generic_type" && typeNode.type !== "subscript") return null;
    const baseInfo = pyExtractTypeNameAndArgs(typeNode.type === "subscript" ? typeNode.childForFieldName("value") : typeNode.namedChildren[0], aliases);
    if (!baseInfo?.typeName) return null;
    const tp = typeNode.type === "subscript" ? typeNode.childForFieldName("subscript") : H.findChild(typeNode, "type_parameter");
    const typeArgs = [];
    H.walkAst(tp, (n) => {
        if (n.type === "tuple" || n.type === "type_parameter") return;
        const parsed = pyExtractTypeNameAndArgs(n, aliases);
        if (parsed?.typeName) typeArgs.push(parsed.typeName);
        return false;
    });
    return { typeName: baseInfo.typeName, typeArgs };
}

function pyBaseClassName(node, skipGeneric = false) {
    if (!node) return null;
    if (node.type === "identifier") return node.text;
    if (node.type === "attribute") return pyAttrNode(node)?.type === "identifier" ? pyAttrNode(node).text : null;
    if (node.type !== "subscript") return null;
    const val = node.childForFieldName("value");
    const base = val?.type === "identifier" ? val.text : val?.type === "attribute" ? (val.childForFieldName("attribute")?.text ?? null) : null;
    return base && (!skipGeneric || (base !== "Generic" && base !== "Protocol")) ? base : null;
}

function pyInferReturnTypeFromBody(bodyNode, enclosingClass, aliases) {
    if (!bodyNode) return null;
    const found = new Set();
    H.walkAst(bodyNode, (n) => {
        if (n.type === "function_definition" || n.type === "class_definition" || n.type === "lambda") return false;
        if (n.type !== "return_statement") return;
        const ret = n.namedChildren[0];
        if (ret?.type === "identifier" && ret.text === "self" && enclosingClass) found.add(enclosingClass);
        else if (ret?.type === "call") {
            const fn = ret.childForFieldName("function");
            const raw = fn?.type === "identifier" ? fn.text : fn?.type === "attribute" ? pyAttrNode(fn)?.text : null;
            if (raw && /^[A-Z]/.test(raw)) found.add(aliases?.get(raw) ?? raw);
        }
        return false;
    });
    return found.size === 1 ? [...found][0] : null;
}

function collectPythonExtras(root, ctx) {
    const aliases = H.collectImportAliases(ctx.importedSymbols, true);
    const pyAllExports = new Set();
    for (const stmt of root.namedChildren) {
        const assign = stmt.type === "expression_statement" ? stmt.namedChildren[0] : stmt;
        const rhs = assign?.type === "assignment" && assign.childForFieldName("left")?.text === "__all__" ? assign.childForFieldName("right") : null;
        if (rhs?.type === "list" || rhs?.type === "tuple") {
            for (const el of rhs.namedChildren) {
                const sc = pyStringText(el);
                if (sc) pyAllExports.add(sc);
            }
        }
    }
    return H.collectScopedExtras(root, { pyAllExports, pyAliases: aliases, extraVarTypes: new Map(), extraReturnTypes: new Map() }, {
        defName: (n) => (n.type === "class_definition" || n.type === "function_definition" ? (n.childForFieldName("name")?.text ?? null) : null),
        isClass: (n) => n.type === "class_definition",
        onNode: (node, scopePath, enclosingClass, state) => {
            if (node.type === "typed_parameter" || node.type === "typed_default_parameter") {
                const name = (node.childForFieldName("name") ?? H.findChild(node, "identifier"))?.text;
                H.setTypeArgs(state.varTypeArgs, scopePath, name, pyExtractTypeNameAndArgs(node.childForFieldName("type"), aliases)?.typeArgs);
            }
            else if (node.type === "assignment") {
                const left = node.childForFieldName("left");
                const right = node.childForFieldName("right");
                if (left?.type !== "identifier") return;
                H.setTypeArgs(state.varTypeArgs, scopePath, left.text, pyExtractTypeNameAndArgs(node.childForFieldName("type"), aliases)?.typeArgs);
                if (right?.type !== "call") return;
                const fn = right.childForFieldName("function");
                if (fn?.type === "subscript") {
                    const sub = pyExtractTypeNameAndArgs(fn, aliases);
                    if (sub?.typeName) state.extraVarTypes.set(`${scopePath}|${left.text}`, sub.typeName);
                    H.setTypeArgs(state.varTypeArgs, scopePath, left.text, sub?.typeArgs);
                }
                else H.recordRecvChain(right, scopePath, left.text, enclosingClass, ctx, state, pythonSpec);
            }
            else if (node.type === "function_definition" && !enclosingClass && !ctx.bindings.getNodeReturnType?.(node)) {
                const fnName = node.childForFieldName("name")?.text;
                const ret = fnName ? pyExtractTypeNameAndArgs(node.childForFieldName("return_type"), aliases)?.typeName : null;
                if (ret) state.extraReturnTypes.set(fnName, ret);
            }
        },
    });
}

function pyCollectNodeExtras(node, desc, ctx) {
    const extras = {};
    if (desc.kind === "class") {
        const typeParams = [];
        for (const c of node.childForFieldName("superclasses")?.namedChildren ?? []) {
            const base = c.type === "subscript" ? pyBaseClassName(c) : null;
            if (base === "Generic" || base === "Protocol") {
                H.walkAst(c.childForFieldName("subscript"), (n) => {
                    if (n.type === "identifier") typeParams.push(n.text);
                    else if (n.type !== "tuple") return false;
                });
            }
        }
        if (typeParams.length > 0) extras.typeParams = typeParams;
    }
    if ((desc.kind === "function" || desc.kind === "method") && !ctx.bindings.getNodeReturnType?.(node)) {
        const ret = pyExtractTypeNameAndArgs(node.childForFieldName("return_type"), ctx.pyAliases ?? null)?.typeName
            ?? pyInferReturnTypeFromBody(node.childForFieldName("body"), ctx.enclosingClass, ctx.pyAliases ?? null);
        if (ret) extras.returnType = ret;
    }
    return extras;
}

function describePy(node, ctx) {
    if (node.type === "type_alias_statement") {
        const name = node.childForFieldName("name")?.text ?? node.namedChildren[0]?.text;
        return name ? { name, kind: "type", headerEnd: node.endIndex, hashNode: node } : null;
    }
    if (node.type === "expression_statement") {
        const inClass = ctx.enclosingKind === "class" && node.parent?.type === "block" && node.parent?.parent?.type === "class_definition";
        const expr = (inClass || (ctx.enclosingKind === null && node.parent?.type === "module")) && node.namedChildren.length === 1 ? node.namedChildren[0] : null;
        const left = expr?.type === "assignment" ? expr.childForFieldName("left") : null;
        const name = left?.type === "identifier" ? left.text : null;
        if (!name || name === "__all__" || (name.startsWith("__") && name.endsWith("__"))) return null;
        const hasType = Boolean(expr.childForFieldName("type"));
        const isUpper = /^[A-Z][A-Z0-9_]*$/.test(name);
        if (inClass) return hasType || isUpper || expr.childForFieldName("right")?.type === "call" ? { name, kind: "field", headerEnd: expr.endIndex, hashNode: node } : null;
        return hasType || isUpper ? { name, kind: isUpper ? "constant" : "variable", headerEnd: expr.endIndex, hashNode: node } : null;
    }
    const mapped = ctx.kinds[node.type];
    const name = mapped ? node.childForFieldName("name")?.text : null;
    return name ? { name, kind: mapped === "function" && ctx.enclosingKind === "class" ? "method" : mapped, headerEnd: H.bodyStartOrEnd(node), hashNode: node } : null;
}

function pyDotPrefix(head, rawRef, cutChar = null) {
    if (!head || /[\s/\\]/.test(head)) return null;
    const cut = cutChar ? head.indexOf(cutChar) : -1;
    const part = cut > 0 ? head.slice(0, cut) : head;
    const dotIdx = part.lastIndexOf(".");
    return dotIdx >= 0 ? { prefixDir: part.slice(0, dotIdx + 1), rawRef } : null;
}

function pyExtractModulePrefix(argNode) {
    if (!argNode) return null;
    if (argNode.type === "string" && H.findChild(argNode, "interpolation")) {
        const first = H.findChild(argNode, "string_content");
        const interp = H.findChild(argNode, "interpolation");
        return first && interp && first.endIndex <= interp.startIndex ? pyDotPrefix(first.text.trim(), argNode.text) : null;
    }
    if (argNode.type === "binary_operator") {
        const op = argNode.childForFieldName("operator")?.text;
        if (op === "+" || op === "%") return pyDotPrefix(pyStringText(argNode.childForFieldName("left"), true), argNode.text, op === "%" ? "%" : null);
    }
    if (argNode.type === "call") {
        const fn = argNode.childForFieldName("function");
        if (fn?.type === "attribute" && pyAttrNode(fn)?.text === "format")
            return pyDotPrefix(pyStringText(fn.childForFieldName("object"), true), argNode.text, "{");
    }
    return null;
}

function resolvePyRelativePackage(specOrPrefix, args) {
    const pkgKw = args.slice(1).find((a) => a?.type === "keyword_argument" && a.childForFieldName("name")?.text === "package");
    const pkgArg = pyStringText(pkgKw ? pkgKw.childForFieldName("value") : (args[1]?.type !== "keyword_argument" ? args[1] : null), true);
    const dots = specOrPrefix.match(/^\.+/)?.[0].length ?? 0;
    if (!pkgArg || /[\s/\\]/.test(pkgArg) || dots === 0) return specOrPrefix;
    const pkgParts = pkgArg.replace(/^\.+|\.+$/g, "").split(".").filter(Boolean);
    if (dots - 1 > pkgParts.length) return specOrPrefix;
    const base = (dots > 1 ? pkgParts.slice(0, pkgParts.length - (dots - 1)) : pkgParts).join(".");
    const rest = specOrPrefix.slice(dots);
    return base ? (rest ? `${base}.${rest}` : base) : (rest || specOrPrefix);
}

function emitPyDynamicImportEdge(node, ctx, edges) {
    const fn = node.childForFieldName("function");
    const isDunder = fn?.type === "identifier" && fn.text === "__import__";
    const isImportMod = (fn?.type === "identifier" && fn.text === "import_module") || (fn?.type === "attribute" && pyAttrNode(fn)?.text === "import_module");
    const args = (isDunder || isImportMod) ? (node.childForFieldName("arguments")?.namedChildren ?? []) : [];
    if (!args.length) return;
    const firstArg = args[0]?.type === "keyword_argument" ? args[0].childForFieldName("value") : args[0];
    const resolveSpec = (s) => (isImportMod && s.startsWith(".") ? resolvePyRelativePackage(s, args) : s);
    const spec = pyStringText(firstArg, true);
    const baseKind = isDunder ? "py_dunder_import" : "py_import_module";
    if (spec && !/[\s/\\]/.test(spec)) {
        const resolved = resolveSpec(spec);
        H.emitImportEdge(resolved, firstArg, ctx, edges);
        H.pushEdge(edges, { source: ctx.rel, relation: "dynamic_load", specifier: resolved, rawRef: spec, refKind: baseKind, file: ctx.rel }, firstArg);
        return;
    }
    const prefixInfo = pyExtractModulePrefix(firstArg);
    if (prefixInfo?.prefixDir) {
        H.pushEdge(edges, { source: ctx.rel, relation: "dynamic_load", prefixDir: resolveSpec(prefixInfo.prefixDir), rawRef: prefixInfo.rawRef, refKind: `${baseKind}_prefix`, file: ctx.rel }, firstArg);
    }
}

function pyCalleeName(node, ctx) {
    const fn = node.childForFieldName("function");
    if (!fn) return null;
    if (fn.type === "identifier") return { name: fn.text, viaMember: false, siteNode: fn };
    if (fn.type === "subscript") {
        const val = fn.childForFieldName("value");
        if (val?.type === "identifier") return { name: val.text, viaMember: false, kinds: ["class", "function"], siteNode: val };
        const a = val?.type === "attribute" ? pyAttrNode(val) : null;
        return a ? { name: a.text, viaMember: true, receiver: H.memberChain(val.childForFieldName("object"), PY_MEMBER_CFG), kinds: ["class", "function"], siteNode: a } : null;
    }
    const a = fn.type === "attribute" ? pyAttrNode(fn) : null;
    const obj = a ? fn.childForFieldName("object") : null;
    return a ? H.memberCallee(a, obj, H.memberChain(obj, PY_MEMBER_CFG), ctx, pythonSpec, true) : null;
}

function emitPyMemberRefEdge(node, ctx, edges) {
    if (node.type !== "attribute") return;
    const parent = node.parent;
    if ((parent?.type === "call" && parent.childForFieldName("function")?.id === node.id)
        || (parent?.type === "assignment" && parent.childForFieldName("left")?.id === node.id)) return;
    const propNode = pyAttrNode(node);
    const name = propNode?.type === "identifier" ? propNode.text : null;
    const receiver = name && !(name.startsWith("__") && name.endsWith("__")) ? H.memberChain(node.childForFieldName("object"), PY_MEMBER_CFG) : null;
    if (!receiver) return;
    const recvType = resolveReceiverType(receiver, ctx, pythonSpec);
    const recvDefImp = recvType ? ctx.importedSymbols.get(recvType) : undefined;
    const { factoryName, factorySpec, factoryOwner, factoryIsDefault } = resolveCallFactoryMeta(!recvType ? resolveRecvFactory(receiver, ctx) : undefined, ctx);
    const { nsImported, nsSpec, nsFallbackSpec, subModule } = resolveCallNamespaceMeta({ viaMember: true, receiver }, recvType, ctx, pythonSpec);
    const recvTypeArgs = recvType ? resolveReceiverTypeArgs(receiver, ctx) : undefined;
    if (!recvType && !factoryName && !nsSpec) return;
    const edge = { source: ctx.parentId, relation: "references", name, viaMember: true, file: ctx.rel };
    const opt = {
        recvType, recvTypeArgs: recvTypeArgs?.length ? recvTypeArgs : undefined,
        recvSpecifier: recvDefImp?.isDefault ? recvDefImp.specifier : undefined, recvIsDefault: recvDefImp?.isDefault || undefined,
        specifier: nsSpec, fallbackSpecifier: nsFallbackSpec, subModule,
        factoryName, factorySpecifier: factorySpec, factoryOwner, factoryIsDefault: factoryIsDefault || undefined,
        typeOnly: nsImported?.typeOnly || undefined,
    };
    for (const [k, v] of Object.entries(opt)) if (v !== undefined) edge[k] = v;
    H.pushEdge(edges, edge, propNode ?? node);
}

function emitPyImportEdges(node, ctx, edges) {
    const spec = pyImportSpecifier(node);
    if (!spec) return;
    H.emitImportEdge(spec, node, ctx, edges);
    if (node.type !== "import_from_statement") return;
    if (H.findChild(node, "wildcard_import")) {
        H.pushEdge(edges, { source: ctx.rel, relation: "reexports", specifier: spec, star: true, file: ctx.rel }, node);
        return;
    }
    const isInitPy = ctx.rel === "__init__.py" || ctx.rel.endsWith("/__init__.py");
    const isReexport = isInitPy || Boolean(ctx.pyAllExports?.size);
    const isBareRel = /^\.+$/.test(spec);
    for (const item of pythonFromImportItems(node)) {
        if (isReexport) {
            if (!isInitPy && !ctx.pyAllExports?.has(item.local)) continue;
            H.pushEdge(edges, {
                source: ctx.rel, relation: "reexports", specifier: isBareRel ? `${spec}${item.name}` : spec,
                ...(isBareRel ? { fallbackSpecifier: spec } : {}), exportedName: item.local, localName: item.name, file: ctx.rel,
            }, node);
        }
        else H.pushEdge(edges, { source: ctx.rel, relation: "imports", specifier: `${spec}${isBareRel ? "" : "."}${item.name}`, optionalSubmodule: true, file: ctx.rel }, node);
    }
}

export const pythonSpec = H.buildSpec({
    kinds: { class_definition: "class", function_definition: "function" },
    callTypes: ["call"],
    typeKinds: ["class"],
    importTypes: ["import_statement", "import_from_statement"],
    memberCfg: PY_MEMBER_CFG,
    describe: describePy,
    collectImportedSymbols: collectPythonImportedSymbols,
    collectFileExtras: collectPythonExtras,
    collectNodeExtras: pyCollectNodeExtras,
    docstringText: (_node, nodeText) => nodeText,
    resolveNamespaceMeta: (ns) => (!ns.isNamespace && ns.specifier && ns.name
        ? { nsSpec: /^\.+$/.test(ns.specifier) ? `${ns.specifier}${ns.name}` : `${ns.specifier}.${ns.name}`, nsFallbackSpec: ns.specifier }
        : null),
    extractHeritage: (node, classId, ctx) => {
        const edges = [];
        for (const c of node.childForFieldName("superclasses")?.namedChildren ?? []) {
            const name = pyBaseClassName(c, true);
            if (name) H.pushEdge(edges, { source: classId, relation: "extends", name, file: ctx.rel }, c);
        }
        return edges;
    },
    handleCustomWalk: (node, ctx, out, edges, minted) => {
        if (node.type !== "decorated_definition") return false;
        const defChild = H.findChild(node, "function_definition", "class_definition");
        const desc = defChild ? describePy(defChild, ctx) : null;
        if (!desc) return false;
        const decorators = node.namedChildren.filter((c) => c.type === "decorator");
        emitExtractedDefNode(defChild, desc, ctx, out, edges, minted, pythonSpec, (defId) => {
            const decCtx = { ...ctx, parentId: defId };
            for (const dec of decorators) for (const c of dec.namedChildren) ctx.walkFn(c, decCtx, out, edges, minted);
        });
        return true;
    },
    onCallNode: emitPyDynamicImportEdge,
    emitImportEdges: emitPyImportEdges,
    emitMemberRefEdge: emitPyMemberRefEdge,
    calleeName: pyCalleeName,
    unwrapChainExpr: (expr, ctx) => {
        const fn = expr?.type === "call" ? expr.childForFieldName("function") : null;
        if (fn?.type === "subscript") {
            const val = fn.childForFieldName("value");
            return val?.type === "identifier" ? { name: val.text, viaMember: false, typeArgs: pyExtractTypeNameAndArgs(fn, ctx?.pyAliases ?? null)?.typeArgs } : null;
        }
        return H.unwrapCallChain(expr, { callType: "call", memberType: "attribute", objField: "object", propField: "attribute", fallbackLast: true });
    },
    firstClassSuperName: (node) => pyBaseClassName(H.findChild(node.childForFieldName("superclasses"), "identifier", "attribute", "subscript")),
});
