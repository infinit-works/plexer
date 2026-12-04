import { enclosingDef } from "../extract/ast.js";
import { collectBreadthDesc, pushHeritageEdge, resolveBreadthNodeBindings } from "./shared.js";

const FN_BOUNDARY = new Set(["function_definition", "lambda_expression"]);

export function extractIncludes(root, rel, rawEdges) {
    const seen = new Set();
    const visitIncludeNode = (n) => {
        if (n.type === "preproc_include") {
            const raw = (n.childForFieldName?.("path")?.text ?? "").trim();
            if (raw.startsWith('"') && raw.endsWith('"')) {
                const spec = raw.slice(1, -1).trim();
                if (spec && !seen.has(`q:${spec}`)) {
                    seen.add(`q:${spec}`);
                    rawEdges.push({
                        source: rel,
                        relation: "imports",
                        specifier: spec,
                        file: rel,
                        line: n.startPosition.row + 1,
                    });
                }
            }
            else if (raw.startsWith("<") && raw.endsWith(">")) {
                const spec = raw.slice(1, -1).trim();
                if (spec && !seen.has(`a:${spec}`)) {
                    seen.add(`a:${spec}`);
                    rawEdges.push({
                        source: rel,
                        relation: "imports",
                        specifier: spec,
                        angleInclude: true,
                        optionalSubmodule: true,
                        file: rel,
                        line: n.startPosition.row + 1,
                    });
                }
            }
        }
        for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
            const c = n.namedChild?.(i);
            if (c)
                visitIncludeNode(c);
        }
    };
    visitIncludeNode(root);
}

export function classifyCCppFnNode(node) {
    if (node?.type === "preproc_function_def")
        return "def";
    let cur = node;
    while (cur) {
        if (cur.type === "function_definition")
            return "def";
        if (cur.type === "compound_statement" || cur.type === "parameter_declaration" || cur.type === "type_definition")
            return null;
        if (cur.type === "declaration" || cur.type === "field_declaration")
            return "proto";
        cur = cur.parent;
    }
    return null;
}

export function cppQualifiedScopeName(defNode) {
    let cur = defNode;
    while (cur) {
        if (cur.type === "qualified_identifier") {
            const sc = cur.childForFieldName?.("scope")?.text?.trim();
            if (sc) {
                const stripped = sc.replace(/<[^>]*>/g, "").trim();
                const parts = stripped.split("::").filter(Boolean);
                return parts[parts.length - 1] ?? null;
            }
        }
        cur = cur.childForFieldName?.("declarator");
    }
    return null;
}

export function cppEnclosingOwner(defKind, defNode, scopeNode) {
    if (defKind !== "function" && defKind !== "method" && defKind !== "property" && defKind !== "variable" && defKind !== "constant")
        return null;
    const outOfLine = cppQualifiedScopeName(defNode);
    if (outOfLine)
        return outOfLine;
    for (let cur = scopeNode?.parent; cur; cur = cur.parent) {
        if (FN_BOUNDARY.has(cur.type))
            break;
        if (cur.type === "class_specifier" || cur.type === "struct_specifier")
            return cur.childForFieldName?.("name")?.text?.trim() ?? null;
    }
    return null;
}

function collectCppTemplateArgs(argsNode) {
    if (!argsNode)
        return null;
    const typeArgs = [];
    for (let i = 0; i < argsNode.namedChildCount; i++) {
        const ch = argsNode.namedChild(i);
        const inner = ch?.type === "type_descriptor" ? ch.childForFieldName?.("type") ?? ch.namedChild?.(0) : ch;
        const argType = cppTypeInfo(inner)?.type;
        if (argType)
            typeArgs.push(argType);
    }
    return typeArgs.length > 0 ? typeArgs : null;
}

function cppTypeInfo(node) {
    if (!node)
        return null;
    if (node.type === "type_identifier" || node.type === "identifier")
        return { type: node.text, typeArgs: null };
    if (node.type === "qualified_identifier") {
        const name = node.childForFieldName?.("name")?.text;
        return name ? { type: name, typeArgs: null } : null;
    }
    if (node.type === "template_type") {
        const name = cppTypeInfo(node.childForFieldName?.("name"))?.type;
        if (!name)
            return null;
        return { type: name, typeArgs: collectCppTemplateArgs(node.childForFieldName?.("arguments")) };
    }
    return null;
}

function collectCppTemplateParams(tplDecl) {
    if (tplDecl?.type !== "template_declaration")
        return null;
    const params = tplDecl.childForFieldName?.("parameters");
    if (!params)
        return null;
    const out = [];
    for (let i = 0; i < params.namedChildCount; i++) {
        const p = params.namedChild(i);
        if (p?.type === "type_parameter_declaration" || p?.type === "optional_type_parameter_declaration") {
            const tid = p.namedChildren.find((c) => c.type === "type_identifier")?.text;
            if (tid)
                out.push(tid);
        }
    }
    return out.length > 0 ? out : null;
}

function unwrapDeclaratorFnName(decl) {
    let cur = decl;
    while (cur) {
        if (cur.type === "function_declarator") {
            const inner = cur.childForFieldName?.("declarator");
            if (inner?.type === "identifier" || inner?.type === "field_identifier")
                return { name: inner.text, owner: null };
            if (inner?.type === "qualified_identifier") {
                const sc = inner.childForFieldName?.("scope")?.text?.replace(/<[^>]*>/g, "").split("::").pop();
                const fn = inner.childForFieldName?.("name")?.text;
                return { name: fn ?? null, owner: sc ?? null };
            }
            return { name: null, owner: null };
        }
        cur = cur.childForFieldName?.("declarator") ?? cur.namedChildren?.find((c) => c.type.includes("declarator"));
    }
    return { name: null, owner: null };
}

export function createCppExtractorContext(root) {
    const typeParamsByType = new Map();
    const fnReturns = new Map();
    const fnBindingsCache = new WeakMap();
    const visit = (n) => {
        if (n.type === "template_declaration") {
            const tps = collectCppTemplateParams(n);
            const cls = n.namedChildren.find((c) => c.type === "class_specifier" || c.type === "struct_specifier");
            const clsName = cls?.childForFieldName?.("name")?.text;
            if (clsName && tps)
                typeParamsByType.set(clsName, tps);
        }
        if (n.type === "function_definition" || n.type === "field_declaration" || n.type === "declaration") {
            const retInfo = cppTypeInfo(n.childForFieldName?.("type"));
            const decl = n.childForFieldName?.("declarator");
            const { name, owner: qualOwner } = unwrapDeclaratorFnName(decl);
            if (name && retInfo?.type) {
                const encOwner = qualOwner ?? cppEnclosingOwner("method", decl, n);
                const key = encOwner ? `${encOwner}.${name}` : name;
                fnReturns.set(key, retInfo);
            }
        }
        for (let i = 0; i < (n.namedChildCount ?? 0); i++)
            visit(n.namedChild(i));
    };
    visit(root);
    return { typeParamsByType, fnReturns, fnBindingsCache };
}

function unwrapVarDeclName(decl) {
    let cur = decl;
    for (let i = 0; cur && i < 6; i++) {
        if (cur.type === "identifier" || cur.type === "field_identifier")
            return cur.text;
        if (cur.type === "init_declarator" || cur.type === "pointer_declarator" || cur.type === "reference_declarator") {
            cur = cur.childForFieldName?.("declarator") ?? cur.namedChild?.(0);
            continue;
        }
        return null;
    }
    return null;
}

function recordCppDeclarationBindings(n, vars) {
    const ti = cppTypeInfo(n.childForFieldName?.("type"));
    for (let i = 0; i < n.namedChildCount; i++) {
        const ch = n.namedChild(i);
        if (ch?.type !== "init_declarator" && ch?.type !== "identifier" && ch?.type !== "pointer_declarator")
            continue;
        const vname = unwrapVarDeclName(ch);
        if (vname)
            vars.set(vname, ti?.type ? ti : { type: "{local}", typeArgs: null });
    }
}

function scanCppBindingNode(n, fnNode, vars) {
    if ((n.type === "function_definition" || n.type === "lambda_expression") && n !== fnNode)
        return;
    if (n.type === "parameter_declaration") {
        const ti = cppTypeInfo(n.childForFieldName?.("type"));
        const vname = unwrapVarDeclName(n.childForFieldName?.("declarator"));
        if (vname)
            vars.set(vname, ti?.type ? ti : { type: "{param}", typeArgs: null });
    }
    else if (n.type === "declaration") {
        recordCppDeclarationBindings(n, vars);
    }
    for (let i = 0; i < (n.namedChildCount ?? 0); i++)
        scanCppBindingNode(n.namedChild(i), fnNode, vars);
}

function collectCppFnBindings(fnNode) {
    const vars = new Map();
    scanCppBindingNode(fnNode, fnNode, vars);
    return vars;
}

function resolveCppNodeBindings(node, ctx) {
    return resolveBreadthNodeBindings(node, ctx, "function_definition", "lambda_expression", collectCppFnBindings);
}

function unwindCppCallChain(recv, nameNode, ctx) {
    const chain = [];
    let cur = recv;
    for (let depth = 0; cur?.type === "call_expression" && depth < 8; depth++) {
        const fn = cur.childForFieldName?.("function");
        if (fn?.type === "field_expression") {
            const m = fn.childForFieldName?.("field")?.text;
            if (!m)
                return null;
            chain.unshift(m);
            cur = fn.childForFieldName?.("argument");
        }
        else if (fn?.type === "qualified_identifier") {
            const sc = fn.childForFieldName?.("scope")?.text?.replace(/<[^>]*>/g, "").split("::").pop();
            const m = fn.childForFieldName?.("name")?.text;
            if (!sc || !m)
                return null;
            chain.unshift(m);
            return { recvType: sc, chain };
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
    if (cur.type === "identifier") {
        const b = resolveCppNodeBindings(nameNode, ctx)?.get(cur.text);
        if (!b?.type || b.type === "{param}" || b.type === "{local}")
            return null;
        return {
            recvType: b.type,
            ...(b.typeArgs ? { typeArgs: b.typeArgs } : {}),
            chain,
        };
    }
    return null;
}

export function createCppCallResolver(ctx) {
    return (nameNode) => {
        const parent = nameNode.parent;
        if (!parent)
            return null;
        if (parent.type === "new_expression")
            return { kinds: ["class", "struct"] };
        if (parent.type === "qualified_identifier") {
            const sc = parent.childForFieldName?.("scope")?.text?.replace(/<[^>]*>/g, "").split("::").pop();
            return sc ? { viaMember: true, recvType: sc } : null;
        }
        if (parent.type === "field_expression") {
            const arg = parent.childForFieldName?.("argument");
            if (!arg)
                return { viaMember: true };
            if (arg.type === "call_expression") {
                const recvChain = unwindCppCallChain(arg, nameNode, ctx);
                return recvChain ? { viaMember: true, recvChain } : { viaMember: true };
            }
            if (arg.type === "identifier") {
                const b = resolveCppNodeBindings(nameNode, ctx)?.get(arg.text);
                if (!b?.type || b.type === "{param}" || b.type === "{local}")
                    return { viaMember: true };
                return {
                    viaMember: true,
                    recvType: b.type,
                    ...(b.typeArgs ? { recvTypeArgs: b.typeArgs } : {}),
                };
            }
            return { viaMember: true };
        }
        return null;
    };
}

export function extractCppExtras(root, rel, defs, rawEdges) {
    const sameFileFns = new Set(defs.filter((d) => d.kind === "function").map((d) => d.name));
    const visit = (n) => {
        if (n.type === "base_class_clause") {
            for (const tid of collectBreadthDesc(n, "type_identifier"))
                pushHeritageEdge(defs, rawEdges, rel, n, "extends", tid.text);
        }
        else if (n.type === "call_expression" && sameFileFns.size > 0) {
            const args = n.childForFieldName?.("arguments");
            if (args) {
                const enc = enclosingDef(defs, n.startIndex);
                for (let i = 0; i < args.namedChildCount; i++) {
                    const arg = args.namedChild(i);
                    if (arg?.type === "identifier" && sameFileFns.has(arg.text)) {
                        rawEdges.push({
                            source: enc ? enc.id : rel,
                            relation: "references",
                            file: rel,
                            name: arg.text,
                            sameFileOnly: true,
                            line: arg.startPosition.row + 1,
                        });
                    }
                }
            }
        }
        for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
            const c = n.namedChild(i);
            if (c)
                visit(c);
        }
    };
    visit(root);
}
