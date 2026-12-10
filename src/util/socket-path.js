/**
 * Resolve the user-scoped IPC socket path (Unix domain socket or Windows named pipe)
 * for `plexerd` and expose the shared code-fingerprint & socket helpers.
 */
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';

const require = createRequire(import.meta.url);
const ipc = require('./ipc.cjs');

export const resolveDaemonSocketPath = ipc.resolveSocketPath;

export function ensureSocketParentDir(sockPath) {
    if (process.platform === 'win32' || sockPath.startsWith('\\\\.\\pipe\\'))
        return;
    mkdirSync(dirname(sockPath), { recursive: true });
}

export const buildCleanDaemonEnv = ipc.buildCleanDaemonEnv;
export const stripPoisonedDaemonEnv = ipc.stripPoisonedDaemonEnv;
export const computeCodeStamp = ipc.computeCodeStamp;
export const waitForSocketTeardown = ipc.waitForSocketTeardown;
export const sendDaemonRpc = ipc.sendRpc;

export function createExecDaemonCacheClient(resolveRepoRoot, env = process.env) {
    const sockPath = resolveDaemonSocketPath(env);
    const isPipe = process.platform === 'win32' || sockPath.startsWith('\\\\.\\pipe\\');
    if (!isPipe && !existsSync(sockPath)) return {};
    return {
        cacheGet: async (cwd, cmd, ttlMs) => {
            const root = resolveRepoRoot(cwd);
            if (!root) return null;
            const r = await sendDaemonRpc(sockPath, { id: 1, type: 'exec_cache_get', repoRoot: root, cmd, ttlMs }, { connectTimeoutMs: 60, rpcTimeoutMs: 180 }).catch(() => null);
            return r?.ok ? (r.hit ?? null) : null;
        },
        cacheSet: async (cwd, cmd, value) => {
            const root = resolveRepoRoot(cwd);
            if (!root) return;
            await sendDaemonRpc(sockPath, { id: 2, type: 'exec_cache_set', repoRoot: root, cmd, value }, { connectTimeoutMs: 60, rpcTimeoutMs: 180 }).catch(() => null);
        },
    };
}
