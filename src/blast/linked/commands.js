/**
 * Finds the commands in a workflow, script, manifest, doc, or code file that start a given program.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join, posix } from "node:path";
import { stripShellComment } from "../../graph/artifact-shared.js";
import { escapeRegExp } from "../../util/spans.js";
import { langForFile, stripCommentsPreserveLines } from "../../util/code-text.js";

const DOC_RE = /\.(?:mdx?|rst|txt|adoc)$/i;
const RUNNER_RE =
    /^@?(?:node|nodemon|pm2|bun|deno|tsx|ts-node|python[\d.]*|ruby|php|perl|sh|bash|zsh|luau|lune|lute|go|npx|bunx|pnpm|yarn|uv|uvx|pipx|poetry)(?:\.exe)?$/;
/**
 * Words that may stand before a program without being one: labels, prompts, variables, shell keywords, and plain
 * wrappers.
 */
const LEAD_RE =
    /^(?:-.*|[@!]|>[-+]?|\$.*|\S*:|[A-Za-z_]\w*=.*|if|while|until|then|else|do|RUN|CMD|ENTRYPOINT|sudo|exec|time|timeout|\d+[smh]?|nohup|env)$/;
const SPAWN_RE = /(?:spawn|exec|run|call|popen|system)\w*$/i;
const SCRIPT_MANAGERS = ["npm", "pnpm", "yarn", "bun"];
const CONTINUED_RE = /\\\s*$/;
const LIST_KEYS = ["entrypoint", "command", "cmd", "args"];
const LIST_KEY_RE = new RegExp(`^(\\s*(?:-\\s+)?)["']?(${LIST_KEYS.join("|")})["']?(?::|\\s)\\s*(.*)$`, "i");
/** A word, with any `$(NAME)` or `${name}` in it. */
const WORD = "(?:\\$\\(\\w+\\)|\\$\\{[^}]*\\}+|(?!&&|\\$\\()[^\\s\"'`()[\\]{},;|])+";
const WORD_RE = new RegExp(WORD, "g");
const SHELL_TOKEN_RE = new RegExp(`${WORD}|&&|\\|\\|?|;|\\$\\(|[)\`]`, "g");
/** Stands for words that are not written in the file, like any other `$` word. */
const UNKNOWN = "$";
/** YAML that names a file without running it, such as a path filter. */
const YAML_DATA_RE = /^\s*(?:-\s+\S+|(?:-\s+)?(?!(?:run|script|test):)[\w-]+:\s+(?:\S+|\[.*))\s*$/;
const YAML_TEXT_RE = /^(\s*(?:-\s+)?)[\w-]+:\s+(?!\|)\S/;

export const isDoc = (path) => DOC_RE.test(path);
export const isCode = (path) => ["js", "python", "go", "rust", "luau"].includes(langForFile(path));

/** The lines of a file with its comments blanked, because a comment does not run anything. */
export function linesWithoutComments(path, text) {
    if (isDoc(path)) return text.split(/\r?\n/);
    if (isCode(path)) return stripCommentsPreserveLines(text, langForFile(path)).split(/\r?\n/);
    return text.split(/\r?\n/).map(stripShellComment);
}

const wordsOf = (text, line) => (text.match(WORD_RE) ?? []).map((word) => ({ word, line }));
const indentOf = (line) => line.search(/\S/);

/**
 * Splits shell text, given as pieces with their line, into commands. A command substitution is a command of its own.
 */
function splitCommands(pieces) {
    const commands = [],
        outer = [];
    let words = [],
        inBackticks = false;
    for (const { text, line } of pieces) {
        for (const [token] of text.matchAll(SHELL_TOKEN_RE)) {
            if (token === "`") inBackticks = !inBackticks;
            if (token === "$(" || (token === "`" && inBackticks)) {
                words.push({ word: UNKNOWN, line });
                outer.push(words);
                words = [];
            } else if (token === ")" || token === "`") {
                if (!outer.length) continue;
                commands.push(words);
                words = outer.pop();
            } else if (/^(?:&&|\|\|?|;)$/.test(token)) {
                commands.push(words);
                words = [];
            } else words.push({ word: token, line });
        }
    }
    return [...commands, words, ...outer];
}

/** Doc lines cut down to what they show as code. Prose about a command does not run it. */
function docCommandLines(lines) {
    let fenced = false;
    return lines.map((line) => {
        if (/^\s*(?:```|~~~)/.test(line)) {
            fenced = !fenced;
            return "";
        }
        const spans = [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
        return fenced || (!spans.length && /^(?: {4}|\t)/.test(line)) ? stripShellComment(line) : spans.join(";");
    });
}

function shellCommands(lines) {
    const commands = [];
    let pieces = [];
    for (const [i, line] of lines.entries()) {
        pieces.push({ text: line.replace(CONTINUED_RE, ""), line: i + 1 });
        if (CONTINUED_RE.test(line)) continue;
        commands.push(...splitCommands(pieces));
        pieces = [];
    }
    return commands;
}

/** Makefile lines cut down to their recipes and variables. A prerequisite is not run. */
const recipeLine = (line) => (/^[^\s=][^=]*:(?!=)/.test(line) ? "" : line.replace(/^\t[@-](?!-)/, ""));

/** YAML lines without plain data. Text that YAML folds into one line is continued like a shell command. */
function yamlCommandLines(lines) {
    let column = null;
    return lines.map((line, i) => {
        if (column === null || indentOf(line) <= column) column = YAML_TEXT_RE.exec(line)?.[1].length ?? null;
        if (YAML_DATA_RE.test(line)) return "";
        return column !== null && indentOf(lines[i + 1] ?? "") > column ? `${line} \\` : line;
    });
}

/**
 * Commands spread over the `entrypoint`, `command`, and `args` lists of one service, container, or image.
 * Blanks the lines it uses, because a single line of a list is not a whole command.
 */
function takeListCommands(lines) {
    const commands = [];
    let column = 0,
        lists = {},
        open = null,
        ends = "";
    const close = () => {
        // An image that only has an entrypoint gets its arguments from whoever runs it.
        const openEnded = lists.entrypoint && Object.keys(lists).length === 1;
        const pieces = LIST_KEYS.flatMap((key) => lists[key] ?? []);
        commands.push(...splitCommands(openEnded ? [...pieces, { text: UNKNOWN, line: pieces.at(-1).line }] : pieces));
        column = 0;
        lists = {};
        open = null;
    };
    for (const [i, line] of lines.entries()) {
        const indent = indentOf(line);
        if (indent < 0) continue;
        if (indent < column) close();
        const key = LIST_KEY_RE.exec(line);
        if (key && (!Object.keys(lists).length || key[1].length === column)) {
            column = key[1].length;
            ends = "";
            open = lists[key[2].toLowerCase()] = [];
        } else if (!(indent > column || (indent === column && line[indent] === "-"))) open = null;
        if (!open) continue;
        const text = key && !open.length ? key[3] : line.replace(/^\s*-\s+/, "");
        open.push({ text: CONTINUED_RE.test(text) ? text.replace(CONTINUED_RE, "") : text + ends, line: i + 1 });
        // Each line of a literal block is a command.
        if (/\|[-+]?\s*$/.test(line)) ends = ";";
        lines[i] = "";
    }
    close();
    return commands;
}

function* codeStatements(lines) {
    let words = [];
    for (const [i, line] of lines.entries()) {
        words.push(...wordsOf(line, i + 1));
        if (/[;{})\]]\s*$/.test(line)) {
            yield words;
            words = [];
        }
    }
    yield words;
}

function commandsIn(path, lines) {
    if (isCode(path)) return codeStatements(lines);
    if (isDoc(path)) return shellCommands(docCommandLines(lines));
    // Each string of a package manifest is a command of its own.
    if (basename(path) === "package.json") return shellCommands(lines.map((line) => line.replace(/"\s*[:,]/g, ";")));
    if (/(?:^|\/)Makefile$|\.mk$/i.test(path)) return shellCommands(lines.map(recipeLine));
    const rest = [...lines],
        listed = takeListCommands(rest);
    return [...listed, ...shellCommands(/\.ya?ml$/i.test(path) ? yamlCommandLines(rest) : rest)];
}

function readManifest(rootDir, file, name) {
    for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
        try {
            return { dir, text: readFileSync(join(rootDir, dir, name), "utf8") };
        } catch {
            /* try the parent */
        }
        if (dir === "." || dir === "/") return null;
    }
}

const endsWithPath = (path, tail) => path === tail || path.endsWith(`/${tail}`);

/** Whether a word in an artifact is a path to `file`. */
function fileMatcher(rootDir, file, artifactPath, lines) {
    let folders = null;
    return (word) => {
        const path = word.replace(/^(?:\.\.?\/)+/, "");
        if (basename(path) !== basename(file) || !(endsWithPath(file, path) || endsWithPath(path, file))) return false;
        if (posix.join(posix.dirname(artifactPath), path) === file) return true;
        // A folder the artifact works in may hold another file of this name.
        folders ??= [...new Set(lines.flatMap((line) => line.match(/[\w./-]+/g) ?? []))];
        return !folders.some((folder) => posix.join(folder, path) !== file && existsSync(join(rootDir, folder, path)));
    };
}

/** Command names that run `file`, as word lists: its package bins, npm scripts, and Python entry points. */
function commandNames(rootDir, file) {
    const names = [];
    const npm = readManifest(rootDir, file, "package.json");
    if (npm) {
        let pkg = {};
        try {
            pkg = JSON.parse(npm.text) ?? {};
        } catch {
            /* unreadable manifest names nothing */
        }
        const bins = typeof pkg.bin === "string" ? { [basename(String(pkg.name ?? ""))]: pkg.bin } : (pkg.bin ?? {});
        for (const [name, target] of Object.entries(bins))
            if (name && posix.join(npm.dir, String(target)) === file) names.push([name]);
        for (const [name, command] of Object.entries(pkg.scripts ?? {})) {
            if (!wordsOf(String(command)).some(({ word }) => posix.join(npm.dir, word) === file)) continue;
            for (const manager of SCRIPT_MANAGERS) names.push([manager, "run", name], [manager, name]);
        }
    }
    if (/\.py$/.test(file)) {
        const modulePath = file
            .replace(/(?:\/__(?:main|init)__)?\.py$/, "")
            .replace(/^src\//, "")
            .replace(/\//g, ".");
        names.push(["-m", modulePath]);
        const entry = new RegExp(`^\\s*["']?([\\w.-]+)["']?\\s*=\\s*["']${escapeRegExp(modulePath)}:`, "gm");
        for (const m of (readManifest(rootDir, file, "pyproject.toml")?.text ?? "").matchAll(entry)) names.push([m[1]]);
    }
    return names;
}

/** Whether the words before a program start it, rather than pass it to another program. */
function startsProgram(before, inCode) {
    const runner = before.findLastIndex((word) => RUNNER_RE.test(basename(word)));
    if (inCode)
        return runner >= 0 || SPAWN_RE.test(before.at(-1)) || /(?:execPath|sys\.executable)$/.test(before.join(" "));
    if (runner < 0) return before.every((word) => LEAD_RE.test(word));
    const options = before.slice(runner + 1);
    return options.every(
        (word, i) =>
            /^(?:-.*|\$.*|run|exec|dlx|watch|start)$/.test(word) ||
            (/^-/.test(options[i - 1]) && options[i - 1] !== "-m"),
    );
}

/**
 * The arguments of each command in an artifact that starts `file`, or `via`, the file that runs it. `at` is the line of
 * the command.
 */
export function programRuns({ rootDir, file, via, artifactPath }, lines) {
    const owners = [file, via].filter(Boolean);
    const names = owners.flatMap((path) => commandNames(rootDir, path));
    const matchers = owners.map((path) => fileMatcher(rootDir, path, artifactPath, lines));
    const nameLength = (words, at) =>
        matchers.some((matches) => matches(words[at]))
            ? 1
            : (names.find((name) => name.every((part, i) => words[at + i] === part))?.length ?? 0);
    const runs = [];
    for (const command of commandsIn(artifactPath, lines)) {
        const words = command.map(({ word }) => word);
        const at = words.findIndex((_, i) => {
            const length = nameLength(words, i);
            return length > 1 || (length && startsProgram(words.slice(0, i), isCode(artifactPath)));
        });
        if (at < 0) continue;
        const args = Object.assign(command.slice(at + nameLength(words, at)), { at: command[at].line });
        if (!SCRIPT_MANAGERS.includes(words[at])) {
            runs.push(args);
            continue;
        }
        // The script behind the name may pass more. npm keeps the options before `--` for itself.
        const passed =
            words[at] === "npm" ? args.slice(args.findIndex(({ word }) => word === "--") + 1 || args.length) : args;
        runs.push(Object.assign([{ word: UNKNOWN, line: args.at }, ...passed], { at: args.at }));
    }
    return runs;
}

export const passesFlag = (args, flag) => args.find(({ word }) => word === flag || word.startsWith(`${flag}=`)) ?? null;

/** Whether a command certainly runs without `flag`. A `$` word may hold it, unless that is the value of an option. */
export function lacksFlag(args, flag) {
    const mayPass = ({ word }, i) =>
        /^(?:-h|--help|--version)$/.test(word) ||
        (word.startsWith("$") && (!args[i - 1]?.word.startsWith("-") || /ARGS|FLAGS|OPTS/i.test(word)));
    return !passesFlag(args, flag) && !args.some(mayPass);
}
