import '../helpers/surface-helpers.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { before, describe, test } from 'node:test';
import { queryPromptContext } from '../../src/claude/hooks.js';
import { relevantRetrieval } from '../../src/hooks/format.js';
import { ask, buildGraph } from '../../src/index.js';
import { readFixture, writeFiles } from '../helpers/fixture.js';
import { makeTempDir } from '../helpers/surface-helpers.js';

const { unanswered, ...answered } = JSON.parse(readFileSync(join(import.meta.dirname, '../fixtures/questions.json'), 'utf8'));
const root = makeTempDir(null, 'plexer-questions-');

before(async () => {
    writeFiles(root, readFixture('questions'));
    await buildGraph(root, { graphOnly: true });
});

for (const [topic, questions] of Object.entries(answered)) {
    describe(`the file that answers is among the first three hits: ${topic}`, () => {
        for (const [question, path] of Object.entries(questions)) {
            test(question, () => {
                const files = ask(root, question, { limit: 3 }).hits.map((hit) => hit.pointer.split(':')[0]);
                assert.ok(files.includes(path), files.join(', '));
            });
        }
    });
}

describe('a question about something the repository does not have gets no context', () => {
    const todo = { 'which Istio Envoy sidecar filter terminates mutual TLS ingress': 'matches the mutual TLS dialer' };
    for (const question of unanswered) {
        test(question, { todo: todo[question] }, () => {
            for (const geminiProfile of [false, true]) {
                const found = queryPromptContext(root, question, { geminiProfile });
                assert.ok(!found || !relevantRetrieval(found, {}, 4, { geminiProfile }), `shown with geminiProfile: ${geminiProfile}`);
            }
        });
    }
});
