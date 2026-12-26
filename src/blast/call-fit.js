/**
 * Whether the arguments of a call fit the parameters of a function, from the syntax trees of both: their number, their names, their order
 * and the kinds of plain types. Where links already go by the number of arguments, only the last two are for this file.
 */
import { child, field, named } from "../graph/types/nodes.js";
import { missingIn, requiredIn } from "./shape-fit.js";

const LUAU = /\.luau?$/, PYTHON = /\.pyi?$/;
/** In these files, a function can get fewer arguments than it has parameters. A call can pass more, also in PHP. */
const LOOSE = /\.[cm]?jsx?$/, PHP = /\.(?:php|phtml)$/;

const patternOf = (node) => ({ name: field(node, "pattern").text.replace(/^(?:\.\.\.|mut\s+)/, ""), type: field(node, "type")?.type === "type_annotation" ? field(node, "type").namedChildren[0] : field(node, "type") });

/** What a function takes by the type of the parameter in the syntax tree: `{ name, type, isOptional }`, any number with `isRest`, or any name with `takesNames`. */
const PARAMETERS = {
    // Python. What comes after `*` or `*args` only goes by its name.
    identifier: (node) => ({ name: node.text }),
    default_parameter: (node) => ({ name: field(node, "name").text, isOptional: true }),
    typed_default_parameter: (node) => ({ name: field(node, "name").text, type: field(node, "type"), isOptional: true }),
    typed_parameter: (node) => ({ ...PARAMETERS[node.namedChildren[0].type](node.namedChildren[0]), type: field(node, "type") }),
    list_splat_pattern: () => ({ isRest: true }),
    dictionary_splat_pattern: () => ({ takesNames: true }),
    keyword_separator: () => ({ isMark: true }),
    // TypeScript
    required_parameter: (node) => (field(node, "pattern").type === "this" ? null : { ...patternOf(node), isRest: field(node, "pattern").type === "rest_pattern", isOptional: Boolean(field(node, "value")) }),
    optional_parameter: (node) => (field(node, "pattern") ? { ...patternOf(node), isOptional: true } : PARAMETERS.default_parameter(node)), // Ruby has these too.
    // Ruby
    keyword_parameter: (node) => ({ name: field(node, "name").text, isByName: true, isOptional: Boolean(field(node, "value")) }),
    splat_parameter: () => ({ isRest: true }),
    hash_splat_parameter: () => ({ takesNames: true }),
    // Go
    parameter_declaration(node) {
        const type = field(node, "type"), names = node.childrenForFieldName("name");
        return names.length ? names.map(({ text }) => ({ name: text, type })) : { type };
    },
    variadic_parameter_declaration: () => ({ isRest: true }),
    // PHP
    simple_parameter: (node) => ({ name: field(node, "name").text.slice(1), isOptional: Boolean(field(node, "default_value")) }),
    property_promotion_parameter: (node) => PARAMETERS.simple_parameter(node),
    variadic_parameter: () => ({ isRest: true }),
    // Java
    formal_parameter: (node) => ({ name: field(node, "name").text }),
    // Rust and Luau
    parameter(node) {
        if (field(node, "pattern")) return patternOf(node);
        const [name, type] = node.namedChildren;
        return name?.type === "vararg_expression" ? { isRest: true } : { name: name?.text, type, isOptional: !type || type.type === "optional_type" || /\bnil\b|^any$/.test(type.text) };
    },
};

/** The types whose values are never of another one of them. */
const PLAIN = /^(?:string|number|boolean|symbol|bigint|str|bool|int|float|complex|bytes|byte|rune|error|buffer|thread|char|String|&str|[iuf](?:8|16|32|64|128)|[iu]size|u?int(?:8|16|32|64)|float(?:32|64))$/;
/** The types that also take values of others. */
const TAKES = { complex: ["int", "float", "bool"], float: ["int", "bool"], int: ["bool"] };
const kindOf = (type) => (!type ? null : PLAIN.test(type.text) ? type.text : /^(?:array_type|tuple_type|slice_type)$/.test(type.type) ? "a list" : type.type === "function_type" ? "a function" : null);

function readParameters(list, isMethod) {
    const places = [], onlyByName = [], signature = { places, onlyByName, isOpen: false, takesNames: false };
    let isByName = false;
    for (const one of (list.type === "identifier" ? [list] : named(list)).flatMap((node) => PARAMETERS[node.type]?.(node) ?? [])) {
        if (one.isRest) signature.isOpen = true;
        if (one.takesNames) signature.takesNames = true;
        else if (one.isRest || one.isMark) isByName = true;
        else (isByName || one.isByName ? onlyByName : places).push(one);
    }
    if (isMethod) places.shift();
    return signature;
}

function nameOfFunction(node) {
    const holder = node.parent?.type === "parenthesized_expression" ? node.parent.parent : node.parent;
    return field(node, "name") ?? (/^(?:variable_declarator|public_field_definition|pair)$/.test(holder?.type) ? field(holder, "name") ?? field(holder, "key") : null);
}

const decoratorsOf = (node) => (node.parent.type === "decorated_definition" ? named(node.parent).filter(({ type }) => type === "decorator").map(({ text }) => text) : []);

/** Whether a Python method gets its instance or class as its first parameter without an argument. */
function hasReceiver(node) {
    const whole = node.parent.type === "decorated_definition" ? node.parent : node;
    return whole.parent?.parent?.type === "class_definition" && !decoratorsOf(node).includes("@staticmethod");
}

/** Whether a call gives something to wait for. What another decorator makes of a function is not known. */
const isAsync = (node) => (/^(?:async\s|.*\basync\b)/.test(node.text.slice(0, (field(node, "name") ?? field(node, "parameters") ?? field(node, "parameter")).startIndex - node.startIndex)) || /^:\s*Promise</.test(field(node, "return_type")?.text))
    && decoratorsOf(node).every((text) => /^@(?:static|class)method$/.test(text));

/** The functions of a file, as `{ name, line, signature, … }`. */
export function functionsOf(path, root) {
    const found = [];
    const visit = (node) => {
        const list = field(node, "parameters") ?? field(node, "parameter"), name = list && nameOfFunction(node);
        if (name) {
            const signature = readParameters(list, PYTHON.test(path) && hasReceiver(node));
            found.push({
                name: name.text.split(/[.:]/).at(-1), line: name.startPosition.row + 1, signature, root,
                isColon: name.type === "method_index_expression", isAsync: isAsync(node), isLoose: LOOSE.test(path), isHash: path.endsWith(".rb") && !signature.onlyByName.length && !signature.takesNames, body: field(node, "body")?.text ?? "",
            });
        }
        node.namedChildren.forEach(visit);
    };
    if (root) visit(root);
    return found;
}

const NAME_OF_CALLED = { member_expression: "property", attribute: "attribute", selector_expression: "field", field_expression: "field", scoped_identifier: "name", dot_index_expression: "field", method_index_expression: "method" };
const SPREAD = /^(?:list_splat|spread_element|variadic_argument|vararg_expression|splat_argument)$/;

const CALLS = /^(?:call|(?:function_|member_|scoped_)?call_expression|new_expression|function_call|method_invocation|object_creation_expression)$/;

function readCall(node, called, path) {
    const list = field(node, "arguments") ?? child(node, "arguments"), all = list?.type === "generator_expression" ? [list] : named(list), call = { node, args: [], names: [], isLoose: LOOSE.test(path) || PHP.test(path), isColon: called.type === "method_index_expression" };
    // `save(load())` passes all results of `load` in Go, and in Luau if it is the last one.
    const isMany = (one) => (path.endsWith(".go") ? all.length === 1 && one.type === "call_expression" : LUAU.test(path) && one === all.at(-1) && one.type === "function_call");
    for (const one of all) {
        const name = one.type === "pair" && field(one, "key").type !== "hash_key_symbol" ? null : field(one, one.type === "pair" ? "key" : "name");
        if (name && /^(?:keyword_argument|argument|pair)$/.test(one.type)) call.names.push(name.text);
        else if (/^(?:dictionary_splat|hash_splat_argument)$/.test(one.type)) call.hasNamedSpread = true;
        else if (one.type === "block_argument") continue;
        else if (SPREAD.test(one.type) || one.namedChildren[0]?.type === "variadic_unpacking" || isMany(one)) call.hasSpread = true;
        else call.args.push(one);
    }
    return call;
}

/** What a call calls. For `Store.new` in Ruby, that is the class. */
function calledIn(node) {
    const method = field(node, "method"), called = method?.text === "new" ? field(node, "receiver") ?? method : method;
    return called ?? field(node, "function") ?? field(node, "constructor") ?? field(node, "name") ?? field(node, "type") ?? node.namedChildren[0];
}

/** The calls in a file by their line and the name of what they call. */
export function callsOf(path, root) {
    const found = new Map();
    const visit = (node) => {
        if (CALLS.test(node.type) && field(node, "arguments")?.type !== "template_string") {
            const called = calledIn(node), name = field(called, NAME_OF_CALLED[called?.type]) ?? called;
            const key = name && `${name.startPosition.row + 1} ${name.text}`;
            if (key) found.set(key, [...(found.get(key) ?? []), readCall(node, called, path)]);
        }
        node.namedChildren.forEach(visit);
    };
    if (root) visit(root);
    return found;
}

/** Whether the code of a function handles a parameter that has no value. */
const isChecked = (name, body) => new RegExp(`!\\s*${name}\\b|\\btypeof\\s+${name}\\b|\\b${name}\\s*(?:\\?|\\|\\||&&|[!=]==?\\s*(?:undefined|null)\\b)`).test(body);

/** Why a call does not fit a function by the number and names of its arguments, or null. */
export function misfit({ signature: { places, onlyByName, isOpen, takesNames }, isColon, isLoose, isHash, body }, call) {
    // In Ruby, `save(id: 1)` passes a hash to a function without named parameters.
    if (isHash && call.names.length) call = { ...call, args: [...call.args, call.node], names: [] };
    const shift = Number(call.isColon) - Number(isColon), count = call.args.length + shift, most = places.length - shift; // `store:save(user)` passes `store` as well.
    if (count > places.length && !isOpen && !isLoose && !call.isLoose) return most > 0 ? `takes at most ${most} argument${most === 1 ? "" : "s"}` : "takes no arguments";
    const unknown = takesNames ? null : call.names.find((name) => ![...places, ...onlyByName].some((one) => one.name === name));
    if (unknown) return `has no parameter \`${unknown}\``;
    if (call.hasSpread || call.hasNamedSpread) return null;
    const missing = [...places.slice(count), ...onlyByName].find(({ name, isOptional }) => !isOptional && !call.names.includes(name) && !(isLoose && isChecked(name, body)));
    return missing ? `needs ${missing.name ? `\`${missing.name}\`` : "another argument"}` : null;
}

/** Whether code uses the result of a call as if it was there at once. */
function isUsedAtOnce({ node }) {
    let at = node;
    while (at.parent?.type === "parenthesized_expression") at = at.parent;
    const { parent } = at;
    switch (parent?.type) {
        case "member_expression": return field(parent, "object") === at && !/^(?:then|catch|finally)$/.test(field(parent, "property").text);
        case "attribute": return !/^(?:send|close|throw)$/.test(field(parent, "attribute").text);
        case "expression_statement": return node.type === "call"; // In Python, this never runs.
        case "try_expression": case "binary_expression": case "comparison_operator": case "not_operator": case "unary_expression": case "subscript": case "subscript_expression": return true;
        case "for_statement": case "for_in_statement": case "for_in_clause": return field(parent, "right") === at;
        case "if_statement": case "while_statement": return field(parent, "condition") === at || at.type === "parenthesized_expression";
        default: return false;
    }
}

/** What is wrong now with a call that fitted a function before an edit, as its arguments mean something else or have to wait. */
export function wrongUse(before, now, call) {
    if (now.isAsync && !before.isAsync && isUsedAtOnce(call)) return "has to be awaited";
    if (call.isColon !== now.isColon || before.isColon !== now.isColon) return null;
    const [old, places] = [before, now].map(({ signature }) => signature.places), at = (name, list) => list.findIndex((one) => one.name === name);
    for (const [i, arg] of call.args.entries()) {
        const was = old[i], is = places[i];
        if (!was || !is) continue;
        const from = at(is.name, old), to = at(was.name, places);
        if (was.name !== is.name && from >= 0 && to >= 0 && from < call.args.length && /\w/.test(is.name.replaceAll("_", ""))) return `takes \`${is.name}\` where it took \`${was.name}\``;
        const [missing] = arg.type === "object" ? missingIn(arg, requiredIn(was.type, before.root), requiredIn(is.type, now.root)) : [];
        if (missing) return `needs \`${missing}\` in its argument`;
        const [oldKind, kind] = [kindOf(was.type), kindOf(is.type)], isNumber = /^(?:int|integer|float)_literal$/.test(arg.type) && /^(?:[iuf]\d|u?int|float|byte|rune|.size)/.test(kind);
        if (oldKind && kind && oldKind !== kind && !TAKES[kind]?.includes(oldKind) && !isNumber && !/\bany\b/.test(arg.text)) return `takes ${kind} for \`${is.name}\`, not ${oldKind}`;
    }
    return null;
}
