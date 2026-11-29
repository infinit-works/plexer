/** Variable/field → bare type name, keyed by scope. Scope keys mirror
 * extract.js's own scope stack (`scope.join(".")`, `""` at module level) so a
 * lookup from extract.js's walk finds exactly what was bound in the same
 * lexical position. */
class FileBindings {
    map = new Map();
    typeArgsMap = new Map();
    factoryMap = new Map();
    nodeReturnTypes = new Map();
    nodeReturnTypeArgs = new Map();
    set(scopePath, name, type, typeArgs = null) {
        const key = `${scopePath}|${name}`;
        this.map.set(key, type);
        this.factoryMap.delete(key);
        if (Array.isArray(typeArgs) && typeArgs.length > 0)
            this.typeArgsMap.set(key, typeArgs);
        else
            this.typeArgsMap.delete(key);
    }
    setFactory(scopePath, name, factoryInfo, force = false) {
        if (!name)
            return;
        const key = `${scopePath}|${name}`;
        if (force || !this.map.has(key))
            this.factoryMap.set(key, factoryInfo);
    }
    getNodeReturnType(node) {
        return node ? (this.nodeReturnTypes.get(node.startIndex) ?? null) : null;
    }
    getNodeReturnTypeArgs(node) {
        return node ? (this.nodeReturnTypeArgs.get(node.startIndex) ?? null) : null;
    }
    /** Innermost-first: for scope ["a","b"] name "x", tries `a.b|x`, `a|x`, `|x`. */
    lookup(scope, name) {
        for (let i = scope.length; i >= 0; i--) {
            const hit = this.map.get(`${scope.slice(0, i).join(".")}|${name}`);
            if (hit)
                return hit;
        }
        return null;
    }
    lookupTypeArgs(scope, name) {
        for (let i = scope.length; i >= 0; i--) {
            const key = `${scope.slice(0, i).join(".")}|${name}`;
            const hit = this.typeArgsMap.get(key);
            if (hit)
                return hit;
            if (this.map.has(key))
                return null;
        }
        return null;
    }
    /** Innermost-first factory call lookup when no concrete type shadowed the name. */
    lookupFactory(scope, name, allowTyped = false) {
        for (let i = scope.length; i >= 0; i--) {
            const key = `${scope.slice(0, i).join(".")}|${name}`;
            const hit = this.factoryMap.get(key);
            if (hit)
                return hit;
            if (!allowTyped && this.map.has(key))
                return null;
        }
        return null;
    }
}
function recordNodeReturnType(bindings, node, typeName, typeArgs = null) {
    if (node && typeName)
        bindings.nodeReturnTypes.set(node.startIndex, typeName);
    if (node && Array.isArray(typeArgs) && typeArgs.length > 0)
        bindings.nodeReturnTypeArgs.set(node.startIndex, typeArgs);
}
const FN_VALUE_TYPES = new Set(["arrow_function", "function", "function_expression", "generator_function"]);
const PHP_DEF_TYPES = new Set([
    "class_declaration",
    "interface_declaration",
    "trait_declaration",
    "enum_declaration",
    "method_declaration",
    "function_definition",
]);
const PY_DEF_TYPES = new Set(["class_definition", "function_definition"]);
const TS_DEF_TYPES = new Set([
    "class_declaration",
    "abstract_class_declaration",
    "function_declaration",
    "generator_function_declaration",
    "method_definition",
    "interface_declaration",
    "type_alias_declaration",
    "enum_declaration",
]);
/** Definition-node types that push a new scope segment, mirroring extract.js's
 * `describe()` closely enough to keep the two scope stacks in lockstep — but
 * duplicated here (not imported) to keep bindings.js free of a value import on
 * extract.js. Returns the def's scope segment (bare name, except a Go method
 * which is receiver-qualified — `Receiver.method` — exactly like extract.js's
 * `idName`, so a binding recorded inside a Go method body is stored under the
 * same scope key extract.js's walk will look it up with), or null if `node`
 * isn't a definition. */
function goDefName(node) {
    if (node.type === "method_declaration") {
        const name = node.childForFieldName("name")?.text;
        if (!name)
            return null;
        const recv = goReceiverTypeOf(node);
        return recv ? `${recv}.${name}` : name;
    }
    return (node.type === "function_declaration" || node.type === "type_spec")
        ? (node.childForFieldName("name")?.text ?? null)
        : null;
}
function phpDefName(node) {
    if (PHP_DEF_TYPES.has(node.type))
        return node.childForFieldName("name")?.text ?? null;
    if (node.type === "anonymous_function" || node.type === "arrow_function")
        return phpClosureName(node);
    return node.type === "anonymous_class" ? "{anonymous}" : null;
}
const MODULE_EXPORT_DEF_TYPES = new Set([
    ...FN_VALUE_TYPES,
    "class",
    "class_declaration",
    "function_declaration",
    "generator_function_declaration",
]);

function tsAssignmentDefName(node) {
    const left = node.childForFieldName("left");
    const right = node.childForFieldName("right");
    if (left?.type !== "member_expression" || !right)
        return null;
    if (left.text === "module.exports" && MODULE_EXPORT_DEF_TYPES.has(right.type))
        return right.childForFieldName("name")?.text ?? "default";
    if (!FN_VALUE_TYPES.has(right.type))
        return null;
    const prop = left.childForFieldName("property")?.text;
    if (!prop || prop === "exports" || !/^[A-Za-z_$][\w$]*$/.test(prop))
        return null;
    const objText = left.childForFieldName("object")?.text;
    const rawOwner = objText && objText !== "exports" && objText !== "module.exports" && objText !== "this"
        ? objText.replace(/^(?:module\.)?exports\./, "").replace(/\.prototype$/, "")
        : null;
    const owner = rawOwner && rawOwner !== "exports" && rawOwner !== "module" ? rawOwner : null;
    return owner && /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(owner) ? `${owner}.${prop}` : prop;
}

function tsSpecialDefName(node) {
    if (node.type === "variable_declarator" || node.type === "public_field_definition") {
        const value = node.childForFieldName("value");
        if (value && FN_VALUE_TYPES.has(value.type))
            return node.childForFieldName("name")?.text ?? null;
        return null;
    }
    if (node.type === "assignment_expression")
        return tsAssignmentDefName(node);
    return null;
}

const KOTLIN_DEF_TYPES = new Set([
    "class_declaration",
    "object_declaration",
    "companion_object",
    "function_declaration",
    "type_alias",
]);
function kotlinDefName(node) {
    if (node.type === "class_declaration" || node.type === "object_declaration" || node.type === "type_alias") {
        return node.namedChildren.find((c) => c.type === "type_identifier")?.text ?? null;
    }
    if (node.type === "companion_object") {
        return node.namedChildren.find((c) => c.type === "type_identifier")?.text ?? "Companion";
    }
    if (node.type === "function_declaration") {
        return node.namedChildren.find((c) => c.type === "simple_identifier")?.text ?? null;
    }
    return null;
}
function defName(node, lang) {
    if (lang === "java")
        return JAVA_DEF_TYPES.has(node.type) ? (node.childForFieldName("name")?.text ?? null) : null;
    if (lang === "kotlin")
        return KOTLIN_DEF_TYPES.has(node.type) ? kotlinDefName(node) : null;
    if (lang === "go")
        return goDefName(node);
    if (lang === "r")
        return rDefName(node);
    if (lang === "swift")
        return swiftDefName(node);
    if (lang === "php")
        return phpDefName(node);
    const defTypes = lang === "python" ? PY_DEF_TYPES : TS_DEF_TYPES;
    if (defTypes.has(node.type))
        return node.childForFieldName("name")?.text ?? null;
    if (lang === "typescript" || lang === "tsx")
        return tsSpecialDefName(node);
    return null;
}
/** The scope segment a Swift definition pushes, mirroring extract.js's
 * `describeSwift` (duplicated, not imported, per this file's
 * no-value-import-of-extract rule): types and extensions push the type's name
 * (an extension is named after the type it extends), functions their own name,
 * and an `init` the enclosing type's name — extract.js names initializers after
 * their type, so the two scope stacks stay in lockstep inside an init body.
 * Typealias and top-level properties DO mint nodes in extract.js but are
 * deliberately absent here: neither has a body a binding could be set in (a
 * property initializer's closure is the one vanishing exception, mis-keying
 * only bindings set inside itself). */
function swiftDefName(node) {
    if (node.type === "class_declaration") {
        if (node.children.some((c) => c.type === "extension")) {
            const ut = node.namedChildren.find((c) => c.type === "user_type");
            const ids = ut?.namedChildren.filter((c) => c.type === "type_identifier") ?? [];
            return ids.at(-1)?.text ?? null;
        }
        return node.namedChildren.find((c) => c.type === "type_identifier")?.text ?? null;
    }
    if (node.type === "protocol_declaration") {
        return node.namedChildren.find((c) => c.type === "type_identifier")?.text ?? null;
    }
    if (node.type === "function_declaration" || node.type === "protocol_function_declaration") {
        return node.namedChildren.find((c) => c.type === "simple_identifier")?.text ?? null;
    }
    if (node.type === "init_declaration") {
        const owner = node.parent?.parent; // class_body / protocol_body → the declaration
        return owner ? swiftDefName(owner) : null;
    }
    return null;
}
export const R_ASSIGN_OPS = new Set(["<-", "<<-", "="]);
export const R_RIGHT_ASSIGN_OPS = new Set(["->", "->>"]);
/**
 * The bare name a `binary_operator` (left-assign) or `function_definition`
 * (right-assign) node defines, for R's two plain-function assignment shapes —
 * this file's own `defName` uses it directly.
 * Null if `node` isn't one of these two shapes.
 */
function rDefName(node) {
    if (node.type === "binary_operator") {
        const op = node.childForFieldName("operator")?.text;
        if (!op || !R_ASSIGN_OPS.has(op))
            return null;
        const lhs = node.childForFieldName("lhs");
        const rhs = node.childForFieldName("rhs");
        return lhs?.type === "identifier" && rhs?.type === "function_definition" ? lhs.text : null;
    }
    if (node.type === "function_definition") {
        const body = node.childForFieldName("body");
        if (body?.type !== "binary_operator")
            return null;
        const op = body.childForFieldName("operator")?.text;
        if (!op || !R_RIGHT_ASSIGN_OPS.has(op))
            return null;
        const rhs = body.childForFieldName("rhs");
        return rhs?.type === "identifier" ? rhs.text : null;
    }
    return null;
}
/** The receiver parameter's own variable name for a Go method (`func (w *Worker) …`
 * → `w`). Null if it can't be read. */
export function goReceiverVarOf(node) {
    const recv = node.childForFieldName("receiver");
    const param = recv?.namedChildren.find((c) => c.type === "parameter_declaration");
    return param?.childForFieldName("name")?.text ?? null;
}
/** The receiver's base type name for a Go method, unwrapping a pointer receiver
 * (`func (w *Worker) …` → `Worker`). Null if it can't be read. */
export function goReceiverTypeOf(node) {
    const recv = node.childForFieldName("receiver");
    const param = recv?.namedChildren.find((c) => c.type === "parameter_declaration");
    let type = param?.childForFieldName("type");
    while (type && (type.type === "pointer_type" || type.type === "generic_type" || type.type === "parenthesized_type")) {
        if (type.type === "generic_type")
            type = type.childForFieldName("type") ?? type.namedChildren[0] ?? null;
        else
            type = type.namedChildren.at(-1) ?? null;
    }
    return type?.type === "type_identifier" ? type.text : null;
}
/** Resolves a call site's receiver text (from `calleeName`) to a bound type
 * name, given the enclosing walk state. `self`/`cls`/`this`/the Go receiver
 * var resolve directly to the enclosing class; `super` — R6's `super$` and
 * Swift's `super.` alike — resolves to the PARENT class instead
 * (`ctx.rSuperClass`, not `ctx.enclosingClass` — a super call must climb past
 * the current class's own same-named override, not find it); anything else is
 * a bindings-map lookup, normalizing `this.` to `self.` since both are stored
 * the same way. */
function resolveSingleRecvSegment(head, ctx) {
    if (!head)
        return undefined;
    if (head === "self" || head === "cls" || head === "this")
        return ctx.enclosingClass ?? undefined;
    if (head === "super")
        return ctx.rSuperClass ?? undefined;
    if (ctx.lang === "php" && !head.startsWith("$"))
        return head;
    return ((ctx.lang === "go" && head === ctx.goReceiverVar ? ctx.enclosingClass : undefined) ??
        ctx.bindings.lookup(ctx.scope, head) ??
        (ctx.lang === "swift" && /^[A-Z]/.test(head) ? head : undefined) ??
        (ctx.lang === "kotlin" && /^[A-Z]/.test(head) ? head : undefined) ??
        undefined);
}
export function resolveRecvType(receiver, ctx) {
    if (!receiver)
        return undefined;
    if (!receiver.includes("."))
        return resolveSingleRecvSegment(receiver, ctx);
    if (receiver.startsWith("self.") || receiver.startsWith("this.")) {
        const twoPart = receiver.split(".", 2).join(".");
        const direct = ctx.bindings.lookup(ctx.scope, twoPart) ??
            ctx.bindings.lookup(ctx.scope, twoPart.replace(/^this\./, "self."));
        const parts = receiver.split(".");
        if (direct && parts.length === 2)
            return direct;
    }
    const parts = receiver.split(".");
    let curType = resolveSingleRecvSegment(parts[0], ctx);
    let idx = 1;
    if ((parts[0] === "self" || parts[0] === "this") && parts.length >= 2) {
        const direct = ctx.bindings.lookup(ctx.scope, `self.${parts[1]}`) ??
            ctx.bindings.lookup(ctx.scope, `this.${parts[1]}`);
        if (direct) {
            curType = direct;
            idx = 2;
        }
    }
    if (!curType && ctx.bindings.lookup(ctx.scope, receiver))
        return ctx.bindings.lookup(ctx.scope, receiver);
    for (; idx < parts.length && curType; idx++) {
        const seg = parts[idx];
        const next = ctx.bindings.lookup([], `${curType}.${seg}`) ?? ctx.bindings.lookup(ctx.scope, `${curType}.${seg}`);
        if (!next)
            return undefined;
        curType = next;
    }
    return curType;
}

/** Looks up the 1-hop factory call binding that initialized `receiver`, if any. */
export function resolveRecvFactory(receiver, ctx) {
    if (!receiver || !ctx.bindings?.lookupFactory)
        return undefined;
    if (receiver === "self" || receiver === "cls" || receiver === "this" || receiver === "super")
        return undefined;
    const allowTyped = ctx.lang === "go";
    if (receiver.startsWith("self.") || receiver.startsWith("this.")) {
        return (ctx.bindings.lookupFactory(ctx.scope, receiver, allowTyped) ??
            ctx.bindings.lookupFactory(ctx.scope, receiver.replace(/^this\./, "self."), allowTyped) ??
            undefined);
    }
    return ctx.bindings.lookupFactory(ctx.scope, receiver, allowTyped) ?? undefined;
}
function isClassNode(node, lang) {
    if (lang === "python")
        return node.type === "class_definition";
    if (lang === "java")
        return JAVA_TYPE_DECLS.has(node.type);
    if (lang === "kotlin")
        return node.type === "class_declaration" || node.type === "object_declaration" || node.type === "companion_object";
    if (lang === "php")
        return node.type === "class_declaration" || node.type === "interface_declaration" || node.type === "trait_declaration" || node.type === "enum_declaration";
    if (lang === "typescript" || lang === "tsx") {
        return node.type === "class_declaration" || node.type === "abstract_class_declaration";
    }
    // Swift: class_declaration covers class/struct/enum/actor/extension — all can
    // hold members whose `self.field` bindings live at the type's scope.
    if (lang === "swift") {
        return node.type === "class_declaration" || node.type === "protocol_declaration";
    }
    return false;
}
/** Java declarations that push a scope segment — mirrors extract.js's JAVA_KINDS. */
const JAVA_DEF_TYPES = new Set([
    "class_declaration",
    "interface_declaration",
    "enum_declaration",
    "record_declaration",
    "annotation_type_declaration",
    "annotation_type_element_declaration",
    "method_declaration",
    "constructor_declaration",
]);
/** The subset of the above that owns `this.field` bindings. */
const JAVA_TYPE_DECLS = new Set([
    "class_declaration",
    "interface_declaration",
    "enum_declaration",
    "record_declaration",
    "annotation_type_declaration",
]);
/** Pass 1 over a parsed file: collect variable->type bindings. Pure. */
export function collectBindings(root, lang) {
    const bindings = new FileBindings();
    const aliases = new Map();
    const returnTypes = new Map();
    collectAliases(root, lang, aliases);
    collectReturnTypes(root, lang, null, aliases, returnTypes, bindings);
    visit(root, lang, [], "", null, bindings, aliases, returnTypes);
    return bindings;
}
/** Import aliases (`... as F`) can be declared anywhere relative to their use
 * textually, so this scans the whole tree once, ahead of the scope-aware walk. */
const TS_ALIAS_STOP_TYPES = new Set([
    "function_declaration",
    "generator_function_declaration",
    "method_definition",
    ...FN_VALUE_TYPES,
]);

function recordPhpOrKotlinAlias(node, lang, aliases) {
    if (lang === "php" && node.type === "namespace_use_clause") {
        const names = node.namedChildren.filter((c) => c.type === "name");
        const q = node.namedChildren.find((c) => c.type === "qualified_name");
        const orig = q ? q.text.replace(/^.*\\/, "") : names[0]?.text;
        const alias = q && names.length >= 1 ? names.at(-1)?.text : names.length >= 2 ? names[1]?.text : null;
        if (orig && alias)
            aliases.set(alias, orig);
        return;
    }
    if (lang === "kotlin" && node.type === "import_header") {
        const id = node.namedChildren.find((c) => c.type === "identifier")?.text;
        const alias = node.namedChildren.find((c) => c.type === "import_alias")?.namedChildren.find((c) => c.type === "type_identifier")?.text;
        if (id && alias)
            aliases.set(alias, id.split(".").pop());
    }
}

function recordLangAliasNode(node, lang, aliases) {
    if (lang === "python" && node.type === "aliased_import") {
        const nameNode = node.childForFieldName("name");
        const aliasNode = node.childForFieldName("alias");
        if (nameNode && aliasNode) {
            const orig = nameNode.type === "dotted_name" ? (nameNode.namedChildren.at(-1)?.text ?? nameNode.text) : nameNode.text;
            aliases.set(aliasNode.text, orig);
        }
        return;
    }
    if ((lang === "typescript" || lang === "tsx") && node.type === "import_specifier") {
        const nameNode = node.childForFieldName("name");
        const aliasNode = node.childForFieldName("alias");
        if (nameNode && aliasNode)
            aliases.set(aliasNode.text, nameNode.text);
        return;
    }
    recordPhpOrKotlinAlias(node, lang, aliases);
}

function collectAliases(node, lang, aliases) {
    if (node.namedChildCount === 0)
        return;
    if ((lang === "typescript" || lang === "tsx") && TS_ALIAS_STOP_TYPES.has(node.type))
        return;
    recordLangAliasNode(node, lang, aliases);
    for (const child of node.namedChildren)
        collectAliases(child, lang, aliases);
}
function recordReturnTypeEntry(name, retList, ownerNode, classScope, returnTypes, bindings) {
    if (!name || !retList || retList.length === 0)
        return;
    if (retList[0])
        recordNodeReturnType(bindings, ownerNode, retList[0]);
    const key = classScope ? `${classScope}.${name}` : name;
    if (!returnTypes.has(key))
        returnTypes.set(key, retList);
    if (!classScope && !returnTypes.has(name))
        returnTypes.set(name, retList);
}
function collectPyReturnTypes(node, classScope, aliases, returnTypes, bindings) {
    if (node.type === "class_definition")
        return node.childForFieldName("name")?.text ?? classScope;
    if (node.type === "function_definition") {
        const name = node.childForFieldName("name")?.text;
        const ret = pyTypeName(node.childForFieldName("return_type"), aliases);
        if (name && ret)
            recordReturnTypeEntry(name, [ret], node, classScope, returnTypes, bindings);
    }
    return classScope;
}
function collectGoReturnTypes(node, classScope, returnTypes, bindings) {
    if (node.type === "function_declaration") {
        const name = node.childForFieldName("name")?.text;
        const rets = goReturnTypeNames(node.childForFieldName("result"));
        if (name && rets.some(Boolean))
            recordReturnTypeEntry(name, rets, node, classScope, returnTypes, bindings);
    }
    else if (node.type === "method_declaration") {
        const name = node.childForFieldName("name")?.text;
        const recv = goReceiverTypeOf(node);
        const rets = goReturnTypeNames(node.childForFieldName("result"));
        if (name && recv && rets.some(Boolean)) {
            if (rets[0])
                recordNodeReturnType(bindings, node, rets[0]);
            returnTypes.set(`${recv}.${name}`, rets);
        }
    }
}
function inferTsBodyReturnType(fnNode, classScope, aliases) {
    const body = fnNode?.childForFieldName?.("body");
    if (!body)
        return null;
    let found = null;
    const scan = (n) => {
        if (found)
            return;
        if (n.type === "function_declaration" || n.type === "class_declaration" || FN_VALUE_TYPES.has(n.type))
            return;
        if (n.type === "return_statement") {
            const expr = unwrapAwaitExpr(n.namedChildren[0]);
            if (expr?.type === "this" && classScope) {
                found = { type: classScope.split(".").pop(), typeArgs: null };
                return;
            }
            const nt = tsNewTypeInfo(expr, aliases);
            if (nt) {
                found = nt;
                return;
            }
        }
        for (const c of n.namedChildren)
            scan(c);
    };
    scan(body);
    return found;
}
function collectTsReturnTypes(node, classScope, aliases, returnTypes, bindings) {
    if (node.type === "class_declaration" || node.type === "abstract_class_declaration")
        return node.childForFieldName("name")?.text ?? classScope;
    if (node.type === "function_declaration" || node.type === "generator_function_declaration" || node.type === "method_definition" ||
        node.type === "function_signature" || node.type === "method_signature") {
        const name = node.childForFieldName("name")?.text;
        const retInfo = tsAnnotationTypeInfo(node.childForFieldName("return_type"), aliases, classScope)
            ?? inferTsBodyReturnType(node, classScope, aliases);
        if (name && retInfo?.type) {
            recordReturnTypeEntry(name, [retInfo.type], node, classScope, returnTypes, bindings);
            if (retInfo.typeArgs?.length)
                recordNodeReturnType(bindings, node, retInfo.type, retInfo.typeArgs);
        }
    }
    else if (node.type === "variable_declarator" || node.type === "public_field_definition") {
        const value = node.childForFieldName("value");
        const name = value && FN_VALUE_TYPES.has(value.type) ? node.childForFieldName("name")?.text : null;
        const retInfo = name
            ? (tsAnnotationTypeInfo(value.childForFieldName("return_type"), aliases, classScope) ?? inferTsBodyReturnType(value, classScope, aliases))
            : null;
        if (name && retInfo?.type) {
            recordReturnTypeEntry(name, [retInfo.type], node, classScope, returnTypes, bindings);
            if (retInfo.typeArgs?.length)
                recordNodeReturnType(bindings, node, retInfo.type, retInfo.typeArgs);
        }
    }
    return classScope;
}
function kotlinTypeInfo(node, aliases = null) {
    if (!node)
        return null;
    if (node.type === "nullable_type") {
        const inner = node.namedChildren.find((c) => c.type === "user_type" || c.type === "nullable_type");
        return kotlinTypeInfo(inner, aliases);
    }
    if (node.type === "user_type") {
        const st = node.namedChildren.filter((c) => c.type === "simple_user_type");
        const leaf = st.at(-1) ?? node;
        const raw = leaf.namedChildren.find((c) => c.type === "type_identifier")?.text ?? null;
        if (!raw)
            return null;
        const tArgsNode = leaf.namedChildren.find((c) => c.type === "type_arguments");
        const typeArgs = [];
        if (tArgsNode) {
            for (const proj of tArgsNode.namedChildren) {
                const ut = proj.type === "type_projection"
                    ? proj.namedChildren.find((c) => c.type === "user_type" || c.type === "nullable_type")
                    : proj;
                const argName = kotlinTypeInfo(ut, aliases)?.type;
                if (argName)
                    typeArgs.push(argName);
            }
        }
        return { type: aliases?.get(raw) ?? raw, typeArgs };
    }
    return null;
}
function collectJavaReturnTypes(node, classScope, returnTypes, bindings) {
    if (JAVA_TYPE_DECLS.has(node.type))
        return node.childForFieldName("name")?.text ?? classScope;
    if (node.type === "method_declaration") {
        const name = node.childForFieldName("name")?.text;
        const retInfo = javaTypeInfo(node.childForFieldName("type"));
        if (name && retInfo?.type) {
            recordReturnTypeEntry(name, [retInfo.type], node, classScope, returnTypes, bindings);
            if (retInfo.typeArgs?.length)
                recordNodeReturnType(bindings, node, retInfo.type, retInfo.typeArgs);
        }
    }
    return classScope;
}
function collectKotlinReturnTypes(node, classScope, aliases, returnTypes, bindings) {
    if (node.type === "class_declaration" || node.type === "object_declaration")
        return kotlinDefName(node) ?? classScope;
    if (node.type === "function_declaration") {
        const name = kotlinDefName(node);
        const typeNode = node.namedChildren.find((c) => c.type === "user_type" || c.type === "nullable_type");
        const retInfo = kotlinTypeInfo(typeNode, aliases);
        if (name && retInfo?.type) {
            recordReturnTypeEntry(name, [retInfo.type], node, classScope, returnTypes, bindings);
            if (retInfo.typeArgs?.length)
                recordNodeReturnType(bindings, node, retInfo.type, retInfo.typeArgs);
        }
    }
    return classScope;
}
function collectSwiftReturnTypes(node, classScope, returnTypes, bindings) {
    if (node.type === "class_declaration" || node.type === "protocol_declaration")
        return swiftDefName(node) ?? classScope;
    if (node.type === "function_declaration" || node.type === "protocol_function_declaration") {
        const name = swiftDefName(node);
        const retNode = node.namedChildren.find((c) => c.type === "function_result")
            ?.namedChildren.find((c) => c.type === "user_type" || c.type === "optional_type");
        const retInfo = swiftTypeInfo(retNode);
        if (name && retInfo?.type) {
            recordReturnTypeEntry(name, [retInfo.type], node, classScope, returnTypes, bindings);
            if (retInfo.typeArgs?.length)
                recordNodeReturnType(bindings, node, retInfo.type, retInfo.typeArgs);
        }
    }
    return classScope;
}
function collectPhpReturnTypes(node, classScope, aliases, returnTypes, bindings) {
    if (node.type === "class_declaration" || node.type === "interface_declaration" || node.type === "trait_declaration" || node.type === "enum_declaration")
        return node.childForFieldName("name")?.text ?? classScope;
    if (node.type === "method_declaration" || node.type === "function_definition") {
        const name = node.childForFieldName("name")?.text;
        const rawRet = phpTypeName(node.childForFieldName("return_type"), classScope);
        const ret = rawRet ? (aliases.get(rawRet) ?? rawRet) : null;
        if (name && ret)
            recordReturnTypeEntry(name, [ret], node, classScope, returnTypes, bindings);
    }
    return classScope;
}
function collectReturnTypes(node, lang, classScope, aliases, returnTypes, bindings) {
    if (node.namedChildCount === 0)
        return;
    let nextClassScope = classScope;
    if (lang === "python")
        nextClassScope = collectPyReturnTypes(node, classScope, aliases, returnTypes, bindings);
    else if (lang === "go")
        collectGoReturnTypes(node, classScope, returnTypes, bindings);
    else if (lang === "typescript" || lang === "tsx")
        nextClassScope = collectTsReturnTypes(node, classScope, aliases, returnTypes, bindings);
    else if (lang === "java")
        nextClassScope = collectJavaReturnTypes(node, classScope, returnTypes, bindings);
    else if (lang === "kotlin")
        nextClassScope = collectKotlinReturnTypes(node, classScope, aliases, returnTypes, bindings);
    else if (lang === "swift")
        nextClassScope = collectSwiftReturnTypes(node, classScope, returnTypes, bindings);
    else if (lang === "php")
        nextClassScope = collectPhpReturnTypes(node, classScope, aliases, returnTypes, bindings);
    for (const child of node.namedChildren)
        collectReturnTypes(child, lang, nextClassScope, aliases, returnTypes, bindings);
}

/** `scope`/`classScope` mirror extract.js's walk: `scope` is the enclosing
 * definition-name stack; `classScope` is the nearest enclosing class's scope
 * path (distinct from `scope` once we're inside one of its methods) — that's
 * where `self.attr`/`this.attr` bindings live. */
function visit(node, lang, scope, scopePath, classScope, bindings, aliases, returnTypes) {
    if (node.namedChildCount === 0)
        return;
    if (lang === "python")
        handlePy(node, scope, scopePath, classScope, bindings, aliases, returnTypes);
    else if (lang === "go")
        handleGo(node, scopePath, classScope, bindings, returnTypes);
    else if (lang === "r")
        handleR(node, scopePath, bindings);
    else if (lang === "java")
        handleJava(node, scopePath, classScope, bindings, returnTypes);
    else if (lang === "kotlin")
        handleKotlin(node, scopePath, classScope, bindings, aliases, returnTypes);
    else if (lang === "swift")
        handleSwift(node, scopePath, classScope, bindings, returnTypes);
    else if (lang === "php")
        handlePhp(node, scopePath, classScope, bindings, aliases, returnTypes);
    else
        handleTs(node, scope, scopePath, classScope, bindings, aliases, returnTypes);
    const name = defName(node, lang);
    let childScope = scope;
    let childScopePath = scopePath;
    let childClassScope = classScope;
    if (name !== null) {
        childScope = [...scope, name];
        childScopePath = scopePath ? `${scopePath}.${name}` : name;
        if (isClassNode(node, lang))
            childClassScope = childScopePath;
    }
    for (const child of node.namedChildren)
        visit(child, lang, childScope, childScopePath, childClassScope, bindings, aliases, returnTypes);
}
/** Resolves a bare type name through `aliases` — every annotation path must
 * consult it, so an aliased import (`import Foo as Bar`) still binds to the
 * original name callers actually search for. See the "aliases already
 * resolved" contract above. */
function resolveAlias(name, aliases) {
    return aliases.get(name) ?? name;
}
function unwrapAwaitExpr(node) {
    let cur = node;
    while (cur && (cur.type === "await_expression" || cur.type === "parenthesized_expression" || cur.type === "as_expression" || cur.type === "satisfies_expression" || cur.type === "type_assertion" || cur.type === "non_null_expression")) {
        cur = cur.childForFieldName("expression") ?? cur.namedChildren[0] ?? null;
    }
    return cur;
}

const CALL_TARGET_SPECS = {
    python: { callType: "call", fnField: "function", memberType: "attribute", objField: "object", memberField: "attribute" },
    go: { callType: "call_expression", fnField: "function", memberType: "selector_expression", objField: "operand", memberField: "field" },
    typescript: { callType: "call_expression", fnField: "function", memberType: "member_expression", objField: "object", memberField: "property" },
    tsx: { callType: "call_expression", fnField: "function", memberType: "member_expression", objField: "object", memberField: "property" },
    java: { callType: "method_invocation", fnField: "name", memberType: "field_access", objField: "object", memberField: "field" },
    php: { callType: "member_call_expression", fnField: "name", memberType: "member_access_expression", objField: "object", memberField: "name" },
};

function unwindMemberChain(obj, spec, depth = 0) {
    if (!obj || depth > 4)
        return null;
    if (obj.type === "identifier" || obj.type === "this" || obj.type === "self" || obj.type === "variable_name" || obj.type === "simple_identifier") {
        return obj.text === "$this" ? "this" : obj.text;
    }
    if (obj.type === spec.memberType) {
        const inner = unwindMemberChain(obj.childForFieldName(spec.objField), spec, depth + 1);
        const prop = obj.childForFieldName(spec.memberField)?.text;
        return inner && prop ? `${inner}.${prop}` : (prop ?? inner);
    }
    return null;
}

function extractNavCallTarget(cur) {
    if (cur.type !== "call_expression")
        return null;
    const target = cur.namedChildren[0];
    if (target?.type === "simple_identifier")
        return { callee: target.text };
    if (target?.type === "navigation_expression") {
        const member = target.namedChildren.find((c) => c.type === "navigation_suffix")
            ?.namedChildren.find((c) => c.type === "simple_identifier")?.text;
        const recv = target.namedChildren[0]?.text;
        return member && recv ? { callee: member, viaMember: true, receiver: recv } : null;
    }
    return null;
}

function extractPhpCallTarget(cur) {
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

function extractCallTarget(expr, lang) {
    const cur = unwrapAwaitExpr(expr);
    if (!cur)
        return null;
    if (lang === "kotlin" || lang === "swift")
        return extractNavCallTarget(cur);
    if (lang === "java" && cur.type === "method_invocation") {
        const nameNode = cur.childForFieldName("name");
        const obj = cur.childForFieldName("object");
        if (!nameNode)
            return null;
        if (!obj)
            return { callee: nameNode.text };
        const recv = unwindMemberChain(obj, CALL_TARGET_SPECS.java) ?? obj.text;
        return { callee: nameNode.text, viaMember: true, receiver: recv };
    }
    if (lang === "php")
        return extractPhpCallTarget(cur);
    const spec = CALL_TARGET_SPECS[lang];
    if (!spec || cur.type !== spec.callType)
        return null;
    const fn = cur.childForFieldName(spec.fnField);
    if (fn?.type === "identifier")
        return { callee: fn.text };
    if (fn?.type !== spec.memberType)
        return null;
    const obj = fn.childForFieldName(spec.objField);
    const member = fn.childForFieldName(spec.memberField);
    if (!obj || !member)
        return null;
    const recv = unwindMemberChain(obj, spec) ?? obj.text;
    return recv ? { callee: member.text, viaMember: true, receiver: recv } : null;
}

function lookupIntraReturnTypes(callTarget, classScope, returnTypes) {
    if (!callTarget || !returnTypes)
        return null;
    if (callTarget.viaMember && callTarget.receiver) {
        if ((callTarget.receiver === "self" || callTarget.receiver === "cls" || callTarget.receiver === "this") && classScope) {
            const clsLeaf = classScope.split(".").pop();
            const hit = returnTypes.get(`${clsLeaf}.${callTarget.callee}`);
            if (hit)
                return hit;
        }
        return returnTypes.get(`${callTarget.receiver}.${callTarget.callee}`) ?? null;
    }
    return !callTarget.viaMember ? (returnTypes.get(callTarget.callee) ?? null) : null;
}

function collectPyUnionParts(n, parts) {
    if (!n)
        return;
    if (n.type === "type") {
        collectPyUnionParts(n.namedChildren[0] ?? null, parts);
        return;
    }
    if (n.type === "binary_operator" || n.type === "union_type") {
        for (const c of n.namedChildren)
            collectPyUnionParts(c, parts);
        return;
    }
    if (n.type !== "none" && n.text !== "None")
        parts.push(n);
}

function pyGenericTypeInfo(node, aliases) {
    const base = node.namedChildren[0];
    const baseLeaf = base?.type === "attribute" ? base.childForFieldName("attribute")?.text : base?.text;
    const tp = node.namedChildren.find((c) => c.type === "type_parameter");
    if (!tp)
        return baseLeaf ? { type: resolveAlias(baseLeaf, aliases), typeArgs: null } : null;
    if (baseLeaf === "Optional" || baseLeaf === "Union") {
        const nonNone = tp.namedChildren.filter((c) => c.type !== "none" && c.text.trim() !== "None");
        return nonNone.length === 1 ? pyTypeInfo(nonNone[0], aliases) : null;
    }
    const typeArgs = tp.namedChildren.map((c) => pyTypeName(c, aliases)).filter(Boolean);
    return baseLeaf ? { type: resolveAlias(baseLeaf, aliases), typeArgs } : null;
}

function pyTypeInfo(node, aliases) {
    if (!node || node.type === "none" || node.text === "None")
        return null;
    if (node.type === "type")
        return pyTypeInfo(node.namedChildren[0] ?? null, aliases);
    if (node.type === "string") {
        const sc = node.namedChildren.find((c) => c.type === "string_content")?.text?.trim()
            ?? node.text.replace(/^["']|["']$/g, "").trim();
        if (!sc || sc === "None")
            return null;
        const gen = /^([A-Za-z_]\w*)\[([^\]]+)\]$/.exec(sc);
        if (gen) {
            return {
                type: resolveAlias(gen[1], aliases),
                typeArgs: gen[2].split(",").map((s) => resolveAlias(s.trim(), aliases)).filter(Boolean),
            };
        }
        return /^[A-Za-z_]\w*$/.test(sc) ? { type: resolveAlias(sc, aliases), typeArgs: null } : null;
    }
    if (node.type === "identifier")
        return { type: resolveAlias(node.text, aliases), typeArgs: null };
    if (node.type === "attribute") {
        const attr = node.childForFieldName("attribute") ?? node.namedChildren.at(-1);
        return attr?.type === "identifier" ? { type: resolveAlias(attr.text, aliases), typeArgs: null } : null;
    }
    if (node.type === "binary_operator" || node.type === "union_type") {
        const parts = [];
        collectPyUnionParts(node, parts);
        return parts.length === 1 ? pyTypeInfo(parts[0], aliases) : null;
    }
    if (node.type === "generic_type")
        return pyGenericTypeInfo(node, aliases);
    return null;
}
function pyTypeName(node, aliases) {
    return pyTypeInfo(node, aliases)?.type ?? null;
}
function callTypeInfo(node, aliases) {
    const rhs = unwrapAwaitExpr(node);
    if (rhs?.type !== "call")
        return null;
    const fn = rhs.childForFieldName("function");
    let name = null;
    let typeArgs = null;
    if (fn?.type === "identifier") {
        name = fn.text;
    }
    else if (fn?.type === "attribute") {
        const attr = fn.childForFieldName("attribute") ?? fn.namedChildren.at(-1);
        if (attr?.type === "identifier")
            name = attr.text;
    }
    else if (fn?.type === "subscript") {
        const val = fn.childForFieldName("value") ?? fn.namedChildren[0];
        if (val?.type === "identifier")
            name = val.text;
        else if (val?.type === "attribute")
            name = (val.childForFieldName("attribute") ?? val.namedChildren.at(-1))?.text ?? null;
        typeArgs = fn.namedChildren.slice(1).map((c) => pyTypeName(c, aliases)).filter(Boolean);
    }
    if (!name || !/^[A-Z]/.test(name))
        return null;
    return { type: aliases.get(name) ?? name, typeArgs };
}
/** Swift variable->type bindings from the confident, syntax-local clues:
 * a typed parameter (`func feed(animal: Animal)`, `init(keeper k: Keeper)` —
 * the LAST simple_identifier before the `:` is the local name, the first may be
 * an external argument label), a typed property (`var d: Doctor`), and an
 * initializer-call assignment (`let vet = Vet()` — an initializer call is an
 * ordinary call whose callee is the type's own UpperCamelCase name; Swift's
 * naming convention makes the case split reliable, the same way Go's `NewX`
 * convention is trusted in handleGo). A property directly inside a type body is
 * a field: bound at the type's scope, both bare (`repo.save()`) and
 * `self.`-prefixed (`self.repo.save()`), like Java's fields. */
function handleSwiftOptionalBinding(node, scopePath, classScope, bindings, returnTypes) {
    const name = node.namedChildren.find((c) => c.type === "pattern")?.namedChildren.find((c) => c.type === "simple_identifier")?.text;
    const val = node.namedChildren.find((c) => c.type === "call_expression" || c.type === "simple_identifier");
    if (!name || !val)
        return;
    const ct = val.type === "call_expression" ? extractCallTarget(val, "swift") : null;
    const t = swiftCtorTypeName(val) ?? lookupIntraReturnTypes(ct, classScope, returnTypes)?.[0] ?? null;
    if (t)
        bindings.set(scopePath, name, t);
    else if (ct)
        bindings.setFactory(scopePath, name, ct);
}

function handleSwiftProperty(node, scopePath, classScope, bindings, returnTypes) {
    const name = node.namedChildren
        .find((c) => c.type === "pattern")
        ?.namedChildren.find((c) => c.type === "simple_identifier")?.text;
    if (!name)
        return;
    const annotated = node.namedChildren
        .find((c) => c.type === "type_annotation")
        ?.namedChildren.find((c) => c.type === "user_type" || c.type === "optional_type");
    const initCall = node.namedChildren.find((c) => c.type === "call_expression");
    const callTarget = initCall ? extractCallTarget(initCall, "swift") : null;
    const annInfo = swiftTypeInfo(annotated);
    const type = annInfo?.type ??
        swiftCtorTypeName(initCall) ??
        lookupIntraReturnTypes(callTarget, classScope, returnTypes)?.[0] ?? null;
    const isField = node.parent?.type === "class_body" || node.parent?.type === "protocol_body";
    const target = isField ? (classScope ?? scopePath) : scopePath;
    if (!type) {
        if (callTarget)
            bindings.setFactory(target, isField ? `self.${name}` : name, callTarget);
        return;
    }
    bindings.set(target, name, type, annInfo?.typeArgs);
    if (isField) {
        bindings.set(target, `self.${name}`, type, annInfo?.typeArgs);
        if (classScope)
            bindings.set(target, `${classScope}.${name}`, type, annInfo?.typeArgs);
    }
}

function handleSwift(node, scopePath, classScope, bindings, returnTypes) {
    if (node.type === "parameter") {
        const name = node.namedChildren.filter((c) => c.type === "simple_identifier").at(-1)?.text;
        const info = swiftTypeInfo(node.namedChildren.find((c) => c.type === "user_type" || c.type === "optional_type"));
        if (name && info?.type)
            bindings.set(scopePath, name, info.type, info.typeArgs);
        return;
    }
    if (node.type === "optional_binding_condition" || node.type === "implicitly_unwrapped_optional") {
        handleSwiftOptionalBinding(node, scopePath, classScope, bindings, returnTypes);
        return;
    }
    if (node.type === "property_declaration")
        handleSwiftProperty(node, scopePath, classScope, bindings, returnTypes);
}
function swiftTypeInfo(node) {
    if (!node)
        return null;
    if (node.type === "optional_type")
        return swiftTypeInfo(node.namedChildren.find((c) => c.type === "user_type"));
    if (node.type !== "user_type")
        return null;
    const ids = node.namedChildren.filter((c) => c.type === "type_identifier");
    const type = ids.at(-1)?.text ?? null;
    if (!type)
        return null;
    const taNode = node.namedChildren.find((c) => c.type === "type_arguments");
    const typeArgs = [];
    if (taNode) {
        for (const c of taNode.namedChildren) {
            const arg = swiftTypeInfo(c)?.type;
            if (arg)
                typeArgs.push(arg);
        }
    }
    return { type, typeArgs };
}
function swiftCtorTypeName(call) {
    if (call?.type !== "call_expression")
        return null;
    const fn = call.namedChildren[0];
    if (fn?.type !== "simple_identifier")
        return null;
    return /^[A-Z]/.test(fn.text) ? fn.text : null;
}
function handleKotlin(node, scopePath, classScope, bindings, aliases, returnTypes) {
    if (node.type === "parameter" || node.type === "class_parameter") {
        const name = node.namedChildren.find((c) => c.type === "simple_identifier")?.text;
        const info = kotlinTypeInfo(node.namedChildren.find((c) => c.type === "user_type" || c.type === "nullable_type"), aliases);
        if (!name || !info?.type)
            return;
        bindings.set(scopePath, name, info.type, info.typeArgs);
        if (node.type === "class_parameter" && classScope) {
            bindings.set(classScope, name, info.type, info.typeArgs);
            bindings.set(classScope, `this.${name}`, info.type, info.typeArgs);
            bindings.set(classScope, `self.${name}`, info.type, info.typeArgs);
            bindings.set(classScope, `${classScope}.${name}`, info.type, info.typeArgs);
        }
        return;
    }
    if (node.type !== "property_declaration")
        return;
    const vd = node.namedChildren.find((c) => c.type === "variable_declaration");
    const name = vd?.namedChildren.find((c) => c.type === "simple_identifier")?.text;
    if (!name)
        return;
    const annInfo = kotlinTypeInfo(vd?.namedChildren.find((c) => c.type === "user_type" || c.type === "nullable_type"), aliases);
    const initCall = node.namedChildren.find((c) => c.type === "call_expression");
    const callTarget = initCall ? extractCallTarget(initCall, "kotlin") : null;
    const ctorName = initCall?.namedChildren[0]?.type === "simple_identifier" && /^[A-Z]/.test(initCall.namedChildren[0].text)
        ? (aliases.get(initCall.namedChildren[0].text) ?? initCall.namedChildren[0].text)
        : null;
    const type = annInfo?.type ?? ctorName ?? lookupIntraReturnTypes(callTarget, classScope, returnTypes)?.[0] ?? null;
    const isField = node.parent?.type === "class_body";
    const target = isField ? (classScope ?? scopePath) : scopePath;
    if (type) {
        bindings.set(target, name, type, annInfo?.typeArgs);
        if (isField) {
            bindings.set(target, `this.${name}`, type, annInfo?.typeArgs);
            bindings.set(target, `self.${name}`, type, annInfo?.typeArgs);
            if (classScope)
                bindings.set(target, `${classScope}.${name}`, type, annInfo?.typeArgs);
        }
    }
    else if (callTarget) {
        bindings.setFactory(target, isField ? `self.${name}` : name, callTarget);
    }
}
function handleR(node, scopePath, bindings) {
    if (node.type !== "binary_operator")
        return;
    const op = node.childForFieldName("operator")?.text;
    if (!op || !R_ASSIGN_OPS.has(op))
        return;
    const lhs = node.childForFieldName("lhs");
    const rhs = node.childForFieldName("rhs");
    if (lhs?.type !== "identifier" || rhs?.type !== "call")
        return;
    const fn = rhs.childForFieldName("function");
    if (fn?.type === "extract_operator" && fn.childForFieldName("rhs")?.text === "new") {
        const cls = fn.childForFieldName("lhs")?.text;
        if (cls)
            bindings.set(scopePath, lhs.text, cls);
    }
}
function bindPhpPropertyField(classScope, prop, type, bindings) {
    bindings.set(classScope, `this.${prop}`, type);
    bindings.set(classScope, `self.${prop}`, type);
    bindings.set(classScope, `${classScope}.${prop}`, type);
}

function handlePhpParameter(node, scopePath, classScope, bindings, aliases) {
    const rawType = phpTypeName(node.childForFieldName("type"));
    const type = rawType ? (aliases.get(rawType) ?? rawType) : null;
    const name = node.childForFieldName("name");
    if (!type || name?.type !== "variable_name")
        return;
    bindings.set(scopePath, name.text, type);
    if (node.type === "property_promotion_parameter" && classScope)
        bindPhpPropertyField(classScope, name.text.replace(/^\$/, ""), type, bindings);
}

function handlePhpPropertyDecl(node, classScope, bindings, aliases) {
    const rawType = phpTypeName(node.childForFieldName("type"));
    const type = rawType ? (aliases.get(rawType) ?? rawType) : null;
    if (!type)
        return;
    for (const el of node.namedChildren) {
        if (el.type !== "property_element")
            continue;
        const v = el.namedChildren.find((c) => c.type === "variable_name")?.text?.replace(/^\$/, "");
        if (v)
            bindPhpPropertyField(classScope, v, type, bindings);
    }
}

function handlePhpAssignment(node, scopePath, classScope, bindings, aliases, returnTypes) {
    const left = node.childForFieldName("left");
    const right = node.childForFieldName("right");
    let type = right?.type === "object_creation_expression" ? phpNewType(right) : null;
    if (type)
        type = aliases.get(type) ?? type;
    const callTarget = !type ? extractCallTarget(right, "php") : null;
    if (!type && callTarget)
        type = lookupIntraReturnTypes(callTarget, classScope, returnTypes)?.[0] ?? null;
    if (left?.type === "variable_name") {
        if (type)
            bindings.set(scopePath, left.text, type);
        else if (callTarget)
            bindings.setFactory(scopePath, left.text, callTarget);
        return;
    }
    if (left?.type === "member_access_expression" && left.childForFieldName("object")?.text === "$this" && classScope) {
        const prop = left.childForFieldName("name")?.text;
        const rhsVarType = !type && right?.type === "variable_name" ? bindings.lookup(scopePath ? scopePath.split(".") : [], right.text) : null;
        const resolved = type ?? rhsVarType;
        if (prop && resolved)
            bindPhpPropertyField(classScope, prop, resolved, bindings);
        else if (prop && callTarget)
            bindings.setFactory(classScope, `this.${prop}`, callTarget);
    }
}

/** PHP variable->type bindings from typed parameters, ctor property promotion,
 * typed class properties, `new Foo()`, and `$this->prop` assignments. */
function handlePhp(node, scopePath, classScope, bindings, aliases, returnTypes) {
    if (node.type === "simple_parameter" || node.type === "property_promotion_parameter") {
        handlePhpParameter(node, scopePath, classScope, bindings, aliases);
        return;
    }
    if (node.type === "property_declaration" && classScope) {
        handlePhpPropertyDecl(node, classScope, bindings, aliases);
        return;
    }
    if (node.type === "assignment_expression")
        handlePhpAssignment(node, scopePath, classScope, bindings, aliases, returnTypes);
}
/** Closure name, shared with extract.js so the two scope stacks agree on the
 * segment a closure pushes. The right-hand-side check compares node `.id` rather
 * than `===` on wrappers: wrapper identity is not stable across traversals, so
 * `===` can spuriously fall through to `{closure}` and desync this scope segment. */
export function phpClosureName(node) {
    const parent = node.parent;
    if (parent?.type === "assignment_expression" && parent.childForFieldName("right")?.id === node.id) {
        const left = parent.childForFieldName("left");
        if (left?.type === "variable_name")
            return left.text.replace(/^\$/, "");
    }
    return "{closure}";
}
/** A PHP type hint's class name: unwrap `?T` (optional_type) and `named_type`,
 * de-qualify a namespaced name to its trailing segment. Null for primitives,
 * unions, and intersections (no single confident class to bind). */
function phpTypeName(node, classScope = null) {
    if (!node)
        return null;
    if (node.type === "named_type" || node.type === "optional_type") {
        return phpTypeName(node.namedChildren[0] ?? null, classScope);
    }
    if (node.type === "name") {
        if (node.text === "self" || node.text === "static")
            return classScope ? classScope.split(".").pop() : "self";
        return node.text;
    }
    if (node.type === "relative_scope" && (node.text === "self" || node.text === "static"))
        return classScope ? classScope.split(".").pop() : "self";
    if (node.type === "qualified_name")
        return node.text.replace(/^.*\\/, "");
    return null;
}
/** The class name of a `new Foo()` / `new App\Foo()`, de-qualified. */
function phpNewType(node) {
    const cls = node.namedChildren.find((c) => c.type === "name" || c.type === "qualified_name");
    return cls ? cls.text.replace(/^.*\\/, "") : null;
}
const TS_WRAPPER_GENERICS = new Set(["Promise", "Readonly", "Partial", "Required", "Awaited"]);
const TS_NULLABLE_PRIMITIVES = new Set(["null", "undefined", "void", "never"]);

function resolvePyAssignmentRhs(node, right, classScope, aliases, returnTypes) {
    const typeField = node.childForFieldName("type");
    if (typeField) {
        const explicit = pyTypeInfo(typeField, aliases);
        if (explicit?.type)
            return { typeName: explicit.type, typeArgs: explicit.typeArgs, callTarget: null };
    }
    const callTarget = extractCallTarget(right, "python");
    const retHit = lookupIntraReturnTypes(callTarget, classScope, returnTypes)?.[0] ?? null;
    if (retHit)
        return { typeName: retHit, typeArgs: null, callTarget: null };
    const ctor = callTypeInfo(right, aliases);
    return ctor ? { typeName: ctor.type, typeArgs: ctor.typeArgs, callTarget: null } : { typeName: null, typeArgs: null, callTarget };
}
function handlePyAttrAssignment(node, left, right, scope, scopePath, classScope, bindings, aliases, returnTypes) {
    const obj = left.childForFieldName("object");
    const attr = left.childForFieldName("attribute");
    if (obj?.type !== "identifier" || (obj.text !== "self" && obj.text !== "cls") || !attr)
        return;
    const attrKey = `self.${attr.text}`;
    const targetScope = classScope ?? scopePath;
    const { typeName, typeArgs, callTarget } = resolvePyAssignmentRhs(node, right, classScope, aliases, returnTypes);
    const assignedVarType = !typeName && !callTarget && right?.type === "identifier"
        ? bindings.lookup(scope, right.text)
        : null;
    if (typeName || assignedVarType)
        bindings.set(targetScope, attrKey, typeName ?? assignedVarType, typeArgs);
    else if (callTarget)
        bindings.setFactory(targetScope, attrKey, callTarget);
}
function handlePy(node, scope, scopePath, classScope, bindings, aliases, returnTypes) {
    if (node.type === "typed_parameter" || node.type === "typed_default_parameter") {
        const nameNode = node.childForFieldName("name") ?? node.namedChildren.find((c) => c.type === "identifier");
        const info = pyTypeInfo(node.childForFieldName("type"), aliases);
        if (nameNode && info?.type)
            bindings.set(scopePath, nameNode.text, info.type, info.typeArgs);
        return;
    }
    if (node.type !== "assignment")
        return;
    const left = node.childForFieldName("left");
    const right = node.childForFieldName("right");
    if (!left)
        return;
    if (left.type === "identifier") {
        const { typeName, typeArgs, callTarget } = resolvePyAssignmentRhs(node, right, classScope, aliases, returnTypes);
        if (typeName)
            bindings.set(scopePath, left.text, typeName, typeArgs);
        else if (callTarget)
            bindings.setFactory(scopePath, left.text, callTarget);
        return;
    }
    if (left.type === "attribute")
        handlePyAttrAssignment(node, left, right, scope, scopePath, classScope, bindings, aliases, returnTypes);
}
function collectTsUnionNonNullParts(n, nonNull) {
    if (!n)
        return;
    if (n.type === "union_type" || n.type === "parenthesized_type") {
        for (const c of n.namedChildren)
            collectTsUnionNonNullParts(c, nonNull);
        return;
    }
    const txt = n.text.trim();
    if (n.type === "literal_type" && (txt === "null" || txt === "undefined"))
        return;
    if ((n.type === "predefined_type" || n.type === "null" || n.type === "undefined") && TS_NULLABLE_PRIMITIVES.has(txt))
        return;
    nonNull.push(n);
}
function tsGenericTypeInfo(t, aliases, classScope = null) {
    const base = t.childForFieldName("name");
    const baseName = base?.type === "nested_type_identifier"
        ? base.namedChildren.findLast((c) => c.type === "type_identifier")?.text
        : base?.text;
    if (!baseName)
        return null;
    const typeArgNodes = t.childForFieldName("type_arguments")?.namedChildren ?? [];
    if (TS_WRAPPER_GENERICS.has(baseName)) {
        return typeArgNodes[0] ? tsTypeNodeInfo(typeArgNodes[0], aliases, classScope) : null;
    }
    const typeArgs = typeArgNodes.map((a) => tsTypeNodeInfo(a, aliases, classScope)?.type).filter(Boolean);
    return { type: resolveAlias(baseName, aliases), typeArgs };
}
function tsTypeNodeInfo(t, aliases, classScope = null) {
    if (!t)
        return null;
    if (t.type === "type_annotation" || t.type === "parenthesized_type")
        return tsTypeNodeInfo(t.namedChildren[0] ?? null, aliases, classScope);
    if (t.type === "this_type")
        return { type: classScope ? classScope.split(".").pop() : "this", typeArgs: null };
    if (t.type === "type_identifier")
        return { type: resolveAlias(t.text, aliases), typeArgs: null };
    if (t.type === "nested_type_identifier") {
        const tail = t.namedChildren.findLast((c) => c.type === "type_identifier");
        return tail ? { type: resolveAlias(tail.text, aliases), typeArgs: null } : null;
    }
    if (t.type === "union_type") {
        const nonNull = [];
        collectTsUnionNonNullParts(t, nonNull);
        return nonNull.length === 1 ? tsTypeNodeInfo(nonNull[0], aliases, classScope) : null;
    }
    if (t.type === "generic_type")
        return tsGenericTypeInfo(t, aliases, classScope);
    return null;
}
function tsAnnotationTypeInfo(typeAnn, aliases, classScope = null) {
    if (!typeAnn || typeAnn.type !== "type_annotation")
        return null;
    return tsTypeNodeInfo(typeAnn.namedChildren[0] ?? null, aliases, classScope);
}
function tsNewTypeInfo(value, aliases) {
    const rhs = unwrapAwaitExpr(value);
    if (rhs?.type !== "new_expression")
        return null;
    const ctor = rhs.childForFieldName("constructor");
    let typeName = null;
    let taNode = rhs.childForFieldName("type_arguments");
    if (ctor?.type === "identifier") {
        typeName = aliases.get(ctor.text) ?? ctor.text;
    }
    else if (ctor?.type === "generic_type") {
        const info = tsGenericTypeInfo(ctor, aliases);
        return info;
    }
    if (!typeName)
        return null;
    const typeArgs = taNode ? taNode.namedChildren.map((a) => tsTypeNodeInfo(a, aliases)?.type).filter(Boolean) : null;
    return { type: typeName, typeArgs };
}
function bindTsValueOrField(targetScope, key, value, typeNode, classScope, bindings, aliases, returnTypes, annFirst) {
    const callTarget = extractCallTarget(value, "typescript");
    const retType = lookupIntraReturnTypes(callTarget, classScope, returnTypes)?.[0] ?? null;
    const newInfo = tsNewTypeInfo(value, aliases);
    const annInfo = tsAnnotationTypeInfo(typeNode, aliases, classScope);
    const typeName = (annFirst ? (annInfo?.type ?? newInfo?.type) : (newInfo?.type ?? annInfo?.type)) ?? retType;
    const typeArgs = (annFirst ? (annInfo?.typeArgs ?? newInfo?.typeArgs) : (newInfo?.typeArgs ?? annInfo?.typeArgs)) ?? null;
    if (typeName)
        bindings.set(targetScope, key, typeName, typeArgs);
    else if (callTarget)
        bindings.setFactory(targetScope, key, callTarget);
}
function handleTsParameter(node, scopePath, classScope, bindings, aliases) {
    let pattern = node.childForFieldName("pattern");
    let defaultVal = node.childForFieldName("value");
    if (pattern?.type === "assignment_pattern") {
        defaultVal = defaultVal ?? pattern.childForFieldName("right");
        pattern = pattern.childForFieldName("left");
    }
    if (pattern?.type !== "identifier")
        return;
    const annInfo = tsAnnotationTypeInfo(node.childForFieldName("type"), aliases, classScope);
    const defInfo = tsNewTypeInfo(defaultVal, aliases);
    const typeName = annInfo?.type ?? defInfo?.type;
    const typeArgs = annInfo?.typeArgs ?? defInfo?.typeArgs ?? null;
    if (!typeName)
        return;
    bindings.set(scopePath, pattern.text, typeName, typeArgs);
    const isParamProperty = node.children.some((c) => c.type === "accessibility_modifier" || c.type === "readonly" || c.type === "override_modifier");
    if (isParamProperty)
        bindings.set(classScope ?? scopePath, `this.${pattern.text}`, typeName, typeArgs);
}
function handleTsObjectPatternBinding(name, value, scope, scopePath, bindings) {
    const rhsType = value.type === "identifier"
        ? bindings.lookup(scope, value.text)
        : (value.type === "member_expression" && value.childForFieldName("object")?.text === "this"
            ? bindings.lookup(scope, `this.${value.childForFieldName("property")?.text}`)
            : null);
    if (!rhsType)
        return;
    for (const prop of name.namedChildren) {
        const key = prop.type === "shorthand_property_identifier_pattern"
            ? prop.text
            : prop.type === "pair_pattern" ? prop.childForFieldName("key")?.text : null;
        const local = prop.type === "pair_pattern" ? prop.childForFieldName("value")?.text : key;
        const fType = key ? bindings.lookup([], `${rhsType}.${key}`) : null;
        if (local && fType)
            bindings.set(scopePath, local, fType);
    }
}

function handleTsFieldBinding(node, scopePath, classScope, bindings, aliases, returnTypes) {
    const value = node.childForFieldName("value");
    if (value && FN_VALUE_TYPES.has(value.type))
        return;
    const name = node.childForFieldName("name");
    if (!name)
        return;
    const target = classScope ?? scopePath;
    bindTsValueOrField(target, `this.${name.text}`, value, node.childForFieldName("type"), classScope, bindings, aliases, returnTypes, true);
    if (classScope)
        bindTsValueOrField(target, `${classScope}.${name.text}`, value, node.childForFieldName("type"), classScope, bindings, aliases, returnTypes, true);
}

function handleTsThisAssignment(node, scope, classScope, bindings, aliases, returnTypes) {
    const left = node.childForFieldName("left");
    const right = node.childForFieldName("right");
    if (left?.type !== "member_expression" || left.childForFieldName("object")?.text !== "this" || !right)
        return;
    const prop = left.childForFieldName("property")?.text;
    if (!prop)
        return;
    const rhsVarType = right.type === "identifier" ? bindings.lookup(scope, right.text) : null;
    if (rhsVarType) {
        bindings.set(classScope, `this.${prop}`, rhsVarType);
        bindings.set(classScope, `${classScope}.${prop}`, rhsVarType);
        return;
    }
    bindTsValueOrField(classScope, `this.${prop}`, right, null, classScope, bindings, aliases, returnTypes, false);
    bindTsValueOrField(classScope, `${classScope}.${prop}`, right, null, classScope, bindings, aliases, returnTypes, false);
}

function handleTs(node, scope, scopePath, classScope, bindings, aliases, returnTypes) {
    if (node.type === "variable_declarator") {
        const value = node.childForFieldName("value");
        const name = value && FN_VALUE_TYPES.has(value.type) ? null : node.childForFieldName("name");
        if (name?.type === "identifier")
            bindTsValueOrField(scopePath, name.text, value, node.childForFieldName("type"), classScope, bindings, aliases, returnTypes, false);
        else if (name?.type === "object_pattern" && value)
            handleTsObjectPatternBinding(name, value, scope, scopePath, bindings);
        return;
    }
    if (node.type === "public_field_definition") {
        handleTsFieldBinding(node, scopePath, classScope, bindings, aliases, returnTypes);
        return;
    }
    if (node.type === "assignment_expression" && classScope) {
        handleTsThisAssignment(node, scope, classScope, bindings, aliases, returnTypes);
        return;
    }
    if (node.type === "required_parameter" || node.type === "optional_parameter")
        handleTsParameter(node, scopePath, classScope, bindings, aliases);
}
/**
 * Java bindings: locals, parameters, and fields.
 *
 * Fields are recorded twice: bare (`repo.save()`) and `self.`-prefixed
 * (`this.repo.save()`), since resolveRecvType normalizes `this.` to `self.`.
 */
function handleJavaSpreadOrCatchParam(node, scopePath, bindings) {
    const name = node.type === "spread_parameter"
        ? node.namedChildren.find((c) => c.type === "variable_declarator")?.childForFieldName("name")
        : node.childForFieldName("name");
    const typeNode = node.type === "spread_parameter"
        ? node.namedChildren.find((c) => c.type !== "variable_declarator")
        : node.namedChildren.find((c) => c.type === "catch_type")?.namedChildren.find((c) => c.type === "type_identifier" || c.type === "scoped_type_identifier" || c.type === "identifier");
    const type = javaTypeName(typeNode);
    if (type && name?.type === "identifier")
        bindings.set(scopePath, name.text, type);
}
function handleJavaDeclBindings(node, scopePath, classScope, bindings, returnTypes) {
    const isField = node.type === "field_declaration";
    const target = isField ? (classScope ?? scopePath) : scopePath;
    for (const d of node.namedChildren) {
        if (d.type !== "variable_declarator")
            continue;
        const name = d.childForFieldName("name");
        if (name?.type !== "identifier")
            continue;
        const val = d.childForFieldName("value");
        const ct = val ? extractCallTarget(val, "java") : null;
        const annInfo = javaTypeInfo(node.childForFieldName("type"));
        const newInfo = javaNewTypeInfo(val);
        const type = annInfo?.type ??
            newInfo?.type ??
            lookupIntraReturnTypes(ct, classScope, returnTypes)?.[0] ?? null;
        const typeArgs = (annInfo?.typeArgs?.length ? annInfo.typeArgs : newInfo?.typeArgs) ?? null;
        if (!type) {
            if (ct)
                bindings.setFactory(target, name.text, ct);
            continue;
        }
        bindings.set(target, name.text, type, typeArgs);
        if (isField) {
            bindings.set(target, `self.${name.text}`, type, typeArgs);
            if (classScope)
                bindings.set(target, `${classScope}.${name.text}`, type, typeArgs);
        }
    }
}
function handleJava(node, scopePath, classScope, bindings, returnTypes) {
    if (node.type === "formal_parameter" || node.type === "enhanced_for_statement") {
        const info = javaTypeInfo(node.childForFieldName("type"));
        const name = node.childForFieldName("name");
        if (info?.type && name?.type === "identifier")
            bindings.set(scopePath, name.text, info.type, info.typeArgs);
        return;
    }
    if (node.type === "resource") {
        const name = node.childForFieldName("name");
        const val = node.childForFieldName("value");
        const ct = val ? extractCallTarget(val, "java") : null;
        const annInfo = javaTypeInfo(node.childForFieldName("type"));
        const newInfo = javaNewTypeInfo(val);
        const type = annInfo?.type ??
            newInfo?.type ??
            lookupIntraReturnTypes(ct, classScope, returnTypes)?.[0] ?? null;
        const typeArgs = (annInfo?.typeArgs?.length ? annInfo.typeArgs : newInfo?.typeArgs) ?? null;
        if (type && name?.type === "identifier")
            bindings.set(scopePath, name.text, type, typeArgs);
        return;
    }
    if (node.type === "spread_parameter" || node.type === "catch_formal_parameter") {
        handleJavaSpreadOrCatchParam(node, scopePath, bindings);
        return;
    }
    if (node.type === "local_variable_declaration" || node.type === "field_declaration")
        handleJavaDeclBindings(node, scopePath, classScope, bindings, returnTypes);
}
function javaTypeInfo(node) {
    if (!node)
        return null;
    if (node.type === "type_identifier")
        return node.text === "var" ? null : { type: node.text, typeArgs: null };
    if (node.type === "generic_type") {
        const base = node.namedChildren[0];
        const baseInfo = base ? javaTypeInfo(base) : null;
        if (!baseInfo)
            return null;
        const ta = node.namedChildren.find((c) => c.type === "type_arguments");
        const typeArgs = ta ? ta.namedChildren.map((c) => javaTypeInfo(c)?.type).filter(Boolean) : null;
        return { type: baseInfo.type, typeArgs };
    }
    if (node.type === "scoped_type_identifier") {
        const t = node.namedChildren.at(-1)?.text ?? null;
        return t ? { type: t, typeArgs: null } : null;
    }
    if (node.type === "array_type") {
        const el = node.childForFieldName("element") ?? node.namedChildren.find((c) => c.type !== "dimensions");
        return el ? javaTypeInfo(el) : null;
    }
    return null;
}
function javaTypeName(node) {
    return javaTypeInfo(node)?.type ?? null;
}
function javaNewTypeInfo(value) {
    if (value?.type !== "object_creation_expression")
        return null;
    return javaTypeInfo(value.childForFieldName("type"));
}
function goTypeName(typeNode) {
    if (!typeNode)
        return null;
    if (typeNode.type === "pointer_type")
        return goTypeName(typeNode.namedChildren.at(-1) ?? null);
    if (typeNode.type === "generic_type")
        return goTypeName(typeNode.childForFieldName("type") ?? typeNode.namedChildren[0] ?? null);
    if (typeNode.type === "parenthesized_type")
        return goTypeName(typeNode.namedChildren[0] ?? null);
    if (typeNode.type === "type_identifier")
        return typeNode.text;
    if (typeNode.type === "qualified_type")
        return typeNode.childForFieldName("name")?.text ?? null;
    return null;
}

function goReturnTypeNames(resultNode) {
    if (!resultNode)
        return [];
    if (resultNode.type === "parameter_list") {
        const out = [];
        for (const p of resultNode.namedChildren) {
            if (p.type !== "parameter_declaration")
                continue;
            const nameCount = Math.max(1, p.namedChildren.filter((c) => c.type === "identifier").length);
            const t = goTypeName(p.childForFieldName("type") ?? p.namedChildren.at(-1) ?? null);
            for (let i = 0; i < nameCount; i++)
                out.push(t);
        }
        return out;
    }
    return [goTypeName(resultNode)];
}

function bindGoNamedIds(node, scopePath, typeName, bindings) {
    const nameNodes = node.childrenForFieldName("name");
    const ids = nameNodes.length > 0 ? nameNodes : node.namedChildren.filter((c) => c.type === "identifier");
    for (const id of ids) {
        if (id.type === "identifier")
            bindings.set(scopePath, id.text, typeName);
    }
}
function bindGoMultiReturnCall(names, callExpr, scopePath, bindings, returnTypes) {
    const callTarget = extractCallTarget(callExpr, "go");
    const retList = lookupIntraReturnTypes(callTarget, null, returnTypes);
    for (let i = 0; i < names.length; i++) {
        const nameNode = names[i];
        if (!nameNode || nameNode.type !== "identifier" || nameNode.text === "_")
            continue;
        const retType = retList?.[i];
        if (retType && retType !== "error")
            bindings.set(scopePath, nameNode.text, retType);
        else if (i === 0 && callTarget)
            bindings.setFactory(scopePath, nameNode.text, callTarget);
    }
}
function bindGoShortVarExpr(nameNode, rawExpr, scopePath, bindings, returnTypes) {
    if (!nameNode || nameNode.type !== "identifier" || nameNode.text === "_" || !rawExpr)
        return;
    const expr = rawExpr.type === "unary_expression"
        ? (rawExpr.namedChildren.find((c) => c.type === "composite_literal") ?? rawExpr)
        : rawExpr;
    let typeName = null;
    if (expr.type === "composite_literal") {
        typeName = goTypeName(expr.childForFieldName("type"));
    }
    else if (expr.type === "type_assertion_expression") {
        typeName = goTypeName(expr.childForFieldName("type"));
    }
    else if (expr.type === "call_expression") {
        const callTarget = extractCallTarget(expr, "go");
        typeName = lookupIntraReturnTypes(callTarget, null, returnTypes)?.[0] ?? null;
        if (!typeName) {
            const fn = expr.childForFieldName("function");
            // Go convention: NewX(...) binds to X, while recording factoryCall so
            // cross-file NewStore() returning an interface can upgrade X via returnType.
            if (fn?.type === "identifier" && /^New[A-Z]/.test(fn.text))
                typeName = fn.text.slice(3);
            if (callTarget)
                bindings.setFactory(scopePath, nameNode.text, callTarget, true);
        }
    }
    if (typeName)
        bindings.set(scopePath, nameNode.text, typeName);
}
function handleGoFieldDecl(node, bindings) {
    let cur = node.parent;
    while (cur && cur.type !== "type_spec" && cur.type !== "source_file")
        cur = cur.parent;
    const structName = cur?.type === "type_spec" ? cur.childForFieldName("name")?.text : null;
    const fieldType = goTypeName(node.childForFieldName("type"));
    if (!structName || !fieldType)
        return;
    for (const f of node.childrenForFieldName("name")) {
        if (f.type === "field_identifier" || f.type === "identifier")
            bindings.set("", `${structName}.${f.text}`, fieldType);
    }
}

function handleGoVarSpec(node, scopePath, bindings, returnTypes) {
    const typeName = goTypeName(node.childForFieldName("type"));
    if (typeName) {
        bindGoNamedIds(node, scopePath, typeName, bindings);
        return;
    }
    const names = node.childrenForFieldName("name");
    const vals = node.childForFieldName("value")?.namedChildren ?? [];
    for (let i = 0; i < names.length && i < vals.length; i++)
        bindGoShortVarExpr(names[i], vals[i], scopePath, bindings, returnTypes);
}

function handleGo(node, scopePath, classScope, bindings, returnTypes) {
    if (node.type === "field_declaration") {
        handleGoFieldDecl(node, bindings);
        return;
    }
    if (node.type === "parameter_declaration" || node.type === "variadic_parameter_declaration") {
        const typeNode = node.childForFieldName("type") ?? node.namedChildren.find((c) => c.type !== "identifier");
        const typeName = goTypeName(typeNode);
        if (typeName)
            bindGoNamedIds(node, scopePath, typeName, bindings);
        return;
    }
    if (node.type === "var_spec") {
        handleGoVarSpec(node, scopePath, bindings, returnTypes);
        return;
    }
    if (node.type !== "short_var_declaration")
        return;
    const names = node.childForFieldName("left")?.namedChildren;
    const exprs = node.childForFieldName("right")?.namedChildren;
    if (!names || !exprs)
        return;
    if (exprs.length === 1 && names.length > 1 && exprs[0]?.type === "call_expression") {
        bindGoMultiReturnCall(names, exprs[0], scopePath, bindings, returnTypes);
        return;
    }
    for (let i = 0; i < names.length; i++)
        bindGoShortVarExpr(names[i], exprs[i], scopePath, bindings, returnTypes);
}
