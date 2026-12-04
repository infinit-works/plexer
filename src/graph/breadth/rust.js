import { enclosingDef } from "../extract/ast.js";
import { firstBreadthDesc } from "./shared.js";

const RUST_TYPE_WRAPPERS = new Set(["Box", "Arc", "Rc", "Cell", "RefCell", "Mutex", "RwLock", "Option", "Result", "Pin"]);
const RUST_STD_CRATES = new Set(["std", "core", "alloc", "proc_macro", "test"]);

const UNWRAPPED_RUST_TYPE_KINDS = new Set(["reference_type", "pointer_type", "parenthesized_type"]);
const TRAIT_WRAPPER_TYPE_KINDS = new Set(["dynamic_type", "abstract_type"]);

function resolveGenericRustType(node) {
    const outer = rustTypeInfo(node.childForFieldName?.("type"))?.type;
    const argsNode = node.childForFieldName?.("type_arguments");
    if (outer && RUST_TYPE_WRAPPERS.has(outer) && argsNode?.namedChildCount > 0) {
        return { unwrap: argsNode.namedChild(0), result: null };
    }
    if (!outer)
        return { unwrap: null, result: null };
    const typeArgs = [];
    for (let i = 0; i < (argsNode?.namedChildCount ?? 0); i++) {
        const arg = rustTypeInfo(argsNode.namedChild(i))?.type;
        if (arg)
            typeArgs.push(arg);
    }
    return { unwrap: null, result: { type: outer, typeArgs: typeArgs.length > 0 ? typeArgs : null } };
}

export function rustTypeInfo(node) {
    let cur = node;
    for (let depth = 0; cur && depth < 12; depth++) {
        if (cur.type === "type_identifier" || cur.type === "identifier")
            return { type: cur.text, typeArgs: null };
        if (UNWRAPPED_RUST_TYPE_KINDS.has(cur.type)) {
            cur = cur.childForFieldName?.("type") ?? cur.namedChild?.(0);
            continue;
        }
        if (TRAIT_WRAPPER_TYPE_KINDS.has(cur.type)) {
            cur = cur.childForFieldName?.("trait") ?? cur.namedChild?.(0);
            continue;
        }
        if (cur.type === "scoped_type_identifier" || cur.type === "scoped_identifier") {
            const name = cur.childForFieldName?.("name")?.text ?? null;
            return name ? { type: name, typeArgs: null } : null;
        }
        if (cur.type === "generic_type") {
            const { unwrap, result } = resolveGenericRustType(cur);
            if (!unwrap)
                return result;
            cur = unwrap;
            continue;
        }
        if (cur.type === "bounded_type") {
            cur = cur.namedChild?.(0);
            continue;
        }
        return null;
    }
    return null;
}

export function rustTypeName(node) {
    return rustTypeInfo(node)?.type ?? null;
}

export function rustEnclosingOwner(node, stopAtFn = false) {
    for (let p = node?.parent; p; p = p.parent) {
        if (stopAtFn && (p.type === "function_item" || p.type === "function_signature_item"))
            return null;
        if (p.type === "impl_item")
            return rustTypeName(p.childForFieldName?.("type"));
        if (p.type === "trait_item")
            return p.childForFieldName?.("name")?.text ?? null;
    }
    return null;
}

function collectRustTypeParams(node) {
    const tp = node?.childForFieldName?.("type_parameters");
    if (!tp)
        return null;
    const out = [];
    for (let i = 0; i < tp.namedChildCount; i++) {
        const ch = tp.namedChild(i);
        if (ch?.type === "type_identifier")
            out.push(ch.text);
        else if (ch?.type === "type_parameter" || ch?.type === "constrained_type_parameter") {
            const id = ch.namedChildren.find((c) => c.type === "type_identifier")?.text;
            if (id)
                out.push(id);
        }
    }
    return out.length > 0 ? out : null;
}

function collectStructFields(body) {
    const fields = new Map();
    for (let i = 0; i < (body.namedChildCount ?? 0); i++) {
        const f = body.namedChild(i);
        if (f?.type !== "field_declaration")
            continue;
        const fn = f.childForFieldName?.("name")?.text;
        const ft = rustTypeName(f.childForFieldName?.("type"));
        if (fn && ft)
            fields.set(fn, ft);
    }
    return fields;
}

const RUST_GENERIC_DEF_KINDS = new Set(["struct_item", "enum_item", "trait_item"]);

function visitRustStructNode(n, fieldsByStruct, typeParamsByType) {
    if (RUST_GENERIC_DEF_KINDS.has(n.type)) {
        const name = n.childForFieldName?.("name")?.text;
        const tps = collectRustTypeParams(n);
        if (name && tps)
            typeParamsByType.set(name, tps);
        if (n.type === "struct_item" && name) {
            const body = n.childForFieldName?.("body");
            if (body)
                fieldsByStruct.set(name, collectStructFields(body));
        }
    }
    for (let i = 0; i < (n.namedChildCount ?? 0); i++)
        visitRustStructNode(n.namedChild(i), fieldsByStruct, typeParamsByType);
}

function collectRustStructInfo(root) {
    const fieldsByStruct = new Map();
    const typeParamsByType = new Map();
    visitRustStructNode(root, fieldsByStruct, typeParamsByType);
    return { fieldsByStruct, typeParamsByType };
}

function inferRustFieldArgType(fval, vars) {
    if (!fval)
        return null;
    if (fval.type === "identifier" && /^[A-Z]/.test(fval.text))
        return fval.text;
    if (fval.type === "identifier" && vars?.has(fval.text)) {
        const vt = vars.get(fval.text).type;
        return vt && !vt.startsWith("{") ? vt : null;
    }
    if (fval.type === "struct_expression")
        return rustTypeName(fval.childForFieldName?.("name"));
    return null;
}

function inferGenericStructTypeArgs(body, tParams, fields, vars) {
    const typeArgs = new Array(tParams.length).fill(null);
    for (let i = 0; i < body.namedChildCount; i++) {
        const fi = body.namedChild(i);
        if (fi?.type !== "field_initializer")
            continue;
        const fname = fi.childForFieldName?.("field")?.text ?? fi.namedChildren.find((c) => c.type === "field_identifier")?.text;
        const fval = fi.childForFieldName?.("value") ?? fi.namedChildren.at(-1);
        const fTypeParam = fname ? fields.get(fname) : null;
        const tpIdx = fTypeParam ? tParams.indexOf(fTypeParam) : -1;
        if (tpIdx < 0)
            continue;
        const argType = inferRustFieldArgType(fval, vars);
        if (argType)
            typeArgs[tpIdx] = argType;
    }
    return typeArgs.every(Boolean) ? typeArgs : null;
}

function inferUntypedStructTypeArgs(body, vars) {
    const inferredArgs = [];
    for (let i = 0; i < body.namedChildCount; i++) {
        const fi = body.namedChild(i);
        if (fi?.type !== "field_initializer")
            continue;
        const fval = fi.childForFieldName?.("value") ?? fi.namedChildren.at(-1);
        const argType = inferRustFieldArgType(fval, vars);
        if (argType)
            inferredArgs.push(argType);
    }
    return inferredArgs.length > 0 ? inferredArgs : null;
}

function inferRustStructExprTypeInfo(val, structFields, typeParamsByType, vars) {
    const typeName = rustTypeName(val.childForFieldName?.("name"));
    if (!typeName)
        return null;
    const tParams = typeParamsByType.get(typeName);
    const fields = structFields.get(typeName);
    const body = val.childForFieldName?.("body");
    if (!body)
        return { type: typeName, typeArgs: null };
    const typeArgs = tParams && fields
        ? inferGenericStructTypeArgs(body, tParams, fields, vars)
        : inferUntypedStructTypeArgs(body, vars);
    return { type: typeName, typeArgs };
}

function inferRustCallReturnInfo(fn, owner, fnReturns, vars) {
    if (fn?.type === "scoped_identifier") {
        const seg = fn.childForFieldName?.("path")?.text?.split("::").pop();
        const resolvedOwner = seg === "Self" ? owner : (seg && /^[A-Z]/.test(seg) ? seg : null);
        const m = fn.childForFieldName?.("name")?.text;
        const ret = resolvedOwner && m ? (fnReturns.get(`${resolvedOwner}.${m}`) ?? (m === "new" ? resolvedOwner : null)) : resolvedOwner;
        return ret ? { type: ret, typeArgs: null } : null;
    }
    if (fn?.type === "field_expression") {
        const base = fn.childForFieldName?.("value");
        const fld = fn.childForFieldName?.("field")?.text;
        const baseType = base?.type === "identifier" ? (base.text === "self" ? owner : vars.get(base.text)?.type ?? null) : null;
        const ret = baseType && fld ? fnReturns.get(`${baseType}.${fld}`) : null;
        return ret ? { type: ret, typeArgs: null } : null;
    }
    if (fn?.type === "identifier") {
        const ret = fnReturns.get(fn.text);
        return ret ? { type: ret, typeArgs: null } : null;
    }
    return null;
}

function inferRustLetBindingInfo(n, owner, fnReturns, structFields, typeParamsByType, vars) {
    const annInfo = rustTypeInfo(n.childForFieldName?.("type"));
    if (annInfo?.type)
        return annInfo;
    const val = n.childForFieldName?.("value");
    if (val?.type === "struct_expression")
        return inferRustStructExprTypeInfo(val, structFields, typeParamsByType, vars);
    if (val?.type === "closure_expression")
        return { type: "{closure}", typeArgs: null };
    if (val?.type !== "call_expression")
        return null;
    return inferRustCallReturnInfo(val.childForFieldName?.("function"), owner, fnReturns, vars);
}

function collectRustPatternBoundId(pat) {
    if (!pat)
        return null;
    if (pat.type === "identifier")
        return pat.text;
    if (pat.type === "tuple_struct_pattern" || pat.type === "tuple_pattern") {
        return pat.namedChildren?.find((c) => c.type === "identifier")?.text ?? null;
    }
    return null;
}

function recordRustClosureParamBindings(n, vars) {
    const params = n.childForFieldName?.("parameters");
    for (let i = 0; i < (params?.namedChildCount ?? 0); i++) {
        const p = params.namedChild(i);
        const pat = p?.type === "parameter" ? p.childForFieldName?.("pattern") : p;
        if (pat?.type === "identifier" && !vars.has(pat.text))
            vars.set(pat.text, { type: "{param}", typeArgs: null });
    }
}

function recordRustLetConditionBinding(n, fnReturns, vars) {
    const pat = n.childForFieldName?.("pattern");
    const val = n.childForFieldName?.("value");
    const bound = collectRustPatternBoundId(pat);
    const fnNode = val?.type === "call_expression" ? val.childForFieldName?.("function") : null;
    const typeGuess = fnNode?.type === "identifier" ? (fnReturns.get(fnNode.text) ?? null) : null;
    if (bound && typeGuess)
        vars.set(bound, { type: typeGuess, typeArgs: null });
}

function collectRustLetBindingsRecursive(n, fnNode, owner, fnReturns, structFields, typeParamsByType, vars) {
    if (n.type === "function_item" && n !== fnNode)
        return;
    if (n.type === "let_declaration") {
        const pat = n.childForFieldName?.("pattern");
        if (pat?.type === "identifier") {
            const resolved = inferRustLetBindingInfo(n, owner, fnReturns, structFields, typeParamsByType, vars);
            if (resolved?.type)
                vars.set(pat.text, resolved);
        }
    }
    else if (n.type === "let_condition") {
        recordRustLetConditionBinding(n, fnReturns, vars);
    }
    else if (n.type === "closure_expression") {
        recordRustClosureParamBindings(n, vars);
    }
    for (let i = 0; i < (n.namedChildCount ?? 0); i++)
        collectRustLetBindingsRecursive(n.namedChild(i), fnNode, owner, fnReturns, structFields, typeParamsByType, vars);
}

function collectRustFnBindings(fnNode, owner, fnReturns, structFields, typeParamsByType) {
    const vars = new Map();
    if (owner)
        vars.set("self", { type: owner, typeArgs: null });
    const params = fnNode?.childForFieldName?.("parameters");
    if (params) {
        for (let i = 0; i < params.namedChildCount; i++) {
            const p = params.namedChild(i);
            if (p?.type !== "parameter")
                continue;
            const pat = p.childForFieldName?.("pattern");
            const ti = rustTypeInfo(p.childForFieldName?.("type"));
            if (pat?.type === "identifier")
                vars.set(pat.text, ti?.type ? ti : { type: "{param}", typeArgs: null });
        }
    }
    const body = fnNode?.childForFieldName?.("body");
    if (body)
        collectRustLetBindingsRecursive(body, fnNode, owner, fnReturns, structFields, typeParamsByType, vars);
    return vars;
}

export function collectRustFnReturnMap(root) {
    const fnReturns = new Map();
    const visit = (n) => {
        if (n.type === "function_item") {
            const name = n.childForFieldName?.("name")?.text;
            const rt = rustTypeName(n.childForFieldName?.("return_type"));
            const owner = rustEnclosingOwner(n, true);
            if (name && rt) {
                const eff = rt === "Self" && owner ? owner : rt;
                if (/^[A-Z]/.test(eff))
                    fnReturns.set(owner ? `${owner}.${name}` : name, eff);
            }
        }
        for (let i = 0; i < (n.namedChildCount ?? 0); i++)
            visit(n.namedChild(i));
    };
    visit(root);
    return fnReturns;
}

export function createRustExtractorContext(root) {
    const { fieldsByStruct, typeParamsByType } = collectRustStructInfo(root);
    const fnReturns = collectRustFnReturnMap(root);
    const fnBindingsCache = new WeakMap();
    return { fieldsByStruct, typeParamsByType, fnReturns, fnBindingsCache };
}

function resolveRustNodeBindings(node, ctx) {
    let fn = node?.parent;
    while (fn && fn.type !== "function_item")
        fn = fn.parent;
    if (!fn)
        return null;
    if (ctx.fnBindingsCache.has(fn))
        return ctx.fnBindingsCache.get(fn);
    const map = collectRustFnBindings(fn, rustEnclosingOwner(fn, true), ctx.fnReturns, ctx.fieldsByStruct, ctx.typeParamsByType);
    ctx.fnBindingsCache.set(fn, map);
    return map;
}

function inferRustFieldExprInfo(expr, nameNode, ctx, depth) {
    const base = inferRustExprInfo(expr.childForFieldName?.("value"), nameNode, ctx, depth + 1);
    const fld = expr.childForFieldName?.("field")?.text;
    const ft = base?.type && fld ? (ctx.fieldsByStruct.get(base.type)?.get(fld) ?? null) : null;
    if (!ft)
        return null;
    const tps = ctx.typeParamsByType.get(base.type);
    if (tps && base.typeArgs) {
        const idx = tps.indexOf(ft);
        if (idx >= 0 && idx < base.typeArgs.length)
            return { type: base.typeArgs[idx], typeArgs: null };
    }
    return { type: ft, typeArgs: null };
}

function inferRustExprInfo(expr, nameNode, ctx, depth = 0) {
    if (!expr || depth > 4)
        return null;
    if (expr.type === "self" || (expr.type === "identifier" && expr.text === "self")) {
        const owner = rustEnclosingOwner(nameNode);
        return owner ? { type: owner, typeArgs: null } : null;
    }
    if (expr.type === "identifier") {
        const b = resolveRustNodeBindings(nameNode, ctx)?.get(expr.text);
        return !b || b.type === "{param}" || b.type === "{closure}" ? null : b;
    }
    if (expr.type === "field_expression")
        return inferRustFieldExprInfo(expr, nameNode, ctx, depth);
    return null;
}

function unwindRustCallChain(recv, nameNode, ctx) {
    const chain = [];
    let cur = recv;
    for (let depth = 0; cur?.type === "call_expression" && depth < 8; depth++) {
        const fn = cur.childForFieldName?.("function");
        if (fn?.type === "field_expression") {
            const m = fn.childForFieldName?.("field")?.text;
            if (!m)
                return null;
            chain.unshift(m);
            cur = fn.childForFieldName?.("value");
        }
        else if (fn?.type === "scoped_identifier") {
            const seg = (fn.childForFieldName?.("path")?.text ?? "").split("::").pop() ?? "";
            const owner = seg === "Self" ? rustEnclosingOwner(nameNode) : seg;
            const m = fn.childForFieldName?.("name")?.text;
            if (!owner || !m || !/^[A-Z]/.test(owner))
                return null;
            chain.unshift(m);
            return { recvType: owner, chain };
        }
        else if (fn?.type === "identifier") {
            return { factoryName: fn.text, chain };
        }
        else {
            return null;
        }
    }
    if (!cur || chain.length === 0)
        return null;
    const baseInfo = inferRustExprInfo(cur, nameNode, ctx, 0);
    if (!baseInfo?.type)
        return null;
    return {
        recvType: baseInfo.type,
        ...(baseInfo.typeArgs ? { typeArgs: baseInfo.typeArgs } : {}),
        chain,
    };
}

export function createRustCallResolver(ctx) {
    return (nameNode) => {
        const parent = nameNode.parent;
        if (!parent)
            return null;
        if (parent.type === "scoped_identifier") {
            const seg = (parent.childForFieldName?.("path")?.text ?? "").split("::").pop() ?? "";
            const owner = seg === "Self" ? rustEnclosingOwner(nameNode) : seg;
            return owner && /^[A-Z]/.test(owner) ? { viaMember: true, recvType: owner } : null;
        }
        if (parent.type === "field_expression") {
            const recv = parent.childForFieldName?.("value");
            if (!recv)
                return { viaMember: true };
            if (recv.type === "call_expression") {
                const recvChain = unwindRustCallChain(recv, nameNode, ctx);
                return recvChain ? { viaMember: true, recvChain } : { viaMember: true };
            }
            const info = inferRustExprInfo(recv, nameNode, ctx, 0);
            if (!info?.type)
                return { viaMember: true };
            return {
                viaMember: true,
                recvType: info.type,
                ...(info.typeArgs ? { recvTypeArgs: info.typeArgs } : {}),
            };
        }
        if (parent.type === "call_expression") {
            const vars = resolveRustNodeBindings(nameNode, ctx);
            if (vars?.get(nameNode.text)?.type === "{closure}")
                return { sameFileOnly: true };
        }
        return null;
    };
}

function expandRustUseTree(node, prefix, out, aliasAs = null) {
    if (!node)
        return;
    const flattenPath = (p) => {
        if (!p)
            return [];
        if (p.type === "scoped_identifier")
            return [...flattenPath(p.childForFieldName?.("path")), p.childForFieldName?.("name")?.text].filter(Boolean);
        return p.text ? [p.text] : [];
    };
    const emit = (parts, explicitAlias = aliasAs, isWildcard = false) => {
        if (parts.length === 0 || RUST_STD_CRATES.has(parts[0]))
            return;
        const spec = parts.join("/");
        const itemName = parts[parts.length - 1];
        out.push({
            spec,
            localName: itemName,
            exportedName: explicitAlias || itemName,
            isWildcard: Boolean(isWildcard),
        });
    };
    if (node.type === "scoped_use_list") {
        const nextPrefix = [...prefix, ...flattenPath(node.childForFieldName?.("path"))];
        const list = node.childForFieldName?.("list");
        for (let i = 0; i < (list?.namedChildCount ?? 0); i++)
            expandRustUseTree(list.namedChild(i), nextPrefix, out, null);
        return;
    }
    if (node.type === "use_list") {
        for (let i = 0; i < node.namedChildCount; i++)
            expandRustUseTree(node.namedChild(i), prefix, out, null);
        return;
    }
    if (node.type === "use_as_clause") {
        const aliasNode = node.childForFieldName?.("alias");
        expandRustUseTree(node.childForFieldName?.("path"), prefix, out, aliasNode?.text ?? null);
        return;
    }
    if (node.type === "use_wildcard") {
        const sub = node.namedChildCount > 0 ? flattenPath(node.namedChild(0)) : [];
        emit([...prefix, ...sub], null, true);
        return;
    }
    if (node.type === "self" && prefix.length > 0) {
        emit(prefix, aliasAs, true);
        return;
    }
    if (node.type === "scoped_identifier" || node.type === "identifier" || node.type === "crate" || node.type === "super") {
        emit([...prefix, ...flattenPath(node)], aliasAs, false);
    }
}

function rustAttrPathTarget(modNode) {
    let sib = modNode?.previousNamedSibling;
    for (let k = 0; sib && k < 4 && sib.type === "attribute_item"; k++) {
        const attr = sib.namedChildren?.find((c) => c.type === "attribute");
        const name = attr?.childForFieldName?.("name")?.text ?? attr?.namedChildren?.[0]?.text;
        if (name === "path") {
            const valNode = attr.childForFieldName?.("value") ?? attr.namedChildren?.find((c) => c.type === "string_literal");
            const strContent = firstBreadthDesc(valNode ?? attr, "string_content")?.text ?? valNode?.text?.replace(/^"|"$/g, "");
            if (strContent)
                return strContent.trim();
        }
        sib = sib.previousNamedSibling;
    }
    return null;
}

function recordRustUseDecl(n, rel, rawEdges, specsSeen, importedSymbols) {
    const isPub = Boolean(n.namedChildren?.some((c) => c.type === "visibility_modifier" && c.text.trim().startsWith("pub")));
    const line = n.startPosition.row + 1;
    const entries = [];
    expandRustUseTree(n.childForFieldName?.("argument"), [], entries, null);
    for (const item of entries) {
        if (!item.isWildcard && item.exportedName)
            importedSymbols.set(item.exportedName, { spec: item.spec, name: item.localName });
        if (!specsSeen.has(item.spec)) {
            specsSeen.add(item.spec);
            rawEdges.push({ source: rel, relation: "imports", specifier: item.spec, file: rel, line });
        }
        if (isPub) {
            rawEdges.push({
                source: rel,
                relation: "reexports",
                specifier: item.spec,
                exportedName: item.exportedName,
                localName: item.localName,
                ...(item.isWildcard ? { star: true } : {}),
                file: rel,
                line,
            });
        }
    }
}

function recordRustModImport(n, rel, rawEdges, modPrefix = []) {
    const line = n.startPosition.row + 1;
    const attrPath = rustAttrPathTarget(n);
    if (attrPath) {
        const relSpec = attrPath.startsWith(".") ? attrPath : `./${attrPath}`;
        rawEdges.push({
            source: rel,
            relation: "imports",
            specifier: relSpec,
            isRustMod: true,
            ...(modPrefix.length > 0 ? { rustModPrefix: modPrefix } : {}),
            file: rel,
            line,
        });
        return;
    }
    const modName = n.childForFieldName?.("name")?.text;
    if (modName) {
        const fullSpec = modPrefix.length > 0 ? `${modPrefix.join("/")}/${modName}` : modName;
        rawEdges.push({
            source: rel,
            relation: "imports",
            specifier: fullSpec,
            isRustMod: true,
            ...(modPrefix.length > 0 ? { rustModPrefix: modPrefix } : {}),
            file: rel,
            line,
        });
    }
}

function unquoteRustStringLiteral(raw) {
    if (!raw || typeof raw !== "string")
        return null;
    const trimmed = raw.trim();
    const rawM = /^r(#*)"([\s\S]*)"\1$/.exec(trimmed);
    if (rawM)
        return rawM[2].trim();
    if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
        return trimmed.slice(1, -1).trim();
    return null;
}

function recordRustIncludeMacro(n, rel, rawEdges) {
    const macroNode = n.childForFieldName?.("macro");
    if (!macroNode)
        return;
    const macroName = macroNode.text?.trim();
    if (macroName !== "include")
        return;
    const tt = n.namedChildren?.find((c) => c.type === "token_tree");
    if (!tt)
        return;
    const strNode = firstBreadthDesc(tt, "string_literal") ?? firstBreadthDesc(tt, "raw_string_literal");
    if (!strNode)
        return;
    const spec = unquoteRustStringLiteral(strNode.text);
    if (!spec || spec.includes("concat!") || spec.includes("env!"))
        return;
    rawEdges.push({
        source: rel,
        relation: "imports",
        specifier: spec.startsWith(".") ? spec : `./${spec}`,
        isRustInclude: true,
        file: rel,
        line: n.startPosition.row + 1,
    });
}

function recordRustImplEdge(n, rel, defByName, rawEdges) {
    const traitNode = n.childForFieldName?.("trait");
    const typeNode = n.childForFieldName?.("type");
    if (!traitNode || !typeNode)
        return;
    const traitName = rustTypeName(traitNode);
    const typeName = rustTypeName(typeNode);
    if (!traitName || !typeName)
        return;
    rawEdges.push({
        source: defByName.get(typeName) ?? rel,
        ownerName: typeName,
        relation: "implements",
        name: traitName,
        file: rel,
        line: n.startPosition.row + 1,
    });
}

function visitRustImportAndExtraNode(n, rel, defByName, rawEdges, specsSeen, importedSymbols, modPrefix = []) {
    if (n.type === "use_declaration") {
        recordRustUseDecl(n, rel, rawEdges, specsSeen, importedSymbols);
    }
    else if (n.type === "mod_item") {
        const body = n.childForFieldName?.("body");
        if (!body) {
            recordRustModImport(n, rel, rawEdges, modPrefix);
            return;
        }
        const inlineModName = n.childForFieldName?.("name")?.text;
        const nextPrefix = inlineModName ? [...modPrefix, inlineModName] : modPrefix;
        for (let i = 0; i < (body.namedChildCount ?? 0); i++) {
            const c = body.namedChild(i);
            if (c)
                visitRustImportAndExtraNode(c, rel, defByName, rawEdges, specsSeen, importedSymbols, nextPrefix);
        }
        return;
    }
    else if (n.type === "macro_invocation") {
        recordRustIncludeMacro(n, rel, rawEdges);
    }
    else if (n.type === "impl_item") {
        recordRustImplEdge(n, rel, defByName, rawEdges);
    }
    for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
        const c = n.namedChild(i);
        if (c)
            visitRustImportAndExtraNode(c, rel, defByName, rawEdges, specsSeen, importedSymbols, modPrefix);
    }
}

export function extractRustImportsAndExtras(root, rel, defs, rawEdges) {
    const defByName = new Map();
    for (const d of defs) {
        if (d.kind !== "function" && d.kind !== "method" && !defByName.has(d.name))
            defByName.set(d.name, d.id);
    }
    const specsSeen = new Set();
    const importedSymbols = new Map();
    visitRustImportAndExtraNode(root, rel, defByName, rawEdges, specsSeen, importedSymbols);
    return importedSymbols;
}

function recordRustCallArgRefs(n, rel, defs, rawEdges, importedSymbols, sameFileFns, ctx) {
    const args = n.childForFieldName?.("arguments");
    if (!args)
        return;
    const enc = enclosingDef(defs, n.startIndex);
    const vars = enc ? resolveRustNodeBindings(args, ctx) : null;
    const source = enc ? enc.id : rel;
    for (let i = 0; i < args.namedChildCount; i++) {
        const arg = args.namedChild(i);
        if (arg?.type !== "identifier")
            continue;
        const idName = arg.text;
        if (vars?.has(idName))
            continue;
        const line = arg.startPosition.row + 1;
        const imp = importedSymbols.get(idName);
        if (imp) {
            rawEdges.push({ source, relation: "references", file: rel, name: imp.name, specifier: imp.spec, line });
        }
        else if (sameFileFns.has(idName)) {
            rawEdges.push({ source, relation: "references", file: rel, name: idName, sameFileOnly: true, line });
        }
    }
}

function visitRustCallbackNode(n, rel, defs, rawEdges, importedSymbols, sameFileFns, ctx) {
    if (n.type === "call_expression")
        recordRustCallArgRefs(n, rel, defs, rawEdges, importedSymbols, sameFileFns, ctx);
    for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
        const c = n.namedChild(i);
        if (c)
            visitRustCallbackNode(c, rel, defs, rawEdges, importedSymbols, sameFileFns, ctx);
    }
}

export function extractRustCallbackRefs(root, rel, defs, rawEdges, importedSymbols, ctx) {
    const sameFileFns = new Set(defs.filter((d) => d.kind === "function").map((d) => d.name));
    visitRustCallbackNode(root, rel, defs, rawEdges, importedSymbols, sameFileFns, ctx);
}
