import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { makeTrackedTempDir } from './git-fixture.js';

const FIXTURES = join(import.meta.dirname, '../fixtures');

/** Write `{ path: content }` below `root`, creating directories as needed. */
export function writeFiles(root, files) {
    for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), content);
    }
}

/**
 * Read `test/fixtures/<name>.txt` as `{ path: content }`. A line `-- path --` starts each file.
 * A fixture repository is one text file, so `node --test` does not run its sources as tests.
 */
export function readFixture(name) {
    const text = readFileSync(join(FIXTURES, `${name}.txt`), 'utf8').replaceAll('\r\n', '\n');
    const parts = text.split(/^-- (\S+) --\n/m);
    const files = {};
    for (let i = 1; i < parts.length; i += 2) files[parts[i]] = parts[i + 1];
    return files;
}

/** Write a fixture to a temp dir that is removed when `t` finishes. */
export function checkoutFixture(t, name) {
    const root = makeTrackedTempDir(t);
    writeFiles(root, readFixture(name));
    return root;
}
