/**
 * Static type-compatibility, return-type consumption, async-result usage, and callback-signature checks.
 * Designed to stay strictly sound (zero false alarms on harmless edits, widenings, type aliases, or `any`).
 */
import { field, named } from "../graph/types/nodes.js";
import { lastName, resolveCrossFileDecl } from "./project.js";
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
const OPTION_RE = /^(?:(?:std::option::)?Option|(?:(?:t|typing|typing_extensions)\.)?Optional)\b/;
const CALLABLE_RE = /^(?:(?:t|typing|typing_extensions|cabc|collections\.abc)\.)?Callable\b|^Function$/;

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

/** Extracts `[aliasName, targetNode]` from a TS/Rust/Go/Python/Luau type-alias AST node, or null. */
function typeAliasPair(node) {
    const t = node.type;
    if (t === "type_spec") {
        const val = field(node, "type");
        if (val?.type === "struct_type" || val?.type === "interface_type") return null;
        return [field(node, "name")?.text, val];
    }
    if (t === "type_alias_declaration" || t === "type_item" || t === "type_alias")
        return [field(node, "name")?.text, field(node, "value") ?? field(node, "type")];
    if (t === "type_alias_statement" || t === "type_definition" || t === "exported_type_definition") {
        const val = field(node, "type") ?? node.namedChildren.at(-1);
        return val && val !== node.namedChildren[0]
            ? [field(node, "name")?.text ?? node.namedChildren[0]?.text, val]
            : null;
    }
    if (t === "expression_statement" && node.namedChildren[0]?.type === "assignment") {
        const asgn = node.namedChildren[0];
        if (/(?:^|\.)TypeAlias$/.test(field(asgn, "type")?.text ?? ""))
            return [field(asgn, "left")?.text, field(asgn, "right")];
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
        const pair = typeAliasPair(node);
        if (pair?.[0] && pair[1]) map.set(pair[0], pair[1]);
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
function classifyRustSelf(typeNode, lang, root, seen, resolveCtx = null) {
    if (lang !== "rs") return { kind: "open", raw: "Self" };
    for (let at = typeNode.parent; at; at = at.parent) {
        if (at.type === "trait_item") return { kind: "open", raw: "Self" };
        if (at.type === "impl_item") {
            const implType = field(at, "type");
            return implType && implType !== typeNode
                ? classifyType(implType, lang, root, seen, resolveCtx)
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

const PY_TYPING_PREFIX_RE = /^(?:(?:t|typing|typing_extensions|cabc|collections\.abc)\.)?/;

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
    if (lang === "py") {
        const bare = raw.replace(PY_TYPING_PREFIX_RE, "");
        if (/^(?:list|List|set|Set|frozenset|FrozenSet|tuple|Tuple)$/.test(bare)) return { kind: "list", raw };
        if (/^(?:dict|Dict|Mapping|MutableMapping)$/.test(bare)) return { kind: "map", raw };
        if (/^(?:Sequence|MutableSequence)$/.test(bare)) return { kind: "list", isPySequence: true, raw };
        if (/^(?:Iterable|Collection)$/.test(bare)) return { kind: "list", isPyIterable: true, raw };
    }
    return null;
}

/** Extracts generic type-argument AST children across Rust, TS, and Python (skipping Rust lifetimes). */
function genericTypeArgs(node, lang) {
    const ta = field(node, "type_arguments");
    if (ta) return ta.namedChildren.filter((c) => !(lang === "rs" && c.type === "lifetime"));
    if (lang === "py" && node.type === "subscript") return node.namedChildren.slice(1);
    const second = node.namedChildren[1];
    return second?.namedChildren ?? [];
}

/** Counts top-level comma-separated elements inside a Python `tuple[...]` string. */
function countPyTupleElements(raw) {
    const inner = raw.slice(raw.indexOf("[") + 1, raw.lastIndexOf("]"));
    let depth = 0,
        count = inner.trim() ? 1 : 0;
    for (const ch of inner) {
        if (ch === "[" || ch === "(") depth++;
        else if (ch === "]" || ch === ")") depth--;
        else if (ch === "," && depth === 0) count++;
    }
    return count;
}

/** Classifies generic/wrapper types (`Result`, `Option`, `Union`, `Tuple`, `Vec`, `Record`, `Promise`), or returns null. */
function classifyWrapperType(node, raw, lang, root, seen, resolveCtx = null) {
    const firstArg = () => {
        const arg = genericTypeArgs(node, lang)[0];
        return arg ? classifyType(arg, lang, root, seen, resolveCtx) : null;
    };
    if (RESULT_RE.test(raw)) {
        const args = genericTypeArgs(node, lang);
        return {
            kind: "result",
            ok: args[0] ? classifyType(args[0], lang, root, seen, resolveCtx) : null,
            err: args[1] ? classifyType(args[1], lang, root, seen, resolveCtx) : null,
            raw,
        };
    }
    if (OPTION_RE.test(raw)) return { kind: "option", inner: firstArg(), nullable: true, raw };
    if (lang === "py" && /^(?:(?:t|typing|typing_extensions)\.)?Union\s*\[/.test(raw)) {
        const parts = genericTypeArgs(node, lang)
            .map((a) => classifyType(a, lang, root, seen, resolveCtx))
            .filter(Boolean);
        if (!parts.length) return { kind: "open", raw };
        const nonNull = parts.filter((p) => p.kind !== "void" && p.raw !== "None");
        const hasNull = nonNull.length < parts.length;
        if (hasNull && nonNull.length === 1) return { ...nonNull[0], nullable: true, raw };
        return parts.some((p) => p.kind === "open")
            ? { kind: "open", raw }
            : { kind: "union", members: parts, nullable: hasNull, raw };
    }
    if (lang === "py" && /^(?:(?:t|typing|typing_extensions)\.)?[Tt]uple\s*\[/.test(raw) && !raw.includes("..."))
        return { kind: "list", isTuple: true, tupleLen: countPyTupleElements(raw), hasRest: false, raw };
    if (lang === "py") {
        const bare = raw.replace(PY_TYPING_PREFIX_RE, "");
        if (/^(?:List|list|Set|set|FrozenSet|frozenset|Tuple|tuple)\s*\[/.test(bare))
            return { kind: "list", elem: firstArg(), raw };
        if (/^(?:Sequence|MutableSequence)\s*\[/.test(bare))
            return { kind: "list", elem: firstArg(), isPySequence: true, raw };
        if (/^(?:Iterable|Collection)\s*\[/.test(bare))
            return { kind: "list", elem: firstArg(), isPyIterable: true, raw };
        if (/^(?:Dict|dict|Mapping|MutableMapping)\s*\[/.test(bare)) {
            const valArg = genericTypeArgs(node, lang)[1];
            return { kind: "map", valueType: valArg ? classifyType(valArg, lang, root, seen, resolveCtx) : null, raw };
        }
    }
    if (/^(?:Vec|Array|ReadonlyArray|Set|list|Sequence|Iterable)\s*[<[]/.test(raw))
        return { kind: "list", elem: firstArg(), raw };
    if (/^(?:Record|Map|HashMap|BTreeMap|dict|t\.Dict|typing\.Dict)\s*[<[]/.test(raw)) {
        const valArg = genericTypeArgs(node, lang)[1];
        return { kind: "map", valueType: valArg ? classifyType(valArg, lang, root, seen, resolveCtx) : null, raw };
    }
    if (/^Promise\s*</.test(raw)) return { kind: "promise", inner: firstArg(), raw };
    return null;
}

/** Classifies Go `parameter_list` return tuples (`(T1, T2)`) into a `void`/single/`isMultiReturn` descriptor. */
function classifyGoMultiReturn(node, raw, root, seen, resolveCtx) {
    const elemTypes = [];
    for (const p of named(node)) {
        if (p.type !== "parameter_declaration") continue;
        const count = Math.max(1, p.childrenForFieldName("name").length);
        const cls = classifyType(field(p, "type"), "go", root, seen, resolveCtx);
        for (let i = 0; i < count; i++) elemTypes.push(cls);
    }
    if (elemTypes.length === 0) return { kind: "void", raw };
    if (elemTypes.length === 1) return elemTypes[0];
    return {
        kind: "list",
        isTuple: true,
        isMultiReturn: true,
        tupleLen: elemTypes.length,
        elemTypes,
        hasRest: false,
        raw,
    };
}

/** Classifies a TS `literal_type` AST node (`"open"`, `1`, `true`), or null. */
function classifyTsLiteralType(node, raw) {
    const inner = node.namedChildren[0];
    if (inner?.type === "string")
        return { kind: "literal", baseKind: "string", value: inner.text.replace(/^["']|["']$/g, ""), raw };
    if (inner?.type === "number") return { kind: "literal", baseKind: "number", value: inner.text.trim(), raw };
    if (inner?.type === "true" || inner?.type === "false")
        return { kind: "literal", baseKind: "boolean", value: inner.text.trim(), raw };
    return null;
}

/** Classifies a Rust `reference_type` (`&str`, `&[T]`, `&T`). */
function classifyRustRefType(node, raw, root, seen, resolveCtx) {
    if (STRING_RE.test(raw)) return { kind: "string", raw, isRef: true };
    const inner = field(node, "type") ?? node.namedChildren.at(-1);
    if (inner?.type === "slice_type") {
        const elem = inner.namedChildren[0] ? classifyType(inner.namedChildren[0], "rs", root, seen, resolveCtx) : null;
        return { kind: "list", elem, raw, isRef: true };
    }
    const sub = classifyType(inner, "rs", root, seen, resolveCtx);
    return sub ? { ...sub, raw, isRef: true } : { kind: "ref", raw, isRef: true };
}

/** Classifies a union type node (`A | B`, `T | null`, Python `X | None`). */
function classifyUnionType(node, raw, lang, root, seen, resolveCtx) {
    const parts = node.namedChildren.map((c) => classifyType(c, lang, root, seen, resolveCtx)).filter(Boolean);
    const nonNull = parts.filter((p) => p.kind !== "void" && p.raw !== "nil" && p.raw !== "None");
    const hasNull = nonNull.length < parts.length;
    if (hasNull && nonNull.length === 1) return { ...nonNull[0], nullable: true, raw };
    return parts.some((p) => p.kind === "open")
        ? { kind: "open", raw }
        : { kind: "union", members: parts, nullable: hasNull, raw };
}

const SIMPLE_STRUCTURAL_KINDS = {
    channel_type: () => ({ kind: "channel" }),
    map_type: () => ({ kind: "map" }),
    function_type: () => ({ kind: "function", hasSignature: true }),
    object_type: () => ({ kind: "object" }),
    struct_type: () => ({ kind: "object" }),
    unit_type: () => ({ kind: "void" }),
};

/** Classifies AST-level type nodes (`channel_type`, `tuple_type`, `function_type`, unions, refs), or null. */
function classifyStructuralNode(node, raw, lang, root, seen, resolveCtx = null) {
    if (lang === "ts" && node.type === "literal_type") return classifyTsLiteralType(node, raw);
    if (lang === "go" && node.type === "parameter_list")
        return classifyGoMultiReturn(node, raw, root, seen, resolveCtx);
    if (lang === "rs" && node.type === "reference_type") return classifyRustRefType(node, raw, root, seen, resolveCtx);
    if (node.type === "optional_type")
        return {
            kind: "option",
            inner: classifyType(node.namedChildren[0], lang, root, seen, resolveCtx),
            nullable: true,
            raw,
        };
    if (node.type === "union_type" || (node.type === "binary_operator" && raw.includes("|")))
        return classifyUnionType(node, raw, lang, root, seen, resolveCtx);
    if (lang === "ts" && node.type === "intersection_type") {
        const parts = node.namedChildren.map((c) => classifyType(c, lang, root, seen, resolveCtx)).filter(Boolean);
        const prim = parts.find((p) => /^(?:string|number|boolean|symbol|bytes)$/.test(p.kind));
        if (prim) return { ...prim, raw };
    }
    if (node.type === "tuple_type") {
        const elems = node.namedChildren;
        const hasRest = elems.some((c) => /rest|variadic/.test(c.type) || c.text.startsWith("..."));
        const elemTypes = elems.map((c) => classifyType(c, lang, root, seen, resolveCtx));
        return { kind: "list", isTuple: true, tupleLen: elems.length, elemTypes, hasRest, raw };
    }
    if (node.type === "array_type" || node.type === "slice_type") {
        const elemNode = field(node, "element") ?? node.namedChildren[0];
        return { kind: "list", elem: elemNode ? classifyType(elemNode, lang, root, seen, resolveCtx) : null, raw };
    }
    const simple = SIMPLE_STRUCTURAL_KINDS[node.type];
    return simple ? { ...simple(), raw } : null;
}

/** Resolves a named type alias across the current file or imported project files (bounded depth 2). */
function resolveAliasTarget(baseName, raw, lang, root, seen, resolveCtx) {
    if (root && /^[A-Za-z_]\w*$/.test(baseName) && !seen.has(baseName)) {
        const aliasTarget = aliasesIn(root).get(baseName);
        if (aliasTarget) {
            const nextSeen = new Set(seen);
            nextSeen.add(baseName);
            return classifyType(aliasTarget, lang, root, nextSeen, resolveCtx);
        }
    }
    const depth = resolveCtx?.depth ?? 0;
    if (!resolveCtx?.project || !resolveCtx.path || depth >= 2) return null;
    const hit = resolveCrossFileDecl(resolveCtx.project, resolveCtx.path, raw, { isType: true });
    if (!hit?.root) return null;
    const seenKey = `${hit.path}#${hit.name}`;
    if (seen.has(seenKey)) return null;
    const aliasTarget = aliasesIn(hit.root).get(hit.name);
    if (!aliasTarget) return null;
    const nextSeen = new Set(seen);
    nextSeen.add(seenKey);
    return classifyType(aliasTarget, lang, hit.root, nextSeen, {
        project: resolveCtx.project,
        path: hit.path,
        depth: depth + 1,
    });
}

/** True when `node` in `lang` represents an open/unclassifiable type (any, generic type param, TS meta-type, Rust impl/dyn). */
function isOpenTypeNode(node, typeNode, raw, lang) {
    if (!raw || OPEN_NAME_RE.test(raw)) return true;
    if (/^[A-Z][A-Za-z0-9_]*$/.test(raw) && declaredTypeParams(typeNode).has(raw)) return true;
    if (
        lang === "ts" &&
        /^(?:lookup_type|conditional_type|index_type_query|infer_type|mapped_type_clause|template_literal_type)$/.test(
            node.type,
        )
    )
        return true;
    if (lang === "rs" && /^(?:impl|dyn)\s+/.test(raw)) return true;
    return lang === "go" && (raw === "any" || (node.type === "interface_type" && node.namedChildCount === 0));
}

/** Classifies a type AST node into a normalized structural/nominal descriptor. */
export function classifyType(typeNode, lang, root = null, seen = new Set(), resolveCtx = null) {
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
    if (raw === "Self") return classifyRustSelf(typeNode, lang, root, seen, resolveCtx);
    if (isOpenTypeNode(node, typeNode, raw, lang)) return { kind: "open", raw };
    if (lang === "go" && node.type === "interface_type") return { kind: "nominal", name: raw, raw, isPointer: false };

    const builtIn =
        classifyStructuralNode(node, raw, lang, root, seen, resolveCtx) ??
        classifyPrimitiveType(raw, lang) ??
        classifyWrapperType(node, raw, lang, root, seen, resolveCtx);
    if (builtIn) return builtIn;

    const baseName = raw.replace(/^\*/, "").replace(/<.*$/, "").trim();
    const resolved = resolveAliasTarget(baseName, raw, lang, root, seen, resolveCtx);
    if (resolved) return resolved;
    const isPointer = node.type === "pointer_type" || raw.startsWith("*");
    const isQualified = node.type === "scoped_type_identifier" || node.type === "qualified_type" || raw.includes("::");
    return { kind: "nominal", name: baseName.split(/::|\./).at(-1), raw, isPointer, isQualified };
}

/** Checks category fit when `argCls` and `targetCls` share the same `kind`. */
function fitsSameCategory(argCls, targetCls, lang, opts) {
    if (argCls.kind === "function") return !(lang === "ts" && argCls.isGenericCallable && targetCls.hasSignature);
    if (argCls.kind === "result") {
        const okFits = !argCls.ok || !targetCls.ok || fitsCategory(argCls.ok, targetCls.ok, lang, opts);
        const errFits = !argCls.err || !targetCls.err || fitsCategory(argCls.err, targetCls.err, lang, opts);
        return okFits && errFits;
    }
    if (argCls.kind === "promise")
        return !argCls.inner || !targetCls.inner || fitsCategory(argCls.inner, targetCls.inner, lang, opts);
    if (argCls.kind === "list") {
        if (
            argCls.isTuple &&
            targetCls.isTuple &&
            !argCls.hasRest &&
            !targetCls.hasRest &&
            argCls.tupleLen !== targetCls.tupleLen
        )
            return false;
        if (argCls.elemTypes && targetCls.elemTypes && argCls.elemTypes.length === targetCls.elemTypes.length)
            return argCls.elemTypes.every((e, i) => fitsCategory(e, targetCls.elemTypes[i], lang, opts));
        return !argCls.elem || !targetCls.elem || fitsCategory(argCls.elem, targetCls.elem, lang, opts);
    }
    if (argCls.kind !== "nominal" || argCls.name === targetCls.name) return true;
    if (lang === "ts" || lang === "js" || lang === "py" || lang === "luau") return true;
    if (lang === "go") return !targetCls.isPointer;
    if (targetCls.isQualified || argCls.isQualified) return false;
    return !(
        opts?.isConcreteRustNominal &&
        opts.isConcreteRustNominal(argCls.name) &&
        opts.isConcreteRustNominal(targetCls.name)
    );
}

/** Checks safe cross-category overlaps when `argCls.kind !== targetCls.kind`. */
function fitsCrossCategory(argCls, targetCls, lang, opts = null) {
    if (
        argCls.kind === "object" &&
        (targetCls.kind === "map" ||
            (targetCls.kind === "nominal" && !(lang === "py" && opts?.isConcretePyClass?.(targetCls.name))))
    )
        return true;
    if (argCls.kind === "map" && targetCls.kind === "object") return true;
    if (
        lang === "go" &&
        targetCls.kind === "nominal" &&
        !targetCls.isPointer &&
        !/^(?:channel|number|string|boolean|void)$/.test(argCls.kind)
    )
        return true;
    if (lang === "py") {
        if (targetCls.isPySequence && (argCls.kind === "string" || argCls.kind === "bytes")) return true;
        if (targetCls.isPyIterable && /^(?:string|bytes|map|object)$/.test(argCls.kind)) return true;
        if (argCls.kind === "nominal" && targetCls.kind === "function") return true;
        if (targetCls.kind === "nominal") return !opts?.isConcretePyClass?.(targetCls.name);
    }
    if (lang === "ts" && targetCls.kind === "nominal" && argCls.kind !== "symbol") {
        if (argCls.kind === "void" && !targetCls.nullable && opts?.isConcreteTsNominal?.(targetCls.name)) return false;
        return true;
    }
    return lang === "luau" && targetCls.kind === "nominal";
}

/** True when `argCls` could satisfy `targetCls` in `lang` (conservative: returns true when uncertain). */
export function fitsCategory(argCls, targetCls, lang, opts = null) {
    if (!argCls || !targetCls || argCls.kind === "open" || targetCls.kind === "open" || argCls.raw === targetCls.raw)
        return true;
    if (targetCls.kind === "union") return targetCls.members.some((m) => fitsCategory(argCls, m, lang, opts));
    if (argCls.kind === "union") return argCls.members.every((m) => fitsCategory(m, targetCls, lang, opts));
    if (targetCls.kind === "literal") {
        if (argCls.kind === "literal")
            return argCls.baseKind === targetCls.baseKind && argCls.value === targetCls.value;
        return (
            argCls.literalValue !== undefined &&
            argCls.kind === targetCls.baseKind &&
            argCls.literalValue === targetCls.value
        );
    }
    if (argCls.kind === "literal")
        return fitsCategory({ kind: argCls.baseKind, raw: argCls.baseKind }, targetCls, lang, opts);
    if (lang === "go" && argCls.kind === "void" && argCls.raw === "nil")
        return Boolean(targetCls.isPointer) || /^(?:list|map|channel|function|nominal|open)$/.test(targetCls.kind);
    if (targetCls.nullable && argCls.kind === "void") return true;
    if (targetCls.kind === "option") {
        if (argCls.kind === "void") return true;
        if (argCls.kind === "option")
            return !argCls.inner || !targetCls.inner || fitsCategory(argCls.inner, targetCls.inner, lang, opts);
        return fitsCategory(argCls, targetCls.inner, lang, opts);
    }
    if (argCls.kind === "boolean" && targetCls.kind === "number" && lang === "py") return true;
    return argCls.kind === targetCls.kind
        ? fitsSameCategory(argCls, targetCls, lang, opts)
        : fitsCrossCategory(argCls, targetCls, lang, opts);
}

/**
 * True when an argument with classified type `argCls` fitted `wasCls` and is PROVABLY incompatible with `isCls`.
 */
export function isArgTypeBroken(argCls, wasCls, isCls, lang, opts = null) {
    if (!argCls || !wasCls || !isCls) return false;
    if (argCls.kind === "open" || isCls.kind === "open") return false;
    if (wasCls.raw === isCls.raw) return false;
    // In Rust, passing `&expr` (`isRef: true`) to a parameter that changed from `&T` to an owned non-ref type never compiles.
    if (lang === "rs" && argCls.isRef && wasCls.isRef && !isCls.isRef) return true;
    // Never warn if the new type widens to include the old type.
    if (
        isCls.kind === "union" &&
        isCls.members.some((m) => m.raw === wasCls.raw || fitsCategory(wasCls, m, lang, opts))
    )
        return false;
    if (isCls.kind === "option" && isCls.inner && fitsCategory(wasCls, isCls.inner, lang, opts)) return false;
    // The argument must plausibly fit the old type and surely fail the new type.
    return fitsCategory(argCls, wasCls, lang, opts) && !fitsCategory(argCls, isCls, lang, opts);
}

/** The kind of a literal or constructor expression, or null. */
function literalKindOf(node, lang = "") {
    if (!node) return null;
    if (/^unary_/.test(node.type)) return literalKindOf(node.namedChildren[0], lang) === "number" ? "number" : null;
    if (/^(?:[bB][rR]?|[rR][bB])["']/.test(node.text)) return lang === "py" ? "bytes" : null;
    return keyFor(LITERALS, node.type);
}

/** Finds the enclosing function/method/closure node around `node`. */
function enclosingFunction(node) {
    for (let at = node?.parent; at; at = at.parent) {
        if (
            /^(?:function|method|arrow|func|closure)_(?:declaration|definition|item|expression|literal)$|^(?:method_definition|arrow_function)$/.test(
                at.type,
            )
        )
            return at;
    }
    return null;
}

/** Builds a cross-file resolve context `{ project, path, depth: 0 }` from `ctx` for caller-side lookups. */
function callerResolveCtx(ctx) {
    return ctx?.before && ctx?.callerPath ? { project: ctx.before, path: ctx.callerPath, depth: 0 } : null;
}

/** Finds an explicit type annotation (or literal/call initializer) for identifier `name` visible at `callNode`. */
function lookupLocalType(name, callNode, lang, callerRoot, ctx = null) {
    if (!name || !callNode) return null;
    const rCtx = callerResolveCtx(ctx);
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
                if (t) return classifyType(t, lang, callerRoot, new Set(), rCtx);
            }
        }
        if (/^(?:statement_block|block|statement_list|chunk|program|source_file|module)$/.test(scope.type)) {
            for (const stmt of scope.namedChildren) {
                if (stmt.startIndex >= callNode.startIndex) break;
                // Skip the declaration statement that encloses `callNode` itself (e.g. `let x = x.clone();`).
                if (
                    stmt.endIndex >= callNode.endIndex &&
                    /^(?:let_declaration|lexical_declaration|variable_declaration|var_declaration|short_var_declaration|expression_statement|export_statement)$/.test(
                        stmt.type,
                    )
                )
                    continue;
                const found = declTypeInStatement(stmt, name, lang, callerRoot, ctx);
                if (found) return found;
            }
        }
    }
    if (lang === "ts") {
        const contextual = contextualTsVarType(name, callNode, callerRoot, (t, l, r) =>
            classifyType(t, l, r, new Set(), rCtx),
        );
        if (contextual) return contextual;
    }
    return null;
}

/** Extracts an explicit type annotation or literal/call initializer type for `name` from a statement node. */
function declTypeInStatement(stmt, name, lang, root, ctx = null) {
    const rCtx = callerResolveCtx(ctx);
    // TS/JS: `const x: T = ...` or `let x: T`
    if (
        stmt.type === "lexical_declaration" ||
        stmt.type === "variable_declaration" ||
        stmt.type === "export_statement"
    ) {
        const inner = stmt.type === "export_statement" ? stmt.namedChildren[0] : stmt;
        if (!inner) return null;
        const isConst = /^\s*const\b/.test(inner.text ?? "");
        for (const decl of inner.namedChildren) {
            if (decl.type !== "variable_declarator") continue;
            if (field(decl, "name")?.text !== name) continue;
            const t = field(decl, "type");
            if (t) return classifyType(t, lang, root, new Set(), rCtx);
            const v = field(decl, "value");
            const inferred = v ? (exprType(v, lang, root, ctx) ?? ctx?.evalExprType?.(v, stmt) ?? null) : null;
            if (inferred && !isConst && inferred.literalValue !== undefined) {
                const { literalValue: _, ...widened } = inferred;
                return widened;
            }
            return inferred;
        }
    }
    // Rust: `let x: T = ...;` or `let x = lit;` or `let (mut a, mut b) = (e1, e2);`
    if (stmt.type === "let_declaration") {
        const patNode = field(stmt, "pattern");
        const pat = patNode?.text?.replace(/^mut\s+/, "");
        if (pat === name) {
            const t = field(stmt, "type");
            if (t) return classifyType(t, lang, root, new Set(), rCtx);
            const v = field(stmt, "value");
            return v ? (exprType(v, lang, root, ctx) ?? ctx?.evalExprType?.(v, stmt) ?? null) : null;
        }
        if (patNode?.type === "tuple_pattern") {
            const valNode = field(stmt, "value");
            if (valNode?.type === "tuple_expression") {
                const idx = patNode.namedChildren.findIndex((p) => p.text.replace(/^mut\s+/, "").trim() === name);
                if (idx >= 0 && valNode.namedChildren[idx]) {
                    return (
                        exprType(valNode.namedChildren[idx], lang, root, ctx) ??
                        ctx?.evalExprType?.(valNode.namedChildren[idx], stmt) ??
                        null
                    );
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
            if (t) return classifyType(t, lang, root, new Set(), rCtx);
        }
    }
    if (stmt.type === "short_var_declaration") {
        const lhs = field(stmt, "left")?.namedChildren ?? [];
        const rhs = field(stmt, "right")?.namedChildren ?? [];
        const idx = lhs.findIndex((n) => n.text === name);
        if (idx >= 0 && rhs[idx])
            return exprType(rhs[idx], lang, root, ctx) ?? ctx?.evalExprType?.(rhs[idx], stmt) ?? null;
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
                if (ann) return classifyType(ann, lang, root, new Set(), rCtx);
                if (vals[i]) return exprType(vals[i], lang, root, ctx);
            }
        }
    }
    // Python: `x: T = ...` or `x = lit`
    if (stmt.type === "expression_statement" && stmt.namedChildren[0]?.type === "assignment") {
        const asgn = stmt.namedChildren[0];
        if (field(asgn, "left")?.text === name) {
            const t = field(asgn, "type");
            if (t) return classifyType(t, lang, root, new Set(), rCtx);
            const r = field(asgn, "right");
            return r ? (exprType(r, lang, root, ctx) ?? ctx?.evalExprType?.(r, stmt) ?? null) : null;
        }
    }
    return null;
}

/** Caches same-file Rust struct field type AST nodes: `Map<structName, Map<fieldName, typeNode>>`. */
const RUST_STRUCT_FIELDS = new WeakMap();
function rustStructFieldsIn(root) {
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
    return RUST_STRUCT_FIELDS.get(root);
}

/** Looks up the classified field type of a Rust struct by struct and field name inside `root` or imported via `resolveCtx`. */
export function rustStructFieldTypeByName(structName, fieldName, root, resolveCtx = null) {
    if (!structName || !fieldName || !root) return null;
    const localFt = rustStructFieldsIn(root)?.get(structName)?.get(fieldName);
    if (localFt) return classifyType(localFt, "rs", root, new Set(), resolveCtx);
    const depth = resolveCtx?.depth ?? 0;
    if (!resolveCtx?.project || !resolveCtx.path || depth >= 2) return null;
    const hit = resolveCrossFileDecl(resolveCtx.project, resolveCtx.path, structName, { isType: true });
    if (!hit?.root) return null;
    const crossFt = rustStructFieldsIn(hit.root)?.get(hit.name)?.get(fieldName);
    if (!crossFt) return null;
    return classifyType(crossFt, "rs", hit.root, new Set(), {
        project: resolveCtx.project,
        path: hit.path,
        depth: depth + 1,
    });
}

function rustStructFieldType(fieldName, node, root, resolveCtx = null) {
    if (!fieldName || !node || !root) return null;
    let structName = null;
    for (let at = node.parent; at; at = at.parent) {
        if (at.type === "impl_item") {
            structName = field(at, "type")?.text?.replace(/<.*$/, "").split("::").at(-1) ?? null;
            break;
        }
    }
    return rustStructFieldTypeByName(structName, fieldName, root, resolveCtx);
}

const PY_BUILTIN_CTOR_KINDS = {
    str: "string",
    int: "number",
    float: "number",
    len: "number",
    bool: "boolean",
    bytes: "bytes",
    bytearray: "bytes",
    list: "list",
    tuple: "list",
    sorted: "list",
    range: "list",
    set: "list",
    frozenset: "list",
    dict: "map",
};

const RUST_DIVERGE_RE = /^(?:return|break|continue|panic[ǃ!]|unreachable[ǃ!]|todo[ǃ!]|unimplemented[ǃ!])\b/;

/** Returns the tail value expression of a Rust block / else_clause, or the node itself. */
function rustBlockTail(node) {
    if (!node) return null;
    if (node.type === "else_clause") return rustBlockTail(node.namedChildren[0]);
    if (node.type !== "block") return node;
    const last = node.namedChildren.findLast((c) => !/comment/.test(c.type));
    if (!last || last.type === "expression_statement" || last.type === "let_declaration") return null;
    return last;
}

/** Classifies conditional/branch expressions: Rust `if`/`match`, TS ternary, and Python `a if c else b`. */
function branchExprType(node, lang, root, ctx) {
    const depth = (ctx?._branchDepth ?? 0) + 1;
    if (depth > 4) return null;
    const subCtx = ctx ? { ...ctx, _branchDepth: depth } : { _branchDepth: depth };
    if (lang === "rs" && node.type === "if_expression") {
        const alt = field(node, "alternative");
        if (!alt) return null;
        const cType = exprType(rustBlockTail(field(node, "consequence")), lang, root, subCtx);
        const aType = exprType(rustBlockTail(alt), lang, root, subCtx);
        const valid = (t) => t && t.kind !== "open";
        if (valid(cType) && (!valid(aType) || (cType.kind === aType.kind && cType.name === aType.name))) return cType;
        return valid(aType) && !valid(cType) ? aType : null;
    }
    if (lang === "rs" && node.type === "match_expression") {
        const body = field(node, "body");
        if (!body) return null;
        let agreed = null;
        for (const arm of named(body)) {
            if (arm.type !== "match_arm") continue;
            const val = rustBlockTail(field(arm, "value"));
            if (!val || RUST_DIVERGE_RE.test(val.text.trim())) continue;
            const cls = exprType(val, lang, root, subCtx);
            if (!cls || cls.kind === "open") continue;
            if (!agreed) agreed = cls;
            else if (agreed.kind !== cls.kind || agreed.name !== cls.name) return null;
        }
        return agreed;
    }
    if (lang === "ts" && node.type === "ternary_expression") {
        const a = exprType(field(node, "consequence"), lang, root, subCtx);
        const b = exprType(field(node, "alternative"), lang, root, subCtx);
        if (!a || !b || a.kind === "open" || b.kind === "open") return null;
        return a.kind === b.kind && a.name === b.name
            ? a
            : { kind: "union", members: [a, b], raw: `${a.raw} | ${b.raw}` };
    }
    if (lang === "py" && node.type === "conditional_expression") {
        const [conseq, , alt] = node.namedChildren;
        const a = exprType(conseq, lang, root, subCtx);
        const b = exprType(alt, lang, root, subCtx);
        if (!a || !b || a.kind === "open" || b.kind === "open") return null;
        return a.kind === b.kind && a.name === b.name
            ? a
            : { kind: "union", members: [a, b], raw: `${a.raw} | ${b.raw}` };
    }
    return null;
}

/** Classifies unambiguous language-builtin literals and constructor calls (Python, Rust, TS, Luau). */
function builtinCtorExprType(node, lang) {
    if (lang === "py") {
        if (node.type === "tuple")
            return { kind: "list", isTuple: true, tupleLen: node.namedChildren.length, hasRest: false, raw: "tuple" };
        if (node.type === "list_comprehension" || node.type === "set" || node.type === "set_comprehension")
            return { kind: "list", raw: node.type };
        if (node.type === "dictionary_comprehension") return { kind: "map", raw: "dict" };
        if (node.type === "call") {
            const fn = field(node, "function");
            const k = fn?.type === "identifier" ? PY_BUILTIN_CTOR_KINDS[fn.text] : null;
            if (k) return { kind: k, raw: fn.text };
        }
        return null;
    }
    if (lang === "rs" && node.type === "call_expression") {
        const txt = field(node, "function")?.text ?? "";
        if (/^(?:(?:std::string::)?String)::(?:from|new)$/.test(txt)) return { kind: "string", raw: "String" };
        if (/^(?:(?:std::vec::)?Vec)::(?:new|with_capacity)$/.test(txt)) return { kind: "list", raw: "Vec" };
        if (/^(?:(?:std::collections::)?(?:HashMap|BTreeMap))::(?:new|with_capacity)$/.test(txt))
            return { kind: "map", raw: txt.split("::")[0] };
        return null;
    }
    if (lang === "ts") {
        if (node.type === "call_expression") {
            const fn = field(node, "function");
            if (fn?.type === "identifier") {
                if (fn.text === "String") return { kind: "string", raw: "string" };
                if (fn.text === "Number") return { kind: "number", raw: "number" };
                if (fn.text === "Boolean") return { kind: "boolean", raw: "boolean" };
                if (fn.text === "Symbol") return { kind: "symbol", raw: "symbol" };
            }
        } else if (node.type === "new_expression") {
            const ctor = field(node, "constructor")?.text ?? "";
            if (ctor === "Map") return { kind: "map", raw: "Map" };
            if (ctor === "Set") return { kind: "list", raw: "Set" };
            if (TS_BYTES_RE.test(ctor)) return { kind: "bytes", raw: ctor };
            if (/^(?:[A-Za-z_$][\w$]*\.)*[A-Z][\w$]*$/.test(ctor)) {
                const last = ctor.split(".").at(-1);
                if (!/^(?:String|Number|Boolean|Function|Object|Proxy)$/.test(last))
                    return { kind: "nominal", name: last, raw: ctor, isPointer: false, isQualified: false };
            }
        }
        return null;
    }
    if (lang === "luau" && node.type === "function_call") {
        const fn = (field(node, "name") ?? node.namedChildren[0])?.text ?? "";
        if (fn === "tostring") return { kind: "string", raw: "string" };
        if (fn === "buffer.create" || fn === "buffer.fromstring") return { kind: "buffer", raw: "buffer" };
        if (fn === "coroutine.create") return { kind: "thread", raw: "thread" };
    }
    return null;
}

/** Classifies a simple expression node (literal, constructor, cast, unary ref, call) without scope lookup. */
function exprType(node, lang, root, ctx = null) {
    if (!node) return null;
    const rCtx = callerResolveCtx(ctx);
    // Explicit casts: `x as T` (TS), `x :: T` (Luau)
    if (node.type === "as_expression" || node.type === "type_cast_expression") {
        const castT = node.namedChildren.at(-1);
        return classifyType(castT, lang, root, new Set(), rCtx);
    }
    if (node.type === "parenthesized_expression") return exprType(node.namedChildren[0], lang, root, ctx);
    const branch = branchExprType(node, lang, root, ctx);
    if (branch) return branch;
    const ctor = builtinCtorExprType(node, lang);
    if (ctor) return ctor;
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
            const ft = rustStructFieldType(field(node, "field")?.text, node, root, rCtx);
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
    if (/^(?:nil|null|undefined|None)$/.test(node.text)) return { kind: "void", raw: node.text };
    const lit = literalKindOf(node, lang);
    if (lit) {
        if (lang === "ts") {
            if (node.type === "string")
                return { kind: "string", literalValue: node.text.replace(/^["']|["']$/g, ""), raw: "string" };
            if (node.type === "number") return { kind: "number", literalValue: node.text.trim(), raw: "number" };
            if (node.type === "true" || node.type === "false")
                return { kind: "boolean", literalValue: node.text.trim(), raw: "boolean" };
        }
        return { kind: lit, raw: lit };
    }
    if (node.type === "struct_expression" || node.type === "composite_literal") {
        const t = field(node, "name") ?? field(node, "type");
        if (t) return classifyType(t, lang, root, new Set(), rCtx);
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

const isUncertainEvVal = (v) =>
    !v || v.isGuess || v.isInferred || v.isPassedOn || v.param !== undefined || v.shorthand !== undefined;

/** Classifies a resolved `un.node` evaluator value into a descriptor, or null. */
function classifyEvaluatorNode(un, before, lang, depth) {
    if (!un.isInstance) {
        return /^(?:function|method)$/.test(un.node.kind) ? { kind: "function", raw: un.node.name } : null;
    }
    if (/^(?:struct|enum|class|interface)$/.test(un.node.kind)) {
        const nm = lastName(un.node.id);
        return {
            kind: "nominal",
            name: nm,
            raw: nm,
            isPointer: Boolean(un.pointers > 0),
            isQualified: false,
            ...(un.isNullable ? { nullable: true } : {}),
        };
    }
    if (un.node.kind === "type" && before?.files?.has(un.node.path)) {
        const aliasTarget = aliasesIn(before.tree(un.node.path)).get(lastName(un.node.id));
        if (aliasTarget) {
            return classifyType(aliasTarget, lang, before.tree(un.node.path), new Set(), {
                project: before,
                path: un.node.path,
                depth: depth + 1,
            });
        }
    }
    return null;
}

/**
 * Converts a `before.linker.evaluator` value into a classified type descriptor, strictly returning null
 * for unknown/open/generic/guessed/inferred/unannotated-outside values so false alarms are impossible.
 */
export function classifyEvaluatorValue(val, evaluator, before, lang, depth = 0) {
    if (depth > 2 || isUncertainEvVal(val)) return null;
    const held = evaluator.held(val);
    const un = held ? evaluator.unaliased(held) : null;
    if (isUncertainEvVal(un)) return null;
    if (un.anyOf) {
        if (un.anyOf.length < 1 || un.anyOf.length > 6) return null;
        const members = un.anyOf.map((one) => classifyEvaluatorValue(one, evaluator, before, lang, depth + 1));
        if (members.some((m) => !m || m.kind === "open")) return null;
        return members.length === 1
            ? members[0]
            : { kind: "union", members, raw: members.map((m) => m.raw).join(" | ") };
    }
    if (un.isPromise) {
        const inner = un.args?.[0] ? classifyEvaluatorValue(un.args[0], evaluator, before, lang, depth + 1) : null;
        return { kind: "promise", inner, raw: "Promise" };
    }
    if (un.signature) return { kind: "function", raw: "function" };
    if (un.node) return classifyEvaluatorNode(un, before, lang, depth);
    if (un.isOutside && un.name && (!un.from || un.isResult || un.isDeclared)) {
        const prim = classifyPrimitiveType(un.name, lang);
        if (prim) return un.isNullable ? { ...prim, nullable: true } : prim;
        if (/^(?:slice|list|Array|Vec)$/.test(un.name)) {
            const elem = un.args?.[0] ? classifyEvaluatorValue(un.args[0], evaluator, before, lang, depth + 1) : null;
            return { kind: "list", elem, raw: un.name };
        }
        if (/^(?:map|dict|Map|HashMap)$/.test(un.name)) return { kind: "map", raw: un.name };
    }
    return null;
}

/** Infers the static type classification of a call argument `arg` in `callerRoot`. */
export function typeOfArg(arg, callNode, lang, callerRoot, ctx = null) {
    const depth = (ctx?._argDepth ?? 0) + 1;
    if (depth > 8) return null;
    const nextCtx = ctx ? { ...ctx, _argDepth: depth } : { _argDepth: depth };
    // Rust `&ident` or `&mut ident`: preserve `isRef: true` even when inner identifier's type is known or unknown.
    if (lang === "rs" && arg?.type === "reference_expression") {
        const inner = arg.namedChildren.at(-1);
        const sub =
            inner?.type === "identifier"
                ? (lookupLocalType(inner.text, callNode, lang, callerRoot, nextCtx) ??
                  nextCtx.evalExprType?.(inner, callNode) ??
                  null)
                : (exprType(inner, lang, callerRoot, nextCtx) ?? nextCtx.evalExprType?.(inner, callNode) ?? null);
        return sub ? { ...sub, isRef: true } : { kind: "ref", raw: "&", isRef: true };
    }
    const direct = exprType(arg, lang, callerRoot, nextCtx);
    if (direct) return direct;
    if (arg?.type === "identifier") {
        const local = lookupLocalType(arg.text, callNode, lang, callerRoot, nextCtx);
        if (local) return local;
    }
    if (lang === "ts" && arg?.type === "member_expression") {
        const memType = tsMemberArgType(arg, callNode, callerRoot, classifyType, nextCtx);
        if (memType) return memType;
    }
    if (arg?.type === "unary_expression" && arg.text.startsWith("&")) {
        const inner = arg.namedChildren.at(-1);
        if (inner?.type === "identifier") {
            const local = lookupLocalType(inner.text, callNode, lang, callerRoot, nextCtx);
            if (local) return local;
        }
    }
    return nextCtx.evalExprType?.(arg, callNode) ?? null;
}

/** Checks whether `was -> is` is an inner-type break (becameNullable or incompatible). */
function innerBreakBetween(was, is, lang, ctx) {
    if (!was || !is || was.raw === is.raw || was.kind === "open" || is.kind === "open") return null;
    if (!was.nullable && is.nullable && fitsCategory(was, { ...is, nullable: false }, lang, ctx)) {
        return { was, is, becameNullable: true, incompatible: false };
    }
    if (!fitsCategory(is, was, lang, ctx)) {
        return { was, is, becameNullable: false, incompatible: true };
    }
    return null;
}

/** Handles Go multi-return `(T1, T2)` and `0 <-> N` return arity/slot diffs for `returnTypeBreakInfo`. */
function goReturnBreakInfo(was, is, wasNode, isNode, ctx) {
    if (!was.isMultiReturn && !is.isMultiReturn && wasNode && isNode) return null;
    const wasLen = was.isMultiReturn ? was.tupleLen : was.kind === "void" ? 0 : 1;
    const isLen = is.isMultiReturn ? is.tupleLen : is.kind === "void" ? 0 : 1;
    if (wasLen !== isLen) {
        return { was, is, becameNullable: false, incompatible: false, goArityChanged: { wasLen, isLen } };
    }
    if (!was.isMultiReturn || !is.isMultiReturn) return null;
    const goSlotChanges = [];
    for (let k = 0; k < wasLen; k++) {
        const sub = innerBreakBetween(was.elemTypes[k], is.elemTypes[k], "go", ctx);
        if (sub?.incompatible) goSlotChanges.push({ index: k, info: sub });
    }
    return goSlotChanges.length ? { was, is, becameNullable: false, incompatible: false, goSlotChanges } : null;
}

/** Handles wrapper inner-type breaks (`Result<T, E>`, `Option<T>`, `Promise<T>`) for `returnTypeBreakInfo`. */
function wrapperReturnBreakInfo(was, is, lang, ctx) {
    if (was.kind === "result" && is.kind === "result") {
        const okBreak = innerBreakBetween(was.ok, is.ok, lang, ctx);
        const incompatible = !fitsCategory(is, was, lang, ctx);
        return incompatible || okBreak
            ? {
                  was,
                  is,
                  becameNullable: false,
                  incompatible,
                  innerBreak: okBreak ? { kind: "result", info: okBreak } : null,
              }
            : null;
    }
    if (was.kind === "option" && is.kind === "option") {
        const optBreak = innerBreakBetween(was.inner, is.inner, lang, ctx);
        return optBreak
            ? { was, is, becameNullable: false, incompatible: true, innerBreak: { kind: "option", info: optBreak } }
            : null;
    }
    if (was.kind === "promise" && is.kind === "promise") {
        const promBreak = innerBreakBetween(was.inner, is.inner, lang, ctx);
        return promBreak
            ? {
                  was,
                  is,
                  becameNullable: false,
                  incompatible: !promBreak.becameNullable,
                  innerBreak: { kind: "promise", info: promBreak },
              }
            : null;
    }
    return undefined;
}

/** Checks shrunk fixed-arity tuple / Luau multi-return breaks for `returnTypeBreakInfo`. */
function shrunkTupleReturnBreakInfo(was, is, lang, ctx) {
    if (!was.isTuple || was.hasRest) return null;
    if (is.isTuple && !is.hasRest && is.tupleLen < was.tupleLen)
        return { was, is, becameNullable: false, incompatible: false, shrunkTuple: is.tupleLen };
    if (!is.isTuple && lang === "luau" && was.tupleLen > 1 && is.kind !== "open")
        return { was, is, becameNullable: false, incompatible: !fitsCategory(is, was, lang, ctx), shrunkTuple: 1 };
    return null;
}

/** True when a TS `Record`/`Map` return value type newly became nullable (`V` -> `V | undefined`). */
function isTsMapValueBecameNullable(was, is, lang) {
    return (
        lang === "ts" &&
        was.kind === "map" &&
        is.kind === "map" &&
        Boolean(was.valueType && is.valueType && !was.valueType.nullable && is.valueType.nullable)
    );
}

/** Classifies a return type node, recognizing Rust `impl Iterator`/`impl Future` only in return position. */
function classifyReturnType(typeNode, lang, root, resolveCtx) {
    if (!typeNode) return { kind: "void", raw: "void" };
    const cls = classifyType(typeNode, lang, root, new Set(), resolveCtx);
    if (lang === "rs" && cls?.kind === "open") {
        if (/^impl\s+(?:[A-Za-z_]\w*::)*(?:DoubleEnded|ExactSize|Into)?Iterator\b/.test(cls.raw)) {
            return { kind: "list", raw: cls.raw, isRustIter: true };
        }
        if (/^impl\s+(?:[A-Za-z_]\w*::)*Future\b/.test(cls.raw)) {
            return { kind: "promise", raw: cls.raw };
        }
    }
    return cls;
}

/** True when a return type change `wasRet -> isRet` is provably breaking for consumers of `wasRet`. */
function returnTypeBreakInfo(wasNode, isNode, lang, beforeRoot, afterRoot, ctx = null) {
    if ((!wasNode && !isNode) || (lang !== "go" && (!wasNode || !isNode))) return null;
    const bCtx = ctx?.before && ctx?.editedPath ? { project: ctx.before, path: ctx.editedPath, depth: 0 } : null;
    const aCtx = ctx?.after && ctx?.editedPath ? { project: ctx.after, path: ctx.editedPath, depth: 0 } : null;
    const was = classifyReturnType(wasNode, lang, beforeRoot, bCtx);
    const is = classifyReturnType(isNode, lang, afterRoot, aCtx);
    if (!was || !is || was.raw === is.raw || was.kind === "open" || is.kind === "open") return null;
    const goInfo = lang === "go" ? goReturnBreakInfo(was, is, wasNode, isNode, ctx) : null;
    if (goInfo) return goInfo;
    const wrapped = wrapperReturnBreakInfo(was, is, lang, ctx);
    if (wrapped !== undefined) return wrapped;
    if (!was.nullable && is.nullable && fitsCategory(was, { ...is, nullable: false }, lang, ctx))
        return { was, is, becameNullable: true, incompatible: false };
    if (isTsMapValueBecameNullable(was, is, lang))
        return { was, is, becameNullable: false, valueBecameNullable: true, incompatible: false };
    const shrunk = shrunkTupleReturnBreakInfo(was, is, lang, ctx);
    if (shrunk) return shrunk;
    return fitsCategory(is, was, lang, ctx) ? null : { was, is, becameNullable: false, incompatible: true };
}

/** Scans an AST subtree (e.g. a statement, `if let` body, or `match` arm) for matching uses of `varName`. */
function varUsedInSubtree(varName, subtree, checkUse) {
    if (!varName || !subtree) return false;
    const visit = (node) => {
        if (!node) return false;
        if (node.type === "identifier" && node.text === varName && checkUse(node)) return true;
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
    return visit(subtree);
}

/** Scans subsequent statements in `block` for synchronous/incompatible uses of local variable `varName`. */
function localUsedInBlock(varName, declStmt, checkUse) {
    const block = declStmt?.parent;
    if (!block) return false;
    const kids = block.namedChildren;
    const startIdx = kids.findIndex((c) => c.id === declStmt.id);
    if (startIdx < 0) return false;
    for (let i = startIdx + 1; i < Math.min(kids.length, startIdx + 120); i++) {
        if (varUsedInSubtree(varName, kids[i], checkUse)) return true;
    }
    return false;
}

/** Extracts a single bound identifier name from a Rust pattern (`x`, `mut x`, `ref x`), skipping `_`. */
function singleRustIdent(pat) {
    if (!pat) return null;
    if (pat.type === "identifier") return pat.text === "_" ? null : pat.text;
    if ((pat.type === "mut_pattern" || pat.type === "ref_pattern") && pat.namedChildren[0]) {
        return singleRustIdent(pat.namedChildren[0]);
    }
    return null;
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
    if (parent.type === "let_declaration") {
        const nm = singleRustIdent(field(parent, "pattern"));
        if (nm) return { name: nm, stmt: parent };
    }
    if (parent.type === "var_spec") {
        const names = parent.childrenForFieldName("name");
        const vals = field(parent, "value")?.namedChildren ?? [];
        const idx = vals.findIndex((n) => n.id === callNode.id);
        if (idx >= 0 && names[idx]?.type === "identifier" && names[idx].text !== "_") {
            return { name: names[idx].text, stmt: parent.parent?.type === "var_declaration" ? parent.parent : parent };
        }
    }
    if (parent.type === "short_var_declaration") {
        const lhs = field(parent, "left")?.namedChildren ?? [];
        const rhs = field(parent, "right")?.namedChildren ?? [];
        const idx = rhs.findIndex((n) => n.id === callNode.id);
        if (idx >= 0 && lhs[idx]?.type === "identifier" && lhs[idx].text !== "_")
            return { name: lhs[idx].text, stmt: parent };
    }
    if (parent.type === "assignment_statement") {
        const vars = parent.namedChildren[0]?.namedChildren ?? [];
        const vals = parent.namedChildren[1]?.namedChildren ?? [];
        const idx = vals.findIndex((n) => n.id === callNode.id);
        const v = vars[idx];
        const vName = v?.type === "identifier" ? v.text : v?.namedChildren?.[0]?.text;
        if (vName && vName !== "_")
            return { name: vName, stmt: parent.parent?.type === "variable_declaration" ? parent.parent : parent };
    }
    if (parent.type === "assignment" && field(parent, "left")?.type === "identifier") {
        const nm = field(parent, "left").text;
        if (nm !== "_") return { name: nm, stmt: parent.parent };
    }
    return null;
}

/** Member/property name accessed when `node` is a direct member receiver, or null. */
function accessedMemberName(node, lang) {
    const { parent } = node;
    if (!parent) return null;
    if (parent.type === "member_expression") {
        const isOpt = parent.children.some((c) => c.type === "optional_chain");
        return !isOpt && field(parent, "object")?.id === node.id ? (field(parent, "property")?.text ?? "") : null;
    }
    if (parent.type === "field_expression" && lang === "rs") {
        return field(parent, "value")?.id === node.id ? (field(parent, "field")?.text ?? "") : null;
    }
    if (parent.type === "selector_expression" && lang === "go") {
        return field(parent, "operand")?.id === node.id ? (field(parent, "field")?.text ?? "") : null;
    }
    if (parent.type === "dot_index_expression" || parent.type === "method_index_expression") {
        return (field(parent, "table") ?? parent.namedChildren[0])?.id === node.id
            ? ((field(parent, "field") ?? field(parent, "method") ?? parent.namedChildren[1])?.text ?? "")
            : null;
    }
    if (parent.type === "attribute") {
        return field(parent, "object")?.id === node.id ? (field(parent, "attribute")?.text ?? "") : null;
    }
    return null;
}

const RUST_UNIVERSAL_METHODS =
    /^(?:clone|to_string|to_owned|into|try_into|eq|ne|cmp|partial_cmp|min|max|clamp|hash|fmt|default|borrow|borrow_mut|type_id)$/;
const JS_NUM_METHODS = /^(?:toString|valueOf|toLocaleString|toFixed|toPrecision|toExponential)$/;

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

const RUST_NON_ITERABLE_STDLIB_RE =
    /^(?:(?:std|core|alloc)::(?:net|time|sync::atomic|num|cmp|fmt|marker|mem|ptr|task|thread::ThreadId|process::ExitStatus|ffi::c_|os::raw::)|(?:\w+::)*(?:Ipv4Addr|Ipv6Addr|IpAddr|SocketAddr|SocketAddrV4|SocketAddrV6|Duration|Instant|SystemTime))$/;

/** True when a Rust `match` expression has concrete literal or enum-variant arms incompatible with `is`. */
function isIncompatibleRustMatchReturnUse(matchNode, was, is, lang, ctx) {
    const body = field(matchNode, "body");
    const bodyText = body?.text ?? "";
    if (/\b(?:Ok|Err)\s*\(/.test(bodyText) && is.kind !== "result") return true;
    if (/\bSome\s*\(/.test(bodyText) && is.kind !== "option") return true;
    if (!body) return false;
    const isEnumArmFor = (pat, enumName) => {
        if (!pat) return false;
        if (pat.type === "or_pattern" || pat.type === "match_pattern")
            return pat.namedChildren.some((c) => isEnumArmFor(c, enumName));
        if (pat.type === "scoped_identifier") return field(pat, "path")?.text?.split("::").at(-1) === enumName;
        if (pat.type === "tuple_struct_pattern" || pat.type === "struct_pattern") {
            const ty = field(pat, "type");
            return ty?.type === "scoped_identifier" && field(ty, "path")?.text?.split("::").at(-1) === enumName;
        }
        return false;
    };
    const isLitArmFor = (pat, kind) => {
        if (!pat) return false;
        if (pat.type === "or_pattern" || pat.type === "match_pattern")
            return pat.namedChildren.some((c) => isLitArmFor(c, kind));
        if (kind === "string") return pat.type === "string_literal" || pat.type === "raw_string_literal";
        if (kind === "boolean") return pat.type === "boolean_literal";
        if (kind === "number")
            return pat.type === "integer_literal" || pat.type === "float_literal" || pat.type === "negative_literal";
        return kind === "char" && pat.type === "char_literal";
    };
    for (const arm of named(body)) {
        if (arm.type !== "match_arm") continue;
        const pat = field(arm, "pattern");
        if (!pat) continue;
        if (
            (was.kind === "string" || was.kind === "boolean" || was.kind === "number" || was.kind === "char") &&
            is.kind !== was.kind &&
            isLitArmFor(pat, was.kind)
        )
            return true;
        if (was.kind === "nominal" && was.name && !fitsCategory(is, was, lang, ctx) && isEnumArmFor(pat, was.name))
            return true;
    }
    return false;
}

/** True when a strictly-typed Rust/Go boolean context (`if`, `while`, `&&`/`||`, `!`) receives a non-bool `is`. */
function isIncompatibleStrictBoolReturnUse(at, parent, was, is, lang) {
    if ((lang !== "rs" && lang !== "go") || was.kind !== "boolean" || is.kind === "boolean" || is.kind === "open")
        return false;
    if (lang === "rs") {
        if (
            (parent.type === "if_expression" || parent.type === "while_expression") &&
            field(parent, "condition")?.id === at.id
        )
            return true;
        if (
            parent.type === "unary_expression" &&
            parent.children[0]?.text === "!" &&
            !/^(?:number|nominal)$/.test(is.kind)
        )
            return true;
    } else {
        if (
            (parent.type === "if_statement" || parent.type === "for_clause") &&
            field(parent, "condition")?.id === at.id
        )
            return true;
        if (
            parent.type === "for_statement" &&
            parent.namedChildren[0]?.id === at.id &&
            parent.namedChildren[0]?.type !== "for_clause" &&
            parent.namedChildren[0]?.type !== "range_clause"
        )
            return true;
        if (parent.type === "unary_expression" && field(parent, "operator")?.text === "!") return true;
    }
    if (parent.type === "binary_expression") {
        const op = field(parent, "operator")?.text ?? "";
        if (op === "&&" || op === "||") return true;
    }
    return false;
}

/** Checks Rust `?`, `if let`/`match`, strict bool conditions, and arithmetic/comparison operators on a changed return value. */
function isIncompatibleOpReturnUse(at, parent, { was, is }, lang, callerRoot, ctx) {
    if (parent.type === "try_expression" && is.kind !== "result" && is.kind !== "option") return true;
    if (parent.type === "let_condition" && /\b(?:Some|Ok|Err)\b/.test(parent.text)) {
        if (is.kind !== "option" && is.kind !== "result") return true;
    }
    if (parent.type === "match_expression" && field(parent, "value")?.id === at.id) {
        if (isIncompatibleRustMatchReturnUse(parent, was, is, lang, ctx)) return true;
    }
    if (isIncompatibleStrictBoolReturnUse(at, parent, was, is, lang)) return true;
    if (
        parent.type === "binary_expression" ||
        parent.type === "binary_operator" ||
        parent.type === "comparison_operator" ||
        parent.type === "compound_assignment_expr" ||
        parent.type === "augmented_assignment"
    ) {
        const op = field(parent, "operator")?.text ?? parent.children.find((c) => !c.isNamed)?.text ?? "";
        if (/^(?:[-+*/%]|\+=|-=|\*=|\/=|<|<=|>|>=)$/.test(op)) {
            if (was.kind === "number" && is.kind !== "number") return true;
            if (was.kind === "string" && op === "+") {
                if (is.kind !== "string" && is.kind !== "number") return true;
                if (is.kind === "number" && lang !== "ts" && lang !== "js") {
                    const other = parent.namedChildren.find((c) => c.id !== at.id);
                    const otherType = other ? typeOfArg(other, parent, lang, callerRoot, ctx) : null;
                    if (otherType?.kind === "string") return true;
                }
            }
        }
        if (/^(?:==|!=|===|!==)$/.test(op)) {
            const other = parent.namedChildren.find((c) => c.id !== at.id);
            const otherType = other ? exprType(other, lang, callerRoot, ctx) : null;
            if (otherType && fitsCategory(otherType, was, lang, ctx) && !fitsCategory(otherType, is, lang, ctx))
                return true;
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

/** Checks direct call, Rust `?` try operator, Python decorator, iteration, indexing, and destructuring on a changed return value. */
function isIncompatibleAccessReturnUse(at, parent, { was, is }, lang) {
    if (
        lang === "rs" &&
        parent.type === "try_expression" &&
        (was.kind === "result" || was.kind === "option") &&
        is.kind !== "result" &&
        is.kind !== "option" &&
        is.kind !== "open" &&
        !/Result|Option|ControlFlow|Poll|Try|Outcome/.test(is.raw ?? "")
    )
        return true;
    if (
        (parent.type === "call" || parent.type === "call_expression" || parent.type === "function_call") &&
        (field(parent, "function")?.id === at.id || field(parent, "name")?.id === at.id)
    ) {
        if (isProvablyNonCallable(is, lang)) return true;
    }
    if (
        lang === "py" &&
        parent.type === "decorator" &&
        was.kind === "function" &&
        is.kind !== "function" &&
        is.kind !== "open"
    )
        return true;
    if (parent.type === "decorator" && isProvablyNonCallable(is, lang)) return true;
    if (
        (parent.type === "for_in_statement" || parent.type === "for_of_statement" || parent.type === "for_statement") &&
        field(parent, "right")?.id === at.id &&
        /^(?:symbol|thread|buffer|number|boolean|void)$/.test(is.kind)
    )
        return true;
    if (lang === "rs" && parent.type === "for_expression" && field(parent, "value")?.id === at.id) {
        if (/^(?:symbol|thread|buffer|number|boolean|void|char|string|function)$/.test(is.kind)) return true;
        if (is.kind === "nominal" && is.isQualified && RUST_NON_ITERABLE_STDLIB_RE.test(is.raw ?? "")) return true;
    }
    if (lang === "go" && parent.type === "range_clause" && field(parent, "right")?.id === at.id) {
        if (/^(?:symbol|thread|buffer|boolean|void|function)$/.test(is.kind)) return true;
        if (is.kind === "channel" && (field(parent, "left")?.namedChildCount ?? 0) >= 2) return true;
    }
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

/** Checks typed assignments, typed returns, struct fields, and outer call argument expectations on a changed return value. */
function isIncompatibleFlowReturnUse(at, parent, { was, is }, lang, callerRoot, ctx) {
    const mismatches = (targetCls) =>
        Boolean(targetCls && fitsCategory(was, targetCls, lang, ctx) && !fitsCategory(is, targetCls, lang, ctx));
    const rCtx = callerResolveCtx(ctx);
    if (parent.type === "variable_declarator" || parent.type === "let_declaration") {
        const ann = field(parent, "type");
        if (ann && mismatches(classifyType(ann, lang, callerRoot, new Set(), rCtx))) return true;
    }
    if (lang === "go" && parent.type === "expression_list" && parent.parent?.type === "var_spec") {
        const ann = field(parent.parent, "type");
        if (ann && mismatches(classifyType(ann, lang, callerRoot, new Set(), rCtx))) return true;
    }
    if (lang === "go" && parent.type === "expression_list" && parent.parent?.type === "assignment_statement") {
        const asgn = parent.parent;
        const lhs = field(asgn, "left")?.namedChildren ?? [];
        const rhs = field(asgn, "right")?.namedChildren ?? [];
        const idx = rhs.findIndex((n) => n.id === at.id);
        if (idx >= 0 && lhs[idx]?.type === "identifier" && lhs[idx].text !== "_") {
            if (mismatches(lookupLocalType(lhs[idx].text, at, lang, callerRoot, ctx))) return true;
        }
    }
    if (lang === "py" && parent.type === "assignment" && field(parent, "right")?.id === at.id) {
        const ann = field(parent, "type");
        if (ann && mismatches(classifyType(ann, lang, callerRoot, new Set(), rCtx))) return true;
        const lhs = field(parent, "left");
        if (!ann && lhs?.type === "identifier" && mismatches(lookupLocalType(lhs.text, at, lang, callerRoot, ctx)))
            return true;
    }
    if (lang === "rs" && parent.type === "field_initializer" && field(parent, "value")?.id === at.id) {
        const list = parent.parent;
        const structExpr = list?.type === "field_initializer_list" ? list.parent : null;
        const structName =
            structExpr?.type === "struct_expression"
                ? field(structExpr, "name")?.text?.replace(/<.*$/, "").split("::").at(-1)
                : null;
        const fieldName = field(parent, "field")?.text;
        const fieldCls =
            (structName && fieldName && rustStructFieldTypeByName(structName, fieldName, callerRoot, rCtx)) ||
            (structName && fieldName && ctx?.rustFieldTypeOf?.(structName, fieldName)) ||
            null;
        if (fieldCls && mismatches(fieldCls)) return true;
    }
    if (lang === "rs" && parent.type === "reference_expression" && parent.parent) {
        const skipDeref = is.kind === "nominal" && ctx?.rustHasDeref?.(is.name);
        if (
            !skipDeref &&
            isIncompatibleFlowReturnUse(
                parent,
                parent.parent,
                { was: { ...was, isRef: true }, is: { ...is, isRef: true } },
                lang,
                callerRoot,
                ctx,
            )
        )
            return true;
    }
    if (parent.type === "assignment_expression" && field(parent, "right")?.id === at.id) {
        const lhs = field(parent, "left");
        if (lhs?.type === "identifier" && mismatches(lookupLocalType(lhs.text, at, lang, callerRoot, ctx))) return true;
    }
    const inReturn =
        parent.type === "return_statement" ||
        parent.type === "return_expression" ||
        (parent.type === "expression_list" && parent.parent?.type === "return_statement") ||
        isImplicitTailReturn(at, lang);
    if (inReturn) {
        const enc = enclosingFunction(at);
        const encRet = enc && returnTypeOf(enc, ctx?.callerPath);
        if (encRet) {
            let encCls = classifyType(encRet, lang, callerRoot, new Set(), callerResolveCtx(ctx));
            // In an `async` TS/JS function returning `Promise<T>`, `return expr` accepts both `T` and `Promise<T>`.
            if (
                (lang === "ts" || lang === "js") &&
                encCls?.kind === "promise" &&
                encCls.inner &&
                was.kind !== "promise"
            ) {
                const header = enc.text.slice(0, (field(enc, "body")?.startIndex ?? enc.endIndex) - enc.startIndex);
                if (/\basync\b/.test(header))
                    encCls = { kind: "union", members: [encCls, encCls.inner], raw: encCls.raw };
            }
            if (encCls && mismatches(encCls)) return true;
        }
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
        if (sibCls && fitsCategory(sibCls, was, lang, ctx) && !fitsCategory(sibCls, is, lang, ctx)) return true;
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
export function isIncompatibleReturnUse(node, info, lang, callerRoot, ctx) {
    let at = node;
    while (at.parent?.type === "parenthesized_expression") at = at.parent;
    const { parent } = at;
    if (!parent) return false;
    if (isShrunkTupleReturnUse(at, parent, info, lang)) return true;
    if (!info.incompatible && !info.becameNullable) return false;
    const { was, is, becameNullable } = info;

    const memberName = accessedMemberName(at, lang);
    if (memberName !== null) {
        const isRustWrapperMethod =
            lang === "rs" &&
            (is.kind === "option" || is.kind === "result") &&
            /^(?:unwrap(?:_or|_or_else|_or_default|_unchecked|_err)?|expect(?:_err)?|map(?:_or|_or_else|_err)?|and(?:_then)?|or(?:_else)?|filter|ok(?:_or|_or_else)?|err|is_(?:some|none|ok|err)(?:_and|_or)?|as_(?:ref|mut|deref|deref_mut)|copied|cloned|take|replace|transpose|flatten|inspect(?:_err)?|iter(?:_mut)?|into_iter|zip|unzip|insert|get_or_insert(?:_with|_default)?|xor)$/.test(
                memberName,
            );
        const isUniversal =
            isRustWrapperMethod ||
            (lang === "rs" && is.kind !== "void" && RUST_UNIVERSAL_METHODS.test(memberName)) ||
            ((lang === "ts" || lang === "js") && is.kind === "number" && JS_NUM_METHODS.test(memberName));
        if (!isUniversal) {
            if (becameNullable || lacksMembers(was, is, lang)) return true;
            if (lang === "rs" && is.kind === "nominal" && is.name !== was.name) {
                if (is.isQualified) return true;
                const isMethodCall =
                    parent.type === "field_expression" &&
                    parent.parent?.type === "call_expression" &&
                    field(parent.parent, "function")?.id === parent.id;
                if (
                    ctx?.isConcreteRustNominal?.(is.name) &&
                    ctx.rustHasMember &&
                    !ctx.rustHasMember(is.name, memberName, isMethodCall)
                )
                    return true;
            }
        }
    }
    if (becameNullable) return false;
    return (
        isIncompatibleOpReturnUse(at, parent, info, lang, callerRoot, ctx) ||
        isIncompatibleAccessReturnUse(at, parent, info, lang) ||
        isIncompatibleFlowReturnUse(at, parent, info, lang, callerRoot, ctx)
    );
}

/** Extracts the bound identifier from a Rust `Some(x)` or `Ok(x)` pattern node. */
function rustUnwrapPatternVar(patNode, variantName) {
    let cur = patNode;
    if (cur?.type === "match_pattern") cur = cur.namedChildren[0];
    if (cur?.type !== "tuple_struct_pattern") return null;
    const tag = field(cur, "type")?.text?.split("::").at(-1);
    if (tag !== variantName) return null;
    const bound = cur.namedChildren[1];
    return singleRustIdent(bound);
}

/** Checks if a call/local returning a wrapped `Result`/`Option`/`Promise` is unwrapped into an incompatible use. */
function isInnerWrapperBroken(exprNode, innerBreak, lang, callerRoot, ctx) {
    let at = exprNode;
    while (at.parent?.type === "parenthesized_expression") at = at.parent;
    const { parent } = at;
    if (!parent) return false;
    const { kind, info } = innerBreak;

    const checkUnwrapped = (unwrapped) => {
        if (isIncompatibleReturnUse(unwrapped, info, lang, callerRoot, ctx)) return true;
        const local = assignedLocalOf(unwrapped);
        if (!local) return false;
        if (info.becameNullable) return lang === "ts" && hasUnguardedNullableUse(local.name, local.stmt);
        return localUsedInBlock(local.name, local.stmt, (u) => isIncompatibleReturnUse(u, info, lang, callerRoot, ctx));
    };

    // Rust `expr?` or `expr.unwrap()` / `expr.expect(...)` / `expr.unwrap_or(...)`
    if (lang === "rs" && (kind === "result" || kind === "option")) {
        if (parent.type === "try_expression" && checkUnwrapped(parent)) return true;
        if (
            parent.type === "field_expression" &&
            field(parent, "value")?.id === at.id &&
            parent.parent?.type === "call_expression" &&
            field(parent.parent, "function")?.id === parent.id
        ) {
            const m = field(parent, "field")?.text;
            if (/^(?:unwrap|expect|unwrap_or|unwrap_or_default)$/.test(m ?? "")) {
                if (m === "unwrap_or") {
                    const arg = field(parent.parent, "arguments")?.namedChildren?.[0];
                    const argCls = arg ? typeOfArg(arg, parent.parent, lang, callerRoot, ctx) : null;
                    if (
                        argCls &&
                        fitsCategory(argCls, info.was, lang, ctx) &&
                        !fitsCategory(argCls, info.is, lang, ctx)
                    )
                        return true;
                }
                if (checkUnwrapped(parent.parent)) return true;
            }
        }
        const tag = kind === "option" ? "Some" : "Ok";
        // `if let Some(x) = expr { ... }` / `while let Some(x) = expr { ... }`
        if (parent.type === "let_condition" && field(parent, "value")?.id === at.id) {
            const varName = rustUnwrapPatternVar(field(parent, "pattern"), tag);
            const body = field(parent.parent, "consequence") ?? field(parent.parent, "body");
            if (
                varName &&
                body &&
                varUsedInSubtree(varName, body, (u) => isIncompatibleReturnUse(u, info, lang, callerRoot, ctx))
            )
                return true;
        }
        // `match expr { Some(x) => ..., Ok(x) => ... }`
        if (parent.type === "match_expression" && field(parent, "value")?.id === at.id) {
            for (const arm of named(field(parent, "body"))) {
                if (arm.type !== "match_arm") continue;
                const varName = rustUnwrapPatternVar(field(arm, "pattern"), tag);
                const armBody = field(arm, "value");
                if (
                    varName &&
                    armBody &&
                    varUsedInSubtree(varName, armBody, (u) => isIncompatibleReturnUse(u, info, lang, callerRoot, ctx))
                )
                    return true;
            }
        }
    }
    // TS/JS/Python `await expr` or Rust `expr.await`
    if (kind === "promise" && (parent.type === "await_expression" || parent.type === "await")) {
        if (checkUnwrapped(parent)) return true;
    }
    return false;
}

const GO_EXPR_VALUE_PARENTS =
    /^(?:selector_expression|binary_expression|index_expression|unary_expression|literal_element|send_statement)$/;

/** Checks Go `expression_list` assignment/return unpack arity against `{ wasLen, isLen }`. */
function isGoListArityBroken(at, stmt, wasLen, isLen, callerRoot, ctx) {
    if (stmt?.type === "short_var_declaration" || stmt?.type === "assignment_statement") {
        const lhsCount = field(stmt, "left")?.namedChildren?.length ?? 0;
        return lhsCount === wasLen && lhsCount !== isLen;
    }
    if (stmt?.type === "var_spec") {
        const lhsCount = stmt.childrenForFieldName("name").length;
        return lhsCount === wasLen && lhsCount !== isLen;
    }
    if (stmt?.type === "return_statement") {
        const enc = enclosingFunction(at);
        const encRet = enc && returnTypeOf(enc, ctx?.callerPath);
        if (!encRet) return false;
        const encCls = classifyType(encRet, "go", callerRoot, new Set(), callerResolveCtx(ctx));
        const encLen = encCls?.isMultiReturn ? encCls.tupleLen : encCls?.kind === "void" ? 0 : 1;
        return encLen === wasLen && encLen !== isLen;
    }
    return false;
}

/** Checks whether a Go multi-return arity change breaks a call site (`a, err := f()`, `return f()`, `var x = f()`). */
function isGoArityBroken(callNode, { wasLen, isLen }, callerRoot, ctx) {
    let at = callNode;
    while (at.parent?.type === "parenthesized_expression") at = at.parent;
    const { parent } = at;
    if (!parent || /^(?:expression_statement|defer_statement|go_statement)$/.test(parent.type)) return false;
    if (parent.type === "expression_list" && parent.namedChildren.length === 1)
        return isGoListArityBroken(at, parent.parent, wasLen, isLen, callerRoot, ctx);
    const isCond = parent.type === "if_statement" && field(parent, "condition")?.id === at.id;
    if (wasLen >= 1 && isLen === 0)
        return GO_EXPR_VALUE_PARENTS.test(parent.type) || parent.type === "argument_list" || isCond;
    if (wasLen === 1 && isLen >= 2)
        return (
            GO_EXPR_VALUE_PARENTS.test(parent.type) ||
            isCond ||
            (parent.type === "argument_list" && parent.namedChildren.length > 1)
        );
    return false;
}

/** Checks whether per-slot type changes in a Go multi-return break callers unpacking or returning `callNode`. */
function isGoSlotReturnBroken(callNode, goSlotChanges, callerRoot, ctx) {
    let at = callNode;
    while (at.parent?.type === "parenthesized_expression") at = at.parent;
    const { parent } = at;
    if (parent?.type !== "expression_list" || parent.namedChildren.length !== 1) return false;
    const stmt = parent.parent;
    if (stmt?.type === "short_var_declaration" || stmt?.type === "assignment_statement" || stmt?.type === "var_spec") {
        const lhs =
            stmt.type === "var_spec" ? stmt.childrenForFieldName("name") : (field(stmt, "left")?.namedChildren ?? []);
        const declStmt = stmt.type === "var_spec" && stmt.parent?.type === "var_declaration" ? stmt.parent : stmt;
        const annCls =
            stmt.type === "var_spec" && field(stmt, "type")
                ? classifyType(field(stmt, "type"), "go", callerRoot)
                : null;
        for (const { index, info } of goSlotChanges) {
            const v = lhs[index];
            if (!v || v.type !== "identifier" || v.text === "_") continue;
            if (annCls && fitsCategory(info.was, annCls, "go", ctx) && !fitsCategory(info.is, annCls, "go", ctx))
                return true;
            if (stmt.type === "assignment_statement") {
                const existing = lookupLocalType(v.text, callNode, "go", callerRoot, ctx);
                if (
                    existing &&
                    fitsCategory(info.was, existing, "go", ctx) &&
                    !fitsCategory(info.is, existing, "go", ctx)
                )
                    return true;
            }
            if (localUsedInBlock(v.text, declStmt, (u) => isIncompatibleReturnUse(u, info, "go", callerRoot, ctx)))
                return true;
        }
        return false;
    }
    if (stmt?.type === "return_statement") {
        const enc = enclosingFunction(at);
        const encRet = enc && returnTypeOf(enc, ctx?.callerPath);
        const encCls = encRet ? classifyType(encRet, "go", callerRoot) : null;
        if (encCls?.isMultiReturn) {
            for (const { index, info } of goSlotChanges) {
                const target = encCls.elemTypes[index];
                if (target && fitsCategory(info.was, target, "go", ctx) && !fitsCategory(info.is, target, "go", ctx))
                    return true;
            }
        }
    }
    return false;
}

/**
 * Checks whether a return-type change from `before.returnType` to `now.returnType` breaks `call`.
 * Returns a human-readable break reason string, or null.
 */
export function wrongReturnUse(before, now, call, lang, callerRoot, ctx) {
    const info = returnTypeBreakInfo(before.returnType, now.returnType, lang, before.root, now.root, ctx);
    if (info) {
        const reason = info.becameNullable
            ? `may return ${info.is.raw} now`
            : `returns ${info.is.raw}, not ${info.was.raw}`;
        if (info.valueBecameNullable) {
            if (isRecordValueNullableBroken(call.node)) return reason;
            return null;
        }
        if (info.goArityChanged) {
            return isGoArityBroken(call.node, info.goArityChanged, callerRoot, ctx) ? reason : null;
        }
        if (info.goSlotChanges) {
            return isGoSlotReturnBroken(call.node, info.goSlotChanges, callerRoot, ctx) ? reason : null;
        }
        if (info.innerBreak && isInnerWrapperBroken(call.node, info.innerBreak, lang, callerRoot, ctx)) {
            return reason;
        }
        if (isIncompatibleReturnUse(call.node, info, lang, callerRoot, ctx)) return reason;
        const local = assignedLocalOf(call.node);
        if (local) {
            if (info.becameNullable) {
                if (lang === "ts" && hasUnguardedNullableUse(local.name, local.stmt)) return reason;
            } else if (
                localUsedInBlock(
                    local.name,
                    local.stmt,
                    (useNode) =>
                        isIncompatibleReturnUse(useNode, info, lang, callerRoot, ctx) ||
                        Boolean(
                            info.innerBreak && isInnerWrapperBroken(useNode, info.innerBreak, lang, callerRoot, ctx),
                        ),
                )
            ) {
                return reason;
            }
        }
        return null;
    }
    if (lang === "ts") return wrongUnionWideningReturn(before, now, call, ctx);
    return null;
}

/** True when a classified type can accept a Promise/Future/unknown value (so unawaited use does not fail). */
function isPromiseOrOpen(cls) {
    if (!cls) return true;
    if (cls.kind === "promise" || cls.kind === "open") return true;
    if (cls.kind === "union") return cls.members.some((m) => isPromiseOrOpen(m));
    const compact = (cls.raw ?? "").replace(/\s+/g, "");
    if (compact === "{}") return true;
    if (/(?:Promise|Thenable|Awaitable|Coroutine|AsyncGenerator|Future|Async|Maybe)/i.test(compact)) return true;
    return false;
}

const ASYNC_COMBINATOR_RE =
    /(?:Promise|asyncio|anyio|trio|gather|wait|wait_for|create_task|ensure_future|run_until_complete|shield|start_soon|iscoroutine|isawaitable|spawn|spawn_local|spawn_blocking|block_on|run_until|join|join_all|try_join|select|select_all|timeout|ready|poll|future|Future|Box::pin|Pin::new)\b/;
const PY_SYNC_BUILTINS_RE =
    /^(?:len|int|float|str|bytes|list|dict|set|tuple|sorted|sum|min|max|enumerate|zip|range|next|iter|abs|round|ord|chr|json\.dumps|json\.loads)$/;

/** Checks whether passing an unawaited async call `cur` inside `argList` fails synchronously. */
function isSyncArgUse(cur, argList, lang, ctx) {
    const outer = argList.parent;
    const fnText = (field(outer, "function") ?? outer?.namedChildren?.[0])?.text ?? "";
    if (ASYNC_COMBINATOR_RE.test(fnText)) return false;
    if (lang === "py" && /(?:^|\.)run$/.test(fnText)) return false;
    if (fnText === "expect") {
        const prop = field(outer.parent, "property")?.text ?? "";
        return Boolean(prop) && !/^(?:resolves|rejects)$/.test(prop);
    }
    if (/^assert\.(?:not)?(?:deep)?(?:strict)?Equal$/i.test(fnText)) return true;
    if (lang === "rs") return true;
    if (lang === "py" && PY_SYNC_BUILTINS_RE.test(fnText)) return true;
    if (ctx?.paramTypeAt) {
        const idx = named(argList).findIndex((c) => c.id === cur.id);
        const targetCls = idx >= 0 ? ctx.paramTypeAt(outer, idx) : null;
        if (targetCls && !isPromiseOrOpen(targetCls) && !ctx.isTsPossiblePromiseAlias?.(targetCls)) return true;
    }
    return false;
}

const SYNC_DIRECT_PARENTS =
    /^(?:try_expression|binary_expression|binary_operator|boolean_operator|comparison_operator|not_operator|unary_expression|unary_operator|compound_assignment_expr|augmented_assignment|subscript|subscript_expression|index_expression|template_substitution|interpolation|with_item|spread_element|let_condition|match_expression|if_expression)$/;

/** True when a Rust `field_initializer` expects a concrete non-Future field type for `cur`. */
function isSyncRustFieldInit(p, cur, ctx, rCtx) {
    if (field(p, "value")?.id !== cur.id) return false;
    const structExpr = p.parent?.type === "field_initializer_list" ? p.parent.parent : null;
    const sName =
        structExpr?.type === "struct_expression"
            ? field(structExpr, "name")?.text?.replace(/<.*$/, "").split("::").at(-1)
            : null;
    const fName = field(p, "field")?.text;
    const fCls =
        (sName && fName && rustStructFieldTypeByName(sName, fName, ctx?.callerRoot, rCtx)) ||
        (sName && fName && ctx?.rustFieldTypeOf?.(sName, fName)) ||
        null;
    return Boolean(fCls && !isPromiseOrOpen(fCls));
}

/** Checks Rust/TS declaration, struct field, and assignment parents for synchronous consumption of an unawaited call. */
function isSyncDeclOrAssignParent(p, cur, lang, ctx, rCtx) {
    if (p.type === "variable_declarator") {
        if (/^(?:array|object)_pattern$/.test(field(p, "name")?.type)) return true;
        const ann = lang === "ts" || lang === "js" ? field(p, "type") : null;
        const declCls = ann ? classifyType(ann, lang, ctx?.callerRoot, new Set(), rCtx) : null;
        return Boolean(declCls && !isPromiseOrOpen(declCls) && !ctx?.isTsPossiblePromiseAlias?.(declCls));
    }
    if (lang !== "rs") return false;
    if (p.type === "let_declaration") {
        if (/^(?:tuple|struct|tuple_struct)_pattern$/.test(field(p, "pattern")?.type ?? "")) return true;
        const declCls = field(p, "type")
            ? classifyType(field(p, "type"), lang, ctx?.callerRoot, new Set(), rCtx)
            : null;
        return Boolean(declCls && !isPromiseOrOpen(declCls));
    }
    if (p.type === "field_initializer") return isSyncRustFieldInit(p, cur, ctx, rCtx);
    if (p.type === "assignment_expression" && field(p, "right")?.id === cur.id) {
        const lhs = field(p, "left");
        const lhsCls = lhs?.type === "identifier" ? lookupLocalType(lhs.text, cur, "rs", ctx?.callerRoot, ctx) : null;
        return Boolean(lhsCls && !isPromiseOrOpen(lhsCls));
    }
    return false;
}

/** True when `cur` is directly consumed synchronously by its immediate parent AST node `p`. */
function isSyncParentUse(cur, p, node, lang, ctx, rCtx, isSyncReturn) {
    if (SYNC_DIRECT_PARENTS.test(p.type)) return true;
    if (p.type === "member_expression")
        return field(p, "object")?.id === cur.id && !/^(?:then|catch|finally)$/.test(field(p, "property")?.text ?? "");
    if (p.type === "field_expression") return field(p, "value")?.id === cur.id;
    if (p.type === "attribute")
        return field(p, "object")?.id === cur.id && !/^(?:send|close|throw)$/.test(field(p, "attribute")?.text ?? "");
    if (p.type === "call" || p.type === "call_expression") return field(p, "function")?.id === cur.id;
    if (p.type === "expression_statement") return node.type === "call" || lang === "rs";
    if (p.type === "for_statement" || p.type === "for_in_statement" || p.type === "for_in_clause")
        return field(p, "right")?.id === cur.id;
    if (p.type === "if_statement" || p.type === "while_statement")
        return field(p, "condition")?.id === cur.id || cur.type === "parenthesized_expression";
    if (p.type === "arguments" || p.type === "argument_list") return isSyncArgUse(cur, p, lang, ctx);
    if (p.type === "token_tree") {
        if (lang !== "rs") return false;
        const mac = field(p.parent, "macro")?.text ?? "";
        return !ASYNC_COMBINATOR_RE.test(mac) && !/\bpin\b/.test(mac);
    }
    if (p.type === "return_statement" || p.type === "return_expression" || isImplicitTailReturn(cur, lang))
        return isSyncReturn(cur);
    return isSyncDeclOrAssignParent(p, cur, lang, ctx, rCtx);
}

/**
 * Enhanced synchronous-use check for `make it async` across TS/JS, Python, and Rust.
 * Returns true when `call.node` is clearly used synchronously (not awaited, not `.then(...)`,
 * not passed to `Promise.*`, not returned from an `async`/Promise-returning function).
 */
export function isUsedSynchronously(call, lang, callerPath, ctx = null) {
    let at = call.node;
    while (at.parent?.type === "parenthesized_expression") at = at.parent;
    const { parent } = at;
    if (!parent || parent.type === "await_expression" || parent.type === "await") return false;
    const rCtx = callerResolveCtx(ctx);
    const isSyncReturn = (cur) => {
        const enc = enclosingFunction(cur);
        if (!enc) return false;
        const header = enc.text.slice(0, (field(enc, "body")?.startIndex ?? enc.endIndex) - enc.startIndex);
        if (/\basync\b|Promise\s*<|Future\b|Coroutine\b|Awaitable\b/.test(header)) return false;
        const retNode = returnTypeOf(enc, callerPath);
        if (!retNode) return false;
        if (lang === "ts" || lang === "js" || lang === "py") {
            const retCls = classifyType(retNode, lang, ctx?.callerRoot, new Set(), rCtx);
            if (!retCls || isPromiseOrOpen(retCls) || (lang !== "py" && ctx?.isTsPossiblePromiseAlias?.(retCls)))
                return false;
        }
        return true;
    };
    const isSyncNode = (node) => {
        let cur = node;
        while (cur.parent?.type === "parenthesized_expression") cur = cur.parent;
        const p = cur.parent;
        if (!p || p.type === "await_expression" || p.type === "await") return false;
        return isImplicitTailReturn(cur, lang)
            ? isSyncReturn(cur)
            : isSyncParentUse(cur, p, node, lang, ctx, rCtx, isSyncReturn);
    };
    if (isSyncNode(at)) return true;
    const local = assignedLocalOf(at);
    if (local) {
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
/** Unwraps annotations and follows local/cross-file type aliases (depth <= 2) to a `function_type` or `call_signature`. */
function resolveCallbackFnType(expectedFnTypeNode, callerRoot, ctx) {
    let fnType = expectedFnTypeNode,
        curRoot = callerRoot,
        curPath = ctx?.callerPath ?? "",
        crossDepth = 0,
        hops = 0;
    const seen = new Set();
    while (fnType && !seen.has(fnType.id) && hops++ < 16) {
        seen.add(fnType.id);
        if (fnType.type === "type_annotation" || fnType.type === "parenthesized_type") {
            fnType = fnType.namedChildren[0];
            continue;
        }
        if ((fnType.type !== "type_identifier" && fnType.type !== "qualified_type") || !curRoot) break;
        const key = `${curPath}:${fnType.text}`;
        if (seen.has(key)) break;
        seen.add(key);
        const alias = aliasesIn(curRoot).get(fnType.text);
        if (alias) {
            fnType = alias;
            continue;
        }
        if (!ctx?.before || !curPath || crossDepth >= 2) break;
        const hit = resolveCrossFileDecl(ctx.before, curPath, fnType.text, { isType: true });
        const crossAlias = hit?.root && aliasesIn(hit.root).get(hit.name);
        if (!crossAlias) break;
        fnType = crossAlias;
        curRoot = hit.root;
        curPath = hit.path;
        crossDepth++;
    }
    return fnType && (fnType.type === "function_type" || fnType.type === "call_signature")
        ? { fnType, curRoot, curPath }
        : null;
}

/** Extracts expected min/max parameter arity and per-slot type AST nodes from a `function_type` parameter list. */
function parseExpectedCallbackParams(expParamsNode, lang) {
    let expMin = 0,
        expMax = 0,
        expIsOpen = false;
    const expParamTypes = [];
    const pushSlots = (count, tNode) => {
        if (!expIsOpen) for (let k = 0; k < count; k++) expParamTypes.push(tNode);
    };
    for (const p of named(expParamsNode)) {
        if (p.type === "required_parameter" && field(p, "pattern")?.type === "this") continue;
        if (p.type === "variadic_parameter_declaration" || field(p, "pattern")?.type === "rest_pattern") {
            expIsOpen = true;
            expMax = Infinity;
            continue;
        }
        const count = p.type === "parameter_declaration" ? Math.max(1, p.childrenForFieldName("name").length) : 1;
        const isOpt = p.type === "optional_parameter";
        if (!isOpt) expMin += count;
        expMax += count;
        pushSlots(count, field(p, "type") ?? (lang === "rs" && !isOpt ? p : null));
    }
    return { expMin, expMax, expIsOpen, expParamTypes };
}

/** Checks callback arity mismatch (`before` fitted `exp`, `now` does not), returning reason or null. */
function callbackArityMismatch(before, now, { expMin, expMax, expIsOpen }) {
    const oldReq = before.signature.places.filter((p) => !p.isOptional).length;
    const newReq = now.signature.places.filter((p) => !p.isOptional).length;
    const oldMax = before.signature.isOpen ? Infinity : before.signature.places.length;
    const newMax = now.signature.isOpen ? Infinity : now.signature.places.length;
    const fitsBefore =
        expMin >= oldReq && (expIsOpen ? before.signature.isOpen || oldMax === Infinity : expMax <= oldMax);
    const failsNow = expMin < newReq || (expIsOpen ? !now.signature.isOpen && newReq > expMin : expMax > newMax);
    if (!fitsBefore || !failsNow) return null;
    return expMin < newReq
        ? `needs ${newReq} argument${newReq === 1 ? "" : "s"}, not ${expMin}`
        : `takes at most ${newMax} argument${newMax === 1 ? "" : "s"}`;
}

/** Checks per-slot callback parameter types against `expParamTypes`, returning mismatch reason or null. */
function callbackParamTypeMismatch(before, now, expParamTypes, lang, curRoot, expCtx, bCtx, aCtx, ctx) {
    for (let i = 0; i < expParamTypes.length; i++) {
        const expTypeNode = expParamTypes[i],
            wasParam = before.signature.places[i],
            isParam = now.signature.places[i];
        if (!expTypeNode || !wasParam?.type || !isParam?.type) continue;
        const expCls = classifyType(expTypeNode, lang, curRoot, new Set(), expCtx);
        const wasCls = classifyType(wasParam.type, lang, before.root, new Set(), bCtx);
        const isCls = classifyType(isParam.type, lang, now.root, new Set(), aCtx);
        if (
            expCls &&
            wasCls &&
            isCls &&
            expCls.kind !== "open" &&
            isCls.kind !== "open" &&
            wasCls.raw !== isCls.raw &&
            fitsCategory(expCls, wasCls, lang, ctx) &&
            !fitsCategory(expCls, isCls, lang, ctx)
        ) {
            return `takes ${isCls.raw} for parameter ${i + 1}, not ${wasCls.raw}`;
        }
    }
    return null;
}

/**
 * Checks whether passing `fn` as a callback value to an expected function type `expectedFnType`
 * (e.g. Go `func(http.Handler) http.Handler`, TS `(strings: TemplateStringsArray, ...values: T[]) => R`)
 * fitted `before` and no longer fits `now`.
 */
export function wrongCallbackSignature(before, now, expectedFnTypeNode, lang, callerRoot, ctx = null) {
    const resolved = resolveCallbackFnType(expectedFnTypeNode, callerRoot, ctx);
    if (!resolved) return null;
    const { fnType, curRoot, curPath } = resolved;
    const expParamsNode = field(fnType, "parameters");
    const expRetNode = field(fnType, "result") ?? field(fnType, "return_type");
    if (!expParamsNode) return null;
    const parsed = parseExpectedCallbackParams(expParamsNode, lang);
    const arityErr = callbackArityMismatch(before, now, parsed);
    if (arityErr) return arityErr;
    const expCtx = ctx?.before && curPath ? { project: ctx.before, path: curPath, depth: 0 } : null;
    const bCtx = ctx?.before && ctx?.editedPath ? { project: ctx.before, path: ctx.editedPath, depth: 0 } : null;
    const aCtx = ctx?.after && ctx?.editedPath ? { project: ctx.after, path: ctx.editedPath, depth: 0 } : null;
    const paramErr = callbackParamTypeMismatch(
        before,
        now,
        parsed.expParamTypes,
        lang,
        curRoot,
        expCtx,
        bCtx,
        aCtx,
        ctx,
    );
    if (paramErr) return paramErr;
    if (expRetNode && before.returnType && now.returnType) {
        const expRet = classifyType(expRetNode, lang, curRoot, new Set(), expCtx);
        const wasRet = classifyType(before.returnType, lang, before.root, new Set(), bCtx);
        const isRet = classifyType(now.returnType, lang, now.root, new Set(), aCtx);
        if (
            expRet &&
            wasRet &&
            isRet &&
            fitsCategory(wasRet, expRet, lang, ctx) &&
            !fitsCategory(isRet, expRet, lang, ctx)
        )
            return `returns ${isRet.raw}, not ${wasRet.raw}`;
    }
    return null;
}
