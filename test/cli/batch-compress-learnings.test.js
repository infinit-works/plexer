import "../helpers/surface-helpers.js";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph } from "../../src/graph/build.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { resolveEdges } from "../helpers/links.js";
import { checkSyntaxDeltaSync } from "../../src/graph/ast-guard.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { explore } from "../../src/graph/explore.js";
import { readSpans } from "../../src/ask/read-spans.js";
import { applyPlexerPatch, applyMultiFilePatch } from "../../src/edit/patch.js";
import { shouldAutoCompressCommand } from "../../src/exec/compress.js";
import { executeDagBatch } from "../../src/cli/dag-batch.js";
import { runCli } from "../../src/cli/cli-main.js";
import { runImpactTests } from "../../src/test-runner/impact-test.js";
import {
    addGraphLearning,
    formatLearningHints,
    listGraphLearnings,
    queryMatchingLearnings,
    removeGraphLearning,
} from "../../src/storage/learnings.js";
import { handleTurn0Hook } from "../../src/hooks/engine/prompt.js";
import { lineAnchorHash } from "../../src/util/spans.js";
import { contextDirFor } from "../../src/util/paths.js";
import { assertCacheTarget, isGeneratedIndex } from "../../src/util/cache-target.js";
import { applyByteEdits, maskCodePreservingLayout, splitTopLevelDelimited } from "../../src/edit/refactor/shared.js";
import { runStructuralRefactor } from "../../src/edit/refactor.js";
import { handleHostPostTool } from "../../src/hooks/engine/post-tool.js";
import { isPureCommentOrWhitespaceEdit } from "../../src/hooks/engine/post-tool/edit-blast.js";

async function withTmpRepo(files, fn) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-v43-"));
    try {
        for (const [rel, content] of Object.entries(files)) {
            const full = join(dir, rel);
            mkdirSync(join(full, ".."), { recursive: true });
            writeFileSync(full, content, "utf8");
        }
        return await fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

async function runCliCaptured(cwd, args) {
    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    await runCli(["node", "plexer", "--no-daemon", ...args], {
        cwd,
        writeOut: (s) => {
            stdout += s;
        },
        writeErr: (s) => {
            stderr += s;
        },
        exit: (c) => {
            exitCode = c;
        },
    });
    return { stdout, stderr, exitCode };
}

test("Wave 1A: executeDagBatch runs ready read-only steps in parallel waves and isolates mutating steps", async () => {
    const active = { count: 0, maxConcurrent: 0 };
    const order = [];
    const steps = [
        { id: "r1", cmd: "read a.js:L1-L5", argv: ["read", "a.js:L1-L5"], after: [], on: "ok" },
        { id: "r2", cmd: "read b.js:L1-L5", argv: ["read", "b.js:L1-L5"], after: [], on: "ok" },
        { id: "r3", cmd: "grep foo", argv: ["grep", "foo"], after: [], on: "ok" },
        { id: "m1", cmd: "patch a.js:L1", argv: ["patch", "a.js:L1"], after: ["r1", "r2"], on: "ok" },
        { id: "r4", cmd: "read --skeleton a.js", argv: ["read", "--skeleton", "a.js"], after: ["m1"], on: "ok" },
    ];
    let mutatingOverlap = false;
    const res = await executeDagBatch(steps, async (argv) => {
        active.count++;
        if (active.count > active.maxConcurrent) active.maxConcurrent = active.count;
        if (argv[0] === "patch" && active.count > 1) mutatingOverlap = true;
        order.push(`start:${argv[0]}`);
        await new Promise((r) => setTimeout(r, 35));
        active.count--;
        order.push(`end:${argv[0]}`);
        return { stdout: `out:${argv.join(" ")}`, stderr: "", exitCode: 0 };
    });
    assert.equal(res.ok, true);
    assert.equal(res.ran, 5);
    assert.ok(active.maxConcurrent >= 2, `expected parallel read wave, got maxConcurrent=${active.maxConcurrent}`);
    assert.equal(mutatingOverlap, false, "mutating step must run in an isolated serial wave");
    const outLines = res.output.split("\n").filter((l) => l.startsWith("out:"));
    assert.deepEqual(outLines, [
        "out:read a.js:L1-L5",
        "out:read b.js:L1-L5",
        "out:grep foo",
        "out:patch a.js:L1",
        "out:read --skeleton a.js",
    ]);
});

test("Wave 1B: shouldAutoCompressCommand allows noisy passthrough pipes while preserving bounded pipes and git diff", () => {
    assert.equal(shouldAutoCompressCommand("npm test | cat"), true);
    assert.equal(shouldAutoCompressCommand("npm test | tail -n 120"), true);
    assert.equal(shouldAutoCompressCommand("npm test | head -n 100"), true);
    assert.equal(shouldAutoCompressCommand("npm test | tail -n 20"), false);
    assert.equal(shouldAutoCompressCommand("npm test | head -n 40"), false);
    assert.equal(shouldAutoCompressCommand("git diff"), false);
    assert.equal(shouldAutoCompressCommand("npm test | grep FAIL | wc -l"), false);
});

test("Wave 1B: runImpactTests finishes promptly when a child spawns an orphan process holding stdout open", async () => {
    await withTmpRepo(
        {
            "src/app.js": "export const ok = 1;\n",
            "test/orphan.test.js":
                "import { spawn } from 'node:child_process';\nconst c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'inherit' });\nc.unref();\nconsole.log('done-fast');\n",
        },
        async (dir) => {
            const t0 = Date.now();
            const res = await runImpactTests(dir, {
                files: ["test/orphan.test.js"],
                command: `${process.execPath} test/orphan.test.js`,
                timeoutMs: 5000,
            });
            const elapsed = Date.now() - t0;
            assert.equal(res.ok, true);
            assert.ok(elapsed < 2500, `expected orphan-pipe grace cleanup < 2.5s, took ${elapsed}ms`);
        },
    );
});

test("Wave 1C: opt-in --hashes emits 2-hex anchors (0 extra tokens by default) and patch verifies line hashes & CAS", async () => {
    await withTmpRepo(
        {
            "src/math.js": "export function add(a, b) {\n    return a + b;\n}\n",
        },
        async (dir) => {
            await buildGraph(dir, { quiet: true });
            const defRead = readSpans(dir, ["src/math.js:L1-L3"]);
            assert.match(defRead.blocks[0].code, /^1: export function add/m);
            assert.doesNotMatch(defRead.blocks[0].code, /^1#[0-9a-f]{2}:/m);

            const hashRead = readSpans(dir, ["src/math.js:L1-L3"], { hashes: true });
            const h2 = lineAnchorHash("    return a + b;");
            assert.match(hashRead.blocks[0].code, new RegExp(`^2#${h2}:     return a \\+ b;$`, "m"));

            // Stale hash rejected with hashMismatch
            const badHash = h2 === "00" ? "ff" : "00";
            const staleRes = await applyPlexerPatch(dir, `src/math.js:L2#${badHash}`, { body: "    return a - b;" });
            assert.equal(staleRes.ok, false);
            assert.equal(staleRes.hashMismatch, true);

            // Matching hash succeeds
            const okRes = await applyPlexerPatch(dir, `src/math.js:L2#${h2}`, { body: "    return a * b;" });
            assert.equal(okRes.ok, true);
            assert.match(readFileSync(join(dir, "src/math.js"), "utf8"), /return a \* b;/);

            // CAS conflict guard catches concurrent external mutation before commit
            const casLspPool = {
                runDiagnostics: async () => {
                    writeFileSync(
                        join(dir, "src/math.js"),
                        "export function add(a, b) {\n    return 999;\n}\n",
                        "utf8",
                    );
                    return { source: "mock", diagnostics: [] };
                },
                notifyFileChanged: () => ({ warm: false }),
            };
            const casRes = await applyPlexerPatch(dir, "src/math.js:L2", {
                body: "    return a + b + 1;",
                lspPool: casLspPool,
                lsp: true,
            });
            assert.equal(casRes.ok, false);
            assert.equal(casRes.conflict, true);
            assert.match(readFileSync(join(dir, "src/math.js"), "utf8"), /return 999;/);

            // Multi-file patch rejects stale hash atomically without writing any file
            writeFileSync(join(dir, "src/other.js"), "export const x = 1;\n", "utf8");
            const multiRes = await applyMultiFilePatch(dir, [
                { target: "src/other.js:L1", body: "export const x = 2;" },
                { target: `src/math.js:L2#${badHash}`, body: "    return 0;" },
            ]);
            assert.equal(multiRes.ok, false);
            assert.equal(readFileSync(join(dir, "src/other.js"), "utf8"), "export const x = 1;\n");
        },
    );
});

test("Wave 1D: a prompt that matches nothing gets no context, however large the repo is", async () => {
    const manyFiles = {};
    for (let i = 0; i < 55; i++) {
        manyFiles[`src/mod${String(i).padStart(2, "0")}/worker.js`] =
            `export function runTask${i}(x) { return x + ${i}; }\n`;
    }
    await withTmpRepo(manyFiles, async (dir) => {
        await buildGraph(dir, { quiet: true });
        // Non-code / conversational prompt -> 0B
        const ncOut = await handleTurn0Hook(
            "claude",
            {
                cwd: dir,
                prompt: "Thanks, looks great! Can you summarize what you did in two sentences?",
            },
            { returnPayload: true, out: () => {}, sessionStore: new Map() },
        );
        assert.equal(String(ncOut || "").trim(), "");

        // Technical prompt with 0 lexical matches on >=50-file repo -> nothing
        const techOut = await handleTurn0Hook(
            "claude",
            {
                cwd: dir,
                prompt: "Investigate the architecture and design a new distributed rate limiter subsystem across the codebase modules.",
            },
            { returnPayload: true, out: () => {}, sessionStore: new Map() },
        );
        assert.equal(String(techOut || "").trim(), "");
    });
});

test("Wave 2A: resolveEdges monotonically upgrades confidence and ast-guard rejects error-fingerprint replacement", async () => {
    const nodes = [
        { id: "src/a.js", path: "src/a.js", name: "a.js", kind: "file", span: "L1-L10", exported: false },
        { id: "src/a.js#caller", path: "src/a.js", name: "caller", kind: "function", span: "L1-L10", exported: true },
        { id: "src/b.js", path: "src/b.js", name: "b.js", kind: "file", span: "L1-L5", exported: false },
        { id: "src/b.js#target", path: "src/b.js", name: "target", kind: "function", span: "L1-L5", exported: true },
    ];
    // The same link first by its name only, then through an import, and by its name again.
    const resolved = resolveEdges(nodes, [
        { source: "src/a.js#caller", file: "src/a.js", relation: "calls", name: "target", line: 2 },
        { source: "src/a.js#caller", file: "src/a.js", relation: "calls", name: "target", viaAlias: "./b.js", line: 3 },
        { source: "src/a.js#caller", file: "src/a.js", relation: "calls", name: "target", line: 4 },
    ]);
    const callEdge = resolved.find(
        (e) => e.source === "src/a.js#caller" && e.target === "src/b.js#target" && e.relation === "calls",
    );
    assert.ok(callEdge, "expected resolved call edge");
    assert.equal(callEdge.confidence, "extracted");
    assert.deepEqual(callEdge.sites, [2, 3, 4]);

    await warmGrammars(["src/test.js"]);
    const beforeBroken = "export function a() {\n  const x = (1 + ;\n  return 1;\n}\n";
    const afterDifferentBroken = "export function a() {\n  return 1;\n}\nexport function b( {\n  return 2;\n}\n";
    const delta = checkSyntaxDeltaSync("src/test.js", beforeBroken, afterDifferentBroken);
    assert.equal(delta.ok, false, "replacing one syntax error with a new different error must fail");
    assert.ok((delta.newErrors ?? 0) >= 1);
});

test("Wave 2B: extracts event-bus/Roblox channel edges and SQL/ORM schema-to-query edges", async () => {
    await withTmpRepo(
        {
            "src/bus/publisher.js": "export function notify(bus, user) {\n  bus.emit('user:updated', user);\n}\n",
            "src/bus/listener.js":
                "export function subscribe(bus) {\n  bus.on('user:updated', (u) => console.log(u));\n}\n",
            "src/roblox/client.luau":
                "local ReplicatedStorage = game:GetService('ReplicatedStorage')\nReplicatedStorage.PurchaseItem:FireServer(123)\n",
            "src/roblox/server.luau":
                "local ReplicatedStorage = game:GetService('ReplicatedStorage')\nReplicatedStorage.PurchaseItem.OnServerEvent:Connect(function(plr, id) end)\n",
            "db/schema.sql":
                "CREATE TABLE billing_invoices (\n  id INTEGER PRIMARY KEY,\n  total_cents INTEGER NOT NULL\n);\n",
            "src/db/queries.js":
                "export function loadInvoices(db) {\n  return db.all('SELECT id, total_cents FROM billing_invoices WHERE total_cents > 0');\n}\n",
        },
        async (dir) => {
            await buildGraph(dir, { quiet: true });
            const graph = loadGraphCached(contextDirFor(dir));
            const hasEdge = (src, tgt, rel) =>
                graph.edges.some((e) => e.source === src && e.target === tgt && e.relation === rel);
            assert.equal(
                hasEdge("src/bus/publisher.js", "src/bus/listener.js", "mount_link"),
                true,
                "expected event_channel mount_link",
            );
            assert.equal(
                hasEdge("src/roblox/client.luau", "src/roblox/server.luau", "mount_link"),
                true,
                "expected Roblox RemoteEvent mount_link",
            );
            assert.equal(
                hasEdge("src/db/queries.js", "db/schema.sql", "schema_link"),
                true,
                "expected SQL schema_link",
            );
        },
    );
});

test("Wave 2C: local SQLite graph-anchored learnings CRUD, CLI, explore & Turn-0 injection (0B unrelated)", async () => {
    await withTmpRepo(
        {
            "src/auth/tokens.js": "export function refreshAuthToken(userId) {\n  return `tok_${userId}`;\n}\n",
            "src/billing/calc.js": "export function computeTax(amount) {\n  return amount * 0.1;\n}\n",
        },
        async (dir) => {
            await buildGraph(dir, { quiet: true });
            const outDir = contextDirFor(dir);

            // CLI add + list
            const addCli = await runCliCaptured(dir, [
                "learn",
                "add",
                "Always rotate signing key before revoking refresh tokens",
                "--file",
                "src/auth/tokens.js",
                "--symbol",
                "refreshAuthToken",
                "--kind",
                "invariant",
            ]);
            assert.equal(addCli.exitCode, 0, addCli.stderr);
            assert.match(addCli.stdout, /saved learning #1/);

            const listCli = await runCliCaptured(dir, ["learn", "list", "--json"]);
            assert.equal(listCli.exitCode, 0);
            const listed = JSON.parse(listCli.stdout).learnings;
            assert.equal(listed.length, 1);
            assert.equal(listed[0].symbol, "refreshAuthToken");

            // The answer for this symbol has ## Learnings; another symbol's answer omits it completely
            const authPack = explore(dir, "src/auth/tokens.js:refreshAuthToken");
            assert.equal(authPack.text.match(/Always rotate/g)?.length, 1);
            assert.match(authPack.text, /## Learnings/);
            assert.match(authPack.text, /Always rotate signing key/);

            const billingPack = explore(dir, "src/billing/calc.js:computeTax");
            assert.doesNotMatch(billingPack.text, /## Learnings/);

            // Turn-0 injects learning ONLY on matching prompt
            const authTurn0 = await handleTurn0Hook(
                "claude",
                {
                    cwd: dir,
                    prompt: "Update refreshAuthToken in src/auth/tokens.js to accept a TTL parameter",
                },
                { returnPayload: true, out: () => {}, sessionStore: new Map() },
            );
            assert.match(
                String(authTurn0 || ""),
                /\[plexer note · src\/auth\/tokens\.js:refreshAuthToken \(invariant\)\]/,
            );

            const billingTurn0 = await handleTurn0Hook(
                "claude",
                {
                    cwd: dir,
                    prompt: "Update computeTax in src/billing/calc.js to round to cents",
                },
                { returnPayload: true, out: () => {}, sessionStore: new Map() },
            );
            assert.doesNotMatch(String(billingTurn0 || ""), /\[plexer note/);

            // Programmatic CRUD + remove
            const matched = queryMatchingLearnings(outDir, {
                files: ["src/auth/tokens.js"],
                symbols: ["refreshAuthToken"],
            });
            assert.equal(matched.length, 1);
            assert.match(formatLearningHints(matched), /Always rotate signing key/);
            const rmCli = await runCliCaptured(dir, ["learn", "remove", String(listed[0].id)]);
            assert.equal(rmCli.exitCode, 0);
            assert.equal(listGraphLearnings(outDir).length, 0);
            assert.equal(addGraphLearning(outDir, { note: "" }).ok, false);
            assert.equal(removeGraphLearning(outDir, 9999).removed, 0);
        },
    );
});

test("Wave 3: split module facades and shared utility hubs preserve contracts", async () => {
    assert.equal(typeof runStructuralRefactor, "function");
    assert.equal(typeof handleHostPostTool, "function");
    assert.equal(typeof isPureCommentOrWhitespaceEdit, "function");

    // Hub coverage: refactor/shared.js & util/cache-target.js
    assert.equal(applyByteEdits("hello world", [{ start: 6, end: 11, replacement: "plexer" }]), "hello plexer");
    assert.deepEqual(
        splitTopLevelDelimited("a, fn(b, c), d").map((s) => s.raw),
        ["a", "fn(b, c)", "d"],
    );
    assert.equal(maskCodePreservingLayout("const s = 'abc'; // comment\n", "js").includes("abc"), false);

    await withTmpRepo(
        {
            ".plexer/INDEX.md": "# plexer — repo map\n",
        },
        async (dir) => {
            const idxPath = join(dir, ".plexer", "INDEX.md");
            assert.equal(isGeneratedIndex(idxPath), true);
            assert.equal(assertCacheTarget(dir, join(dir, ".plexer")), true);
        },
    );
});
