/**
 * Wave 6 Track #2 Tests: Lazy Auto-Detect Warm JSON-RPC LSP Pool + CLI Type-Checker Fallback.
 * Zero external dependencies. Uses an in-test Node mock JSON-RPC 2.0 LSP server over stdio.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    createJsonRpcLspClient,
    createJsonRpcParser,
    encodeJsonRpcMessage,
    filePathToUri,
} from '../src/lsp/jsonrpc-client.js';
import {
    clearBinaryCache,
    detectRepoLspTargets,
    parseCliDiagnostics,
    resolveLuauLspExtras,
} from '../src/lsp/registry.js';
import { createLspPool } from '../src/lsp/pool.js';
import {
    diagnosticFingerprint,
    filterDeltaDiagnostics,
    formatDiagnostics,
    formatPostEditLspAdvisory,
    isNegativeTestFixturePath,
} from '../src/lsp/format.js';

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

function isPidAlive(pid) {
    if (!pid || !Number.isInteger(pid)) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

async function waitForPidExit(pid, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (!isPidAlive(pid)) return true;
        await new Promise((r) => setTimeout(r, 20));
    }
    return !isPidAlive(pid);
}

function makeTempRepo(name, marker = 'tsconfig.json') {
    const dir = join(tmpRoot, name);
    mkdirSync(join(dir, 'src'), { recursive: true });
    if (marker) {
        writeFileSync(join(dir, marker), '{}\n', 'utf8');
    }
    return dir;
}

function mockTsSpec({ initDelayMs = 0, requestConfig = false, lspEnabled = true, cliEnabled = false } = {}) {
    const lspArgs = [mockServerPath, String(initDelayMs)];
    if (requestConfig) lspArgs.push('--request-config');
    return [{
        id: 'typescript',
        configMarkers: ['tsconfig.json'],
        extensions: ['.ts', '.tsx'],
        lspBinaries: lspEnabled ? [[process.execPath, lspArgs]] : [['nonexistent-lsp-bin-xyz-999', ['--stdio']]],
        cliFallback: cliEnabled ? [process.execPath, [mockCliTscPath]] : null,
        checkNodeModulesBin: false,
    }];
}

before(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'plexer-wave6-lsp-'));
    mockServerPath = join(tmpRoot, 'mock-lsp-server.mjs');
    mockCliTscPath = join(tmpRoot, 'mock-tsc.mjs');
    writeFileSync(mockServerPath, MOCK_LSP_SERVER_SOURCE, 'utf8');
    writeFileSync(mockCliTscPath, MOCK_CLI_TSC_SOURCE, 'utf8');
});

after(() => {
    if (tmpRoot) {
        rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('(a) UTF-8 multi-byte Content-Length framing, chunk splitting & live stdio round-trip', async () => {
    // 1. Unit framing: multi-byte UTF-8 payloads split byte-by-byte and coalesced
    const msg1 = { jsonrpc: '2.0', id: 1, result: { text: 'Rocket 🚀 日本語 café naïve' } };
    const msg2 = { jsonrpc: '2.0', method: 'notify', params: { sym: 'λ→∞ — 漢字テスト' } };

    const raw1 = encodeJsonRpcMessage(msg1);
    const raw2 = encodeJsonRpcMessage(msg2);

    // Verify Content-Length uses UTF-8 byte length (strictly greater than JS string.length)
    const json1 = JSON.stringify(msg1);
    const expectedBytes = Buffer.byteLength(json1, 'utf8');
    assert.ok(expectedBytes > json1.length, 'UTF-8 byte length must exceed UTF-16 code unit length');
    assert.ok(raw1.toString('ascii', 0, 40).includes(`Content-Length: ${expectedBytes}\r\n\r\n`));

    // Feed both messages combined, split into 3-byte chunks (splits mid-header & mid-UTF-8 emoji/CJK!)
    const combined = Buffer.concat([raw1, raw2]);
    const received = [];
    const errors = [];
    const parser = createJsonRpcParser((m) => received.push(m), (e) => errors.push(e));
    for (let i = 0; i < combined.length; i += 3) {
        parser.push(combined.subarray(i, Math.min(combined.length, i + 3)));
    }
    assert.equal(errors.length, 0);
    assert.deepEqual(received, [msg1, msg2]);

    // Also test multiple messages in a single chunk + extra Content-Type header
    const withExtraHeader = Buffer.concat([
        Buffer.from(`Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${expectedBytes}\r\n\r\n`, 'ascii'),
        Buffer.from(json1, 'utf8'),
        raw2,
    ]);
    const received2 = [];
    const parser2 = createJsonRpcParser((m) => received2.push(m));
    parser2.push(withExtraHeader);
    assert.deepEqual(received2, [msg1, msg2]);

    // 2. Live child process round-trip with multi-byte UTF-8 diagnostic message
    const repo = makeTempRepo('utf8-live');
    const client = createJsonRpcLspClient({
        bin: process.execPath,
        args: [mockServerPath, '0', '--request-config'],
        cwd: repo,
        langId: 'typescript',
    });
    try {
        await client.initialize(filePathToUri(repo));
        const file = join(repo, 'src', 'unicode.ts');
        const { version } = client.openOrUpdateDocument(
            file,
            'const s = "🚀"; // ERROR(TS9001): Invalid token 日本語 🚀 café\n',
            'typescript',
        );
        const res = await client.waitForDiagnostics(file, { timeoutMs: 1000, minVersion: version });
        assert.equal(res.timedOut, false);
        assert.equal(res.diagnostics.length, 1);
        assert.equal(res.diagnostics[0].code, 'TS9001');
        assert.equal(res.diagnostics[0].message, 'Invalid token 日本語 🚀 café');
    } finally {
        await client.shutdown();
    }
});

test('(b) Non-blocking cold boot + warm <50ms notifyFileChanged -> publishDiagnostics -> getCachedDiagnostics', async () => {
    const repo = makeTempRepo('cold-and-warm');
    const fileA = join(repo, 'src', 'a.ts');
    writeFileSync(fileA, 'export const a = 1;\n', 'utf8');

    const pool = createLspPool({
        maxServers: 2,
        idleMs: 60_000,
        specsOverride: mockTsSpec({ initDelayMs: 160 }),
    });

    try {
        // 1. Cold boot MUST NOT block when waitReady=false
        const t0 = performance.now();
        const coldClient = await pool.ensureWarmAsync(repo, 'src/a.ts', { waitReady: false });
        const coldEnsureMs = performance.now() - t0;
        assert.equal(coldClient, null, 'cold ensureWarmAsync(waitReady=false) must return null immediately');
        assert.ok(coldEnsureMs < 80, `cold ensureWarmAsync should be non-blocking, took ${coldEnsureMs.toFixed(1)}ms`);

        // 2. notifyFileChanged during cold boot must NOT block and should queue the doc
        const t1 = performance.now();
        const notifyCold = pool.notifyFileChanged(repo, 'src/a.ts', 'const x = 1; // ERROR(TS2322): Type mismatch on boot\n');
        const notifyColdMs = performance.now() - t1;
        assert.equal(notifyCold.warm, false);
        assert.equal(notifyCold.queued, true);
        assert.equal(notifyCold.langId, 'typescript');
        assert.ok(notifyColdMs < 50, `cold notifyFileChanged should not block, took ${notifyColdMs.toFixed(1)}ms`);

        // 3. getCachedDiagnostics while cold must return immediately with warm: false
        const t2 = performance.now();
        const cachedCold = pool.getCachedDiagnostics(repo, 'src/a.ts');
        const cachedColdMs = performance.now() - t2;
        assert.equal(cachedCold.warm, false);
        assert.deepEqual(cachedCold.diagnostics, []);
        assert.ok(cachedColdMs < 20);

        // 4. Wait for warm completion; queued doc should have been flushed automatically
        const warmClient = await pool.ensureWarmAsync(repo, 'src/a.ts', { waitReady: true });
        assert.ok(warmClient, 'server should finish warming');
        const bootDiag = await warmClient.waitForDiagnostics(fileA, { timeoutMs: 1000, minVersion: 1 });
        assert.equal(bootDiag.diagnostics.length, 1);
        assert.equal(bootDiag.diagnostics[0].code, 'TS2322');

        // 5. Measure warm incremental update round-trip (<50ms target)
        const prevSeq = warmClient.getDiagSeq(fileA);
        const tWarm = performance.now();
        const notifyWarm = pool.notifyFileChanged(repo, 'src/a.ts', 'const y = 2; // ERROR(TS2304): Cannot find name y\n');
        assert.equal(notifyWarm.warm, true);
        assert.equal(notifyWarm.version, 2);
        const warmWait = await warmClient.waitForDiagnostics(fileA, {
            timeoutMs: 1000,
            minVersion: notifyWarm.version,
            sinceSeq: prevSeq,
        });
        const cachedWarm = pool.getCachedDiagnostics(repo, 'src/a.ts');
        const warmRoundTripMs = performance.now() - tWarm;

        assert.equal(warmWait.timedOut, false);
        assert.equal(cachedWarm.warm, true);
        assert.equal(cachedWarm.langId, 'typescript');
        assert.equal(cachedWarm.diagnostics.length, 1);
        assert.equal(cachedWarm.diagnostics[0].file, 'src/a.ts');
        assert.equal(cachedWarm.diagnostics[0].code, 'TS2304');
        assert.ok(warmRoundTripMs < 50, `warm incremental round-trip should be <50ms, took ${warmRoundTripMs.toFixed(1)}ms`);

        // 6. Clean edit clears diagnostics
        const prevSeq2 = warmClient.getDiagSeq(fileA);
        const notifyClean = pool.notifyFileChanged(repo, 'src/a.ts', 'export const clean = true;\n');
        await warmClient.waitForDiagnostics(fileA, {
            timeoutMs: 1000,
            minVersion: notifyClean.version,
            sinceSeq: prevSeq2,
        });
        const cachedClean = pool.getCachedDiagnostics(repo, 'src/a.ts');
        assert.equal(cachedClean.warm, true);
        assert.deepEqual(cachedClean.diagnostics, []);
    } finally {
        await pool.shutdownAll();
    }
});

test('(c) queryTypeEdges returns null when cold and exact repo-relative references + implementations when warm', async () => {
    const repo = makeTempRepo('type-edges');
    writeFileSync(join(repo, 'src', 'service.ts'), 'export interface Service { run(): void }\n', 'utf8');

    const pool = createLspPool({
        maxServers: 2,
        idleMs: 60_000,
        specsOverride: mockTsSpec({ initDelayMs: 0, requestConfig: true }),
    });

    try {
        // Cold: returns null without blocking or spawning
        const coldEdges = await pool.queryTypeEdges(repo, 'src/service.ts', 1, 17);
        assert.equal(coldEdges, null);
        assert.equal(pool.getStatus().activeCount, 0);

        // Warm server
        await pool.ensureWarmAsync(repo, 'src/service.ts', { waitReady: true });

        // Warm: returns exact references & implementations with repo-relative paths + 1-based lines
        const edges = await pool.queryTypeEdges(repo, 'src/service.ts', 1, 17, { timeoutMs: 1000 });
        assert.ok(edges);
        assert.equal(edges.langId, 'typescript');
        assert.deepEqual(edges.references, [
            { file: 'src/caller.ts', line: 5, col: 7, endLine: 5, endCol: 19 },
            { file: 'src/index.ts', line: 12, col: 3, endLine: 12, endCol: 15 },
        ]);
        assert.deepEqual(edges.implementations, [
            { file: 'src/impl.ts', line: 8, col: 14, endLine: 8, endCol: 26 },
        ]);
    } finally {
        await pool.shutdownAll();
    }
});

test('(d) strict maxServers: 2 LRU eviction shuts down the least-recently-used server on 3rd repo', async () => {
    const repo1 = makeTempRepo('lru-1');
    const repo2 = makeTempRepo('lru-2');
    const repo3 = makeTempRepo('lru-3');

    const pool = createLspPool({
        maxServers: 2,
        idleMs: 60_000,
        specsOverride: mockTsSpec({ initDelayMs: 0 }),
    });

    try {
        const c1 = await pool.ensureWarmAsync(repo1, 'src/a.ts', { waitReady: true });
        const c2 = await pool.ensureWarmAsync(repo2, 'src/b.ts', { waitReady: true });
        const pid1 = c1.pid;
        const pid2 = c2.pid;
        assert.ok(isPidAlive(pid1));
        assert.ok(isPidAlive(pid2));
        assert.equal(pool.getStatus().activeCount, 2);

        // Touch repo1 so repo2 becomes LRU (testing true LRU, not just FIFO!)
        pool.getCachedDiagnostics(repo1, 'src/a.ts');

        // Start repo3 -> repo2 MUST be evicted and shut down
        const c3 = await pool.ensureWarmAsync(repo3, 'src/c.ts', { waitReady: true });
        const pid3 = c3.pid;

        assert.equal(pool.getStatus().activeCount, 2);
        const exited2 = await waitForPidExit(pid2, 2000);
        assert.equal(exited2, true, 'evicted LRU server (repo2) process must exit');
        assert.equal(isPidAlive(pid1), true, 'recently touched repo1 server must remain alive');
        assert.equal(isPidAlive(pid3), true, 'newly warmed repo3 server must remain alive');

        // Verify repo2 is cold while repo1 & repo3 are warm
        assert.equal(pool.getCachedDiagnostics(repo2, 'src/b.ts').warm, false);
        assert.equal(pool.getCachedDiagnostics(repo1, 'src/a.ts').warm, true);
        assert.equal(pool.getCachedDiagnostics(repo3, 'src/c.ts').warm, true);
    } finally {
        await pool.shutdownAll();
    }
});

test('(e) idle reap automatically kills idle servers and resets timer on activity', async () => {
    const repo = makeTempRepo('idle-reap');
    const pool = createLspPool({
        maxServers: 2,
        idleMs: 160,
        specsOverride: mockTsSpec({ initDelayMs: 0 }),
    });

    try {
        const client = await pool.ensureWarmAsync(repo, 'src/a.ts', { waitReady: true });
        const pid = client.pid;
        assert.ok(isPidAlive(pid));
        assert.equal(pool.getStatus().activeCount, 1);

        // Activity at ~80ms resets idle timer so server stays alive past original 160ms
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(pool.getCachedDiagnostics(repo, 'src/a.ts').warm, true);
        await new Promise((r) => setTimeout(r, 100));
        assert.equal(pool.getStatus().activeCount, 1, 'touched server should still be alive');
        assert.equal(isPidAlive(pid), true);

        // Stop touching -> idle reap triggers and shuts down child process
        const exited = await waitForPidExit(pid, 1500);
        assert.equal(exited, true, 'idle server child process must be reaped');
        assert.equal(pool.getStatus().activeCount, 0);
    } finally {
        await pool.shutdownAll();
    }
});

test('(f) registry detection, CLI diagnostic parsers (5 ecosystems), and runDiagnostics CLI fallback', async () => {
    const root = '/workspace/demo';

    // 1. TypeScript (tsc)
    const tscOut = [
        "src/foo.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
        "  Type 'string' is not comparable to type 'number'.",
        "src/bar.ts:3:9 - warning TS6133: 'x' is declared but its value is never read.",
    ].join('\n');
    const tscDiags = parseCliDiagnostics('typescript', tscOut, '', root);
    assert.equal(tscDiags.length, 2);
    assert.equal(tscDiags[0].file, 'src/foo.ts');
    assert.equal(tscDiags[0].line, 12);
    assert.equal(tscDiags[0].col, 5);
    assert.equal(tscDiags[0].severity, 'error');
    assert.equal(tscDiags[0].code, 'TS2322');
    assert.equal(tscDiags[0].source, 'tsc');
    assert.match(tscDiags[0].message, /Type 'string' is not assignable/);
    assert.equal(tscDiags[1].severity, 'warning');
    assert.equal(tscDiags[1].code, 'TS6133');

    // 2. Luau (luau-lsp analyze)
    const luauOut = [
        "src/init.luau(14,5-16,12): TypeError: Type 'string' could not be converted into 'number'",
        "src/init.luau(20,1-20,9): LocalUnused: Variable 'tmp' is never used",
    ].join('\n');
    const luauDiags = parseCliDiagnostics('luau', luauOut, '', root);
    assert.equal(luauDiags.length, 2);
    assert.equal(luauDiags[0].file, 'src/init.luau');
    assert.equal(luauDiags[0].line, 14);
    assert.equal(luauDiags[0].col, 5);
    assert.equal(luauDiags[0].endLine, 16);
    assert.equal(luauDiags[0].severity, 'error');
    assert.equal(luauDiags[0].code, 'TypeError');
    assert.equal(luauDiags[0].source, 'luau-lsp');
    assert.equal(luauDiags[1].severity, 'warning');
    assert.equal(luauDiags[1].code, 'LocalUnused');

    // 3. Python (pyright --outputjson)
    const pyrightOut = JSON.stringify({
        generalDiagnostics: [
            {
                file: `${root}/app/main.py`,
                severity: 'error',
                message: 'Argument of type "str" cannot be assigned to parameter "n" of type "int"',
                rule: 'reportArgumentType',
                range: { start: { line: 9, character: 4 }, end: { line: 9, character: 10 } },
            },
            {
                file: `${root}/app/main.py`,
                severity: 'information',
                message: 'Type of "x" is "int"',
                range: { start: { line: 2, character: 0 }, end: { line: 2, character: 1 } },
            },
        ],
    });
    const pyDiags = parseCliDiagnostics('python', pyrightOut, '', root);
    assert.equal(pyDiags.length, 2);
    assert.equal(pyDiags[0].file, 'app/main.py');
    assert.equal(pyDiags[0].line, 10); // 0-based -> 1-based
    assert.equal(pyDiags[0].col, 5);
    assert.equal(pyDiags[0].severity, 'error');
    assert.equal(pyDiags[0].code, 'reportArgumentType');
    assert.equal(pyDiags[0].source, 'pyright');
    assert.equal(pyDiags[1].severity, 'info');

    // 4. Rust (cargo check --message-format=json)
    const cargoOut = [
        JSON.stringify({
            reason: 'compiler-message',
            message: {
                message: 'mismatched types',
                code: { code: 'E0308' },
                level: 'error',
                spans: [{
                    file_name: 'src/lib.rs',
                    line_start: 22,
                    line_end: 22,
                    column_start: 14,
                    column_end: 20,
                    is_primary: true,
                    label: 'expected `u32`, found `&str`',
                }],
            },
        }),
        JSON.stringify({
            reason: 'compiler-message',
            message: { message: 'aborting due to 1 previous error', level: 'error', spans: [] },
        }),
    ].join('\n');
    const rustDiags = parseCliDiagnostics('rust', cargoOut, '', root);
    assert.equal(rustDiags.length, 1);
    assert.equal(rustDiags[0].file, 'src/lib.rs');
    assert.equal(rustDiags[0].line, 22);
    assert.equal(rustDiags[0].col, 14);
    assert.equal(rustDiags[0].code, 'E0308');
    assert.equal(rustDiags[0].severity, 'error');
    assert.equal(rustDiags[0].source, 'cargo');

    // 5. Go (go vet ./...)
    const goErr = [
        '# example.com/demo',
        './cmd/main.go:15:2: fmt.Printf format %d has arg name of wrong type string',
        './cmd/main.go:28:10: undefined: missingFunc',
    ].join('\n');
    const goDiags = parseCliDiagnostics('go', '', goErr, root);
    assert.equal(goDiags.length, 2);
    assert.equal(goDiags[0].file, 'cmd/main.go');
    assert.equal(goDiags[0].line, 15);
    assert.equal(goDiags[0].col, 2);
    assert.equal(goDiags[0].severity, 'warning');
    assert.equal(goDiags[0].source, 'go-vet');
    assert.equal(goDiags[1].severity, 'error');

    // 6. Registry config-marker gating & local ./node_modules/.bin detection
    const emptyRepo = makeTempRepo('no-config-repo', null);
    assert.deepEqual(
        detectRepoLspTargets(emptyRepo, { extraSpecs: mockTsSpec({ lspEnabled: true, cliEnabled: true }), replaceSpecs: true }),
        [],
        'must NOT detect LSP target when project config marker is missing',
    );

    const localBinRepo = makeTempRepo('local-node-bin');
    const binDir = join(localBinRepo, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    const fakeTsc = join(binDir, process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
    const fakeTsLs = join(binDir, process.platform === 'win32' ? 'typescript-language-server.cmd' : 'typescript-language-server');
    writeFileSync(fakeTsc, '#!/bin/sh\nexit 0\n', 'utf8');
    writeFileSync(fakeTsLs, '#!/bin/sh\nexit 0\n', 'utf8');
    if (process.platform !== 'win32') {
        chmodSync(fakeTsc, 0o755);
        chmodSync(fakeTsLs, 0o755);
    }
    clearBinaryCache();
    // Security default: untrusted repo-local node_modules/.bin is NOT auto-executed without explicit opt-in
    const detectedDefault = detectRepoLspTargets(localBinRepo, { filePath: 'src/index.ts' });
    const tsDefault = detectedDefault.find((t) => t.id === 'typescript');
    assert.ok(!tsDefault || (tsDefault.lspCmd?.bin !== fakeTsLs && tsDefault.cliCmd?.bin !== fakeTsc),
        'default detection must not auto-select untrusted repo-local node_modules/.bin');

    const detectedLocal = detectRepoLspTargets(localBinRepo, { filePath: 'src/index.ts', allowLocalBin: true });
    const tsMatch = detectedLocal.find((t) => t.id === 'typescript');
    assert.ok(tsMatch, 'should detect typescript via local node_modules/.bin when allowLocalBin is opted in');
    assert.equal(tsMatch.configFile, 'tsconfig.json');
    assert.equal(tsMatch.lspCmd.bin, fakeTsLs);
    assert.equal(tsMatch.cliCmd.bin, fakeTsc);

    // 7. runDiagnostics automatic CLI fallback when LSP binary is missing
    const fallbackRepo = makeTempRepo('cli-fallback-repo');
    writeFileSync(join(fallbackRepo, 'src', 'app.ts'), 'const n: number = "oops";\n', 'utf8');

    const fallbackPool = createLspPool({
        maxServers: 2,
        idleMs: 60_000,
        specsOverride: mockTsSpec({ lspEnabled: false, cliEnabled: true }),
    });
    try {
        // Repo-wide fallback
        const allRes = await fallbackPool.runDiagnostics(fallbackRepo);
        assert.equal(allRes.source, 'cli');
        assert.equal(allRes.langId, 'typescript');
        assert.equal(allRes.warm, false);
        assert.equal(allRes.diagnostics.length, 2);

        // File-scoped fallback filters to requested file
        const fileRes = await fallbackPool.runDiagnostics(fallbackRepo, { file: 'src/app.ts' });
        assert.equal(fileRes.source, 'cli');
        assert.equal(fileRes.diagnostics.length, 1);
        assert.equal(fileRes.diagnostics[0].file, 'src/app.ts');
        assert.equal(fileRes.diagnostics[0].code, 'TS2322');
    } finally {
        await fallbackPool.shutdownAll();
    }

    // 8. runDiagnostics uses warm LSP when available
    const lspDiagRepo = makeTempRepo('lsp-diag-repo');
    writeFileSync(join(lspDiagRepo, 'src', 'check.ts'), 'const bad = 1; // ERROR(TS2551): Property does not exist\n', 'utf8');
    const lspPool = createLspPool({
        maxServers: 2,
        idleMs: 60_000,
        specsOverride: mockTsSpec({ lspEnabled: true, cliEnabled: true }),
    });
    try {
        const res = await lspPool.runDiagnostics(lspDiagRepo, { file: 'src/check.ts', preferLsp: true });
        assert.equal(res.source, 'lsp');
        assert.equal(res.warm, true);
        assert.equal(res.diagnostics.length, 1);
        assert.equal(res.diagnostics[0].code, 'TS2551');
    } finally {
        await lspPool.shutdownAll();
    }
});

test('(g) formatDiagnostics & formatPostEditLspAdvisory compactness and zero-noise when clean', () => {
    // 1. Zero-noise when clean, info-only, low-signal unused warnings, or other files
    assert.equal(formatPostEditLspAdvisory([], 'src/a.ts'), '');
    assert.equal(formatPostEditLspAdvisory([
        { file: 'src/a.ts', line: 3, col: 1, severity: 'info', code: 'INFO1', message: 'hint' },
        { file: 'src/a.ts', line: 4, col: 1, severity: 'warning', code: 'TS6133', message: "'x' is declared but its value is never read." },
        { file: 'src/a.ts', line: 5, col: 1, severity: 'warning', code: 'LocalUnused', message: "Variable 'y' is never used" },
        { file: 'src/other.ts', line: 10, col: 1, severity: 'error', code: 'TS2322', message: 'Other file error' },
    ], 'src/a.ts'), '');

    // 2. Single error on edited file -> 1-line compact advisory
    const single = formatPostEditLspAdvisory([
        { file: 'src/a.ts', line: 12, col: 5, severity: 'error', code: 'TS2322', message: "Type 'string' is not assignable to type 'number'." },
    ], 'src/a.ts');
    assert.ok(single.startsWith('[plexer lsp] src/a.ts:12 [TS2322]'));
    assert.equal(single.includes('\n'), false);
    assert.ok(Buffer.byteLength(single, 'utf8') <= 320);

    // 3. Multiple diagnostics capped by maxItems and strict maxBytes (<= 2 lines)
    const many = [
        { file: 'src/a.ts', line: 20, col: 1, severity: 'warning', code: 'W1', message: 'Possible null dereference on config object' },
        { file: 'src/a.ts', line: 5, col: 1, severity: 'error', code: 'TS2322', message: 'Type mismatch in return value of processRequest handler' },
        { file: 'src/a.ts', line: 9, col: 1, severity: 'error', code: 'TS2304', message: 'Cannot find name missingIdentifier in current lexical scope' },
        { file: 'src/a.ts', line: 15, col: 1, severity: 'error', code: 'TS2345', message: 'Argument of type boolean is not assignable to parameter of type string' },
        { file: 'src/a.ts', line: 25, col: 1, severity: 'error', code: 'TS2554', message: 'Expected 2 arguments, but got 1' },
    ];
    const compact = formatPostEditLspAdvisory(many, 'src/a.ts', { maxItems: 3, maxBytes: 220 });
    assert.ok(compact.startsWith('[plexer lsp] src/a.ts (4E/1W):'));
    assert.ok(Buffer.byteLength(compact, 'utf8') <= 220, `expected <=220 bytes, got ${Buffer.byteLength(compact, 'utf8')}`);
    assert.ok(compact.split('\n').length <= 2, 'PostToolUse advisory must stay within 1-2 lines');

    // 4. formatDiagnostics for `plexer diag`
    const cleanReport = formatDiagnostics({ source: 'lsp', langId: 'typescript', diagnostics: [], elapsedMs: 4 });
    assert.equal(cleanReport, '[plexer diag] clean (0 issues) (source=lsp, lang=typescript, 4ms)');

    const fullReport = formatDiagnostics(
        { source: 'cli', langId: 'typescript', diagnostics: many, elapsedMs: 310 },
        { maxItems: 2, maxBytes: 500 },
    );
    assert.match(fullReport, /^\[plexer diag\] 4 errors, 1 warning \(source=cli, lang=typescript, 310ms\)/);
    assert.match(fullReport, /\+3 more/);
    assert.ok(Buffer.byteLength(fullReport, 'utf8') <= 500);
});

test('(h) request timeout, child crash rejection, and LSP-crash CLI fallback', async () => {
    const repo = makeTempRepo('crash-fallback');
    writeFileSync(join(repo, 'src', 'app.ts'), 'const bad: number = "x";\n', 'utf8');

    // 1. Per-request timeout rejects cleanly without hanging
    const slowClient = createJsonRpcLspClient({
        bin: process.execPath,
        args: [mockServerPath, '500'],
        cwd: repo,
        langId: 'typescript',
    });
    try {
        await assert.rejects(
            () => slowClient.initialize(repo, { timeoutMs: 60 }),
            /timed out/i,
        );
    } finally {
        await slowClient.shutdown();
    }

    // 2. Child immediate crash rejects pending initialize and runDiagnostics falls back to CLI
    const crashingSpecs = [{
        id: 'typescript',
        configMarkers: ['tsconfig.json'],
        extensions: ['.ts'],
        lspBinaries: [[process.execPath, ['-e', 'process.exit(1)']]],
        cliFallback: [process.execPath, [mockCliTscPath]],
        checkNodeModulesBin: false,
    }];
    const pool = createLspPool({
        maxServers: 2,
        idleMs: 60_000,
        specsOverride: crashingSpecs,
    });
    try {
        const res = await pool.runDiagnostics(repo, { file: 'src/app.ts', preferLsp: true });
        assert.equal(res.source, 'cli', 'should automatically fall back to CLI when LSP crashes on startup');
        assert.equal(res.diagnostics.length, 1);
        assert.equal(res.diagnostics[0].code, 'TS2322');
        assert.equal(pool.getStatus().activeCount, 0);
    } finally {
        await pool.shutdownAll();
    }
});

test('(i) zero-FP Luau auto-config, fail-closed Roblox defs, negative fixture skip, and delta-only filtering', () => {
    // 1. Negative test fixture paths are skipped
    assert.equal(isNegativeTestFixturePath('test/types/fail/Property.luau'), true);
    assert.equal(isNegativeTestFixturePath('tests/invalid/bad.ts'), true);
    assert.equal(isNegativeTestFixturePath('src/Edit.luau'), false);

    // 2. Roblox-global FP filtering & delta-only suppression
    const robloxFp = { file: 'test/unit/Store.spec.luau', line: 2, col: 1, severity: 'error', code: '1001', message: "Unknown global 'game'; consider assigning to it first" };
    assert.equal(formatPostEditLspAdvisory([robloxFp], 'test/unit/Store.spec.luau'), '');
    assert.equal(formatPostEditLspAdvisory([
        { file: 'test/types/fail/Property.luau', line: 21, col: 1, severity: 'error', code: '1000', message: 'Expected RefState' },
    ], 'test/types/fail/Property.luau'), '');

    const preExisting = { file: 'src/Edit.luau', line: 17, col: 1, severity: 'error', code: '1002', message: 'Pre-existing type error' };
    const newlyAdded = { file: 'src/Edit.luau', line: 90, col: 1, severity: 'error', code: '1002', message: 'New bug on edited line' };
    const delta = filterDeltaDiagnostics([preExisting, newlyAdded, robloxFp], {
        beforeFingerprints: [diagnosticFingerprint(preExisting)],
        relFile: 'src/Edit.luau',
    });
    assert.equal(delta.length, 1);
    assert.equal(delta[0].message, 'New bug on edited line');

    const spanDelta = filterDeltaDiagnostics([preExisting, newlyAdded], {
        beforeFingerprints: [],
        touchedLines: [88, 91],
        relFile: 'src/Edit.luau',
    });
    assert.equal(spanDelta.length, 1);
    assert.equal(spanDelta[0].line, 90);

    // 3. Luau auto-wiring: fail-closed when Roblox project lacks defs, auto-wired when defs + sourcemap exist
    const rbxNoDef = makeTempRepo('rbx-no-def');
    writeFileSync(join(rbxNoDef, 'default.project.json'), '{"name":"Game"}', 'utf8');
    const prevEnvDefs = process.env.LUAU_LSP_DEFINITIONS;
    const prevXdg = process.env.XDG_CACHE_HOME;
    delete process.env.LUAU_LSP_DEFINITIONS;
    process.env.XDG_CACHE_HOME = join(rbxNoDef, '.empty-cache');
    try {
        const extrasMissing = resolveLuauLspExtras(rbxNoDef);
        assert.equal(extrasMissing.isRobloxProject, true);
        assert.equal(extrasMissing.missingRobloxDefs, true);

        writeFileSync(join(rbxNoDef, 'globalTypes.d.luau'), 'declare game: any\n', 'utf8');
        writeFileSync(join(rbxNoDef, 'sourcemap.json'), '{}', 'utf8');
        writeFileSync(join(rbxNoDef, '.luaurc'), '{}', 'utf8');
        const extrasWired = resolveLuauLspExtras(rbxNoDef);
        assert.equal(extrasWired.missingRobloxDefs, false);
        assert.ok(extrasWired.lspExtraArgs.some((a) => a.startsWith('--definitions=') && a.endsWith('globalTypes.d.luau')));
        assert.ok(extrasWired.cliExtraArgs.some((a) => a.startsWith('--sourcemap=') && a.endsWith('sourcemap.json')));
        assert.ok(extrasWired.lspExtraArgs.some((a) => a.startsWith('--base-luaurc=')));
    } finally {
        if (prevEnvDefs === undefined) delete process.env.LUAU_LSP_DEFINITIONS;
        else process.env.LUAU_LSP_DEFINITIONS = prevEnvDefs;
        if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME;
        else process.env.XDG_CACHE_HOME = prevXdg;
    }

    // 4. Python .venv/bin discovery with allowLocalBin: true
    const pyRepo = makeTempRepo('py-venv-bin');
    writeFileSync(join(pyRepo, 'pyproject.toml'), '[project]\nname="demo"\n', 'utf8');
    const venvBinDir = join(pyRepo, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin');
    mkdirSync(venvBinDir, { recursive: true });
    const fakePyright = join(venvBinDir, process.platform === 'win32' ? 'pyright.cmd' : 'pyright');
    writeFileSync(fakePyright, '#!/bin/sh\necho "{}"\n', 'utf8');
    if (process.platform !== 'win32') chmodSync(fakePyright, 0o755);
    clearBinaryCache();
    const pyDetected = detectRepoLspTargets(pyRepo, { filePath: 'src/app.py', allowLocalBin: true });
    const pyTarget = pyDetected.find((t) => t.id === 'python');
    assert.ok(pyTarget && pyTarget.cliCmd?.bin === fakePyright, 'should detect python .venv/bin/pyright when allowLocalBin is enabled');
});
