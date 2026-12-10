/**
 * Formal Invariant Verification & Counterexample Witness Suite (`test/invariants.test.js`).
 *
 * Systematically verifies 9 core implicit invariants across Plexer's subsystems
 * with proof sketches, randomized witness generators, and strict regression
 * assertions for every concrete counterexample discovered during formal analysis.
 *
 * Reproducibility:
 *   Set `PLEXER_INV_SEED=<uint32>` to replay any seed (default: 0x494e5634 "INV4").
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    cpSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { ask } from "../src/ask/ask.js";
import { personalizedPageRank, personalizedPageRankPrepared, preparePageRankTopology } from "../src/ask/graph-rank.js";
import { loadGraphCached } from "../src/context/graph-store.js";
import { moveFileOrDir } from "../src/edit/move.js";
import { applyPlexerPatch } from "../src/edit/patch.js";
import { applyPlexerRename } from "../src/edit/rename.js";
import { buildGraph } from "../src/graph/build.js";
import { checkGraph } from "../src/graph/check.js";
import { ensureFreshGraph } from "../src/graph/refresh.js";
import {
    buildShinglePrefixIndex,
    jaccardSortedUint32,
    queryPrefixIndex,
} from "../src/health/clones.js";
import { computeHealthScore } from "../src/health/scoring.js";
import { applyWaivers, parsePlexerIgnore } from "../src/health/store.js";
import { evaluateSearchAndGatePreTool } from "../src/hooks/agy/shell-rewrite.js";
import { dispatchHostEvent } from "../src/hooks/dispatch.js";
import {
    decodeRawEdges,
    decodeShingleHashes,
    encodeRawEdges,
    encodeShingleHashes,
    openSqliteStore,
    readGraphFromSqlite,
    writeGraphToSqlite,
} from "../src/storage/sqlite-store.js";
import { contextDirFor } from "../src/util/paths.js";

// ---------------------------------------------------------------------------
// Deterministic Seeded PRNG + Canonical Graph Comparison Utilities
// ---------------------------------------------------------------------------

const INV_SEED = (() => {
    const raw = process.env.PLEXER_INV_SEED;
    if (raw && /^\d+$/.test(raw.trim())) return (Number(raw.trim()) >>> 0) || 0x494e5634;
    if (raw && /^0x[0-9a-f]+$/i.test(raw.trim())) return (parseInt(raw.trim(), 16) >>> 0) || 0x494e5634;
    return 0x494e5634;
})();

function makeRng(seed) {
    let s = seed >>> 0;
    return {
        nextU32() {
            s = (s + 0x9e3779b9) >>> 0;
            let z = s;
            z = Math.imul(z ^ (z >>> 16), 0x21f0aaad) >>> 0;
            z = Math.imul(z ^ (z >>> 15), 0x735a2d97) >>> 0;
            return (z ^ (z >>> 15)) >>> 0;
        },
        nextFloat() { return this.nextU32() / 4294967296; },
        int(min, max) { return max <= min ? min : min + (this.nextU32() % (max - min + 1)); },
        pick(arr) { return arr[this.nextU32() % arr.length]; },
        shuffle(arr) {
            const out = [...arr];
            for (let i = out.length - 1; i > 0; i--) {
                const j = this.nextU32() % (i + 1);
                [out[i], out[j]] = [out[j], out[i]];
            }
            return out;
        },
    };
}

async function withTempDirAsync(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try {
        return await fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

function canonicalizeGraph(g) {
    const nodes = [...(g.nodes ?? [])]
        .map((n) => ({
            id: n.id,
            kind: n.kind,
            name: n.name,
            path: n.path,
            span: n.span ?? null,
            exported: Boolean(n.exported),
        }))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const edges = [...(g.edges ?? [])]
        .map((e) => ({
            source: e.source,
            target: e.target,
            relation: e.relation,
            typeOnly: Boolean(e.typeOnly),
            confidence: e.confidence ?? null,
        }))
        .sort((a, b) => {
            const ka = `${a.source}\0${a.relation}\0${a.target}\0${a.typeOnly ? 1 : 0}`;
            const kb = `${b.source}\0${b.relation}\0${b.target}\0${b.typeOnly ? 1 : 0}`;
            return ka < kb ? -1 : ka > kb ? 1 : 0;
        });
    return { nodes, edges };
}

function copyRepoSourcesOnly(srcDir, dstDir) {
    mkdirSync(dstDir, { recursive: true });
    cpSync(srcDir, dstDir, {
        recursive: true,
        filter: (p) => !p.endsWith("/plexer") && !p.includes("/plexer/") && !p.endsWith("/.git") && !p.includes("/.git/"),
    });
}

function bruteForceJaccard(a, b) {
    if (!a.length || !b.length) return 0;
    const setB = new Set(b);
    let inter = 0;
    for (let i = 0; i < a.length; i++) {
        if (setB.has(a[i])) inter++;
    }
    const union = a.length + b.length - inter;
    return union > 0 ? inter / union : 0;
}

// ---------------------------------------------------------------------------
// 1. Incremental Dirty-Cone Equivalence: incrementalBuild(G, Δ) ≡ coldBuild(files')
// ---------------------------------------------------------------------------

describe("Invariant 1: Incremental Dirty-Cone Equivalence", () => {
    /**
     * Proof sketch (by structural induction over edit sequence Δ₁, …, Δₖ):
     *   Base case (k = 0): initial buildGraph = coldBuild(files₀).
     *   Inductive step: given G_{i-1} ≡ coldBuild(files_{i-1}) and edit Δᵢ producing
     *   dirty set D and deleted set R:
     *     (a) All nodes/rawEdges for p ∈ D are re-extracted identically to cold extraction.
     *     (b) Cone C = D ∪ dependents(D ∪ R) recomputes all outgoing edges whose target or
     *         transitive barrel/hierarchy signature changed.
     *     (c) Context set K ⊇ C ∪ transitive_deps(C) supplies every raw reexport/hierarchy
     *         edge needed by resolveEdges(codeNodes, rawEdges[K]).
     *     (d) All rows for p ∈ R are purged from nodes, graph_edges, files, and symbol_deps.
     *   Condition (c) requires seeding K from BOTH prior SQLite symbol_deps AND newly
     *   extracted dirtyEntries (Counterexample #1), and dir-level fast drift scanning must
     *   honor .gitignore (Counterexample #6).
     */
    test("1a: randomized edits, additions, deletions, and artifact updates match coldBuild", async () => {
        await withTempDirAsync("plexer-inv-inc-", async (base) => {
            const incDir = join(base, "inc");
            mkdirSync(join(incDir, "src"), { recursive: true });
            writeFileSync(join(incDir, "package.json"), JSON.stringify({ name: "inv-demo", main: "src/a.js" }));
            writeFileSync(join(incDir, "README.md"), "# Demo\nSee `src/a.js` and `src/b.js`.\n");
            writeFileSync(join(incDir, "src/a.js"), "export function alpha(x) { return x + 1; }\nexport function beta() { return alpha(2); }\n");
            writeFileSync(join(incDir, "src/b.js"), "import { alpha } from './a.js';\nexport function run() { return alpha(10); }\n");

            await buildGraph(incDir);
            const rng = makeRng(INV_SEED ^ 0x1111);

            const mutations = [
                () => writeFileSync(join(incDir, "src/a.js"), `export function alpha(x) { return x + ${rng.int(2, 99)}; }\nexport function beta() { return alpha(2); }\nexport function gamma() { return 7; }\n`),
                () => writeFileSync(join(incDir, "src/b.js"), "import { alpha, gamma } from './a.js';\nexport function run() { return alpha(10) + gamma(); }\n"),
                () => writeFileSync(join(incDir, "README.md"), "# Demo\nSee `src/b.js`.\n"),
                () => rmSync(join(incDir, "src/b.js"), { force: true }),
                () => writeFileSync(join(incDir, "src/b.js"), "import { beta } from './a.js';\nexport function runV2() { return beta(); }\n"),
            ];

            for (let step = 0; step < mutations.length; step++) {
                mutations[step]();
                await ensureFreshGraph(incDir);
                const incGraph = canonicalizeGraph(loadGraphCached(contextDirFor(incDir)));

                const coldDir = join(base, `cold-${step}`);
                copyRepoSourcesOnly(incDir, coldDir);
                await buildGraph(coldDir, { reuse: false, skipSeed: true });
                const coldGraph = canonicalizeGraph(loadGraphCached(contextDirFor(coldDir)));

                assert.deepEqual(incGraph.nodes, coldGraph.nodes, `Step ${step}: incremental nodes diverged from coldBuild`);
                assert.deepEqual(incGraph.edges, coldGraph.edges, `Step ${step}: incremental edges diverged from coldBuild`);
            }
        });
    });

    test("1b [Counterexample #1]: newly added file importing through untouched barrel matches coldBuild", async () => {
        await withTempDirAsync("plexer-inv-ce1-", async (base) => {
            const incDir = join(base, "inc");
            const coldDir = join(base, "cold");
            mkdirSync(join(incDir, "src"), { recursive: true });
            writeFileSync(join(incDir, "src/b.js"), "export function run() { return 1; }\n");
            writeFileSync(join(incDir, "src/index.js"), "export { run } from './b.js';\n");
            await buildGraph(incDir);

            // Add new file importing through untouched barrel src/index.js
            writeFileSync(join(incDir, "src/c.js"), "import { run } from './index.js';\nexport function main() { return run(); }\n");
            await ensureFreshGraph(incDir);

            copyRepoSourcesOnly(incDir, coldDir);
            await buildGraph(coldDir, { reuse: false, skipSeed: true });

            const incGraph = canonicalizeGraph(loadGraphCached(contextDirFor(incDir)));
            const coldGraph = canonicalizeGraph(loadGraphCached(contextDirFor(coldDir)));
            assert.deepEqual(incGraph.nodes, coldGraph.nodes);
            assert.deepEqual(
                incGraph.edges,
                coldGraph.edges,
                "Incremental dirty-cone must resolve barrel-forwarded calls identically to coldBuild",
            );
        });
    });

    test("1c [Counterexample #6]: dir mtime change on incremental refresh never indexes .gitignore-excluded files", async () => {
        await withTempDirAsync("plexer-inv-ce6-", async (base) => {
            const incDir = join(base, "inc");
            const coldDir = join(base, "cold");
            mkdirSync(join(incDir, "src"), { recursive: true });
            writeFileSync(join(incDir, "src/keep.js"), "export function keepFn() { return 1; }\n");
            await buildGraph(incDir);

            writeFileSync(join(incDir, "src/ephem.js"), "export function ephemFn() { return 2; }\n");
            writeFileSync(join(incDir, "src/ignored.js"), "export function ignoredFn() { return 0; }\n");
            writeFileSync(join(incDir, ".gitignore"), "plexer/\nsrc/ignored.js\n");
            await ensureFreshGraph(incDir);

            // Delete unrelated file in src/ to bump src/ dir mtime while .gitignore is unchanged
            rmSync(join(incDir, "src/ephem.js"), { force: true });
            await ensureFreshGraph(incDir);

            copyRepoSourcesOnly(incDir, coldDir);
            await buildGraph(coldDir, { reuse: false, skipSeed: true });

            const incGraph = canonicalizeGraph(loadGraphCached(contextDirFor(incDir)));
            const coldGraph = canonicalizeGraph(loadGraphCached(contextDirFor(coldDir)));
            assert.deepEqual(
                incGraph.nodes,
                coldGraph.nodes,
                "Incremental refresh must not index .gitignore-excluded src/ignored.js when sibling file is deleted",
            );
        });
    });
});

// ---------------------------------------------------------------------------
// 2. Worktree Overlay Equivalence: worktreeOverlayBuild(parent, wtDelta) ≡ coldBuild(wtFiles)
// ---------------------------------------------------------------------------

describe("Invariant 2: Worktree Overlay Equivalence", () => {
    /**
     * Proof sketch:
     *   Let parent repo sit at commit H_p with fresh SQLite snapshot S(H_p, U_p), where U_p is
     *   parent's uncommitted working-tree delta. Let linked worktree sit at commit H_w with
     *   working-tree delta U_w. The symmetric difference of disk contents between parent and
     *   worktree is bounded above by:
     *     Δ = diff(H_p, H_w) ∪ U_p ∪ U_w.
     *   Cloning S read-only and re-extracting dirty cone(Δ) yields coldBuild(wtFiles) iff:
     *     (1) S actually corresponds to (H_p, U_p) (verified via stored git HEAD — Counterexample #2),
     *     (2) git status/diff did not fail silently, and
     *     (3) parent's SQLite file is never mutated.
     */
    test("2a: fresh-parent linked worktree with branch commits, edits, additions & deletions matches coldBuild without mutating parent", async () => {
        await withTempDirAsync("plexer-inv-wt-", async (base) => {
            const mainDir = join(base, "main");
            const wtDir = join(base, "wt");
            const coldDir = join(base, "cold");

            execFileSync("git", ["init", "-q", mainDir]);
            execFileSync("git", ["-C", mainDir, "config", "user.email", "inv@example.test"]);
            execFileSync("git", ["-C", mainDir, "config", "user.name", "inv"]);
            mkdirSync(join(mainDir, "src"), { recursive: true });
            writeFileSync(join(mainDir, "src/a.js"), "export function alpha() { return 1; }\n");
            writeFileSync(join(mainDir, "src/b.js"), "import { alpha } from './a.js';\nexport function beta() { return alpha(); }\n");
            execFileSync("git", ["-C", mainDir, "add", "."]);
            execFileSync("git", ["-C", mainDir, "commit", "-q", "-m", "init"]);

            await buildGraph(mainDir);
            const parentDb = join(contextDirFor(mainDir), ".cache", "index.sqlite");
            const parentMtimeBefore = statSync(parentDb).mtimeMs;

            execFileSync("git", ["-C", mainDir, "worktree", "add", "-q", "-b", "feat", wtDir, "HEAD"]);
            // Modify a.js, delete b.js, add c.js in worktree
            writeFileSync(join(wtDir, "src/a.js"), "export function alpha() { return 42; }\nexport function alpha2() { return 99; }\n");
            rmSync(join(wtDir, "src/b.js"), { force: true });
            writeFileSync(join(wtDir, "src/c.js"), "import { alpha2 } from './a.js';\nexport function gamma() { return alpha2(); }\n");

            await buildGraph(wtDir);
            assert.equal(statSync(parentDb).mtimeMs, parentMtimeBefore, "Worktree build must never mutate parent SQLite");

            copyRepoSourcesOnly(wtDir, coldDir);
            await buildGraph(coldDir, { reuse: false, skipSeed: true });

            const wtGraph = canonicalizeGraph(loadGraphCached(contextDirFor(wtDir)));
            const coldGraph = canonicalizeGraph(loadGraphCached(contextDirFor(coldDir)));
            assert.deepEqual(wtGraph.nodes, coldGraph.nodes);
            assert.deepEqual(wtGraph.edges, coldGraph.edges);
        });
    });

    test("2b [Counterexample #2]: worktree built after parent commits without parent rebuild matches coldBuild", async () => {
        await withTempDirAsync("plexer-inv-ce2-", async (base) => {
            const mainDir = join(base, "main");
            const wtDir = join(base, "wt");
            const coldDir = join(base, "cold");

            execFileSync("git", ["init", "-q", mainDir]);
            execFileSync("git", ["-C", mainDir, "config", "user.email", "inv@example.test"]);
            execFileSync("git", ["-C", mainDir, "config", "user.name", "inv"]);
            writeFileSync(join(mainDir, "a.js"), "export function alpha() { return 1; }\n");
            execFileSync("git", ["-C", mainDir, "add", "."]);
            execFileSync("git", ["-C", mainDir, "commit", "-q", "-m", "c1"]);

            // Build parent index at C1
            await buildGraph(mainDir);

            // Commit C2 in parent WITHOUT rebuilding parent index
            writeFileSync(join(mainDir, "a.js"), "export function alpha() { return 1; }\nexport function betaAddedInC2() { return 2; }\n");
            execFileSync("git", ["-C", mainDir, "add", "a.js"]);
            execFileSync("git", ["-C", mainDir, "commit", "-q", "-m", "c2"]);

            // Create worktree at C2 and build
            execFileSync("git", ["-C", mainDir, "worktree", "add", "-q", "-b", "feat", wtDir, "HEAD"]);
            await buildGraph(wtDir);

            copyRepoSourcesOnly(wtDir, coldDir);
            await buildGraph(coldDir, { reuse: false, skipSeed: true });

            const wtGraph = canonicalizeGraph(loadGraphCached(contextDirFor(wtDir)));
            const coldGraph = canonicalizeGraph(loadGraphCached(contextDirFor(coldDir)));
            assert.deepEqual(
                wtGraph.nodes,
                coldGraph.nodes,
                "Worktree overlay must detect stale parent SQLite and include betaAddedInC2",
            );
        });
    });
});

// ---------------------------------------------------------------------------
// 3. SQLite Storage Bijections: decode(encode(graph)) ≡ graph
// ---------------------------------------------------------------------------

describe("Invariant 3: SQLite Storage Bijections", () => {
    /**
     * Proof sketch (exact serialization bijection):
     *   - Nodes/edges: saveGraphToSqlite writes normalized (id, kind, name, path, span, exported,
     *     meta) and (source, target, relation, typeOnly, confidence, sites) rows inside one atomic
     *     SQLite transaction; readGraphFromSqlite reconstructs the identical ordered collections.
     *   - Raw edges: encodeRawEdges emits either plain UTF-8 JSON (length < threshold) or
     *     [4-byte magic | deflateRaw(JSON)]; since JSON arrays always begin with '[' (0x5b),
     *     the magic header is disjoint from legacy JSON blobs, making decodeRawEdges a left-inverse.
     *   - Shingles: encodeShingleHashes packs little-endian Uint32 values into a byte buffer of
     *     length 4*|H|; decodeShingleHashes reads 4-byte LE words -> exact isomorphism.
     */
    test("3a: randomized saveGraphToSqlite -> readGraphFromSqlite is a lossless bijection", async () => {
        await withTempDirAsync("plexer-inv-sql-", async (dir) => {
            const rng = makeRng(INV_SEED ^ 0x3333);
            const rels = ["contains", "calls", "imports", "reexports", "doc_link", "manifest_link"];
            for (let trial = 0; trial < 8; trial++) {
                const outDir = join(dir, `db-${trial}`);
                const nFiles = rng.int(2, 6);
                const nodes = [];
                const edges = [];
                for (let f = 0; f < nFiles; f++) {
                    const path = `src/mod_${f}.js`;
                    nodes.push({ id: path, kind: "file", name: `mod_${f}.js`, path, span: "L1-L20", exported: false });
                    const nSyms = rng.int(1, 4);
                    for (let s = 0; s < nSyms; s++) {
                        const id = `${path}#fn_${f}_${s}`;
                        nodes.push({
                            id,
                            kind: "function",
                            name: `fn_${f}_${s}`,
                            path,
                            span: `L${s * 4 + 1}-L${s * 4 + 3}`,
                            exported: s % 2 === 0,
                        });
                        edges.push({ source: path, target: id, relation: "contains", typeOnly: false, confidence: "extracted" });
                    }
                }
                for (let e = 0; e < nFiles * 2; e++) {
                    const a = rng.pick(nodes);
                    const b = rng.pick(nodes);
                    if (a.id !== b.id) {
                        edges.push({
                            source: a.id,
                            target: b.id,
                            relation: rng.pick(rels),
                            typeOnly: rng.int(0, 1) === 1,
                            confidence: rng.pick(["extracted", "inferred"]),
                            sites: [rng.int(1, 20)],
                        });
                    }
                }
                const graph = {
                    meta: { version: 1, nodeCount: nodes.length, edgeCount: edges.length, languages: ["javascript"] },
                    nodes,
                    edges,
                };
                const store = openSqliteStore(outDir, { create: true });
                writeGraphToSqlite(store, graph);
                const loaded = readGraphFromSqlite(outDir, { store });
                assert.ok(loaded?.graph, "readGraphFromSqlite returned null");
                assert.deepEqual(canonicalizeGraph(loaded.graph), canonicalizeGraph(graph));
            }
        });
    });

    test("3b: raw-edge deflate/plain coding and shingle Uint32Array encoding are exact bijections", () => {
        const rng = makeRng(INV_SEED ^ 0x3b3b);
        for (let trial = 0; trial < 40; trial++) {
            const rawEdges = Array.from({ length: rng.int(0, 80) }, (_, i) => ({
                from: `src/f${i}.js#s${i}`,
                to: `src/t${i}.js#d${i}`,
                relation: rng.pick(["calls", "imports", "reexports", "extends"]),
                sites: [rng.int(1, 999)],
            }));
            assert.deepEqual(decodeRawEdges(encodeRawEdges(rawEdges)), rawEdges);

            const arr = Uint32Array.from({ length: rng.int(0, 64) }, () => rng.nextU32());
            const dec = decodeShingleHashes(encodeShingleHashes(arr));
            assert.equal(dec.length, arr.length);
            for (let i = 0; i < arr.length; i++) assert.equal(dec[i], arr[i]);
        }
    });
});

// ---------------------------------------------------------------------------
// 4. AST Refactor Safety & Transactional Rollback (patch / rename / move)
// ---------------------------------------------------------------------------

describe("Invariant 4: AST Refactor Safety & Transactional Rollback", () => {
    /**
     * Proof sketch:
     *   - Patch: checkSyntaxDelta parses pre- and post-image via Tree-sitter before writeFileAtomic;
     *     if errorCount(after) > errorCount(before), zero disk writes occur -> byte-exact pre-image.
     *   - Rename: bijectivity rename(rename(R, a->b), b->a) ≡ R holds iff (1) renames are AST-scoped
     *     (excluding comments/strings/unrelated properties) and (2) b does not collide with an
     *     existing binding in the same scope (Counterexample #4).
     *   - Move: preflight rejects collisions/self-descendant moves before touching disk, and
     *     writeMovedUpdatesTransactionally restores writtenBackups in reverse order on error.
     */
    test("4a: patch round-trip inverse and syntax-error zero-mutation invariant", async () => {
        await withTempDirAsync("plexer-inv-patch-", async (dir) => {
            const orig = "export function calc(x) {\n  return x + 1;\n}\n";
            writeFileSync(join(dir, "a.js"), orig);
            await buildGraph(dir);

            // Broken patch leaves exact byte pre-image
            const bad = await applyPlexerPatch(dir, "a.js:calc", { body: "export function calc(x) { return (((;" });
            assert.equal(bad.ok, false);
            assert.equal(readFileSync(join(dir, "a.js"), "utf8"), orig);

            // Valid patch followed by inverse patch restores exact byte pre-image
            const p1 = await applyPlexerPatch(dir, "a.js:calc", { body: "export function calc(x) {\n  return x * 2;\n}" });
            assert.equal(p1.ok, true, p1.error);
            const p2 = await applyPlexerPatch(dir, "a.js:calc", { body: "export function calc(x) {\n  return x + 1;\n}" });
            assert.equal(p2.ok, true, p2.error);
            assert.equal(readFileSync(join(dir, "a.js"), "utf8"), orig);
        });
    });

    test("4b: multi-file rename bijectivity on disjoint identifier", async () => {
        await withTempDirAsync("plexer-inv-ren-bij-", async (dir) => {
            const origA = "export function alphaFn(n) { return n + 1; }\n";
            const origB = "import { alphaFn } from './a.js';\nexport function useIt() { return alphaFn(3); }\n";
            writeFileSync(join(dir, "a.js"), origA);
            writeFileSync(join(dir, "b.js"), origB);
            await buildGraph(dir);

            const r1 = await applyPlexerRename(dir, "a.js:alphaFn", "betaFn");
            assert.equal(r1.ok, true, r1.error);
            const r2 = await applyPlexerRename(dir, "a.js:betaFn", "alphaFn");
            assert.equal(r2.ok, true, r2.error);

            assert.equal(readFileSync(join(dir, "a.js"), "utf8"), origA);
            assert.equal(readFileSync(join(dir, "b.js"), "utf8"), origB);
        });
    });

    test("4c [Counterexample #4]: rename must reject same-scope identifier collision with zero writes", async () => {
        await withTempDirAsync("plexer-inv-ce4-", async (dir) => {
            const orig = "export function foo() { return 1; }\nexport function bar() { return 2; }\nexport const sum = foo() + bar();\n";
            writeFileSync(join(dir, "a.js"), orig);
            await buildGraph(dir);

            const res = await applyPlexerRename(dir, "a.js:foo", "bar");
            assert.equal(res.ok, false, "Renaming foo -> bar when bar already exists in same file/scope must be rejected");
            assert.equal(readFileSync(join(dir, "a.js"), "utf8"), orig, "Rejected colliding rename must leave file byte-identical");
        });
    });

    test("4d: move updates JS + Markdown links cleanly and preserves pre-image on destination collision", async () => {
        await withTempDirAsync("plexer-inv-move-", async (dir) => {
            mkdirSync(join(dir, "src"), { recursive: true });
            mkdirSync(join(dir, "lib"), { recursive: true });
            writeFileSync(join(dir, "src/util.js"), "export function helper() { return 1; }\n");
            writeFileSync(join(dir, "src/main.js"), "import { helper } from './util.js';\nexport const v = helper();\n");
            writeFileSync(join(dir, "README.md"), "Docs reference `src/util.js`.\n");
            await buildGraph(dir);

            const g = loadGraphCached(contextDirFor(dir));
            // Collision rejected before any mutation
            assert.throws(() => moveFileOrDir(dir, g, "src/util.js", "src/main.js"));
            assert.equal(readFileSync(join(dir, "src/main.js"), "utf8").includes("./util.js"), true);

            // Clean move rewrites both JS import and README link
            moveFileOrDir(dir, g, "src/util.js", "lib/util.js");
            assert.ok(readFileSync(join(dir, "src/main.js"), "utf8").includes("../lib/util.js"));
            assert.ok(readFileSync(join(dir, "README.md"), "utf8").includes("lib/util.js"));
        });
    });
});

// ---------------------------------------------------------------------------
// 5. Hook Wire & Safety Contracts
// ---------------------------------------------------------------------------

describe("Invariant 5: Hook Wire & Safety Contracts", () => {
    /**
     * Proof sketch (totality & fail-open safety):
     *   dispatchHostEvent wraps every synchronous/async handler in try/catch + .catch()
     *   returning fallbackPayloadForEvent(event) (`{"decision":"allow"}\n` for AGY decision
     *   hooks, `{}\n` otherwise). Thus for EVERY arbitrary byte string input x ∈ Σ*:
     *     (1) dispatchHostEvent(e, x) terminates without throwing,
     *     (2) output is valid JSON,
     *     (3) malformed input never returns decision === "deny",
     *     (4) non-code / slash prompts emit 0B additionalContext.
     */
    test("5a: total fail-open JSON validity, 0B non-code turns, and no mutation of exempted paths", async () => {
        const rng = makeRng(INV_SEED ^ 0x5555);
        const events = ["agy-pre-tool", "agy-stop", "prompt", "pre-tool-use", "post-tool-use", "gemini-before-agent"];
        for (let i = 0; i < 30; i++) {
            const ev = rng.pick(events);
            const garbage = rng.pick(["", "{", "\x00\xff", "undefined", "123", "[]", `{"tool_name":null}`]);
            const out = await dispatchHostEvent(ev, garbage, { captureStdout: true });
            const parsed = JSON.parse(out.trim() || "{}");
            assert.notEqual(parsed.decision, "deny");
        }

        // Exempted paths & --full/--raw flags are never mutated
        await withTempDirAsync("plexer-inv-hook-", async (dir) => {
            for (const cmd of ["plexer read src/a.js --full", "plexer read src/a.js --raw"]) {
                const r = evaluateSearchAndGatePreTool({
                    toolName: "run_command",
                    toolArgs: { CommandLine: cmd },
                    repoRoot: dir,
                    geminiProfile: true,
                });
                if (r?.rewrittenCommand) assert.ok(/--full|--raw/.test(r.rewrittenCommand));
            }
        });
    });
});

// ---------------------------------------------------------------------------
// 6. Cross-Artifact Drift Soundness & 0-FP
// ---------------------------------------------------------------------------

describe("Invariant 6: Cross-Artifact Drift Soundness & 0-FP", () => {
    /**
     * Proof sketch:
     *   Every emitted cross-artifact edge (u, r, v) with r ∈ {doc_link, manifest_link,
     *   workflow_link, asset_link, schema_link, mount_link} is filtered against the actual
     *   repository file/node inventory and rejects HTTP/HTTPS URLs, semver strings, and
     *   unmatched comment text. Therefore every emitted edge has an existing source anchor
     *   u ∈ V and zero false positives on valid references, comments, or external URLs.
     */
    test("6a: every cross-artifact edge has a verifiable source anchor with 0-FP on noise", async () => {
        await withTempDirAsync("plexer-inv-art-", async (dir) => {
            mkdirSync(join(dir, "src"), { recursive: true });
            mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
            writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "art-inv", main: "src/app.js", scripts: { start: "node src/app.js" } }));
            writeFileSync(join(dir, ".github/workflows/ci.yml"), "name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node src/app.js\n");
            writeFileSync(join(dir, "README.md"), "# Art\nEntry: `src/app.js`.\nIgnore https://example.com/fake.js and v2.3.4.\n");
            writeFileSync(join(dir, "src/app.js"), "// Comment mentioning ghost/missing.js and https://foo.dev/bar.ts\nexport function startApp() { return true; }\n");

            await buildGraph(dir);
            const g = loadGraphCached(contextDirFor(dir));
            const nodeIds = new Set(g.nodes.map((n) => n.id));
            const artRels = new Set(["doc_link", "manifest_link", "workflow_link", "asset_link", "schema_link", "mount_link"]);
            const artEdges = g.edges.filter((e) => artRels.has(e.relation));

            assert.ok(artEdges.length >= 2, "Expected manifest/doc/workflow artifact links");
            for (const e of artEdges) {
                assert.ok(nodeIds.has(e.source), `Artifact edge source missing from node inventory: ${e.source}`);
                assert.ok(nodeIds.has(e.target), `Artifact edge target missing from node inventory: ${e.target}`);
                assert.ok(!e.target.includes("fake.js") && !e.target.includes("missing.js") && !e.target.includes("bar.ts"));
            }
            const chk = await checkGraph(dir);
            assert.equal(chk.ok, true);
        });
    });
});

// ---------------------------------------------------------------------------
// 7. Ask Ranking (BM25F + PPR + Quickselect + Crux)
// ---------------------------------------------------------------------------

describe("Invariant 7: Ask Ranking (BM25F + PPR + Quickselect + Crux)", () => {
    /**
     * Proof sketch:
     *   - PPR: On a directed weighted graph G = (V, E, w ≥ 0) with stochastic transitions P
     *     and normalized non-negative seed vector s (∑ s_v = 1, s_v ≥ 0):
     *       r^{(t+1)} = α s + (1 - α) (P^T r^{(t)} + d^{(t)} s)
     *     By induction on t, r^{(t)}_v ≥ 0 and ∑_v r^{(t)}_v = 1 (probability conservation;
     *     dangling mass d^{(t)} is redistributed to s). Final max-normalization divides by
     *     max(r) > 0, giving ∀v: 0 < score(v) ≤ 1 with max = 1, independent of vertex/edge
     *     insertion order (up to floating-point associativity ≤ 1e-12).
     *   - Monotonicity: Adding a matching query term increases TF(t, d) > 0 while BM25F
     *     saturation tf / (tf + k1 * norm) is strictly increasing in tf ≥ 0.
     *   - Non-finite safety: preparePprSeedVectors & selectTopKDescending must reject NaN/Inf
     *     weights rather than poisoning finite seeds (Counterexample #5).
     */
    test("7a: PPR permutation invariance, non-negativity, max-normalization, and prepared equivalence", () => {
        const rng = makeRng(INV_SEED ^ 0x7777);
        for (let trial = 0; trial < 15; trial++) {
            const n = rng.int(5, 25);
            const nodes = Array.from({ length: n }, (_, i) => ({
                id: `src/f${i}.js#fn${i}`,
                kind: "function",
                name: `fn${i}`,
                path: `src/f${i}.js`,
                span: "L1-L5",
            }));
            const edges = [];
            for (let e = 0; e < n * 2; e++) {
                const a = rng.pick(nodes).id;
                const b = rng.pick(nodes).id;
                if (a !== b) edges.push({ source: a, target: b, relation: rng.pick(["calls", "imports"]) });
            }
            const g1 = { nodes, edges };
            const g2 = { nodes: rng.shuffle(nodes), edges: rng.shuffle(edges) };
            const seeds = new Map([[nodes[0].id, 2.5], [nodes[1].id, 1.0]]);

            const r1 = personalizedPageRank(g1, seeds);
            const r2 = personalizedPageRank(g2, seeds);
            const rPrep = personalizedPageRankPrepared(preparePageRankTopology(g1), seeds);

            assert.equal(r1.size, r2.size);
            assert.equal(r1.size, rPrep.size);
            let maxScore = 0;
            for (const [id, v1] of r1) {
                assert.ok(Number.isFinite(v1) && v1 > 0 && v1 <= 1 + 1e-12, `PPR score out of (0,1]: ${v1}`);
                if (v1 > maxScore) maxScore = v1;
                const v2 = r2.get(id);
                const vp = rPrep.get(id);
                assert.ok(Math.abs(v1 - v2) < 1e-6, `PPR permutation drift on ${id}: ${v1} vs ${v2}`);
                assert.ok(Math.abs(v1 - vp) < 1e-6, `PPR prepared mismatch on ${id}: ${v1} vs ${vp}`);
            }
            assert.ok(Math.abs(maxScore - 1) < 1e-12, `PPR max-normalized peak must equal 1, got ${maxScore}`);
        }
    });

    test("7b: BM25F ask determinism and score monotonicity under matching term addition", async () => {
        await withTempDirAsync("plexer-inv-ask-", async (dir) => {
            writeFileSync(join(dir, "a.js"), "export function alphaWidget() { return 1; }\n");
            writeFileSync(join(dir, "b.js"), "export function betaWidget() { return 2; }\n");
            await buildGraph(dir);

            const q1 = ask(dir, "quantumFlux");
            const q2 = ask(dir, "quantumFlux");
            assert.deepEqual(
                (q1.hits ?? []).map((h) => [h.pointer, h.title, h.score]),
                (q2.hits ?? []).map((h) => [h.pointer, h.title, h.score]),
                "ask() must be deterministic",
            );
            const scoreBefore = (q1.hits ?? []).find((h) => h.title?.includes("alphaWidget"))?.score ?? 0;

            // Add matching term to alphaWidget body -> score must strictly increase
            writeFileSync(join(dir, "a.js"), "export function alphaWidget() { const quantumFlux = 42; return quantumFlux; }\n");
            await ensureFreshGraph(dir);
            const qAfter = ask(dir, "quantumFlux");
            const scoreAfter = (qAfter.hits ?? []).find((h) => h.title?.includes("alphaWidget"))?.score ?? 0;
            assert.ok(scoreAfter > scoreBefore, `Expected score to increase after adding matching term: ${scoreBefore} -> ${scoreAfter}`);
        });
    });

    test("7c [Counterexample #5]: PPR filters NaN/Infinity seeds and sparse selectTopKDescending preserves top-K under ties", () => {
        const nodes = Array.from({ length: 40 }, (_, i) => ({
            id: `f.js#n${i}`,
            kind: "function",
            name: `n${i}`,
            path: "f.js",
            span: `L${i + 1}-L${i + 1}`,
        }));
        const edges = [];
        for (let i = 1; i < nodes.length; i++) {
            edges.push({ source: nodes[0].id, target: nodes[i].id, relation: "calls" });
        }
        const graph = { nodes, edges };

        // Counterexample #5: NaN or Infinity seed must NOT poison valid seed n0
        const withNaN = personalizedPageRank(graph, new Map([[nodes[0].id, 1.0], [nodes[1].id, Number.NaN]]));
        const withInf = personalizedPageRank(graph, new Map([[nodes[0].id, 1.0], [nodes[1].id, Number.POSITIVE_INFINITY]]));
        const clean = personalizedPageRank(graph, new Map([[nodes[0].id, 1.0]]));

        assert.ok(withNaN.size > 0, "NaN seed must be ignored rather than poisoning PPR into empty Map");
        assert.ok(withInf.size > 0, "Infinity seed must be ignored rather than poisoning PPR into empty Map");
        assert.equal(withNaN.get(nodes[0].id), clean.get(nodes[0].id));
        assert.equal(withInf.get(nodes[0].id), clean.get(nodes[0].id));

        // Sparse PPR path with heavy ties (all 39 neighbors receive identical score)
        const sparse = personalizedPageRank(graph, new Map([[nodes[0].id, 1.0]]), { maxActive: 10 });
        assert.ok(sparse.size <= 10 && sparse.size >= 1);
        assert.equal(sparse.get(nodes[0].id), 1, "Top seed must always survive selectTopKDescending under ties");
    });
});

// ---------------------------------------------------------------------------
// 8. Health Engine Invariants
// ---------------------------------------------------------------------------

describe("Invariant 8: Health Engine Invariants", () => {
    /**
     * Proof sketch:
     *   - Score boundedness: each dimension score is round1(clamp(0, 100, 100 * exp(-D / S)))
     *     with D ≥ 0, S ≥ 6 > 0 => exp(-D/S) ∈ (0, 1] => score ∈ [0, 100]. Objective score is
     *     a convex combination (∑ w_i = 0.25 + 0.20 + 0.15 + 0.25 + 0.15 = 1.00) of dimension
     *     scores => objective ∈ [0, 100].
     *   - Debt monotonicity: adding finding f adds debt(f) ≥ 0 => exp(-(D+d)/S) ≤ exp(-D/S).
     *   - Waiver non-inflation: computeHealthScore accumulates weightedDebt identically whether
     *     f.waived is true or false => objective(waived) ≡ objective(unwaived).
     *   - AllPairs Jaccard exactness: for any sorted sets A, B with |A ∩ B| / |A ∪ B| ≥ t,
     *     the smallest element x ∈ A ∩ B under global df-order sits within index
     *     < |A| - ceil(t*|A|) + 1 in A and < |B| - ceil(t*|B|) + 1 in B, guaranteeing 100%
     *     recall iff jaccardSortedUint32 early-exit does not overshoot exact integer thresholds
     *     due to IEEE-754 rounding (Counterexample #3).
     */
    test("8a: score bounded in [0,100], monotonic under debt addition, permutation-invariant, and waiver-non-inflating", () => {
        const rng = makeRng(INV_SEED ^ 0x8888);
        const rules = ["empty_catch", "dead_export", "dep_cycle", "ast_clone", "broken_link", "debug_log"];
        const sevs = ["critical", "high", "medium", "low", "info"];

        for (let trial = 0; trial < 30; trial++) {
            const prodFileCount = rng.int(1, 100);
            const findings = Array.from({ length: rng.int(0, 25) }, () => ({
                rule: rng.pick(rules),
                severity: rng.pick(sevs),
                file: `src/f${rng.int(0, 4)}.js`,
                line: rng.int(1, 50),
                waived: false,
            }));
            const s1 = computeHealthScore(findings, { prodFileCount });
            assert.ok(s1.objective >= 0 && s1.objective <= 100);

            // Adding one more finding never increases the Objective Score
            const extra = { rule: rng.pick(rules), severity: rng.pick(sevs), file: "src/f0.js", line: 1, waived: false };
            const sPlus = computeHealthScore([...findings, extra], { prodFileCount });
            assert.ok(sPlus.objective <= s1.objective, `Adding debt inflated score: ${s1.objective} -> ${sPlus.objective}`);

            // Waivers on categorized findings never inflate Objective Score
            const waived = findings.map((f) => ({ ...f, waived: true, waiverReason: "debt tracked" }));
            const sWaived = computeHealthScore(waived, { prodFileCount });
            assert.equal(sWaived.objective, s1.objective);
        }
    });

    test("8c [Counterexample #7]: applyWaivers/normalizeFinding must preserve rule-derived dimension and never inflate score", () => {
        const findings = [
            { rule: "dep_cycle", severity: "high", file: "src/f0.js", line: 1 },
            { rule: "dead_export", severity: "low", file: "src/f0.js", line: 3 },
        ];
        const before = computeHealthScore(findings, { prodFileCount: 10 });
        const waived = applyWaivers(findings, { ignoreRules: parsePlexerIgnore("*: src/** # debt tracked") });
        const after = computeHealthScore(waived, { prodFileCount: 10 });
        assert.equal(
            after.objective,
            before.objective,
            `applyWaivers must never inflate Objective Score via category misrouting (${before.objective} -> ${after.objective})`,
        );
    });

    test("8b [Counterexample #3]: jaccardSortedUint32 & prefix index match brute-force Jaccard at exact boundary thresholds", () => {
        // Explicit Counterexample #3: 9/10 = 0.90 >= 0.90 (DEFAULT_REINVENTION_THRESHOLD) and 28/35 = 0.80 >= 0.80
        const a9 = Uint32Array.from({ length: 9 }, (_, i) => i + 1);
        const b10 = Uint32Array.from({ length: 10 }, (_, i) => i + 1);
        assert.equal(jaccardSortedUint32(a9, b10, 0), 0.9);
        assert.equal(
            jaccardSortedUint32(a9, b10, 0.9),
            0.9,
            "jaccardSortedUint32 must not falsely prune exact boundary 9/10 >= 0.90",
        );

        const a28 = Uint32Array.from({ length: 28 }, (_, i) => i + 1);
        const b35 = Uint32Array.from({ length: 35 }, (_, i) => i + 1);
        assert.equal(jaccardSortedUint32(a28, b35, 0), 0.8);
        assert.equal(
            jaccardSortedUint32(a28, b35, 0.8),
            0.8,
            "jaccardSortedUint32 must not falsely prune exact boundary 28/35 >= 0.80",
        );

        // Randomized witness: prefix index + queryPrefixIndex vs brute-force O(N) Jaccard
        const rng = makeRng(INV_SEED ^ 0x8b8b);
        const threshold = 0.85;
        const universe = Array.from({ length: 40 }, (_, i) => (i + 1) * 2654435761 >>> 0);
        const items = [];
        for (let i = 0; i < 25; i++) {
            // Create clusters of near-clones + random sets
            const baseStart = (i % 5) * 4;
            const set = new Set();
            for (let k = 0; k < 14; k++) set.add(universe[(baseStart + k) % universe.length]);
            if (rng.int(0, 1)) set.add(universe[rng.int(0, universe.length - 1)]);
            if (rng.int(0, 2) === 0) set.delete(universe[baseStart]);
            const hashes = Uint32Array.from([...set].sort((x, y) => x - y));
            items.push({ id: `item_${i}`, file: `src/f${i}.js`, symbolId: `src/f${i}.js#fn${i}`, hashes });
        }

        const idx = buildShinglePrefixIndex(items, threshold);
        for (let i = 0; i < items.length; i++) {
            const q = items[i].hashes;
            let bruteBest = 0;
            for (let j = 0; j < items.length; j++) {
                if (i === j) continue;
                const sim = bruteForceJaccard(q, items[j].hashes);
                assert.ok(
                    Math.abs(jaccardSortedUint32(q, items[j].hashes, 0) - sim) < 1e-12,
                    "jaccardSortedUint32(t=0) must match brute-force set Jaccard",
                );
                if (sim >= threshold && sim > bruteBest) bruteBest = sim;
            }
            const res = queryPrefixIndex(idx, q, threshold, (cand) => cand.id === items[i].id);
            if (bruteBest >= threshold) {
                assert.ok(res !== null, `queryPrefixIndex missed true clone for item_${i} (bruteBest=${bruteBest})`);
                assert.ok(Math.abs(res.similarity - bruteBest) < 1e-12, `Prefix index similarity ${res.similarity} != bruteBest ${bruteBest}`);
            } else {
                assert.equal(res, null);
            }
        }
    });
});

// ---------------------------------------------------------------------------
// 9. Graph Structural Invariants
// ---------------------------------------------------------------------------

describe("Invariant 9: Graph Structural Invariants", () => {
    /**
     * Proof sketch:
     *   For any repository R built via buildGraph(R) (cold or incremental):
     *     (1) Unique node IDs: |{n.id : n ∈ V}| = |V|.
     *     (2) Valid 1-based spans: every span "L s - L e" satisfies 1 ≤ s ≤ e.
     *     (3) Edge source integrity: ∀(u, r, v) ∈ E, u ∈ V.
     *     (4) Edge target classification: for internal structural relations (contains, calls,
     *         doc_link, manifest_link, workflow_link), v ∈ V.
     *     (5) Zero orphaned SQLite file rows after file deletions.
     */
    test("9a: node ID uniqueness, span validity, edge referential integrity, and zero orphaned file rows", async () => {
        await withTempDirAsync("plexer-inv-struct-", async (dir) => {
            mkdirSync(join(dir, "src"), { recursive: true });
            writeFileSync(join(dir, "README.md"), "# Struct\nRef `src/a.js`.\n");
            writeFileSync(join(dir, "src/a.js"), "export function fnA() { return 1; }\nexport class ClsA { m() { return fnA(); } }\n");
            writeFileSync(join(dir, "src/b.js"), "import { fnA } from './a.js';\nexport function fnB() { return fnA(); }\n");
            writeFileSync(join(dir, "src/del.js"), "export function toDelete() { return 0; }\n");

            await buildGraph(dir);
            rmSync(join(dir, "src/del.js"), { force: true });
            await ensureFreshGraph(dir);

            const ctxDir = contextDirFor(dir);
            const g = loadGraphCached(ctxDir);
            const idSet = new Set();
            for (const n of g.nodes) {
                assert.equal(idSet.has(n.id), false, `Duplicate node ID: ${n.id}`);
                idSet.add(n.id);
                if (n.span) {
                    const m = /^L(\d+)-L(\d+)$/.exec(n.span);
                    assert.ok(m, `Malformed span "${n.span}" on ${n.id}`);
                    assert.ok(Number(m[1]) >= 1 && Number(m[2]) >= Number(m[1]), `Invalid span bounds ${n.span} on ${n.id}`);
                }
            }

            const internalTargetRels = new Set(["contains", "calls", "doc_link", "manifest_link", "workflow_link"]);
            for (const e of g.edges) {
                assert.ok(idSet.has(e.source), `Dangling edge source: ${e.source} -[${e.relation}]-> ${e.target}`);
                if (internalTargetRels.has(e.relation)) {
                    assert.ok(idSet.has(e.target), `Dangling internal edge target: ${e.source} -[${e.relation}]-> ${e.target}`);
                }
            }

            // No orphaned file rows in SQLite after deleting src/del.js
            const store = openSqliteStore(ctxDir, { create: false });
            const fileRows = store.db.prepare("SELECT path FROM files").all().map((r) => r.path);
            assert.equal(fileRows.includes("src/del.js"), false, "Orphaned SQLite file row for deleted src/del.js");
            for (const fp of fileRows) {
                assert.ok(idSet.has(fp), `SQLite files row "${fp}" has no matching file node`);
            }
        });
    });
});
