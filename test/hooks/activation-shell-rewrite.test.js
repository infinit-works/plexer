import "../helpers/surface-helpers.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { buildGraph } from "../../src/index.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { contextDirFor } from "../../src/util/paths.js";
import { translatePosixBreToEre } from "../../src/search/user-regexp.js";
import { grepGraph } from "../../src/search/grep.js";
import { formatGrepResult } from "../../src/search/grep-cli.js";
import {
    rewriteChainedExplorationToBatch,
    rewriteShellExplorationCommand,
    unwrapHarmlessShellTail,
} from "../../src/hooks/agy/shell-rewrite.js";
import { evaluateAgyPreTool } from "../../src/hooks/engine/pre-tool.js";
import { agySessionPath, emptyAgySession, readAgySession } from "../../src/hooks/session.js";
import { handleAgyPreInvocation } from "../../src/hooks/engine/agy-prompt.js";
import { handleAgyPostTool } from "../../src/hooks/engine/post-tool.js";
import { decodeBatchPayload } from "../../src/cli/batch.js";
import { antigravityPluginRules } from "../../src/hosts/instructions.js";

function makeTempRepo() {
    const repo = mkdtempSync(join(tmpdir(), "plexer-act-v35-"));
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "pkg"), { recursive: true });
    writeFileSync(
        join(repo, "package.json"),
        JSON.stringify({ name: "act-v35", type: "module", scripts: { test: "node --test" } }),
    );
    writeFileSync(join(repo, "README.md"), "# Act v35\nvalidateToken docs\n");
    writeFileSync(
        join(repo, "src", "auth.js"),
        [
            "export const AUTH = { mode: 'strict' };",
            "export function validateToken(tok) {",
            "    return typeof tok === 'string' && tok.includes('.');",
            "}",
            "export function validateTokenStrict(tok) {",
            "    return validateToken(tok) && tok.startsWith('v2.');",
            "}",
            "// tail-1",
            "// tail-2",
            "// tail-3",
            "// tail-4",
        ].join("\n") + "\n",
    );
    writeFileSync(
        join(repo, "src", "app.js"),
        [
            "import { validateToken } from './auth.js';",
            "export function handle(t) {",
            "    return validateToken(t);",
            "}",
        ].join("\n") + "\n",
    );
    writeFileSync(
        join(repo, "pkg", "mod.luau"),
        ["local M = {}", "function M.run()", "    return 1", "end", "return M"].join("\n") + "\n",
    );
    return repo;
}

describe("Activation, BRE->ERE, Lossless Shell Rewrite & Guardrails", () => {
    it("translates POSIX BRE constructs to JS ERE and rejects unsupported backrefs/POSIX classes", () => {
        assert.equal(translatePosixBreToEre("AUTH\\.mode"), "AUTH\\.mode");
        assert.equal(translatePosixBreToEre("foo\\|bar"), "foo|bar");
        assert.equal(translatePosixBreToEre("reset()"), "reset\\(\\)");
        assert.equal(translatePosixBreToEre("registerCodec("), "registerCodec\\(");
        assert.equal(translatePosixBreToEre("\\(foo\\)\\+"), "(foo)+");
        assert.equal(
            translatePosixBreToEre("\\<validateToken\\>"),
            "(?<![A-Za-z0-9_])(?=[A-Za-z0-9_])validateToken(?<=[A-Za-z0-9_])(?![A-Za-z0-9_])",
        );
        // BRE literal backslash inside [...] and non-anchor ^ / $
        assert.equal(translatePosixBreToEre("[\\]"), "[\\\\]");
        assert.equal(translatePosixBreToEre("[\\d]"), "[\\\\d]");
        assert.equal(translatePosixBreToEre("$foo"), "\\$foo");
        assert.equal(translatePosixBreToEre("a^b"), "a\\^b");
        assert.equal(translatePosixBreToEre("^foo\\|^bar$"), "^foo|^bar$");
        assert.equal(translatePosixBreToEre("\\(a\\)\\1"), null);
        assert.equal(translatePosixBreToEre("[[:alpha:]]+"), null);
        assert.equal(translatePosixBreToEre("[unclosed"), null);
        assert.equal(translatePosixBreToEre("trailing\\"), null);
    });

    it("unwraps harmless 2>/dev/null and terminal | head/| tail while rejecting unsafe pipes/redirects", () => {
        assert.deepEqual(unwrapHarmlessShellTail('grep -rn "foo" src/ 2>/dev/null | head -n 40'), {
            cmd: 'grep -rn "foo" src/',
            tailPipe: { headLines: 40, tailLines: null, tailPlusStart: null },
        });
        assert.deepEqual(unwrapHarmlessShellTail("cat src/a.js | tail -n 20"), {
            cmd: "cat src/a.js",
            tailPipe: { headLines: null, tailLines: 20, tailPlusStart: null },
        });
        assert.equal(unwrapHarmlessShellTail('grep -rn "foo" src/ | grep -v bar'), null);
        assert.equal(unwrapHarmlessShellTail('grep -rn "foo" src/ > out.txt'), null);
        assert.equal(unwrapHarmlessShellTail("cat src/v2>/dev/null"), null);
        assert.equal(unwrapHarmlessShellTail('grep -rn "foo" src/ || echo ok'), null);
    });

    it("supports -A/-B/-w/-l/-c/-m/--ext in grepGraph and formatGrepResult", async () => {
        const repo = makeTempRepo();
        try {
            await buildGraph(repo, { force: true });
            const graph = loadGraphCached(contextDirFor(repo));
            const wordRes = grepGraph(graph, repo, "validateToken", { wordRegexp: true, in: "src" });
            assert.equal(wordRes.totalHits, 4);
            const listOut = formatGrepResult(wordRes, { filesWithMatches: true });
            assert.match(listOut, /src\/auth\.js/);
            assert.match(listOut, /src\/app\.js/);
            const countOut = formatGrepResult(wordRes, { countOnly: true });
            assert.match(countOut, /src\/auth\.js: 2/);
            assert.match(countOut, /src\/app\.js: 2/);

            const afterRes = grepGraph(graph, repo, "validateTokenStrict", { afterContext: 5, in: "src/auth.js" });
            const afterOut = formatGrepResult(afterRes, { explicitContext: true, afterContext: 5 });
            assert.match(afterOut, /\/\/ tail-3/);

            const extRes = grepGraph(graph, repo, "M\\.run", { ext: [".luau"] });
            assert.equal(extRes.filesSearched, 1);
            assert.equal(extRes.totalHits, 1);

            const maxRes = grepGraph(graph, repo, "validateToken", { maxCount: 1, in: "src/auth.js" });
            assert.equal(maxRes.totalHits, 1);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("rewrites piped/BRE/-A/-w/-l/-c/glob/awk/chained code searches and leaves unindexed/complex pipes raw", async () => {
        const repo = makeTempRepo();
        try {
            await buildGraph(repo, { force: true });

            assert.match(
                String(
                    rewriteShellExplorationCommand('grep -rn "validateToken" src/ 2>/dev/null | head -n 30', {
                        repoRoot: repo,
                    }),
                ),
                /plexer(?:\.js['"]?)? grep validateToken --max-lines 30 --in src/,
            );
            assert.match(
                String(rewriteShellExplorationCommand('git grep -n "validateToken\\|handle" src/', { repoRoot: repo })),
                /plexer(?:\.js['"]?)? grep 'validateToken\|handle' --in src/,
            );
            assert.match(
                String(
                    rewriteShellExplorationCommand('grep -n -A 6 "function validateTokenStrict" src/auth.js', {
                        repoRoot: repo,
                    }),
                ),
                /plexer(?:\.js['"]?)? grep 'function validateTokenStrict' -A 6 --in src\/auth\.js/,
            );
            assert.match(
                String(rewriteShellExplorationCommand('grep -n "M\\.run" pkg/*.luau', { repoRoot: repo })),
                /plexer(?:\.js['"]?)? grep 'M\\\.run' --in pkg --ext \.luau/,
            );
            assert.match(
                String(
                    rewriteShellExplorationCommand(`awk 'NR>=2 && NR<=6 {print NR": "$0}' src/auth.js`, {
                        repoRoot: repo,
                    }),
                ),
                /plexer(?:\.js['"]?)? read src\/auth\.js:L2-L6/,
            );
            assert.match(
                String(
                    rewriteChainedExplorationToBatch(
                        'grep -n "validateToken" src/auth.js && grep -n "handle" src/app.js',
                        { repoRoot: repo },
                    ),
                ),
                /plexer(?:\.js['"]?)? _batch /,
            );

            // Lossless negatives & edge-case regressions
            assert.equal(rewriteShellExplorationCommand('grep -n "validateToken" README.md', { repoRoot: repo }), null);
            assert.equal(
                rewriteShellExplorationCommand('grep -rn "validateToken" src/ README.md', { repoRoot: repo }),
                null,
            );
            assert.equal(
                rewriteShellExplorationCommand('grep -rn "validateToken" src/ || echo CLEAN', { repoRoot: repo }),
                null,
            );
            assert.equal(
                rewriteChainedExplorationToBatch('grep -rn "validateToken" src/ || echo CLEAN', { repoRoot: repo }),
                null,
            );
            assert.equal(rewriteShellExplorationCommand('grep -m 0 "validateToken" src/', { repoRoot: repo }), null);
            assert.equal(
                rewriteShellExplorationCommand("awk 'NR==0,NR==5 {print}' src/auth.js", { repoRoot: repo }),
                null,
            );
            assert.equal(
                rewriteShellExplorationCommand('grep -n "validateToken" src/auth.js pkg/*.luau', { repoRoot: repo }),
                null,
            );
            assert.equal(rewriteShellExplorationCommand('grep -n "validateToken" *.js', { repoRoot: repo }), null);
            assert.equal(
                rewriteChainedExplorationToBatch("cd src && plexer read auth.js:L1-L3 && grep -n handle app.js", {
                    repoRoot: repo,
                }),
                null,
            );

            // Combined/attached CLI flags (-wl, -A2) work without being treated as literal patterns
            const plexerBin = resolve(import.meta.dirname, "..", "..", "bin", "plexer.js");
            const combinedOut = execFileSync(
                process.execPath,
                [plexerBin, "grep", "-wl", "validateToken", "--in", "src"],
                {
                    cwd: repo,
                    encoding: "utf8",
                    env: { ...process.env, PLEXER_NO_DAEMON: "1" },
                },
            );
            assert.match(combinedOut, /src\/auth\.js/);
            assert.match(combinedOut, /src\/app\.js/);
            const attachedAOut = execFileSync(
                process.execPath,
                [plexerBin, "grep", "-A5", "validateTokenStrict", "--in", "src/auth.js"],
                {
                    cwd: repo,
                    encoding: "utf8",
                    env: { ...process.env, PLEXER_NO_DAEMON: "1" },
                },
            );
            assert.match(attachedAOut, /tail-3/);

            // Multi-pattern -e combines into single alternation
            assert.match(
                String(rewriteShellExplorationCommand("grep -rn -e validateToken -e handle src/", { repoRoot: repo })),
                /plexer(?:\.js['"]?)? grep '\(\?:validateToken\)\|\(\?:handle\)' --in src/,
            );

            // PreToolUse end-to-end chained rewrite
            const res = evaluateAgyPreTool(
                {
                    toolCall: {
                        name: "run_command",
                        args: { CommandLine: 'grep -n "validateToken" src/auth.js && grep -n "handle" src/app.js' },
                    },
                },
                { repoRoot: repo, agyState: emptyAgySession() },
            );
            assert.match(String(res?.overwrite?.CommandLine || ""), /_batch /);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("keeps NC 0B, suppresses /compact notices, and tracks grade activation metrics", async () => {
        const repo = makeTempRepo();
        try {
            await buildGraph(repo, { force: true });

            // Negative control README typo -> strictly 0 B
            const ncStore = new Map();
            const ncRaw = await handleAgyPreInvocation(
                {
                    conversationId: "nc-1",
                    cwd: repo,
                    workspacePaths: [repo],
                    prompt: "Fix the typo `docs` -> `documentation` in `README.md`.",
                },
                { captureStdout: true, sessionStore: ncStore },
            );
            assert.equal(ncRaw.includes("[plexer]"), false);

            const proseRaw = await handleAgyPreInvocation(
                {
                    conversationId: "prose-1",
                    cwd: repo,
                    workspacePaths: [repo],
                    prompt: "Draft a blog post about optimizing our weekly engineering workflow.",
                },
                { captureStdout: true, sessionStore: new Map() },
            );
            assert.equal(proseRaw.includes("[plexer]"), false);

            // High-context transcripts never emit /compact notices
            const highTxPath = join(repo, "plexer", ".cache", "high-ctx.jsonl");
            mkdirSync(join(repo, "plexer", ".cache"), { recursive: true });
            writeFileSync(
                highTxPath,
                `${JSON.stringify({ step_index: 20, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 195000 })}\n`,
            );
            const highRaw = await handleAgyPreInvocation(
                {
                    conversationId: "high-ctx-1",
                    cwd: repo,
                    workspacePaths: [repo],
                    transcriptPath: highTxPath,
                    invocationNum: 20,
                    prompt: "Inspect `validateToken` in src/auth.js",
                },
                { captureStdout: true, sessionStore: new Map() },
            );
            assert.doesNotMatch(highRaw, /\/compact|pricing cliff/i);

            // PostTool raw greps stay silent (no naggy raw-grep advisory tip)
            const stStore = new Map();
            handleAgyPostTool(
                {
                    conversationId: "rg-1",
                    cwd: repo,
                    workspacePaths: [repo],
                    toolCall: { name: "run_command", args: { CommandLine: 'grep -n "version" package.json' } },
                },
                { captureStdout: true, sessionStore: stStore },
            );
            handleAgyPostTool(
                {
                    conversationId: "rg-1",
                    cwd: repo,
                    workspacePaths: [repo],
                    toolCall: { name: "run_command", args: { CommandLine: 'grep -n "Act" README.md' } },
                },
                { captureStdout: true, sessionStore: stStore },
            );
            assert.equal(stStore.get("rg-1")?.pendingAdvisory ?? null, null);
            handleAgyPostTool(
                {
                    conversationId: "rg-1",
                    cwd: repo,
                    workspacePaths: [repo],
                    toolCall: { name: "run_command", args: { CommandLine: 'grep -rn "foo" src/ | grep -v bar' } },
                },
                { captureStdout: true, sessionStore: stStore },
            );
            assert.equal(stStore.get("rg-1")?.pendingAdvisory ?? null, null);
            handleAgyPostTool(
                {
                    conversationId: "rg-1",
                    cwd: repo,
                    workspacePaths: [repo],
                    toolCall: { name: "run_command", args: { CommandLine: 'grep -rn "baz" src/ | grep -v qux' } },
                },
                { captureStdout: true, sessionStore: stStore },
            );
            assert.equal(stStore.get("rg-1")?.pendingAdvisory ?? null, null);

            const hookRunner = resolve(import.meta.dirname, "..", "..", "bin", "plexer-hook-run.sh");
            const hookClient = resolve(import.meta.dirname, "..", "..", "bin", "plexer-hook-client.cjs");
            const fastSid = `rg-fast-${process.pid}-${Date.now()}`;
            try {
                const runHook = (cmd) =>
                    execFileSync("sh", [hookRunner, hookClient, "agy-post-tool"], {
                        input: JSON.stringify({
                            conversationId: fastSid,
                            cwd: repo,
                            workspacePaths: [repo],
                            toolCall: { name: "run_command", args: { CommandLine: cmd } },
                        }),
                        encoding: "utf8",
                        env: { ...process.env, PLEXER_NO_DAEMON: "1" },
                    });
                runHook('grep -rn "foo" src/ | grep -v bar');
                runHook('grep -rn "baz" src/ | grep -v qux');
                assert.equal(readAgySession(fastSid)?.pendingAdvisory ?? null, null);
            } finally {
                rmSync(agySessionPath(fastSid), { force: true });
            }
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("hardens lossless shell rewrites for graph-aware --exclude-dir, safe braces, multi-range sed/nl pipes, regex $ anchors, multi-repo grep, and leading ~/", async () => {
        const repoA = makeTempRepo();
        const repoB = makeTempRepo();
        const unindexedRepo = mkdtempSync(join(tmpdir(), "plexer-unidx-"));
        writeFileSync(join(unindexedRepo, "raw.js"), "export const x = 1;\n");
        try {
            await buildGraph(repoA, { force: true });
            await buildGraph(repoB, { force: true });

            // 1. Graph-aware --exclude-dir: unindexed dirs pass losslessly; indexed dirs stay raw
            assert.match(
                String(
                    rewriteShellExplorationCommand(
                        'grep -rnI -i "validateToken" --exclude-dir=.git --exclude-dir=.custom_tool --exclude-dir=.vitepress . || true',
                        { repoRoot: repoA },
                    ),
                ),
                /plexer(?:\.js['"]?)? grep validateToken -i/,
            );
            assert.equal(
                rewriteShellExplorationCommand('grep -rn "validateToken" --exclude-dir=src .', { repoRoot: repoA }),
                null,
            );

            // 2. Safe non-nested brace-list path expansion; unsafe/nested/traversal braces rejected
            assert.match(
                String(
                    rewriteShellExplorationCommand('grep -n "validateToken" src/{auth,app}.js', { repoRoot: repoA }),
                ),
                /plexer(?:\.js['"]?)? grep validateToken --in src\/auth\.js --in src\/app\.js/,
            );
            assert.match(
                String(rewriteShellExplorationCommand("cat src/{auth,app}.js", { repoRoot: repoA })),
                /plexer(?:\.js['"]?)? read src\/auth\.js:L1-L11 src\/app\.js:L1-L4/,
            );
            assert.equal(
                rewriteShellExplorationCommand('grep -n "validateToken" src/{auth,{app}}.js', { repoRoot: repoA }),
                null,
            );
            assert.equal(
                rewriteShellExplorationCommand('{ grep -n "validateToken" src/auth.js; }', { repoRoot: repoA }),
                null,
            );
            assert.equal(
                rewriteShellExplorationCommand('grep -n "validateToken" src/{../auth,app}.js', { repoRoot: repoA }),
                null,
            );

            // 3. Multi-range sed -n and nl/cat | sed -n slices (including chained with echo)
            assert.match(
                String(rewriteShellExplorationCommand("sed -n '1,3p;6,9p' src/auth.js", { repoRoot: repoA })),
                /plexer(?:\.js['"]?)? read src\/auth\.js:L1-L3 src\/auth\.js:L6-L9/,
            );
            assert.match(
                String(rewriteShellExplorationCommand("nl -ba src/auth.js | sed -n '2,4p;8,10p'", { repoRoot: repoA })),
                /plexer(?:\.js['"]?)? read src\/auth\.js:L2-L4 src\/auth\.js:L8-L10/,
            );
            assert.match(
                String(
                    rewriteChainedExplorationToBatch(
                        "nl -ba src/auth.js | sed -n '1,3p;8,10p' && echo '---' && nl -ba src/app.js | sed -n '1,4p'",
                        { repoRoot: repoA },
                    ),
                ),
                /plexer(?:\.js['"]?)? _batch /,
            );
            // grep | sed -n MUST remain raw (sed filters grep output lines, not file lines)
            assert.equal(
                rewriteShellExplorationCommand('grep -n "validateToken" src/auth.js | sed -n "1,2p"', {
                    repoRoot: repoA,
                }),
                null,
            );

            // 4. Double-quoted regex end-of-line $ anchor allowed; shell $VAR / $(cmd) still rejected
            assert.match(
                String(
                    rewriteShellExplorationCommand('grep -rnE "validateToken($|\\s|\\()" src/', { repoRoot: repoA }),
                ),
                /plexer(?:\.js['"]?)? grep 'validateToken\(\$\|\\s\|\\\(\)' --in src/,
            );
            assert.equal(rewriteShellExplorationCommand('grep -rn "$HOME" src/', { repoRoot: repoA }), null);
            assert.equal(rewriteShellExplorationCommand('grep -rn "$(whoami)" src/', { repoRoot: repoA }), null);

            // 5. Multi-repo indexed grep rewrites across 2 indexed repos; stays raw if any repo is unindexed
            const multiRw = rewriteShellExplorationCommand(`grep -rn "validateToken" ${repoA} ${repoB} || true`, {
                repoRoot: repoA,
            });
            assert.match(
                String(multiRw),
                /env -C .*plexer(?:\.js['"]?)? grep validateToken.* && env -C .*plexer(?:\.js['"]?)? grep validateToken/,
            );
            assert.equal(
                rewriteShellExplorationCommand(`grep -rn "validateToken" ${repoA} ${unindexedRepo}`, {
                    repoRoot: repoA,
                }),
                null,
            );

            // 6. Safe leading ~/ expansion inside homedir; reject ~user and mid-token ~
            assert.equal(
                rewriteShellExplorationCommand('grep -rn "validateToken" ~root/src/', { repoRoot: repoA }),
                null,
            );
            assert.equal(rewriteShellExplorationCommand("cat src/auth.js~", { repoRoot: repoA }), null);
            const homeTmp = mkdtempSync(join(homedir(), ".plexer-tilde-test-"));
            try {
                mkdirSync(join(homeTmp, "src"), { recursive: true });
                writeFileSync(join(homeTmp, "package.json"), JSON.stringify({ name: "tilde-test", type: "module" }));
                writeFileSync(join(homeTmp, "src", "mod.js"), "export function ping() { return 1; }\n");
                await buildGraph(homeTmp, { force: true });
                const tildePath = `~/${relative(homedir(), join(homeTmp, "src", "mod.js"))}`;
                assert.match(
                    String(rewriteShellExplorationCommand(`cat ${tildePath} 2>/dev/null`, { repoRoot: repoA })),
                    /plexer(?:\.js['"]?)? read src\/mod\.js:L1-L1/,
                );
            } finally {
                rmSync(homeTmp, { recursive: true, force: true });
            }
        } finally {
            rmSync(repoA, { recursive: true, force: true });
            rmSync(repoB, { recursive: true, force: true });
            rmSync(unindexedRepo, { recursive: true, force: true });
        }
    });

    it("supports multi-arg plexer batch (including zero-arg & ;; segments), positional plexer blast <file>, and synced instructions", async () => {
        // 1. decodeBatchPayload multi-arg ergonomics
        assert.deepEqual(decodeBatchPayload(["read src/auth.js:L1-L4", "read --skeleton src/app.js"]), [
            ["read", "src/auth.js:L1-L4"],
            ["read", "--skeleton", "src/app.js"],
        ]);
        assert.deepEqual(decodeBatchPayload(["map", "read src/auth.js:L1-L4"]), [
            ["map"],
            ["read", "src/auth.js:L1-L4"],
        ]);
        assert.deepEqual(decodeBatchPayload(["read src/auth.js ;; read src/app.js", "status"]), [
            ["read", "src/auth.js"],
            ["read", "src/app.js"],
            ["status"],
        ]);
        // Unquoted single command spread over argv still works
        assert.deepEqual(decodeBatchPayload(["read", "src/auth.js:L1-L4"]), [["read", "src/auth.js:L1-L4"]]);

        // 2. CLI `plexer batch "cmd1" "cmd2"` and `plexer blast <existing-file>`
        const repo = makeTempRepo();
        const binPath = resolve(import.meta.dirname, "..", "..", "bin", "plexer.js");
        try {
            execFileSync("git", ["init", "-q"], { cwd: repo });
            execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
            execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
            execFileSync("git", ["add", "."], { cwd: repo });
            execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });
            await buildGraph(repo, { force: true });

            const batchOut = execFileSync(process.execPath, [binPath, "batch", "map", "read src/auth.js:L1-L3"], {
                cwd: repo,
                encoding: "utf8",
                env: { ...process.env, PLEXER_NO_DAEMON: "1" },
            });
            assert.match(batchOut, /AUTH/);

            const blastOut = execFileSync(process.execPath, [binPath, "blast", "src/auth.js"], {
                cwd: repo,
                encoding: "utf8",
                env: { ...process.env, PLEXER_NO_DAEMON: "1" },
            });
            assert.match(blastOut, /src\/auth\.js/);
            assert.match(blastOut, /validateToken|handle/);

            assert.throws(
                () =>
                    execFileSync(process.execPath, [binPath, "blast", "nonexistent-ref-xyz"], {
                        cwd: repo,
                        encoding: "utf8",
                        stdio: "pipe",
                        env: { ...process.env, PLEXER_NO_DAEMON: "1" },
                    }),
                /"nonexistent-ref-xyz" is neither a file nor a base ref/,
            );

            // 3. Canonical rules say `context` (not `orient`)
            assert.match(antigravityPluginRules(), /Turn-0 `\[plexer\]` context first/);
            assert.doesNotMatch(antigravityPluginRules(), /Turn-0 `\[plexer\]` orient/);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });
});
