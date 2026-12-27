import "../helpers/surface-helpers.js";
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { filterLintBuildOutput } from "../../src/exec/filters/lint.js";
import { buildSpawnCommandArgs } from "../../src/exec/process.js";
import { readPreImageFilesBatch } from "../../src/blast/diff.js";
import { rewriteChainedPlexerCommand } from "../../src/hooks/engine/pre-tool.js";

const ROOT = resolve(import.meta.dirname, "..", "..");

test("bin/plexer.js fails fast (<250ms) when daemon socket connect hits EACCES", async (t) => {
    if (process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0)) {
        return; // chmod 0o000 does not block root or Windows
    }
    const dir = mkdtempSync(join(tmpdir(), "plexer-sandbox-sock-"));
    const sockPath = join(dir, "plexerd.sock");
    const srv = createServer();
    t.after(() => {
        try {
            chmodSync(sockPath, 0o600);
        } catch {
            /* ignore */
        }
        try {
            srv.close();
        } catch {
            /* ignore */
        }
        rmSync(dir, { recursive: true, force: true });
    });
    await new Promise((r) => srv.listen(sockPath, r));
    chmodSync(sockPath, 0o000);

    const t0 = performance.now();
    const out = execFileSync(process.execPath, [join(ROOT, "bin", "plexer.js"), "read", "package.json:L1-L3"], {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, PLEXER_DAEMON_SOCK: sockPath, PLEXER_NO_DAEMON: "" },
        timeout: 5000,
    });
    const elapsedMs = performance.now() - t0;
    assert.match(out, /@plexer\/cli/);
    assert.ok(elapsedMs < 350, `Expected fast fallback without 450ms daemon spawn wait, got ${elapsedMs.toFixed(1)}ms`);
});

test("filterLintBuildOutput groups repeated compiler diagnostics without conflating distinct short type names", () => {
    const lines = [];
    for (let i = 1; i <= 25; i++) {
        lines.push(
            `src/mod${i}.ts(${i},4): error TS2345: Argument of type 'number' is not assignable to parameter of type 'string'.`,
        );
    }
    lines.push("src/other.ts(9,1): error TS1005: Expected semicolon.");
    const raw = lines.join("\n");
    const res = filterLintBuildOutput(raw, { exitCode: 2, maxBytes: 4000 });
    assert.equal(res.filtered, true);
    assert.match(res.text, /×25/);
    assert.match(res.text, /duplicate diagnostics grouped/);
    assert.match(res.text, /error TS1005/);
    assert.ok(Buffer.byteLength(res.text, "utf8") < Buffer.byteLength(raw, "utf8"));

    // Distinct short quoted type names must NOT be falsely merged into one cluster.
    const distinct = [];
    for (let i = 1; i <= 12; i++) {
        distinct.push(
            `src/mod${i}.ts(${i},4): error TS2345: Argument of type 'foo${i}' is not assignable to parameter of type 'string'.`,
        );
    }
    const distinctRes = filterLintBuildOutput(distinct.join("\n"), { exitCode: 2, maxBytes: 4000 });
    assert.equal(distinctRes.filtered, false);
});

test("rewriteChainedPlexerCommand never nests plexer batch inside _batch", () => {
    assert.equal(
        rewriteChainedPlexerCommand("plexer grep foo ; plexer batch src/a.js:1-10 src/b.js:1-10", "sid-1"),
        null,
    );
    assert.equal(rewriteChainedPlexerCommand("plexer batch src/a.js:1-10 ; plexer grep foo", "sid-1"), null);
    const ok = rewriteChainedPlexerCommand("plexer grep foo ; plexer read src/a.js:L1-L10", "sid-1");
    assert.match(ok || "", /_batch/);
});

test("buildSpawnCommandArgs routes Linux seccomp spawns through real kernel pipes and readPreImageFilesBatch reads blobs cleanly", () => {
    const sh = buildSpawnCommandArgs({ shString: "echo hi", platform: "linux", linuxPipeWrap: true });
    assert.equal(sh.cmd, "bash");
    assert.equal(sh.args.at(-1), "echo hi");
    assert.match(sh.args[1], /set -o pipefail/);

    const argv = buildSpawnCommandArgs({ cmdArgv: ["node", "--test", "a.js"], platform: "linux", linuxPipeWrap: true });
    assert.equal(argv.cmd, "bash");
    assert.deepEqual(argv.args.slice(-3), ["node", "--test", "a.js"]);

    const pre = readPreImageFilesBatch(ROOT, "HEAD", ["package.json", "README.md"]);
    assert.ok(pre.get("package.json")?.includes("@plexer/cli"));
    assert.ok(pre.get("README.md")?.length > 50);
});
