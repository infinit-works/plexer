import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import { promptHint } from "../../src/hooks/prompt/hint.js";
import { buildGraph } from "../../src/index.js";
import { readFixture, writeFiles } from "../helpers/fixture.js";
import { pointersFor } from "../helpers/rank.js";
import { makeTempDir } from "../helpers/surface-helpers.js";

const { unanswered, ...answered } = JSON.parse(
    readFileSync(join(import.meta.dirname, "../fixtures/questions.json"), "utf8"),
);
const root = makeTempDir(null, "plexer-questions-");

before(async () => {
    writeFiles(root, readFixture("questions"));
    await buildGraph(root, { graphOnly: true });
});

for (const [topic, questions] of Object.entries(answered)) {
    describe(`the file that answers is among the first three hits: ${topic}`, () => {
        for (const [question, path] of Object.entries(questions)) {
            test(question, () => {
                const files = pointersFor(root, question)
                    .slice(0, 3)
                    .map((pointer) => pointer.split(":")[0]);
                assert.ok(files.includes(path), files.join(", "));
            });
        }
    });
}

describe("a question about something the repository does not have gets no context", () => {
    const todo = {
        "which Postgres FTS5 trigram migration indexes full-text search vectors":
            "matches the search indexer and the schema migration",
    };
    for (const question of unanswered) {
        test(question, { todo: todo[question] }, () => assert.equal(promptHint({}, [root], question), null));
    }
});
