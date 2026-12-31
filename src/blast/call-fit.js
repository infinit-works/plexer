/**
 * Whether the arguments of a call fit the parameters of a function, from the syntax trees of both: their number, their
 * names, their order and the kinds of plain types. Where links already go by the number of arguments, only the last two
 * are for this file.
 */
import { child, field, named } from "../graph/types/nodes.js";
import { pushMap } from "../util/paths.js";
import { escapeRegExp, plural } from "../util/spans.js";
import { demandsOf, hasDemands } from "./guards.js";
import {
    addedRustGenericBounds,
    isKnownCheckableRustTrait,
    resolveRustBoundClosure,
    rustConcreteTypeHasTrait,
    rustTypeParamBounds,
} from "./rust-cfg.js";
import { missingIn, requiredIn, tsFreshObjectLiteralExtraKeys, tsPropsOfType, writtenType } from "./shape-fit.js";
import { tsLiteralKey } from "./ts-fit.js";
import {
    classifyType,
    isArgTypeBroken,
    isUsedSynchronously,
    langOfPath,
    returnTypeOf,
    typeOfArg,
    wrongReturnUse,
} from "./type-fit.js";

const LUAU = /\.luau?$/,
    PYTHON = /\.pyi?$/;
/** In these files, a function can get fewer arguments than it has parameters. A call can pass more, also in PHP. */
const LOOSE = /\.[cm]?jsx?$/,
    PHP = /\.(?:php|phtml)$/;

const patternOf = (node) => ({
    name: field(node, "pattern").text.replace(/^(?:\.\.\.|mut\s+)/, ""),
    type: writtenType(node),
});

/** Whether a Luau type allows nothing, also by another name in its file. */
function canBeNil(type) {
    if (type.type === "optional_type" || /\bnil\b|^(?:any|unknown)$/.test(type.text)) return true;
    if (!/^\w+$/.test(type.text)) return false;
    let root = type;
    while (root.parent) root = root.parent;
    return new RegExp(
        `^\\s*(?:export\\s+)?type\\s+${type.text}\\s*=.*(?:\\?\\s*$|\\bnil\\b|=\\s*(?:any|unknown)\\s*$)`,
        "m",
    ).test(root.text);
}

/**
 * What a function takes by the type of the parameter in the syntax tree: `{ name, type, isOptional }`, any number with
 * `isRest`, or any name with `takesNames`.
 */
const PARAMETERS = {
    // Python. What comes after `*` or `*args` only goes by its name.
    identifier: (node) => ({ name: node.text }),
    default_parameter: (node) => ({ name: field(node, "name").text, isOptional: true, value: field(node, "value") }),
    typed_default_parameter: (node) => ({ ...PARAMETERS.default_parameter(node), type: field(node, "type") }),
    typed_parameter: (node) => ({
        ...PARAMETERS[node.namedChildren[0].type](node.namedChildren[0]),
        type: field(node, "type"),
    }),
    list_splat_pattern: () => ({ isRest: true }),
    dictionary_splat_pattern: () => ({ takesNames: true }),
    keyword_separator: () => ({ isMark: true }),
    positional_separator: () => ({ isPosOnlyMark: true }),
    // TypeScript
    required_parameter(node) {
        const { type } = field(node, "pattern"),
            value = field(node, "value");
        return type === "this"
            ? null
            : { ...patternOf(node), isRest: type === "rest_pattern", isOptional: Boolean(value), value };
    },
    // Ruby has these too.
    optional_parameter: (node) =>
        field(node, "pattern") ? { ...patternOf(node), isOptional: true } : PARAMETERS.default_parameter(node),
    // Ruby
    keyword_parameter: (node) => ({
        name: field(node, "name").text,
        isByName: true,
        isOptional: Boolean(field(node, "value")),
    }),
    splat_parameter: () => ({ isRest: true }),
    hash_splat_parameter: () => ({ takesNames: true }),
    // Go
    parameter_declaration(node) {
        const type = field(node, "type"),
            names = node.childrenForFieldName("name");
        return names.length ? names.map(({ text }) => ({ name: text, type })) : { type };
    },
    variadic_parameter_declaration: () => ({ isRest: true }),
    // PHP
    simple_parameter: (node) => ({
        name: field(node, "name").text.slice(1),
        isOptional: Boolean(field(node, "default_value")),
    }),
    property_promotion_parameter: (node) => PARAMETERS.simple_parameter(node),
    variadic_parameter: () => ({ isRest: true }),
    // Java
    formal_parameter: (node) => ({ name: field(node, "name").text }),
    // Rust and Luau
    parameter(node) {
        if (field(node, "pattern")) return patternOf(node);
        const [name, type] = node.namedChildren;
        if (name?.type === "vararg_expression") return { isRest: true };
        return { name: name?.text, type, isOptional: !type || canBeNil(type) };
    },
};

/** Plain types by what they take: these literals, or none of them. */
const PLAIN = {
    number: /^(?:int|float|complex|number|bigint|byte|rune|[iuf](?:8|16|32|64|128)|[iu]size|u?int(?:8|16|32|64)|float(?:32|64))$/,
    string: /^(?:string|str|String|&str)$/,
    boolean: /^bool(?:ean)?$/,
    nothing: /^(?:symbol|bytes|char|error|buffer|thread)$/,
};
const KINDS = { array_type: "list", tuple_type: "list", slice_type: "list", function_type: "function" };
const LITERALS = {
    number: /^(?:number|integer|float|(?:int|integer|float)_literal)$/,
    string: /^(?:string|template_string|(?:interpreted_|raw_)?string_literal)$/,
    boolean: /^(?:true|false|boolean|boolean_literal)$/,
    list: /^array$/,
    function: /^(?:arrow_function|function_expression|function_definition)$/,
};
const keyFor = (table, text) => Object.keys(table).find((key) => table[key].test(text)) ?? null;

/** What a type takes, by the name in `LITERALS`, "nothing" for none of them. Null when that is not known. */
function takenBy(type) {
    const taken = type && (KINDS[type.type] ?? keyFor(PLAIN, type.text));
    // A project can have such a name of its own.
    return taken === "nothing" && type.type === "type_identifier" && type.text !== "error" ? null : taken;
}

/** The kind of a literal, null for all other code. Python writes `b"…"` for bytes. */
function literalKind(node) {
    if (/^unary_/.test(node.type)) return literalKind(node.namedChildren[0]) === "number" ? "number" : null;
    return /^[bB][rR]?["']|^[rR][bB]/.test(node.text) ? null : keyFor(LITERALS, node.type);
}

/** Whether an argument is surely of the old type and surely not of the new one. In Python, `True` is a number too. */
function isOfOldType(arg, was, is) {
    const kind = literalKind(arg),
        [old, now] = [was, is].map(({ type }) => takenBy(type));
    return kind !== null && kind === old && now !== null && now !== kind && !(kind === "boolean" && now === "number");
}

const nameOfType = (type) => (KINDS[type.type] ? `a ${KINDS[type.type]}` : type.text);

function readParameters(list, isMethod) {
    const places = [],
        onlyByName = [],
        signature = { places, onlyByName, isOpen: false, takesNames: false };
    let isByName = false,
        afterKwargs = false;
    for (const one of (list.type === "identifier" ? [list] : named(list)).flatMap(
        (node) => PARAMETERS[node.type]?.(node) ?? [],
    )) {
        if (one.takesNames) {
            signature.takesNames = true;
            isByName = true;
            afterKwargs = true;
        } else if (one.isRest) {
            if (!afterKwargs) signature.isOpen = true;
            isByName = true;
        } else if (one.isPosOnlyMark) {
            for (const p of places) p.isPosOnly = true;
        } else if (one.isMark) {
            isByName = true;
        } else {
            (isByName || one.isByName ? onlyByName : places).push(one);
        }
    }
    if (isMethod) places.shift();
    return signature;
}

function nameOfFunction(node) {
    const holder = node.parent?.type === "parenthesized_expression" ? node.parent.parent : node.parent;
    const own = field(node, "name");
    if (own || !/^(?:variable_declarator|public_field_definition|pair)$/.test(holder?.type)) return own;
    return field(holder, "name") ?? field(holder, "key");
}

function decoratorsOf({ parent }) {
    return parent.type === "decorated_definition"
        ? named(parent)
              .filter(({ type }) => type === "decorator")
              .map(({ text }) => text)
        : [];
}

/** Whether a Python method gets its instance or class as its first parameter without an argument. */
function hasReceiver(node) {
    let at = node.parent;
    while (at && !/^(?:class|function)_definition$/.test(at.type)) at = at.parent; // A method can be inside an `if`.
    return at?.type === "class_definition" && !decoratorsOf(node).includes("@staticmethod");
}

/** Python decorators that leave the parameters as they are. Any other one can pass something itself. */
export const KEEPS_PARAMETERS =
    /^@(?:staticmethod|classmethod|property|override|overload|final|(?:functools\.)?(?:lru_cache|cache|wraps)|(?:abc\.)?abstractmethod|(?:contextlib\.)?(?:async)?contextmanager|(?:(?:t|typing|typing_extensions)\.)?(?:override|overload|final))\b/;

const NON_TYPEVAR_PY_TYPE = /^(?:Any|object|str|int|float|bool|bytes|bytearray|None|list|dict|set|tuple|Callable)$/;

/**
 * True when a Python function definition is an identity-typed pass-through decorator (`def dec(f: F) -> F:` or
 * `def dec(f: Callable[P, R]) -> Callable[P, R]:`), which by PEP 484 preserves the decorated function's signature.
 */
export function isIdentityPythonDecorator(fn) {
    if (!fn || fn.lang !== "py" || fn.signature.isOpen || fn.signature.takesNames) return false;
    if (fn.signature.places.length !== 1 || fn.signature.onlyByName.length > 0) return false;
    const pType = fn.signature.places[0]?.type?.text?.replace(/\s+/g, " ").trim();
    const rType = fn.returnType?.text?.replace(/\s+/g, " ").trim();
    if (!pType || !rType || pType !== rType) return false;
    if (/^[A-Za-z_]\w*$/.test(pType)) return !NON_TYPEVAR_PY_TYPE.test(pType);
    return /^(?:(?:t|typing)\.)?Callable\s*\[/.test(pType);
}

/** Whether a call gives something to wait for. What another decorator makes of a function is not known. */
function isAsync(node) {
    const start = field(node, "name") ?? field(node, "parameters") ?? field(node, "parameter"),
        before = node.text.slice(0, start.startIndex - node.startIndex);
    const retText = field(node, "return_type")?.text ?? "";
    if (!/\basync\b/.test(before) && !/^(?::\s*)?Promise\s*</.test(retText) && !/\bFuture\b/.test(retText))
        return false;
    return decoratorsOf(node).every((text) =>
        /^@(?:(?:static|class)method|(?:typing\.)?(?:override|final))$/.test(text),
    );
}

/** `get text() {…}` runs without a call. In `page.text("a")`, the call is that of its result. */
const isGetter = (node) => node.children.some(({ type }) => type === "get");

const FUNCTIONS = new WeakMap();

/** Resolves a TS type node on a `variable_declarator` (`const fn: CallableType = ...`) to its call signatures or function type. */
function tsCallSignaturesFor(typeNode, root) {
    let cur = typeNode;
    const seen = new Set();
    let hops = 0;
    while (cur && !seen.has(cur.id) && hops++ < 16) {
        seen.add(cur.id);
        if (cur.type === "type_annotation" || cur.type === "parenthesized_type") {
            cur = cur.namedChildren[0];
            continue;
        }
        if (cur.type === "type_identifier") {
            if (seen.has(`name:${cur.text}`)) break;
            seen.add(`name:${cur.text}`);
            let target = null;
            const walk = (n) => {
                if (target) return;
                if (n.type === "type_alias_declaration" || n.type === "interface_declaration") {
                    if (field(n, "name")?.text === cur.text) {
                        target = n.type === "interface_declaration" ? field(n, "body") : field(n, "value");
                        return;
                    }
                }
                if (n === root || n.type === "export_statement") for (const c of n.namedChildren) walk(c);
            };
            walk(root);
            cur = target;
            continue;
        }
        break;
    }
    if (!cur) return null;
    if (cur.type === "function_type") return [cur];
    if (cur.type === "object_type" || cur.type === "interface_body") {
        const sigs = named(cur).filter((m) => m.type === "call_signature");
        return sigs.length ? sigs : null;
    }
    return null;
}

/** Counts non-lifetime generic type parameter arity `{ min, max }` on a Rust function/method node, or null. */
function rustFnGenericArity(node) {
    const tp = field(node, "type_parameters");
    if (!tp) return { min: 0, max: 0 };
    let min = 0,
        max = 0;
    for (const p of named(tp)) {
        if (p.type === "lifetime") continue;
        max++;
        if (p.type !== "optional_type_parameter") min++;
    }
    return { min, max };
}

/** The functions of a file, as `{ name, line, signature, … }`. */
export function functionsOf(path, root) {
    if (!root) return [];
    if (FUNCTIONS.has(root)) return FUNCTIONS.get(root);
    const found = [];
    FUNCTIONS.set(root, found);
    const isTs = /\.[cm]?tsx?$/.test(path);
    const isRs = path.endsWith(".rs");
    const makeEntry = (node, nameNode, list, extra = {}) => {
        const signature = readParameters(list, PYTHON.test(path) && hasReceiver(node));
        const code = field(node, "body");
        const decs = decoratorsOf(node);
        return {
            name: nameNode.text.split(/[.:]/).at(-1),
            line: nameNode.startPosition.row + 1,
            signature,
            returnType: returnTypeOf(node, path),
            lang: langOfPath(path),
            root,
            declNode: node,
            ...(isRs ? { genericArity: rustFnGenericArity(node) } : {}),
            all: found,
            code,
            body: code?.text ?? "",
            decorators: decs,
            isOverloadDecl:
                /^(?:function_signature|method_signature|call_signature)$/.test(node.type) ||
                (PYTHON.test(path) && decs.some((d) => /^@(?:(?:t|typing|typing_extensions)\.)?overload\b/.test(d))),
            isColon: nameNode.type === "method_index_expression",
            isAsync: isAsync(node),
            isWrapped: !decs.every((text) => KEEPS_PARAMETERS.test(text)),
            isLoose: LOOSE.test(path),
            hasTypes: !hasDemands(path),
            isRuby: path.endsWith(".rb"),
            isHash: path.endsWith(".rb") && !signature.onlyByName.length && !signature.takesNames,
            ...extra,
        };
    };
    const visit = (node) => {
        // TS callable property signature on an interface/object type (`requestIP?: (req: Request) => ...`).
        if (isTs && node.type === "property_signature") {
            let t = field(node, "type");
            while (t && /^(?:type_annotation|parenthesized_type)$/.test(t.type)) t = t.namedChildren[0];
            if (t?.type === "function_type") {
                const pName = field(node, "name"),
                    pList = field(t, "parameters");
                let ownerName = null;
                for (let at = node.parent; at; at = at.parent) {
                    if (at.type === "interface_declaration" || at.type === "type_alias_declaration") {
                        ownerName = field(at, "name")?.text ?? null;
                        break;
                    }
                }
                if (pName && pList && ownerName) {
                    found.push(makeEntry(t, pName, pList, { ownerName, isPropFn: true, isOverloadDecl: true }));
                }
            }
        }
        // TS factory-created typed callable `const parse: (s: string) => Result = makeParser()`.
        if (isTs && node.type === "variable_declarator") {
            const varName = field(node, "name");
            const varType = field(node, "type");
            let val = field(node, "value");
            while (val?.type === "parenthesized_expression") val = val.namedChildren[0];
            const isFnLiteral = /^(?:arrow_function|function_expression)$/.test(val?.type ?? "");
            if (varName?.type === "identifier" && varType && !isFnLiteral) {
                const callSigs = tsCallSignaturesFor(varType, root);
                if (callSigs) {
                    for (const sig of callSigs) {
                        const sigList = field(sig, "parameters");
                        if (sigList) {
                            found.push(makeEntry(sig, varName, sigList, { isOverloadDecl: true, isVarFn: true }));
                        }
                    }
                }
            }
        }
        const list = field(node, "parameters") ?? field(node, "parameter"),
            name = list && nameOfFunction(node);
        if (name && !isGetter(node)) {
            // TS typed callable variable (`export const f: CallableInterface = (a, b) => ...`) inherits overload signatures.
            const holder = node.parent?.type === "parenthesized_expression" ? node.parent.parent : node.parent;
            const varType = isTs && holder?.type === "variable_declarator" ? field(holder, "type") : null;
            const callSigs = varType ? tsCallSignaturesFor(varType, root) : null;
            if (callSigs) {
                const asyncFlag = isAsync(node);
                for (const sig of callSigs) {
                    const sigList = field(sig, "parameters");
                    if (sigList) {
                        found.push(
                            makeEntry(sig, name, sigList, {
                                isAsync: asyncFlag || isAsync(sig),
                                isOverloadDecl: true,
                            }),
                        );
                    }
                }
            } else {
                found.push(makeEntry(node, name, list));
            }
        }
        node.namedChildren.forEach(visit);
    };
    visit(root);
    return found;
}

const PY_KNOWN_SAFE_BASES =
    /^(?:object|Generic|Protocol|NamedTuple|(?:t|typing|typing_extensions)\.(?:Generic|Protocol|NamedTuple))$/;

/** Parses one Python dataclass/NamedTuple annotated field assignment into `{ entry, kwOnly }` or null. */
function parsePythonRecordField(stmt, isDataclass, kwOnly) {
    if (stmt.type !== "expression_statement" || stmt.namedChildren[0]?.type !== "assignment") return null;
    const asgn = stmt.namedChildren[0];
    const lhs = field(asgn, "left"),
        typeNode = field(asgn, "type"),
        rhs = field(asgn, "right");
    if (lhs?.type !== "identifier" || !typeNode) return null;
    const typeText = typeNode.text.trim();
    if (/\bClassVar\b/.test(typeText)) return null;
    if (isDataclass && /\bKW_ONLY\b/.test(typeText)) return { setKwOnly: true };
    let isOptional = Boolean(rhs);
    let fieldKwOnly = kwOnly;
    if (isDataclass && rhs?.type === "call" && /(?:^|\.)field$/.test(field(rhs, "function")?.text ?? "")) {
        const rhsText = rhs.text;
        if (/\binit\s*=\s*False\b/.test(rhsText)) return null;
        isOptional = /\bdefault(?:_factory)?\s*=/.test(rhsText);
        if (/\bkw_only\s*=\s*True\b/.test(rhsText)) fieldKwOnly = true;
        else if (/\bkw_only\s*=\s*False\b/.test(rhsText)) fieldKwOnly = false;
    }
    return { entry: { name: lhs.text, type: typeNode, isOptional }, fieldKwOnly };
}

/** Extracts dataclass / NamedTuple field parameters from a Python `class_definition`, or null if unsupported. */
function pythonRecordFieldsFromClass(clsNode, isDataclass, defaultKwOnly) {
    const body = field(clsNode, "body");
    if (!body) return null;
    const supers = named(field(clsNode, "superclasses"));
    if (supers.some((s) => !PY_KNOWN_SAFE_BASES.test(s.text.replace(/\[.*$/, "").trim()))) return null;
    const places = [],
        onlyByName = [];
    let kwOnly = defaultKwOnly;
    for (const stmt of body.namedChildren) {
        const fnDef = stmt.type === "decorated_definition" ? field(stmt, "definition") : stmt;
        if (fnDef?.type === "function_definition") {
            const fnName = field(fnDef, "name")?.text;
            if (fnName === "__init__" || (!isDataclass && fnName === "__new__")) return null;
            continue;
        }
        const parsed = parsePythonRecordField(stmt, isDataclass, kwOnly);
        if (!parsed) continue;
        if (parsed.setKwOnly) kwOnly = true;
        else (parsed.fieldKwOnly ? onlyByName : places).push(parsed.entry);
    }
    return places.length || onlyByName.length ? { places, onlyByName, isOpen: false, takesNames: false } : null;
}

/** Synthesizes virtual constructor signatures for Python `@dataclass` and `NamedTuple` classes in `root`. */
export function pythonRecordConstructors(path, root) {
    if (!PYTHON.test(path) || !root) return new Map();
    const out = new Map();
    const visit = (node) => {
        if (node.type === "class_definition") {
            const nameNode = field(node, "name");
            if (!nameNode) return;
            const decs = decoratorsOf(node);
            const dcDec = decs.find((d) => /^@(?:dataclasses\.)?dataclass\b/.test(d));
            if (dcDec && /\binit\s*=\s*False\b/.test(dcDec)) return;
            const supers = named(field(node, "superclasses")).map((s) => s.text.replace(/\[.*$/, "").trim());
            const isNamedTuple = supers.some((s) => /^(?:(?:t|typing|typing_extensions)\.)?NamedTuple$/.test(s));
            if (dcDec || isNamedTuple) {
                const defaultKwOnly = Boolean(dcDec && /\bkw_only\s*=\s*True\b/.test(dcDec));
                const sig = pythonRecordFieldsFromClass(node, Boolean(dcDec), defaultKwOnly);
                if (sig) {
                    out.set(nameNode.text, {
                        name: nameNode.text,
                        line: nameNode.startPosition.row + 1,
                        signature: sig,
                        returnType: null,
                        lang: "py",
                        root,
                        declNode: node,
                        all: [],
                        code: null,
                        body: "",
                        decorators: [],
                        isOverloadDecl: false,
                        isColon: false,
                        isAsync: false,
                        isWrapped: false,
                        isLoose: false,
                        hasTypes: true,
                        isRuby: false,
                        isHash: false,
                        isSyntheticCtor: true,
                    });
                }
            }
            return;
        }
        if (
            node === root ||
            node.type === "decorated_definition" ||
            node.type === "if_statement" ||
            node.type === "block"
        ) {
            for (const c of node.namedChildren) visit(c);
        }
    };
    visit(root);
    return out;
}

const NAME_OF_CALLED = {
    member_expression: "property",
    attribute: "attribute",
    selector_expression: "field",
    field_expression: "field",
    scoped_identifier: "name",
    dot_index_expression: "field",
    method_index_expression: "method",
};
const SPREAD = /^(?:list_splat|spread_element|variadic_argument|vararg_expression|splat_argument)$/;

const CALL_TYPES = new Set([
    "call",
    "call_expression",
    "function_call_expression",
    "member_call_expression",
    "scoped_call_expression",
    "new_expression",
    "function_call",
    "method_invocation",
    "object_creation_expression",
]);

function readCall(node, called, path) {
    const list = field(node, "arguments") ?? child(node, "arguments"),
        all = list?.type === "generator_expression" ? [list] : named(list);
    const call = {
        node,
        args: [],
        names: [],
        namedArgs: [],
        isLoose: LOOSE.test(path) || PHP.test(path),
        isColon: called.type === "method_index_expression",
    };
    // In Luau, `save(load())` passes all results of `load`. In Go, a call that fitted one parameter got one.
    const isMany = (one) => LUAU.test(path) && one === all.at(-1) && one.type === "function_call";
    for (const one of all) {
        const name =
            one.type === "pair" && field(one, "key").type !== "hash_key_symbol"
                ? null
                : field(one, one.type === "pair" ? "key" : "name");
        if (name && /^(?:keyword_argument|argument|pair)$/.test(one.type)) {
            call.names.push(name.text);
            if (one.type === "keyword_argument") {
                const value = field(one, "value");
                if (value) call.namedArgs.push({ name: name.text, value });
            }
        } else if (/^(?:dictionary_splat|hash_splat_argument)$/.test(one.type)) call.hasNamedSpread = true;
        else if (one.type === "block_argument") continue;
        else if (SPREAD.test(one.type) || one.namedChildren[0]?.type === "variadic_unpacking" || isMany(one))
            call.hasSpread = true;
        else call.args.push(one);
    }
    return call;
}

/** What a call calls. For `Store.new` in Ruby, that is the class. */
function calledIn(node) {
    const method = field(node, "method"),
        called = method?.text === "new" ? (field(node, "receiver") ?? method) : method;
    let target =
        called ??
        field(node, "function") ??
        field(node, "constructor") ??
        field(node, "name") ??
        field(node, "type") ??
        node.namedChildren[0];
    while (target?.type === "non_null_expression" || target?.type === "parenthesized_expression")
        target = target.namedChildren[0];
    return target;
}

/** The calls in a file by their line, and by their line and the name of what they call. */
export function callsOf(path, root) {
    const found = new Map();
    const isPy = PYTHON.test(path);
    const visit = (node) => {
        const kids = node.children;
        if (!kids?.length) return;
        const type = node.type;
        if (CALL_TYPES.has(type) && field(node, "arguments")?.type !== "template_string") {
            const called = calledIn(node),
                name = field(called, NAME_OF_CALLED[called?.type]) ?? called;
            const key = name && `${name.startPosition.row + 1} ${name.text}`;
            const call = key ? readCall(node, called, path) : null;
            if (key && !/^(?:import|require)$/.test(name.text))
                pushMap(found, String(name.startPosition.row + 1), call);
            if (key) pushMap(found, key, call);
        } else if (isPy && type === "decorator") {
            // Bare Python `@expr` decorator invokes `expr(decorated_fn)` with 1 positional argument.
            const expr = node.namedChildren[0];
            if (expr && (expr.type === "identifier" || expr.type === "attribute")) {
                const name = field(expr, "attribute") ?? expr;
                const decorated = node.parent && field(node.parent, "definition");
                if (name && decorated) {
                    const key = `${name.startPosition.row + 1} ${name.text}`;
                    const call = {
                        node,
                        args: [decorated],
                        names: [],
                        namedArgs: [],
                        isLoose: false,
                        isColon: false,
                        isDecoratorApply: true,
                    };
                    pushMap(found, String(name.startPosition.row + 1), call);
                    pushMap(found, key, call);
                }
            }
        }
        for (let i = 0; i < kids.length; i++) {
            const ch = kids[i];
            if (ch.isNamed && ch.children?.length) visit(ch);
        }
    };
    if (root) visit(root);
    return found;
}

/**
 * The calls of a name on a line. After `const { save: store } = api`, the code has another name for it: then it is
 * known for the only call there.
 */
export function callsAt(calls, line, name) {
    const [only, ...others] = calls.get(String(line)) ?? [];
    return calls.get(`${line} ${name}`) ?? (only && !others.length ? [only] : null);
}

/**
 * The calls of a function by the variable that a line gives it to, as in `const run = tools.default; run(1);`: `{ line,
 * all }` for each line.
 */
export function callsByVariable(calls, root, line, name) {
    const found = [],
        isIt = new RegExp(`(?:^|\\.)${escapeRegExp(name)}$`);
    const visit = (node) => {
        if (node.type === "variable_declarator") found.push(node);
        node.namedChildren.forEach(visit);
    };
    if (root) visit(root);
    const one = found.find(
        (node) =>
            node.startPosition.row + 1 === line &&
            field(node, "name").type === "identifier" &&
            isIt.test(field(node, "value")?.text),
    );
    if (!one?.parent.text.startsWith("const")) return [];
    const { text } = field(one, "name"),
        scope = one.parent.parent;
    if (found.filter((node) => field(node, "name").text === text).length > 1) return [];
    const isOwn = ({ node }) =>
        node.startIndex > one.endIndex && node.endIndex <= scope.endIndex && calledIn(node).text === text;
    return [...calls]
        .filter(([key]) => key.endsWith(` ${text}`))
        .map(([key, all]) => ({ line: parseInt(key, 10), all: all.filter(isOwn) }));
}

const FUNCTION = /function|^(?:method_definition|class_body)$/;
/**
 * The part of a statement that always runs, by its type. Of the others, all of it does, and of a `try` nothing says so.
 */
const ALWAYS_RUN = {
    if_statement: "condition",
    ternary_expression: "condition",
    while_statement: "condition",
    for_in_statement: "right",
    for_statement: "initializer",
    switch_statement: "value",
    try_statement: null,
};

/** Whether this place in a statement surely runs. */
function isSurelyRun(node, statement) {
    for (let at = node; at.id !== statement.id; at = at.parent) {
        const { parent } = at,
            part = ALWAYS_RUN[parent.type];
        if (FUNCTION.test(parent.type) || (part !== undefined && (part === null || field(parent, part)?.id !== at.id)))
            return false;
        if (
            parent.type === "binary_expression" &&
            /^(?:&&|\|\||\?\?)$/.test(field(parent, "operator").text) &&
            field(parent, "right").id === at.id
        )
            return false;
    }
    return true;
}

function firstMention(node, name) {
    if (/identifier/.test(node.type) && node.type !== "property_identifier" && node.text === name) return node;
    for (const one of node.namedChildren) {
        const found = firstMention(one, name);
        if (found) return found;
    }
    return null;
}

/**
 * Whether JavaScript code can't go on with nothing for a parameter: it reads a member of it, calls it, calculates with
 * it, or hands it to a function that does. Only the first place that has the name tells, since code can check the
 * parameter there or give it a value.
 */
function isNeeded(name, { body, code, all }, depth = 0) {
    if (/^[{[]/.test(name)) return true; // Nothing can be unpacked.
    if (!code || /\barguments\b/.test(body)) return false;
    if (demandsOf(code).some((one) => one.name === name && !one.key)) return true;
    const isUse = (node) => {
        const { parent } = node,
            isOptional = parent.children.some(({ type }) => type === "optional_chain");
        switch (parent.type) {
            case "member_expression":
            case "subscript_expression":
                return field(parent, "object")?.id === node.id && !isOptional;
            case "call_expression":
                return field(parent, "function").id === node.id && !isOptional;
            case "template_substitution":
                return true; // It would say "undefined".
            case "binary_expression":
                return /^(?:[-+*/%]|\*\*)$/.test(field(parent, "operator").text);
            case "for_in_statement":
                return field(parent, "right").id === node.id;
            case "arguments": {
                const [called, ...others] = all.filter((one) => one.name === field(parent.parent, "function")?.text);
                const to = others.length
                    ? null
                    : called?.signature.places[named(parent).findIndex(({ id }) => id === node.id)];
                return Boolean(to?.name && !to.isOptional && depth < 3 && isNeeded(to.name, called, depth + 1));
            }
            default:
                return false;
        }
    };
    for (const statement of code.type === "statement_block" ? named(code) : [code]) {
        const first = firstMention(statement, name);
        if (first) return isSurelyRun(first, statement) && isUse(first);
        if (/\breturn\b/.test(statement.text)) return false;
    }
    return false;
}

/**
 * The keys that a function without types throws without, for one of its parameters. `null` stands for the whole
 * argument.
 */
function demandedOf({ name, value }, { code, hasTypes }) {
    if (hasTypes || !name || (value && !/^(?:\{\s*\}|undefined|null|None)$/.test(value.text))) return [];
    const demands = demandsOf(code);
    if (!name.startsWith("{")) return demands.filter((one) => one.name === name).map(({ key }) => key ?? null);
    const taken = name.match(/[\w$]+(?=\s*(?:[,}]|$))/g) ?? [];
    return demands.filter((one) => !one.key && taken.includes(one.name)).map((one) => one.name);
}

/** Why a call does not fit a function by the number and names of its arguments, or null. */
export function misfit(fn, call) {
    const {
        signature: { places, onlyByName, isOpen, takesNames },
        isColon,
        isLoose,
        isHash,
        isWrapped,
        isRuby,
    } = fn;
    if (isWrapped) return null;
    // In Ruby, `save(id: 1)` passes a hash to a function without named parameters.
    if (isHash && call.names.length) call = { ...call, args: [...call.args, call.node], names: [] };
    const shift = Number(call.isColon) - Number(isColon); // `store:save(user)` passes `store` as well.
    const count = call.args.length + shift,
        most = places.length - shift;
    if (count > places.length && !isOpen && !isLoose && !call.isLoose)
        return most > 0 ? `takes at most ${plural(most, "argument")}` : "takes no arguments";
    const posOnlyHit =
        !takesNames && call.names.find((name) => places.some((one) => one.name === name && one.isPosOnly));
    if (posOnlyHit) return `takes \`${posOnlyHit}\` positionally only`;
    const unknown = takesNames
        ? null
        : call.names.find((name) => ![...places, ...onlyByName].some((one) => one.name === name && !one.isPosOnly));
    if (unknown) return `has no parameter \`${unknown}\``;
    if (call.hasSpread || call.hasNamedSpread) return null;
    const isRequired = (one) =>
        one.isOptional ? demandedOf(one, fn).length > 0 : !isLoose || (one.name && isNeeded(one.name, fn));
    // In Ruby, `def put(key, size = 1, value)` gives the last argument to `value`.
    const left = isRuby && count >= places.filter((one) => !one.isOptional).length ? [] : places.slice(count);
    const missing = [...left, ...onlyByName].find(
        (one) => (one.isPosOnly || !call.names.includes(one.name)) && isRequired(one),
    );
    return missing ? `needs ${missing.name ? `\`${missing.name}\`` : "another argument"}` : null;
}

/** Whether code uses the result of a call as if it was there at once. */
function isUsedAtOnce({ node }) {
    let at = node;
    while (at.parent?.type === "parenthesized_expression") at = at.parent;
    const { parent } = at;
    switch (parent?.type) {
        case "member_expression":
            return field(parent, "object") === at && !/^(?:then|catch|finally)$/.test(field(parent, "property").text);
        case "attribute":
            return !/^(?:send|close|throw)$/.test(field(parent, "attribute").text);
        case "expression_statement":
            return node.type === "call"; // In Python, this never runs.
        case "try_expression":
        case "binary_expression":
        case "comparison_operator":
        case "not_operator":
        case "unary_expression":
        case "subscript":
        case "subscript_expression":
            return true;
        case "for_statement":
        case "for_in_statement":
        case "for_in_clause":
            return field(parent, "right") === at;
        case "if_statement":
        case "while_statement":
            return field(parent, "condition") === at || at.type === "parenthesized_expression";
        default:
            return false;
    }
}

/** Checks TS object literal key-value pairs against narrowed property types and removed union tags. */
function checkTsObjectPairValues(arg, narrowed, unionInfo, ctx) {
    const kids = arg.namedChildren;
    for (let k = 0; k < kids.length; k++) {
        const item = kids[k];
        if (item.type !== "pair" || kids.slice(k + 1).some((c) => c.type === "spread_element")) continue;
        const prop = field(item, "key")?.text?.replace(/^["']|["']$/g, "");
        const val = field(item, "value");
        if (!prop || !val) continue;
        const nInfo = narrowed?.get(prop);
        if (nInfo && ctx?.callerRoot) {
            const vCls = typeOfArg(val, arg, "ts", ctx.callerRoot, ctx);
            if (vCls && isArgTypeBroken(vCls, nInfo.oldCls, nInfo.newCls, "ts", ctx))
                return `takes ${nInfo.newRaw} for \`${prop}\`, not ${nInfo.oldRaw}`;
        }
        const tagSet = unionInfo?.removedTags?.get(prop);
        const litKey = tagSet ? tsLiteralKey(val) : null;
        if (litKey && tagSet.has(litKey)) return `no longer accepts ${litKey} for \`${prop}\``;
    }
    return null;
}

/** Checks TS object literal argument against required/removed/narrowed properties and discriminated union tags. */
function checkTsObjectArg(arg, was, is, before, now, isEdited, ctx) {
    const bCtx = ctx?.before && ctx?.editedPath ? { project: ctx.before, path: ctx.editedPath, depth: 0 } : null;
    const aCtx = ctx?.after && ctx?.editedPath ? { project: ctx.after, path: ctx.editedPath, depth: 0 } : null;
    const needed = ([parameter, fn, rCtx]) =>
        new Set([
            ...requiredIn(parameter.type, fn.root, new Set(), rCtx),
            ...demandedOf(parameter, fn).filter(Boolean),
        ]);
    const [missing] = missingIn(
        arg,
        ...[
            [was, before, bCtx],
            [is, now, aCtx],
        ].map(needed),
    );
    if (missing) return `needs \`${missing}\` in its argument`;
    if (now.lang !== "ts" || isEdited || !was.type || !is.type) return null;
    const oldProps = tsPropsOfType(was.type, before.root, new Set(), bCtx);
    const newProps = tsPropsOfType(is.type, now.root, new Set(), aCtx);
    if (oldProps && newProps && !newProps.hasIndexSig && !newProps.hasUnknownBase) {
        const removed = [...oldProps.props].filter((p) => !newProps.props.has(p));
        const [extra] = removed.length ? tsFreshObjectLiteralExtraKeys(arg, removed) : [];
        if (extra) return `has no property \`${extra.name}\` in its argument`;
    }
    const baseName = is.type.text.replace(/<.*$/, "").trim().split(".").at(-1);
    const narrowed = ctx?.narrowedTsProps?.get(baseName);
    const unionInfo = ctx?.removedTsUnions?.get(baseName);
    return narrowed || unionInfo ? checkTsObjectPairValues(arg, narrowed, unionInfo, ctx) : null;
}

/** Checks Python dict literal argument passed to a `TypedDict`-typed parameter for newly required or removed keys. */
function checkPyDictArg(arg, was, is, isEdited, ctx) {
    if (isEdited || !was?.type || !is?.type || !ctx?.pyTypedDictChanges?.size) return null;
    if (arg.namedChildren.some((c) => c.type === "dictionary_splat")) return null;
    const baseName = is.type.text.replace(/\[.*$/, "").trim().split(".").at(-1);
    const info = ctx.pyTypedDictChanges.get(baseName);
    if (!info) return null;
    const keys = new Set();
    for (const item of arg.namedChildren) {
        if (item.type !== "pair") continue;
        const kNode = field(item, "key");
        if (kNode?.type === "string") {
            const k = kNode.text.replace(/^[rRuUbBfF]*['"]+|['"]+$/g, "");
            keys.add(k);
        }
    }
    for (const rem of info.removed) {
        if (keys.has(rem)) return `has no key \`${rem}\` in its argument`;
    }
    if (info.addedRequired.length && [...info.oldRequired].every((k) => keys.has(k))) {
        const miss = info.addedRequired.find((k) => !keys.has(k));
        if (miss) return `needs \`${miss}\` in its argument`;
    }
    return null;
}

/** Collects type parameter bounds declared on enclosing Rust `function_item` and `impl_item` scopes around `node`. */
function enclosingRustTypeParamBounds(node) {
    const byName = new Map();
    for (let at = node?.parent; at; at = at.parent) {
        if (at.type !== "function_item" && at.type !== "impl_item") continue;
        for (const p of rustTypeParamBounds(at)) {
            const cur = byName.get(p.name) ?? new Set();
            for (const b of p.bounds) cur.add(b);
            byName.set(p.name, cur);
        }
    }
    return byName;
}

/** Resolves the type argument (`{ typeName, isRef, rawParam }`) passed for generic param `paramName` at `index`. */
function rustCallGenericArg(explicitTypeArgs, index, paramName, now, call, ctx) {
    if (explicitTypeArgs[index]) {
        const raw = explicitTypeArgs[index].text.replace(/<.*$/, "").trim();
        return {
            typeName: raw
                .replace(/^&(?:'\w+\s+)?(?:mut\s+)?/, "")
                .split("::")
                .at(-1),
            isRef: /^&/.test(raw),
        };
    }
    const slotIdx = now.signature.places.findIndex(
        (p) => p.type?.text?.replace(/^&(?:'\w+\s+)?(?:mut\s+)?/, "").trim() === paramName,
    );
    const arg = slotIdx >= 0 ? call.args[slotIdx] : null;
    if (!arg || !ctx?.callerRoot) return null;
    const argCls = typeOfArg(arg, call.node, "rs", ctx.callerRoot, ctx);
    if (argCls?.kind === "nominal" && argCls.name) return { typeName: argCls.name, isRef: Boolean(argCls.isRef) };
    if (argCls?.kind === "open" && argCls.raw) {
        const cleaned = argCls.raw.replace(/^&(?:'\w+\s+)?(?:mut\s+)?/, "").trim();
        if (/^[A-Z][A-Za-z0-9_]*$/.test(cleaned))
            return { typeName: cleaned, isRef: Boolean(argCls.isRef), isTypeParam: true };
    }
    return null;
}

/** Checks a single resolved Rust generic argument against newly added trait bounds `added`. */
function checkRustBoundViolation(resolved, paramName, added, callNode, callerParams, ctx, blanket) {
    const { typeName, isRef, isTypeParam } = resolved;
    if (!typeName) return null;
    const callerBounds = callerParams.get(typeName);
    if (callerBounds || isTypeParam) {
        if (!callerBounds) return null;
        const closure = resolveRustBoundClosure(callerBounds, ctx.after);
        if (!closure.closed) return null;
        for (const traitName of added) {
            if (
                blanket.has(traitName) ||
                closure.traits.has(traitName) ||
                !isKnownCheckableRustTrait(traitName, ctx.after)
            )
                continue;
            if (isRef && (traitName === "Copy" || traitName === "Clone")) continue;
            return `requires \`${paramName}: ${traitName}\` (\`${typeName}\` does not satisfy \`${traitName}\`)`;
        }
        return null;
    }
    const structs = ctx.after.linker.repository.named(typeName).filter((n) => n.kind === "struct" || n.kind === "enum");
    if (structs.length !== 1) return null;
    for (const traitName of added) {
        if (isRef && (traitName === "Copy" || traitName === "Clone")) continue;
        if (!rustConcreteTypeHasTrait(structs[0], traitName, ctx.after, blanket)) {
            return `requires \`${paramName}: ${traitName}\` (\`${typeName}\` does not implement \`${traitName}\`)`;
        }
    }
    return null;
}

/** Checks Rust turbofish generic argument arity and newly added generic trait bounds at a call site. */
function checkRustGenericCall(before, now, call, isEdited, ctx) {
    if (isEdited || !before.declNode || !now.declNode) return null;
    const callee = field(call.node, "function");
    const typeArgsNode = callee?.type === "generic_function" ? field(callee, "type_arguments") : null;
    const explicitTypeArgs = typeArgsNode ? named(typeArgsNode).filter((a) => a.type !== "lifetime") : [];
    if (typeArgsNode && before.genericArity && now.genericArity) {
        const count = explicitTypeArgs.length;
        const fitsOld = count >= before.genericArity.min && count <= before.genericArity.max;
        const fitsNew = count >= now.genericArity.min && count <= now.genericArity.max;
        if (fitsOld && !fitsNew) {
            return count < now.genericArity.min
                ? `needs ${plural(now.genericArity.min, "type argument")}, not ${count}`
                : `takes at most ${plural(now.genericArity.max, "type argument")}`;
        }
    }
    const addedBounds = addedRustGenericBounds(before.declNode, now.declNode);
    if (!addedBounds.length || !ctx?.after) return null;
    const blanket = ctx.rustBlanketTraits?.() ?? new Set();
    const callerParams = enclosingRustTypeParamBounds(call.node);
    for (const { index, name: paramName, added } of addedBounds) {
        const resolved = rustCallGenericArg(explicitTypeArgs, index, paramName, now, call, ctx);
        const err = resolved
            ? checkRustBoundViolation(resolved, paramName, added, call.node, callerParams, ctx, blanket)
            : null;
        if (err) return err;
    }
    return null;
}

/** Checks a single argument against old/new parameter types (plain literal + classified type check). */
function checkArgTypeFit(arg, was, is, label, before, now, call, lang, ctx) {
    if (literalKind(arg) !== null && isOfOldType(arg, was, is))
        return `takes ${nameOfType(is.type)}${label}, not ${nameOfType(was.type)}`;
    if (!was.type || !is.type || !lang || !ctx?.callerRoot) return null;
    const argCls = typeOfArg(arg, call.node, lang, ctx.callerRoot, ctx);
    if (!argCls) return null;
    const bCtx = ctx.before && ctx.editedPath ? { project: ctx.before, path: ctx.editedPath, depth: 0 } : null;
    const aCtx = ctx.after && ctx.editedPath ? { project: ctx.after, path: ctx.editedPath, depth: 0 } : null;
    const wasCls = classifyType(was.type, lang, before.root, new Set(), bCtx);
    const isCls = classifyType(is.type, lang, now.root, new Set(), aCtx);
    if (isArgTypeBroken(argCls, wasCls, isCls, lang, ctx))
        return `takes ${nameOfType(is.type)}${label}, not ${nameOfType(was.type)}`;
    return null;
}

/** Checks all ordered call arguments for reordered parameters, TS/Python object/dict shapes, and type changes. */
function checkOrderedArgs(before, now, call, isEdited, lang, ctx) {
    const [old, places] = [before, now].map(({ signature }) => signature.places);
    const at = (name, list) => list.findIndex((one) => one.name === name);
    for (const [i, arg] of call.args.entries()) {
        const was = old[i],
            is = places[i];
        if (!was || !is) continue;
        const from = at(is.name, old),
            to = at(was.name, places);
        const hasMoved =
            Boolean(was.name && is.name && /[^\W_]/.test(was.name) && /[^\W_]/.test(is.name)) &&
            was.name !== is.name &&
            from >= 0 &&
            to >= 0 &&
            (from < call.args.length || (from > i && to > i));
        if (!isEdited && hasMoved) return `takes \`${is.name}\` where it took \`${was.name}\``;
        const shapeErr =
            arg.type === "object"
                ? checkTsObjectArg(arg, was, is, before, now, isEdited, ctx)
                : lang === "py" && arg.type === "dictionary"
                  ? checkPyDictArg(arg, was, is, isEdited, ctx)
                  : null;
        if (shapeErr) return shapeErr;
        const paramLabel = is.name ? ` for \`${is.name}\`` : ` for parameter ${i + 1}`;
        const argErr = checkArgTypeFit(arg, was, is, paramLabel, before, now, call, lang, ctx);
        if (argErr) return argErr;
    }
    return null;
}

/** Checks all keyword arguments of `call` for Python `TypedDict` shape changes and parameter type changes. */
function checkNamedArgs(before, now, call, isEdited, lang, ctx) {
    if (!call.namedArgs?.length) return null;
    const oldAll = [...before.signature.places, ...before.signature.onlyByName],
        newAll = [...now.signature.places, ...now.signature.onlyByName];
    for (const { name, value } of call.namedArgs) {
        const was = oldAll.find((p) => p.name === name),
            is = newAll.find((p) => p.name === name);
        if (!was || !is) continue;
        if (lang === "py" && value.type === "dictionary") {
            const dictErr = checkPyDictArg(value, was, is, isEdited, ctx);
            if (dictErr) return dictErr;
        }
        const argErr = checkArgTypeFit(value, was, is, ` for \`${is.name}\``, before, now, call, lang, ctx);
        if (argErr) return argErr;
    }
    return null;
}

/**
 * What is wrong now with a call that fitted a function before an edit, as its arguments mean something else, its
 * return type no longer fits how the caller uses it, or it has to be awaited. With `isEdited`, the code of the call
 * can have changed for this edit already. Then its arguments may be what the function takes now.
 */
export function wrongUse(before, now, call, isEdited, ctx = null) {
    if (now.isWrapped) return null;
    const lang = now.lang || before.lang || "";
    if (now.isAsync && !before.isAsync && (isUsedAtOnce(call) || isUsedSynchronously(call, lang, ctx?.callerPath, ctx)))
        return "has to be awaited";
    if (call.isColon !== now.isColon || before.isColon !== now.isColon) return null;
    const err =
        (lang === "rs" ? checkRustGenericCall(before, now, call, isEdited, ctx) : null) ??
        checkOrderedArgs(before, now, call, isEdited, lang, ctx) ??
        checkNamedArgs(before, now, call, isEdited, lang, ctx);
    if (err) return err;
    const hasRet = (before.returnType && now.returnType) || (lang === "go" && (before.returnType || now.returnType));
    return !isEdited && lang && ctx?.callerRoot && hasRet
        ? wrongReturnUse(before, now, call, lang, ctx.callerRoot, ctx)
        : null;
}
