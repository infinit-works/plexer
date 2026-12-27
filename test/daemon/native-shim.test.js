import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { cliTimeoutMs, QUICK_COMMANDS } from "../../src/cli/daemon-rules.js";
import { serveNativeClient } from "../../src/daemon/native-client.js";
import { startDaemon } from "../../src/daemon/plexerd.js";
import { buildGraph } from "../../src/graph/build.js";
import { runGlobalSetup } from "../../src/hosts/setup.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";
import { buildNativeShim, computeShimHash, detectCompiler, isShimFresh } from "../../src/util/shim.js";
import { makeShortSocketDir, makeTempDir } from "../helpers/surface-helpers.js";

const { buildHookRequest } = createRequire(import.meta.url)("../../src/hooks/client-rules.cjs");
const ROOT = resolve(import.meta.dirname, "..", "..");
const RUNNER = join(ROOT, "bin/plexer-hook-run.sh"),
    HOOK_CLIENT = join(ROOT, "bin/plexer-hook-client.cjs");
const SOURCE = readFileSync(join(ROOT, "src/native/plexer-shim.c"), "utf8");
const skip = process.platform === "win32" || !detectCompiler() ? "needs a C compiler" : false;

function run(cmd, args, { input = "", ...options }) {
    return new Promise((done, fail) => {
        const child = spawn(cmd, args, options),
            result = { stdout: "", stderr: "" };
        for (const name of ["stdout", "stderr"])
            child[name].setEncoding("utf8").on("data", (text) => {
                result[name] += text;
            });
        child.on("error", fail);
        child.stdin.on("error", () => {}); // It may end without reading its input.
        child.on("close", (status) => done({ status, ...result }));
        child.stdin.end(input);
    });
}

/** A built client with its own folder, socket path and environment. */
function client(t) {
    const dir = makeShortSocketDir(t, "nc-"),
        socket = join(dir, "d.sock"),
        built = buildNativeShim({ pkgRoot: ROOT, xdgCacheHome: dir });
    assert.equal(built.ok, true, built.reason);
    const env = {
        ...process.env,
        XDG_CACHE_HOME: dir,
        PLEXER_NO_DAEMON: "0",
        PLEXER_HOOK_NO_BUN: "1",
        PLEXER_DAEMON_SOCK: socket,
    };
    return { dir, socket, env, call: (args, options) => run(built.path, args, { cwd: dir, env, ...options }) };
}

async function listen(t, { dir, socket }, onConnection) {
    writeFileSync(join(dir, "daemon.token"), "secret\n");
    const server = createServer({ allowHalfOpen: true }, (conn) => {
        conn.on("error", () => {});
        onConnection(conn);
    });
    await new Promise((ok) => server.listen(socket, ok));
    t.after(() => server.close());
}

/** Answers as the background process does, except that `answer` replaces the commands and hooks themselves. */
const serve = (t, side, answer, accepts = () => true) =>
    listen(t, side, (conn) =>
        conn.once("data", (chunk) =>
            serveNativeClient(conn, chunk, { version: "1.2.3", accepts, answer }).catch(() => conn.destroy()),
        ),
    );

describe("building the C client", () => {
    it("is left out on Windows and without a compiler", (t) => {
        const dir = makeTempDir(t);
        for (const options of [{ platform: "win32" }, { platform: "linux", env: { PATH: dir } }]) {
            const { ok, skipped } = buildNativeShim({ pkgRoot: ROOT, xdgCacheHome: dir, ...options });
            assert.deepEqual({ ok, skipped }, { ok: false, skipped: true });
        }
    });

    it("compiles without warnings, once per version of the source", { skip }, (t) => {
        const options = { pkgRoot: ROOT, xdgCacheHome: makeTempDir(t) };
        assert.equal(isShimFresh(options), false);
        const first = buildNativeShim(options);
        assert.equal(first.built, true, first.reason);
        assert.equal(first.hash, computeShimHash(ROOT));
        assert.equal(isShimFresh(options), true);
        assert.equal(buildNativeShim(options).built, false);
        const script = join(ROOT, "scripts/build-shim.js");
        assert.match(execFileSync(process.execPath, [script, "--out", first.path], { encoding: "utf8" }), /fresh/);
    });

    it("is part of the setup for a user", { skip }, (t) => {
        const home = makeTempDir(t);
        const off = { skills: false, hooks: false, mcp: false };
        const { shim } = runGlobalSetup({ home, binDir: join(home, "bin"), bin: true, pkgRoot: ROOT, ...off });
        assert.ok(shim.ok && existsSync(shim.path));
    });

    it("knows the same commands and time limits as the Node client", () => {
        const list = /QUICK_COMMANDS\[\] = \{([^}]+)\}/.exec(SOURCE)[1].match(/"[^"]+"/g);
        assert.deepEqual(new Set(list.map((name) => name.slice(1, -1))), QUICK_COMMANDS);
        const limit = (name) => Number(new RegExp(`#define ${name} (\\d+)`).exec(SOURCE)[1]);
        assert.equal(limit("CLI_TIMEOUT_MS"), cliTimeoutMs("read", {}));
        assert.equal(limit("CLI_HEALTH_TIMEOUT_MS"), cliTimeoutMs("health", {}));
        assert.equal(limit("CLI_BATCH_TIMEOUT_MS"), cliTimeoutMs("batch", {}));
    });
});

describe("the C client", { skip }, () => {
    it("answers commands and hooks as Node does, from a live process", async (t) => {
        const side = client(t),
            repo = makeTempDir(t);
        mkdirSync(join(repo, "src"));
        writeFileSync(join(repo, "src/hello.js"), "export function greet(name) {\n  return `hi ${name}`;\n}\n");
        await buildGraph(repo, { graphOnly: true });
        const daemon = await startDaemon({ socketPath: side.socket, inProcessRefresh: true });
        t.after(async () => {
            await daemon.close();
            closeSqliteStores();
        });
        const both = async (args, input) => {
            const options = { cwd: repo, input };
            const withClient = await run("sh", args, { ...options, env: side.env });
            const env = { ...side.env, PLEXER_NO_SHIM: "1", PLEXER_HOOK_NO_SHIM: "1" };
            assert.deepEqual(withClient, await run("sh", args, { ...options, env }), args.join(" "));
            return withClient;
        };
        const plexer = join(ROOT, "bin/plexer");
        assert.match((await both([plexer, "read", "src/hello.js"])).stdout, /greet/);
        assert.match((await both([plexer, "batch", "--stdin"], "read src/hello.js\nstatus\n")).stdout, /greet/);
        assert.equal((await both([plexer, "read", "nothing.js"])).status, 1);
        for (const input of [JSON.stringify({ cwd: repo }), "not JSON", ""])
            assert.match((await both([RUNNER, HOOK_CLIENT, "agy-stop"], input)).stdout, /"decision":"allow"/);
    });

    it("sends every setting, folder and session id that a hook reads", async (t) => {
        const side = client(t),
            seen = [],
            read = new Set();
        await serve(t, side, async (request) => {
            seen.push(request);
            return { stdout: '{"ok":true}' };
        });
        const hook = { event: "pre-tool-use", parsedInput: { tool_name: "Read" }, version: "1.2.3", pkgRoot: ROOT };
        const recorder = new Proxy({}, { get: (_, name) => void read.add(name) });
        buildHookRequest({ ...hook, env: recorder });
        const values = Object.fromEntries([...read].map((name) => [name, `value of ${name}`]));
        const env = { ...side.env, ...values };
        const result = await side.call(["--hook", hook.event, HOOK_CLIENT], { env, input: '{ "tool_name": "Read" }' });
        assert.deepEqual(result, { status: 0, stdout: '{"ok":true}\n', stderr: "" });
        assert.ok(read.size > 25);
        assert.deepEqual(seen, [buildHookRequest({ ...hook, env: values, cwd: side.dir })]);
    });

    it("takes input of several megabytes and any text", async (t) => {
        const side = client(t),
            seen = [];
        await serve(t, side, async (request) => {
            seen.push(request);
            return { stdout: JSON.stringify(request.input.text) };
        });
        const text = 'é🚀\t"\\\0\n'.repeat(400_000);
        const input = JSON.stringify({ tool_name: "Edit", text });
        const { stdout } = await side.call(["--hook", "post-tool-use", HOOK_CLIENT], { input });
        assert.ok(input.length > 3e6 && JSON.parse(stdout) === text);
    });

    it("answers at once for a tool that no hook looks at, and for a second installation", async (t) => {
        const side = client(t),
            home = join(side.dir, "home"),
            repo = join(side.dir, "repo"),
            script = join(home, ".codex/hooks/plexer/plexer-hooks.cjs");
        await serve(t, side, async () => ({ stdout: "asked" }));
        const env = { ...side.env, HOME: home };
        const call = async (tool_name) =>
            (
                await side.call(["--hook", "codex-pre-tool", script], {
                    env,
                    input: JSON.stringify({ tool_name, cwd: repo }),
                })
            ).stdout;
        assert.equal(await call("WebFetch"), "{}\n");
        assert.equal(await call("Read"), "asked\n", "only the user's hook is installed");
        mkdirSync(join(side.dir, ".codex"));
        writeFileSync(join(side.dir, ".codex/hooks.json"), '{"command":"node .codex/helpers/plexer-hooks.cjs"}');
        assert.equal(await call("Read"), "{}\n", "the project's own hook answers");
    });

    it("does not repeat work when the answer is lost", async (t) => {
        const side = client(t);
        let requests = 0,
            reply;
        await serve(t, side, () => {
            requests += 1;
            return reply();
        });
        const env = { ...side.env, PLEXER_CLI_RPC_TIMEOUT_MS: "150", PLEXER_HOOK_RPC_TIMEOUT_MS: "150" };
        for (const [status, error, answer] of [
            [1, /failed while request was in flight/, () => Promise.reject(new Error("gone"))],
            [124, /timed out while request was in flight/, () => new Promise(() => {})],
        ]) {
            requests = 0;
            reply = answer;
            const command = await side.call(["status"], { env });
            assert.equal(command.status, status);
            assert.match(command.stderr, error);
            const hook = await side.call(["--hook", "agy-stop", HOOK_CLIENT], { env, input: "{}" });
            assert.deepEqual(hook, { status: 0, stdout: '{"decision":"allow"}\n', stderr: "" });
            assert.equal(requests, 2);
        }
    });

    it("leaves the input to Node when nobody answers, or when Node has to do the work", async (t) => {
        const side = client(t),
            echo = join(side.dir, "bin");
        mkdirSync(echo);
        writeFileSync(join(echo, "plexer.js"), 'process.stdin.on("data", (d) => process.stdout.write("node " + d));\n');
        const env = { ...side.env, PLEXER_PKG_ROOT: side.dir };
        const batch = (input) => side.call(["batch", "--stdin"], { env, input });
        const hook = () =>
            run(
                "sh",
                ["-c", `"$1" --hook agy-stop x; echo "$? $(cat)"`, "sh", join(side.dir, "plexer/bin/plexer-shim")],
                {
                    env,
                    input: "untouched",
                },
            );
        assert.equal((await batch("read a.js\n")).stdout, "node read a.js\n", "no process");
        assert.equal((await hook()).stdout, "125 untouched\n", "no process");

        await serve(t, side, async () => ({ exitCode: 0, stdout: "answered" }));
        assert.equal((await batch("read a.js\n")).stdout, "answered");
        assert.equal((await batch("map ;; test a.js\n")).stdout, "node map ;; test a.js\n", "tests run in Node");
    });

    it("hands over to Node when the process is of another version", async (t) => {
        const side = client(t);
        await listen(t, side, (conn) =>
            conn.on("data", () => conn.end('{"id":null,"ok":false,"stderr":"invalid json"}\n')),
        );
        const hook = await side.call(["--hook", "agy-stop", HOOK_CLIENT], { input: "{}" });
        assert.equal(hook.status, 125);

        const broken = join(side.dir, "node");
        writeFileSync(broken, "");
        chmodSync(broken, 0o644);
        const env = { ...side.env, AGENT_HOOK_NODE: broken, PLEXER_NODE_BIN: broken };
        const open = await run("sh", [RUNNER, HOOK_CLIENT, "agy-pre-tool"], { env, input: "{}" });
        assert.equal(open.stdout, '{"decision":"allow"}\n', "a broken Node never blocks the agent");
        assert.match(open.stderr, /failing open/);
    });

    it("is refused when it was built from other source, by another copy of Plexer, or without the secret", async (t) => {
        const side = client(t);
        const daemon = await startDaemon({ socketPath: side.socket });
        t.after(() => daemon.close());
        const status = async (options) =>
            (await side.call(["--hook", "agy-stop", HOOK_CLIENT], { input: "{}", ...options })).status;
        assert.equal(await status(), 0);
        assert.equal(await status({ env: { ...side.env, PLEXER_PKG_ROOT: side.dir } }), 125);

        const old = join(side.dir, "old");
        execFileSync("cc", ["-o", old, join(ROOT, "src/native/plexer-shim.c"), `-DPLEXER_PKG_ROOT="${ROOT}"`]);
        assert.equal((await run(old, ["--hook", "agy-stop", "x"], { env: side.env, input: "{}" })).status, 125);

        writeFileSync(join(side.dir, "daemon.token"), "wrong");
        assert.equal(await status(), 125);
    });
});
