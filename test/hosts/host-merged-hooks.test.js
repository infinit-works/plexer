import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mergePlexerHooks } from "../../src/claude/settings-merge.js";
import { installCodexHooks, installCursorHooks, installGeminiHooks } from "../../src/hosts/codex-hooks.js";
import { runRetract } from "../../src/hosts/retract.js";

test("setup and removal preserve user hooks and metadata in shared matcher groups", (t) => {
    const home = mkdtempSync(join(tmpdir(), "plexer mixed "));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const repo = join(home, "repo");
    const foreign = { type: "command", command: "run-my-check", timeout: 7 };
    const existing = { matcher: "*", description: "plexer-hooks.cjs", hooks: [foreign] };
    const old = { type: "command", command: 'node "C:\\old path\\plexer-hooks.cjs" stop' };
    const mixed = { ...existing, hooks: [old, foreign] };
    const paths = [];
    const cases = [
        [join(home, ".codex"), "hooks.json", "Stop", () => installCodexHooks(home)],
        [join(repo, ".gemini"), "settings.json", "BeforeAgent", () => installGeminiHooks({ repo })],
        [
            join(repo, ".claude"),
            "settings.json",
            "Stop",
            (path) => {
                const { merged } = mergePlexerHooks(JSON.parse(readFileSync(path, "utf8")));
                writeFileSync(path, JSON.stringify(merged));
            },
        ],
        [join(repo, ".cursor"), "hooks.json", "beforeSubmitPrompt", () => installCursorHooks(repo)],
    ];
    for (const [dir, name, event, install] of cases) {
        mkdirSync(dir, { recursive: true });
        const path = join(dir, name);
        const direct = event === "beforeSubmitPrompt";
        const owned = direct ? old : mixed;
        const untouched = [
            { command: "node my-plexer-hooks.cjs" },
            { command: "echo plexer-hooks.cjs" },
            { command: 'echo "$AGENT_HOOK_NODE" "../helpers/plexer-hooks.cjs"' },
        ];
        const expected = [direct ? foreign : existing, ...untouched];
        writeFileSync(
            path,
            JSON.stringify({ hooks: { [event]: [owned, ...(direct ? [foreign] : []), ...untouched] } }),
        );
        install(path);
        const once = readFileSync(path, "utf8");
        install(path);
        assert.equal(readFileSync(path, "utf8"), once, path);
        const groups = JSON.parse(once).hooks[event];
        assert.deepEqual(groups.slice(0, -1), expected, path);
        assert.match(JSON.stringify(groups.at(-1)), /plexer-hooks\.cjs/);
        paths.push({ path, event, expected });
    }
    runRetract(repo, { home, cache: false, exclude: ["antigravity"] });
    for (const { path, event, expected } of paths) {
        assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).hooks, { [event]: expected }, path);
    }
});
