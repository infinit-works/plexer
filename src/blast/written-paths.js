/**
 * Follows a path that JavaScript puts together from variables, as in `import(join(DIR, name))`, to the file that it
 * leads to. No syntax tree says that, and no link either: the parts can come from functions, lists and
 * `import.meta.url`.
 */
import { posix } from "node:path";
import { findBalancedClose } from "../util/code-text.js";
import { escapeRegExp } from "../util/spans.js";

const LITERAL = /(["'`])((?:\\[^]|(?!\1)[^\\])*)\1/g;
export const literalsIn = (text) =>
    [...text.matchAll(LITERAL)].map((m) => m[2]).filter((literal) => literal && !/[\n\\]/.test(literal));

const TOKEN = new RegExp(`${LITERAL.source}|[([{]|[)\\]}]|;|\\n`, "g");
/** Where an expression ends that starts at `from`. */
function expressionEnd(text, from) {
    TOKEN.lastIndex = from;
    for (let depth = 0, m; (m = TOKEN.exec(text)) && m.index - from < 8000; ) {
        if (/^[([{]$/.test(m[0])) depth++;
        else if (/^[)\]}]$/.test(m[0])) {
            if (--depth < 0) return m.index;
        } else if (depth || m[1]) continue;
        else if (
            m[0] === ";" ||
            (!/^\s*(?:[.?:+)\]},]|\|\||&&)/.test(text.slice(m.index, m.index + 80)) && text.slice(from, m.index).trim())
        )
            return m.index;
    }
    return Math.min(text.length, from + 8000);
}

const SYNTAX = new Set([
    "const",
    "let",
    "var",
    "function",
    "async",
    "await",
    "return",
    "new",
    "typeof",
    "of",
    "for",
    "if",
    "else",
    "true",
    "false",
    "null",
    "undefined",
]);

/**
 * Follows the variables and functions of an expression to the text they are made of. The result has each piece with its
 * offset, and the names that the file does not define.
 */
export function valueTracer(text) {
    const definitions = new Map();
    const definitionsOf = (name) => {
        if (!definitions.has(name)) {
            const id = escapeRegExp(name),
                start = new RegExp(
                    `(?<![\\w$.])(?:(?:const|let|var)\\s+${id}\\s*(?:(?::[^=;\\n]+)?=(?!=)|of\\b)|function\\s+${id}\\s*(?=\\()|(${id})\\s*\\+=)`,
                    "g",
                );
            definitions.set(
                name,
                [...text.matchAll(start)].map((m) => {
                    const at = m.index + m[0].length,
                        body = m[0].startsWith("function") ? text.indexOf("{", findBalancedClose(text, at)) : -1;
                    return {
                        at,
                        adds: Boolean(m[1]),
                        text: text.slice(
                            at,
                            body < 0 ? expressionEnd(text, at) : findBalancedClose(text, body, "{", "}") + 1,
                        ),
                    };
                }),
            );
        }
        return definitions.get(name);
    };
    return (expression, at) => {
        const pieces = [{ text: expression, at }],
            seen = new Set(),
            unknown = new Set();
        for (const piece of pieces) {
            if (pieces.length > 40) break;
            const code = piece.text
                .replace(/(["'])(?:\\.|(?!\1)[^\\\n])*\1/g, '""')
                .replace(/`(?:\\[^]|[^\\`])*`/g, (template) =>
                    [...template.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]).join(" "),
                );
            const parameters = new Set(
                [...code.matchAll(/(?:\(([^()]*)\)|([\w$]+))\s*(?:=>|\{)/g)].flatMap(
                    (m) => (m[1] ?? m[2]).match(/[\w$]+/g) ?? [],
                ),
            );
            for (const [name] of code.matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*(?!\s*:(?!:))/g)) {
                if (seen.has(name) || SYNTAX.has(name) || parameters.has(name)) continue;
                seen.add(name);
                const all = definitionsOf(name),
                    nearest =
                        all.findLast((definition) => !definition.adds && definition.at <= piece.at) ??
                        all.find((definition) => !definition.adds);
                if (!nearest) unknown.add(name);
                pieces.push(...[nearest, ...all.filter((definition) => definition.adds)].filter(Boolean));
            }
        }
        return { pieces, unknown, text: pieces.map((piece) => piece.text).join("\n") };
    };
}

/**
 * The folders that a value names, whole or in parts as in `join(ROOT, "src", "app")`, seen from the file or from the
 * root.
 */
export function writtenFolders(value, file) {
    const joined = [...value.matchAll(/(["'`])[\w@.-]+\1(?:\s*,\s*(["'`])[\w@.-]+\2){1,8}(?=\s*\))/g)].map((m) =>
        literalsIn(m[0]).join("/"),
    );
    const paths = [".", ...literalsIn(value), ...joined].filter((path) => /^[\w@./-]+$/.test(path)),
        own = posix.dirname(file);
    return [
        ...new Set(
            [own, ...paths.flatMap((path) => [posix.join(own, path), posix.join(path)])].map((dir) =>
                dir.replace(/\/$/, ""),
            ),
        ),
    ];
}

/**
 * Whether a file name that is written in a value, next to its folder, can only be the target. `isFile` says which files
 * there are.
 */
export function leadsTo(target, value, file, names, isFile) {
    const wanted = names.filter(
        (name) => target === posix.normalize(name) || target.endsWith(`/${posix.basename(name)}`),
    );
    const folders = wanted.length ? writtenFolders(value, file) : [];
    // A name can be in any of the folders, so all of them must agree.
    return wanted.some((name) => {
        const paths = [...new Set(folders.map((dir) => posix.join(dir, name)))];
        return (
            paths.includes(target) && paths.every((path) => path === target || path.startsWith("..") || !isFile(path))
        );
    });
}

/** Names that only put a path together. Any other name that the file does not define can stand for any folder. */
const PATH_WORDS = new Set([
    "join",
    "resolve",
    "path",
    "posix",
    "nodePath",
    "URL",
    "url",
    "import",
    "pathToFileURL",
    "fileURLToPath",
    "dirname",
    "__dirname",
    "__filename",
    "String",
    "require",
]);

/** Whether the argument of a load is a computed path to the target. */
function loadsTarget(argument, at, trace, file, target, isFile) {
    const [name] = literalsIn(argument),
        fixed = name?.split(/\$\{[^}]*\}/);
    if (!name) return false;
    // `./plugins/${name}.js` loads each file there.
    if (fixed.length > 1)
        return (
            name.startsWith(".") &&
            target.startsWith(posix.join(posix.dirname(file), fixed[0])) &&
            target.endsWith(fixed.at(-1))
        );
    if (/^\s*(["'`]).*\1\s*$/.test(argument) || !target.endsWith(posix.basename(name))) return false;
    const { text, unknown } = trace(argument.replace(/process\s*\.\s*cwd\(\)/g, '""'), at);
    const isKnown = [...unknown].every(
        (one) => PATH_WORDS.has(one) || (one === "process" && !/process\s*\.\s*(?!cwd\b)/.test(text)),
    );
    return isKnown && leadsTo(target, text, file, [name], isFile);
}

/** Whether `import_module(f"plugins.{name}.main")` loads the target, as one of several. */
function loadsModule(argument, file, target) {
    const [, isFormat, , name] = /^\s*(f?)(["'])([^"']*)\2/.exec(argument) ?? [],
        module = target.replace(/(?:\/__init__)?\.pyi?$/, "").replaceAll("/", ".");
    return (
        Boolean(isFormat) &&
        !name.startsWith(".") &&
        new RegExp(
            `(?:^|\\.)${name
                .split(/\{[^}]*\}/)
                .map(escapeRegExp)
                .join("\\w+")}$`,
        ).test(module)
    );
}

/**
 * The code of a file where each computed path to the target is written out, on the same lines. Links then say what the
 * loaded module is used for.
 */
export function withKnownLoads(text, file, target, isFile) {
    const isPython = file.endsWith(".py"),
        module = target.replace(/(?:\/__init__)?\.py$/, "").replaceAll("/", ".");
    const written = isPython ? module : posix.relative(posix.dirname(file), target).replace(/^(?!\.)/, "./");
    const loads = (argument, at) =>
        isPython
            ? loadsModule(argument, file, target)
            : loadsTarget(argument, at, (trace ??= valueTracer(text)), file, target, isFile);
    let trace = null,
        done = 0,
        code = "";
    for (const {
        index,
        0: { length },
    } of text.matchAll(isPython ? /\bimport_module\s*\(/g : /(?<![\w$.])(?:import|require)\s*\(/g)) {
        const start = index + length,
            end = findBalancedClose(text, start - 1),
            argument = text.slice(start, end);
        if (end < 0 || !loads(argument, start)) continue;
        code += `${text.slice(done, start)}"${written}"${"\n".repeat(argument.split("\n").length - 1)}`;
        done = end;
    }
    return code + text.slice(done);
}
