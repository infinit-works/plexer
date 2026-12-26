/** Checks `test/fixtures/uses`: every line links to the definitions that its comment names, and to nothing else. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildGraph } from "../../src/graph/build.js";
import { closeSqliteStores, readGraphFromSqlite } from "../../src/storage/sqlite-store.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/uses/", import.meta.url));
const USES = new Set(["calls", "references", "extends", "implements"]);
const EXPECTED = /\s*(?:\/\/|#|--|%|;|\/\*|<!--)\s*->\s*(.*?)\s*(?:\*\/|-->)?$/;
const roots = [];

after(() => {
    closeSqliteStores();
    for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** Files after `-- path --` lines, and what each of their lines uses. */
function readProject(text) {
    const files = new Map(), expected = new Map();
    for (const part of text.split(/^-- (?=\S+ --$)/m).slice(1)) {
        const [head, ...lines] = part.split("\n"), path = head.slice(0, -" --".length);
        files.set(path, lines.map((line, i) => {
            const [comment, targets] = EXPECTED.exec(line) ?? [];
            if (targets) expected.set(`${path}:${i + 1}`, targets.split(/,\s*/));
            return comment ? line.slice(0, -comment.length) : line;
        }).join("\n"));
    }
    return { files, expected };
}

async function usesByLine(files) {
    const root = mkdtempSync(join(tmpdir(), "plexer-uses-"));
    roots.push(root);
    for (const [path, content] of files) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), content);
    }
    assert.deepEqual((await buildGraph(root)).errors, []);
    const { nodes, edges } = readGraphFromSqlite(join(root, "plexer")).graph;
    const nameOf = (id) => (id.includes("#") ? id.slice(id.indexOf("#") + 1) : undefined);
    const names = Map.groupBy(nodes, ({ id }) => nameOf(id)), uses = new Map();
    for (const { source, target, relation, sites } of edges) {
        if (!USES.has(relation)) continue;
        const [path] = source.split("#"), name = nameOf(target);
        for (const line of sites) {
            const at = `${path}:${line}`;
            if (!uses.has(at)) uses.set(at, new Set());
            uses.get(at).add(name && names.get(name).length === 1 ? name : target);
        }
    }
    return uses;
}

for (const file of readdirSync(FIXTURES).filter((name) => name.endsWith(".txt"))) {
    test(`${basename(file, ".txt")}: every line links to what it uses`, async () => {
        const { files, expected } = readProject(readFileSync(join(FIXTURES, file), "utf8"));
        const uses = await usesByLine(files), wrong = [];
        for (const at of new Set([...expected.keys(), ...uses.keys()])) {
            const found = [...uses.get(at) ?? []], listed = expected.get(at) ?? [];
            for (const target of listed) {
                if (target.startsWith("?") ? found.includes(target.slice(1).trim()) : !found.includes(target)) wrong.push(`${at} ${target.startsWith("?") ? "finds" : "misses"} ${target}`);
            }
            for (const target of found) if (!listed.some((one) => one.replace(/^\?\s*/, "") === target)) wrong.push(`${at} should not link to ${target}`);
        }
        assert.deepEqual(wrong.sort(), []);
    });
}
