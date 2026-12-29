import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildGraph } from "../../src/graph/build.js";
import { handleAgyPreInvocation } from "../../src/hooks/engine/agy-prompt.js";
import { evaluateAgyPreTool } from "../../src/hooks/engine/pre-tool.js";
import { handleTurn0Hook, orderIndexedDirsDeterministic } from "../../src/hooks/engine/prompt.js";
import { CODE_MODE_TOOLS, TOOLS } from "../../src/mcp/tools.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";
import { stampSeenMtime } from "../../src/util/spans.js";
import { emptyAgySession } from "../../src/util/session.js";

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const ISO_TS_RE = /\b20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

function assertKeysSorted(value, path = "root") {
    if (Array.isArray(value)) {
        assert.ok(Object.isFrozen(value), `${path} array must be frozen`);
        value.forEach((item, idx) => assertKeysSorted(item, `${path}[${idx}]`));
        return;
    }
    if (!value || typeof value !== "object") return;
    assert.ok(Object.isFrozen(value), `${path} object must be frozen`);
    const keys = Object.keys(value);
    const sorted = [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    assert.deepEqual(keys, sorted, `${path} keys must be canonically sorted`);
    for (const key of keys) assertKeysSorted(value[key], `${path}.${key}`);
}

describe("Wave 6A Track 1A: KV-cache prefix determinism & zero-turn duplicate-read handling", () => {
    it("exports canonically ordered, deeply frozen MCP tool schemas free of dynamic tokens", () => {
        for (const [label, list] of [
            ["TOOLS", TOOLS],
            ["CODE_MODE_TOOLS", CODE_MODE_TOOLS],
        ]) {
            assert.ok(Object.isFrozen(list), `${label} must be frozen`);
            for (const tool of list) {
                assert.ok(Object.isFrozen(tool));
                assert.ok(Object.isFrozen(tool.inputSchema));
                assertKeysSorted(tool.inputSchema.properties, `${label}.${tool.name}.properties`);
                if (tool.annotations) assertKeysSorted(tool.annotations, `${label}.${tool.name}.annotations`);
            }
            const firstJson = JSON.stringify(list);
            const secondJson = JSON.stringify(list);
            assert.equal(firstJson, secondJson);
            assert.ok(!UUID_RE.test(firstJson), `${label} must not embed UUIDs`);
            assert.ok(!ISO_TS_RE.test(firstJson), `${label} must not embed timestamps`);
            assert.ok(!firstJson.includes(String(process.pid)), `${label} must not embed process PID`);
        }
    });

    it("produces byte-for-byte identical prompt prefixes across sessions and multi-root orderings", async () => {
        const rootA = mkdtempSync(join(tmpdir(), "plexer-w6a-kv-a-"));
        const rootB = mkdtempSync(join(tmpdir(), "plexer-w6a-kv-b-"));
        const rootC = mkdtempSync(join(tmpdir(), "plexer-w6a-kv-c-"));
        try {
            mkdirSync(join(rootA, "src"), { recursive: true });
            mkdirSync(join(rootB, "src"), { recursive: true });
            mkdirSync(join(rootC, "src"), { recursive: true });
            writeFileSync(
                join(rootA, "src", "billing.js"),
                "export function calcSubtotal(items) {\n    return items.reduce((a, b) => a + b, 0);\n}\n",
            );
            writeFileSync(
                join(rootB, "src", "ledger.js"),
                "export function postEntry(amount) {\n    return { ok: true, amount };\n}\n",
            );
            writeFileSync(
                join(rootC, "src", "tax.js"),
                "export function applyTax(amount, rate) {\n    return amount * rate;\n}\n",
            );
            await Promise.all([
                buildGraph(rootA, { force: true, quiet: true }),
                buildGraph(rootB, { force: true, quiet: true }),
                buildGraph(rootC, { force: true, quiet: true }),
            ]);

            // Deterministic secondary multi-root ordering
            assert.deepEqual(
                orderIndexedDirsDeterministic([rootA, rootC, rootB, rootB]),
                orderIndexedDirsDeterministic([rootA, rootB, rootC]),
            );

            const prompt = "How does calcSubtotal in src/billing.js work?";

            // AGY pre-invocation determinism across independent sessions + shuffled secondary roots
            const agy1 = await handleAgyPreInvocation(
                {
                    conversationId: "kv-agy-session-alpha",
                    cwd: rootA,
                    workspacePaths: [rootA, rootC, rootB],
                    prompt,
                },
                { captureStdout: true, sessionStore: new Map() },
            );
            const agy2 = await handleAgyPreInvocation(
                {
                    conversationId: "kv-agy-session-beta",
                    cwd: rootA,
                    workspacePaths: [rootA, rootB, rootC],
                    prompt,
                },
                { captureStdout: true, sessionStore: new Map() },
            );
            assert.equal(
                agy1,
                agy2,
                "AGY Turn-0 prefix must be byte-for-byte deterministic across sessions and root order",
            );
            assert.ok(!UUID_RE.test(agy1), `AGY prefix must not leak UUID: ${agy1}`);
            assert.ok(!ISO_TS_RE.test(agy1), `AGY prefix must not leak ISO timestamp: ${agy1}`);
            assert.ok(!agy1.includes(String(process.pid)), "AGY prefix must not leak process PID");

            // Claude & Codex Turn-0 determinism across independent sessions
            for (const host of ["claude", "codex"]) {
                const out1 = await handleTurn0Hook(
                    host,
                    { session_id: `kv-${host}-1`, cwd: rootA, prompt },
                    { captureStdout: true, sessionStore: new Map() },
                );
                const out2 = await handleTurn0Hook(
                    host,
                    { session_id: `kv-${host}-2`, cwd: rootA, prompt },
                    { captureStdout: true, sessionStore: new Map() },
                );
                assert.equal(out1, out2, `${host} Turn-0 prefix must be byte-for-byte deterministic`);
                assert.ok(!UUID_RE.test(out1), `${host} prefix must not leak UUID`);
                assert.ok(!ISO_TS_RE.test(out1), `${host} prefix must not leak ISO timestamp`);
                assert.ok(!out1.includes(String(process.pid)), `${host} prefix must not leak PID`);
            }
        } finally {
            closeSqliteStores();
            rmSync(rootA, { recursive: true, force: true });
            rmSync(rootB, { recursive: true, force: true });
            rmSync(rootC, { recursive: true, force: true });
        }
    });

    it("enforces zero-turn <=120L duplicate-read handling and reserves deny strictly for 3+ consecutive >120L reads", async () => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-w6a-dup-read-"));
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            const target = join(repo, "src", "module.js");
            writeFileSync(
                target,
                Array.from({ length: 220 }, (_, i) => `export const item_${i + 1} = ${i + 1};`).join("\n") + "\n",
            );
            const other = join(repo, "src", "other.js");
            writeFileSync(other, "export const ok = true;\n");
            await buildGraph(repo, { force: true, quiet: true });

            const state = emptyAgySession();
            state.seenSpans = { "src/module.js": [[1, 180]] };
            stampSeenMtime(state, "src/module.js", target);

            const callRead = (start, end, filePath = target) =>
                evaluateAgyPreTool(
                    { toolCall: { name: "read_file", args: { Path: filePath, StartLine: start, EndLine: end } } },
                    { repoRoot: repo, agyState: state, budgetTier: "default" },
                );

            // 1. <=40L duplicate read passes silently on every repeat
            for (let i = 0; i < 4; i++) {
                const res = callRead(1, 40);
                assert.equal(res.decision, "allow");
                assert.equal(res.overwrite, undefined, "<=40L duplicate read must pass silently");
                assert.equal(res.additionalContext, undefined);
            }

            // 2. 41..120L duplicate read soft-clamps without EVER denying
            for (let i = 0; i < 5; i++) {
                const res = callRead(1, 120);
                assert.equal(res.decision, "allow", `<=120L repeat #${i + 1} must never deny`);
                assert.deepEqual(res.overwrite, { StartLine: 1, EndLine: 20 });
                assert.match(res.additionalContext || "", /already in context/);
                assert.ok(!/will be denied/i.test(res.additionalContext || ""));
            }

            // 3. Partially covered read trims to uncovered edge lines without denying
            const partial = callRead(121, 220);
            assert.equal(partial.decision, "allow");
            assert.deepEqual(partial.overwrite, { StartLine: 181, EndLine: 220 });

            // Re-seed full covered span for >120L streak checks
            state.seenSpans = { "src/module.js": [[1, 180]] };
            stampSeenMtime(state, "src/module.js", target);

            // 4. Non-consecutive >120L reads reset streak when another read intervenes
            assert.equal(callRead(1, 140).decision, "allow");
            assert.equal(callRead(1, 140).decision, "allow");
            assert.equal(callRead(1, 1, other).decision, "allow");
            const afterInterrupt = callRead(1, 140);
            assert.equal(afterInterrupt.decision, "allow", "interrupted >120L streak must reset and not deny");
            assert.ok(!/will be denied/i.test(afterInterrupt.additionalContext || ""));

            // 5. Three consecutive identical >120L reads -> soft-clamp (1), soft-clamp+warn (2), deny (3), unlock (4)
            const step2 = callRead(1, 140);
            assert.equal(step2.decision, "allow");
            assert.match(step2.additionalContext || "", /will be denied/i);

            const step3 = callRead(1, 140);
            assert.equal(step3.decision, "deny", "3rd consecutive identical >120L unchanged read must deny");
            assert.match(step3.reason || "", /already in your context window/);

            const step4 = callRead(1, 140);
            assert.equal(step4.decision, "allow", "explicit retry after deny must unlock");
            assert.equal(step4.overwrite, undefined);

            // 6. File modification resets seenSpans cleanly so subsequent >120L reads pass
            assert.equal(callRead(1, 140).decision, "allow");
            assert.equal(callRead(1, 140).decision, "allow");
            utimesSync(target, new Date(), new Date(Date.now() + 5000));
            const afterMod = callRead(1, 140);
            assert.equal(afterMod.decision, "allow");
            assert.equal(afterMod.additionalContext, undefined);
        } finally {
            closeSqliteStores();
            rmSync(repo, { recursive: true, force: true });
        }
    });
});
