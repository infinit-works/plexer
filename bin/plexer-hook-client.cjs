#!/usr/bin/env node
'use strict';
/**
 * Zero-dependency thin CJS hook client for all Plexer-integrated coding hosts.
 * Connects to hot `plexerd` over a Unix socket / named pipe (auto-spawning only on
 * connect miss) and falls back to `bin/plexer.js _hook <event>` with remaining budget.
 */
const fs = require('node:fs');
const path = require('node:path');

let childProcMod = null;
let ipcMod = null;
const getChildProc = () => (childProcMod ??= require('node:child_process'));
const getIpc = () => (ipcMod ??= require('../src/util/ipc.cjs'));
const IS_BUN = Boolean(process.versions?.bun && typeof Bun !== 'undefined' && typeof Bun.connect === 'function');
const resolveNodeRuntime = () => (IS_BUN ? (process.env.PLEXER_NODE_BIN || 'node') : process.execPath);
const TURN0_EVENTS = new Set(['prompt', 'agy-pre-invocation', 'user-prompt-submit', 'gemini-before-agent', 'cursor-before-submit']);
const POST_BYPASS_EVENTS = new Set(['agy-post-tool', 'post-tool-use', 'post-tool', 'codex-post-tool', 'gemini-after-tool']);
const PRE_BYPASS_EVENTS = new Set(['agy-pre-tool', 'pre-tool-use', 'claude-pre-tool', 'codex-pre-tool', 'gemini-before-tool']);
const SHELL_TOOL_RE = /^(?:run_command|Bash|run_shell_command|shell)$/i;
const POST_WATCH_TOOL_RE = /^(?:read_file|view_file|Read|edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|Edit|Write|MultiEdit|apply_patch|replace|run_command|Bash|run_shell_command|shell|enter_plan_mode|EnterPlanMode|exit_plan_mode|ExitPlanMode)$/i;
const PRE_WATCH_TOOL_RE = /^(?:read_file|view_file|Read|read|run_command|Bash|run_shell_command|shell|grep_search|Grep|find_by_name|Glob)$/i;
const POST_SHELL_WATCH_RE = /\bgit\s+(?:checkout|switch|pull|restore|reset|apply|am|cherry-pick|revert|merge|rebase|stash\s+(?:pop|apply))\b|(?:^|[\s;/\\"'`])(?:sed|perl)\s+-i|(?:^|[\s;/\\"'`])(?:e?grep|fgrep|rg)\b|\bgit\s+(?:-C\s+\S+\s+)?grep\b|\b(?:python3?|node)\s+-[ce]\b|\b(?:tee|mv|rm|cp)\s+|>{1,2}|\b(?:plexer\s+exec|node\s+--test|npm\s+(?:run\s+)?(?:test|build|lint|typecheck|check|install|ci)|pnpm\s+(?:test|build|lint|install)|yarn\s+(?:test|build|lint)|bun\s+test|pytest|python3?\s+-m\s+(?:pytest|unittest)|vitest|jest|mocha|ava|go\s+(?:test|build|vet)|cargo\s+(?:test|check|clippy|build)|tsc|eslint|biome|ruff|mypy|pyright|flake8|pylint|selene|stylua|luau-lsp|lune|sert(?:\.py)?|studio\s+run|make|cmake|mvn|gradle|dotnet)\b/i;
const PRE_SHELL_WATCH_RE = /(?:^|[\s;/\\"'`])(?:plexer|cat|head|tail|sed|nl|e?grep|fgrep|rg|find|fd|tree|node|npm|pnpm|yarn|bun|npx|pytest|python3?|vitest|jest|go|cargo|tsc|eslint|biome|ruff|mypy|pyright|selene|stylua|luau-lsp|luau|lune|flake8|studio|gh|perl|ruby|tee|awk|gawk|mawk|set|make|cmake|mvn|gradle|dotnet|uv|poetry|docker|kubectl|terraform)\b|\bgit\s+(?:-C\s+\S+\s+)?(?:grep|diff|log|show|blame)\b|>{1,2}|\n/i;
const MIDDLEWARE_ENV_KEYS = [
    'PLEXER_NO_EXEC_COMPRESS', 'PLEXER_EXEC_COMPRESS', 'PLEXER_EXEC_MAX_BYTES',
    'PLEXER_NO_EXEC_CACHE', 'PLEXER_EXEC_CACHE', 'PLEXER_EXEC_CACHE_TTL_MS',
    'PLEXER_NO_SYNTAX_GUARD', 'PLEXER_SYNTAX_GUARD', 'PLEXER_NO_DOSSIER', 'PLEXER_DOSSIER',
    'PLEXER_NO_TURN2_STARVATION', 'PLEXER_TURN2_STARVATION', 'PLEXER_NO_ANTI_DOUBLE_PAY',
    'PLEXER_ANTI_DOUBLE_PAY', 'PLEXER_NO_TERSE', 'PLEXER_TERSE', 'PLEXER_QUALITY_PROFILE',
    'PLEXER_EXPLORE_EDIT_STAGE1_AT', 'PLEXER_NO_MID_LOOP', 'PLEXER_MID_LOOP',
    'PLEXER_NO_EXPLORE_GUARD', 'PLEXER_EXPLORE_GUARD', 'PLEXER_POST_EDIT_HUB_MIN_CALLERS',
];

function resolveSocketPathFast(env = process.env) {
    if (env.PLEXER_DAEMON_SOCK?.trim()) return env.PLEXER_DAEMON_SOCK.trim();
    if (process.platform === 'win32') return getIpc().resolveSocketPath(env);
    const xdg = env.XDG_RUNTIME_DIR;
    if (xdg && fs.existsSync(xdg)) {
        try { fs.accessSync(xdg, fs.constants.W_OK); return path.join(xdg, 'plexer-daemon.sock'); } catch { /* fall through */ }
    }
    return env.HOME ? path.join(env.HOME, '.cache', 'plexer', 'daemon.sock') : getIpc().resolveSocketPath(env);
}

function sendRpcFastBun(sockPath, reqObj, opts = {}) {
    if (!IS_BUN || process.platform === 'win32' || sockPath.startsWith('\\\\.\\pipe\\')) {
        return getIpc().sendRpc(sockPath, reqObj, opts);
    }
    const connectTimeoutMs = Math.max(10, Number(opts.connectTimeoutMs) || 120);
    const rpcTimeoutMs = Math.max(50, Number(opts.rpcTimeoutMs) || 7500);
    const payload = `${JSON.stringify(reqObj)}\n`;
    return new Promise((resolve, reject) => {
        let settled = false, connected = false, buf = '', sockRef = null, rpcTimer = null;
        const finishErr = (err, phase) => {
            if (settled) return;
            settled = true;
            clearTimeout(connectTimer);
            if (rpcTimer) clearTimeout(rpcTimer);
            try { sockRef?.end?.(); } catch { /* ignore */ }
            if (err && typeof err === 'object' && !err.phase) err.phase = phase;
            reject(err);
        };
        const connectTimer = setTimeout(() => {
            if (!settled && !connected) finishErr(Object.assign(new Error('connect timeout'), { code: 'CONNECT_TIMEOUT' }), 'connect');
        }, connectTimeoutMs);
        Bun.connect({
            unix: sockPath,
            socket: {
                open(socket) {
                    sockRef = socket; connected = true; clearTimeout(connectTimer);
                    rpcTimer = setTimeout(() => {
                        if (!settled) finishErr(Object.assign(new Error('rpc timeout'), { code: 'RPC_TIMEOUT' }), 'rpc');
                    }, rpcTimeoutMs);
                    socket.write(payload);
                },
                data(socket, chunk) {
                    if (settled) return;
                    buf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
                    const nl = buf.indexOf('\n');
                    if (nl === -1) return;
                    let parsed;
                    try { parsed = JSON.parse(buf.slice(0, nl)); } catch (err) { finishErr(err, 'rpc'); return; }
                    settled = true; clearTimeout(connectTimer); if (rpcTimer) clearTimeout(rpcTimer);
                    try { socket.end(); } catch { /* ignore */ }
                    resolve(parsed);
                },
                error(_s, err) { finishErr(err || new Error('socket error'), connected ? 'rpc' : 'connect'); },
                connectError(_s, err) { finishErr(err || Object.assign(new Error('connect error'), { code: 'ENOENT' }), 'connect'); },
                close() { if (!settled) finishErr(Object.assign(new Error('socket closed before response'), { code: 'ECONNRESET' }), connected ? 'rpc' : 'connect'); },
            },
        }).catch((err) => finishErr(err, 'connect'));
    });
}

const defaultFallbackOut = (e) => (e === 'agy-pre-tool' || e === 'agy-stop' || e === 'agy-post-cascade-response' ? '{"decision":"allow"}\n' : '{}\n');
const isConnectMiss = (err) => Boolean(err && (err.phase === 'connect' || err.code === 'ENOENT' || err.code === 'ECONNREFUSED' || err.code === 'CONNECT_TIMEOUT'));
const isSocketGoneOrPipe = (p) => process.platform === 'win32' || p.startsWith('\\\\.\\pipe\\') || !fs.existsSync(p);

function writeAll(str) {
    const buf = Buffer.from(str, 'utf8');
    for (let off = 0; off < buf.length;) {
        try { off += fs.writeSync(1, buf, off, buf.length - off); }
        catch (err) { if (err?.code === 'EAGAIN') continue; break; }
    }
}

function readRawStdin() {
    if (process.env.PLEXER_TEST_STDIN !== undefined) return process.env.PLEXER_TEST_STDIN;
    try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

function runDirectFallback({ event, rawStdin, pkgRoot, fallbackOut, timeoutMs }) {
    if (timeoutMs !== undefined && timeoutMs < 200) { writeAll(fallbackOut); return; }
    try {
        const out = getChildProc().execFileSync(resolveNodeRuntime(), [path.join(__dirname, 'plexer.js'), '_hook', event], {
            input: rawStdin, encoding: 'utf8', timeout: timeoutMs,
            env: { ...process.env, PLUGIN_ROOT: process.env.PLUGIN_ROOT || pkgRoot },
        });
        writeAll(out || fallbackOut);
    } catch {
        writeAll(fallbackOut);
    }
}

function readPkgVersion(pkgRoot) {
    try { return /"version"\s*:\s*"([^"]+)"/.exec(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'))?.[1] || ''; }
    catch { return ''; }
}

/** Spawn detached `plexerd` via `ipc.buildCleanDaemonEnv` (strips `PLEXER_SESSION_ID`, `PLEXER_ENABLE_BENCH_HOOKS`, `ANTIGRAVITY_CONVERSATION_ID`, `ANTIGRAVITY_SIDECAR_WEB_PORT`, `ANTIGRAVITY_AGENT`). */
function spawnDaemonProcess(pkgRoot, sockPath) {
    const child = getChildProc().spawn(resolveNodeRuntime(), [path.join(__dirname, 'plexer.js'), '_daemon'], {
        detached: true, stdio: 'ignore', env: getIpc().buildCleanDaemonEnv(sockPath, { pkgRoot }),
    });
    child.unref();
}

const parseOptInt = (raw) => (raw === undefined || raw === null || raw === '' ? undefined : (Number.isFinite(Number(raw)) ? Math.floor(Number(raw)) : undefined));
const parseOptBool = (raw) => {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const s = String(raw).trim().toLowerCase();
    return (s === '1' || s === 'true' || s === 'yes' || s === 'on') ? true : (s === '0' || s === 'false' || s === 'no' || s === 'off') ? false : undefined;
};
const triState = (dis, en, env) => (parseOptBool(env[dis]) === true ? false : parseOptBool(env[en]));
const strict01 = (v) => (v === '1' ? true : (v === '0' ? false : undefined));

function buildHookRequest({ event, parsedInput, version, pkgRoot, env = process.env }) {
    const middlewareEnv = {};
    let mwCount = 0;
    for (const k of MIDDLEWARE_ENV_KEYS) {
        if (env[k] !== undefined && env[k] !== '') { middlewareEnv[k] = env[k]; mwCount++; }
    }
    const noFlag = (k) => (parseOptBool(env[k]) === true ? true : undefined);
    return {
        id: 1, type: 'hook', close: true, event, version, input: parsedInput,
        envFlags: {
            disableHooks: (env.PLEXER_DISABLE_HOOKS === '1' || env.PLEXER_DISABLED === '1') ? true : undefined,
            enableBenchHooks: strict01(env.PLEXER_ENABLE_BENCH_HOOKS),
            antigravityAgent: strict01(env.ANTIGRAVITY_AGENT),
            enableUserMarkdown: strict01(env.PLEXER_AGY_USER_MARKDOWN),
            noExecCompress: noFlag('PLEXER_NO_EXEC_COMPRESS'),
            noSyntaxGuard: noFlag('PLEXER_NO_SYNTAX_GUARD'),
            noDossier: noFlag('PLEXER_NO_DOSSIER'),
            noTurn2Starvation: noFlag('PLEXER_NO_TURN2_STARVATION'),
            noAntiDoublePay: noFlag('PLEXER_NO_ANTI_DOUBLE_PAY'),
            noExecCache: noFlag('PLEXER_NO_EXEC_CACHE'),
            execCompress: triState('PLEXER_NO_EXEC_COMPRESS', 'PLEXER_EXEC_COMPRESS', env),
            execCache: triState('PLEXER_NO_EXEC_CACHE', 'PLEXER_EXEC_CACHE', env),
            execCacheTtlMs: parseOptInt(env.PLEXER_EXEC_CACHE_TTL_MS),
            syntaxGuard: triState('PLEXER_NO_SYNTAX_GUARD', 'PLEXER_SYNTAX_GUARD', env),
            dossier: triState('PLEXER_NO_DOSSIER', 'PLEXER_DOSSIER', env),
            turn2Starvation: triState('PLEXER_NO_TURN2_STARVATION', 'PLEXER_TURN2_STARVATION', env),
            antiDoublePayTurn0: triState('PLEXER_NO_ANTI_DOUBLE_PAY', 'PLEXER_ANTI_DOUBLE_PAY', env),
            terse: triState('PLEXER_NO_TERSE', 'PLEXER_TERSE', env),
            execMaxBytes: parseOptInt(env.PLEXER_EXEC_MAX_BYTES),
            qualityProfile: env.PLEXER_QUALITY_PROFILE || undefined,
            exploreEditStage1At: parseOptInt(env.PLEXER_EXPLORE_EDIT_STAGE1_AT),
            midLoop: triState('PLEXER_NO_MID_LOOP', 'PLEXER_MID_LOOP', env),
            exploreGuard: triState('PLEXER_NO_EXPLORE_GUARD', 'PLEXER_EXPLORE_GUARD', env),
            postEditHubMinCallers: parseOptInt(env.PLEXER_POST_EDIT_HUB_MIN_CALLERS),
            middlewareEnv: mwCount > 0 ? middlewareEnv : undefined,
            pluginRoot: env.PLUGIN_ROOT || pkgRoot,
            callerCwd: process.cwd(),
            claudeProjectDir: env.CLAUDE_PROJECT_DIR || undefined,
            codexProjectDir: env.CODEX_PROJECT_DIR || undefined,
            geminiProjectDir: env.GEMINI_PROJECT_DIR || undefined,
            antigravityProjectDir: env.ANTIGRAVITY_PROJECT_DIR || undefined,
            cursorProjectDir: env.CURSOR_PROJECT_DIR || undefined,
            plexerSessionId: env.PLEXER_SESSION_ID || undefined,
            antigravityConversationId: env.ANTIGRAVITY_CONVERSATION_ID || undefined,
            claudeSessionId: env.CLAUDE_SESSION_ID || undefined,
            cursorTraceId: env.CURSOR_TRACE_ID || undefined,
        },
    };
}

async function tryExistingDaemon(ctx) {
    const { sockPath, req, version, connectTimeoutMs, rpcTimeoutMs, startedAt, totalBudgetMs, fallbackOut, event, rawStdin, pkgRoot } = ctx;
    try {
        const res = await sendRpcFastBun(sockPath, req, { connectTimeoutMs, rpcTimeoutMs });
        const versionOk = !version || !res?.version || res.version === version;
        if (res && !res.restartRequired && versionOk && res.ok) { writeAll(res.stdout || fallbackOut); return { handled: true, shouldSpawn: false }; }
        if (res && (res.restartRequired || !versionOk)) {
            if (!res.restartRequired) await sendRpcFastBun(sockPath, { id: 99, type: 'shutdown' }, { connectTimeoutMs: 60, rpcTimeoutMs: 200 }).catch(() => null);
            await getIpc().waitForSocketTeardown(sockPath, 500);
            return { handled: false, shouldSpawn: isSocketGoneOrPipe(sockPath) };
        }
        return { handled: false, shouldSpawn: false };
    } catch (err) {
        if (isConnectMiss(err)) return { handled: false, shouldSpawn: true };
        if (err?.code === 'RPC_TIMEOUT') { writeAll(fallbackOut); return { handled: true, shouldSpawn: false }; }
        runDirectFallback({ event, rawStdin, pkgRoot, fallbackOut, timeoutMs: Math.max(0, totalBudgetMs - (Date.now() - startedAt)) });
        return { handled: true, shouldSpawn: false };
    }
}

async function spawnAndRetryDaemon(ctx) {
    const { pkgRoot, sockPath, req, version, connectTimeoutMs, rpcTimeoutMs, startedAt, totalBudgetMs, fallbackOut } = ctx;
    const { sendRpc } = getIpc();
    spawnDaemonProcess(pkgRoot, sockPath);
    const deadline = Date.now() + 450;
    while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        const rem = Math.max(200, totalBudgetMs - (Date.now() - startedAt));
        try {
            const res = await sendRpc(sockPath, req, { connectTimeoutMs, rpcTimeoutMs: Math.min(rpcTimeoutMs, rem) });
            if (res && !res.restartRequired && (!version || !res.version || res.version === version) && res.ok) {
                writeAll(res.stdout || fallbackOut);
                return true;
            }
            return false;
        } catch (err) {
            if (!isConnectMiss(err)) {
                if (err?.code === 'RPC_TIMEOUT') { writeAll(fallbackOut); return true; }
                return false;
            }
        }
    }
    return false;
}

function normalizeShellCommand(args) {
    const raw = args?.CommandLine ?? args?.command ?? '';
    if (typeof raw === 'string') return raw;
    if (Array.isArray(raw)) {
        if (raw.length === 3 && typeof raw[1] === 'string' && /^-[a-z]*c$/i.test(raw[1])) return String(raw[2] ?? '');
        return raw.map(String).join(' ');
    }
    return '';
}

function canFastBypassTool(event, parsedInput) {
    const isPost = POST_BYPASS_EVENTS.has(event), isPre = PRE_BYPASS_EVENTS.has(event);
    if (!isPost && !isPre) return false;
    const toolName = String(parsedInput?.toolCall?.name ?? parsedInput?.tool_name ?? parsedInput?.toolName ?? '').trim();
    if (isPre && !toolName) return false;
    if (toolName && !(isPost ? POST_WATCH_TOOL_RE : PRE_WATCH_TOOL_RE).test(toolName)) return true;
    if (!SHELL_TOOL_RE.test(toolName)) return false;
    const args = parsedInput?.toolCall?.args ?? parsedInput?.tool_input ?? parsedInput?.args ?? {};
    const cmd = normalizeShellCommand(args);
    if (isPost) return !POST_SHELL_WATCH_RE.test(cmd);
    if (/(?:^|[\s;/\\"'`])plexer\b/.test(cmd)) return false;
    if (args?.IsDaemon) return true;
    return !PRE_SHELL_WATCH_RE.test(cmd);
}

function hasRepoAgentsHooksJson(startDir) {
    if (!startDir) return false;
    const homeResolved = path.resolve(require('node:os').homedir());
    for (let i = 0, cur = path.resolve(startDir); i < 25 && cur && cur !== homeResolved; i++) {
        const cfg = path.join(cur, '.agents', 'hooks.json');
        try { if (fs.existsSync(cfg) && fs.readFileSync(cfg, 'utf8').includes('plexer')) return true; }
        catch (err) { if (!err || typeof err !== 'object' || !('code' in err)) throw err; }
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
    }
    return false;
}

async function main() {
    const startedAt = Date.now();
    const event = process.argv[2] || 'agy-pre-invocation';
    const fallbackOut = defaultFallbackOut(event);
    if (process.env.PLEXER_DISABLE_HOOKS === '1' || process.env.PLEXER_DISABLED === '1') { writeAll(fallbackOut); return; }
    const rawStdin = readRawStdin();
    let parsedInput = {};
    try { if (rawStdin.trim()) parsedInput = JSON.parse(rawStdin); } catch { /* default {} */ }
    const pluginNeedle = `${path.sep}.gemini${path.sep}config${path.sep}plugins${path.sep}`;
    if (event.startsWith('agy-') && process.env.PLEXER_TEST_STDIN === undefined && __dirname.includes(pluginNeedle)) {
        if (hasRepoAgentsHooksJson(process.env.ANTIGRAVITY_PROJECT_DIR || parsedInput?.workspacePaths?.[0] || process.cwd())) {
            writeAll(fallbackOut); return;
        }
    }
    if (canFastBypassTool(event, parsedInput)) { writeAll(fallbackOut); return; }
    const pkgRoot = path.resolve(__dirname, '..');
    const connectTimeoutMs = Math.max(10, Number(process.env.PLEXER_HOOK_CONNECT_TIMEOUT_MS) || 120);
    const rpcTimeoutMs = Math.max(50, Number(process.env.PLEXER_HOOK_RPC_TIMEOUT_MS) || (TURN0_EVENTS.has(event) ? 12000 : 7500));
    const totalBudgetMs = Math.max(rpcTimeoutMs + 500, TURN0_EVENTS.has(event) ? 14000 : 8500);
    if (process.env.PLEXER_NO_DAEMON === '1') {
        runDirectFallback({ event, rawStdin, pkgRoot, fallbackOut, timeoutMs: totalBudgetMs });
        return;
    }
    const version = readPkgVersion(pkgRoot);
    const ctx = {
        startedAt, event, fallbackOut, rawStdin, pkgRoot, version,
        sockPath: resolveSocketPathFast(),
        req: buildHookRequest({ event, parsedInput, version, pkgRoot }),
        connectTimeoutMs, rpcTimeoutMs, totalBudgetMs,
    };
    const probe = await tryExistingDaemon(ctx);
    if (probe.handled) return;
    if (probe.shouldSpawn) {
        try { if (await spawnAndRetryDaemon(ctx)) return; } catch { /* fall through */ }
    }
    runDirectFallback({ event, rawStdin, pkgRoot, fallbackOut, timeoutMs: Math.max(0, totalBudgetMs - (Date.now() - startedAt)) });
}

if (require.main === module) {
    main().then(() => process.exit(0), () => { writeAll(defaultFallbackOut(process.argv[2] || 'agy-pre-invocation')); process.exit(0); });
}

module.exports = {
    TURN0_EVENTS,
    buildHookRequest,
    computeCodeStamp: (...a) => getIpc().computeCodeStamp(...a),
    main,
    resolveSocketPath: (...a) => getIpc().resolveSocketPath(...a),
    sendRpc: (...a) => getIpc().sendRpc(...a),
    waitForSocketTeardown: (...a) => getIpc().waitForSocketTeardown(...a),
};
