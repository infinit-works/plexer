/** Whether a name that code uses is there: a variable, an import, or the member of a class, a module or an object. */
import { WHOLE } from "../graph/types/terms.js";
import { escapeRegExp } from "../util/spans.js";
import { lastName, moduleOf } from "./project.js";
import { isRustRestrictedPubHidden } from "./rust-cfg.js";
import { isTypeScript } from "./shape-fit.js";

const UNKNOWN = Object.freeze({});
const isNothing = (value) =>
    value === null || Boolean(value.isOutside && !value.isField && !value.from && !value.args && !value.isResult);

/** Whether a file can't use a definition that is not exported, for languages without a word such as `private`. */
const HIDES = {
    typescript: (_path, _node, isNamed) => isNamed,
    tsx: (_path, _node, isNamed) => isNamed,
    rust: (path, node) => !path.startsWith(moduleOf(node.path)),
    elixir: () => true,
};

/**
 * Whether a definition has the word `private` for all uses. In C# and Swift, it can stand for a change of the value
 * only.
 */
function isPrivate({ name, signature }) {
    if (!signature || !signature.includes("private")) return false;
    const text = signature.replace(/\/\*.*?\*\//gs, " "),
        own = name.split(".").at(-1),
        at = text.search(new RegExp(`(?<![\\w$])${escapeRegExp(own)}(?![\\w$])`));
    return /\b(?:file)?private\b(?!\s*\()/.test(
        text
            .slice(0, at < 0 ? undefined : at)
            .split(/["'=;{}]/)
            .at(-1),
    );
}

/** `isNamed` says that the file asks another file for the name, as with an import. */
function isHidden(file, node, isNamed, repository = null) {
    if (node.path === file.path) return false;
    if (file.lang === "rust" && isRustRestrictedPubHidden(file.path, node.path, node.signature, repository))
        return true;
    return isPrivate(node) || (!node.exported && Boolean(HIDES[file.lang]?.(file.path, node, isNamed)));
}

const PYTHON_BUILTIN_MEMBERS = {
    object: new Set([
        "__init__",
        "__new__",
        "__repr__",
        "__str__",
        "__eq__",
        "__ne__",
        "__hash__",
        "__bool__",
        "__getattribute__",
        "__setattr__",
        "__delattr__",
        "__dir__",
        "__format__",
        "__reduce__",
        "__reduce_ex__",
        "__sizeof__",
        "__subclasshook__",
        "__init_subclass__",
        "__class__",
    ]),
    dict: new Set([
        "clear",
        "copy",
        "fromkeys",
        "get",
        "items",
        "keys",
        "pop",
        "popitem",
        "setdefault",
        "update",
        "values",
    ]),
    list: new Set([
        "append",
        "clear",
        "copy",
        "count",
        "extend",
        "index",
        "insert",
        "pop",
        "remove",
        "reverse",
        "sort",
    ]),
    set: new Set([
        "add",
        "clear",
        "copy",
        "difference",
        "difference_update",
        "discard",
        "intersection",
        "intersection_update",
        "isdisjoint",
        "issubset",
        "issuperset",
        "pop",
        "remove",
        "symmetric_difference",
        "symmetric_difference_update",
        "union",
        "update",
    ]),
    frozenset: new Set([
        "copy",
        "difference",
        "intersection",
        "isdisjoint",
        "issubset",
        "issuperset",
        "symmetric_difference",
        "union",
    ]),
    tuple: new Set(["count", "index"]),
    str: new Set([
        "capitalize",
        "casefold",
        "center",
        "count",
        "encode",
        "endswith",
        "expandtabs",
        "find",
        "format",
        "format_map",
        "index",
        "isalnum",
        "isalpha",
        "isascii",
        "isdecimal",
        "isdigit",
        "isidentifier",
        "islower",
        "isnumeric",
        "isprintable",
        "isspace",
        "istitle",
        "isupper",
        "join",
        "ljust",
        "lower",
        "lstrip",
        "maketrans",
        "partition",
        "removeprefix",
        "removesuffix",
        "replace",
        "rfind",
        "rindex",
        "rjust",
        "rpartition",
        "rsplit",
        "rstrip",
        "split",
        "splitlines",
        "startswith",
        "strip",
        "swapcase",
        "title",
        "translate",
        "upper",
        "zfill",
    ]),
    bytes: new Set([
        "capitalize",
        "center",
        "count",
        "decode",
        "endswith",
        "expandtabs",
        "find",
        "fromhex",
        "hex",
        "index",
        "isalnum",
        "isalpha",
        "isascii",
        "isdigit",
        "islower",
        "isspace",
        "istitle",
        "isupper",
        "join",
        "ljust",
        "lower",
        "lstrip",
        "maketrans",
        "partition",
        "removeprefix",
        "removesuffix",
        "replace",
        "rfind",
        "rindex",
        "rjust",
        "rpartition",
        "rsplit",
        "rstrip",
        "split",
        "splitlines",
        "startswith",
        "strip",
        "swapcase",
        "title",
        "translate",
        "upper",
        "zfill",
    ]),
    int: new Set(["as_integer_ratio", "bit_count", "bit_length", "conjugate", "from_bytes", "is_integer", "to_bytes"]),
    float: new Set(["as_integer_ratio", "conjugate", "fromhex", "hex", "is_integer"]),
    Generic: new Set(),
    Protocol: new Set(),
    ABC: new Set(),
    BaseException: new Set(["args", "with_traceback", "add_note", "__notes__"]),
    Exception: new Set(["args", "with_traceback", "add_note", "__notes__"]),
    RuntimeError: new Set(["args", "with_traceback", "add_note", "__notes__"]),
    ValueError: new Set(["args", "with_traceback", "add_note", "__notes__"]),
    TypeError: new Set(["args", "with_traceback", "add_note", "__notes__"]),
    KeyError: new Set(["args", "with_traceback", "add_note", "__notes__"]),
    AttributeError: new Set(["args", "with_traceback", "add_note", "__notes__", "name", "obj"]),
    LookupError: new Set(["args", "with_traceback", "add_note", "__notes__"]),
    IndexError: new Set(["args", "with_traceback", "add_note", "__notes__"]),
    NotImplementedError: new Set(["args", "with_traceback", "add_note", "__notes__"]),
    AssertionError: new Set(["args", "with_traceback", "add_note", "__notes__"]),
    StopIteration: new Set(["args", "with_traceback", "add_note", "__notes__", "value"]),
    SyntaxError: new Set([
        "args",
        "with_traceback",
        "add_note",
        "__notes__",
        "msg",
        "lineno",
        "offset",
        "text",
        "filename",
    ]),
    ImportError: new Set(["args", "with_traceback", "add_note", "__notes__", "msg", "name", "path"]),
    OSError: new Set([
        "args",
        "with_traceback",
        "add_note",
        "__notes__",
        "errno",
        "strerror",
        "filename",
        "filename2",
        "winerror",
    ]),
    IOError: new Set([
        "args",
        "with_traceback",
        "add_note",
        "__notes__",
        "errno",
        "strerror",
        "filename",
        "filename2",
        "winerror",
    ]),
    Warning: new Set(["args", "with_traceback", "add_note", "__notes__"]),
    UserWarning: new Set(["args", "with_traceback", "add_note", "__notes__"]),
    DeprecationWarning: new Set(["args", "with_traceback", "add_note", "__notes__"]),
    RuntimeWarning: new Set(["args", "with_traceback", "add_note", "__notes__"]),
    FutureWarning: new Set(["args", "with_traceback", "add_note", "__notes__"]),
};

const PY_STDLIB_PREFIX_RE = /^(?:builtins|typing|typing_extensions|t|abc|collections\.abc)\./;

/** Splits top-level base class names from a Python `class Name(Base1, Base2[T]):` signature. */
function pythonBaseNames(signature) {
    const m = /\bclass\s+\w+\s*\(([^)]+)\)/.exec(signature ?? "");
    if (!m) return null;
    const bases = [];
    let depth = 0,
        cur = "";
    for (const ch of m[1]) {
        if (ch === "[" || ch === "(") depth++;
        else if (ch === "]" || ch === ")") depth--;
        else if (ch === "," && depth === 0) {
            bases.push(cur.trim());
            cur = "";
            continue;
        }
        cur += ch;
    }
    if (cur.trim()) bases.push(cur.trim());
    return bases
        .filter((b) => !b.includes("="))
        .map((b) => b.replace(/\[.*$/, "").trim().replace(PY_STDLIB_PREFIX_RE, ""));
}

/**
 * Whether a parent from outside can have this member as well. In some languages, a method says so, and a field never
 * does in Rust. The case of an enum is its own.
 */
export function canInherit({ evaluator }, { lang, language }, node, holder) {
    if (lang === "python" && node?.kind === "field" && /\b\w*(?:Enum|Flag)\b[^(]*\)/.test(holder?.signature))
        return false;
    if (lang === "python" && node && holder) {
        const member = lastName(node.name);
        if (!member.startsWith("__")) {
            const outside = evaluator.outsideParents({ node: holder, isInstance: true });
            const outsideNames = outside.map((p) =>
                (p.name ?? p.package)?.replace(/\[.*$/, "").trim().replace(PY_STDLIB_PREFIX_RE, ""),
            );
            if (outsideNames.length && outsideNames.every((b) => b && Object.hasOwn(PYTHON_BUILTIN_MEMBERS, b))) {
                if (!outsideNames.some((b) => PYTHON_BUILTIN_MEMBERS[b].has(member))) return false;
            }
            if (holder.signature) {
                const bases = pythonBaseNames(holder.signature);
                if (bases?.length && bases.every((b) => Object.hasOwn(PYTHON_BUILTIN_MEMBERS, b))) {
                    if (!bases.some((b) => PYTHON_BUILTIN_MEMBERS[b].has(member))) return false;
                }
            }
        }
    }
    if (language.replacesByName) return Boolean(node) && evaluator.facts(node).replaces === "interface";
    return !/^(?:c_sharp|kotlin)$/.test(lang) || !node || /\boverride\b/.test(node.signature);
}

/** In TypeScript, a class does not get what an interface asks for. */
const isOnlyAskedFor = (file, holder, value) =>
    /^t/.test(file.lang) && holder.kind === "class" && value.owner?.node.kind === "interface";

/** Whether a file lists a name in its exports, as in `exports.save = store`. */
const lists = ({ repository }, node, name) =>
    node?.kind === "file" && Object.hasOwn(repository.file(node.path)?.defs[""]?.exports ?? {}, name);

/**
 * The state of a name with this value. The `holder` is what has the name, if known: a class, or the file that was
 * asked. With `isListed`, that offers it by this name.
 */
function stateWith(value, isMissing, file, name, holder = null, isListed = false, repository = null) {
    if (isMissing) return { missing: name, holder };
    const node = value?.isInstance ? null : value?.node,
        isNamed = holder ? holder.kind === "file" : true;
    return {
        isFound: true,
        node: value?.node,
        hidden: node && !isListed && isHidden(file, node, isNamed, repository) ? node.name : null,
    };
}

/**
 * Whether what a term names is there: `{ isFound }`, with `hidden` for something that this file can't use, or `{
 * missing, holder }` with the name that is not there. That is only known when everything else about the place is.
 */
export function stateOf(linker, file, term, isCall = false) {
    const cache = (file._stateCache ??= new Map());
    const key = isCall ? term * 2 + 1 : term * 2;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const result = computeStateOf(linker, file, term, isCall);
    cache.set(key, result);
    return result;
}

function computeStateOf(linker, file, term, isCall) {
    const { evaluator, repository } = linker,
        [op, a, b] = file.terms[term];
    if (op === "with" || op === "given") return stateOf(linker, file, a);
    if (op === "first") {
        const states = a.map((one) => stateOf(linker, file, one));
        return (
            states.find(({ isFound }) => isFound) ?? (states.every(({ missing }) => missing) ? states.at(-1) : UNKNOWN)
        );
    }
    if (op === "name") {
        const value = repository.free(evaluator, file, a, b),
            imported = file.imports.get(a);
        return imported
            ? importState(linker, file, imported, value)
            : stateWith(value, isNothing(value), file, a, null, false, repository);
    }
    if (op === "global") {
        const value = repository.global(evaluator, file, a);
        return stateWith(value, isNothing(value), file, a, null, false, repository);
    }
    if (op !== "get" || a === null) return UNKNOWN;
    const holder = evaluator.held(evaluator.evaluate(file, a)),
        [inner, specifier] = file.terms[a];
    if (inner === "module" && (!holder || holder.isOutside)) return importState(linker, file, { specifier, name: b });
    if (holder === null) {
        const state = stateOf(linker, file, a);
        return state.missing ? state : UNKNOWN;
    }
    const states = (holder.anyOf ?? [holder]).map((one) => memberState(linker, file, one, b, isCall));
    return states.find(({ missing }) => !missing) ?? states[0];
}

/** The state of a name in `{ save, load }`, when that lists all it has. */
function memberOfObject(evaluator, file, holder, name) {
    const value = evaluator.memberFor(file, holder, name);
    if (value === null && (holder.isOpen || !/^t/.test(file.lang))) return UNKNOWN;
    return stateWith(value, value === null, file, name, evaluator.index.node(holder.file.path), true);
}

function memberState(linker, file, holder, name, isCall) {
    const { evaluator, repository } = linker;
    const object = holder?.node?.kind === "type" ? evaluator.unaliased(holder) : holder; // `type User = { id: string }`
    if (object?.members && !object.node) return memberOfObject(evaluator, file, object, name);
    if (!holder?.node || holder.isInferred || holder.isGuess) return UNKNOWN;
    const member = evaluator.memberFor(file, holder, name),
        isModule = holder.node.kind === "file" || repository.isModule(holder.node);
    const value = (isCall && member?.called?.(member)) || member; // A field and a method can have the same name.
    // A field of an alias can hold a type from outside, such as `string`.
    const isOutsideParentFallback =
        Boolean(value?.isOutside && !value.isField && !isModule && holder.node.kind !== "type") &&
        evaluator.outsideParents(holder).length > 0;
    if (
        !isOutsideParentFallback &&
        (!isNothing(value) || (value && holder.node.kind === "type")) &&
        !isOnlyAskedFor(file, holder.node, value)
    ) {
        const state =
            value.isOutside && !value.isField
                ? UNKNOWN
                : stateWith(value, false, file, name, holder.node, lists(linker, holder.node, name), repository);
        return state.hidden && answersAll(linker, holder) ? UNKNOWN : state;
    }
    if (value === null && !isModule && holder.node.kind !== "module" && evaluator.memberOfClass(holder, name) === null)
        return UNKNOWN; // The class has it, but what it holds is not known.
    if (answersAll(linker, holder) || (holder.node.kind === "file" && holds(repository.file(holder.node.path), name)))
        return UNKNOWN;
    // A module can have a file of its own.
    const own = (holder.node.kind === "module" && evaluator.unaliased(holder)?.node) || holder.node;
    return {
        ...stateWith(value, true, file, name, own, false, repository),
        from: isModule ? own.path : null,
        isInherited: !isModule && evaluator.outsideParents(holder).length > 0,
    };
}

/** Whether a file has a variable or an import with this name, also when it is not known what that holds. */
const holds = (file, name) =>
    Object.hasOwn(file?.defs[""]?.fields ?? {}, name) ||
    (!/^t|^java?script/.test(file?.lang) && Boolean(file?.imports.has(name)));

/** What an import gives. When the other file has code for any name, nothing is missing there. */
export function importState(linker, file, entry, value = linker.repository.imported(linker.evaluator, file, entry)) {
    const { evaluator, repository } = linker,
        target = repository.target(file, entry.specifier),
        from = repository.node(target?.path);
    const whole = target?.defs[""]?.exports?.[WHOLE];
    // `module.exports = app` also offers the members of `app`.
    const added =
        whole === undefined || entry.isDefault
            ? null
            : evaluator.memberFor(target, evaluator.evaluate(target, whole), entry.name);
    if (!isNothing(added)) return stateWith(added, false, file, entry.name, from, true, repository);
    // What `require` gives for a file without a default export is the file.
    const isMissing =
        value === null || Boolean(entry.isDefault && value.node?.kind === "file" && isTypeScript(file.path));
    if (isMissing && from && (answersAll(linker, { node: from }) || holds(target, entry.name))) return UNKNOWN;
    return {
        ...stateWith(value, isMissing, file, entry.name, from, lists(linker, from, entry.name), repository),
        from: from?.path,
    };
}

/**
 * Whether a file can have any name: it passes on all names of a file that is not known, or exports a value that is
 * built elsewhere.
 */
export function isOpen(linker, path, seen = new Set()) {
    const { evaluator, repository } = linker,
        file = repository.file(path),
        whole = file?.defs[""]?.exports?.[WHOLE];
    if (!file || seen.has(path)) return !file;
    seen.add(path);
    const value = whole === undefined ? UNKNOWN : evaluator.held(evaluator.evaluate(file, whole));
    if (!value || value.isOutside || value.isGuess || value.isOpen) return true;
    return repository.starTargets(file).some((target) => !target || isOpen(linker, target.path, seen));
}

/** Whether a class or module has code that runs for members it does not define, such as `__getattr__`. */
export function answersAll(linker, holder) {
    const { evaluator, repository } = linker;
    const { catchAll = [] } = repository.file(holder.node.path)?.language ?? {};
    if (holder.node.kind === "file") return catchAll.some((name) => repository.node(`${holder.node.path}#${name}`));
    return catchAll.some((name) =>
        [true, false].some((isInstance) => evaluator.memberOfClass({ ...holder, isInstance }, name)),
    );
}

/** The name that the code has for a term. */
export function nameAt(file, term) {
    const [op, a, b] = file.terms[term];
    switch (op) {
        case "with":
        case "given":
            return nameAt(file, a);
        case "first":
            return nameAt(file, a[0]);
        case "get":
            return b;
        case "def":
            return lastName(a);
        default:
            return a;
    }
}
