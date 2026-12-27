import test, { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import {
    buildLspChildEnv,
    createJsonRpcLspClient,
    createJsonRpcParser,
    encodeJsonRpcMessage,
    filePathToUri,
} from "../../src/lsp/jsonrpc-client.js";
import {
    clearBinaryCache,
    detectRepoLspTargets,
    parseCliDiagnostics,
    resolveLuauLspExtras,
} from "../../src/lsp/registry.js";
import { createLspPool } from "../../src/lsp/pool.js";
import {
    diagnosticFingerprint,
    filterDeltaDiagnostics,
    formatDiagnostics,
    formatPostEditLspAdvisory,
    isNegativeTestFixturePath,
} from "../../src/lsp/format.js";
import { executePatchAction, executeRefactorAction, executeRenameAction } from "../../src/cli/commands/edit.js";
import { applyPlexerRename } from "../../src/edit/rename.js";
import { runStructuralRefactor } from "../../src/edit/refactor.js";
import { applyMultiFilePatch } from "../../src/edit/patch.js";
import { moveFileOrDir } from "../../src/edit/move.js";
import { buildGraph } from "../../src/graph/build.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { detectTestRunner, runImpactTests } from "../../src/test-runner/impact-test.js";
import { resolveSymbolIdentifierPos } from "../../src/lsp/fuse.js";
import { createHeadTailCapture, spawnCaptured } from "../../src/exec/process.js";
import { compressCommandOutput, shouldAutoCompressCommand } from "../../src/exec/compress.js";
import { resolveBinary } from "../../src/util/binary.js";
import { contextDirFor } from "../../src/util/paths.js";
import { isPidAlive, waitFor } from "../helpers/process.js";
import { invalidateSpanIfModified, stampSeenMtime } from "../../src/util/spans.js";
import { computeReadPreToolWidening, evaluateAgyPreTool } from "../../src/hooks/engine/pre-tool.js";
import { handleHostPreTool } from "../../src/hooks/adapters/claude.js";
import { handleHostPostTool } from "../../src/hooks/engine/post-tool.js";
import {
    evaluateSearchAndGatePreTool,
    rewriteShellExplorationCommand,
    unwrapHarmlessShellTail,
} from "../../src/hooks/agy/shell-rewrite.js";
import { collectPostEditLspAdvisory } from "../../src/hooks/engine/lsp-delta.js";
import { executeDiagAction } from "../../src/cli/commands/verify.js";
import { workspacePath } from "../../src/context/workspace-path.js";

/**
 * Wave 6 Track #2 Tests: Lazy Auto-Detect Warm JSON-RPC LSP Pool + CLI Type-Checker Fallback.
 * Zero external dependencies. Uses an in-test Node mock JSON-RPC 2.0 LSP server over stdio.
 */
describe("lsp: warm pool, CLI fallback and delta diagnostics", () => {
    const MOCK_LSP_SERVER_SOURCE = `
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';

const HEADER_SEP = Buffer.from('\\r\\n\\r\\n', 'ascii');
const INIT_DELAY_MS = Number.parseInt(process.argv[2] || '0', 10) || 0;
const SEND_CONFIG_REQ = process.argv.includes('--request-config');

let buf = Buffer.alloc(0);
let rootPath = process.cwd();
let shutdownSeen = false;
let nextServerReqId = 1000;

function send(msg) {
    const body = Buffer.from(JSON.stringify(msg), 'utf8');
    const header = Buffer.from(\`Content-Length: \${body.length}\\r\\n\\r\\n\`, 'ascii');
    process.stdout.write(Buffer.concat([header, body]));
}

function analyzeText(uri, text, version) {
    const lines = String(text || '').split(/\\r?\\n/);
    const diagnostics = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const errMatch = /ERROR(?:\\(([A-Z0-9_]+)\\))?:\\s*(.+)$/.exec(line);
        if (errMatch) {
            diagnostics.push({
                range: { start: { line: i, character: 2 }, end: { line: i, character: Math.max(3, line.length) } },
                severity: 1,
                code: errMatch[1] || 'MOCK_ERR',
                source: 'mock-lsp',
                message: errMatch[2].trim(),
            });
        }
        const warnMatch = /WARN(?:\\(([A-Z0-9_]+)\\))?:\\s*(.+)$/.exec(line);
        if (warnMatch) {
            diagnostics.push({
                range: { start: { line: i, character: 0 }, end: { line: i, character: Math.max(1, line.length) } },
                severity: 2,
                code: warnMatch[1] || 'MOCK_WARN',
                source: 'mock-lsp',
                message: warnMatch[2].trim(),
            });
        }
        const infoMatch = /INFO:\\s*(.+)$/.exec(line);
        if (infoMatch) {
            diagnostics.push({
                range: { start: { line: i, character: 0 }, end: { line: i, character: 1 } },
                severity: 3,
                code: 'MOCK_INFO',
                source: 'mock-lsp',
                message: infoMatch[1].trim(),
            });
        }
    }
    send({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri, version, diagnostics },
    });
}

function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const { id, method, params } = msg;

    if (method === 'initialize') {
        if (params?.rootUri) {
            try { rootPath = fileURLToPath(params.rootUri); } catch {}
        }
        const finishInit = () => {
            if (SEND_CONFIG_REQ) {
                send({
                    jsonrpc: '2.0',
                    id: nextServerReqId++,
                    method: 'workspace/configuration',
                    params: { items: [{ section: 'typescript' }] },
                });
            }
            send({
                jsonrpc: '2.0',
                id,
                result: {
                    capabilities: {
                        textDocumentSync: 1,
                        referencesProvider: true,
                        implementationProvider: true,
                    },
                },
            });
        };
        if (INIT_DELAY_MS > 0) {
            setTimeout(finishInit, INIT_DELAY_MS);
        } else {
            finishInit();
        }
        return;
    }

    if (method === 'initialized') return;

    if (method === 'textDocument/didOpen') {
        const td = params?.textDocument;
        if (td?.uri) analyzeText(td.uri, td.text, td.version);
        return;
    }

    if (method === 'textDocument/didChange') {
        const td = params?.textDocument;
        const text = params?.contentChanges?.[0]?.text ?? '';
        if (td?.uri) analyzeText(td.uri, text, td.version);
        return;
    }

    if (method === 'textDocument/references') {
        const refUri1 = pathToFileURL(join(rootPath, 'src', 'caller.ts')).href;
        const refUri2 = pathToFileURL(join(rootPath, 'src', 'index.ts')).href;
        send({
            jsonrpc: '2.0',
            id,
            result: [
                { uri: refUri1, range: { start: { line: 4, character: 6 }, end: { line: 4, character: 18 } } },
                { uri: refUri2, range: { start: { line: 11, character: 2 }, end: { line: 11, character: 14 } } },
            ],
        });
        return;
    }

    if (method === 'textDocument/implementation') {
        const implUri = pathToFileURL(join(rootPath, 'src', 'impl.ts')).href;
        send({
            jsonrpc: '2.0',
            id,
            result: [
                {
                    targetUri: implUri,
                    targetSelectionRange: { start: { line: 7, character: 13 }, end: { line: 7, character: 25 } },
                },
            ],
        });
        return;
    }

    if (method === 'shutdown') {
        shutdownSeen = true;
        send({ jsonrpc: '2.0', id, result: null });
        return;
    }

    if (method === 'exit') {
        process.exit(shutdownSeen ? 0 : 1);
    }

    if (id !== undefined && method) {
        send({ jsonrpc: '2.0', id, result: null });
    }
}

process.stdin.on('data', (chunk) => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    while (buf.length > 0) {
        const headerEnd = buf.indexOf(HEADER_SEP);
        if (headerEnd === -1) return;
        const header = buf.subarray(0, headerEnd).toString('ascii');
        const m = /content-length:\\s*(\\d+)/i.exec(header);
        const bodyStart = headerEnd + HEADER_SEP.length;
        if (!m) {
            buf = buf.subarray(bodyStart);
            continue;
        }
        const len = Number.parseInt(m[1], 10);
        if (buf.length < bodyStart + len) return;
        const body = buf.subarray(bodyStart, bodyStart + len);
        buf = buf.subarray(bodyStart + len);
        try {
            handleMessage(JSON.parse(body.toString('utf8')));
        } catch {}
    }
});
`;

    const MOCK_CLI_TSC_SOURCE = `
const lines = [
    "src/app.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
    "src/other.ts(4,1): warning TS6133: 'unused' is declared but its value is never read.",
];
process.stdout.write(lines.join('\\n') + '\\n');
process.exit(2);
`;

    let tmpRoot;
    let mockServerPath;
    let mockCliTscPath;

    async function waitForPidExit(pid, timeoutMs = 2000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (!isPidAlive(pid)) return true;
            await new Promise((r) => setTimeout(r, 20));
        }
        return !isPidAlive(pid);
    }

    function makeTempRepo(name, marker = "tsconfig.json") {
        const dir = join(tmpRoot, name);
        mkdirSync(join(dir, "src"), { recursive: true });
        if (marker) {
            writeFileSync(join(dir, marker), "{}\n", "utf8");
        }
        return dir;
    }

    function mockTsSpec({ initDelayMs = 0, requestConfig = false, lspEnabled = true, cliEnabled = false } = {}) {
        const lspArgs = [mockServerPath, String(initDelayMs)];
        if (requestConfig) lspArgs.push("--request-config");
        return [
            {
                id: "typescript",
                configMarkers: ["tsconfig.json"],
                extensions: [".ts", ".tsx"],
                lspBinaries: lspEnabled
                    ? [[process.execPath, lspArgs]]
                    : [["nonexistent-lsp-bin-xyz-999", ["--stdio"]]],
                cliFallback: cliEnabled ? [process.execPath, [mockCliTscPath]] : null,
                checkNodeModulesBin: false,
            },
        ];
    }

    before(() => {
        tmpRoot = mkdtempSync(join(tmpdir(), "plexer-wave6-lsp-"));
        mockServerPath = join(tmpRoot, "mock-lsp-server.mjs");
        mockCliTscPath = join(tmpRoot, "mock-tsc.mjs");
        writeFileSync(mockServerPath, MOCK_LSP_SERVER_SOURCE, "utf8");
        writeFileSync(mockCliTscPath, MOCK_CLI_TSC_SOURCE, "utf8");
    });

    after(() => {
        if (tmpRoot) {
            rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test("(a) UTF-8 multi-byte Content-Length framing, chunk splitting & live stdio round-trip", async () => {
        // 1. Unit framing: multi-byte UTF-8 payloads split byte-by-byte and coalesced
        const msg1 = { jsonrpc: "2.0", id: 1, result: { text: "Rocket 🚀 日本語 café naïve" } };
        const msg2 = { jsonrpc: "2.0", method: "notify", params: { sym: "λ→∞ — 漢字テスト" } };

        const raw1 = encodeJsonRpcMessage(msg1);
        const raw2 = encodeJsonRpcMessage(msg2);

        // Verify Content-Length uses UTF-8 byte length (strictly greater than JS string.length)
        const json1 = JSON.stringify(msg1);
        const expectedBytes = Buffer.byteLength(json1, "utf8");
        assert.ok(expectedBytes > json1.length, "UTF-8 byte length must exceed UTF-16 code unit length");
        assert.ok(raw1.toString("ascii", 0, 40).includes(`Content-Length: ${expectedBytes}\r\n\r\n`));

        // Feed both messages combined, split into 3-byte chunks (splits mid-header & mid-UTF-8 emoji/CJK!)
        const combined = Buffer.concat([raw1, raw2]);
        const received = [];
        const errors = [];
        const parser = createJsonRpcParser(
            (m) => received.push(m),
            (e) => errors.push(e),
        );
        for (let i = 0; i < combined.length; i += 3) {
            parser.push(combined.subarray(i, Math.min(combined.length, i + 3)));
        }
        assert.equal(errors.length, 0);
        assert.deepEqual(received, [msg1, msg2]);

        // Also test multiple messages in a single chunk + extra Content-Type header
        const withExtraHeader = Buffer.concat([
            Buffer.from(
                `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${expectedBytes}\r\n\r\n`,
                "ascii",
            ),
            Buffer.from(json1, "utf8"),
            raw2,
        ]);
        const received2 = [];
        const parser2 = createJsonRpcParser((m) => received2.push(m));
        parser2.push(withExtraHeader);
        assert.deepEqual(received2, [msg1, msg2]);

        // 2. Live child process round-trip with multi-byte UTF-8 diagnostic message
        const repo = makeTempRepo("utf8-live");
        const client = createJsonRpcLspClient({
            bin: process.execPath,
            args: [mockServerPath, "0", "--request-config"],
            cwd: repo,
            langId: "typescript",
        });
        try {
            await client.initialize(filePathToUri(repo));
            const file = join(repo, "src", "unicode.ts");
            const { version } = client.openOrUpdateDocument(
                file,
                'const s = "🚀"; // ERROR(TS9001): Invalid token 日本語 🚀 café\n',
                "typescript",
            );
            const res = await client.waitForDiagnostics(file, { timeoutMs: 1000, minVersion: version });
            assert.equal(res.timedOut, false);
            assert.equal(res.diagnostics.length, 1);
            assert.equal(res.diagnostics[0].code, "TS9001");
            assert.equal(res.diagnostics[0].message, "Invalid token 日本語 🚀 café");
        } finally {
            await client.shutdown();
        }
    });

    test("(b) Non-blocking cold boot + warm <50ms notifyFileChanged -> publishDiagnostics -> getCachedDiagnostics", async () => {
        const repo = makeTempRepo("cold-and-warm");
        const fileA = join(repo, "src", "a.ts");
        writeFileSync(fileA, "export const a = 1;\n", "utf8");

        const pool = createLspPool({
            maxServers: 2,
            idleMs: 60_000,
            specsOverride: mockTsSpec({ initDelayMs: 160 }),
        });

        try {
            // 1. Cold boot MUST NOT block when waitReady=false
            const t0 = performance.now();
            const coldClient = await pool.ensureWarmAsync(repo, "src/a.ts", { waitReady: false });
            const coldEnsureMs = performance.now() - t0;
            assert.equal(coldClient, null, "cold ensureWarmAsync(waitReady=false) must return null immediately");
            assert.ok(
                coldEnsureMs < 80,
                `cold ensureWarmAsync should be non-blocking, took ${coldEnsureMs.toFixed(1)}ms`,
            );

            // 2. notifyFileChanged during cold boot must NOT block and should queue the doc
            const t1 = performance.now();
            const notifyCold = pool.notifyFileChanged(
                repo,
                "src/a.ts",
                "const x = 1; // ERROR(TS2322): Type mismatch on boot\n",
            );
            const notifyColdMs = performance.now() - t1;
            assert.equal(notifyCold.warm, false);
            assert.equal(notifyCold.queued, true);
            assert.equal(notifyCold.langId, "typescript");
            // TR-008: verify cold notify queues without blocking for the 160ms initDelay
            assert.ok(
                notifyColdMs < 150,
                `cold notifyFileChanged should return before server initDelay, took ${notifyColdMs.toFixed(1)}ms`,
            );

            // 3. getCachedDiagnostics while cold must return immediately with warm: false
            const t2 = performance.now();
            const cachedCold = pool.getCachedDiagnostics(repo, "src/a.ts");
            const cachedColdMs = performance.now() - t2;
            assert.equal(cachedCold.warm, false);
            assert.deepEqual(cachedCold.diagnostics, []);
            assert.ok(
                cachedColdMs < 150,
                `queued getCachedDiagnostics should return immediately, took ${cachedColdMs.toFixed(1)}ms`,
            );

            // 4. Wait for warm completion; queued doc should have been flushed automatically
            const warmClient = await pool.ensureWarmAsync(repo, "src/a.ts", { waitReady: true });
            assert.ok(warmClient, "server should finish warming");
            const bootDiag = await warmClient.waitForDiagnostics(fileA, { timeoutMs: 1000, minVersion: 1 });
            assert.equal(bootDiag.diagnostics.length, 1);
            assert.equal(bootDiag.diagnostics[0].code, "TS2322");

            // 5. Measure warm incremental update round-trip (<50ms target)
            const prevSeq = warmClient.getDiagSeq(fileA);
            const tWarm = performance.now();
            const notifyWarm = pool.notifyFileChanged(
                repo,
                "src/a.ts",
                "const y = 2; // ERROR(TS2304): Cannot find name y\n",
            );
            assert.equal(notifyWarm.warm, true);
            assert.equal(notifyWarm.version, 2);
            const warmWait = await warmClient.waitForDiagnostics(fileA, {
                timeoutMs: 1000,
                minVersion: notifyWarm.version,
                sinceSeq: prevSeq,
            });
            const cachedWarm = pool.getCachedDiagnostics(repo, "src/a.ts");
            const warmRoundTripMs = performance.now() - tWarm;

            assert.equal(warmWait.timedOut, false);
            assert.equal(cachedWarm.warm, true);
            assert.equal(cachedWarm.langId, "typescript");
            assert.equal(cachedWarm.diagnostics.length, 1);
            assert.equal(cachedWarm.diagnostics[0].file, "src/a.ts");
            assert.equal(cachedWarm.diagnostics[0].code, "TS2304");
            assert.ok(
                warmRoundTripMs < 500,
                `warm incremental round-trip should stay fast (<500ms under load), took ${warmRoundTripMs.toFixed(1)}ms`,
            );

            // 6. Clean edit clears diagnostics
            const prevSeq2 = warmClient.getDiagSeq(fileA);
            const notifyClean = pool.notifyFileChanged(repo, "src/a.ts", "export const clean = true;\n");
            await warmClient.waitForDiagnostics(fileA, {
                timeoutMs: 1000,
                minVersion: notifyClean.version,
                sinceSeq: prevSeq2,
            });
            const cachedClean = pool.getCachedDiagnostics(repo, "src/a.ts");
            assert.equal(cachedClean.warm, true);
            assert.deepEqual(cachedClean.diagnostics, []);
        } finally {
            await pool.shutdownAll();
        }
    });

    test("(c) queryTypeEdges returns null when cold and exact repo-relative references + implementations when warm", async () => {
        const repo = makeTempRepo("type-edges");
        writeFileSync(join(repo, "src", "service.ts"), "export interface Service { run(): void }\n", "utf8");

        const pool = createLspPool({
            maxServers: 2,
            idleMs: 60_000,
            specsOverride: mockTsSpec({ initDelayMs: 0, requestConfig: true }),
        });

        try {
            // Cold: returns null without blocking or spawning
            const coldEdges = await pool.queryTypeEdges(repo, "src/service.ts", 1, 17);
            assert.equal(coldEdges, null);
            assert.equal(pool.getStatus().activeCount, 0);

            // Warm server
            await pool.ensureWarmAsync(repo, "src/service.ts", { waitReady: true });

            // Warm: returns exact references & implementations with repo-relative paths + 1-based lines
            const edges = await pool.queryTypeEdges(repo, "src/service.ts", 1, 17, { timeoutMs: 1000 });
            assert.ok(edges);
            assert.equal(edges.langId, "typescript");
            assert.deepEqual(edges.references, [
                { file: "src/caller.ts", line: 5, col: 7, endLine: 5, endCol: 19 },
                { file: "src/index.ts", line: 12, col: 3, endLine: 12, endCol: 15 },
            ]);
            assert.deepEqual(edges.implementations, [
                { file: "src/impl.ts", line: 8, col: 14, endLine: 8, endCol: 26 },
            ]);
        } finally {
            await pool.shutdownAll();
        }
    });

    test("(d) strict maxServers: 2 LRU eviction shuts down the least-recently-used server on 3rd repo", async () => {
        const repo1 = makeTempRepo("lru-1");
        const repo2 = makeTempRepo("lru-2");
        const repo3 = makeTempRepo("lru-3");

        const pool = createLspPool({
            maxServers: 2,
            idleMs: 60_000,
            specsOverride: mockTsSpec({ initDelayMs: 0 }),
        });

        try {
            const c1 = await pool.ensureWarmAsync(repo1, "src/a.ts", { waitReady: true });
            const c2 = await pool.ensureWarmAsync(repo2, "src/b.ts", { waitReady: true });
            const pid1 = c1.pid;
            const pid2 = c2.pid;
            assert.ok(isPidAlive(pid1));
            assert.ok(isPidAlive(pid2));
            assert.equal(pool.getStatus().activeCount, 2);

            // Touch repo1 so repo2 becomes LRU (testing true LRU, not just FIFO!)
            pool.getCachedDiagnostics(repo1, "src/a.ts");

            // Start repo3 -> repo2 MUST be evicted and shut down
            const c3 = await pool.ensureWarmAsync(repo3, "src/c.ts", { waitReady: true });
            const pid3 = c3.pid;

            assert.equal(pool.getStatus().activeCount, 2);
            const exited2 = await waitForPidExit(pid2, 2000);
            assert.equal(exited2, true, "evicted LRU server (repo2) process must exit");
            assert.equal(isPidAlive(pid1), true, "recently touched repo1 server must remain alive");
            assert.equal(isPidAlive(pid3), true, "newly warmed repo3 server must remain alive");

            // Verify repo2 is cold while repo1 & repo3 are warm
            assert.equal(pool.getCachedDiagnostics(repo2, "src/b.ts").warm, false);
            assert.equal(pool.getCachedDiagnostics(repo1, "src/a.ts").warm, true);
            assert.equal(pool.getCachedDiagnostics(repo3, "src/c.ts").warm, true);
        } finally {
            await pool.shutdownAll();
        }
    });

    test("slow LSP initialization has its own deadline and does not count as idle time", async () => {
        const repo = makeTempRepo("slow-boot");
        const pool = createLspPool({ idleMs: 60, specsOverride: mockTsSpec({ initDelayMs: 180 }) });
        try {
            await pool.ensureWarmAsync(repo, "src/a.ts");
            const ready = pool.ensureWarmAsync(repo, "src/a.ts", { waitReady: true });
            assert.equal(pool.getStatus().servers[0].idleRemainingMs, null);
            const client = await ready;
            assert.ok(client);
            assert.equal(pool.getStatus().servers[0].status, "ready");
            assert.ok(await waitForPidExit(client.pid, 1500));
        } finally {
            await pool.shutdownAll();
        }
    });

    test("(e) idle reap automatically kills idle servers and resets timer on activity", async () => {
        const repo = makeTempRepo("idle-reap");
        const pool = createLspPool({
            maxServers: 2,
            idleMs: 160,
            specsOverride: mockTsSpec({ initDelayMs: 0 }),
        });

        try {
            const client = await pool.ensureWarmAsync(repo, "src/a.ts", { waitReady: true });
            const pid = client.pid;
            assert.ok(isPidAlive(pid));
            assert.equal(pool.getStatus().activeCount, 1);

            // Activity at ~80ms resets idle timer so server stays alive past original 160ms
            await new Promise((r) => setTimeout(r, 80));
            assert.equal(pool.getCachedDiagnostics(repo, "src/a.ts").warm, true);
            await new Promise((r) => setTimeout(r, 100));
            assert.equal(pool.getStatus().activeCount, 1, "touched server should still be alive");
            assert.equal(isPidAlive(pid), true);

            // Stop touching -> idle reap triggers and shuts down child process
            const exited = await waitForPidExit(pid, 1500);
            assert.equal(exited, true, "idle server child process must be reaped");
            assert.equal(pool.getStatus().activeCount, 0);
        } finally {
            await pool.shutdownAll();
        }
    });

    test("(f) registry detection, CLI diagnostic parsers (5 ecosystems), and runDiagnostics CLI fallback", async () => {
        const root = "/workspace/demo";

        // 1. TypeScript (tsc)
        const tscOut = [
            "src/foo.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
            "  Type 'string' is not comparable to type 'number'.",
            "src/bar.ts:3:9 - warning TS6133: 'x' is declared but its value is never read.",
        ].join("\n");
        const tscDiags = parseCliDiagnostics("typescript", tscOut, "", root);
        assert.equal(tscDiags.length, 2);
        assert.equal(tscDiags[0].file, "src/foo.ts");
        assert.equal(tscDiags[0].line, 12);
        assert.equal(tscDiags[0].col, 5);
        assert.equal(tscDiags[0].severity, "error");
        assert.equal(tscDiags[0].code, "TS2322");
        assert.equal(tscDiags[0].source, "tsc");
        assert.match(tscDiags[0].message, /Type 'string' is not assignable/);
        assert.equal(tscDiags[1].severity, "warning");
        assert.equal(tscDiags[1].code, "TS6133");

        // 2. Luau (luau-lsp analyze)
        const luauOut = [
            "src/init.luau(14,5-16,12): TypeError: Type 'string' could not be converted into 'number'",
            "src/init.luau(20,1-20,9): LocalUnused: Variable 'tmp' is never used",
        ].join("\n");
        const luauDiags = parseCliDiagnostics("luau", luauOut, "", root);
        assert.equal(luauDiags.length, 2);
        assert.equal(luauDiags[0].file, "src/init.luau");
        assert.equal(luauDiags[0].line, 14);
        assert.equal(luauDiags[0].col, 5);
        assert.equal(luauDiags[0].endLine, 16);
        assert.equal(luauDiags[0].severity, "error");
        assert.equal(luauDiags[0].code, "TypeError");
        assert.equal(luauDiags[0].source, "luau-lsp");
        assert.equal(luauDiags[1].severity, "warning");
        assert.equal(luauDiags[1].code, "LocalUnused");

        // 3. Python (pyright --outputjson)
        const pyrightOut = JSON.stringify({
            generalDiagnostics: [
                {
                    file: `${root}/app/main.py`,
                    severity: "error",
                    message: 'Argument of type "str" cannot be assigned to parameter "n" of type "int"',
                    rule: "reportArgumentType",
                    range: { start: { line: 9, character: 4 }, end: { line: 9, character: 10 } },
                },
                {
                    file: `${root}/app/main.py`,
                    severity: "information",
                    message: 'Type of "x" is "int"',
                    range: { start: { line: 2, character: 0 }, end: { line: 2, character: 1 } },
                },
            ],
        });
        const pyDiags = parseCliDiagnostics("python", pyrightOut, "", root);
        assert.equal(pyDiags.length, 2);
        assert.equal(pyDiags[0].file, "app/main.py");
        assert.equal(pyDiags[0].line, 10); // 0-based -> 1-based
        assert.equal(pyDiags[0].col, 5);
        assert.equal(pyDiags[0].severity, "error");
        assert.equal(pyDiags[0].code, "reportArgumentType");
        assert.equal(pyDiags[0].source, "pyright");
        assert.equal(pyDiags[1].severity, "info");

        // 4. Rust (cargo check --message-format=json)
        const cargoOut = [
            JSON.stringify({
                reason: "compiler-message",
                message: {
                    message: "mismatched types",
                    code: { code: "E0308" },
                    level: "error",
                    spans: [
                        {
                            file_name: "src/lib.rs",
                            line_start: 22,
                            line_end: 22,
                            column_start: 14,
                            column_end: 20,
                            is_primary: true,
                            label: "expected `u32`, found `&str`",
                        },
                    ],
                },
            }),
            JSON.stringify({
                reason: "compiler-message",
                message: { message: "aborting due to 1 previous error", level: "error", spans: [] },
            }),
        ].join("\n");
        const rustDiags = parseCliDiagnostics("rust", cargoOut, "", root);
        assert.equal(rustDiags.length, 1);
        assert.equal(rustDiags[0].file, "src/lib.rs");
        assert.equal(rustDiags[0].line, 22);
        assert.equal(rustDiags[0].col, 14);
        assert.equal(rustDiags[0].code, "E0308");
        assert.equal(rustDiags[0].severity, "error");
        assert.equal(rustDiags[0].source, "cargo");

        // 5. Go (go vet ./...)
        const goErr = [
            "# example.com/demo",
            "./cmd/main.go:15:2: fmt.Printf format %d has arg name of wrong type string",
            "./cmd/main.go:28:10: undefined: missingFunc",
        ].join("\n");
        const goDiags = parseCliDiagnostics("go", "", goErr, root);
        assert.equal(goDiags.length, 2);
        assert.equal(goDiags[0].file, "cmd/main.go");
        assert.equal(goDiags[0].line, 15);
        assert.equal(goDiags[0].col, 2);
        assert.equal(goDiags[0].severity, "warning");
        assert.equal(goDiags[0].source, "go-vet");
        assert.equal(goDiags[1].severity, "error");

        // 6. Registry config-marker gating & local ./node_modules/.bin detection
        const emptyRepo = makeTempRepo("no-config-repo", null);
        assert.deepEqual(
            detectRepoLspTargets(emptyRepo, {
                extraSpecs: mockTsSpec({ lspEnabled: true, cliEnabled: true }),
                replaceSpecs: true,
            }),
            [],
            "must NOT detect LSP target when project config marker is missing",
        );

        const localBinRepo = makeTempRepo("local-node-bin");
        const binDir = join(localBinRepo, "node_modules", ".bin");
        mkdirSync(binDir, { recursive: true });
        const fakeTsc = join(binDir, process.platform === "win32" ? "tsc.cmd" : "tsc");
        const fakeTsLs = join(
            binDir,
            process.platform === "win32" ? "typescript-language-server.cmd" : "typescript-language-server",
        );
        writeFileSync(fakeTsc, "#!/bin/sh\nexit 0\n", "utf8");
        writeFileSync(fakeTsLs, "#!/bin/sh\nexit 0\n", "utf8");
        if (process.platform !== "win32") {
            chmodSync(fakeTsc, 0o755);
            chmodSync(fakeTsLs, 0o755);
        }
        clearBinaryCache();
        // Security default: untrusted repo-local node_modules/.bin is NOT auto-executed without explicit opt-in
        const detectedDefault = detectRepoLspTargets(localBinRepo, { filePath: "src/index.ts" });
        const tsDefault = detectedDefault.find((t) => t.id === "typescript");
        assert.ok(
            !tsDefault || (tsDefault.lspCmd?.bin !== fakeTsLs && tsDefault.cliCmd?.bin !== fakeTsc),
            "default detection must not auto-select untrusted repo-local node_modules/.bin",
        );

        const detectedLocal = detectRepoLspTargets(localBinRepo, { filePath: "src/index.ts", allowLocalBin: true });
        const tsMatch = detectedLocal.find((t) => t.id === "typescript");
        assert.ok(tsMatch, "should detect typescript via local node_modules/.bin when allowLocalBin is opted in");
        assert.equal(tsMatch.configFile, "tsconfig.json");
        assert.equal(tsMatch.lspCmd.bin, fakeTsLs);
        assert.equal(tsMatch.cliCmd.bin, fakeTsc);

        // 7. runDiagnostics automatic CLI fallback when LSP binary is missing
        const fallbackRepo = makeTempRepo("cli-fallback-repo");
        writeFileSync(join(fallbackRepo, "src", "app.ts"), 'const n: number = "oops";\n', "utf8");

        const fallbackPool = createLspPool({
            maxServers: 2,
            idleMs: 60_000,
            specsOverride: mockTsSpec({ lspEnabled: false, cliEnabled: true }),
        });
        try {
            // Repo-wide fallback
            const allRes = await fallbackPool.runDiagnostics(fallbackRepo);
            assert.equal(allRes.source, "cli");
            assert.equal(allRes.langId, "typescript");
            assert.equal(allRes.warm, false);
            assert.equal(allRes.diagnostics.length, 2);

            // File-scoped fallback filters to requested file
            const fileRes = await fallbackPool.runDiagnostics(fallbackRepo, { file: "src/app.ts" });
            assert.equal(fileRes.source, "cli");
            assert.equal(fileRes.diagnostics.length, 1);
            assert.equal(fileRes.diagnostics[0].file, "src/app.ts");
            assert.equal(fileRes.diagnostics[0].code, "TS2322");
        } finally {
            await fallbackPool.shutdownAll();
        }

        // 8. runDiagnostics uses warm LSP when available
        const lspDiagRepo = makeTempRepo("lsp-diag-repo");
        writeFileSync(
            join(lspDiagRepo, "src", "check.ts"),
            "const bad = 1; // ERROR(TS2551): Property does not exist\n",
            "utf8",
        );
        const lspPool = createLspPool({
            maxServers: 2,
            idleMs: 60_000,
            specsOverride: mockTsSpec({ lspEnabled: true, cliEnabled: true }),
        });
        try {
            const res = await lspPool.runDiagnostics(lspDiagRepo, { file: "src/check.ts", preferLsp: true });
            assert.equal(res.source, "lsp");
            assert.equal(res.warm, true);
            assert.equal(res.diagnostics.length, 1);
            assert.equal(res.diagnostics[0].code, "TS2551");
        } finally {
            await lspPool.shutdownAll();
        }
    });

    test("(g) formatDiagnostics & formatPostEditLspAdvisory compactness and zero-noise when clean", () => {
        // 1. Zero-noise when clean, info-only, low-signal unused warnings, or other files
        assert.equal(formatPostEditLspAdvisory([], "src/a.ts"), "");
        assert.equal(
            formatPostEditLspAdvisory(
                [
                    { file: "src/a.ts", line: 3, col: 1, severity: "info", code: "INFO1", message: "hint" },
                    {
                        file: "src/a.ts",
                        line: 4,
                        col: 1,
                        severity: "warning",
                        code: "TS6133",
                        message: "'x' is declared but its value is never read.",
                    },
                    {
                        file: "src/a.ts",
                        line: 5,
                        col: 1,
                        severity: "warning",
                        code: "LocalUnused",
                        message: "Variable 'y' is never used",
                    },
                    {
                        file: "src/other.ts",
                        line: 10,
                        col: 1,
                        severity: "error",
                        code: "TS2322",
                        message: "Other file error",
                    },
                ],
                "src/a.ts",
            ),
            "",
        );

        // 2. Single error on edited file -> 1-line compact advisory
        const single = formatPostEditLspAdvisory(
            [
                {
                    file: "src/a.ts",
                    line: 12,
                    col: 5,
                    severity: "error",
                    code: "TS2322",
                    message: "Type 'string' is not assignable to type 'number'.",
                },
            ],
            "src/a.ts",
        );
        assert.ok(single.startsWith("[plexer lsp] src/a.ts:12 [TS2322]"));
        assert.equal(single.includes("\n"), false);
        assert.ok(Buffer.byteLength(single, "utf8") <= 320);

        // 3. Multiple diagnostics capped by maxItems and strict maxBytes (<= 2 lines)
        const many = [
            {
                file: "src/a.ts",
                line: 20,
                col: 1,
                severity: "warning",
                code: "W1",
                message: "Possible null dereference on config object",
            },
            {
                file: "src/a.ts",
                line: 5,
                col: 1,
                severity: "error",
                code: "TS2322",
                message: "Type mismatch in return value of processRequest handler",
            },
            {
                file: "src/a.ts",
                line: 9,
                col: 1,
                severity: "error",
                code: "TS2304",
                message: "Cannot find name missingIdentifier in current lexical scope",
            },
            {
                file: "src/a.ts",
                line: 15,
                col: 1,
                severity: "error",
                code: "TS2345",
                message: "Argument of type boolean is not assignable to parameter of type string",
            },
            {
                file: "src/a.ts",
                line: 25,
                col: 1,
                severity: "error",
                code: "TS2554",
                message: "Expected 2 arguments, but got 1",
            },
        ];
        const compact = formatPostEditLspAdvisory(many, "src/a.ts", { maxItems: 3, maxBytes: 220 });
        assert.ok(compact.startsWith("[plexer lsp] src/a.ts (4E/1W):"));
        assert.ok(
            Buffer.byteLength(compact, "utf8") <= 220,
            `expected <=220 bytes, got ${Buffer.byteLength(compact, "utf8")}`,
        );
        assert.ok(compact.split("\n").length <= 2, "PostToolUse advisory must stay within 1-2 lines");

        // 4. formatDiagnostics for `plexer diag`
        const cleanReport = formatDiagnostics({ source: "lsp", langId: "typescript", diagnostics: [], elapsedMs: 4 });
        assert.equal(cleanReport, "[plexer diag] no problems (typescript, 0.0 s)");

        const fullReport = formatDiagnostics(
            { source: "cli", langId: "typescript", diagnostics: many, elapsedMs: 310 },
            { maxItems: 2, maxBytes: 500 },
        );
        assert.match(fullReport, /^\[plexer diag\] 4 errors, 1 warning \(typescript, 0\.3 s\)/);
        assert.match(fullReport, /\+3 more/);
        assert.ok(Buffer.byteLength(fullReport, "utf8") <= 500);
    });

    test("(h) request timeout, child crash rejection, and LSP-crash CLI fallback", async () => {
        const repo = makeTempRepo("crash-fallback");
        writeFileSync(join(repo, "src", "app.ts"), 'const bad: number = "x";\n', "utf8");

        // 1. Per-request timeout rejects cleanly without hanging
        const slowClient = createJsonRpcLspClient({
            bin: process.execPath,
            args: [mockServerPath, "500"],
            cwd: repo,
            langId: "typescript",
        });
        try {
            await assert.rejects(() => slowClient.initialize(repo, { timeoutMs: 60 }), /timed out/i);
        } finally {
            await slowClient.shutdown();
        }

        // 2. Child immediate crash rejects pending initialize and runDiagnostics falls back to CLI
        const crashingSpecs = [
            {
                id: "typescript",
                configMarkers: ["tsconfig.json"],
                extensions: [".ts"],
                lspBinaries: [[process.execPath, ["-e", "process.exit(1)"]]],
                cliFallback: [process.execPath, [mockCliTscPath]],
                checkNodeModulesBin: false,
            },
        ];
        const pool = createLspPool({
            maxServers: 2,
            idleMs: 60_000,
            specsOverride: crashingSpecs,
        });
        try {
            const res = await pool.runDiagnostics(repo, { file: "src/app.ts", preferLsp: true });
            assert.equal(res.source, "cli", "should automatically fall back to CLI when LSP crashes on startup");
            assert.equal(res.diagnostics.length, 1);
            assert.equal(res.diagnostics[0].code, "TS2322");
            assert.equal(pool.getStatus().activeCount, 0);
        } finally {
            await pool.shutdownAll();
        }
    });

    test("(i) zero-FP Luau auto-config, fail-closed Roblox defs, negative fixture skip, and delta-only filtering", () => {
        // 1. Negative test fixture paths are skipped
        assert.equal(isNegativeTestFixturePath("test/types/fail/Property.luau"), true);
        assert.equal(isNegativeTestFixturePath("tests/invalid/bad.ts"), true);
        assert.equal(isNegativeTestFixturePath("src/Edit.luau"), false);

        // 2. Roblox-global FP filtering & delta-only suppression
        const robloxFp = {
            file: "test/unit/Store.spec.luau",
            line: 2,
            col: 1,
            severity: "error",
            code: "1001",
            message: "Unknown global 'game'; consider assigning to it first",
        };
        assert.equal(formatPostEditLspAdvisory([robloxFp], "test/unit/Store.spec.luau"), "");
        assert.equal(
            formatPostEditLspAdvisory(
                [
                    {
                        file: "test/types/fail/Property.luau",
                        line: 21,
                        col: 1,
                        severity: "error",
                        code: "1000",
                        message: "Expected RefState",
                    },
                ],
                "test/types/fail/Property.luau",
            ),
            "",
        );

        const preExisting = {
            file: "src/Edit.luau",
            line: 17,
            col: 1,
            severity: "error",
            code: "1002",
            message: "Pre-existing type error",
        };
        const newlyAdded = {
            file: "src/Edit.luau",
            line: 90,
            col: 1,
            severity: "error",
            code: "1002",
            message: "New bug on edited line",
        };
        const delta = filterDeltaDiagnostics([preExisting, newlyAdded, robloxFp], {
            beforeFingerprints: [diagnosticFingerprint(preExisting)],
            relFile: "src/Edit.luau",
        });
        assert.equal(delta.length, 1);
        assert.equal(delta[0].message, "New bug on edited line");

        // RA-036: no prior snapshot (null) falls back to touched-line filtering...
        const spanDelta = filterDeltaDiagnostics([preExisting, newlyAdded], {
            beforeFingerprints: null,
            touchedLines: [88, 91],
            relFile: "src/Edit.luau",
        });
        assert.equal(spanDelta.length, 1);
        assert.equal(spanDelta[0].line, 90);
        // ...while an empty-but-real baseline means every current diagnostic is new
        const emptyBaseline = filterDeltaDiagnostics([preExisting, newlyAdded], {
            beforeFingerprints: [],
            touchedLines: [88, 91],
            relFile: "src/Edit.luau",
        });
        assert.deepEqual(
            emptyBaseline.map((d) => d.line).sort((a, b) => a - b),
            [17, 90],
        );

        // 3. Luau auto-wiring: fail-closed when Roblox project lacks defs, auto-wired when defs + sourcemap exist
        const rbxNoDef = makeTempRepo("rbx-no-def");
        writeFileSync(join(rbxNoDef, "default.project.json"), '{"name":"Game"}', "utf8");
        const prevEnvDefs = process.env.LUAU_LSP_DEFINITIONS;
        const prevXdg = process.env.XDG_CACHE_HOME;
        delete process.env.LUAU_LSP_DEFINITIONS;
        process.env.XDG_CACHE_HOME = join(rbxNoDef, ".empty-cache");
        try {
            const extrasMissing = resolveLuauLspExtras(rbxNoDef);
            assert.equal(extrasMissing.isRobloxProject, true);
            assert.equal(extrasMissing.missingRobloxDefs, true);

            writeFileSync(join(rbxNoDef, "globalTypes.d.luau"), "declare game: any\n", "utf8");
            writeFileSync(join(rbxNoDef, "sourcemap.json"), "{}", "utf8");
            writeFileSync(join(rbxNoDef, ".luaurc"), "{}", "utf8");
            const extrasWired = resolveLuauLspExtras(rbxNoDef);
            assert.equal(extrasWired.missingRobloxDefs, false);
            assert.ok(
                extrasWired.lspExtraArgs.some(
                    (a) => a.startsWith("--definitions=") && a.endsWith("globalTypes.d.luau"),
                ),
            );
            assert.ok(
                extrasWired.cliExtraArgs.some((a) => a.startsWith("--sourcemap=") && a.endsWith("sourcemap.json")),
            );
            assert.ok(extrasWired.lspExtraArgs.some((a) => a.startsWith("--base-luaurc=")));
        } finally {
            if (prevEnvDefs === undefined) delete process.env.LUAU_LSP_DEFINITIONS;
            else process.env.LUAU_LSP_DEFINITIONS = prevEnvDefs;
            if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME;
            else process.env.XDG_CACHE_HOME = prevXdg;
        }

        // 4. Python .venv/bin discovery with allowLocalBin: true
        const pyRepo = makeTempRepo("py-venv-bin");
        writeFileSync(join(pyRepo, "pyproject.toml"), '[project]\nname="demo"\n', "utf8");
        const venvBinDir = join(pyRepo, ".venv", process.platform === "win32" ? "Scripts" : "bin");
        mkdirSync(venvBinDir, { recursive: true });
        const fakePyright = join(venvBinDir, process.platform === "win32" ? "pyright.cmd" : "pyright");
        writeFileSync(fakePyright, '#!/bin/sh\necho "{}"\n', "utf8");
        if (process.platform !== "win32") chmodSync(fakePyright, 0o755);
        clearBinaryCache();
        const pyDetected = detectRepoLspTargets(pyRepo, { filePath: "src/app.py", allowLocalBin: true });
        const pyTarget = pyDetected.find((t) => t.id === "python");
        assert.ok(
            pyTarget && pyTarget.cliCmd?.bin === fakePyright,
            "should detect python .venv/bin/pyright when allowLocalBin is enabled",
        );
    });

    test("buildLspChildEnv injects ROKIT_ROOT for Rokit shims and preserves explicit overrides", () => {
        const base = { PATH: "/usr/bin", HOME: "/tmp/sterile" };
        const inferred = buildLspChildEnv("/home/user/.rokit/bin/luau-lsp", base);
        assert.equal(inferred.ROKIT_ROOT, "/home/user/.rokit");
        assert.equal(base.ROKIT_ROOT, undefined, "must not mutate caller env");

        const explicit = { ...base, ROKIT_ROOT: "/custom/rokit" };
        assert.equal(buildLspChildEnv("/home/user/.rokit/bin/luau-lsp", explicit), explicit);
        assert.equal(buildLspChildEnv("/usr/bin/luau-lsp", base), base);
        assert.equal(buildLspChildEnv("luau-lsp", base), base);
    });

    test("createJsonRpcLspClient cleans up descendant process-group children on shutdown", {
        skip: process.platform === "win32",
    }, async () => {
        const dir = makeTempRepo("lsp-pgroup");
        const pidFile = join(dir, "grandchild.pid");
        const wrapper = join(dir, "spawn-grandchild.mjs");
        writeFileSync(
            wrapper,
            [
                "import { spawn } from 'node:child_process';",
                "import { writeFileSync } from 'node:fs';",
                `const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' });`,
                `writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid), 'utf8');`,
                "setInterval(() => {}, 60000);",
            ].join("\n"),
            "utf8",
        );

        const client = createJsonRpcLspClient({ bin: process.execPath, args: [wrapper], cwd: dir, langId: "test" });
        const deadline = Date.now() + 3000;
        while (!existsSync(pidFile) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 25));
        }
        assert.ok(existsSync(pidFile), "wrapper should spawn grandchild");
        const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
        assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);

        await client.shutdown({ timeoutMs: 800 });

        const alive = !(await waitFor(() => !isPidAlive(grandchildPid)));
        assert.equal(alive, false, `grandchild PID ${grandchildPid} should be terminated with LSP process group`);
    });
});

describe("lsp: edit, LSP and impact-test fixes", () => {
    function withTempDir(prefix, fn) {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        return Promise.resolve()
            .then(() => fn(dir))
            .finally(() => rmSync(dir, { recursive: true, force: true }));
    }

    function writeFiles(root, files) {
        for (const [rel, content] of Object.entries(files)) {
            const abs = join(root, rel);
            mkdirSync(join(abs, ".."), { recursive: true });
            writeFileSync(abs, content, "utf8");
        }
    }

    function initGitRepo(root) {
        execFileSync("git", ["init", "-q"], { cwd: root });
        execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
        execFileSync("git", ["add", "-A"], { cwd: root });
        execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });
    }

    describe("Phase 2A — Rename Fixes (src/edit/rename.js)", () => {
        it("keepLspVerifiedRanges uses startIndex, preserves shorthand replacement metadata, and restores LSP-verified member sites", async () => {
            await withTempDir("plexer-rename-lsp-", async (repo) => {
                writeFiles(repo, {
                    "src/a.js": [
                        "export function oldFn(x) { return x + 1; }",
                        "export function wrap() {",
                        "    const obj = { oldFn };",
                        "    return obj.oldFn(2);",
                        "}",
                        "",
                    ].join("\n"),
                });
                const ctxDir = join(repo, ".ctx");
                await buildGraph(repo, { contextDir: ctxDir });
                const graph = loadGraphCached(ctxDir);
                const mockPool = {
                    async ensureWarmAsync() {
                        return {};
                    },
                    async queryTypeEdges() {
                        return {
                            langId: "typescript",
                            // Line 4 has `obj.oldFn(2)` which filterPropertyRanges skips as property access
                            references: [{ file: "src/a.js", line: 4, col: 15 }],
                            implementations: [],
                        };
                    },
                };
                const res = await applyPlexerRename(repo, "src/a.js:oldFn", "newFn", {
                    contextDir: ctxDir,
                    graph,
                    lspPool: mockPool,
                    lsp: true,
                    noRefresh: true,
                });
                assert.equal(res.ok, true, res.error);
                const after = readFileSync(join(repo, "src/a.js"), "utf8");
                assert.match(after, /export function newFn\(x\)/);
                // Shorthand property preserved as `{ oldFn: newFn }`
                assert.match(after, /const obj = \{ oldFn: newFn \};/);
                // LSP-verified member occurrence on line 4 restored and renamed
                assert.match(after, /return obj\.newFn\(2\);/);
            });
        });

        it("resolves nodes via qualifiedName(node) when node.qualified is omitted", async () => {
            await withTempDir("plexer-rename-qual-", async (repo) => {
                writeFiles(repo, {
                    "src/calc.js": "export class Calc {\n    compute(x) { return x * 2; }\n}\n",
                });
                const syntheticGraph = {
                    nodes: [
                        { id: "src/calc.js", kind: "file", path: "src/calc.js", name: "calc.js" },
                        {
                            id: "src/calc.js#Calc.compute",
                            kind: "method",
                            path: "src/calc.js",
                            name: "compute",
                            owner: "Calc",
                            span: "L2-L2",
                        },
                    ],
                    edges: [],
                };
                const res = await applyPlexerRename(repo, "src/calc.js:Calc.compute", "evaluate", {
                    graph: syntheticGraph,
                    noRefresh: true,
                });
                assert.equal(res.ok, true, res.error);
                assert.match(readFileSync(join(repo, "src/calc.js"), "utf8"), /evaluate\(x\)/);
            });
        });

        it("detects namespace aliases in Python, Go, and Luau", async () => {
            await withTempDir("plexer-rename-ns-", async (repo) => {
                writeFiles(repo, {
                    "pkg/mod.py": "def old_fn(x):\n    return x\n",
                    "app.py": "import pkg.mod as m\nval = m.old_fn(1)\n",
                    "mod2.py": "import mod\nval = mod.old_fn(2)\n",
                    "util/util.go": "package util\nfunc OldFn() int { return 1 }\n",
                    "main.go": 'package main\nimport (\n\tu "example.com/util"\n)\nfunc main() { _ = u.OldFn() }\n',
                    "src/helper.luau": "local M = {}\nfunction M.oldFn(x) return x end\nreturn M\n",
                    "src/use.luau": "local mod = require(script.Parent.helper)\nlocal v = mod.oldFn(1)\n",
                });

                const pyGraph = {
                    nodes: [
                        {
                            id: "pkg/mod.py#old_fn",
                            kind: "function",
                            path: "pkg/mod.py",
                            name: "old_fn",
                            span: "L1-L2",
                        },
                        { id: "app.py", kind: "file", path: "app.py", name: "app.py" },
                        { id: "mod2.py", kind: "file", path: "mod2.py", name: "mod2.py" },
                    ],
                    edges: [
                        { source: "app.py", target: "pkg/mod.py#old_fn", relation: "imports" },
                        { source: "mod2.py", target: "pkg/mod.py#old_fn", relation: "imports" },
                    ],
                };
                const pyRes = await applyPlexerRename(repo, "pkg/mod.py:old_fn", "new_fn", {
                    graph: pyGraph,
                    noRefresh: true,
                });
                assert.equal(pyRes.ok, true, pyRes.error);
                assert.match(readFileSync(join(repo, "app.py"), "utf8"), /m\.new_fn\(1\)/);
                assert.match(readFileSync(join(repo, "mod2.py"), "utf8"), /mod\.new_fn\(2\)/);

                const goGraph = {
                    nodes: [
                        {
                            id: "util/util.go#OldFn",
                            kind: "function",
                            path: "util/util.go",
                            name: "OldFn",
                            span: "L2-L2",
                        },
                        { id: "main.go", kind: "file", path: "main.go", name: "main.go" },
                    ],
                    edges: [{ source: "main.go", target: "util/util.go#OldFn", relation: "imports" }],
                };
                const goRes = await applyPlexerRename(repo, "util/util.go:OldFn", "NewFn", {
                    graph: goGraph,
                    noRefresh: true,
                });
                assert.equal(goRes.ok, true, goRes.error);
                assert.match(readFileSync(join(repo, "main.go"), "utf8"), /u\.NewFn\(\)/);

                const luauGraph = {
                    nodes: [
                        {
                            id: "src/helper.luau#oldFn",
                            kind: "function",
                            path: "src/helper.luau",
                            name: "oldFn",
                            span: "L2-L2",
                        },
                        { id: "src/use.luau", kind: "file", path: "src/use.luau", name: "use.luau" },
                    ],
                    edges: [{ source: "src/use.luau", target: "src/helper.luau#oldFn", relation: "imports" }],
                };
                const luauRes = await applyPlexerRename(repo, "src/helper.luau:oldFn", "newFn", {
                    graph: luauGraph,
                    noRefresh: true,
                });
                assert.equal(luauRes.ok, true, luauRes.error);
                assert.match(readFileSync(join(repo, "src/use.luau"), "utf8"), /mod\.newFn\(1\)/);
            });
        });

        it("traverses transitive multi-hop reexports barrels and handles cycles safely", async () => {
            await withTempDir("plexer-rename-barrel-", async (repo) => {
                writeFiles(repo, {
                    "src/core.js": "export function oldSym() { return 1; }\n",
                    "src/mid.js": "export { oldSym } from './core.js';\n",
                    "src/top.js": "export { oldSym } from './mid.js';\n",
                    "src/consumer.js": "import { oldSym } from './top.js';\nexport const x = oldSym();\n",
                });
                const graph = {
                    nodes: [
                        { id: "src/core.js", kind: "file", path: "src/core.js", name: "core.js" },
                        {
                            id: "src/core.js#oldSym",
                            kind: "function",
                            path: "src/core.js",
                            name: "oldSym",
                            span: "L1-L1",
                        },
                        { id: "src/mid.js", kind: "file", path: "src/mid.js", name: "mid.js" },
                        { id: "src/top.js", kind: "file", path: "src/top.js", name: "top.js" },
                        { id: "src/consumer.js", kind: "file", path: "src/consumer.js", name: "consumer.js" },
                    ],
                    edges: [
                        { source: "src/mid.js", target: "src/core.js", relation: "reexports" },
                        { source: "src/top.js", target: "src/mid.js", relation: "reexports" },
                        { source: "src/mid.js", target: "src/top.js", relation: "reexports" }, // cycle guard
                        { source: "src/consumer.js", target: "src/top.js", relation: "imports" },
                    ],
                };
                const res = await applyPlexerRename(repo, "src/core.js:oldSym", "newSym", { graph, noRefresh: true });
                assert.equal(res.ok, true, res.error);
                assert.equal(res.filesChanged, 4);
                assert.match(
                    readFileSync(join(repo, "src/consumer.js"), "utf8"),
                    /import \{ newSym \} from '\.\/top\.js';/,
                );
                assert.match(readFileSync(join(repo, "src/consumer.js"), "utf8"), /export const x = newSym\(\);/);
            });
        });

        it("masks Luau comments (-- and --[[...]]) and Python triple-quoted docstrings in fallback rename", async () => {
            await withTempDir("plexer-rename-mask-", async (repo) => {
                writeFiles(repo, {
                    "src/mod.luau": [
                        "-- oldFn should not change in line comment",
                        "--[[ multi-line oldFn comment ]]",
                        "local function oldFn(x) return x end",
                        "return oldFn(1)",
                        "",
                    ].join("\n"),
                    "src/mod.py": [
                        "def old_fn(x):",
                        '    """Docstring with "old_fn" and old_fn mention."""',
                        "    '''Single triple old_fn doc'''",
                        "    return x",
                        "res = old_fn(1)",
                        "",
                    ].join("\n"),
                });
                const luauGraph = {
                    nodes: [
                        {
                            id: "src/mod.luau#oldFn",
                            kind: "function",
                            path: "src/mod.luau",
                            name: "oldFn",
                            span: "L3-L3",
                        },
                    ],
                    edges: [],
                };
                const luauRes = await applyPlexerRename(repo, "src/mod.luau:oldFn", "newFn", {
                    graph: luauGraph,
                    noRefresh: true,
                });
                assert.equal(luauRes.ok, true, luauRes.error);
                const luauAfter = readFileSync(join(repo, "src/mod.luau"), "utf8");
                assert.match(luauAfter, /-- oldFn should not change/);
                assert.match(luauAfter, /--\[\[ multi-line oldFn comment \]\]/);
                assert.match(luauAfter, /local function newFn\(x\)/);
                assert.match(luauAfter, /return newFn\(1\)/);

                const pyGraph = {
                    nodes: [
                        {
                            id: "src/mod.py#old_fn",
                            kind: "function",
                            path: "src/mod.py",
                            name: "old_fn",
                            span: "L1-L4",
                        },
                    ],
                    edges: [],
                };
                const pyRes = await applyPlexerRename(repo, "src/mod.py:old_fn", "new_fn", {
                    graph: pyGraph,
                    noRefresh: true,
                });
                assert.equal(pyRes.ok, true, pyRes.error);
                const pyAfter = readFileSync(join(repo, "src/mod.py"), "utf8");
                assert.match(pyAfter, /"""Docstring with "old_fn" and old_fn mention\."""/);
                assert.match(pyAfter, /'''Single triple old_fn doc'''/);
                assert.match(pyAfter, /def new_fn\(x\):/);
                assert.match(pyAfter, /res = new_fn\(1\)/);
            });
        });

        it("respects explicit --no-lsp (opts.lsp === false) in rename and CLI executeRenameAction", async () => {
            await withTempDir("plexer-rename-nolsp-", async (repo) => {
                writeFiles(repo, { "src/a.js": "export function alpha() { return 1; }\n" });
                const ctxDir = join(repo, ".ctx");
                await buildGraph(repo, { contextDir: ctxDir });
                let lspCalled = false;
                const spyPool = {
                    async ensureWarmAsync() {
                        lspCalled = true;
                        return {};
                    },
                    async queryTypeEdges() {
                        lspCalled = true;
                        return null;
                    },
                };
                const res = await applyPlexerRename(repo, "src/a.js:alpha", "beta", {
                    contextDir: ctxDir,
                    lspPool: spyPool,
                    lsp: false,
                    dryRun: true,
                    noRefresh: true,
                });
                assert.equal(res.ok, true, res.error);
                assert.equal(lspCalled, false, "opts.lsp === false must skip LSP even when lspPool is provided");

                // Also verify executeRenameAction forwards opts.lsp === false without coercing
                let out = "";
                const ctx = {
                    cwd: repo,
                    io: { lspPool: spyPool },
                    queryRoot: () => repo,
                    getGlobalDir: () => ctxDir,
                    refreshBefore: async () => {},
                    outLine: (s) => {
                        out += `${s}\n`;
                    },
                    errLine: (s) => {
                        throw new Error(s);
                    },
                    exit: () => {},
                };
                await executeRenameAction(ctx, "src/a.js:alpha", "beta", { dryRun: true, refresh: false, lsp: false });
                assert.equal(lspCalled, false, "executeRenameAction with lsp: false must not invoke lspPool");
                assert.match(out, /renamed alpha -> beta/);
            });
        });
    });

    describe("Phase 2A — Refactor & CLI Edit Fixes (src/edit/refactor.js + src/cli/commands/edit.js)", () => {
        it("verifies namespace import target so unrelated path.join() is never rewritten", async () => {
            await withTempDir("plexer-ref-ns-", async (repo) => {
                writeFiles(repo, {
                    "src/my-join.js": "export function join(a, b) { return a + b; }\n",
                    "src/barrel.js": "export * from './my-join.js';\n",
                    "src/top-barrel.js": "export * from './barrel.js';\n",
                    "src/caller.js": [
                        "import * as path from 'node:path';",
                        "import * as myMod from './top-barrel.js';",
                        "export function run() {",
                        "    const p = path.join('a', 'b');",
                        "    const s = myMod.join('x', 'y');",
                        "    return p + s;",
                        "}",
                        "",
                    ].join("\n"),
                });
                const ctxDir = join(repo, ".ctx");
                await buildGraph(repo, { contextDir: ctxDir });
                const graph = loadGraphCached(ctxDir);
                const res = await runStructuralRefactor(repo, "change-signature", ["src/my-join.js:join"], {
                    contextDir: ctxDir,
                    graph,
                    addParam: "sep = '-'",
                    passArg: "'/'",
                    apply: true,
                    noRefresh: true,
                });
                assert.equal(res.ok, true, res.error);
                const caller = readFileSync(join(repo, "src/caller.js"), "utf8");
                assert.match(caller, /path\.join\('a', 'b'\)/, "unrelated path.join must stay untouched");
                assert.match(
                    caller,
                    /myMod\.join\('x', 'y', '\/'\)/,
                    "transitive barrel namespace call must be rewritten",
                );
            });
        });

        it("does not corrupt TS method/interface declarations with return types, preserves ternary calls, and preserves JS shorthand", async () => {
            await withTempDir("plexer-ref-ts-", async (repo) => {
                writeFiles(repo, {
                    "src/svc.ts": [
                        "export interface ICalc {",
                        "    calc(a: number, b: number): Promise<number>;",
                        "}",
                        "export class Other {",
                        "    calc(a: number, b: number): number { return a + b; }",
                        "}",
                        "export function calc(a: number, b: number): { a: number; b: number } {",
                        "    return { a, b };",
                        "}",
                        "export function use(flag: boolean) {",
                        "    return flag ? calc(1, 2) : calc(3, 4);",
                        "}",
                        "",
                    ].join("\n"),
                });
                const ctxDir = join(repo, ".ctx");
                await buildGraph(repo, { contextDir: ctxDir });
                const graph = loadGraphCached(ctxDir);
                // Target the top-level function calc using synthetic/exact graph match
                const fnNode = graph.nodes.find((n) => n.name === "calc" && n.kind === "function");
                assert.ok(fnNode, "expected function calc node");
                const narrowedGraph = { nodes: [fnNode], edges: [] };
                const res = await runStructuralRefactor(repo, "change-signature", ["src/svc.ts:calc"], {
                    contextDir: ctxDir,
                    graph: narrowedGraph,
                    renameParam: "a:first",
                    addParam: "c: number = 0",
                    passArg: "9",
                    apply: true,
                    noRefresh: true,
                });
                assert.equal(res.ok, true, res.error);
                const after = readFileSync(join(repo, "src/svc.ts"), "utf8");
                assert.match(
                    after,
                    /calc\(a: number, b: number\): Promise<number>;/,
                    "interface signature must not be corrupted",
                );
                assert.match(
                    after,
                    /calc\(a: number, b: number\): number \{ return a \+ b; \}/,
                    "other class method must not be corrupted",
                );
                assert.match(after, /export function calc\(first: number, b: number, c: number = 0\)/);
                assert.match(
                    after,
                    /return \{ a: first, b \};/,
                    "JS object shorthand must be preserved as { a: first, b }",
                );
                assert.match(
                    after,
                    /flag \? calc\(1, 2, 9\) : calc\(3, 4, 9\);/,
                    "ternary call sites must both be rewritten",
                );
            });
        });

        it("supports Luau colon calls and Python implicit self/cls method change-signature without shifting args", async () => {
            await withTempDir("plexer-ref-poly-", async (repo) => {
                writeFiles(repo, {
                    "src/calc.luau": [
                        "local Calc = {}",
                        "function Calc:add(a, b)",
                        "    return a + b",
                        "end",
                        "local out = Calc:add(1, 2)",
                        "return Calc",
                        "",
                    ].join("\n"),
                    "src/calc.py": [
                        "class Calc:",
                        "    def compute(self, a, b):",
                        "        return a + b",
                        "",
                        "c = Calc()",
                        "x = c.compute(10, 20)",
                        "",
                    ].join("\n"),
                });

                const luauGraph = {
                    nodes: [
                        {
                            id: "src/calc.luau#add",
                            kind: "method",
                            path: "src/calc.luau",
                            name: "add",
                            owner: "Calc",
                            span: "L2-L4",
                        },
                    ],
                    edges: [],
                };
                const luauRes = await runStructuralRefactor(repo, "change-signature", ["src/calc.luau:Calc.add"], {
                    graph: luauGraph,
                    addParam: "c",
                    passArg: "3",
                    apply: true,
                    noRefresh: true,
                });
                assert.equal(luauRes.ok, true, luauRes.error);
                assert.match(readFileSync(join(repo, "src/calc.luau"), "utf8"), /Calc:add\(1, 2, 3\)/);

                const pyGraph = {
                    nodes: [
                        {
                            id: "src/calc.py#Calc.compute",
                            kind: "method",
                            path: "src/calc.py",
                            name: "compute",
                            owner: "Calc",
                            span: "L2-L3",
                        },
                    ],
                    edges: [],
                };
                const pyRes = await runStructuralRefactor(repo, "change-signature", ["src/calc.py:Calc.compute"], {
                    graph: pyGraph,
                    addParam: "c=0",
                    passArg: "30",
                    apply: true,
                    noRefresh: true,
                });
                assert.equal(pyRes.ok, true, pyRes.error);
                const pyAfter = readFileSync(join(repo, "src/calc.py"), "utf8");
                assert.match(pyAfter, /def compute\(self, a, b, c=0\):/);
                assert.match(pyAfter, /x = c\.compute\(10, 20, 30\)/, "Python self must not shift args by 1");
            });
        });

        it("split-file preserves leading shebang at line 1 when inserting imports", async () => {
            await withTempDir("plexer-split-shebang-", async (repo) => {
                writeFiles(repo, {
                    "bin/tool.js": [
                        "#!/usr/bin/env node",
                        "function helper(x) { return x * 2; }",
                        "export function main() { return helper(21); }",
                        "",
                    ].join("\n"),
                });
                const ctxDir = join(repo, ".ctx");
                await buildGraph(repo, { contextDir: ctxDir });
                const graph = loadGraphCached(ctxDir);
                const res = await runStructuralRefactor(repo, "split-file", ["bin/tool.js"], {
                    contextDir: ctxDir,
                    graph,
                    symbols: "helper",
                    to: "bin/helper.js",
                    apply: true,
                    noRefresh: true,
                });
                assert.equal(res.ok, true, res.error);
                const lines = readFileSync(join(repo, "bin/tool.js"), "utf8").split("\n");
                assert.equal(lines[0], "#!/usr/bin/env node", "shebang must remain on line 1");
                assert.match(lines[1], /^import \{ helper \} from "\.\/helper\.js";/);
            });
        });

        it("enforces --strict rollback on refactor and scopes --test to staged files even in dirty git repo", async () => {
            await withTempDir("plexer-ref-strict-", async (repo) => {
                writeFiles(repo, {
                    "package.json": JSON.stringify({
                        name: "strict-demo",
                        type: "module",
                        scripts: { test: "node --test" },
                    }),
                    "src/orphan.js": "export function orphan(a) { return a + 1; }\n",
                    "src/other.js": "export function other() { return 1; }\n",
                    "test/other.test.js":
                        "import test from 'node:test';\nimport { other } from '../src/other.js';\ntest('ok', () => { if (other() !== 1) throw new Error('bad'); });\n",
                });
                initGitRepo(repo);
                // Make unrelated dirty git edit on src/other.js — should NOT satisfy tests for src/orphan.js!
                writeFileSync(join(repo, "src/other.js"), "export function other() { return 1; }\n// dirty\n", "utf8");
                const ctxDir = join(repo, ".ctx");
                await buildGraph(repo, { contextDir: ctxDir });
                const graph = loadGraphCached(ctxDir);

                const before = readFileSync(join(repo, "src/orphan.js"), "utf8");
                const res = await runStructuralRefactor(repo, "change-signature", ["src/orphan.js:orphan"], {
                    contextDir: ctxDir,
                    graph,
                    addParam: "b = 0",
                    apply: true,
                    test: true,
                    strict: true,
                    rollbackOnFail: true,
                    noRefresh: true,
                });
                assert.equal(res.ok, false, "strict + 0 coupled tests must fail even when skipped: true");
                assert.equal(res.rolledBack, true, "rollbackOnFail must revert files on strict failure");
                assert.equal(readFileSync(join(repo, "src/orphan.js"), "utf8"), before);
            });
        });

        it("executeRefactorAction forwards strict/overwrite options and batch patch formats testResult", async () => {
            await withTempDir("plexer-cli-fwd-", async (repo) => {
                writeFiles(repo, {
                    "package.json": JSON.stringify({
                        name: "cli-demo",
                        type: "module",
                        scripts: { test: "node --test" },
                    }),
                    "src/a.js": "export function a() { return 1; }\nexport function b() { return a(); }\n",
                    "src/b.js": "// existing\n",
                    "test/a.test.js":
                        "import test from 'node:test';\nimport { a } from '../src/a.js';\ntest('a', () => { if (a() !== 1) throw new Error(); });\n",
                });
                const ctxDir = join(repo, ".ctx");
                await buildGraph(repo, { contextDir: ctxDir });

                let out = "";
                let exitCode = 0;
                const ctx = {
                    cwd: repo,
                    io: {},
                    queryRoot: () => repo,
                    getGlobalDir: () => ctxDir,
                    getSessionId: () => "test-session",
                    refreshBefore: async () => {},
                    outLine: (s) => {
                        out += `${s}\n`;
                    },
                    errLine: (s) => {
                        out += `${s}\n`;
                    },
                    exit: (c) => {
                        exitCode = c;
                    },
                };
                // Overwrite existing src/b.js via executeRefactorAction forwarding `overwrite: true`
                await executeRefactorAction(ctx, "split-file", "src/a.js", undefined, {
                    symbols: "a",
                    to: "src/b.js",
                    overwrite: true,
                    apply: true,
                    refresh: false,
                });
                assert.equal(exitCode, 0, out);
                assert.match(readFileSync(join(repo, "src/b.js"), "utf8"), /export function a/);

                // Batch patch with --test formats testResult via formatImpactTestResult
                out = "";
                exitCode = 0;
                await executePatchAction(ctx, undefined, {
                    batch: JSON.stringify([{ target: "src/b.js:L1-L1", body: "export function a() { return 1; }" }]),
                    test: true,
                    refresh: false,
                });
                assert.equal(exitCode, 0, out);
                assert.match(out, /\[plexer test\]/);
            });
        });
    });

    describe("Phase 2A — Patch & LSP Format Fixes (src/edit/patch.js + src/lsp/format.js)", () => {
        it("notifies ALL batch files before calling runDiagnostics, keeps interior multi-line errors, and resolves qualifiedName", async () => {
            await withTempDir("plexer-patch-lsp-", async (repo) => {
                writeFiles(repo, {
                    "src/a.ts": "export class A {\n    run(): number { return 1; }\n}\n",
                    "src/b.ts": "export function b() {\n    return 2;\n}\n",
                });
                const graph = {
                    nodes: [
                        {
                            id: "src/a.ts#A.run",
                            kind: "method",
                            path: "src/a.ts",
                            name: "run",
                            owner: "A",
                            span: "L2-L2",
                        },
                        { id: "src/b.ts#b", kind: "function", path: "src/b.ts", name: "b", span: "L1-L3" },
                    ],
                    edges: [],
                };
                const events = [];
                const notifiedFiles = new Set();
                const mockPool = {
                    getCachedDiagnostics() {
                        return { warm: false, diagnostics: [] };
                    },
                    notifyFileChanged(_root, rel) {
                        events.push(`notify:${rel}`);
                        notifiedFiles.add(rel);
                        return { warm: true };
                    },
                    async runDiagnostics(_root, { file }) {
                        events.push(`diag:${file}`);
                        if (file === "src/b.ts" && notifiedFiles.has("src/b.ts")) {
                            // Post-edit error at interior line 15 of a 22-line replacement!
                            return {
                                ok: true,
                                source: "lsp",
                                diagnostics: [
                                    {
                                        file: "src/b.ts",
                                        line: 15,
                                        col: 1,
                                        severity: "error",
                                        code: "TS2322",
                                        message: "bad type",
                                    },
                                ],
                            };
                        }
                        return { ok: true, source: "lsp", diagnostics: [] };
                    },
                };
                const body22 = [
                    "export function b() {",
                    ...Array.from({ length: 20 }, (_, i) => `    const v${i} = ${i};`),
                    "    return v0;",
                    "}",
                ].join("\n");
                const res = await applyMultiFilePatch(
                    repo,
                    [
                        { target: "src/a.ts:A.run", body: "    run(): number { return 10; }" },
                        { target: "src/b.ts:b", body: body22 },
                    ],
                    {
                        graph,
                        lspPool: mockPool,
                        lsp: true,
                        strictLsp: true,
                        noRefresh: true,
                    },
                );

                // 1. All notify calls must precede all post-edit diag calls (skipping pre-edit baseline calls)
                const postStart = events.findIndex((e) => e.startsWith("notify:"));
                const postEvents = events.slice(postStart);
                assert.deepEqual(postEvents.slice(0, 2), ["notify:src/a.ts", "notify:src/b.ts"]);
                assert.ok(postEvents[2].startsWith("diag:"));
                // 2. Interior error on L15 must NOT be dropped and must trigger strictLsp rollback
                assert.equal(res.ok, false);
                assert.equal(res.rolledBack, true);
                assert.equal(res.lspDiagnostics.length, 1);
                assert.equal(res.lspDiagnostics[0].line, 15);
            });
        });

        it("enforces --strict rollback in applyMultiFilePatch when 0 coupled tests match", async () => {
            await withTempDir("plexer-patch-strict-", async (repo) => {
                writeFiles(repo, {
                    "package.json": JSON.stringify({
                        name: "patch-strict",
                        type: "module",
                        scripts: { test: "node --test" },
                    }),
                    "src/only.js": "export const v = 1;\n",
                });
                initGitRepo(repo);
                const ctxDir = join(repo, ".ctx");
                await buildGraph(repo, { contextDir: ctxDir });
                const res = await applyMultiFilePatch(
                    repo,
                    [{ target: "src/only.js:L1-L1", body: "export const v = 2;" }],
                    {
                        contextDir: ctxDir,
                        test: true,
                        strict: true,
                        rollbackOnFail: true,
                        noRefresh: true,
                    },
                );
                assert.equal(res.ok, false);
                assert.equal(res.rolledBack, true);
                assert.equal(readFileSync(join(repo, "src/only.js"), "utf8"), "export const v = 1;\n");
            });
        });

        it("filterDeltaDiagnostics supports [start, end] intervals and formatDiagnostics reports unavailable for source='none'", () => {
            const diags = [
                { file: "src/a.ts", line: 20, severity: "error", code: "TS1", message: "interior error" },
                { file: "src/a.ts", line: 90, severity: "error", code: "TS2", message: "far away" },
            ];
            const filtered = filterDeltaDiagnostics(diags, { touchedLines: [[10, 35]], relFile: "src/a.ts" });
            assert.equal(filtered.length, 1);
            assert.equal(filtered[0].line, 20);

            const unavail = formatDiagnostics({ ok: true, source: "none", diagnostics: [] });
            assert.equal(
                unavail,
                "[plexer diag] unavailable (no LSP/CLI checker detected; install a language server or set PLEXER_LSP_ALLOW_LOCAL_BIN=1)",
            );
        });
    });

    describe("Phase 2A — Move Fixes (src/edit/move.js)", () => {
        it("rewrites Python `from pkg import old_mod` / `from . import old_mod` and Luau ReplicatedStorage/WaitForChild paths", async () => {
            await withTempDir("plexer-move-poly-", async (repo) => {
                writeFiles(repo, {
                    "pkg/__init__.py": "",
                    "pkg/old_mod.py": "VAL = 1\n",
                    "pkg/peer.py": "from . import old_mod\nX = old_mod.VAL\n",
                    "app.py": "from pkg import old_mod as om\nY = om.VAL\n",
                    "src/ReplicatedStorage/Shared/OldMod.luau": "return { x = 1 }\n",
                    "src/ServerScriptService/Main.luau": [
                        'local RS = game:GetService("ReplicatedStorage")',
                        "local a = require(ReplicatedStorage.Shared.OldMod)",
                        'local b = require(ReplicatedStorage:WaitForChild("Shared"):WaitForChild("OldMod"))',
                        'local c = require(game:GetService("ReplicatedStorage"):WaitForChild("Shared"):WaitForChild("OldMod"))',
                        "",
                    ].join("\n"),
                });
                const ctxDir = join(repo, ".ctx");
                await buildGraph(repo, { contextDir: ctxDir });
                const graph = loadGraphCached(ctxDir);

                const pyMove = moveFileOrDir(repo, graph, "pkg/old_mod.py", "pkg/new_mod.py", { rebuildGraph: false });
                assert.equal(pyMove.files_moved, 1);
                assert.match(readFileSync(join(repo, "pkg/peer.py"), "utf8"), /from \. import new_mod/);
                assert.match(readFileSync(join(repo, "app.py"), "utf8"), /from pkg import new_mod as om/);

                await buildGraph(repo, { contextDir: ctxDir });
                const graph2 = loadGraphCached(ctxDir);
                const luauMove = moveFileOrDir(
                    repo,
                    graph2,
                    "src/ReplicatedStorage/Shared/OldMod.luau",
                    "src/ReplicatedStorage/Core/NewMod.luau",
                    { rebuildGraph: false },
                );
                assert.equal(luauMove.files_moved, 1);
                const mainLuau = readFileSync(join(repo, "src/ServerScriptService/Main.luau"), "utf8");
                assert.match(mainLuau, /require\(ReplicatedStorage\.Core\.NewMod\)/);
                assert.match(mainLuau, /require\(ReplicatedStorage:WaitForChild\("Core"\):WaitForChild\("NewMod"\)\)/);
                assert.match(
                    mainLuau,
                    /require\(game:GetService\("ReplicatedStorage"\):WaitForChild\("Core"\):WaitForChild\("NewMod"\)\)/,
                );
            });
        });
    });

    describe("Phase 2A — Impact Test Runner Fixes (src/test-runner/impact-test.js)", () => {
        it("falls through stub package.json, preserves Node flags, respects supportsFileArgs: false, excludes fixtures, and runs unittest", async (t) => {
            // 1. Fall through stub package.json to Python unittest
            await withTempDir("plexer-it-py-", async (repo) => {
                // An installed pytest would win over unittest, so expose only python3 and node.
                const toolDir = join(repo, ".tools");
                mkdirSync(toolDir);
                for (const tool of ["python3", "node"]) symlinkSync(resolveBinary(tool), join(toolDir, tool));
                const realPath = process.env.PATH;
                process.env.PATH = toolDir;
                const restorePath = () => {
                    process.env.PATH = realPath;
                    clearBinaryCache();
                };
                t.after(restorePath);
                clearBinaryCache();
                writeFiles(repo, {
                    "package.json": JSON.stringify({
                        name: "poly",
                        scripts: { test: 'echo "Error: no test specified" && exit 1' },
                    }),
                    "pkg/math_ops.py": "def add(a, b):\n    return a + b\n",
                    "tests/conftest.py": "# fixture helper\n",
                    "tests/test_math.py": [
                        "import unittest",
                        "from pkg.math_ops import add",
                        "class TestMath(unittest.TestCase):",
                        "    def test_add(self):",
                        "        self.assertEqual(add(2, 3), 5)",
                        "",
                    ].join("\n"),
                });
                const det = detectTestRunner(repo);
                assert.equal(det.kind, "unittest");
                assert.equal(det.supportsFileArgs, true);

                const ctxDir = join(repo, ".ctx");
                await buildGraph(repo, { contextDir: ctxDir });
                const dryAll = await runImpactTests(repo, { contextDir: ctxDir, all: true, dryRun: true });
                assert.equal(dryAll.command, "python3 -m unittest discover");

                const runTargeted = await runImpactTests(repo, {
                    contextDir: ctxDir,
                    targets: ["tests/test_math.py", "tests/conftest.py"],
                });
                assert.equal(runTargeted.ok, true, runTargeted.output || runTargeted.hint);
                assert.deepEqual(runTargeted.coupledTests, ["tests/test_math.py"], "conftest.py must be excluded");
                // unittest targets are passed as dotted module names (portable across Python versions)
                assert.equal(runTargeted.command, "python3 -m unittest tests.test_math");
                restorePath();
            });

            // 2. Detects .venv/bin/pytest when present
            await withTempDir("plexer-it-venv-", async (repo) => {
                const venvPytest = join(repo, ".venv", "bin", "pytest");
                writeFiles(repo, {
                    "pyproject.toml": "[project]\nname = 'demo'\n",
                    ".venv/bin/pytest": "#!/bin/sh\nexit 0\n",
                });
                chmodSync(venvPytest, 0o755);
                const det = detectTestRunner(repo);
                assert.equal(det.kind, "pytest");
                assert.ok(det.cmd.endsWith(".venv/bin/pytest"));
            });

            // 3. Preserves Node flags from package.json scripts.test + respects supportsFileArgs: false on npm-test
            await withTempDir("plexer-it-flags-", async (repo) => {
                writeFiles(repo, {
                    "package.json": JSON.stringify({
                        name: "node-flags",
                        scripts: {
                            test: "node --import ./preload.js --experimental-vm-modules --env-file=.env --test",
                        },
                    }),
                    "test/setup.js": "export const s = 1;\n",
                    "testdata/sample_test.js": "export const fake = 1;\n",
                    "test/real.test.js": "import test from 'node:test';\ntest('ok', () => {});\n",
                });
                const det = detectTestRunner(repo);
                assert.equal(det.kind, "node-test");
                assert.deepEqual(det.baseArgs, [
                    "--import",
                    "./preload.js",
                    "--experimental-vm-modules",
                    "--env-file=.env",
                    "--test",
                ]);
                const dry = await runImpactTests(repo, {
                    targets: ["test/real.test.js", "test/setup.js", "testdata/sample_test.js"],
                    dryRun: true,
                });
                assert.deepEqual(dry.coupledTests, ["test/real.test.js"]);
                assert.equal(
                    dry.command,
                    "node --import ./preload.js --experimental-vm-modules --env-file=.env --test test/real.test.js",
                );

                // npm-test must not append `-- <files>`
                writeFileSync(
                    join(repo, "package.json"),
                    JSON.stringify({ name: "mocha-demo", scripts: { test: "mocha" } }),
                    "utf8",
                );
                const dryNpm = await runImpactTests(repo, { targets: ["test/real.test.js"], dryRun: true });
                assert.equal(dryNpm.command, "npm test");
            });

            // 4. Blast depth 3 reaches 3-hop coupled test
            await withTempDir("plexer-it-depth3-", async (repo) => {
                writeFiles(repo, {
                    "package.json": JSON.stringify({ name: "d3", type: "module", scripts: { test: "node --test" } }),
                    "src/a.js": "export function a() { return 1; }\n",
                    "src/b.js": "import { a } from './a.js';\nexport function b() { return a(); }\n",
                    "src/c.js": "import { b } from './b.js';\nexport function c() { return b(); }\n",
                    "test/c.test.js":
                        "import test from 'node:test';\nimport { c } from '../src/c.js';\ntest('c', () => { if (c() !== 1) throw new Error(); });\n",
                });
                const ctxDir = join(repo, ".ctx");
                await buildGraph(repo, { contextDir: ctxDir });
                const dry = await runImpactTests(repo, { contextDir: ctxDir, targets: ["src/a.js"], dryRun: true });
                assert.deepEqual(dry.coupledTests, ["test/c.test.js"]);
            });
        });
    });

    describe("Phase 2A — LSP Pool, Registry & Fuse Fixes", () => {
        it("registry drops --incremental from tsc cliFallback to avoid untracked tsconfig.tsbuildinfo", async () => {
            await withTempDir("plexer-reg-tsc-", async (repo) => {
                const fakeTsc = join(repo, "node_modules", ".bin", "tsc");
                writeFiles(repo, {
                    "tsconfig.json": "{}\n",
                    "node_modules/.bin/tsc": "#!/bin/sh\nexit 0\n",
                });
                chmodSync(fakeTsc, 0o755);
                const targets = detectRepoLspTargets(repo, { allowLocalBin: true });
                const ts = targets.find((t) => t.id === "typescript");
                assert.ok(ts && ts.cliCmd, "expected typescript target with cliCmd");
                assert.equal(
                    ts.cliCmd.args.includes("--incremental"),
                    false,
                    "tsc cliFallback must not include --incremental",
                );
            });
        });

        it("fuse.resolveSymbolIdentifierPos skips decorators and comments up to +12 lines", async () => {
            await withTempDir("plexer-fuse-dec-", async (repo) => {
                writeFiles(repo, {
                    "src/handler.py": [
                        "# comment mentioning compute",
                        "@app.route('/compute')",
                        "@auth_required",
                        "@rate_limit",
                        "@cache(key='compute')",
                        "@metrics",
                        "def compute(x):",
                        "    return x",
                        "",
                    ].join("\n"),
                });
                const pos = resolveSymbolIdentifierPos(repo, {
                    path: "src/handler.py",
                    name: "compute",
                    span: "L1-L8",
                });
                assert.equal(pos.line1, 7);
                assert.equal(pos.col0, 4);
            });
        });

        it("pool skips redundant didChange when text is unchanged, avoids stale timeout diagnostics, and uses CLI for repo-wide diag", async () => {
            await withTempDir("plexer-lsp-pool-", async (repo) => {
                const logFile = join(repo, "lsp-events.log");
                const mockLspScript = join(repo, "mock-lsp.mjs");
                const mockCliScript = join(repo, "mock-cli.mjs");
                writeFiles(repo, {
                    "tsconfig.json": "{}\n",
                    "src/a.ts": "export const a: number = 1;\n",
                    "mock-cli.mjs": [
                        "console.log('src/b.ts(2,1): error TS2322: workspace cli error');",
                        "process.exit(1);",
                    ].join("\n"),
                    "mock-lsp.mjs": [
                        "import { appendFileSync } from 'node:fs';",
                        `const logFile = ${JSON.stringify(logFile)};`,
                        "let buf = Buffer.alloc(0);",
                        "function send(msg) {",
                        "  const body = Buffer.from(JSON.stringify(msg), 'utf8');",
                        "  process.stdout.write(`Content-Length: ${body.length}\\r\\n\\r\\n`);",
                        "  process.stdout.write(body);",
                        "}",
                        "process.stdin.on('data', (chunk) => {",
                        "  buf = Buffer.concat([buf, chunk]);",
                        "  while (true) {",
                        "    const idx = buf.indexOf('\\r\\n\\r\\n');",
                        "    if (idx < 0) break;",
                        "    const hdr = buf.slice(0, idx).toString('utf8');",
                        "    const m = /Content-Length:\\s*(\\d+)/i.exec(hdr);",
                        "    if (!m) break;",
                        "    const len = Number(m[1]);",
                        "    if (buf.length < idx + 4 + len) break;",
                        "    const msg = JSON.parse(buf.slice(idx + 4, idx + 4 + len).toString('utf8'));",
                        "    buf = buf.slice(idx + 4 + len);",
                        "    if (msg.method === 'initialize') {",
                        "      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } });",
                        "    } else if (msg.method === 'textDocument/didOpen') {",
                        "      appendFileSync(logFile, `didOpen:${msg.params.textDocument.version}\\n`);",
                        "      send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: msg.params.textDocument.uri, version: msg.params.textDocument.version, diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, code: 'OLD', message: 'stale error' }] } });",
                        "    } else if (msg.method === 'textDocument/didChange') {",
                        "      appendFileSync(logFile, `didChange:${msg.params.textDocument.version}\\n`);",
                        "      // Deliberately DO NOT publish diagnostics for v2 to test stale-version timeout!",
                        "    } else if (msg.method === 'shutdown') {",
                        "      send({ jsonrpc: '2.0', id: msg.id, result: null });",
                        "    }",
                        "  }",
                        "});",
                    ].join("\n"),
                });

                const spec = {
                    id: "typescript",
                    configMarkers: ["tsconfig.json"],
                    extensions: [".ts"],
                    lspBinaries: [[process.execPath, [mockLspScript]]],
                    cliFallback: [process.execPath, [mockCliScript]],
                };
                const pool = createLspPool({ specsOverride: [spec] });
                try {
                    // 1. Initial diagnostics opens v1 and receives v1 diag
                    const d1 = await pool.runDiagnostics(repo, { file: "src/a.ts", timeoutMs: 2000 });
                    assert.equal(d1.source, "lsp");
                    assert.equal(d1.diagnostics.length, 1);

                    // 2. Second call with UNCHANGED text must NOT send didChange!
                    const d2 = await pool.runDiagnostics(repo, { file: "src/a.ts", timeoutMs: 2000 });
                    assert.equal(d2.source, "lsp");
                    const events1 = readFileSync(logFile, "utf8").trim().split("\n");
                    assert.deepEqual(events1, ["didOpen:1"], "unchanged text must skip didChange");

                    // 3. Modify file -> v2 didChange sent, LSP never publishes v2 -> must NOT return stale v1 diag as fresh!
                    writeFileSync(join(repo, "src/a.ts"), "export const a: number = 2;\n", "utf8");
                    const d3 = await pool.runDiagnostics(repo, { file: "src/a.ts", timeoutMs: 300 });
                    assert.equal(
                        d3.source,
                        "cli",
                        "stale timeout must fall through to CLI fallback instead of returning stale v1 diag",
                    );

                    // 4. Repo-wide diagnostics (`file: null`) runs full workspace CLI fallback
                    const dAll = await pool.runDiagnostics(repo, { file: null, timeoutMs: 2000 });
                    assert.equal(dAll.source, "cli");
                    assert.equal(dAll.diagnostics.length, 1);
                    assert.equal(dAll.diagnostics[0].file, "src/b.ts");
                } finally {
                    await pool.shutdownAll();
                }

                // 5. Stale timeout WITHOUT CLI fallback reports timedOut + stale + ok:false (never stale pre-edit diags)
                const noCliSpec = {
                    id: "typescript",
                    configMarkers: ["tsconfig.json"],
                    extensions: [".ts"],
                    lspBinaries: [[process.execPath, [mockLspScript]]],
                    cliFallback: null,
                };
                const pool2 = createLspPool({ specsOverride: [noCliSpec] });
                try {
                    writeFileSync(join(repo, "src/a.ts"), "export const a: number = 1;\n", "utf8");
                    const r1 = await pool2.runDiagnostics(repo, { file: "src/a.ts", timeoutMs: 2000 });
                    assert.equal(r1.ok, true);
                    assert.equal(r1.diagnostics.length, 1);
                    writeFileSync(join(repo, "src/a.ts"), "export const a: number = 3;\n", "utf8");
                    const r2 = await pool2.runDiagnostics(repo, { file: "src/a.ts", timeoutMs: 250 });
                    assert.equal(r2.ok, false);
                    assert.equal(r2.timedOut, true);
                    assert.equal(r2.stale, true);
                    assert.deepEqual(r2.diagnostics, [], "must not return stale pre-edit cached diagnostics as fresh");
                } finally {
                    await pool2.shutdownAll();
                }
            });
        });

        it("pool honors caller timeoutMs > 1500ms instead of unconditionally clamping to 1500ms", async () => {
            await withTempDir("plexer-lsp-timeout-", async (repo) => {
                const slowLspScript = join(repo, "slow-lsp.mjs");
                writeFiles(repo, {
                    "tsconfig.json": "{}\n",
                    "src/a.ts": "export const a = 1;\n",
                    "slow-lsp.mjs": [
                        "let buf = Buffer.alloc(0);",
                        "function send(msg) {",
                        "  const body = Buffer.from(JSON.stringify(msg), 'utf8');",
                        "  process.stdout.write(`Content-Length: ${body.length}\\r\\n\\r\\n`);",
                        "  process.stdout.write(body);",
                        "}",
                        "process.stdin.on('data', (chunk) => {",
                        "  buf = Buffer.concat([buf, chunk]);",
                        "  while (true) {",
                        "    const idx = buf.indexOf('\\r\\n\\r\\n');",
                        "    if (idx < 0) break;",
                        "    const hdr = buf.slice(0, idx).toString('utf8');",
                        "    const m = /Content-Length:\\s*(\\d+)/i.exec(hdr);",
                        "    if (!m) break;",
                        "    const len = Number(m[1]);",
                        "    if (buf.length < idx + 4 + len) break;",
                        "    const msg = JSON.parse(buf.slice(idx + 4, idx + 4 + len).toString('utf8'));",
                        "    buf = buf.slice(idx + 4 + len);",
                        "    if (msg.method === 'initialize') {",
                        "      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } });",
                        "    } else if (msg.method === 'textDocument/didOpen') {",
                        "      setTimeout(() => {",
                        "        send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: msg.params.textDocument.uri, version: msg.params.textDocument.version, diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, code: 'SLOW', message: 'arrived after 1700ms' }] } });",
                        "      }, 1700);",
                        "    } else if (msg.method === 'shutdown') {",
                        "      send({ jsonrpc: '2.0', id: msg.id, result: null });",
                        "    }",
                        "  }",
                        "});",
                    ].join("\n"),
                });
                const pool = createLspPool({
                    specsOverride: [
                        {
                            id: "typescript",
                            configMarkers: ["tsconfig.json"],
                            extensions: [".ts"],
                            lspBinaries: [[process.execPath, [slowLspScript]]],
                            cliFallback: null,
                        },
                    ],
                });
                try {
                    const res = await pool.runDiagnostics(repo, { file: "src/a.ts", timeoutMs: 3000 });
                    assert.equal(res.ok, true);
                    assert.equal(res.timedOut, false);
                    assert.equal(res.diagnostics.length, 1);
                    assert.equal(res.diagnostics[0].code, "SLOW");
                } finally {
                    await pool.shutdownAll();
                }
            });
        });
    });

    describe("Phase 2A — Exec Fixes (src/exec/run.js + src/exec/compress.js)", () => {
        it("bounds spawnCaptured memory with head+tail retention and cleans up signal listeners", async () => {
            const cap = createHeadTailCapture(128);
            cap.append("HEAD_START_" + "A".repeat(100));
            cap.append("M".repeat(500));
            cap.append("TAIL_END_MARKER");
            const rendered = cap.toString();
            assert.match(rendered, /^HEAD_START_/);
            assert.match(rendered, /bytes omitted from middle/);
            assert.match(rendered, /TAIL_END_MARKER$/);

            const beforeSigInt = process.listenerCount("SIGINT");
            const beforeSigTerm = process.listenerCount("SIGTERM");
            const res = await spawnCaptured({
                cmdArgv: [
                    process.execPath,
                    "-e",
                    "process.stdout.write('START\\n' + 'x'.repeat(4000) + '\\nFINAL_TAIL')",
                ],
                maxCaptureBytes: 256,
            });
            assert.equal(res.exitCode, 0);
            assert.match(res.stdout, /^START/);
            assert.match(res.stdout, /FINAL_TAIL$/);
            assert.match(res.stdout, /bytes omitted from middle/);
            assert.equal(process.listenerCount("SIGINT"), beforeSigInt, "SIGINT listener must be cleaned up");
            assert.equal(process.listenerCount("SIGTERM"), beforeSigTerm, "SIGTERM listener must be cleaned up");
        });

        it("excludes watch/dev commands from shouldAutoCompressCommand while keeping one-shot commands", () => {
            assert.equal(shouldAutoCompressCommand("npm run dev"), false);
            assert.equal(shouldAutoCompressCommand("vitest"), false);
            assert.equal(shouldAutoCompressCommand("npx vitest"), false);
            assert.equal(shouldAutoCompressCommand("jest --watch"), false);
            assert.equal(shouldAutoCompressCommand("node --test --watch"), false);
            assert.equal(shouldAutoCompressCommand("docker compose up"), false);

            assert.equal(shouldAutoCompressCommand("vitest run"), true);
            assert.equal(shouldAutoCompressCommand("npx vitest run"), true);
            assert.equal(shouldAutoCompressCommand("npm test"), true);
            assert.equal(shouldAutoCompressCommand("docker compose build"), true);
        });

        it("sets truncated: true on exitCode !== 0 whenever context lines were collapsed so spill logs are written", () => {
            const noisyFail = [
                ...Array.from({ length: 90 }, (_, i) => `✔ passing test ${i} (1ms)`),
                "✖ failing test boom",
                "AssertionError: expected 1 to equal 2",
            ].join("\n");
            const res = compressCommandOutput("node --test", noisyFail, { exitCode: 1, maxBytes: 12000 });
            assert.equal(res.filtered, true);
            assert.equal(res.truncated, true, "collapsed lines on failure must set truncated: true for spill log");
        });
    });
});

describe("lsp: hook, edit and LSP audit fixes", () => {
    function makeTempDir(prefix) {
        return mkdtempSync(join(tmpdir(), prefix));
    }

    async function buildRepo(prefix, files) {
        const dir = makeTempDir(prefix);
        for (const [rel, content] of Object.entries(files)) {
            const abs = join(dir, rel);
            mkdirSync(resolve(abs, ".."), { recursive: true });
            writeFileSync(abs, content, "utf8");
        }
        await buildGraph(dir, { force: true });
        return dir;
    }

    describe("1. Multi-root Turn-0, span-key alignment, and host adapters", () => {
        it("resolveSpanKeyPath matches leading repo-label dir first even when both repos share same relative path", () => {
            const root = makeTempDir("plexer-span-key-");
            try {
                const repoA = join(root, "repoAlpha");
                const repoB = join(root, "repoBeta");
                mkdirSync(join(repoA, "src"), { recursive: true });
                mkdirSync(join(repoB, "src"), { recursive: true });
                const fileA = join(repoA, "src", "index.js");
                const fileB = join(repoB, "src", "index.js");
                writeFileSync(fileA, "export const a = 1;\n");
                writeFileSync(fileB, "export const b = 2;\n");
                utimesSync(fileA, new Date("2024-01-01T00:00:00Z"), new Date("2024-01-01T00:00:00Z"));
                utimesSync(fileB, new Date("2025-06-01T00:00:00Z"), new Date("2025-06-01T00:00:00Z"));

                const agyState = { seenSpans: { "repoBeta/src/index.js": [[1, 1]] }, seenMtimes: {} };
                stampSeenMtime(agyState, "repoBeta/src/index.js", [repoA, repoB]);
                assert.equal(
                    Math.round(agyState.seenMtimes["repoBeta/src/index.js"]),
                    Math.round(new Date("2025-06-01T00:00:00Z").getTime()),
                );

                // Must NOT falsely invalidate repoBeta when repoA has a different mtime
                const invalidated = invalidateSpanIfModified(agyState, "repoBeta/src/index.js", [repoA, repoB]);
                assert.equal(invalidated, false);
                assert.ok(agyState.seenSpans["repoBeta/src/index.js"]);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        it("computeReadPreToolWidening matches both prefixed and unprefixed seenSpans keys", async () => {
            const longBody =
                Array.from({ length: 120 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join("\n") + "\n";
            const repo = await buildRepo("plexer-span-align-", { "src/app.js": longBody });
            try {
                const agyState = {
                    seenSpans: { "src/app.js": [[1, 120]] },
                    seenMtimes: {},
                    turn0Matched: true,
                    turn0SeenKeys: ["src/app.js"],
                    editedInPrompt: false,
                };
                const plan = computeReadPreToolWidening({ Path: join(repo, "src", "app.js") }, repo, agyState, {
                    relPrefix: `${basename(repo)}/`,
                });
                assert.ok(plan?.softNudge, "expected unprefixed seenSpans to match prefixed multi-root lookup");
            } finally {
                rmSync(repo, { recursive: true, force: true });
            }
        });

        it("handleHostPreTool accepts lowercase `read` and propagates relPrefix; handleHostPostTool clears trackers on edit", async () => {
            const longBody =
                Array.from({ length: 120 }, (_, i) => `export const val${i + 1} = ${i + 1};`).join("\n") + "\n";
            const repoA = await buildRepo("plexer-claude-a-", { "src/index.js": longBody });
            const repoB = await buildRepo("plexer-claude-b-", { "src/index.js": longBody });
            try {
                const store = new Map();
                const sid = "multi-claude-sid";
                const labelB = basename(repoB);
                store.set(sid, {
                    workspaceIndexedDirs: [resolve(repoA), resolve(repoB)],
                    seenSpans: { [`${labelB}/src/index.js`]: [[1, 120]] },
                    seenMtimes: {},
                    turn0Matched: true,
                    turn0SeenKeys: [`${labelB}/src/index.js`],
                    editedInPrompt: false,
                    fileSliceCounts: { [`${labelB}/src/index.js`]: 3 },
                    lastFileReadEnd: { [`${labelB}/src/index.js`]: 120 },
                    warnedReadKeys: [`${labelB}/src/index.js:1-120`],
                    lastWarnedReadKey: `${labelB}/src/index.js:1-120`,
                });
                const sessionStore = store;

                const preRaw = handleHostPreTool(
                    "codex",
                    {
                        session_id: sid,
                        cwd: repoA,
                        tool_name: "read",
                        tool_input: { file_path: join(repoB, "src", "index.js") },
                    },
                    { captureStdout: true, sessionStore },
                );
                const preParsed = JSON.parse(preRaw);
                assert.match(preParsed?.systemMessage || "", /already in context/);

                // PostTool edit should clear trackers (fileSliceCounts, lastFileReadEnd, warnedReadKeys)
                handleHostPostTool(
                    "claude",
                    {
                        session_id: sid,
                        cwd: repoA,
                        tool_name: "Edit",
                        tool_input: {
                            file_path: join(repoB, "src", "index.js"),
                            old_string: "val1 = 1",
                            new_string: "val1 = 99",
                        },
                    },
                    { captureStdout: true, sessionStore },
                );
                const after = store.get(sid);
                assert.equal(after.fileSliceCounts?.[`${labelB}/src/index.js`], undefined);
                assert.equal(after.lastFileReadEnd?.[`${labelB}/src/index.js`], undefined);
                assert.equal(after.lastWarnedReadKey, null);
            } finally {
                rmSync(repoA, { recursive: true, force: true });
                rmSync(repoB, { recursive: true, force: true });
            }
        });
    });

    describe("2. Unbounded unseen read_file cap (>80L) + advisory hint", () => {
        it("caps unseen >80L indexed code files to AST-snapped top window while leaving <=80L files untouched", async () => {
            const bigCode =
                Array.from({ length: 360 }, (_, i) => `export function fn_${i + 1}() { return ${i + 1}; }`).join("\n") +
                "\n";
            const smallCode =
                Array.from({ length: 40 }, (_, i) => `export const c_${i + 1} = ${i + 1};`).join("\n") + "\n";
            const repo = await buildRepo("plexer-unbounded-nudge-", {
                "src/big.js": bigCode,
                "src/big2.js": bigCode,
                "src/small.js": smallCode,
            });
            try {
                const agyState = { seenSpans: {} };
                const resSmall = evaluateAgyPreTool(
                    { toolCall: { name: "read_file", args: { Path: join(repo, "src", "small.js") } } },
                    { repoRoot: repo, agyState },
                );
                assert.equal(resSmall.overwrite, undefined);
                assert.equal(resSmall.additionalContext, undefined);

                const resBig = evaluateAgyPreTool(
                    { toolCall: { name: "read_file", args: { Path: join(repo, "src", "big.js") } } },
                    { repoRoot: repo, agyState },
                );
                assert.equal(resBig.decision, "allow");
                assert.equal(resBig.overwrite?.StartLine, 1);
                assert.ok(
                    resBig.overwrite?.EndLine >= 80 && resBig.overwrite?.EndLine <= 120,
                    "caps unseen >80L code reads cleanly",
                );
                assert.match(resBig.additionalContext || "", /plexer read --skeleton src\/big\.js/);

                // Distinct second large unseen file is also capped with hint
                const resBig2 = evaluateAgyPreTool(
                    { toolCall: { name: "read_file", args: { Path: join(repo, "src", "big2.js") } } },
                    { repoRoot: repo, agyState },
                );
                assert.equal(resBig2.overwrite?.StartLine, 1);
                assert.ok(resBig2.overwrite?.EndLine >= 80 && resBig2.overwrite?.EndLine <= 120);
                assert.match(resBig2.additionalContext || "", /plexer read --skeleton src\/big2\.js/);
            } finally {
                rmSync(repo, { recursive: true, force: true });
            }
        });
    });

    describe("3. Piped, repeated, and flag-rich shell-rewrite fixes", () => {
        it("rewrites repeated patterns when scope/flags differ, supports multi-stage tails, smart-case, -t, -ePAT, -n20, -ne, and classifies piped searches", async () => {
            const repo = await buildRepo("plexer-sr-audit-", {
                "src/a/calc.js": "export function computeScore(x) { return x * 2; }\n",
                "src/b/calc.ts": "export function computeScore(x: number) { return x * 3; }\n",
            });
            try {
                const absRepo = resolve(repo).replace(/\\/g, "/");
                const agyState = { seenSearchKeys: [`cmd:${absRepo}:grep\0computeScore\0--in\0src/a`] };

                // Exact same scope/flags -> suppressed
                assert.equal(
                    rewriteShellExplorationCommand("rg computeScore src/a", { repoRoot: repo, agyState }),
                    null,
                );
                // Different scope -> MUST still rewrite!
                const diffScope = rewriteShellExplorationCommand("rg computeScore src/b", { repoRoot: repo, agyState });
                assert.ok(diffScope && diffScope.includes("grep") && diffScope.includes("src/b"));
                // Different flags -> MUST still rewrite!
                const diffFlag = rewriteShellExplorationCommand("rg -i computeScore src/a", {
                    repoRoot: repo,
                    agyState,
                });
                assert.ok(diffFlag && diffFlag.includes("-i"));

                // Plain head tails still rewrite into a bounded grep
                const plainHead = rewriteShellExplorationCommand("rg computeScore src/ | head -n 15", {
                    repoRoot: repo,
                });
                assert.ok(plainHead && plainHead.includes("grep") && plainHead.includes("--max-lines 15"));
                // HH-005: sort/uniq stages change output order/dedup, so the rewrite must decline
                // instead of silently dropping them (multi-stage tails are still parsed).
                for (const cmd of [
                    "rg computeScore src/ | sort | head -n 15",
                    "rg computeScore src/ | sort -u",
                    "rg computeScore src/ | sort -u | head -n 10",
                    "rg computeScore src/ | uniq | head -n 8",
                ]) {
                    assert.equal(
                        unwrapHarmlessShellTail(cmd)?.tailPipe?.sorted,
                        true,
                        `${cmd} parses as a sorted tail`,
                    );
                    assert.equal(
                        rewriteShellExplorationCommand(cmd, { repoRoot: repo }),
                        null,
                        `${cmd} must not drop sort/uniq`,
                    );
                }
                assert.equal(
                    unwrapHarmlessShellTail("rg computeScore src/ | sort -u | head -n 10").tailPipe.headLines,
                    10,
                );

                // | wc -l is recognized by unwrapHarmlessShellTail, but NOT rewritten into multi-line grep -c or plexer read
                assert.deepEqual(unwrapHarmlessShellTail("rg computeScore src/ | wc -l"), {
                    cmd: "rg computeScore src/",
                    tailPipe: { headLines: null, tailLines: null, tailPlusStart: null, countLines: true },
                });
                assert.equal(rewriteShellExplorationCommand("rg computeScore src/ | wc -l", { repoRoot: repo }), null);
                assert.equal(rewriteShellExplorationCommand("cat src/a/calc.js | wc -l", { repoRoot: repo }), null);

                // Attached head -n20 and combined sed -ne
                const headAttached = rewriteShellExplorationCommand("head -n20 src/a/calc.js", { repoRoot: repo });
                assert.ok(
                    headAttached && headAttached.includes("read") && headAttached.includes("src/a/calc.js:L1-L1"),
                );
                const sedCombined = rewriteShellExplorationCommand("sed -ne '1,1p' src/a/calc.js", { repoRoot: repo });
                assert.ok(sedCombined && sedCombined.includes("read") && sedCombined.includes("src/a/calc.js:L1-L1"));

                // -S / --smart-case, -t / --type, attached -ePAT, --column, --vimgrep
                const smartLower = rewriteShellExplorationCommand("rg -S computescore src/", { repoRoot: repo });
                assert.ok(smartLower && smartLower.includes("-i"));
                const smartUpper = rewriteShellExplorationCommand("rg --smart-case computeScore src/", {
                    repoRoot: repo,
                });
                assert.ok(smartUpper && !smartUpper.includes(" -i "));
                const typeFlag = rewriteShellExplorationCommand("rg -t ts computeScore src/", { repoRoot: repo });
                assert.ok(typeFlag && typeFlag.includes("--ext .ts"));
                const typeEq = rewriteShellExplorationCommand("rg --type=js --column --vimgrep -ecomputeScore src/", {
                    repoRoot: repo,
                });
                assert.ok(typeEq && typeEq.includes("--ext .js") && typeEq.includes("computeScore"));

                // Piped search classification for dedup
                const dedupState = { seenSearchKeys: [] };
                const first = evaluateSearchAndGatePreTool({
                    toolName: "run_command",
                    effectiveCmd: "rg computeScore src/ | wc -l",
                    repoRoot: repo,
                    agyState: dedupState,
                });
                assert.equal(first, null);
                const second = evaluateSearchAndGatePreTool({
                    toolName: "run_command",
                    effectiveCmd: "rg computeScore src/ | wc -l",
                    repoRoot: repo,
                    agyState: dedupState,
                });
                assert.equal(second?.decision, "deny");
            } finally {
                rmSync(repo, { recursive: true, force: true });
            }
        });
    });

    describe("4. plexer diag activation, LSP seq freshness, client dedup, registry & multi-root diag", () => {
        it("compress auto-eligibility includes pyright/basedpyright and pre-tool stays silent on typecheck commands", async () => {
            assert.equal(shouldAutoCompressCommand("pyright src/app.py"), true);
            assert.equal(shouldAutoCompressCommand("basedpyright src/app.py"), true);

            const repo = await buildRepo("plexer-diag-tip-", { "src/a.ts": "export const x: number = 1;\n" });
            try {
                const agyState = { editedInPrompt: false };
                const res = evaluateAgyPreTool(
                    { toolCall: { name: "run_command", args: { CommandLine: "tsc --noEmit | head -n 20" } } },
                    { repoRoot: repo, agyState },
                );
                assert.equal(res.decision, "allow");
                assert.equal(res.additionalContext, undefined);

                const res2 = evaluateAgyPreTool(
                    { toolCall: { name: "run_command", args: { CommandLine: "basedpyright src/" } } },
                    { repoRoot: repo, agyState },
                );
                assert.equal(res2.additionalContext, undefined);
            } finally {
                rmSync(repo, { recursive: true, force: true });
            }
        });

        it("lsp-delta detects same-millisecond fresh publishDiagnostics via monotonic seq when version is omitted", () => {
            const sameTs = Date.now();
            let seq = 1;
            let diags = [];
            const fakePool = {
                getCachedDiagnostics() {
                    return { warm: true, langId: "python", diagnostics: diags, updatedAt: sameTs, version: null, seq };
                },
                notifyFileChanged() {
                    seq = 2;
                    diags = [
                        {
                            file: "src/app.py",
                            line: 2,
                            col: 1,
                            severity: "error",
                            code: "reportGeneralTypeIssues",
                            message: "bad type",
                        },
                    ];
                    return { warm: true, version: null };
                },
            };
            const agyState = {};
            const adv = collectPostEditLspAdvisory({
                repoRoot: "/tmp/fake-py-repo",
                absRoot: "/tmp/fake-py-repo",
                rel: "src/app.py",
                afterText: "x: int = 'bad'\n",
                agyState,
                touchedLines: [2],
                opts: { lspPool: fakePool },
            });
            assert.ok(
                adv && adv.includes("bad type"),
                `expected immediate fresh LSP advisory on same-ms seq bump, got: ${adv}`,
            );
        });

        it("jsonrpc-client openOrUpdateDocument is a no-op when document text is unchanged", async () => {
            const repo = makeTempDir("plexer-rpc-noop-");
            try {
                const logFile = join(repo, "methods.log");
                const serverScript = join(repo, "fake-lsp.mjs");
                writeFileSync(
                    serverScript,
                    [
                        "import { appendFileSync } from 'node:fs';",
                        `const logPath = ${JSON.stringify(logFile)};`,
                        "let buf = Buffer.alloc(0);",
                        "function send(obj) { const b = Buffer.from(JSON.stringify(obj), 'utf8'); process.stdout.write(`Content-Length: ${b.length}\\r\\n\\r\\n`); process.stdout.write(b); }",
                        "process.stdin.on('data', (chunk) => {",
                        "  buf = Buffer.concat([buf, chunk]);",
                        "  while (true) {",
                        "    const sep = buf.indexOf('\\r\\n\\r\\n');",
                        "    if (sep < 0) break;",
                        "    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.slice(0, sep).toString('ascii'));",
                        "    const len = Number(m[1]);",
                        "    if (buf.length < sep + 4 + len) break;",
                        "    const msg = JSON.parse(buf.slice(sep + 4, sep + 4 + len).toString('utf8'));",
                        "    buf = buf.slice(sep + 4 + len);",
                        "    appendFileSync(logPath, msg.method + '\\n');",
                        "    if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } });",
                        "    else if (msg.method === 'shutdown') send({ jsonrpc: '2.0', id: msg.id, result: null });",
                        "    else if (msg.method === 'exit') process.exit(0);",
                        "  }",
                        "});",
                    ].join("\n"),
                );

                const client = createJsonRpcLspClient({
                    bin: process.execPath,
                    args: [serverScript],
                    cwd: repo,
                    langId: "javascript",
                });
                try {
                    await client.initialize(repo, { timeoutMs: 3000 });
                    const absFile = join(repo, "a.js");
                    const r1 = client.openOrUpdateDocument(absFile, "const a = 1;\n");
                    const r2 = client.openOrUpdateDocument(absFile, "const a = 1;\n");
                    const r3 = client.openOrUpdateDocument(absFile, "const a = 2;\n");
                    assert.equal(r1.opened, true);
                    assert.equal(r1.version, 1);
                    assert.equal(r2.unchanged, true);
                    assert.equal(r2.version, 1);
                    assert.equal(r3.unchanged, false);
                    assert.equal(r3.version, 2);
                    await client.shutdown();
                } finally {
                    if (!client.exited) await client.shutdown();
                }
                const methods = readFileSync(logFile, "utf8").trim().split("\n");
                assert.equal(methods.filter((m) => m === "textDocument/didOpen").length, 1);
                assert.equal(methods.filter((m) => m === "textDocument/didChange").length, 1);
            } finally {
                rmSync(repo, { recursive: true, force: true });
            }
        });

        it("registry adds --sourcemap to lspExtraArgs, detects standalone .luau repos without skipAutoPostEdit, and guards Roblox repos", () => {
            const standalone = makeTempDir("plexer-luau-standalone-");
            const roblox = makeTempDir("plexer-luau-roblox-");
            try {
                mkdirSync(join(standalone, "src"), { recursive: true });
                writeFileSync(join(standalone, "src", "main.luau"), "local x: number = 1\nreturn x\n");
                writeFileSync(join(standalone, "sourcemap.json"), '{"name":"root"}\n');
                const extras = resolveLuauLspExtras(standalone);
                assert.ok(extras.lspExtraArgs.some((a) => a.startsWith("--sourcemap=")));
                assert.ok(extras.cliExtraArgs.some((a) => a.startsWith("--sourcemap=")));
                assert.equal(extras.missingRobloxDefs, false);

                const fakeSpec = [
                    {
                        id: "luau",
                        configMarkers: [".luaurc", "default.project.json"],
                        extensions: [".luau", ".lua"],
                        lspBinaries: [[process.execPath, []]],
                        cliFallback: [process.execPath, []],
                    },
                ];
                const standaloneTargets = detectRepoLspTargets(standalone, {
                    extraSpecs: fakeSpec,
                    replaceSpecs: true,
                });
                assert.equal(standaloneTargets.length, 1);
                assert.equal(standaloneTargets[0].configFile, "*.luau");
                assert.equal(standaloneTargets[0].skipAutoPostEdit, false);

                writeFileSync(
                    join(roblox, "default.project.json"),
                    '{"name":"game","tree":{"$className":"DataModel"}}\n',
                );
                const robloxTargets = detectRepoLspTargets(roblox, { extraSpecs: fakeSpec, replaceSpecs: true });
                assert.equal(robloxTargets.length, 1);
                assert.equal(robloxTargets[0].skipAutoPostEdit, true);
            } finally {
                rmSync(standalone, { recursive: true, force: true });
                rmSync(roblox, { recursive: true, force: true });
            }
        });

        it("multi-root plexer diag <file> without repo prefix only runs diagnostics on child repos where <file> exists", async () => {
            const wsRoot = makeTempDir("plexer-diag-ws-");
            try {
                const dirA = join(wsRoot, "svc-a");
                const dirB = join(wsRoot, "svc-b");
                mkdirSync(join(dirA, "src"), { recursive: true });
                mkdirSync(join(dirB, "src"), { recursive: true });
                writeFileSync(join(dirA, "src", "onlyA.ts"), "export const a = 1;\n");
                writeFileSync(join(dirB, "src", "onlyB.ts"), "export const b = 2;\n");
                mkdirSync(resolve(workspacePath(wsRoot), ".."), { recursive: true });
                writeFileSync(
                    workspacePath(wsRoot),
                    JSON.stringify({ version: 1, children: ["svc-a", "svc-b"] }),
                    "utf8",
                );

                const ranRepos = [];
                const outLines = [];
                let exitCode = 0;
                const fakePool = {
                    async runDiagnostics(dir, opts) {
                        ranRepos.push({ repo: basename(dir), file: opts.file });
                        return {
                            ok: true,
                            source: "lsp",
                            langId: "typescript",
                            diagnostics: [],
                            warm: true,
                            elapsedMs: 1,
                        };
                    },
                    async shutdownAll() {},
                };
                const ctx = {
                    cwd: wsRoot,
                    queryRoot: () => ".",
                    getGlobalDir: () => null,
                    io: { lspPool: fakePool },
                    outLine: (s) => outLines.push(s),
                    errLine: (s) => outLines.push(s),
                    exit: (c) => {
                        exitCode = c;
                    },
                };

                await executeDiagAction(ctx, "src/onlyB.ts", { json: true });
                assert.equal(exitCode, 0);
                assert.deepEqual(ranRepos, [{ repo: "svc-b", file: "src/onlyB.ts" }]);
            } finally {
                rmSync(wsRoot, { recursive: true, force: true });
            }
        });
    });

    describe("5. refactor & move ergonomic and correctness fixes", () => {
        it("change-signature resolves bare <sym>, reports ambiguity cleanly, and pairs array passArg 1:1 with addParam", async () => {
            const repo = await buildRepo("plexer-ref-cs-", {
                "src/math.js":
                    "export function calcTotal(price) {\n  return price;\n}\nexport function dupHelper() { return 1; }\n",
                "src/other.js": "export function dupHelper() { return 2; }\n",
                "src/caller.js": "import { calcTotal } from './math.js';\nexport const out = calcTotal(10);\n",
            });
            try {
                // Ambiguous bare symbol lists file:symbol choices
                const amb = await runStructuralRefactor(repo, "change-signature", ["dupHelper"], {
                    addParam: ["x = 1"],
                    apply: false,
                });
                assert.equal(amb.ok, false);
                assert.match(amb.error, /src\/math\.js:dupHelper/);
                assert.match(amb.error, /src\/other\.js:dupHelper/);

                // Unambiguous bare symbol + 1:1 array passArg pairing (dry-run default preserved)
                const dry = await runStructuralRefactor(repo, "change-signature", ["calcTotal"], {
                    addParam: ["tax = 0.1", "currency = 'USD'"],
                    passArg: ["0.2", "'EUR'"],
                });
                assert.equal(dry.ok, true);
                assert.equal(dry.dryRun, true);
                const callerPlan = dry.plannedEdits.find((e) => e.file === "src/caller.js");
                assert.ok(callerPlan, "expected caller rewrite plan");
                assert.match(callerPlan.after, /calcTotal\(10, 0\.2, 'EUR'\)/);
            } finally {
                rmSync(repo, { recursive: true, force: true });
            }
        });

        it("split-file accepts positional destination when --to is omitted", async () => {
            const repo = await buildRepo("plexer-ref-split-", {
                "src/bundle.js":
                    "export function alphaOne() { return 1; }\n\nexport function betaTwo() { return 2; }\n",
                "src/use.js":
                    "import { alphaOne, betaTwo } from './bundle.js';\nexport const sum = alphaOne() + betaTwo();\n",
            });
            try {
                const res = await runStructuralRefactor(repo, "split-file", ["src/bundle.js", "src/beta-only.js"], {
                    symbols: "betaTwo",
                    apply: true,
                });
                assert.equal(res.ok, true, res.error);
                assert.ok(existsSync(join(repo, "src", "beta-only.js")));
                assert.match(readFileSync(join(repo, "src", "use.js"), "utf8"), /beta-only\.js/);
            } finally {
                rmSync(repo, { recursive: true, force: true });
            }
        });

        it("move handles trailing-slash non-existent dir, vi.mock/jest.mock/require.resolve, Python src/-layout + multiline/comma imports, artifact edges, and unindexed files in moved dirs", async () => {
            const repo = await buildRepo("plexer-mv-audit-", {
                "src/lib/tool.js": "export const toolVal = 42;\n",
                "src/test/tool.test.js":
                    [
                        "import { toolVal } from '../lib/tool.js';",
                        "vi.mock('../lib/tool.js');",
                        "jest.mock('../lib/tool.js');",
                        "const p = require.resolve('../lib/tool.js');",
                        "export const check = [toolVal, p];",
                    ].join("\n") + "\n",
                "src/pkg/__init__.py": "",
                "src/pkg/mod.py": "def run_mod():\n    return 1\n",
                "src/pkg/other.py": "def run_other():\n    return 2\n",
                "src/pkg/consumer.py":
                    [
                        "import os, pkg.mod",
                        "from pkg import (",
                        "    mod,",
                        "    other,",
                        ")",
                        "def use_all():",
                        "    return (pkg.mod.run_mod(), mod.run_mod(), other.run_other())",
                    ].join("\n") + "\n",
                "src/bundle_dir/a.js": "export const a = 1;\n",
                "src/bundle_dir/notes.bin": "raw unindexed file\n",
            });
            try {
                const graph1 = loadGraphCached(contextDirFor(repo));

                // 1. Trailing-slash destination that does not exist yet + vi.mock/jest.mock/require.resolve
                const mv1 = moveFileOrDir(repo, graph1, "src/lib/tool.js", "src/newdir/", { rebuildGraph: false });
                assert.equal(mv1.to, "src/newdir/tool.js");
                assert.ok(existsSync(join(repo, "src", "newdir", "tool.js")));
                const testAfter = readFileSync(join(repo, "src", "test", "tool.test.js"), "utf8");
                assert.match(testAfter, /vi\.mock\('\.\.\/newdir\/tool\.js'\)/);
                assert.match(testAfter, /jest\.mock\('\.\.\/newdir\/tool\.js'\)/);
                assert.match(testAfter, /require\.resolve\('\.\.\/newdir\/tool\.js'\)/);

                // 2. Python src/-layout + multiline from-import + comma-separated import
                await buildGraph(repo, { force: true });
                const graph2 = loadGraphCached(contextDirFor(repo));
                const mvPy = moveFileOrDir(repo, graph2, "src/pkg/mod.py", "src/pkg/sub/mod.py", {
                    rebuildGraph: false,
                });
                assert.equal(mvPy.to, "src/pkg/sub/mod.py");
                const pyAfter = readFileSync(join(repo, "src", "pkg", "consumer.py"), "utf8");
                assert.match(pyAfter, /import os, pkg\.sub\.mod/);
                assert.match(pyAfter, /from pkg\.sub import mod/);
                assert.match(pyAfter, /from pkg import \(\n\s+other,\n\)/);

                // 3. Directory move enumerates unindexed files on disk in files_moved
                await buildGraph(repo, { force: true });
                const graph3 = loadGraphCached(contextDirFor(repo));
                const mvDir = moveFileOrDir(repo, graph3, "src/bundle_dir", "src/moved_dir", { rebuildGraph: false });
                assert.equal(mvDir.files_moved, 2);
                assert.ok(existsSync(join(repo, "src", "moved_dir", "notes.bin")));

                // 4. Artifact edge direction (src -> tgt artifact link updates tgt artifact)
                writeFileSync(join(repo, "docs-link.md"), "See [a](src/moved_dir/a.js).\n");
                const synthGraph = {
                    nodes: [
                        { id: "f1", kind: "file", path: "src/moved_dir/a.js" },
                        { id: "d1", kind: "doc", path: "docs-link.md" },
                    ],
                    edges: [{ source: "f1", target: "d1", relation: "doc_link" }],
                };
                const mvArt = moveFileOrDir(repo, synthGraph, "src/moved_dir/a.js", "src/moved_dir/renamed.js", {
                    rebuildGraph: false,
                });
                assert.ok(mvArt.updated_artifacts.includes("docs-link.md"));
                assert.match(readFileSync(join(repo, "docs-link.md"), "utf8"), /src\/moved_dir\/renamed\.js/);
            } finally {
                rmSync(repo, { recursive: true, force: true });
            }
        });
    });
});
