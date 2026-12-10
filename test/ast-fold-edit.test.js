import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildGraph } from '../src/graph/build.js';
import { buildFoldedFileView } from '../src/ask/fold.js';
import { applyPlexerPatch } from '../src/edit/patch.js';
import { applyPlexerRename } from '../src/edit/rename.js';
import { warmAstGuardGrammars } from '../src/graph/ast-guard.js';
import { recordEditBlastForAgy } from '../src/hooks/engine/post-tool.js';

describe('AST-Folded View, AST-Guarded Patch/Rename, and PostToolUse Syntax Guard', () => {
    it('AST-folds large files with verbatim focused symbols and 1-line folded sibling signatures', async () => {
        const repo = mkdtempSync(join(tmpdir(), 'plexer-fold-'));
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const lines = ['import { ok } from "node:assert";', ''];
            for (let i = 1; i <= 15; i++) {
                lines.push(`export function helperFn${i}(x) {`);
                for (let k = 0; k < 12; k++) lines.push(`  const v${k} = x + ${k};`);
                lines.push('  return v0;\n}\n');
            }
            lines.push('export function targetCompute(a, b) {\n  return a * 10 + b;\n}\n');
            writeFileSync(join(repo, 'src', 'big.js'), lines.join('\n'), 'utf8');
            await buildGraph(repo, { force: true });

            const folded = buildFoldedFileView(repo, 'src/big.js', { focus: ['targetCompute'] });
            assert.equal(folded.error, undefined);
            assert.ok(folded.foldedCount >= 14, `Expected >=14 folded siblings, got ${folded.foldedCount}`);
            assert.ok(folded.savingsPct >= 60, `Expected >=60% savings, got ${folded.savingsPct}%`);
            assert.match(folded.text, /return a \* 10 \+ b;/, 'Focused function body must be verbatim');
            assert.match(folded.text, /helperFn1\(x\).*\[folded/, 'Sibling function must be folded to 1 line');
            assert.doesNotMatch(folded.text, /const v11 = x \+ 11;/, 'Sibling function body must not be expanded');
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('patches symbols & ranges cleanly while rejecting syntax-breaking edits via Tree-sitter AST guard', async () => {
        const repo = mkdtempSync(join(tmpdir(), 'plexer-patch-'));
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const file = join(repo, 'src', 'calc.js');
            writeFileSync(
                file,
                'export function addTax(amount) {\n    return amount * 1.1;\n}\n\nexport function formatTotal(v) {\n    return `$${v}`;\n}\n',
                'utf8',
            );
            await buildGraph(repo, { force: true });

            // Broken syntax MUST be rejected before writing
            const bad = await applyPlexerPatch(repo, 'src/calc.js:addTax', {
                body: 'export function addTax(amount) {\n    return (((amount * 1.2;\n}',
            });
            assert.equal(bad.ok, false);
            assert.match(bad.error, /AST syntax guard rejected/);
            assert.match(readFileSync(file, 'utf8'), /amount \* 1\.1/, 'Original file must remain untouched on guard reject');

            // Valid symbol patch succeeds without duplicating Target
            const good = await applyPlexerPatch(repo, 'src/calc.js:addTax', {
                body: 'export function addTax(amount) {\n    return amount * 1.15;\n}',
            });
            assert.equal(good.ok, true);
            assert.match(readFileSync(file, 'utf8'), /amount \* 1\.15/);
            assert.match(readFileSync(file, 'utf8'), /formatTotal/);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('performs graph-guided AST multi-file symbol rename skipping strings & comments', async () => {
        const repo = mkdtempSync(join(tmpdir(), 'plexer-rename-'));
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            writeFileSync(
                join(repo, 'src', 'core.js'),
                '// computeFee stays untouched in comments\nexport function computeFee(x) {\n  const label = "computeFee";\n  return x * 2;\n}\n',
                'utf8',
            );
            writeFileSync(
                join(repo, 'src', 'caller.js'),
                'import { computeFee } from "./core.js";\nexport function bill(v) {\n  return computeFee(v) + 1;\n}\n',
                'utf8',
            );
            await buildGraph(repo, { force: true });

            const dry = await applyPlexerRename(repo, 'computeFee', 'calculateClearingFee', { dryRun: true });
            assert.equal(dry.ok, true);
            assert.equal(dry.filesChanged, 2);
            assert.match(readFileSync(join(repo, 'src', 'core.js'), 'utf8'), /export function computeFee/);

            const live = await applyPlexerRename(repo, 'computeFee', 'calculateClearingFee');
            assert.equal(live.ok, true);
            assert.equal(live.filesChanged, 2);
            const coreAfter = readFileSync(join(repo, 'src', 'core.js'), 'utf8');
            const callerAfter = readFileSync(join(repo, 'src', 'caller.js'), 'utf8');
            assert.match(coreAfter, /export function calculateClearingFee/);
            assert.match(coreAfter, /\/\/ computeFee stays untouched in comments/, 'Comment must NOT be renamed');
            assert.match(coreAfter, /const label = "computeFee";/, 'String literal must NOT be renamed');
            assert.match(callerAfter, /import \{ calculateClearingFee \} from/);
            assert.match(callerAfter, /return calculateClearingFee\(v\) \+ 1;/);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('stages a PostToolUse syntax guard advisory immediately when an edit introduces a parse error', async () => {
        const repo = mkdtempSync(join(tmpdir(), 'plexer-postguard-'));
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const file = join(repo, 'src', 'broken.js');
            writeFileSync(file, 'export function ok() { return 1; }\n', 'utf8');
            await buildGraph(repo, { force: true });
            await warmAstGuardGrammars([file]);

            // Write broken JS syntax and trigger PostToolUse recordEditBlastForAgy
            writeFileSync(file, 'export function ok( { return (((1; }\n', 'utf8');
            const agyState = { seenSpans: {}, emittedBlastFiles: [] };
            recordEditBlastForAgy([repo], repo, file, agyState, {});
            assert.match(agyState.pendingAdvisory || '', /syntax guard: src\/broken\.js:L\d+ \d+ parse error\(s\)/);

            // Respects kill-switch
            const agyStateOff = { seenSpans: {}, emittedBlastFiles: [] };
            recordEditBlastForAgy([repo], repo, file, agyStateOff, { envFlags: { noSyntaxGuard: true } });
            assert.equal(agyStateOff.pendingAdvisory, undefined);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });
});
