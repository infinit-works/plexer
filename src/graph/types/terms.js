/**
 * A term says where a value comes from without knowing other files: `app.get("/", handler)` is "call `get` of whatever
 * `app` is". Terms refer to each other by index, so equal terms are stored once per file. `evaluate.js` works them out.
 *
 *   ["def", suffix]             a definition of this file, by the part of its id after "#" ("" is the file)
 *   ["name", text]              a name that this file does not define
 *   ["self", suffix]            an instance of the class whose method is running; ["super", suffix] skips the class itself
 *   ["param", name, bound]      a type parameter, by its name or its position, with the type it must extend
 *   ["literal"]                 a value from outside the repository, such as a string
 *   ["get", of, name]           a member
 *   ["call", of, count]         the result of a call with that many arguments
 *   ["new", of]                 a value of the type
 *   ["item", of]                an element of a collection
 *   ["at", of, position]        a value of a tuple
 *   ["with", of, [types]]       a type or function with type arguments
 *   ["first", [terms]]          the first term that leads somewhere
 *   ["passed", of, j, i]        parameter i of the function that is passed as argument j when calling `of`
 *   ["function", [params], result], ["tuple", [terms]], ["object", { name: term }]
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

    def(suffix) { return this.add(["def", suffix]); }
    name(text) { return this.add(["name", text]); }
    param(name, bound = null) { return this.add(["param", name, bound]); }
    literal() { return this.add(["literal"]); }
    get(of, name) { return this.step("get", of, name); }
    call(of, count) { return this.step("call", of, count); }
    instance(of) { return this.step("new", of); }
    item(of) { return this.step("item", of); }
    at(of, position) { return this.step("at", of, position); }
    with(of, types) { return types.length ? this.step("with", of, types) : of; }
    passed(of, argument, parameter) { return this.step("passed", of, argument, parameter); }
    tuple(terms) { return this.add(["tuple", terms]); }
    function(params, result) { return this.add(["function", params, result]); }
    object(members) { return this.add(["object", members]); }

    first(terms) {
        const known = [...new Set(terms.filter((t) => t != null))];
        return known.length > 1 ? this.add(["first", known]) : known[0] ?? null;
    }
}
