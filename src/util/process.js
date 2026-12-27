/**
 * Signal a spawned child and, on POSIX when spawned with `detached: true`,
 * its entire process group (`-child.pid`) so wrapper/shim subtrees cannot
 * be orphaned on timeout or shutdown.
 */
export function killChildProcessTree(child, signal = "SIGTERM", { detached = false, groupOnly = false } = {}) {
    if (!child) return;
    if (detached && process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
        try {
            process.kill(-child.pid, signal);
            return;
        } catch {
            // ESRCH when group already exited, or EPERM — fall through if !groupOnly
        }
    }
    if (!groupOnly && child.exitCode === null && child.signalCode === null) {
        try {
            child.kill(signal);
        } catch {
            /* ignore */
        }
    }
}
