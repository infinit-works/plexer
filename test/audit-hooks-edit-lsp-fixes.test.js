import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import { buildGraph } from "../src/index.js";
import { loadGraphCached } from "../src/context/graph-store.js";
import { contextDirFor } from "../src/util/paths.js";
import { invalidateSpanIfModified, stampSeenMtime } from "../src/util/spans.js";
import { formatLeanTurn0 } from "../src/hooks/format.js";
import { queryMultiWorkspaceContext } from "../src/hooks/agy/multi-workspace.js";
import { computeReadPreToolWidening, evaluateAgyPreTool } from "../src/hooks/engine/pre-tool.js";
import { handleHostPreTool } from "../src/hooks/adapters/claude.js";
import { handleHostPostTool } from "../src/hooks/engine/post-tool.js";
import {
    evaluateSearchAndGatePreTool,
    rewriteShellExplorationCommand,
    unwrapHarmlessShellTail,
} from "../src/hooks/agy/shell-rewrite.js";
import { shouldAutoCompressCommand } from "../src/exec/compress.js";
import { collectPostEditLspAdvisory } from "../src/hooks/engine/lsp-delta.js";
import { createJsonRpcLspClient } from "../src/lsp/jsonrpc-client.js";
import { detectRepoLspTargets, resolveLuauLspExtras } from "../src/lsp/registry.js";
import { executeDiagAction } from "../src/cli/commands/verify.js";
import { workspacePath } from "../src/context/workspace-path.js";
import { runStructuralRefactor } from "../src/edit/refactor.js";
import { moveFileOrDir } from "../src/edit/move.js";

function makeTempDir(prefix) {
    return mkdtempSync(join(tmpdir(), prefix));
}

async function buildRepo(prefix, files) {
    const dir = makeTempDir(prefix);
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(dir, rel);
        mkdirSync(resolve(abs, ".."), { recursive: true });
        writeFileSync(abs, content, "utf8");
    }
    await buildGraph(dir, { force: true });
    return dir;
}

describe("1. Multi-root Turn-0, span-key alignment, and host adapters", () => {
    it("resolveSpanKeyPath matches leading repo-label dir first even when both repos share same relative path", () => {
        const root = makeTempDir("plexer-span-key-");
        try {
            const repoA = join(root, "repoAlpha");
            const repoB = join(root, "repoBeta");
            mkdirSync(join(repoA, "src"), { recursive: true });
            mkdirSync(join(repoB, "src"), { recursive: true });
            const fileA = join(repoA, "src", "index.js");
            const fileB = join(repoB, "src", "index.js");
            writeFileSync(fileA, "export const a = 1;\n");
            writeFileSync(fileB, "export const b = 2;\n");
            utimesSync(fileA, new Date("2024-01-01T00:00:00Z"), new Date("2024-01-01T00:00:00Z"));
            utimesSync(fileB, new Date("2025-06-01T00:00:00Z"), new Date("2025-06-01T00:00:00Z"));

            const agyState = { seenSpans: { "repoBeta/src/index.js": [[1, 1]] }, seenMtimes: {} };
            stampSeenMtime(agyState, "repoBeta/src/index.js", [repoA, repoB]);
            assert.equal(Math.round(agyState.seenMtimes["repoBeta/src/index.js"]), Math.round(new Date("2025-06-01T00:00:00Z").getTime()));

            // Must NOT falsely invalidate repoBeta when repoA has a different mtime
            const invalidated = invalidateSpanIfModified(agyState, "repoBeta/src/index.js", [repoA, repoB]);
            assert.equal(invalidated, false);
            assert.ok(agyState.seenSpans["repoBeta/src/index.js"]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("computeReadPreToolWidening matches both prefixed and unprefixed seenSpans keys", async () => {
        const longBody = Array.from({ length: 120 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join("\n") + "\n";
        const repo = await buildRepo("plexer-span-align-", { "src/app.js": longBody });
        try {
            const agyState = {
                seenSpans: { "src/app.js": [[1, 120]] },
                seenMtimes: {},
                turn0Matched: true,
                turn0SeenKeys: ["src/app.js"],
                editedInPrompt: false,
            };
            const plan = computeReadPreToolWidening(
                { Path: join(repo, "src", "app.js") },
                repo,
                agyState,
                { relPrefix: `${basename(repo)}/` },
            );
            assert.ok(plan?.softNudge, "expected unprefixed seenSpans to match prefixed multi-root lookup");
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("handleHostPreTool accepts lowercase `read` and propagates relPrefix; handleHostPostTool clears trackers on edit", async () => {
        const longBody = Array.from({ length: 120 }, (_, i) => `export const val${i + 1} = ${i + 1};`).join("\n") + "\n";
        const repoA = await buildRepo("plexer-claude-a-", { "src/index.js": longBody });
        const repoB = await buildRepo("plexer-claude-b-", { "src/index.js": longBody });
        try {
            const store = new Map();
            const sid = "multi-claude-sid";
            const labelB = basename(repoB);
            store.set(sid, {
                workspaceIndexedDirs: [resolve(repoA), resolve(repoB)],
                seenSpans: { [`${labelB}/src/index.js`]: [[1, 120]] },
                seenMtimes: {},
                turn0Matched: true,
                turn0SeenKeys: [`${labelB}/src/index.js`],
                editedInPrompt: false,
                fileSliceCounts: { [`${labelB}/src/index.js`]: 3 },
                lastFileReadEnd: { [`${labelB}/src/index.js`]: 120 },
                warnedReadKeys: [`${labelB}/src/index.js:1-120`],
                lastWarnedReadKey: `${labelB}/src/index.js:1-120`,
            });
            const sessionStore = store;

            const preRaw = handleHostPreTool("claude", {
                session_id: sid,
                cwd: repoA,
                tool_name: "read",
                tool_input: { file_path: join(repoB, "src", "index.js") },
            }, { captureStdout: true, sessionStore });
            const preParsed = JSON.parse(preRaw);
            assert.match(preParsed?.hookSpecificOutput?.additionalContext || "", /already in context/);

            // PostTool edit should clear trackers (fileSliceCounts, lastFileReadEnd, warnedReadKeys)
            handleHostPostTool("claude", {
                session_id: sid,
                cwd: repoA,
                tool_name: "Edit",
                tool_input: { file_path: join(repoB, "src", "index.js"), old_string: "val1 = 1", new_string: "val1 = 99" },
            }, { captureStdout: true, sessionStore });
            const after = store.get(sid);
            assert.equal(after.fileSliceCounts?.[`${labelB}/src/index.js`], undefined);
            assert.equal(after.lastFileReadEnd?.[`${labelB}/src/index.js`], undefined);
            assert.equal(after.lastWarnedReadKey, null);
        } finally {
            rmSync(repoA, { recursive: true, force: true });
            rmSync(repoB, { recursive: true, force: true });
        }
    });

    it("formatLeanTurn0 allows up to 3 short inline blocks for multi-root hits (vs 2 for single-repo)", () => {
        const makeHit = (repo, sym) => ({
            pointer: `${repo}/src/${sym}.js:L1-L3`,
            title: sym,
            repoLabel: repo,
            pinned: true,
            code: `L1: export function ${sym}() {\nL2:   return 1;\nL3: }`,
        });
        const askMulti = {
            multiRoot: true,
            hits: [makeHit("repoA", "alphaFn"), makeHit("repoB", "betaFn"), makeHit("repoC", "gammaFn")],
        };
        const outMulti = formatLeanTurn0(askMulti, { prompt: "Inspect alphaFn betaFn gammaFn", maxInlineTotalBytes: 3200 });
        const fencesMulti = (outMulti.match(/```/g) || []).length / 2;
        assert.equal(fencesMulti, 3);

        const askSingle = {
            multiRoot: false,
            hits: [
                { pointer: "src/a.js:L1-L3", title: "alphaFn", pinned: true, code: "L1: export function alphaFn() {\nL2:   return 1;\nL3: }" },
                { pointer: "src/b.js:L1-L3", title: "betaFn", pinned: true, code: "L1: export function betaFn() {\nL2:   return 2;\nL3: }" },
                { pointer: "src/c.js:L1-L3", title: "gammaFn", pinned: true, code: "L1: export function gammaFn() {\nL2:   return 3;\nL3: }" },
            ],
        };
        const outSingle = formatLeanTurn0(askSingle, { prompt: "Inspect alphaFn betaFn gammaFn", maxInlineTotalBytes: 3200 });
        const fencesSingle = (outSingle.match(/```/g) || []).length / 2;
        assert.equal(fencesSingle, 2);
    });

    it("queryMultiWorkspaceContext prefixes pointers consistently even when only one repo matches", async () => {
        const repoA = await buildRepo("plexer-mw-a-", { "src/alpha.js": "export function computeAlphaScore() { return 1; }\n" });
        const repoB = await buildRepo("plexer-mw-b-", { "src/beta.js": "export function formatBetaBadge() { return 'ok'; }\n" });
        try {
            const res = queryMultiWorkspaceContext([repoA, repoB], "Inspect formatBetaBadge implementation");
            assert.ok(res?.hits?.length > 0);
            assert.ok(res.hits[0].pointer.startsWith(`${basename(repoB)}/`), `expected ${basename(repoB)}/ prefix, got ${res.hits[0].pointer}`);
        } finally {
            rmSync(repoA, { recursive: true, force: true });
            rmSync(repoB, { recursive: true, force: true });
        }
    });
});

describe("2. Unbounded unseen read_file advisory nudge (never truncates)", () => {
    it("emits a per-file advisory nudge without overwrite for distinct unseen >=350L code files (capped)", async () => {
        const bigCode = Array.from({ length: 360 }, (_, i) => `export function fn_${i + 1}() { return ${i + 1}; }`).join("\n") + "\n";
        const smallCode = Array.from({ length: 40 }, (_, i) => `export const c_${i + 1} = ${i + 1};`).join("\n") + "\n";
        const repo = await buildRepo("plexer-unbounded-nudge-", {
            "src/big.js": bigCode,
            "src/big2.js": bigCode,
            "src/small.js": smallCode,
        });
        try {
            const agyState = { seenSpans: {} };
            const resSmall = evaluateAgyPreTool(
                { toolCall: { name: "read_file", args: { Path: join(repo, "src", "small.js") } } },
                { repoRoot: repo, agyState },
            );
            assert.equal(resSmall.overwrite, undefined);
            assert.equal(resSmall.additionalContext, undefined);

            const resBig = evaluateAgyPreTool(
                { toolCall: { name: "read_file", args: { Path: join(repo, "src", "big.js") } } },
                { repoRoot: repo, agyState },
            );
            assert.equal(resBig.decision, "allow");
            assert.equal(resBig.overwrite, undefined, "must NOT truncate unseen unbounded reads");
            assert.match(resBig.additionalContext || "", /plexer skeleton src\/big\.js/);

            // Distinct second large unseen file also receives the nudge without overwriting
            const resBig2 = evaluateAgyPreTool(
                { toolCall: { name: "read_file", args: { Path: join(repo, "src", "big2.js") } } },
                { repoRoot: repo, agyState },
            );
            assert.equal(resBig2.overwrite, undefined);
            assert.match(resBig2.additionalContext || "", /plexer skeleton src\/big2\.js/);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });
});

describe("3. Piped, repeated, and flag-rich shell-rewrite fixes", () => {
    it("rewrites repeated patterns when scope/flags differ, supports multi-stage tails, smart-case, -t, -ePAT, -n20, -ne, and classifies piped searches", async () => {
        const repo = await buildRepo("plexer-sr-audit-", {
            "src/a/calc.js": "export function computeScore(x) { return x * 2; }\n",
            "src/b/calc.ts": "export function computeScore(x: number) { return x * 3; }\n",
        });
        try {
            const absRepo = resolve(repo).replace(/\\/g, "/");
            const agyState = { seenSearchKeys: [`cmd:${absRepo}:grep\0computeScore\0--in\0src/a`] };

            // Exact same scope/flags -> suppressed
            assert.equal(rewriteShellExplorationCommand("rg computeScore src/a", { repoRoot: repo, agyState }), null);
            // Different scope -> MUST still rewrite!
            const diffScope = rewriteShellExplorationCommand("rg computeScore src/b", { repoRoot: repo, agyState });
            assert.ok(diffScope && diffScope.includes("grep") && diffScope.includes("src/b"));
            // Different flags -> MUST still rewrite!
            const diffFlag = rewriteShellExplorationCommand("rg -i computeScore src/a", { repoRoot: repo, agyState });
            assert.ok(diffFlag && diffFlag.includes("-i"));

            // Multi-stage harmless tails
            const sortHead = rewriteShellExplorationCommand("rg computeScore src/ | sort | head -n 15", { repoRoot: repo });
            assert.ok(sortHead && sortHead.includes("grep") && sortHead.includes("--max-lines 15"));
            const sortU = rewriteShellExplorationCommand("rg computeScore src/ | sort -u", { repoRoot: repo });
            assert.ok(sortU && sortU.includes("grep"));
            const sortUHead = rewriteShellExplorationCommand("rg computeScore src/ | sort -u | head -n 10", { repoRoot: repo });
            assert.ok(sortUHead && sortUHead.includes("--max-lines 10"));
            const uniqHead = rewriteShellExplorationCommand("rg computeScore src/ | uniq | head -n 8", { repoRoot: repo });
            assert.ok(uniqHead && uniqHead.includes("--max-lines 8"));

            // | wc -l is recognized by unwrapHarmlessShellTail, but NOT rewritten into multi-line grep -c or plexer read
            assert.deepEqual(unwrapHarmlessShellTail("rg computeScore src/ | wc -l"), {
                cmd: "rg computeScore src/",
                tailPipe: { headLines: null, tailLines: null, tailPlusStart: null, countLines: true },
            });
            assert.equal(rewriteShellExplorationCommand("rg computeScore src/ | wc -l", { repoRoot: repo }), null);
            assert.equal(rewriteShellExplorationCommand("cat src/a/calc.js | wc -l", { repoRoot: repo }), null);

            // Attached head -n20 and combined sed -ne
            const headAttached = rewriteShellExplorationCommand("head -n20 src/a/calc.js", { repoRoot: repo });
            assert.ok(headAttached && headAttached.includes("read") && headAttached.includes("src/a/calc.js:L1-L1"));
            const sedCombined = rewriteShellExplorationCommand("sed -ne '1,1p' src/a/calc.js", { repoRoot: repo });
            assert.ok(sedCombined && sedCombined.includes("read") && sedCombined.includes("src/a/calc.js:L1-L1"));

            // -S / --smart-case, -t / --type, attached -ePAT, --column, --vimgrep
            const smartLower = rewriteShellExplorationCommand("rg -S computescore src/", { repoRoot: repo });
            assert.ok(smartLower && smartLower.includes("-i"));
            const smartUpper = rewriteShellExplorationCommand("rg --smart-case computeScore src/", { repoRoot: repo });
            assert.ok(smartUpper && !smartUpper.includes(" -i "));
            const typeFlag = rewriteShellExplorationCommand("rg -t ts computeScore src/", { repoRoot: repo });
            assert.ok(typeFlag && typeFlag.includes("--ext .ts"));
            const typeEq = rewriteShellExplorationCommand("rg --type=js --column --vimgrep -ecomputeScore src/", { repoRoot: repo });
            assert.ok(typeEq && typeEq.includes("--ext .js") && typeEq.includes("computeScore"));

            // Piped search classification for dedup
            const dedupState = { seenSearchKeys: [] };
            const first = evaluateSearchAndGatePreTool({
                toolName: "run_command",
                effectiveCmd: "rg computeScore src/ | wc -l",
                repoRoot: repo,
                agyState: dedupState,
            });
            assert.equal(first, null);
            const second = evaluateSearchAndGatePreTool({
                toolName: "run_command",
                effectiveCmd: "rg computeScore src/ | wc -l",
                repoRoot: repo,
                agyState: dedupState,
            });
            assert.equal(second?.decision, "deny");
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });
});

describe("4. plexer diag activation, LSP seq freshness, client dedup, registry & multi-root diag", () => {
    it("compress auto-eligibility includes pyright/basedpyright and pre-tool emits diag tip before first edit even when piped", async () => {
        assert.equal(shouldAutoCompressCommand("pyright src/app.py"), true);
        assert.equal(shouldAutoCompressCommand("basedpyright src/app.py"), true);

        const repo = await buildRepo("plexer-diag-tip-", { "src/a.ts": "export const x: number = 1;\n" });
        try {
            const agyState = { editedInPrompt: false };
            const res = evaluateAgyPreTool(
                { toolCall: { name: "run_command", args: { CommandLine: "tsc --noEmit | head -n 20" } } },
                { repoRoot: repo, agyState },
            );
            assert.equal(res.decision, "allow");
            assert.match(res.additionalContext || "", /plexer diag/);

            // Throttled on second call
            const res2 = evaluateAgyPreTool(
                { toolCall: { name: "run_command", args: { CommandLine: "basedpyright src/" } } },
                { repoRoot: repo, agyState },
            );
            assert.equal(res2.additionalContext, undefined);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("lsp-delta detects same-millisecond fresh publishDiagnostics via monotonic seq when version is omitted", () => {
        const sameTs = Date.now();
        let seq = 1;
        let diags = [];
        const fakePool = {
            getCachedDiagnostics() {
                return { warm: true, langId: "python", diagnostics: diags, updatedAt: sameTs, version: null, seq };
            },
            notifyFileChanged() {
                seq = 2;
                diags = [{ file: "src/app.py", line: 2, col: 1, severity: "error", code: "reportGeneralTypeIssues", message: "bad type" }];
                return { warm: true, version: null };
            },
        };
        const agyState = {};
        const adv = collectPostEditLspAdvisory({
            repoRoot: "/tmp/fake-py-repo",
            absRoot: "/tmp/fake-py-repo",
            rel: "src/app.py",
            afterText: "x: int = 'bad'\n",
            agyState,
            touchedLines: [2],
            opts: { lspPool: fakePool },
        });
        assert.ok(adv && adv.includes("bad type"), `expected immediate fresh LSP advisory on same-ms seq bump, got: ${adv}`);
    });

    it("jsonrpc-client openOrUpdateDocument is a no-op when document text is unchanged", async () => {
        const repo = makeTempDir("plexer-rpc-noop-");
        try {
            const logFile = join(repo, "methods.log");
            const serverScript = join(repo, "fake-lsp.mjs");
            writeFileSync(serverScript, [
                "import { appendFileSync } from 'node:fs';",
                `const logPath = ${JSON.stringify(logFile)};`,
                "let buf = Buffer.alloc(0);",
                "function send(obj) { const b = Buffer.from(JSON.stringify(obj), 'utf8'); process.stdout.write(`Content-Length: ${b.length}\\r\\n\\r\\n`); process.stdout.write(b); }",
                "process.stdin.on('data', (chunk) => {",
                "  buf = Buffer.concat([buf, chunk]);",
                "  while (true) {",
                "    const sep = buf.indexOf('\\r\\n\\r\\n');",
                "    if (sep < 0) break;",
                "    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.slice(0, sep).toString('ascii'));",
                "    const len = Number(m[1]);",
                "    if (buf.length < sep + 4 + len) break;",
                "    const msg = JSON.parse(buf.slice(sep + 4, sep + 4 + len).toString('utf8'));",
                "    buf = buf.slice(sep + 4 + len);",
                "    appendFileSync(logPath, msg.method + '\\n');",
                "    if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } });",
                "    else if (msg.method === 'shutdown') send({ jsonrpc: '2.0', id: msg.id, result: null });",
                "    else if (msg.method === 'exit') process.exit(0);",
                "  }",
                "});",
            ].join("\n"));

            const client = createJsonRpcLspClient({ bin: process.execPath, args: [serverScript], cwd: repo, langId: "javascript" });
            try {
                await client.initialize(repo, { timeoutMs: 3000 });
                const absFile = join(repo, "a.js");
                const r1 = client.openOrUpdateDocument(absFile, "const a = 1;\n");
                const r2 = client.openOrUpdateDocument(absFile, "const a = 1;\n");
                const r3 = client.openOrUpdateDocument(absFile, "const a = 2;\n");
                assert.equal(r1.opened, true);
                assert.equal(r1.version, 1);
                assert.equal(r2.unchanged, true);
                assert.equal(r2.version, 1);
                assert.equal(r3.unchanged, false);
                assert.equal(r3.version, 2);
                await client.shutdown();
            } finally {
                if (!client.exited) await client.shutdown();
            }
            const methods = readFileSync(logFile, "utf8").trim().split("\n");
            assert.equal(methods.filter((m) => m === "textDocument/didOpen").length, 1);
            assert.equal(methods.filter((m) => m === "textDocument/didChange").length, 1);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("registry adds --sourcemap to lspExtraArgs, detects standalone .luau repos without skipAutoPostEdit, and guards Roblox repos", () => {
        const standalone = makeTempDir("plexer-luau-standalone-");
        const roblox = makeTempDir("plexer-luau-roblox-");
        try {
            mkdirSync(join(standalone, "src"), { recursive: true });
            writeFileSync(join(standalone, "src", "main.luau"), "local x: number = 1\nreturn x\n");
            writeFileSync(join(standalone, "sourcemap.json"), '{"name":"root"}\n');
            const extras = resolveLuauLspExtras(standalone);
            assert.ok(extras.lspExtraArgs.some((a) => a.startsWith("--sourcemap=")));
            assert.ok(extras.cliExtraArgs.some((a) => a.startsWith("--sourcemap=")));
            assert.equal(extras.missingRobloxDefs, false);

            const fakeSpec = [{
                id: "luau",
                configMarkers: [".luaurc", "default.project.json"],
                extensions: [".luau", ".lua"],
                lspBinaries: [[process.execPath, []]],
                cliFallback: [process.execPath, []],
            }];
            const standaloneTargets = detectRepoLspTargets(standalone, { extraSpecs: fakeSpec, replaceSpecs: true });
            assert.equal(standaloneTargets.length, 1);
            assert.equal(standaloneTargets[0].configFile, "*.luau");
            assert.equal(standaloneTargets[0].skipAutoPostEdit, false);

            writeFileSync(join(roblox, "default.project.json"), '{"name":"game","tree":{"$className":"DataModel"}}\n');
            const robloxTargets = detectRepoLspTargets(roblox, { extraSpecs: fakeSpec, replaceSpecs: true });
            assert.equal(robloxTargets.length, 1);
            assert.equal(robloxTargets[0].skipAutoPostEdit, true);
        } finally {
            rmSync(standalone, { recursive: true, force: true });
            rmSync(roblox, { recursive: true, force: true });
        }
    });

    it("multi-root plexer diag <file> without repo prefix only runs diagnostics on child repos where <file> exists", async () => {
        const wsRoot = makeTempDir("plexer-diag-ws-");
        try {
            const dirA = join(wsRoot, "svc-a");
            const dirB = join(wsRoot, "svc-b");
            mkdirSync(join(dirA, "src"), { recursive: true });
            mkdirSync(join(dirB, "src"), { recursive: true });
            writeFileSync(join(dirA, "src", "onlyA.ts"), "export const a = 1;\n");
            writeFileSync(join(dirB, "src", "onlyB.ts"), "export const b = 2;\n");
            mkdirSync(resolve(workspacePath(wsRoot), ".."), { recursive: true });
            writeFileSync(workspacePath(wsRoot), JSON.stringify({ version: 1, children: ["svc-a", "svc-b"] }), "utf8");

            const ranRepos = [];
            const outLines = [];
            let exitCode = 0;
            const fakePool = {
                async runDiagnostics(dir, opts) {
                    ranRepos.push({ repo: basename(dir), file: opts.file });
                    return { ok: true, source: "lsp", langId: "typescript", diagnostics: [], warm: true, elapsedMs: 1 };
                },
                async shutdownAll() {},
            };
            const ctx = {
                cwd: wsRoot,
                queryRoot: () => ".",
                getGlobalDir: () => null,
                io: { lspPool: fakePool },
                outLine: (s) => outLines.push(s),
                errLine: (s) => outLines.push(s),
                exit: (c) => { exitCode = c; },
            };

            await executeDiagAction(ctx, "src/onlyB.ts", { json: true });
            assert.equal(exitCode, 0);
            assert.deepEqual(ranRepos, [{ repo: "svc-b", file: "src/onlyB.ts" }]);
        } finally {
            rmSync(wsRoot, { recursive: true, force: true });
        }
    });
});

describe("5. refactor & move ergonomic and correctness fixes", () => {
    it("change-signature resolves bare <sym>, reports ambiguity cleanly, and pairs array passArg 1:1 with addParam", async () => {
        const repo = await buildRepo("plexer-ref-cs-", {
            "src/math.js": "export function calcTotal(price) {\n  return price;\n}\nexport function dupHelper() { return 1; }\n",
            "src/other.js": "export function dupHelper() { return 2; }\n",
            "src/caller.js": "import { calcTotal } from './math.js';\nexport const out = calcTotal(10);\n",
        });
        try {
            // Ambiguous bare symbol lists file:symbol choices
            const amb = await runStructuralRefactor(repo, "change-signature", ["dupHelper"], { addParam: ["x = 1"], apply: false });
            assert.equal(amb.ok, false);
            assert.match(amb.error, /src\/math\.js:dupHelper/);
            assert.match(amb.error, /src\/other\.js:dupHelper/);

            // Unambiguous bare symbol + 1:1 array passArg pairing (dry-run default preserved)
            const dry = await runStructuralRefactor(repo, "change-signature", ["calcTotal"], {
                addParam: ["tax = 0.1", "currency = 'USD'"],
                passArg: ["0.2", "'EUR'"],
            });
            assert.equal(dry.ok, true);
            assert.equal(dry.dryRun, true);
            const callerPlan = dry.plannedEdits.find((e) => e.file === "src/caller.js");
            assert.ok(callerPlan, "expected caller rewrite plan");
            assert.match(callerPlan.after, /calcTotal\(10, 0\.2, 'EUR'\)/);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("split-file accepts positional destination when --to is omitted", async () => {
        const repo = await buildRepo("plexer-ref-split-", {
            "src/bundle.js": "export function alphaOne() { return 1; }\n\nexport function betaTwo() { return 2; }\n",
            "src/use.js": "import { alphaOne, betaTwo } from './bundle.js';\nexport const sum = alphaOne() + betaTwo();\n",
        });
        try {
            const res = await runStructuralRefactor(repo, "split-file", ["src/bundle.js", "src/beta-only.js"], {
                symbols: "betaTwo",
                apply: true,
            });
            assert.equal(res.ok, true, res.error);
            assert.ok(existsSync(join(repo, "src", "beta-only.js")));
            assert.match(readFileSync(join(repo, "src", "use.js"), "utf8"), /beta-only\.js/);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("move handles trailing-slash non-existent dir, vi.mock/jest.mock/require.resolve, Python src/-layout + multiline/comma imports, artifact edges, and unindexed files in moved dirs", async () => {
        const repo = await buildRepo("plexer-mv-audit-", {
            "src/lib/tool.js": "export const toolVal = 42;\n",
            "src/test/tool.test.js": [
                "import { toolVal } from '../lib/tool.js';",
                "vi.mock('../lib/tool.js');",
                "jest.mock('../lib/tool.js');",
                "const p = require.resolve('../lib/tool.js');",
                "export const check = [toolVal, p];",
            ].join("\n") + "\n",
            "src/pkg/__init__.py": "",
            "src/pkg/mod.py": "def run_mod():\n    return 1\n",
            "src/pkg/other.py": "def run_other():\n    return 2\n",
            "src/pkg/consumer.py": [
                "import os, pkg.mod",
                "from pkg import (",
                "    mod,",
                "    other,",
                ")",
                "def use_all():",
                "    return (pkg.mod.run_mod(), mod.run_mod(), other.run_other())",
            ].join("\n") + "\n",
            "src/bundle_dir/a.js": "export const a = 1;\n",
            "src/bundle_dir/notes.bin": "raw unindexed file\n",
        });
        try {
            const graph1 = loadGraphCached(contextDirFor(repo));

            // 1. Trailing-slash destination that does not exist yet + vi.mock/jest.mock/require.resolve
            const mv1 = moveFileOrDir(repo, graph1, "src/lib/tool.js", "src/newdir/", { rebuildGraph: false });
            assert.equal(mv1.to, "src/newdir/tool.js");
            assert.ok(existsSync(join(repo, "src", "newdir", "tool.js")));
            const testAfter = readFileSync(join(repo, "src", "test", "tool.test.js"), "utf8");
            assert.match(testAfter, /vi\.mock\('\.\.\/newdir\/tool\.js'\)/);
            assert.match(testAfter, /jest\.mock\('\.\.\/newdir\/tool\.js'\)/);
            assert.match(testAfter, /require\.resolve\('\.\.\/newdir\/tool\.js'\)/);

            // 2. Python src/-layout + multiline from-import + comma-separated import
            await buildGraph(repo, { force: true });
            const graph2 = loadGraphCached(contextDirFor(repo));
            const mvPy = moveFileOrDir(repo, graph2, "src/pkg/mod.py", "src/pkg/sub/mod.py", { rebuildGraph: false });
            assert.equal(mvPy.to, "src/pkg/sub/mod.py");
            const pyAfter = readFileSync(join(repo, "src", "pkg", "consumer.py"), "utf8");
            assert.match(pyAfter, /import os, pkg\.sub\.mod/);
            assert.match(pyAfter, /from pkg\.sub import mod/);
            assert.match(pyAfter, /from pkg import \(\n\s+other,\n\)/);

            // 3. Directory move enumerates unindexed files on disk in files_moved
            await buildGraph(repo, { force: true });
            const graph3 = loadGraphCached(contextDirFor(repo));
            const mvDir = moveFileOrDir(repo, graph3, "src/bundle_dir", "src/moved_dir", { rebuildGraph: false });
            assert.equal(mvDir.files_moved, 2);
            assert.ok(existsSync(join(repo, "src", "moved_dir", "notes.bin")));

            // 4. Artifact edge direction (src -> tgt artifact link updates tgt artifact)
            writeFileSync(join(repo, "docs-link.md"), "See [a](src/moved_dir/a.js).\n");
            const synthGraph = {
                nodes: [
                    { id: "f1", kind: "file", path: "src/moved_dir/a.js" },
                    { id: "d1", kind: "doc", path: "docs-link.md" },
                ],
                edges: [
                    { source: "f1", target: "d1", relation: "doc_link" },
                ],
            };
            const mvArt = moveFileOrDir(repo, synthGraph, "src/moved_dir/a.js", "src/moved_dir/renamed.js", { rebuildGraph: false });
            assert.ok(mvArt.updated_artifacts.includes("docs-link.md"));
            assert.match(readFileSync(join(repo, "docs-link.md"), "utf8"), /src\/moved_dir\/renamed\.js/);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });
});
