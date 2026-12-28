/**
 * Retrieval suite: does a tool's first answer to a request contain the code that has to change?
 *
 * Questions are real commit messages; answers are the existing functions those commits changed (bench/truth/retrieval.js).
 * Every tool sees a checkout that holds nothing newer than the commit's parent. Scores count the wanted functions shown
 * within the first 2, 4 and 8 KB of output, because that is what an agent pays for.
 *
 * A function counts as shown when the text gives its file's path followed by a line range that covers it, or contains its
 * name on a line with that path or below it, up to the next path. In printed code with line numbers the name counts only
 * inside the function itself, because a call or a comment does not show it. When several functions of the file share the name, only the line
 * range or the function's own first source line counts.
 *
 * A place still has to be read before it can be changed, so a second score counts how much of the wanted source itself is
 * printed: the share of a function's lines that appear below its file's path. A bare list of places scores zero.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkout, CORPUS } from "./corpus.js";
import { TOOLS } from "./tools/index.js";
import { SOURCE } from "./truth/files.js";
import { plainFile, questionsFile } from "./truth/retrieval.js";

export const SIZES = [2048, 4096, 8192];
export const loadQuestions = (name) => JSON.parse(readFileSync(questionsFile(name), "utf8")).questions;

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PATH =
    /(?<![\w./-])(?:[\w@.+-]+\/)*[\w@.+-]+\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|luau|lua|md|json|toml|ya?ml)(?![\w/])/g;
/** The line or lines given directly after a path. Any other number on the line may be a count or belong to another file. */
const RANGE = /^[`*)]*(?::L?(\d+)(?:[-–:]L?(\d+))?|\s+\(?(?:L|lines? )(\d+)(?:[-–]L?(\d+))?|\s+(\d+)[-–](\d+))(?!\w)/;

/** The byte offset at which each target is first shown, or Infinity. Only `files`, when given, are taken for paths. */
export function shownAt(output, targets, files) {
    const found = targets.map(() => Infinity);
    const names = targets.map(({ name }) => new RegExp(`(?<![\\w$])${escape(name)}(?![\\w$])`));
    let current = null,
        offset = 0;
    for (const line of output.split("\n")) {
        offset += Buffer.byteLength(line) + 1;
        const paths = [...line.matchAll(PATH)]
            .map((match) => ({ file: match[0].replace(/^\.\//, ""), after: line.slice(match.index + match[0].length) }))
            .filter(({ file }) => !files || files.has(file));
        const printed = Number(/^\s*(\d+)(?:[\s:|│]|$)/.exec(line)?.[1] ?? 0);
        const rest = paths.length ? line.replace(PATH, " ") : line;
        targets.forEach((target, i) => {
            const own = paths.filter(({ file }) => file === target.file);
            if (found[i] < Infinity || !(paths.length ? own.length : current === target.file)) return;
            const covered = own.some(({ after }) => {
                const range = RANGE.exec(after)?.slice(1).filter(Boolean).map(Number);
                if (!range) return false;
                const [from, to] = range;
                return to
                    ? from <= target.start + 2 &&
                          to >= target.end - 2 &&
                          to - from <= 2 * (target.end - target.start) + 10
                    : from >= target.start && from <= target.end;
            });
            const ownLine = printed === target.start,
                elsewhere = printed && !paths.length && (printed < target.start || printed > target.end);
            if (covered || (target.twins ? ownLine : names[i].test(rest) && !elsewhere)) found[i] = offset;
        });
        if (paths.length) current = paths.at(-1).file;
    }
    return found;
}

const LINE_NUMBER = /^\s*\d+(?:\s*[:|│→]\s?|\t|\s+)/;
/** Lines that say something. A lone bracket is not evidence of anything. */
const telling = (lines) => lines.map((line) => line.trim()).filter((line) => (line.match(/\w/g)?.length ?? 0) >= 3);

/** Per-target share of telling source lines printed within the first `size` bytes. `target.source` holds its lines. */
function sourceShares(output, targets, files, size = SIZES.at(-1)) {
    const printed = new Map();
    let current = null,
        offset = 0;
    for (const line of output.split("\n")) {
        offset += Buffer.byteLength(line) + 1;
        if (offset > size) break;
        const code = line.replace(LINE_NUMBER, "").trim(),
            numbered = LINE_NUMBER.test(line);
        const path = numbered
            ? null
            : [...line.matchAll(PATH)]
                  .map(([match]) => match.replace(/^\.\//, ""))
                  .findLast((file) => !files || files.has(file));
        if (path) current = path;
        else if (current) printed.set(current, (printed.get(current) ?? new Set()).add(code));
    }
    return targets.map(({ file, source }) => {
        const lines = telling(source ?? []);
        return lines.length ? lines.filter((line) => printed.get(file)?.has(line)).length / lines.length : 0;
    });
}

/** Mean share of each wanted function's lines printed within the first `size` bytes. `target.source` holds its lines. */
export function sourcePrinted(output, targets, files, size = SIZES.at(-1)) {
    if (!targets.length) return 0;
    return sourceShares(output, targets, files, size).reduce((sum, share) => sum + share, 0) / targets.length;
}

/** Share of wanted functions with at least `threshold` (default 50%) of telling source lines printed within `size` bytes. */
export function codeReady(output, targets, files, size = SIZES.at(-1), threshold = 0.5) {
    if (!targets.length) return 0;
    return sourceShares(output, targets, files, size).filter((share) => share >= threshold).length / targets.length;
}

/** Share of wanted functions shown per size, code-ready share per size, and whole-answer recall. */
export function scoreAnswer(output, targets, files) {
    const at = shownAt(output, targets, files);
    return {
        bytes: Buffer.byteLength(output),
        shown: SIZES.map((size) => at.filter((offset) => offset <= size).length / targets.length),
        codeReady: SIZES.map((size) => codeReady(output, targets, files, size)),
        whole: at.filter((offset) => offset < Infinity).length / targets.length,
    };
}

/** `only` is the name of one search, "default" for the one a tool recommends, or empty for all. */
const isAsked = (tool, search, only) => !only || search === (only === "default" ? tool.defaultSearch : only);

/**
 * Everyday questions: how people type them, about functions, types, constants and top-level code. A model that
 * read the code and saw no tool's answer wrote them, with every place that answers each. One such place is enough, so a question scores 0 or 1.
 * A place counts as printed when the line that declares it can be read.
 *
 * Unrelated requests: software work that has nothing to do with the project. The right answer is nothing, or close to it.
 */
export function answerPlain(project, toolName, { search: only } = {}) {
    const { lang } = CORPUS[project],
        tool = TOOLS[toolName],
        root = checkout(project, `${toolName}-plain`);
    const { questions, unrelated } = JSON.parse(readFileSync(plainFile(project), "utf8"));
    tool.index(root);
    const tracked = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n"),
        files = tracked.filter((file) => SOURCE[lang].test(file)),
        paths = new Set(tracked),
        code = new Set(files);
    const lineOf = (file, line) => readFileSync(join(root, file), "utf8").split("\n")[line - 1];
    return Object.entries(tool.searches)
        .filter(([search]) => isAsked(tool, search, only))
        .flatMap(([search, ask]) => [
            ...questions.map(({ question, kind, accept }, i) => {
                const output = ask(root, question, { lang, files }),
                    places = accept.map(({ file, name, line }) => ({
                        file,
                        name,
                        start: line,
                        end: line,
                        source: [lineOf(file, line)],
                    }));
                const first = Math.min(...shownAt(output, places, paths));
                return {
                    question: i,
                    kind,
                    search,
                    bytes: Buffer.byteLength(output),
                    shown: SIZES.map((size) => Number(first <= size)),
                    codeReady: SIZES.map((size) =>
                        Math.max(...places.map((place) => codeReady(output, [place], paths, size))),
                    ),
                    printed: Math.max(...places.map((place) => sourcePrinted(output, [place], paths))),
                };
            }),
            ...unrelated.map((question, i) => {
                const output = ask(root, question, { lang, files });
                return {
                    unrelated: i,
                    search,
                    bytes: Buffer.byteLength(output),
                    named: new Set([...output.matchAll(PATH)].map(([path]) => path).filter((path) => code.has(path)))
                        .size,
                };
            }),
        ]);
}

/** Asks one tool a share of a project's questions. Every question gets a fresh index of its own commit. */
export async function answerQuestions(project, toolName, { part = 0, parts = 1, limit = Infinity, search: only } = {}) {
    const { lang } = CORPUS[project],
        tool = TOOLS[toolName],
        rows = [];
    for (const [i, { commit, question, named, targets }] of loadQuestions(project)
        .slice(0, limit ?? Infinity)
        .entries()) {
        if (i % parts !== part) continue;
        const root = checkout(project, `${toolName}-retrieval-${part}`, `${commit}^`);
        tool.index(root);
        const tracked = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n"),
            files = tracked.filter((file) => SOURCE[lang].test(file)),
            paths = new Set(tracked);
        const wanted = targets.map((target) => ({
            ...target,
            source: readFileSync(join(root, target.file), "utf8")
                .split("\n")
                .slice(target.start - 1, target.end),
        }));
        for (const [search, ask] of Object.entries(tool.searches)) {
            if (!isAsked(tool, search, only)) continue;
            const output = ask(root, question, { lang, files });
            rows.push({
                question: i,
                named,
                search,
                shipped: search === tool.defaultSearch,
                ...scoreAnswer(output, wanted, paths),
                printed: sourcePrinted(output, wanted, paths),
            });
        }
    }
    return rows;
}
