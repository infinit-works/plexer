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
    scopedLookup,
    withSite,
} from "./core.js";
import { FN_VALUE_TYPES, resolveRecvFactory, tsNewTypeInfo, tsTypeNodeInfo, unwrapAwaitExpr } from "./bindings.js";
import { MAX_AST_DEPTH, MAX_MEMBER_CHAIN_DEPTH, pushSyntheticNode, tsScopeSegment } from "./lang-helpers.js";
import { tsDefaultExported } from "./visibility.js";
import { contentHash, searchBody } from "../../util/id.js";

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
const TS_TYPE_KINDS = new Set(["class", "interface", "struct"]);
const TS_FN_DECL_TYPES = new Set(["function_declaration", "generator_function_declaration", "method_definition"]);
const TS_MODULE_EXPORT_RHS_TYPES = new Set([...FN_VALUE_TYPES, "class", "class_declaration", "function_declaration", "generator_function_declaration"]);
const TS_EXTRAS_SKIP_TYPES = new Set([
    "import_statement", "export_clause", "import_clause", "interface_declaration", "type_alias_declaration",
    "enum_declaration", "type_annotation", "type_parameters", "extends_clause", "implements_clause",
    "class_heritage", "return_statement", "member_expression", "subscript_expression", "binary_expression",
    "unary_expression", "update_expression", "string", "template_string", "comment", "jsx_text",
]);

const readStringText = (node) =>
    node?.type === "string"
        ? (node.namedChildren.find((c) => c.type === "string_fragment")?.text ?? node.text.replace(/^['"]|['"]$/g, ""))
        : null;

const isThisReturnAnnotation = (fnNode) => {
    const retNode = fnNode.childForFieldName("return_type");
    return retNode?.namedChildren?.[0]?.type === "this_type" || retNode?.text?.replace(/^:\s*/, "").trim() === "this";
};

const pushFileEdge = (edges, ctx, relation, fields, siteNode) =>
    edges.push(withSite({ source: ctx.rel, relation, ...fields, file: ctx.rel }, siteNode));

const pushRefEdge = (edges, ctx, name, imp, siteNode, extra = null) =>
    edges.push(withSite({
        source: ctx.parentId,
        relation: "references",
        name: imp ? (imp.isDefault ? name : imp.name) : name,
        ...(imp?.specifier ? { specifier: imp.specifier } : {}),
        ...(imp?.isDefault ? { isDefault: true } : {}),
        ...(extra ?? {}),
        file: ctx.rel,
    }, siteNode));

function pushImportedReexport(edges, ctx, imp, exportedName, localText, siteNode, extraTypeOnly = false) {
    if (!imp?.specifier) return;
    pushFileEdge(edges, ctx, "reexports", {
        specifier: imp.specifier,
        exportedName,
        localName: imp.isDefault ? localText : imp.name,
        ...(imp.isDefault ? { isDefault: true } : {}),
        ...(imp.typeOnly || extraTypeOnly ? { typeOnly: true } : {}),
    }, siteNode);
}

function tsInferReturnTypeFromBody(bodyNode, enclosingClass, aliases) {
    if (!bodyNode) return null;
    const found = new Set();
    const visit = (n) => {
        if (!n || FN_VALUE_TYPES.has(n.type) || n.type === "function_declaration" || n.type === "generator_function_declaration" || n.type === "class_declaration") return;
        if (n.type === "return_statement") {
            const retExpr = unwrapAwaitExpr(n.namedChildren[0]);
            if (retExpr?.type === "this" && enclosingClass) found.add(enclosingClass);
            else if (retExpr?.type === "new_expression") {
                const nt = tsNewTypeInfo(retExpr, aliases, true);
                if (nt?.type) found.add(nt.type);
            }
            return;
        }
        for (const c of n.namedChildren ?? []) visit(c);
    };
    visit(bodyNode);
    return found.size === 1 ? [...found][0] : null;
}

function recordTypeArgsAndCtor(state, keys, typeNode, valNode) {
    const ann = state.hasAngle ? tsTypeNodeInfo(typeNode, state.aliases) : null;
    const newInfo = state.hasNew ? tsNewTypeInfo(valNode, state.aliases, true) : null;
    if (newInfo && !ann) for (const k of keys) state.concreteCtorVars.set(k, true);
    const args = ann?.typeArgs?.length ? ann.typeArgs : newInfo?.typeArgs;
    if (args?.length) for (const k of keys) state.varTypeArgs.set(k, args);
}

function recordVarDeclaratorExtras(node, scopePath, enclosingClass, ctx, state) {
    const nameNode = node.childForFieldName("name");
    const val = node.childForFieldName("value");
    if (nameNode?.type !== "identifier" || (val && FN_VALUE_TYPES.has(val.type))) return;
    recordTypeArgsAndCtor(state, [`${scopePath}|${nameNode.text}`], node.childForFieldName("type"), val);
    const unwrapped = val ? unwrapAwaitExpr(val) : null;
    if (unwrapped?.type !== "call_expression") return;
    const ch = buildRecvChainFromExpr(unwrapped, {
        ...ctx, scope: scopePath ? scopePath.split(".") : [], enclosingClass,
        varTypeArgs: state.varTypeArgs, extraReturnTypes: state.extraReturnTypes, varRecvChains: state.varRecvChains,
    }, tsJsSpec);
    if (ch) state.varRecvChains.set(`${scopePath}|${nameNode.text}`, ch);
}

function recordParamTypeArgs(node, scopePath, state) {
    if (!state.hasAngle) return;
    let pat = node.childForFieldName("pattern");
    if (pat?.type === "assignment_pattern") pat = pat.childForFieldName("left");
    const ann = pat?.type === "identifier" ? tsTypeNodeInfo(node.childForFieldName("type"), state.aliases) : null;
    if (ann?.typeArgs?.length) state.varTypeArgs.set(`${scopePath}|${pat.text}`, ann.typeArgs);
}

function recordPublicFieldExtras(node, scopePath, enclosingClass, state) {
    if (!enclosingClass || (!state.hasAngle && !state.hasNew)) return;
    const fname = node.childForFieldName("name")?.text;
    const val = node.childForFieldName("value");
    if (fname && (!val || !FN_VALUE_TYPES.has(val.type))) {
        recordTypeArgsAndCtor(state, [`${scopePath}|this.${fname}`, `${scopePath}|${enclosingClass}.${fname}`], node.childForFieldName("type"), val);
    }
}

function recordThisAssignmentCtor(node, scopePath, enclosingClass, state) {
    if (enclosingClass === null || !state.hasNew || !state.hasThis) return;
    const left = node.childForFieldName("left");
    const right = node.childForFieldName("right");
    const prop = left?.type === "member_expression" && left.childForFieldName("object")?.type === "this" ? left.childForFieldName("property")?.text : null;
    if (!prop || !right || !tsNewTypeInfo(right, state.aliases, true)) return;
    state.concreteCtorVars.set(`${scopePath}|this.${prop}`, true);
    const clsScope = scopePath.includes(".") ? scopePath.slice(0, scopePath.lastIndexOf(".")) : scopePath;
    if (clsScope) state.concreteCtorVars.set(`${clsScope}|this.${prop}`, true);
}

function recordInferredFnReturn(node, enclosingClass, ctx, state) {
    if (!state.hasNew && !state.hasThis) return;
    const fnName = node.childForFieldName("name")?.text;
    const existingRet = ctx.bindings.getNodeReturnType?.(node);
    const body = fnName && (!existingRet || existingRet === "this") && !(isThisReturnAnnotation(node) && enclosingClass)
        ? node.childForFieldName("body") : null;
    if (!body) return;
    const slice = ctx.source ? ctx.source.slice(body.startIndex, body.endIndex) : null;
    if (slice && !(slice.includes("return") && (/\bnew\b/.test(slice) || slice.includes("this")))) return;
    const inferred = tsInferReturnTypeFromBody(body, enclosingClass, state.aliases);
    if (inferred && !enclosingClass) state.extraReturnTypes.set(fnName, inferred);
}

function visitTsExtrasNode(node, scopePath, enclosingClass, ctx, state, depth = 0) {
    if (!node || depth > MAX_AST_DEPTH || node.namedChildCount === 0) return;
    const t = node.type;
    if (TS_EXTRAS_SKIP_TYPES.has(t)) return;
    if (t === "variable_declarator") recordVarDeclaratorExtras(node, scopePath, enclosingClass, ctx, state);
    else if (t === "required_parameter" || t === "optional_parameter") recordParamTypeArgs(node, scopePath, state);
    else if (t === "public_field_definition") recordPublicFieldExtras(node, scopePath, enclosingClass, state);
    else if (t === "assignment_expression") recordThisAssignmentCtor(node, scopePath, enclosingClass, state);
    else if (TS_FN_DECL_TYPES.has(t)) recordInferredFnReturn(node, enclosingClass, ctx, state);

    let nextScope = scopePath;
    let nextCls = enclosingClass;
    const dn = tsScopeSegment(node, FN_VALUE_TYPES, new Set(Object.keys(TS_KINDS)), TS_MODULE_EXPORT_RHS_TYPES);
    if (dn) {
        nextScope = scopePath ? `${scopePath}.${dn}` : dn;
        if (t === "class_declaration" || t === "abstract_class_declaration" || t === "class") nextCls = dn;
    }
    const count = node.namedChildCount ?? 0;
    for (let i = 0; i < count; i++) visitTsExtrasNode(node.namedChild(i), nextScope, nextCls, ctx, state, depth + 1);
}

function collectPendingExports(root, pendingExported, pendingDefault) {
    const count = root.namedChildCount ?? 0;
    for (let i = 0; i < count; i++) {
        const stmt = root.namedChild(i);
        if (!stmt) continue;
        if (stmt.type === "export_statement") {
            const spec = tsImportSpecifier(stmt);
            if (spec) continue;
            const exportClause = stmt.namedChildren.find((c) => c.type === "export_clause");
            if (exportClause) {
                for (const s of exportClause.namedChildren) {
                    if (s.type !== "export_specifier") continue;
                    const orig = s.childForFieldName("name")?.text;
                    const alias = s.childForFieldName("alias")?.text;
                    if (!orig) continue;
                    if (alias === "default") pendingDefault.add(orig);
                    else pendingExported.add(orig);
                }
            } else if (stmt.children.some((c) => c.type === "default")) {
                const val = stmt.childForFieldName("value");
                if (val?.type === "identifier") pendingDefault.add(val.text);
            }
        } else if (stmt.type === "expression_statement") {
            const expr = stmt.namedChild(0);
            if (expr?.type !== "assignment_expression") continue;
            const left = expr.childForFieldName("left"), right = expr.childForFieldName("right");
            if (left?.type !== "member_expression" || left.text !== "module.exports" || !right) continue;
            if (right.type === "identifier") pendingDefault.add(right.text);
            else if (right.type === "object") {
                for (const p of right.namedChildren) {
                    const localId = p.type === "shorthand_property_identifier" ? p.text : (p.type === "pair" && p.childForFieldName("value")?.type === "identifier" ? p.childForFieldName("value").text : null);
                    if (localId) pendingExported.add(localId);
                }
            }
        }
    }
}

function collectTsExtras(root, ctx) {
    const src = ctx.source ?? "";
    const hasAngle = src.includes("<");
    const hasNew = /\bnew\b/.test(src);
    const hasThis = src.includes("this");
    const aliases = new Map();
    for (const [local, imp] of ctx.importedSymbols) {
        if (!imp.isDefault && !imp.isNamespace && imp.name && local !== imp.name) aliases.set(local, imp.name);
    }
    const pendingExportedNames = new Set(), pendingDefaultExportNames = new Set();
    collectPendingExports(root, pendingExportedNames, pendingDefaultExportNames);
    const state = { varTypeArgs: new Map(), extraReturnTypes: new Map(), varRecvChains: new Map(), concreteCtorVars: new Map(), aliases, hasAngle, hasNew, hasThis };
    if (hasAngle || hasNew || hasThis || src.includes("=")) visitTsExtrasNode(root, "", null, ctx, state);
    return {
        varTypeArgs: state.varTypeArgs, extraReturnTypes: state.extraReturnTypes, varRecvChains: state.varRecvChains, concreteCtorVars: state.concreteCtorVars,
        tsAliases: aliases, pendingExportedNames, pendingDefaultExportNames,
        _tsHasAngle: hasAngle, _tsHasNewOrThis: hasNew || hasThis,
    };
}

function tsCollectNodeExtras(node, desc, ctx) {
    const extras = {};
    if (ctx._tsHasAngle !== false) {
        const tp = node.childForFieldName("type_parameters") ?? node.namedChildren.find((c) => c.type === "type_parameters");
        const typeParams = tp ? tp.namedChildren.filter((p) => p.type === "type_parameter")
            .map((p) => p.childForFieldName("name")?.text ?? p.namedChildren.find((c) => c.type === "type_identifier")?.text).filter(Boolean) : [];
        if (typeParams.length) extras.typeParams = typeParams;
    }
    if (ctx._tsHasNewOrThis === false) return extras;
    const boundRet = ctx.bindings.getNodeReturnType?.(node);
    const fnNode = (desc.kind === DEF_KIND.FUNCTION || desc.kind === DEF_KIND.METHOD) && (!boundRet || boundRet === "this")
        ? ((node.type === "variable_declarator" || node.type === "public_field_definition") ? node.childForFieldName("value") : node) : null;
    if (!fnNode) return extras;
    if (isThisReturnAnnotation(fnNode) && ctx.enclosingClass) {
        extras.returnType = ctx.enclosingClass;
    } else if (!boundRet) {
        const body = fnNode.childForFieldName("body");
        if (body && (!ctx.source || ctx.source.slice(body.startIndex, body.endIndex).includes("return"))) {
            const inferred = tsInferReturnTypeFromBody(body, ctx.enclosingClass, ctx.tsAliases ?? null);
            if (inferred) extras.returnType = inferred;
        }
    }
    return extras;
}

function isTsStatementTypeKeyword(node, keyword) {
    const trimmed = node.text.trim();
    if ((keyword === "import" ? /^import\s+type\b/ : /^export\s+type\b/).test(trimmed)) return true;
    return trimmed.includes("type") && Boolean(node.children?.some((c) => !c.isNamed && c.type === "type"));
}

function isTsTypeSpecifier(spec) {
    const trimmed = spec.text.trim();
    if (!trimmed.includes("type")) return false;
    return /^type\s+(?!as\b)/.test(trimmed) || Boolean(spec.children?.some((c) => !c.isNamed && c.type === "type"));
}

function isTsTypeOnlyImport(node) {
    if (isTsStatementTypeKeyword(node, "import")) return true;
    const clause = node.namedChildren.find((c) => c.type === "import_clause");
    if (!clause || clause.namedChildren.some((c) => c.type === "identifier" || c.type === "namespace_import")) return false;
    const specs = clause.namedChildren.find((c) => c.type === "named_imports")?.namedChildren.filter((c) => c.type === "import_specifier") ?? [];
    return specs.length > 0 && specs.every(isTsTypeSpecifier);
}

const tsImportSpecifier = (node) => readStringText(
    node.type === "import_alias"
        ? node.namedChildren.find((c) => c.type === "import_require_clause")?.namedChildren.find((c) => c.type === "string")
        : node.namedChildren.find((c) => c.type === "string"),
);

function unwrapMetaUrlFirstArg(expr) {
    let target = expr?.type === "member_expression" && expr.childForFieldName("property")?.text === "href"
        ? expr.childForFieldName("object") : expr;
    if (target?.type !== "new_expression") return null;
    const ctor = target.childForFieldName("constructor");
    if (ctor?.type !== "identifier" || ctor.text !== "URL") return null;
    const args = target.childForFieldName("arguments")?.namedChildren ?? [];
    return args.length >= 2 && (args[1]?.text?.replace(/\s+/g, "") ?? "") === "import.meta.url" ? args[0] : null;
}

function extractMetaUrlSpecifier(expr) {
    const first = unwrapMetaUrlFirstArg(expr);
    const rawSpec = readStringText(first);
    return rawSpec && (rawSpec.startsWith("./") || rawSpec.startsWith("../")) ? { spec: rawSpec, siteNode: first } : null;
}

function extractTemplatePrefixInfo(argNode) {
    if (!argNode) return null;
    const extractDir = (head) => {
        if (!head || (!head.startsWith("./") && !head.startsWith("../") && !head.startsWith("/"))) return null;
        const slashIdx = head.lastIndexOf("/");
        const dir = slashIdx >= 0 ? head.slice(0, slashIdx + 1) : null;
        return dir && dir !== "./" && dir !== "../" && dir !== "/" ? dir : null;
    };
    if (argNode.type === "template_string") {
        const raw = argNode.text.slice(1, -1);
        const subIdx = raw.indexOf("${");
        const prefixDir = subIdx > 0 ? extractDir(raw.slice(0, subIdx).trim()) : null;
        if (!prefixDir) return null;
        const lastClose = raw.lastIndexOf("}");
        return { prefixDir, suffix: /(\.[a-z0-9]{1,6})$/i.exec(lastClose >= 0 ? raw.slice(lastClose + 1).trim() : "")?.[1], rawRef: raw };
    }
    if (argNode.type === "binary_expression" && argNode.childForFieldName("operator")?.text === "+") {
        const prefixDir = extractDir(readStringText(argNode.childForFieldName("left")));
        return prefixDir ? { prefixDir, rawRef: argNode.text } : null;
    }
    return null;
}

function tsCallDynamicImportInfo(node) {
    if (!node) return null;
    const fn = node.childForFieldName("function");
    if (!fn) return null;
    const isRequire = fn.type === "identifier" && fn.text === "require";
    const isDynamicImport = fn.type === "import" || fn.text === "import";
    const fnText = fn.type === "member_expression" ? fn.text.replace(/\s+/g, "") : "";
    const isResolveCall = fnText === "require.resolve" || fnText === "import.meta.resolve";
    if (!isRequire && !isDynamicImport && !isResolveCall) return null;
    const firstArg = node.childForFieldName("arguments")?.namedChildren[0];
    const strSpec = readStringText(firstArg);
    if (strSpec) {
        return { specifier: strSpec, isRequire, isDynamicImport, isResolveCall, refKind: isResolveCall ? "require_resolve" : isDynamicImport ? "dynamic_import" : "require", siteNode: firstArg ?? node };
    }
    if (isDynamicImport) {
        const metaUrl = extractMetaUrlSpecifier(firstArg);
        if (metaUrl) return { specifier: metaUrl.spec, isRequire: false, isDynamicImport: true, isResolveCall: false, refKind: "dynamic_import_url", siteNode: metaUrl.siteNode ?? firstArg ?? node };
        const metaFirst = unwrapMetaUrlFirstArg(firstArg);
        const metaTpl = metaFirst ? extractTemplatePrefixInfo(metaFirst) : null;
        if (metaTpl) return { ...metaTpl, isRequire: false, isDynamicImport: true, isResolveCall: false, refKind: "dynamic_import_url_prefix", siteNode: metaFirst ?? firstArg ?? node };
    }
    const tpl = extractTemplatePrefixInfo(firstArg);
    return tpl ? { ...tpl, isRequire, isDynamicImport, isResolveCall, refKind: isResolveCall ? "require_resolve_prefix" : isDynamicImport ? "dynamic_import_prefix" : "require_prefix", siteNode: firstArg ?? node } : null;
}

const unwrapCallExpression = (node) =>
    node?.type === "call_expression" ? node : (node?.type === "await_expression" && node.namedChildren[0]?.type === "call_expression" ? node.namedChildren[0] : null);

function isRequireDeclarator(node) {
    if (node.type !== "variable_declarator") return false;
    const call = unwrapCallExpression(node.childForFieldName("value"));
    return Boolean(call && tsCallDynamicImportInfo(call)?.specifier);
}

function collectTsImportBindings(node, specifier, out, stmtTypeOnly = false) {
    const typeFlag = stmtTypeOnly ? { typeOnly: true } : {};
    if (node.type === "import_clause") {
        const defId = node.namedChildren.find((c) => c.type === "identifier");
        if (defId) out.set(defId.text, { name: "default", local: defId.text, specifier, isDefault: true, ...typeFlag });
        const nsId = node.namedChildren.find((c) => c.type === "namespace_import")?.namedChildren.find((c) => c.type === "identifier");
        if (nsId) out.set(nsId.text, { local: nsId.text, specifier, isNamespace: true, ...typeFlag });
    }
    if (node.type === "import_specifier") {
        const name = node.childForFieldName("name")?.text;
        const local = node.childForFieldName("alias")?.text ?? name;
        if (name && local) out.set(local, { name, specifier, ...(stmtTypeOnly || isTsTypeSpecifier(node) ? { typeOnly: true } : {}) });
        return;
    }
    for (const child of node.namedChildren) collectTsImportBindings(child, specifier, out, stmtTypeOnly);
}

const TS_FN_SCOPE_BOUNDARIES = new Set([...FN_VALUE_TYPES, "function_declaration", "generator_function_declaration", "method_definition", "class_declaration", "abstract_class_declaration", "class"]);

function collectTsImportedSymbols(root, _lang, source = "") {
    const out = new Map();
    const mayHaveRequire = !source || /\brequire\s*\(/.test(source) || /\bimport\s*\(/.test(source);
    const visit = (node, depth, inFnScope) => {
        if (!node || depth > MAX_AST_DEPTH || node.namedChildCount === 0) return;
        const t = node.type;
        if (t === "import_statement") {
            const spec = tsImportSpecifier(node);
            if (spec) collectTsImportBindings(node, spec, out, isTsStatementTypeKeyword(node, "import"));
            return;
        }
        if (t === "import_alias") {
            const alias = node.namedChildren[0]?.type === "identifier" ? node.namedChildren[0].text : null;
            const spec = tsImportSpecifier(node);
            if (alias && spec) out.set(alias, { name: "default", local: alias, specifier: spec, isDefault: true });
            return;
        }
        if (t === "variable_declarator" && mayHaveRequire && !inFnScope) {
            let value = node.childForFieldName("value");
            let memberProp = null;
            if (value?.type === "member_expression") { memberProp = value.childForFieldName("property")?.text ?? null; value = value.childForFieldName("object"); }
            const spec = tsCallDynamicImportInfo(unwrapCallExpression(value))?.specifier;
            const nameNode = spec ? node.childForFieldName("name") : null;
            if (nameNode?.type === "identifier") {
                if (!memberProp || memberProp === "default") out.set(nameNode.text, { name: "default", local: nameNode.text, specifier: spec, isDefault: true });
                else out.set(nameNode.text, { name: memberProp, local: nameNode.text, specifier: spec });
            } else if (nameNode?.type === "object_pattern" && !memberProp) {
                for (const prop of nameNode.namedChildren) {
                    if (prop.type === "shorthand_property_identifier_pattern" || prop.type === "shorthand_property_identifier") out.set(prop.text, { name: prop.text, specifier: spec });
                    else if (prop.type === "object_assignment_pattern") {
                        const left = prop.childForFieldName("left")?.text;
                        if (left) out.set(left, { name: left, specifier: spec });
                    } else if (prop.type === "pair_pattern") {
                        const key = prop.childForFieldName("key")?.text;
                        const val = prop.childForFieldName("value");
                        const local = (val?.type === "identifier" ? val.text : val?.childForFieldName("left")?.text) ?? key;
                        if (key && local) out.set(local, { name: key, specifier: spec });
                    }
                }
            }
        }
        if (!mayHaveRequire && depth >= 1 && t !== "ambient_declaration" && t !== "module" && t !== "internal_module" && t !== "statement_block") return;
        const nextInFn = inFnScope || TS_FN_SCOPE_BOUNDARIES.has(t);
        if (nextInFn && !mayHaveRequire) return;
        const count = node.namedChildCount ?? 0;
        for (let i = 0; i < count; i++) visit(node.namedChild(i), depth + 1, nextInFn);
    };
    visit(root, 0, false);
    return out;
}

function unwrapTsReactHocFn(value) {
    if (!value) return null;
    if (FN_VALUE_TYPES.has(value.type)) return value;
    if (value.type !== "call_expression") return null;
    const fn = value.childForFieldName("function");
    const fnName = fn?.type === "identifier" ? fn.text : fn?.type === "member_expression" ? fn.childForFieldName("property")?.text : null;
    if (fnName !== "memo" && fnName !== "forwardRef") return null;
    const firstArg = value.childForFieldName("arguments")?.namedChildren[0];
    return firstArg && FN_VALUE_TYPES.has(firstArg.type) ? firstArg : unwrapTsReactHocFn(firstArg);
}

function collectDestructuredPatternIdents(pat, out = []) {
    if (!pat) return out;
    if (pat.type === "identifier" || pat.type === "shorthand_property_identifier_pattern") { out.push(pat.text); return out; }
    if (pat.type === "assignment_pattern" || pat.type === "object_assignment_pattern") return collectDestructuredPatternIdents(pat.childForFieldName("left") ?? pat.namedChild(0), out);
    if (pat.type === "pair_pattern") return collectDestructuredPatternIdents(pat.childForFieldName("value"), out);
    if (pat.type === "object_pattern" || pat.type === "array_pattern" || pat.type === "rest_pattern") {
        for (let i = 0; i < (pat.namedChildCount ?? 0); i++) collectDestructuredPatternIdents(pat.namedChild(i), out);
    }
    return out;
}

function describeTsVariableDeclarator(node, ctx) {
    const value = node.childForFieldName("value");
    const nameNode = node.childForFieldName("name");
    if (nameNode?.type !== "identifier") return null;
    const name = nameNode.text;
    const fnVal = unwrapTsReactHocFn(value);
    if (fnVal) return { name, kind: "function", headerEnd: fnVal.childForFieldName("body")?.startIndex ?? node.endIndex, hashNode: node };
    const reqCall = value ? unwrapCallExpression(value) : null;
    const isReq = Boolean(reqCall && tsCallDynamicImportInfo(reqCall)?.specifier);
    const isDirectExport = node.parent?.parent?.type === "export_statement" && !isReq;
    const isPendingExport = !isReq && ctx?.enclosingKind === null && (ctx?.pendingExportedNames?.has(name) || ctx?.pendingDefaultExportNames?.has(name));
    if (isDirectExport || isPendingExport) {
        return {
            name,
            kind: /^[A-Z][A-Z0-9_]*$/.test(name) ? "constant" : "variable",
            headerEnd: value ? value.startIndex : node.endIndex,
            hashNode: node,
            exported: true,
            ...(ctx?.pendingDefaultExportNames?.has(name) ? { isDefaultExport: true } : {}),
        };
    }
    return null;
}

function describeTsPublicField(node, ctx) {
    const name = node.childForFieldName("name")?.text;
    const value = node.childForFieldName("value");
    if (!name) return null;
    if (value && FN_VALUE_TYPES.has(value.type)) return { name, kind: "method", headerEnd: value.childForFieldName("body")?.startIndex ?? node.endIndex, hashNode: node };
    return ctx.enclosingClass && (value || node.childForFieldName("type"))
        ? { name, kind: "field", headerEnd: value ? value.startIndex : node.endIndex, hashNode: node, owner: ctx.enclosingClass } : null;
}

function describeTsAssignment(node, ctx) {
    const left = node.childForFieldName("left");
    const right = node.childForFieldName("right");
    if (left?.type !== "member_expression" || !right) return null;
    if (left.text === "module.exports") {
        if (!TS_MODULE_EXPORT_RHS_TYPES.has(right.type)) return null;
        return { name: right.childForFieldName("name")?.text || "default", kind: (right.type === "class" || right.type === "class_declaration") ? "class" : "function", headerEnd: right.childForFieldName("body")?.startIndex ?? node.endIndex, hashNode: node, isDefaultExport: true };
    }
    const prop = left.childForFieldName("property")?.text;
    if (!prop || prop === "exports" || !/^[A-Za-z_$][\w$]*$/.test(prop)) return null;
    const objText = left.childForFieldName("object")?.text;
    const isDirectExport = objText === "exports" || objText === "module.exports";
    const allowedLocal = isDirectExport || objText === "this" || (ctx.scope.length === 1 && ctx.scope[0] === "default" && Boolean(objText && /^[A-Z][A-Za-z0-9_$]*$/.test(objText)))
        || Boolean(objText?.startsWith("exports.") || objText?.startsWith("module.exports.") || objText?.endsWith(".prototype"));
    if ((ctx.enclosingKind === DEF_KIND.FUNCTION || ctx.enclosingKind === DEF_KIND.METHOD) && !allowedLocal) return null;
    if (!FN_VALUE_TYPES.has(right.type)) {
        return (isDirectExport && ctx.enclosingKind === null && right.type !== "call_expression")
            ? { name: prop, kind: /^[A-Z][A-Z0-9_]*$/.test(prop) ? "constant" : "variable", headerEnd: right.startIndex, hashNode: node, exported: true } : null;
    }
    const rawOwner = objText && !isDirectExport && objText !== "this" ? objText.replace(/^(?:module\.)?exports\./, "").replace(/\.prototype$/, "") : undefined;
    const owner = rawOwner && rawOwner !== "exports" && rawOwner !== "module" ? rawOwner : undefined;
    return {
        name: prop,
        ...(owner && /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(owner) ? { idName: `${owner}.${prop}`, owner, kind: "method" } : { kind: "function" }),
        headerEnd: right.childForFieldName("body")?.startIndex ?? node.endIndex, hashNode: node,
    };
}

function describeTsCommandCall(node, ctx) {
    if (node.parent?.type !== "expression_statement" || ctx.scope.length !== 0) return null;
    const outerFn = node.childForFieldName("function");
    const outerProp = outerFn?.type === "member_expression" ? outerFn.childForFieldName("property")?.text : null;
    const actionCb = (outerProp === "action" || outerProp === "handler") ? node.childForFieldName("arguments")?.namedChildren.find((c) => FN_VALUE_TYPES.has(c.type)) : null;
    if (!actionCb) return null;
    let cur = outerFn.childForFieldName("object");
    while (cur?.type === "call_expression") {
        const m = cur.childForFieldName("function");
        if (m?.type === "member_expression" && m.childForFieldName("property")?.text === "command") {
            const firstArg = cur.childForFieldName("arguments")?.namedChildren[0];
            const cmdName = firstArg?.type === "string" ? /^([A-Za-z][\w-]*)/.exec(firstArg.text.replace(/^['"`]|['"`]$/g, "").trim())?.[1] : null;
            if (cmdName) return { name: cmdName, idName: `Command.${cmdName}`, owner: "Command", kind: "method", headerEnd: actionCb.childForFieldName("body")?.startIndex ?? node.endIndex, hashNode: node };
            break;
        }
        cur = m?.type === "member_expression" ? m.childForFieldName("object") : null;
    }
    return null;
}

function describeTs(node, ctx) {
    const t = node.type;
    if (node.parent?.type === "export_statement" && !node.childForFieldName("name") && node.parent.children.some((c) => c.type === "default") &&
        (FN_VALUE_TYPES.has(t) || t === "function_declaration" || t === "generator_function_declaration" || t === "class" || t === "class_declaration" || t === "abstract_class_declaration")) {
        return { name: "default", kind: (t === "class" || t === "class_declaration" || t === "abstract_class_declaration") ? "class" : "function", headerEnd: node.childForFieldName("body")?.startIndex ?? node.endIndex, hashNode: node };
    }
    if (t === "variable_declarator") return describeTsVariableDeclarator(node, ctx);
    if (t === "public_field_definition") return describeTsPublicField(node, ctx);
    if (t === "assignment_expression") return describeTsAssignment(node, ctx);
    if (t === "call_expression" && ctx.adapters?.cli) {
        const cmd = describeTsCommandCall(node, ctx);
        if (cmd) return cmd;
    }
    if (t === "function_signature" && !(ctx.rel.endsWith(".d.ts") || node.parent?.type === "ambient_declaration" || ctx.enclosingKind === "module")) return null;
    const mapped = ctx.kinds[t];
    const name = mapped ? node.childForFieldName("name")?.text : null;
    if (!name) return null;
    const body = node.childForFieldName("body") ?? (t === "type_alias_declaration" ? node.childForFieldName("value") : null);
    return { name, kind: mapped, headerEnd: body ? body.startIndex : node.endIndex, hashNode: node };
}

function readMemberChain(expr, unwrap = false, depth = 0) {
    const cur = unwrap ? unwrapAwaitExpr(expr) : expr;
    if (!cur || depth > MAX_MEMBER_CHAIN_DEPTH) return undefined;
    if (cur.type === "this" || cur.type === "super") return cur.type;
    if (cur.type === "identifier") return cur.text;
    if (cur.type === "member_expression") {
        const inner = readMemberChain(cur.childForFieldName("object"), unwrap, depth + 1);
        const prop = cur.childForFieldName("property")?.text;
        return inner && prop ? `${inner}.${prop}` : undefined;
    }
    return undefined;
}

function tsCalleeName(node, ctx) {
    if (node.type === "new_expression") {
        const ctor = node.childForFieldName("constructor");
        if (ctor?.type === "identifier") return { name: ctor.text, viaMember: false, kinds: ["class", "function"], siteNode: ctor };
        if (ctor?.type === "member_expression") {
            const prop = ctor.childForFieldName("property");
            return prop ? { name: prop.text, viaMember: true, receiver: readMemberChain(ctor.childForFieldName("object")), kinds: ["class", "function"], siteNode: prop } : null;
        }
        return null;
    }
    const fn = node.childForFieldName("function");
    if (!fn) return null;
    if (fn.type === "identifier") return { name: fn.text, viaMember: false, siteNode: fn };
    if (fn.type !== "member_expression") return null;
    const p = fn.childForFieldName("property") ?? fn.namedChildren.at(-1);
    if (!p) return null;
    const obj = fn.childForFieldName("object");
    const receiver = readMemberChain(obj);
    if (receiver) {
        const isConcrete = Boolean(ctx.concreteCtorVars && scopedLookup(ctx.concreteCtorVars, ctx.scope, receiver));
        return { name: p.text, viaMember: true, receiver, siteNode: p, ...(receiver === "super" || isConcrete ? { isSuper: true } : {}) };
    }
    return {
        name: p.text, viaMember: true, recvChain: (obj ? buildRecvChainFromExpr(obj, ctx, tsJsSpec) : null) ?? undefined,
        siteNode: p, ...(unwrapAwaitExpr(obj)?.type === "new_expression" ? { isSuper: true } : {}),
    };
}

function emitTsExportEdges(node, ctx, edges) {
    const isExportType = isTsStatementTypeKeyword(node, "export");
    const spec = tsImportSpecifier(node);
    const exportClause = node.namedChildren.find((c) => c.type === "export_clause");
    const specifiers = exportClause ? exportClause.namedChildren.filter((c) => c.type === "export_specifier") : [];
    if (spec) {
        const importTypeOnly = isExportType || (specifiers.length > 0 && specifiers.every(isTsTypeSpecifier));
        pushFileEdge(edges, ctx, "imports", { specifier: spec, ...(importTypeOnly ? { typeOnly: true } : {}) }, node);
        if (exportClause) {
            for (const s of specifiers) {
                const orig = s.childForFieldName("name")?.text;
                if (orig) pushFileEdge(edges, ctx, "reexports", { specifier: spec, exportedName: s.childForFieldName("alias")?.text || orig, localName: orig, ...(isExportType || isTsTypeSpecifier(s) ? { typeOnly: true } : {}) }, s);
            }
            return;
        }
        const nsExport = node.namedChildren.find((c) => c.type === "namespace_export");
        if (!nsExport && !node.children.some((c) => c.type === "*")) return;
        const nsName = nsExport ? (nsExport.namedChildren.find((c) => c.type === "identifier")?.text ?? nsExport.text.replace(/^\*\s+as\s+/, "").trim()) : null;
        if (!nsExport || nsName) pushFileEdge(edges, ctx, "reexports", { specifier: spec, ...(nsName ? { exportedName: nsName } : {}), star: true, ...(isExportType ? { typeOnly: true } : {}) }, node);
        return;
    }
    if (exportClause) {
        for (const s of specifiers) {
            const orig = s.childForFieldName("name")?.text;
            const alias = s.childForFieldName("alias")?.text;
            const imp = orig ? ctx.importedSymbols.get(orig) : undefined;
            if (imp) pushImportedReexport(edges, ctx, imp, alias || orig, orig, s, isExportType || isTsTypeSpecifier(s));
            else if (orig && alias === "default") ctx.defaultExportNames.add(orig);
            else if (orig) ctx.exportedNames.add(orig);
        }
        return;
    }
    if (node.children.some((c) => c.type === "default")) {
        const val = node.childForFieldName("value");
        if (val?.type === "identifier") {
            ctx.defaultExportNames.add(val.text);
            pushImportedReexport(edges, ctx, ctx.importedSymbols.get(val.text), "default", val.text, node, isExportType);
        }
    }
}

function emitTypeIdentifierRefs(rootNode, ctx, edges) {
    const walk = (t) => {
        if (t.type === "type_identifier" && (t.text.length > 1 || ctx.importedSymbols.has(t.text))) {
            const imp = ctx.importedSymbols.get(t.text);
            if (!imp || !imp.isNamespace) pushRefEdge(edges, ctx, t.text, imp, t, imp?.typeOnly ? { typeOnly: true } : null);
        }
        for (const c of t.namedChildren ?? []) walk(c);
    };
    walk(rootNode);
}

function emitTsSpecialStatementEdges(node, ctx, edges) {
    if (node.type === "export_statement") { emitTsExportEdges(node, ctx, edges); return true; }
    if (node.type === "assignment_expression" && ctx.enclosingKind === null) {
        const left = node.childForFieldName("left");
        const right = node.childForFieldName("right");
        if (left?.type === "member_expression" && left.text === "module.exports") {
            if (right?.type === "identifier") {
                ctx.defaultExportNames.add(right.text);
                pushImportedReexport(edges, ctx, ctx.importedSymbols.get(right.text), "default", right.text, node);
            } else if (right?.type === "object") {
                for (const p of right.namedChildren) {
                    const expName = p.type === "shorthand_property_identifier" ? p.text : p.type === "pair" ? (p.childForFieldName("key")?.text?.replace(/^['"]|['"]$/g, "") ?? null) : null;
                    const localId = p.type === "shorthand_property_identifier" ? p.text : (p.type === "pair" && p.childForFieldName("value")?.type === "identifier" ? p.childForFieldName("value").text : null);
                    if (!localId) continue;
                    ctx.exportedNames.add(localId);
                    pushImportedReexport(edges, ctx, ctx.importedSymbols.get(localId), expName ?? localId, localId, p);
                }
            }
        }
    }
    if (node.type === "jsx_opening_element" || node.type === "jsx_self_closing_element") {
        const nameNode = node.childForFieldName("name");
        if (nameNode?.type === "identifier" && /^[A-Z]/.test(nameNode.text)) {
            pushRefEdge(edges, ctx, nameNode.text, ctx.importedSymbols.get(nameNode.text), node);
        } else if (nameNode?.type === "member_expression") {
            const obj = nameNode.childForFieldName("object");
            const prop = nameNode.childForFieldName("property");
            if (obj?.type === "identifier" && prop) {
                const imp = ctx.importedSymbols.get(obj.text);
                edges.push(withSite({ source: ctx.parentId, relation: "references", name: prop.text, ...(imp?.specifier ? { specifier: imp.specifier } : {}), file: ctx.rel }, node));
            }
        }
        return true;
    }
    if (node.type === "type_arguments") { emitTypeIdentifierRefs(node, ctx, edges); return true; }
    if (node.type === "type_annotation" && (node.parent?.type === "variable_declarator" || node.parent?.type === "public_field_definition")) {
        emitTypeIdentifierRefs(node, ctx, edges);
        return true;
    }
    return false;
}

function emitTsDynamicImportCall(node, ctx, edges) {
    const info = tsCallDynamicImportInfo(node);
    if (!info) return;
    if (info.prefixDir) {
        pushFileEdge(edges, ctx, "dynamic_load", { prefixDir: info.prefixDir, ...(info.suffix ? { suffix: info.suffix } : {}), rawRef: info.rawRef ?? info.prefixDir, refKind: info.refKind }, info.siteNode);
        return;
    }
    if (!info.specifier) return;
    const dynSpec = info.specifier;
    pushFileEdge(edges, ctx, "imports", { specifier: dynSpec }, node);
    if (info.isDynamicImport || info.isResolveCall) pushFileEdge(edges, ctx, "dynamic_load", { specifier: dynSpec, rawRef: dynSpec, refKind: info.refKind }, info.siteNode);
    if (ctx.enclosingKind !== null) return;
    const p = node.parent;
    if (p?.type === "call_expression" && p.childForFieldName("function")?.id === node.id) {
        pushFileEdge(edges, ctx, "reexports", { specifier: dynSpec, star: true }, node);
    } else if (p?.type === "assignment_expression" && p.childForFieldName("right")?.id === node.id) {
        const left = p.childForFieldName("left");
        const lt = left?.type === "member_expression" ? (left.text ?? "") : "";
        const obj = left?.type === "member_expression" ? left.childForFieldName("object")?.text : null;
        const prop = left?.type === "member_expression" ? left.childForFieldName("property")?.text : null;
        if (prop && (obj === "exports" || lt === "module.exports" || lt.startsWith("module.exports."))) {
            pushFileEdge(edges, ctx, "reexports", { specifier: dynSpec, ...(lt !== "module.exports" ? { exportedName: prop } : {}), star: true }, node);
        }
    }
}

function emitTsGlobOrContextCall(node, ctx, edges) {
    const fn = node.childForFieldName("function");
    const fnText = fn?.type === "member_expression" ? fn.text.replace(/\s+/g, "") : "";
    if (fnText !== "import.meta.glob" && fnText !== "require.context") return;
    const args = node.childForFieldName("arguments")?.namedChildren ?? [];
    const argNodes = args[0]?.type === "array" ? (args[0].namedChildren ?? []) : (args[0] ? [args[0]] : []);
    for (const el of argNodes) {
        const spec = readStringText(el);
        if (!spec || spec.startsWith("!")) continue;
        if (fnText === "import.meta.glob" && !/[*?[\]{}]/.test(spec)) { pushFileEdge(edges, ctx, "imports", { specifier: spec }, el); continue; }
        const prefix = spec.split(/[*?[\]{}]/)[0].replace(/\/+$/, "");
        if (!prefix || prefix === ".") continue;
        const isRec = fnText === "import.meta.glob" ? spec.includes("**") : args[1]?.text?.trim() === "true";
        pushFileEdge(edges, ctx, "asset_link", { specifier: prefix, rawRef: spec, refKind: isRec ? "dynamic_loader_recursive" : "dynamic_loader", optionalAsset: true }, el);
    }
}

function emitTsNewUrlRef(node, ctx, edges) {
    const metaUrl = extractMetaUrlSpecifier(node);
    if (!metaUrl) return;
    const expr = node.parent?.type === "member_expression" && node.parent.childForFieldName("object")?.id === node.id && node.parent.childForFieldName("property")?.text === "href" ? node.parent : node;
    const callOrNew = expr.parent?.type === "arguments" ? expr.parent.parent : null;
    const isLoader = (callOrNew?.type === "new_expression" && (callOrNew.childForFieldName("constructor")?.text === "Worker" || callOrNew.childForFieldName("constructor")?.text === "SharedWorker")) ||
        (callOrNew?.type === "call_expression" && (callOrNew.childForFieldName("function")?.type === "import" || callOrNew.childForFieldName("function")?.text === "import"));
    if (!isLoader) pushFileEdge(edges, ctx, "asset_link", { specifier: metaUrl.spec, rawRef: metaUrl.spec, refKind: "meta_url_ref", optionalAsset: true }, metaUrl.siteNode);
}

function emitTsNewWorkerImport(node, ctx, edges) {
    const arg0 = node.childForFieldName("arguments")?.namedChildren[0];
    const rawSpec = readStringText(arg0);
    if (rawSpec && (rawSpec.startsWith("./") || rawSpec.startsWith("../") || rawSpec.startsWith("/"))) {
        pushFileEdge(edges, ctx, "imports", { specifier: rawSpec }, arg0);
        return;
    }
    const metaUrl = extractMetaUrlSpecifier(arg0);
    if (metaUrl) pushFileEdge(edges, ctx, "imports", { specifier: metaUrl.spec }, metaUrl.siteNode);
}

function emitTsCallExtras(node, ctx, edges) {
    if (node.type === "call_expression") {
        emitTsDynamicImportCall(node, ctx, edges);
        emitTsGlobOrContextCall(node, ctx, edges);
    } else if (node.type === "new_expression") {
        const ctor = node.childForFieldName("constructor");
        if (ctor?.type !== "identifier") return;
        if (ctor.text === "URL") emitTsNewUrlRef(node, ctx, edges);
        else if (ctor.text === "Worker" || ctor.text === "SharedWorker") emitTsNewWorkerImport(node, ctx, edges);
    }
}

export const tsJsSpec = {
    kinds: TS_KINDS,
    callTypes: TS_CALL_TYPES,
    isRequireDeclarator,
    isTypeDecl: (kind) => TS_TYPE_KINDS.has(kind),
    isDefaultExportNode: tsDefaultExported,
    describe: describeTs,
    collectImportedSymbols: collectTsImportedSymbols,
    collectFileExtras: collectTsExtras,
    emitFileExtras(_root, ctx, edges) {
        const lines = ctx.lines ?? [];
        for (let i = 0; i < Math.min(lines.length, 60); i++) {
            const trimmed = lines[i].trim();
            if (!trimmed) continue;
            if (!trimmed.startsWith("///")) {
                if (!trimmed.startsWith("//") && !trimmed.startsWith("/*") && !trimmed.startsWith("*")) break;
                continue;
            }
            const m = /^\/\/\/\s*<reference\s+(path|types)\s*=\s*["']([^"']+)["']\s*\/>/i.exec(trimmed);
            const spec = m?.[2]?.trim();
            if (spec) edges.push(withSite({ source: ctx.rel, relation: "imports", specifier: spec, typeOnly: true, ...(m[1].toLowerCase() === "types" ? { optionalSubmodule: true } : {}), file: ctx.rel }, i + 1));
        }
    },
    collectNodeExtras: tsCollectNodeExtras,
    extractHeritage(node, classId, ctx) {
        const edges = [];
        const heritage = node.namedChildren.find((c) => c.type === "class_heritage");
        const directExtends = node.namedChildren.find((c) => c.type === "extends_type_clause");
        for (const clause of [...(heritage?.namedChildren ?? []), ...(directExtends ? [directExtends] : [])]) {
            const relation = clause.type === "implements_clause" ? "implements" : (clause.type === "extends_clause" || clause.type === "extends_type_clause") ? "extends" : null;
            if (!relation) continue;
            for (const t of clause.namedChildren) {
                const n = t.type === "generic_type" ? t.childForFieldName("name") : t;
                const name = (n?.type === "identifier" || n?.type === "type_identifier") ? n.text
                    : n?.type === "member_expression" ? n.childForFieldName("property")?.text
                        : n?.type === "nested_type_identifier" ? n.namedChildren.findLast((c) => c.type === "type_identifier")?.text : null;
                if (name) edges.push(withSite({ source: classId, relation, name, file: ctx.rel }, t));
            }
        }
        return edges;
    },
    extractDefEdges(node, sourceId, ctx) {
        const edges = [];
        const decorators = node.namedChildren.filter((c) => c.type === "decorator");
        if (node.parent?.type === "export_statement") for (const c of node.parent.namedChildren) if (c.type === "decorator") decorators.push(c);
        for (let prev = node.previousNamedSibling; prev?.type === "decorator"; prev = prev.previousNamedSibling) decorators.push(prev);
        for (const c of decorators) {
            const expr = c.namedChildren[0];
            const fn = expr?.type === "call_expression" ? expr.childForFieldName("function") : expr;
            const name = fn?.type === "identifier" ? fn.text : fn?.type === "member_expression" ? fn.childForFieldName("property")?.text : null;
            if (name) {
                const imp = ctx.importedSymbols.get(name);
                edges.push(withSite({ source: sourceId, relation: "references", name: imp ? (imp.isDefault ? name : imp.name) : name, ...(imp?.specifier ? { specifier: imp.specifier } : {}), file: ctx.rel }, c));
            }
        }
        return edges;
    },
    handleCustomWalk(node, ctx, out, edges, minted) {
        if (node.type === "decorator") {
            const expr = node.namedChildren[0];
            const args = expr?.type === "call_expression" ? expr.childForFieldName("arguments") : null;
            if (args) ctx.walkFn(args, ctx, out, edges, minted);
            return true;
        }
        if (node.type === "variable_declarator" && node.parent?.parent?.type === "export_statement") {
            const nameNode = node.childForFieldName("name");
            const val = node.childForFieldName("value");
            const reqCall = val ? unwrapCallExpression(val) : null;
            if (nameNode && (nameNode.type === "object_pattern" || nameNode.type === "array_pattern") && (!reqCall || !tsCallDynamicImportInfo(reqCall)?.specifier)) {
                const raw = node.text;
                const bh = contentHash(raw), bt = searchBody(raw);
                for (const ident of collectDestructuredPatternIdents(nameNode)) {
                    pushSyntheticNode(out, edges, minted, ctx, {
                        name: ident, kind: /^[A-Z][A-Z0-9_]*$/.test(ident) ? "constant" : "variable",
                        node, signature: ident, exported: true, bodyHash: bh, bodyText: bt,
                    });
                }
                if (val) ctx.walkFn(val, ctx, out, edges, minted);
                return true;
            }
        }
        return false;
    },
    isImport: (node) => node.type === "import_statement" || node.type === "import_alias",
    emitImportEdges(node, ctx, edges) {
        const spec = tsImportSpecifier(node);
        if (spec) pushFileEdge(edges, ctx, "imports", { specifier: spec, ...(isTsTypeOnlyImport(node) ? { typeOnly: true } : {}) }, node);
    },
    emitSpecialStatementEdges: emitTsSpecialStatementEdges,
    onCallNode: emitTsCallExtras,
    emitMemberRefEdge(node, ctx, edges) {
        if (node.type !== "member_expression") return;
        const p = node.parent;
        if ((p?.type === "call_expression" && p.childForFieldName("function")?.id === node.id) || (p?.type === "assignment_expression" && p.childForFieldName("left")?.id === node.id)) return;
        const propNode = node.childForFieldName("property");
        if (propNode?.type !== "property_identifier") return;
        const receiver = readMemberChain(node.childForFieldName("object"));
        if (!receiver) return;
        const recvType = resolveReceiverType(receiver, ctx, tsJsSpec);
        const recvDefaultImp = recvType ? ctx.importedSymbols.get(recvType) : undefined;
        const { factoryName, factorySpec, factoryOwner, factoryIsDefault } = resolveCallFactoryMeta(!recvType ? resolveRecvFactory(receiver, ctx) : undefined, ctx);
        const { nsImported, nsSpec, nsFallbackSpec, subModule } = resolveCallNamespaceMeta({ viaMember: true, receiver }, recvType, ctx);
        const recvTypeArgs = recvType ? resolveReceiverTypeArgs(receiver, ctx) : undefined;
        if (!recvType && !factoryName && !nsSpec) return;
        edges.push(withSite({
            source: ctx.parentId, relation: "references", name: propNode.text, viaMember: true, file: ctx.rel,
            ...(recvType ? { recvType } : {}), ...(recvTypeArgs?.length ? { recvTypeArgs } : {}),
            ...(recvDefaultImp?.isDefault ? { recvSpecifier: recvDefaultImp.specifier, recvIsDefault: true } : {}),
            ...(nsSpec ? { specifier: nsSpec } : {}), ...(nsFallbackSpec ? { fallbackSpecifier: nsFallbackSpec } : {}),
            ...(subModule ? { subModule } : {}),
            ...(factoryName ? { factoryName } : {}), ...(factorySpec ? { factorySpecifier: factorySpec } : {}),
            ...(factoryOwner ? { factoryOwner } : {}), ...(factoryIsDefault ? { factoryIsDefault: true } : {}),
            ...(nsImported?.typeOnly ? { typeOnly: true } : {}),
        }, propNode));
    },
    calleeName: tsCalleeName,
    unwrapChainExpr(expr) {
        const cur = unwrapAwaitExpr(expr);
        if (cur?.type !== "call_expression") return null;
        const fn = cur.childForFieldName("function");
        if (fn?.type === "identifier") return { name: fn.text, viaMember: false };
        if (fn?.type === "member_expression") {
            const prop = fn.childForFieldName("property") ?? fn.namedChildren.at(-1);
            const obj = fn.childForFieldName("object");
            return prop && obj ? { name: prop.text, viaMember: true, receiverExpr: obj } : null;
        }
        return null;
    },
    unwrapCtorExpr(expr, ctx) {
        const nt = tsNewTypeInfo(expr, ctx?.tsAliases ?? null, true);
        if (!nt?.type) return null;
        const imp = ctx.importedSymbols.get(nt.type);
        return { typeName: imp ? (imp.isDefault ? nt.type : imp.name) : nt.type, typeArgs: nt.typeArgs ?? [] };
    },
    receiverExprName: (expr) => readMemberChain(expr, true) ?? null,
};
