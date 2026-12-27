/**
 * Resolve the user-scoped IPC socket path (Unix domain socket or Windows named pipe)
 * for `plexerd` and expose the shared code-fingerprint & socket helpers.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";

const require = createRequire(import.meta.url);
const ipc = require("./ipc.cjs");

export const resolveDaemonSocketPath = ipc.resolveSocketPath;
export const daemonTokenPath = ipc.daemonTokenPath;
export const readDaemonToken = ipc.readDaemonToken;

function isSharedSystemDir(dir) {
    const abs = resolve(dir);
    if (abs === "/tmp" || abs === "/var/tmp" || abs === "/private/tmp") return true;
    if (abs === resolve(tmpdir())) return true;
    if (process.env.XDG_RUNTIME_DIR && abs === resolve(process.env.XDG_RUNTIME_DIR)) return true;
    return false;
}

export function ensureSocketParentDir(sockPath) {
    if (process.platform === "win32" || sockPath.startsWith("\\\\.\\pipe\\")) return;
    const dir = resolve(dirname(sockPath));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (isSharedSystemDir(dir)) return;
    const st = lstatSync(dir);
    if (st.isSymbolicLink()) throw new Error(`refusing symlinked socket directory: ${dir}`);
    if (!st.isDirectory()) throw new Error(`socket parent is not a directory: ${dir}`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
        throw new Error(`socket directory owned by unexpected uid (${st.uid}): ${dir}`);
    }
    if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

export const buildCleanDaemonEnv = ipc.buildCleanDaemonEnv;
export const stripPoisonedDaemonEnv = ipc.stripPoisonedDaemonEnv;
export const computeCodeStamp = ipc.computeCodeStamp;
export const waitForSocketTeardown = ipc.waitForSocketTeardown;
export const sendDaemonRpc = ipc.sendRpc;

export function createExecDaemonCacheClient(resolveRepoRoot, env = process.env) {
    const sockPath = resolveDaemonSocketPath(env);
    const isPipe = process.platform === "win32" || sockPath.startsWith("\\\\.\\pipe\\");
    if (!isPipe && !existsSync(sockPath)) return {};
    return {
        cacheGet: async (cwd, cmd, ttlMs) => {
            const root = resolveRepoRoot(cwd);
            if (!root) return null;
            const r = await sendDaemonRpc(
                sockPath,
                { id: 1, type: "exec_cache_get", repoRoot: root, cmd, ttlMs },
                { connectTimeoutMs: 60, rpcTimeoutMs: 180 },
            ).catch(() => null);
            return r?.ok ? (r.hit ?? { stamp: r.stamp }) : null;
        },
        cacheSet: async (cwd, cmd, value, _ttlMs, expectedStamp) => {
            if (!expectedStamp) return;
            const root = resolveRepoRoot(cwd);
            if (!root) return;
            await sendDaemonRpc(
                sockPath,
                { id: 2, type: "exec_cache_set", repoRoot: root, cmd, value, expectedStamp },
                { connectTimeoutMs: 60, rpcTimeoutMs: 180 },
            ).catch(() => null);
        },
    };
}
