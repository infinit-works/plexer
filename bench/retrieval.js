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
import { questionsFile } from "./truth/retrieval.js";

export const SIZES = [2048, 4096, 8192];
export const loadQuestions = (name) => JSON.parse(readFileSync(questionsFile(name), "utf8")).questions;

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PATH = /(?<![\w./-])(?:[\w@.+-]+\/)*[\w@.+-]+\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|luau|lua|md|json|toml|ya?ml)(?![\w/])/g;
/** The line or lines given directly after a path. Any other number on the line may be a count or belong to another file. */
const RANGE = /^[`*)]*(?::L?(\d+)(?:[-–:]L?(\d+))?|\s+\(?(?:L|lines? )(\d+)(?:[-–]L?(\d+))?|\s+(\d+)[-–](\d+))(?!\w)/;

/** The byte offset at which each target is first shown, or Infinity. Only `files`, when given, are taken for paths. */
export function shownAt(output, targets, files) {
    const found = targets.map(() => Infinity);
    const names = targets.map(({ name }) => new RegExp(`(?<![\\w$])${escape(name)}(?![\\w$])`));
    let current = null, offset = 0;
    for (const line of output.split("\n")) {
        offset += Buffer.byteLength(line) + 1;
        const paths = [...line.matchAll(PATH)].map((match) => ({ file: match[0].replace(/^\.\//, ""), after: line.slice(match.index + match[0].length) })).filter(({ file }) => !files || files.has(file));
        const printed = Number(/^\s*(\d+)(?:[\s:|│]|$)/.exec(line)?.[1] ?? 0);
        const rest = paths.length ? line.replace(PATH, " ") : line;
        targets.forEach((target, i) => {
            const own = paths.filter(({ file }) => file === target.file);
            if (found[i] < Infinity || !(paths.length ? own.length : current === target.file)) return;
            const covered = own.some(({ after }) => {
                const range = RANGE.exec(after)?.slice(1).filter(Boolean).map(Number);
                if (!range) return false;
                const [from, to] = range;
                return to ? from <= target.start + 2 && to >= target.end - 2 && to - from <= 2 * (target.end - target.start) + 10 : from >= target.start && from <= target.end;
            });
            const ownLine = printed === target.start, elsewhere = printed && !paths.length && (printed < target.start || printed > target.end);
            if (covered || (target.twins ? ownLine : names[i].test(rest) && !elsewhere)) found[i] = offset;
        });
        if (paths.length) current = paths.at(-1).file;
    }
    return found;
}

const LINE_NUMBER = /^\s*\d+(?:\s*[:|│→]\s?|\t|\s+)/;
/** Lines that say something. A lone bracket is not evidence of anything. */
const telling = (lines) => lines.map((line) => line.trim()).filter((line) => (line.match(/\w/g)?.length ?? 0) >= 3);

/** Mean share of each wanted function's lines printed within the first `size` bytes. `target.source` holds its lines. */
export function sourcePrinted(output, targets, files, size = SIZES.at(-1)) {
    const printed = new Map();
    let current = null, offset = 0;
    for (const line of output.split("\n")) {
        offset += Buffer.byteLength(line) + 1;
        if (offset > size) break;
        const code = line.replace(LINE_NUMBER, "").trim(), numbered = LINE_NUMBER.test(line);
        const path = numbered ? null : [...line.matchAll(PATH)].map(([match]) => match.replace(/^\.\//, "")).findLast((file) => !files || files.has(file));
        if (path) current = path;
        else if (current) printed.set(current, (printed.get(current) ?? new Set()).add(code));
    }
    return targets.reduce((sum, { file, source }) => {
        const lines = telling(source);
        return sum + (lines.length ? lines.filter((line) => printed.get(file)?.has(line)).length / lines.length : 0);
    }, 0) / targets.length;
}

/** Share of wanted functions shown per size, and in the whole answer. */
export function scoreAnswer(output, targets, files) {
    const at = shownAt(output, targets, files);
    return { bytes: Buffer.byteLength(output), shown: SIZES.map((size) => at.filter((offset) => offset <= size).length / targets.length), whole: at.filter((offset) => offset < Infinity).length / targets.length };
}

/** Requests about things none of these libraries contain. The right answer is nothing, or close to it. */
const OFF_TOPIC = [
    "rotate the Kubernetes ingress certificates before they expire", "why does the shopping cart total ignore the discount voucher", "train the speech recognition model on the new dataset",
    "the invoice PDF cuts off the customer's postal address", "add a dark theme to the settings screen of the iOS app", "tune the Postgres vacuum settings for the orders table",
];

/** Bytes a tool prints, and code files it names, for each unrelated request. */
export function answerOffTopic(project, toolName) {
    const { lang } = CORPUS[project], tool = TOOLS[toolName], root = checkout(project, `${toolName}-offtopic`);
    tool.index(root);
    const files = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n").filter((file) => SOURCE[lang].test(file)), paths = new Set(files);
    return OFF_TOPIC.map((question) => {
        const output = tool.searches[tool.defaultSearch](root, question, { lang, files });
        return { bytes: Buffer.byteLength(output), named: new Set([...output.matchAll(PATH)].map(([path]) => path).filter((path) => paths.has(path))).size };
    });
}

/** Asks one tool a share of a project's questions. Every question gets a fresh index of its own commit. */
export async function answerQuestions(project, toolName, { part = 0, parts = 1, limit = Infinity, shippedOnly = false } = {}) {
    const { lang } = CORPUS[project], tool = TOOLS[toolName], rows = [];
    for (const [i, { commit, question, named, targets }] of loadQuestions(project).slice(0, limit ?? Infinity).entries()) {
        if (i % parts !== part) continue;
        const root = checkout(project, `${toolName}-retrieval-${part}`, `${commit}^`);
        tool.index(root);
        const tracked = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n"), files = tracked.filter((file) => SOURCE[lang].test(file)), paths = new Set(tracked);
        const wanted = targets.map((target) => ({ ...target, source: readFileSync(join(root, target.file), "utf8").split("\n").slice(target.start - 1, target.end) }));
        for (const [search, ask] of Object.entries(tool.searches)) {
            if (shippedOnly && search !== tool.defaultSearch) continue;
            const output = ask(root, question, { lang, files });
            rows.push({ question: i, named, search, shipped: search === tool.defaultSearch, ...scoreAnswer(output, wanted, paths), printed: sourcePrinted(output, wanted, paths) });
        }
    }
    return rows;
}
