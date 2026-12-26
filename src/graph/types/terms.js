/**
 * A term says where a value comes from without knowing other files: `app.get("/", handler)` is "call `get` of whatever
 * `app` is". Terms refer to each other by index, so equal terms are stored once per file. `evaluate.js` works them out.
 *
 *   ["def", suffix, isType]     a definition of this file, by the part of its id after "#" ("" is the file)
 *   ["name", text, isType, ns]  a name that this file does not define, used in the namespace `ns` if that is not the file's
 *   ["global", "a.b.C"]         a definition by its full name, or a namespace
 *   ["self", suffix, isClass]   an instance of the class whose method is running, or that class, which can be a subclass of the one
 *                               in the code; ["super", suffix] skips the class itself
 *   ["above", of]               the same as "super" for a class that is not in this file
 *   ["methods", name, of]       the methods of a generic function, or the one for the class of the value `of`
 *   ["package", name]           a package of the repository, by the name in its manifest
 *   ["param", name, bound]      a type parameter, by its name or its position, with the type it must extend
 *   ["literal", type]           a value from outside the repository, such as a string
 *   ["get", of, name]           a member
 *   ["call", of, count]         the result of a call with that many arguments
 *   ["new", of]                 a value of the type; ["class", of] is the type of a value
 *   ["item", of]                an element of a collection
 *   ["at", of, position]        a value of a tuple
 *   ["with", of, [types]]       a type or function with type arguments
 *   ["promise", of]             a promise of the type; ["awaited", of] is what it gives
 *   ["narrowed", of, before]    a value that is found to be of the type `of`, and still is what it was before
 *   ["first", [terms], isType]  the first term that leads somewhere, or the first that leads to a type
 *   ["any", [terms]]            a value of any of these types, as in `User | Guest`
 *   ["parameter", of, j, i]     parameter j of the function `of`, or parameter i of the function that is passed there
 *   ["module", path, isDefault] another file, or what it exports as a whole: `require("./a")`
 *   ["function", [params], result], ["tuple", [terms], [names]], ["object", { name: term }]
 */
export class Terms {
    constructor() {
        this.list = [];
        this.indexes = new Map();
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
    step(op, of, ...rest) { return of == null ? null : this.add([op, of, ...rest]); }

    def(suffix, isType) { return this.add(isType ? ["def", suffix, 1] : ["def", suffix]); }
    name(text, isType, namespace) { return this.add(namespace !== undefined ? ["name", text, isType ? 1 : 0, namespace] : isType ? ["name", text, 1] : ["name", text]); }
    global(path) { return this.add(["global", path]); }
    param(name, bound = null) { return this.add(["param", name, bound]); }
    above(of) { return this.step("above", of); }
    methods(name, of) { return this.add(of === undefined ? ["methods", name] : ["methods", name, of]); }
    package(name) { return this.add(["package", name]); }
    literal(type) { return this.add(type ? ["literal", type] : ["literal"]); }
    get(of, name) { return this.step("get", of, name); }
    call(of, count) { return this.step("call", of, count); }
    instance(of) { return this.step("new", of); }
    narrowed(of, before) { return before == null ? this.instance(of) : of == null ? before : this.add(["narrowed", of, before]); }
    classOf(of) { return this.step("class", of); }
    item(of) { return this.step("item", of); }
    at(of, position) { return this.step("at", of, position); }
    with(of, types) { return types.length ? this.step("with", of, types) : of; }
    promise(of) { return this.step("promise", of); }
    awaited(of) { return this.step("awaited", of); }
    parameter(of, position, inner = null) { return this.step("parameter", of, position, inner); }
    module(specifier, isDefault) { return this.add(["module", specifier, isDefault]); }
    tuple(terms, names) { return this.add(names ? ["tuple", terms, names] : ["tuple", terms]); }
    function(params, result) { return this.add(["function", params, result]); }
    object(members) { return this.add(["object", Object.fromEntries(members)]); }

    first(terms, isType) { return isType ? this.choice("first", terms, 1) : this.choice("first", terms); }
    any(terms) { return this.choice("any", terms); }

    choice(op, terms, ...rest) {
        const known = [...new Set(terms.filter((t) => t != null))];
        return known.length > 1 ? this.add([op, known, ...rest]) : known[0] ?? null;
    }
}
