import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { applyMultiFilePatch } from "../../src/edit/patch.js";
import { runStructuralRefactor } from "../../src/edit/refactor.js";
import { findAstIdentifierRanges } from "../../src/graph/ast-guard.js";
import { buildGraph } from "../../src/graph/build.js";
import { writeFiles } from "../helpers/fixture.js";
import { CLI_PATH, makeTrackedTempDir } from "../helpers/git-fixture.js";

async function repoOf(t, files) {
    const repo = makeTrackedTempDir(t, "plexer-edit-details-");
    writeFiles(repo, files);
    await buildGraph(repo);
    return { repo, read: (path) => readFileSync(join(repo, path), "utf8") };
}

describe("edits put text in the right place", () => {
    it("inserts after the line that a multi-file patch names", async (t) => {
        const { repo, read } = await repoOf(t, { "a.js": "a();\nb();\nc();\n", "b.js": "x();" });
        const result = await applyMultiFilePatch(repo, [
            { target: "a.js:L1", mode: "insert-after", body: "one();\ntwo();" },
            { target: "a.js:L3", mode: "insert-after", body: "last();" },
            { target: "b.js:L1", mode: "insert-after", body: "y();" },
        ]);
        assert.equal(result.ok, true, result.error);
        assert.equal(read("a.js"), "a();\none();\ntwo();\nb();\nc();\nlast();\n");
        assert.equal(read("b.js"), "x();\ny();");
    });

    it("removes every folder it made when it undoes a split", async (t) => {
        const { repo } = await repoOf(t, {
            "package.json": '{ "type": "module", "scripts": { "test": "node --test" } }\n',
            "a.js": "export const a = () => 1;\nexport const b = () => 2;\n",
            "a.test.js":
                'import { a } from "./a.js";\nimport test from "node:test";\ntest("a", () => { a(); throw new Error("no"); });\n',
        });
        const result = await runStructuralRefactor(repo, "split-file", ["a.js", "new/deep/b.js"], {
            symbols: "a",
            apply: true,
            test: true,
            rollbackOnFail: true,
        });
        assert.equal(result.ok, false);
        assert.equal(existsSync(join(repo, "new")), false);
    });

    it("renames a Python parameter that is the key of a dictionary", async (t) => {
        const { repo, read } = await repoOf(t, {
            "a.py": "def f(key, v):\n    return {key: v, 'key': key}\n",
            "b.js": "export function g(key, v) {\n    return { key: v, other: key };\n}\n",
        });
        for (const target of ["a.py:f", "b.js:g"]) {
            const result = await runStructuralRefactor(repo, "change-signature", [target], {
                renameParam: "key:name",
                apply: true,
            });
            assert.equal(result.ok, true, result.error);
        }
        assert.equal(read("a.py"), "def f(name, v):\n    return {name: v, 'key': name}\n");
        assert.match(read("b.js"), /\{ key: v, other: name \}/);
    });

    it("keeps the indentation of an import whose names all move", async (t) => {
        const { repo, read } = await repoOf(t, {
            "a.js": "export const a = () => 1;\nexport const b = () => 2;\n",
            "c.js": '  import { a } from "./a.js";\n  a();\n',
        });
        const result = await runStructuralRefactor(repo, "split-file", ["a.js", "z.js"], { symbols: "a", apply: true });
        assert.equal(result.ok, true, result.error);
        assert.equal(read("c.js"), '  import { a } from "./z.js";\n  a();\n');
    });

    it("rewrites require in a caller of another file type, in a new process", async (t) => {
        const { repo, read } = await repoOf(t, {
            "a.ts": "export const a = () => 1;\nexport const b = () => 2;\n",
            "c.jsx": 'const { a } = require("./a");\na();\n',
        });
        const args = [CLI_PATH, "refactor", "split-file", "a.ts", "z.ts", "--symbols", "a", "--apply"];
        const run = spawnSync(process.execPath, args, {
            cwd: repo,
            encoding: "utf8",
            env: { ...process.env, PLEXER_NO_DAEMON: "1" },
        });
        assert.equal(run.status, 0, run.stdout + run.stderr);
        assert.match(read("c.jsx"), /require\("\.\/z"\)/);
    });

    it("does not take the parameter of an arrow function for the variable outside it", async () => {
        const text = "const x = 1;\nconst f = (x) => x + 1;\nconst g = ({ x }, y = x) => x;\nuse(x);\n";
        const ranges = await findAstIdentifierRanges("a.ts", text, "x");
        assert.deepEqual(
            ranges.map(({ line }) => line),
            [1, 4],
        );
    });
});
