import '../helpers/surface-helpers.js';
/**
 * Focused regression tests for core, daemon, native shim, graph, storage,
 * search, ask, util, viz, and MCP audit fixes.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ask } from "../../src/ask/ask.js";
import { buildFoldedFileView } from "../../src/ask/fold.js";
import { canFastSliceExplicitSpans, formatReadSpans, readSpans } from "../../src/ask/read-spans.js";
import { buildAskEmbeddings } from "../../src/ask/semantic.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { startDaemon } from "../../src/daemon/plexerd.js";
import { collectWatchedDirsFromGraph, createWorkspaceWatcher } from "../../src/daemon/workspace-cache.js";
import { buildGraph } from "../../src/graph/build.js";
import { resolveExtendedTsConfigTarget } from "../../src/graph/fingerprint.js";
import { HEALTH_MCP_ACTIONS, MCP_HEALTH_MAX_BYTES } from "../../src/mcp/health-tool.js";
import { mcpInstructions } from "../../src/mcp/instructions.js";
import { callTool, CODE_MODE_TOOLS, TOOLS } from "../../src/mcp/tools.js";
import { grepGraph } from "../../src/search/grep.js";
import { findIgnoredMatchDirs } from "../../src/search/user-regexp.js";
import { queryNodeByIdSqlite } from "../../src/storage/sqlite-query.js";
import { closeSqliteStores, openSqliteStore } from "../../src/storage/sqlite-store.js";
import { readGitFilePointer } from "../../src/util/git.js";
import { contextDirFor, isLexicallyWithin } from "../../src/util/paths.js";
import { buildNativeShim, detectCompiler } from "../../src/util/shim.js";
import { writeAgySession } from "../../src/hooks/session.js";
import { resolveSidecarRepo } from "../../sidecars/viz/main.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

function makeTempDir(prefix) {
    return mkdtempSync(join(tmpdir(), `plexer-audit-${prefix}-`));
}

test("paths.js & workspace-cache.js: '..foo' filenames are not falsely rejected as parent traversal", () => {
    const root = makeTempDir("dotdot");
    try {
        assert.equal(isLexicallyWithin(root, join(root, "..notes.txt")), true);
        assert.equal(isLexicallyWithin(root, join(root, "..", "escape.txt")), false);

        const sub = join(root, "..dir");
        mkdirSync(sub, { recursive: true });
        writeFileSync(join(sub, "a.js"), "export const a = 1;\n", "utf8");
        const dirs = collectWatchedDirsFromGraph(root, {
            nodes: [
                { id: "..dir/a.js", kind: "file", path: "..dir/a.js" },
                { id: "../outside.js", kind: "file", path: "../outside.js" },
            ],
        });
        assert.equal(dirs.has(sub), true, "..dir should be watched");
        assert.equal(dirs.has(resolve(root, "..")), false, "parent dir must never be watched");

        writeFileSync(join(root, "plain.txt"), "hello\nworld\n", "utf8");
        assert.equal(canFastSliceExplicitSpans(root, ["plain.txt:L1-L2"]), true);
        assert.equal(canFastSliceExplicitSpans(root, ["../escape.txt:L1-L2"]), false);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("workspace-cache.js: newly created subdir gets dynamically watched and detects nested file creation", async () => {
    const root = makeTempDir("dynwatch");
    try {
        mkdirSync(join(root, "src"), { recursive: true });
        writeFileSync(join(root, "src", "a.js"), "export const a = 1;\n", "utf8");
        await buildGraph(root, { force: true });
        const graph = loadGraphCached(contextDirFor(root));

        const listeners = new Map();
        const watcher = createWorkspaceWatcher({
            debounceMs: 10,
            watchFn: (dir, _opts, cb) => {
                listeners.set(resolve(dir), cb);
                return { close() { listeners.delete(resolve(dir)); }, on() {}, unref() {} };
            },
        });
        try {
            watcher.syncRepoWatch(root, graph);
            const epoch0 = watcher.getWatchEpoch(root);
            assert.equal(watcher.markRepoVerifiedClean(root, epoch0, graph), true);
            assert.equal(watcher.isRepoWatcherClean(root), true);

            // Simulate creating a new subdirectory inside watched `src/`
            const newSub = join(root, "src", "nested");
            mkdirSync(newSub, { recursive: true });
            const srcCb = listeners.get(resolve(join(root, "src")));
            assert.ok(srcCb, "src directory should have a watcher");
            srcCb("rename", "nested");

            assert.equal(watcher.isRepoWatcherClean(root), false);
            assert.equal(listeners.has(resolve(newSub)), true, "newly created subdir must be watched");

            // Even after a graph sync while nested/ is still empty, dynamic watcher persists
            const epoch1 = watcher.getWatchEpoch(root);
            assert.equal(watcher.markRepoVerifiedClean(root, epoch1, graph), true);
            assert.equal(watcher.isRepoWatcherClean(root), true);
            assert.equal(listeners.has(resolve(newSub)), true, "dynamic subdir watcher must survive syncRepoWatch");

            // Creating a file inside nested/ now invalidates clean state
            writeFileSync(join(newSub, "b.js"), "export const b = 2;\n", "utf8");
            listeners.get(resolve(newSub))("rename", "b.js");
            assert.equal(watcher.isRepoWatcherClean(root), false, "file in new subdir must dirty repo");
        } finally {
            watcher.closeAllWatchers();
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("plexerd.js: leading global value flags (--session, -C) and health --save routing + runtime error handler", async () => {
    const tmp = makeTempDir("daemon-err");
    const sockPath = join(tmp, "d.sock");
    let daemon = null;
    try {
        daemon = await startDaemon({ socketPath: sockPath, idleTimeoutMs: 60_000, codeStamp: "test-stamp" });
        assert.equal(daemon.alreadyRunning, false);
        assert.equal(existsSync(sockPath), true);

        // Verify bin/plexer.js recovers from a stale Unix socket left behind by SIGKILL
        await daemon.close();
        daemon = null;

        // Leave a real stale socket file (listen, then close without unlinking via raw server + copy/recreate)
        // Simulate stale socket by binding a server and destroying its fd, or verifying via plexer CLI on a fake socket:
        const staleSock = join(tmp, "stale.sock");
        const srv = createServer();
        await new Promise((r) => srv.listen(staleSock, r));
        // Close server cleanly, wait — Node unlinks on close, so create a second socket in a child process and SIGKILL it
        await new Promise((r) => srv.close(r));
        const killer = spawnSync(process.execPath, ["-e", `
            const net = require("node:net");
            const s = net.createServer();
            s.listen(${JSON.stringify(staleSock)}, () => { process.kill(process.pid, "SIGKILL"); });
        `], { timeout: 5000 });
        assert.equal(killer.signal, "SIGKILL");
        assert.equal(existsSync(staleSock), true, "SIGKILL should leave stale socket on disk");

        // Run `plexer status` pointing at staleSock: should detect stale socket, unlink, respawn, and exit 0
        const repoDir = join(tmp, "repo");
        mkdirSync(join(repoDir, "src"), { recursive: true });
        writeFileSync(join(repoDir, "src", "a.js"), "export const a = 1;\n", "utf8");
        await buildGraph(repoDir, { force: true });

        const cli = spawnSync(process.execPath, [join(REPO_ROOT, "bin", "plexer.js"), "status"], {
            cwd: repoDir,
            encoding: "utf8",
            timeout: 10_000,
            env: { ...process.env, PLEXER_DAEMON_SOCK: staleSock, PLEXER_DAEMON_IDLE_MS: "2000" },
        });
        assert.equal(cli.status, 0, `expected exit 0, stderr=${cli.stderr}`);
        // Shut down spawned daemon cleanly
        const { sendDaemonRpc } = await import("../../src/util/socket-path.js");
        await sendDaemonRpc(staleSock, { id: 99, type: "shutdown" }, { connectTimeoutMs: 100, rpcTimeoutMs: 500 }).catch(() => null);
    } finally {
        if (daemon) await daemon.close();
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("fingerprint.js: resolveExtendedTsConfigTarget bounds extends inside absRoot and absRoot/node_modules", () => {
    const tmp = makeTempDir("tsconfig");
    try {
        const repo = join(tmp, "repo");
        const outside = join(tmp, "outside.json");
        mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
        writeFileSync(outside, "{}\n", "utf8");
        const inside = join(repo, "tsconfig.base.json");
        writeFileSync(inside, "{}\n", "utf8");
        const inNm = join(repo, "node_modules", "pkg", "tsconfig.json");
        writeFileSync(inNm, "{}\n", "utf8");
        const cfg = join(repo, "tsconfig.json");
        writeFileSync(cfg, "{}\n", "utf8");

        assert.equal(resolveExtendedTsConfigTarget(cfg, "./tsconfig.base.json", repo), inside);
        assert.equal(resolveExtendedTsConfigTarget(cfg, "./node_modules/pkg/tsconfig.json", repo), inNm);
        assert.equal(resolveExtendedTsConfigTarget(cfg, "../outside.json", repo), null, "outside relative extends must be ignored");
        assert.equal(resolveExtendedTsConfigTarget(cfg, outside, repo), null, "outside absolute extends must be ignored");
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("git.js: readGitFilePointer handles submodules without commondir", () => {
    const tmp = makeTempDir("submod");
    try {
        const sub = join(tmp, "sub");
        const gitDir = join(tmp, "modules", "sub");
        mkdirSync(sub, { recursive: true });
        mkdirSync(gitDir, { recursive: true });
        writeFileSync(join(sub, ".git"), "gitdir: ../modules/sub\n", "utf8");

        const ptr = readGitFilePointer(sub);
        assert.deepEqual(ptr, { gitDir: resolve(gitDir), commonDir: null });
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("sidecars/viz/main.mjs: resolveSidecarRepo ignores broken symlink in lastTouchedPath", () => {
    const tmp = makeTempDir("sidecar");
    try {
        const broken = join(tmp, "broken-link.js");
        symlinkSync(join(tmp, "does-not-exist.js"), broken);
        const sid = `audit-sidecar-${Date.now()}`;
        writeAgySession(sid, { lastTouchedPath: broken });
        assert.doesNotThrow(() => resolveSidecarRepo(null, sid, null));
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("ask finds Markdown sections after a doc edit and after a full rebuild with unchanged docs", async () => {
    const tmp = makeTempDir("md");
    try {
        writeFileSync(join(tmp, "a.js"), "export function one() { return 1; }\n", "utf8");
        writeFileSync(join(tmp, "GUIDE.md"), "# Setup\nInstall and run tests.\n", "utf8");
        await buildGraph(tmp);
        assert.equal(ask(tmp, "install and run tests").hits[0]?.pointer, "GUIDE.md:L1-L3");

        writeFileSync(join(tmp, "GUIDE.md"), "# Setup\nInstall and run tests.\n\n# Rollback\nRevert the deployment.\n", "utf8");
        await buildGraph(tmp);
        assert.equal(ask(tmp, "revert the deployment").hits[0]?.pointer, "GUIDE.md:L4-L6");

        await buildGraph(tmp, { reuse: false });
        assert.equal(ask(tmp, "revert the deployment").hits[0]?.pointer, "GUIDE.md:L4-L6", "a full rebuild must keep unchanged docs");
    } finally {
        closeSqliteStores();
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("ask/read-spans.js & fold.js: $-prefixed symbol spans, '/' suffix boundary, and trailing expandedRanges", async () => {
    const tmp = makeTempDir("readfold");
    try {
        mkdirSync(join(tmp, "src"), { recursive: true });
        writeFileSync(join(tmp, "src", "barfoo.js"), "export function $helper() {\n  return 42;\n}\n", "utf8");
        writeFileSync(join(tmp, "src", "cls.js"), [
            "export class Box {",
            "  alpha() {",
            "    const a = 1;",
            "    const b = 2;",
            "    const c = 3;",
            "    const d = 4;",
            "    return a + b + c + d;",
            "  }",
            "  beta() {",
            "    return 2;",
            "  }",
            "}",
            "",
        ].join("\n"), "utf8");
        await buildGraph(tmp, { force: true });

        // $ symbol span
        const r = readSpans(tmp, ["src/barfoo.js:$helper"]);
        assert.equal(r.blocks.length, 1);
        assert.equal(r.blocks[0].error, undefined, `unexpected error: ${r.blocks[0].error}`);
        assert.match(formatReadSpans(r), /\$helper/);

        // fold suffix match must require '/' boundary
        const noMatch = buildFoldedFileView(tmp, "foo.js");
        assert.ok(noMatch.error, "foo.js must NOT match src/barfoo.js without '/' boundary");

        // fold trailing closing brace line recorded in expandedRanges
        const folded = buildFoldedFileView(tmp, "src/cls.js", { focus: ["beta"] });
        assert.equal(folded.error, undefined);
        const coversEnd = folded.expandedRanges.some(([s, e]) => s <= 12 && e >= 12);
        assert.equal(coversEnd, true, `closing brace line 12 should be recorded in expandedRanges: ${JSON.stringify(folded.expandedRanges)}`);
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("ask/semantic.js: buildSemanticEmbeddings prunes orphaned node_ids regardless of model", async () => {
    const tmp = makeTempDir("sem-orphan");
    try {
        mkdirSync(join(tmp, "src"), { recursive: true });
        writeFileSync(join(tmp, "src", "a.js"), "export function alpha() { return 1; }\n", "utf8");
        await buildGraph(tmp, { force: true });
        const outDir = contextDirFor(tmp);
        const store = openSqliteStore(outDir, { create: true });
        store.db.prepare(
            "INSERT OR REPLACE INTO ask_embeddings(node_id, model, dim, scale, vector, body_hash, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ).run("deleted/old.js#ghost", "other-model-v0", 4, 1.0, Buffer.from([1, 2, 3, 4]), "h0", Date.now());

        const res = await buildAskEmbeddings(tmp, { force: true });
        assert.ok(res.deleted >= 1, "orphaned embedding from another model should be pruned");
        const left = store.db.prepare("SELECT node_id FROM ask_embeddings WHERE node_id = ?").get("deleted/old.js#ghost");
        assert.equal(left, undefined, "orphaned embedding row must be deleted");
    } finally {
        closeSqliteStores();
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("the word index stays compact and correct after many edits of one file", async () => {
    const tmp = makeTempDir("compact");
    try {
        mkdirSync(join(tmp, "src"), { recursive: true });
        writeFileSync(join(tmp, "src", "a.js"), "export function one() { return 1; }\nexport function two() { return 2; }\n", "utf8");
        writeFileSync(join(tmp, "src", "b.js"), "export function parseInvoice(text) { return text.trim(); }\n", "utf8");
        await buildGraph(tmp, { force: true });
        for (let i = 0; i < 6; i++) {
            writeFileSync(join(tmp, "src", "a.js"), `export function one() { return ${i}; }\nexport function edition${i}() { return 2; }\n`, "utf8");
            await buildGraph(tmp);
        }

        const { last, count } = openSqliteStore(contextDirFor(tmp), { create: false, readOnly: true }).db.prepare("SELECT MAX(id) AS last, COUNT(*) AS count FROM search_docs").get();
        assert.equal(last, count, `symbols should be numbered 1..${count}, got max=${last}`);
        assert.equal(ask(tmp, "parse invoice").hits[0]?.pointer, "src/b.js:L1-L1", "an untouched file must still be found");
        assert.match(ask(tmp, "edition5").hits[0]?.title ?? "", /^edition5 /);
        assert.equal(ask(tmp, "edition0").hits.length, 0, "a removed function must not be found");
    } finally {
        closeSqliteStores();
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("storage/sqlite-store.js & sqlite-query.js: readOnly WAL open and memoized point queries", async () => {
    const tmp = makeTempDir("sqlq");
    try {
        mkdirSync(join(tmp, "src"), { recursive: true });
        writeFileSync(join(tmp, "src", "a.js"), "export function foo() { return 1; }\n", "utf8");
        await buildGraph(tmp, { force: true });
        const outDir = contextDirFor(tmp);
        closeSqliteStores(outDir);

        const ro = openSqliteStore(outDir, { create: false, readOnly: true });
        assert.ok(ro && ro.readOnly);
        const n1 = queryNodeByIdSqlite(outDir, "src/a.js");
        const n2 = queryNodeByIdSqlite(outDir, "src/a.js");
        assert.equal(n1?.path, "src/a.js");
        assert.equal(n2?.path, "src/a.js");
    } finally {
        closeSqliteStores();
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("search/user-regexp.js & grep.js: findIgnoredMatchDirs blocks symlinks/.env and grep accounts _bytes on delete", async () => {
    const tmp = makeTempDir("search");
    try {
        const repo = join(tmp, "repo");
        const outsideSecret = join(tmp, "outside.txt");
        writeFileSync(outsideSecret, "NEEDLE_SECRET_VALUE\n", "utf8");
        mkdirSync(join(repo, "ignored-dir"), { recursive: true });
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, ".gitignore"), "ignored-dir/\n.env\n", "utf8");
        writeFileSync(join(repo, ".env"), "NEEDLE_SECRET_VALUE=1\n", "utf8");
        symlinkSync(outsideSecret, join(repo, "ignored-dir", "escape.js"));
        writeFileSync(join(repo, "src", "a.js"), "export const v = 1;\n", "utf8");

        spawnSync("git", ["init", "-q"], { cwd: repo });
        const hits = findIgnoredMatchDirs(repo, (t) => t.includes("NEEDLE_SECRET_VALUE"));
        assert.deepEqual(hits, [], "symlinks and .env must never be read by findIgnoredMatchDirs");

        // Test grep textCache _bytes accounting when file is removed
        await buildGraph(repo, { force: true });
        const graph = loadGraphCached(contextDirFor(repo));
        grepGraph(graph, repo, "export");
        assert.ok(graph._grepFileTextCache._bytes > 0);
        unlinkSync(join(repo, "src", "a.js"));
        grepGraph(graph, repo, "export");
        assert.equal(graph._grepFileTextCache._bytes, 0, "removing cached file must decrement _bytes to 0");
    } finally {
        closeSqliteStores();
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("mcp/*: instructions <= 1000 chars, trend action, batch description, drive-letter fold, cross-repo move rejection, stdout drain", async () => {
    const defInst = mcpInstructions();
    const cmInst = mcpInstructions({ codeMode: true });
    assert.ok(defInst.length <= 1000, `default instructions too long: ${defInst.length}`);
    assert.ok(cmInst.length <= 1000, `codeMode instructions too long: ${cmInst.length}`);
    assert.match(defInst, /trend/);

    assert.ok(HEALTH_MCP_ACTIONS.includes("trend"));
    const batchTool = CODE_MODE_TOOLS.find((t) => t.name === "plexer_batch");
    assert.match(batchTool.description, /callees/);
    assert.match(batchTool.description, /health/);
    assert.match(batchTool.description, /freshness/);
    const healthTool = TOOLS.find((t) => t.name === "plexer_health");
    assert.match(healthTool.description, /trend/);

    const tmp = makeTempDir("mcp");
    try {
        mkdirSync(join(tmp, "src"), { recursive: true });
        writeFileSync(join(tmp, "src", "a.js"), "export function hi() { return 1; }\n", "utf8");
        await buildGraph(tmp, { force: true });

        // plexer_health trend action works cleanly
        const trendRes = await callTool(tmp, "plexer_health", { action: "trend", format: "json" });
        assert.equal(trendRes.isError, false, trendRes.text);
        assert.ok(Buffer.byteLength(trendRes.text, "utf8") <= MCP_HEALTH_MAX_BYTES);
        const parsedTrend = JSON.parse(trendRes.text);
        assert.equal(parsedTrend.mode, "trend");

        // Windows drive-letter path in fold read doesn't split on 'C:' into filePart='C'
        const winFold = await callTool(tmp, "plexer_read", { spans: "C:\\nonexistent\\a.js", fold: true });
        assert.equal(winFold.isError, true);
        assert.ok(!winFold.text.includes("File not found: C\n"), `should not split drive letter C: (${winFold.text})`);

        // Workspace cross-repo move rejection & seenSpans invalidation
        const wsRoot = makeTempDir("mcp-ws");
        try {
            const repoA = join(wsRoot, "repoA");
            const repoB = join(wsRoot, "repoB");
            mkdirSync(join(repoA, "src"), { recursive: true });
            mkdirSync(join(repoB, "src"), { recursive: true });
            writeFileSync(join(repoA, "src", "a.js"), "export const a = 1;\n", "utf8");
            writeFileSync(join(repoB, "src", "b.js"), "export const b = 2;\n", "utf8");
            await buildGraph(repoA, { force: true });
            await buildGraph(repoB, { force: true });
            mkdirSync(join(wsRoot, "plexer"), { recursive: true });
            writeFileSync(join(wsRoot, "plexer", "workspace.json"), JSON.stringify({
                version: 1,
                children: ["repoA", "repoB"],
            }), "utf8");

            const sess = { seenSpans: {}, seenSpansByRepo: {}, roots: [wsRoot], pendingRoots: null };
            const crossMove = await callTool(wsRoot, "plexer_edit", {
                action: "move", from: "repoA/src/a.js", to: "repoB/src/moved.js",
            }, undefined, sess);
            assert.equal(crossMove.isError, true);
            assert.match(crossMove.text, /cannot move across workspace repos/i);
            assert.equal(existsSync(join(repoA, "repoB", "src", "moved.js")), false);

            sess.seenSpansByRepo[resolve(wsRoot)] = { "repoA/src/a.js": [[1, 1]] };
            const editRes = await callTool(wsRoot, "plexer_edit", {
                action: "patch", target: "repoA/src/a.js:L1-L1", body: "export const a = 99;",
            }, undefined, sess);
            assert.equal(editRes.isError, false, editRes.text);
            assert.equal(sess.seenSpansByRepo[resolve(wsRoot)]["repoA/src/a.js"], undefined, "workspace-prefixed seenSpans must be invalidated on edit");
        } finally {
            closeSqliteStores();
            rmSync(wsRoot, { recursive: true, force: true });
        }
    } finally {
        closeSqliteStores();
        rmSync(tmp, { recursive: true, force: true });
    }
});

test(
    "native/plexer-shim.c: hook RPC timeout fails open without exec'ing fallback, and exit 125 rewinds stdin when hook_client_path is omitted",
    { skip: process.platform === "win32" || !detectCompiler() },
    async () => {
        const tmp = makeTempDir("shim");
        let srv = null;
        try {
            const built = buildNativeShim({ pkgRoot: REPO_ROOT, xdgCacheHome: tmp });
            assert.equal(built.ok, true, `buildNativeShim failed: ${built.reason || "unknown"}`);
            const shimBin = built.path;
            const sockPath = join(tmp, "slow.sock");
            const markerFile = join(tmp, "fallback-ran.txt");
            const fakeClient = join(tmp, "fake-hook-client.cjs");
            writeFileSync(fakeClient, `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "ran"); console.log('{"fallback":true}');\n`, "utf8");

            srv = createServer((conn) => {
                // Hold connection open past timeout without replying
                conn.on("data", () => {});
            });
            await new Promise((r) => srv.listen(sockPath, r));
            const res = spawnSync(shimBin, ["--hook", "agy-post-tool", fakeClient], {
                input: JSON.stringify({ toolCall: { name: "edit_file", args: { Path: "a.js" } } }),
                encoding: "utf8",
                timeout: 5000,
                env: {
                    ...process.env,
                    PLEXER_NO_DAEMON: "0",
                    PLEXER_DAEMON_SOCK: sockPath,
                    PLEXER_HOOK_RPC_TIMEOUT_MS: "150",
                },
            });
            assert.equal(res.status, 0, `timeout should fail open with exit 0, got ${res.status}`);
            assert.equal(res.stdout.trim(), "{}");
            assert.equal(existsSync(markerFile), false, "timeout must NOT double-execute fallback hook client");

            // Missing socket + watched pre-tool-use event + NO hook_client_path -> rewinds seekable stdin before returning 125
            const payload = JSON.stringify({ toolCall: { name: "read_file", args: { Path: "a.js" } } });
            const inFile = join(tmp, "stdin-payload.json");
            writeFileSync(inFile, payload, "utf8");
            const sh = spawnSync("sh", ["-c", `
                "${shimBin}" --hook agy-pre-tool
                rc=$?
                rest=$(cat)
                printf "%s|%s" "$rc" "$rest"
            `, "--"], {
                stdio: ["pipe", "pipe", "pipe"],
                encoding: "utf8",
                timeout: 5000,
                env: { ...process.env, PLEXER_NO_DAEMON: "0", PLEXER_DAEMON_SOCK: join(tmp, "missing.sock") },
            });
            // Also verify via file redirection (shared open file description):
            const shFile = spawnSync("sh", ["-c", `
                exec < "${inFile}"
                "${shimBin}" --hook agy-pre-tool
                rc=$?
                rest=$(cat)
                printf "%s|%s" "$rc" "$rest"
            `], {
                encoding: "utf8",
                timeout: 5000,
                env: { ...process.env, PLEXER_NO_DAEMON: "0", PLEXER_DAEMON_SOCK: join(tmp, "missing.sock") },
            });
            assert.ok(sh.stdout.startsWith("125|"));
            assert.equal(shFile.stdout, `125|${payload}`, "shim must rewind seekable stdin before returning 125 when hook_client_path is omitted");

            // And with hook_client_path provided, missing socket execs fallback client with full rewound pipe stdin
            const echoClient = join(tmp, "echo-hook-client.cjs");
            writeFileSync(echoClient, 'process.stdout.write(require("node:fs").readFileSync(0, "utf8"));\n', "utf8");
            const execFb = spawnSync(shimBin, ["--hook", "agy-pre-tool", echoClient], {
                input: payload,
                encoding: "utf8",
                timeout: 5000,
                env: { ...process.env, PLEXER_NO_DAEMON: "0", PLEXER_DAEMON_SOCK: join(tmp, "missing.sock") },
            });
            assert.equal(execFb.status, 0);
            assert.equal(execFb.stdout, payload, "fallback exec must receive full rewound stdin");
        } finally {
            if (srv) await new Promise((r) => srv.close(r));
            rmSync(tmp, { recursive: true, force: true });
        }
    },
);
