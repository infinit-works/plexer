import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { hookFor } from "../../scripts/release/host-compat.js";
import { discoverHosts } from "../../scripts/release/host-discovery.js";

test("hook routing rejects missing, overlapping and misdirected commands", () => {
    const hook = (matcher, sub) => ({ matcher, hooks: [{ type: "command", command: "node client.cjs " + sub }] });
    const edit = hook("apply_patch|Edit", "post-edit");
    const read = hook("Read", "post-tool-use");
    const match = (...entries) => hookFor({ PostToolUse: entries }, "PostToolUse", "apply_patch", "post-edit");
    assert.equal(match(read, edit), edit.hooks[0].command);
    assert.throws(() => match(read), /exactly once/);
    assert.throws(() => match(edit, hook("apply_patch", "post-edit")), /exactly once/);
    assert.throws(() => match(hook("apply_patch", "post-tool-use")), /post-edit/);
});

const ctx = { pkg: process.cwd(), plugin: process.cwd() };
const windows = process.platform === "win32";
const command = windows ? "node" : "plexer";
const args = [...(windows ? [join(ctx.pkg, "bin", "plexer.js")] : []), "mcp", "--code-mode"];
function listing(_ctx, cli, ...flags) {
    if (flags[0] === "--version") return "fixture";
    if (cli === "codex")
        return JSON.stringify([{ name: "plexer", enabled: true, transport: { type: "stdio", command, args } }]);
    if (flags[0] === "plugin")
        return JSON.stringify([
            {
                name: "plexer",
                enabled: true,
                path: ctx.plugin,
                version: "fixture",
                skills: ["plexer-health", "plexer"],
                hooks: ["plexer"],
                rules: ["AGENTS.md"],
            },
        ]);
    return "plexer  stdio  enabled  " + [command, ...args].join(" ");
}

test("strict discovery distinguishes absent hosts from broken configuration and checks both hosts", () => {
    const statuses = (read) => discoverHosts(ctx, "fixture", read).map((r) => r.status);
    assert.deepEqual(statuses(listing), ["PASS", "PASS"]);
    for (const missing of ["codex", "agy"]) {
        const results = discoverHosts(ctx, "fixture", (c, cli, ...flags) => {
            if (cli === missing) throw new Error("unavailable");
            return listing(c, cli, ...flags);
        });
        assert.equal(results.find((r) => r.host === missing).status, "UNVERIFIED");
        assert.equal(results.find((r) => r.host !== missing).status, "PASS");
    }
    assert.deepEqual(
        statuses((...args) => listing(...args).replace("--code-mode", "--legacy-tools")),
        ["FAIL", "FAIL"],
    );
    assert.deepEqual(
        statuses((...args) => listing(...args).replace("plexer-health", "other")),
        ["PASS", "FAIL"],
    );
    assert.deepEqual(
        statuses((...args) => listing(...args).replace('"enabled":true', '"enabled":false')),
        ["FAIL", "FAIL"],
    );
});
