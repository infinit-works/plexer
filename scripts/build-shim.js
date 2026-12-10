#!/usr/bin/env node
import { buildNativeShim } from '../src/util/shim.js';

const argv = process.argv.slice(2);
let force = false;
let quiet = false;
let outPath;
let cc;

for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--force' || a === '-f') force = true;
    else if (a === '--quiet' || a === '-q') quiet = true;
    else if (a === '--out' && i + 1 < argv.length) outPath = argv[++i];
    else if (a === '--cc' && i + 1 < argv.length) cc = argv[++i];
}

const res = buildNativeShim({ force, outPath, cc });

if (res.ok) {
    if (!quiet) {
        const status = res.built ? `built (${res.compiler})` : 'fresh';
        process.stdout.write(`plexer-shim: ${status} -> ${res.path}\n`);
    }
    process.exit(0);
}

if (res.skipped) {
    if (!quiet) process.stderr.write(`plexer-shim: skipped (${res.reason})\n`);
    process.exit(0);
}

process.stderr.write(`plexer-shim: build failed (${res.reason})\n`);
process.exit(1);
