/**
 * Finds the commands in a workflow, script, manifest, doc, or code file that start a given program.
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import { stripShellComment } from '../../graph/artifact-shared.js';
import { escapeRegExp } from '../../util/spans.js';
import { langForFile, stripCommentsPreserveLines } from './exports.js';

const DOC_RE = /\.(?:mdx?|rst|txt|adoc)$/i;
const RUNNER_RE = /^@?(?:node|bun|deno|tsx|ts-node|python[\d.]*|ruby|php|perl|sh|bash|zsh|luau|lune|lute|go|npx|bunx|pnpm|yarn|uv|uvx|pipx|poetry)(?:\.exe)?$/;
/** Words that may stand before a program without being one: labels, prompts, variables, and plain wrappers. */
const LEAD_RE = /^(?:[-@]|\$.*|\S*:|[A-Za-z_]\w*=.*|RUN|CMD|ENTRYPOINT|sudo|exec|time|env)$/;
const SPAWN_RE = /(?:spawn|exec|run|call|popen|system)\w*$/i;
const LIST_KEYS = ['entrypoint', 'command', 'cmd', 'args'];
const LIST_KEY_RE = new RegExp(`^(\\s*(?:-\\s+)?)["']?(${LIST_KEYS.join('|')})["']?(?::|\\s)\\s*(.*)$`, 'i');

export const isDoc = (path) => DOC_RE.test(path);
export const isCode = (path) => ['js', 'python', 'go', 'rust', 'luau'].includes(langForFile(path));

/** The lines of a file with its comments blanked, because a comment does not run anything. */
export function linesWithoutComments(path, text) {
    if (isDoc(path)) return text.split(/\r?\n/);
    if (isCode(path)) return stripCommentsPreserveLines(text, langForFile(path)).split(/\r?\n/);
    return text.split(/\r?\n/).map(stripShellComment);
}

const wordsOf = (text, line) => (text.match(/\$\(\w+\)|[^\s"'`()[\]{},]+/g) ?? []).map((word) => ({ word, line }));

/** Doc lines cut down to what they show as code. Prose about a command does not run it. */
function docCommandLines(lines) {
    let fenced = false;
    return lines.map((line) => {
        if (/^\s*(?:```|~~~)/.test(line)) { fenced = !fenced; return ''; }
        const spans = [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
        return fenced || (!spans.length && /^(?: {4}|\t)/.test(line)) ? stripShellComment(line) : spans.join(';');
    });
}

function* shellCommands(lines) {
    let words = [];
    for (const [i, line] of lines.entries()) {
        for (const [n, part] of line.replace(/\\\s*$/, '').split(/&&|\|\||[;|]/).entries()) {
            if (n) { yield words; words = []; }
            words.push(...wordsOf(part, i + 1));
        }
        if (/\\\s*$/.test(line)) continue;
        yield words;
        words = [];
    }
}

/** Commands spread over the `entrypoint`, `command`, and `args` lists of one service, container, or image. */
function* listCommands(lines) {
    let column = 0, lists = {}, open = null;
    const command = () => LIST_KEYS.flatMap((key) => lists[key] ?? []);
    for (const [i, line] of lines.entries()) {
        const indent = line.search(/\S/);
        if (indent < 0) continue;
        if (indent < column) { yield command(); column = 0; lists = {}; open = null; }
        const key = LIST_KEY_RE.exec(line);
        if (key && (!Object.keys(lists).length || key[1].length === column)) {
            column = key[1].length;
            open = lists[key[2].toLowerCase()] = wordsOf(key[3], i + 1);
        } else if (indent > column || (indent === column && line[indent] === '-')) open?.push(...wordsOf(line.replace(/^\s*-\s+/, ''), i + 1));
        else open = null;
    }
    yield command();
}

function* codeStatements(lines) {
    let words = [];
    for (const [i, line] of lines.entries()) {
        words.push(...wordsOf(line, i + 1));
        if (/[;{})\]]\s*$/.test(line)) { yield words; words = []; }
    }
    yield words;
}

function commandsIn(path, lines) {
    if (isCode(path)) return codeStatements(lines);
    if (isDoc(path)) return shellCommands(docCommandLines(lines));
    // Each string of a package manifest is a command of its own.
    if (basename(path) === 'package.json') return shellCommands(lines.map((line) => line.replace(/"\s*[:,]/g, ';')));
    return [...shellCommands(lines), ...listCommands(lines)];
}

function readManifest(rootDir, file, name) {
    for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
        try { return { dir, text: readFileSync(join(rootDir, dir, name), 'utf8') }; } catch { /* try the parent */ }
        if (dir === '.' || dir === '/') return null;
    }
}

const endsWithPath = (path, tail) => path === tail || path.endsWith(`/${tail}`);

/** Whether a word in an artifact is a path to `file`. */
function fileMatcher(rootDir, file, artifactPath, lines) {
    let folders = null;
    return (word) => {
        const path = word.replace(/^(?:\.\.?\/)+/, '');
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
    const npm = readManifest(rootDir, file, 'package.json');
    if (npm) {
        let pkg = {};
        try { pkg = JSON.parse(npm.text) ?? {}; } catch { /* unreadable manifest names nothing */ }
        const bins = typeof pkg.bin === 'string' ? { [basename(String(pkg.name ?? ''))]: pkg.bin } : pkg.bin ?? {};
        for (const [name, target] of Object.entries(bins)) if (name && posix.join(npm.dir, String(target)) === file) names.push([name]);
        for (const [name, command] of Object.entries(pkg.scripts ?? {})) {
            if (!wordsOf(String(command)).some(({ word }) => posix.join(npm.dir, word) === file)) continue;
            for (const manager of ['npm', 'pnpm', 'yarn', 'bun']) names.push([manager, 'run', name], [manager, name]);
        }
    }
    if (/\.py$/.test(file)) {
        const modulePath = file.replace(/(?:\/__(?:main|init)__)?\.py$/, '').replace(/^src\//, '').replace(/\//g, '.');
        names.push([modulePath]);
        const entry = new RegExp(`^\\s*["']?([\\w.-]+)["']?\\s*=\\s*["']${escapeRegExp(modulePath)}:`, 'gm');
        for (const m of (readManifest(rootDir, file, 'pyproject.toml')?.text ?? '').matchAll(entry)) names.push([m[1]]);
    }
    return names;
}

/** Whether the words before a program start it, rather than pass it to another program. */
function startsProgram(before, inCode) {
    const runner = before.findLastIndex((word) => RUNNER_RE.test(basename(word)));
    if (inCode) return runner >= 0 || SPAWN_RE.test(before.at(-1)) || /(?:execPath|sys\.executable)$/.test(before.join(' '));
    if (runner < 0) return before.every((word) => LEAD_RE.test(word));
    const options = before.slice(runner + 1);
    return options.every((word, i) => /^(?:-.*|run|exec|dlx|watch)$/.test(word) || (/^-/.test(options[i - 1]) && options[i - 1] !== '-m'));
}

/** The arguments of each command in an artifact that starts `file`, or `via`, the file that runs it. */
export function programRuns({ rootDir, file, via, artifactPath }, lines) {
    const owners = [file, via].filter(Boolean);
    const names = owners.flatMap((path) => commandNames(rootDir, path));
    const matchers = owners.map((path) => fileMatcher(rootDir, path, artifactPath, lines));
    const nameLength = (words, at) => (matchers.some((matches) => matches(words[at])) ? 1
        : names.find((name) => name.every((part, i) => words[at + i] === part))?.length ?? 0);
    const runs = [];
    for (const command of commandsIn(artifactPath, lines)) {
        const words = command.map(({ word }) => word);
        const at = words.findIndex((_, i) => {
            const length = nameLength(words, i);
            return length > 1 || (length && startsProgram(words.slice(0, i), isCode(artifactPath)));
        });
        if (at >= 0) runs.push(command.slice(at + nameLength(words, at)));
    }
    return runs;
}

export const passesFlag = (args, flag) => args.find(({ word }) => word === flag || word.startsWith(`${flag}=`)) ?? null;
