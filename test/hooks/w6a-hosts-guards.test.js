import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { mergePlexerHooks } from "../../src/claude/settings-merge.js";
import { createWorkingCapsuleStore } from "../../src/daemon/working-capsule.js";
import { checkSyntaxDeltaSync } from "../../src/graph/ast-guard.js";
import { buildGraph } from "../../src/graph/build.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { checkFileAstSlop } from "../../src/health/ast-slop.js";
import { dispatchHostEvent } from "../../src/hooks/dispatch.js";
import { runPostEditAstGuard } from "../../src/hooks/engine/ast-guard.js";
import {
    applyEditedFileGuard,
    fitAdvisories,
    resetEditBurstState,
} from "../../src/hooks/engine/post-tool/edit-blast.js";
import { handlePreCompactHook, handleSessionStartHook, handleTurn0Hook } from "../../src/hooks/engine/prompt.js";
import { SHELL_TOOL_RE } from "../../src/hooks/tool-names.js";
import { codexHookEntries } from "../../src/hosts/hooks.js";
import { instructionBody } from "../../src/hosts/instructions.js";
import { runRetract } from "../../src/hosts/retract.js";
import { runGlobalSetup } from "../../src/hosts/setup.js";
import { verifySetup } from "../../src/hosts/verify.js";
import { closeSqliteStores, openSqliteStore } from "../../src/storage/sqlite-store.js";
import { contextDirFor } from "../../src/util/paths.js";
import { emptyAgySession } from "../../src/util/session.js";

const require = createRequire(import.meta.url);
const { isUnwatchedTool } = require("../../src/hooks/client-rules.cjs");

function makeTmp(prefix) {
    return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(dir) {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
}

describe("Wave 6A Track 1A: host parity, coalescing, and guard precision", () => {
    it("wires Codex exec hook matcher, client-rules, E2E dispatch, and global AGENTS.md parity", async () => {
        const home = makeTmp("plexer-w6a-codex-home-");
        const repo = makeTmp("plexer-w6a-codex-repo-");
        try {
            const entries = codexHookEntries("/tmp/plexer-hooks.cjs");
            const pre = entries.find((e) => e.event === "PreToolUse");
            const post = entries.find((e) => e.event === "PostToolUse" && e.entry?.matcher?.includes("Bash"));
            assert.match(pre.entry.matcher, /\bexec\b/, "Codex PreToolUse matcher must include exec");
            assert.match(post.entry.matcher, /\bexec\b/, "Codex PostToolUse matcher must include exec");
            assert.equal(SHELL_TOOL_RE.test("exec"), true);
            assert.equal(
                isUnwatchedTool("codex-pre-tool", { tool_name: "exec", tool_input: { command: "sed -n '1,5p' a.js" } }),
                false,
            );
            assert.equal(
                isUnwatchedTool("codex-post-tool", { tool_name: "exec", tool_input: { command: "echo hi > a.js" } }),
                false,
            );

            // Global Codex instructions install, verify, and retract preserve user prose
            mkdirSync(join(home, ".codex"), { recursive: true });
            const agentsPath = join(home, ".codex", "AGENTS.md");
            writeFileSync(agentsPath, "# Custom Codex Notes\nKeep me intact.\n");
            const setupRes = runGlobalSetup({ home, agents: ["agents"], bin: false, shim: false });
            assert.ok(setupRes.hooks.some((r) => r.id === "codex-hooks"));
            assert.ok(setupRes.hooks.some((r) => r.id === "codex-instructions"));
            const installedText = readFileSync(agentsPath, "utf8");
            assert.ok(installedText.includes("Keep me intact."));
            assert.ok(installedText.includes("Replace serial reads"));
            assert.ok(!/plexer\s+(?:skeleton|ask)\b/.test(installedText));

            const verifyRes = verifySetup({ home, agents: ["agents"] });
            const instrCheck = verifyRes.components.find((c) => c.id === "codex-instructions");
            assert.equal(
                instrCheck?.status,
                "configured",
                `expected codex-instructions configured, got ${JSON.stringify(instrCheck)}`,
            );

            // E2E Codex exec PreToolUse (string command, cmd, and argv array) + PostToolUse
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(
                join(repo, "src", "app.js"),
                ["export function computeValue(x) {", "    return x * 2;", "}", ""].join("\n"),
            );
            writeFileSync(
                join(repo, "src", "use_app.js"),
                ['import { computeValue } from "./app.js";', "export const out = () => computeValue(2);", ""].join(
                    "\n",
                ),
            );
            initGitRepo(repo);
            execFileSync("git", ["add", "."], { cwd: repo });
            execFileSync("git", ["commit", "-q", "-m", "init codex repo"], { cwd: repo });
            await buildGraph(repo, { force: true, quiet: true });
            const store = new Map();
            const preStr = JSON.parse(
                dispatchHostEvent(
                    "codex-pre-tool",
                    {
                        session_id: "codex-exec-s1",
                        turn_id: "turn-1",
                        cwd: repo,
                        tool_name: "exec",
                        tool_input: { command: "sed -n '1,3p' src/app.js" },
                    },
                    { captureStdout: true, sessionStore: store },
                ),
            );
            assert.equal(preStr.hookSpecificOutput?.hookEventName, "PreToolUse");
            assert.match(String(preStr.hookSpecificOutput?.updatedInput?.command || ""), /plexer.*read/);

            const preCmd = JSON.parse(
                dispatchHostEvent(
                    "codex-pre-tool",
                    {
                        session_id: "codex-exec-s2",
                        turn_id: "turn-1",
                        cwd: repo,
                        tool_name: "exec",
                        tool_input: { cmd: "sed -n '1,3p' src/app.js" },
                    },
                    { captureStdout: true, sessionStore: store },
                ),
            );
            assert.match(String(preCmd.hookSpecificOutput?.updatedInput?.command || ""), /plexer.*read/);
            assert.match(String(preCmd.hookSpecificOutput?.updatedInput?.cmd || ""), /plexer.*read/);

            const preArr = JSON.parse(
                dispatchHostEvent(
                    "codex-pre-tool",
                    {
                        session_id: "codex-exec-s3",
                        turn_id: "turn-1",
                        cwd: repo,
                        tool_name: "exec",
                        tool_input: { command: ["bash", "-lc", "sed -n '1,3p' src/app.js"] },
                    },
                    { captureStdout: true, sessionStore: store },
                ),
            );
            assert.ok(Array.isArray(preArr.hookSpecificOutput?.updatedInput?.command));
            assert.match(String(preArr.hookSpecificOutput?.updatedInput?.command?.[2] || ""), /plexer.*read/);

            // Mutating exec triggers codex-pre-tool noteCommand + codex-post-tool contract break advisory
            const editCmd = "sed -i 's/computeValue/renamedComputeValue/' src/app.js";
            dispatchHostEvent(
                "codex-pre-tool",
                {
                    session_id: "codex-exec-edit",
                    turn_id: "turn-2",
                    cwd: repo,
                    tool_name: "exec",
                    tool_input: { command: editCmd },
                },
                { captureStdout: true, sessionStore: store },
            );
            writeFileSync(
                join(repo, "src", "app.js"),
                ["export function renamedComputeValue(x) {", "    return x * 2;", "}", ""].join("\n"),
            );
            const postRaw = await dispatchHostEvent(
                "codex-post-tool",
                {
                    session_id: "codex-exec-edit",
                    turn_id: "turn-2",
                    cwd: repo,
                    tool_name: "exec",
                    tool_input: { command: editCmd },
                    tool_response: { exit_code: 0 },
                },
                { captureStdout: true, sessionStore: store },
            );
            const postParsed = JSON.parse(postRaw);
            assert.match(
                String(postParsed.hookSpecificOutput?.additionalContext || ""),
                /computeValue.*gone|use_app\.js/i,
                `codex-post-tool on exec must report real breaking change: ${postRaw}`,
            );

            runRetract(repo, { home, apply: true, cache: false });
            const afterRetract = readFileSync(agentsPath, "utf8");
            assert.ok(afterRetract.includes("Keep me intact."));
            assert.ok(!afterRetract.includes("<!-- plexer:start -->"));
        } finally {
            closeSqliteStores();
            rmSync(home, { recursive: true, force: true });
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("removes Claude Read hooks and caps Claude post_edit_impact strictly to <=600B while preserving real breaks", async () => {
        const repo = makeTmp("plexer-w6a-claude-cap-");
        try {
            // Migrate legacy Claude settings containing Read hooks
            const legacy = {
                hooks: {
                    PreToolUse: [
                        {
                            matcher: "Read|Bash|Grep|Glob",
                            hooks: [{ type: "command", command: "node .claude/helpers/plexer-hooks.cjs pre-tool-use" }],
                        },
                    ],
                    PostToolUse: [
                        {
                            matcher: "Read|ExitPlanMode|Bash",
                            hooks: [
                                { type: "command", command: "node .claude/helpers/plexer-hooks.cjs post-tool-use" },
                            ],
                        },
                    ],
                },
            };
            const merged = mergePlexerHooks(legacy).merged;
            const preMatchers = merged.hooks.PreToolUse.map((e) => e.matcher);
            const postMatchers = merged.hooks.PostToolUse.map((e) => e.matcher);
            assert.ok(
                !preMatchers.some((m) => /\bRead\b/.test(m)),
                `Claude PreToolUse must not hook Read: ${preMatchers}`,
            );
            assert.ok(
                !postMatchers.some((m) => /\bRead\b/.test(m)),
                `Claude PostToolUse must not hook Read: ${postMatchers}`,
            );
            assert.ok(preMatchers.includes("Bash"));
            assert.ok(postMatchers.includes("Write|Edit|MultiEdit"));
            assert.ok(postMatchers.includes("ExitPlanMode|Bash"));

            // Create a repo with 10 callers of `computeInvoiceTotal(a, b)` so a breaking signature change would bloat without cap
            mkdirSync(join(repo, "src"), { recursive: true });
            const libPath = join(repo, "src", "billing.js");
            const origLib =
                "export function computeInvoiceTotal(amount, taxRate) {\n    return amount * (1 + taxRate);\n}\n";
            writeFileSync(libPath, origLib);
            for (let i = 1; i <= 10; i++) {
                writeFileSync(
                    join(repo, "src", `consumer_${i}.js`),
                    `import { computeInvoiceTotal } from "./billing.js";\nexport function runConsumer_${i}() { return computeInvoiceTotal(100, 0.1); }\n`,
                );
            }
            initGitRepo(repo);
            execFileSync("git", ["add", "."], { cwd: repo });
            execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
            await buildGraph(repo, { force: true, quiet: true });

            // Break signature (require 3rd arg)
            writeFileSync(
                libPath,
                "export function computeInvoiceTotal(amount, taxRate, currency) {\n    return `${currency}:${amount * (1 + taxRate)}`;\n}\n",
            );
            const store = new Map();
            const postRaw = await dispatchHostEvent(
                "post-tool-use",
                {
                    session_id: "claude-cap-1",
                    cwd: repo,
                    tool_name: "Edit",
                    tool_input: { file_path: libPath },
                    tool_response: { originalFile: origLib },
                },
                { captureStdout: true, sessionStore: store },
            );
            const parsed = JSON.parse(postRaw);
            const ctx = parsed.hookSpecificOutput?.additionalContext || "";
            assert.ok(ctx.length > 0, "breaking edit must still emit post-edit warning");
            assert.ok(
                Buffer.byteLength(ctx, "utf8") <= 600,
                `Claude post_edit_impact must stay <=600B, got ${Buffer.byteLength(ctx, "utf8")}B: ${ctx}`,
            );
            assert.match(ctx, /breaks|needs|args|consumer_/i, `breaking warning must be preserved in ${ctx}`);

            // Multi-file Bash edit across 6 files stays <=600B in Claude while still reporting real breaks
            for (let i = 1; i <= 6; i++) {
                writeFileSync(
                    join(repo, "src", `helper_${i}.js`),
                    `export function helperFn_${i}(x) { return x + ${i}; }\n`,
                );
                writeFileSync(
                    join(repo, "src", `caller_h_${i}.js`),
                    `import { helperFn_${i} } from "./helper_${i}.js";\nexport const callH_${i} = () => helperFn_${i}(1);\n`,
                );
            }
            execFileSync("git", ["add", "."], { cwd: repo });
            execFileSync("git", ["commit", "-q", "-m", "add helpers"], { cwd: repo });
            await buildGraph(repo, { force: true, quiet: true });
            const bashSession = new Map();
            const bashCmd = "sed -i 's/helperFn_/renamedHelperFn_/g' src/helper_*.js";
            dispatchHostEvent(
                "pre-tool-use",
                {
                    session_id: "claude-bash-cap",
                    cwd: repo,
                    tool_name: "Bash",
                    tool_input: { command: bashCmd },
                },
                { captureStdout: true, sessionStore: bashSession },
            );
            for (let i = 1; i <= 6; i++) {
                writeFileSync(
                    join(repo, "src", `helper_${i}.js`),
                    `export function renamedHelperFn_${i}(x) { return x + ${i}; }\n`,
                );
            }
            const bashPostRaw = await dispatchHostEvent(
                "post-tool-use",
                {
                    session_id: "claude-bash-cap",
                    cwd: repo,
                    tool_name: "Bash",
                    tool_input: { command: bashCmd },
                    tool_response: { exit_code: 0 },
                },
                { captureStdout: true, sessionStore: bashSession },
            );
            const bashCtx =
                (bashPostRaw.trim() ? JSON.parse(bashPostRaw) : {}).hookSpecificOutput?.additionalContext || "";
            assert.ok(bashCtx.length > 0, "multi-file breaking Bash edit must still emit advisory");
            assert.ok(
                Buffer.byteLength(bashCtx, "utf8") <= 600,
                `Claude multi-file Bash post_edit_impact must stay <=600B, got ${Buffer.byteLength(bashCtx, "utf8")}B`,
            );

            // fitAdvisories prioritizes alerts over lower-priority impact summaries under the 600B cap
            const alert1 = `⚠ contract break: fnA needs arg -> ${"a".repeat(295)}`;
            const alert2 = `⚠ contract break: fnB is gone -> ${"b".repeat(295)}`;
            const lowImpact = "[plexer] post-edit impact for src/a.js:\n • calls ← src/b.js:L2";
            const fitted = fitAdvisories([alert1, alert2, lowImpact].join("\n"), 600);
            assert.ok(
                Buffer.byteLength(fitted, "utf8") <= 600,
                `fitted advisory exceeded 600B: ${Buffer.byteLength(fitted, "utf8")}`,
            );
            assert.ok(fitted.includes("fnA needs arg"), "first alert must be kept");
            assert.ok(
                fitted.includes("fnB is gone"),
                "second alert must be kept (truncated) rather than dropped for impact",
            );
            assert.ok(
                !fitted.includes("[plexer] post-edit impact"),
                "lower-priority impact must not displace a truncated/dropped alert",
            );
        } finally {
            closeSqliteStores();
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("scopes working-capsule conflicts to checkout/worktree root, shortens UUIDs, and coalesces k=4+ parallel edits", async () => {
        const mainRepo = makeTmp("plexer-w6a-wt-main-");
        const linkedWt = `${mainRepo}-linked`;
        try {
            mkdirSync(join(mainRepo, "src"), { recursive: true });
            writeFileSync(join(mainRepo, "src", "core.js"), "export function sharedFn(x) { return x + 1; }\n");
            writeFileSync(
                join(mainRepo, "src", "caller.js"),
                'import { sharedFn } from "./core.js";\nexport const out = () => sharedFn(1);\n',
            );
            initGitRepo(mainRepo);
            execFileSync("git", ["add", "."], { cwd: mainRepo });
            execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: mainRepo });
            execFileSync("git", ["worktree", "add", "-q", "-b", "wt-branch", linkedWt], { cwd: mainRepo });

            const clock = 1_700_000_000_000;
            const capsule = createWorkingCapsuleStore({ nowFn: () => clock });
            const uuidA = "12345678-1234-4123-8123-123456789abc";
            const uuidB = "abcdef12-3456-4789-9abc-def012345678";
            capsule.recordEdit(mainRepo, {
                sessionId: uuidA,
                relFile: "src/core.js",
                symbols: ["sharedFn"],
                now: clock,
            });

            // Isolated linked worktree sharing common git dir must NOT see mainRepo edits
            const crossWt = capsule.detectSessionConflicts(linkedWt, {
                sessionId: uuidB,
                relFile: "src/core.js",
                symbols: ["sharedFn"],
                now: clock + 1000,
            });
            assert.deepEqual(crossWt, { direct: [], cone: [] });

            // Same checkout + same file detects conflict and formats UUID as short tag (never raw 36-char UUID)
            const sameWt = capsule.detectSessionConflicts(mainRepo, {
                sessionId: uuidB,
                relFile: "src/core.js",
                symbols: ["sharedFn"],
                now: clock + 1000,
            });
            assert.equal(sameWt.direct.length, 1);
            const warn = capsule.formatConflictWarning(sameWt);
            assert.match(warn, /\bs:12345678 on src\/core\.js\b/);
            assert.ok(!warn.includes(uuidA), `must not leak raw 36-char UUID: ${warn}`);

            // k=4+ parallel edit burst coalescing: coalesces refresh notifications while keeping syntax & contract breaks
            for (let i = 1; i <= 5; i++) {
                writeFileSync(
                    join(mainRepo, "src", `batch_${i}.js`),
                    `export function batchFn${i}(a) { return a + ${i}; }\n`,
                );
            }
            writeFileSync(
                join(mainRepo, "src", "batch_5_caller.js"),
                'import { batchFn5 } from "./batch_5.js";\nexport const call5 = () => batchFn5(1);\n',
            );
            await buildGraph(mainRepo, { force: true, quiet: true });
            await warmGrammars([join(mainRepo, "src", "batch_1.js")]);
            resetEditBurstState();

            const agyState = emptyAgySession();
            const refreshCalls = [];
            const baseOpts = {
                sessionId: "burst-session-1",
                onFileEdited: (root, rel) => refreshCalls.push(`${root}:${rel}`),
            };
            for (let i = 1; i <= 3; i++) {
                const abs = join(mainRepo, "src", `batch_${i}.js`);
                writeFileSync(abs, `export function batchFn${i}(a) { return a + ${i + 10}; }\n`);
                applyEditedFileGuard({
                    agyState,
                    repoRoot: mainRepo,
                    absEdited: abs,
                    rel: `src/batch_${i}.js`,
                    opts: baseOpts,
                });
            }
            // Edit #4 (burst k=4): introduce a REAL syntax error — must still fire!
            const abs4 = join(mainRepo, "src", "batch_4.js");
            const orig4 = readFileSync(abs4, "utf8");
            writeFileSync(abs4, "export function batchFn4(a { return a + ;\n");
            const adv4 = applyEditedFileGuard({
                agyState,
                repoRoot: mainRepo,
                absEdited: abs4,
                rel: "src/batch_4.js",
                opts: { ...baseOpts, originalText: orig4 },
            });
            assert.match(
                String(adv4 || ""),
                /syntax guard|parse error/i,
                "burst edit #4 must still surface real syntax error",
            );

            // Edit #5 (burst k=5): delete exported function used by batch_5_caller.js — must still surface break!
            const abs5 = join(mainRepo, "src", "batch_5.js");
            const orig5 = readFileSync(abs5, "utf8");
            writeFileSync(abs5, "export function renamedBatchFn5(a) { return a + 5; }\n");
            const adv5 = applyEditedFileGuard({
                agyState,
                repoRoot: mainRepo,
                absEdited: abs5,
                rel: "src/batch_5.js",
                opts: { ...baseOpts, originalText: orig5 },
            });
            assert.match(
                String(adv5 || ""),
                /batchFn5|breaks|gone/i,
                "burst edit #5 must still surface real contract break",
            );
            assert.ok(
                refreshCalls.length < 5,
                `expected k=4+ burst to coalesce refresh notifications (<5), got ${refreshCalls.length}`,
            );
        } finally {
            closeSqliteStores();
            try {
                execFileSync("git", ["worktree", "remove", "--force", linkedWt], { cwd: mainRepo });
            } catch {
                /* ignore */
            }
            rmSync(mainRepo, { recursive: true, force: true });
            rmSync(linkedWt, { recursive: true, force: true });
        }
    });

    it("eliminates Rust &raw / Luau syntax guard FPs, fixes Python None message, skips test/bench catches, and gates cross-crate helper_reinvention", async () => {
        const repo = makeTmp("plexer-w6a-guards-");
        try {
            await warmGrammars(["src/a.rs", "src/a.luau", "src/a.py", "src/a.js"]);

            // 1. Rust &raw (both variable borrows and Rust 1.82+/2024 &raw const / &raw mut)
            const validRust = [
                "fn inspect(raw: &str, val: &mut i32) -> (*const i32, *mut i32) {",
                "    let _a = &raw;",
                '    let _u = ("https://example.com", &raw);',
                "    let _b = std::ptr::from_ref(&raw);",
                "    let c = &raw const *val;",
                "    let m = &raw mut *val;",
                "    (c, m)",
                "}",
            ].join("\n");
            const rsOk = checkSyntaxDeltaSync("src/raw_borrow.rs", null, validRust);
            assert.equal(rsOk?.ok, true, `valid Rust &raw must not fail syntax guard: ${JSON.stringify(rsOk)}`);
            assert.equal(
                checkFileAstSlop("src/raw_borrow.rs", validRust, { fastGuard: true }).filter(
                    (f) => f.rule === "syntax_error",
                ).length,
                0,
            );

            const brokenRust = "fn broken(raw: &str) {\n    let x = &raw + ;\n}\n";
            const rsErr = checkSyntaxDeltaSync("src/raw_borrow.rs", null, brokenRust);
            assert.equal(rsErr?.ok, false, "real Rust syntax error must still fail syntax guard");

            // 2. Luau valid if-then-else + xpcall(...), leading |/& union/intersection types, and @native
            const validLuau = [
                "export type State =",
                '    | "idle"',
                '    | "running"',
                "export type Combined =",
                "    & { id: number }",
                "    & { name: string }",
                "local function run(a: number, b: number, c: number, d: number, fn: any, handler: any, ...)",
                "    local val = if a < b then xpcall(fn, handler, ...) elseif c > d then 1 else 2",
                "    local fast = @native function(x: number) return x + 1 end",
                "    return val, fast(1)",
                "end",
                "return { run = run }",
            ].join("\n");
            const luauOk = checkSyntaxDeltaSync("src/graph.luau", null, validLuau);
            assert.equal(
                luauOk?.ok,
                true,
                `valid Luau expressions must not fail syntax guard: ${JSON.stringify(luauOk)}`,
            );
            assert.equal(
                checkFileAstSlop("src/graph.luau", validLuau, { fastGuard: true }).filter(
                    (f) => f.rule === "syntax_error",
                ).length,
                0,
            );

            const brokenLuau = "local function bad(a, b\n    return a +\nend\n";
            const luauErr = checkSyntaxDeltaSync("src/graph.luau", null, brokenLuau);
            assert.equal(luauErr?.ok, false, "real Luau syntax error must still fail syntax guard");

            // 3. Python empty-return message says `None` (not JS `undefined`), and test/bench files skip empty_catch/fallback_masking
            const pyCatch = [
                "def load_item(path):",
                "    try:",
                "        return compute_value(path)",
                "    except Exception:",
                "        return",
            ].join("\n");
            const prodFindings = checkFileAstSlop("src/loader.py", pyCatch, { fastGuard: true });
            const fb = prodFindings.find((f) => f.rule === "fallback_masking");
            assert.ok(fb, `expected fallback_masking on production Python file, got ${JSON.stringify(prodFindings)}`);
            assert.match(fb.message, /returns `None`/);
            assert.ok(!fb.message.includes("undefined"), `Python finding must never say undefined: ${fb.message}`);

            const pyEmptyCatch = "def run():\n    try:\n        work()\n    except Exception:\n        pass\n";
            for (const testPath of [
                "tests/benchmark/engine_bench/compare.py",
                "benchmark/suite.py",
                "src/loader_test.py",
                "src/loader.test.py",
            ]) {
                const tf = checkFileAstSlop(testPath, pyCatch, { fastGuard: true }).filter(
                    (f) => f.rule === "fallback_masking" || f.rule === "empty_catch",
                );
                assert.equal(tf.length, 0, `expected 0 catch findings on ${testPath}, got ${JSON.stringify(tf)}`);
                const ef = checkFileAstSlop(testPath, pyEmptyCatch, { fastGuard: true }).filter(
                    (f) => f.rule === "fallback_masking" || f.rule === "empty_catch",
                );
                assert.equal(ef.length, 0, `expected 0 empty_catch on ${testPath}, got ${JSON.stringify(ef)}`);
            }
            const jsTestFallback = runPostEditAstGuard("src/sample.test.js", "try { work(); } catch (e) {}\n", {
                checkFileAstSlop: null,
                touchedLines: [1],
                warmGrammars: false,
            });
            assert.equal(jsTestFallback.filter((f) => f.rule === "empty_catch").length, 0);

            // 4. Cross-crate helper_reinvention gating vs same-crate enforcement
            const helperBody = [
                "pub fn format_label(prefix: &str, count: usize, active: bool) -> String {",
                "    let mut out = String::new();",
                "    out.push_str(prefix);",
                '    out.push_str(":");',
                "    if active {",
                '        out.push_str("on:");',
                "    } else {",
                '        out.push_str("off:");',
                "    }",
                "    out.push_str(&count.to_string());",
                "    out",
                "}",
            ].join("\n");
            mkdirSync(join(repo, "crates", "alpha", "src"), { recursive: true });
            mkdirSync(join(repo, "crates", "beta", "src"), { recursive: true });
            writeFileSync(join(repo, "crates", "alpha", "Cargo.toml"), '[package]\nname = "alpha"\n');
            writeFileSync(join(repo, "crates", "beta", "Cargo.toml"), '[package]\nname = "beta"\n');
            writeFileSync(join(repo, "crates", "alpha", "src", "fmt.rs"), `${helperBody}\n`);
            writeFileSync(
                join(repo, "crates", "alpha", "src", "dup.rs"),
                `${helperBody.replace("format_label", "format_label_dup")}\n`,
            );
            writeFileSync(
                join(repo, "crates", "beta", "src", "fmt.rs"),
                `${helperBody.replace("format_label", "format_beta_label")}\n`,
            );
            await buildGraph(repo, { force: true, quiet: true });
            const db = openSqliteStore(contextDirFor(repo), { readOnly: true });

            const crossCrate = checkFileAstSlop(
                "crates/beta/src/fmt.rs",
                readFileSync(join(repo, "crates", "beta", "src", "fmt.rs"), "utf8"),
                { fastGuard: true, db, repoRoot: repo, touchedLines: [1, 12] },
            ).filter((f) => f.rule === "helper_reinvention");
            assert.equal(
                crossCrate.length,
                0,
                `short cross-crate helper must not spam helper_reinvention: ${JSON.stringify(crossCrate)}`,
            );

            const sameCrate = checkFileAstSlop(
                "crates/alpha/src/dup.rs",
                readFileSync(join(repo, "crates", "alpha", "src", "dup.rs"), "utf8"),
                { fastGuard: true, db, repoRoot: repo, touchedLines: [1, 12] },
            ).filter((f) => f.rule === "helper_reinvention");
            assert.ok(sameCrate.length > 0, "same-crate helper duplication must still report helper_reinvention");

            // 5. Stale SessionStart:compact text regression check
            const store = new Map();
            const compactOut = await handleSessionStartHook(
                { session_id: "compact-check", cwd: repo, source: "compact" },
                { captureStdout: true, sessionStore: store },
            );
            const preCompactOut = await handlePreCompactHook(
                { session_id: "compact-check", cwd: repo },
                { captureStdout: true, sessionStore: store },
            );
            const turn0Out = await handleTurn0Hook(
                "claude",
                { session_id: "compact-check", cwd: repo, prompt: "Inspect format_label in crates/alpha/src/fmt.rs" },
                { captureStdout: true, sessionStore: store },
            );
            for (const text of [
                compactOut,
                preCompactOut,
                turn0Out,
                instructionBody({ hooks: true }),
                instructionBody({ hooks: false }),
            ]) {
                assert.ok(!/plexer\s+(?:skeleton|ask)\b/.test(text), `stale deprecated CLI command found: ${text}`);
            }
        } finally {
            closeSqliteStores();
            rmSync(repo, { recursive: true, force: true });
        }
    });
});
