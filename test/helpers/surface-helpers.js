/**
 * Shared isolation helpers for hooks, hosts, CLI, daemon, MCP, and bench suites.
 *
 * Importing this module (as the first import of a test file) gives the test process
 * its own short temporary root and points `TMPDIR`/`TMP`/`TEMP` at it, so:
 *  - `agyTempDir()`, `agySessionPath()`, and `agyLastRepoPath()` never touch the
 *    developer's real Antigravity state (TR-004);
 *  - Unix socket paths stay well under the 104/108-byte `sun_path` limit even when
 *    the inherited `$TMPDIR` is very long (TR-002);
 *  - the developer's global `~/.config/plexer/config.json`, cache dir, and live daemon
 *    socket never leak into test outcomes (`XDG_CONFIG_HOME`/`XDG_CACHE_HOME`/`XDG_RUNTIME_DIR`);
 *  - every temp directory created through `tmpdir()` is removed when the process exits.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAX_SHORT_BASE_BYTES = 48;

function shortBase(base) {
    if (process.platform === "win32" || Buffer.byteLength(base, "utf8") <= MAX_SHORT_BASE_BYTES) return base;
    return "/tmp";
}

const inheritedTmp = tmpdir();
export const ISOLATED_TMP = mkdtempSync(join(shortBase(inheritedTmp), "plx-iso-"));
process.env.TMPDIR = ISOLATED_TMP;
if (process.platform === "win32") {
    process.env.TMP = ISOLATED_TMP;
    process.env.TEMP = ISOLATED_TMP;
}
for (const [key, sub] of [
    ["XDG_CONFIG_HOME", "cfg"],
    ["XDG_CACHE_HOME", "cache"],
    ["XDG_RUNTIME_DIR", "run"],
]) {
    const dir = join(ISOLATED_TMP, sub);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    process.env[key] = dir;
}
// Host/agent session variables (e.g. ANTIGRAVITY_CONVERSATION_ID when the suite runs inside an agent)
// and stray PLEXER_* overrides must never steer session ids, project dirs, or tiers in tests.
const HOST_ENV_PREFIXES = ["ANTIGRAVITY_", "CLAUDE_", "CODEX_", "GEMINI_", "CURSOR_"];
for (const key of Object.keys(process.env)) {
    if (HOST_ENV_PREFIXES.some((p) => key.startsWith(p)) || (key.startsWith("PLEXER_") && key !== "PLEXER_NO_DAEMON"))
        delete process.env[key];
}
process.on("exit", () => {
    try {
        rmSync(ISOLATED_TMP, { recursive: true, force: true, maxRetries: 2 });
    } catch {
        /* best-effort */
    }
});

/** Create a temp dir under the isolated root and remove it when the test finishes. */
export function makeTempDir(t, prefix = "plexer-t-") {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    t?.after?.(() => rmSync(dir, { recursive: true, force: true, maxRetries: 2 }));
    return dir;
}

/** Temp dir whose `daemon.sock` child path always fits inside `sun_path`. */
export function makeShortSocketDir(t, prefix = "s-") {
    const dir = mkdtempSync(join(shortBase(tmpdir()), prefix));
    t?.after?.(() => rmSync(dir, { recursive: true, force: true, maxRetries: 2 }));
    return dir;
}

/** Read the daemon auth token written next to a test socket (empty string when absent). */
export function readTestDaemonToken(tokenPath) {
    try {
        return readFileSync(tokenPath, "utf8").trim();
    } catch {
        return "";
    }
}

/** Run `fn` with `process.env` overrides, restoring the previous values afterwards. */
export async function withEnv(overrides, fn) {
    const prev = {};
    for (const [k, v] of Object.entries(overrides)) {
        prev[k] = process.env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    try {
        return await fn();
    } finally {
        for (const [k, v] of Object.entries(prev)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
}
