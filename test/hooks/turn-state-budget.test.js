import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readSpans } from "../../src/ask/read-spans.js";
import { explore } from "../../src/graph/explore.js";
import { buildGraph } from "../../src/graph/build.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { ensureFreshGraph } from "../../src/graph/refresh.js";
import { isClean, probeDrift } from "../../src/graph/fingerprint.js";
import { acquireLockIn, releaseLockIn } from "../../src/util/state.js";
import { buildPlanExecutionHandoff } from "../../src/hooks/agy/plan-handoff.js";
import { handleAgyPreTool } from "../../src/hooks/adapters/agy.js";
import {
    formatWorkingSetAnchor,
    recordWorkingSetCheck,
    recordWorkingSetEdit,
} from "../../src/hooks/agy/working-set.js";
import { appendPendingAdvisory, editedFilePaths } from "../../src/hooks/engine/post-tool/edit-blast.js";
import { handleHostPreTool, handleTurn0Hook } from "../../src/hooks/adapters/claude.js";
import { handleAgyPostTool, handleHostPostTool } from "../../src/hooks/engine/post-tool.js";
import { handleAgyPreInvocation } from "../../src/hooks/engine/agy-prompt.js";
import { refreshWorkspaceDirs } from "../../src/hooks/prompt/refresh.js";
import { agySessionPath, emptyAgySession, readAgySession, resetSessionForCompaction } from "../../src/util/session.js";
import { closeSqliteStores, getSqliteMeta, openSqliteStore, setSqliteMeta } from "../../src/storage/sqlite-store.js";
import { registerCleanRepoChecker } from "../../src/util/read-cache.js";
import { stampSeenMtime } from "../../src/util/spans.js";

function fixture(t) {
    const repo = mkdtempSync(join(tmpdir(), "plexer-turn-"));
    t.after(() => {
        closeSqliteStores();
        rmSync(repo, { recursive: true, force: true });
    });
    mkdirSync(join(repo, "src"));
    return repo;
}

test("an extractor change invalidates the shared graph even with a matching sidecar", async (t) => {
    const repo = fixture(t);
    const out = join(repo, "plexer");
    writeFileSync(join(repo, "src/tax.js"), "export function estimateTax(x) { return x; }\n");
    await buildGraph(repo);
    const store = openSqliteStore(out, { create: false });
    const stamp = getSqliteMeta(store, "extractor_stamp");
    assert.ok(stamp);
    setSqliteMeta(store, "extractor_stamp", "older-extractor");
    assert.equal(probeDrift(repo, out), null);
    const verified = await refreshWorkspaceDirs([repo], { inlineRefreshBudgetMs: 5000 });
    assert.ok(verified.has(repo));
    assert.equal(getSqliteMeta(openSqliteStore(out, { create: false }), "extractor_stamp"), stamp);
    assert.ok(isClean(probeDrift(repo, out)));
});

test("a lost fingerprint during lock contention forces a fresh file walk", async (t) => {
    const repo = fixture(t);
    const out = join(repo, "plexer"),
        cache = join(out, ".cache");
    const file = join(repo, "src/billing.js");
    writeFileSync(file, "export function subtotal() { return 1; }\n");
    await buildGraph(repo);
    writeFileSync(file, "export function subtotal() { return 1000; }\n");
    assert.ok(acquireLockIn(cache));
    const refresh = ensureFreshGraph(repo);
    try {
        const fp = readdirSync(cache).find((f) => f.startsWith("fingerprint") && f.endsWith(".json"));
        renameSync(join(cache, fp), join(cache, "retired"));
        writeFileSync(join(repo, "src/added.js"), "export function additionalEntry() { return true; }\n");
    } finally {
        releaseLockIn(cache);
    }
    assert.equal((await refresh).refreshed, true);
    assert.ok(loadGraphCached(out).nodes.some((node) => node.name === "additionalEntry"));
    assert.ok(isClean(probeDrift(repo, out)));
});

test("a concurrent graph refresh can finish before the prompt acquires the lock", async (t) => {
    const repo = fixture(t);
    const file = join(repo, "src", "billing.js");
    writeFileSync(file, "export function subtotal() { return 1; }\n");
    await buildGraph(repo);
    writeFileSync(file, "// moved\nexport function subtotal() { return 2; }\n");
    const opts = {
        inlineRefreshBudgetMs: 5000,
        withRepoLock: async (root, run) => {
            await buildGraph(root);
            return run();
        },
    };
    assert.ok((await refreshWorkspaceDirs([repo], opts)).has(repo));

    // A clean drift probe must verify the repo even if an unrelated background refresh is marked in flight.
    const cleanWhileInFlight = await refreshWorkspaceDirs([repo], {
        hasInFlightRefresh: () => true,
        scheduleRefresh() {},
    });
    assert.equal(cleanWhileInFlight.has(repo), true);

    writeFileSync(file, "// moved again\n\nexport function subtotal() { return 3; }\n");
    for (const result of [{ refreshed: false }, { refreshed: false, note: "busy" }, { timedOut: true }]) {
        const verified = await refreshWorkspaceDirs([repo], {
            withRepoLock: () => result,
            scheduleRefresh() {},
        });
        assert.equal(verified.has(repo), false);
    }
});

test("same-size replacements with restored timestamps are what explore prints in a warm session", async (t) => {
    const repo = fixture(t);
    const key = "src/quota.js";
    const replace = (name, text) => {
        const tmp = join(repo, "replacement.tmp");
        writeFileSync(tmp, text);
        utimesSync(tmp, 1700000000, 1700000000);
        renameSync(tmp, join(repo, name));
    };
    const source = (limit) => `export function normalizeQuota(value) { return Math.min(value, ${limit}); }\n`;
    replace(key, source(41));
    await buildGraph(repo);
    const shown = () => explore(repo, "normalizeQuota").text;
    assert.match(shown(), /Math\.min\(value, 41\)/);
    // Simulate an edit before the watcher delivers its change event.
    registerCleanRepoChecker(() => true);
    t.after(() => registerCleanRepoChecker(null));
    replace(key, source(93));
    assert.match(shown(), /Math\.min\(value, 93\)/);
});

test("one unseen line survives span deduplication, direct reads and plan handoff", async (t) => {
    const repo = fixture(t);
    const key = "src/limits.js",
        pointer = key + ":L1-L20";
    const lines = Array.from({ length: 20 }, (_, i) => `export const limit${i} = ${i};`);
    writeFileSync(join(repo, key), lines.join("\n") + "\n");
    await buildGraph(repo);
    const state = {
        seenSpans: {
            [key]: [
                [1, 9],
                [11, 20],
            ],
        },
        injectedPointers: [pointer],
    };
    stampSeenMtime(state, key, [repo]);
    const block = readSpans(repo, [pointer], { seenSpans: state.seenSpans, allowSeenStub: true }).blocks[0];
    assert.match(block.code, /limit9 = 9/);
    const handoff = buildPlanExecutionHandoff([repo], "Update `src/limits.js:L1-L20`.", state);
    assert.match(handoff?.text, /limit9 = 9/);
    state.seenSpans[key] = [[1, 20]];
    assert.equal(
        readSpans(repo, [pointer], { seenSpans: state.seenSpans, allowSeenStub: true }).blocks[0].alreadySeen,
        true,
    );
});

test("Codex reuses a spaced path until an external edit changes its source", async (t) => {
    const repo = fixture(t);
    const key = "src/billing page.js";
    const write = (value) =>
        writeFileSync(join(repo, key), "export function computeInvoiceTotal(x) { return x * " + value + "; }\n");
    write(2);
    await buildGraph(repo);
    const opts = { sessionStore: new Map(), captureStdout: true };
    const ask = (verb) =>
        handleTurn0Hook(
            "codex",
            { cwd: repo, session_id: "repeat", prompt: verb + " computeInvoiceTotal in `src/billing page.js`." },
            opts,
        );
    const initial = await ask("Explain");
    assert.match(initial, /return x \* 2/);
    assert.doesNotMatch(initial, /billing page\.js\(L1-/);
    assert.deepEqual(opts.sessionStore.get("repeat").seenSpans, { [key]: [[1, 1]] });
    assert.doesNotMatch((await ask("Check")) || "", /return x/);
    write(333);
    assert.match(await ask("Update"), /return x \* 333/);
});

test("Codex emits a hit without saving its body and clears it on the next turn", async (t) => {
    const repo = fixture(t);
    writeFileSync(join(repo, "src/billing.js"), "export function computeInvoiceTotal(x) { return x * 2; }\n");
    await buildGraph(repo);
    const opts = { sessionStore: new Map(), captureStdout: true };
    const input = { cwd: repo, session_id: "codex-turn" };
    const out = await handleTurn0Hook(
        "codex",
        { ...input, prompt: "Fix computeInvoiceTotal in src/billing.js to double the subtotal." },
        opts,
    );
    assert.match(out, /computeInvoiceTotal/);
    const state = opts.sessionStore.get(input.session_id);
    assert.equal(state.turn0Matched, true);
    await handleTurn0Hook("codex", { ...input, prompt: "thanks" }, opts);
    assert.equal(state.turn0Matched, false);
    assert.deepEqual(state.turn0SeenKeys, []);
});

test("Codex short follow-ups retain failures and pending checks without replaying source", async (t) => {
    const repo = fixture(t);
    writeFileSync(join(repo, "src/billing.js"), "export function computeInvoiceTotal(x) { return x * 2; }\n");
    await buildGraph(repo);
    const opts = { sessionStore: new Map(), captureStdout: true };
    const input = { cwd: repo, session_id: "codex-focus" };
    const ask = (prompt) => handleTurn0Hook("codex", { ...input, prompt }, opts);
    await ask("Fix computeInvoiceTotal in src/billing.js to double the subtotal.");
    const state = opts.sessionStore.get(input.session_id);
    recordWorkingSetCheck(state, "npm test -- --token private-value", 1);
    recordWorkingSetCheck(state, "npm run lint", 0);
    state.pendingContractChecks = [{ file: "src/consumer.js", message: "private-value" }];
    resetSessionForCompaction(state);
    const out = await ask("Fix the other one too.");
    assert.equal(out.split("[plexer working-set]").length, 2);
    assert.match(out, /verify: src\/consumer\.js.*unresolved: npm test/);
    assert.doesNotMatch(out, /private-value|double the subtotal|return x/);
    assert.doesNotMatch(JSON.stringify(state.workingSet), /private-value|double the subtotal|return x/);
    recordWorkingSetCheck(state, "npm test -- --token private-value", 0);
    state.pendingContractChecks = [];
    assert.doesNotMatch(await ask("Continue"), /unresolved|verify:/);
    assert.doesNotMatch(await ask("thanks"), /working-set/);
    assert.doesNotMatch(await ask("Do not read any repository files. Continue."), /working-set/);
    const other = fixture(t);
    writeFileSync(join(other, "src/other.js"), "export const other = 2;\n");
    await buildGraph(other);
    state.pendingContractChecks = [{ root: repo, file: "src/consumer.js" }];
    state.pendingAdvisory = "Check old billing files";
    const switched = await handleTurn0Hook("codex", { ...input, cwd: other, prompt: "continue" }, opts);
    assert.doesNotMatch(switched, /consumer|computeInvoiceTotal|billing/);
    assert.equal(state.pendingContractChecks.length, 1);
});

test("Antigravity deduplicates a repeated prompt across processes without persisting the request", async (t) => {
    const repo = fixture(t);
    writeFileSync(join(repo, "src/billing.js"), "export function computeInvoiceTotal(x) { return x * 2; }\n");
    await buildGraph(repo);
    const sid = `agy-focus-${process.pid}-${Date.now()}`;
    t.after(() => rmSync(agySessionPath(sid), { force: true }));
    const ask = (prompt) =>
        handleAgyPreInvocation(
            { conversationId: sid, workspacePaths: [repo], cwd: repo, prompt },
            { captureStdout: true },
        );
    const first = "Fix computeInvoiceTotal in src/billing.js and preserve the private-marker.";
    assert.match(await ask(first), /computeInvoiceTotal/);
    assert.doesNotMatch(JSON.stringify(readAgySession(sid)), /private-marker/);
    assert.equal(await ask(first), "{}\n");
});

test("failed reads leave the requested file available to retry without losing other files", async (t) => {
    const repo = fixture(t);
    const path = join(repo, "src/fees.js");
    writeFileSync(path, "export function estimateFee() {}\n" + "// a line of code\n".repeat(180));
    await buildGraph(repo);
    for (const agy of [false, true]) {
        const pre = agy ? handleAgyPreTool : (...args) => handleHostPreTool("codex", ...args);
        const post = agy ? handleAgyPostTool : (...args) => handleHostPostTool("codex", ...args);
        const opts = { captureStdout: true, sessionStore: new Map() };
        const input = agy
            ? { workspacePaths: [repo], conversationId: "retry", toolCall: { name: "read_file", args: { Path: path } } }
            : { cwd: repo, session_id: "retry", tool_name: "Read", tool_input: { file_path: "src/fees.js" } };
        await pre(input, opts);
        const state = () => opts.sessionStore.get("retry");
        state().seenSpans["src/other.js"] = [[1, 20]];
        state().blockedReadKeys = ["src/fees.js:unbounded", "src/other.js:unbounded"];
        state().lastWarnedReadKey = "src/fees.js:unbounded";
        await post(
            agy
                ? { ...input, toolCall: { ...input.toolCall, output: { error: "denied" } } }
                : { ...input, tool_response: { isError: true } },
            opts,
        );
        assert.deepEqual(state().blockedReadKeys, ["src/other.js:unbounded"]);
        assert.equal(state().lastWarnedReadKey, null);
        assert.equal(state().seenSpans["src/fees.js"], undefined);
        assert.deepEqual(state().seenSpans["src/other.js"], [[1, 20]]);
        assert.doesNotMatch(await pre(input, opts), /already in context|deny/);
        assert.doesNotMatch(state().pendingAdvisory ?? "", /already in context/);
        await post({ ...input, tool_response: { text: "Process exited with code 1" } }, opts);
        assert.ok(state().seenSpans["src/fees.js"]);
        await post({ ...input, tool_response: { exit_code: 1 } }, opts);
        assert.equal(state().seenSpans["src/fees.js"], undefined);
    }
});

test("an index that could not be checked gives no hint, and refreshes in the background", async (t) => {
    const repo = fixture(t);
    const file = join(repo, "src/printer.js");
    const original = "export function prepareLabel(width) { return width + 1; }\n";
    writeFileSync(file, original);
    await buildGraph(repo);
    for (const run of [(...args) => handleTurn0Hook("codex", ...args), handleAgyPreInvocation]) {
        let scheduled = 0;
        const ask = (prompt = "Explain prepareLabel in src/printer.js.") =>
            run(
                {
                    session_id: "printer",
                    conversationId: "printer",
                    cwd: repo,
                    workspacePaths: [repo],
                    prompt,
                },
                {
                    captureStdout: true,
                    sessionStore: new Map(),
                    probeDrift: () => null,
                    scheduleRefresh() {
                        scheduled++;
                    },
                },
            );
        writeFileSync(file, original);
        assert.doesNotMatch(await ask(), /prepareLabel/);
        assert.equal(scheduled, 1);
        assert.doesNotMatch(await ask("Do not inspect the repo. Explain prepareLabel."), /printer\.js/);
        assert.doesNotMatch(await ask("Explain prepareLabel without reading any repository files."), /printer\.js/);
        assert.equal(scheduled, 1, "no repository probe for a no-read request");
        for (const next of ["export function encodePayload(x) { return false; }", "// prepareLabel\n" + original]) {
            writeFileSync(file, next);
            assert.doesNotMatch(await ask(), /prepareLabel|encodePayload|complete/);
        }
    }
});

test("working-set output prioritizes unresolved checks and bounds multibyte identifiers", () => {
    const state = { pendingContractChecks: [{ file: "src/caller.js" }] };
    recordWorkingSetEdit(state, "src/" + "界".repeat(400));
    const out = formatWorkingSetAnchor(state);
    assert.ok(Buffer.byteLength(out) <= 550);
    assert.match(out, /verify: src\/caller.js/);
    assert.doesNotMatch(out, /�/);
});

test("apply_patch follows moves with spaces and CRLF once per path", () => {
    const patch = [
        "*** Begin Patch",
        "*** Update File: old file.js",
        "*** Move to: new file.js",
        "+*** Move to: ignored.js",
        "*** Update File: new file.js",
        "*** End Patch",
    ].join("\r\n");
    assert.deepEqual(
        editedFilePaths({ tool_input: { patch } }, process.cwd()),
        ["old file.js", "new file.js"].map((path) => join(process.cwd(), path)),
    );
});

test("pending notices keep late diagnostics ahead of long caller summaries", () => {
    const state = emptyAgySession();
    for (let i = 0; i < 60; i++) {
        appendPendingAdvisory(state, "[plexer] post-edit impact for " + i + ".js:\n • calls ← " + "名".repeat(120));
    }
    appendPendingAdvisory(state, "[plexer] syntax guard: broken.js:L1");
    appendPendingAdvisory(state, "⚠ contract break: subtotal");
    appendPendingAdvisory(state, "[plexer lsp] src/billing.js:1 type mismatch");
    assert.ok(Buffer.byteLength(state.pendingAdvisory) <= 3200);
    assert.match(state.pendingAdvisory, /syntax guard: broken/);
    assert.match(state.pendingAdvisory, /contract break: subtotal/);
    assert.match(state.pendingAdvisory, /type mismatch/);
    assert.equal(state.pendingAdvisory.match(/notices omitted/g)?.length, 1);
});

test("one edit shares a graph snapshot between symbol tracking and contract checks", async (t) => {
    const repo = fixture(t);
    const rel = "src/billing.js";
    const file = join(repo, rel);
    writeFileSync(file, "export function subtotal(x) { return x * 2; }\n");
    await buildGraph(repo);
    const sessionStore = new Map();
    let loads = 0;
    const graph = {
        nodes: [{ id: "subtotal", kind: "function", name: "subtotal", path: rel, span: "L1-L1" }],
        edges: [],
    };
    await handleHostPostTool(
        "codex",
        {
            cwd: repo,
            session_id: "one-edit",
            tool_name: "Edit",
            tool_input: { file_path: file, old_string: "return x;", new_string: "return x * 2;", start_line: 1 },
        },
        {
            captureStdout: true,
            sessionStore,
            getGraph() {
                loads++;
                return graph;
            },
        },
    );
    assert.equal(loads, 1);
    assert.deepEqual(sessionStore.get("one-edit").workingSet.symbols, ["subtotal"]);
});

test("Codex checks every patched file even after the reply reaches its byte cap", async (t) => {
    const repo = fixture(t);
    const files = Array.from({ length: 20 }, (_, i) => "src/file" + i + ".js");
    for (const file of files) writeFileSync(join(repo, file), "export const x = 1;\n");
    await buildGraph(repo);
    const patch = files.map((file) => "*** Update File: " + file).join("\n");
    const notified = new Set();
    const lspPool = {
        notifyFileChanged(_repo, file) {
            notified.add(file);
            return { warm: true };
        },
        getCachedDiagnostics(_repo, file) {
            return {
                warm: true,
                diagnostics: [{ file, line: 1, severity: "error", code: "TS2322", message: "界".repeat(100) }],
            };
        },
    };
    const out = await handleHostPostTool(
        "codex",
        { cwd: repo, session_id: "codex-patch", tool_name: "apply_patch", tool_input: { input: patch } },
        { sessionStore: new Map(), captureStdout: true, lspPool },
    );
    assert.deepEqual([...notified], files);
    const text = JSON.parse(out).hookSpecificOutput.additionalContext;
    assert.match(text, /TS2322/);
    assert.match(text, /notices omitted/);
    assert.ok(Buffer.byteLength(text) <= 3200);
});
