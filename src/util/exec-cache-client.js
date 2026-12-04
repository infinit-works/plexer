/**
 * Pure leaf Unix-socket / Windows named-pipe NDJSON client for `plexer exec`
 * daemon cache lookups, keeping `src/cli` decoupled from `src/daemon`.
 */
import { accessSync, constants as fsConstants, existsSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

function resolveWin32PipePath() {
    let user = "default";
    try {
        user = userInfo().username.replace(/[^a-zA-Z0-9._-]/g, "_");
    } catch {
        user = "default";
    }
    return `\\\\.\\pipe\\plexer-daemon-${user}`;
}

function resolveWritableXdgSocket(xdgDir) {
    if (!xdgDir || !existsSync(xdgDir)) return null;
    try {
        accessSync(xdgDir, fsConstants.W_OK);
        return join(xdgDir, "plexer-daemon.sock");
    } catch {
        return null;
    }
}

export function locateExecDaemonSocket(env = process.env) {
    const explicit = env.PLEXER_DAEMON_SOCK?.trim();
    if (explicit) return explicit;
    if (process.platform === "win32") return resolveWin32PipePath();
    return resolveWritableXdgSocket(env.XDG_RUNTIME_DIR)
        ?? join(homedir(), ".cache", "plexer", "daemon.sock");
}

function sendOneShotDaemonJson(sockPath, payload, timeoutMs = 180) {
    return new Promise((resolve) => {
        let done = false;
        let buffer = "";
        const finish = (value) => {
            if (done) return;
            done = true;
            if (!sock.destroyed) sock.destroy();
            resolve(value);
        };
        const sock = createConnection(sockPath);
        sock.setEncoding("utf8");
        sock.setTimeout(timeoutMs, () => finish(null));
        sock.once("error", () => finish(null));
        sock.once("close", () => finish(null));
        sock.once("connect", () => sock.write(`${JSON.stringify(payload)}\n`));
        sock.on("data", (chunk) => {
            buffer += chunk;
            const nl = buffer.indexOf("\n");
            if (nl === -1) return;
            try {
                finish(JSON.parse(buffer.slice(0, nl)));
            } catch {
                finish(null);
            }
        });
    });
}

export function createExecDaemonCacheClient(resolveRepoRoot, env = process.env) {
    const sockPath = locateExecDaemonSocket(env);
    const isPipe = process.platform === "win32" || sockPath.startsWith("\\\\.\\pipe\\");
    if (!isPipe && !existsSync(sockPath)) return {};
    return {
        cacheGet: async (cwd, cmd, ttlMs) => {
            const root = resolveRepoRoot(cwd);
            if (!root) return null;
            const r = await sendOneShotDaemonJson(sockPath, { id: 1, type: "exec_cache_get", repoRoot: root, cmd, ttlMs });
            return r?.ok ? (r.hit ?? null) : null;
        },
        cacheSet: async (cwd, cmd, value) => {
            const root = resolveRepoRoot(cwd);
            if (!root) return;
            await sendOneShotDaemonJson(sockPath, { id: 2, type: "exec_cache_set", repoRoot: root, cmd, value });
        },
    };
}
