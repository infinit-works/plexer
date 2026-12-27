/** What other files can see of a file, to tell whether an edit can matter to them. */
import { pushMap } from "../util/paths.js";
import { checksIn, hasDemands } from "./guards.js";
import { suffixOf } from "./project.js";

export const typesOf = (rawEdges) => rawEdges.find(({ types }) => types)?.types;
/** The first and last line of a definition. */
export const rangeOf = (span) => span.match(/\d+/g).map(Number);

/** The text from this line up to the end of the parameters. */
export function headerAt(lines, start) {
    const text = lines.slice(start - 1, start + 40).join("\n"),
        open = text.indexOf("(");
    let depth = 0;
    for (let i = open; i >= 0 && i < text.length; i++) {
        if (text[i] === "(") depth++;
        else if (text[i] === ")" && --depth === 0) return text.slice(0, text.indexOf("\n", i) + 1 || undefined);
    }
    return text;
}

/** One text for each name, to compare. */
const asTexts = (shapes) =>
    new Map([...shapes].map(([suffix, all]) => [suffix, JSON.stringify(all.map((one) => JSON.stringify(one)).sort())]));

/**
 * Remembers what `read` makes of a file, as one text for each name. After an edit, the text before the next one is
 * known.
 */
function remembered(read) {
    const known = new WeakMap();
    return (file, source) => {
        if (!known.has(file)) known.set(file, asTexts(read(file, source)));
        return known.get(file);
    };
}

/**
 * The definitions of a file as others see them, by name: `[kind, exported, text]`. Of the code in a function, only its
 * checks count.
 */
function readDeclarations({ nodes }, source) {
    const shapes = new Map(),
        lines = source.split("\n"),
        isChecking = nodes.length > 0 && hasDemands(nodes[0].path);
    for (const { id, kind, exported, signature, span } of nodes) {
        if (!id.includes("#")) continue;
        const [start, end] = rangeOf(span),
            code = lines.slice(start - 1, end).join("\n");
        let text = code;
        if (/^(?:class|module|namespace)$/.test(kind))
            text = signature; // Its code is that of its members.
        else if (kind === "function" || kind === "method")
            text = headerAt(lines, start) + (isChecking ? checksIn(code) : "");
        pushMap(shapes, suffixOf(id), [kind, exported, text]);
    }
    return shapes;
}

/**
 * The same with what types say about the definitions, such as the result of a function, and with the exports and
 * imports.
 */
function readOutline(file, source) {
    const { rawEdges } = file,
        shapes = readDeclarations(file, source),
        record = typesOf(rawEdges) ?? { terms: [], defs: {} };
    const expand = (value, depth = 0) => {
        const [op, ...rest] = record.terms[value] ?? [];
        return depth > 6 ? op : [op, ...rest.map((part) => inTerm(op, part, depth))];
    };
    const inTerm = (op, part, depth) => {
        if (Array.isArray(part)) return part.map((one) => inTerm(op, one, depth));
        if (part && typeof part === "object")
            return Object.entries(part).map(([key, one]) => [key, inTerm(op, one, depth)]);
        return typeof part === "number" && record.terms[part] ? expand(part, depth + 1) : part;
    };
    for (const [suffix, facts] of Object.entries(record.defs)) pushMap(shapes, suffix, inTerm("", facts, 0));
    const passedOn = rawEdges.filter(({ relation }) => relation === "reexports").map(({ line, ...edge }) => edge);
    pushMap(shapes, "", [record.imports, record.stars?.map((star) => expand(star)), passedOn]);
    return shapes;
}

const declarations = remembered(readDeclarations),
    outline = remembered(readOutline);
const differing = (before, after) =>
    new Set([...before.keys(), ...after.keys()].filter((suffix) => before.get(suffix) !== after.get(suffix)));

/** The names of what can be different for others after an edit. "" stands for the imports and exports. */
export const changedNames = (old, now) => differing(outline(...old), outline(...now));

/** The names of the definitions that are written differently for others after an edit. */
export const changedDeclarations = (old, now) => differing(declarations(...old), declarations(...now));

export const hasErrors = ({ rawEdges }) => Boolean(typesOf(rawEdges)?.hasErrors);
