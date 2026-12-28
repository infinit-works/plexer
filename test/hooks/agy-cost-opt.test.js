import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { buildGraph } from "../../src/graph/build.js";
import { handleAgyPreTool } from "../../src/hooks/adapters/agy.js";
import { dispatchHostEvent } from "../../src/hooks/dispatch.js";
import { handleAgyPreInvocation } from "../../src/hooks/engine/agy-prompt.js";
import { handleAgyPostTool, handleAgyStop } from "../../src/hooks/engine/post-tool.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";
import { emptyAgySession } from "../../src/util/session.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

function makeGitRepo(prefix, files) {
    const repo = mkdtempSync(join(tmpdir(), prefix));
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(repo, rel);
        mkdirSync(join(abs, ".."), { recursive: true });
        writeFileSync(abs, content, "utf8");
    }
    const git = (...args) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
            cwd: repo,
            stdio: "ignore",
        });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "init", "--no-gpg-sign");
    return repo;
}

describe("Antigravity hooks, Turn-0 ROI, and static overhead optimizations", () => {
    it("never clamps/rewrites explicit reads, searches, or test commands in agy-pre-tool, while keeping PATH fallback guard", async () => {
        const longLines = Array.from(
            { length: 260 },
            (_, i) => `export function step_${i + 1}(v) { return v + ${i + 1}; }`,
        );
        const repo = makeGitRepo("plexer-agy-no-rw-", {
            "package.json": JSON.stringify({ name: "no-rw", type: "module", scripts: { test: "node --test" } }),
            "src/big.js": `${longLines.join("\n")}\n`,
            "src/caller.js": 'import { step_1 } from "./big.js";\nexport const run = (v) => step_1(v);\n',
        });
        try {
            await buildGraph(repo, { force: true });
            const store = new Map();
            const sid = "agy-no-rw-1";
            const preState = emptyAgySession();
            preState.seenSpans = { "src/big.js": [[1, 200]] };
            preState.turn0Matched = true;
            preState.turn0SeenKeys = ["src/big.js"];
            store.set(sid, preState);

            const bigPath = join(repo, "src", "big.js");
            const calls = [
                { name: "read_file", args: { Path: bigPath } },
                { name: "read_file", args: { Path: bigPath, StartLine: 1, EndLine: 150 } },
                { name: "read_file", args: { Path: bigPath, StartLine: 1, EndLine: 150 } },
                { name: "view_file", args: { AbsolutePath: bigPath, StartLine: 10, EndLine: 40 } },
                { name: "grep_search", args: { Query: "step_1", SearchPath: repo } },
                { name: "grep_search", args: { Query: "step_1", SearchPath: repo } },
                { name: "find_by_name", args: { SearchDirectory: repo, Pattern: "*.js" } },
                { name: "run_command", args: { CommandLine: "npm test" } },
                { name: "run_command", args: { CommandLine: "vitest run src/big.test.js" } },
                { name: "run_command", args: { CommandLine: "pytest -v tests/" } },
                { name: "run_command", args: { CommandLine: "cargo test --workspace" } },
                { name: "run_command", args: { CommandLine: "go test ./..." } },
                { name: "run_command", args: { CommandLine: "rg step_1 src/" } },
                { name: "run_command", args: { CommandLine: "grep -rn step_1 src/" } },
                { name: "run_command", args: { CommandLine: "cat src/big.js" } },
                { name: "run_command", args: { CommandLine: "sed -n '1,40p' src/big.js" } },
                { name: "run_command", args: { CommandLine: "git log src/big.js" } },
                { name: "run_command", args: { CommandLine: "git diff" } },
                { name: "run_command", args: { CommandLine: "git diff" } },
                {
                    name: "run_command",
                    args: { CommandLine: "npx plexer read src/big.js:L1-L5", WaitMsBeforeAsync: 500 },
                },
            ];
            for (const toolCall of calls) {
                const res = JSON.parse(
                    handleAgyPreTool(
                        { conversationId: sid, workspacePaths: [repo], toolCall },
                        { captureStdout: true, sessionStore: store },
                    ),
                );
                assert.equal(res.decision, "allow", `must allow ${JSON.stringify(toolCall)}`);
                assert.equal(res.overwrite, undefined, `must not rewrite ${JSON.stringify(toolCall)}`);
            }

            // Only explicit `plexer` CLI calls get a PATH fallback guard when `plexer` is absent from PATH
            if (process.platform !== "win32") {
                const prevPath = process.env.PATH;
                process.env.PATH = "/nonexistent-plexer-bin-dir";
                try {
                    const guarded = JSON.parse(
                        handleAgyPreTool(
                            {
                                conversationId: sid,
                                workspacePaths: [repo],
                                toolCall: { name: "run_command", args: { CommandLine: "plexer callers step_1" } },
                            },
                            { captureStdout: true, sessionStore: store },
                        ),
                    );
                    assert.equal(guarded.decision, "allow");
                    assert.match(String(guarded.overwrite?.CommandLine || ""), /command -v plexer/);

                    const nonPlexer = JSON.parse(
                        handleAgyPreTool(
                            {
                                conversationId: sid,
                                workspacePaths: [repo],
                                toolCall: { name: "run_command", args: { CommandLine: "npm test" } },
                            },
                            { captureStdout: true, sessionStore: store },
                        ),
                    );
                    assert.equal(nonPlexer.overwrite, undefined, "non-plexer command stays untouched even off PATH");
                } finally {
                    process.env.PATH = prevPath;
                }
            }
        } finally {
            closeSqliteStores();
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("keeps Turn-0 compact on single-file and exploratory prompts, and abstains cleanly on low-confidence prose", async () => {
        const files = {
            "src/pricing.js":
                [
                    "export function computeDiscountedPrice(subtotal, discountRate = 0.1, currency = 'USD') {",
                    "    const clamped = Math.max(0, Math.min(1, discountRate));",
                    "    const net = Math.round(subtotal * (1 - clamped) * 100) / 100;",
                    "    return { net, currency };",
                    "}",
                    "export function formatPriceLabel(amount, currency = 'USD') {",
                    "    return `${currency} ${amount.toFixed(2)}`;",
                    "}",
                ].join("\n") + "\n",
        };
        for (let i = 0; i < 20; i++) {
            files[`src/extra_${i}.js`] =
                [
                    `import { computeDiscountedPrice } from "./pricing.js";`,
                    `export function computeExtraPricingVariant_${i}(subtotal, discountRate = 0.1, options = { mode: "standard" }) {`,
                    `    return computeDiscountedPrice(subtotal + ${i}, discountRate);`,
                    "}",
                ].join("\n") + "\n";
        }
        const repo = makeGitRepo("plexer-turn0-roi-", files);
        try {
            await buildGraph(repo, { force: true });

            // 1. Single-file named prompt stays compact (<= 2500B) while keeping source snippet and compact Further places
            const singleRaw = await handleAgyPreInvocation(
                {
                    conversationId: "t0-single",
                    workspacePaths: [repo],
                    prompt: "Update `computeDiscountedPrice` in `src/pricing.js` to reject negative subtotals.",
                },
                { captureStdout: true, sessionStore: new Map() },
            );
            const singleMsg = JSON.parse(singleRaw).injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
            assert.match(singleMsg, /src\/pricing\.js:L1-L5 {2}computeDiscountedPrice/);
            assert.ok(
                Buffer.byteLength(singleMsg, "utf8") <= 2500,
                `single-file Turn-0 expected <= 2500B, got ${Buffer.byteLength(singleMsg, "utf8")}B`,
            );
            const furtherIdx = singleMsg.indexOf("Further places, best first:");
            assert.ok(furtherIdx > 0, "expected compact Further places section");
            assert.doesNotMatch(
                singleMsg.slice(furtherIdx),
                /options = \{ mode:/,
                "Further places should strip verbose parameter signatures to compact symbol names",
            );

            // 2. Exploratory prompt (no named code) prints compact symbol-only Places list well under 1800B
            const expRaw = await dispatchHostEvent(
                "user-prompt-submit",
                {
                    session_id: "t0-exp",
                    cwd: repo,
                    prompt: "where are discounted prices formatted with a currency label",
                },
                { captureStdout: true, sessionStore: new Map(), envFlags: {} },
            );
            const expMsg = JSON.parse(expRaw).hookSpecificOutput?.additionalContext ?? "";
            assert.match(expMsg, /Places, best first:/);
            assert.match(expMsg, /src\/pricing\.js\n {2}6-8 {2}formatPriceLabel\n {2}1-5 {2}computeDiscountedPrice\n/);
            assert.doesNotMatch(expMsg, /discountRate = 0\.1/, "Places lines should omit verbose signatures");
            assert.ok(Buffer.byteLength(expMsg, "utf8") <= 1800);

            // 3. Unrelated prose prompt emits 0 B
            const unrelAgy = await handleAgyPreInvocation(
                {
                    conversationId: "t0-unrel",
                    workspacePaths: [repo],
                    prompt: "Draft quarterly hiring goals for the design operations team",
                },
                { captureStdout: true, sessionStore: new Map() },
            );
            assert.equal(unrelAgy.trim(), "{}");
        } finally {
            closeSqliteStores();
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("preserves full agy-post-tool -> agy-pre-invocation -> agy-stop drift delivery for both edit_file and shell edits", async () => {
        const makeFixture = () =>
            makeGitRepo("plexer-agy-drift-e2e-", {
                "src/math.js": "export function computeTotal(price, qty) {\n    return price * qty;\n}\n",
                "src/checkout.js":
                    'import { computeTotal } from "./math.js";\nexport function runCheckout(p, q) {\n    return computeTotal(p, q);\n}\n',
            });

        for (const mode of ["tool", "script"]) {
            const repo = makeFixture();
            try {
                await buildGraph(repo, { force: true });
                const store = new Map();
                const sid = `agy-drift-${mode}`;
                const mathPath = join(repo, "src", "math.js");

                await handleAgyPreInvocation(
                    {
                        conversationId: sid,
                        workspacePaths: [repo],
                        prompt: "Require a taxRate parameter on computeTotal in src/math.js.",
                    },
                    { captureStdout: true, sessionStore: store },
                );

                if (mode === "tool") {
                    const pre = JSON.parse(
                        handleAgyPreTool(
                            {
                                conversationId: sid,
                                workspacePaths: [repo],
                                toolCall: { name: "read_file", args: { Path: mathPath, StartLine: 1, EndLine: 3 } },
                            },
                            { captureStdout: true, sessionStore: store },
                        ),
                    );
                    assert.equal(pre.decision, "allow");
                    assert.equal(pre.overwrite, undefined);

                    writeFileSync(
                        mathPath,
                        "export function computeTotal(price, qty, taxRate) {\n    return price * qty * (1 + taxRate);\n}\n",
                    );
                    await handleAgyPostTool(
                        {
                            conversationId: sid,
                            workspacePaths: [repo],
                            toolCall: {
                                name: "edit_file",
                                args: {
                                    Path: mathPath,
                                    Target: "export function computeTotal(price, qty) {\n    return price * qty;\n}",
                                    Replacement:
                                        "export function computeTotal(price, qty, taxRate) {\n    return price * qty * (1 + taxRate);\n}",
                                },
                            },
                        },
                        { captureStdout: true, sessionStore: store },
                    );
                } else {
                    const cmd =
                        'node -e \'const fs=require("node:fs"); fs.writeFileSync("src/math.js", "export function computeTotal(price, qty, taxRate) {\\n    return price * qty * (1 + taxRate);\\n}\\n")\'';
                    const pre = JSON.parse(
                        handleAgyPreTool(
                            {
                                conversationId: sid,
                                workspacePaths: [repo],
                                toolCall: { name: "run_command", args: { CommandLine: cmd } },
                            },
                            { captureStdout: true, sessionStore: store },
                        ),
                    );
                    assert.equal(pre.decision, "allow");
                    assert.equal(pre.overwrite, undefined);
                    execFileSync("sh", ["-c", cmd], { cwd: repo });
                    await handleAgyPostTool(
                        {
                            conversationId: sid,
                            workspacePaths: [repo],
                            toolCall: { name: "run_command", args: { CommandLine: cmd } },
                        },
                        { captureStdout: true, sessionStore: store },
                    );
                }

                // Next agy-pre-invocation delivers the pending contract break warning
                const nextInv = JSON.parse(
                    await handleAgyPreInvocation(
                        { conversationId: sid, workspacePaths: [repo] },
                        { captureStdout: true, sessionStore: store },
                    ),
                );
                const adv = nextInv.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
                assert.match(adv, /contract break: computeTotal/, `${mode}: expected contract break in PreInvocation`);
                assert.match(adv, /src\/checkout\.js:L3/, `${mode}: expected broken caller in PreInvocation`);

                // agy-stop blocks until src/checkout.js is updated
                const stopRes = JSON.parse(
                    await handleAgyStop(
                        {
                            conversationId: sid,
                            workspacePaths: [repo],
                            terminationReason: "NO_TOOL_CALL",
                            fullyIdle: true,
                        },
                        { captureStdout: true, sessionStore: store },
                    ),
                );
                assert.equal(stopRes.decision, "continue", `${mode}: expected agy-stop to block unresolved break`);
                assert.match(stopRes.reason || "", /src\/checkout\.js:L3/);
            } finally {
                closeSqliteStores();
                rmSync(repo, { recursive: true, force: true });
            }
        }
    });

    it("keeps static rules/AGENTS.md and SKILL.md frontmatter + bodies lean", () => {
        const agents = readFileSync(join(REPO_ROOT, "rules", "AGENTS.md"), "utf8");
        const skill = readFileSync(join(REPO_ROOT, "skills", "plexer", "SKILL.md"), "utf8");
        const healthSkill = readFileSync(join(REPO_ROOT, "skills", "plexer-health", "SKILL.md"), "utf8");

        assert.ok(Buffer.byteLength(agents, "utf8") <= 720, `rules/AGENTS.md too large: ${Buffer.byteLength(agents)}B`);
        assert.ok(
            Buffer.byteLength(skill, "utf8") <= 2100,
            `skills/plexer/SKILL.md too large: ${Buffer.byteLength(skill)}B`,
        );
        assert.ok(
            Buffer.byteLength(healthSkill, "utf8") <= 2450,
            `skills/plexer-health/SKILL.md too large: ${Buffer.byteLength(healthSkill)}B`,
        );

        const descOf = (md) =>
            /^---\r?\n[\s\S]*?description:\s*>-\r?\n((?:[ \t]+.*\r?\n?)+)[\s\S]*?---/.exec(md)?.[1] ?? "";
        assert.ok(Buffer.byteLength(descOf(skill), "utf8") <= 450, "plexer skill description must stay <= 450B");
        assert.ok(Buffer.byteLength(descOf(healthSkill), "utf8") <= 320, "plexer-health description must stay <= 320B");
    });
});
