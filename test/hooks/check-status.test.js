import "../helpers/surface-helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchHostEvent } from "../../src/hooks/dispatch.js";
import { formatWorkingSetAnchor, recordWorkingSetCheck } from "../../src/hooks/agy/working-set.js";

for (const host of ["codex", "agy"]) {
    test(`${host} keeps failed checks until explicit success`, (t) => {
        const cwd = mkdtempSync(join(tmpdir(), "plexer-check-status-"));
        t.after(() => rmSync(cwd, { recursive: true, force: true }));
        const opts = { sessionStore: new Map(), captureStdout: true, envFlags: {} };
        const run = (result) => {
            if (host === "agy") {
                dispatchHostEvent(
                    "agy-post-tool",
                    {
                        cwd,
                        conversationId: "checks",
                        workspacePaths: [cwd],
                        toolCall: { name: "run_command", args: { CommandLine: "npm test" }, output: result },
                    },
                    opts,
                );
            } else {
                dispatchHostEvent(
                    "post-tool-use",
                    {
                        cwd,
                        session_id: "checks",
                        tool_name: "shell",
                        tool_input: { command: "npm test" },
                        tool_response: result,
                    },
                    opts,
                );
            }
            return opts.sessionStore.get("checks").workingSet;
        };
        assert.equal(run({ exit_code: 1 }).lastCheck.exitCode, 1);
        assert.equal(run("Process exited with code 7").lastCheck.exitCode, 7);
        assert.equal(run({ output: "Command exited with code 2." }).lastCheck.exitCode, 2);
        assert.equal(run({ output: { text: "Command exited with code 3" } }).lastCheck.exitCode, 3);
        assert.equal(run({ is_error: true, exit_code: 4 }).lastCheck.exitCode, 4);
        assert.equal(run({ is_error: true, exit_code: 0 }).lastCheck.exitCode, 1);
        for (const result of [
            null,
            { exitCode: false },
            { exit_code: " " },
            "Process running with session ID 125",
            { output: "pending" },
        ]) {
            const workingSet = run(result);
            assert.equal(workingSet.lastCheck.exitCode, null);
            assert.match(formatWorkingSetAnchor({ workingSet }), /unresolved: npm test.*unverified/);
        }
        assert.deepEqual(run({ exitCode: "0" }).failedChecks, []);
        assert.equal(run({ output: "Process exited with code 0\nOutput:\nAll passed" }).lastCheck.exitCode, 0);
    });
}

test("unreported check results never resolve an earlier failure", () => {
    const state = {};
    recordWorkingSetCheck(state, "npm test", 1);
    recordWorkingSetCheck(state, "npm test", undefined);
    assert.match(formatWorkingSetAnchor(state), /unresolved: npm test.*unverified/);
});
