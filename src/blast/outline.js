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

/** The definitions of a file as others see them, by name: `[kind, exported, text]`. Of the code in a function, only its checks count. */
function declarations({ nodes }, source) {
    const shapes = new Map(), lines = source.split("\n"), isChecking = nodes.length > 0 && hasDemands(nodes[0].path);
    for (const { id, kind, exported, signature, span } of nodes) {
        if (!id.includes("#")) continue;
        const [start, end] = rangeOf(span), code = lines.slice(start - 1, end).join("\n");
        let text = code;
        if (/^(?:class|module|namespace)$/.test(kind)) text = signature; // Its code is that of its members.
        else if (kind === "function" || kind === "method") text = headerAt(lines, start) + (isChecking ? checksIn(code) : "");
        pushMap(shapes, suffixOf(id), [kind, exported, text]);
    }
    return shapes;
}

/** The same with what types say about the definitions, such as the result of a function, and with the exports and imports. */
function outline(file, source) {
    const { rawEdges } = file, shapes = declarations(file, source), record = typesOf(rawEdges) ?? { terms: [], defs: {} };
    const expand = (value, depth = 0) => {
        const [op, ...rest] = record.terms[value] ?? [];
        return depth > 6 ? op : [op, ...rest.map((part) => inTerm(op, part, depth))];
    };
    const inTerm = (op, part, depth) => {
        if (Array.isArray(part)) return part.map((one) => inTerm(op, one, depth));
        if (part && typeof part === "object") return Object.entries(part).map(([key, one]) => [key, inTerm(op, one, depth)]);
        return typeof part === "number" && record.terms[part] ? expand(part, depth + 1) : part;
    };
    for (const [suffix, facts] of Object.entries(record.defs)) pushMap(shapes, suffix, inTerm("", facts, 0));
    const passedOn = rawEdges.filter(({ relation }) => relation === "reexports").map(({ line, ...edge }) => edge);
    pushMap(shapes, "", [record.imports, record.stars?.map((star) => expand(star)), passedOn]);
    return shapes;
}

function differing(before, after) {
    const textOf = (all = []) => JSON.stringify(all.map((one) => JSON.stringify(one)).sort());
    return new Set([...before.keys(), ...after.keys()].filter((suffix) => textOf(before.get(suffix)) !== textOf(after.get(suffix))));
}

/** The names of what can be different for others after an edit. "" stands for the imports and exports. */
export const changedNames = (old, now) => differing(outline(...old), outline(...now));

/** The names of the definitions that are written differently for others after an edit. */
export const changedDeclarations = (old, now) => differing(declarations(...old), declarations(...now));

/** Whether a JavaScript or TypeScript file is a module that exports nothing, like most tests. No other file can use its names. */
export function isClosed(path, { nodes, rawEdges }, source) {
    const types = typesOf(rawEdges);
    if (!/\.[cm]?[jt]sx?$/.test(path) || !Object.keys(types?.imports ?? {}).length || /\bdeclare\s+(?:global|module)\b/.test(source)) return false;
    const passesOn = rawEdges.some(({ relation }) => relation === "reexports"), exports = nodes.some(({ id, exported }) => id !== path && exported);
    return !types.defs[""]?.exports && !passesOn && !exports;
}

export const hasErrors = ({ rawEdges }) => Boolean(typesOf(rawEdges)?.hasErrors);
