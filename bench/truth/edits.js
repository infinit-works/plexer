/**
 * Generated edits: one small change to one definition, written without looking at Plexer's rules or importing its code.
 * Whether an edit breaks anything is decided by the type checker, never by its kind.
 */
import { seededRng } from "../stats.js";

const TYPE_PARAMETER = { typescript: "symbol", python: "complex", go: "chan struct{}", rust: "std::net::Ipv6Addr", luau: "thread" };
const NEW_PARAMETER = { typescript: "added: string", python: "added", go: "added string", rust: "added: u8", luau: "added: string" };
const OPTIONAL_PARAMETER = { typescript: "added?: string", python: "added=None", luau: "added: string?" };
const COMMENT = { typescript: "//", python: "#", go: "//", rust: "//", luau: "--" };

/** Finds the parameter list that follows a name. Offsets are into `text`. */
function signature(text, from) {
    let i = from;
    if (text[i] === "<" || text[i] === "[") {
        const [open, close] = text[i] === "<" ? "<>" : "[]";
        for (let depth = 0; i < text.length; i++) {
            if (text[i] === open) depth++;
            else if (text[i] === close && text[i - 1] !== "=" && text[i - 1] !== "-" && --depth === 0) { i++; break; }
        }
    }
    const gap = /^\s*(?:=\s*(?:async\s*)?(?:function\s*)?)?(?=\()/.exec(text.slice(i, i + 80));
    if (!gap) return null;
    const open = i + gap[0].length;
    const cuts = [open];
    let depth = 0, quote = "";
    for (i = open; i < text.length; i++) {
        const c = text[i];
        if (quote) { if (c === quote && text[i - 1] !== "\\") quote = ""; continue; }
        if (c === '"' || c === "`" || (c === "'" && /[^&<\w]/.test(text[i - 1] ?? " "))) quote = c;
        else if ("([{".includes(c) || (c === "<" && text[i + 1] !== "=" && text[i + 1] !== " ")) depth++;
        else if (")]}".includes(c) || (c === ">" && text[i - 1] !== "-" && text[i - 1] !== "=" && text[i - 1] !== " ")) { if (--depth === 0) break; }
        else if (c === "," && depth === 1) cuts.push(i);
    }
    if (i >= text.length) return null;
    cuts.push(i);
    const parameters = cuts.slice(1).map((end, k) => ({ start: cuts[k] + 1, end })).filter((p) => text.slice(p.start, p.end).trim());
    const receiver = parameters.length && /^\s*(?:&\s*(?:'\w+\s+)?)?(?:mut\s+)?(?:self|cls)\b/.test(text.slice(parameters[0].start, parameters[0].end)) ? parameters.shift() : null;
    return { open, close: i, parameters, receiver };
}

const splice = (text, start, end, insert) => text.slice(0, start) + insert + text.slice(end);

/** Every edit kind, as (context) => new file text, or null when the definition has nothing to change that way. */
export const BREAKING = {
    "rename": ({ text, at, name }) => splice(text, at, at + name.length, `${name}Renamed`),
    "remove": ({ text, body }) => (body ? splice(text, body.start, body.end, "") : null),
    "hide": ({ text, at, lang }) => {
        const line = text.lastIndexOf("\n", at) + 1;
        const word = { typescript: /\bexport (?!default)/, rust: /\bpub(?:\([^)]*\))? /, luau: /\bexport / }[lang]?.exec(text.slice(line, at));
        return word ? splice(text, line + word.index, line + word.index + word[0].length, "") : null;
    },
    "add a parameter": ({ text, sig, lang }) => {
        if (!sig) return null;
        const rest = sig.parameters.length ? ", " : "";
        return sig.receiver ? splice(text, sig.receiver.end, sig.receiver.end, `, ${NEW_PARAMETER[lang]}`) : splice(text, sig.open + 1, sig.open + 1, NEW_PARAMETER[lang] + rest);
    },
    "drop a parameter": ({ text, sig }) => {
        const last = sig?.parameters.at(-1);
        return last ? splice(text, sig.parameters.length + (sig.receiver ? 1 : 0) > 1 ? last.start - 1 : last.start, last.end, "") : null;
    },
    "reorder parameters": ({ text, sig }) => {
        const [a, b] = sig?.parameters ?? [];
        return b ? splice(text, a.start, b.end, `${text.slice(b.start, b.end)},${text.slice(a.start, a.end)}`) : null;
    },
    "retype a parameter": ({ text, sig, lang }) => {
        const p = sig?.parameters[0];
        const typed = p && (lang === "go" ? /^(\s*\w+ )(\S.*)$/s : /^(\s*(?:mut\s+)?\w+\??\s*:\s*)([^=]+)/s).exec(text.slice(p.start, p.end));
        return typed ? splice(text, p.start + typed[1].length, p.start + typed[1].length + typed[2].trimEnd().length, TYPE_PARAMETER[lang]) : null;
    },
    "retype the result": ({ text, sig, lang }) => {
        const typed = sig && { typescript: /^(\s*:\s*)([^{=]+?)(?=\s*(?:\{|=>))/, python: /^(\s*->\s*)([^:]+)(?=:)/, go: /^(\s)([\w.*[\]]+)(?= \{)/, rust: /^(\s*->\s*)([^{;]+?)(?=\s*(?:\{|;|where))/, luau: /^(\s*:\s*)([^\n]+)/ }[lang].exec(text.slice(sig.close + 1, sig.close + 300));
        return typed ? splice(text, sig.close + 1 + typed[1].length, sig.close + 1 + typed[0].length, TYPE_PARAMETER[lang]) : null;
    },
    "make it async": ({ text, at, lang }) => {
        const line = text.lastIndexOf("\n", at) + 1;
        const word = { typescript: /\bfunction $/, python: /\bdef $/, rust: /\bfn $/ }[lang]?.exec(text.slice(line, at));
        return word && !/\basync\b/.test(text.slice(line, at)) ? splice(text, line + word.index, line + word.index, "async ") : null;
    },
    "rename a field": ({ text, at, kind }) => {
        if (kind !== "type") return null;
        const open = text.indexOf("{", at), end = text.indexOf("\n}", at);
        const field = open > 0 && open < end && /^\s*(?:pub(?:\([^)]*\))? |readonly )?([A-Za-z_]\w*)\??(?=\s*:|\s+[\w*[\]])/m.exec(text.slice(open + 1, end));
        if (!field) return null;
        const start = open + 1 + field.index + field[0].lastIndexOf(field[1]);
        return splice(text, start, start + field[1].length, `${field[1]}Renamed`);
    },
};

export const HARMLESS = {
    "add a comment": ({ text, at, lang }) => { const line = text.lastIndexOf("\n", at) + 1; return splice(text, line, line, `${/^\s*/.exec(text.slice(line))[0]}${COMMENT[lang]} Reviewed.\n`); },
    "add an optional parameter": ({ text, sig, lang }) => {
        const last = sig?.parameters.at(-1) ?? sig?.receiver;
        if (!sig || !OPTIONAL_PARAMETER[lang] || (last && /^\s*(?:\.\.\.|\*)/.test(text.slice(last.start, last.end)))) return null;
        const end = last ? last.end - (/\s*$/.exec(text.slice(last.start, last.end))[0].length) : sig.open + 1;
        return splice(text, end, end, `${last ? ", " : ""}${OPTIONAL_PARAMETER[lang]}`);
    },
    "rename a parameter": ({ text, sig, body }) => {
        const p = sig?.parameters.at(-1);
        const name = p && body && /^\s*(?:mut\s+)?([a-z]\w{2,})\b/.exec(text.slice(p.start, p.end))?.[1];
        if (!name) return null;
        const inside = text.slice(sig.open, body.end);
        return /["'`]/.test(inside) || new RegExp(`[.]${name}\\b|\\b${name}\\s*[:=](?!=).*\\n[\\s\\S]*\\b${name}\\s*:`).test(inside) ? null : splice(text, sig.open, body.end, inside.replace(new RegExp(`\\b${name}\\b`, "g"), `${name}Value`));
    },
};

/** Picks definitions used from other files and applies each kind to a fixed random sample of them. */
export function generateEdits({ answers, lang, read, perKind, isTest }) {
    const random = seededRng(20261225);
    const usedElsewhere = new Set(answers.refs.filter(([def, file]) => answers.definitions[def][0] !== file).map(([def]) => def));
    const candidates = answers.definitions.map((_, i) => i).filter((i) => usedElsewhere.has(i) && answers.definitions[i][2] !== "value" && answers.definitions[i].length === 4 && !isTest(answers.files[answers.definitions[i][0]]));
    const edits = [];
    for (const [kind, apply] of Object.entries({ ...BREAKING, ...HARMLESS })) {
        const order = candidates.map((i) => [random(), i]).sort((a, b) => a[0] - b[0]);
        let made = 0;
        for (const [, i] of order) {
            if (made === perKind) break;
            const [fileIndex, nameIndex, definitionKind, line] = answers.definitions[i];
            const file = answers.files[fileIndex], name = answers.names[nameIndex], text = read(file);
            const starts = [0];
            for (let p = text.indexOf("\n"); p >= 0; p = text.indexOf("\n", p + 1)) starts.push(p + 1);
            const column = text.slice(starts[line - 1], starts[line]).search(new RegExp(`(?<![\\w$])${name.replace(/[$#]/g, "\\$&")}(?![\\w$])`));
            if (column < 0) continue;
            const at = starts[line - 1] + column;
            const range = answers.functions[fileIndex].find((f) => f[2] === line);
            const after = apply({ text, at, name, lang, kind: definitionKind, sig: definitionKind === "function" ? signature(text, at + name.length) : null, body: range && { start: starts[range[0] - 1], end: starts[range[1]] ?? text.length } });
            if (after === null || after === text) continue;
            made++;
            edits.push({ kind, file, definition: i, after, ...(kind in HARMLESS ? { harmless: true } : {}) });
        }
    }
    return edits;
}

/** The smallest line-based change that turns one text into another: [first line, lines replaced, new text]. */
export function lineChange(before, after) {
    const a = before.split("\n"), b = after.split("\n");
    let head = 0, tail = 0;
    while (head < a.length && head < b.length && a[head] === b[head]) head++;
    while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
    return [head, a.length - head - tail, b.slice(head, b.length - tail)];
}

export function applyLineChange(before, [head, removed, lines]) {
    const a = before.split("\n");
    a.splice(head, removed, ...lines);
    return a.join("\n");
}
