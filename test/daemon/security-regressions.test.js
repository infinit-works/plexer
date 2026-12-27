import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { makeShortSocketDir } from "../helpers/surface-helpers.js";
import { startDaemon } from "../../src/daemon/plexerd.js";
import { detectCompiler } from "../../src/util/shim.js";
import { daemonTokenPath, readDaemonToken, sendDaemonRpc } from "../../src/util/socket-path.js";

const _REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const _HAS_CC = process.platform !== "win32" && Boolean(detectCompiler());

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

describe("Daemon security regressions (CD-001, CD-010)", () => {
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
});
