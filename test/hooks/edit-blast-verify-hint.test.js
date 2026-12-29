import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { buildGraph } from "../../src/graph/build.js";
import { handleAgyPreTool } from "../../src/hooks/adapters/agy.js";
import { handleAgyPostTool } from "../../src/hooks/engine/post-tool.js";
import { formatPostEditImpactAdvisory } from "../../src/hooks/format.js";
import { contextDirFor } from "../../src/util/paths.js";
import { agySessionPath, emptyAgySession, readAgySession, writeAgySession } from "../../src/util/session.js";

function withTmpRepoAsync(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    return Promise.resolve()
        .then(() => fn(dir))
        .finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("Wave 5: Quiet once-per-prompt verify hint, format.js runnable test line & agy PreToolUse read-only skip", () => {
    it("emits <=115B once-per-prompt verify hint on first prod edit with coupled tests, stays silent on repeats/tests/untested, and resets on next prompt", async () => {
        await withTmpRepoAsync("plexer-w5-verify-hint-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            mkdirSync(join(repo, "test"), { recursive: true });
            writeFileSync(
                join(repo, "package.json"),
                JSON.stringify({ name: "hint-demo", type: "module", scripts: { test: "node --test" } }),
                "utf8",
            );
            const calcPath = join(repo, "src", "calc.js");
            const untestedPath = join(repo, "src", "orphan.js");
            const testPath = join(repo, "test", "calc.test.js");
            writeFileSync(calcPath, "export function add(a, b) {\n  return a + b;\n}\n", "utf8");
            writeFileSync(untestedPath, "export function idle(x) {\n  return x;\n}\n", "utf8");
            writeFileSync(
                testPath,
                'import { add } from "../src/calc.js";\nexport function run() { return add(1, 2); }\n',
                "utf8",
            );
            await buildGraph(repo, { force: true });
            const graph = loadGraphCached(contextDirFor(repo));

            const store = new Map();
            const st = emptyAgySession();
            st.promptTurnCount = 1;
            store.set("sid-verify", st);

            // 1. First substantive verified edit to src/calc.js -> emits compact 1-line verify hint (<=115 B)
            writeFileSync(calcPath, "export function add(a, b) {\n  return Number(a) + Number(b);\n}\n", "utf8");
            handleAgyPostTool(
                {
                    conversationId: "sid-verify",
                    cwd: repo,
                    workspacePaths: [repo],
                    toolCall: {
                        name: "edit_file",
                        args: {
                            Path: calcPath,
                            Target: "  return a + b;",
                            Replacement: "  return Number(a) + Number(b);",
                        },
                    },
                },
                { captureStdout: true, sessionStore: store, getGraph: () => graph },
            );
            const adv1 = store.get("sid-verify").pendingAdvisory;
            assert.equal(adv1, "[plexer] verify: plexer test src/calc.js (calc.test.js)");
            assert.doesNotMatch(adv1, /\(or:/, "verify hint must never suggest a raw test command");
            assert.ok(Buffer.byteLength(adv1, "utf8") <= 115);

            // 2. Second edit to src/calc.js in the same prompt -> strictly silent (null)
            store.get("sid-verify").pendingAdvisory = null;
            writeFileSync(calcPath, "export function add(a, b) {\n  return (a | 0) + (b | 0);\n}\n", "utf8");
            handleAgyPostTool(
                {
                    conversationId: "sid-verify",
                    cwd: repo,
                    workspacePaths: [repo],
                    toolCall: {
                        name: "edit_file",
                        args: {
                            Path: calcPath,
                            Target: "  return Number(a) + Number(b);",
                            Replacement: "  return (a | 0) + (b | 0);",
                        },
                    },
                },
                { captureStdout: true, sessionStore: store, getGraph: () => graph },
            );
            assert.equal(store.get("sid-verify").pendingAdvisory, null);

            // 3. New user prompt (promptTurnCount increments) -> re-emits once
            store.get("sid-verify").promptTurnCount = 2;
            writeFileSync(calcPath, "export function add(a, b) {\n  return a + b + 0;\n}\n", "utf8");
            handleAgyPostTool(
                {
                    conversationId: "sid-verify",
                    cwd: repo,
                    workspacePaths: [repo],
                    toolCall: {
                        name: "edit_file",
                        args: {
                            Path: calcPath,
                            Target: "  return (a | 0) + (b | 0);",
                            Replacement: "  return a + b + 0;",
                        },
                    },
                },
                { captureStdout: true, sessionStore: store, getGraph: () => graph },
            );
            assert.match(
                store.get("sid-verify").pendingAdvisory || "",
                /^\[plexer\] verify: plexer test src\/calc\.js/,
            );

            // 4. Editing a test file or an untested production file emits nothing (null)
            store.get("sid-verify").pendingAdvisory = null;
            writeFileSync(
                testPath,
                'import { add } from "../src/calc.js";\nexport function run() { return add(2, 3); }\n',
                "utf8",
            );
            handleAgyPostTool(
                {
                    conversationId: "sid-verify",
                    cwd: repo,
                    workspacePaths: [repo],
                    toolCall: {
                        name: "edit_file",
                        args: { Path: testPath, Target: "add(1, 2)", Replacement: "add(2, 3)" },
                    },
                },
                { captureStdout: true, sessionStore: store, getGraph: () => graph },
            );
            assert.equal(store.get("sid-verify").pendingAdvisory, null, "test file edits must stay silent");

            writeFileSync(untestedPath, "export function idle(x) {\n  return x + 1;\n}\n", "utf8");
            handleAgyPostTool(
                {
                    conversationId: "sid-verify",
                    cwd: repo,
                    workspacePaths: [repo],
                    toolCall: {
                        name: "edit_file",
                        args: { Path: untestedPath, Target: "  return x;", Replacement: "  return x + 1;" },
                    },
                },
                { captureStdout: true, sessionStore: store, getGraph: () => graph },
            );
            assert.equal(store.get("sid-verify").pendingAdvisory, null, "0 coupled tests must stay silent");

            // 5. Disk persistence round-trip (writeAgySession / readAgySession) preserves per-turn dedupe
            const diskSid = `sid-disk-verify-${process.pid}-${Date.now()}`;
            try {
                writeAgySession(diskSid, { ...emptyAgySession(), promptTurnCount: 1 });
                writeFileSync(calcPath, "export function add(a, b) {\n  return a + b + 1;\n}\n", "utf8");
                handleAgyPostTool(
                    {
                        conversationId: diskSid,
                        cwd: repo,
                        workspacePaths: [repo],
                        toolCall: {
                            name: "edit_file",
                            args: { Path: calcPath, Target: "  return a + b + 0;", Replacement: "  return a + b + 1;" },
                        },
                    },
                    { captureStdout: true, getGraph: () => graph },
                );
                const afterFirst = readAgySession(diskSid);
                assert.match(afterFirst.pendingAdvisory || "", /^\[plexer\] verify: plexer test src\/calc\.js/);
                afterFirst.pendingAdvisory = null;
                writeAgySession(diskSid, afterFirst);

                // Second edit in same prompt reads persisted session from disk -> must stay silent!
                writeFileSync(calcPath, "export function add(a, b) {\n  return a + b + 2;\n}\n", "utf8");
                handleAgyPostTool(
                    {
                        conversationId: diskSid,
                        cwd: repo,
                        workspacePaths: [repo],
                        toolCall: {
                            name: "edit_file",
                            args: { Path: calcPath, Target: "  return a + b + 1;", Replacement: "  return a + b + 2;" },
                        },
                    },
                    { captureStdout: true, getGraph: () => graph },
                );
                assert.equal(readAgySession(diskSid).pendingAdvisory ?? null, null);
            } finally {
                rmSync(agySessionPath(diskSid), { force: true });
            }
        });
    });

    it("emits workspace-aware cargo test verify hint and skips non-runnable Rust helper modules", async () => {
        await withTmpRepoAsync("plexer-w5-cargo-hint-", async (repo) => {
            mkdirSync(join(repo, "crates", "engine", "src"), { recursive: true });
            mkdirSync(join(repo, "crates", "engine", "tests", "common"), { recursive: true });
            writeFileSync(join(repo, "Cargo.toml"), '[workspace]\nmembers = ["crates/engine"]\n', "utf8");
            writeFileSync(
                join(repo, "crates", "engine", "Cargo.toml"),
                '[package]\nname = "engine-core"\nversion = "0.1.0"\n',
                "utf8",
            );
            const libPath = join(repo, "crates", "engine", "src", "eval.rs");
            writeFileSync(libPath, "pub fn eval(x: i32) -> i32 {\n    x + 1\n}\n", "utf8");
            writeFileSync(
                join(repo, "crates", "engine", "tests", "common", "mod.rs"),
                "pub fn setup_eval() -> i32 { 1 }\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "crates", "engine", "tests", "eval.rs"),
                "#[test]\nfn test_eval() { assert_eq!(2, 2); }\n",
                "utf8",
            );
            await buildGraph(repo, { force: true });
            const graph = loadGraphCached(contextDirFor(repo));

            const store = new Map();
            store.set("sid-rs", { ...emptyAgySession(), promptTurnCount: 1 });
            writeFileSync(libPath, "pub fn eval(x: i32) -> i32 {\n    x + 2\n}\n", "utf8");
            handleAgyPostTool(
                {
                    conversationId: "sid-rs",
                    cwd: repo,
                    workspacePaths: [repo],
                    toolCall: {
                        name: "edit_file",
                        args: { Path: libPath, Target: "    x + 1", Replacement: "    x + 2" },
                    },
                },
                { captureStdout: true, sessionStore: store, getGraph: () => graph },
            );
            const adv = store.get("sid-rs").pendingAdvisory;
            assert.equal(adv, "[plexer] verify: plexer test crates/engine/src/eval.rs (eval.rs)");
            assert.doesNotMatch(adv, /cargo test|\(or:/, "verify hint must route through plexer test, not raw cargo");
            assert.ok(Buffer.byteLength(adv, "utf8") <= 115);
        });
    });

    it("upgrades formatPostEditImpactAdvisory test line with compact runnable command and degrades cleanly under tight budget", () => {
        const impact = {
            symbols: ["computeTotal"],
            callers: [{ symbol: "checkout", file: "src/checkout.js", line: 3, relation: "calls" }],
            tests: ["test/billing.test.js"],
        };
        const withCmd = formatPostEditImpactAdvisory("src/billing.js", impact, [], {
            maxBytes: 780,
            testCmd: "node --test test/billing.test.js",
        });
        assert.match(withCmd, /• test: plexer test src\/billing\.js \(or: node --test test\/billing\.test\.js\)/);

        const noCmd = formatPostEditImpactAdvisory("src/billing.js", impact, [], { maxBytes: 780 });
        assert.match(noCmd, /• test: plexer test src\/billing\.js \(test\/billing\.test\.js\)/);

        const tight = formatPostEditImpactAdvisory("src/billing.js", { tests: ["test/billing.test.js"] }, [], {
            maxBytes: 90,
            testCmd: "npx vitest run --config very/long/path/vitest.config.ts test/billing.test.js",
        });
        assert.ok(tight && Buffer.byteLength(tight, "utf8") <= 90);
        assert.match(tight, /billing\.test\.js/);
    });

    it("skips noteCommand in handleAgyPreTool for provably read-only commands and keeps it for mutating/build commands", () => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-w5-agy-pre-"));
        try {
            const store = new Map();
            const noted = [];
            const spyNote = (_root, _sid, input) => {
                noted.push(input?.toolCall?.args?.CommandLine ?? "");
            };

            const readOnlyCmds = [
                "git status",
                "git log -n 5",
                "git grep foo",
                'plexer batch "read src/a.js"',
                'plexer batch "read src/a.js" "grep foo src"',
                'plexer grep "foo"',
                'plexer explore "how does x work"',
                "rg foo src/",
                "ls -la",
                "env",
                "uniq -c src/a.js",
                "tree src",
            ];
            for (const cmd of readOnlyCmds) {
                const raw = handleAgyPreTool(
                    {
                        conversationId: "sid-ro",
                        workspacePaths: [repo],
                        toolCall: { name: "run_command", args: { CommandLine: cmd } },
                    },
                    { captureStdout: true, sessionStore: store, noteCommand: spyNote },
                );
                assert.equal(JSON.parse(raw).decision, "allow");
            }
            assert.deepEqual(noted, [], "read-only commands must skip noteCommand completely");

            const mutatingOrBuildCmds = [
                "cargo check",
                "npm test",
                "git checkout -- src/a.js",
                "rm -f tmp.txt",
                "git status && rm -f tmp.txt",
                "rg foo > bar.txt",
                "env rm -rf src/a.js",
                "env -C repo python3 mutate.py",
                'plexer batch "exec -- rm -rf a.js"',
                'plexer batch "test"',
                `plexer batch '[{"cmd":"patch","file":"a.js"}]'`,
                "plexer batch --file cmds.json",
                "uniq src/a.js src/b.js",
                "tree -o out.txt",
            ];
            for (const cmd of mutatingOrBuildCmds) {
                handleAgyPreTool(
                    {
                        conversationId: "sid-ro",
                        workspacePaths: [repo],
                        toolCall: { name: "run_command", args: { CommandLine: cmd } },
                    },
                    { captureStdout: true, sessionStore: store, noteCommand: spyNote },
                );
            }
            assert.deepEqual(noted, mutatingOrBuildCmds, "non-read-only commands must still invoke noteCommand");
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });
});
