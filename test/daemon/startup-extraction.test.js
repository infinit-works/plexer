import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { extractSourceFiles } from "../../src/graph/extract-files.js";

function tempRepo(t) {
    const root = mkdtempSync(join(tmpdir(), "plexer-startup-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    return root;
}

// Intercept only the detached process launch. Use a real named pipe on Windows
// and an identically named relative Unix socket in the isolated working directory.
function runPipe(t, reply, { hook = false, warm = false } = {}) {
    const cwd = tempRepo(t);
    const preload = join(cwd, "daemon.mjs");
    writeFileSync(
        preload,
        `
        import child from "node:child_process";
        import { syncBuiltinESMExports } from "node:module";
        import { createServer } from "node:net";
        function serve() {
            const server = createServer((sock) => {
                sock.once("data", (data) => {
                    const req = JSON.parse(data);
                    console.error(req.event || req.argv[0]);
                    if (process.env.REPLY === "drop") sock.destroy();
                    else if (process.env.REPLY === "reject") sock.end('{"ok":false}\\n');
                    else sock.end(JSON.stringify({ exitCode: 0, stdout: "daemon-ok" }) + "\\n");
                });
            });
            server.listen(process.env.PLEXER_DAEMON_SOCK);
            return server;
        }
        if (process.env.WARM === "1") serve().unref();
        child.execFileSync = () => { console.error("direct"); return "unexpected local execution"; };
        child.spawn = (_node, argv) => {
            console.error(argv[1]);
            return serve();
        };
        syncBuiltinESMExports();
    `,
    );
    const cli = fileURLToPath(
        new URL(hook ? "../../bin/plexer-hook-client.cjs" : "../../bin/plexer.js", import.meta.url),
    );
    const command = hook ? "agy-stop" : "status";
    const env = {
        ...process.env,
        PLEXER_NO_DAEMON: "0",
        PLEXER_DAEMON_SOCK: "\\\\.\\pipe\\plexer-test-" + randomUUID(),
        REPLY: reply,
    };
    delete env.PLEXER_DIR;
    env.WARM = warm ? "1" : "0";
    const result = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, cli, command], {
        cwd,
        env,
        input: "{}",
        encoding: "utf8",
        timeout: 10000,
    });
    assert.ifError(result.error);
    const events = result.stderr.split(/\r?\n/).filter((s) => ["_daemon", "direct", command].includes(s));
    assert.deepEqual(events, warm ? [command] : ["_daemon", command], result.stderr);
    return result;
}

test("missing named pipe starts a daemon and delivers the CLI command once", (t) => {
    const result = runPipe(t, "respond");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "daemon-ok");
});

test("failed pipe replies do not replay the command or run it locally", (t) => {
    for (const warm of [false, true]) {
        for (const reply of ["drop", "reject"]) {
            const result = runPipe(t, reply, { warm });
            assert.equal(result.status, 1, result.stderr);
            assert.match(result.stderr, /failed while request was in flight/);
            assert.equal(result.stdout, "");
        }
    }
});

test("failed hook replies allow the host to continue without replaying the stop event", (t) => {
    for (const warm of [false, true]) {
        for (const reply of ["drop", "reject"]) {
            const result = runPipe(t, reply, { hook: true, warm });
            assert.equal(result.status, 0, result.stderr);
            assert.deepEqual(JSON.parse(result.stdout), { decision: "allow" });
        }
    }
});

test("serial extraction hashes a source once for the cache and the file node", async (t) => {
    const root = tempRepo(t);
    const rel = "cart.ts",
        abs = join(root, rel);
    const source = "// café\nexport function amount(x: number) { return x * 2; }\n";
    writeFileSync(abs, source);
    const { size, mtimeMs } = statSync(abs);
    const expected = createHash("sha256").update(source).digest("hex");
    const prototype = Object.getPrototypeOf(createHash("sha256"));
    const update = t.mock.method(prototype, "update");
    const result = await extractSourceFiles([{ abs, rel, size, mtimeMs }], null, { reuse: false, casStamp: "" });
    assert.deepEqual(result.errors, []);
    assert.equal(result.entries[rel].hash, expected);
    assert.equal(result.nodes.find((n) => n.kind === "file").body_hash, expected);
    assert.equal(update.mock.calls.filter((c) => c.arguments[0] === source).length, 1);
});
