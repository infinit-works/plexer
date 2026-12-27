/** Checks `test/fixtures/uses`: every line links to the definitions that its comment names, and to nothing else. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildGraph } from "../../src/graph/build.js";
import { extractAnyFile } from "../../src/graph/extract-any.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { resolveEdges } from "../helpers/links.js";
import { closeSqliteStores, readGraphFromSqlite } from "../../src/storage/sqlite-store.js";
import { damaged, randomNumbers, readProjects } from "../helpers/uses.js";

const USES = new Set(["calls", "references", "extends", "implements"]);
const roots = [];

after(() => {
    closeSqliteStores();
    for (const root of roots) rmSync(root, { recursive: true, force: true });
});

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
    const names = Map.groupBy(nodes, ({ id }) => nameOf(id)),
        uses = new Map();
    for (const { source, target, relation, sites } of edges) {
        if (!USES.has(relation)) continue;
        const [path] = source.split("#"),
            name = nameOf(target);
        for (const line of sites) {
            const at = `${path}:${line}`;
            if (!uses.has(at)) uses.set(at, new Set());
            uses.get(at).add(name && names.get(name).length === 1 ? name : target);
        }
    }
    return uses;
}

for (const { name, files, expected } of readProjects()) {
    test(`${name}: every line links to what it uses`, async () => {
        const uses = await usesByLine(files),
            wrong = [];
        for (const at of new Set([...expected.keys(), ...uses.keys()])) {
            const found = [...(uses.get(at) ?? [])],
                listed = expected.get(at) ?? [];
            for (const target of listed) {
                if (target.startsWith("?") ? found.includes(target.slice(1).trim()) : !found.includes(target))
                    wrong.push(`${at} ${target.startsWith("?") ? "finds" : "misses"} ${target}`);
            }
            for (const target of found)
                if (!listed.some((one) => one.replace(/^\?\s*/, "") === target))
                    wrong.push(`${at} should not link to ${target}`);
        }
        assert.deepEqual(wrong.sort(), []);
    });
}

test("a file in the middle of an edit is still read, in every language", async () => {
    const files = readProjects().flatMap(({ files }) => [...files]);
    await warmGrammars(files.map(([path]) => path));
    const random = randomNumbers(1);
    for (const [path, text] of files) {
        const lines = text.split("\n");
        for (let round = 0; round < 25; round++) {
            const start = random(lines.length),
                broken = damaged(lines.slice(start, start + 5 + random(60)).join("\n"), random);
            assert.doesNotThrow(() => extractAnyFile(path, broken), `${path}\n${broken}`);
        }
    }
});

test("a project with such a file is still linked, in every language", async () => {
    const projects = readProjects(),
        random = randomNumbers(2);
    await warmGrammars(projects.flatMap(({ files }) => [...files.keys()]));
    for (const { files } of projects) {
        const read = new Map(
            [...files].map(([path, text]) => [path, extractAnyFile(path, text)]).filter(([, file]) => file),
        );
        for (const path of read.keys()) {
            for (let round = 0; round < 5; round++) {
                const broken = damaged(files.get(path), random),
                    all = [...new Map([...read, [path, extractAnyFile(path, broken)]]).values()];
                assert.doesNotThrow(
                    () =>
                        resolveEdges(
                            all.flatMap(({ nodes }) => nodes),
                            all.flatMap(({ rawEdges }) => rawEdges),
                            { scopes: [], configFiles: [] },
                        ),
                    `${path}\n${broken}`,
                );
            }
        }
    }
});
