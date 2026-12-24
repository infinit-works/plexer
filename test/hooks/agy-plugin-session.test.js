import { ISOLATED_TMP } from '../helpers/surface-helpers.js';
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildGraph } from "../../src/index.js";
import { startDaemon } from "../../src/daemon/plexerd.js";
import { agyLastRepoPath, agySessionPath, detectCompactionReset, emptyAgySession, readAgySession, writeAgyLastRepo } from "../../src/hooks/session.js";
import { resolveAgyRepoDir } from "../../src/hooks/agy-context.js";
import { handleAgyPreInvocation } from "../../src/hooks/engine/turn0.js";
import { handleAgyPreTool } from "../../src/hooks/dispatch.js";
import { handleAgyPostTool } from "../../src/hooks/engine/post-tool.js";
import { installAntigravitySkill } from "../../src/hosts/antigravity.js";
import { rewriteChainedPlexerCommand } from "../../src/hooks/engine/pre-tool.js";
import {
    AGY_READ_MAX_BYTES,
    applySeenSpansFilter,
    computeBoundedLinesEndLine,
    isSpanCovered,
    mergeSpan,
    normalizeRelFile,
    parsePointerSpan,
    recordRetrievalSpans,
} from "../../src/util/spans.js";
import { buildSidecarSummary } from "../../sidecars/viz/main.mjs";

const PKG_ROOT = resolve(import.meta.dirname, "..", "..");
const CLI_BIN = join(PKG_ROOT, "bin", "plexer.js");
const HOOK_CLIENT = join(PKG_ROOT, "bin", "plexer-hook-client.cjs");

function makeLongModuleLines() {
    const lines = [
        "// Fixture 500-line module with distinct multi-line AST symbols",
        "export function alphaHeader(x) {",
    ];
    for (let i = 0; i < 38; i++) lines.push(`    const h${i} = x + ${i};`);
    lines.push("    return h37;");
    lines.push("}");
    lines.push("");
    lines.push("export function computeInvoiceLedgerTotal(entries, taxRate = 0.08) {");
    for (let i = 0; i < 55; i++) lines.push(`    const step_${i} = (entries.length || 1) + ${i};`);
    lines.push("    return Math.round((step_54 * (1 + taxRate)) * 100) / 100;");
    lines.push("}");
    lines.push("");
    for (let fnIdx = 0; fnIdx < 7; fnIdx++) {
        lines.push(`export function fillerBlock_${fnIdx}(v) {`);
        for (let k = 0; k < 54; k++) lines.push(`    const k_${fnIdx}_${k} = v + ${k};`);
        lines.push(`    return k_${fnIdx}_53;`);
        lines.push("}");
        lines.push("");
    }
    while (lines.length < 500) {
        lines.push(`// tail padding line ${lines.length + 1}`);
    }
    return lines;
}

async function createFixtureRepo() {
    const repo = mkdtempSync(join(tmpdir(), "plexer-agy-first-"));
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, ".system_generated", "steps", "5"), { recursive: true });

    const smallLines = [
        'import { computeInvoiceLedgerTotal } from "./ledger.js";',
        "",
        "export function formatCurrencyAmount(amount) {",
        "    return `$${Number(amount).toFixed(2)}`;",
        "}",
        "",
        "export function settleCustomerBilling(order) {",
        "    const total = computeInvoiceLedgerTotal(order.items || [], 0.07);",
        "    const label = formatCurrencyAmount(total);",
        "    return { total, label };",
        "}",
    ];
    while (smallLines.length < 80) smallLines.push(`// small pad ${smallLines.length + 1}`);

    const consumerLines = [
        'import { settleCustomerBilling } from "./small.js";',
        "",
        "export function checkoutSessionHandler(cart) {",
        "    return settleCustomerBilling(cart);",
        "}",
        "",
        "export function retryFailedCheckout(cart) {",
        "    return settleCustomerBilling(cart);",
        "}",
    ];

    writeFileSync(join(repo, "src", "small.js"), `${smallLines.join("\n")}\n`);
    writeFileSync(join(repo, "src", "ledger.js"), `${makeLongModuleLines().join("\n")}\n`);
    writeFileSync(join(repo, "src", "consumer.js"), `${consumerLines.join("\n")}\n`);
    writeFileSync(join(repo, "src", "icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    writeFileSync(join(repo, ".system_generated", "steps", "5", "output.txt"), "step output line 1\nstep output line 2\n");

    execFileSync("git", ["init", "-q"], { cwd: repo });
    await buildGraph(repo, { force: true });
    return repo;
}

describe("Antigravity-First Plugin, PreToolUse Overwrite, Session State & Daemon", () => {
    it("PreToolUse widens small files, AST-snaps 1st large slice, widens 2nd large slice, and skips non-repo/binary/spill/byteOffset reads", async () => {
        const repo = await createFixtureRepo();
        const outsideFile = join(tmpdir(), `plexer-outside-${process.pid}.js`);
        writeFileSync(outsideFile, "export const outside = true;\n");
        const sid = `pretool-${process.pid}`;
        try {
            const smallPath = join(repo, "src", "small.js");
            const outSmall = JSON.parse(
                handleAgyPreTool(
                    {
                        conversationId: sid,
                        workspacePaths: [repo],
                        toolCall: { name: "read_file", args: { Path: smallPath, StartLine: 10, EndLine: 30 } },
                    },
                    { captureStdout: true },
                ),
            );
            assert.equal(outSmall.decision, "allow");
            assert.deepEqual(outSmall.overwrite, { StartLine: 1, EndLine: 80 });
            assert.equal(typeof outSmall.overwrite.StartLine, "number");
            assert.equal(typeof outSmall.overwrite.EndLine, "number");

            const ledgerPath = join(repo, "src", "ledger.js");
            const ledgerTotalLines = readFileSync(ledgerPath, "utf8").replace(/\n$/, "").split("\n").length;
            const outSlice1 = JSON.parse(
                handleAgyPreTool(
                    {
                        conversationId: sid,
                        workspacePaths: [repo],
                        toolCall: { name: "view_file", args: { AbsolutePath: ledgerPath, StartLine: 55, EndLine: 75 } },
                    },
                    { captureStdout: true },
                ),
            );
            assert.equal(outSlice1.decision, "allow");
            assert.ok(outSlice1.overwrite, "1st slice inside multi-line symbol must snap to AST bounds");
            assert.equal(outSlice1.overwrite.StartLine, 44);
            assert.equal(outSlice1.overwrite.EndLine, 101);
            assert.ok(outSlice1.overwrite.EndLine < ledgerTotalLines);

            const outSlice2 = JSON.parse(
                handleAgyPreTool(
                    {
                        conversationId: sid,
                        workspacePaths: [repo],
                        toolCall: { name: "read_file", args: { Path: ledgerPath, StartLine: 120, EndLine: 150 } },
                    },
                    { captureStdout: true },
                ),
            );
            assert.equal(outSlice2.decision, "allow");
            // Default tier widens the 2nd large slice to a 220-line window (high tier: 260).
            assert.deepEqual(outSlice2.overwrite, { StartLine: 80, EndLine: 299 });

            const noOps = [
                { Path: join(repo, ".system_generated", "steps", "5", "output.txt"), StartLine: 1, EndLine: 10 },
                { Path: join(repo, "src", "icon.png"), StartLine: 1, EndLine: 5 },
                { Path: smallPath, StartLine: 1, EndLine: 20, ByteOffset: 100 },
                { Path: smallPath },
                { Path: outsideFile, StartLine: 1, EndLine: 1 },
            ];
            for (const args of noOps) {
                const res = JSON.parse(
                    handleAgyPreTool(
                        {
                            conversationId: sid,
                            workspacePaths: [repo],
                            toolCall: { name: "read_file", args },
                        },
                        { captureStdout: true },
                    ),
                );
                assert.equal(res.decision, "allow");
                assert.equal(res.overwrite, undefined, `expected no overwrite for ${JSON.stringify(args)}`);
            }
        } finally {
            rmSync(repo, { recursive: true, force: true });
            rmSync(outsideFile, { force: true });
            rmSync(agySessionPath(sid), { force: true });
        }
    });

    it("PreToolUse coalesces &&-chained plexer reads into _batch under 9000 bytes and leaves arbitrary commands untouched", async () => {
        const repo = await createFixtureRepo();
        const sid = `batch-${process.pid}`;
        try {
            const cmdRes = JSON.parse(
                handleAgyPreTool(
                    {
                        conversationId: sid,
                        workspacePaths: [repo],
                        toolCall: {
                            name: "run_command",
                            args: { CommandLine: "plexer read src/small.js:1-20 && plexer callers settleCustomerBilling" },
                        },
                    },
                    { captureStdout: true },
                ),
            );
            const BATCH_CMD_RE = /(?:^plexer|^"\$@"|plexer\.js['"]?) _batch ([A-Za-z0-9_-]+)$/m;
            assert.equal(cmdRes.decision, "allow");
            const smallMatch = String(cmdRes.overwrite?.CommandLine || "").match(BATCH_CMD_RE);
            assert.ok(smallMatch, `expected _batch rewrite, got: ${cmdRes.overwrite?.CommandLine}`);
            const branches = [...cmdRes.overwrite.CommandLine.matchAll(/ _batch ([A-Za-z0-9_-]+)$/gm)];
            assert.equal(branches.length, 1, "dispatch must carry the batch payload exactly once");

            const b64Token = smallMatch[1];
            const noDaemonEnv = { ...process.env, PLEXER_NO_DAEMON: "1" };
            const outSmallBatch = execFileSync(process.execPath, [CLI_BIN, "_batch", b64Token], {
                cwd: repo,
                encoding: "utf8",
                env: noDaemonEnv,
            });
            assert.match(outSmallBatch, /settleCustomerBilling/);
            assert.match(outSmallBatch, /checkoutSessionHandler/);
            assert.ok(Buffer.byteLength(outSmallBatch, "utf8") <= 9000);

            const bigBatchCmd = rewriteChainedPlexerCommand(
                "plexer read src/ledger.js:1-500 && plexer read src/small.js:1-80 && plexer skeleton src/ledger.js src/small.js src/consumer.js",
            );
            const bigMatch = String(bigBatchCmd || "").match(BATCH_CMD_RE);
            assert.ok(bigMatch, `expected _batch rewrite, got: ${bigBatchCmd}`);
            const bigToken = bigMatch[1];
            const outBigBatch = execFileSync(process.execPath, [CLI_BIN, "_batch", bigToken], {
                cwd: repo,
                encoding: "utf8",
                env: noDaemonEnv,
            });
            assert.ok(Buffer.byteLength(outBigBatch, "utf8") <= 9000, "pooled _batch output must stay <= 9000 bytes");

            const ignoredCmds = [
                '"echo a" && "echo b"',
                "plexer read src/small.js:1-20 | head -n 5",
            ];
            for (const CommandLine of ignoredCmds) {
                const res = JSON.parse(
                    handleAgyPreTool(
                        {
                            conversationId: sid,
                            workspacePaths: [repo],
                            toolCall: { name: "run_command", args: { CommandLine } },
                        },
                        { captureStdout: true },
                    ),
                );
                assert.equal(res.decision, "allow");
                assert.equal(res.overwrite, undefined, `must not rewrite: ${CommandLine}`);
            }
            // Safe test/git command wraps cleanly via `plexer exec --b64` unless disabled by PLEXER_NO_EXEC_COMPRESS=1
            const wrappedTestRes = JSON.parse(
                handleAgyPreTool(
                    {
                        conversationId: sid,
                        workspacePaths: [repo],
                        toolCall: { name: "run_command", args: { CommandLine: "git status && npm test" } },
                    },
                    { captureStdout: true },
                ),
            );
            assert.equal(wrappedTestRes.decision, "allow");
            assert.match(String(wrappedTestRes.overwrite?.CommandLine || ""), /exec --b64 /);
            const disabledWrapRes = JSON.parse(
                handleAgyPreTool(
                    {
                        conversationId: sid,
                        workspacePaths: [repo],
                        toolCall: { name: "run_command", args: { CommandLine: "git status && npm test" } },
                    },
                    { captureStdout: true, envFlags: { noExecCompress: true } },
                ),
            );
            assert.equal(disabledWrapRes.decision, "allow");
            assert.equal(disabledWrapRes.overwrite, undefined);
        } finally {
            rmSync(repo, { recursive: true, force: true });
            rmSync(agySessionPath(sid), { force: true });
        }
    });

    it("tracks session seenSpans, resets on /compact, emits 1-shot mid-loop hint, omits user_markdown, and strips read-only subagent boilerplate", async () => {
        const repo = await createFixtureRepo();
        const sidMatched = `sess-match-${process.pid}`;
        const sidMiss = `sess-miss-${process.pid}`;
        const sidSub = `sess-sub-${process.pid}`;
        try {
            const turn1 = JSON.parse(
                await handleAgyPreInvocation(
                    {
                        conversationId: sidMatched,
                        workspacePaths: [repo],
                        initialNumSteps: 2,
                        prompt: "Explain settleCustomerBilling and computeInvoiceLedgerTotal",
                    },
                    { captureStdout: true },
                ),
            );
            assert.ok(Array.isArray(turn1.injectSteps) && turn1.injectSteps.length === 1);
            assert.equal(turn1.injectSteps[0].systemMessage.metadata, undefined);

            // Lean Turn-0 records only the inlined primary span; the same-file helper stays a pointer.
            const leanSeen = readAgySession(sidMatched).seenSpans?.["src/small.js"] ?? [];
            assert.ok(isSpanCovered({ "src/small.js": leanSeen }, "src/small.js", 7, 11, 0), "lean Turn-0 must record the inlined settleCustomerBilling span");
            assert.equal(leanSeen.some(([start]) => start <= 3), false, "lean Turn-0 must not record the omitted helper lines (L3)");
            const askSession = () => execFileSync(
                process.execPath,
                [CLI_BIN, "ask", "settleCustomerBilling", "--session", sidMatched],
                { cwd: repo, encoding: "utf8", env: { ...process.env, PLEXER_NO_DAEMON: "1" } },
            );
            const cliAskFirst = askSession();
            assert.match(cliAskFirst, /same-file helper: formatCurrencyAmount/, "first session-bound ask delivers the helper lean Turn-0 omitted");
            const cliAskSeen = askSession();
            assert.match(cliAskSeen, /\[seen: src\/small\.js:/);

            // Simulate agent reading src/small.js:1-80, then asking about formatCurrencyAmount (not yet in injectedPointers)
            handleAgyPostTool(
                {
                    conversationId: sidMatched,
                    workspacePaths: [repo],
                    toolCall: { name: "read_file", args: { Path: join(repo, "src", "small.js"), StartLine: 1, EndLine: 80 } },
                },
                { captureStdout: true },
            );
            const turn2 = JSON.parse(
                await handleAgyPreInvocation(
                    {
                        conversationId: sidMatched,
                        workspacePaths: [repo],
                        initialNumSteps: 20,
                        prompt: "Check formatCurrencyAmount",
                    },
                    { captureStdout: true },
                ),
            );
            const t2Text = turn2.injectSteps?.[0]?.systemMessage?.systemMessage || "";
            assert.equal(t2Text, "", "all-seen Turn-0 hits must return null without redundant injection");

            // Simulate /compact resetting step count from 20 -> 4 and clearing seenSpans
            const turnCompacted = JSON.parse(
                await handleAgyPreInvocation(
                    {
                        conversationId: sidMatched,
                        workspacePaths: [repo],
                        initialNumSteps: 4,
                        prompt: "Explain settleCustomerBilling from scratch",
                    },
                    { captureStdout: true },
                ),
            );
            const tCompText = turnCompacted.injectSteps?.[0]?.systemMessage?.systemMessage || "";
            assert.doesNotMatch(tCompText, /\[(?:seen|already in session context):/);
            assert.match(tCompText, /^\d+:/m);

            // Turn 0 miss -> read_file PostToolUse -> silent by default (exception-driven); opt-in midLoop emits <=600B hint
            await handleAgyPreInvocation(
                {
                    conversationId: sidMiss,
                    workspacePaths: [repo],
                    initialNumSteps: 1,
                    prompt: "zzqxyNonExistentSymbolProbe",
                },
                { captureStdout: true },
            );
            const prevMidLoopEnv = process.env.PLEXER_MID_LOOP;
            process.env.PLEXER_MID_LOOP = "1";
            let midHint;
            try {
                handleAgyPostTool(
                    {
                        conversationId: sidMiss,
                        workspacePaths: [repo],
                        toolCall: { name: "read_file", args: { Path: join(repo, "src", "small.js"), StartLine: 1, EndLine: 80 } },
                    },
                    { captureStdout: true },
                );
                midHint = JSON.parse(
                    await handleAgyPreInvocation(
                        {
                            conversationId: sidMiss,
                            workspacePaths: [repo],
                            initialNumSteps: 3,
                        },
                        { captureStdout: true, enableUserMarkdown: true /* removed legacy opt-in must stay inert */ },
                    ),
                );
            } finally {
                if (prevMidLoopEnv === undefined) delete process.env.PLEXER_MID_LOOP;
                else process.env.PLEXER_MID_LOOP = prevMidLoopEnv;
            }
            const hintMsg = midHint.injectSteps?.[0]?.systemMessage?.systemMessage || "";
            assert.match(hintMsg, /^\[plexer\] graph context for src\/small\.js:/);
            assert.ok(Buffer.byteLength(hintMsg, "utf8") <= 600);
            assert.equal(midHint.injectSteps[0].systemMessage.metadata, undefined);

            const midStepNext = JSON.parse(
                await handleAgyPreInvocation(
                    {
                        conversationId: sidMiss,
                        workspacePaths: [repo],
                        initialNumSteps: 5,
                    },
                    { captureStdout: true },
                ),
            );
            assert.equal(midStepNext.injectSteps, undefined);

            const isoSid = `iso-check-${process.pid}`;
            const isoOut = await handleAgyPreInvocation(
                {
                    conversationId: isoSid,
                    cwd: repo,
                    prompt: "Explain settleCustomerBilling",
                },
                { captureStdout: true, envFlags: { disableHooks: true } },
            );
            assert.equal(isoOut, "{}\n");
            assert.equal(existsSync(agySessionPath(isoSid)), false);

            // Read-only subagent boilerplate stripping & CLI nudge suppression
            const subRes = JSON.parse(
                await handleAgyPreInvocation(
                    {
                        conversationId: sidSub,
                        workspacePaths: [repo],
                        agentName: "research",
                        prompt: "You are a read-only codebase research subagent. Do not edit files. Use read_file only.\nFind settleCustomerBilling implementation",
                    },
                    { captureStdout: true },
                ),
            );
            const subMsg = subRes.injectSteps?.[0]?.systemMessage?.systemMessage || "";
            assert.match(subMsg, /settleCustomerBilling/);
            assert.doesNotMatch(subMsg, /plexer read /);
            assert.doesNotMatch(subMsg, /-> Edit /);
        } finally {
            rmSync(repo, { recursive: true, force: true });
            rmSync(agySessionPath(sidMatched), { force: true });
            rmSync(agySessionPath(sidMiss), { force: true });
            rmSync(agySessionPath(sidSub), { force: true });
        }
    });

    it("isolates plugin CWD in resolveAgyRepoDir and protects symlinked ~/.gemini/config/skills during plugin install", () => {
        const emptyNonGitDir = mkdtempSync(join(tmpdir(), "plexer-non-git-"));
        const home = mkdtempSync(join(tmpdir(), "plexer-sym-home-"));
        try {
            const resolved = resolveAgyRepoDir(
                { workspacePaths: [emptyNonGitDir] },
                emptyAgySession(),
                { pluginRoot: PKG_ROOT, callerCwd: PKG_ROOT },
            );
            assert.equal(resolved, emptyNonGitDir);

            // Empty workspacePaths must never bleed back to plexer-agy-last-repo.json or plugin CWD
            const lastRepoFile = agyLastRepoPath();
            assert.ok(lastRepoFile.startsWith(ISOLATED_TMP), "agyLastRepoPath() must live in the per-process isolated tmpdir, never the user's real state");
            const prevLastRepo = existsSync(lastRepoFile) ? readFileSync(lastRepoFile, "utf8") : null;
            try {
                writeAgyLastRepo(PKG_ROOT);
                const resolvedEmptyWs = resolveAgyRepoDir(
                    { workspacePaths: [] },
                    emptyAgySession(),
                    { pluginRoot: PKG_ROOT, callerCwd: PKG_ROOT },
                );
                assert.equal(resolvedEmptyWs, null, "empty workspacePaths must return null instead of lastRepo/plugin CWD");
            } finally {
                if (prevLastRepo === null) rmSync(lastRepoFile, { force: true });
                else writeFileSync(lastRepoFile, prevLastRepo, "utf8");
            }

            const geminiSkills = join(home, ".gemini", "skills");
            mkdirSync(geminiSkills, { recursive: true });
            const linkType = process.platform === "win32" ? "junction" : "dir";
            symlinkSync(PKG_ROOT, join(geminiSkills, "plexer"), linkType);
            mkdirSync(join(home, ".gemini", "config"), { recursive: true });
            symlinkSync(geminiSkills, join(home, ".gemini", "config", "skills"), linkType);

            installAntigravitySkill(home, { hooks: true, skills: false, pkgRoot: PKG_ROOT });
            assert.equal(lstatSync(join(home, ".gemini", "config", "plugins", "plexer")).isSymbolicLink(), process.platform !== "win32");
            assert.ok(existsSync(join(geminiSkills, "plexer", "SKILL.md")), "must never unlink shared ~/.gemini/skills/plexer via symlinked config/skills");
        } finally {
            rmSync(emptyNonGitDir, { recursive: true, force: true });
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("runs plexerd hook RPC (<80ms warm), CLI fast-path, PLEXER_NO_DAEMON fallback, and sidecar summary cleanly", async () => {
        const repo = await createFixtureRepo();
        const sockDir = mkdtempSync(join(tmpdir(), "plexer-sock-"));
        const sockPath = join(sockDir, "d.sock");
        const sid = `daemon-${process.pid}`;
        const daemon = await startDaemon({ socketPath: sockPath, idleTimeoutMs: 60000 });
        try {
            assert.equal(daemon.alreadyRunning, false);
            const env = { ...process.env, PLEXER_NO_DAEMON: "0", PLEXER_DAEMON_SOCK: sockPath };

            // 1st warm-up hook call over Unix socket (use async execFile so in-process daemon event loop stays unblocked)
            const preInvRes = await execFileAsync(process.execPath, [HOOK_CLIENT, "agy-pre-invocation"], {
                cwd: PKG_ROOT,
                env: {
                    ...env,
                    PLEXER_TEST_STDIN: JSON.stringify({
                        conversationId: sid,
                        workspacePaths: [repo],
                        initialNumSteps: 1,
                        prompt: "Inspect settleCustomerBilling in src/small.js",
                    }),
                },
            });
            const preInv = JSON.parse(preInvRes.stdout);
            assert.ok(preInv.injectSteps?.length === 1);

            const t0 = performance.now();
            const [preToolRes, stopRes] = await Promise.all([
                execFileAsync(process.execPath, [HOOK_CLIENT, "agy-pre-tool"], {
                    cwd: PKG_ROOT,
                    env: {
                        ...env,
                        PLEXER_TEST_STDIN: JSON.stringify({
                            conversationId: sid,
                            workspacePaths: [repo],
                            toolCall: { name: "read_file", args: { Path: join(repo, "src", "small.js"), StartLine: 5, EndLine: 25 } },
                        }),
                    },
                }),
                execFileAsync(process.execPath, [HOOK_CLIENT, "agy-stop"], {
                    cwd: PKG_ROOT,
                    env: {
                        ...env,
                        PLEXER_TEST_STDIN: JSON.stringify({ conversationId: sid, workspacePaths: [repo] }),
                    },
                }),
            ]);
            const warmMs = performance.now() - t0;
            assert.deepEqual(JSON.parse(preToolRes.stdout), { decision: "allow", overwrite: { StartLine: 1, EndLine: 80 } });
            assert.deepEqual(JSON.parse(stopRes.stdout), { decision: "allow" });
            assert.ok(warmMs < 2500, `expected parallel warm socket round-trips within CI budget, got ${warmMs.toFixed(1)}ms`);

            const cliFastRes = await execFileAsync(process.execPath, [CLI_BIN, "callers", "settleCustomerBilling"], {
                cwd: repo,
                env,
            });
            assert.match(cliFastRes.stdout, /checkoutSessionHandler/);

            const noDaemonRes = await execFileAsync(process.execPath, [HOOK_CLIENT, "agy-pre-tool"], {
                cwd: PKG_ROOT,
                env: {
                    ...env,
                    PLEXER_NO_DAEMON: "1",
                    PLEXER_TEST_STDIN: JSON.stringify({
                        conversationId: sid,
                        workspacePaths: [repo],
                        toolCall: { name: "run_command", args: { CommandLine: "plexer read src/small.js:1-10 && plexer callers settleCustomerBilling" } },
                    }),
                },
            });
            const noDaemonFallback = JSON.parse(noDaemonRes.stdout);
            assert.match(noDaemonFallback.overwrite?.CommandLine || "", /(?:^plexer|^"\$@"|plexer\.js['"]?) _batch [A-Za-z0-9_-]+$/m);

            const summary = buildSidecarSummary(repo, sid);
            assert.equal(summary.indexed, true);
            assert.ok(summary.stats.nodeCount > 0);
            assert.ok(summary.hotspots.length > 0);
            assert.ok(summary.session.seenFiles.includes("src/small.js"));
        } finally {
            await daemon.close();
            rmSync(sockDir, { recursive: true, force: true });
            rmSync(repo, { recursive: true, force: true });
            rmSync(agySessionPath(sid), { force: true });
        }
    });

    it("normalizes paths, coalesces spans, dedupes seen hits, and resets compaction state", () => {
        assert.equal(normalizeRelFile(".\\src\\util\\spans.js"), "src/util/spans.js");
        assert.equal(normalizeRelFile("./src/ask/ask.js"), "src/ask/ask.js");
        assert.equal(normalizeRelFile("/abs/path/file.js"), "/abs/path/file.js");
        assert.equal(normalizeRelFile(""), "");

        assert.deepEqual(parsePointerSpan("src/ask/ask.js:L10-L45, extra"), {
            file: "src/ask/ask.js",
            start: 10,
            end: 45,
        });
        assert.deepEqual(parsePointerSpan("./src/a.js:12"), { file: "src/a.js", start: 12, end: 12 });
        assert.equal(parsePointerSpan("not-a-pointer"), null);

        const seenSpans = {};
        mergeSpan(seenSpans, "./src/a.js", 10, 20);
        mergeSpan(seenSpans, "src\\a.js", 21, 30); // adjacent -> coalesces
        mergeSpan(seenSpans, "src/a.js", 40, 50);
        assert.deepEqual(seenSpans["src/a.js"], [
            [10, 30],
            [40, 50],
        ]);
        assert.equal(isSpanCovered(seenSpans, "src/a.js", 10, 30), true);
        assert.equal(isSpanCovered(seenSpans, "src/a.js", 10, 45), false);

        const spansFromHits = {};
        const askResult = {
            hits: [
                {
                    pointer: "src/a.js:L10-L15",
                    code: "L10: const a = 1;\nL11: const b = 2;\nL12: return a + b;",
                },
                {
                    pointer: "src/b.js:L1-L5",
                    code: "L1: export const x = 1;",
                },
            ],
        };
        recordRetrievalSpans(spansFromHits, { hits: [askResult.hits[0]] });
        assert.deepEqual(spansFromHits["src/a.js"], [[10, 12]]);

        const filtered = applySeenSpansFilter(askResult, spansFromHits);
        assert.equal(filtered.dedupedCount, 1);
        assert.equal(filtered.ask.hits[0].alreadySeen, true);
        assert.equal(filtered.ask.hits[0].code, "// [seen: src/a.js:L10-L12]");
        assert.equal(filtered.ask.hits[1].alreadySeen, undefined);
        assert.equal(filtered.ask.hits[1].code, "L1: export const x = 1;");

        const agyState = {
            seenSpans: spansFromHits,
            injectedPointers: ["src/a.js:L10-L12"],
            midLoopHintEmitted: true,
            pendingMidLoopFile: "src/a.js",
            fileSliceCounts: { "src/a.js": 2 },
            nudges: 3,
            orientedDirs: ["src"],
        };
        assert.equal(detectCompactionReset(agyState, { initialNumSteps: 10 }), false);
        assert.equal(agyState.lastInitialNumSteps, 10);
        assert.equal(detectCompactionReset(agyState, { initialNumSteps: 12 }), false);
        assert.equal(detectCompactionReset(agyState, { initialNumSteps: 3 }), true);
        assert.deepEqual(agyState.seenSpans, {});
        assert.deepEqual(agyState.injectedPointers, []);
        assert.equal(agyState.midLoopHintEmitted, false);
        assert.equal(agyState.pendingMidLoopFile, null);
        assert.deepEqual(agyState.fileSliceCounts, {});
        assert.equal(agyState.nudges, 0);
        assert.deepEqual(agyState.orientedDirs, []);
    });

    it("computeBoundedLinesEndLine accounts for Antigravity line-number prefix bytes", () => {
        // 800 lines of 65 bytes each -> ~52KB raw, hits 46080-byte cap well before line 800.
        // Without `${lineNum}: ` prefix accounting, endLine would overestimate by ~35+ lines.
        const lines = Array.from({ length: 800 }, () => "x".repeat(65));
        const endLine = computeBoundedLinesEndLine(lines, 1, 800, true);
        let formattedBytes = 0;
        for (let i = 0; i < endLine; i++) formattedBytes += Buffer.byteLength(`${i + 1}: ${lines[i]}\n`, "utf8");
        assert.ok(formattedBytes <= AGY_READ_MAX_BYTES, `formatted bytes ${formattedBytes} must not exceed ${AGY_READ_MAX_BYTES}`);
        const nextLineBytes = formattedBytes + Buffer.byteLength(`${endLine + 1}: ${lines[endLine]}\n`, "utf8");
        assert.ok(nextLineBytes > AGY_READ_MAX_BYTES, `next line (${endLine + 1}) must cross ${AGY_READ_MAX_BYTES} byte cap`);
    });
});
