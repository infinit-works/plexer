import { readFileSync } from "node:fs";

/** True while `pid` is running. A zombie waiting to be reaped counts as dead. */
export function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
    } catch (err) {
        return err?.code === "EPERM";
    }
    try {
        return !/^\d+ \(.*\) Z/s.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
    } catch {
        return true;
    }
}

/** Poll until `check` returns something truthy, or give up after `timeoutMs`. */
export async function waitFor(check, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = await check();
        if (value || Date.now() >= deadline) return value;
        await new Promise((r) => setTimeout(r, 20));
    }
}
