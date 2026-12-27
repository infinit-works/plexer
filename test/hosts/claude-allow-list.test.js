import test from "node:test";
import assert from "node:assert/strict";
import { isPlexerAllowEntry, mergePlexerSettings } from "../../src/claude/settings-merge.js";

const allowAfter = (allow) => mergePlexerSettings({ permissions: { allow } }).merged.permissions.allow;

test("claude allow-list: only read-only commands are pre-approved", () => {
    const entries = allowAfter([]);
    assert.ok(entries.includes("Bash(plexer explore:*)"));
    const risky = ["exec", "batch", "test", "patch", "rename", "move", "refactor", "health", "ask", "mcp", "uninstall"];
    for (const entry of entries) {
        assert.doesNotMatch(entry, /^Bash\(plexer:/, `${entry} approves every subcommand, including exec`);
        // `plexer` on npm is an unrelated package; this project publishes @plexer/cli.
        assert.doesNotMatch(entry, /npx plexer\b/, `${entry} approves another author's package`);
        for (const command of risky) assert.doesNotMatch(entry, new RegExp(`plexer(?:/cli)? ${command}\\b`), entry);
    }
    // blast can write a file with --export-viz, so only the exact form is approved.
    assert.deepEqual(
        entries.filter((e) => e.includes("blast")),
        ["Bash(plexer blast --diff)"],
    );
});

test("claude allow-list: setup replaces older blanket rules and keeps the user's own", () => {
    const legacy = ["Bash(plexer:*)", "Bash(npx plexer:*)", "Bash(npx @plexer/cli:*)"];
    const own = ["Bash(git status)", "Bash(plexer test:*)"];
    const once = allowAfter([...legacy, ...own]);
    for (const entry of legacy) assert.ok(!once.includes(entry), `${entry} must be removed`);
    for (const entry of own) assert.ok(once.includes(entry), `${entry} belongs to the user`);
    assert.deepEqual(allowAfter(once), once, "running setup again changes nothing");
    assert.deepEqual(
        once.filter((e) => !isPlexerAllowEntry(e)),
        own,
        "uninstall removes only what setup added",
    );
});
