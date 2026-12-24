import '../helpers/surface-helpers.js';
/**
 * Regression tests for adversarial review fixes across LSP security, daemon cache/batch,
 * AST change-signature nesting, health cache keys, and bounded read-delta snapshots.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { recordReadSnapshot } from "../../src/ask/read-delta.js";
import { decodeBatchPayload } from "../../src/cli/batch.js";
import { isMutatingBatchCli } from "../../src/daemon/plexerd.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { createWorkspaceWatcher } from "../../src/daemon/workspace-cache.js";
import { runStructuralRefactor } from "../../src/edit/refactor.js";
import { buildGraph } from "../../src/graph/build.js";
import { getHealthCheckCacheKey } from "../../src/health/index.js";
import { contextDirFor } from "../../src/util/paths.js";

function makeTempDir(prefix) {
    return mkdtempSync(join(tmpdir(), `plexer-review-fix-${prefix}-`));
}

test("workspace-cache: unwatched subdirectory never returns clean for statSync bypass", async () => {
    const root = makeTempDir("watch");
    try {
        mkdirSync(join(root, "src"), { recursive: true });
        const watchedFile = join(root, "src", "a.js");
        writeFileSync(watchedFile, "export const a = 1;\n", "utf8");
        await buildGraph(root, { force: true });
        const graph = loadGraphCached(contextDirFor(root));

        mkdirSync(join(root, "unwatched"), { recursive: true });
        const unwatchedFile = join(root, "unwatched", "b.txt");
        writeFileSync(unwatchedFile, "hello\n", "utf8");

        const watcher = createWorkspaceWatcher({
            watchFn: () => ({ close() {}, on() {}, unref() {} }),
        });
        try {
            watcher.syncRepoWatch(root, graph);
            const epoch = watcher.getWatchEpoch(root);
            assert.equal(watcher.markRepoVerifiedClean(root, epoch, graph), true, "repo should mark verified clean");

            assert.equal(watcher.isFileInCleanWatchedRepo(watchedFile), true, "watched subdir file should be clean");
            assert.equal(watcher.isFileInCleanWatchedRepo(unwatchedFile), false, "unwatched subdir file must NOT bypass statSync");
        } finally {
            watcher.closeAllWatchers();
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("plexerd: isMutatingBatchCli detects mutating DAG batches and health --apply", () => {
    const rt = { decodeBatchPayload };
    const dagMut = JSON.stringify({ steps: [{ id: "s1", cmd: "patch src/a.js --old a --new b" }] });
    const dagDry = JSON.stringify({ steps: [{ id: "s1", cmd: "patch src/a.js --old a --new b --dry-run" }] });
    const dagRead = JSON.stringify({ steps: [{ id: "s1", cmd: "read src/a.js:L1-L5" }] });
    const dagRefactorApply = JSON.stringify({ steps: [{ id: "s1", cmd: "refactor prune-dead src/a.js --apply" }] });
    const dagRefactorDry = JSON.stringify({ steps: [{ id: "s1", cmd: "refactor prune-dead src/a.js" }] });

    assert.equal(isMutatingBatchCli(rt, "batch", ["batch", dagMut]), true, "DAG patch must be mutating");
    assert.equal(isMutatingBatchCli(rt, "batch", ["batch", dagDry]), false, "DAG patch --dry-run is read-only");
    assert.equal(isMutatingBatchCli(rt, "batch", ["batch", dagRead]), false, "DAG read is read-only");
    assert.equal(isMutatingBatchCli(rt, "batch", ["batch", dagRefactorApply]), true, "DAG refactor --apply must be mutating");
    assert.equal(isMutatingBatchCli(rt, "batch", ["batch", dagRefactorDry]), false, "DAG refactor dry-run is read-only");
    assert.equal(isMutatingBatchCli(rt, "batch", ["batch", "health fix --apply"]), true, "batch health --apply must be mutating");
    assert.equal(isMutatingBatchCli(rt, "batch", ["batch", "health check"]), true, "batch health check writes history/cache unless stateless");
    assert.equal(isMutatingBatchCli(rt, "batch", ["batch", "health check --stateless"]), false, "batch health check --stateless is read-only");
    assert.equal(isMutatingBatchCli(rt, "batch", ["batch", "health next"]), false, "batch health next is read-only");
});

test("refactor change-signature: rewrites nested and recursive calls with param rename without dropping edits", async () => {
    const root = makeTempDir("refactor");
    try {
        mkdirSync(join(root, "src"), { recursive: true });
        const mathFile = join(root, "src", "math.js");
        writeFileSync(mathFile, [
            "export function add(a, b) {",
            "    if (a <= 0) return b;",
            "    return add(a - 1, b + 1);",
            "}",
            "export const nested = add(add(1, 2), 3);",
            "",
        ].join("\n"), "utf8");
        await buildGraph(root, { force: true });

        const res = await runStructuralRefactor(root, "change-signature", ["src/math.js:add"], {
            reorder: "b,x",
            renameParam: ["a:x"],
            apply: true,
        });
        assert.equal(res.ok, true, `Expected ok, got: ${JSON.stringify(res)}`);
        const after = readFileSync(mathFile, "utf8");
        assert.ok(after.includes("export function add(b, x)"), `Expected reordered/renamed header:\n${after}`);
        assert.ok(after.includes("if (x <= 0) return b;"), `Expected renamed param in body:\n${after}`);
        assert.ok(after.includes("return add(b + 1, x - 1);"), `Expected recursive call both renamed and reordered:\n${after}`);
        assert.ok(after.includes("export const nested = add(3, add(2, 1));"), `Expected nested calls rewritten bottom-up:\n${after}`);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("health: getHealthCheckCacheKey canonicalizes omitted vs explicit default contextDir", () => {
    const root = makeTempDir("hc-key");
    try {
        const kOmitted = getHealthCheckCacheKey(root, { noGit: true, editGen: 3 });
        const kExplicit = getHealthCheckCacheKey(root, { noGit: true, editGen: 3, contextDir: contextDirFor(root) });
        assert.equal(kOmitted, kExplicit, "omitted contextDir must match explicit default contextDir");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("read-delta: recordReadSnapshot enforces byte cap and skips oversized files", () => {
    const snaps = {};
    const hugeLines = Array.from({ length: 2000 }, (_, i) => `const line_${i} = "${"x".repeat(80)}";`);
    assert.equal(recordReadSnapshot(snaps, "src/huge.js", { lines: hugeLines, turn: 1 }), false, "files >128KB should not be snapshotted");

    const medLines = Array.from({ length: 600 }, (_, i) => `const line_${i} = "${"a".repeat(80)}";`); // ~60KB each
    for (let i = 0; i < 20; i++) {
        assert.equal(recordReadSnapshot(snaps, `src/f${i}.js`, { lines: medLines, turn: i + 1 }), true);
    }
    const totalBytes = Object.values(snaps).reduce((acc, e) => acc + (e.bytes || 0), 0);
    assert.ok(totalBytes <= 512 * 1024, `snapshot store must stay <= 512KB, got ${totalBytes}`);
    assert.ok(Object.keys(snaps).length < 20, "oldest snapshots should evict once total byte cap is reached");
});
