import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import {
    DAG_ALLOWED_SUBCOMMANDS,
    executeDagBatch,
    extractStepOutputs,
    interpolateDagArgv,
    isDagBatchPayload,
    parseDagSteps,
} from "../../src/cli/dag-batch.js";
import { explore } from "../../src/graph/explore.js";
import { buildGraph } from "../../src/graph/build.js";
import { createTempTracker, writeFilesAndCommit } from "../helpers/git-fixture.js";

const tracker = createTempTracker("plexer-dag-");
after(() => tracker.cleanup());

describe("Wave 6 Track #3: Declarative Safe DAG Pipelines (src/cli/dag-batch.js)", () => {
    it("detects DAG JSON payloads vs regular batch payloads and parses defaults cleanly", () => {
        const dagJson = JSON.stringify([
            { id: "find", cmd: "explore auth token" },
            { id: "read", after: "find", on: "ok", cmd: ["read", "$find.top"] },
            { id: "t", cmd: "test", on: "ok" },
            { id: "fix", after: "t", on: "fail", cmd: ["callers", "$t.top"] },
        ]);
        assert.equal(isDagBatchPayload([dagJson]), true);
        assert.equal(isDagBatchPayload([], { stdinText: dagJson }), true);
        assert.equal(isDagBatchPayload([JSON.stringify([{ cmd: "read", target: "src/a.js:1-5" }])]), false);
        assert.equal(isDagBatchPayload(["explore auth ;; read src/auth.js:1-10"]), false);

        const steps = parseDagSteps([dagJson]);
        assert.deepEqual(
            steps.map((s) => s.id),
            ["find", "read", "t", "fix"],
        );
        assert.deepEqual(steps[0].after, []);
        assert.equal(steps[0].on, "always");
        assert.deepEqual(steps[1].after, ["find"]);
        assert.equal(steps[1].on, "ok");
        // `t` omitted `after` while setting `on: "ok"` -> defaults to previous step ("read")
        assert.deepEqual(steps[2].after, ["read"]);
        assert.equal(steps[2].on, "ok");
        assert.deepEqual(steps[3].after, ["t"]);
        assert.equal(steps[3].on, "fail");

        // Extra allowlisted subcommands are accepted
        for (const extra of ["test", "diag", "health", "refactor"]) {
            assert.equal(DAG_ALLOWED_SUBCOMMANDS.has(extra), true);
        }
    });

    it("(a) executes ok-chained steps with $id.top, $id.files array expansion, indexed refs, and inline comma join", async () => {
        const steps = parseDagSteps([
            { id: "find", cmd: "explore auth token" },
            { id: "readTop", after: "find", cmd: ["read", "$find.top"] },
            { id: "readAll", after: "find", on: "ok", cmd: ["read", "--skeleton", "$find.files"] },
            { id: "readFirst", after: "find", on: "ok", cmd: ["callers", "$find.symbols[0]", "--in=$find.files"] },
        ]);

        const executedArgvs = [];
        const res = await executeDagBatch(steps, async (argv) => {
            executedArgvs.push(argv);
            if (argv[0] === "explore") {
                return {
                    exitCode: 0,
                    stdout: [
                        "# explore: auth token",
                        "",
                        "src/auth.js:L3-L10  verifyAuthToken",
                        "```",
                        "3: export function verifyAuthToken(token) {",
                        "```",
                        "",
                        "Further places, best first:",
                        "src/routes.js:L3-L7  handleProtectedRequest",
                        "",
                    ].join("\n"),
                    stderr: "",
                };
            }
            return { exitCode: 0, stdout: `ran ${argv.join(" ")}\n`, stderr: "" };
        });

        assert.equal(res.ok, true);
        assert.equal(res.ran, 4);
        assert.equal(res.skipped, 0);
        assert.equal(res.failed, 0);
        assert.equal(res.summary, "dag: 4 ran, 0 skipped, 0 failed");
        assert.match(res.output, /^dag: 4 ran, 0 skipped, 0 failed\n/);

        assert.deepEqual(executedArgvs[0], ["explore", "auth", "token"]);
        assert.deepEqual(executedArgvs[1], ["read", "src/auth.js:L3-L10"]);
        // Standalone $find.files expands to separate argv items
        assert.deepEqual(executedArgvs[2], ["read", "--skeleton", "src/auth.js", "src/routes.js"]);
        // Inline $find.files comma-joins, and $find.symbols[0] picks first symbol
        assert.deepEqual(executedArgvs[3], ["callers", "verifyAuthToken", "--in=src/auth.js,src/routes.js"]);
    });

    it("takes places and symbols from a real explore answer", async () => {
        const repo = tracker.makeTempDir("plexer-dag-explore-");
        writeFilesAndCommit(repo, {
            "src/auth.js":
                "export class Session {\n    verifyToken(token) {\n        return token.expires > Date.now();\n    }\n}\n",
            "src/routes.js":
                "import { Session } from './auth.js';\nexport function guardRoute(token) {\n    return new Session().verifyToken(token);\n}\n",
        });
        await buildGraph(repo, { graphOnly: true });
        const { top, files, symbols } = extractStepOutputs(
            "explore",
            explore(repo, "how is a token verified before it expires").text,
        );
        assert.match(top, /^src\/(?:auth|routes)\.js:L\d+-L\d+$/);
        assert.deepEqual([...files].sort(), ["src/auth.js", "src/routes.js"]);
        assert.ok(symbols.includes("Session.verifyToken"), JSON.stringify(symbols));
    });

    it("(b) skips on:'ok' and runs on:'fail' fallback (plus on:'always') when a step fails", async () => {
        const steps = parseDagSteps([
            { id: "t", cmd: "test" },
            { id: "afterOk", after: "t", on: "ok", cmd: ["status"] },
            { id: "fix", after: "t", on: "fail", cmd: ["callers", "$t.top"] },
            { id: "alwaysStep", after: "t", on: "always", cmd: ["map"] },
        ]);

        const executed = [];
        const res = await executeDagBatch(steps, async (argv) => {
            executed.push(argv);
            if (argv[0] === "test") {
                return {
                    exitCode: 1,
                    stdout: [
                        "[plexer test] FAIL (exit 1) · node --test · 1 coupled test",
                        "cmd: node --test test/auth.test.js",
                        "",
                        "[plexer root-cause] AssertionError: expected false to equal true",
                        "#1 src/auth.js:6 in verifyAuthToken (function L3-L10)",
                        "  callers: handleProtectedRequest (src/routes.js:L4)",
                    ].join("\n"),
                    stderr: "test failed\n",
                };
            }
            return { exitCode: 0, stdout: `ok: ${argv.join(" ")}\n`, stderr: "" };
        });

        assert.equal(res.ok, false);
        assert.equal(res.ran, 3);
        assert.equal(res.skipped, 1);
        assert.equal(res.failed, 1);
        assert.equal(res.summary, "dag: 3 ran, 1 skipped, 1 failed");

        const byId = Object.fromEntries(res.steps.map((s) => [s.id, s]));
        assert.equal(byId.t.ok, false);
        assert.equal(byId.t.top, "src/auth.js:verifyAuthToken");
        assert.equal(byId.afterOk.skipped, true);
        assert.equal(byId.fix.skipped, false);
        assert.equal(byId.alwaysStep.skipped, false);
        assert.deepEqual(executed, [["test"], ["callers", "src/auth.js:verifyAuthToken"], ["map"]]);
    });

    it("(c) cleanly skips dependent step on empty $id.top instead of passing literal '$find.top'", async () => {
        const emptyOut = extractStepOutputs(
            "explore",
            'Nothing in the index matches "nonexistent". Try a symbol name.\n',
            0,
        );
        assert.equal(emptyOut.top, null);
        assert.deepEqual(emptyOut.files, []);
        assert.deepEqual(emptyOut.symbols, []);

        const directInterp = interpolateDagArgv(["read", "$find.top"], { find: emptyOut });
        assert.equal(directInterp.skipped, true);
        assert.equal(directInterp.reason, "empty template $find.top");

        const steps = parseDagSteps([
            { id: "find", cmd: "explore nonexistentSymbolXYZ" },
            { id: "read", after: "find", on: "ok", cmd: ["read", "$find.top"] },
            { id: "afterRead", after: "read", on: "ok", cmd: ["callers", "$read.top"] },
        ]);

        const executed = [];
        const res = await executeDagBatch(steps, async (argv) => {
            executed.push(argv);
            return {
                exitCode: 0,
                stdout: 'Nothing in the index matches "nonexistentSymbolXYZ". Try a symbol name.\n',
                stderr: "",
            };
        });

        assert.equal(res.ran, 1);
        assert.equal(res.skipped, 2);
        assert.equal(res.failed, 0);
        assert.deepEqual(executed, [["explore", "nonexistentSymbolXYZ"]]);
        const readStep = res.steps.find((s) => s.id === "read");
        assert.equal(readStep.skipped, true);
        assert.equal(readStep.reason, "empty template $find.top");
        // Literal "$find.top" was never passed to runStepFn
        assert.equal(
            executed.some((argv) => argv.includes("$find.top")),
            false,
        );
    });

    it("(d) detects cycles (direct, multi-hop, self) and rejects unknown 'after' references", () => {
        assert.throws(
            () =>
                parseDagSteps([
                    { id: "a", after: "b", cmd: "status" },
                    { id: "b", after: "a", cmd: "map" },
                ]),
            /waits? for (each other|itself)/,
        );

        assert.throws(
            () =>
                parseDagSteps([
                    { id: "a", after: "c", cmd: "status" },
                    { id: "b", after: "a", cmd: "map" },
                    { id: "c", after: "b", cmd: "map" },
                ]),
            /waits? for (each other|itself)/,
        );

        assert.throws(
            () => parseDagSteps([{ id: "self", after: "self", cmd: "status" }]),
            /waits? for (each other|itself)/,
        );

        assert.throws(
            () => parseDagSteps([{ id: "a", after: "ghostStep", cmd: "status" }]),
            /unknown "after" reference "ghostStep"/i,
        );
    });

    it("(e) rejects disallowed subcommands and keeps shell metacharacters strictly literal in argv", async () => {
        for (const badCmd of [
            "sh -c whoami",
            "bash -lc id",
            "exec rm -rf /",
            "rm -rf /tmp/foo",
            "node -e process.exit(1)",
            "eval echo hi",
            "explore;rm -rf /",
        ]) {
            assert.throws(
                () => parseDagSteps([{ id: "bad", cmd: badCmd }]),
                /disallowed subcommand/i,
                `expected "${badCmd}" to be rejected`,
            );
        }

        // Shell metacharacters inside argv of an allowlisted subcommand are NEVER executed or shell-expanded
        const hostilePayload = "$(touch /tmp/never-created); `whoami` && rm -rf / | sh";
        const steps = parseDagSteps([{ id: "g", cmd: ["grep", hostilePayload] }]);
        const captured = [];
        const res = await executeDagBatch(steps, async (argv) => {
            captured.push(argv);
            return { exitCode: 0, stdout: "no matches\n", stderr: "" };
        });

        assert.equal(res.ran, 1);
        assert.deepEqual(captured, [["grep", hostilePayload]]);
    });

    it("enforces maxBytes cap on pooled DAG output", async () => {
        const steps = parseDagSteps([
            { id: "s1", cmd: "read src/a.js:1-100" },
            { id: "s2", cmd: "read src/b.js:1-100" },
        ]);
        const bigBody = Array.from({ length: 120 }, (_, i) => `${i + 1}: const line_${i} = "${"x".repeat(40)}";`).join(
            "\n",
        );
        const res = await executeDagBatch(
            steps,
            async () => ({
                exitCode: 0,
                stdout: bigBody,
                stderr: "",
            }),
            { maxBytes: 900 },
        );

        assert.ok(Buffer.byteLength(res.output, "utf8") <= 900);
        assert.match(res.output, /^dag: 2 ran, 0 skipped, 0 failed/);
    });
});
