import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ask, buildGraph, checkGraph } from "../src/index.js";
import { queryAskPostings } from "../src/ask/index-file.js";
import { loadGraphCached } from "../src/context/graph-store.js";
import { ensureFreshGraph } from "../src/graph/refresh.js";
import { extractFile, warmDepthGrammars } from "../src/graph/extract.js";
import { extractGeneric, warmGenericGrammars } from "../src/graph/generic.js";
import { extractContainer, warmContainerGrammars } from "../src/graph/container.js";
import { contextDirFor } from "../src/context/node-file.js";
import {
    DatabaseSync,
    closeSqliteStores,
    openSqliteStore,
    sqliteStorePath,
} from "../src/storage/sqlite-store.js";
import { startDaemon } from "../src/daemon/plexerd.js";
import { sendDaemonRpc } from "../src/daemon/socket-path.js";
import { handlePostEdit, handleStop, queryPromptContext, recordFileEdit } from "../src/claude/hooks.js";
import { dispatchHostEvent } from "../src/hosts/engine/dispatcher.js";
import { acquireLock, readSession, readStats, releaseLock, sessionPath } from "../src/util/state.js";
import { readSourceFile } from "../src/util/source.js";
import { walkDir } from "../src/util/fs.js";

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
        await Promise.all([
            warmDepthGrammars(["typescript", "tsx", "python", "go", "java"]),
            warmGenericGrammars(["rust", "luau"]),
            warmContainerGrammars(["vue", "svelte"]),
        ]);

        const deepBlocks = `${"{".repeat(260)} const x = 1; ${"}".repeat(260)}`;
        const deepCalls = `function deep() { return ${"fn(".repeat(260)}1${")".repeat(260)}; }`;
        const deepPy = Array.from({ length: 180 }, (_, i) => `${"  ".repeat(Math.min(i, 40))}if True:\n`).join("") + "  pass\n";
        const binaryNoise = "\x00\x01\x02\ufffd\x7f;;;{{{(((\"\"\"'''///*";

        const corpus = [
            // Truncated mid-construct
            { tier: "depth", rel: "src/trunc.ts", lang: "typescript", src: "export class Broken<T extends { a: string" },
            { tier: "depth", rel: "src/trunc.tsx", lang: "tsx", src: "export function App() { return <div className={'unclosed" },
            { tier: "depth", rel: "src/trunc.py", lang: "python", src: "class Foo:\n    def bar(self, x=\n        '''unterminated" },
            { tier: "depth", rel: "src/trunc.go", lang: "go", src: "package main\nfunc (s *Srv) Handle(x int) {\n  if x > 0 {" },
            { tier: "depth", rel: "src/trunc.java", lang: "java", src: "public record Item(String id, int" },
            { tier: "generic", rel: "src/trunc.rs", lang: "rust", src: "pub fn run<T: Clone>(x: T) -> Result<T, " },
            { tier: "generic", rel: "src/trunc.luau", lang: "luau", src: "local function step(dt: number): (" },
            { tier: "container", rel: "src/trunc.vue", lang: "vue", src: "<template><div/></template><script setup lang=\"ts\">\nexport function go(x: number" },
            { tier: "container", rel: "src/trunc.svelte", lang: "svelte", src: "<script lang=\"ts\">\nconst count = $state(" },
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
            { tier: "generic", rel: "src/deep.rs", lang: "rust", src: `fn deep() { ${"{".repeat(240)} let a = 1; ${"}".repeat(240)} }` },
        ];

        for (const item of corpus) {
            let res;
            if (item.tier === "depth") {
                res = extractFile(item.rel, item.src, item.lang);
            } else if (item.tier === "generic") {
                res = extractGeneric(item.rel, item.src, item.lang, item.lang === "luau" ? { luauMode: true } : null);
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
                "utf8"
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
        assert.ok(graph.nodes.some((n) => n.name === "handleCrlfBom"), "UTF-8 BOM + CRLF symbol must extract");
        assert.ok(graph.nodes.some((n) => n.name === "decodeUtf16Le"), "UTF-16LE BOM symbol must extract");
        assert.ok(graph.nodes.some((n) => n.name === "loneCrFn"), "lone-CR file must extract without crashing");
        assert.equal(graph.nodes.some((n) => n.path === "src/utf16be.ts"), false, "UTF-16BE file must be skipped cleanly");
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
        assert.ok(walkedFs.some((p) => p.endsWith("src/main.ts")), "filesystem walk must include real source files");

        // 2. Git-backed buildGraph
        initGitRepo(repo);
        await buildGraph(repo, { force: true });
        const graph = loadGraphCached(contextDirFor(repo));
        assert.ok(graph.nodes.some((n) => n.name === "entryPoint"), "buildGraph must index real files despite symlink loops");
        assert.equal(graph.nodes.some((n) => n.path.includes("dangling")), false, "broken symlink must not appear as indexed node");
    });

    it("survives concurrent plexerd queries, simultaneous dirty-cone writes, and SQLite WAL lock contention", async () => {
        const repo = makeTempDir("plexer-conc-");
        mkdirSync(join(repo, "src"), { recursive: true });
        for (let i = 0; i < 6; i++) {
            writeFileSync(
                join(repo, "src", `mod_${i}.ts`),
                [
                    `export function computeUnit_${i}(x: number): number {`,
                    `    return x * ${i + 2};`,
                    `}`,
                ].join("\n") + "\n",
                "utf8"
            );
        }
        writeFileSync(
            join(repo, "src", "app.ts"),
            `import { computeUnit_0 } from "./mod_0";\nexport function runApp(v: number): number { return computeUnit_0(v); }\n`,
            "utf8"
        );
        initGitRepo(repo);

        const outDir = contextDirFor(repo);
        await buildGraph(repo, { contextDir: outDir, force: true });
        const dbPath = sqliteStorePath(outDir);
        assert.equal(existsSync(dbPath), true);

        const sock = `/tmp/plexer-fuzz-${process.pid}-${Date.now()}.sock`;
        TEMP_SOCKS.push(sock);
        const daemon = await startDaemon({ socketPath: sock, idleTimeoutMs: 30_000 });

        // Open a second competing SQLite WAL writer to simulate concurrent WAL lock contention
        const rivalDb = new DatabaseSync(dbPath);
        rivalDb.exec("PRAGMA busy_timeout = 2000;");

        try {
            const rpcTasks = [];
            for (let i = 0; i < 20; i++) {
                const argv = i % 5 === 0
                    ? ["check"]
                    : i % 5 === 1
                        ? ["grep", "computeUnit_0"]
                        : ["ask", `computeUnit_${i % 6}`, "--source"];
                rpcTasks.push(
                    sendDaemonRpc(
                        sock,
                        { id: i + 1, type: "cli", version: daemon.version, argv, cwd: repo },
                        { connectTimeoutMs: 1000, rpcTimeoutMs: 10_000 }
                    )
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
                            "utf8"
                        );
                        await ensureFreshGraph(repo, { contextDir: outDir });
                        ask(repo, `computeUnit_${w}`, { contextDir: outDir });
                        queryAskPostings(outDir, { name: ["compute", "unit"] });
                    })()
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
                        try { rivalDb.exec("ROLLBACK"); } catch { /* ignore */ }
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
                    assert.ok(res.exitCode === 0 || res.exitCode === 1, `concurrent check RPC unexpected exit ${res.exitCode}: ${res.stderr}`);
                } else {
                    assert.equal(res.exitCode, 0, `concurrent daemon RPC #${idx} failed: ${res.stderr}`);
                }
            }

            // Verify SQLite integrity and clean settled dirty-cone refresh
            const store = openSqliteStore(outDir);
            const integrity = store.db.prepare("PRAGMA quick_check").get();
            assert.equal(integrity.quick_check, "ok", "SQLite DB must pass PRAGMA quick_check after concurrent contention");

            await ensureFreshGraph(repo, { contextDir: outDir });
            const settled = loadGraphCached(outDir);
            assert.ok(settled?.nodes?.some((n) => n.name === "concurrentAdded_5"), "settled graph must include concurrent file writes");
            const checkRes = await checkGraph(repo, { contextDir: outDir });
            assert.equal(checkRes.ok, true, "checkGraph must remain healthy after concurrent refreshes");
        } finally {
            try { rivalDb.close(); } catch { /* ignore */ }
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
                        handlePostEdit(
                            { session_id: sessionId, tool_input: { file_path: files[i] } },
                            repo,
                            { captureStdout: true }
                        )
                    )
                );
                hookCalls.push(
                    Promise.resolve().then(() =>
                        dispatchHostEvent(
                            "UserPromptSubmit",
                            { session_id: sessionId, cwd: repo, prompt: `Update handle_${i} validation logic` },
                            { host: "claude", captureStdout: true }
                        )
                    )
                );
                hookCalls.push(
                    Promise.resolve().then(() => recordFileEdit(repo, files[i], { skipBlast: true }))
                );
                hookCalls.push(
                    Promise.resolve().then(() => queryPromptContext(repo, `Inspect handle_${i}`, { sessionId }))
                );
            }

            // Competing lock acquire/release calls
            const lockCalls = Array.from({ length: 12 }, () =>
                Promise.resolve().then(() => {
                    const got = acquireLock(repo);
                    if (got) releaseLock(repo);
                    return got;
                })
            );

            await Promise.all([...hookCalls, ...lockCalls]);
            assert.equal(acquireLock(repo), true, "sync lock must be acquirable before handleStop");
            releaseLock(repo);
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
            assert.ok(stats && typeof stats === "object", "stats.json must remain valid JSON after concurrent hook writes");
            assert.equal(typeof stats.dirty, "boolean");
        } finally {
            if (prevStdin === undefined) delete process.env.PLEXER_TEST_STDIN;
            else process.env.PLEXER_TEST_STDIN = prevStdin;
        }
    });
});
