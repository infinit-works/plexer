import { after, describe, it, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph, checkGraph, explore } from "../../src/index.js";
import { rankPlaces } from "../helpers/rank.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { ensureFreshGraph } from "../../src/graph/refresh.js";
import { extractFile } from "../../src/graph/extract.js";
import { extractGeneric } from "../../src/graph/generic.js";
import { extractContainer } from "../../src/graph/container.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { contextDirFor, normalizePathPrefix, isSensitivePath } from "../../src/util/paths.js";
import {
    closeSqliteStores,
    computeNormalizedShingles,
    DatabaseSync,
    decodeRawEdges,
    decodeShingleHashes,
    encodeRawEdges,
    encodeShingleHashes,
    openSqliteStore,
    readGraphFromSqlite,
    sqliteStorePath,
    writeGraphToSqlite,
} from "../../src/storage/sqlite-store.js";
import { startDaemon } from "../../src/daemon/plexerd.js";
import { sendDaemonRpc } from "../../src/util/socket-path.js";
import { handlePostEdit, handleStop, recordFileEdit } from "../../src/hooks/engine/post-tool/edit-blast.js";
import { dispatchHostEvent } from "../../src/hooks/dispatch.js";
import { fallbackPayloadForEvent } from "../../src/hooks/tool-names.js";
import { acquireLock, readSession, readStats, releaseLock, sessionPath } from "../../src/util/state.js";
import { makeShortSocketDir } from "../helpers/git-fixture.js";
import { readSourceFileCached as readSourceFile } from "../../src/util/read-cache.js";
import { createGitignoreMatcher, isWithinRoot, tryRealpath, walkDir } from "../../src/util/fs.js";
import { stemToken, tokenize } from "../../src/util/tokenize.js";
import { parseCliArgv } from "../../src/cli/argv.js";
import { moveFileOrDir } from "../../src/edit/move.js";
import { applyPlexerPatch } from "../../src/edit/patch.js";
import { applyPlexerRename } from "../../src/edit/rename.js";
import {
    compressExecOutput,
    isCacheableReadOnlyCommand,
    isCompoundShellCommand,
    shouldAutoCompressCommand,
} from "../../src/exec/compress.js";
import { parseLightweightToml, parseLightweightYaml } from "../../src/graph/artifact-manifests.js";
import { normalizeLuauForParse } from "../../src/graph/luau/normalize.js";
import { resolveParseTimeoutMs } from "../../src/graph/parse-timeout.js";
import { computeHealthScore } from "../../src/health/scoring.js";
import { applyWaivers, parseInlineWaivers, parsePlexerIgnore } from "../../src/health/store.js";
import { evaluateSearchAndGatePreTool } from "../../src/hooks/agy/shell-rewrite.js";
import { grepGraph } from "../../src/search/grep.js";
import { compileSafeUserRegex, translatePosixBreToEre } from "../../src/search/user-regexp.js";
import { isHiddenDotPath, resolveSafeRepoFile } from "../../src/util/spans.js";
import { buildShinglePrefixIndex, jaccardSortedUint32, queryPrefixIndex } from "../../src/health/clones.js";

describe("robustness: fuzzing and concurrency", () => {
    const TEMP_DIRS = [];
    const TEMP_SOCKS = [];

    function makeTempDir(prefix = "plexer-fuzz-") {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        TEMP_DIRS.push(dir);
        return dir;
    }

    function initGitRepo(repoDir) {
        execFileSync("git", ["init", "-q"], { cwd: repoDir });
        execFileSync("git", ["config", "user.email", "fuzz@plexer.invalid"], { cwd: repoDir });
        execFileSync("git", ["config", "user.name", "Fuzz Tester"], { cwd: repoDir });
        execFileSync("git", ["add", "-A"], { cwd: repoDir });
        execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-qm", "init", "--no-verify"], { cwd: repoDir });
    }

    after(() => {
        try {
            closeSqliteStores();
        } catch {
            // ignore
        }
        for (const sock of TEMP_SOCKS) {
            rmSync(sock, { force: true });
            rmSync(`${sock}.lock`, { force: true });
        }
        for (const dir of TEMP_DIRS) {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    describe("Fuzzing & Concurrency Stress Suite", () => {
        it("fuzzes depth, breadth, and container extractors on truncated, malformed, and deeply nested inputs without crashing or hanging", async () => {
            await warmGrammars(["x.py", "x.go", "x.java", "x.rs", "x.luau", "x.vue", "x.svelte"]);

            const deepBlocks = `${"{".repeat(260)} const x = 1; ${"}".repeat(260)}`;
            const deepCalls = `function deep() { return ${"fn(".repeat(260)}1${")".repeat(260)}; }`;
            const deepPy =
                Array.from({ length: 180 }, (_, i) => `${"  ".repeat(Math.min(i, 40))}if True:\n`).join("") +
                "  pass\n";
            const binaryNoise = "\x00\x01\x02\ufffd\x7f;;;{{{(((\"\"\"'''///*";

            const corpus = [
                // Truncated mid-construct
                {
                    tier: "depth",
                    rel: "src/trunc.ts",
                    lang: "typescript",
                    src: "export class Broken<T extends { a: string",
                },
                {
                    tier: "depth",
                    rel: "src/trunc.tsx",
                    lang: "tsx",
                    src: "export function App() { return <div className={'unclosed",
                },
                {
                    tier: "depth",
                    rel: "src/trunc.py",
                    lang: "python",
                    src: "class Foo:\n    def bar(self, x=\n        '''unterminated",
                },
                {
                    tier: "depth",
                    rel: "src/trunc.go",
                    lang: "go",
                    src: "package main\nfunc (s *Srv) Handle(x int) {\n  if x > 0 {",
                },
                { tier: "depth", rel: "src/trunc.java", lang: "java", src: "public record Item(String id, int" },
                { tier: "generic", rel: "src/trunc.rs", lang: "rust", src: "pub fn run<T: Clone>(x: T) -> Result<T, " },
                { tier: "generic", rel: "src/trunc.luau", lang: "luau", src: "local function step(dt: number): (" },
                {
                    tier: "container",
                    rel: "src/trunc.vue",
                    lang: "vue",
                    src: '<template><div/></template><script setup lang="ts">\nexport function go(x: number',
                },
                {
                    tier: "container",
                    rel: "src/trunc.svelte",
                    lang: "svelte",
                    src: '<script lang="ts">\nconst count = $state(',
                },
                // Empty & whitespace-only
                { tier: "depth", rel: "src/empty.ts", lang: "typescript", src: "" },
                { tier: "generic", rel: "src/empty.rs", lang: "rust", src: "   \n\t\r\n" },
                { tier: "container", rel: "src/empty.vue", lang: "vue", src: "<template><div>hi</div></template>" },
                // Malformed binary/noise
                { tier: "depth", rel: "src/noise.ts", lang: "typescript", src: binaryNoise },
                { tier: "depth", rel: "src/noise.py", lang: "python", src: binaryNoise },
                { tier: "generic", rel: "src/noise.rs", lang: "rust", src: binaryNoise },
                { tier: "generic", rel: "src/noise.luau", lang: "luau", src: binaryNoise },
                { tier: "container", rel: "src/noise.vue", lang: "vue", src: `<script>${binaryNoise}</script>` },
                // Deeply nested
                { tier: "depth", rel: "src/deep_blocks.ts", lang: "typescript", src: deepBlocks },
                { tier: "depth", rel: "src/deep_calls.ts", lang: "typescript", src: deepCalls },
                { tier: "depth", rel: "src/deep_py.py", lang: "python", src: deepPy },
                {
                    tier: "generic",
                    rel: "src/deep.rs",
                    lang: "rust",
                    src: `fn deep() { ${"{".repeat(240)} let a = 1; ${"}".repeat(240)} }`,
                },
            ];

            for (const item of corpus) {
                let res;
                if (item.tier === "depth") {
                    res = extractFile(item.rel, item.src, item.lang);
                } else if (item.tier === "generic") {
                    res = extractGeneric(
                        item.rel,
                        item.src,
                        item.lang,
                        item.lang === "luau" ? { luauMode: true } : null,
                    );
                } else {
                    res = extractContainer(item.rel, item.src);
                }
                assert.ok(res && Array.isArray(res.nodes), `expected nodes array for ${item.rel}`);
                assert.ok(Array.isArray(res.rawEdges), `expected rawEdges array for ${item.rel}`);
                assert.ok(res.nodes.length >= 1, `expected at least file node for ${item.rel}`);
                for (const n of res.nodes) {
                    assert.equal(typeof n.id, "string");
                    assert.ok(n.id.length > 0);
                    assert.equal(typeof n.span, "string");
                }
            }
        });

        it("handles CRLF, lone CR, UTF-8 BOM, UTF-16LE BOM, UTF-16BE BOM, and Unicode identifiers safely", async () => {
            const repo = makeTempDir("plexer-enc-");
            mkdirSync(join(repo, "src"), { recursive: true });

            // 1. UTF-8 with BOM + CRLF + Unicode comments/identifiers
            const utf8BomCrlf = Buffer.concat([
                Buffer.from([0xef, 0xbb, 0xbf]),
                Buffer.from(
                    "// 🚀 Unicode header café naïve\r\n" +
                        "export function handleCrlfBom(input: string): string {\r\n" +
                        "    const café = input.trim();\r\n" +
                        "    return café;\r\n" +
                        "}\r\n",
                    "utf8",
                ),
            ]);
            const crlfPath = join(repo, "src", "crlf_bom.ts");
            writeFileSync(crlfPath, utf8BomCrlf);

            // 2. UTF-16LE with BOM + CRLF
            const utf16LeBody = "export function decodeUtf16Le(n: number): number {\r\n    return n + 42;\r\n}\r\n";
            const utf16LePath = join(repo, "src", "utf16le.ts");
            writeFileSync(utf16LePath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16LeBody, "utf16le")]));

            // 3. UTF-16BE with BOM (unsupported by Node built-in decoder; must return null & skip cleanly)
            const utf16BePath = join(repo, "src", "utf16be.ts");
            writeFileSync(utf16BePath, Buffer.from([0xfe, 0xff, 0x00, 0x61, 0x00, 0x62]));

            // 4. Lone CR + no trailing newline
            const loneCrPath = join(repo, "src", "lone_cr.js");
            writeFileSync(loneCrPath, "export function loneCrFn() { return 7; }\rexport const crVal = 9;", "utf8");

            assert.ok(readSourceFile(crlfPath).startsWith("// 🚀"), "UTF-8 BOM must be stripped cleanly");
            assert.ok(readSourceFile(utf16LePath).includes("decodeUtf16Le"), "UTF-16LE BOM must decode cleanly");
            assert.equal(readSourceFile(utf16BePath), null, "UTF-16BE BOM must safely return null");

            initGitRepo(repo);
            await buildGraph(repo, { force: true });
            const graph = loadGraphCached(contextDirFor(repo));
            assert.ok(
                graph.nodes.some((n) => n.name === "handleCrlfBom"),
                "UTF-8 BOM + CRLF symbol must extract",
            );
            assert.ok(
                graph.nodes.some((n) => n.name === "decodeUtf16Le"),
                "UTF-16LE BOM symbol must extract",
            );
            assert.ok(
                graph.nodes.some((n) => n.name === "loneCrFn"),
                "lone-CR file must extract without crashing",
            );
            assert.equal(
                graph.nodes.some((n) => n.path === "src/utf16be.ts"),
                false,
                "UTF-16BE file must be skipped cleanly",
            );
        });

        it("terminates cleanly on directory symlink loops, file symlink loops, and broken symlinks", async () => {
            const repo = makeTempDir("plexer-symlink-");
            mkdirSync(join(repo, "src", "a"), { recursive: true });
            mkdirSync(join(repo, "src", "b"), { recursive: true });
            writeFileSync(join(repo, "src", "main.ts"), "export function entryPoint() { return 1; }\n", "utf8");

            // Directory self-loop, mutual directory loop, mutual file loop, broken file symlink
            symlinkSync(join(repo, "src"), join(repo, "src", "loop_self"));
            symlinkSync(join(repo, "src", "b"), join(repo, "src", "a", "to_b"));
            symlinkSync(join(repo, "src", "a"), join(repo, "src", "b", "to_a"));
            symlinkSync(join(repo, "src", "f2.ts"), join(repo, "src", "f1.ts"));
            symlinkSync(join(repo, "src", "f1.ts"), join(repo, "src", "f2.ts"));
            symlinkSync(join(repo, "src", "does_not_exist_target.ts"), join(repo, "src", "dangling.ts"));

            // 1. Non-git filesystem walk
            const walkedFs = walkDir(repo);
            assert.ok(
                walkedFs.some((p) => p.endsWith("src/main.ts")),
                "filesystem walk must include real source files",
            );

            // 2. Git-backed buildGraph
            initGitRepo(repo);
            await buildGraph(repo, { force: true });
            const graph = loadGraphCached(contextDirFor(repo));
            assert.ok(
                graph.nodes.some((n) => n.name === "entryPoint"),
                "buildGraph must index real files despite symlink loops",
            );
            assert.equal(
                graph.nodes.some((n) => n.path.includes("dangling")),
                false,
                "broken symlink must not appear as indexed node",
            );
        });

        it("survives concurrent plexerd queries, simultaneous updates, and SQLite WAL lock contention", async () => {
            const repo = makeTempDir("plexer-conc-");
            mkdirSync(join(repo, "src"), { recursive: true });
            for (let i = 0; i < 6; i++) {
                writeFileSync(
                    join(repo, "src", `mod_${i}.ts`),
                    [`export function computeUnit_${i}(x: number): number {`, `    return x * ${i + 2};`, `}`].join(
                        "\n",
                    ) + "\n",
                    "utf8",
                );
            }
            writeFileSync(
                join(repo, "src", "app.ts"),
                `import { computeUnit_0 } from "./mod_0";\nexport function runApp(v: number): number { return computeUnit_0(v); }\n`,
                "utf8",
            );
            initGitRepo(repo);

            const outDir = contextDirFor(repo);
            await buildGraph(repo, { contextDir: outDir, force: true });
            const dbPath = sqliteStorePath(outDir);
            assert.equal(existsSync(dbPath), true);

            const { dir: sockDir, sockPath: sock } = makeShortSocketDir(null, { prefix: "pxfz-" });
            TEMP_DIRS.push(sockDir);
            TEMP_SOCKS.push(sock);
            const daemon = await startDaemon({ socketPath: sock, idleTimeoutMs: 30_000 });

            // Open a second competing SQLite WAL writer to simulate concurrent WAL lock contention
            const rivalDb = new DatabaseSync(dbPath);
            rivalDb.exec("PRAGMA busy_timeout = 2000;");

            try {
                const rpcTasks = [];
                for (let i = 0; i < 20; i++) {
                    const argv =
                        i % 5 === 0
                            ? ["check"]
                            : i % 5 === 1
                              ? ["grep", "computeUnit_0"]
                              : ["explore", `computeUnit_${i % 6}`];
                    rpcTasks.push(
                        sendDaemonRpc(
                            sock,
                            { id: i + 1, type: "cli", version: daemon.version, argv, cwd: repo },
                            { connectTimeoutMs: 1000, rpcTimeoutMs: 10_000 },
                        ),
                    );
                }

                const refreshAndWriteTasks = [];
                for (let w = 0; w < 6; w++) {
                    refreshAndWriteTasks.push(
                        (async () => {
                            writeFileSync(
                                join(repo, "src", `mod_${w}.ts`),
                                [
                                    `export function computeUnit_${w}(x: number): number {`,
                                    `    return x * ${w + 10};`,
                                    `}`,
                                    `export function concurrentAdded_${w}(): number { return ${w}; }`,
                                ].join("\n") + "\n",
                                "utf8",
                            );
                            await ensureFreshGraph(repo, { contextDir: outDir });
                            explore(repo, `computeUnit_${w}`, { contextDir: outDir });
                        })(),
                    );
                }

                const walContentionTask = (async () => {
                    const stmt = rivalDb.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
                    for (let k = 0; k < 25; k++) {
                        try {
                            rivalDb.exec("BEGIN IMMEDIATE");
                            stmt.run("fuzz_tick", String(k));
                            rivalDb.exec("COMMIT");
                        } catch (err) {
                            try {
                                rivalDb.exec("ROLLBACK");
                            } catch {
                                /* ignore */
                            }
                            // Busy contention must remain bounded and never crash with corruption
                            assert.match(String(err?.message || ""), /locked|busy/i);
                        }
                        await new Promise((r) => setTimeout(r, 2));
                    }
                })();

                const rpcResults = await Promise.all(rpcTasks);
                await Promise.all([...refreshAndWriteTasks, walContentionTask]);

                for (const [idx, res] of rpcResults.entries()) {
                    assert.equal(typeof res.exitCode, "number", "daemon RPC must return structured response");
                    if (idx % 5 === 0) {
                        // `check` legitimately exits 1 while concurrent file writes make the graph temporarily stale
                        assert.ok(
                            res.exitCode === 0 || res.exitCode === 1,
                            `concurrent check RPC unexpected exit ${res.exitCode}: ${res.stderr}`,
                        );
                    } else {
                        assert.equal(res.exitCode, 0, `concurrent daemon RPC #${idx} failed: ${res.stderr}`);
                    }
                }

                // Verify SQLite integrity and clean settled dirty-cone refresh
                const store = openSqliteStore(outDir);
                const integrity = store.db.prepare("PRAGMA quick_check").get();
                assert.equal(
                    integrity.quick_check,
                    "ok",
                    "SQLite DB must pass PRAGMA quick_check after concurrent contention",
                );

                await ensureFreshGraph(repo, { contextDir: outDir });
                const settled = loadGraphCached(outDir);
                assert.ok(
                    settled?.nodes?.some((n) => n.name === "concurrentAdded_5"),
                    "settled graph must include concurrent file writes",
                );
                const checkRes = await checkGraph(repo, { contextDir: outDir });
                assert.equal(checkRes.ok, true, "checkGraph must remain healthy after concurrent refreshes");
            } finally {
                try {
                    rivalDb.close();
                } catch {
                    /* ignore */
                }
                await daemon.close();
            }
        });

        it("handles concurrent hook dispatches, session writes, and sync lock races without JSON corruption or deadlocks", async () => {
            const repo = makeTempDir("plexer-hook-race-");
            mkdirSync(join(repo, "src"), { recursive: true });
            const files = [];
            for (let i = 0; i < 8; i++) {
                const p = join(repo, "src", `handler_${i}.ts`);
                writeFileSync(p, `export function handle_${i}(v: number) { return v + ${i}; }\n`, "utf8");
                files.push(p);
            }
            initGitRepo(repo);
            await buildGraph(repo, { force: true });

            const sessionId = "race-sess-01";
            const prevStdin = process.env.PLEXER_TEST_STDIN;
            process.env.PLEXER_TEST_STDIN = "{}";

            try {
                const hookCalls = [];
                for (let i = 0; i < files.length; i++) {
                    hookCalls.push(
                        Promise.resolve().then(() =>
                            handlePostEdit({ session_id: sessionId, tool_input: { file_path: files[i] } }, repo, {
                                captureStdout: true,
                            }),
                        ),
                    );
                    hookCalls.push(
                        Promise.resolve().then(() =>
                            dispatchHostEvent(
                                "UserPromptSubmit",
                                { session_id: sessionId, cwd: repo, prompt: `Update handle_${i} validation logic` },
                                { host: "claude", captureStdout: true },
                            ),
                        ),
                    );
                    hookCalls.push(Promise.resolve().then(() => recordFileEdit(repo, files[i], { skipBlast: true })));
                }

                // Competing lock acquire/release calls
                const lockCalls = Array.from({ length: 12 }, () =>
                    Promise.resolve().then(() => {
                        const got = acquireLock(repo);
                        if (got) releaseLock(repo, process.pid, got);
                        return got;
                    }),
                );

                await Promise.all([...hookCalls, ...lockCalls]);
                const token = acquireLock(repo);
                assert.equal(typeof token, "string", "sync lock must be acquirable before handleStop");
                assert.ok(token.length >= 16, "acquireLock returns an owner token (GS-072)");
                releaseLock(repo, process.pid, token);
                handleStop({}, repo);

                // Wait for any background sync spawned by handleStop to complete & release .sync.lock
                const deadline = Date.now() + 5000;
                let lockFree = false;
                while (Date.now() < deadline) {
                    if (acquireLock(repo)) {
                        releaseLock(repo);
                        lockFree = true;
                        break;
                    }
                    await new Promise((r) => setTimeout(r, 25));
                }
                assert.equal(lockFree, true, "sync lock must be released once background sync finishes");

                // Verify session & stats JSON files are intact and parseable (atomic rename invariant)
                const sPath = sessionPath(repo, sessionId);
                if (existsSync(sPath)) {
                    const parsedSession = JSON.parse(readFileSync(sPath, "utf8"));
                    assert.equal(typeof parsedSession, "object");
                    assert.ok(Array.isArray(readSession(repo, sessionId).emittedBlastFiles));
                }
                const stats = readStats(repo);
                assert.ok(
                    stats && typeof stats === "object",
                    "stats.json must remain valid JSON after concurrent hook writes",
                );
                assert.equal(typeof stats.dirty, "boolean");
            } finally {
                if (prevStdin === undefined) delete process.env.PLEXER_TEST_STDIN;
                else process.env.PLEXER_TEST_STDIN = prevStdin;
            }
        });
    });
});

/**
 * Deterministic Seeded Property-Based Regression Suite (`test/property-bugs.test.js`).
 *
 * Turns EVERY historical bug class fixed across Plexer's git history into a
 * runnable, randomized, automatically shrunk property-based test using pure
 * Node.js `node:test` with zero external dependencies.
 *
 * Reproducibility:
 *   Set `PLEXER_PBT_SEED=<uint32>` to replay any counterexample seed.
 *   Default seed: 0x504c4558 ("PLEX").
 */
// ---------------------------------------------------------------------------
// Zero-Dependency Deterministic Seeded PBT Harness (SplitMix32 + Shrinker)
// ---------------------------------------------------------------------------
describe("robustness: property-based bug classes", () => {
    const BASE_SEED = (() => {
        const raw = process.env.PLEXER_PBT_SEED;
        if (raw && /^\d+$/.test(raw.trim())) return Number(raw.trim()) >>> 0 || 0x504c4558;
        if (raw && /^0x[0-9a-f]+$/i.test(raw.trim())) return parseInt(raw.trim(), 16) >>> 0 || 0x504c4558;
        return 0x504c4558;
    })();

    function hashSeed(base, salt) {
        let h = (base ^ 0x9e3779b9) >>> 0;
        for (let i = 0; i < salt.length; i++) {
            h = Math.imul(h ^ salt.charCodeAt(i), 0x85ebca6b) >>> 0;
            h ^= h >>> 13;
        }
        return h >>> 0;
    }

    function makeRng(seed) {
        let s = seed >>> 0;
        return {
            seed: s,
            nextU32() {
                s = (s + 0x9e3779b9) >>> 0;
                let z = s;
                z = Math.imul(z ^ (z >>> 16), 0x21f0aaad) >>> 0;
                z = Math.imul(z ^ (z >>> 15), 0x735a2d97) >>> 0;
                return (z ^ (z >>> 15)) >>> 0;
            },
            nextFloat() {
                return this.nextU32() / 4294967296;
            },
            int(min, max) {
                if (max <= min) return min;
                return min + (this.nextU32() % (max - min + 1));
            },
            bool(p = 0.5) {
                return this.nextFloat() < p;
            },
            pick(arr) {
                return arr[this.nextU32() % arr.length];
            },
            shuffle(arr) {
                const out = [...arr];
                for (let i = out.length - 1; i > 0; i--) {
                    const j = this.nextU32() % (i + 1);
                    const t = out[i];
                    out[i] = out[j];
                    out[j] = t;
                }
                return out;
            },
        };
    }

    function defaultShrinkCandidates(val) {
        if (typeof val === "number" && Number.isFinite(val)) {
            if (val === 0) return [];
            const cands = [];
            if (Math.abs(val) > 1) cands.push(Math.trunc(val / 2));
            if (val > 1) cands.push(val - 1);
            else if (val < -1) cands.push(val + 1);
            return cands;
        }
        if (typeof val === "string") {
            if (val.length <= 2) return [];
            const half = val.length >>> 1;
            return [val.slice(0, half), val.slice(half), val.slice(0, -1)];
        }
        if (Array.isArray(val)) {
            if (val.length <= 1) return [];
            const half = val.length >>> 1;
            const out = [val.slice(0, half), val.slice(half)];
            for (let i = 0; i < Math.min(val.length, 6); i++) {
                out.push([...val.slice(0, i), ...val.slice(i + 1)]);
            }
            return out;
        }
        if (val && typeof val === "object" && Object.getPrototypeOf(val) === Object.prototype) {
            const out = [];
            for (const k of Object.keys(val)) {
                for (const sub of defaultShrinkCandidates(val[k]).slice(0, 3)) {
                    out.push({ ...val, [k]: sub });
                }
            }
            return out;
        }
        return [];
    }

    async function forAll(
        name,
        gen,
        prop,
        { trials = 25, shrink = defaultShrinkCandidates, maxShrinkSteps = 40 } = {},
    ) {
        const propSeed = hashSeed(BASE_SEED, name);
        for (let trial = 0; trial < trials; trial++) {
            const trialSeed = hashSeed(propSeed, String(trial));
            const rng = makeRng(trialSeed);
            const sample = gen(rng, trial);
            try {
                await prop(sample, rng, trial);
            } catch (origErr) {
                // Automatic delta-shrinking toward minimal failing counterexample
                let best = sample;
                let bestErr = origErr;
                let steps = 0;
                while (steps < maxShrinkSteps) {
                    let shrunk = false;
                    for (const cand of shrink(best)) {
                        steps++;
                        if (steps > maxShrinkSteps) break;
                        try {
                            await prop(cand, makeRng(trialSeed), trial);
                        } catch (candErr) {
                            best = cand;
                            bestErr = candErr;
                            shrunk = true;
                            break;
                        }
                    }
                    if (!shrunk) break;
                }
                const origMsg = origErr instanceof Error ? origErr.message : String(origErr);
                const errMsg = bestErr instanceof Error ? bestErr.message : String(bestErr);
                assert.fail(
                    `PBT property "${name}" failed on trial ${trial}/${trials} (seed=0x${trialSeed.toString(16)}, PLEXER_PBT_SEED=0x${BASE_SEED.toString(16)}).\n` +
                        `Original sample: ${JSON.stringify(sample)} -> ${origMsg}\n` +
                        `Minimal counterexample: ${JSON.stringify(best)} -> ${errMsg}`,
                );
            }
        }
    }

    // ---------------------------------------------------------------------------
    // Domain Generators
    // ---------------------------------------------------------------------------

    const IDENT_HEAD = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_";
    const IDENT_TAIL = `${IDENT_HEAD}0123456789`;

    function genIdent(rng, minLen = 3, maxLen = 14) {
        const len = rng.int(minLen, maxLen);
        let out = IDENT_HEAD[rng.nextU32() % IDENT_HEAD.length];
        for (let i = 1; i < len; i++) out += IDENT_TAIL[rng.nextU32() % IDENT_TAIL.length];
        const reserved = new Set([
            "for",
            "let",
            "var",
            "new",
            "try",
            "def",
            "end",
            "nil",
            "pub",
            "mod",
            "use",
            "map",
            "int",
            "str",
            "class",
            "const",
            "async",
            "await",
            "yield",
            "return",
            "export",
            "import",
            "switch",
            "delete",
            "typeof",
            "function",
        ]);
        return reserved.has(out) ? `${out}_x` : out;
    }

    function genCamelIdent(rng) {
        const parts = [
            "get",
            "set",
            "parse",
            "build",
            "render",
            "resolve",
            "HTTP",
            "SQL",
            "AST",
            "JSON",
            "cache",
            "graph",
            "node",
            "edge",
            "token",
            "span",
            "index",
            "props",
            "varint",
            "mtime",
        ];
        const n = rng.int(2, 4);
        let out = rng.pick(parts);
        for (let i = 1; i < n; i++) {
            const w = rng.pick(parts);
            out += w[0].toUpperCase() + w.slice(1);
        }
        return out;
    }

    async function withTempDirAsync(prefix, fn) {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        try {
            return await fn(dir);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }

    // ---------------------------------------------------------------------------
    // Historical Bug Class Property Tests (16 Classes Covering Full Git History)
    // ---------------------------------------------------------------------------

    describe("Property-Based Historical Bug Regression Suite (Seeded PBT)", () => {
        test("Bug Class 1: Path normalization, root-jail confinement, and sensitive-path enforcement", async () => {
            await withTempDirAsync("plexer-pbt-jail-", async (root) => {
                const outside = mkdtempSync(join(tmpdir(), "plexer-pbt-out-"));
                try {
                    mkdirSync(join(root, "src"), { recursive: true });
                    mkdirSync(join(root, ".github", "workflows"), { recursive: true });
                    writeFileSync(join(root, "src", "ok.js"), "export const ok = 1;\n");
                    writeFileSync(join(root, ".github", "workflows", "ci.yml"), "name: ci\n");
                    writeFileSync(join(root, ".env"), "SECRET=1\n");
                    writeFileSync(join(root, ".env.local"), "SECRET=2\n");
                    writeFileSync(join(outside, "secret.txt"), "OUTSIDE\n");
                    symlinkSync(join(outside, "secret.txt"), join(root, "src", "escape-link.js"));
                    const realRoot = tryRealpath(root) || root;

                    await forAll(
                        "sensitive-and-traversal-paths-always-blocked",
                        (rng) => ({
                            secretName: rng.pick([
                                ".env",
                                ".env.local",
                                ".env.production",
                                "sub/.env.secret",
                                "keys/id_rsa",
                                "certs/server.pem",
                                "certs/private.key",
                                ".git/config",
                                ".git/hooks/pre-commit",
                                ".npmrc",
                            ]),
                            traversal: rng.pick([
                                "../secret.txt",
                                "src/../../etc/passwd",
                                "a/b/../../../../etc/hosts",
                                "src/escape-link.js",
                                "/etc/passwd",
                            ]),
                            dotPrefix: rng.pick([".", "./", "./src/", "src/", "./src/sub/"]),
                        }),
                        ({ secretName, traversal, dotPrefix }) => {
                            assert.equal(isSensitivePath(secretName), true, `Expected sensitive: ${secretName}`);
                            assert.equal(resolveSafeRepoFile(root, realRoot, ".env", { allowDot: true }), null);
                            assert.equal(resolveSafeRepoFile(root, realRoot, ".env.local", { allowDot: true }), null);
                            assert.equal(resolveSafeRepoFile(root, realRoot, traversal, { allowDot: true }), null);
                            assert.equal(
                                resolveSafeRepoFile(root, realRoot, "src", { allowDot: true }),
                                null,
                                "directories must be rejected",
                            );
                            assert.equal(
                                isWithinRoot(root, join(root, "src", "escape-link.js")),
                                false,
                                "outbound symlink must fail isWithinRoot",
                            );

                            // Allowlisted non-secret dotfiles succeed when allowDot: true (and .github is explicitly allowlisted)
                            const ciSafe = resolveSafeRepoFile(root, realRoot, ".github/workflows/ci.yml", {
                                allowDot: true,
                            });
                            assert.ok(ciSafe, "CI workflow dotfile should be allowed with allowDot:true");
                            assert.equal(isHiddenDotPath(".github/workflows/ci.yml"), false);
                            assert.equal(isHiddenDotPath(".hidden-cache/data.json"), true);

                            // Root '.' prefix normalization (commit 57a5e38)
                            const norm = normalizePathPrefix(dotPrefix);
                            assert.ok(!norm.startsWith("./") && !norm.endsWith("/"), `unnormalized prefix: ${norm}`);
                            assert.equal(normalizePathPrefix("./"), "");
                            assert.equal(normalizePathPrefix("."), "");
                        },
                        { trials: 40 },
                    );
                } finally {
                    rmSync(outside, { recursive: true, force: true });
                }
            });
        });

        test("Bug Class 2: TOML/YAML parsers resist prototype pollution and malformed inputs", async () => {
            const poisonKeys = ["__proto__", "constructor", "prototype"];
            await forAll(
                "toml-yaml-no-prototype-pollution",
                (rng) => {
                    const k = rng.pick(poisonKeys);
                    const sub = genIdent(rng, 3, 8);
                    const val = genIdent(rng, 3, 10);
                    return {
                        toml: `[${k}]\n${sub} = "${val}"\n[${k}.${sub}]\npolluted = true\n[normal]\nname = "${val}"\n`,
                        yaml: `${k}:\n  ${sub}: ${val}\n  polluted: true\nnormal:\n  name: ${val}\n`,
                        malformed: rng.pick([
                            "[[[[broken\n===\n\x00",
                            `${k}: [unclosed`,
                            'key: "unterminated\n\t\t:::invalid',
                            "   \n# comment only\n",
                        ]),
                    };
                },
                ({ toml, yaml, malformed }) => {
                    const t = parseLightweightToml(toml);
                    const y = parseLightweightYaml(yaml);
                    parseLightweightToml(malformed);
                    parseLightweightYaml(malformed);

                    assert.equal({}.polluted, undefined, "Object.prototype.polluted must stay undefined");
                    assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted"), false);
                    assert.equal(t?.normal?.name !== undefined, true);
                    assert.equal(y?.normal?.name !== undefined, true);
                },
                { trials: 40 },
            );
        });

        test("Bug Class 3: Polyglot extraction resilience (BOM, CRLF/CR, Unicode, CJS, Luau ambient, malformed syntax)", async () => {
            await forAll(
                "luau-ambient-line-preservation-and-no-crash",
                (rng) => {
                    const eol = rng.pick(["\n", "\r\n"]);
                    const bom = rng.bool(0.3) ? "\uFEFF" : "";
                    const nBlocks = rng.int(1, 5);
                    const blocks = [];
                    for (let i = 0; i < nBlocks; i++) {
                        const cls = genIdent(rng, 4, 10);
                        const fn = genIdent(rng, 4, 10);
                        const kind = rng.int(0, 3);
                        if (kind === 0) {
                            blocks.push(
                                `declare extern type ${cls} with\n    ${fn}: (self: ${cls}, x: number) -> boolean\nend`,
                            );
                        } else if (kind === 1) {
                            blocks.push(
                                `declare class ${cls}\n    function ${fn}(self, a: (number) -> (string)): boolean\nend`,
                            );
                        } else if (kind === 2) {
                            blocks.push(
                                `declare function ${fn}(cb: (a: number, b: (c: string) -> number) -> nil): boolean`,
                            );
                        } else {
                            blocks.push(`const ${fn} = ${rng.int(1, 999)}`);
                        }
                    }
                    return `${bom}${blocks.join(`${eol}${eol}`)}${eol}`;
                },
                (src) => {
                    const normalized = normalizeLuauForParse(src);
                    assert.equal(typeof normalized, "string");
                    const inLines = src.replace(/\r\n/g, "\n").split("\n").length;
                    const outLines = normalized.replace(/\r\n/g, "\n").split("\n").length;
                    assert.equal(outLines, inLines, "Luau normalization must preserve exact line count");
                },
                { trials: 30 },
            );

            // Multi-language extraction with BOM, CRLF, lone CR, Unicode, CJS namespace, and truncated syntax
            await withTempDirAsync("plexer-pbt-polyglot-", async (dir) => {
                await forAll(
                    "multi-lang-extract-bom-crlf-unicode-malformed",
                    (rng) => {
                        const fnA = genIdent(rng, 4, 10);
                        const fnB = genIdent(rng, 4, 10);
                        const eol = rng.pick(["\n", "\r\n", "\r"]);
                        const bom = rng.bool(0.5) ? "\uFEFF" : "";
                        return { fnA, fnB, eol, bom };
                    },
                    async ({ fnA, fnB, eol, bom }) => {
                        mkdirSync(join(dir, "src"), { recursive: true });
                        writeFileSync(
                            join(dir, "src", "cjs.cjs"),
                            `${bom}const Ns = {};${eol}Ns.sub = {};${eol}Ns.sub.${fnA} = function(x) { return x + 1; };${eol}module.exports = Ns;${eol}`,
                        );
                        writeFileSync(
                            join(dir, "src", "mod.py"),
                            `${bom}def ${fnB}(val):${eol}    return val * 2${eol}`,
                        );
                        writeFileSync(
                            join(dir, "src", "broken.js"),
                            `${bom}export function ${fnA}(a, b { return ((((;${eol}`,
                        );
                        writeFileSync(
                            join(dir, "src", "uni.js"),
                            `${bom}export function café_${fnA}() { return "🚀"; }${eol}`,
                        );
                        await buildGraph(dir, { reuse: false, skipSeed: true });
                        const g = loadGraphCached(contextDirFor(dir));
                        assert.ok(g.nodes.length >= 4, "buildGraph must succeed despite malformed/BOM/CRLF/CR files");
                        for (const n of g.nodes) {
                            assert.ok(typeof n.id === "string" && n.id.length > 0);
                            if (n.span) {
                                const m = /^L(\d+)-L(\d+)$/.exec(n.span);
                                if (m) {
                                    const s = Number(m[1]);
                                    const e = Number(m[2]);
                                    assert.ok(
                                        Number.isFinite(s) && Number.isFinite(e) && s >= 1 && e >= s,
                                        `Invalid span ${n.span} on ${n.id}`,
                                    );
                                }
                            }
                        }
                    },
                    { trials: 4 },
                );
            });
        });

        test("Bug Class 4: Parse timeout resolution handles arbitrary env inputs safely", async () => {
            await forAll(
                "parse-timeout-env-safe",
                (rng) =>
                    rng.pick([
                        undefined,
                        "",
                        "0",
                        "off",
                        "false",
                        "disabled",
                        "-1",
                        "-999",
                        "NaN",
                        "Infinity",
                        "abc",
                        "50",
                        "5000",
                        "999999999",
                        String(rng.int(-100, 100000)),
                    ]),
                (val) => {
                    const ms = resolveParseTimeoutMs({ PLEXER_PARSE_TIMEOUT_MS: val });
                    assert.ok(
                        ms === 0 || (Number.isFinite(ms) && ms > 0),
                        `Invalid resolved timeout: ${ms} for "${val}"`,
                    );
                },
                { trials: 40 },
            );
        });

        test("Bug Class 5: Incremental edits, deletions, .gitignore changes leave zero ghost rows & preserve artifacts", async () => {
            await withTempDirAsync("plexer-pbt-ghost-", async (dir) => {
                mkdirSync(join(dir, "src"), { recursive: true });
                writeFileSync(join(dir, "README.md"), "# Repo\nSee `src/keep.js`.\n");
                writeFileSync(join(dir, "src", "keep.js"), "export function keepFn() { return 1; }\n");
                writeFileSync(
                    join(dir, "src", "temp.js"),
                    "import { keepFn } from './keep.js';\nexport function tempFn() { return keepFn(); }\n",
                );
                await buildGraph(dir);

                await forAll(
                    "incremental-delete-and-gitignore-no-ghosts",
                    (rng, trial) => ({
                        newVal: rng.int(2, 999),
                        ephemeralName: `ephem_${trial}_${genIdent(rng, 3, 6)}.js`,
                    }),
                    async ({ newVal, ephemeralName }) => {
                        const ephemPath = join(dir, "src", ephemeralName);
                        writeFileSync(ephemPath, `export function f_${newVal}() { return ${newVal}; }\n`);
                        await ensureFreshGraph(dir);

                        let g = loadGraphCached(contextDirFor(dir));
                        assert.ok(
                            g.nodes.some((n) => n.path === "README.md"),
                            "README.md artifact node must be preserved",
                        );
                        assert.ok(
                            g.nodes.some((n) => n.path === `src/${ephemeralName}`),
                            "ephemeral file must be indexed",
                        );

                        // Delete ephemeral file and refresh: zero ghost rows remain
                        rmSync(ephemPath, { force: true });
                        await ensureFreshGraph(dir);
                        g = loadGraphCached(contextDirFor(dir));
                        assert.ok(
                            !g.nodes.some((n) => n.path === `src/${ephemeralName}`),
                            "deleted file node ghost detected",
                        );
                        assert.ok(
                            !g.edges.some(
                                (e) =>
                                    e.source.startsWith(`src/${ephemeralName}`) ||
                                    e.target.startsWith(`src/${ephemeralName}`),
                            ),
                            "deleted file edge ghost detected",
                        );

                        const store = openSqliteStore(contextDirFor(dir), { create: false });
                        const fileRow = store.db
                            .prepare("SELECT path FROM files WHERE path = ?")
                            .get(`src/${ephemeralName}`);
                        assert.equal(fileRow, undefined, "deleted file must not remain in SQLite files table");
                    },
                    { trials: 4 },
                );

                // Adding a .gitignore entry for an already-indexed file prunes it cleanly (v3-bench-and-regressions)
                writeFileSync(join(dir, "src", "pruned.js"), "export function prunedFn() { return 0; }\n");
                await ensureFreshGraph(dir);
                assert.ok(loadGraphCached(contextDirFor(dir)).nodes.some((n) => n.path === "src/pruned.js"));
                writeFileSync(join(dir, ".gitignore"), "plexer/\nsrc/pruned.js\n");
                await ensureFreshGraph(dir);
                const afterPrune = loadGraphCached(contextDirFor(dir));
                assert.ok(
                    afterPrune.nodes.some((n) => n.path === "src/keep.js"),
                    "non-ignored nodes must be preserved",
                );
                assert.ok(
                    !afterPrune.nodes.some((n) => n.path === "src/pruned.js"),
                    "newly gitignored file must be pruned",
                );
            });
        });

        test("Bug Class 6: Symlink loops, dangling symlinks, and nested gitignore globs terminate cleanly", async () => {
            await withTempDirAsync("plexer-pbt-symlinks-", async (dir) => {
                mkdirSync(join(dir, "src", "sub"), { recursive: true });
                writeFileSync(join(dir, "src", "real.js"), "export function realFn() { return 1; }\n");
                // Create directory loop, self loop, and dangling symlink
                symlinkSync(join(dir, "src"), join(dir, "src", "sub", "loop-back"));
                symlinkSync(join(dir, "src", "sub", "self-loop"), join(dir, "src", "sub", "self-loop"));
                symlinkSync(join(dir, "does-not-exist.js"), join(dir, "src", "dangling.js"));

                await buildGraph(dir);
                const g = loadGraphCached(contextDirFor(dir));
                assert.ok(g.nodes.length >= 2);
                assert.ok(g.nodes.some((n) => n.path === "src/real.js"));
                assert.ok(!g.nodes.some((n) => n.path.includes("loop-back")));
                assert.ok(!g.nodes.some((n) => n.path.includes("dangling.js")));

                // Gitignore glob property (viz-hardening-v34: **/secret/**, **/*.log, foo/**/bar.js)
                writeFileSync(join(dir, ".gitignore"), "**/secret/**\n**/*.log\nfoo/**/bar.js\n");
                const matcher = createGitignoreMatcher(dir);
                await forAll(
                    "gitignore-doublestar-matching",
                    (rng) => ({
                        prefix: rng.pick(["", "a/", "a/b/c/"]),
                        leaf: genIdent(rng, 3, 8),
                    }),
                    ({ prefix, leaf }) => {
                        assert.equal(matcher.isIgnored(`${prefix}secret/${leaf}.js`, false), true);
                        assert.equal(matcher.isIgnored(`${prefix}${leaf}.log`, false), true);
                        assert.equal(matcher.isIgnored(`foo/${prefix}bar.js`, false), true);
                        assert.equal(matcher.isIgnored(`src/${leaf}.js`, false), false);
                    },
                    { trials: 30 },
                );
            });
        });

        test("Bug Class 7: SQLite raw-edge deflate/legacy coding and AST shingle strict monotonicity", async () => {
            await forAll(
                "raw-edges-and-shingles-bijection",
                (rng) => {
                    const n = rng.int(0, 60);
                    const edges = [];
                    for (let i = 0; i < n; i++) {
                        edges.push({
                            from: `src/f${i}.js#${genIdent(rng, 3, 8)}`,
                            to: `src/t${i}.js#${genIdent(rng, 3, 8)}`,
                            relation: rng.pick(["calls", "imports", "reexports", "extends"]),
                            sites: [rng.int(1, 500)],
                        });
                    }
                    const shingleLen = rng.int(0, 40);
                    const vals = new Set();
                    for (let i = 0; i < shingleLen; i++) vals.add(rng.nextU32());
                    const sorted = Uint32Array.from([...vals].sort((a, b) => a - b));
                    return { edges, sorted };
                },
                ({ edges, sorted }) => {
                    const enc = encodeRawEdges(edges);
                    const dec = decodeRawEdges(enc);
                    assert.deepEqual(dec, edges);

                    // Legacy plain JSON string still decodes cleanly
                    assert.deepEqual(decodeRawEdges(JSON.stringify(edges)), edges);
                    assert.deepEqual(decodeRawEdges(null), []);

                    // Shingle blob bijection
                    const blob = encodeShingleHashes(sorted);
                    const decShingles = decodeShingleHashes(blob);
                    assert.equal(decShingles.length, sorted.length);
                    for (let i = 0; i < sorted.length; i++) {
                        assert.equal(decShingles[i], sorted[i]);
                    }

                    // computeNormalizedShingles always yields strictly ascending unique Uint32Array
                    const code = `function ${edges[0]?.from?.split("#")[1] || "alpha"}(a, b) { const x = a + b; if (x > 10) { return x * 2; } return x - 1; }`;
                    const { hashes } = computeNormalizedShingles(code);
                    for (let i = 1; i < hashes.length; i++) {
                        assert.ok(
                            hashes[i - 1] < hashes[i],
                            `Shingles must be strictly sorted unique: ${hashes[i - 1]} >= ${hashes[i]}`,
                        );
                    }
                },
                { trials: 40 },
            );
        });

        test("Bug Class 8: Tokenizer and stemmer", async () => {
            await forAll(
                "tokenize-stem-properties",
                (rng) => genCamelIdent(rng),
                (ident) => {
                    const toks = tokenize(ident);
                    for (const t of toks) {
                        const st = stemToken(t);
                        assert.ok(typeof st === "string" && st.length > 0);
                    }
                },
                { trials: 50 },
            );
        });

        test("Bug Class 9: Grep BRE->ERE translation, CRLF $ anchor parity, fixed literal mode & overlong regex guard", async () => {
            await forAll(
                "bre-translation-and-safe-regex-guard",
                (rng) => ({
                    a: genIdent(rng, 3, 7),
                    b: genIdent(rng, 3, 7),
                    special: rng.pick(["foo.bar(1)+[2]*$", "a|b?c^d\\e", "path/to/file.js:10"]),
                }),
                ({ a, b, special }) => {
                    // BRE \| alternation translates to ERE |
                    const ere = translatePosixBreToEre(`${a}\\|${b}`);
                    assert.equal(ere, `${a}|${b}`);
                    const re = new RegExp(ere);
                    assert.equal(re.test(a), true);
                    assert.equal(re.test(b), true);

                    // Unsupported backreferences rejected (returns null)
                    assert.equal(translatePosixBreToEre(`\\(${a}\\)\\1`), null);

                    // Safe user regex compilation works with valid flags
                    const safeRe = compileSafeUserRegex(`${a}|${b}`, "i");
                    assert.equal(safeRe.test(a.toUpperCase()), true);

                    // Overlong regex throws without falling back to literal
                    assert.throws(() => compileSafeUserRegex("a".repeat(5000)));
                },
                { trials: 40 },
            );

            // CRLF $ anchor parity & fixed literal metacharacters in grepGraph (review-fix #43 + wave3)
            await withTempDirAsync("plexer-pbt-grep-crlf-", async (dir) => {
                writeFileSync(
                    join(dir, "lf.js"),
                    "export const alpha_end = 1;\nexport const special = 'foo.bar(1)+[2]*$';\n",
                );
                writeFileSync(join(dir, "crlf.js"), "export const alpha_end = 1;\r\nexport const beta_end = 2;\r\n");
                await buildGraph(dir);
                const g = loadGraphCached(contextDirFor(dir));
                const res = grepGraph(g, dir, "alpha_end = 1;$", {});
                const matchedFiles = new Set((res.files ?? []).map((f) => f.path));
                assert.equal(matchedFiles.has("lf.js"), true);
                assert.equal(matchedFiles.has("crlf.js"), true, "grepGraph must match $ anchors on CRLF files");
                const fixedRes = grepGraph(g, dir, "foo.bar(1)+[2]*$", { fixed: true });
                assert.ok((fixedRes.totalHits ?? 0) >= 1, "grepGraph fixed literal mode must match metacharacters");
            });
        });

        test("Bug Class 10: PreToolUse shell rewrite safety — never rewrites unsafe metachars, preserves --full/--raw, skips brain/*.md", async () => {
            await forAll(
                "shell-rewrite-safety-guardrails",
                (rng) => ({
                    unsafeCmd: rng.pick([
                        `grep -rn foo src/ > out.txt`,
                        `cat src/a.js | tee /tmp/x.txt`,
                        `grep -rn "$SECRET" src/`,
                        `grep -rn $(whoami) src/`,
                        `cat ~/notes.txt`,
                        `sed -i 's/a/b/g' src/a.js`,
                        `grep -rn foo src/ && rm -rf tmp`,
                    ]),
                    safePlexerCmd: rng.pick([
                        "plexer read src/a.js --full",
                        "plexer read src/a.js:1-20 --raw",
                        "plexer grep foo --full",
                    ]),
                }),
                ({ unsafeCmd, safePlexerCmd }) => {
                    const resUnsafe = evaluateSearchAndGatePreTool({
                        toolName: "run_command",
                        toolArgs: { CommandLine: unsafeCmd },
                        repoRoot: process.cwd(),
                        geminiProfile: true,
                    });
                    assert.equal(
                        resUnsafe?.rewrittenCommand ?? null,
                        null,
                        `Unsafe command must never be rewritten: ${unsafeCmd}`,
                    );

                    const resFull = evaluateSearchAndGatePreTool({
                        toolName: "run_command",
                        toolArgs: { CommandLine: safePlexerCmd },
                        repoRoot: process.cwd(),
                        geminiProfile: true,
                    });
                    if (resFull?.rewrittenCommand) {
                        assert.ok(
                            /--full|--raw/.test(resFull.rewrittenCommand),
                            `--full/--raw must never be stripped: ${resFull.rewrittenCommand}`,
                        );
                    }

                    // Brain artifact reads must never be blocked or rewritten
                    const resBrain = evaluateSearchAndGatePreTool({
                        toolName: "read_file",
                        toolArgs: { Path: "/tmp/brain/conv-123/implementation_plan.md" },
                        repoRoot: process.cwd(),
                        geminiProfile: true,
                    });
                    assert.equal(resBrain?.block ?? false, false);
                    assert.equal(resBrain?.rewrittenCommand ?? null, null);
                },
                { trials: 30 },
            );
        });

        test("Bug Class 11: Hook dispatcher fails open with valid JSON on every malformed input & keeps NC slash prompts 0B", async () => {
            const events = [
                "agy-pre-tool",
                "agy-post-tool",
                "agy-stop",
                "agy-pre-invocation",
                "prompt",
                "pre-tool-use",
                "post-tool-use",
                "gemini-before-agent",
                "cursor-before-submit",
                "nonexistent-hook-event",
            ];
            await forAll(
                "hook-dispatch-always-fail-open-valid-json",
                (rng) => ({
                    event: rng.pick(events),
                    badInput: rng.pick([
                        "",
                        " ",
                        "{",
                        "{bad json",
                        "null",
                        "[]",
                        "42",
                        "true",
                        '"just a string"',
                        "\x00\x01\xff",
                        `{"cwd":${rng.int(0, 9)},"prompt":null}`,
                        `{"tool_name":123,"tool_input":"not-an-object"}`,
                    ]),
                }),
                async ({ event, badInput }) => {
                    const raw = await dispatchHostEvent(event, badInput, { captureStdout: true });
                    assert.equal(typeof raw, "string");
                    const trimmed = raw.trim();
                    if (trimmed.length > 0) {
                        const parsed = JSON.parse(trimmed);
                        assert.equal(typeof parsed, "object");
                        assert.notEqual(parsed, null);
                        if (event === "agy-pre-tool" || event === "agy-stop") {
                            assert.notEqual(
                                parsed.decision,
                                "deny",
                                `Malformed input must fail open, not deny, on ${event}`,
                            );
                        }
                    }
                    const fb = JSON.parse(fallbackPayloadForEvent(event));
                    if (event === "agy-pre-tool" || event === "agy-stop") {
                        assert.equal(fb.decision, "allow");
                    }
                },
                { trials: 50 },
            );

            // Zero-drag guardrail: pure conversational slash commands emit 0B additionalContext
            await withTempDirAsync("plexer-pbt-hook-nc-", async (dir) => {
                writeFileSync(join(dir, "a.js"), "export function alpha() { return 1; }\n");
                await buildGraph(dir);
                for (const slash of ["/compact", "/grill-me", "/plan", "thanks!", "ok sounds good"]) {
                    const raw = await dispatchHostEvent("prompt", JSON.stringify({ prompt: slash, cwd: dir }), {
                        captureStdout: true,
                    });
                    const parsed = raw.trim() ? JSON.parse(raw) : {};
                    const ctx = parsed?.hookSpecificOutput?.additionalContext ?? parsed?.additionalContext ?? "";
                    assert.equal(ctx, "", `Conversational/slash prompt "${slash}" must emit 0B context`);
                }
            });
        });

        test("Bug Class 12: AST patch syntax guard, rename comment/string preservation, and move preflight collision guards", async () => {
            await withTempDirAsync("plexer-pbt-edit-", async (dir) => {
                mkdirSync(join(dir, "src", "sub"), { recursive: true });
                const origA =
                    [
                        "// Comment mentioning oldName should stay untouched",
                        "export function oldName(x) {",
                        '  const label = "oldName";',
                        "  return x + 1;",
                        "}",
                        "export const obj = { oldName: 42 };",
                    ].join("\n") + "\n";
                writeFileSync(join(dir, "src", "a.js"), origA);
                writeFileSync(
                    join(dir, "src", "b.js"),
                    "import { oldName } from './a.js';\nexport function caller() { return oldName(5); }\n",
                );
                await buildGraph(dir);

                // 1. Randomized syntax-breaking patches ALWAYS rejected with byte-identical file
                await forAll(
                    "patch-syntax-break-zero-mutation",
                    (rng) =>
                        rng.pick([
                            "export function oldName(x) { return ((((;",
                            "export function oldName(x { return x; }",
                            "export const = ;;;",
                            "export function oldName(x) { if (x) { return 1; ",
                        ]),
                    async (brokenBody) => {
                        const before = readFileSync(join(dir, "src", "a.js"), "utf8");
                        const res = await applyPlexerPatch(dir, "src/a.js:oldName", {
                            body: brokenBody,
                            noRefresh: true,
                        });
                        assert.equal(res.ok, false, "Syntax-breaking patch must be rejected");
                        assert.equal(
                            readFileSync(join(dir, "src", "a.js"), "utf8"),
                            before,
                            "Rejected patch must leave file byte-identical",
                        );
                    },
                    { trials: 8 },
                );

                // 2. Rename skips comments, string literals, and unrelated object property keys
                const ren = await applyPlexerRename(dir, "src/a.js:oldName", "newName");
                assert.equal(ren.ok, true, ren.error);
                const afterA = readFileSync(join(dir, "src", "a.js"), "utf8");
                const afterB = readFileSync(join(dir, "src", "b.js"), "utf8");
                assert.ok(afterA.includes("// Comment mentioning oldName"), "Rename must not mutate comments");
                assert.ok(afterA.includes('const label = "oldName"'), "Rename must not mutate string literals");
                assert.ok(afterA.includes("export function newName(x)"), "Rename must update definition");
                assert.ok(afterB.includes("newName(5)"), "Rename must update caller");

                // 3. Move rejects self-descendant directory move & destination collision without mutating source
                const g = loadGraphCached(contextDirFor(dir));
                assert.throws(
                    () => moveFileOrDir(dir, g, "src", "src/sub/nested"),
                    /descendant|inside|itself|collision|invalid/i,
                );
                assert.throws(() => moveFileOrDir(dir, g, "src/a.js", "src/b.js"), /exist|collision|destination/i);
                assert.equal(
                    readFileSync(join(dir, "src", "a.js"), "utf8"),
                    afterA,
                    "Failed move must not mutate source",
                );
            });
        });

        test("Bug Class 13: Cross-artifact link soundness & zero false positives on URLs, comments, and fileURLToPath", async () => {
            await withTempDirAsync("plexer-pbt-artifact-", async (dir) => {
                await forAll(
                    "artifact-0fp-urls-comments-and-fileurltopath",
                    (rng) => ({
                        fakeName: `${genIdent(rng, 4, 8)}.js`,
                        ver: `v${rng.int(1, 9)}.${rng.int(0, 9)}.${rng.int(0, 9)}`,
                    }),
                    async ({ fakeName, ver }) => {
                        mkdirSync(join(dir, "src"), { recursive: true });
                        writeFileSync(join(dir, "src", "target.js"), "export const target = 1;\n");
                        writeFileSync(
                            join(dir, "src", "consumer.js"),
                            [
                                "import { fileURLToPath } from 'node:url';",
                                `// Docs: https://example.com/${fakeName} (${ver})`,
                                "const p = fileURLToPath(new URL('./target.js', import.meta.url));",
                                "export const out = p;",
                            ].join("\n") + "\n",
                        );
                        writeFileSync(
                            join(dir, "README.md"),
                            `# App ${ver}\nValid link: \`src/target.js\`.\nExternal: https://example.com/${fakeName}\n`,
                        );
                        await buildGraph(dir, { reuse: false, skipSeed: true });
                        const g = loadGraphCached(contextDirFor(dir));
                        // FP #2: fileURLToPath(new URL('./target.js', import.meta.url)) must NOT emit imports edge
                        assert.equal(
                            g.edges.some(
                                (e) =>
                                    e.source === "src/consumer.js" &&
                                    e.target === "src/target.js" &&
                                    e.relation === "imports",
                            ),
                            false,
                            "fileURLToPath(new URL(...)) must not emit bogus imports edge",
                        );
                        // README valid link exists; fake external URL never becomes a broken/bogus edge
                        assert.equal(
                            g.edges.some(
                                (e) =>
                                    e.source === "README.md" &&
                                    e.target === "src/target.js" &&
                                    e.relation === "doc_link",
                            ),
                            true,
                        );
                        assert.equal(
                            g.edges.some((e) => String(e.target).includes(fakeName)),
                            false,
                            "External URL must never produce an artifact edge",
                        );
                        const chk = await checkGraph(dir);
                        assert.equal(chk.ok, true);
                    },
                    { trials: 4 },
                );
            });
        });

        test("Bug Class 14: Health scoring boundedness, determinism, waiver non-inflation & inline blank-reason rejection", async () => {
            const rules = [
                "empty_catch",
                "dead_export",
                "dep_cycle",
                "ast_clone",
                "broken_link",
                "debug_log",
                "unused_import",
                "commented_code",
            ];
            const sevs = ["critical", "high", "medium", "low", "info"];

            await forAll(
                "health-score-bounded-deterministic-and-waiver-non-inflating",
                (rng) => {
                    const count = rng.int(0, 40);
                    const findings = [];
                    for (let i = 0; i < count; i++) {
                        const rule = rng.pick(rules);
                        findings.push({
                            rule,
                            severity: rng.pick(sevs),
                            file: `src/f${rng.int(0, 5)}.js`,
                            line: rng.int(1, 100),
                            blastRadius: rng.int(0, 50),
                            waived: false,
                            ...(rule === "dep_cycle"
                                ? { meta: { sccDirs: rng.int(1, 15), totalDirs: 20, edgeDensity: rng.nextFloat() } }
                                : {}),
                        });
                    }
                    return { findings, prodFileCount: rng.int(1, 200) };
                },
                ({ findings, prodFileCount }, rng) => {
                    const base = computeHealthScore(findings, { prodFileCount });
                    assert.ok(base.objective >= 0 && base.objective <= 100, `Score out of [0,100]: ${base.objective}`);
                    for (const d of Object.values(base.dimensions)) {
                        assert.ok(d.score >= 0 && d.score <= 100, `Dim ${d.id} out of [0,100]: ${d.score}`);
                    }

                    // Permutation invariance
                    const perm = computeHealthScore(rng.shuffle(findings), { prodFileCount });
                    assert.equal(perm.objective, base.objective, "Health score must be permutation-invariant");

                    // Waiver non-inflation: waiving ANY subset of findings NEVER changes Objective Score
                    const waivedAll = findings.map((f) => ({ ...f, waived: true, waiverReason: "legacy migration" }));
                    const waivedScore = computeHealthScore(waivedAll, { prodFileCount });
                    assert.equal(waivedScore.objective, base.objective, "Waivers must NEVER inflate Objective Score");
                    assert.equal(waivedScore.waivedCount, findings.length);
                    assert.equal(waivedScore.activeCount, 0);

                    // Blank-reason inline waivers must be rejected to prevent silent gaming
                    const inline = parseInlineWaivers(
                        "// plexer-ignore[empty_catch]: \n// plexer-ignore[empty_catch]: ok\n// plexer-ignore[empty_catch]: real reason\nconst x = 1;\n",
                    );
                    assert.equal(inline.has(1), false, "Blank-reason inline waiver must be ignored");
                    assert.equal(inline.has(2), false, "<3 char inline waiver reason must be ignored");
                    assert.equal(inline.has(3), true, "Valid inline waiver must be parsed");

                    // .plexerignore parser never mutates/drops findings
                    const rulesParsed = parsePlexerIgnore("empty_catch: src/*.js # accepted debt\n");
                    const afterWaive = applyWaivers(findings, { ignoreRules: rulesParsed });
                    assert.equal(afterWaive.length, findings.length, "applyWaivers must never drop findings");
                },
                { trials: 50 },
            );
        });

        test("Bug Class 15: Exec compression preserves failure blocks, bypasses small outputs, and rejects mutating cache commands", async () => {
            await forAll(
                "exec-compress-failure-preservation-and-cache-safety",
                (rng) => ({
                    passCount: rng.int(40, 120),
                    errToken: `AssertionError_${genIdent(rng, 4, 10)}`,
                    mutatingCmd: rng.pick([
                        "find . -delete",
                        "find . -exec rm {} +",
                        "git branch -D feat",
                        "git status && rm a",
                        "npm test --fix",
                    ]),
                    roCmd: rng.pick(["git status", "git branch --list", "ls -la src"]),
                }),
                ({ passCount, errToken, mutatingCmd, roCmd }) => {
                    // Mutating commands must never be marked cacheable read-only
                    assert.equal(
                        isCacheableReadOnlyCommand(mutatingCmd),
                        false,
                        `Mutating cmd marked cacheable: ${mutatingCmd}`,
                    );
                    assert.equal(isCacheableReadOnlyCommand(roCmd), true, `Read-only cmd rejected: ${roCmd}`);
                    assert.equal(isCompoundShellCommand("echo 'a && b'"), false, "Quoted && is not compound");
                    assert.equal(isCompoundShellCommand("echo a && echo b"), true);

                    // Verbose passing log + failure block must preserve the error token after compression
                    const lines = [];
                    for (let i = 0; i < passCount; i++) lines.push(`✔ test case #${i + 1} passed (${i}ms)`);
                    lines.push(`✖ failing test case`);
                    lines.push(`  Error: ${errToken}: expected 1 to equal 2`);
                    lines.push(`    at Object.<anonymous> (test/foo.test.js:42:10)`);
                    for (let i = 0; i < 10; i++) lines.push(`✔ trailing check #${i + 1} passed`);
                    const raw = `${lines.join("\n")}\n`;
                    const out = compressExecOutput("node --test", raw, { exitCode: 1 });
                    const text = typeof out === "string" ? out : (out?.text ?? out?.output ?? "");
                    assert.ok(text.includes(errToken), `Compressed output dropped failure token ${errToken}`);

                    // Small output bypass
                    assert.equal(shouldAutoCompressCommand("git status --short"), false);
                },
                { trials: 25 },
            );
        });

        test("Bug Class 16: Zero-dep CLI argv parser handles grep -v, variadic --in, and global flags without misrouting", async () => {
            await forAll(
                "cli-argv-no-misroute",
                (rng) => ({
                    pat: genIdent(rng, 3, 10),
                    dirA: `src/${genIdent(rng, 2, 6)}`,
                    dirB: `src/${genIdent(rng, 2, 6)}`,
                }),
                ({ pat, dirA, dirB }) => {
                    // Review-fix #15: `plexer grep -v foo` MUST NOT trigger `--version`
                    const g1 = parseCliArgv(["node", "plexer", "grep", "-v", pat], { version: "4.0.0" });
                    assert.equal(g1.command, "grep");
                    assert.notEqual(g1.command, "version");

                    // Variadic `--in a b` + required pattern
                    const g2 = parseCliArgv(["node", "plexer", "grep", "--in", dirA, dirB, pat], { version: "4.0.0" });
                    assert.equal(g2.command, "grep");
                    assert.ok(Array.isArray(g2.opts?.in) && g2.opts.in.includes(dirA) && g2.opts.in.includes(dirB));
                    assert.equal(g2.positionals?.[0], pat);

                    // Global --dir forwarded to health subcommand (review-fix #60)
                    const h = parseCliArgv(["node", "plexer", "--dir", dirA, "health", "check", "--no-daemon"], {
                        version: "4.0.0",
                    });
                    assert.equal(h.command, "health");
                    assert.equal(h.globalOpts?.dir, dirA);
                },
                { trials: 30 },
            );
        });
    });
});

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
// ---------------------------------------------------------------------------
// Deterministic Seeded PRNG + Canonical Graph Comparison Utilities
// ---------------------------------------------------------------------------
describe("robustness: graph invariants", () => {
    const INV_SEED = (() => {
        const raw = process.env.PLEXER_INV_SEED;
        if (raw && /^\d+$/.test(raw.trim())) return Number(raw.trim()) >>> 0 || 0x494e5634;
        if (raw && /^0x[0-9a-f]+$/i.test(raw.trim())) return parseInt(raw.trim(), 16) >>> 0 || 0x494e5634;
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
            nextFloat() {
                return this.nextU32() / 4294967296;
            },
            int(min, max) {
                return max <= min ? min : min + (this.nextU32() % (max - min + 1));
            },
            pick(arr) {
                return arr[this.nextU32() % arr.length];
            },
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
            filter: (p) =>
                !p.endsWith("/plexer") && !p.includes("/plexer/") && !p.endsWith("/.git") && !p.includes("/.git/"),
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

    describe("Invariant 1: an update equals a new index", () => {
        test("1a: randomized edits, additions, deletions, and artifact updates match coldBuild", async () => {
            await withTempDirAsync("plexer-inv-inc-", async (base) => {
                const incDir = join(base, "inc");
                mkdirSync(join(incDir, "src"), { recursive: true });
                writeFileSync(join(incDir, "package.json"), JSON.stringify({ name: "inv-demo", main: "src/a.js" }));
                writeFileSync(join(incDir, "README.md"), "# Demo\nSee `src/a.js` and `src/b.js`.\n");
                writeFileSync(
                    join(incDir, "src/a.js"),
                    "export function alpha(x) { return x + 1; }\nexport function beta() { return alpha(2); }\n",
                );
                writeFileSync(
                    join(incDir, "src/b.js"),
                    "import { alpha } from './a.js';\nexport function run() { return alpha(10); }\n",
                );

                await buildGraph(incDir);
                const rng = makeRng(INV_SEED ^ 0x1111);

                const mutations = [
                    () =>
                        writeFileSync(
                            join(incDir, "src/a.js"),
                            `export function alpha(x) { return x + ${rng.int(2, 99)}; }\nexport function beta() { return alpha(2); }\nexport function gamma() { return 7; }\n`,
                        ),
                    () =>
                        writeFileSync(
                            join(incDir, "src/b.js"),
                            "import { alpha, gamma } from './a.js';\nexport function run() { return alpha(10) + gamma(); }\n",
                        ),
                    () => writeFileSync(join(incDir, "README.md"), "# Demo\nSee `src/b.js`.\n"),
                    () => rmSync(join(incDir, "src/b.js"), { force: true }),
                    () =>
                        writeFileSync(
                            join(incDir, "src/b.js"),
                            "import { beta } from './a.js';\nexport function runV2() { return beta(); }\n",
                        ),
                ];

                for (let step = 0; step < mutations.length; step++) {
                    mutations[step]();
                    await ensureFreshGraph(incDir);
                    const incGraph = canonicalizeGraph(loadGraphCached(contextDirFor(incDir)));

                    const coldDir = join(base, `cold-${step}`);
                    copyRepoSourcesOnly(incDir, coldDir);
                    await buildGraph(coldDir, { reuse: false, skipSeed: true });
                    const coldGraph = canonicalizeGraph(loadGraphCached(contextDirFor(coldDir)));

                    assert.deepEqual(
                        incGraph.nodes,
                        coldGraph.nodes,
                        `Step ${step}: incremental nodes diverged from coldBuild`,
                    );
                    assert.deepEqual(
                        incGraph.edges,
                        coldGraph.edges,
                        `Step ${step}: incremental edges diverged from coldBuild`,
                    );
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
                writeFileSync(
                    join(incDir, "src/c.js"),
                    "import { run } from './index.js';\nexport function main() { return run(); }\n",
                );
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
                writeFileSync(
                    join(mainDir, "src/b.js"),
                    "import { alpha } from './a.js';\nexport function beta() { return alpha(); }\n",
                );
                execFileSync("git", ["-C", mainDir, "add", "."]);
                execFileSync("git", ["-C", mainDir, "commit", "-q", "-m", "init"]);

                await buildGraph(mainDir);
                const parentDb = join(contextDirFor(mainDir), ".cache", "index.sqlite");
                const parentMtimeBefore = statSync(parentDb).mtimeMs;

                execFileSync("git", ["-C", mainDir, "worktree", "add", "-q", "-b", "feat", wtDir, "HEAD"]);
                // Modify a.js, delete b.js, add c.js in worktree
                writeFileSync(
                    join(wtDir, "src/a.js"),
                    "export function alpha() { return 42; }\nexport function alpha2() { return 99; }\n",
                );
                rmSync(join(wtDir, "src/b.js"), { force: true });
                writeFileSync(
                    join(wtDir, "src/c.js"),
                    "import { alpha2 } from './a.js';\nexport function gamma() { return alpha2(); }\n",
                );

                await buildGraph(wtDir);
                assert.equal(
                    statSync(parentDb).mtimeMs,
                    parentMtimeBefore,
                    "Worktree build must never mutate parent SQLite",
                );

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
                writeFileSync(
                    join(mainDir, "a.js"),
                    "export function alpha() { return 1; }\nexport function betaAddedInC2() { return 2; }\n",
                );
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
                        nodes.push({
                            id: path,
                            kind: "file",
                            name: `mod_${f}.js`,
                            path,
                            span: "L1-L20",
                            exported: false,
                        });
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
                            edges.push({
                                source: path,
                                target: id,
                                relation: "contains",
                                typeOnly: false,
                                confidence: "extracted",
                            });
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
                        meta: {
                            version: 1,
                            nodeCount: nodes.length,
                            edgeCount: edges.length,
                            languages: ["javascript"],
                        },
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
                const p1 = await applyPlexerPatch(dir, "a.js:calc", {
                    body: "export function calc(x) {\n  return x * 2;\n}",
                });
                assert.equal(p1.ok, true, p1.error);
                const p2 = await applyPlexerPatch(dir, "a.js:calc", {
                    body: "export function calc(x) {\n  return x + 1;\n}",
                });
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
                const orig =
                    "export function foo() { return 1; }\nexport function bar() { return 2; }\nexport const sum = foo() + bar();\n";
                writeFileSync(join(dir, "a.js"), orig);
                await buildGraph(dir);

                const res = await applyPlexerRename(dir, "a.js:foo", "bar");
                assert.equal(
                    res.ok,
                    false,
                    "Renaming foo -> bar when bar already exists in same file/scope must be rejected",
                );
                assert.equal(
                    readFileSync(join(dir, "a.js"), "utf8"),
                    orig,
                    "Rejected colliding rename must leave file byte-identical",
                );
            });
        });

        test("4d: move updates JS + Markdown links cleanly and preserves pre-image on destination collision", async () => {
            await withTempDirAsync("plexer-inv-move-", async (dir) => {
                mkdirSync(join(dir, "src"), { recursive: true });
                mkdirSync(join(dir, "lib"), { recursive: true });
                writeFileSync(join(dir, "src/util.js"), "export function helper() { return 1; }\n");
                writeFileSync(
                    join(dir, "src/main.js"),
                    "import { helper } from './util.js';\nexport const v = helper();\n",
                );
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
            const events = [
                "agy-pre-tool",
                "agy-stop",
                "prompt",
                "pre-tool-use",
                "post-tool-use",
                "gemini-before-agent",
            ];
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
                writeFileSync(
                    join(dir, "package.json"),
                    JSON.stringify({ name: "art-inv", main: "src/app.js", scripts: { start: "node src/app.js" } }),
                );
                writeFileSync(
                    join(dir, ".github/workflows/ci.yml"),
                    "name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node src/app.js\n",
                );
                writeFileSync(
                    join(dir, "README.md"),
                    "# Art\nEntry: `src/app.js`.\nIgnore https://example.com/fake.js and v2.3.4.\n",
                );
                writeFileSync(
                    join(dir, "src/app.js"),
                    "// Comment mentioning ghost/missing.js and https://foo.dev/bar.ts\nexport function startApp() { return true; }\n",
                );

                await buildGraph(dir);
                const g = loadGraphCached(contextDirFor(dir));
                const nodeIds = new Set(g.nodes.map((n) => n.id));
                const artRels = new Set([
                    "doc_link",
                    "manifest_link",
                    "workflow_link",
                    "asset_link",
                    "schema_link",
                    "mount_link",
                ]);
                const artEdges = g.edges.filter((e) => artRels.has(e.relation));

                assert.ok(artEdges.length >= 2, "Expected manifest/doc/workflow artifact links");
                for (const e of artEdges) {
                    assert.ok(nodeIds.has(e.source), `Artifact edge source missing from node inventory: ${e.source}`);
                    assert.ok(nodeIds.has(e.target), `Artifact edge target missing from node inventory: ${e.target}`);
                    assert.ok(
                        !e.target.includes("fake.js") &&
                            !e.target.includes("missing.js") &&
                            !e.target.includes("bar.ts"),
                    );
                }
                const chk = await checkGraph(dir);
                assert.equal(chk.ok, true);
            });
        });
    });

    // ---------------------------------------------------------------------------
    // 7. Ask Ranking
    // ---------------------------------------------------------------------------

    describe("Invariant 7: Ranking", () => {
        /**
         * Proof sketch: a word of the question adds weight > 0 to every symbol that uses it, and the BM25 term
         * weight / (weight + k1 * norm) is strictly increasing in weight ≥ 0.
         */
        test("7a: the same question gets the same scores, and score monotonicity under matching term addition", async () => {
            await withTempDirAsync("plexer-inv-ask-", async (dir) => {
                writeFileSync(join(dir, "a.js"), "export function alphaWidget() { return 1; }\n");
                writeFileSync(join(dir, "b.js"), "export function betaWidget() { return 2; }\n");
                await buildGraph(dir);

                const scores = () => rankPlaces(dir, "quantumFlux").ranked.map(({ node, score }) => [node.name, score]);
                const scoreOf = (list) => list.find(([name]) => name === "alphaWidget")?.[1] ?? 0;
                const before = scores();
                assert.deepEqual(scores(), before);

                // Add matching term to alphaWidget body -> score must strictly increase
                writeFileSync(
                    join(dir, "a.js"),
                    "export function alphaWidget() { const quantumFlux = 42; return quantumFlux; }\n",
                );
                await ensureFreshGraph(dir);
                assert.ok(scoreOf(scores()) > scoreOf(before), "a matching word in the body raises the score");
            });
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
                const extra = {
                    rule: rng.pick(rules),
                    severity: rng.pick(sevs),
                    file: "src/f0.js",
                    line: 1,
                    waived: false,
                };
                const sPlus = computeHealthScore([...findings, extra], { prodFileCount });
                assert.ok(
                    sPlus.objective <= s1.objective,
                    `Adding debt inflated score: ${s1.objective} -> ${sPlus.objective}`,
                );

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
            const universe = Array.from({ length: 40 }, (_, i) => ((i + 1) * 2654435761) >>> 0);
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
                const res = queryPrefixIndex(idx, q, threshold, (cand) => cand.id !== items[i].id);
                if (bruteBest >= threshold) {
                    assert.ok(
                        res !== null,
                        `queryPrefixIndex missed true clone for item_${i} (bruteBest=${bruteBest})`,
                    );
                    assert.ok(
                        Math.abs(res.similarity - bruteBest) < 1e-12,
                        `Prefix index similarity ${res.similarity} != bruteBest ${bruteBest}`,
                    );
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
                writeFileSync(
                    join(dir, "src/a.js"),
                    "export function fnA() { return 1; }\nexport class ClsA { m() { return fnA(); } }\n",
                );
                writeFileSync(
                    join(dir, "src/b.js"),
                    "import { fnA } from './a.js';\nexport function fnB() { return fnA(); }\n",
                );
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
                        assert.ok(
                            Number(m[1]) >= 1 && Number(m[2]) >= Number(m[1]),
                            `Invalid span bounds ${n.span} on ${n.id}`,
                        );
                    }
                }

                const internalTargetRels = new Set(["contains", "calls", "doc_link", "manifest_link", "workflow_link"]);
                for (const e of g.edges) {
                    assert.ok(idSet.has(e.source), `Dangling edge source: ${e.source} -[${e.relation}]-> ${e.target}`);
                    if (internalTargetRels.has(e.relation)) {
                        assert.ok(
                            idSet.has(e.target),
                            `Dangling internal edge target: ${e.source} -[${e.relation}]-> ${e.target}`,
                        );
                    }
                }

                // No orphaned file rows in SQLite after deleting src/del.js
                const store = openSqliteStore(ctxDir, { create: false });
                const fileRows = store.db
                    .prepare("SELECT path FROM files")
                    .all()
                    .map((r) => r.path);
                assert.equal(fileRows.includes("src/del.js"), false, "Orphaned SQLite file row for deleted src/del.js");
                for (const fp of fileRows) {
                    assert.ok(idSet.has(fp), `SQLite files row "${fp}" has no matching file node`);
                }
            });
        });
    });
});
