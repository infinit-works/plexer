/** Checks `test/fixtures/breaks`: each edit breaks the lines in other files that it lists, and nothing else. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { findBrokenUses, readEdit } from "../../src/blast/broken-uses.js";
import { buildGraph } from "../../src/graph/build.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/breaks/", import.meta.url));
const roots = [];

after(() => {
    closeSqliteStores();
    for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** The files after `-- path --` lines, and the edits after `== path: title` lines. */
function readCases(text) {
    const [project, ...edits] = text.split(/^== /m),
        files = new Map();
    for (const part of project.split(/^-- (?=\S+ --$)/m).slice(1)) {
        const end = part.indexOf("\n");
        files.set(part.slice(0, end - " --".length), part.slice(end + 1));
    }
    return {
        files,
        edits: edits.map((part) => {
            const [head, ...lines] = part.trimEnd().split("\n"),
                [path, title] = head.split(/: (.*)/),
                expected = lines.pop().replace(/^breaks /, "");
            const taken = (sign) =>
                lines
                    .filter((line) => line.startsWith(sign))
                    .map((line) => `${line.slice(2)}\n`)
                    .join("");
            return {
                path,
                title,
                old: taken("-"),
                text: taken("+"),
                expected: expected === "nothing" ? [] : expected.split(/, (?=\S+:\d+ )/),
            };
        }),
    };
}

for (const file of readdirSync(FIXTURES).filter((name) => name.endsWith(".txt"))) {
    const { files, edits } = readCases(readFileSync(join(FIXTURES, file), "utf8"));
    let root;
    for (const { path, title, old, text, expected } of edits) {
        test(`${basename(file, ".txt")}: ${title}`, async () => {
            if (!root) {
                roots.push((root = mkdtempSync(join(tmpdir(), "plexer-breaks-"))));
                for (const [name, content] of files) {
                    mkdirSync(dirname(join(root, name)), { recursive: true });
                    writeFileSync(join(root, name), content);
                }
                await buildGraph(root);
                await warmGrammars(files.keys());
            }
            const before = files.get(path);
            assert.equal(before.split(old).length, 2, "the edit fits one place");
            const found = findBrokenUses(
                readEdit(
                    root,
                    path,
                    before,
                    before.replace(old, () => text),
                ),
            )
                .filter(({ file: user }) => user !== path)
                .map(({ file: user, line, symbol, reason }) => `${user}:${line} ${symbol} ${reason}`);
            assert.deepEqual([...new Set(found)].sort(), expected.sort());
        });
    }
}
