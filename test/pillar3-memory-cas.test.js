import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
    CAS_PATH_SENTINEL, computeAstCasKey, normalizeCasPayload, pruneAstCas, readAstCasEntry,
    rebaseCasPayload, writeAstCasEntry,
} from "../src/graph/ast-cas.js";
import { buildGraph } from "../src/graph/build.js";
import { emptyExtractCache, extractSourceFiles } from "../src/graph/extract-cache.js";
import { createWorkingCapsuleStore } from "../src/daemon/working-capsule.js";
import { clearReadSnapshots, computeGuardedReadDelta, recordReadSnapshot } from "../src/ask/read-delta.js";
import { formatReadSpans, readSpans } from "../src/ask/read-spans.js";
import { invalidateGraphCaches, loadGraphCached } from "../src/context/graph-store.js";
import { contentHash } from "../src/util/id.js";

function withTempDir(fn) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-p3-"));
    try {
        return fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

async function withTempDirAsync(fn) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-p3-"));
    try {
        return await fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

async function withEnv(overrides, fn) {
    const prev = {};
    for (const [k, v] of Object.entries(overrides)) {
        prev[k] = process.env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = String(v);
    }
    try {
        return await fn();
    } finally {
        for (const [k, v] of Object.entries(prev)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
}

function makeFileStat(root, rel, content) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
    const st = statSync(abs);
    return { abs, rel, size: st.size, mtimeMs: st.mtimeMs };
}

function collectCasJsonFiles(casDir) {
    const out = [];
    for (const shard of readdirSync(casDir)) {
        const sp = join(casDir, shard);
        if (!statSync(sp).isDirectory()) continue;
        for (const f of readdirSync(sp)) {
            if (f.endsWith(".json")) out.push(join(sp, f));
        }
    }
    return out;
}

const SAMPLE_TS = `import { helper } from "./helper.js";

export class OrderService {
    private count = 0;

    createOrder(userId: string, amount: number): string {
        this.count += 1;
        return helper(userId, amount + this.count);
    }
}

export function formatReceipt(id: string): string {
    return \`receipt:\${id}\`;
}
`;

const SAMPLE_HELPER_TS = `export function helper(userId: string, total: number): string {
    return \`\${userId}:\${total}\`;
}
`;

const SAMPLE_PY = `def compute_score(items):
    total = 0
    for item in items:
        total += item * 2
    return total

class Scorer:
    def run(self, items):
        return compute_score(items)
`;

describe("Pillar 3.1 — Bounded Private Global AST CAS", () => {
    it("cross-worktree CAS hit skips Tree-sitter parsing and hydrates deep-equal output", async () => {
        await withTempDirAsync(async (tmp) => {
            const casDir = join(tmp, "cas");
            const wtA = join(tmp, "worktree-a");
            const wtB = join(tmp, "worktree-b");
            const wtFresh = join(tmp, "worktree-fresh");

            const filesA = [
                makeFileStat(wtA, "src/order.ts", SAMPLE_TS),
                makeFileStat(wtA, "src/helper.ts", SAMPLE_HELPER_TS),
                makeFileStat(wtA, "py/scorer.py", SAMPLE_PY),
            ];
            const filesB = [
                makeFileStat(wtB, "src/order.ts", SAMPLE_TS),
                makeFileStat(wtB, "src/helper.ts", SAMPLE_HELPER_TS),
                makeFileStat(wtB, "py/scorer.py", SAMPLE_PY),
            ];
            const filesFresh = [
                makeFileStat(wtFresh, "src/order.ts", SAMPLE_TS),
                makeFileStat(wtFresh, "src/helper.ts", SAMPLE_HELPER_TS),
                makeFileStat(wtFresh, "py/scorer.py", SAMPLE_PY),
            ];

            let resA;
            let resB;
            let resFresh;

            await withEnv({ PLEXER_AST_CAS_DIR: casDir, PLEXER_NO_AST_CAS: undefined }, async () => {
                resA = await extractSourceFiles(filesA, emptyExtractCache());
                assert.equal(resA.parsed, 3);
                assert.equal(resA.casHits, 0);

                resB = await extractSourceFiles(filesB, emptyExtractCache());
                assert.equal(resB.casHits, 3, "worktree B should hit CAS for all 3 files");
                assert.equal(resB.parsed, 0, "worktree B should skip Tree-sitter parsing completely");
            });

            await withEnv({ PLEXER_AST_CAS_DIR: casDir, PLEXER_NO_AST_CAS: "1" }, async () => {
                resFresh = await extractSourceFiles(filesFresh, emptyExtractCache());
                assert.equal(resFresh.casHits, 0, "PLEXER_NO_AST_CAS=1 must disable CAS");
                assert.equal(resFresh.parsed, 3);
            });

            assert.deepEqual(resB.nodes, resFresh.nodes, "CAS-hydrated nodes must be deep-equal to fresh Tree-sitter extraction");
            assert.deepEqual(resB.rawEdges, resFresh.rawEdges, "CAS-hydrated rawEdges must be deep-equal to fresh Tree-sitter extraction");

            if (process.platform !== "win32") {
                assert.equal(statSync(casDir).mode & 0o777, 0o700, "CAS directory must have 0o700 permissions");
                const casFiles = collectCasJsonFiles(casDir);
                assert.equal(casFiles.length, 3);
                for (const fp of casFiles) {
                    assert.equal(statSync(fp).mode & 0o777, 0o600, `CAS file ${fp} must have 0o600 permissions`);
                }
            }
        });
    });

    it("rebases paths, file basenames, IDs, and edges across different relPaths to deep-equal fresh extraction", async () => {
        await withTempDirAsync(async (tmp) => {
            const casDir = join(tmp, "cas");
            const wtA = join(tmp, "wt-a");
            const wtMoved = join(tmp, "wt-moved");
            const wtFresh = join(tmp, "wt-fresh");

            const filesA = [makeFileStat(wtA, "src/v1/orders.ts", SAMPLE_TS)];
            const filesMoved = [makeFileStat(wtMoved, "packages/billing/checkout.ts", SAMPLE_TS)];
            const filesFresh = [makeFileStat(wtFresh, "packages/billing/checkout.ts", SAMPLE_TS)];

            let resMoved;
            let resFresh;
            await withEnv({ PLEXER_AST_CAS_DIR: casDir, PLEXER_NO_AST_CAS: undefined }, async () => {
                const resA = await extractSourceFiles(filesA, emptyExtractCache());
                assert.equal(resA.parsed, 1);

                resMoved = await extractSourceFiles(filesMoved, emptyExtractCache());
                assert.equal(resMoved.casHits, 1, "moved path with identical bytes should hit CAS");
                assert.equal(resMoved.parsed, 0);
            });

            await withEnv({ PLEXER_AST_CAS_DIR: casDir, PLEXER_NO_AST_CAS: "1" }, async () => {
                resFresh = await extractSourceFiles(filesFresh, emptyExtractCache());
            });

            assert.deepEqual(resMoved.nodes, resFresh.nodes, "rebased nodes across relPaths must be deep-equal to fresh parse");
            assert.deepEqual(resMoved.rawEdges, resFresh.rawEdges, "rebased rawEdges across relPaths must be deep-equal to fresh parse");
            assert.ok(resMoved.nodes.every((n) => n.path === "packages/billing/checkout.ts"));
            assert.equal(resMoved.nodes[0].name, "checkout.ts");

            // Also verify :: and file: prefix rebasing directly via payload helpers
            const rawNodes = [
                { id: "file:a/foo.ts", path: "a/foo.ts", kind: "file", name: "foo.ts" },
                { id: "a/foo.ts::fn", path: "a/foo.ts", kind: "function", name: "fn" },
            ];
            const rawEdges = [
                { source: "file:a/foo.ts", target: "a/foo.ts::fn", file: "a/foo.ts", relation: "contains" },
            ];
            const norm = normalizeCasPayload("a/foo.ts", rawNodes, rawEdges);
            assert.equal(norm.nodes[0].id, `file:${CAS_PATH_SENTINEL}`);
            assert.equal(norm.nodes[1].id, `${CAS_PATH_SENTINEL}::fn`);
            const rebased = rebaseCasPayload(norm, "b/bar.ts");
            assert.equal(rebased.nodes[0].id, "file:b/bar.ts");
            assert.equal(rebased.nodes[0].name, "bar.ts");
            assert.equal(rebased.nodes[1].id, "b/bar.ts::fn");
            assert.equal(rebased.rawEdges[0].source, "file:b/bar.ts");
            assert.equal(rebased.rawEdges[0].target, "b/bar.ts::fn");
        });
    });

    it("full buildGraph across worktrees yields deep-equal graph vs PLEXER_NO_AST_CAS=1", async () => {
        await withTempDirAsync(async (tmp) => {
            const casDir = join(tmp, "cas");
            const repoA = join(tmp, "repo-a");
            const repoB = join(tmp, "repo-b");
            const repoFresh = join(tmp, "repo-fresh");

            for (const r of [repoA, repoB, repoFresh]) {
                makeFileStat(r, "src/order.ts", SAMPLE_TS);
                makeFileStat(r, "src/helper.ts", SAMPLE_HELPER_TS);
            }

            let buildB;
            let buildFresh;
            await withEnv({ PLEXER_AST_CAS_DIR: casDir, PLEXER_NO_AST_CAS: undefined }, async () => {
                await buildGraph(repoA, { skipSeed: true, graphOnly: true });
                buildB = await buildGraph(repoB, { skipSeed: true, graphOnly: true });
                assert.equal(buildB.parsed, 0, "second worktree full build should hydrate from CAS with 0 parses");
            });

            await withEnv({ PLEXER_AST_CAS_DIR: casDir, PLEXER_NO_AST_CAS: "1" }, async () => {
                buildFresh = await buildGraph(repoFresh, { skipSeed: true, graphOnly: true });
            });

            invalidateGraphCaches();
            const graphB = loadGraphCached(buildB.contextDir);
            const graphFresh = loadGraphCached(buildFresh.contextDir);
            assert.ok(graphB && graphFresh);
            assert.deepEqual(graphB.nodes, graphFresh.nodes);
            assert.deepEqual(graphB.edges, graphFresh.edges);
        });
    });

    it("invalidates CAS hit when extractorStamp bumps and disables writes under PLEXER_NO_AST_CAS=1", async () => {
        await withTempDirAsync(async (tmp) => {
            const casDir = join(tmp, "cas");
            const noCasDir = join(tmp, "cas-disabled");
            const repo = join(tmp, "repo");
            const files = [makeFileStat(repo, "src/order.ts", SAMPLE_TS)];

            await withEnv({ PLEXER_AST_CAS_DIR: casDir, PLEXER_NO_AST_CAS: undefined }, async () => {
                const r1 = await extractSourceFiles(files, emptyExtractCache(), { casStamp: "stamp-v1" });
                assert.equal(r1.parsed, 1);
                assert.equal(r1.casHits, 0);

                const r2 = await extractSourceFiles(files, emptyExtractCache(), { casStamp: "stamp-v1" });
                assert.equal(r2.casHits, 1);
                assert.equal(r2.parsed, 0);

                const r3 = await extractSourceFiles(files, emptyExtractCache(), { casStamp: "stamp-v2" });
                assert.equal(r3.casHits, 0, "bumped extractorStamp must invalidate CAS hit");
                assert.equal(r3.parsed, 1);
            });

            await withEnv({ PLEXER_AST_CAS_DIR: noCasDir, PLEXER_NO_AST_CAS: "1" }, async () => {
                const r = await extractSourceFiles(files, emptyExtractCache());
                assert.equal(r.parsed, 1);
                assert.equal(r.casHits, 0);
                assert.throws(() => statSync(noCasDir), "PLEXER_NO_AST_CAS=1 must not create CAS directory");
            });
        });
    });

    it("enforces bounded LRU eviction cap by mtime and handles unwritable dirs gracefully", () => {
        withTempDir((tmp) => {
            const casDir = join(tmp, "cas-lru");
            const makePayload = (i) => ({
                stamp: "s1",
                relPath: `src/f${i}.ts`,
                hash: contentHash(`content-${i}`),
                langKey: "depth:typescript",
                nodes: [{ id: `src/f${i}.ts`, path: `src/f${i}.ts`, kind: "file", name: `f${i}.ts`, body_text: "x".repeat(200) }],
                rawEdges: [],
                casDir,
            });

            // Write 5 entries with strictly increasing mtimes, then prune to maxEntries=3
            const keys = [];
            for (let i = 0; i < 5; i++) {
                const p = makePayload(i);
                assert.equal(writeAstCasEntry({ ...p, pruneInterval: 100 }), true);
                const key = computeAstCasKey(p);
                keys.push({ key, p });
                const fp = join(casDir, key.slice(0, 2), `${key}.json`);
                const t = new Date(Date.now() - (10 - i) * 10_000);
                utimesSync(fp, t, t);
            }

            const stats = pruneAstCas(casDir, { maxEntries: 3 });
            assert.equal(stats.evicted, 2);
            assert.equal(stats.remainingEntries, 3);

            // Oldest 2 (i=0,1) evicted; newest 3 (i=2,3,4) retained
            assert.equal(readAstCasEntry(keys[0].p), null);
            assert.equal(readAstCasEntry(keys[1].p), null);
            assert.notEqual(readAstCasEntry(keys[2].p), null);
            assert.notEqual(readAstCasEntry(keys[3].p), null);
            assert.notEqual(readAstCasEntry(keys[4].p), null);

            // Also verify automatic pruning on write with tight maxBytes cap
            const ok = writeAstCasEntry({ ...makePayload(5), maxBytes: 500, maxEntries: 10 });
            assert.equal(ok, true);
            assert.ok(collectCasJsonFiles(casDir).length <= 2, "byte cap should evict older entries on write");

            // Graceful skip when CAS dir is a regular file (ENOTDIR) or read-only
            const badPath = join(tmp, "not-a-dir");
            writeFileSync(badPath, "blocker", "utf8");
            assert.equal(writeAstCasEntry({ ...makePayload(99), casDir: badPath }), false);
            assert.equal(readAstCasEntry({ ...makePayload(99), casDir: badPath }), null);

            if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
                const roDir = join(tmp, "readonly-cas");
                mkdirSync(roDir, { mode: 0o500 });
                try {
                    assert.equal(writeAstCasEntry({ ...makePayload(98), casDir: roDir }), false);
                } finally {
                    chmodSync(roDir, 0o700);
                }
            }
        });
    });
});

describe("Pillar 3.2 — RAM-Only Repo-Scoped Working Capsule", () => {
    it("isolates repos strictly by realpath, resolves symlinks, and enforces session/postCompact rules", () => {
        withTempDir((tmp) => {
            const repoA = join(tmp, "repo-a");
            const repoB = join(tmp, "repo-b");
            const linkA = join(tmp, "repo-a-link");
            mkdirSync(repoA, { recursive: true });
            mkdirSync(repoB, { recursive: true });
            symlinkSync(repoA, linkA);

            let clock = 1_000_000;
            const store = createWorkingCapsuleStore({ maxRepos: 4, ttlMs: 10_000, nowFn: () => clock });

            store.recordEdit(repoA, {
                sessionId: "sess-main",
                relFile: "src/auth.ts",
                symbols: ["verifyToken", "refreshSession"],
                contractBreaks: ["verifyToken arity 2->3"],
                driftLinks: ["docs/auth.md -> src/auth.ts"],
            });
            store.recordFailure(repoA, {
                sessionId: "sess-main",
                cmd: "node --test test/auth.test.js",
                summary: "AssertionError: expected 200 got 401",
                frames: ["src/auth.ts:42", "test/auth.test.js:18"],
            });
            store.recordRead(repoA, { sessionId: "sess-main", relFile: "src/auth.ts", span: "L1-L80" });

            // Repo B sees ZERO data from Repo A
            assert.equal(store.formatCapsule(repoB, { forSessionId: "sess-sub" }), null);

            // Same non-compacted session gets null (already saw its own activity)
            assert.equal(store.formatCapsule(repoA, { forSessionId: "sess-main", postCompact: false }), null);

            // Same session after /compact gets full capsule (and works through symlink!)
            const postCompactCap = store.formatCapsule(linkA, { forSessionId: "sess-main", postCompact: true });
            assert.ok(postCompactCap && postCompactCap.startsWith("[plexer capsule]"));
            assert.match(postCompactCap, /src\/auth\.ts/);
            assert.match(postCompactCap, /verifyToken/);
            assert.match(postCompactCap, /AssertionError/);
            assert.match(postCompactCap, /contract\(src\/auth\.ts\)/);
            assert.match(postCompactCap, /drift\(src\/auth\.ts\)/);

            // Subagent (different sessionId) gets capsule even without postCompact
            const subCap = store.formatCapsule(repoA, { forSessionId: "sess-subagent", postCompact: false });
            assert.ok(subCap && subCap.includes("src/auth.ts"));

            // clearFailures removes failure alert while keeping edits
            assert.equal(store.clearFailures(repoA), true);
            const afterPass = store.formatCapsule(repoA, { forSessionId: "sess-subagent" });
            assert.ok(afterPass && !afterPass.includes("AssertionError") && afterPass.includes("src/auth.ts"));

            // TTL pruning clears stale repo entries
            clock += 15_000;
            assert.equal(store.prune(clock), 1);
            assert.equal(store.formatCapsule(repoA, { postCompact: true }), null);
            assert.equal(store.getStats().repos, 0);
        });
    });

    it("enforces <= 1200 B cap under flood and LRU maxRepos eviction", () => {
        withTempDir((tmp) => {
            const store = createWorkingCapsuleStore({ maxRepos: 2, ttlMs: 60_000 });
            const r1 = join(tmp, "r1");
            const r2 = join(tmp, "r2");
            const r3 = join(tmp, "r3");
            for (const r of [r1, r2, r3]) mkdirSync(r, { recursive: true });

            // Flood r1 with 50 files, long symbols, alerts, and failure frames
            for (let i = 0; i < 50; i++) {
                store.recordEdit(r1, {
                    sessionId: "s1",
                    relFile: `src/deep/module_${i}/very_long_filename_${i}.ts`,
                    symbols: Array.from({ length: 20 }, (_, j) => `computeLongSymbolName_${i}_${j}`),
                    contractBreaks: [`signature mismatch on veryLongFunction_${i}(a, b, c, d)`],
                    driftLinks: [`docs/guide_${i}.md -> src/deep/module_${i}/very_long_filename_${i}.ts`],
                });
                store.recordRead(r1, { sessionId: "s1", relFile: `src/hot/file_${i}.ts`, span: `L1-L${100 + i}` });
            }
            store.recordFailure(r1, {
                sessionId: "s1",
                cmd: "npm test -- --grep very-long-test-suite-name-with-many-flags",
                summary: "TypeError: Cannot read properties of undefined (reading 'veryLongNestedPropertyName') ".repeat(4),
                frames: Array.from({ length: 10 }, (_, k) => `src/deep/frame_${k}.ts:${k * 10}`),
            });

            const cap = store.formatCapsule(r1, { forSessionId: "s2", maxBytes: 1200 });
            assert.ok(cap && cap.startsWith("[plexer capsule]"));
            assert.ok(Buffer.byteLength(cap, "utf8") <= 1200, `capsule must be <= 1200 B, got ${Buffer.byteLength(cap, "utf8")}`);

            // LRU eviction when maxRepos=2
            store.recordEdit(r2, { sessionId: "s1", relFile: "b.ts" });
            store.recordEdit(r3, { sessionId: "s1", relFile: "c.ts" });
            assert.equal(store.getStats().repos, 2);
            assert.equal(store.formatCapsule(r1, { postCompact: true }), null, "oldest repo r1 should be evicted");
            assert.ok(store.formatCapsule(r2, { postCompact: true }));
            assert.ok(store.formatCapsule(r3, { postCompact: true }));
        });
    });
});

describe("Pillar 3.3 — Guarded Delta-Only Re-Reads", () => {
    function makeLines(count, mutate = null) {
        const lines = [];
        for (let i = 1; i <= count; i++) {
            const base = `export function fn_${String(i).padStart(3, "0")}(v: number) { return v + ${i}; }`;
            lines.push(mutate ? mutate(i, base) : base);
        }
        return lines;
    }

    it("emits tiny delta (<30% bytes) with +-3 anchor lines + footer on 3-line edit in 120-line file", () => {
        withTempDir((tmp) => {
            const rel = "src/service.ts";
            const origLines = makeLines(120);
            const editedLines = makeLines(120, (ln, base) =>
                (ln >= 60 && ln <= 62 ? `export function fn_${String(ln).padStart(3, "0")}(v: number) { return v * ${ln + 100}; }` : base),
            );
            const abs = join(tmp, rel);
            mkdirSync(join(abs, ".."), { recursive: true });
            writeFileSync(abs, `${origLines.join("\n")}\n`, "utf8");

            const snapshots = new Map();
            const first = readSpans(tmp, `${rel}:L1-L120`, { readSnapshots: snapshots, sessionTurn: 2 });
            assert.equal(first.blocks.length, 1);
            assert.equal(first.blocks[0].truncated, false);
            assert.ok(!first.blocks[0].isDelta);
            const fullBytes = Buffer.byteLength(first.blocks[0].code, "utf8");

            // Edit 3 lines in the middle and re-read at turn 5 (gap = 3 <= 8)
            writeFileSync(abs, `${editedLines.join("\n")}\n`, "utf8");
            const second = readSpans(tmp, `${rel}:L1-L120`, { readSnapshots: snapshots, sessionTurn: 5 });
            const blk = second.blocks[0];
            assert.equal(blk.isDelta, true, "small edit within turn gap should emit delta");
            const deltaBytes = Buffer.byteLength(blk.code, "utf8");
            assert.ok(deltaBytes < fullBytes * 0.30, `expected delta <30% of full (${deltaBytes}/${fullBytes})`);

            // Check +-3 anchor lines (L57-L59 before, L63-L65 after) and +/- lines
            assert.match(blk.code, / L57: /);
            assert.match(blk.code, / L58: /);
            assert.match(blk.code, / L59: /);
            assert.match(blk.code, /-L60: /);
            assert.match(blk.code, /\+L60: /);
            assert.match(blk.code, /\+L62: /);
            assert.match(blk.code, / L63: /);
            assert.match(blk.code, / L64: /);
            assert.match(blk.code, / L65: /);
            assert.ok(!blk.code.includes(" L56: "), "anchor should stop at -3 lines");
            assert.ok(!blk.code.includes(" L66: "), "anchor should stop at +3 lines");
            assert.ok(
                blk.code.endsWith("[plexer delta vs turn 2 — pass --full for complete span]"),
                `unexpected footer:\n${blk.code}`,
            );

            // Rendered text preserves span header + delta body
            const rendered = formatReadSpans(second);
            assert.ok(rendered.includes("[plexer delta vs turn 2 — pass --full for complete span]"));
        });
    });

    it("falls back to full span on --full, turn gap > 8, clearReadSnapshots (/compact), and large rewrite (>55%)", () => {
        withTempDir((tmp) => {
            const rel = "src/service.ts";
            const abs = join(tmp, rel);
            mkdirSync(join(abs, ".."), { recursive: true });
            const v1 = makeLines(120);
            const v2 = makeLines(120, (ln, base) => (ln === 50 ? `${base} // patched` : base));
            const v3 = makeLines(120, (ln) => `export const rewritten_${ln} = ${ln * 7}; // full rewrite line`);

            // Test with plain Object snapshot store as well as Map
            const snaps = {};
            writeFileSync(abs, `${v1.join("\n")}\n`, "utf8");
            readSpans(tmp, `${rel}:L1-L120`, { readSnapshots: snaps, sessionTurn: 1 });

            // 1. --full always returns complete span
            writeFileSync(abs, `${v2.join("\n")}\n`, "utf8");
            const fullRes = readSpans(tmp, `${rel}:L1-L120`, { readSnapshots: snaps, sessionTurn: 2, full: true });
            assert.ok(!fullRes.blocks[0].isDelta);
            assert.ok(fullRes.blocks[0].code.includes("1: export function fn_001"));
            assert.ok(fullRes.blocks[0].code.includes("120: export function fn_120"));

            // 2. Turn gap > 8 resets to full span
            writeFileSync(abs, `${v1.join("\n")}\n`, "utf8");
            const staleRes = readSpans(tmp, `${rel}:L1-L120`, { readSnapshots: snaps, sessionTurn: 12 });
            assert.ok(!staleRes.blocks[0].isDelta, "turn gap 10 > 8 must reset to full span");

            // 3. clearReadSnapshots (on /compact) resets to full span
            clearReadSnapshots(snaps);
            assert.equal(Object.keys(snaps).length, 0);
            writeFileSync(abs, `${v2.join("\n")}\n`, "utf8");
            const afterCompact = readSpans(tmp, `${rel}:L1-L120`, { readSnapshots: snaps, sessionTurn: 13 });
            assert.ok(!afterCompact.blocks[0].isDelta, "cleared snapshots must return full span");

            // 4. Large rewrite (>55% bytes) automatically falls back to full span
            writeFileSync(abs, `${v3.join("\n")}\n`, "utf8");
            const rewriteRes = readSpans(tmp, `${rel}:L1-L120`, { readSnapshots: snaps, sessionTurn: 14 });
            assert.ok(!rewriteRes.blocks[0].isDelta, "large rewrite (>55%) must fall back to full span");
            assert.ok(rewriteRes.blocks[0].code.includes("1: export const rewritten_1"));

            // 5. Unchanged file returns null directly from computeGuardedReadDelta
            const unchangedDelta = computeGuardedReadDelta(
                { hash: contentHash(v3.join("\n")), lines: v3, turn: 14, start: 1, end: 120 },
                v3, 1, 120, 15,
            );
            assert.equal(unchangedDelta, null);

            // 6. Small 8-line function where delta > 55% falls back to null
            const smallPrev = makeLines(8);
            const smallCur = makeLines(8, (ln, base) => (ln === 4 || ln === 5 ? `${base} // changed` : base));
            const snapMap = new Map();
            recordReadSnapshot(snapMap, "small.ts", { hash: contentHash(smallPrev.join("\n")), lines: smallPrev, turn: 1, start: 1, end: 8 });
            const smallDelta = computeGuardedReadDelta(snapMap.get("small.ts"), smallCur, 1, 8, 2);
            assert.equal(smallDelta, null, "small span where delta > 55% should fall back to null");

            // 7. Unread region in same edited file returns null (never hides unseen code)
            const partialSnap = new Map();
            recordReadSnapshot(partialSnap, "partial.ts", { hash: contentHash(v1.join("\n")), lines: v1, turn: 1, start: 1, end: 30 });
            const unreadDelta = computeGuardedReadDelta(partialSnap.get("partial.ts"), v2, 70, 120, 2);
            assert.equal(unreadDelta, null, "unread line region must return null so agent receives full span");

            // 8. Backwards compatibility: readSpans without readSnapshots behaves identically
            const plain = readSpans(tmp, `${rel}:L1-L10`);
            assert.equal(plain.blocks.length, 1);
            assert.ok(!plain.blocks[0].isDelta);
            assert.ok(plain.blocks[0].code.includes("1: export const rewritten_1"));
        });
    });
});
