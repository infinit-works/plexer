import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const CLI_PATH = fileURLToPath(new URL("../../bin/plexer.js", import.meta.url));

export function createTempTracker(defaultPrefix = "plexer-test-") {
    const dirs = [];
    const makeTempDir = (prefix = defaultPrefix) => {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        dirs.push(dir);
        return dir;
    };
    const cleanup = () => {
        for (const d of dirs) {
            try {
                rmSync(d, { recursive: true, force: true });
            } catch {
                // Best-effort cleanup.
            }
        }
    };
    return { makeTempDir, cleanup };
}

// Linux caps AF_UNIX sun_path at 108 bytes (macOS: 104). Keep socket paths well under that
// so tests still pass when $TMPDIR is long (CI sandboxes, Nix, IDE shells).
const MAX_SOCKET_PATH_BYTES = 96;

function shortSocketBase(prefix, sockName) {
    const probe = (base) => Buffer.byteLength(join(base, `${prefix}XXXXXX`, sockName));
    const candidates = [tmpdir(), process.env.XDG_RUNTIME_DIR, "/tmp"].filter(Boolean);
    return candidates.find((base) => existsSync(base) && probe(base) <= MAX_SOCKET_PATH_BYTES) ?? tmpdir();
}

/**
 * Create a private (0o700 mkdtemp) directory whose socket path fits in sun_path.
 * Pass the node:test context (or any object with `after`) to register cleanup.
 * @returns {{ dir: string, sockPath: string, cleanup: () => void }}
 */
export function makeShortSocketDir(t = null, { prefix = "pxs-", sockName = "d.sock" } = {}) {
    const dir = mkdtempSync(join(shortSocketBase(prefix, sockName), prefix));
    const cleanup = () => rmSync(dir, { recursive: true, force: true });
    if (t && typeof t.after === "function") t.after(cleanup);
    return { dir, sockPath: join(dir, sockName), cleanup };
}

/** Make a temp dir that is always removed when the test `t` finishes (pass or fail). */
export function makeTrackedTempDir(t, prefix = "plexer-test-") {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}

export function initGitCommit(cwd, msg = "init") {
    execFileSync("git", ["init", "-q"], { cwd });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd });
    execFileSync("git", ["add", "."], { cwd });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-qm", msg], { cwd });
}

export function writeFilesAndCommit(repoDir, filesMap, msg = "init") {
    for (const [rel, content] of Object.entries(filesMap)) {
        const full = join(repoDir, rel);
        mkdirSync(join(full, ".."), { recursive: true });
        writeFileSync(full, content, "utf8");
    }
    initGitCommit(repoDir, msg);
}

export function runPlexerCli(cwd, args) {
    return spawnSync(process.execPath, [CLI_PATH, ...args], {
        cwd,
        encoding: "utf8",
        env: { ...process.env, PLEXER_NO_DAEMON: "1" },
    });
}
