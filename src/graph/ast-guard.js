import { grammarNameOf, grammarOf, parseWasm, warmGrammars } from "./grammars.js";
import { normalizeLuauForParse } from "./luau/normalize.js";

const IDENT_TYPES = new Set([
    "identifier",
    "property_identifier",
    "shorthand_property_identifier",
    "shorthand_property_identifier_pattern",
    "type_identifier",
    "field_identifier",
    "name",
    "constant",
    "simple_identifier",
    "package_identifier",
]);

const PROPERTY_IDENT_TYPES = new Set(["property_identifier", "field_identifier"]);
const PROPERTY_FIELD_PARENT_TYPES = new Map([
    ["member_expression", "property"],
    ["optional_chain_expression", "property"],
    ["member_access_expression", "name"],
    ["field_expression", "field"],
    ["dot_index_expression", "field"],
    ["method_index_expression", "method"],
    ["selector_expression", "field"],
    ["attribute", "attribute"],
    ["pair", "key"],
    ["pair_pattern", "key"],
    ["method_definition", "name"],
    ["method_declaration", "name"],
    ["field_definition", "name"],
    ["public_field_definition", "name"],
    ["property_definition", "name"],
    ["property_declaration", "name"],
    ["property_signature", "name"],
    ["method_signature", "name"],
    ["field_declaration", "name"],
]);
const FN_SCOPE_TYPES = new Set([
    "program",
    "source_file",
    "module",
    "chunk",
    "compilation_unit",
    "function_declaration",
    "generator_function_declaration",
    "function_expression",
    "generator_function",
    "arrow_function",
    "function_definition",
    "function",
    "local_function",
    "method_definition",
    "method_declaration",
    "constructor_declaration",
    "func_literal",
    "function_item",
    "closure_expression",
    "lambda",
    "lambda_expression",
    "method",
    "singleton_method",
]);
const SCOPE_TYPES = new Set([
    ...FN_SCOPE_TYPES,
    "statement_block",
    "compound_statement",
    "block",
    "class_declaration",
    "class_definition",
    "class",
    "catch_clause",
    "except_clause",
    "with_statement",
    "for_statement",
    "for_in_statement",
    "for_of_statement",
    "enhanced_for_statement",
    "foreach_statement",
    "for_expression",
    "for_generic_clause",
    "for_numeric_clause",
    "range_clause",
    "if_let_expression",
    "while_let_expression",
    "match_arm",
    "list_comprehension",
    "dictionary_comprehension",
    "set_comprehension",
    "generator_expression",
    "do_statement",
    "repeat_statement",
    "if_statement",
    "while_statement",
    "type_switch_statement",
]);
const JS_PATTERN_CONTAINERS = new Set([
    "object_pattern",
    "array_pattern",
    "rest_pattern",
    "tuple_pattern",
    "list_pattern",
    "pattern_list",
]);
const PARAM_CONTAINER_TYPES = new Set(["parameters", "formal_parameters", "parameter_list", "lambda_parameters"]);
const SIMPLE_IDENT_BIND_TYPES = new Set([
    "identifier",
    "shorthand_property_identifier_pattern",
    "name",
    "simple_identifier",
]);
const LUA_LOCAL_DECL_RE = /^local\b/;

function inspectTreeErrors(root) {
    if (!root || (typeof root.hasError === "boolean" && !root.hasError)) {
        return { errorCount: 0, firstErrorLine: null, firstErrorSnippet: "", errors: [] };
    }
    let errorCount = 0,
        firstErrorLine = null,
        firstErrorSnippet = "";
    const errors = [];
    const stack = [root];
    while (stack.length) {
        const node = stack.pop();
        if (!node) continue;
        if (node.type === "ERROR" || node.isError || node.isMissing) {
            errorCount++;
            const ln = (node.startPosition?.row ?? 0) + 1;
            const snippet = String(node.text || "")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 60);
            const fp = `${node.isMissing ? "MISSING" : node.type}:${snippet}`;
            errors.push({ line: ln, snippet, fp });
            if (firstErrorLine === null || ln < firstErrorLine) {
                firstErrorLine = ln;
                firstErrorSnippet = snippet;
            }
            continue;
        }
        if (typeof node.hasError === "boolean" && !node.hasError) continue;
        for (let c = (node.childCount || 0) - 1; c >= 0; c--) {
            const ch = node.child(c);
            if (
                ch &&
                (typeof ch.hasError !== "boolean" || ch.hasError || ch.isMissing || ch.isError || ch.type === "ERROR")
            )
                stack.push(ch);
        }
    }
    return { errorCount, firstErrorLine, firstErrorSnippet, errors };
}

export function inspectSyntaxErrorsSync(filePath, sourceText) {
    const wasm = grammarNameOf(filePath),
        lang = grammarOf(wasm);
    if (!lang) return null;
    const root = parseWasm(lang, wasm === "luau" ? normalizeLuauForParse(sourceText) : sourceText, wasm);
    if (!root) return null;
    try {
        return inspectTreeErrors(root);
    } finally {
        root._tree?.delete?.();
    }
}

export function checkSyntaxDeltaSync(filePath, beforeText, afterText) {
    const after = inspectSyntaxErrorsSync(filePath, afterText);
    if (!after) return null;
    if (after.errorCount === 0)
        return {
            ok: true,
            checked: true,
            beforeErrors: 0,
            afterErrors: 0,
            delta: 0,
            newErrors: 0,
            firstErrorLine: null,
            firstErrorSnippet: "",
        };
    const before = beforeText != null ? inspectSyntaxErrorsSync(filePath, beforeText) : null;
    const beforeErrors = before?.errorCount ?? 0,
        delta = after.errorCount - beforeErrors;
    if (before === null) {
        return {
            ok: false,
            checked: true,
            beforeErrors: 0,
            afterErrors: after.errorCount,
            delta: after.errorCount,
            newErrors: after.errorCount,
            firstErrorLine: after.firstErrorLine,
            firstErrorSnippet: after.firstErrorSnippet,
        };
    }
    const beforeCounts = new Map();
    for (const e of before.errors ?? []) beforeCounts.set(e.fp, (beforeCounts.get(e.fp) ?? 0) + 1);
    let newErrors = 0,
        firstNew = null;
    for (const e of after.errors ?? []) {
        const rem = beforeCounts.get(e.fp) ?? 0;
        if (rem > 0) beforeCounts.set(e.fp, rem - 1);
        else {
            newErrors++;
            if (!firstNew || e.line < firstNew.line) firstNew = e;
        }
    }
    const ok = delta <= 0 && newErrors === 0;
    return {
        ok,
        checked: true,
        beforeErrors,
        afterErrors: after.errorCount,
        delta,
        newErrors,
        firstErrorLine: firstNew?.line ?? after.firstErrorLine,
        firstErrorSnippet: firstNew?.snippet ?? after.firstErrorSnippet,
    };
}

export async function checkSyntaxDelta(filePath, beforeText, afterText) {
    await warmGrammars([filePath]);
    return (
        checkSyntaxDeltaSync(filePath, beforeText, afterText) ?? {
            ok: true,
            checked: false,
            beforeErrors: 0,
            afterErrors: 0,
            delta: 0,
            firstErrorLine: null,
        }
    );
}

function isPropertyOrMemberNode(node) {
    if (PROPERTY_IDENT_TYPES.has(node.type)) return true;
    const parent = node.parent;
    if (!parent) return false;
    const fieldName = PROPERTY_FIELD_PARENT_TYPES.get(parent.type);
    if (!fieldName) return false;
    const fieldNode = parent.childForFieldName?.(fieldName);
    return !!fieldNode && fieldNode.startIndex === node.startIndex && fieldNode.endIndex === node.endIndex;
}

function patternBindsName(pat, targetName) {
    if (!pat) return false;
    const stack = [pat];
    while (stack.length) {
        const cur = stack.pop();
        if (!cur) continue;
        const t = cur.type;
        if (SIMPLE_IDENT_BIND_TYPES.has(t)) {
            if (cur.text === targetName) return true;
            continue;
        }
        if (
            t === "assignment_pattern" ||
            t === "object_assignment_pattern" ||
            t === "default_parameter" ||
            t === "typed_default_parameter"
        ) {
            stack.push(cur.childForFieldName?.("left") ?? cur.childForFieldName?.("name") ?? cur.namedChild?.(0));
            continue;
        }
        if (t === "pair_pattern") {
            stack.push(cur.childForFieldName?.("value"));
            continue;
        }
        if (
            t === "required_parameter" ||
            t === "optional_parameter" ||
            t === "rest_parameter" ||
            t === "parameter" ||
            t === "parameter_declaration" ||
            t === "typed_parameter"
        ) {
            const p = cur.childForFieldName?.("pattern") ?? cur.childForFieldName?.("name");
            if (p) stack.push(p);
            else {
                const typeNode = cur.childForFieldName?.("type");
                for (let i = 0; i < (cur.namedChildCount || 0); i++) {
                    const ch = cur.namedChild(i);
                    if (ch && ch.type !== "type" && (!typeNode || ch.startIndex !== typeNode.startIndex))
                        stack.push(ch);
                }
            }
            continue;
        }
        if (t === "field_pattern") {
            const sub = cur.childForFieldName?.("pattern");
            if (sub) stack.push(sub);
            else {
                for (let i = 0; i < (cur.namedChildCount || 0); i++) {
                    const ch = cur.namedChild(i);
                    if (ch?.type === "shorthand_field_identifier" && ch.text === targetName) return true;
                }
            }
            continue;
        }
        if (t === "shorthand_field_identifier") {
            if (cur.text === targetName) return true;
            continue;
        }
        if (
            JS_PATTERN_CONTAINERS.has(t) ||
            t === "parenthesized_expression" ||
            t === "list_splat_pattern" ||
            t === "dictionary_splat_pattern"
        ) {
            for (let i = 0; i < (cur.namedChildCount || 0); i++) stack.push(cur.namedChild(i));
        }
    }
    return false;
}

function declNodeBindsName(node, targetName, isRoot) {
    if (!node) return false;
    const t = node.type;
    if (t === "import_specifier" || t === "import_clause" || t === "namespace_import" || t === "aliased_import") {
        const alias = node.childForFieldName?.("alias") ?? node.childForFieldName?.("name");
        if (alias?.text === targetName) return true;
        if (t === "import_clause") {
            for (let i = 0; i < (node.namedChildCount || 0); i++) {
                const ch = node.namedChild(i);
                if (ch?.type === "identifier" && ch.text === targetName) return true;
            }
        }
        return false;
    }
    if (t === "variable_declarator") return patternBindsName(node.childForFieldName?.("name"), targetName);
    if (t === "let_declaration") return patternBindsName(node.childForFieldName?.("pattern"), targetName);
    if (t === "short_var_declaration") {
        const lhs = node.childForFieldName?.("left");
        if (!lhs) return false;
        if (lhs.type === "expression_list") {
            for (let i = 0; i < (lhs.namedChildCount || 0); i++)
                if (patternBindsName(lhs.namedChild(i), targetName)) return true;
            return false;
        }
        return patternBindsName(lhs, targetName);
    }
    if (t === "assignment" && !isRoot) return patternBindsName(node.childForFieldName?.("left"), targetName);
    if (t === "var_spec" || t === "const_spec") {
        for (const n of node.childrenForFieldName?.("name") ?? []) if (n?.text === targetName) return true;
        return false;
    }
    if (
        t === "function_declaration" ||
        t === "generator_function_declaration" ||
        t === "function_definition" ||
        t === "function_item" ||
        t === "class_declaration" ||
        t === "class_definition" ||
        t === "local_function"
    ) {
        const nm = node.childForFieldName?.("name");
        return nm?.type === "identifier" && nm.text === targetName;
    }
    if (t === "variable_declaration" && LUA_LOCAL_DECL_RE.test(String(node.text || "").trimStart())) {
        for (let i = 0; i < (node.namedChildCount || 0); i++) {
            const ch = node.namedChild(i);
            if (ch?.type === "assignment_statement") {
                const vl = ch.namedChild?.(0);
                for (let j = 0; j < (vl?.namedChildCount || 0); j++) {
                    const vn = vl.namedChild(j);
                    if (vn?.type === "identifier" && vn.text === targetName) return true;
                    if (vn?.type === "variable" && vn.namedChild?.(0)?.text === targetName) return true;
                }
            }
        }
    }
    return false;
}

function scopeHeaderBindsName(scopeNode, targetName, rootId) {
    const t = scopeNode.type;
    if (t === "arrow_function") {
        const single = scopeNode.childForFieldName?.("parameter");
        if (single && patternBindsName(single, targetName)) return true;
    }
    if (t === "catch_clause") {
        const p = scopeNode.childForFieldName?.("parameter") ?? scopeNode.namedChild?.(0);
        if (p && patternBindsName(p, targetName)) return true;
    }
    if (t === "except_clause") {
        const alias =
            scopeNode.childForFieldName?.("alias") ??
            scopeNode.namedChildren?.find((c) => c.type === "as_pattern")?.childForFieldName?.("alias");
        if (alias && patternBindsName(alias, targetName)) return true;
    }
    if (
        t === "for_in_statement" ||
        t === "for_of_statement" ||
        t === "for_statement" ||
        t === "enhanced_for_statement" ||
        t === "foreach_statement" ||
        t === "for_expression" ||
        t === "range_clause" ||
        t === "for_generic_clause" ||
        t === "for_numeric_clause"
    ) {
        const lhs =
            scopeNode.childForFieldName?.("left") ??
            scopeNode.childForFieldName?.("pattern") ??
            scopeNode.childForFieldName?.("name");
        if (lhs && patternBindsName(lhs, targetName)) return true;
    }
    if (t === "with_statement") {
        for (let i = 0; i < (scopeNode.namedChildCount || 0); i++) {
            const wc = scopeNode.namedChild(i);
            if (wc?.type === "with_clause") {
                for (let j = 0; j < (wc.namedChildCount || 0); j++) {
                    const item = wc.namedChild(j);
                    const val = item?.childForFieldName?.("value");
                    const alias = val?.childForFieldName?.("alias");
                    if (alias && patternBindsName(alias, targetName)) return true;
                }
            }
        }
    }
    if (
        t === "list_comprehension" ||
        t === "dictionary_comprehension" ||
        t === "set_comprehension" ||
        t === "generator_expression"
    ) {
        for (let i = 0; i < (scopeNode.namedChildCount || 0); i++) {
            const ch = scopeNode.namedChild(i);
            if (ch?.type === "for_in_clause" && patternBindsName(ch.childForFieldName?.("left"), targetName))
                return true;
        }
    }
    if (
        t === "function_declaration" ||
        t === "generator_function_declaration" ||
        t === "function_expression" ||
        t === "generator_function" ||
        t === "function_definition" ||
        t === "function" ||
        t === "local_function" ||
        t === "method_definition" ||
        t === "method_declaration" ||
        t === "constructor_declaration" ||
        t === "func_literal" ||
        t === "function_item" ||
        t === "closure_expression" ||
        t === "lambda" ||
        t === "lambda_expression" ||
        t === "method" ||
        t === "singleton_method"
    ) {
        const nm = scopeNode.childForFieldName?.("name");
        const isTopLevelNamedDecl =
            (t === "function_declaration" ||
                t === "generator_function_declaration" ||
                t === "function_definition" ||
                t === "function_item" ||
                t === "local_function") &&
            scopeNode.parent &&
            (scopeNode.parent.id === rootId || scopeNode.parent.type === "export_statement");
        if (
            !isTopLevelNamedDecl &&
            t !== "method_definition" &&
            t !== "method_declaration" &&
            t !== "method" &&
            t !== "singleton_method" &&
            nm?.type === "identifier" &&
            nm.text === targetName
        )
            return true;
        const params = scopeNode.childForFieldName?.("parameters");
        if (params) {
            if (PARAM_CONTAINER_TYPES.has(params.type)) {
                for (let i = 0; i < (params.namedChildCount || 0); i++)
                    if (patternBindsName(params.namedChild(i), targetName)) return true;
            } else if (patternBindsName(params, targetName)) return true;
        }
    }
    return false;
}

function collectScopeDirectBindings(scopeNode, targetName, isRoot, rootId) {
    if (!isRoot && scopeHeaderBindsName(scopeNode, targetName, rootId)) return true;
    const isFnScope = FN_SCOPE_TYPES.has(scopeNode.type);
    const stack = [];
    for (let i = (scopeNode.childCount || 0) - 1; i >= 0; i--) stack.push(scopeNode.child(i));
    while (stack.length) {
        const cur = stack.pop();
        if (!cur) continue;
        const t = cur.type;
        if (cur.id !== scopeNode.id && SCOPE_TYPES.has(t)) {
            if (
                t === "function_declaration" ||
                t === "generator_function_declaration" ||
                t === "function_definition" ||
                t === "function_item" ||
                t === "class_declaration" ||
                t === "class_definition" ||
                t === "local_function"
            ) {
                if (!isRoot && isFnScope && declNodeBindsName(cur, targetName, false)) return true;
                if (isRoot && declNodeBindsName(cur, targetName, true)) return true;
            }
            if (!isFnScope || FN_SCOPE_TYPES.has(t)) continue;
            // Inside a non-function block within a function scope, still look for hoisted `var` declarations.
            const blockStack = [cur];
            while (blockStack.length) {
                const bc = blockStack.pop();
                if (!bc || (bc.id !== cur.id && FN_SCOPE_TYPES.has(bc.type))) continue;
                if (bc.type === "variable_declaration" && !LUA_LOCAL_DECL_RE.test(String(bc.text || "").trimStart())) {
                    for (let i = 0; i < (bc.namedChildCount || 0); i++) {
                        if (declNodeBindsName(bc.namedChild(i), targetName, isRoot)) return true;
                    }
                }
                for (let i = (bc.childCount || 0) - 1; i >= 0; i--) blockStack.push(bc.child(i));
            }
            continue;
        }
        if (declNodeBindsName(cur, targetName, isRoot)) return true;
        if (
            t === "lexical_declaration" ||
            t === "variable_declaration" ||
            t === "export_statement" ||
            t === "import_statement" ||
            t === "import_declaration" ||
            t === "expression_statement" ||
            t === "named_imports" ||
            t === "import_clause"
        ) {
            for (let i = (cur.childCount || 0) - 1; i >= 0; i--) stack.push(cur.child(i));
        }
    }
    return false;
}

export async function findAstIdentifierRanges(filePath, sourceText, targetName) {
    await warmGrammars([filePath]);
    const wasm = grammarNameOf(filePath),
        lang = grammarOf(wasm);
    if (!lang || !targetName) return null;
    const parseInput = wasm === "luau" ? normalizeLuauForParse(sourceText) : sourceText;
    if (parseInput.length !== sourceText.length) return null;
    const root = parseWasm(lang, parseInput);
    if (!root) return null;
    const matches = [];
    let hasOuterBinding = false;
    let hasOuterFreeRef = false;
    try {
        hasOuterBinding = collectScopeDirectBindings(root, targetName, true, root.id);
        const stack = [{ node: root, shadowed: false }];
        while (stack.length) {
            const { node, shadowed } = stack.pop();
            if (!node) continue;
            let nextShadowed = shadowed;
            if (node.id !== root.id && SCOPE_TYPES.has(node.type) && !shadowed) {
                nextShadowed = collectScopeDirectBindings(node, targetName, false, root.id);
            }
            if (IDENT_TYPES.has(node.type) && node.text === targetName) {
                const isProp = isPropertyOrMemberNode(node);
                const ownDeclShadow =
                    !isProp &&
                    node.parent &&
                    (node.parent.type === "function_declaration" ||
                        node.parent.type === "generator_function_declaration" ||
                        node.parent.type === "function_definition" ||
                        node.parent.type === "function_item" ||
                        node.parent.type === "class_declaration" ||
                        node.parent.type === "class_definition" ||
                        node.parent.type === "local_function") &&
                    node.parent.childForFieldName?.("name")?.startIndex === node.startIndex &&
                    node.parent.parent &&
                    node.parent.parent.id !== root.id &&
                    node.parent.parent.type !== "export_statement";
                const isShadowed = !isProp && (shadowed || nextShadowed || !!ownDeclShadow);
                if (!isProp && !isShadowed) hasOuterFreeRef = true;
                matches.push({
                    startIndex: node.startIndex,
                    endIndex: node.endIndex,
                    line: (node.startPosition?.row ?? 0) + 1,
                    isProp,
                    isShadowed,
                });
                continue;
            }
            for (let c = (node.childCount || 0) - 1; c >= 0; c--) {
                stack.push({ node: node.child(c), shadowed: nextShadowed });
            }
        }
    } finally {
        root._tree?.delete?.();
    }
    const filterShadowed = hasOuterBinding || hasOuterFreeRef;
    const ranges = [];
    for (const m of matches) {
        if (filterShadowed && m.isShadowed && !m.isProp) continue;
        ranges.push({ startIndex: m.startIndex, endIndex: m.endIndex, line: m.line });
    }
    return ranges.sort((a, b) => a.startIndex - b.startIndex);
}
