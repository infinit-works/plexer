import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { readSpans } from "../src/ask/read-spans.js";
import { computeSymbolPostEditImpact } from "../src/blast/blast.js";
import { decodeBatchPayload } from "../src/cli/batch.js";
import { runCli } from "../src/cli/cli-main.js";
import { loadGraphCached } from "../src/context/graph-store.js";
import { contextDirFor } from "../src/context/node-file.js";
import {
    ARTIFACT_LINK_RELATIONS,
    RUNTIME_ARTIFACT_RELATIONS,
    WALK_RELATIONS,
    collectCoupledEdges,
    computeInDegree,
} from "../src/context/symbol-query.js";
import { applyPlexerRename } from "../src/edit/rename.js";
import { buildGraph } from "../src/graph/build.js";
import { formatGrepResult } from "../src/search/grep-cli.js";
import { recordFrictionEvent } from "../src/storage/sqlite-store.js";

function withTmpRepo(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try {
        return fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

async function withTmpRepoAsync(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try {
        return await fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

async function runCliCaptured(argv, opts = {}) {
    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    try {
        await runCli(["node", "plexer", ...argv], {
            isCaptured: true,
            cwd: opts.cwd ?? process.cwd(),
            sessionId: opts.sessionId ?? null,
            sessionCache: opts.sessionCache ?? null,
            stdinText: opts.stdinText ?? null,
            writeOut: (s) => { stdout += String(s ?? ""); },
            writeErr: (s) => { stderr += String(s ?? ""); },
            exit: (c) => {
                exitCode = Number(c) || 0;
                throw Object.assign(new Error(`cli-exit-${exitCode}`), { isCliExit: true });
            },
        });
    } catch (err) {
        if (!err?.isCliExit) throw err;
    }
    return { stdout, stderr, exitCode };
}

describe("Wave 2: Zero-dep CLI, read-spans, symbol-query, rename/move, and symbol blast", () => {
    it("Task 1a: unifies read & view syntax (L1-L2, 1-2, :symbol, --fold, --skeleton, --full/--raw, --limit, --max-bytes)", async () => {
        await withTmpRepoAsync("plexer-w2-readview-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(
                join(repo, "src", "math.js"),
                [
                    "export function alphaStep(x) {",
                    "    const a = x + 1;",
                    "    const b = a * 2;",
                    "    return b;",
                    "}",
                    "export function betaStep(y) {",
                    "    const c = y - 1;",
                    "    const d = c + 10;",
                    "    return d;",
                    "}",
                ].join("\n") + "\n",
                "utf8",
            );
            await buildGraph(repo, { force: true });

            for (const cmd of ["read", "view"]) {
                const rRangeL = await runCliCaptured([cmd, "src/math.js:L1-L4"], { cwd: repo });
                assert.equal(rRangeL.exitCode, 0, `${cmd} L1-L4 failed: ${rRangeL.stderr}`);
                assert.match(rRangeL.stdout, /1: export function alphaStep/);

                const rRangeNum = await runCliCaptured([cmd, "src/math.js:6-9"], { cwd: repo });
                assert.equal(rRangeNum.exitCode, 0, `${cmd} 6-9 failed: ${rRangeNum.stderr}`);
                assert.match(rRangeNum.stdout, /6: export function betaStep/);

                const rSym = await runCliCaptured([cmd, "src/math.js:betaStep", "--raw", "--limit", "2"], { cwd: repo });
                assert.equal(rSym.exitCode, 0, `${cmd} :sym --raw --limit failed: ${rSym.stderr}`);
                assert.match(rSym.stdout, /6: export function betaStep/);
                assert.equal(rSym.stdout.includes("8:     const d"), false, "--limit 2 must cap lines");

                const rFold = await runCliCaptured([cmd, "src/math.js:betaStep", "--fold"], { cwd: repo });
                assert.equal(rFold.exitCode, 0, `${cmd} --fold failed: ${rFold.stderr}`);
                assert.match(rFold.stdout, /betaStep/);

                const rSkel = await runCliCaptured([cmd, "src/math.js", "--skeleton"], { cwd: repo });
                assert.equal(rSkel.exitCode, 0, `${cmd} --skeleton failed: ${rSkel.stderr}`);
                assert.match(rSkel.stdout, /alphaStep/);
                assert.match(rSkel.stdout, /betaStep/);

                const rMaxBytes = await runCliCaptured([cmd, "src/math.js:1-10", "--max-bytes", "220"], { cwd: repo });
                assert.equal(rMaxBytes.exitCode, 0, `${cmd} --max-bytes failed: ${rMaxBytes.stderr}`);
                assert.ok(Buffer.byteLength(rMaxBytes.stdout, "utf8") <= 600);
            }
        });
    });

    it("Task 1b: batch accepts inline ;;, --stdin/newlines/comments, and JSON object/array payloads", async () => {
        const objDecoded = decodeBatchPayload([
            JSON.stringify([
                { op: "read", target: "src/a.js:1-5", full: true },
                { cmd: "grep", args: ["needle", "--in", "src/a", "src/b"] },
            ]),
        ]);
        assert.deepEqual(objDecoded, [
            ["read", "src/a.js:1-5", "--full"],
            ["grep", "needle", "--in", "src/a", "src/b"],
        ]);

        const nlDecoded = decodeBatchPayload([], {
            stdinText: "# comment\nplexer read src/a.js:1-3\ngrep needle --in src\n",
        });
        assert.deepEqual(nlDecoded, [
            ["read", "src/a.js:1-3"],
            ["grep", "needle", "--in", "src"],
        ]);

        await withTmpRepoAsync("plexer-w2-batch-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(join(repo, "src", "item.js"), "export function batchTargetFn() { return 7; }\n", "utf8");
            await buildGraph(repo, { force: true });

            const resObj = await runCliCaptured(
                ["batch", JSON.stringify([{ op: "read", target: "src/item.js:1-1" }, { cmd: "grep", args: ["batchTargetFn"] }])],
                { cwd: repo },
            );
            assert.equal(resObj.exitCode, 0, resObj.stderr);
            assert.match(resObj.stdout, /batchTargetFn/);

            const resStdin = await runCliCaptured(["batch", "--stdin"], {
                cwd: repo,
                stdinText: "read src/item.js:1-1\ngrep batchTargetFn --fixed\n",
            });
            assert.equal(resStdin.exitCode, 0, resStdin.stderr);
            assert.match(resStdin.stdout, /1: export function batchTargetFn/);
        });
    });

    it("Task 1c: grep handles variadic --in, prints [context trimmed] honestly, and skips huge/binary files", async () => {
        await withTmpRepoAsync("plexer-w2-grep-", async (repo) => {
            mkdirSync(join(repo, "src", "a"), { recursive: true });
            mkdirSync(join(repo, "src", "b"), { recursive: true });
            mkdirSync(join(repo, "src", "c"), { recursive: true });
            writeFileSync(join(repo, "src", "a", "one.js"), "export function alpha() { return 'sharedTok'; }\n", "utf8");
            writeFileSync(join(repo, "src", "b", "two.js"), "export function beta() { return 'sharedTok'; }\n", "utf8");
            writeFileSync(join(repo, "src", "c", "three.js"), "export function gamma() { return 'sharedTok'; }\n", "utf8");
            writeFileSync(join(repo, "src", "a", "huge.js"), "// sharedTok\n" + "x".repeat(600 * 1024), "utf8");
            await buildGraph(repo, { force: true });

            // Pattern before variadic --in
            const g1 = await runCliCaptured(["grep", "sharedTok", "--in", "src/a", "src/b"], { cwd: repo });
            assert.equal(g1.exitCode, 0, g1.stderr);
            assert.match(g1.stdout, /src\/a\/one\.js/);
            assert.match(g1.stdout, /src\/b\/two\.js/);
            assert.equal(g1.stdout.includes("src/c/three.js"), false, "src/c must be excluded");
            assert.equal(g1.stdout.includes("huge.js"), false, ">512KB file must be skipped by default");

            // Variadic --in BEFORE pattern (must NOT consume src/b as pattern!)
            const g2 = await runCliCaptured(["grep", "--in", "src/a", "src/b", "sharedTok"], { cwd: repo });
            assert.equal(g2.exitCode, 0, g2.stderr);
            assert.match(g2.stdout, /src\/a\/one\.js/);
            assert.match(g2.stdout, /src\/b\/two\.js/);
            assert.equal(g2.stderr.includes("no hits"), false, "src/b must not be treated as a pattern");

            // Honest [context trimmed] marker when context groups are trimmed
            const trimmedOut = formatGrepResult(
                {
                    pattern: "hit",
                    filesSearched: 2,
                    totalHits: 2,
                    truncated: { files: 0, hits: 0 },
                    groups: [
                        {
                            symbol: { name: "fnA", kind: "function", path: "src/a.js", span: "L1-L5" },
                            path: "src/a.js",
                            inDegree: 2,
                            hits: [{ line: 2, text: "hit 1" }],
                            omittedHits: 0,
                            contextBlocks: [{ start: 1, end: 4, lines: [{ line: 1, text: "line 1" }, { line: 2, text: "hit 1" }] }],
                        },
                        {
                            symbol: { name: "fnB", kind: "function", path: "src/b.js", span: "L1-L5" },
                            path: "src/b.js",
                            inDegree: 1,
                            hits: [{ line: 2, text: "hit 2" }],
                            omittedHits: 0,
                            contextBlocks: [{ start: 1, end: 4, lines: [{ line: 1, text: "line 1" }, { line: 2, text: "hit 2" }] }],
                        },
                    ],
                },
                { explicitContext: true, context: 2, contextCapBytes: 10 },
            );
            assert.match(trimmedOut, /\[context trimmed\]/);
        });
    });

    it("Task 1d & 3: callers excludes interface_dispatch unless --all, supports --limit & variadic --in, and symbol-query wires dynamic_load & mount_link", async () => {
        assert.equal(WALK_RELATIONS.has("dynamic_load"), true);
        assert.equal(ARTIFACT_LINK_RELATIONS.has("mount_link"), true);
        assert.equal(RUNTIME_ARTIFACT_RELATIONS.has("mount_link"), true);

        const synthGraph = {
            nodes: [
                { id: "src/target.js#run", name: "run", kind: "function", path: "src/target.js", span: "L1-L3" },
                { id: "src/real.js#callerA", name: "callerA", kind: "function", path: "src/real.js", span: "L1-L3" },
                { id: "src/cha.js#callerB", name: "callerB", kind: "function", path: "src/cha.js", span: "L1-L3" },
                { id: "src/loader.js", name: "loader.js", kind: "file", path: "src/loader.js", span: "L1-L3" },
                { id: "index.html", name: "index.html", kind: "html", path: "index.html", artifact: true, span: "L1-L3" },
            ],
            edges: [
                { source: "src/real.js#callerA", target: "src/target.js#run", relation: "calls", confidence: "extracted" },
                { source: "src/cha.js#callerB", target: "src/target.js#run", relation: "calls", confidence: "interface_dispatch" },
                { source: "src/loader.js", target: "src/target.js#run", relation: "dynamic_load", confidence: "extracted" },
                { source: "index.html", target: "src/target.js#run", relation: "mount_link", confidence: "extracted" },
            ],
        };

        const degDefault = computeInDegree(synthGraph);
        assert.equal(degDefault.get("src/target.js#run"), 2, "calls + dynamic_load counted; interface_dispatch excluded by default");
        const degAll = computeInDegree(synthGraph, { includeInterfaceDispatch: true });
        assert.equal(degAll.get("src/target.js#run"), 3);

        const coupledDefault = collectCoupledEdges(synthGraph, ["src/target.js#run"]);
        assert.equal(coupledDefault.some((e) => e.relation === "dynamic_load"), true);
        assert.equal(coupledDefault.some((e) => e.relation === "mount_link"), true);
        assert.equal(coupledDefault.some((e) => e.confidence === "interface_dispatch"), false);

        await withTmpRepoAsync("plexer-w2-callers-", async (repo) => {
            mkdirSync(join(repo, "src", "pkgA"), { recursive: true });
            mkdirSync(join(repo, "src", "pkgB"), { recursive: true });
            writeFileSync(
                join(repo, "src", "pkgA", "iface.ts"),
                [
                    "export interface Runner { execTask(n: number): number; }",
                    "export class AlphaRunner implements Runner { execTask(n: number): number { return n + 1; } }",
                    "export class BetaRunner implements Runner { execTask(n: number): number { return n + 2; } }",
                    "export function callDirect(): number { const a = new AlphaRunner(); return a.execTask(1); }",
                    "export function callViaIface(r: Runner): number { return r.execTask(2); }",
                ].join("\n") + "\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "pkgB", "extra.ts"),
                "import { AlphaRunner } from '../pkgA/iface';\nexport function bUse() { return new AlphaRunner().execTask(3); }\n",
                "utf8",
            );
            await buildGraph(repo, { force: true });

            const defaultCallers = await runCliCaptured(["callers", "BetaRunner.execTask", "--json"], { cwd: repo });
            assert.equal(defaultCallers.exitCode, 0, defaultCallers.stderr);
            const parsedDefault = JSON.parse(defaultCallers.stdout);
            assert.equal(
                parsedDefault.matches[0].hits.some((h) => h.name === "callViaIface"),
                false,
                "interface_dispatch must be excluded by default",
            );

            const allCallers = await runCliCaptured(["callers", "BetaRunner.execTask", "--all", "--json"], { cwd: repo });
            assert.equal(allCallers.exitCode, 0, allCallers.stderr);
            const parsedAll = JSON.parse(allCallers.stdout);
            assert.equal(
                parsedAll.matches[0].hits.some((h) => h.name === "callViaIface"),
                true,
                "--all must include interface_dispatch callers",
            );

            const limited = await runCliCaptured(["callers", "AlphaRunner.execTask", "--limit", "1", "--in", "src/pkgA", "src/pkgB", "--json"], { cwd: repo });
            assert.equal(limited.exitCode, 0, limited.stderr);
            const parsedLim = JSON.parse(limited.stdout);
            assert.ok(parsedLim.matches[0].hits.length <= 1);
        });
    });

    it("Task 1e & 1f: map scopes to [path] and status reports worktree, daemon, counts, and --friction", async () => {
        await withTmpRepoAsync("plexer-w2-map-status-", async (repo) => {
            execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
            execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repo, stdio: "ignore" });
            execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
            mkdirSync(join(repo, "src", "subA"), { recursive: true });
            mkdirSync(join(repo, "src", "subB"), { recursive: true });
            writeFileSync(join(repo, "src", "subA", "a.js"), "export function subAFn() { return 1; }\n", "utf8");
            writeFileSync(join(repo, "src", "subB", "b.js"), "import { subAFn } from '../subA/a.js'; export function subBFn() { return subAFn(); }\n", "utf8");
            execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
            execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

            await buildGraph(repo, { force: true });

            const mapScoped = await runCliCaptured(["map", "src/subA", "--json"], { cwd: repo });
            assert.equal(mapScoped.exitCode, 0, mapScoped.stderr);
            const mapObj = JSON.parse(mapScoped.stdout);
            assert.equal(mapObj.scope, "src/subA");
            assert.ok(mapObj.dirs.every((d) => d.path.startsWith("src/subA")));

            const ctxDir = contextDirFor(repo);
            recordFrictionEvent(ctxDir, { kind: "cli_error", command: "grep bad", durationMs: 42, detail: "exit=1" });
            const stRes = await runCliCaptured(["status", "--friction", "--json"], { cwd: repo });
            assert.equal(stRes.exitCode, 0, stRes.stderr);
            const st = JSON.parse(stRes.stdout);
            assert.equal(st.worktree.isWorktree, false);
            assert.ok(st.counts.codeFiles >= 2);
            assert.ok(st.graphVersion >= 1);
            assert.equal(st.friction.length, 1);
            assert.equal(st.friction[0].kind, "cli_error");
        });
    });

    it("Task 2: never blocks explicit read/view calls with [seen: ...; --full] unless allowSeenStub === true", async () => {
        await withTmpRepoAsync("plexer-w2-seen-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            const lines = Array.from({ length: 30 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join("\n") + "\n";
            writeFileSync(join(repo, "src", "big.js"), lines, "utf8");
            await buildGraph(repo, { force: true });

            // Direct readSpans must NOT stub explicit read even when seenSpans covers 1-30
            const explicitRes = readSpans(repo, ["src/big.js:L1-L25"], {
                seenSpans: { "src/big.js": [[1, 30]] },
            });
            assert.equal(explicitRes.blocks[0].alreadySeen, undefined);
            assert.match(explicitRes.blocks[0].code, /1: export const line_1/);

            // Internal opt-in allowSeenStub: true still deduplicates
            const stubRes = readSpans(repo, ["src/big.js:L1-L25"], {
                seenSpans: { "src/big.js": [[1, 30]] },
                allowSeenStub: true,
            });
            assert.equal(stubRes.blocks[0].alreadySeen, true);
            assert.match(stubRes.blocks[0].code, /\[seen: src\/big\.js:L1-L25/);

            // CLI read & view with --session twice must NEVER return [seen:]
            const sid = `explicit-read-${Date.now()}`;
            const sessionCache = new Map();
            const r1 = await runCliCaptured(["--session", sid, "read", "src/big.js:L1-L25"], { cwd: repo, sessionId: sid, sessionCache });
            assert.equal(r1.exitCode, 0);
            const r2 = await runCliCaptured(["--session", sid, "read", "src/big.js:L1-L25"], { cwd: repo, sessionId: sid, sessionCache });
            assert.equal(r2.exitCode, 0);
            assert.equal(r2.stdout.includes("[seen:"), false);
            assert.match(r2.stdout, /1: export const line_1/);
        });
    });

    it("Task 4: rename rejects ambiguous bare names with candidates, scopes <file:symbol> strictly, and top-level move updates code + artifact links", async () => {
        await withTmpRepoAsync("plexer-w2-rename-move-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            mkdirSync(join(repo, "test"), { recursive: true });
            mkdirSync(join(repo, ".github", "workflows"), { recursive: true });

            writeFileSync(join(repo, "src", "first.js"), "export function computeHash(v) { return String(v).length; }\nexport function otherHelper() { return 1; }\n", "utf8");
            writeFileSync(join(repo, "src", "second.js"), "export function computeHash(v) { return Number(v) + 1; }\n", "utf8");
            writeFileSync(join(repo, "src", "consumer.js"), "import { computeHash } from './first.js';\nexport function run() { return computeHash('abc'); }\n", "utf8");
            writeFileSync(join(repo, "src", "other-importer.js"), "import { otherHelper } from './first.js';\nexport function unrelatedLocal() { const computeHash = 42; return computeHash + otherHelper(); }\n", "utf8");
            writeFileSync(join(repo, "test", "unrelated.test.js"), "function computeHash(x) { return x; }\ncomputeHash(1);\n", "utf8");
            writeFileSync(join(repo, "README.md"), "See [first](src/first.js) and `src/first.js:L1-L1`.\n", "utf8");
            writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "demo", main: "src/first.js" }, null, 2) + "\n", "utf8");
            writeFileSync(join(repo, ".github", "workflows", "ci.yml"), "jobs:\n  test:\n    steps:\n      - run: node src/first.js\n", "utf8");

            await buildGraph(repo, { force: true });

            // Bare ambiguous name must error with candidates
            const ambig = await applyPlexerRename(repo, "computeHash", "hashValue");
            assert.equal(ambig.ok, false);
            assert.equal(ambig.ambiguous, true);
            assert.equal(ambig.candidates.length, 3);
            assert.match(ambig.error, /src\/first\.js/);
            assert.match(ambig.error, /src\/second\.js/);
            assert.match(ambig.error, /test\/unrelated\.test\.js/);

            // Contract A: `health` subcommand forwards raw sub-argv to src/health/cli.js
            const healthHelp = await runCliCaptured(["health", "--help"], { cwd: repo });
            assert.equal(healthHelp.exitCode, 0, healthHelp.stderr);
            assert.match(healthHelp.stdout, /Usage: plexer health/);

            // Qualified <file:symbol> renames strictly first.js + consumer.js, leaving second.js & unrelated test untouched
            const dryRen = await applyPlexerRename(repo, "src/first.js:computeHash", "hashFirst", { dryRun: true });
            assert.equal(dryRen.ok, true, dryRen.error);
            assert.equal(dryRen.filesChanged, 2);
            assert.match(readFileSync(join(repo, "src", "first.js"), "utf8"), /computeHash/);

            const liveRen = await applyPlexerRename(repo, "src/first.js:computeHash", "hashFirst");
            assert.equal(liveRen.ok, true, liveRen.error);
            assert.equal(liveRen.filesChanged, 2);
            assert.match(readFileSync(join(repo, "src", "first.js"), "utf8"), /export function hashFirst/);
            assert.match(readFileSync(join(repo, "src", "consumer.js"), "utf8"), /hashFirst/);
            assert.match(readFileSync(join(repo, "src", "second.js"), "utf8"), /computeHash/);
            assert.match(readFileSync(join(repo, "src", "other-importer.js"), "utf8"), /const computeHash = 42/);
            assert.match(readFileSync(join(repo, "test", "unrelated.test.js"), "utf8"), /function computeHash/);

            // Top-level plexer move --dry-run and live move (updating imports AND doc/manifest/workflow links)
            const dryMove = await runCliCaptured(["move", "src/first.js", "src/core/first.js", "--dry-run", "--json"], { cwd: repo });
            assert.equal(dryMove.exitCode, 0, dryMove.stderr);
            assert.equal(existsSync(join(repo, "src", "first.js")), true);

            const liveMove = await runCliCaptured(["move", "src/first.js", "src/core/first.js"], { cwd: repo });
            assert.equal(liveMove.exitCode, 0, liveMove.stderr);
            assert.equal(existsSync(join(repo, "src", "first.js")), false);
            assert.equal(existsSync(join(repo, "src", "core", "first.js")), true);
            assert.match(readFileSync(join(repo, "src", "consumer.js"), "utf8"), /\.\/core\/first\.js/);
            assert.match(readFileSync(join(repo, "README.md"), "utf8"), /src\/core\/first\.js/);
            assert.equal(JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).main, "src/core/first.js");
            assert.match(readFileSync(join(repo, ".github", "workflows", "ci.yml"), "utf8"), /src\/core\/first\.js/);
        });
    });

    it("Task 5 & Contract C: computeSymbolPostEditImpact and plexer blast --file / --diff return callers, tests, and drift links", async () => {
        await withTmpRepoAsync("plexer-w2-blast-", async (repo) => {
            execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
            execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repo, stdio: "ignore" });
            execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
            mkdirSync(join(repo, "src", "plugins"), { recursive: true });
            mkdirSync(join(repo, "test"), { recursive: true });

            writeFileSync(
                join(repo, "src", "plugins", "auth.js"),
                [
                    "export function verifyAuth(tok) {",
                    "    return tok === 'ok';",
                    "}",
                    "export function helperUnused() {",
                    "    return 0;",
                    "}",
                ].join("\n") + "\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "server.js"),
                "import { verifyAuth } from './plugins/auth.js';\nexport function handleReq(req) {\n    return verifyAuth(req.token);\n}\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "loader.js"),
                "export async function loadPlugin(name) {\n    return import(`./plugins/${name}.js`);\n}\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "index.html"),
                "<div data-auth-widget=\"1\"></div>\n<script src=\"src/plugins/auth.js\"></script>\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "README.md"),
                "Auth module lives in [auth](src/plugins/auth.js).\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "test", "auth.test.js"),
                "import { verifyAuth } from '../src/plugins/auth.js';\nverifyAuth('ok');\n",
                "utf8",
            );
            execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
            execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

            await buildGraph(repo, { force: true });
            const graph = loadGraphCached(contextDirFor(repo));
            const impact = computeSymbolPostEditImpact(graph, repo, {
                file: "src/plugins/auth.js",
                diffLines: [{ start: 1, end: 2 }],
                limit: 5,
            });
            assert.equal(impact.file, "src/plugins/auth.js");
            assert.deepEqual(impact.symbols.map((s) => s.name), ["verifyAuth"]);
            assert.equal(impact.callers.some((c) => c.symbol === "handleReq" && c.file === "src/server.js" && c.line === 3 && c.snippet.includes("verifyAuth")), true);
            assert.equal(impact.tests.includes("test/auth.test.js"), true);
            assert.equal(impact.driftLinks.some((d) => d.target === "README.md" && d.relation === "doc_link"), true);
            assert.equal(impact.driftLinks.some((d) => d.target === "src/loader.js" && d.relation === "dynamic_load"), true);

            const blastFile = await runCliCaptured(["blast", "--file", "src/plugins/auth.js", "--json"], { cwd: repo });
            assert.equal(blastFile.exitCode, 0, blastFile.stderr);
            const bfJson = JSON.parse(blastFile.stdout);
            assert.equal(bfJson.file, "src/plugins/auth.js");
            assert.ok(bfJson.callers.length >= 1);

            // Modify verifyAuth in working tree and test `plexer blast --diff`
            writeFileSync(
                join(repo, "src", "plugins", "auth.js"),
                [
                    "export function verifyAuth(tok) {",
                    "    return tok === 'ok-v2';",
                    "}",
                    "export function helperUnused() {",
                    "    return 0;",
                    "}",
                ].join("\n") + "\n",
                "utf8",
            );
            const blastDiff = await runCliCaptured(["blast", "--diff"], { cwd: repo });
            assert.equal(blastDiff.exitCode, 0, blastDiff.stderr);
            assert.match(blastDiff.stdout, /verifyAuth/);
            assert.match(blastDiff.stdout, /src\/server\.js:L3/);
            assert.match(blastDiff.stdout, /test\/auth\.test\.js/);
        });
    });
});
