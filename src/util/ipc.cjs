'use strict';
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');

const isFsError = (err) => Boolean(err && typeof err === 'object' && 'code' in err);
const tryFs = (fn, fb = null) => { try { return fn(); } catch (err) { if (isFsError(err)) return fb; throw err; } };

function walkStampTree(dir, acc) {
    const entries = tryFs(() => fs.readdirSync(dir, { withFileTypes: true }));
    if (!entries) return;
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkStampTree(full, acc);
        else if (entry.isFile()) {
            const st = tryFs(() => fs.statSync(full));
            if (!st) continue;
            acc.count += 1;
            acc.size += st.size;
            const m = Math.round(st.mtimeMs * 1000);
            if (m > acc.maxMtime) acc.maxMtime = m;
        }
    }
}

function computeCodeStamp(pkgRoot = path.resolve(__dirname, '../..')) {
    let version = '';
    const acc = { count: 0, size: 0, maxMtime: 0 };
    const pkgFile = path.join(pkgRoot, 'package.json');
    const rawPkg = tryFs(() => fs.readFileSync(pkgFile, 'utf8'));
    const pkgSt = rawPkg !== null ? tryFs(() => fs.statSync(pkgFile)) : null;
    if (rawPkg !== null && pkgSt) {
        try { version = JSON.parse(rawPkg).version || ''; } catch (err) { if (!(err instanceof SyntaxError)) throw err; }
        acc.count += 1;
        acc.size += pkgSt.size;
        acc.maxMtime = Math.round(pkgSt.mtimeMs * 1000);
    }
    walkStampTree(path.join(pkgRoot, 'bin'), acc);
    walkStampTree(path.join(pkgRoot, 'src'), acc);
    return `${version}:${acc.count}:${acc.size}:${acc.maxMtime}`;
}

function resolveSocketPath(env = process.env, homeOverride = null) {
    if (env.PLEXER_DAEMON_SOCK?.trim()) return env.PLEXER_DAEMON_SOCK.trim();
    if (process.platform === 'win32') {
        const user = tryFs(() => os.userInfo().username.replace(/[^a-zA-Z0-9._-]/g, '_'), 'default');
        return `\\\\.\\pipe\\plexer-daemon-${user}`;
    }
    const xdg = env.XDG_RUNTIME_DIR;
    if (xdg && fs.existsSync(xdg) && tryFs(() => { fs.accessSync(xdg, fs.constants.W_OK); return true; }, false)) {
        return path.join(xdg, 'plexer-daemon.sock');
    }
    return path.join(homeOverride || os.homedir(), '.cache', 'plexer', 'daemon.sock');
}

function sendRpc(sockPath, reqObj, opts = {}) {
    const connectTimeoutMs = Math.max(10, Number(opts.connectTimeoutMs) || 120);
    const rpcTimeoutMs = Math.max(50, Number(opts.rpcTimeoutMs) || 7500);
    return new Promise((resolve, reject) => {
        const sock = net.createConnection(sockPath);
        const decoder = new StringDecoder('utf8');
        let settled = false, connected = false, buf = '', rpcTimer = null;
        const finishErr = (err, phase) => {
            if (settled) return;
            settled = true;
            clearTimeout(connectTimer);
            if (rpcTimer) clearTimeout(rpcTimer);
            if (!sock.destroyed) sock.destroy();
            if (err && typeof err === 'object' && !err.phase) err.phase = phase;
            reject(err);
        };
        const mkErr = (msg, code) => Object.assign(new Error(msg), { code });
        const connectTimer = setTimeout(() => { if (!settled && !connected) finishErr(mkErr('connect timeout', 'CONNECT_TIMEOUT'), 'connect'); }, connectTimeoutMs);
        sock.on('connect', () => {
            connected = true;
            clearTimeout(connectTimer);
            rpcTimer = setTimeout(() => { if (!settled) finishErr(mkErr('rpc timeout', 'RPC_TIMEOUT'), 'rpc'); }, rpcTimeoutMs);
            sock.write(`${JSON.stringify(reqObj)}\n`);
        });
        sock.on('data', (chunk) => {
            buf += Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
            const nl = buf.indexOf('\n');
            if (nl === -1 || settled) return;
            let parsed;
            try { parsed = JSON.parse(buf.slice(0, nl)); } catch (err) { finishErr(err, 'rpc'); return; }
            settled = true;
            clearTimeout(connectTimer);
            if (rpcTimer) clearTimeout(rpcTimer);
            sock.end();
            resolve(parsed);
        });
        sock.on('error', (err) => finishErr(err, connected ? 'rpc' : 'connect'));
        sock.on('close', () => { if (!settled) finishErr(mkErr('socket closed before response', 'ECONNRESET'), connected ? 'rpc' : 'connect'); });
    });
}

function isSocketReachable(sockPath, timeoutMs = 40) {
    return new Promise((done) => {
        const sock = net.createConnection(sockPath);
        const timer = setTimeout(() => { if (!sock.destroyed) sock.destroy(); done(false); }, timeoutMs);
        sock.on('connect', () => { clearTimeout(timer); sock.end(); done(true); });
        sock.on('error', () => { clearTimeout(timer); done(false); });
    });
}

async function waitForSocketTeardown(sockPath, maxWaitMs = 500) {
    const isPipe = process.platform === 'win32' || sockPath.startsWith('\\\\.\\pipe\\');
    const isGone = () => (isPipe ? isSocketReachable(sockPath, 30).then((ok) => !ok) : Promise.resolve(!fs.existsSync(sockPath)));
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
        if (await isGone()) return true;
        await new Promise((r) => setTimeout(r, 20));
    }
    return isGone();
}

const DAEMON_KEEP_PLEXER_VARS = new Set(['PLEXER_DAEMON_SOCK', 'PLEXER_DEBUG']);
const DAEMON_STRIP_EXACT = new Set(['ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_SIDECAR_WEB_PORT', 'ANTIGRAVITY_AGENT', 'ANTIGRAVITY_PROJECT_DIR']);
const DAEMON_STRIP_PREFIXES = ['CLAUDE_', 'CODEX_', 'GEMINI_', 'CURSOR_'];

function isStrippedDaemonEnvKey(k, { keepSidecarEnv = false } = {}) {
    if (k.startsWith('PLEXER_') && !DAEMON_KEEP_PLEXER_VARS.has(k)) return true;
    return !keepSidecarEnv && (DAEMON_STRIP_EXACT.has(k) || DAEMON_STRIP_PREFIXES.some((p) => k.startsWith(p)));
}

function buildCleanDaemonEnv(sockPath, opts = {}) {
    const src = opts.env || process.env;
    const env = {};
    for (const [k, v] of Object.entries(src)) if (!isStrippedDaemonEnvKey(k)) env[k] = v;
    if (opts.pkgRoot) env.PLUGIN_ROOT = src.PLUGIN_ROOT || opts.pkgRoot;
    if (sockPath) env.PLEXER_DAEMON_SOCK = sockPath;
    return env;
}

function stripPoisonedDaemonEnv(targetEnv = process.env, opts = {}) {
    if (!targetEnv || typeof targetEnv !== 'object') return targetEnv;
    for (const k of Object.keys(targetEnv)) if (isStrippedDaemonEnvKey(k, opts)) delete targetEnv[k];
    return targetEnv;
}

module.exports = { DAEMON_KEEP_PLEXER_VARS, buildCleanDaemonEnv, computeCodeStamp, resolveSocketPath, sendRpc, stripPoisonedDaemonEnv, waitForSocketTeardown };
