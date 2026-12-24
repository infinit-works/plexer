import { enclosingDef } from "../extract/ast.js";
import { collectBreadthDesc, pushHeritageEdge, resolveBreadthNodeBindings, walkBreadth } from "./shared.js";

const FN_BOUNDARY = new Set(["function_definition", "lambda_expression"]);
const MEMBER_DEF_KINDS = new Set(["function", "method", "property", "variable", "constant"]);
const scopeLeaf = (sc) => sc?.replace(/<[^>]*>/g, "").trim().split("::").filter(Boolean).pop() ?? null;

export function extractIncludes(root, rel, rawEdges) {
    const seen = new Set();
    walkBreadth(root, (n) => {
        if (n.type !== "preproc_include") return;
        const raw = (n.childForFieldName?.("path")?.text ?? "").trim();
        const isAngle = raw.startsWith("<") && raw.endsWith(">"), isQuote = raw.startsWith('"') && raw.endsWith('"');
        if (!isAngle && !isQuote) return;
        const spec = raw.slice(1, -1).trim(), key = `${isAngle ? "a" : "q"}:${spec}`;
        if (!spec || seen.has(key)) return;
        seen.add(key);
        rawEdges.push({ source: rel, relation: "imports", specifier: spec, ...(isAngle ? { angleInclude: true, optionalSubmodule: true } : {}), file: rel, line: n.startPosition.row + 1 });
    });
}

export function classifyCCppFnNode(node) {
    if (node?.type === "preproc_function_def") return "def";
    for (let cur = node; cur; cur = cur.parent) {
        if (cur.type === "function_definition") return "def";
        if (cur.type === "compound_statement" || cur.type === "parameter_declaration" || cur.type === "type_definition") return null;
        if (cur.type === "declaration" || cur.type === "field_declaration") return "proto";
    }
    return null;
}

export function cppEnclosingOwner(defKind, defNode, scopeNode) {
    if (!MEMBER_DEF_KINDS.has(defKind)) return null;
    for (let cur = defNode; cur; cur = cur.childForFieldName?.("declarator")) {
        if (cur.type === "qualified_identifier") {
            const sc = scopeLeaf(cur.childForFieldName?.("scope")?.text);
            if (sc) return sc;
        }
    }
    for (let cur = scopeNode?.parent; cur; cur = cur.parent) {
        if (FN_BOUNDARY.has(cur.type)) break;
        if (cur.type === "class_specifier" || cur.type === "struct_specifier") return cur.childForFieldName?.("name")?.text?.trim() ?? null;
    }
    return null;
}

const TEMPLATE_ARG_STOP = new Set(["template_argument_list"]);

function cppTypeInfo(node) {
    if (!node) return null;
    if (node.type === "type_identifier" || node.type === "identifier") return { type: node.text, typeArgs: null };
    if (node.type === "qualified_identifier") return cppTypeInfo(node.childForFieldName?.("name"));
    if (node.type !== "template_type") return null;
    const name = cppTypeInfo(node.childForFieldName?.("name"))?.type;
    if (!name) return null;
    const argsNode = node.childForFieldName?.("arguments"), typeArgs = [];
    for (let i = 0; i < (argsNode?.namedChildCount ?? 0); i++) {
        const ch = argsNode.namedChild(i);
        const t = cppTypeInfo(ch?.type === "type_descriptor" ? (ch.childForFieldName?.("type") ?? ch.namedChild?.(0)) : ch)?.type;
        if (t) typeArgs.push(t);
    }
    return { type: name, typeArgs: typeArgs.length ? typeArgs : null };
}

function unwrapDeclaratorFnName(decl) {
    for (let cur = decl; cur; cur = cur.childForFieldName?.("declarator") ?? cur.namedChildren?.find((c) => c.type.includes("declarator"))) {
        if (cur.type !== "function_declarator") continue;
        const inner = cur.childForFieldName?.("declarator");
        if (inner?.type === "identifier" || inner?.type === "field_identifier") return { name: inner.text, owner: null };
        if (inner?.type === "qualified_identifier") return { name: inner.childForFieldName?.("name")?.text ?? null, owner: scopeLeaf(inner.childForFieldName?.("scope")?.text) };
        break;
    }
    return { name: null, owner: null };
}

export function createCppExtractorContext(root) {
    const typeParamsByType = new Map(), fnReturns = new Map(), fnBindingsCache = new WeakMap();
    walkBreadth(root, (n) => {
        if (n.type === "template_declaration") {
            const params = n.childForFieldName?.("parameters");
            const tps = (params?.namedChildren ?? []).filter((p) => p.type === "type_parameter_declaration" || p.type === "optional_type_parameter_declaration")
                .map((p) => p.namedChildren.find((c) => c.type === "type_identifier")?.text).filter(Boolean);
            const clsName = n.namedChildren.find((c) => c.type === "class_specifier" || c.type === "struct_specifier")?.childForFieldName?.("name")?.text;
            if (clsName && tps.length) typeParamsByType.set(clsName, tps);
        }
        if (n.type === "function_definition" || n.type === "field_declaration" || n.type === "declaration") {
            const retInfo = cppTypeInfo(n.childForFieldName?.("type")), decl = n.childForFieldName?.("declarator");
            const { name, owner: qualOwner } = unwrapDeclaratorFnName(decl);
            if (name && retInfo?.type) {
                const enc = qualOwner ?? cppEnclosingOwner("method", decl, n);
                fnReturns.set(enc ? `${enc}.${name}` : name, retInfo);
            }
        }
    });
    return { typeParamsByType, fnReturns, fnBindingsCache };
}

function unwrapVarDeclName(decl) {
    let cur = decl;
    for (let i = 0; cur && i < 6; i++) {
        if (cur.type === "identifier" || cur.type === "field_identifier") return cur.text;
        if (cur.type === "init_declarator" || cur.type === "pointer_declarator" || cur.type === "reference_declarator") cur = cur.childForFieldName?.("declarator") ?? cur.namedChild?.(0);
        else return null;
    }
    return null;
}

function collectCppFnBindings(fnNode) {
    const vars = new Map();
    walkBreadth(fnNode, (n) => {
        if (FN_BOUNDARY.has(n.type) && n !== fnNode) return false;
        if (n.type === "parameter_declaration") {
            const ti = cppTypeInfo(n.childForFieldName?.("type")), vn = unwrapVarDeclName(n.childForFieldName?.("declarator"));
            if (vn) vars.set(vn, ti?.type ? ti : { type: "{param}", typeArgs: null });
        } else if (n.type === "declaration") {
            const ti = cppTypeInfo(n.childForFieldName?.("type"));
            for (const ch of n.namedChildren) {
                if (ch.type !== "init_declarator" && ch.type !== "identifier" && ch.type !== "pointer_declarator" && ch.type !== "reference_declarator") continue;
                const vn = unwrapVarDeclName(ch);
                if (vn) vars.set(vn, ti?.type ? ti : { type: "{local}", typeArgs: null });
            }
        }
    });
    return vars;
}

const getBindings = (node, ctx) => resolveBreadthNodeBindings(node, ctx, "function_definition", "lambda_expression", collectCppFnBindings);

function unwindCppCallChain(recv, nameNode, ctx) {
    const chain = [];
    let cur = recv;
    for (let d = 0; cur?.type === "call_expression" && d < 8; d++) {
        const fn = cur.childForFieldName?.("function");
        if (fn?.type === "field_expression") {
            const m = fn.childForFieldName?.("field")?.text;
            if (!m) return null;
            chain.unshift(m); cur = fn.childForFieldName?.("argument");
        } else if (fn?.type === "qualified_identifier") {
            const sc = scopeLeaf(fn.childForFieldName?.("scope")?.text), m = fn.childForFieldName?.("name")?.text;
            if (!sc || !m) return null;
            chain.unshift(m); return { recvType: sc, chain };
        } else if (fn?.type === "identifier") return { factoryName: fn.text, chain };
        else return null;
    }
    if (cur?.type !== "identifier" || !chain.length) return null;
    const b = getBindings(nameNode, ctx)?.get(cur.text);
    return b?.type && b.type !== "{param}" && b.type !== "{local}" ? { recvType: b.type, ...(b.typeArgs ? { typeArgs: b.typeArgs } : {}), chain } : null;
}

export function createCppCallResolver(ctx) {
    return (nameNode) => {
        const parent = nameNode.parent;
        if (!parent) return null;
        if (parent.type === "new_expression") return { kinds: ["class", "struct"] };
        if (parent.type === "qualified_identifier") { const sc = scopeLeaf(parent.childForFieldName?.("scope")?.text); return sc ? { viaMember: true, recvType: sc } : null; }
        if (parent.type !== "field_expression") return null;
        const arg = parent.childForFieldName?.("argument");
        if (arg?.type === "call_expression") { const rc = unwindCppCallChain(arg, nameNode, ctx); return rc ? { viaMember: true, recvChain: rc } : { viaMember: true }; }
        if (arg?.type === "identifier") {
            const b = getBindings(nameNode, ctx)?.get(arg.text);
            if (b?.type && b.type !== "{param}" && b.type !== "{local}") return { viaMember: true, recvType: b.type, ...(b.typeArgs ? { recvTypeArgs: b.typeArgs } : {}) };
        }
        return { viaMember: true };
    };
}

export function extractCppExtras(root, rel, defs, rawEdges) {
    const sameFileFns = new Set(defs.filter((d) => d.kind === "function").map((d) => d.name));
    walkBreadth(root, (n) => {
        if (n.type === "base_class_clause") {
            for (const tid of collectBreadthDesc(n, "type_identifier", [], TEMPLATE_ARG_STOP)) pushHeritageEdge(defs, rawEdges, rel, n, "extends", tid.text);
        } else if (n.type === "call_expression" && sameFileFns.size) {
            const args = n.childForFieldName?.("arguments"), enc = args ? enclosingDef(defs, n.startIndex) : null;
            for (const arg of args?.namedChildren ?? []) {
                if (arg.type === "identifier" && sameFileFns.has(arg.text)) {
                    rawEdges.push({ source: enc?.id ?? rel, relation: "references", file: rel, name: arg.text, sameFileOnly: true, line: arg.startPosition.row + 1 });
                }
            }
        }
    });
}
