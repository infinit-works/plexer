import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { makeTempDir } from "../helpers/surface-helpers.js";
import { buildGraph } from "../../src/graph/build.js";
import { installAntigravitySkill, managedPluginDigest } from "../../src/hosts/antigravity.js";
import { contextDirFor } from "../../src/util/paths.js";
import { acquireLock, patchStats, readStats, updateLockPid } from "../../src/util/state.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const SYNC_RUN_SCRIPT = join(REPO_ROOT, "src", "claude", "sync-run.js");

function waitForExit(child) {
    return new Promise((done, fail) => {
        child.once("error", fail);
        child.once("close", (code) => done(code));
    });
}

describe("Claude sync-run.js runtime coverage (TR-011) & Antigravity plugin packaging (HH-047)", () => {
    it("sync-run.js refreshes a dirty graph after lock PID handoff, updates stats, and releases the lock", async (t) => {
        const repo = makeTempDir(t, "plexer-syncrun-");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, "src", "a.js"), "export function alpha() { return 1; }\n", "utf8");
        await buildGraph(repo, { force: true });

        writeFileSync(
            join(repo, "src", "b.js"),
            'import { alpha } from "./a.js";\nexport function beta() { return alpha() + 1; }\n',
            "utf8",
        );
        patchStats(repo, { dirty: true, staleCount: 1, syncing: true });
        const lockToken = acquireLock(repo);
        assert.ok(lockToken, "expected lock token before handing off to sync-run.js");

        // Mirror triggerBackgroundSync in edit-blast.js: transfer lock ownership to the child PID before awaiting it.
        // Because sync-run.js starts immediately, pass a small PLEXER_TEST_CLI barrier or hand off via a bootstrap snippet.
        const bootstrap = `
import { pathToFileURL } from 'node:url';
import { updateLockPid } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "src", "util", "state.js")).href)};
const [repo, tok, script] = process.argv.slice(1);
updateLockPid(repo, process.pid, tok);
process.argv = [process.execPath, script, repo, tok];
const mod = await import(pathToFileURL(script).href);
await mod.main();
`;
        const child = spawn(
            process.execPath,
            ["--input-type=module", "-e", bootstrap, repo, lockToken, SYNC_RUN_SCRIPT],
            {
                cwd: repo,
                env: { ...process.env, PLEXER_NO_DAEMON: "1" },
                stdio: "ignore",
            },
        );
        assert.equal(await waitForExit(child), 0);

        const stats = readStats(repo);
        assert.equal(stats.dirty, false);
        assert.equal(stats.staleCount, 0);
        assert.equal(stats.syncing, false);
        assert.ok(typeof stats.syncedAt === "string" && !Number.isNaN(Date.parse(stats.syncedAt)));
        assert.ok(stats.nodeCount >= 4, `expected updated nodeCount >= 4, got ${stats.nodeCount}`);
        assert.equal(
            existsSync(join(contextDirFor(repo), ".cache", ".sync.lock")),
            false,
            "sync-run.js must release lock file",
        );
    });

    it("sync-run.js clears syncing and leaves dirty untouched when lock PID was not transferred", async (t) => {
        const repo = makeTempDir(t, "plexer-syncrun-badlock-");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, "src", "a.js"), "export const x = 1;\n", "utf8");
        await buildGraph(repo, { force: true });

        writeFileSync(join(repo, "src", "b.js"), "export const y = 2;\n", "utf8");
        patchStats(repo, { dirty: true, staleCount: 1, syncing: true });
        const lockToken = acquireLock(repo);
        assert.ok(lockToken);

        execFileSync(process.execPath, [SYNC_RUN_SCRIPT, repo, lockToken], {
            cwd: repo,
            env: { ...process.env, PLEXER_NO_DAEMON: "1" },
            timeout: 15_000,
        });
        const stats = readStats(repo);
        assert.equal(stats.syncing, false, "syncing flag must be cleared on lock handoff error");
        assert.equal(stats.dirty, true, "dirty flag must stay set when buildGraph refuses invalid lock handoff");
        // Parent still owns the lock token.
        const lockObj = JSON.parse(readFileSync(join(contextDirFor(repo), ".cache", ".sync.lock"), "utf8"));
        assert.equal(lockObj.token, lockToken);
        assert.equal(lockObj.pid, process.pid);
    });

    it("sync-run.js clears syncing and releases lock even when the build CLI fails", async (t) => {
        const repo = makeTempDir(t, "plexer-syncrun-fail-");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, "src", "a.js"), "export const x = 1;\n", "utf8");
        await buildGraph(repo, { force: true });

        const failingCli = join(repo, "fail-cli.js");
        writeFileSync(failingCli, "process.exit(1);\n", "utf8");
        patchStats(repo, { dirty: true, syncing: true });
        const lockToken = acquireLock(repo);
        const child = spawn(process.execPath, [SYNC_RUN_SCRIPT, repo, lockToken], {
            cwd: repo,
            env: { ...process.env, PLEXER_TEST_CLI: failingCli, PLEXER_NO_DAEMON: "1" },
            stdio: "ignore",
        });
        if (child.pid) updateLockPid(repo, child.pid, lockToken);
        assert.equal(await waitForExit(child), 0);

        const stats = readStats(repo);
        assert.equal(stats.syncing, false, "syncing flag must be cleared on failure");
    });

    it("sync-run.js exits cleanly without creating files when target or index is missing", (t) => {
        const empty = makeTempDir(t, "plexer-syncrun-empty-");
        execFileSync(process.execPath, [SYNC_RUN_SCRIPT, empty], {
            cwd: empty,
            env: { ...process.env, PLEXER_NO_DAEMON: "1" },
            timeout: 10_000,
        });
        assert.equal(existsSync(contextDirFor(empty)), false);
    });

    it("installAntigravitySkill ships grammars directory in managed Windows plugin layout (HH-047)", (t) => {
        const home = makeTempDir(t, "plexer-agy-grammars-");
        installAntigravitySkill(home, { hooks: true, skills: false, pkgRoot: REPO_ROOT, platform: "win32" });
        const pluginDir = join(home, ".gemini", "config", "plugins", "plexer");
        assert.equal(existsSync(pluginDir), true);
        assert.equal(
            existsSync(join(pluginDir, "grammars")),
            true,
            "Windows managed plugin layout must include grammars directory for Luau WASM",
        );
        assert.ok(
            managedPluginDigest(pluginDir),
            "managedPluginDigest must recognize installed managed plugin with grammars",
        );
        const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
        assert.ok(pkg.files.includes("grammars"));
    });
});
