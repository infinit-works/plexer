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
const getIpc = () => (ipcMod ??= require('../src/daemon/ipc.cjs'));

const TURN0_EVENTS = new Set([
    'agy-pre-invocation',
    'user-prompt-submit',
    'gemini-before-agent',
    'cursor-before-submit',
]);

function defaultFallbackOut(event) {
    return event === 'agy-pre-tool' || event === 'agy-stop' || event === 'agy-post-cascade-response'
        ? '{"decision":"allow"}\n'
        : '{}\n';
}

function writeAll(str) {
    const buf = Buffer.from(str, 'utf8');
    let off = 0;
    while (off < buf.length) {
        try {
            off += fs.writeSync(1, buf, off, buf.length - off);
        }
        catch (err) {
            if (err && err.code === 'EAGAIN')
                continue;
            break;
        }
    }
}

function isConnectMiss(err) {
    if (!err)
        return false;
    return (
        err.phase === 'connect' ||
        err.code === 'ENOENT' ||
        err.code === 'ECONNREFUSED' ||
        err.code === 'CONNECT_TIMEOUT'
    );
}

function readRawStdin() {
    if (process.env.PLEXER_TEST_STDIN !== undefined)
        return process.env.PLEXER_TEST_STDIN;
    try {
        return fs.readFileSync(0, 'utf8');
    }
    catch {
        return '';
    }
}

function runDirectFallback({ event, rawStdin, pkgRoot, fallbackOut, timeoutMs }) {
    if (timeoutMs !== undefined && timeoutMs < 200) {
        writeAll(fallbackOut);
        return;
    }
    try {
        const out = getChildProc().execFileSync(process.execPath, [path.join(__dirname, 'plexer.js'), '_hook', event], {
            input: rawStdin,
            encoding: 'utf8',
            timeout: timeoutMs,
            env: {
                ...process.env,
                PLUGIN_ROOT: process.env.PLUGIN_ROOT || pkgRoot,
            },
        });
        writeAll(out || fallbackOut);
    }
    catch {
        writeAll(fallbackOut);
    }
}

function readPkgVersion(pkgRoot) {
    try {
        return JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8')).version || '';
    }
    catch {
        return '';
    }
}

/**
 * Spawn detached `plexerd` with a clean env stripped via `ipc.buildCleanDaemonEnv`
 * (drops `PLEXER_SESSION_ID`, `PLEXER_ENABLE_BENCH_HOOKS`, `ANTIGRAVITY_CONVERSATION_ID`,
 * `ANTIGRAVITY_SIDECAR_WEB_PORT`, `ANTIGRAVITY_AGENT`, and host-prefixed vars).
 */
function spawnDaemonProcess(pkgRoot, sockPath) {
    const child = getChildProc().spawn(process.execPath, [path.join(__dirname, 'plexer.js'), '_daemon'], {
        detached: true,
        stdio: 'ignore',
        env: getIpc().buildCleanDaemonEnv(sockPath, { pkgRoot }),
    });
    child.unref();
}

function parseOptionalIntEnv(raw) {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.floor(n) : undefined;
}

function buildHookRequest({ event, parsedInput, version, pkgRoot }) {
    return {
        id: 1,
        type: 'hook',
        event,
        version,
        input: parsedInput,
        envFlags: {
            disableHooks: (process.env.PLEXER_DISABLE_HOOKS === '1' || process.env.PLEXER_DISABLED === '1') ? true : undefined,
            enableBenchHooks: process.env.PLEXER_ENABLE_BENCH_HOOKS === '1'
                ? true
                : (process.env.PLEXER_ENABLE_BENCH_HOOKS === '0' ? false : undefined),
            antigravityAgent: process.env.ANTIGRAVITY_AGENT === '1'
                ? true
                : (process.env.ANTIGRAVITY_AGENT === '0' ? false : undefined),
            enableUserMarkdown: process.env.PLEXER_AGY_USER_MARKDOWN === '1'
                ? true
                : (process.env.PLEXER_AGY_USER_MARKDOWN === '0' ? false : undefined),
            noExecCompress: process.env.PLEXER_NO_EXEC_COMPRESS === '1' ? true : undefined,
            noSyntaxGuard: process.env.PLEXER_NO_SYNTAX_GUARD === '1' ? true : undefined,
            noCompactGuard: process.env.PLEXER_NO_COMPACT_GUARD === '1' ? true : undefined,
            noDossier: process.env.PLEXER_NO_DOSSIER === '1' ? true : undefined,
            noTurn2Starvation: process.env.PLEXER_NO_TURN2_STARVATION === '1' ? true : undefined,
            noAntiDoublePay: process.env.PLEXER_NO_ANTI_DOUBLE_PAY === '1' ? true : undefined,
            noExecCache: process.env.PLEXER_NO_EXEC_CACHE === '1' ? true : undefined,
            terse: process.env.PLEXER_NO_TERSE === '1'
                ? false
                : (process.env.PLEXER_TERSE === '1' ? true : (process.env.PLEXER_TERSE === '0' ? false : undefined)),
            execMaxBytes: parseOptionalIntEnv(process.env.PLEXER_EXEC_MAX_BYTES),
            compactWarnTokens: parseOptionalIntEnv(process.env.PLEXER_COMPACT_WARN_TOKENS),
            pluginRoot: process.env.PLUGIN_ROOT || pkgRoot,
            callerCwd: process.cwd(),
            claudeProjectDir: process.env.CLAUDE_PROJECT_DIR || undefined,
            codexProjectDir: process.env.CODEX_PROJECT_DIR || undefined,
            geminiProjectDir: process.env.GEMINI_PROJECT_DIR || undefined,
            antigravityProjectDir: process.env.ANTIGRAVITY_PROJECT_DIR || undefined,
            cursorProjectDir: process.env.CURSOR_PROJECT_DIR || undefined,
            plexerSessionId: process.env.PLEXER_SESSION_ID || undefined,
            antigravityConversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || undefined,
            claudeSessionId: process.env.CLAUDE_SESSION_ID || undefined,
            cursorTraceId: process.env.CURSOR_TRACE_ID || undefined,
        },
    };
}

function isSocketGoneOrPipe(sockPath) {
    return process.platform === 'win32' || sockPath.startsWith('\\\\.\\pipe\\') || !fs.existsSync(sockPath);
}

function parseStdinJson(rawStdin) {
    try {
        return rawStdin.trim() ? JSON.parse(rawStdin) : {};
    }
    catch {
        return {};
    }
}

async function tryExistingDaemon(ctx) {
    const { sockPath, req, version, connectTimeoutMs, rpcTimeoutMs, startedAt, totalBudgetMs, fallbackOut, event, rawStdin, pkgRoot } = ctx;
    const { sendRpc, waitForSocketTeardown } = getIpc();
    try {
        const res = await sendRpc(sockPath, req, { connectTimeoutMs, rpcTimeoutMs });
        const versionOk = !version || !res?.version || res.version === version;
        if (res && !res.restartRequired && versionOk && res.ok) {
            writeAll(res.stdout || fallbackOut);
            return { handled: true, shouldSpawn: false };
        }
        if (res && (res.restartRequired || !versionOk)) {
            if (!res.restartRequired) {
                await sendRpc(sockPath, { id: 99, type: 'shutdown' }, { connectTimeoutMs: 60, rpcTimeoutMs: 200 }).catch(() => null);
            }
            await waitForSocketTeardown(sockPath, 500);
            return { handled: false, shouldSpawn: isSocketGoneOrPipe(sockPath) };
        }
        return { handled: false, shouldSpawn: false };
    }
    catch (err) {
        if (isConnectMiss(err))
            return { handled: false, shouldSpawn: true };
        if (err && err.code === 'RPC_TIMEOUT') {
            // Live daemon is busy (e.g. cold build in progress); do not double-build in fallback.
            writeAll(fallbackOut);
            return { handled: true, shouldSpawn: false };
        }
        const remaining = Math.max(0, totalBudgetMs - (Date.now() - startedAt));
        runDirectFallback({ event, rawStdin, pkgRoot, fallbackOut, timeoutMs: remaining });
        return { handled: true, shouldSpawn: false };
    }
}

async function spawnAndRetryDaemon(ctx) {
    const { pkgRoot, sockPath, req, version, connectTimeoutMs, rpcTimeoutMs, startedAt, totalBudgetMs, fallbackOut } = ctx;
    const { sendRpc } = getIpc();
    spawnDaemonProcess(pkgRoot, sockPath);
    const readyDeadline = Date.now() + 450;
    while (Date.now() < readyDeadline) {
        await new Promise((r) => setTimeout(r, 25));
        const remainingRpcMs = Math.max(200, totalBudgetMs - (Date.now() - startedAt));
        try {
            const res = await sendRpc(sockPath, req, {
                connectTimeoutMs,
                rpcTimeoutMs: Math.min(rpcTimeoutMs, remainingRpcMs),
            });
            const versionOk = !version || !res?.version || res.version === version;
            if (res && !res.restartRequired && versionOk && res.ok) {
                writeAll(res.stdout || fallbackOut);
                return true;
            }
            return false;
        }
        catch (err) {
            if (!isConnectMiss(err)) {
                if (err && err.code === 'RPC_TIMEOUT') {
                    writeAll(fallbackOut);
                    return true;
                }
                return false;
            }
        }
    }
    return false;
}

function normalizeShellCommand(args) {
    const raw = args?.CommandLine ?? args?.command ?? '';
    if (typeof raw === 'string')
        return raw;
    if (Array.isArray(raw)) {
        if (raw.length === 3 && typeof raw[1] === 'string' && /^-[a-z]*c$/i.test(raw[1]))
            return String(raw[2] ?? '');
        return raw.map((x) => String(x)).join(' ');
    }
    return '';
}

function canFastBypassPostTool(event, parsedInput) {
    if (
        event !== 'agy-post-tool'
        && event !== 'post-tool-use'
        && event !== 'post-tool'
        && event !== 'codex-post-tool'
        && event !== 'gemini-after-tool'
    ) {
        return false;
    }
    const toolName = String(
        parsedInput?.toolCall?.name
        ?? parsedInput?.tool_name
        ?? parsedInput?.toolName
        ?? '',
    ).trim();
    if (!/^(?:run_command|Bash|run_shell_command|shell)$/i.test(toolName)) return false;
    const args = parsedInput?.toolCall?.args ?? parsedInput?.tool_input ?? parsedInput?.args ?? {};
    const cmd = normalizeShellCommand(args);
    return !/\bgit\s+(?:checkout|switch|pull|restore|reset|apply|am|cherry-pick|revert|merge|rebase|stash\s+(?:pop|apply))\b|(?:^|[\s;/\\"'`])(?:sed|perl)\s+-i|\b(?:python3?|node)\s+-[ce]\b|\b(?:tee|mv|rm|cp)\s+|>{1,2}|\b(?:plexer\s+exec|node\s+--test|npm\s+(?:run\s+)?(?:test|build|lint|typecheck|check|install|ci)|pnpm\s+(?:test|build|lint|install)|yarn\s+(?:test|build|lint)|bun\s+test|pytest|python3?\s+-m\s+(?:pytest|unittest)|vitest|jest|mocha|ava|go\s+(?:test|build|vet)|cargo\s+(?:test|check|clippy|build)|tsc|eslint|biome|ruff|mypy|pyright|flake8|pylint|selene|stylua|luau-lsp|lune|studio\s+run|make|cmake|mvn|gradle|dotnet)\b/i.test(cmd);
}

function canFastBypassPreTool(event, parsedInput) {
    if (
        event !== 'agy-pre-tool'
        && event !== 'pre-tool-use'
        && event !== 'claude-pre-tool'
        && event !== 'codex-pre-tool'
        && event !== 'gemini-before-tool'
    ) {
        return false;
    }
    const toolName = String(
        parsedInput?.toolCall?.name
        ?? parsedInput?.tool_name
        ?? parsedInput?.toolName
        ?? '',
    ).trim();
    if (!toolName)
        return false;
    if (!/^(?:read_file|view_file|Read|read|run_command|Bash|run_shell_command|shell|grep_search|Grep|find_by_name|Glob)$/i.test(toolName))
        return true;
    if (!/^(?:run_command|Bash|run_shell_command|shell)$/i.test(toolName))
        return false;
    const args = parsedInput?.toolCall?.args ?? parsedInput?.tool_input ?? parsedInput?.args ?? {};
    const cmd = normalizeShellCommand(args);
    if (/(?:^|[\s;/\\"'`])plexer\b/.test(cmd))
        return false;
    if (args?.IsDaemon)
        return true;
    if (process.env.PLEXER_NO_EXEC_COMPRESS === '1') {
        return !/(?:^|[\s;/\\"'`])(?:plexer|cat|head|tail|sed|nl|e?grep|fgrep|rg|find|fd|tree|perl|python3?|node|ruby|tee|awk)\b|\bgit\s+(?:-C\s+\S+\s+)?(?:grep|diff|log)\b|>{1,2}/i.test(cmd);
    }
    return !/(?:^|[\s;/\\"'`])(?:plexer|cat|head|tail|sed|nl|e?grep|fgrep|rg|find|fd|tree|node|npm|pnpm|yarn|bun|npx|pytest|python3?|vitest|jest|go|cargo|tsc|eslint|biome|ruff|mypy|pyright|selene|stylua|luau-lsp|luau|lune|flake8|studio|gh|perl|ruby|tee|awk|set|make|cmake|mvn|gradle|dotnet|uv|poetry|docker|kubectl|terraform)\b|\bgit\s+(?:-C\s+\S+\s+)?(?:grep|diff|log|show|blame)\b|>{1,2}|\n/i.test(cmd);
}

function hasRepoAgentsHooksJson(startDir) {
    if (!startDir) return false;
    const homeResolved = path.resolve(require('node:os').homedir());
    let cur = path.resolve(startDir);
    for (let i = 0; i < 25 && cur && cur !== homeResolved; i++) {
        const cfg = path.join(cur, '.agents', 'hooks.json');
        try {
            if (fs.existsSync(cfg) && fs.readFileSync(cfg, 'utf8').includes('plexer')) {
                return true;
            }
        } catch (err) {
            if (!err || typeof err !== 'object' || !('code' in err)) throw err;
        }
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
    if (process.env.PLEXER_DISABLE_HOOKS === '1' || process.env.PLEXER_DISABLED === '1') {
        writeAll(fallbackOut);
        return;
    }

    const rawStdin = readRawStdin();
    const parsedInput = parseStdinJson(rawStdin);
    const pluginNeedle = `${path.sep}.gemini${path.sep}config${path.sep}plugins${path.sep}`;
    if (event.startsWith('agy-') && process.env.PLEXER_TEST_STDIN === undefined && __dirname.includes(pluginNeedle)) {
        const projectHint = process.env.ANTIGRAVITY_PROJECT_DIR || parsedInput?.workspacePaths?.[0] || process.cwd();
        if (hasRepoAgentsHooksJson(projectHint)) {
            writeAll(fallbackOut);
            return;
        }
    }
    if (canFastBypassPreTool(event, parsedInput) || canFastBypassPostTool(event, parsedInput)) {
        writeAll(fallbackOut);
        return;
    }
    const pkgRoot = path.resolve(__dirname, '..');
    const connectTimeoutMs = Math.max(10, Number(process.env.PLEXER_HOOK_CONNECT_TIMEOUT_MS) || 120);
    const defaultRpcMs = TURN0_EVENTS.has(event) ? 12000 : 7500;
    const rpcTimeoutMs = Math.max(50, Number(process.env.PLEXER_HOOK_RPC_TIMEOUT_MS) || defaultRpcMs);
    const totalBudgetMs = Math.max(rpcTimeoutMs + 500, TURN0_EVENTS.has(event) ? 14000 : 8500);
    if (process.env.PLEXER_NO_DAEMON === '1') {
        runDirectFallback({ event, rawStdin, pkgRoot, fallbackOut, timeoutMs: totalBudgetMs });
        return;
    }

    const { resolveSocketPath } = getIpc();
    const version = readPkgVersion(pkgRoot);
    const ctx = {
        startedAt, event, fallbackOut, rawStdin, pkgRoot, version,
        sockPath: resolveSocketPath(),
        req: buildHookRequest({ event, parsedInput, version, pkgRoot }),
        connectTimeoutMs, rpcTimeoutMs, totalBudgetMs,
    };

    const probe = await tryExistingDaemon(ctx);
    if (probe.handled)
        return;
    if (probe.shouldSpawn) {
        try {
            if (await spawnAndRetryDaemon(ctx))
                return;
        }
        catch { /* fall through to bounded direct execution */ }
    }
    const remaining = Math.max(0, totalBudgetMs - (Date.now() - startedAt));
    runDirectFallback({ event, rawStdin, pkgRoot, fallbackOut, timeoutMs: remaining });
}

if (require.main === module) {
    main().then(
        () => process.exit(0),
        () => {
            const event = process.argv[2] || 'agy-pre-invocation';
            writeAll(defaultFallbackOut(event));
            process.exit(0);
        },
    );
}

module.exports = {
    TURN0_EVENTS,
    computeCodeStamp: (...a) => getIpc().computeCodeStamp(...a),
    main,
    resolveSocketPath: (...a) => getIpc().resolveSocketPath(...a),
    sendRpc: (...a) => getIpc().sendRpc(...a),
    waitForSocketTeardown: (...a) => getIpc().waitForSocketTeardown(...a),
};
