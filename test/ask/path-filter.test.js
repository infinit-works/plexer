import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildGraph, explore } from "../../src/index.js";
import { writeFiles } from "../helpers/fixture.js";
import { pointersFor } from "../helpers/rank.js";
import { makeTempDir } from "../helpers/surface-helpers.js";

test("a path filter finds a weak match behind many better ones outside it", async () => {
    const root = makeTempDir(null, "plexer-hits-");
    writeFiles(root, {
        "a.js": "umbrellas magenta polar bears",
        "selected/one.js": "export function target() { return tangerine; }\n",
        "selected-extra/many.js": Array.from({ length: 2401 }, (_, i) => `export function tangerine_${i}() {}\n`).join(
            "",
        ),
    });
    await buildGraph(root);
    const search = (prefix) => pointersFor(root, "tangerine", prefix);
    assert.deepEqual(search("selected"), ["selected/one.js:L1-L1"]);
    assert.match(search()[0], /^selected-extra\//);
    assert.equal(search(["a.js", "selected/one.js"])[0], "selected/one.js:L1-L1");
    assert.throws(() => explore(root, "tangerine", { in: "select%" }), /nothing indexed under "select%\/"/);
});
