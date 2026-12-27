import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { buildGraph } from "../../src/graph/build.js";
import { rewriteChainedExplorationToBatch } from "../../src/hooks/agy/shell-rewrite.js";
import { dispatchHostEvent } from "../../src/hooks/dispatch.js";
import { handleHostPreTool } from "../../src/hooks/adapters/claude.js";
import { handleHostPostTool } from "../../src/hooks/engine/post-tool.js";
import { emptyAgySession } from "../../src/util/session.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";

const { buildHookRequest } = createRequire(import.meta.url)("../../src/hooks/client-rules.cjs");

describe("Claude PreToolUse never changes, approves, or denies a call", () => {
    let repo;
    const newStore = () => {
        const sessions = new Map();
        return { get: (id) => sessions.get(id) ?? emptyAgySession(), set: (id, state) => sessions.set(id, state) };
    };
    const callHook = (tool_name, tool_input, sessionStore = newStore()) =>
        JSON.parse(
            handleHostPreTool(
                "claude",
                {
                    session_id: "claude-context",
                    cwd: repo,
                    tool_name,
                    tool_input,
                },
                { captureStdout: true, sessionStore, envFlags: {} },
            ),
        );

    before(async () => {
        repo = mkdtempSync(join(tmpdir(), "plexer-claude-context-"));
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(
            join(repo, "src", "billing.js"),
            [
                "export function computeInvoiceTotal(items) {",
                "    return items.reduce((sum, item) => sum + item.price, 0);",
                "}",
                ...Array.from(
                    { length: 400 },
                    (_, i) => `export const billingRow${i} = 'a fairly long padded value ${i}';`,
                ),
            ].join("\n"),
        );
        writeFileSync(
            join(repo, "src", "cart.js"),
            "import { computeInvoiceTotal } from './billing.js';\nexport const checkout = (items) => computeInvoiceTotal(items);\n",
        );
        mkdirSync(join(repo, "docs"));
        writeFileSync(
            join(repo, "docs", "billing.md"),
            "Totals come from [billing](../src/billing.js), see `computeInvoiceTotal`.\n",
        );
        writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "shop", main: "src/billing.js" }));
        const git = (...args) =>
            execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
                cwd: repo,
                stdio: "ignore",
            });
        git("init", "-q");
        git("add", "-A");
        git("commit", "-qm", "start", "--no-gpg-sign");
        await buildGraph(repo, { graphOnly: true });
    });
    after(() => {
        closeSqliteStores();
        rmSync(repo, { recursive: true, force: true });
    });

    it("leaves every tool call untouched, including repeats that other hosts deny", () => {
        const store = newStore();
        const calls = [
            ["Bash", { command: "npm test" }],
            ["Bash", { command: "plexer read src/billing.js:L1-L3" }],
            ["Bash", { command: "plexer grep computeInvoiceTotal" }],
            ["Bash", { command: "plexer grep computeInvoiceTotal" }],
            ["Bash", { command: "sed -n '1,3p' src/billing.js; grep -rn computeInvoiceTotal src | head" }],
            ["Bash", { command: "git diff" }],
            ["Bash", { command: "git diff" }],
            ["Read", { file_path: join(repo, "src", "billing.js") }],
            ["Read", { file_path: join(repo, "src", "billing.js") }],
            ["Grep", { pattern: "computeInvoiceTotal" }],
            ["Glob", { pattern: "src/**/*.js" }],
        ];
        for (const [tool, input] of calls) {
            const output = callHook(tool, input, store).hookSpecificOutput ?? {};
            assert.deepEqual(
                Object.keys(output).filter((key) => !["hookEventName", "additionalContext"].includes(key)),
                [],
                `${tool} ${JSON.stringify(input)}`,
            );
        }
    });

    it("says nothing about a search, because Claude does not follow search hints", () => {
        for (const command of ["grep -rn computeInvoiceTotal src", 'grep -rn "function computeInvoiceTotal" .'])
            assert.deepEqual(callHook("Bash", { command }), {}, command);
        assert.deepEqual(callHook("Grep", { pattern: "computeInvoiceTotal" }), {});
    });

    it("adds context only to prompts that describe code, with source only when they name it", async () => {
        const contextFor = async (prompt, event = "prompt") => {
            const out = await dispatchHostEvent(
                event,
                { cwd: repo, session_id: `p-${Math.random()}`, prompt },
                { captureStdout: true, sessionStore: newStore(), envFlags: {} },
            );
            return out.trim() ? (JSON.parse(out).hookSpecificOutput?.additionalContext ?? "") : "";
        };
        for (const prompt of [
            "Good, next one",
            "Yes, do that",
            "Commit this with a sensible message",
            "<task-notification>\n<task-id>b1</task-id>\n<summary>computeInvoiceTotal in src/billing.js finished</summary>\n</task-notification>",
            "<create-pr-command>\nCreate a pull request for the computeInvoiceTotal change in src/billing.js\n</create-pr-command>",
        ])
            assert.equal(await contextFor(prompt), "", prompt);
        const named = await contextFor("Fix `computeInvoiceTotal` so it rounds up");
        assert.match(named, /src\/billing\.js/);
        assert.match(named, /items\.reduce/);
        const described = await contextFor(
            "the checkout page should round the compute invoice total up to the nearest cent for every customer",
        );
        assert.match(described, /src\/(?:billing|cart)\.js/);
        assert.doesNotMatch(described, /items\.reduce/);
        assert.match(await contextFor("Who calls checkout?"), /cart\.js/);
    });

    it("names files in progress on the first message from the user after a compaction", async () => {
        const store = newStore(),
            session = { cwd: repo, session_id: "compacted" };
        const workingCapsule = {
            formatCapsule: (_dir, { postCompact }) => (postCompact ? "[plexer capsule]\nfail: npm test" : null),
        };
        const opts = { captureStdout: true, sessionStore: store, envFlags: {}, workingCapsule };
        const send = (prompt) => dispatchHostEvent("prompt", { ...session, prompt }, opts);
        const file = join(repo, "src", "billing.js"),
            original = readFileSync(file);
        const call = { ...session, tool_name: "Bash", tool_input: { command: "sed -i 's/sum/total/' src/billing.js" } };
        handleHostPreTool("claude", call, opts);
        execFileSync("sh", ["-c", call.tool_input.command], { cwd: repo });
        handleHostPostTool("claude", { ...call, tool_response: {} }, opts);
        writeFileSync(file, original);
        await dispatchHostEvent("pre-compact", session, opts);
        await dispatchHostEvent("session-start", { ...session, source: "compact" }, opts);
        assert.doesNotMatch(await send("<task-notification>\n<task-id>b1</task-id>\n</task-notification>"), /billing/);
        const resumed = await send("Yes, both");
        assert.match(resumed, /src\/billing\.js/);
        assert.match(resumed, /fail: npm test/);
        assert.doesNotMatch(await send("Yes, both"), /billing/);
    });

    it("mentions a doc or manifest after an edit only when the edit touched what it quotes", () => {
        const file = join(repo, "src", "billing.js"),
            original = readFileSync(file);
        const noteFor = (host, command) => {
            writeFileSync(file, original);
            const call = { session_id: "edit", cwd: repo, tool_name: "Bash", tool_input: { command } },
                opts = { captureStdout: true, sessionStore: newStore(), envFlags: {} };
            handleHostPreTool(host, call, opts);
            execFileSync("sh", ["-c", command], { cwd: repo });
            const out = handleHostPostTool(host, { ...call, tool_response: {} }, opts);
            return out.trim() ? (JSON.parse(out).hookSpecificOutput?.additionalContext ?? "") : "";
        };
        const unrelated = "sed -i 's/sum/total/' src/billing.js",
            quoted = "sed -i 's/computeInvoiceTotal/invoiceTotal/' src/billing.js";
        assert.equal(noteFor("claude", unrelated), "");
        assert.match(noteFor("claude", quoted), /docs\/billing\.md/);
        assert.match(
            noteFor(
                "claude",
                "sed -i 's/return items/if (!cap) throw Error(\"--cap is required\"); return items/' src/billing.js",
            ),
            /billing\.md|package\.json/,
        );
        assert.equal(noteFor("claude", "sed -i --follow-symlinks 's/sum/total/' src/billing.js"), "");
        assert.equal(noteFor("codex", unrelated), "");
        assert.match(noteFor("codex", quoted), /docs\/billing\.md/);
        writeFileSync(file, original);
    });

    it("answers how-does-it-work prompts up front, and stays out of off-topic questions", async () => {
        const ask = async (prompt, event = "prompt") =>
            dispatchHostEvent(
                event,
                { cwd: repo, session_id: `q-${Math.random()}`, prompt },
                { captureStdout: true, sessionStore: newStore(), envFlags: {} },
            );
        const answer = JSON.parse(
            await ask(
                "How does checkout compute the invoice total? Name every function with line numbers. Do not edit any files.",
            ),
        ).hookSpecificOutput.additionalContext;
        assert.match(
            answer,
            /src\/billing\.js\n {2}1-3 {2}computeInvoiceTotal[\s\S]*src\/cart\.js\n {2}2-2 {2}checkout/,
        );
        for (const prompt of [
            "How do I center a div in CSS?",
            "How should we write a good commit message for the invoice?",
            "How does photosynthesis work in plants?",
        ])
            assert.equal((await ask(prompt)).trim(), "", prompt);
    });

    it("uses the session id Claude Code exports", () => {
        const env = { CLAUDE_CODE_SESSION_ID: "from-claude-code" };
        const { envFlags } = buildHookRequest({ event: "pre-tool-use", parsedInput: {}, env });
        assert.equal(envFlags.claudeSessionId, "from-claude-code");
        const out = dispatchHostEvent(
            "codex-pre-tool",
            {
                cwd: repo,
                session_id: "from-claude-code",
                tool_name: "Bash",
                tool_input: { command: "plexer read src/cart.js:L1-L2" },
            },
            { captureStdout: true, sessionStore: newStore(), envFlags: { claudeSessionId: "from-claude-code" } },
        );
        assert.doesNotMatch(out, /--session/);
    });

    it("never nests a batch or cuts requested lines when other hosts rewrite a chain", () => {
        const rewrite = (command) => rewriteChainedExplorationToBatch(command, { repoRoot: repo, execCwd: repo });
        assert.equal(rewrite('plexer batch "read src/cart.js:L1-L2"; sed -n 1,3p src/billing.js'), null);
        assert.equal(rewrite("sed -n 1,200p src/billing.js; sed -n 200,400p src/billing.js"), null);
        assert.match(rewrite("sed -n 1,3p src/billing.js; sed -n 1,2p src/cart.js"), /_batch /);
    });
});
