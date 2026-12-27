import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildNativeShim, detectCompiler } from "../../src/util/shim.js";

const run = promisify(execFile);
const supported = process.platform !== "win32" && Boolean(detectCompiler());

test("native shim dispatches CLI and hook requests once even when the reply is lost", {
    skip: !supported,
}, async () => {
    const dir = mkdtempSync(join(tmpdir(), "plexer-ipc-"));
    const pkgRoot = fileURLToPath(new URL("../../", import.meta.url));
    const socket = join(dir, "daemon.sock");
    const fallback = join(dir, "unexpected.cjs");
    const seen = [];
    let reply;
    const server = createServer((conn) => {
        let data = "";
        conn.setEncoding("utf8");
        conn.on("data", (chunk) => {
            data += chunk;
            if (!data.includes("\n")) return;
            seen.push(JSON.parse(data).type);
            if (reply === "drop") conn.destroy();
            else if (reply === "truncated") conn.end('{"ok":true');
            else conn.end(JSON.stringify({ ok: true, exitCode: 0, stdout: "received\n" }) + "\n");
        });
    });
    try {
        const shim = buildNativeShim({ pkgRoot, xdgCacheHome: dir });
        assert.equal(shim.ok, true, shim.error);
        writeFileSync(fallback, 'console.log("replayed");\n');
        server.listen(socket);
        await once(server, "listening");
        const env = {
            ...process.env,
            PLEXER_NO_DAEMON: "0",
            PLEXER_DIR: "",
            PLEXER_DAEMON_SOCK: socket,
            PLEXER_TEST_STDIN: "{}",
            PLEXER_DISABLED: "0",
            PLEXER_DISABLE_HOOKS: "0",
        };
        const options = { env, cwd: dir, timeout: 10000 };
        for (reply of ["ok", "drop", "truncated"]) {
            seen.length = 0;
            const cli = run(shim.path, ["status"], options);
            if (reply === "ok") assert.equal((await cli).stdout, "received\n");
            else await assert.rejects(cli, { code: 1, stderr: /failed while request was in flight/ });
            const hook = await run(shim.path, ["--hook", "agy-stop", fallback], options);
            assert.equal(hook.stdout, reply === "ok" ? "received\n" : '{"decision":"allow"}\n');
            assert.deepEqual(seen, ["cli", "hook"]);
        }
    } finally {
        server.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
