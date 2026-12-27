import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { makeShortSocketDir, makeTempDir } from "../helpers/surface-helpers.js";
import { buildGraph } from "../../src/graph/build.js";
import { startDaemon } from "../../src/daemon/plexerd.js";
import { buildNativeShim, detectCompiler } from "../../src/util/shim.js";
import { daemonTokenPath, readDaemonToken, sendDaemonRpc } from "../../src/util/socket-path.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const HAS_CC = process.platform !== "win32" && Boolean(detectCompiler());

function rawRpc(socketPath, payload) {
    return new Promise((done, fail) => {
        const sock = net.createConnection(socketPath);
        let buf = "";
        sock.on("error", fail);
        sock.on("connect", () => sock.write(`${JSON.stringify(payload)}\n`));
        sock.on("data", (chunk) => {
            buf += chunk.toString("utf8");
            const nl = buf.indexOf("\n");
            if (nl === -1) return;
            sock.end();
            try {
                done(JSON.parse(buf.slice(0, nl)));
            } catch (err) {
                fail(err);
            }
        });
    });
}

function runShimAsync(shimBin, hookClient, cwd, env, body) {
    return new Promise((done, fail) => {
        const ch = spawn(shimBin, ["--hook", "agy-pre-tool", hookClient], { cwd, env });
        let stdout = "";
        let stderr = "";
        ch.stdout.on("data", (d) => {
            stdout += d;
        });
        ch.stderr.on("data", (d) => {
            stderr += d;
        });
        ch.on("error", fail);
        ch.on("close", (status) => done({ status, stdout, stderr }));
        ch.stdin.end(body);
    });
}

describe("Daemon & native shim security regressions (CD-001, CD-010)", () => {
    it("enforces 0o700 socket dir, 0o600 token file, and rejects missing/wrong daemon tokens (CD-001)", {
        skip: process.platform === "win32" && "POSIX socket modes",
    }, async (t) => {
        const sockDir = join(makeShortSocketDir(t, "sec-"), "sub");
        mkdirSync(sockDir, { recursive: true, mode: 0o755 });
        chmodSync(sockDir, 0o755);
        const sockPath = join(sockDir, "d.sock");
        const daemon = await startDaemon({ socketPath: sockPath, idleTimeoutMs: 5000 });
        try {
            const dirMode = lstatSync(sockDir).mode & 0o777;
            assert.equal(
                dirMode & 0o077,
                0,
                `socket dir must not be group/world accessible, got ${dirMode.toString(8)}`,
            );

            const tokenFile = daemonTokenPath(sockPath);
            const tokenMode = lstatSync(tokenFile).mode & 0o777;
            assert.equal(tokenMode & 0o077, 0, `token file must be 0o600 owner-only, got ${tokenMode.toString(8)}`);
            const sockMode = lstatSync(sockPath).mode & 0o777;
            assert.equal(sockMode & 0o077, 0, `socket file must be owner-only, got ${sockMode.toString(8)}`);

            const noTok = await rawRpc(sockPath, { id: 1, type: "ping" });
            assert.equal(noTok.ok, false);
            assert.equal(noTok.unauthorized, true);

            const badTok = await rawRpc(sockPath, { id: 2, type: "ping", token: "0".repeat(64) });
            assert.equal(badTok.ok, false);
            assert.equal(badTok.unauthorized, true);

            const goodTok = readDaemonToken(sockPath);
            assert.ok(goodTok && goodTok.length >= 32);
            const okRaw = await rawRpc(sockPath, { id: 3, type: "ping", token: goodTok });
            assert.equal(okRaw.ok, true);

            const okHelper = await sendDaemonRpc(sockPath, { id: 4, type: "ping" });
            assert.equal(okHelper.ok, true);
        } finally {
            await daemon.close();
            rmSync(sockDir, { recursive: true, force: true });
        }
    });

    it("plexer-shim.c forwards NUL-embedded JSON payloads to the daemon instead of fast-path bypassing (CD-010)", {
        skip: !HAS_CC && "requires POSIX C compiler",
    }, async (t) => {
        const sockDir = makeShortSocketDir(t, "nul-");
        const sockPath = join(sockDir, "d.sock");
        const repo = makeTempDir(t, "plexer-shim-nul-");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, "src", "a.js"), "export const x = 1;\n", "utf8");
        await buildGraph(repo, { force: true });

        const seen = [];
        const srv = net.createServer((c) => {
            let buf = "";
            c.on("data", (chunk) => {
                buf += chunk;
                const nl = buf.indexOf("\n");
                if (nl === -1) return;
                const msg = JSON.parse(buf.slice(0, nl));
                seen.push(msg);
                c.end(
                    `${JSON.stringify({ id: msg.id, ok: true, stdout: '{"decision":"allow","seen":"daemon"}\n' })}\n`,
                );
            });
        });
        await new Promise((done) => srv.listen(sockPath, done));
        try {
            const built = buildNativeShim({ pkgRoot: REPO_ROOT, xdgCacheHome: repo });
            assert.equal(built.ok, true);
            const hookClient = join(REPO_ROOT, "bin", "plexer-hook-client.cjs");
            const env = {
                ...process.env,
                PLEXER_NO_DAEMON: "",
                PLEXER_DISABLED: "",
                PLEXER_DISABLE_HOOKS: "",
                PLEXER_DAEMON_SOCK: sockPath,
            };
            const w = JSON.stringify(repo);
            for (const [label, body] of [
                [
                    "escaped-nul-tool",
                    `{"cwd":${w},"workspacePaths":[${w}],"toolCall":{"name":"noop\\u0000edit_file","args":{}}}`,
                ],
                [
                    "escaped-nul-shell",
                    `{"cwd":${w},"workspacePaths":[${w}],"toolCall":{"name":"run_command","args":{"CommandLine":"echo hi\\u0000 && npm test"}}}`,
                ],
                [
                    "raw-nul-tool",
                    `{"cwd":${w},"workspacePaths":[${w}],"toolCall":{"name":"noop\0edit_file","args":{}}}`,
                ],
            ]) {
                const before = seen.length;
                const res = await runShimAsync(built.path, hookClient, repo, env, body);
                assert.equal(res.status, 0, `${label}: ${res.stderr}`);
                assert.equal(
                    seen.length,
                    before + 1,
                    `${label} must forward to daemon instead of local fast-path allow`,
                );
                assert.equal(JSON.parse(res.stdout).seen, "daemon", `${label} must use daemon verdict`);
            }
        } finally {
            await new Promise((done) => srv.close(done));
        }
    });
});
