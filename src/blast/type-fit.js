/**
 * Static type-compatibility, return-type consumption, async-result usage, and callback-signature checks.
 * Designed to stay strictly sound (zero false alarms on harmless edits, widenings, type aliases, or `any`).
 */
import { field, named } from "../graph/types/nodes.js";
import {
    contextualTsVarType,
    hasUnguardedNullableUse,
    isRecordValueNullableBroken,
    tsMemberArgType,
    wrongUnionWideningReturn,
} from "./ts-fit.js";

const NUMERIC_RE =
    /^(?:int|float|complex|number|bigint|byte|rune|[iuf](?:8|16|32|64|128)|[iu]size|u?int(?:8|16|32|64)|float(?:32|64))$/;
const STRING_RE = /^(?:string|str|String|&(?:'\w+\s+)?str)$/;
const BOOL_RE = /^bool(?:ean)?$/;
const OPEN_NAME_RE = /^(?:any|unknown|never|object|Any|Object|interface\s*\{\s*\}|[A-Z])$/;
const RESULT_RE = /^(?:(?:[A-Za-z_]\w*::)*)?(?:Result|IoResult|ParseResult)\b/;
const OPTION_RE = /^(?:(?:std::option::)?Option|Optional)\b/;
const CALLABLE_RE = /^(?:(?:t|typing)\.)?Callable\b|^Function$/;

const LITERALS = {
    number: /^(?:number|integer|float|(?:int|integer|float)_literal)$/,
    string: /^(?:string|template_string|(?:interpreted_|raw_)?string_literal)$/,
    boolean: /^(?:true|false|boolean|boolean_literal)$/,
    list: /^(?:array|list|slice_literal)$/,
    function: /^(?:arrow_function|function_expression|function_definition|func_literal|closure_expression|lambda)$/,
    object: /^(?:object|table_constructor|dictionary)$/,
};

const keyFor = (table, text) => Object.keys(table).find((key) => table[key].test(text)) ?? null;

/** Language bucket from a file path. */
export function langOfPath(path) {
    if (!path) return "";
    if (/\.[cm]?tsx?$/.test(path)) return "ts";
    if (/\.[cm]?jsx?$/.test(path)) return "js";
    if (/\.go$/.test(path)) return "go";
    if (/\.rs$/.test(path)) return "rs";
    if (/\.luau?$/.test(path)) return "luau";
    if (/\.pyi?$/.test(path)) return "py";
    return "";
}

/** Extracts the return-type AST node of a function/method/arrow across TS, Go, Rust, Luau, Python. */
export function returnTypeOf(node, path) {
    const direct = field(node, "return_type") ?? field(node, "result");
    if (direct) {
        if (direct.type === "type_annotation" || direct.type === "type") return direct.namedChildren[0] ?? direct;
        if (direct.type === "parameter_list") return null; // Go multi-return `(T, error)`
        return direct;
    }
    // Luau: return type is a named child right after `parameters` and before `block`.
    if (/\.luau?$/.test(path ?? "")) {
        const params = field(node, "parameters");
        if (!params) return null;
        const kids = node.namedChildren;
        const pIdx = kids.findIndex((c) => c.id === params.id);
        if (pIdx >= 0 && pIdx + 1 < kids.length) {
            const next = kids[pIdx + 1];
            if (next && next.type !== "block" && !/comment/.test(next.type)) return next;
        }
    }
    return null;
}

/** Collects same-file type aliases (`type Foo = ...`) so refactoring to an alias never false-alarms. */
const ALIASES = new WeakMap();
function aliasesIn(root) {
    if (!root) return new Map();
    if (ALIASES.has(root)) return ALIASES.get(root);
    const map = new Map();
    const visit = (node) => {
        if (node.type === "type_alias_declaration" || node.type === "type_item") {
            const name = field(node, "name")?.text;
            const val = field(node, "value") ?? field(node, "type");
            if (name && val) map.set(name, val);
        } else if (node.type === "type_spec") {
            const name = field(node, "name")?.text;
            const val = field(node, "type");
            if (name && val) map.set(name, val);
        } else if (node.type === "type_definition" || node.type === "exported_type_definition") {
            const name = field(node, "name")?.text ?? node.namedChildren[0]?.text;
            const val = field(node, "type") ?? node.namedChildren.at(-1);
            if (name && val && val !== node.namedChildren[0]) map.set(name, val);
        }
        // Only walk top-level / module items for speed.
        if (
            node === root ||
            /^(?:export_statement|type_declaration|module|chunk|source_file|program)$/.test(node.type)
        ) {
            for (const c of node.namedChildren) visit(c);
        }
    };
    visit(root);
    ALIASES.set(root, map);
    return map;
}

/** Collects declared generic type parameter names on enclosing functions/types/impls. */
function declaredTypeParams(node) {
    const params = new Set();
    for (let at = node; at; at = at.parent) {
        const tp = field(at, "type_parameters");
        if (!tp) continue;
        for (const m of tp.text.matchAll(/\b([A-Z][A-Za-z0-9_]*)\b/g)) params.add(m[1]);
    }
    return params;
}

const TS_BYTES_RE =
    /^(?:ArrayBuffer|SharedArrayBuffer|DataView|Blob|(?:Ui|I)nt(?:8|16|32)Array|Uint8ClampedArray|Float(?:32|64)Array|Big(?:Ui|I)nt64Array)(?:<|$)/;

/** Resolves Rust `Self` to its enclosing concrete `impl`/`struct`/`enum` type (open inside `trait`). */
function classifyRustSelf(typeNode, lang, root, seen) {
    if (lang !== "rs") return { kind: "open", raw: "Self" };
    for (let at = typeNode.parent; at; at = at.parent) {
        if (at.type === "trait_item") return { kind: "open", raw: "Self" };
        if (at.type === "impl_item") {
            const implType = field(at, "type");
            return implType && implType !== typeNode
                ? classifyType(implType, lang, root, seen)
                : { kind: "open", raw: "Self" };
        }
        if (at.type === "struct_item" || at.type === "enum_item") {
            const nm = field(at, "name")?.text;
            return nm
                ? { kind: "nominal", name: nm, raw: nm, isPointer: false, isQualified: false }
                : { kind: "open", raw: "Self" };
        }
    }
    return { kind: "open", raw: "Self" };
}

/** Classifies built-in primitive type names, or returns null. */
function classifyPrimitiveType(raw, lang) {
    if (NUMERIC_RE.test(raw)) return { kind: "number", raw };
    if (STRING_RE.test(raw)) return { kind: "string", raw };
    if (BOOL_RE.test(raw)) return { kind: "boolean", raw };
    if (raw === "symbol" && (lang === "ts" || lang === "js")) return { kind: "symbol", raw };
    if (raw === "thread" && lang === "luau") return { kind: "thread", raw };
    if (raw === "buffer" && lang === "luau") return { kind: "buffer", raw };
    if ((raw === "bytes" || raw === "bytearray") && lang === "py") return { kind: "bytes", raw };
    if ((lang === "ts" || lang === "js") && TS_BYTES_RE.test(raw)) return { kind: "bytes", raw };
    if (raw === "char" && lang === "rs") return { kind: "char", raw };
    if (/^(?:void|undefined|null|nil|None|\(\))$/.test(raw)) return { kind: "void", raw };
    if (CALLABLE_RE.test(raw)) return { kind: "function", isGenericCallable: raw === "Function", raw };
    return null;
}

/** Classifies generic/wrapper types (`Result`, `Option`, `Tuple`, `Vec`, `Record`, `Promise`), or returns null. */
function classifyWrapperType(node, raw, lang, root, seen) {
    if (RESULT_RE.test(raw)) return { kind: "result", raw };
    if (OPTION_RE.test(raw)) {
        const innerNode =
            field(node, "type_arguments")?.namedChildren?.[0] ?? node.namedChildren[1]?.namedChildren?.[0];
        return { kind: "option", inner: classifyType(innerNode, lang, root, seen), nullable: true, raw };
    }
    if (lang === "py" && /^(?:(?:t|typing)\.)?[Tt]uple\s*\[/.test(raw) && !raw.includes("...")) {
        const inner = raw.slice(raw.indexOf("[") + 1, raw.lastIndexOf("]"));
        let depth = 0,
            count = inner.trim() ? 1 : 0;
        for (const ch of inner) {
            if (ch === "[" || ch === "(") depth++;
            else if (ch === "]" || ch === ")") depth--;
            else if (ch === "," && depth === 0) count++;
        }
        return { kind: "list", isTuple: true, tupleLen: count, hasRest: false, raw };
    }
    if (/^(?:Vec|Array|ReadonlyArray|Set|list|Sequence|Iterable)\s*[<[]/.test(raw)) return { kind: "list", raw };
    if (/^(?:Record|Map|HashMap|BTreeMap|dict|t\.Dict|typing\.Dict)\s*[<[]/.test(raw)) {
        const typeArgs = field(node, "type_arguments")?.namedChildren ?? node.namedChildren[1]?.namedChildren;
        const valueType = typeArgs?.[1] ? classifyType(typeArgs[1], lang, root, seen) : null;
        return { kind: "map", valueType, raw };
    }
    if (/^Promise\s*</.test(raw)) return { kind: "promise", raw };
    return null;
}

/** Classifies AST-level type nodes (`channel_type`, `tuple_type`, `function_type`, unions, refs), or null. */
function classifyStructuralNode(node, raw, lang, root, seen) {
    if (lang === "rs" && node.type === "reference_type") {
        if (STRING_RE.test(raw)) return { kind: "string", raw, isRef: true };
        const inner = field(node, "type") ?? node.namedChildren.at(-1);
        if (inner?.type === "slice_type") return { kind: "list", raw, isRef: true };
        const sub = classifyType(inner, lang, root, seen);
        return sub ? { ...sub, raw, isRef: true } : { kind: "ref", raw, isRef: true };
    }
    if (node.type === "optional_type") {
        return { kind: "option", inner: classifyType(node.namedChildren[0], lang, root, seen), nullable: true, raw };
    }
    if (node.type === "union_type" || (node.type === "binary_operator" && raw.includes("|"))) {
        const parts = node.namedChildren.map((c) => classifyType(c, lang, root, seen)).filter(Boolean);
        const nonNull = parts.filter((p) => p.kind !== "void" && p.raw !== "nil" && p.raw !== "None");
        const hasNull = nonNull.length < parts.length;
        if (hasNull && nonNull.length === 1) return { ...nonNull[0], nullable: true, raw };
        if (parts.some((p) => p.kind === "open")) return { kind: "open", raw };
        return { kind: "union", members: parts, nullable: hasNull, raw };
    }
    if (node.type === "channel_type") return { kind: "channel", raw };
    if (node.type === "map_type") return { kind: "map", raw };
    if (node.type === "function_type") return { kind: "function", hasSignature: true, raw };
    if (node.type === "tuple_type") {
        const elems = node.namedChildren;
        const hasRest = elems.some((c) => /rest|variadic/.test(c.type) || c.text.startsWith("..."));
        return { kind: "list", isTuple: true, tupleLen: elems.length, hasRest, raw };
    }
    if (node.type === "array_type" || node.type === "slice_type") return { kind: "list", raw };
    if (node.type === "object_type" || node.type === "struct_type") return { kind: "object", raw };
    if (node.type === "unit_type") return { kind: "void", raw };
    return null;
}

/** Classifies a type AST node into a normalized structural/nominal descriptor. */
export function classifyType(typeNode, lang, root = null, seen = new Set()) {
    if (!typeNode) return null;
    let node = typeNode;
    while (
        node &&
        /^(?:type_annotation|parenthesized_type|readonly_type|type)$/.test(node.type) &&
        node.namedChildren[0]
    ) {
        node = node.namedChildren[0];
    }
    if (!node) return null;
    const raw = node.text.replace(/\s+/g, " ").trim();
    if (!raw || OPEN_NAME_RE.test(raw)) return { kind: "open", raw };
    if (raw === "Self") return classifyRustSelf(typeNode, lang, root, seen);
    if (/^[A-Z][A-Za-z0-9_]*$/.test(raw) && declaredTypeParams(typeNode).has(raw)) return { kind: "open", raw };
    if (lang === "rs" && /^(?:impl|dyn)\s+/.test(raw)) return { kind: "open", raw };
    if (lang === "go" && (raw === "any" || (node.type === "interface_type" && node.namedChildCount === 0)))
        return { kind: "open", raw };
    if (lang === "go" && node.type === "interface_type") return { kind: "nominal", name: raw, raw, isPointer: false };

    const builtIn =
        classifyStructuralNode(node, raw, lang, root, seen) ??
        classifyPrimitiveType(raw, lang) ??
        classifyWrapperType(node, raw, lang, root, seen);
    if (builtIn) return builtIn;

    // Follow same-file type aliases so aliasing `type MyPath = string` resolves to `string`.
    const baseName = raw.replace(/^\*/, "").replace(/<.*$/, "").trim();
    if (root && /^[A-Za-z_]\w*$/.test(baseName) && !seen.has(baseName)) {
        const aliasTarget = aliasesIn(root).get(baseName);
        if (aliasTarget) {
            seen.add(baseName);
            const resolved = classifyType(aliasTarget, lang, root, seen);
            if (resolved) return resolved;
        }
    }
    const isPointer = node.type === "pointer_type" || raw.startsWith("*");
    const isQualified = node.type === "scoped_type_identifier" || node.type === "qualified_type" || raw.includes("::");
    return { kind: "nominal", name: baseName.split(/::|\./).at(-1), raw, isPointer, isQualified };
}

/** True when `argCls` could satisfy `targetCls` in `lang` (conservative: returns true when uncertain). */
export function fitsCategory(argCls, targetCls, lang) {
    if (!argCls || !targetCls) return true;
    if (argCls.kind === "open" || targetCls.kind === "open") return true;
    if (argCls.raw === targetCls.raw) return true;
    if (targetCls.kind === "union") return targetCls.members.some((m) => fitsCategory(argCls, m, lang));
    if (argCls.kind === "union") return argCls.members.every((m) => fitsCategory(m, targetCls, lang));
    if (targetCls.kind === "option")
        return argCls.kind === "void" || argCls.kind === "option" || fitsCategory(argCls, targetCls.inner, lang);
    if (argCls.kind === "boolean" && targetCls.kind === "number" && lang === "py") return true;
    if (argCls.kind === targetCls.kind) {
        if (argCls.kind === "function") {
            if (lang === "ts" && argCls.isGenericCallable && targetCls.hasSignature) return false;
            return true;
        }
        if (argCls.kind !== "nominal") return true;
        if (argCls.name === targetCls.name) return true;
        // In TS/JS structural typing, two nominal types may overlap; in Go, target might be an interface.
        if (lang === "ts" || lang === "js" || lang === "py" || lang === "luau") return true;
        if (lang === "go") return !targetCls.isPointer;
        // In Rust, two distinct concrete qualified/named types (e.g. MyType vs std::net::Ipv6Addr) never match.
        return !(targetCls.isQualified || argCls.isQualified);
    }
    // Distinct categories: check safe language-specific overlaps.
    // Object literal can satisfy a nominal/map/record type in TS/Luau/Go/Python.
    if (argCls.kind === "object" && (targetCls.kind === "nominal" || targetCls.kind === "map")) return true;
    if (argCls.kind === "map" && targetCls.kind === "object") return true;
    // In Go, channels and primitives cannot implement non-empty named interfaces like `http.Handler`,
    // while `func` literals can satisfy named function types like `http.HandlerFunc`.
    if (
        lang === "go" &&
        targetCls.kind === "nominal" &&
        !targetCls.isPointer &&
        !/^(?:channel|number|string|boolean|void)$/.test(argCls.kind)
    )
        return true;
    // In Python, a nominal type name (e.g. a TypeVar `T_route` or callable protocol/class with `__call__`)
    // may be callable; only concrete non-callable built-in primitives are provably non-callable.
    if (lang === "py" && argCls.kind === "nominal" && targetCls.kind === "function") return true;
    // In TS, generic `Function` cannot satisfy a specific function type alias or signature.
    if (
        lang === "ts" &&
        argCls.kind === "function" &&
        argCls.isGenericCallable &&
        targetCls.kind === "function" &&
        targetCls.hasSignature
    )
        return false;
    // In TS, nominal could be an alias/interface for object/function/list/map (unless we resolved it).
    if (lang === "ts" && targetCls.kind === "nominal" && argCls.kind !== "symbol") return true;
    // In Luau, nominal could alias a table/object or function.
    if (lang === "luau" && targetCls.kind === "nominal") return true;
    // In Python, nominal could be a protocol/alias.
    if (lang === "py" && targetCls.kind === "nominal") return true;
    return false;
}

/**
 * True when an argument with classified type `argCls` fitted `wasCls` and is PROVABLY incompatible with `isCls`.
 */
export function isArgTypeBroken(argCls, wasCls, isCls, lang) {
    if (!argCls || !wasCls || !isCls) return false;
    if (argCls.kind === "open" || isCls.kind === "open") return false;
    if (wasCls.raw === isCls.raw) return false;
    // In Rust, passing `&expr` (`isRef: true`) to a parameter that changed from `&T` to an owned non-ref type never compiles.
    if (lang === "rs" && argCls.isRef && wasCls.isRef && !isCls.isRef) return true;
    // Never warn if the new type widens to include the old type.
    if (isCls.kind === "union" && isCls.members.some((m) => m.raw === wasCls.raw || fitsCategory(wasCls, m, lang)))
        return false;
    if (isCls.kind === "option" && isCls.inner && fitsCategory(wasCls, isCls.inner, lang)) return false;
    // The argument must plausibly fit the old type and surely fail the new type.
    return fitsCategory(argCls, wasCls, lang) && !fitsCategory(argCls, isCls, lang);
}

/** The kind of a literal or constructor expression, or null. */
export function literalKindOf(node) {
    if (!node) return null;
    if (/^unary_/.test(node.type)) return literalKindOf(node.namedChildren[0]) === "number" ? "number" : null;
    if (/^[bB][rR]?["']|^[rR][bB]/.test(node.text)) return null;
    return keyFor(LITERALS, node.type);
}

/** Finds the enclosing function/method/closure node around `node`. */
function enclosingFunction(node) {
    for (let at = node?.parent; at; at = at.parent) {
        if (
            /^(?:function|method|arrow|func|closure)_(?:declaration|definition|item|expression|literal)$|^method_definition$/.test(
                at.type,
            )
        )
            return at;
    }
    return null;
}

/** Finds an explicit type annotation (or literal/call initializer) for identifier `name` visible at `callNode`. */
function lookupLocalType(name, callNode, lang, callerRoot, ctx = null) {
    if (!name || !callNode) return null;
    const isMatchParam = (param) => {
        if (param.type === "parameter_declaration") {
            const names = param.childrenForFieldName("name");
            if (names.some((n) => n.text === name)) return field(param, "type");
            return null;
        }
        const pName =
            field(param, "pattern")?.text?.replace(/^(?:\.\.\.|mut\s+)/, "") ??
            field(param, "name")?.text ??
            param.namedChildren[0]?.text;
        if (pName !== name) return null;
        return field(param, "type") ?? (lang === "luau" ? param.namedChildren[1] : null);
    };

    // Walk up scopes: check local variable declarations before `callNode`, and function parameters.
    for (let scope = callNode.parent; scope; scope = scope.parent) {
        const params = field(scope, "parameters") ?? field(scope, "parameter");
        if (params) {
            const list = params.type === "identifier" ? [params] : named(params);
            for (const p of list) {
                const t = isMatchParam(p);
                if (t) return classifyType(t, lang, callerRoot);
            }
        }
        if (/^(?:statement_block|block|statement_list|chunk|program|source_file|module)$/.test(scope.type)) {
            for (const stmt of scope.namedChildren) {
                if (stmt.startIndex >= callNode.startIndex) break;
                const found = declTypeInStatement(stmt, name, lang, callerRoot, ctx);
                if (found) return found;
            }
        }
    }
    if (lang === "ts") {
        const contextual = contextualTsVarType(name, callNode, callerRoot, classifyType);
        if (contextual) return contextual;
    }
    return null;
}

/** Extracts an explicit type annotation or literal/call initializer type for `name` from a statement node. */
function declTypeInStatement(stmt, name, lang, root, ctx = null) {
    // TS/JS: `const x: T = ...` or `let x: T`
    if (
        stmt.type === "lexical_declaration" ||
        stmt.type === "variable_declaration" ||
        stmt.type === "export_statement"
    ) {
        const inner = stmt.type === "export_statement" ? stmt.namedChildren[0] : stmt;
        if (!inner) return null;
        for (const decl of inner.namedChildren) {
            if (decl.type !== "variable_declarator") continue;
            if (field(decl, "name")?.text !== name) continue;
            const t = field(decl, "type");
            if (t) return classifyType(t, lang, root);
            const v = field(decl, "value");
            return v ? exprType(v, lang, root, ctx) : null;
        }
    }
    // Rust: `let x: T = ...;` or `let x = lit;` or `let (mut a, mut b) = (e1, e2);`
    if (stmt.type === "let_declaration") {
        const patNode = field(stmt, "pattern");
        const pat = patNode?.text?.replace(/^mut\s+/, "");
        if (pat === name) {
            const t = field(stmt, "type");
            if (t) return classifyType(t, lang, root);
            const v = field(stmt, "value");
            return v ? exprType(v, lang, root, ctx) : null;
        }
        if (patNode?.type === "tuple_pattern") {
            const valNode = field(stmt, "value");
            if (valNode?.type === "tuple_expression") {
                const idx = patNode.namedChildren.findIndex((p) => p.text.replace(/^mut\s+/, "").trim() === name);
                if (idx >= 0 && valNode.namedChildren[idx]) {
                    return exprType(valNode.namedChildren[idx], lang, root, ctx);
                }
            }
        }
        return null;
    }
    // Go: `var x T = ...` or `x := lit`
    if (stmt.type === "var_declaration") {
        for (const spec of stmt.namedChildren) {
            if (spec.type !== "var_spec") continue;
            if (field(spec, "name")?.text !== name) continue;
            const t = field(spec, "type");
            if (t) return classifyType(t, lang, root);
        }
    }
    if (stmt.type === "short_var_declaration") {
        const lhs = field(stmt, "left")?.namedChildren ?? [];
        const rhs = field(stmt, "right")?.namedChildren ?? [];
        const idx = lhs.findIndex((n) => n.text === name);
        if (idx >= 0 && rhs[idx]) return exprType(rhs[idx], lang, root, ctx);
    }
    // Luau: `local x: T = ...` or `local x = { ... }`
    if (stmt.type === "variable_declaration") {
        const assign = stmt.namedChildren[0];
        if (assign?.type === "assignment_statement") {
            const vars = assign.namedChildren[0]?.namedChildren ?? [];
            const vals = assign.namedChildren[1]?.namedChildren ?? [];
            for (let i = 0; i < vars.length; i++) {
                const v = vars[i];
                const vName = v.type === "identifier" ? v.text : v.namedChildren[0]?.text;
                if (vName !== name) continue;
                const ann = v.namedChildren[1];
                if (ann) return classifyType(ann, lang, root);
                if (vals[i]) return exprType(vals[i], lang, root, ctx);
            }
        }
    }
    // Python: `x: T = ...` or `x = lit`
    if (stmt.type === "expression_statement" && stmt.namedChildren[0]?.type === "assignment") {
        const asgn = stmt.namedChildren[0];
        if (field(asgn, "left")?.text === name) {
            const t = field(asgn, "type");
            if (t) return classifyType(t, lang, root);
            const r = field(asgn, "right");
            return r ? exprType(r, lang, root, ctx) : null;
        }
    }
    return null;
}

/** Caches same-file Rust struct field type AST nodes: `Map<structName, Map<fieldName, typeNode>>`. */
const RUST_STRUCT_FIELDS = new WeakMap();
function rustStructFieldType(fieldName, node, root) {
    if (!fieldName || !node || !root) return null;
    let structName = null;
    for (let at = node.parent; at; at = at.parent) {
        if (at.type === "impl_item") {
            structName = field(at, "type")?.text?.replace(/<.*$/, "").split("::").at(-1) ?? null;
            break;
        }
    }
    if (!structName) return null;
    if (!RUST_STRUCT_FIELDS.has(root)) {
        const structs = new Map();
        const visit = (n) => {
            if (n.type === "struct_item") {
                const name = field(n, "name")?.text;
                const body = field(n, "body");
                if (name && body) {
                    const fields = new Map();
                    for (const child of body.namedChildren) {
                        if (child.type !== "field_declaration") continue;
                        const fn = field(child, "name")?.text;
                        const ft = field(child, "type");
                        if (fn && ft) fields.set(fn, ft);
                    }
                    structs.set(name, fields);
                }
                return;
            }
            if (n === root || n.type === "mod_item" || n.type === "declaration_list") {
                for (const c of n.namedChildren) visit(c);
            }
        };
        visit(root);
        RUST_STRUCT_FIELDS.set(root, structs);
    }
    const ft = RUST_STRUCT_FIELDS.get(root)?.get(structName)?.get(fieldName);
    return ft ? classifyType(ft, "rs", root) : null;
}

/** Classifies a simple expression node (literal, constructor, cast, unary ref, call) without scope lookup. */
function exprType(node, lang, root, ctx = null) {
    if (!node) return null;
    // Explicit casts: `x as T` (TS), `x :: T` (Luau)
    if (node.type === "as_expression" || node.type === "type_cast_expression") {
        const castT = node.namedChildren.at(-1);
        return classifyType(castT, lang, root);
    }
    if (node.type === "parenthesized_expression") return exprType(node.namedChildren[0], lang, root, ctx);
    // Rust polymorphic conversions `.into()` / `.parse()`
    if (lang === "rs" && /\.(?:into|parse)\s*\(/.test(node.text)) return { kind: "open", raw: node.text };
    // Rust `None`, `Some(x)`, `Ok(x)`, `Err(x)`, `TypeName::Variant`, `self.field`, `expr.clone()`
    if (lang === "rs") {
        if (node.type === "identifier" && node.text === "None")
            return { kind: "option", inner: null, nullable: true, raw: "None" };
        if (node.type === "scoped_identifier") {
            const path = field(node, "path")?.text ?? "";
            if (/^[A-Z][A-Za-z0-9_]*$/.test(path) && path !== "Self")
                return { kind: "nominal", name: path, raw: path, isPointer: false, isQualified: false };
        }
        if (node.type === "field_expression" && field(node, "value")?.text === "self") {
            const ft = rustStructFieldType(field(node, "field")?.text, node, root);
            if (ft) return ft;
        }
        if (node.type === "call_expression") {
            const fn = field(node, "function");
            const args = field(node, "arguments")?.namedChildren ?? [];
            if (fn?.type === "field_expression" && field(fn, "field")?.text === "clone" && args.length === 0) {
                const recv = field(fn, "value");
                if (recv) return typeOfArg(recv, node, lang, root, ctx);
            }
            if (fn?.text === "Some")
                return { kind: "option", inner: exprType(args[0], lang, root, ctx), nullable: true, raw: "Option" };
            if (fn?.text === "Ok" || fn?.text === "Err") return { kind: "result", raw: "Result" };
            if (fn?.type === "scoped_identifier") {
                const path = field(fn, "path")?.text ?? "";
                if (/^[A-Z][A-Za-z0-9_]*$/.test(path) && path !== "Self")
                    return { kind: "nominal", name: path, raw: path, isPointer: false, isQualified: false };
            }
        }
    }
    // `nil` / `null` / `undefined` / `None`
    if (/^(?:nil|null|undefined|None)$/.test(node.text)) return { kind: "void", raw: node.text };
    const lit = literalKindOf(node);
    if (lit) return { kind: lit, raw: lit };
    if (node.type === "struct_expression" || node.type === "composite_literal") {
        const t = field(node, "name") ?? field(node, "type");
        if (t) return classifyType(t, lang, root);
        return { kind: "object", raw: "object" };
    }
    // Go `http.HandlerFunc(...)` -> nominal
    if (lang === "go" && node.type === "call_expression") {
        const fn = field(node, "function")?.text ?? "";
        if (fn.endsWith(".Context")) return { kind: "nominal", name: "Context", raw: "context.Context" };
        if (fn === "http.HandlerFunc") return { kind: "nominal", name: "HandlerFunc", raw: "http.HandlerFunc" };
    }
    // Call expression whose target return type is known in the project (e.g. `self.line_term.as_byte() -> u8`).
    if (ctx?.returnTypeOfCall && /^(?:call|call_expression|function_call)$/.test(node.type)) {
        const retCls = ctx.returnTypeOfCall(node);
        if (retCls) return retCls;
    }
    // Rust `&x` / `&mut x` or Go `&x`
    if (node.type === "reference_expression" || (node.type === "unary_expression" && node.text.startsWith("&"))) {
        const inner = node.namedChildren.at(-1);
        const sub = inner ? exprType(inner, lang, root, ctx) : null;
        if (lang === "rs") return sub ? { ...sub, isRef: true } : { kind: "ref", raw: "&", isRef: true };
        return sub;
    }
    return null;
}

/** Infers the static type classification of a call argument `arg` in `callerRoot`. */
export function typeOfArg(arg, callNode, lang, callerRoot, ctx = null) {
    // Rust `&ident` or `&mut ident`: preserve `isRef: true` even when inner identifier's type is known or unknown.
    if (lang === "rs" && arg?.type === "reference_expression") {
        const inner = arg.namedChildren.at(-1);
        const sub =
            inner?.type === "identifier"
                ? lookupLocalType(inner.text, callNode, lang, callerRoot, ctx)
                : exprType(inner, lang, callerRoot, ctx);
        return sub ? { ...sub, isRef: true } : { kind: "ref", raw: "&", isRef: true };
    }
    const direct = exprType(arg, lang, callerRoot, ctx);
    if (direct) return direct;
    if (arg?.type === "identifier") return lookupLocalType(arg.text, callNode, lang, callerRoot, ctx);
    if (lang === "ts" && arg?.type === "member_expression") {
        const memType = tsMemberArgType(arg, callNode, callerRoot, classifyType);
        if (memType) return memType;
    }
    if (arg?.type === "unary_expression" && arg.text.startsWith("&")) {
        const inner = arg.namedChildren.at(-1);
        if (inner?.type === "identifier") return lookupLocalType(inner.text, callNode, lang, callerRoot, ctx);
    }
    return null;
}

/** True when a return type change `wasRet -> isRet` is provably breaking for consumers of `wasRet`. */
function returnTypeBreakInfo(wasNode, isNode, lang, beforeRoot, afterRoot) {
    if (!wasNode || !isNode) return null;
    const was = classifyType(wasNode, lang, beforeRoot);
    const is = classifyType(isNode, lang, afterRoot);
    if (!was || !is || was.raw === is.raw) return null;
    if (was.kind === "open" || is.kind === "open") return null;
    // Becoming nullable (`string` -> `string | undefined`) breaks unguarded direct `.prop` access.
    const becameNullable = !was.nullable && is.nullable && fitsCategory(was, { ...is, nullable: false }, lang);
    if (becameNullable) return { was, is, becameNullable: true, incompatible: false };
    // Record/Map value type becoming nullable (`Record<K, V>` -> `Record<K, V | undefined>`).
    if (
        lang === "ts" &&
        was.kind === "map" &&
        is.kind === "map" &&
        was.valueType &&
        is.valueType &&
        !was.valueType.nullable &&
        is.valueType.nullable
    ) {
        return { was, is, becameNullable: false, valueBecameNullable: true, incompatible: false };
    }
    // Shrinking a fixed-arity tuple (TS `[A, B, C]` -> `[A, B]`, Rust `(A, B)` -> `(A,)`) or Luau multi-return
    // `(string, number, number)` -> single value `thread` breaks callers unpacking more elements than returned.
    if (was.isTuple && !was.hasRest) {
        if (is.isTuple && !is.hasRest && is.tupleLen < was.tupleLen) {
            return { was, is, becameNullable: false, incompatible: false, shrunkTuple: is.tupleLen };
        }
        if (!is.isTuple && lang === "luau" && was.tupleLen > 1 && is.kind !== "open") {
            return { was, is, becameNullable: false, incompatible: !fitsCategory(is, was, lang), shrunkTuple: 1 };
        }
    }
    // Check if `is` is strictly incompatible with `was`.
    const incompatible = !fitsCategory(is, was, lang);
    if (!incompatible) return null;
    return { was, is, becameNullable: false, incompatible: true };
}

/** Scans subsequent statements in `block` for synchronous/incompatible uses of local variable `varName`. */
function localUsedInBlock(varName, declStmt, checkUse) {
    const block = declStmt?.parent;
    if (!block) return false;
    const kids = block.namedChildren;
    const startIdx = kids.findIndex((c) => c.id === declStmt.id);
    if (startIdx < 0) return false;
    const visit = (node) => {
        if (!node) return false;
        if (node.type === "identifier" && node.text === varName) {
            if (checkUse(node)) return true;
        }
        // Do not descend into nested function definitions/expressions that might shadow `varName`.
        if (
            /^(?:(?:async_)?(?:function|method|arrow|closure)_(?:declaration|definition|expression|item|literal)|func_literal|lambda)$/.test(
                node.type,
            )
        )
            return false;
        for (const c of node.namedChildren) if (visit(c)) return true;
        return false;
    };
    for (let i = startIdx + 1; i < Math.min(kids.length, startIdx + 120); i++) {
        if (visit(kids[i])) return true;
    }
    return false;
}

/** Finds the enclosing statement and declared local variable name when `callNode` initializes a local variable. */
function assignedLocalOf(callNode) {
    let at = callNode;
    while (at.parent?.type === "parenthesized_expression" || at.parent?.type === "expression_list") at = at.parent;
    const { parent } = at;
    if (!parent) return null;
    if (parent.type === "variable_declarator" && field(parent, "name")?.type === "identifier") {
        return { name: field(parent, "name").text, stmt: parent.parent };
    }
    if (parent.type === "let_declaration" && field(parent, "pattern")?.type === "identifier") {
        return { name: field(parent, "pattern").text, stmt: parent };
    }
    if (parent.type === "short_var_declaration") {
        const lhs = field(parent, "left")?.namedChildren ?? [];
        const rhs = field(parent, "right")?.namedChildren ?? [];
        const idx = rhs.findIndex((n) => n.id === callNode.id);
        if (idx >= 0 && lhs[idx]?.type === "identifier") return { name: lhs[idx].text, stmt: parent };
    }
    if (parent.type === "assignment_statement") {
        const vars = parent.namedChildren[0]?.namedChildren ?? [];
        const vals = parent.namedChildren[1]?.namedChildren ?? [];
        const idx = vals.findIndex((n) => n.id === callNode.id);
        const v = vars[idx];
        const vName = v?.type === "identifier" ? v.text : v?.namedChildren?.[0]?.text;
        if (vName)
            return { name: vName, stmt: parent.parent?.type === "variable_declaration" ? parent.parent : parent };
    }
    if (parent.type === "assignment" && field(parent, "left")?.type === "identifier") {
        return { name: field(parent, "left").text, stmt: parent.parent };
    }
    return null;
}

/** True when `node` is a direct member/method/field access receiver (`node.prop` or `node:method()`). */
function isMemberReceiver(node, lang) {
    const { parent } = node;
    if (!parent) return false;
    if (parent.type === "member_expression") {
        const isOpt = parent.children.some((c) => c.type === "optional_chain");
        return !isOpt && field(parent, "object")?.id === node.id;
    }
    if (parent.type === "field_expression" && lang === "rs") {
        return field(parent, "value")?.id === node.id;
    }
    if (parent.type === "selector_expression" && lang === "go") {
        return field(parent, "operand")?.id === node.id;
    }
    if (parent.type === "dot_index_expression" || parent.type === "method_index_expression") {
        return (field(parent, "table") ?? parent.namedChildren[0])?.id === node.id;
    }
    if (parent.type === "attribute") {
        return field(parent, "object")?.id === node.id;
    }
    return false;
}

/** True when `is` lacks properties/methods (or cannot have member access that `was` had). */
function lacksMembers(was, is, lang) {
    if (
        is.kind === "symbol" ||
        is.kind === "channel" ||
        is.kind === "thread" ||
        is.kind === "buffer" ||
        is.kind === "void"
    )
        return true;
    // Wrapping a non-Result into `Result` (e.g. `&mut Builder -> crate::Result<&mut Builder>`) breaks chained methods!
    if (is.kind === "result" && was.kind !== "result") return true;
    // `Option<T>` -> concrete unrelated type, or struct/object -> primitive.
    if ((is.kind === "number" || is.kind === "boolean") && was.kind !== "number" && was.kind !== "boolean") return true;
    if (lang === "rs" && is.kind === "nominal" && is.isQualified && was.kind !== is.kind) return true;
    return false;
}

/** Checks Rust `?`, `if let`/`match`, and arithmetic/comparison operators on a changed return value. */
function isIncompatibleOpReturnUse(at, parent, { was, is }, lang, callerRoot) {
    if (parent.type === "try_expression" && is.kind !== "result" && is.kind !== "option") return true;
    if (parent.type === "let_condition" && /\b(?:Some|Ok|Err)\b/.test(parent.text)) {
        if (is.kind !== "option" && is.kind !== "result") return true;
    }
    if (parent.type === "match_expression" && field(parent, "value")?.id === at.id) {
        const bodyText = field(parent, "body")?.text ?? "";
        if (/\b(?:Ok|Err)\s*\(/.test(bodyText) && is.kind !== "result") return true;
        if (/\bSome\s*\(/.test(bodyText) && is.kind !== "option") return true;
    }
    if (
        parent.type === "binary_expression" ||
        parent.type === "compound_assignment_expr" ||
        parent.type === "augmented_assignment"
    ) {
        const op = field(parent, "operator")?.text ?? "";
        if (/^(?:[-+*/%]|\+=|-=|\*=|\/=|<|<=|>|>=)$/.test(op)) {
            if (was.kind === "number" && is.kind !== "number") return true;
            if (was.kind === "string" && op === "+" && is.kind !== "string" && is.kind !== "number") return true;
        }
        if (/^(?:==|!=|===|!==)$/.test(op)) {
            const other = parent.namedChildren.find((c) => c.id !== at.id);
            const otherType = other ? exprType(other, lang, callerRoot) : null;
            if (otherType && fitsCategory(otherType, was, lang) && !fitsCategory(otherType, is, lang)) return true;
        }
    }
    return (
        parent.type === "expression_list" &&
        parent.parent?.type === "update_statement" &&
        was.kind === "number" &&
        is.kind !== "number"
    );
}

/** True when a classified type is provably NOT callable in `lang` (concrete primitives / non-callable containers). */
function isProvablyNonCallable(cls, lang) {
    if (!cls) return false;
    if (cls.kind === "union") return cls.members.every((m) => isProvablyNonCallable(m, lang));
    if (/^(?:number|string|boolean|bytes|char|void|symbol|channel|thread|buffer|list|map)$/.test(cls.kind)) return true;
    return lang !== "py" && cls.kind !== "function" && cls.kind !== "open" && cls.kind !== "nominal";
}

/** Checks direct call, Python decorator, iteration, indexing, and destructuring on a changed return value. */
function isIncompatibleAccessReturnUse(at, parent, { is }, lang) {
    if (
        (parent.type === "call" || parent.type === "call_expression" || parent.type === "function_call") &&
        (field(parent, "function")?.id === at.id || field(parent, "name")?.id === at.id)
    ) {
        if (isProvablyNonCallable(is, lang)) return true;
    }
    if (parent.type === "decorator" && isProvablyNonCallable(is, lang)) return true;
    if (
        (parent.type === "for_in_statement" || parent.type === "for_of_statement" || parent.type === "for_statement") &&
        field(parent, "right")?.id === at.id &&
        /^(?:symbol|thread|buffer|number|boolean|void)$/.test(is.kind)
    )
        return true;
    if (
        (parent.type === "subscript_expression" || parent.type === "index_expression") &&
        (field(parent, "object")?.id === at.id || field(parent, "value")?.id === at.id) &&
        /^(?:symbol|thread|buffer|number|boolean|channel|void)$/.test(is.kind)
    )
        return true;
    return (
        parent.type === "variable_declarator" &&
        /^(?:array|object)_pattern$/.test(field(parent, "name")?.type) &&
        /^(?:symbol|thread|buffer|number|boolean|channel|void)$/.test(is.kind)
    );
}

/** True when `node` is an implicit tail return expression (Rust final block expr without `;`, or TS arrow body). */
function isImplicitTailReturn(node, lang) {
    if (!node?.parent) return false;
    const { parent } = node;
    if ((lang === "ts" || lang === "js") && parent.type === "arrow_function" && field(parent, "body")?.id === node.id) {
        return true;
    }
    if (lang !== "rs") return false;
    if (parent.type === "block") {
        const lastNonComment = parent.namedChildren.findLast((c) => !/comment/.test(c.type));
        if (lastNonComment?.id !== node.id) return false;
        const owner = parent.parent;
        if (!owner) return false;
        if (owner.type === "function_item" || owner.type === "closure_expression") return true;
        if (owner.type === "if_expression" || owner.type === "else_clause" || owner.type === "match_arm") {
            return isImplicitTailReturn(owner, lang);
        }
    }
    if (parent.type === "else_clause" || parent.type === "match_arm") {
        return isImplicitTailReturn(parent, lang);
    }
    if (parent.type === "match_block" && parent.parent?.type === "match_expression") {
        return isImplicitTailReturn(parent.parent, lang);
    }
    return false;
}

/** Checks typed assignments, typed returns, and outer call argument expectations on a changed return value. */
function isIncompatibleFlowReturnUse(at, parent, { was, is }, lang, callerRoot, ctx) {
    const mismatches = (targetCls) =>
        Boolean(targetCls && fitsCategory(was, targetCls, lang) && !fitsCategory(is, targetCls, lang));
    if (parent.type === "variable_declarator" || parent.type === "let_declaration") {
        const ann = field(parent, "type");
        if (ann && mismatches(classifyType(ann, lang, callerRoot))) return true;
    }
    if (parent.type === "assignment_expression" && field(parent, "right")?.id === at.id) {
        const lhs = field(parent, "left");
        if (lhs?.type === "identifier" && mismatches(lookupLocalType(lhs.text, at, lang, callerRoot))) return true;
    }
    const inReturn =
        parent.type === "return_statement" ||
        (parent.type === "expression_list" && parent.parent?.type === "return_statement") ||
        isImplicitTailReturn(at, lang);
    if (inReturn) {
        const enc = enclosingFunction(at);
        const encRet = enc && returnTypeOf(enc, ctx?.callerPath);
        if (encRet && mismatches(classifyType(encRet, lang, callerRoot))) return true;
    }
    const argList =
        parent.type === "arguments" || parent.type === "argument_list"
            ? parent
            : parent.type === "expression_list" && parent.parent?.type === "arguments"
              ? parent.parent
              : null;
    if (!argList) return false;
    const outerCall = argList.parent;
    const idx = argList.namedChildren.findIndex((c) => c.id === at.id);
    if (!outerCall || idx < 0) return false;
    const outerFnText =
        (field(outerCall, "function") ?? field(outerCall, "constructor") ?? outerCall.namedChildren[0])?.text ?? "";
    if (lang === "rs" && /^assert_(?:eq|ne)[!ǃ]$/.test(outerFnText)) {
        const sib = argList.namedChildren.find((c) => c.id !== at.id);
        const sibCls = sib ? exprType(sib, lang, callerRoot, ctx) : null;
        if (sibCls && fitsCategory(sibCls, was, lang) && !fitsCategory(sibCls, is, lang)) return true;
    }
    if (outerCall.type === "new_expression" && outerFnText === "Response" && idx === 0 && is.kind === "symbol")
        return true;
    return Boolean(ctx?.paramTypeAt && mismatches(ctx.paramTypeAt(outerCall, idx)));
}

/** Checks destructuring / multi-return unpacking against a shrunk tuple return type. */
function isShrunkTupleReturnUse(at, parent, info, lang) {
    if (!info.shrunkTuple) return false;
    const maxLen = info.shrunkTuple;
    if (parent.type === "variable_declarator") {
        const pat = field(parent, "name");
        if (pat?.type === "array_pattern") {
            const nonRest = pat.namedChildren.filter((c) => !/rest/.test(c.type)).length;
            return nonRest > maxLen;
        }
    }
    if (lang === "luau" && parent.type === "expression_list" && parent.parent?.type === "assignment_statement") {
        const asgn = parent.parent;
        const vars = asgn.namedChildren[0]?.namedChildren ?? [];
        const vals = asgn.namedChildren[1]?.namedChildren ?? [];
        if (vals.at(-1)?.id === at.id) return vars.length - (vals.length - 1) > maxLen;
    }
    if (lang === "rs" && parent.type === "let_declaration") {
        const pat = field(parent, "pattern");
        if (pat?.type === "tuple_pattern") return pat.namedChildren.length > maxLen;
    }
    if (lang === "py" && parent.type === "assignment") {
        const left = field(parent, "left");
        if (left?.type === "pattern_list" || left?.type === "tuple_pattern") {
            const nonStar = left.namedChildren.filter((c) => c.type !== "list_splat_pattern").length;
            return nonStar > maxLen;
        }
    }
    return false;
}

/** True when `node` is consumed in a way incompatible with the new return type `info`. */
function isIncompatibleReturnUse(node, info, lang, callerRoot, ctx) {
    let at = node;
    while (at.parent?.type === "parenthesized_expression") at = at.parent;
    const { parent } = at;
    if (!parent) return false;
    if (isShrunkTupleReturnUse(at, parent, info, lang)) return true;
    if (!info.incompatible && !info.becameNullable) return false;
    const { was, is, becameNullable } = info;

    if (isMemberReceiver(at, lang)) {
        if (becameNullable || lacksMembers(was, is, lang)) return true;
        if (lang === "rs" && is.kind === "nominal" && is.isQualified && is.name !== was.name) return true;
    }
    if (becameNullable) return false;
    return (
        isIncompatibleOpReturnUse(at, parent, info, lang, callerRoot) ||
        isIncompatibleAccessReturnUse(at, parent, info, lang) ||
        isIncompatibleFlowReturnUse(at, parent, info, lang, callerRoot, ctx)
    );
}

/**
 * Checks whether a return-type change from `before.returnType` to `now.returnType` breaks `call`.
 * Returns a human-readable break reason string, or null.
 */
export function wrongReturnUse(before, now, call, lang, callerRoot, ctx) {
    const info = returnTypeBreakInfo(before.returnType, now.returnType, lang, before.root, now.root);
    if (info) {
        const reason = info.becameNullable
            ? `may return ${info.is.raw} now`
            : `returns ${info.is.raw}, not ${info.was.raw}`;
        if (info.valueBecameNullable) {
            if (isRecordValueNullableBroken(call.node)) return reason;
            return null;
        }
        if (isIncompatibleReturnUse(call.node, info, lang, callerRoot, ctx)) return reason;
        const local = assignedLocalOf(call.node);
        if (local) {
            if (info.becameNullable) {
                if (lang === "ts" && hasUnguardedNullableUse(local.name, local.stmt)) return reason;
            } else if (
                localUsedInBlock(local.name, local.stmt, (useNode) =>
                    isIncompatibleReturnUse(useNode, info, lang, callerRoot, ctx),
                )
            ) {
                return reason;
            }
        }
        return null;
    }
    if (lang === "ts") return wrongUnionWideningReturn(before, now, call);
    return null;
}

/**
 * Enhanced synchronous-use check for `make it async` across TS/JS, Python, and Rust.
 * Returns true when `call.node` is clearly used synchronously (not awaited, not `.then(...)`,
 * not passed to `Promise.*`, not returned from an `async`/Promise-returning function).
 */
export function isUsedSynchronously(call, lang, callerPath) {
    let at = call.node;
    while (at.parent?.type === "parenthesized_expression") at = at.parent;
    const { parent } = at;
    if (!parent) return false;
    // Explicitly awaited or chained with Promise/coroutine combinators: safe!
    if (parent.type === "await_expression" || parent.type === "await") return false;

    const isSyncNode = (node) => {
        let cur = node;
        while (cur.parent?.type === "parenthesized_expression") cur = cur.parent;
        const p = cur.parent;
        if (!p || p.type === "await_expression" || p.type === "await") return false;
        switch (p.type) {
            case "member_expression":
                return (
                    field(p, "object")?.id === cur.id &&
                    !/^(?:then|catch|finally)$/.test(field(p, "property")?.text ?? "")
                );
            case "field_expression": // Rust `foo().to_vec()` (`.await` is `await_expression`, not `field_expression`)
                return field(p, "value")?.id === cur.id;
            case "attribute": // Python `foo().bar`
                return (
                    field(p, "object")?.id === cur.id &&
                    !/^(?:send|close|throw)$/.test(field(p, "attribute")?.text ?? "")
                );
            case "call":
            case "call_expression": // Calling the return value immediately: `wrap(f)(1)`
                return field(p, "function")?.id === cur.id;
            case "expression_statement":
                return node.type === "call" || lang === "rs"; // Python & Rust unawaited calls never execute.
            case "try_expression":
            case "binary_expression":
            case "comparison_operator":
            case "not_operator":
            case "unary_expression":
            case "compound_assignment_expr":
            case "augmented_assignment":
            case "subscript":
            case "subscript_expression":
            case "index_expression":
            case "template_substitution":
            case "spread_element":
            case "let_condition":
            case "match_expression":
            case "if_expression":
                return true;
            case "for_statement":
            case "for_in_statement":
            case "for_in_clause":
                return field(p, "right")?.id === cur.id;
            case "if_statement":
            case "while_statement":
                return field(p, "condition")?.id === cur.id || cur.type === "parenthesized_expression";
            case "variable_declarator":
                return /^(?:array|object)_pattern$/.test(field(p, "name")?.type);
            case "arguments": {
                const outer = p.parent;
                const fnText = (field(outer, "function") ?? outer?.namedChildren?.[0])?.text ?? "";
                // Passing a Promise/Future to Promise.*/asyncio.*/spawn/block_on/expect(...).resolves is valid.
                if (/(?:Promise|asyncio|gather|wait|spawn|block_on|join|select|future|Future)\b/.test(fnText))
                    return false;
                if (fnText === "expect") {
                    const prop = field(outer.parent, "property")?.text ?? "";
                    return Boolean(prop) && !/^(?:resolves|rejects)$/.test(prop);
                }
                // In Rust, passing an unawaited Future as a function/macro arg to non-async-runtime calls fails to compile.
                if (lang === "rs") return true;
                return false;
            }
            case "token_tree": // Rust macro call like `assert_eq!(sink.count(), 10)`
                return lang === "rs";
            case "return_statement": {
                const enc = enclosingFunction(cur);
                if (!enc) return false;
                // Returning from an async function or Promise/Future-returning function is valid.
                const header = enc.text.slice(0, (field(enc, "body")?.startIndex ?? enc.endIndex) - enc.startIndex);
                if (/\basync\b|Promise\s*<|Future\b|Coroutine\b|Awaitable\b/.test(header)) return false;
                return Boolean(returnTypeOf(enc, callerPath));
            }
            default:
                return false;
        }
    };

    if (isSyncNode(at)) return true;
    // Single-hop local assignment: `const args = merge(...); args.headers` or `let n = sink.count(); n + 1`
    const local = assignedLocalOf(at);
    if (local) {
        // First ensure `local.name` is NOT awaited or passed to Promise combinators in this block.
        const isAwaited = localUsedInBlock(
            local.name,
            local.stmt,
            (u) =>
                u.parent?.type === "await_expression" ||
                u.parent?.type === "await" ||
                (u.parent?.type === "member_expression" &&
                    /^(?:then|catch|finally)$/.test(field(u.parent, "property")?.text ?? "")),
        );
        if (!isAwaited && localUsedInBlock(local.name, local.stmt, isSyncNode)) return true;
    }
    return false;
}

/**
 * Finds Python class fields whose type annotation newly narrowed to `None` (`field: None = None` where
 * previously untyped or typed as non-`None` / `Optional[...]`). Returns `Map<"ClassName.field", { cls, field }>`.
 */
export function narrowedPythonNoneFields(beforeRoot, afterRoot) {
    const collect = (root) => {
        const map = new Map();
        if (!root) return map;
        const visit = (node, cls = null) => {
            if (node.type === "class_definition") {
                const name = field(node, "name")?.text;
                const body = field(node, "body");
                if (name && body) {
                    for (const stmt of body.namedChildren) {
                        if (stmt.type !== "expression_statement") continue;
                        const asgn = stmt.namedChildren[0];
                        if (asgn?.type !== "assignment") continue;
                        const lhs = field(asgn, "left");
                        if (lhs?.type !== "identifier") continue;
                        const ann = field(asgn, "type")?.text?.trim() ?? null;
                        map.set(`${name}.${lhs.text}`, { cls: name, field: lhs.text, ann });
                    }
                    visit(body, name);
                }
                return;
            }
            for (const c of node.namedChildren) visit(c, cls);
        };
        visit(root);
        return map;
    };
    const oldMap = collect(beforeRoot),
        newMap = collect(afterRoot),
        out = new Map();
    for (const [key, now] of newMap) {
        if (now.ann !== "None") continue;
        const prev = oldMap.get(key);
        if (prev && prev.ann !== "None") out.set(key, { cls: now.cls, field: now.field });
    }
    return out;
}

/** True when Python `callerRoot` has `obj.<field> = <non-None expr>` on `line`. */
export function isPythonNonNoneFieldAssign(callerRoot, line, fieldName) {
    if (!callerRoot || !line || !fieldName) return false;
    let found = false;
    const visit = (node) => {
        if (found) return;
        if (node.startPosition.row + 1 > line || node.endPosition.row + 1 < line) return;
        if (node.type === "assignment" && node.startPosition.row + 1 === line) {
            const lhs = field(node, "left");
            const rhs = field(node, "right");
            if (
                lhs?.type === "attribute" &&
                field(lhs, "attribute")?.text === fieldName &&
                rhs &&
                rhs.text.trim() !== "None"
            ) {
                found = true;
                return;
            }
        }
        for (const c of node.namedChildren) visit(c);
    };
    visit(callerRoot);
    return found;
}

/** True when Python class `clsName` in `root` explicitly annotates `fieldName` with a non-`None` type. */
export function hasExplicitNonNonePythonField(root, clsName, fieldName) {
    if (!root || !clsName || !fieldName) return false;
    let found = false;
    const visit = (node) => {
        if (found) return;
        if (node.type === "class_definition" && field(node, "name")?.text === clsName) {
            const body = field(node, "body");
            for (const stmt of body?.namedChildren ?? []) {
                const asgn = stmt.type === "expression_statement" ? stmt.namedChildren[0] : null;
                if (asgn?.type === "assignment" && field(asgn, "left")?.text === fieldName) {
                    const ann = field(asgn, "type")?.text?.trim();
                    if (ann && ann !== "None") found = true;
                }
            }
            return;
        }
        for (const c of node.namedChildren) visit(c);
    };
    visit(root);
    return found;
}
/**
 * Checks whether passing `fn` as a callback value to an expected function type `expectedFnType`
 * (e.g. Go `func(http.Handler) http.Handler`, TS `(strings: TemplateStringsArray, ...values: T[]) => R`)
 * fitted `before` and no longer fits `now`.
 */
export function wrongCallbackSignature(before, now, expectedFnTypeNode, lang, callerRoot) {
    if (
        !expectedFnTypeNode ||
        (expectedFnTypeNode.type !== "function_type" && expectedFnTypeNode.type !== "call_signature")
    )
        return null;
    const expParamsNode = field(expectedFnTypeNode, "parameters");
    const expRetNode = field(expectedFnTypeNode, "result") ?? field(expectedFnTypeNode, "return_type");
    if (!expParamsNode) return null;
    // Count expected min/max parameters (accounting for TS rest/optional params).
    let expMin = 0,
        expMax = 0,
        expIsOpen = false;
    for (const p of named(expParamsNode)) {
        if (p.type === "parameter_declaration") {
            const n = Math.max(1, p.childrenForFieldName("name").length);
            expMin += n;
            expMax += n;
        } else if (p.type === "variadic_parameter_declaration" || field(p, "pattern")?.type === "rest_pattern") {
            expIsOpen = true;
            expMax = Infinity;
        } else if (p.type === "optional_parameter") {
            expMax++;
        } else {
            expMin++;
            expMax++;
        }
    }
    const oldReq = before.signature.places.filter((p) => !p.isOptional).length;
    const newReq = now.signature.places.filter((p) => !p.isOptional).length;
    const oldMax = before.signature.isOpen ? Infinity : before.signature.places.length;
    const newMax = now.signature.isOpen ? Infinity : now.signature.places.length;
    const fitsBefore =
        expMin >= oldReq && (expIsOpen ? before.signature.isOpen || oldMax === Infinity : expMax <= oldMax);
    const failsNow = expMin < newReq || (expIsOpen ? !now.signature.isOpen && newReq > expMin : expMax > newMax);
    if (fitsBefore && failsNow) {
        return expMin < newReq
            ? `needs ${newReq} argument${newReq === 1 ? "" : "s"}, not ${expMin}`
            : `takes at most ${newMax} argument${newMax === 1 ? "" : "s"}`;
    }
    if (expRetNode && before.returnType && now.returnType) {
        const expRet = classifyType(expRetNode, lang, callerRoot);
        const wasRet = classifyType(before.returnType, lang, before.root);
        const isRet = classifyType(now.returnType, lang, now.root);
        if (expRet && wasRet && isRet && fitsCategory(wasRet, expRet, lang) && !fitsCategory(isRet, expRet, lang)) {
            return `returns ${isRet.raw}, not ${wasRet.raw}`;
        }
    }
    return null;
}
