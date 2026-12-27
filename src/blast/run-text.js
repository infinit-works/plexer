/**
 * Finds what an edit broke in a file that reads another one and runs its text as code:
 * `vm.runInContext(readFileSync("layout.js"))`. The names in there are inside strings, so no link leads to them.
 */
import { posix } from "node:path";
import { findBalancedClose, splitTopLevel, stripCommentsPreserveLines } from "../util/code-text.js";
import { escapeRegExp } from "../util/spans.js";
import { leadsTo, literalsIn, valueTracer, writtenFolders } from "./written-paths.js";

const RUN =
    /(?:([\w$]+)\s*\.\s*)?\b(runIn(?:This|New)?Context|new\s+(?:vm\s*\.\s*)?(?:Script|Function)|eval)\s*(?=\()/g;
const READ = /\breadFile(?:Sync)?\s*\(/;
const JAVASCRIPT = /\.[mc]?[jt]sx?$/;

const lineAt = (text, index) => text.slice(0, index).split("\n").length;

/** Calls that run text as code: the code, the context or parameters it can see, and where the code starts. */
function codeRuns(text) {
    return [...text.matchAll(RUN)].flatMap((m) => {
        const open = m.index + m[0].length,
            close = findBalancedClose(text, open);
        if (close < 0) return [];
        const args = splitTopLevel(text.slice(open + 1, close)),
            isFunction = m[2].endsWith("Function");
        // `script.runInContext(context)` runs the text the script was made from.
        if (/^run/.test(m[2]) && m[1] && m[1] !== "vm") return [{ code: m[1], at: m.index, sees: args.slice(0, 1) }];
        const code = isFunction ? args.at(-1) : args[0];
        if (!code) return [];
        if (isFunction) return [{ code, at: text.lastIndexOf(code, close), sees: args.slice(0, -1) }];
        return [
            { code, at: text.indexOf(code, open), sees: /^runIn(?:New)?Context$/.test(m[2]) ? args.slice(1, 2) : [] },
        ];
    });
}

/** The strings of an expression that are not arguments of a call in it, each with its offset. */
function outerLiterals(expression) {
    const found = [];
    let depth = 0;
    for (const m of expression.matchAll(/(["'`])((?:\\[^]|(?!\1)[^\\])*)\1|([([{])|([)\]}])/g)) {
        if (m[3]) depth++;
        else if (m[4]) depth--;
        else if (!depth) found.push({ text: m[2], at: m.index + 1 });
    }
    return found;
}

/** Where run code uses `id`, as an offset in the file. Strings in the code and a check with `typeof` are no use. */
function findInCode({ pieces }, id) {
    const use = new RegExp(`(?<!\\btypeof\\s*)${id}(?!\\s*:)`),
        code = pieces[1] && /^[\w$]+$/.test(pieces[0].text) ? pieces[1] : pieces[0];
    for (const literal of outerLiterals(code.text)) {
        if (/^[\w@./-]+\.\w+$/.test(literal.text)) continue;
        let at = code.at + literal.at;
        for (const line of literal.text.replace(/\\[nrt]/g, "  ").split("\n")) {
            const found = stripCommentsPreserveLines(line, "js", { blankStrings: true }).search(use);
            if (found >= 0) return at + found;
            at += line.length + 1;
        }
    }
    return -1;
}

/**
 * The line where a file that runs the target as text uses `name`, or null. Such a file often strips `export`, so the
 * name must be gone from every file it reads, not only unexported. `read` gives the text of a file, or null.
 */
export function findUseInRunText(text, file, target, name, read) {
    if (!JAVASCRIPT.test(file) || !READ.test(text) || !text.includes(posix.basename(target))) return null;
    const trace = valueTracer(text),
        runs = codeRuns(text).map((run) => ({ ...run, value: trace(run.code, run.at) }));
    const loaded = new Set(),
        id = `(?<![\\w$.])${escapeRegExp(name)}(?![\\w$])`,
        word = new RegExp(id);
    const holdsTarget = ({ value }) => {
        const names = literalsIn(value.text).filter((path) => JAVASCRIPT.test(path));
        if (!READ.test(value.text) || !leadsTo(target, value.text, file, names, (path) => read(path) !== null))
            return false;
        for (const dir of writtenFolders(value.text, file)) for (const one of names) loaded.add(posix.join(dir, one));
        return true;
    };
    const holders = runs.filter(holdsTarget);
    if (!holders.length) return null;
    const stillHas = (path) => {
        const source = path.startsWith("..") ? "" : (read(path) ?? "");
        return word.test(source) && word.test(stripCommentsPreserveLines(source, "js"));
    };
    if ([...loaded].some(stillHas)) return null;

    // The code shares its names with everything else that runs in the same context.
    const contexts = new Set(holders.flatMap(({ sees }) => sees).filter((seen) => /^[\w$]+$/.test(seen)));
    for (const context of [...contexts]) {
        const from = new RegExp(
            `(?<![\\w$.])${escapeRegExp(context)}\\s*=\\s*(?:vm\\s*\\.\\s*)?createContext\\s*\\(\\s*([\\w$]+)\\s*\\)`,
        ).exec(text);
        if (from) contexts.add(from[1]);
    }
    const together = runs.filter((run) => holders.includes(run) || run.sees.some((seen) => contexts.has(seen)));
    const member = `(?<![\\w$.])(?:${[...contexts, "globalThis"].map(escapeRegExp).join("|")})\\s*\\.\\s*${escapeRegExp(name)}`;
    const declares = new RegExp(`(?:function\\s*\\*?|class|const|let|var)\\s+${id}|${member}\\s*=(?!=)`);
    const isDeclaredIn = ({ value }) =>
        outerLiterals(value.text).some((literal) => declares.test(literal.text.replace(/\\[nrt]/g, "  ")));
    const isGivenTo = ({ sees, at }) => sees.some((seen) => word.test(trace(seen, at).text));
    if (new RegExp(`${member}\\s*=(?!=)`).test(text) || together.some((run) => isDeclaredIn(run) || isGivenTo(run)))
        return null;

    for (const { value } of together) {
        const at = findInCode(value, id);
        if (at >= 0) return lineAt(text, at);
    }
    // A declaration in the text becomes a member of the context it runs in.
    const owners = [...contexts].map(escapeRegExp).join("|");
    if (!owners) return null;
    const call = `(?<![\\w$.])(?:${owners})\\s*\\.\\s*${escapeRegExp(name)}\\s*\\(`,
        taken = `\\{[^{}=]*${id}[^{}=]*\\}\\s*=\\s*(?:${owners})\\s*(?:;|$)`;
    const at = text.search(new RegExp(`${call}|${taken}`, "m"));
    return at < 0 ? null : lineAt(text, at);
}
