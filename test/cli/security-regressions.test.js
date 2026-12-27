import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { executeDagBatch } from "../../src/cli/dag-batch.js";

describe("CLI dag-batch security regressions (CD-011)", () => {
    it("blocks flag-like paths and symbols from step output interpolation (CD-011)", async () => {
        // 1. Poisoned JSON pointers/symbols starting with "-" or traversing ".." must never extract into $s1.top / $s1.symbols.
        let downstreamCalled = false;
        const poisoned = JSON.stringify({
            steps: [
                { id: "s1", cmd: "explore target --json" },
                { id: "s2", after: ["s1"], cmd: "read $s1.top" },
                { id: "s3", after: ["s1"], cmd: "callers $s1.symbols[0]" },
            ],
        });
        const res = await executeDagBatch(poisoned, async (argv) => {
            if (argv[0] === "explore") {
                return {
                    ok: true,
                    exitCode: 0,
                    stdout: JSON.stringify({
                        hits: [
                            { pointer: "--dir=/etc:L1-L2", name: "--apply", kind: "function" },
                            { pointer: "../outside.js:L1-L2", name: "--delete", kind: "function" },
                            { pointer: "/etc/passwd:L1-L2", name: "-f", kind: "function" },
                        ],
                    }),
                    stderr: "",
                };
            }
            downstreamCalled = true;
            return { ok: true, exitCode: 0, stdout: "should not run", stderr: "" };
        });
        assert.equal(downstreamCalled, false, "downstream steps must not run with poisoned flag/traversal tokens");
        assert.equal(res.steps[1].skipped, true);
        assert.equal(res.steps[2].skipped, true);

        // 2. Positive control: a legitimate repo-relative pointer still flows into $s1.top.
        const seen = [];
        const clean = JSON.stringify({
            steps: [
                { id: "s1", cmd: "explore target --json" },
                { id: "s2", after: ["s1"], cmd: "read $s1.top" },
            ],
        });
        const okRes = await executeDagBatch(clean, async (argv) => {
            seen.push(argv);
            if (argv[0] === "explore") {
                return {
                    ok: true,
                    exitCode: 0,
                    stdout: JSON.stringify({ hits: [{ pointer: "src/a.js:L1-L4", name: "target", kind: "function" }] }),
                    stderr: "",
                };
            }
            return { ok: true, exitCode: 0, stdout: "ok", stderr: "" };
        });
        assert.equal(okRes.steps[1].skipped, false);
        assert.deepEqual(seen[1], ["read", "src/a.js:L1-L4"]);
    });

    it("guards flag-like $s1.text expansion with `--` or skips when later flags exist (CD-011)", async () => {
        // Case A: no later flags -> `--` injected before `--dir=/etc` so it cannot act as a flag.
        const seenA = [];
        const payloadA = JSON.stringify({
            steps: [
                { id: "s1", cmd: "explore target" },
                { id: "s2", after: ["s1"], cmd: "read $s1.text" },
            ],
        });
        const resA = await executeDagBatch(payloadA, async (argv) => {
            seenA.push(argv);
            return { ok: true, exitCode: 0, stdout: "--dir=/etc", stderr: "" };
        });
        assert.equal(resA.steps[1].skipped, false);
        assert.deepEqual(seenA[1], ["read", "--", "--dir=/etc"]);

        // Case B: later flag token present -> step is skipped rather than injecting a flag before `--json`.
        let s2Called = false;
        const payloadB = JSON.stringify({
            steps: [
                { id: "s1", cmd: "explore target" },
                { id: "s2", after: ["s1"], cmd: "read $s1.text --json" },
            ],
        });
        const resB = await executeDagBatch(payloadB, async (argv) => {
            if (argv[0] === "read") s2Called = true;
            return { ok: true, exitCode: 0, stdout: "--dir=/etc", stderr: "" };
        });
        assert.equal(s2Called, false);
        assert.equal(resB.steps[1].skipped, true);
        assert.match(resB.steps[1].reason || "", /flag-like/i);
    });

    it("rejects disallowed mutating/arbitrary subcommands in DAG steps", async () => {
        const badPayload = JSON.stringify({
            steps: [{ id: "s1", cmd: "uninstall --yes" }],
        });
        await assert.rejects(
            () => executeDagBatch(badPayload, async () => ({ ok: true, exitCode: 0, stdout: "", stderr: "" })),
            /disallowed subcommand/i,
        );
    });
});
