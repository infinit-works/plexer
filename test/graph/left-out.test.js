import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_NON_CODE_ARTIFACTS } from "../../src/graph/artifact-shared.js";
import { buildGraph } from "../../src/graph/build.js";
import { formatPostEditImpactAdvisory } from "../../src/hooks/format.js";
import { writeFiles } from "../helpers/fixture.js";
import { makeTrackedTempDir } from "../helpers/git-fixture.js";

describe("what is left out is said, and nothing is announced without content", () => {
    it("build says how many documents it did not read", async (t) => {
        const root = makeTrackedTempDir(t);
        const notes = Array.from({ length: MAX_NON_CODE_ARTIFACTS + 3 }, (_, i) => [`notes/${i}.md`, "x\n"]);
        writeFiles(root, { "a.js": "export const a = 1;\n", ...Object.fromEntries(notes) });
        const { errors } = await buildGraph(root);
        assert.match(errors.join("\n"), /3 document or settings files left out/);
    });

    it("the note after an edit has no heading without lines", () => {
        const impact = { symbols: ["getPath"], callers: [{ symbol: "dispatch", file: "src/hono-base.ts", line: 12 }] };
        assert.equal(formatPostEditImpactAdvisory("src/utils/url.ts", impact, [], { maxBytes: 80 }), null);
    });
});
