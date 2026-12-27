"use strict";
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { StringDecoder } = require("node:string_decoder");

const MAX_UNIX_SOCK_BYTES = 103;
const RPC_RESP_MAX_BYTES = 32 * 1024 * 1024;
const TOKEN_MAX_BYTES = 256;

const isFsError = (err) => Boolean(err && typeof err === "object" && "code" in err);
const tryFs = (fn, fb = null) => {
    try {
        return fn();
    } catch (err) {
        if (isFsError(err)) return fb;
        throw err;
    }
};

function fnv1a64Hex(str) {
    let h = 0xcbf29ce484222325n;
    const buf = Buffer.from(str, "utf8");
    for (let i = 0; i < buf.length; i++) {
        h ^= BigInt(buf[i]);
        h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
    }
    return h.toString(16).padStart(16, "0");
}

function isNamedPipePath(sockPath) {
    return process.platform === "win32" || (typeof sockPath === "string" && sockPath.startsWith("\\\\.\\pipe\\"));
}

function walkStampTree(dir, acc, visitedDirs = new Set()) {
    const dirSt = tryFs(() => fs.statSync(dir));
    if (!dirSt || !dirSt.isDirectory()) return;
    const dirKey = `${dirSt.dev}:${dirSt.ino}`;
    if (visitedDirs.has(dirKey)) return;
    visitedDirs.add(dirKey);
    const entries = tryFs(() => fs.readdirSync(dir, { withFileTypes: true }));
    if (!entries) return;
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkStampTree(full, acc, visitedDirs);
        else if (entry.isFile() || entry.isSymbolicLink()) {
            const st = tryFs(() => fs.statSync(full));
            if (!st || !st.isFile()) continue;
            acc.count += 1;
            acc.size += st.size;
            const m = Math.round(st.mtimeMs * 1000);
            if (m > acc.maxMtime) acc.maxMtime = m;
        }
    }
}

function addStampFile(filePath, acc) {
    const st = tryFs(() => fs.statSync(filePath));
    if (!st || !st.isFile()) return false;
    acc.count += 1;
    acc.size += st.size;
    const m = Math.round(st.mtimeMs * 1000);
    if (m > acc.maxMtime) acc.maxMtime = m;
    return true;
}

function computeCodeStamp(pkgRoot = path.resolve(__dirname, "../..")) {
    let version = "";
    const acc = { count: 0, size: 0, maxMtime: 0 };
    const pkgFile = path.join(pkgRoot, "package.json");
    const rawPkg = tryFs(() => fs.readFileSync(pkgFile, "utf8"));
    if (rawPkg !== null && addStampFile(pkgFile, acc)) {
        try {
            version = JSON.parse(rawPkg).version || "";
        } catch (err) {
            if (!(err instanceof SyntaxError)) throw err;
        }
    }
    const visitedDirs = new Set();
    walkStampTree(path.join(pkgRoot, "bin"), acc, visitedDirs);
    walkStampTree(path.join(pkgRoot, "src"), acc, visitedDirs);
    walkStampTree(path.join(pkgRoot, "grammars"), acc, visitedDirs);
    addStampFile(path.join(pkgRoot, "hooks.json"), acc);
    return `${version}:${acc.count}:${acc.size}:${acc.maxMtime}`;
}

function resolveCacheDir(env = process.env, homeOverride = null) {
    const xdgCache = env?.XDG_CACHE_HOME?.trim();
    if (xdgCache) return path.join(xdgCache, "plexer");
    return path.join(homeOverride || env?.HOME?.trim() || os.homedir(), ".cache", "plexer");
}

function shortenLongUnixSocketPath(cand) {
    if (Buffer.byteLength(cand, "utf8") <= MAX_UNIX_SOCK_BYTES) return cand;
    const uid = typeof process.getuid === "function" ? process.getuid() : "default";
    return path.join("/tmp", `plexer-${uid}`, `${fnv1a64Hex(cand)}.sock`);
}

function resolveSocketPath(env = process.env, homeOverride = null) {
    const rawEnv = env?.PLEXER_DAEMON_SOCK?.trim();
    if (rawEnv) {
        if (rawEnv.includes("\0")) throw new Error("invalid PLEXER_DAEMON_SOCK: contains NUL byte");
        return rawEnv;
    }
    if (process.platform === "win32") {
        const user = tryFs(() => os.userInfo().username.replace(/[^a-zA-Z0-9._-]/g, "_"), "default");
        return `\\\\.\\pipe\\plexer-daemon-${user}`;
    }
    const xdg = env?.XDG_RUNTIME_DIR;
    if (
        xdg &&
        fs.existsSync(xdg) &&
        tryFs(() => {
            fs.accessSync(xdg, fs.constants.W_OK);
            return true;
        }, false)
    ) {
        return shortenLongUnixSocketPath(path.join(xdg, "plexer-daemon.sock"));
    }
    return shortenLongUnixSocketPath(
        path.join(homeOverride || env?.HOME?.trim() || os.homedir(), ".cache", "plexer", "daemon.sock"),
    );
}

function daemonTokenPath(sockPathOrDir, env = process.env, homeOverride = null) {
    if (!sockPathOrDir || isNamedPipePath(sockPathOrDir)) {
        return path.join(resolveCacheDir(env, homeOverride), "daemon.token");
    }
    const isDir = tryFs(() => fs.statSync(sockPathOrDir).isDirectory(), false);
    const dir = isDir || !sockPathOrDir.endsWith(".sock") ? sockPathOrDir : path.dirname(sockPathOrDir);
    return path.join(dir, "daemon.token");
}

function readDaemonToken(sockPath, env = process.env, homeOverride = null) {
    const tokenFile = daemonTokenPath(sockPath, env, homeOverride);
    const st = tryFs(() => fs.lstatSync(tokenFile));
    if (!st || !st.isFile() || st.size <= 0 || st.size > TOKEN_MAX_BYTES) return null;
    if (process.platform !== "win32" && typeof process.getuid === "function" && st.uid !== process.getuid())
        return null;
    const raw = tryFs(() => fs.readFileSync(tokenFile, "utf8"));
    const tok = raw ? raw.trim() : "";
    return tok || null;
}

function sendRpc(sockPath, reqObj, opts = {}) {
    const connectTimeoutMs = Math.max(10, Number(opts.connectTimeoutMs) || 120);
    const rpcTimeoutMs = Math.max(50, Number(opts.rpcTimeoutMs) || 7500);
    const payload =
        reqObj &&
        typeof reqObj === "object" &&
        !Array.isArray(reqObj) &&
        !Object.hasOwn(reqObj, "token") &&
        !opts.omitToken
            ? (() => {
                  const token = readDaemonToken(sockPath, opts.env);
                  return token ? { ...reqObj, token } : reqObj;
              })()
            : reqObj;
    return new Promise((resolve, reject) => {
        const sock = net.createConnection(sockPath);
        const decoder = new StringDecoder("utf8");
        let settled = false,
            connected = false,
            buf = "",
            bufBytes = 0,
            rpcTimer = null;
        const finishErr = (err, phase) => {
            if (settled) return;
            settled = true;
            clearTimeout(connectTimer);
            if (rpcTimer) clearTimeout(rpcTimer);
            if (!sock.destroyed) sock.destroy();
            if (err && typeof err === "object" && !err.phase) err.phase = phase;
            reject(err);
        };
        const mkErr = (msg, code) => Object.assign(new Error(msg), { code });
        const connectTimer = setTimeout(() => {
            if (!settled && !connected) finishErr(mkErr("connect timeout", "CONNECT_TIMEOUT"), "connect");
        }, connectTimeoutMs);
        sock.on("connect", () => {
            connected = true;
            clearTimeout(connectTimer);
            rpcTimer = setTimeout(() => {
                if (!settled) finishErr(mkErr("rpc timeout", "RPC_TIMEOUT"), "rpc");
            }, rpcTimeoutMs);
            sock.write(`${JSON.stringify(payload)}\n`);
        });
        sock.on("data", (chunk) => {
            if (settled) return;
            const rawChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
            const nlByte = rawChunk.indexOf(0x0a);
            if (nlByte !== -1) {
                if (bufBytes + nlByte > RPC_RESP_MAX_BYTES) {
                    finishErr(mkErr("daemon response exceeds 32MB limit", "ERR_RESP_TOO_LARGE"), "rpc");
                    return;
                }
                buf += decoder.write(rawChunk.subarray(0, nlByte));
                let parsed;
                try {
                    parsed = JSON.parse(buf);
                } catch (err) {
                    finishErr(err, "rpc");
                    return;
                }
                settled = true;
                clearTimeout(connectTimer);
                if (rpcTimer) clearTimeout(rpcTimer);
                sock.end();
                resolve(parsed);
                return;
            }
            bufBytes += rawChunk.length;
            if (bufBytes > RPC_RESP_MAX_BYTES) {
                finishErr(mkErr("daemon response exceeds 32MB limit", "ERR_RESP_TOO_LARGE"), "rpc");
                return;
            }
            buf += decoder.write(rawChunk);
        });
        sock.on("error", (err) => finishErr(err, connected ? "rpc" : "connect"));
        sock.on("close", () => {
            if (!settled)
                finishErr(mkErr("socket closed before response", "ECONNRESET"), connected ? "rpc" : "connect");
        });
    });
}

function isSocketReachable(sockPath, timeoutMs = 40) {
    return new Promise((done) => {
        const sock = net.createConnection(sockPath);
        const timer = setTimeout(() => {
            if (!sock.destroyed) sock.destroy();
            done(false);
        }, timeoutMs);
        sock.on("connect", () => {
            clearTimeout(timer);
            sock.end();
            done(true);
        });
        sock.on("error", () => {
            clearTimeout(timer);
            done(false);
        });
    });
}

async function waitForSocketTeardown(sockPath, maxWaitMs = 500) {
    const isPipe = process.platform === "win32" || sockPath.startsWith("\\\\.\\pipe\\");
    const isGone = () =>
        isPipe ? isSocketReachable(sockPath, 30).then((ok) => !ok) : Promise.resolve(!fs.existsSync(sockPath));
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
        if (await isGone()) return true;
        await new Promise((r) => setTimeout(r, 20));
    }
    return isGone();
}

const DAEMON_KEEP_PLEXER_VARS = new Set(["PLEXER_DAEMON_SOCK", "PLEXER_DEBUG"]);
const DAEMON_STRIP_EXACT = new Set([
    "ANTIGRAVITY_CONVERSATION_ID",
    "ANTIGRAVITY_SIDECAR_WEB_PORT",
    "ANTIGRAVITY_AGENT",
    "ANTIGRAVITY_PROJECT_DIR",
]);
const DAEMON_STRIP_PREFIXES = ["CLAUDE_", "CODEX_", "GEMINI_", "CURSOR_"];

function isStrippedDaemonEnvKey(k, { keepSidecarEnv = false } = {}) {
    if (k.startsWith("PLEXER_") && !DAEMON_KEEP_PLEXER_VARS.has(k)) return true;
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
    if (!targetEnv || typeof targetEnv !== "object") return targetEnv;
    for (const k of Object.keys(targetEnv)) if (isStrippedDaemonEnvKey(k, opts)) delete targetEnv[k];
    return targetEnv;
}

module.exports = {
    DAEMON_KEEP_PLEXER_VARS,
    buildCleanDaemonEnv,
    computeCodeStamp,
    daemonTokenPath,
    readDaemonToken,
    resolveSocketPath,
    sendRpc,
    stripPoisonedDaemonEnv,
    waitForSocketTeardown,
};
