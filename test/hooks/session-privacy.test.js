import "../helpers/surface-helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildGraph } from "../../src/graph/build.js";
import { runCli } from "../../src/cli/cli-main.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { handleAgyPostTool } from "../../src/hooks/engine/post-tool.js";
import { recordEditBlastForAgy } from "../../src/hooks/engine/post-tool/edit-blast.js";
import {
    agySessionPath,
    readAgySession,
    writeAgySession,
    readAgySession as readSessionState,
} from "../../src/util/session.js";
import { evaluateSearchAndGatePreTool } from "../../src/hooks/agy/shell-rewrite.js";

const secret = "PRIVATE_SESSION_SENTINEL";

function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-private-"));
    const sid = "private-" + dir.split(/[/\\]/).pop();
    const file = agySessionPath(sid);
    t.after(() => {
        rmSync(file, { force: true });
        rmSync(dir, { recursive: true, force: true });
    });
    return { dir, sid, file, disk: () => readFileSync(file, "utf8") };
}

test("session-bound CLI reads retain snapshots in memory without serializing hidden lines", async (t) => {
    const { dir, sid, disk } = fixture(t);
    writeFileSync(join(dir, "tax.js"), "export const rate = 2;\n// " + secret + "\n");
    await buildGraph(dir);
    const sessionCache = new Map();
    let output = "";
    await runCli(["node", "plexer", "read", "tax.js:L1-L1"], {
        cwd: dir,
        sessionId: sid,
        sessionCache,
        writeOut: (s) => {
            output += s;
        },
    });
    assert.match(output, /rate = 2/);
    assert.ok(!output.includes(secret));
    assert.ok(sessionCache.get(sid).readSnapshots["tax.js"]);
    assert.ok(!disk().includes(secret));
    assert.deepEqual(readAgySession(sid).seenSpans["tax.js"], [[1, 1]]);
});

test("direct and artifact plans persist only resolved references, never plan or source text", async (t) => {
    const { dir, sid, disk } = fixture(t);
    writeFileSync(join(dir, "tax.js"), 'export function computeTax() { return "' + secret + '"; }\n');
    await buildGraph(dir);
    for (const direct of [true, false]) {
        const plan = "Update `tax.js:computeTax` for " + secret + String(direct);
        writeFileSync(join(dir, "implementation_plan.md"), plan);
        await handleAgyPostTool(
            {
                conversationId: sid,
                workspacePaths: [dir],
                artifactDirectoryPath: dir,
                toolCall: { name: "exit_plan_mode", args: direct ? { plan } : {} },
            },
            { captureStdout: true },
        );
        assert.ok(!disk().includes(secret));
        assert.match(readAgySession(sid).pendingPlanText, /tax\.js:computeTax/);
        assert.equal(JSON.parse(disk()).pendingPlanText, undefined);
    }
});

test("a syntax note reaches the session file without the source line it quotes", async (t) => {
    const { dir, sid, disk } = fixture(t);
    const file = join(dir, "tax.js");
    writeFileSync(file, "export const rate = 2;\n");
    await buildGraph(dir);
    await warmGrammars([file]);
    for (const code of [`const a = ((${secret};\n`, `const a = ((${secret};\nfunction ( {\nclass ( {\n`]) {
        writeFileSync(file, code);
        const state = readAgySession(sid);
        state.pendingAdvisory = null;
        recordEditBlastForAgy([dir], dir, file, state, {});
        assert.match(state.pendingAdvisory, new RegExp(secret), state.pendingAdvisory);
        writeAgySession(sid, state);
        assert.ok(!disk().includes(secret), disk());
        assert.match(readAgySession(sid).pendingAdvisory, /syntax guard: tax\.js:L\d+/);
    }
});

test("both session writers discard legacy private fields and preserve duplicate detection", (t) => {
    const { sid, file, disk } = fixture(t);
    const legacy = {
        lastUserPrompt: secret,
        lastProcessedPrompt: secret,
        pendingPlanText: secret,
        pendingPlanHandoff: secret,
        lastPlanText: secret,
        lastRetrievalText: secret,
        pendingAdvisory: [
            " • calls ← foo (tax.js:L2) — " + secret,
            "[plexer lsp] tax.js (2E): L1 " + secret + "\n  L2 " + secret,
            '[plexer] syntax guard: tax.js:L3 1 parse error(s) ("' + secret + '")',
        ].join("\n"),
        readSnapshots: { "tax.js": { lines: [secret] } },
        seenSearchKeys: [secret],
        unknown: secret,
    };
    writeFileSync(file, JSON.stringify(legacy));
    for (const state of [readAgySession(sid), readSessionState(sid)])
        assert.ok(!JSON.stringify(state).includes(secret));
    writeAgySession(sid, legacy);
    assert.ok(!disk().includes(secret));
    assert.match(readAgySession(sid).pendingAdvisory, /tax\.js:L2/);
    const search = (agyState) =>
        evaluateSearchAndGatePreTool({
            toolName: "run_command",
            toolArgs: { CommandLine: "rg " + secret },
            agyState,
        });
    const state = readSessionState(sid);
    assert.equal(search(state), null);
    writeAgySession(sid, state);
    assert.ok(!disk().includes(secret));
    assert.equal(search(readSessionState(sid)).decision, "deny");
});
