import '../helpers/surface-helpers.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ask, buildGraph, formatAsk } from '../../src/index.js';
import { writeFiles } from '../helpers/fixture.js';
import { makeTempDir } from '../helpers/surface-helpers.js';

test('a hit quotes real call lines, not comments or strings', async () => {
    const root = makeTempDir(null, 'plexer-hits-');
    writeFiles(root, {
        'src/crypto/digest.js': 'export function argon2VerifyDigest(stored, raw) {\n    return stored.endsWith(raw);\n}\n',
        'src/auth/middleware.js': [
            "import { argon2VerifyDigest } from '../crypto/digest.js';",
            "// Note: comment mentioning argon2VerifyDigest('fake', 'comment')",
            'export function attachSessionMiddleware(req) {',
            "    const label = 'argon2VerifyDigest(in, string)';",
            '    if (!req?.secret) return Boolean(label && false);',
            '    return argon2VerifyDigest(req.verifier, req.secret);',
            '}',
            '',
        ].join('\n'),
    });
    await buildGraph(root);
    const result = ask(root, 'where is argon2VerifyDigest used', { source: true });
    const quoted = result.hits[0].callSites.join('\n');
    assert.match(quoted, /return argon2VerifyDigest\(req\.verifier, req\.secret\)/);
    assert.doesNotMatch(quoted, /comment mentioning|const label =/);
    assert.match(formatAsk(result), /call sites \(/);
});

test('related symbols refresh after a same-size edit', async () => {
    const root = makeTempDir(null, 'plexer-hits-');
    const edit = (validator) => writeFiles(root, {
        'invoice.js': `export function parseInvoice(text) { return ${validator}(text); }\nfunction oldValidator(text) { return text; }\nfunction newValidator(text) { return text; }\n`,
    });
    const related = () => ask(root, 'parseInvoice').hits[0].related;
    edit('oldValidator');
    await buildGraph(root);
    assert.deepEqual(related(), ['→ oldValidator']);
    edit('newValidator');
    await buildGraph(root);
    assert.deepEqual(related(), ['→ newValidator']);
});

test('a path filter finds a weak match behind many better ones outside it', async () => {
    const root = makeTempDir(null, 'plexer-hits-');
    writeFiles(root, {
        'a.js': 'umbrellas magenta polar bears',
        'selected/one.js': 'export function target() { return tangerine; }\n',
        'selected-extra/many.js': Array.from({ length: 2401 }, (_, i) => `export function tangerine_${i}() {}\n`).join(''),
    });
    await buildGraph(root);
    const search = (prefix) => ask(root, 'tangerine', { limit: 5, in: prefix }).hits;
    assert.deepEqual(search('selected').map((hit) => hit.pointer), ['selected/one.js:L1-L1']);
    assert.match(search()[0].pointer, /^selected-extra\//);
    assert.equal(search(['a.js', 'selected/one.js'])[0]?.pointer, 'selected/one.js:L1-L1');
    assert.throws(() => search('select%'), /nothing indexed under "select%\/"/);
});
