import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createBackgroundRefreshRunner, startDaemon } from "../../src/daemon/plexerd.js";
import { buildGraph } from "../../src/graph/build.js";
import { isClean, probeDrift } from "../../src/graph/fingerprint.js";
import { ensureFreshGraph } from "../../src/graph/refresh.js";
import { refreshWorkspaceDirs } from "../../src/hooks/prompt/refresh.js";
import { handleSessionStartHook } from "../../src/hooks/engine/prompt.js";
import { closeSqliteStores, getSqliteMeta, openSqliteStore, setSqliteMeta } from "../../src/storage/sqlite-store.js";
import { sendDaemonRpc } from "../../src/util/socket-path.js";

async function indexedRepo(t) {
    const tmp = mkdtempSync(join(tmpdir(), "plexer-refresh-"));
    const repo = join(tmp, "repo");
    t.after(() => {
        closeSqliteStores();
        rmSync(tmp, { recursive: true, force: true });
    });
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src/tax.js"), "export function estimateTax(x) { return x; }\n");
    await buildGraph(repo);
    return { tmp, repo, out: join(repo, "plexer") };
}

const markOutdated = (out) =>
    setSqliteMeta(openSqliteStore(out, { create: false }), "extractor_stamp", "older-extractor");
const stampOf = (out) => getSqliteMeta(openSqliteStore(out, { create: false }), "extractor_stamp");

/** Answers each job after `delay` ms, and never answers a repo path ending in "hang". */
function fakeWorker(t, delay) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-fake-worker-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const workerPath = join(dir, "worker.mjs");
    writeFileSync(
        workerPath,
        `let queue = Promise.resolve();
process.on('SIGTERM', () => setTimeout(() => process.exit(0), 150));
process.on('message', (m) => { queue = queue.then(() => new Promise((done) => {
    if (m.repoRoot?.endsWith('hang')) return;
    setTimeout(() => { process.send?.({ id: m.id, ok: true, refreshed: { refreshed: true } }); done(); }, ${delay});
})); });
`,
    );
    return workerPath;
}
const fakeRuntime = { sqliteHasGraph: () => true, hasIncompatibleExtractor: () => false };

test("only full builds go to the worker", async (t) => {
    const { repo, out } = await indexedRepo(t);
    const calls = [];
    const coldBuild = async (dir) => {
        calls.push(dir);
        return ensureFreshGraph(dir);
    };

    writeFileSync(join(repo, "src/tax.js"), "export function estimateTax(x) { return x * 2; }\n");
    assert.equal((await ensureFreshGraph(repo, { coldBuild })).refreshed, true);
    assert.deepEqual(calls, [], "an ordinary edit refreshes in place");

    const current = stampOf(out);
    markOutdated(out);
    const busy = await ensureFreshGraph(repo, { coldBuild, lockWaitMs: 0 });
    assert.match(busy.note, /already in flight/);
    assert.deepEqual(calls, [], "a caller that already waited gets the current graph");

    assert.equal((await ensureFreshGraph(repo, { coldBuild })).refreshed, true);
    assert.deepEqual(calls, [repo]);
    assert.equal(stampOf(out), current);
    assert.ok(isClean(probeDrift(repo, out)));
});

test("session start begins an upgrade build without waiting, and the first prompt waits for it", async (t) => {
    const { repo, out } = await indexedRepo(t);
    markOutdated(out);
    let release,
        chain = Promise.resolve(),
        running = 0;
    const gate = new Promise((done) => {
        release = done;
    });
    const opts = {
        captureStdout: true,
        envFlags: {},
        coldBuild: async (dir) => {
            await gate;
            return ensureFreshGraph(dir);
        },
        withRepoLock: (_dir, run) => {
            running++;
            return (chain = chain.then(run).finally(() => {
                running--;
            }));
        },
        hasInFlightRefresh: () => running > 0,
        scheduleRefresh() {},
    };
    let timer;
    const returned = await Promise.race([
        handleSessionStartHook({ cwd: repo, session_id: "upgrade" }, { ...opts, namedDriftBudgetMs: 20_000 }).then(
            () => true,
        ),
        new Promise((done) => {
            timer = setTimeout(() => done(false), 1500);
        }),
    ]);
    clearTimeout(timer);
    assert.ok(returned, "session start must not wait for the build");
    await new Promise((done) => setImmediate(done));
    assert.equal(running, 1, "the build is running after session start returned");

    const prompt = refreshWorkspaceDirs([repo], {
        ...opts,
        prompt: "how does estimateTax work",
        namedDriftBudgetMs: 20_000,
    });
    release();
    assert.ok((await prompt).has(repo));
});

test("the daemon upgrades an outdated index in the worker process", {
    skip: process.platform === "win32" && "POSIX only",
}, async (t) => {
    const { tmp, repo, out } = await indexedRepo(t);
    const current = stampOf(out);
    markOutdated(out);
    const socketPath = join(tmp, "d.sock");
    const children = [];
    const onChild = ({ process: child }) => children.push(child);
    subscribe("child_process", onChild);
    const daemon = await startDaemon({ socketPath, idleTimeoutMs: 15_000 });
    try {
        const res = await sendDaemonRpc(
            socketPath,
            { id: 1, type: "cli", argv: ["read", "--skeleton", "src/tax.js"], cwd: repo },
            { connectTimeoutMs: 1000, rpcTimeoutMs: 30_000 },
        );
        assert.equal(res.ok, true, res.stderr);
        assert.match(res.stdout, /estimateTax/);
        assert.equal(stampOf(out), current);
        assert.ok(
            children.some((c) => c.spawnargs?.some((arg) => arg.endsWith("refresh-worker.js"))),
            "the build must not run on the daemon's own thread",
        );
    } finally {
        unsubscribe("child_process", onChild);
        await daemon.close();
    }
});

test("a locked index still refreshes", async (t) => {
    const runner = createBackgroundRefreshRunner({}, { workerPath: fakeWorker(t, 1) });
    t.after(() => runner.close());
    const locked = {
        sqliteHasGraph: () => true,
        hasIncompatibleExtractor() {
            throw new Error("database is locked");
        },
    };
    assert.equal((await runner.run("/a", locked)).refreshed, true);
});

test("an upgrade build cut short by daemon shutdown can be finished later", async (t) => {
    const { repo, out } = await indexedRepo(t);
    const current = stampOf(out);
    for (let i = 0; i < 400; i++)
        writeFileSync(join(repo, "src", `m${i}.js`), `export function step${i}(x) { return x + ${i}; }\n`);
    markOutdated(out);
    const runner = createBackgroundRefreshRunner({});
    const job = runner.run(repo, fakeRuntime);
    await new Promise((done) => setTimeout(done, 100));
    runner.close();
    assert.match((await job).note, /daemon closing/);
    closeSqliteStores();
    // The worker may still have committed on its way out, so check the index, not who finished it.
    await ensureFreshGraph(repo);
    assert.equal(stampOf(out), current);
    assert.ok(isClean(probeDrift(repo, out)));
});

test("a job waiting its turn does not time out behind a longer one", async (t) => {
    const runner = createBackgroundRefreshRunner({}, { workerPath: fakeWorker(t, 700), jobTimeoutMs: 1300 });
    t.after(() => runner.close());
    // Three jobs take 2.1 s in total, longer than any single job may.
    const results = await Promise.all(["/a", "/b", "/c"].map((dir) => runner.run(dir, fakeRuntime)));
    assert.deepEqual(
        results.map((r) => r.refreshed),
        [true, true, true],
    );
});

test("a stuck worker is replaced, and its late exit leaves the new one alone", async (t) => {
    const runner = createBackgroundRefreshRunner({}, { workerPath: fakeWorker(t, 400), jobTimeoutMs: 1300 });
    t.after(() => runner.close());
    const stuck = await runner.run("/hang", fakeRuntime);
    assert.match(stuck.note, /timed out/);
    assert.equal((await runner.run("/next", fakeRuntime)).refreshed, true);
});
