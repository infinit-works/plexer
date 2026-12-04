'use strict';
/**
 * Shared zero-dependency CJS IPC & code-fingerprint helpers for `plexerd`,
 * `socket-path.js`, and `bin/plexer-hook-client.cjs`.
 */
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');

function isFsError(err) {
    return Boolean(err && typeof err === 'object' && 'code' in err);
}

function tryStat(filePath) {
    try {
        return fs.statSync(filePath);
    }
    catch (err) {
        if (isFsError(err))
            return null;
        throw err;
    }
}

function tryReadUtf8(filePath) {
    try {
        return fs.readFileSync(filePath, 'utf8');
    }
    catch (err) {
        if (isFsError(err))
            return null;
        throw err;
    }
}

function walkStampTree(dir, acc) {
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    }
    catch (err) {
        if (isFsError(err))
            return;
        throw err;
    }
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            walkStampTree(full, acc);
        }
        else if (entry.isFile()) {
            const st = tryStat(full);
            if (!st)
                continue;
            acc.count += 1;
            acc.size += st.size;
            const mtimeMicros = Math.round(st.mtimeMs * 1000);
            if (mtimeMicros > acc.maxMtime)
                acc.maxMtime = mtimeMicros;
        }
    }
}

function computeCodeStamp(pkgRoot = path.resolve(__dirname, '../..')) {
    let version = '';
    const acc = { count: 0, size: 0, maxMtime: 0 };
    const pkgFile = path.join(pkgRoot, 'package.json');
    const rawPkg = tryReadUtf8(pkgFile);
    const pkgSt = rawPkg !== null ? tryStat(pkgFile) : null;
    if (rawPkg !== null && pkgSt) {
        try {
            version = JSON.parse(rawPkg).version || '';
        }
        catch (err) {
            if (!(err instanceof SyntaxError))
                throw err;
        }
        acc.count += 1;
        acc.size += pkgSt.size;
        acc.maxMtime = Math.round(pkgSt.mtimeMs * 1000);
    }
    walkStampTree(path.join(pkgRoot, 'bin'), acc);
    walkStampTree(path.join(pkgRoot, 'src'), acc);
    return `${version}:${acc.count}:${acc.size}:${acc.maxMtime}`;
}

function resolveSocketPath(env = process.env, homeOverride = null) {
    if (env.PLEXER_DAEMON_SOCK && env.PLEXER_DAEMON_SOCK.trim()) {
        return env.PLEXER_DAEMON_SOCK.trim();
    }
    if (process.platform === 'win32') {
        let user = 'default';
        try {
            user = os.userInfo().username.replace(/[^a-zA-Z0-9._-]/g, '_');
        }
        catch (err) {
            if (!isFsError(err))
                throw err;
        }
        return `\\\\.\\pipe\\plexer-daemon-${user}`;
    }
    const xdg = env.XDG_RUNTIME_DIR;
    if (xdg && fs.existsSync(xdg)) {
        try {
            fs.accessSync(xdg, fs.constants.W_OK);
            return path.join(xdg, 'plexer-daemon.sock');
        }
        catch (err) {
            if (!isFsError(err))
                throw err;
        }
    }
    return path.join(homeOverride || os.homedir(), '.cache', 'plexer', 'daemon.sock');
}

function sendRpc(sockPath, reqObj, opts = {}) {
    const connectTimeoutMs = Math.max(10, Number(opts.connectTimeoutMs) || 120);
    const rpcTimeoutMs = Math.max(50, Number(opts.rpcTimeoutMs) || 7500);
    return new Promise((resolve, reject) => {
        const sock = net.createConnection(sockPath);
        const decoder = new StringDecoder('utf8');
        let settled = false;
        let connected = false;
        let buf = '';
        let rpcTimer = null;

        const finishErr = (err, phase) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(connectTimer);
            if (rpcTimer)
                clearTimeout(rpcTimer);
            if (!sock.destroyed)
                sock.destroy();
            if (err && typeof err === 'object' && !err.phase)
                err.phase = phase;
            reject(err);
        };

        const connectTimer = setTimeout(() => {
            if (!settled && !connected) {
                const err = new Error('connect timeout');
                err.code = 'CONNECT_TIMEOUT';
                finishErr(err, 'connect');
            }
        }, connectTimeoutMs);

        sock.on('connect', () => {
            connected = true;
            clearTimeout(connectTimer);
            rpcTimer = setTimeout(() => {
                if (!settled) {
                    const err = new Error('rpc timeout');
                    err.code = 'RPC_TIMEOUT';
                    finishErr(err, 'rpc');
                }
            }, rpcTimeoutMs);
            sock.write(`${JSON.stringify(reqObj)}\n`);
        });

        sock.on('data', (chunk) => {
            buf += Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
            const nl = buf.indexOf('\n');
            if (nl !== -1 && !settled) {
                let parsed;
                try {
                    parsed = JSON.parse(buf.slice(0, nl));
                }
                catch (err) {
                    finishErr(err, 'rpc');
                    return;
                }
                settled = true;
                clearTimeout(connectTimer);
                if (rpcTimer)
                    clearTimeout(rpcTimer);
                sock.end();
                resolve(parsed);
            }
        });

        sock.on('error', (err) => {
            finishErr(err, connected ? 'rpc' : 'connect');
        });

        sock.on('close', () => {
            if (!settled) {
                const err = new Error('socket closed before response');
                err.code = 'ECONNRESET';
                finishErr(err, connected ? 'rpc' : 'connect');
            }
        });
    });
}

function isSocketReachable(sockPath, timeoutMs = 40) {
    return new Promise((resolveDone) => {
        const sock = net.createConnection(sockPath);
        const timer = setTimeout(() => {
            if (!sock.destroyed)
                sock.destroy();
            resolveDone(false);
        }, timeoutMs);
        sock.on('connect', () => {
            clearTimeout(timer);
            sock.end();
            resolveDone(true);
        });
        sock.on('error', () => {
            clearTimeout(timer);
            resolveDone(false);
        });
    });
}

async function waitForSocketTeardown(sockPath, maxWaitMs = 500) {
    const isPipe = process.platform === 'win32' || sockPath.startsWith('\\\\.\\pipe\\');
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
        if (isPipe) {
            if (!(await isSocketReachable(sockPath, 30)))
                return true;
        }
        else if (!fs.existsSync(sockPath)) {
            return true;
        }
        await new Promise((r) => setTimeout(r, 20));
    }
    return isPipe ? !(await isSocketReachable(sockPath, 30)) : !fs.existsSync(sockPath);
}

const DAEMON_KEEP_PLEXER_VARS = new Set([
    'PLEXER_DAEMON_SOCK',
    'PLEXER_DEBUG',
]);

const DAEMON_STRIP_EXACT = new Set([
    'ANTIGRAVITY_CONVERSATION_ID',
    'ANTIGRAVITY_SIDECAR_WEB_PORT',
    'ANTIGRAVITY_AGENT',
    'ANTIGRAVITY_PROJECT_DIR',
]);

const DAEMON_STRIP_PREFIXES = ['CLAUDE_', 'CODEX_', 'GEMINI_', 'CURSOR_'];

function isStrippedDaemonEnvKey(k, { keepSidecarEnv = false } = {}) {
    if (k.startsWith('PLEXER_') && !DAEMON_KEEP_PLEXER_VARS.has(k))
        return true;
    if (keepSidecarEnv)
        return false;
    if (DAEMON_STRIP_EXACT.has(k))
        return true;
    return DAEMON_STRIP_PREFIXES.some((p) => k.startsWith(p));
}

function buildCleanDaemonEnv(sockPath, opts = {}) {
    const sourceEnv = opts.env || process.env;
    const env = {};
    for (const [k, v] of Object.entries(sourceEnv)) {
        if (isStrippedDaemonEnvKey(k))
            continue;
        env[k] = v;
    }
    if (opts.pkgRoot)
        env.PLUGIN_ROOT = sourceEnv.PLUGIN_ROOT || opts.pkgRoot;
    if (sockPath)
        env.PLEXER_DAEMON_SOCK = sockPath;
    return env;
}

function stripPoisonedDaemonEnv(targetEnv = process.env, opts = {}) {
    if (!targetEnv || typeof targetEnv !== 'object')
        return targetEnv;
    for (const k of Object.keys(targetEnv)) {
        if (isStrippedDaemonEnvKey(k, opts))
            delete targetEnv[k];
    }
    return targetEnv;
}

module.exports = {
    DAEMON_KEEP_PLEXER_VARS,
    buildCleanDaemonEnv,
    computeCodeStamp,
    resolveSocketPath,
    sendRpc,
    stripPoisonedDaemonEnv,
    waitForSocketTeardown,
};
