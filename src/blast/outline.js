/** What other files can see of a file, to tell whether an edit can matter to them. */
import { pushMap } from "../util/paths.js";
import { checksIn, hasDemands } from "./guards.js";
import { suffixOf } from "./project.js";

export const typesOf = (rawEdges) => rawEdges.find(({ types }) => types)?.types;
/** The first and last line of a definition. */
export const rangeOf = (span) => span.match(/\d+/g).map(Number);

/** The text from this line up to the end of the parameters. */
export function headerAt(lines, start) {
    const text = lines.slice(start - 1, start + 40).join("\n"), open = text.indexOf("(");
    let depth = 0;
    for (let i = open; i >= 0 && i < text.length; i++) {
        if (text[i] === "(") depth++;
        else if (text[i] === ")" && --depth === 0) return text.slice(0, text.indexOf("\n", i) + 1 || undefined);
    }
    return text;
}

/** What others can see of the definitions, exports and imports of a file, as text by name. Of the code in a function, only its checks count. */
function outline({ nodes, rawEdges }, source) {
    const shapes = new Map(), record = typesOf(rawEdges) ?? { terms: [], defs: {} }, lines = source.split("\n");
    const isChecking = nodes.length > 0 && hasDemands(nodes[0].path);
    const expand = (value, depth = 0) => {
        const [op, ...rest] = record.terms[value] ?? [];
        return depth > 6 ? op : [op, ...rest.map((part) => inTerm(op, part, depth))];
    };
    const inTerm = (op, part, depth) => {
        if (Array.isArray(part)) return part.map((one) => inTerm(op, one, depth));
        if (part && typeof part === "object") return Object.entries(part).map(([key, one]) => [key, inTerm(op, one, depth)]);
        return typeof part === "number" && record.terms[part] ? expand(part, depth + 1) : part;
    };
    for (const { id, kind, exported, signature, span } of nodes) {
        if (!id.includes("#")) continue;
        const [start, end] = rangeOf(span), code = lines.slice(start - 1, end).join("\n");
        let text = code;
        if (kind === "class") text = signature; // The code of a class is that of its members.
        else if (kind === "function" || kind === "method") text = headerAt(lines, start) + (isChecking ? checksIn(code) : "");
        pushMap(shapes, suffixOf(id), [kind, exported, text]);
    }
    for (const [suffix, facts] of Object.entries(record.defs)) pushMap(shapes, suffix, inTerm("", facts, 0));
    const passedOn = rawEdges.filter(({ relation }) => relation === "reexports").map(({ line, ...edge }) => edge);
    pushMap(shapes, "", [record.imports, record.stars?.map((star) => expand(star)), passedOn]);
    return new Map([...shapes].map(([suffix, all]) => [suffix, JSON.stringify(all.map((one) => JSON.stringify(one)).sort())]));
}

/** The names of what looks different to others after an edit. "" stands for the imports and exports. */
export function changedNames(old, now) {
    const [before, after] = [outline(...old), outline(...now)];
    return new Set([...before.keys(), ...after.keys()].filter((suffix) => before.get(suffix) !== after.get(suffix)));
}

/** Whether a JavaScript or TypeScript file is a module that exports nothing, like most tests. No other file can use its names. */
export function isClosed(path, { nodes, rawEdges }, source) {
    const types = typesOf(rawEdges);
    if (!/\.[cm]?[jt]sx?$/.test(path) || !Object.keys(types?.imports ?? {}).length || /\bdeclare\s+(?:global|module)\b/.test(source)) return false;
    const passesOn = rawEdges.some(({ relation }) => relation === "reexports"), exports = nodes.some(({ id, exported }) => id !== path && exported);
    return !types.defs[""]?.exports && !passesOn && !exports;
}

export const hasErrors = ({ rawEdges }) => Boolean(typesOf(rawEdges)?.hasErrors);
