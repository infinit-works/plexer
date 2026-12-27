import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

const FIXTURES = join(import.meta.dirname, "../fixtures/uses");
const EXPECTED = /\s*(?:\/\/|#|--|%|;|\/\*|<!--)\s*->\s*(.*?)\s*(?:\*\/|-->)?$/;

/** Files after `-- path --` lines, and what each of their lines uses. */
function readProject(text) {
    const files = new Map(),
        expected = new Map();
    for (const part of text.split(/^-- (?=\S+ --$)/m).slice(1)) {
        const [head, ...lines] = part.split("\n"),
            path = head.slice(0, -" --".length);
        files.set(
            path,
            lines
                .map((line, i) => {
                    const [comment, targets] = EXPECTED.exec(line) ?? [];
                    if (targets) expected.set(`${path}:${i + 1}`, targets.split(/,\s*/));
                    return comment ? line.slice(0, -comment.length) : line;
                })
                .join("\n"),
        );
    }
    return { files, expected };
}

/** The example projects of `test/fixtures/uses`. */
export const readProjects = () =>
    readdirSync(FIXTURES)
        .filter((file) => file.endsWith(".txt"))
        .map((file) => ({ name: basename(file, ".txt"), ...readProject(readFileSync(join(FIXTURES, file), "utf8")) }));

/** Returns random numbers below a limit, in the same order for the same seed. */
export function randomNumbers(seed) {
    let state = seed;
    return (below) => (state = (state * 48271) % 2147483647) % below;
}

/** The text with some words removed, repeated or cut off, as in the middle of an edit. */
export function damaged(text, random) {
    for (let step = 1 + random(4); step--; ) {
        const words = [...text.matchAll(/\w+|[^\w\s]/g)];
        if (!words.length) return text;
        const [a, b] = [words[random(words.length)], words[random(words.length)]].sort((x, y) => x.index - y.index),
            end = a.index + a[0].length;
        text = [
            text.slice(0, a.index) + text.slice(end),
            text.slice(0, a.index) + text.slice(Math.min(b.index, a.index + 200)),
            text.slice(0, end),
            `${text.slice(0, a.index)}${b[0]} ${text.slice(a.index)}`,
        ][random(4)];
    }
    return text;
}
