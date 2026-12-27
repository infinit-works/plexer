import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reportLive } from "../../bench/live/report.js";
import { notesOf, OUTSIDE } from "../../bench/live/session.js";
import { requestOf } from "../../bench/live/tasks.js";

describe("live suite", () => {
    it("asks with the whole commit message, without links, issue numbers and signatures", () => {
        const message = [
            "Fix the pager (#12)",
            "",
            "Follow-up to #7, see [the guide](https://example.com/a).",
            "Fixes #8, #9.",
            "It must keep `\\x04`.",
            "",
            "Co-authored-by: Someone <someone@example.com>",
        ].join("\n");
        assert.equal(
            requestOf(message),
            "Fix the pager\n\nFollow-up to an earlier change, see the guide.\n\nIt must keep `\\x04`.",
        );
    });

    it("lists commands that may fetch the answer, not addresses in code", () => {
        for (const command of [
            "curl -s https://example.com",
            "cd /tmp && git clone https://example.com/a.git",
            "pip install click",
            "go get example.com/a",
            "python -c 'import urllib.request'",
        ])
            assert.match(command, OUTSIDE);
        for (const command of ['grep -rn "https://example.com" .', "go test ./...", "git stash pop", "cargo test"])
            assert.doesNotMatch(command, OUTSIDE);
    });

    it("counts what hooks told Claude, as text or in JSON", () => {
        const hook = (hook_event, output) => ({
            subtype: "hook_response",
            hook_event,
            stdout: typeof output === "string" ? output : JSON.stringify(output),
        });
        const events = [
            hook("UserPromptSubmit", "<context>"),
            hook("UserPromptSubmit", { hookSpecificOutput: { additionalContext: "places" } }),
            hook("Stop", { decision: "block", reason: "two uses are left" }),
            hook("PostToolUse", {}),
            hook("PostToolUse", "only for the log"),
            hook("PreToolUse", ""),
        ];
        assert.deepEqual(notesOf(events), ["<context>", "places", "two uses are left"]);
    });

    it("compares over the tasks that every setup finished and names the others", () => {
        const tasks = ["a", "b", "c"].map((name) => ({ project: "p", commit: name.repeat(40) }));
        const run = (task, setup, usd, more) => ({
            ...{ project: "p", commit: task.commit, setup, usd, passed: true, technical: false, timedOut: false },
            ...{ turns: 1, calls: 1, seconds: 1, toolUses: 0, notes: 0, setupSeconds: 1 },
            tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 },
            ...more,
        });
        const text = reportLive(tasks, [
            ...[tasks[0], tasks[1]].flatMap((task) => [
                run(task, "none", 1),
                run(task, "plexer", 0.5),
                run(task, "codegraph", 2, { passed: false }),
            ]),
            run(tasks[2], "none", 9),
            run(tasks[2], "plexer", 9, { technical: true }),
        ]);
        assert.match(text, /\| plexer \| 2\/2 \| 0 \(0 to 0\) \| \$1\.00 \| -50% \(-50% to -50%\)/);
        assert.match(text, /\| codegraph \| 0\/2 \| -2 \(-2 to -2\) \| \$4\.00 \| \+100%/);
        assert.match(text, /Incomplete tasks: p cccccccc\. Technical errors: 1\./);
    });
});
