import { kotlinScopeSegment, MAX_AST_DEPTH, MAX_MEMBER_CHAIN_DEPTH, swiftScopeSegment, tsScopeSegment } from "./lang-helpers.js";

/**
 * Variable/field -> bare type name & factory bindings, keyed by lexical scope (`scope.join(".")`).
 */
class FileBindings {
    map = new Map();
    typeArgsMap = new Map();
    factoryMap = new Map();
    classFields = new Map();
    nodeReturnTypes = new Map();
    nodeReturnTypeArgs = new Map();

    set(scopePath, name, type, typeArgs = null) {
        const key = `${scopePath}|${name}`;
        this.map.set(key, type);
        this.factoryMap.delete(key);
        if (typeArgs?.length) this.typeArgsMap.set(key, typeArgs);
        else this.typeArgsMap.delete(key);
    }

    setClassField(className, fieldName, type) {
        if (className && fieldName && type) this.classFields.set(`${className}.${fieldName}`, type);
    }

    lookupClassField(className, fieldName) {
        return className && fieldName ? (this.classFields.get(`${className}.${fieldName}`) ?? null) : null;
    }

    setFactory(scopePath, name, factoryInfo, force = false) {
        if (!name) return;
        const key = `${scopePath}|${name}`;
        if (force || !this.map.has(key)) this.factoryMap.set(key, factoryInfo);
    }

    getNodeReturnType(node) { return node ? (this.nodeReturnTypes.get(`${node.type}:${node.startIndex}`) ?? null) : null; }
    getNodeReturnTypeArgs(node) { return node ? (this.nodeReturnTypeArgs.get(`${node.type}:${node.startIndex}`) ?? null) : null; }

    _lookup(scope, name, targetMap, stopOnTyped) {
        for (let i = scope.length; i >= 0; i--) {
            const key = `${scope.slice(0, i).join(".")}|${name}`;
            const hit = targetMap.get(key);
            if (hit) return hit;
            if (stopOnTyped && this.map.has(key)) return null;
        }
        return null;
    }

    lookup(scope, name) { return this._lookup(scope, name, this.map, false); }
    lookupTypeArgs(scope, name) { return this._lookup(scope, name, this.typeArgsMap, true); }
    lookupFactory(scope, name, allowTyped = false) { return this._lookup(scope, name, this.factoryMap, !allowTyped); }
}

export const R_ASSIGN_OPS = new Set(["<-", "<<-", "="]);
export const R_RIGHT_ASSIGN_OPS = new Set(["->", "->>"]);
export const FN_VALUE_TYPES = new Set(["arrow_function", "function", "function_expression", "generator_function"]);

const MODULE_EXPORT_DEF_TYPES = new Set([...FN_VALUE_TYPES, "class", "class_declaration", "function_declaration", "generator_function_declaration"]);
const PHP_TYPE_DECLS = new Set(["class_declaration", "interface_declaration", "trait_declaration", "enum_declaration"]);
const PHP_DEF_TYPES = new Set([...PHP_TYPE_DECLS, "method_declaration", "function_definition"]);
const PY_DEF_TYPES = new Set(["class_definition", "function_definition"]);
const TS_DEF_TYPES = new Set(["class_declaration", "abstract_class_declaration", "function_declaration", "generator_function_declaration", "method_definition", "interface_declaration", "type_alias_declaration", "enum_declaration"]);
const JAVA_TYPE_DECLS = new Set(["class_declaration", "interface_declaration", "enum_declaration", "record_declaration", "annotation_type_declaration"]);
const JAVA_DEF_TYPES = new Set([...JAVA_TYPE_DECLS, "annotation_type_element_declaration", "method_declaration", "constructor_declaration"]);
const CLASS_NODE_TYPES = {
    python: new Set(["class_definition"]),
    java: JAVA_TYPE_DECLS,
    kotlin: new Set(["class_declaration", "object_declaration", "companion_object"]),
    php: new Set([...PHP_TYPE_DECLS, "anonymous_class"]),
    typescript: new Set(["class_declaration", "abstract_class_declaration", "class"]),
    swift: new Set(["class_declaration", "protocol_declaration"]),
};
const TS_ALIAS_STOP_TYPES = new Set(["function_declaration", "generator_function_declaration", "method_definition", ...FN_VALUE_TYPES]);
const ALIAS_TARGET_BY_LANG = { python: "aliased_import", typescript: "import_specifier", php: "namespace_use_clause", kotlin: "import_header" };
const RETURN_TYPE_CURSOR_TYPES = {
    python: PY_DEF_TYPES,
    go: new Set(["function_declaration", "method_declaration"]),
    typescript: new Set(["class_declaration", "abstract_class_declaration", "function_declaration", "generator_function_declaration", "method_definition", "function_signature", "method_signature", "variable_declarator", "public_field_definition"]),
    java: new Set([...JAVA_TYPE_DECLS, "method_declaration"]),
    kotlin: new Set(["class_declaration", "object_declaration", "function_declaration"]),
    swift: new Set(["class_declaration", "protocol_declaration", "function_declaration", "protocol_function_declaration"]),
    php: PHP_DEF_TYPES,
};
const RETURN_TYPE_SKIP_TYPES = {
    typescript: new Set(["import_statement", "export_clause", "import_clause", "interface_declaration", "type_alias_declaration", "enum_declaration", "type_annotation", "type_parameters", "formal_parameters", "extends_clause", "implements_clause", "class_heritage", "member_expression", "subscript_expression", "binary_expression", "unary_expression", "update_expression", "string", "template_string", "comment"]),
    python: new Set(["import_statement", "import_from_statement", "expression_statement", "return_statement", "assignment", "call", "attribute", "subscript", "binary_operator", "boolean_operator", "comparison_operator", "string", "dictionary", "list", "tuple", "parameters", "comment", "decorator"]),
};
const VISIT_SKIP_TYPES = {
    typescript: new Set(["import_statement", "export_clause", "import_clause", "interface_declaration", "type_alias_declaration", "enum_declaration", "type_annotation", "type_parameters", "extends_clause", "implements_clause", "class_heritage", "string", "template_string", "comment"]),
    javascript: new Set(["import_statement", "export_clause", "import_clause", "string", "template_string", "comment"]),
    python: new Set(["import_statement", "import_from_statement", "string", "comment", "decorator"]),
    go: new Set(["import_declaration", "package_clause", "interpreted_string_literal", "raw_string_literal", "comment"]),
};
const VISIT_INTERESTING_TYPES = {
    javascript: new Set([...TS_DEF_TYPES, "variable_declarator", "assignment_expression"]),
    typescript: new Set([...TS_DEF_TYPES, "variable_declarator", "public_field_definition", "assignment_expression", "required_parameter", "optional_parameter"]),
    python: new Set([...PY_DEF_TYPES, "typed_parameter", "typed_default_parameter", "assignment"]),
};
const CALL_TARGET_SPECS = {
    python: { callType: "call", fnField: "function", memberType: "attribute", objField: "object", memberField: "attribute" },
    go: { callType: "call_expression", fnField: "function", memberType: "selector_expression", objField: "operand", memberField: "field" },
    typescript: { callType: "call_expression", fnField: "function", memberType: "member_expression", objField: "object", memberField: "property" },
    java: { callType: "method_invocation", fnField: "name", memberType: "field_access", objField: "object", memberField: "field" },
    php: { callType: "member_call_expression", fnField: "name", memberType: "member_access_expression", objField: "object", memberField: "name" },
};
const TS_WRAPPER_GENERICS = new Set(["Promise", "Readonly", "Partial", "Required", "Awaited"]);
const TS_NULLABLE_PRIMITIVES = new Set(["null", "undefined", "void", "never"]);
const UNWRAP_EXPR_TYPES = new Set(["await_expression", "parenthesized_expression", "as_expression", "satisfies_expression", "type_assertion", "non_null_expression"]);
const CHAIN_LEAF_TYPES = new Set(["identifier", "this", "self", "variable_name", "simple_identifier"]);

const normLang = (lang) => (lang === "tsx" ? "typescript" : lang);
const resolveAlias = (name, aliases) => aliases?.get(name) ?? name;
const childOf = (node, t1, t2) => node?.namedChildren.find((c) => c.type === t1 || (t2 && c.type === t2)) ?? null;
const lastOf = (node, t) => node?.namedChildren.findLast((c) => c.type === t) ?? null;

function recordNodeReturnType(bindings, node, typeName, typeArgs = null) {
    if (!node) return;
    const key = `${node.type}:${node.startIndex}`;
    if (typeName) bindings.nodeReturnTypes.set(key, typeName);
    if (typeArgs?.length) bindings.nodeReturnTypeArgs.set(key, typeArgs);
}

function recordReturnTypeEntry(name, retList, ownerNode, classScope, returnTypes, bindings, typeArgs = null) {
    if (!name || !retList?.length) return;
    if (retList[0]) recordNodeReturnType(bindings, ownerNode, retList[0], typeArgs);
    const key = classScope ? `${classScope}.${name}` : name;
    if (!returnTypes.has(key)) returnTypes.set(key, retList);
    if (!classScope && !returnTypes.has(name)) returnTypes.set(name, retList);
}

function bindFieldVariants(bindings, target, classScope, name, type, typeArgs, { bare = false, withThis = false, withSelf = true } = {}) {
    if (bare) bindings.set(target, name, type, typeArgs);
    if (withThis) bindings.set(target, `this.${name}`, type, typeArgs);
    if (withSelf) bindings.set(target, `self.${name}`, type, typeArgs);
    if (classScope) {
        const bareCls = classScope.includes(".") ? classScope.split(".").pop() : classScope;
        bindings.set(target, `${classScope}.${name}`, type, typeArgs);
        bindings.setClassField(bareCls, name, type);
        if (bareCls !== classScope) bindings.setClassField(classScope, name, type);
    }
}

function bindResolved(bindings, target, classScope, isField, name, type, typeArgs, callTarget, opts) {
    if (type) {
        if (isField) bindFieldVariants(bindings, target, classScope, name, type, typeArgs, opts);
        else bindings.set(target, name, type, typeArgs);
    } else if (callTarget) {
        bindings.setFactory(target, isField && opts?.factorySelf ? `self.${name}` : name, callTarget);
    }
}

export function goReceiverVarOf(node) {
    return childOf(node.childForFieldName("receiver"), "parameter_declaration")?.childForFieldName("name")?.text ?? null;
}

export function goReceiverTypeOf(node) {
    let type = childOf(node.childForFieldName("receiver"), "parameter_declaration")?.childForFieldName("type");
    while (type && (type.type === "pointer_type" || type.type === "generic_type" || type.type === "parenthesized_type")) {
        type = type.type === "generic_type" ? (type.childForFieldName("type") ?? type.namedChildren[0] ?? null) : (type.namedChildren.at(-1) ?? null);
    }
    return type?.type === "type_identifier" ? type.text : null;
}

export function phpClosureName(node) {
    const p = node.parent;
    if (p?.type === "assignment_expression" && p.childForFieldName("right")?.id === node.id) {
        const left = p.childForFieldName("left");
        if (left?.type === "variable_name") return left.text.replace(/^\$/, "");
    }
    return "{closure}";
}

const kotlinDefName = kotlinScopeSegment;
const swiftDefName = swiftScopeSegment;
const tsDefName = (node) => tsScopeSegment(node, FN_VALUE_TYPES, TS_DEF_TYPES, MODULE_EXPORT_DEF_TYPES);

function defName(node, lang) {
    if (lang === "java") {
        if (JAVA_DEF_TYPES.has(node.type)) return node.childForFieldName("name")?.text ?? null;
        if (node.type === "object_creation_expression" && childOf(node, "class_body")) return "{anonymous}";
        return null;
    }
    if (lang === "kotlin") return kotlinDefName(node);
    if (lang === "swift") return swiftDefName(node);
    if (lang === "r") {
        if (node.type === "binary_operator") {
            const op = node.childForFieldName("operator")?.text;
            const lhs = node.childForFieldName("lhs");
            const rhs = node.childForFieldName("rhs");
            return op && R_ASSIGN_OPS.has(op) && lhs?.type === "identifier" && rhs?.type === "function_definition" ? lhs.text : null;
        }
        if (node.type === "function_definition") {
            const body = node.childForFieldName("body");
            const op = body?.type === "binary_operator" ? body.childForFieldName("operator")?.text : null;
            const rhs = op && R_RIGHT_ASSIGN_OPS.has(op) ? body.childForFieldName("rhs") : null;
            return rhs?.type === "identifier" ? rhs.text : null;
        }
        return null;
    }
    if (lang === "go") {
        if (node.type === "method_declaration") {
            const name = node.childForFieldName("name")?.text;
            const recv = name ? goReceiverTypeOf(node) : null;
            return name ? (recv ? `${recv}.${name}` : name) : null;
        }
        return (node.type === "function_declaration" || node.type === "type_spec") ? (node.childForFieldName("name")?.text ?? null) : null;
    }
    if (lang === "php") {
        if (PHP_DEF_TYPES.has(node.type)) return node.childForFieldName("name")?.text ?? null;
        if (node.type === "anonymous_function" || node.type === "arrow_function") return phpClosureName(node);
        return node.type === "anonymous_class" ? "{anonymous}" : null;
    }
    if (lang === "python") return PY_DEF_TYPES.has(node.type) ? (node.childForFieldName("name")?.text ?? null) : null;
    return lang === "typescript" ? tsDefName(node) : (TS_DEF_TYPES.has(node.type) ? (node.childForFieldName("name")?.text ?? null) : null);
}

function resolveSingleRecvSegment(head, ctx) {
    if (!head) return undefined;
    if (head === "self" || head === "cls" || head === "this") return ctx.enclosingClass ?? undefined;
    if (head === "super") return ctx.rSuperClass ?? undefined;
    if (ctx.lang === "php" && !head.startsWith("$")) return head;
    return (ctx.lang === "go" && head === ctx.goReceiverVar ? ctx.enclosingClass : undefined)
        ?? ctx.bindings.lookup(ctx.scope, head)
        ?? ((ctx.lang === "swift" || ctx.lang === "kotlin") && /^[A-Z]/.test(head) ? head : undefined);
}

function lookupClassScopedField(bindings, ctx, fieldName) {
    if (ctx.enclosingClass) {
        const direct = bindings.lookupClassField(ctx.enclosingClass, fieldName);
        if (direct) return direct;
        const clsIdx = ctx.scope.lastIndexOf(ctx.enclosingClass);
        const clsScope = clsIdx >= 0 ? ctx.scope.slice(0, clsIdx + 1) : [];
        if (clsScope.length) {
            const key = `${clsScope.join(".")}|`;
            return bindings.map.get(`${key}self.${fieldName}`) ?? bindings.map.get(`${key}this.${fieldName}`) ?? null;
        }
        return null;
    }
    return bindings.lookup(ctx.scope, `self.${fieldName}`) ?? bindings.lookup(ctx.scope, `this.${fieldName}`);
}

export function resolveRecvType(receiver, ctx) {
    if (!receiver) return undefined;
    if (!receiver.includes(".")) return resolveSingleRecvSegment(receiver, ctx);
    const parts = receiver.split(".");
    let curType = resolveSingleRecvSegment(parts[0], ctx);
    let idx = 1;
    if ((parts[0] === "self" || parts[0] === "cls" || parts[0] === "this") && parts.length >= 2) {
        const direct = lookupClassScopedField(ctx.bindings, ctx, parts[1]);
        if (direct) {
            if (parts.length === 2) return direct;
            curType = direct;
            idx = 2;
        } else if (ctx.enclosingClass && parts.length === 2) {
            return undefined;
        }
    }
    if (!curType) {
        const whole = ctx.bindings.lookup(ctx.scope, receiver);
        if (whole) return whole;
    }
    for (; idx < parts.length && curType; idx++) {
        const key = `${curType}.${parts[idx]}`;
        curType = ctx.bindings.lookupClassField(curType, parts[idx]) ?? ctx.bindings.lookup([], key) ?? ctx.bindings.lookup(ctx.scope, key);
        if (!curType) return undefined;
    }
    return curType;
}

export function resolveRecvFactory(receiver, ctx) {
    if (!receiver || !ctx.bindings?.lookupFactory) return undefined;
    if (receiver === "self" || receiver === "cls" || receiver === "this" || receiver === "super") return undefined;
    const allowTyped = ctx.lang === "go";
    if (receiver.startsWith("self.") || receiver.startsWith("this.")) {
        return ctx.bindings.lookupFactory(ctx.scope, receiver, allowTyped)
            ?? ctx.bindings.lookupFactory(ctx.scope, receiver.replace(/^this\./, "self."), allowTyped)
            ?? undefined;
    }
    return ctx.bindings.lookupFactory(ctx.scope, receiver, allowTyped) ?? undefined;
}

function collectAliases(root, lang, aliases, source = "") {
    const targetType = ALIAS_TARGET_BY_LANG[lang];
    if (!targetType || ((lang === "typescript" || lang === "python") && source && !/\bas\b/.test(source))) return;
    const walk = (node, depth) => {
        if (!node || depth > MAX_AST_DEPTH || node.namedChildCount === 0) return;
        const t = node.type;
        if (lang === "typescript") {
            if (TS_ALIAS_STOP_TYPES.has(t)) return;
            if (depth === 1 && t !== "import_statement" && t !== "ambient_declaration" && t !== "module" && t !== "internal_module") return;
        }
        if (t === targetType) {
            if (lang === "python" || lang === "typescript") {
                const nameNode = node.childForFieldName("name");
                const aliasNode = node.childForFieldName("alias");
                if (nameNode && aliasNode) {
                    aliases.set(aliasNode.text, nameNode.type === "dotted_name" ? (nameNode.namedChildren.at(-1)?.text ?? nameNode.text) : nameNode.text);
                }
            } else if (lang === "php") {
                const names = node.namedChildren.filter((c) => c.type === "name");
                const q = childOf(node, "qualified_name");
                const orig = q ? q.text.replace(/^.*\\/, "") : names[0]?.text;
                const alias = q && names.length >= 1 ? names.at(-1)?.text : names.length >= 2 ? names[1]?.text : null;
                if (orig && alias) aliases.set(alias, orig);
            } else if (lang === "kotlin") {
                const id = childOf(node, "identifier")?.text;
                const alias = childOf(childOf(node, "import_alias"), "type_identifier")?.text;
                if (id && alias) aliases.set(alias, id.split(".").pop());
            }
            return;
        }
        for (const child of node.namedChildren) walk(child, depth + 1);
    };
    walk(root, 0);
}

export function unwrapAwaitExpr(node) {
    let cur = node;
    while (cur && UNWRAP_EXPR_TYPES.has(cur.type)) cur = cur.childForFieldName("expression") ?? cur.namedChildren[0] ?? null;
    return cur;
}

function unwindMemberChain(obj, spec, depth = 0) {
    if (!obj || depth > MAX_MEMBER_CHAIN_DEPTH) return null;
    if (CHAIN_LEAF_TYPES.has(obj.type)) return obj.text === "$this" ? "this" : obj.text;
    if (obj.type !== spec.memberType) return null;
    const inner = unwindMemberChain(obj.childForFieldName(spec.objField), spec, depth + 1);
    const prop = obj.childForFieldName(spec.memberField)?.text;
    return inner && prop ? `${inner}.${prop}` : (prop ?? inner);
}

function extractCallTarget(expr, lang) {
    const cur = unwrapAwaitExpr(expr);
    if (!cur) return null;
    if (lang === "kotlin" || lang === "swift") {
        if (cur.type !== "call_expression") return null;
        const target = cur.namedChildren[0];
        if (target?.type === "simple_identifier") return { callee: target.text };
        if (target?.type === "navigation_expression") {
            const member = childOf(childOf(target, "navigation_suffix"), "simple_identifier")?.text;
            const recv = target.namedChildren[0]?.text;
            return member && recv ? { callee: member, viaMember: true, receiver: recv } : null;
        }
        return null;
    }
    if (lang === "java" && cur.type === "method_invocation") {
        const nameNode = cur.childForFieldName("name");
        const obj = cur.childForFieldName("object");
        if (!nameNode) return null;
        return obj ? { callee: nameNode.text, viaMember: true, receiver: unwindMemberChain(obj, CALL_TARGET_SPECS.java) ?? obj.text } : { callee: nameNode.text };
    }
    if (lang === "php") {
        if (cur.type === "function_call_expression") {
            const fn = cur.childForFieldName("function");
            return fn?.type === "name" ? { callee: fn.text } : null;
        }
        if (cur.type === "member_call_expression" || cur.type === "nullsafe_member_call_expression") {
            const nameNode = cur.childForFieldName("name");
            const obj = cur.childForFieldName("object");
            const recv = obj?.type === "variable_name" ? (obj.text === "$this" ? "this" : obj.text) : obj?.text;
            return nameNode && recv ? { callee: nameNode.text, viaMember: true, receiver: recv } : null;
        }
        if (cur.type === "scoped_call_expression") {
            const nameNode = cur.childForFieldName("name");
            const sc = cur.childForFieldName("scope")?.text?.replace(/^.*\\/, "");
            return nameNode && sc ? { callee: nameNode.text, viaMember: true, receiver: sc } : null;
        }
        return null;
    }
    const spec = CALL_TARGET_SPECS[lang];
    if (!spec || cur.type !== spec.callType) return null;
    const fn = cur.childForFieldName(spec.fnField);
    if (fn?.type === "identifier") return { callee: fn.text };
    if (fn?.type !== spec.memberType) return null;
    const obj = fn.childForFieldName(spec.objField);
    const member = fn.childForFieldName(spec.memberField);
    const recv = obj && member ? (unwindMemberChain(obj, spec) ?? obj.text) : null;
    return recv ? { callee: member.text, viaMember: true, receiver: recv } : null;
}

function lookupIntraReturnTypes(callTarget, classScope, returnTypes) {
    if (!callTarget || !returnTypes) return null;
    if (callTarget.viaMember && callTarget.receiver) {
        if ((callTarget.receiver === "self" || callTarget.receiver === "cls" || callTarget.receiver === "this") && classScope) {
            const hit = returnTypes.get(`${classScope.split(".").pop()}.${callTarget.callee}`);
            if (hit) return hit;
        }
        return returnTypes.get(`${callTarget.receiver}.${callTarget.callee}`) ?? null;
    }
    if (!callTarget.viaMember) {
        if (classScope) {
            const hit = returnTypes.get(`${classScope.split(".").pop()}.${callTarget.callee}`);
            if (hit) return hit;
        }
        return returnTypes.get(callTarget.callee) ?? null;
    }
    return null;
}

// --- Type parsers ---

function pyTypeInfo(node, aliases) {
    if (!node || node.type === "none" || node.text === "None") return null;
    if (node.type === "type") return pyTypeInfo(node.namedChildren[0] ?? null, aliases);
    if (node.type === "string") {
        const sc = (childOf(node, "string_content")?.text ?? node.text.replace(/^["']|["']$/g, "")).trim();
        if (!sc || sc === "None") return null;
        if (sc.includes("|")) {
            const parts = sc.split("|").map((s) => s.trim()).filter((s) => s && s !== "None");
            if (parts.length === 1) return /^[A-Za-z_]\w*$/.test(parts[0]) ? { type: resolveAlias(parts[0], aliases), typeArgs: null } : null;
            return null;
        }
        const gen = /^([A-Za-z_]\w*)\[([^\]]+)\]$/.exec(sc);
        if (gen) {
            const args = gen[2].split(",").map((s) => s.trim()).filter(Boolean);
            if (gen[1] === "Optional" || gen[1] === "Union") {
                const nonNone = args.filter((a) => a !== "None");
                return nonNone.length === 1 && /^[A-Za-z_]\w*$/.test(nonNone[0]) ? { type: resolveAlias(nonNone[0], aliases), typeArgs: null } : null;
            }
            return { type: resolveAlias(gen[1], aliases), typeArgs: args.map((s) => resolveAlias(s, aliases)).filter(Boolean) };
        }
        return /^[A-Za-z_]\w*$/.test(sc) ? { type: resolveAlias(sc, aliases), typeArgs: null } : null;
    }
    if (node.type === "identifier") return { type: resolveAlias(node.text, aliases), typeArgs: null };
    if (node.type === "attribute") {
        const attr = node.childForFieldName("attribute") ?? node.namedChildren.at(-1);
        return attr?.type === "identifier" ? { type: resolveAlias(attr.text, aliases), typeArgs: null } : null;
    }
    if (node.type === "binary_operator" || node.type === "union_type") {
        const parts = [];
        const collect = (n) => {
            if (!n) return;
            if (n.type === "type") collect(n.namedChildren[0] ?? null);
            else if (n.type === "binary_operator" || n.type === "union_type") n.namedChildren.forEach(collect);
            else if (n.type !== "none" && n.text !== "None") parts.push(n);
        };
        collect(node);
        return parts.length === 1 ? pyTypeInfo(parts[0], aliases) : null;
    }
    if (node.type === "generic_type") {
        const base = node.namedChildren[0];
        const baseLeaf = base?.type === "attribute" ? base.childForFieldName("attribute")?.text : base?.text;
        const tp = childOf(node, "type_parameter");
        if (!tp) return baseLeaf ? { type: resolveAlias(baseLeaf, aliases), typeArgs: null } : null;
        if (baseLeaf === "Optional" || baseLeaf === "Union") {
            const nonNone = tp.namedChildren.filter((c) => c.type !== "none" && c.text.trim() !== "None");
            return nonNone.length === 1 ? pyTypeInfo(nonNone[0], aliases) : null;
        }
        return baseLeaf ? { type: resolveAlias(baseLeaf, aliases), typeArgs: tp.namedChildren.map((c) => pyTypeInfo(c, aliases)?.type).filter(Boolean) } : null;
    }
    return null;
}

export function tsTypeNodeInfo(t, aliases, classScope = null) {
    if (!t) return null;
    if (t.type === "type_annotation" || t.type === "parenthesized_type") return tsTypeNodeInfo(t.namedChildren[0] ?? null, aliases, classScope);
    if (t.type === "this_type") return { type: classScope ? classScope.split(".").pop() : "this", typeArgs: null };
    if (t.type === "type_identifier") return { type: resolveAlias(t.text, aliases), typeArgs: null };
    if (t.type === "nested_type_identifier") {
        const tail = lastOf(t, "type_identifier")?.text;
        return tail ? { type: resolveAlias(tail, aliases), typeArgs: null } : null;
    }
    if (t.type === "union_type") {
        const nonNull = [];
        const collect = (n) => {
            if (!n) return;
            if (n.type === "union_type" || n.type === "parenthesized_type") { n.namedChildren.forEach(collect); return; }
            const txt = n.text.trim();
            if ((n.type === "literal_type" && (txt === "null" || txt === "undefined")) ||
                ((n.type === "predefined_type" || n.type === "null" || n.type === "undefined") && TS_NULLABLE_PRIMITIVES.has(txt))) return;
            nonNull.push(n);
        };
        collect(t);
        return nonNull.length === 1 ? tsTypeNodeInfo(nonNull[0], aliases, classScope) : null;
    }
    if (t.type === "generic_type") {
        const base = t.childForFieldName("name");
        const baseName = base?.type === "nested_type_identifier" ? lastOf(base, "type_identifier")?.text : base?.text;
        if (!baseName) return null;
        const args = t.childForFieldName("type_arguments")?.namedChildren ?? [];
        if (TS_WRAPPER_GENERICS.has(baseName)) return args[0] ? tsTypeNodeInfo(args[0], aliases, classScope) : null;
        return { type: resolveAlias(baseName, aliases), typeArgs: args.map((a) => tsTypeNodeInfo(a, aliases, classScope)?.type).filter(Boolean) };
    }
    return null;
}

const tsAnnotationTypeInfo = (ann, aliases, classScope = null) =>
    ann?.type === "type_annotation" ? tsTypeNodeInfo(ann.namedChildren[0] ?? null, aliases, classScope) : null;

export function tsNewTypeInfo(value, aliases, allowMember = false) {
    const rhs = unwrapAwaitExpr(value);
    if (rhs?.type !== "new_expression") return null;
    const ctor = rhs.childForFieldName("constructor");
    if (ctor?.type === "generic_type") return tsTypeNodeInfo(ctor, aliases);
    const typeName = ctor?.type === "identifier"
        ? resolveAlias(ctor.text, aliases)
        : (allowMember && ctor?.type === "member_expression" ? (ctor.childForFieldName("property")?.text ?? null) : null);
    if (!typeName) return null;
    const ta = rhs.childForFieldName("type_arguments") ?? childOf(rhs, "type_arguments");
    return { type: typeName, typeArgs: ta ? ta.namedChildren.map((a) => tsTypeNodeInfo(a, aliases)?.type).filter(Boolean) : null };
}

function javaTypeInfo(node) {
    if (!node) return null;
    if (node.type === "type_identifier") return node.text === "var" ? null : { type: node.text, typeArgs: null };
    if (node.type === "generic_type") {
        const baseInfo = javaTypeInfo(node.namedChildren[0]);
        if (!baseInfo) return null;
        const ta = childOf(node, "type_arguments");
        return { type: baseInfo.type, typeArgs: ta ? ta.namedChildren.map((c) => javaTypeInfo(c)?.type).filter(Boolean) : null };
    }
    if (node.type === "scoped_type_identifier") {
        const t = node.namedChildren.at(-1)?.text;
        return t ? { type: t, typeArgs: null } : null;
    }
    if (node.type === "array_type") return javaTypeInfo(node.childForFieldName("element") ?? node.namedChildren.find((c) => c.type !== "dimensions"));
    return null;
}

function kotlinTypeInfo(node, aliases = null) {
    if (!node) return null;
    if (node.type === "nullable_type") return kotlinTypeInfo(childOf(node, "user_type", "nullable_type"), aliases);
    if (node.type !== "user_type") return null;
    const leaf = lastOf(node, "simple_user_type") ?? node;
    const raw = childOf(leaf, "type_identifier")?.text;
    if (!raw) return null;
    const ta = childOf(leaf, "type_arguments");
    const typeArgs = ta ? ta.namedChildren.map((p) => kotlinTypeInfo(p.type === "type_projection" ? childOf(p, "user_type", "nullable_type") : p, aliases)?.type).filter(Boolean) : [];
    return { type: resolveAlias(raw, aliases), typeArgs };
}

function swiftTypeInfo(node) {
    if (!node) return null;
    if (node.type === "optional_type") return swiftTypeInfo(childOf(node, "user_type"));
    if (node.type !== "user_type") return null;
    const type = lastOf(node, "type_identifier")?.text;
    if (!type) return null;
    const ta = childOf(node, "type_arguments");
    return { type, typeArgs: ta ? ta.namedChildren.map((c) => swiftTypeInfo(c)?.type).filter(Boolean) : [] };
}

function phpTypeName(node, classScope = null) {
    if (!node) return null;
    if (node.type === "named_type" || node.type === "optional_type") return phpTypeName(node.namedChildren[0] ?? null, classScope);
    if ((node.type === "name" || node.type === "relative_scope") && (node.text === "self" || node.text === "static")) {
        return classScope ? classScope.split(".").pop() : "self";
    }
    if (node.type === "name") return node.text;
    return node.type === "qualified_name" ? node.text.replace(/^.*\\/, "") : null;
}

function goTypeName(t) {
    if (!t) return null;
    if (t.type === "pointer_type") return goTypeName(t.namedChildren.at(-1) ?? null);
    if (t.type === "generic_type") return goTypeName(t.childForFieldName("type") ?? t.namedChildren[0] ?? null);
    if (t.type === "parenthesized_type") return goTypeName(t.namedChildren[0] ?? null);
    if (t.type === "type_identifier") return t.text;
    return t.type === "qualified_type" ? (t.childForFieldName("name")?.text ?? null) : null;
}

function goReturnTypeNames(resultNode) {
    if (!resultNode) return [];
    if (resultNode.type !== "parameter_list") return [goTypeName(resultNode)];
    const out = [];
    for (const p of resultNode.namedChildren) {
        if (p.type !== "parameter_declaration") continue;
        const count = Math.max(1, p.namedChildren.filter((c) => c.type === "identifier").length);
        const t = goTypeName(p.childForFieldName("type") ?? p.namedChildren.at(-1) ?? null);
        for (let i = 0; i < count; i++) out.push(t);
    }
    return out;
}

// --- Return type collection ---

function inferTsBodyReturnType(fnNode, classScope, aliases, hints) {
    if (hints && (!hints.hasReturn || !hints.hasNewOrThis)) return null;
    const body = fnNode?.childForFieldName?.("body");
    if (!body) return null;
    if (hints?.source) {
        const s = hints.source.slice(body.startIndex, body.endIndex);
        if (!s.includes("return") || (!/\bnew\b/.test(s) && !s.includes("this"))) return null;
    }
    let found = null;
    const scan = (n) => {
        if (found || n.type === "function_declaration" || n.type === "class_declaration" || FN_VALUE_TYPES.has(n.type)) return;
        if (n.type === "return_statement") {
            const expr = unwrapAwaitExpr(n.namedChildren[0]);
            if (expr?.type === "this" && classScope) { found = { type: classScope.split(".").pop(), typeArgs: null }; return; }
            const nt = tsNewTypeInfo(expr, aliases);
            if (nt) { found = nt; return; }
        }
        if (n.namedChildCount > 0) for (const c of n.namedChildren) scan(c);
    };
    scan(body);
    return found;
}

const RETURN_TYPE_HANDLERS = {
    python(node, classScope, aliases, returnTypes, bindings) {
        if (node.type === "class_definition") return node.childForFieldName("name")?.text ?? classScope;
        const name = node.childForFieldName("name")?.text;
        const ret = pyTypeInfo(node.childForFieldName("return_type"), aliases)?.type;
        if (name && ret) recordReturnTypeEntry(name, [ret], node, classScope, returnTypes, bindings);
        return classScope;
    },
    typescript(node, classScope, aliases, returnTypes, bindings, hints) {
        if (node.type === "class_declaration" || node.type === "abstract_class_declaration") return node.childForFieldName("name")?.text ?? classScope;
        const isVar = node.type === "variable_declarator" || node.type === "public_field_definition";
        const fnNode = isVar ? node.childForFieldName("value") : node;
        if (isVar && (!fnNode || !FN_VALUE_TYPES.has(fnNode.type))) return classScope;
        const name = node.childForFieldName("name")?.text;
        const info = name ? (tsAnnotationTypeInfo(fnNode.childForFieldName("return_type"), aliases, classScope) ?? inferTsBodyReturnType(fnNode, classScope, aliases, hints)) : null;
        if (name && info?.type) recordReturnTypeEntry(name, [info.type], node, classScope, returnTypes, bindings, info.typeArgs);
        return classScope;
    },
    java(node, classScope, _a, returnTypes, bindings) {
        if (JAVA_TYPE_DECLS.has(node.type)) return node.childForFieldName("name")?.text ?? classScope;
        const name = node.childForFieldName("name")?.text;
        const info = javaTypeInfo(node.childForFieldName("type"));
        if (name && info?.type) recordReturnTypeEntry(name, [info.type], node, classScope, returnTypes, bindings, info.typeArgs);
        return classScope;
    },
    kotlin(node, classScope, aliases, returnTypes, bindings) {
        if (node.type === "class_declaration" || node.type === "object_declaration") return kotlinDefName(node) ?? classScope;
        const name = kotlinDefName(node);
        const pIdx = node.namedChildren.findIndex((c) => c.type === "function_value_parameters");
        const anchor = pIdx >= 0 ? pIdx : node.namedChildren.findIndex((c) => c.type === "simple_identifier");
        const info = kotlinTypeInfo(anchor >= 0 ? node.namedChildren.slice(anchor + 1).find((c) => c.type === "user_type" || c.type === "nullable_type") : null, aliases);
        if (name && info?.type) recordReturnTypeEntry(name, [info.type], node, classScope, returnTypes, bindings, info.typeArgs);
        return classScope;
    },
    swift(node, classScope, _a, returnTypes, bindings) {
        if (node.type === "class_declaration" || node.type === "protocol_declaration") return swiftDefName(node) ?? classScope;
        const name = swiftDefName(node);
        const info = swiftTypeInfo(childOf(childOf(node, "function_result"), "user_type", "optional_type"));
        if (name && info?.type) recordReturnTypeEntry(name, [info.type], node, classScope, returnTypes, bindings, info.typeArgs);
        return classScope;
    },
    php(node, classScope, aliases, returnTypes, bindings) {
        if (PHP_TYPE_DECLS.has(node.type)) return node.childForFieldName("name")?.text ?? classScope;
        const name = node.childForFieldName("name")?.text;
        const raw = phpTypeName(node.childForFieldName("return_type"), classScope);
        if (name && raw) recordReturnTypeEntry(name, [resolveAlias(raw, aliases)], node, classScope, returnTypes, bindings);
        return classScope;
    },
};

function collectReturnTypes(node, lang, classScope, aliases, returnTypes, bindings, hints) {
    const interesting = RETURN_TYPE_CURSOR_TYPES[lang];
    if (!interesting || node.namedChildCount === 0) return;
    if (lang === "go") {
        for (const child of node.namedChildren) {
            if (child.type !== "function_declaration" && child.type !== "method_declaration") continue;
            const name = child.childForFieldName("name")?.text;
            const rets = goReturnTypeNames(child.childForFieldName("result"));
            if (!name || !rets.some(Boolean)) continue;
            if (child.type === "function_declaration") {
                recordReturnTypeEntry(name, rets, child, classScope, returnTypes, bindings);
            } else {
                const recv = goReceiverTypeOf(child);
                if (recv) {
                    if (rets[0]) recordNodeReturnType(bindings, child, rets[0]);
                    returnTypes.set(`${recv}.${name}`, rets);
                }
            }
        }
        return;
    }
    if (RETURN_TYPE_SKIP_TYPES[lang]?.has(node.type)) return;
    const nextCls = interesting.has(node.type) ? RETURN_TYPE_HANDLERS[lang](node, classScope, aliases, returnTypes, bindings, hints) : classScope;
    const count = node.namedChildCount ?? 0;
    for (let i = 0; i < count; i++) collectReturnTypes(node.namedChild(i), lang, nextCls, aliases, returnTypes, bindings, hints);
}

// --- Per-language binding handlers ---

function resolvePyAssignmentRhs(node, right, classScope, aliases, returnTypes) {
    const explicit = pyTypeInfo(node.childForFieldName("type"), aliases);
    if (explicit?.type) return { typeName: explicit.type, typeArgs: explicit.typeArgs, callTarget: null };
    const callTarget = extractCallTarget(right, "python");
    const retHit = lookupIntraReturnTypes(callTarget, classScope, returnTypes)?.[0] ?? null;
    if (retHit) return { typeName: retHit, typeArgs: null, callTarget: null };
    const rhs = unwrapAwaitExpr(right);
    if (rhs?.type === "call") {
        const fn = rhs.childForFieldName("function");
        const val = fn?.type === "subscript" ? (fn.childForFieldName("value") ?? fn.namedChildren[0]) : fn;
        const name = val?.type === "identifier" ? val.text : val?.type === "attribute" ? (val.childForFieldName("attribute") ?? val.namedChildren.at(-1))?.text : null;
        if (name && /^[A-Z]/.test(name)) {
            const typeArgs = fn?.type === "subscript" ? fn.namedChildren.slice(1).map((c) => pyTypeInfo(c, aliases)?.type).filter(Boolean) : null;
            return { typeName: resolveAlias(name, aliases), typeArgs, callTarget: null };
        }
    }
    return { typeName: null, typeArgs: null, callTarget };
}

function bindTsValueOrField(targetScope, key, value, typeNode, classScope, bindings, aliases, returnTypes, annFirst) {
    const callTarget = extractCallTarget(value, "typescript");
    const retType = lookupIntraReturnTypes(callTarget, classScope, returnTypes)?.[0] ?? null;
    const newInfo = tsNewTypeInfo(value, aliases);
    const annInfo = tsAnnotationTypeInfo(typeNode, aliases, classScope);
    const [p, f] = annFirst ? [annInfo, newInfo] : [newInfo, annInfo];
    const typeName = p?.type ?? f?.type ?? retType;
    if (typeName) bindings.set(targetScope, key, typeName, p?.typeArgs ?? f?.typeArgs ?? null);
    else if (callTarget) bindings.setFactory(targetScope, key, callTarget);
}

function resolveJavaBinding(typeNode, valNode, classScope, returnTypes) {
    const ct = valNode ? extractCallTarget(valNode, "java") : null;
    const ann = javaTypeInfo(typeNode);
    const nw = valNode?.type === "object_creation_expression" ? javaTypeInfo(valNode.childForFieldName("type")) : null;
    return {
        ct,
        type: ann?.type ?? nw?.type ?? lookupIntraReturnTypes(ct, classScope, returnTypes)?.[0] ?? null,
        typeArgs: (ann?.typeArgs?.length ? ann.typeArgs : nw?.typeArgs) ?? null,
    };
}

function bindGoShortVarExpr(nameNode, rawExpr, scopePath, bindings, returnTypes) {
    if (!nameNode || nameNode.type !== "identifier" || nameNode.text === "_" || !rawExpr) return;
    const expr = rawExpr.type === "unary_expression" ? (childOf(rawExpr, "composite_literal") ?? rawExpr) : rawExpr;
    let typeName = null;
    let factoryCall = null;
    if (expr.type === "composite_literal" || expr.type === "type_assertion_expression") {
        typeName = goTypeName(expr.childForFieldName("type"));
    } else if (expr.type === "call_expression") {
        const ct = extractCallTarget(expr, "go");
        typeName = lookupIntraReturnTypes(ct, null, returnTypes)?.[0] ?? null;
        if (!typeName && ct) factoryCall = ct;
    }
    if (typeName) bindings.set(scopePath, nameNode.text, typeName);
    if (factoryCall) bindings.setFactory(scopePath, nameNode.text, factoryCall, true);
}

const LANG_BINDING_HANDLERS = {
    python(node, scope, scopePath, classScope, bindings, aliases, returnTypes) {
        if (node.type === "typed_parameter" || node.type === "typed_default_parameter") {
            const nameNode = node.childForFieldName("name") ?? childOf(node, "identifier");
            const info = pyTypeInfo(node.childForFieldName("type"), aliases);
            if (nameNode && info?.type) bindings.set(scopePath, nameNode.text, info.type, info.typeArgs);
            return;
        }
        if (node.type !== "assignment") return;
        const left = node.childForFieldName("left");
        const right = node.childForFieldName("right");
        if (!left) return;
        if (left.type === "identifier") {
            const { typeName, typeArgs, callTarget } = resolvePyAssignmentRhs(node, right, classScope, aliases, returnTypes);
            bindResolved(bindings, scopePath, null, false, left.text, typeName, typeArgs, callTarget);
            if (classScope && scopePath === classScope && node.childForFieldName("type") && typeName) {
                bindFieldVariants(bindings, classScope, classScope, left.text, typeName, typeArgs, { withSelf: true });
            }
        } else if (left.type === "attribute") {
            const obj = left.childForFieldName("object");
            const attr = left.childForFieldName("attribute");
            if (obj?.type !== "identifier" || (obj.text !== "self" && obj.text !== "cls") || !attr) return;
            const { typeName, typeArgs, callTarget } = resolvePyAssignmentRhs(node, right, classScope, aliases, returnTypes);
            const resolved = typeName ?? (!callTarget && right?.type === "identifier" ? bindings.lookup(scope, right.text) : null);
            bindResolved(bindings, classScope ?? scopePath, null, false, `self.${attr.text}`, resolved, typeArgs, callTarget);
        }
    },

    typescript(node, scope, scopePath, classScope, bindings, aliases, returnTypes) {
        if (node.type === "variable_declarator") {
            const value = node.childForFieldName("value");
            const name = value && FN_VALUE_TYPES.has(value.type) ? null : node.childForFieldName("name");
            if (name?.type === "identifier") {
                bindTsValueOrField(scopePath, name.text, value, node.childForFieldName("type"), classScope, bindings, aliases, returnTypes, false);
            } else if (name?.type === "object_pattern" && value) {
                const rhsType = value.type === "identifier"
                    ? bindings.lookup(scope, value.text)
                    : (value.type === "member_expression" && value.childForFieldName("object")?.text === "this"
                        ? bindings.lookup(scope, `this.${value.childForFieldName("property")?.text}`) : null);
                if (!rhsType) return;
                for (const prop of name.namedChildren) {
                    const key = prop.type === "shorthand_property_identifier_pattern" ? prop.text : prop.type === "pair_pattern" ? prop.childForFieldName("key")?.text : null;
                    const local = prop.type === "pair_pattern" ? prop.childForFieldName("value")?.text : key;
                    const fType = key ? bindings.lookup([], `${rhsType}.${key}`) : null;
                    if (local && fType) bindings.set(scopePath, local, fType);
                }
            }
        } else if (node.type === "public_field_definition") {
            const value = node.childForFieldName("value");
            const name = value && FN_VALUE_TYPES.has(value.type) ? null : node.childForFieldName("name");
            if (!name) return;
            const target = classScope ?? scopePath;
            bindTsValueOrField(target, `this.${name.text}`, value, node.childForFieldName("type"), classScope, bindings, aliases, returnTypes, true);
            if (classScope) bindTsValueOrField(target, `${classScope}.${name.text}`, value, node.childForFieldName("type"), classScope, bindings, aliases, returnTypes, true);
        } else if (node.type === "assignment_expression" && classScope) {
            const left = node.childForFieldName("left");
            const right = node.childForFieldName("right");
            const prop = left?.type === "member_expression" && left.childForFieldName("object")?.text === "this" && right ? left.childForFieldName("property")?.text : null;
            if (!prop) return;
            const rhsVar = right.type === "identifier" ? bindings.lookup(scope, right.text) : null;
            if (rhsVar) bindFieldVariants(bindings, classScope, classScope, prop, rhsVar, null, { withThis: true, withSelf: false });
            else {
                bindTsValueOrField(classScope, `this.${prop}`, right, null, classScope, bindings, aliases, returnTypes, false);
                bindTsValueOrField(classScope, `${classScope}.${prop}`, right, null, classScope, bindings, aliases, returnTypes, false);
            }
        } else if (node.type === "required_parameter" || node.type === "optional_parameter") {
            let pat = node.childForFieldName("pattern");
            let defVal = node.childForFieldName("value");
            if (pat?.type === "assignment_pattern") { defVal ??= pat.childForFieldName("right"); pat = pat.childForFieldName("left"); }
            if (pat?.type !== "identifier") return;
            const ann = tsAnnotationTypeInfo(node.childForFieldName("type"), aliases, classScope);
            const def = tsNewTypeInfo(defVal, aliases);
            const typeName = ann?.type ?? def?.type;
            if (!typeName) return;
            const typeArgs = ann?.typeArgs ?? def?.typeArgs ?? null;
            bindings.set(scopePath, pat.text, typeName, typeArgs);
            if (node.children.some((c) => c.type === "accessibility_modifier" || c.type === "readonly" || c.type === "override_modifier")) {
                bindings.set(classScope ?? scopePath, `this.${pat.text}`, typeName, typeArgs);
            }
        }
    },

    java(node, _s, scopePath, classScope, bindings, _a, returnTypes) {
        if (node.type === "formal_parameter" || node.type === "enhanced_for_statement") {
            const info = javaTypeInfo(node.childForFieldName("type"));
            const name = node.childForFieldName("name");
            if (info?.type && name?.type === "identifier") bindings.set(scopePath, name.text, info.type, info.typeArgs);
        } else if (node.type === "resource") {
            const name = node.childForFieldName("name");
            const { type, typeArgs } = resolveJavaBinding(node.childForFieldName("type"), node.childForFieldName("value"), classScope, returnTypes);
            if (type && name?.type === "identifier") bindings.set(scopePath, name.text, type, typeArgs);
        } else if (node.type === "spread_parameter" || node.type === "catch_formal_parameter") {
            const name = node.type === "spread_parameter" ? childOf(node, "variable_declarator")?.childForFieldName("name") : node.childForFieldName("name");
            const typeNode = node.type === "spread_parameter"
                ? node.namedChildren.find((c) => c.type !== "variable_declarator")
                : childOf(node, "catch_type")?.namedChildren.find((c) => c.type === "type_identifier" || c.type === "scoped_type_identifier" || c.type === "identifier");
            const type = javaTypeInfo(typeNode)?.type;
            if (type && name?.type === "identifier") bindings.set(scopePath, name.text, type);
        } else if (node.type === "local_variable_declaration" || node.type === "field_declaration") {
            const isField = node.type === "field_declaration";
            const target = isField ? (classScope ?? scopePath) : scopePath;
            for (const d of node.namedChildren) {
                if (d.type !== "variable_declarator") continue;
                const name = d.childForFieldName("name");
                if (name?.type !== "identifier") continue;
                const { ct, type, typeArgs } = resolveJavaBinding(node.childForFieldName("type"), d.childForFieldName("value"), classScope, returnTypes);
                bindResolved(bindings, target, classScope, isField, name.text, type, typeArgs, ct, { bare: true });
            }
        }
    },

    kotlin(node, _s, scopePath, classScope, bindings, aliases, returnTypes) {
        if (node.type === "parameter" || node.type === "class_parameter") {
            const name = childOf(node, "simple_identifier")?.text;
            const info = kotlinTypeInfo(childOf(node, "user_type", "nullable_type"), aliases);
            if (!name || !info?.type) return;
            bindings.set(scopePath, name, info.type, info.typeArgs);
            if (node.type === "class_parameter" && classScope) bindFieldVariants(bindings, classScope, classScope, name, info.type, info.typeArgs, { bare: true, withThis: true });
            return;
        }
        if (node.type !== "property_declaration") return;
        const vd = childOf(node, "variable_declaration");
        const name = childOf(vd, "simple_identifier")?.text;
        if (!name) return;
        const ann = kotlinTypeInfo(childOf(vd, "user_type", "nullable_type"), aliases);
        const initCall = childOf(node, "call_expression");
        const ct = initCall ? extractCallTarget(initCall, "kotlin") : null;
        const fn0 = initCall?.namedChildren[0];
        const ctor = fn0?.type === "simple_identifier" && /^[A-Z]/.test(fn0.text) ? resolveAlias(fn0.text, aliases) : null;
        const type = ann?.type ?? ctor ?? lookupIntraReturnTypes(ct, classScope, returnTypes)?.[0] ?? null;
        const isField = node.parent?.type === "class_body";
        bindResolved(bindings, isField ? (classScope ?? scopePath) : scopePath, classScope, isField, name, type, ann?.typeArgs, ct, { bare: true, withThis: true, factorySelf: true });
    },

    swift(node, _s, scopePath, classScope, bindings, _a, returnTypes) {
        const swiftCtor = (call) => {
            const fn = call?.type === "call_expression" ? call.namedChildren[0] : null;
            return fn?.type === "simple_identifier" && /^[A-Z]/.test(fn.text) ? fn.text : null;
        };
        if (node.type === "parameter") {
            const name = lastOf(node, "simple_identifier")?.text;
            const info = swiftTypeInfo(childOf(node, "user_type", "optional_type"));
            if (name && info?.type) bindings.set(scopePath, name, info.type, info.typeArgs);
        } else if (node.type === "optional_binding_condition" || node.type === "implicitly_unwrapped_optional") {
            const name = childOf(childOf(node, "pattern"), "simple_identifier")?.text;
            const val = childOf(node, "call_expression", "simple_identifier");
            if (!name || !val) return;
            const ct = val.type === "call_expression" ? extractCallTarget(val, "swift") : null;
            bindResolved(bindings, scopePath, null, false, name, swiftCtor(val) ?? lookupIntraReturnTypes(ct, classScope, returnTypes)?.[0] ?? null, null, ct);
        } else if (node.type === "property_declaration") {
            const name = childOf(childOf(node, "pattern"), "simple_identifier")?.text;
            if (!name) return;
            const ann = swiftTypeInfo(childOf(childOf(node, "type_annotation"), "user_type", "optional_type"));
            const initCall = childOf(node, "call_expression");
            const ct = initCall ? extractCallTarget(initCall, "swift") : null;
            const type = ann?.type ?? swiftCtor(initCall) ?? lookupIntraReturnTypes(ct, classScope, returnTypes)?.[0] ?? null;
            const isField = node.parent?.type === "class_body" || node.parent?.type === "protocol_body";
            bindResolved(bindings, isField ? (classScope ?? scopePath) : scopePath, classScope, isField, name, type, ann?.typeArgs, ct, { bare: true, factorySelf: true });
        }
    },

    php(node, _s, scopePath, classScope, bindings, aliases, returnTypes) {
        if (node.type === "simple_parameter" || node.type === "property_promotion_parameter") {
            const raw = phpTypeName(node.childForFieldName("type"));
            const type = raw ? resolveAlias(raw, aliases) : null;
            const name = node.childForFieldName("name");
            if (!type || name?.type !== "variable_name") return;
            bindings.set(scopePath, name.text, type);
            if (node.type === "property_promotion_parameter" && classScope) bindFieldVariants(bindings, classScope, classScope, name.text.replace(/^\$/, ""), type, null, { withThis: true });
        } else if (node.type === "property_declaration" && classScope) {
            const raw = phpTypeName(node.childForFieldName("type"));
            const type = raw ? resolveAlias(raw, aliases) : null;
            if (!type) return;
            for (const el of node.namedChildren) {
                const v = el.type === "property_element" ? childOf(el, "variable_name")?.text?.replace(/^\$/, "") : null;
                if (v) bindFieldVariants(bindings, classScope, classScope, v, type, null, { withThis: true });
            }
        } else if (node.type === "assignment_expression") {
            const left = node.childForFieldName("left");
            const right = node.childForFieldName("right");
            const newCls = right?.type === "object_creation_expression" ? childOf(right, "name", "qualified_name")?.text.replace(/^.*\\/, "") : null;
            let type = newCls ? resolveAlias(newCls, aliases) : null;
            const ct = !type ? extractCallTarget(right, "php") : null;
            if (!type && ct) type = lookupIntraReturnTypes(ct, classScope, returnTypes)?.[0] ?? null;
            if (left?.type === "variable_name") {
                bindResolved(bindings, scopePath, null, false, left.text, type, null, ct);
            } else if (left?.type === "member_access_expression" && left.childForFieldName("object")?.text === "$this" && classScope) {
                const prop = left.childForFieldName("name")?.text;
                const resolved = type ?? (right?.type === "variable_name" ? bindings.lookup(scopePath ? scopePath.split(".") : [], right.text) : null);
                if (prop && resolved) bindFieldVariants(bindings, classScope, classScope, prop, resolved, null, { withThis: true });
                else if (prop && ct) bindings.setFactory(classScope, `this.${prop}`, ct);
            }
        }
    },

    go(node, _s, scopePath, _c, bindings, _a, returnTypes) {
        const bindIds = (typeName) => {
            const ids = node.childrenForFieldName("name");
            for (const id of (ids.length ? ids : node.namedChildren.filter((c) => c.type === "identifier"))) {
                if (id.type === "identifier") bindings.set(scopePath, id.text, typeName);
            }
        };
        if (node.type === "field_declaration") {
            let cur = node.parent;
            while (cur && cur.type !== "type_spec" && cur.type !== "source_file") cur = cur.parent;
            const structName = cur?.type === "type_spec" ? cur.childForFieldName("name")?.text : null;
            const fieldType = goTypeName(node.childForFieldName("type"));
            if (!structName || !fieldType) return;
            for (const f of node.childrenForFieldName("name")) {
                if (f.type === "field_identifier" || f.type === "identifier") bindings.set("", `${structName}.${f.text}`, fieldType);
            }
        } else if (node.type === "parameter_declaration" || node.type === "variadic_parameter_declaration") {
            const typeName = goTypeName(node.childForFieldName("type") ?? node.namedChildren.find((c) => c.type !== "identifier"));
            if (typeName) bindIds(typeName);
        } else if (node.type === "var_spec") {
            const typeName = goTypeName(node.childForFieldName("type"));
            if (typeName) { bindIds(typeName); return; }
            const names = node.childrenForFieldName("name");
            const vals = node.childForFieldName("value")?.namedChildren ?? [];
            for (let i = 0; i < names.length && i < vals.length; i++) bindGoShortVarExpr(names[i], vals[i], scopePath, bindings, returnTypes);
        } else if (node.type === "short_var_declaration") {
            const names = node.childForFieldName("left")?.namedChildren;
            const exprs = node.childForFieldName("right")?.namedChildren;
            if (!names || !exprs) return;
            if (exprs.length === 1 && names.length > 1 && exprs[0]?.type === "call_expression") {
                const ct = extractCallTarget(exprs[0], "go");
                const retList = lookupIntraReturnTypes(ct, null, returnTypes);
                for (let i = 0; i < names.length; i++) {
                    const n = names[i];
                    if (!n || n.type !== "identifier" || n.text === "_") continue;
                    const rt = retList?.[i];
                    if (rt && rt !== "error") bindings.set(scopePath, n.text, rt);
                    else if (i === 0 && ct) bindings.setFactory(scopePath, n.text, ct);
                }
                return;
            }
            for (let i = 0; i < names.length; i++) bindGoShortVarExpr(names[i], exprs[i], scopePath, bindings, returnTypes);
        }
    },

    r(node, _s, scopePath, _c, bindings) {
        if (node.type !== "binary_operator" || !R_ASSIGN_OPS.has(node.childForFieldName("operator")?.text)) return;
        const lhs = node.childForFieldName("lhs");
        const rhs = node.childForFieldName("rhs");
        const fn = lhs?.type === "identifier" && rhs?.type === "call" ? rhs.childForFieldName("function") : null;
        const cls = fn?.type === "extract_operator" && fn.childForFieldName("rhs")?.text === "new" ? fn.childForFieldName("lhs")?.text : null;
        if (cls) bindings.set(scopePath, lhs.text, cls);
    },
};

function visit(node, lang, scope, scopePath, classScope, bindings, aliases, returnTypes, handler, skip, interesting, depth = 0) {
    if (!node || depth > MAX_AST_DEPTH || node.namedChildCount === 0 || skip?.has(node.type)) return;
    let childScope = scope;
    let childScopePath = scopePath;
    let childClassScope = classScope;
    if (!interesting || interesting.has(node.type)) {
        handler(node, scope, scopePath, classScope, bindings, aliases, returnTypes);
        const name = defName(node, lang);
        if (name !== null) {
            childScope = [...scope, name];
            childScopePath = scopePath ? `${scopePath}.${name}` : name;
            if (CLASS_NODE_TYPES[lang]?.has(node.type)) childClassScope = childScopePath;
        }
    }
    const count = node.namedChildCount ?? 0;
    for (let i = 0; i < count; i++) visit(node.namedChild(i), lang, childScope, childScopePath, childClassScope, bindings, aliases, returnTypes, handler, skip, interesting, depth + 1);
}

export function collectBindings(root, lang, source = "") {
    const nLang = normLang(lang);
    const bindings = new FileBindings();
    const aliases = new Map();
    const returnTypes = new Map();
    const hints = { source, hasNewOrThis: !source || /\bnew\b/.test(source) || source.includes("this"), hasReturn: !source || source.includes("return") };
    collectAliases(root, nLang, aliases, source);
    collectReturnTypes(root, nLang, null, aliases, returnTypes, bindings, hints);
    const handler = LANG_BINDING_HANDLERS[nLang] ?? LANG_BINDING_HANDLERS.typescript;
    visit(root, nLang, [], "", null, bindings, aliases, returnTypes, handler, VISIT_SKIP_TYPES[nLang], VISIT_INTERESTING_TYPES[nLang]);
    return bindings;
}
