/**
 * Multi-language & destructuring-aware import-shadowing filter for function/method scopes.
 */

const MAX_SHADOW_AST_DEPTH = 256;
const FUNCTION_BOUNDARY_TYPES = new Set([
    "function_declaration", "generator_function_declaration", "method_definition",
    "arrow_function", "function_expression", "function", "generator_function",
    "function_definition", "lambda", "class_definition", "func_literal",
    "function_item", "closure_expression",
]);
const JS_IDENT_TYPES = new Set(["identifier", "shorthand_property_identifier_pattern", "shorthand_property_identifier"]);
const JS_CONTAINER_TYPES = new Set(["object_pattern", "array_pattern", "rest_pattern"]);
const PY_PATTERN_CONTAINERS = new Set([
    "pattern_list", "tuple_pattern", "list_pattern",
    "parenthesized_expression", "list_splat_pattern", "dictionary_splat_pattern",
]);
const CALLABLE_INIT_TYPES = new Set(["arrow_function", "function_expression", "function", "generator_function"]);
const DEF_LANG_MAP = { function_definition: "python", method_declaration: "go", function_item: "rust" };

/** Compare tree-sitter syntax node identity across weakly-cached wrapper instances. */
export const sameSyntaxNode = (a, b) => !!a && !!b && a.tree === b.tree && a.id === b.id;

function addTarget(text, shadowed, secondary) {
    shadowed.add(text);
    if (secondary) secondary.add(text);
}

function collectJsBindingPattern(pat, shadowed, secondary = null) {
    if (!pat) return;
    const t = pat.type;
    if (JS_IDENT_TYPES.has(t)) addTarget(pat.text, shadowed, secondary);
    else if (t === "assignment_pattern" || t === "object_assignment_pattern")
        collectJsBindingPattern(pat.childForFieldName("left") ?? pat.namedChildren[0], shadowed, secondary);
    else if (t === "pair_pattern") collectJsBindingPattern(pat.childForFieldName("value"), shadowed, secondary);
    else if (JS_CONTAINER_TYPES.has(t)) pat.namedChildren.forEach((c) => collectJsBindingPattern(c, shadowed, secondary));
}

function collectPythonTargetIds(target, shadowed, secondary = null) {
    if (!target) return;
    if (target.type === "identifier") addTarget(target.text, shadowed, secondary);
    else if (PY_PATTERN_CONTAINERS.has(target.type)) target.namedChildren.forEach((c) => collectPythonTargetIds(c, shadowed, secondary));
}

function collectRustPatternIds(pat, shadowed, secondary = null) {
    if (!pat) return;
    if (pat.type === "identifier" || pat.type === "shorthand_field_identifier") {
        if (pat.text !== "_") addTarget(pat.text, shadowed, secondary);
        return;
    }
    if (pat.type === "field_pattern") {
        const subPat = pat.childForFieldName("pattern");
        if (subPat) collectRustPatternIds(subPat, shadowed, secondary);
        else {
            const shortId = pat.namedChildren.find((c) => c.type === "shorthand_field_identifier");
            if (shortId) addTarget(shortId.text, shadowed, secondary);
        }
        return;
    }
    const typeNode = pat.childForFieldName?.("type");
    for (const child of pat.namedChildren ?? []) {
        if (!sameSyntaxNode(child, typeNode) && child.type !== "mutable_specifier") collectRustPatternIds(child, shadowed, secondary);
    }
}

const SHADOW_COLLECTORS = {
    python: (node, shadowed, nonCallable) => {
        if (node.type === "parameters") {
            for (const p of node.namedChildren) {
                if (p.type === "default_parameter" || p.type === "typed_default_parameter")
                    collectPythonTargetIds(p.childForFieldName("name"), shadowed, nonCallable);
                else if (p.type === "typed_parameter") {
                    const typeNode = p.childForFieldName("type");
                    for (const c of p.namedChildren) {
                        if (!sameSyntaxNode(c, typeNode) && c.type !== "type") collectPythonTargetIds(c, shadowed, nonCallable);
                    }
                }
                else collectPythonTargetIds(p, shadowed, nonCallable);
            }
        }
        else if (node.type === "assignment" || node.type === "for_statement")
            collectPythonTargetIds(node.childForFieldName("left"), shadowed, nonCallable);
        else if (node.type === "with_clause") {
            for (let i = 0; i < node.namedChildCount; i++) {
                const item = node.namedChild(i);
                const val = item?.type === "with_item" ? item.childForFieldName("value") : null;
                if (val?.type === "as_pattern") collectPythonTargetIds(val.childForFieldName("alias"), shadowed, nonCallable);
            }
        }
        else if (node.type === "except_clause") {
            const alias = node.childForFieldName("alias") ?? node.namedChildren?.find((c) => c.type === "as_pattern")?.childForFieldName("alias");
            if (alias) collectPythonTargetIds(alias, shadowed, nonCallable);
            else {
                for (let i = 0; i < node.namedChildCount; i++) {
                    const ch = node.namedChild(i);
                    if (ch?.type === "identifier" && ch.previousSibling?.type === "as") collectPythonTargetIds(ch, shadowed, nonCallable);
                }
            }
        }
    },
    go: (node, shadowed, nonCallable) => {
        const t = node.type;
        const isDecl = t === "parameter_declaration" || t === "variadic_parameter_declaration" || t === "var_spec";
        const lhs = !isDecl && (t === "short_var_declaration" || t === "range_clause") ? node.childForFieldName("left") : null;
        const items = isDecl ? node.namedChildren : lhs?.type === "expression_list" ? lhs.namedChildren : lhs ? [lhs] : null;
        if (!items) return;
        const skipA = isDecl ? node.childForFieldName("type") : null;
        const skipB = isDecl ? node.childForFieldName("value") : null;
        for (const c of items) {
            if (c.type === "identifier" && c.text !== "_" && !sameSyntaxNode(c, skipA) && !sameSyntaxNode(c, skipB))
                addTarget(c.text, shadowed, nonCallable);
        }
    },
    rust: (node, shadowed, nonCallable) => {
        if (node.type === "parameter" || node.type === "let_declaration" || node.type === "for_expression")
            collectRustPatternIds(node.childForFieldName("pattern"), shadowed, nonCallable);
    },
};

function collectJsShadowed(node, shadowed, nonCallable, isRequireDeclarator) {
    const t = node.type;
    if (t === "variable_declarator" && (!isRequireDeclarator || !isRequireDeclarator(node))) {
        const valType = node.childForFieldName("value")?.type;
        collectJsBindingPattern(node.childForFieldName("name"), shadowed, CALLABLE_INIT_TYPES.has(valType) ? null : nonCallable);
    }
    else if (t === "required_parameter" || t === "optional_parameter" || t === "rest_parameter")
        collectJsBindingPattern(node.childForFieldName("pattern") ?? node.namedChildren[0], shadowed, nonCallable);
    else if (node.parent?.type === "formal_parameters") collectJsBindingPattern(node, shadowed, nonCallable);
    else if (t === "arrow_function") {
        const singleParam = node.childForFieldName("parameter");
        if (singleParam?.type === "identifier") addTarget(singleParam.text, shadowed, nonCallable);
    }
    else if (t === "for_in_statement" || t === "for_of_statement") {
        const lhs = node.childForFieldName("left");
        if (lhs && lhs.type !== "variable_declarator") collectJsBindingPattern(lhs, shadowed, nonCallable);
    }
    else if (t === "catch_clause") {
        const p = node.childForFieldName("parameter");
        if (p) collectJsBindingPattern(p, shadowed, nonCallable);
    }
}

/** Collect all shadowed names and non-callable parameter/variable bindings in `definition`. */
export function collectShadowedLocals(definition, langOrIsRequire, maybeIsRequire) {
    const shadowed = new Set();
    const nonCallableShadowed = new Set();
    if (!definition) return { shadowed, nonCallableShadowed };
    const lang = typeof langOrIsRequire === "string" ? langOrIsRequire : (DEF_LANG_MAP[definition.type] ?? "typescript");
    const isRequireDeclarator = typeof langOrIsRequire === "function" ? langOrIsRequire : maybeIsRequire;
    const collect = SHADOW_COLLECTORS[lang] ?? collectJsShadowed;
    const defId = definition.id;
    const defValId = (definition.childForFieldName("value") ?? definition.childForFieldName("right"))?.id ?? -1;

    const visitShadowed = (node, depth) => {
        if (!node || depth > MAX_SHADOW_AST_DEPTH) return;
        if (node.id !== defId && node.id !== defValId && FUNCTION_BOUNDARY_TYPES.has(node.type)) {
            const name = node.childForFieldName("name");
            if (name?.type === "identifier") shadowed.add(name.text);
            return;
        }
        collect(node, shadowed, nonCallableShadowed, isRequireDeclarator);
        const count = node.namedChildCount ?? 0;
        for (let i = 0; i < count; i++) visitShadowed(node.namedChild(i), depth + 1);
    };

    visitShadowed(definition, 0);
    return { shadowed, nonCallableShadowed };
}
