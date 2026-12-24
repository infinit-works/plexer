import '../helpers/surface-helpers.js';
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
    DAG_ALLOWED_SUBCOMMANDS,
    executeDagBatch,
    extractStepOutputs,
    interpolateDagArgv,
    isDagBatchPayload,
    parseDagSteps,
} from "../../src/cli/dag-batch.js";
import {
    DEFAULT_PACK_BUDGET_BYTES,
    compileTaskPack,
    formatTaskPack,
} from "../../src/graph/pack.js";
import { buildGraph } from "../../src/graph/build.js";
import { createTempTracker, writeFilesAndCommit } from "../helpers/git-fixture.js";

const tracker = createTempTracker("plexer-w6-dag-pack-");
after(() => tracker.cleanup());

function createRichFixtureRepo({ withGit = true } = {}) {
    const repo = tracker.makeTempDir("plexer-w6-pack-repo-");
    const files = {
        "package.json": JSON.stringify({
            name: "wave6-pack-fixture",
            type: "module",
            scripts: { test: "node --test" },
        }, null, 2) + "\n",
        "src/crypto.js": [
            "export function decodeJwtPayload(rawToken) {",
            "    const parts = String(rawToken || '').split('.');",
            "    if (parts.length !== 3) return null;",
            "    return { sub: parts[1], exp: Number(parts[2]) || 0 };",
            "}",
            "",
            "export function isExpiredTimestamp(exp, nowSec) {",
            "    return exp <= nowSec;",
            "}",
        ].join("\n") + "\n",
        "src/auth.js": [
            "import { decodeJwtPayload, isExpiredTimestamp } from './crypto.js';",
            "",
            "export function verifyAuthToken(rawToken, nowSec = 1000) {",
            "    const payload = decodeJwtPayload(rawToken);",
            "    if (!payload) return { ok: false, reason: 'malformed' };",
            "    if (isExpiredTimestamp(payload.exp, nowSec)) {",
            "        return { ok: false, reason: 'expired' };",
            "    }",
            "    return { ok: true, subject: payload.sub };",
            "}",
            "",
            "export function formatAuthHeader(token) {",
            "    return `Bearer ${token}`;",
            "}",
        ].join("\n") + "\n",
        "src/routes.js": [
            "import { verifyAuthToken } from './auth.js';",
            "",
            "export function handleProtectedRequest(req) {",
            "    const verdict = verifyAuthToken(req.token, req.nowSec);",
            "    if (!verdict.ok) return { status: 401, error: verdict.reason };",
            "    return { status: 200, user: verdict.subject };",
            "}",
        ].join("\n") + "\n",
        "src/middleware.js": [
            "import { verifyAuthToken } from './auth.js';",
            "",
            "export function requireSession(headers) {",
            "    const token = headers?.authorization ?? '';",
            "    return verifyAuthToken(token, 1000);",
            "}",
        ].join("\n") + "\n",
        "test/auth.test.js": [
            "import assert from 'node:assert/strict';",
            "import { describe, it } from 'node:test';",
            "import { verifyAuthToken } from '../src/auth.js';",
            "",
            "describe('verifyAuthToken', () => {",
            "    it('accepts valid unexpired token', () => {",
            "        const res = verifyAuthToken('hdr.alice.2000', 1000);",
            "        assert.equal(res.ok, true);",
            "    });",
            "",
            "    it('rejects expired token', () => {",
            "        const res = verifyAuthToken('hdr.alice.500', 1000);",
            "        assert.equal(res.ok, false);",
            "    });",
            "});",
        ].join("\n") + "\n",
        "docs/auth-architecture.md": [
            "# Auth Architecture",
            "",
            "Token verification lives in [src/auth.js](../src/auth.js) via `verifyAuthToken`.",
            "Protected routes enter through [src/routes.js](../src/routes.js).",
        ].join("\n") + "\n",
    };

    if (withGit) {
        writeFilesAndCommit(repo, files, "feat(auth): initial token verifier");
        writeFileSync(
            join(repo, "src", "auth.js"),
            files["src/auth.js"] + "// hardened expiration check\n",
            "utf8",
        );
        execFileSync("git", ["add", "src/auth.js"], { cwd: repo });
        execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-qm", "fix(auth): harden expiration boundary"], { cwd: repo });
    } else {
        for (const [rel, content] of Object.entries(files)) {
            const full = join(repo, rel);
            mkdirSync(join(full, ".."), { recursive: true });
            writeFileSync(full, content, "utf8");
        }
    }

    return repo;
}

describe("Wave 6 Track #3: Declarative Safe DAG Pipelines (src/cli/dag-batch.js)", () => {
    it("detects DAG JSON payloads vs regular batch payloads and parses defaults cleanly", () => {
        const dagJson = JSON.stringify([
            { id: "find", cmd: "ask auth token" },
            { id: "read", after: "find", on: "ok", cmd: ["read", "$find.top"] },
            { id: "t", cmd: "test", on: "ok" },
            { id: "fix", after: "t", on: "fail", cmd: ["callers", "$t.top"] },
        ]);
        assert.equal(isDagBatchPayload([dagJson]), true);
        assert.equal(isDagBatchPayload([], { stdinText: dagJson }), true);
        assert.equal(isDagBatchPayload([JSON.stringify([{ cmd: "read", target: "src/a.js:1-5" }])]), false);
        assert.equal(isDagBatchPayload(["ask auth ;; read src/auth.js:1-10"]), false);

        const steps = parseDagSteps([dagJson]);
        assert.deepEqual(steps.map((s) => s.id), ["find", "read", "t", "fix"]);
        assert.deepEqual(steps[0].after, []);
        assert.equal(steps[0].on, "always");
        assert.deepEqual(steps[1].after, ["find"]);
        assert.equal(steps[1].on, "ok");
        // `t` omitted `after` while setting `on: "ok"` -> defaults to previous step ("read")
        assert.deepEqual(steps[2].after, ["read"]);
        assert.equal(steps[2].on, "ok");
        assert.deepEqual(steps[3].after, ["t"]);
        assert.equal(steps[3].on, "fail");

        // Extra allowlisted subcommands are accepted
        for (const extra of ["test", "pack", "diag", "health", "refactor"]) {
            assert.equal(DAG_ALLOWED_SUBCOMMANDS.has(extra), true);
        }
    });

    it("(a) executes ok-chained steps with $id.top, $id.files array expansion, indexed refs, and inline comma join", async () => {
        const steps = parseDagSteps([
            { id: "find", cmd: "ask auth token" },
            { id: "readTop", after: "find", cmd: ["read", "$find.top"] },
            { id: "readAll", after: "find", on: "ok", cmd: ["skeleton", "$find.files"] },
            { id: "readFirst", after: "find", on: "ok", cmd: ["callers", "$find.symbols[0]", "--in=$find.files"] },
        ]);

        const executedArgvs = [];
        const res = await executeDagBatch(steps, async (argv) => {
            executedArgvs.push(argv);
            if (argv[0] === "ask") {
                return {
                    exitCode: 0,
                    stdout: [
                        'plexer ask — "auth token"  (lexical)',
                        "",
                        "1. verifyAuthToken · function — src/auth.js:L3-L10",
                        "   handles token decoding",
                        "",
                        "2. handleProtectedRequest · function — src/routes.js:L3-L7",
                        "",
                    ].join("\n"),
                    stderr: "",
                };
            }
            return { exitCode: 0, stdout: `ran ${argv.join(" ")}\n`, stderr: "" };
        });

        assert.equal(res.ok, true);
        assert.equal(res.ran, 4);
        assert.equal(res.skipped, 0);
        assert.equal(res.failed, 0);
        assert.equal(res.summary, "dag: 4 ran, 0 skipped, 0 failed");
        assert.match(res.output, /^dag: 4 ran, 0 skipped, 0 failed\n/);

        assert.deepEqual(executedArgvs[0], ["ask", "auth", "token"]);
        assert.deepEqual(executedArgvs[1], ["read", "src/auth.js:L3-L10"]);
        // Standalone $find.files expands to separate argv items
        assert.deepEqual(executedArgvs[2], ["skeleton", "src/auth.js", "src/routes.js"]);
        // Inline $find.files comma-joins, and $find.symbols[0] picks first symbol
        assert.deepEqual(executedArgvs[3], ["callers", "verifyAuthToken", "--in=src/auth.js,src/routes.js"]);
    });

    it("(b) skips on:'ok' and runs on:'fail' fallback (plus on:'always') when a step fails", async () => {
        const steps = parseDagSteps([
            { id: "t", cmd: "test" },
            { id: "afterOk", after: "t", on: "ok", cmd: ["status"] },
            { id: "fix", after: "t", on: "fail", cmd: ["callers", "$t.top"] },
            { id: "alwaysStep", after: "t", on: "always", cmd: ["dossier"] },
        ]);

        const executed = [];
        const res = await executeDagBatch(steps, async (argv) => {
            executed.push(argv);
            if (argv[0] === "test") {
                return {
                    exitCode: 1,
                    stdout: [
                        "[plexer test] FAIL (exit 1) · node --test · 1 coupled test",
                        "cmd: node --test test/auth.test.js",
                        "",
                        "[plexer root-cause] AssertionError: expected false to equal true",
                        "#1 src/auth.js:6 in verifyAuthToken (function L3-L10)",
                        "  callers: handleProtectedRequest (src/routes.js:L4)",
                    ].join("\n"),
                    stderr: "test failed\n",
                };
            }
            return { exitCode: 0, stdout: `ok: ${argv.join(" ")}\n`, stderr: "" };
        });

        assert.equal(res.ok, false);
        assert.equal(res.ran, 3);
        assert.equal(res.skipped, 1);
        assert.equal(res.failed, 1);
        assert.equal(res.summary, "dag: 3 ran, 1 skipped, 1 failed");

        const byId = Object.fromEntries(res.steps.map((s) => [s.id, s]));
        assert.equal(byId.t.ok, false);
        assert.equal(byId.t.top, "src/auth.js:verifyAuthToken");
        assert.equal(byId.afterOk.skipped, true);
        assert.equal(byId.fix.skipped, false);
        assert.equal(byId.alwaysStep.skipped, false);
        assert.deepEqual(executed, [
            ["test"],
            ["callers", "src/auth.js:verifyAuthToken"],
            ["dossier"],
        ]);
    });

    it("(c) cleanly skips dependent step on empty $id.top instead of passing literal '$find.top'", async () => {
        const emptyOut = extractStepOutputs("ask", 'plexer ask — "nonexistent"  (lexical)\n\nno matches.\n', 0);
        assert.equal(emptyOut.top, null);
        assert.deepEqual(emptyOut.files, []);
        assert.deepEqual(emptyOut.symbols, []);

        const directInterp = interpolateDagArgv(["read", "$find.top"], { find: emptyOut });
        assert.equal(directInterp.skipped, true);
        assert.equal(directInterp.reason, "empty template $find.top");

        const steps = parseDagSteps([
            { id: "find", cmd: "ask nonexistentSymbolXYZ" },
            { id: "read", after: "find", on: "ok", cmd: ["read", "$find.top"] },
            { id: "afterRead", after: "read", on: "ok", cmd: ["callers", "$read.top"] },
        ]);

        const executed = [];
        const res = await executeDagBatch(steps, async (argv) => {
            executed.push(argv);
            return { exitCode: 0, stdout: 'plexer ask — "nonexistentSymbolXYZ"  (lexical)\n\nno matches.\n', stderr: "" };
        });

        assert.equal(res.ran, 1);
        assert.equal(res.skipped, 2);
        assert.equal(res.failed, 0);
        assert.deepEqual(executed, [["ask", "nonexistentSymbolXYZ"]]);
        const readStep = res.steps.find((s) => s.id === "read");
        assert.equal(readStep.skipped, true);
        assert.equal(readStep.reason, "empty template $find.top");
        // Literal "$find.top" was never passed to runStepFn
        assert.equal(executed.some((argv) => argv.includes("$find.top")), false);
    });

    it("(d) detects cycles (direct, multi-hop, self) and rejects unknown 'after' references", () => {
        assert.throws(
            () => parseDagSteps([
                { id: "a", after: "b", cmd: "status" },
                { id: "b", after: "a", cmd: "dossier" },
            ]),
            /cycle/i,
        );

        assert.throws(
            () => parseDagSteps([
                { id: "a", after: "c", cmd: "status" },
                { id: "b", after: "a", cmd: "dossier" },
                { id: "c", after: "b", cmd: "map" },
            ]),
            /cycle/i,
        );

        assert.throws(
            () => parseDagSteps([
                { id: "self", after: "self", cmd: "status" },
            ]),
            /cycle/i,
        );

        assert.throws(
            () => parseDagSteps([
                { id: "a", after: "ghostStep", cmd: "status" },
            ]),
            /unknown "after" reference "ghostStep"/i,
        );
    });

    it("(e) rejects disallowed subcommands and keeps shell metacharacters strictly literal in argv", async () => {
        for (const badCmd of [
            "sh -c whoami",
            "bash -lc id",
            "exec rm -rf /",
            "rm -rf /tmp/foo",
            "node -e process.exit(1)",
            "eval echo hi",
            "ask;rm -rf /",
        ]) {
            assert.throws(
                () => parseDagSteps([{ id: "bad", cmd: badCmd }]),
                /disallowed subcommand/i,
                `expected "${badCmd}" to be rejected`,
            );
        }

        // Shell metacharacters inside argv of an allowlisted subcommand are NEVER executed or shell-expanded
        const hostilePayload = "$(touch /tmp/never-created); `whoami` && rm -rf / | sh";
        const steps = parseDagSteps([
            { id: "g", cmd: ["grep", hostilePayload] },
        ]);
        const captured = [];
        const res = await executeDagBatch(steps, async (argv) => {
            captured.push(argv);
            return { exitCode: 0, stdout: "no matches\n", stderr: "" };
        });

        assert.equal(res.ran, 1);
        assert.deepEqual(captured, [["grep", hostilePayload]]);
    });

    it("enforces maxBytes cap on pooled DAG output", async () => {
        const steps = parseDagSteps([
            { id: "s1", cmd: "read src/a.js:1-100" },
            { id: "s2", cmd: "read src/b.js:1-100" },
        ]);
        const bigBody = Array.from({ length: 120 }, (_, i) => `${i + 1}: const line_${i} = "${"x".repeat(40)}";`).join("\n");
        const res = await executeDagBatch(steps, async () => ({
            exitCode: 0,
            stdout: bigBody,
            stderr: "",
        }), { maxBytes: 900 });

        assert.ok(Buffer.byteLength(res.output, "utf8") <= 900);
        assert.match(res.output, /^dag: 2 ran, 0 skipped, 0 failed/);
    });
});

describe("Wave 6 Track #3: Task Context Compiler (src/graph/pack.js)", () => {
    it("(a) --for-edit <file:sym> emits all 6 sections cleanly within budgetBytes", async () => {
        const repo = createRichFixtureRepo({ withGit: true });
        await buildGraph(repo, { force: true });

        const pack = compileTaskPack(repo, "src/auth.js:verifyAuthToken", {
            mode: "edit",
            budgetBytes: DEFAULT_PACK_BUDGET_BYTES,
        });

        assert.equal(pack.mode, "edit");
        assert.equal(pack.resolution, "exact_symbol");
        assert.equal(pack.targets.length, 1);
        assert.equal(pack.targets[0].file, "src/auth.js");
        assert.equal(pack.targets[0].symbol, "verifyAuthToken");
        assert.ok(pack.contracts.length >= 1, "expected contracts section populated");
        assert.ok(pack.callers.some((c) => c.file === "src/routes.js" || c.file === "src/middleware.js"), "expected direct callers");
        assert.ok(pack.callees.some((c) => c.file === "src/crypto.js"), "expected direct callees");
        const decodeCallee = pack.callees.find((c) => c.symbol === "decodeJwtPayload");
        assert.ok(decodeCallee, "expected decodeJwtPayload callee");
        assert.equal(decodeCallee.line, 1, "callee line should point to callee definition line");
        assert.ok(pack.coupledTests.some((t) => t.file === "test/auth.test.js"), "expected coupled test file");
        assert.ok(
            pack.coupledTests.find((t) => t.file === "test/auth.test.js")?.tests?.includes("accepts valid unexpired token"),
            "expected matching test case names",
        );
        assert.ok(pack.recentHistory.length >= 2, "expected git commits in recentHistory");
        assert.ok(pack.linkedArtifacts.some((a) => a.source === "docs/auth-architecture.md"), "expected linked doc artifact");

        const formatted = formatTaskPack(pack, { maxBytes: DEFAULT_PACK_BUDGET_BYTES });
        assert.ok(Buffer.byteLength(formatted, "utf8") <= DEFAULT_PACK_BUDGET_BYTES);
        assert.match(formatted, /^# plexer pack \[edit\] src\/auth\.js:verifyAuthToken/);
        assert.match(formatted, /## Target/);
        assert.match(formatted, /export function verifyAuthToken/);
        assert.match(formatted, /## Contracts/);
        assert.match(formatted, /## Callers & Callees/);
        assert.match(formatted, /← src\/(?:routes|middleware)\.js:\d+ · /);
        assert.match(formatted, /→ src\/crypto\.js:\d+ · /);
        assert.match(formatted, /## Coupled Tests/);
        assert.match(formatted, /test\/auth\.test\.js/);
        assert.match(formatted, /## Recent History/);
        assert.match(formatted, /fix\(auth\): harden expiration boundary/);
        assert.match(formatted, /## Linked Artifacts/);
        assert.match(formatted, /docs\/auth-architecture\.md/);
    });

    it("(b) --for-bug and --query resolve via ask() and pack top hits", async () => {
        const repo = createRichFixtureRepo({ withGit: true });
        await buildGraph(repo, { force: true });

        const bugPack = compileTaskPack(repo, "expired auth token verification failure", {
            mode: "bug",
            budgetBytes: DEFAULT_PACK_BUDGET_BYTES,
        });
        assert.equal(bugPack.mode, "bug");
        assert.equal(bugPack.resolution, "ask");
        assert.ok(bugPack.targets.length >= 1 && bugPack.targets.length <= 3);
        assert.ok(
            bugPack.targets.some((t) => t.file === "src/auth.js" || t.file === "src/crypto.js"),
            `expected auth/crypto hit, got: ${bugPack.targets.map((t) => t.file).join(", ")}`,
        );
        assert.match(bugPack.text, /## Target/);

        const queryPack = compileTaskPack(repo, "protected route request handler", {
            mode: "query",
            budgetBytes: DEFAULT_PACK_BUDGET_BYTES,
        });
        assert.equal(queryPack.mode, "query");
        assert.equal(queryPack.resolution, "ask");
        assert.ok(queryPack.targets.length >= 1);
        assert.ok(Buffer.byteLength(queryPack.text, "utf8") <= DEFAULT_PACK_BUDGET_BYTES);
    });

    it("(c) guarantees byte-for-byte determinism across repeated calls (prompt-cache stability)", async () => {
        const repo = createRichFixtureRepo({ withGit: true });
        await buildGraph(repo, { force: true });

        const pack1 = compileTaskPack(repo, "src/auth.js:verifyAuthToken", { mode: "edit" });
        const pack2 = compileTaskPack(repo, "src/auth.js:verifyAuthToken", { mode: "edit" });

        assert.equal(pack1.text, pack2.text, "pack text must be byte-for-byte identical");
        assert.deepEqual(pack1, pack2, "structured pack must be deeply identical (no timestamps/jitter)");
        assert.equal(formatTaskPack(pack1), formatTaskPack(pack2));

        // Same invariant for ask-backed bug/query packs
        const q1 = compileTaskPack(repo, "verify auth token expiration", { mode: "bug" });
        const q2 = compileTaskPack(repo, "verify auth token expiration", { mode: "bug" });
        assert.equal(q1.text, q2.text);
        assert.deepEqual(q1, q2);
    });

    it("(d) strictly enforces tight --budget 1200 with balanced code fences", async () => {
        const repo = createRichFixtureRepo({ withGit: true });
        // Add a larger function so Target alone would exceed 1200 bytes
        const bigFnLines = [
            "import { decodeJwtPayload } from './crypto.js';",
            "export function verboseAuthAudit(token) {",
            ...Array.from({ length: 60 }, (_, i) => `    const step_${i} = decodeJwtPayload(token) ? "${"audit-detail-".repeat(4)}${i}" : null;`),
            "    return step_0;",
            "}",
        ];
        writeFileSync(join(repo, "src", "audit.js"), bigFnLines.join("\n") + "\n", "utf8");
        await buildGraph(repo, { force: true });

        const tightBudget = 1200;
        const pack = compileTaskPack(repo, "src/audit.js:verboseAuthAudit", {
            mode: "edit",
            budgetBytes: tightBudget,
        });
        const rendered = formatTaskPack(pack, { maxBytes: tightBudget });

        assert.ok(
            Buffer.byteLength(rendered, "utf8") <= tightBudget,
            `expected <= ${tightBudget} bytes, got ${Buffer.byteLength(rendered, "utf8")}`,
        );
        assert.ok(
            Buffer.byteLength(pack.text, "utf8") <= tightBudget,
            `pack.text exceeded tight budget: ${Buffer.byteLength(pack.text, "utf8")}`,
        );
        // Verify fenced code blocks are strictly balanced
        const fenceCount = (rendered.match(/^[ \t]*```/gm) || []).length;
        assert.equal(fenceCount % 2, 0, `expected balanced code fences, got ${fenceCount}`);
        assert.match(rendered, /## Target/);
    });

    it("skips Recent History cleanly when repository has no .git directory", async () => {
        const repo = createRichFixtureRepo({ withGit: false });
        await buildGraph(repo, { force: true });

        const pack = compileTaskPack(repo, "src/auth.js:verifyAuthToken", { mode: "edit" });
        assert.deepEqual(pack.recentHistory, []);
        assert.equal(pack.text.includes("## Recent History"), false);
        assert.match(pack.text, /## Target/);
        assert.match(pack.text, /## Coupled Tests/);
    });
});
