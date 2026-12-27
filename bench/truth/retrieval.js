/**
 * Rebuilds the frozen questions of the retrieval suite: node bench/truth/retrieval.js [project...]
 *
 * The question is a real commit message, and the answer is the existing functions that commit changed. Every rule
 * below was fixed before any tool was scored.
 */
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkout, CORPUS } from "../corpus.js";
import { seededRng } from "../stats.js";
import { isTest, SOURCE } from "./files.js";
import { functionRanges } from "./ranges.js";

const PER_PROJECT = 40,
    MAX_FILES = 6,
    MAX_FUNCTIONS = 10;
/** Work with no code to find: releases, dependencies, formatting, docs, build setup, reverts and merges. */
const SKIP =
    /^(?:v?\d+\.\d+|release|bump|merge|revert|update dev|start version|deps\b|chore\b|ci\b|build\b|docs?\b|style\b|test|lint|fmt|format|msrv|changelog|readme|typo)|\b(?:typos?|clippy|rustfmt|prettier|eslint|pre-commit|gofmt|cargo fmt|dependenc(?:y|ies)|changelog|readme|docs?|docstrings?|document|documentation|comments?|wording|spelling|lint(?:s|er|ing)?|ruff|formatter|formatting|failing test)\b/i;

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28 });

/** The message as a person would type it: no commit prefix, issue numbers, links or trailers. */
export function asQuestion(message) {
    const [subject, ...body] = message.split(/\r?\n/);
    const clean = (text) =>
        text
            .replace(/\(?(?:\b(?:clos|fix|resolv)e[sd]? |\bper |\bsee )?(?:#\d+|\bGH-\d+\b|https?:\/\/\S+)\)?:?/gi, "")
            .replace(/[ \t]+/g, " ")
            .trim();
    const kept = body.filter(
        (line) =>
            !/^\s*(?:[A-Z][\w-]+(?: [a-z]+)?: \S.*|(?:clos|fix|resolv|ref)\w* #\d.*|PR .*|\* .*|[-—*]{3,}|```.*)$/i.test(
                line,
            ),
    );
    // A squashed pull request lists its commits; the first paragraph is what describes the request.
    const paragraph = kept
        .join("\n")
        .trim()
        .split(/\n\s*\n/)[0]
        .replace(/\n/g, " ");
    return [clean(subject.replace(/^[\w /.,-]{1,40}(?:\([^)]*\))?!?: /, "")), clean(paragraph)]
        .filter((text, i, all) => text && text !== all[i - 1])
        .join(". ");
}

/** Does the message name what has to change? Those questions are easy for any search and are scored apart. */
export function namesTheCode(question, targets) {
    const words = new Set(question.toLowerCase().match(/[a-z_$][\w$]*/g));
    return targets.some(
        ({ file, name }) =>
            words.has(name.toLowerCase()) || question.toLowerCase().includes(file.split("/").at(-1).toLowerCase()),
    );
}

/** Functions of the parent commit whose lines were changed, or which got new lines inserted. Innermost one wins. */
function changedFunctions(root, lang, sha, files) {
    const ranges = functionRanges(lang, root, files),
        found = new Map();
    // A name that several functions of the file share does not identify one of them; only its line does.
    const twins = (file, f) =>
        ranges[file].filter((other) => other.name === f.name && (other.end < f.start || other.start > f.end)).length >
        0;
    for (const file of files) {
        for (const [, start, count] of git(root, "diff", "-U0", "-w", `${sha}^`, sha, "--", file).matchAll(
            /^@@ -(\d+)(?:,(\d+))? /gm,
        )) {
            const from = Number(start),
                length = count === undefined ? 1 : Number(count);
            for (const line of length ? Array.from({ length }, (_, i) => from + i) : [from]) {
                const inside = (ranges[file] ?? [])
                    .filter((f) => f.start <= line && (length ? line <= f.end : line < f.end))
                    .sort((a, b) => a.end - a.start - (b.end - b.start))[0];
                if (inside)
                    found.set(`${file}:${inside.name}:${twins(file, inside) ? inside.start : ""}`, {
                        file,
                        ...inside,
                        ...(twins(file, inside) ? { twins: true } : {}),
                    });
            }
        }
    }
    return [...found.values()];
}

export function buildQuestions(name) {
    const { lang } = CORPUS[name],
        root = checkout(name, "truth-retrieval"),
        random = seededRng(20261225);
    const commits = git(root, "log", "--no-merges", "--name-status", "--format=\x01%H\x02%B\x02", "HEAD")
        .split("\x01")
        .slice(1)
        .map((block) => {
            const [sha, message, status] = block.split("\x02");
            const changes = status
                .trim()
                .split("\n")
                .filter(Boolean)
                .map((line) => line.split("\t"));
            return {
                sha,
                message,
                files: changes
                    .filter(([kind, file]) => kind === "M" && SOURCE[lang].test(file) && !isTest(file))
                    .map(([, file]) => file),
            };
        });
    const picked = commits.filter(
        ({ message, files }) =>
            files.length &&
            files.length <= MAX_FILES &&
            !SKIP.test(message.split("\n")[0]) &&
            asQuestion(message).split(" ").length >= 3,
    );
    const order = picked
        .map((commit) => [random(), commit])
        .sort((a, b) => a[0] - b[0])
        .map(([, commit]) => commit);
    const questions = [];
    for (const { sha, message, files } of order) {
        if (questions.length === PER_PROJECT) break;
        try {
            git(root, "checkout", "-q", "-f", `${sha}^`);
        } catch {
            continue;
        } // the oldest fetched commit has no parent
        const targets = changedFunctions(
            root,
            lang,
            sha,
            files.filter((file) => existsSync(join(root, file))),
        );
        if (!targets.length || targets.length > MAX_FUNCTIONS) continue;
        const question = asQuestion(message);
        questions.push({ commit: sha, question, named: namesTheCode(question, targets), targets });
    }
    return { eligible: picked.length, questions };
}

export const questionsFile = (name) => fileURLToPath(new URL(`data/retrieval-${name}.json`, import.meta.url));
/** Written by hand, unlike the commit questions. */
export const plainFile = (name) => fileURLToPath(new URL(`data/plain-${name}.json`, import.meta.url));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    for (const name of process.argv.slice(2)) {
        const result = buildQuestions(name);
        writeFileSync(questionsFile(name), `${JSON.stringify(result, null, 1)}\n`);
        console.log(
            `${name}: ${result.questions.length} questions (${result.questions.filter((q) => !q.named).length} do not name the code) from ${result.eligible} eligible commits`,
        );
    }
}
