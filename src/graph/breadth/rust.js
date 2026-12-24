import { enclosingDef } from "../extract/ast.js";
import { firstBreadthDesc, MAX_BREADTH_AST_DEPTH, resolveBreadthNodeBindings, walkBreadth } from "./shared.js";

const RUST_TYPE_WRAPPERS = new Set(["Box", "Arc", "Rc", "Cell", "RefCell", "Mutex", "RwLock", "Option", "Result", "Pin"]);
const RUST_STD_CRATES = new Set(["std", "core", "alloc", "proc_macro", "test"]);
const UNWRAPPED_KINDS = new Set(["reference_type", "pointer_type", "parenthesized_type"]);
const TRAIT_KINDS = new Set(["dynamic_type", "abstract_type"]);
const GENERIC_DEFS = new Set(["struct_item", "enum_item", "trait_item"]);

function rustTypeInfo(node) {
    let cur = node;
    for (let d = 0; cur && d < 12; d++) {
        if (cur.type === "type_identifier" || cur.type === "identifier") return { type: cur.text, typeArgs: null };
        if (UNWRAPPED_KINDS.has(cur.type)) { cur = cur.childForFieldName?.("type") ?? cur.namedChild?.(0); continue; }
        if (TRAIT_KINDS.has(cur.type)) { cur = cur.childForFieldName?.("trait") ?? cur.namedChild?.(0); continue; }
        if (cur.type === "bounded_type") { cur = cur.namedChild?.(0); continue; }
        if (cur.type === "scoped_type_identifier" || cur.type === "scoped_identifier") {
            const nm = cur.childForFieldName?.("name")?.text;
            return nm ? { type: nm, typeArgs: null } : null;
        }
        if (cur.type === "generic_type") {
            const outer = rustTypeInfo(cur.childForFieldName?.("type"))?.type, args = cur.childForFieldName?.("type_arguments");
            if (outer && RUST_TYPE_WRAPPERS.has(outer) && args?.namedChildCount > 0) { cur = args.namedChild(0); continue; }
            if (!outer) return null;
            const typeArgs = (args?.namedChildren ?? []).map((c) => rustTypeInfo(c)?.type).filter(Boolean);
            return { type: outer, typeArgs: typeArgs.length ? typeArgs : null };
        }
        return null;
    }
    return null;
}

const rustTypeName = (node) => rustTypeInfo(node)?.type ?? null;

function rustEnclosingOwner(node, stopAtFn = false) {
    for (let p = node?.parent; p; p = p.parent) {
        if (stopAtFn && (p.type === "function_item" || p.type === "function_signature_item")) return null;
        if (p.type === "impl_item") return rustTypeName(p.childForFieldName?.("type"));
        if (p.type === "trait_item") return p.childForFieldName?.("name")?.text ?? null;
    }
    return null;
}

export function createRustExtractorContext(root) {
    const fieldsByStruct = new Map(), typeParamsByType = new Map(), fnReturns = new Map(), fnBindingsCache = new WeakMap();
    walkBreadth(root, (n) => {
        if (GENERIC_DEFS.has(n.type)) {
            const name = n.childForFieldName?.("name")?.text, tp = n.childForFieldName?.("type_parameters");
            const tps = (tp?.namedChildren ?? []).map((ch) => ch.type === "type_identifier" ? ch.text : (ch.type === "type_parameter" || ch.type === "constrained_type_parameter") ? ch.namedChildren.find((c) => c.type === "type_identifier")?.text : null).filter(Boolean);
            if (name && tps.length) typeParamsByType.set(name, tps);
            if (n.type === "struct_item" && name) {
                const body = n.childForFieldName?.("body"), fields = new Map();
                for (const f of body?.namedChildren ?? []) {
                    if (f.type !== "field_declaration") continue;
                    const fn = f.childForFieldName?.("name")?.text, ft = rustTypeName(f.childForFieldName?.("type"));
                    if (fn && ft) fields.set(fn, ft);
                }
                if (body) fieldsByStruct.set(name, fields);
            }
        } else if (n.type === "function_item") {
            const name = n.childForFieldName?.("name")?.text, rt = rustTypeName(n.childForFieldName?.("return_type")), owner = rustEnclosingOwner(n, true);
            const eff = rt === "Self" && owner ? owner : rt;
            if (name && eff && /^[A-Z]/.test(eff)) fnReturns.set(owner ? `${owner}.${name}` : name, eff);
        }
    });
    return { fieldsByStruct, typeParamsByType, fnReturns, fnBindingsCache };
}

function inferRustStructExpr(val, ctx, vars, owner = null) {
    const typeName = rustTypeName(val.childForFieldName?.("name")), body = val.childForFieldName?.("body");
    if (!typeName) return null;
    if (!body) return { type: typeName, typeArgs: null };
    const tParams = ctx.typeParamsByType.get(typeName), fields = ctx.fieldsByStruct.get(typeName);
    const fieldArgType = (fval) => {
        if (!fval) return null;
        let t = null;
        if (fval.type === "identifier") t = /^[A-Z]/.test(fval.text) ? fval.text : (vars.get(fval.text)?.type && !vars.get(fval.text).type.startsWith("{") ? vars.get(fval.text).type : null);
        else if (fval.type === "struct_expression") t = rustTypeName(fval.childForFieldName?.("name"));
        else if (fval.type === "call_expression") t = inferRustCallReturnType(fval, owner, ctx, vars);
        return t && (!tParams || !tParams.includes(t)) ? t : null;
    };
    if (tParams && fields) {
        const typeArgs = Array(tParams.length).fill(null);
        for (let i = 0; i < body.namedChildCount; i++) {
            const fi = body.namedChild(i);
            if (fi?.type !== "field_initializer") continue;
            const fn = fi.childForFieldName?.("field")?.text ?? fi.namedChildren.find((c) => c.type === "field_identifier")?.text;
            const tpIdx = fn && fields.has(fn) ? tParams.indexOf(fields.get(fn)) : -1;
            const at = tpIdx >= 0 ? fieldArgType(fi.childForFieldName?.("value") ?? fi.namedChild(fi.namedChildCount - 1)) : null;
            if (at) typeArgs[tpIdx] = at;
        }
        return { type: typeName, typeArgs: typeArgs.every(Boolean) ? typeArgs : null };
    }
    const inferred = [];
    for (let i = 0; i < body.namedChildCount; i++) {
        const fi = body.namedChild(i);
        if (fi?.type !== "field_initializer") continue;
        const at = fieldArgType(fi.childForFieldName?.("value") ?? fi.namedChild(fi.namedChildCount - 1));
        if (at) inferred.push(at);
    }
    return { type: typeName, typeArgs: inferred.length ? inferred : null };
}

function inferRustCallReturnType(val, owner, ctx, vars) {
    const fn = val.childForFieldName?.("function");
    if (fn?.type === "scoped_identifier") {
        const seg = fn.childForFieldName?.("path")?.text?.split("::").pop();
        const ro = seg === "Self" ? owner : (seg && /^[A-Z]/.test(seg) ? seg : null), m = fn.childForFieldName?.("name")?.text;
        return ro && m ? (ctx.fnReturns.get(`${ro}.${m}`) ?? (m === "new" ? ro : null)) : ro;
    }
    if (fn?.type === "field_expression") {
        const base = fn.childForFieldName?.("value"), fld = fn.childForFieldName?.("field")?.text;
        const bt = base?.type === "identifier" ? (base.text === "self" ? owner : vars.get(base.text)?.type ?? null) : null;
        return bt && fld ? (ctx.fnReturns.get(`${bt}.${fld}`) ?? null) : null;
    }
    return fn?.type === "identifier" ? (ctx.fnReturns.get(fn.text) ?? null) : null;
}

function inferRustLetBinding(n, owner, ctx, vars) {
    const ann = rustTypeInfo(n.childForFieldName?.("type"));
    if (ann?.type) return ann;
    const val = n.childForFieldName?.("value");
    if (val?.type === "struct_expression") return inferRustStructExpr(val, ctx, vars, owner);
    if (val?.type === "closure_expression") return { type: "{closure}", typeArgs: null };
    if (val?.type !== "call_expression") return null;
    const ret = inferRustCallReturnType(val, owner, ctx, vars);
    return ret ? { type: ret, typeArgs: null } : null;
}

function collectRustFnBindings(fnNode, ctx) {
    const vars = new Map(), owner = rustEnclosingOwner(fnNode, true);
    if (owner) vars.set("self", { type: owner, typeArgs: null });
    for (const p of fnNode.childForFieldName?.("parameters")?.namedChildren ?? []) {
        if (p.type !== "parameter") continue;
        const pat = p.childForFieldName?.("pattern"), ti = rustTypeInfo(p.childForFieldName?.("type"));
        if (pat?.type === "identifier") vars.set(pat.text, ti?.type ? ti : { type: "{param}", typeArgs: null });
    }
    walkBreadth(fnNode.childForFieldName?.("body"), (n) => {
        if (n.type === "function_item" && n !== fnNode) return false;
        if (n.type === "let_declaration") {
            const pat = n.childForFieldName?.("pattern");
            const res = pat?.type === "identifier" ? inferRustLetBinding(n, owner, ctx, vars) : null;
            if (res?.type) vars.set(pat.text, res);
        } else if (n.type === "let_condition") {
            const pat = n.childForFieldName?.("pattern"), val = n.childForFieldName?.("value");
            const bound = pat?.type === "identifier" ? pat.text : (pat?.type === "tuple_struct_pattern" || pat?.type === "tuple_pattern") ? pat.namedChildren?.find((c) => c.type === "identifier")?.text : null;
            const fn = val?.type === "call_expression" ? val.childForFieldName?.("function") : null;
            const guess = fn?.type === "identifier" ? ctx.fnReturns.get(fn.text) : null;
            if (bound && guess) vars.set(bound, { type: guess, typeArgs: null });
        } else if (n.type === "closure_expression") {
            for (const p of n.childForFieldName?.("parameters")?.namedChildren ?? []) {
                const pat = p.type === "parameter" ? p.childForFieldName?.("pattern") : p;
                if (pat?.type === "identifier" && !vars.has(pat.text)) vars.set(pat.text, { type: "{param}", typeArgs: null });
            }
        }
    });
    return vars;
}

const getBindings = (node, ctx) => resolveBreadthNodeBindings(node, ctx, "function_item", "function_item", collectRustFnBindings);

function inferRustExprInfo(expr, nameNode, ctx, depth = 0) {
    if (!expr || depth > 4) return null;
    if (expr.type === "self" || (expr.type === "identifier" && expr.text === "self")) { const o = rustEnclosingOwner(nameNode); return o ? { type: o, typeArgs: null } : null; }
    if (expr.type === "identifier") { const b = getBindings(nameNode, ctx)?.get(expr.text); return !b || b.type === "{param}" || b.type === "{closure}" ? null : b; }
    if (expr.type !== "field_expression") return null;
    const base = inferRustExprInfo(expr.childForFieldName?.("value"), nameNode, ctx, depth + 1), fld = expr.childForFieldName?.("field")?.text;
    const ft = base?.type && fld ? ctx.fieldsByStruct.get(base.type)?.get(fld) : null;
    if (!ft) return null;
    const tps = ctx.typeParamsByType.get(base.type), idx = tps && base.typeArgs ? tps.indexOf(ft) : -1;
    return { type: idx >= 0 && idx < base.typeArgs.length ? base.typeArgs[idx] : ft, typeArgs: null };
}

function unwindRustCallChain(recv, nameNode, ctx) {
    const chain = [];
    let cur = recv;
    for (let d = 0; cur?.type === "call_expression" && d < 8; d++) {
        const fn = cur.childForFieldName?.("function");
        if (fn?.type === "field_expression") {
            const m = fn.childForFieldName?.("field")?.text;
            if (!m) return null;
            chain.unshift(m); cur = fn.childForFieldName?.("value");
        } else if (fn?.type === "scoped_identifier") {
            const seg = (fn.childForFieldName?.("path")?.text ?? "").split("::").pop() ?? "", owner = seg === "Self" ? rustEnclosingOwner(nameNode) : seg;
            const m = fn.childForFieldName?.("name")?.text;
            if (!owner || !m || !/^[A-Z]/.test(owner)) return null;
            chain.unshift(m); return { recvType: owner, chain };
        } else if (fn?.type === "identifier") return { factoryName: fn.text, chain };
        else return null;
    }
    if (!cur || !chain.length) return null;
    const base = inferRustExprInfo(cur, nameNode, ctx, 0);
    return base?.type ? { recvType: base.type, ...(base.typeArgs ? { typeArgs: base.typeArgs } : {}), chain } : null;
}

export function createRustCallResolver(ctx) {
    return (nameNode) => {
        const parent = nameNode.parent;
        if (!parent) return null;
        if (parent.type === "scoped_identifier") {
            const seg = (parent.childForFieldName?.("path")?.text ?? "").split("::").pop() ?? "", owner = seg === "Self" ? rustEnclosingOwner(nameNode) : seg;
            return owner && /^[A-Z]/.test(owner) ? { viaMember: true, recvType: owner } : null;
        }
        if (parent.type === "field_expression") {
            const recv = parent.childForFieldName?.("value");
            if (recv?.type === "call_expression") { const rc = unwindRustCallChain(recv, nameNode, ctx); return rc ? { viaMember: true, recvChain: rc } : { viaMember: true }; }
            const info = inferRustExprInfo(recv, nameNode, ctx, 0);
            return info?.type ? { viaMember: true, recvType: info.type, ...(info.typeArgs ? { recvTypeArgs: info.typeArgs } : {}) } : { viaMember: true };
        }
        if (parent.type === "call_expression" && getBindings(nameNode, ctx)?.get(nameNode.text)?.type === "{closure}") return { sameFileOnly: true };
        return null;
    };
}

function expandRustUseTree(node, prefix, out, aliasAs = null, depth = 0) {
    if (!node || depth > MAX_BREADTH_AST_DEPTH) return;
    const flatten = (p, acc = [], d = 0) => {
        if (!p || d > MAX_BREADTH_AST_DEPTH) return acc;
        if (p.type === "scoped_identifier") {
            flatten(p.childForFieldName?.("path"), acc, d + 1);
            const nm = p.childForFieldName?.("name")?.text;
            if (nm) acc.push(nm);
        } else if (p.text) acc.push(p.text);
        return acc;
    };
    const emit = (parts, alias = aliasAs, isWildcard = false) => {
        if (!parts.length || RUST_STD_CRATES.has(parts[0])) return;
        const item = parts[parts.length - 1];
        out.push({ spec: parts.join("/"), localName: item, exportedName: alias || item, isWildcard });
    };
    if (node.type === "scoped_use_list") {
        const nextPfx = [...prefix, ...flatten(node.childForFieldName?.("path"))];
        const list = node.childForFieldName?.("list");
        for (let i = 0; i < (list?.namedChildCount ?? 0); i++) expandRustUseTree(list.namedChild(i), nextPfx, out, null, depth + 1);
    } else if (node.type === "use_list") {
        for (let i = 0; i < (node.namedChildCount ?? 0); i++) expandRustUseTree(node.namedChild(i), prefix, out, null, depth + 1);
    } else if (node.type === "use_as_clause") {
        expandRustUseTree(node.childForFieldName?.("path"), prefix, out, node.childForFieldName?.("alias")?.text ?? null, depth + 1);
    } else if (node.type === "use_wildcard") {
        emit([...prefix, ...(node.namedChildCount ? flatten(node.namedChild(0)) : [])], null, true);
    } else if (node.type === "self" && prefix.length) {
        emit(prefix, aliasAs, false);
    } else if (node.type === "scoped_identifier" || node.type === "identifier" || node.type === "crate" || node.type === "super") {
        emit([...prefix, ...flatten(node)], aliasAs, false);
    }
}

function rustAttrPathTarget(modNode) {
    for (let sib = modNode?.previousNamedSibling; sib; sib = sib.previousNamedSibling) {
        if (sib.type === "line_comment" || sib.type === "block_comment") continue;
        if (sib.type !== "attribute_item") break;
        const attr = sib.namedChildren?.find((c) => c.type === "attribute");
        if ((attr?.childForFieldName?.("name")?.text ?? attr?.namedChildren?.[0]?.text) !== "path") continue;
        const val = attr.childForFieldName?.("value") ?? attr.namedChildren?.find((c) => c.type === "string_literal");
        const str = firstBreadthDesc(val ?? attr, "string_content")?.text ?? val?.text?.replace(/^"|"$/g, "");
        if (str) return str.trim();
    }
    return null;
}

function recordRustUseDeclaration(n, rel, line, specsSeen, importedSymbols, rawEdges) {
    const isPub = Boolean(n.namedChildren?.some((c) => c.type === "visibility_modifier" && c.text.trim().startsWith("pub")));
    const entries = [];
    expandRustUseTree(n.childForFieldName?.("argument"), [], entries, null);
    for (const item of entries) {
        if (!item.isWildcard && item.exportedName) importedSymbols.set(item.exportedName, { spec: item.spec, name: item.localName });
        if (!specsSeen.has(item.spec)) { specsSeen.add(item.spec); rawEdges.push({ source: rel, relation: "imports", specifier: item.spec, file: rel, line }); }
        if (isPub) rawEdges.push({ source: rel, relation: "reexports", specifier: item.spec, exportedName: item.exportedName, localName: item.localName, ...(item.isWildcard ? { star: true } : {}), file: rel, line });
    }
}

function recordRustIncludeMacro(n, rel, line, rawEdges) {
    if (n.childForFieldName?.("macro")?.text?.trim() !== "include") return;
    const tt = n.namedChildren?.find((c) => c.type === "token_tree");
    const strNode = tt && (firstBreadthDesc(tt, "string_literal") ?? firstBreadthDesc(tt, "raw_string_literal"));
    const raw = strNode?.text?.trim(), rawM = raw && /^r(#*)"([\s\S]*)"\1$/.exec(raw);
    const spec = rawM ? rawM[2].trim() : (raw?.startsWith('"') && raw.endsWith('"') && raw.length >= 2 ? raw.slice(1, -1).trim() : null);
    if (spec && !spec.includes("concat!") && !spec.includes("env!"))
        rawEdges.push({ source: rel, relation: "imports", specifier: spec.startsWith(".") ? spec : `./${spec}`, isRustInclude: true, file: rel, line });
}

export function extractRustImportsAndExtras(root, rel, defs, rawEdges) {
    const defByName = new Map();
    for (const d of defs) if (d.kind !== "function" && d.kind !== "method" && !defByName.has(d.name)) defByName.set(d.name, d.id);
    const specsSeen = new Set(), importedSymbols = new Map();
    const visit = (n, modPrefix, depth = 0) => {
        if (!n || depth > MAX_BREADTH_AST_DEPTH) return;
        const line = n.startPosition.row + 1;
        if (n.type === "use_declaration") recordRustUseDeclaration(n, rel, line, specsSeen, importedSymbols, rawEdges);
        else if (n.type === "mod_item") {
            const body = n.childForFieldName?.("body"), modName = n.childForFieldName?.("name")?.text;
            if (!body) {
                const attrPath = rustAttrPathTarget(n);
                const spec = attrPath ? (attrPath.startsWith(".") ? attrPath : `./${attrPath}`) : (modName ? (modPrefix.length ? `${modPrefix.join("/")}/${modName}` : modName) : null);
                if (spec) rawEdges.push({ source: rel, relation: "imports", specifier: spec, isRustMod: true, ...(modPrefix.length ? { rustModPrefix: modPrefix } : {}), file: rel, line });
                return;
            }
            const nextPfx = modName ? [...modPrefix, modName] : modPrefix;
            for (let i = 0; i < body.namedChildCount; i++) visit(body.namedChild(i), nextPfx, depth + 1);
            return;
        }
        else if (n.type === "macro_invocation") recordRustIncludeMacro(n, rel, line, rawEdges);
        else if (n.type === "impl_item") {
            const traitName = rustTypeName(n.childForFieldName?.("trait")), typeName = rustTypeName(n.childForFieldName?.("type"));
            if (traitName && typeName) rawEdges.push({ source: defByName.get(typeName) ?? rel, ownerName: typeName, relation: "implements", name: traitName, file: rel, line });
        }
        for (let i = 0; i < (n.namedChildCount ?? 0); i++) { const c = n.namedChild(i); if (c) visit(c, modPrefix, depth + 1); }
    };
    visit(root, [], 0);
    return importedSymbols;
}

export function extractRustCallbackRefs(root, rel, defs, rawEdges, importedSymbols, ctx) {
    const sameFileFns = new Set(defs.filter((d) => d.kind === "function").map((d) => d.name));
    walkBreadth(root, (n) => {
        if (n.type !== "call_expression") return;
        const args = n.childForFieldName?.("arguments");
        if (!args) return;
        const enc = enclosingDef(defs, n.startIndex), vars = enc ? getBindings(args, ctx) : null, source = enc?.id ?? rel;
        for (const arg of args.namedChildren) {
            if (arg.type !== "identifier" || vars?.has(arg.text)) continue;
            const line = arg.startPosition.row + 1, imp = importedSymbols.get(arg.text);
            if (imp) rawEdges.push({ source, relation: "references", file: rel, name: imp.name, specifier: imp.spec, line });
            else if (sameFileFns.has(arg.text)) rawEdges.push({ source, relation: "references", file: rel, name: arg.text, sameFileOnly: true, line });
        }
    });
}
