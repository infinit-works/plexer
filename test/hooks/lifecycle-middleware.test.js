import '../helpers/surface-helpers.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { buildGraph } from '../../src/graph/build.js';
import { formatRepoDossier, getOrBuildRepoDossier } from '../../src/context/dossier.js';
import {
    formatWorkingSetAnchor,
    recordWorkingSetCheck,
    recordWorkingSetEdit,
} from '../../src/hooks/agy/working-set.js';
import { resetCompactSessionState } from '../../src/hooks/engine/prompt.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

describe('Long-Session Lifecycle Middleware: Dossier, Working-Set Anchor, Turn-2+ Starvation, Terse Mode, & Rule Cap', () => {
    it('builds a compact <=450B cached Repo Dossier from manifests and graph hubs', async () => {
        const repo = mkdtempSync(join(tmpdir(), 'plexer-dossier-'));
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            writeFileSync(
                join(repo, 'package.json'),
                JSON.stringify({ name: 'demo-svc', type: 'module', scripts: { test: 'node --test', lint: 'eslint .' } }),
                'utf8',
            );
            writeFileSync(join(repo, 'src', 'index.js'), 'export function startService() { return true; }\n', 'utf8');
            await buildGraph(repo, { force: true });

            const d = getOrBuildRepoDossier(repo);
            assert.match(d.commands.test, /npm test/);
            assert.equal(d.commands.lint, 'npm run lint');
            const formatted = formatRepoDossier(d);
            assert.ok(Buffer.byteLength(formatted, 'utf8') <= 450);
            assert.match(formatted, /\[plexer dossier\]/);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('preserves Working-Set Anchor across compaction reset without emitting proactive /compact notices', () => {
        const agyState = { seenSpans: { 'src/app.js': [[1, 50]] } };
        recordWorkingSetEdit(agyState, 'src/app.js', 'handleAuth');
        recordWorkingSetCheck(agyState, 'npm test', 0);

        // Compaction preserves working-set anchor for instant resume and marks it ready
        resetCompactSessionState(null, null, agyState);
        assert.equal(agyState.postCompactWorkingSetReady, true);
        const anchor = formatWorkingSetAnchor(agyState);
        assert.match(anchor || '', /src\/app\.js/);
        assert.match(anchor || '', /handleAuth/);
        assert.match(anchor || '', /npm test/);
        assert.ok(Buffer.byteLength(anchor || '', 'utf8') <= 550);
    });

    it('keeps rules/AGENTS.md strictly under the 1,200 byte static rule budget', () => {
        const bytes = Buffer.byteLength(readFileSync(join(REPO_ROOT, 'rules', 'AGENTS.md'), 'utf8'), 'utf8');
        assert.ok(bytes <= 1200, `rules/AGENTS.md exceeded 1,200 B budget: ${bytes} B`);
    });
});
