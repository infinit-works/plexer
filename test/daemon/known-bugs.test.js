import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import fs, {
    chmodSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmdirSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { startDaemon } from "../../src/daemon/plexerd.js";
import { buildGraph } from "../../src/graph/build.js";
import { probeDrift } from "../../src/graph/fingerprint.js";
import { closeSqliteStores, openSqliteStore, setSqliteMeta } from "../../src/storage/sqlite-store.js";
import { computeShimHash } from "../../src/util/shim.js";
import { acquireLockIn, releaseLockIn } from "../../src/util/state.js";
import { initGitCommit } from "../helpers/git-fixture.js";
import { waitFor } from "../helpers/process.js";

const ipc = createRequire(import.meta.url)("../../src/util/ipc.cjs");
const PKG_ROOT = resolve(import.meta.dirname, "../..");
const CLI = join(PKG_ROOT, "bin/plexer.js");
const skip = process.platform === "win32" && "POSIX only";

const cleanups = new WeakMap();

/** Runs in reverse order, so daemons stop before their directory is removed. */
function cleanup(t, fn) {
    let stack = cleanups.get(t);
    if (!stack) {
        cleanups.set(t, (stack = []));
        t.after(async () => {
            while (stack.length) await stack.pop()();
        });
    }
    stack.push(fn);
}

function write(root, files) {
    for (const [rel, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), text);
    }
}

function tempRepo(t, files) {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "kb-")));
    cleanup(t, () => {
        closeSqliteStores();
        rmSync(tmp, { recursive: true, force: true });
    });
    const repo = join(tmp, "repo");
    write(repo, files);
    return { tmp, repo, out: join(repo, "plexer"), sock: join(tmp, "d.sock") };
}

function setEnv(t, name, value) {
    const before = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    cleanup(t, () => {
        if (before === undefined) delete process.env[name];
        else process.env[name] = before;
    });
}

async function inProcessDaemon(t, repo, sock) {
    const daemon = await startDaemon({ socketPath: sock, idleTimeoutMs: 30_000 });
    cleanup(t, () => daemon.close());
    const query = async (...argv) => {
        const res = await ipc.sendRpc(
            sock,
            { id: 1, type: "cli", argv, cwd: repo },
            { connectTimeoutMs: 2000, rpcTimeoutMs: 15_000 },
        );
        assert.equal(res.exitCode, 0, `query failed: ${res.stderr}`);
        return `${res.stdout}\n${res.stderr}`;
    };
    return { daemon, query };
}

function run(cmd, args, opts) {
    return new Promise((done, fail) => {
        const child = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "",
            stderr = "";
        child.stdout.on("data", (d) => {
            stdout += d;
        });
        child.stderr.on("data", (d) => {
            stderr += d;
        });
        child.on("error", fail);
        child.on("close", (status) => done({ status, stdout, stderr }));
    });
}

test("the daemon refreshes an ordinary edit in its worker", {
    skip,
    todo: "The daemon rebuilds the graph for ordinary edits on its own event loop, so other requests wait.",
}, async (t) => {
    setEnv(t, "PLEXER_NO_WATCH", "1");
    const { repo, out, sock } = tempRepo(t, { "src/tax.js": "export function oldName(x) { return x; }\n" });
    await buildGraph(repo);
    const children = [];
    const onChild = ({ process: child }) => children.push(child);
    const usedWorker = () => children.some((c) => c.spawnargs?.some((a) => a.endsWith("refresh-worker.js")));
    subscribe("child_process", onChild);
    cleanup(t, () => unsubscribe("child_process", onChild));
    const { query } = await inProcessDaemon(t, repo, sock);
    await query("read", "--skeleton", "src/tax.js");

    write(repo, { "src/tax.js": "export function newName(x) { return x * 2; }\n" });
    assert.match(await query("read", "--skeleton", "src/tax.js"), /newName/, "control: the edit is picked up");
    const editUsedWorker = usedWorker();

    setSqliteMeta(openSqliteStore(out, { create: false }), "extractor_stamp", "older-extractor");
    await query("read", "--skeleton", "src/tax.js");
    assert.ok(usedWorker(), "control: a full rebuild uses the worker");

    assert.ok(editUsedWorker, "an ordinary edit was rebuilt on the daemon event loop");
});

test("a watched repo notices the first source file in an empty directory", {
    skip,
    todo: "The watcher does not watch empty directories, so the daemon misses the first source file added to one.",
}, async (t) => {
    setEnv(t, "PLEXER_NO_WATCH", undefined);
    const { repo, out, sock } = tempRepo(t, { "src/a.js": "export function alpha() { return 1; }\n" });
    mkdirSync(join(repo, "extra"));
    await buildGraph(repo);
    const { daemon, query } = await inProcessDaemon(t, repo, sock);
    const caller = (name) => `import { alpha } from '../src/a.js';\nexport function ${name}() { return alpha(); }\n`;
    const isClean = async () => {
        await query("callers", "alpha");
        return daemon.getWatcherStats().cleanRepos === 1;
    };
    assert.ok(await waitFor(isClean), "control: the watcher reports the repo clean");

    write(repo, { "extra/b.js": caller("fromEmptyDir") });
    const found = await waitFor(async () => /fromEmptyDir/.test(await query("callers", "alpha")), 1500);
    if (!found) assert.deepEqual(probeDrift(repo, out).added, ["extra/b.js"], "control: a disk probe sees the file");

    write(repo, { "src/c.js": caller("fromWatchedDir") });
    assert.ok(
        await waitFor(async () => /fromWatchedDir/.test(await query("callers", "alpha"))),
        "control: a new file in a watched directory is found",
    );

    assert.ok(found, "the new file in the empty directory was missed");
});

test("hooks reach the daemon when the runtime directory path is long", {
    skip,
    todo: "The hook client does not shorten socket paths over 103 bytes, so it never reaches the daemon the CLI uses.",
}, async (t) => {
    const { tmp } = tempRepo(t, {});
    const send = async (dirName) => {
        const runtimeDir = join(tmp, dirName);
        mkdirSync(runtimeDir);
        const env = {
            ...process.env,
            HOME: tmp,
            XDG_RUNTIME_DIR: runtimeDir,
            XDG_CACHE_HOME: tmp,
            PLEXER_NO_DAEMON: "0",
            PLEXER_TEST_STDIN: JSON.stringify({ cwd: tmp }),
        };
        delete env.PLEXER_DAEMON_SOCK;
        const sock = ipc.resolveSocketPath(env);
        const created = mkdirSync(dirname(sock), { recursive: true, mode: 0o700 });
        if (created) cleanup(t, () => rmdirSync(created));
        const server = createServer((conn) =>
            conn.on("data", () => conn.end('{"ok":true,"exitCode":0,"stdout":"from daemon"}\n')),
        );
        await new Promise((ok, fail) => {
            server.once("error", fail);
            server.listen(sock, ok);
        });
        try {
            return (
                await run(process.execPath, [join(PKG_ROOT, "bin/plexer-hook-client.cjs"), "agy-stop"], {
                    env,
                    cwd: tmp,
                })
            ).stdout;
        } finally {
            await new Promise((ok) => server.close(ok));
        }
    };
    assert.equal(await send("short"), "from daemon", "control: a short path works");
    assert.equal(await send("long".repeat(25)), "from daemon");
});

test("git add does not force a full walk", {
    todo: "Any change to the git index makes the drift probe walk the whole tree, even when no file changed.",
}, async (t) => {
    const files = { ".gitignore": "plexer/\n" };
    for (let i = 0; i < 200; i++) files[`src/d${i}/f.js`] = `export const v${i} = ${i};\n`;
    const { repo, out } = tempRepo(t, files);
    initGitCommit(repo);
    await buildGraph(repo, { graphOnly: true });

    let reads = 0;
    const original = fs.readdirSync;
    fs.readdirSync = (...args) => {
        reads++;
        return original(...args);
    };
    syncBuiltinESMExports();
    cleanup(t, () => {
        fs.readdirSync = original;
        syncBuiltinESMExports();
    });
    const probe = () => {
        reads = 0;
        return { drift: probeDrift(repo, out), reads };
    };

    write(repo, { "src/d0/f.js": "export const v0 = 100;\n" });
    const edited = probe();
    assert.deepEqual(edited.drift.changed, ["src/d0/f.js"], "control: the edit is seen");
    assert.equal(edited.reads, 0, "control: an edit needs no directory reads");

    assert.equal((await run("git", ["add", "."], { cwd: repo })).status, 0, "control: git add works");
    const staged = probe();
    assert.deepEqual(staged.drift.changed, ["src/d0/f.js"], "control: staging does not change the drift");
    assert.ok(staged.reads < 20, `git add caused ${staged.reads} directory reads`);
});

test("an auto-started daemon keeps the idle timeout setting", {
    skip,
    todo: "PLEXER_DAEMON_IDLE_MS and PLEXER_NO_WATCH are removed from the environment of an auto-started daemon.",
}, async (t) => {
    const { tmp, repo } = tempRepo(t, { "a.js": "export const a = 1;\n" });
    const envFor = (sock) => ({
        ...process.env,
        PLEXER_NO_DAEMON: "0",
        PLEXER_DAEMON_SOCK: sock,
        PLEXER_DAEMON_IDLE_MS: "300",
    });
    const stopsWhenIdle = async (sock) => {
        assert.ok(await waitFor(() => existsSync(sock)), "control: the daemon starts");
        return waitFor(() => !existsSync(sock), 2500);
    };

    const directSock = join(tmp, "direct.sock");
    const direct = spawn(process.execPath, [CLI, "_daemon"], { env: envFor(directSock), stdio: "ignore" });
    cleanup(t, () => direct.kill());
    assert.ok(await stopsWhenIdle(directSock), "control: a daemon given the setting stops when idle");

    const autoSock = join(tmp, "auto.sock");
    cleanup(t, async () => {
        await ipc.sendRpc(autoSock, { id: 9, type: "shutdown" }).catch(() => null);
        await ipc.waitForSocketTeardown(autoSock, 2000);
    });
    await run(process.execPath, [CLI, "status"], { cwd: repo, env: envFor(autoSock) });
    assert.ok(await stopsWhenIdle(autoSock), "the auto-started daemon ignored the setting");
});

test("a query during a rebuild is fresh or names the stale file", {
    skip,
    todo: "A daemon query during a rebuild answers from the old graph and does not say which files are stale.",
}, async (t) => {
    const { repo, out, sock } = tempRepo(t, { "src/bill.js": "export function total() { return 0; }\n" });
    await buildGraph(repo);
    const { query } = await inProcessDaemon(t, repo, sock);
    assert.doesNotMatch(
        await query("explore", "total of invoiceSum"),
        /function invoiceSum/,
        "control: the function does not exist yet",
    );

    const cache = join(out, ".cache");
    const token = acquireLockIn(cache);
    assert.ok(token, "control: the rebuild lock is held");
    let during;
    try {
        write(repo, { "src/bill.js": "export function invoiceSum() { return 1; }\n" });
        await new Promise((r) => setTimeout(r, 400));
        during = await query("explore", "total of invoiceSum");
    } finally {
        releaseLockIn(cache, process.pid, token);
    }
    assert.ok(
        await waitFor(async () => /function invoiceSum/.test(await query("explore", "total of invoiceSum"))),
        "control: the function is found after the rebuild",
    );

    if (!/function invoiceSum/.test(during))
        assert.match(during, /src\/bill\.js.*(?:changed|stale)|(?:changed|stale).*src\/bill\.js/i);
});

test("the hook runner skips a native shim built from older source", {
    skip,
    todo: "plexer-hook-run.sh never checks the shim hash, so it runs an outdated shim that bin/plexer rejects.",
}, async (t) => {
    const { tmp, repo: pkg } = tempRepo(t, {
        "package.json": "{}\n",
        "src/native/plexer-shim.c": "/* v1 */\n",
        "bin/plexer.js": "console.log('node');\n",
        "bin/plexer-hook-client.cjs": "console.log('node');\n",
    });
    for (const name of ["plexer", "plexer-hook-run.sh"])
        copyFileSync(join(PKG_ROOT, "bin", name), join(pkg, "bin", name));
    const shim = join(tmp, "cache/plexer/bin/plexer-shim");
    write(tmp, {
        "cache/plexer/bin/plexer-shim": "#!/bin/sh\necho shim\n",
        "cache/plexer/bin/plexer-shim.sha256": `${computeShimHash(pkg)}\n`,
    });
    chmodSync(shim, 0o755);
    const env = {
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: tmp,
        XDG_CACHE_HOME: join(tmp, "cache"),
        PLEXER_HOOK_NO_BUN: "1",
    };
    const cli = async () => (await run("sh", [join(pkg, "bin/plexer"), "status"], { env })).stdout.trim();
    const hook = async () =>
        (
            await run(
                "sh",
                [join(pkg, "bin/plexer-hook-run.sh"), join(pkg, "bin/plexer-hook-client.cjs"), "agy-stop"],
                { env },
            )
        ).stdout.trim();

    assert.deepEqual([await cli(), await hook()], ["shim", "shim"], "control: both use a current shim");
    write(pkg, { "src/native/plexer-shim.c": "/* v2 */\n" });
    assert.equal(await cli(), "node", "control: bin/plexer rejects the outdated shim");
    assert.equal(await hook(), "node");
});

test("a warm CLI request does not stat the whole package", {
    skip,
    todo: "Every CLI request sent to a running daemon stats every file in the package to compute a code stamp.",
}, async (t) => {
    const { tmp, repo, sock } = tempRepo(t, { "src/tax.js": "export function estimateTax(x) { return x; }\n" });
    await buildGraph(repo);
    await inProcessDaemon(t, repo, sock);
    const counter = join(tmp, "count.cjs"),
        result = join(tmp, "count.txt");
    writeFileSync(
        counter,
        `const fs = require('node:fs');
const stat = fs.statSync, seen = new Set();
fs.statSync = (p, ...rest) => { if (String(p).startsWith(${JSON.stringify(PKG_ROOT)})) seen.add(String(p)); return stat(p, ...rest); };
process.on('exit', () => fs.writeFileSync(${JSON.stringify(result)}, String(seen.size)));
`,
    );
    const packageFiles = ["bin", "src", "grammars"]
        .flatMap((dir) => readdirSync(join(PKG_ROOT, dir), { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile()).length;
    assert.ok(packageFiles > 100, "control: the package has many files");
    const env = { ...process.env, PLEXER_NO_DAEMON: "0", PLEXER_DAEMON_SOCK: sock };
    const res = await run(process.execPath, ["--require", counter, CLI, "read", "--skeleton", "src/tax.js"], {
        cwd: repo,
        env,
    });
    assert.match(res.stdout, /estimateTax/, "control: the request is answered");
    const stats = Number(readFileSync(result, "utf8"));
    assert.ok(stats < packageFiles / 2, `one request checked ${stats} paths; the package has ${packageFiles} files`);
});
