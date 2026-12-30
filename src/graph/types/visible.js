/**
 * What other files see of a file. As long as that stays the same, an edit can only change the links of the file itself.
 */
import { compareUtf16 } from "../../util/paths.js";
import { mapTerm } from "./terms.js";

/** Relations of raw edges that lead to other files, or let others through. */
const BETWEEN_FILES = new Set(["imports", "reexports", "asset_link", "dynamic_load"]);
/** What a definition says about its own text and place, or gets from the settings. */
const NOT_SEEN = new Set(["span", "body_hash", "chars", "summary", "dependency"]);

/** Numbers for terms that are the same for equal terms in two versions of a file, wherever these have them. */
class Shapes {
    constructor() {
        this.numbers = new Map();
    }

    number(value) {
        const key = JSON.stringify(value);
        if (!this.numbers.has(key)) this.numbers.set(key, this.numbers.size);
        return this.numbers.get(key);
    }

    /** Returns a function that puts these numbers in place of those of the terms, also in lists and objects. */
    reader(terms) {
        const known = [];
        let depth = 0;
        const read = (term) => {
            if (known[term] === undefined) {
                known[term] = `outer ${depth++}`; // A function can return what itself returns.
                known[term] = this.number(mapTerm(terms[term], read));
                depth--;
            }
            return known[term];
        };
        return (value) => mapTerm(["any", value], read);
    }
}

/** How the lines of the definitions follow each other, which says what is inside of what. */
function orderOf(nodes) {
    const spans = nodes.map(({ span }) => (span?.match(/\d+/g) ?? []).map(Number)),
        lines = [...new Set(spans.flat())].sort((a, b) => a - b);
    return spans.map((span) => span.map((line) => lines.indexOf(line)));
}

function visible({ nodes, rawEdges }, shapes) {
    // The index has them in the order of their ids. That of the file is the first.
    const [file, ...definitions] = nodes.toSorted((a, b) => compareUtf16(a.id, b.id)),
        seenOf = (node) =>
            Object.entries(node)
                .filter(([key, value]) => value != null && !NOT_SEEN.has(key))
                .sort(([a], [b]) => compareUtf16(a, b));
    const {
            terms = [],
            defs = {},
            uses,
            callKwArgs,
            parents = [],
            stars,
            globalStars,
            shared,
            methods,
            ...others
        } = rawEdges.find(({ types }) => types)?.types ?? {},
        read = shapes.reader(terms);
    return JSON.stringify([
        seenOf(file),
        definitions.map(seenOf),
        orderOf(definitions),
        // The numbers of these facts are not those of terms.
        Object.entries(defs).map(([suffix, { arity, isStatic, isInner, ...facts }]) => [
            suffix,
            arity,
            isStatic,
            isInner,
            read(facts),
        ]),
        read([parents.map(([type, parent]) => [type, parent]), stars, globalStars, shared, methods]),
        others,
        rawEdges.filter(({ relation }) => BETWEEN_FILES.has(relation)),
    ]);
}

/** Whether two versions of a file are the same for all other files. */
export function looksSame(old, now) {
    const shapes = new Shapes();
    return visible(old, shapes) === visible(now, shapes);
}
