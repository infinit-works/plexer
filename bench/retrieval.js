/**
 * Retrieval suite: does a tool's first answer to a request contain the code that has to change?
 *
 * Questions are real commit messages; answers are the existing functions those commits changed (bench/truth/retrieval.js).
 * Every tool sees a checkout that holds nothing newer than the commit's parent. Scores count the wanted functions shown
 * within the first 2, 4 and 8 KB of output, because that is what an agent pays for.
 *
 * A function counts as shown when the text, on or below a line with its file's path and above the next file's path,
 * contains its name or a line range that covers it. When several functions of the file share the name, only the line
 * range or the function's own first source line counts.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { checkout, CORPUS } from "./corpus.js";
import { TOOLS } from "./tools/index.js";
import { SOURCE } from "./truth/files.js";
import { questionsFile } from "./truth/retrieval.js";

export const SIZES = [2048, 4096, 8192];
export const loadQuestions = (name) => JSON.parse(readFileSync(questionsFile(name), "utf8")).questions;

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PATH = /(?<![\w./-])(?:[\w@.+-]+\/)*[\w@.+-]+\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|luau|lua|md|json|toml|ya?ml)(?![\w/])/g;
const RANGE = /(?::|\bL|lines? |\s)L?(\d+)(?:(?:-L?|–|:)(\d+))?\b/g;

/** The byte offset at which each target is first shown, or Infinity. */
export function shownAt(output, targets) {
    const lines = output.split("\n");
    const found = targets.map(() => Infinity);
    let current = [], offset = 0;
    const names = targets.map(({ name }) => new RegExp(`(?<![\\w$])${escape(name)}(?![\\w$])`));
    for (const line of lines) {
        offset += Buffer.byteLength(line) + 1;
        const paths = line.match(PATH);
        if (paths) current = paths.map((path) => path.replace(/^\.\//, ""));
        targets.forEach((target, i) => {
            if (found[i] < Infinity || !current.includes(target.file)) return;
            // Path digits must not read as line numbers.
            const rest = paths ? line.replace(PATH, " ") : line;
            const covered = () => paths && [...rest.matchAll(RANGE)].some(([, from, to]) => (to ? Number(from) <= target.start + 2 && Number(to) >= target.end - 2 && Number(to) - Number(from) <= 2 * (target.end - target.start) + 10 : Number(from) >= target.start && Number(from) <= target.end));
            const ownLine = () => new RegExp(`^\\s*${target.start}[\\s:|]`).test(line);
            if (target.twins ? ownLine() || covered() : names[i].test(rest) || covered()) found[i] = offset;
        });
    }
    return found;
}

/** Share of wanted functions shown per size, and whether any was. */
export function scoreAnswer(output, targets) {
    const at = shownAt(output, targets);
    return { bytes: Buffer.byteLength(output), shown: SIZES.map((size) => at.filter((offset) => offset <= size).length / targets.length), any: SIZES.map((size) => Number(at.some((offset) => offset <= size))) };
}

/** Asks one tool a share of a project's questions. Every question gets a fresh index of its own commit. */
export async function answerQuestions(project, toolName, { part = 0, parts = 1, limit = Infinity } = {}) {
    const { lang } = CORPUS[project], tool = TOOLS[toolName], rows = [];
    for (const [i, { commit, question, named, targets }] of loadQuestions(project).slice(0, limit ?? Infinity).entries()) {
        if (i % parts !== part) continue;
        const root = checkout(project, `${toolName}-retrieval-${part}`, `${commit}^`);
        tool.index(root);
        const files = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n").filter((file) => SOURCE[lang].test(file));
        for (const [search, ask] of Object.entries(tool.searches)) {
            rows.push({ question: i, named, search, shipped: search === tool.defaultSearch, ...scoreAnswer(ask(root, question, { lang, files }), targets) });
        }
    }
    return rows;
}
