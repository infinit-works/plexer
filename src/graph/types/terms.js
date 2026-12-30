/**
 * A term says where a value comes from without knowing other files: `app.get("/", handler)` is "call `get` of whatever
 * `app` is". Terms refer to each other by index, so equal terms are stored once per file. `evaluate.js` works them out.
 *
 *   ["def", suffix, isType]     a definition of this file, by the part of its id after "#" ("" is the file)
 *   ["name", text, isType, ns]  a name that this file does not define, used in the namespace `ns` if that is not the
 *                               file's
 *   ["global", "a.b.C"]         a definition by its full name, or a namespace
 *   ["self", suffix, isClass]   an instance of the class whose method is running, or that class, which can be a
 *                               subclass of the one in the code. For what a mixin gives to the class itself, that says
 *                               "users". ["super", suffix, isClass] skips the members of its own.
 *   ["above", of]               the same as "super" for a class that is not in this file
 *   ["methods", name, of]       the methods of a generic function, or the one for the class of the value `of`
 *   ["package", name]           a package of the repository, by the name in its manifest
 *   ["foreign", name]           a function in another language: `.Call(shop_width, x)` in R
 *   ["param", name, bound]      a type parameter, by its name or its position, with the type it must extend
 *   ["literal", type, isConstant]   a value from outside the repository, such as a string. A constant can be of another
 *                                   type: `1` is a Long too.
 *   ["shorthand", name]         a member of the type that its place asks for, such as `.free` in Swift
 *   ["get", of, name]           a member
 *   ["call", of, count, isNew]  the result of a call with that many arguments. With `isNew`, that of `new`, which also
 *                               makes something of a function.
 *   ["extended", of, { name: term }]   a value that gets more members after it is made: `app.start = () => …`
 *   ["given", of, [args], [labels]]   what a call means by its arguments. They can choose one of several functions and
 *                               decide its type parameters.
 *   ["mapped", of, by, type]    the result of a call, or a list of what the function `by` gives when the call goes
 *                               outside
 *   ["new", of, isExact]        a value of the type, or of exactly that type and no subtype; ["class", of] is the type
 *                               of a value
 *   ["item", of, part, type]    an element of a collection. Of a map that is a value, or what a loop over it gives: the
 *                               "key" or the "pair". With a type it can also be a function for that type, which looks
 *                               the same: `New[User]()` in Go.
 *   ["at", of, position]        a value of a tuple
 *   ["with", of, [types], isSwapped]   a type or function with type arguments, for a type from outside in the other
 *                                      order
 *   ["guess", of]               a value that is likely, but not certain
 *   ["itself", of]              a value where a type could stand, as in the list `[User, Admin]`: here a class is not
 *                               its instance
 *   ["nullable", of]            the type that also has the value null: `int?`
 *   ["shaped", of, pointers, isConst]   with so many more pointers to it, and as something that can't be changed
 *   ["referred", of, by]        a reference to a value, "&" or "&&". An argument that is a place in memory is a "&".
 *   ["promise", of]             a promise of the type; ["awaited", of] is what it gives
 *   ["narrowed", of, before]    a value that is found to be of the type `of`, and still is what it was before
 *   ["except", of, type]        a value that is found not to be of the type, as after `if (x instanceof User) return`
 *   ["first", [terms], count, isType]  the first term that leads somewhere, or the first that leads to a type. With a
 *                               count, one that a call with so many arguments can mean, or no function for
 *                               `NO_CALL`.
 *   ["otherwise", of, instead]  the first, unless it is unknown or from outside the repository
 *   ["classed", of, class]      a list keeps its members when it gets a class: `structure(list(…), class = "user")`
 *   ["under", of, ending]       the type, if the name of one of its outside parents ends like this
 *   ["constant", of, type, name]   the type, if it is an enum with this constant, or else the value: `Mode.On` where
 *                                  `Mode` is also a member
 *   ["any", [terms]]            a value of any of these types, as in `User | Guest`
 *   ["parameter", of, j, i]     parameter j of the function `of`, or parameter i of the function that is passed there.
 *                               A name can stand for the position, and -1 is the last one. "this" is the receiver of
 *                               `(User) -> Unit`.
 *   ["module", path, name]      another file, or what it exports by this name: "module.exports" for `require("./a")`
 *   ["function", [params], result, { self, labels, least }], ["tuple", [terms], [names]], ["object", { name: term }]
 */
export const NO_CALL = -1;
/** The name for what a file exports as a whole. An `export default` is only one of its exports. */
export const WHOLE = "module.exports";
export const FUNCTION_KINDS = new Set(["function", "method"]);
/** How far to look inside types such as `Promise<Result<User>[]>`. A type can also contain itself. */
export const MAX_NESTING = 4;
export const own = (object, key) => (object && Object.hasOwn(object, key) ? object[key] : undefined);

/** Where the plain numbers of a term start, such as the count of a call. All numbers before them are other terms. */
const PLAIN = {
    def: 1,
    name: 1,
    self: 1,
    super: 1,
    literal: 1,
    get: 3,
    call: 2,
    at: 2,
    parameter: 2,
    shaped: 2,
    first: 2,
    new: 2,
    guess: 2,
    object: 2,
    arg: 2,
    extended: 3,
};

/** A copy of a term with something else in place of each other term in it. */
export function mapTerm([op, ...parts], ofTerm) {
    const map = (part) =>
        typeof part === "number"
            ? ofTerm(part)
            : Array.isArray(part)
              ? part.map(map)
              : part && typeof part === "object"
                ? Object.entries(part).map(([key, one]) => [key, key === "least" || key === "rest" ? one : map(one)])
                : part;
    return [op, ...parts.map((part, i) => (typeof part === "number" && i + 1 >= PLAIN[op] ? part : map(part)))];
}

export class Terms {
    constructor() {
        this.list = [];
        this.indexes = new Map();
        this.hasArgTerms = false;
    }

    add(term) {
        const key = JSON.stringify(term);
        let index = this.indexes.get(key);
        if (index === undefined) {
            index = this.list.length;
            this.list.push(term);
            this.indexes.set(key, index);
        }
        return index;
    }

    // A step from an unknown value is unknown.
    step(op, of, ...rest) {
        return of == null ? null : this.add([op, of, ...rest]);
    }

    def(suffix, isType) {
        return this.add(isType ? ["def", suffix, 1] : ["def", suffix]);
    }
    name(text, isType, namespace) {
        return this.add(
            namespace !== undefined
                ? ["name", text, isType ? 1 : 0, namespace]
                : isType
                  ? ["name", text, 1]
                  : ["name", text],
        );
    }
    global(path) {
        return this.add(["global", path]);
    }
    param(name, bound = null) {
        return this.add(["param", name, bound]);
    }
    arg(suffix, index) {
        this.hasArgTerms = true;
        return this.add(["arg", suffix, index]);
    }
    known(of) {
        return this.step("known", of);
    }
    above(of) {
        return this.step("above", of);
    }
    methods(name, of) {
        return this.add(of === undefined ? ["methods", name] : ["methods", name, of]);
    }
    package(name) {
        return this.add(["package", name]);
    }
    foreign(name) {
        return this.add(["foreign", name]);
    }
    literal(type, isConstant) {
        return this.add(type ? ["literal", type, ...(isConstant ? [1] : [])] : ["literal"]);
    }
    shorthand(name) {
        return this.add(["shorthand", name]);
    }
    get(of, name, isType) {
        return name == null ? null : this.step("get", of, name, ...(isType ? [1] : []));
    }
    key(of, fallback, name) {
        return of == null ? fallback : this.add(["key", of, fallback, name]);
    }
    call(of, count) {
        return this.step("call", of, count);
    }
    made(of, count) {
        return this.step("call", of, count, 1);
    }
    given(of, args, labels) {
        return args.some((arg) => arg != null) || labels?.length
            ? this.step("given", of, args, ...(labels ? [labels] : []))
            : of;
    }
    mapped(of, by, type = "Array") {
        return this.step("mapped", of, by, type);
    }
    instance(of) {
        return this.step("new", of);
    }
    narrowed(of, before) {
        return before == null ? this.instance(of) : of == null ? before : this.add(["narrowed", of, before]);
    }
    except(of, type) {
        return of == null || type == null ? of : this.add(["except", of, type]);
    }
    classOf(of) {
        return this.step("class", of);
    }
    exactly(of) {
        return this.step("new", of, 1);
    }
    /** With `isOne`, only when it is one of several. */
    guess(of, isOne) {
        return this.step("guess", of, isOne);
    }
    item(of, part, type) {
        return this.step("item", of, ...(type != null ? [part ?? null, type] : part ? [part] : []));
    }
    at(of, position) {
        return this.step("at", of, position);
    }
    with(of, types, isSwapped) {
        return types.length ? this.step("with", of, types, ...(isSwapped ? [true] : [])) : of;
    }
    nullable(of) {
        return this.step("nullable", of);
    }
    itself(of) {
        return this.step("itself", of);
    }
    referred(of, by) {
        return by ? this.step("referred", of, by) : of;
    }
    shaped(of, pointers, isConst) {
        return pointers || isConst ? this.step("shaped", of, pointers, ...(isConst ? [1] : [])) : of;
    }
    promise(of) {
        return this.step("promise", of);
    }
    awaited(of) {
        return this.step("awaited", of);
    }
    parameter(of, position, inner = null) {
        return this.step("parameter", of, position, inner);
    }
    module(specifier, name) {
        return this.add(["module", specifier, name]);
    }
    tuple(terms, names) {
        return this.add(names ? ["tuple", terms, names] : ["tuple", terms]);
    }
    /** `self` is the receiver of the function, and `labels` are what a call can or must name its arguments. */
    function(params, result, more) {
        return this.add(more ? ["function", params, result, more] : ["function", params, result]);
    }
    /** With `isOpen` = true/1, it can have others too; with `isOpen` = 2, it is closed (missing keys are outside). */
    object(members, isOpen) {
        return this.add(["object", Object.fromEntries(members), ...(isOpen === 2 ? [2] : isOpen ? [1] : [])]);
    }
    /** `members` are pairs of a name and a function for its term. With `overrides`, added members shadow `of`. */
    extended(of, members, overrides = false) {
        const known = members.map(([name, value]) => [name, this.ask(value, this)]).filter(([, term]) => term != null);
        return known.length ? this.add(["extended", of, Object.fromEntries(known), ...(overrides ? [1] : [])]) : of;
    }

    otherwise(of, instead) {
        return of == null || instead == null ? (of ?? instead) : this.add(["otherwise", of, instead]);
    }

    classed(of, type) {
        return of == null || type == null ? (of ?? type) : this.add(["classed", of, type]);
    }

    first(terms, { count, isType } = {}) {
        return this.choice("first", terms, ...(isType ? [count ?? null, 1] : count === undefined ? [] : [count]));
    }
    under(of, ending) {
        return this.step("under", of, ending);
    }
    constant(of, type, name) {
        return this.add(["constant", of, type, name]);
    }
    any(terms) {
        return this.choice("any", terms);
    }

    choice(op, terms, ...rest) {
        const known = [...new Set(terms.filter((t) => t != null))];
        return known.length > 1 ? this.add([op, known, ...rest]) : (known[0] ?? null);
    }
}
