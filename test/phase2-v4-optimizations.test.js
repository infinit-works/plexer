import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph } from "../src/graph/build.js";
import { runHealthScan } from "../src/health/index.js";
import { classifyZone } from "../src/health/store.js";
import { checkLuauRobloxFile } from "../src/health/adapters/luau-roblox.js";
import { checkHollowTestsInFile } from "../src/health/integrity.js";
import { checkFileAstSlop, warmHealthGrammars } from "../src/health/ast-slop.js";
import { createCliContext } from "../src/cli/commands/context.js";
import { rewriteShellExplorationCommand } from "../src/hooks/agy/shell-rewrite.js";

describe("v4.0 Phase 2 real-repo Health v2 FP fixes, daemon session isolation, and glob rewrites", () => {
    it("does not flag Python `from collections.abc import Sequence` as unused_import `abc`", async () => {
        await warmHealthGrammars(["sample.py"]);
        const src = [
            "from collections.abc import Sequence",
            "",
            "def first_item(items: Sequence[int]) -> int:",
            "    return items[0]",
        ].join("\n");
        const findings = checkFileAstSlop("src/sample.py", src, { repoRoot: process.cwd() });
        const unused = findings.filter((f) => f.rule === "unused_import");
        assert.equal(unused.length, 0, `unexpected unused_import: ${JSON.stringify(unused)}`);
    });

    it("recognizes Python unittest self.assertEqual / assertTrue / assertRaises in hollow_test", async () => {
        await warmHealthGrammars(["test_sample.py"]);
        const src = [
            "import unittest",
            "",
            "class SampleTest(unittest.TestCase):",
            "    def test_values(self):",
            "        self.assertEqual(1 + 1, 2)",
            "        self.assertTrue(True)",
            "",
            "    def test_empty(self):",
            "        x = 1 + 1",
            "        return x",
        ].join("\n");
        const findings = checkHollowTestsInFile("tests/test_sample.py", src);
        assert.deepEqual(findings.map((f) => f.symbol), ["test_empty"]);
    });

    it("suppresses known tree-sitter grammar false syntax_error on JSX `&` text and Rust `&raw` variable", async () => {
        await warmHealthGrammars(["App.jsx", "loader.rs"]);
        const jsx = "export function Modal() { return <h3>Date & Time</h3>; }\n";
        const jsxFindings = checkFileAstSlop("src/App.jsx", jsx, { repoRoot: process.cwd() });
        assert.equal(jsxFindings.filter((f) => f.rule === "syntax_error").length, 0);

        const rs = "fn f(raw: &Item) -> bool { check(&raw) && &raw.alias == \"x\" }\n";
        const rsFindings = checkFileAstSlop("src/loader.rs", rs, { repoRoot: process.cwd() });
        assert.equal(rsFindings.filter((f) => f.rule === "syntax_error").length, 0);
    });

    it("skips Luau perf/leak rules in test zone while keeping them in production", () => {
        const luau = [
            'local folder = Instance.new("Folder", workspace)',
            "folder.ChildAdded:Connect(function() end)",
            "wait(0.1)",
        ].join("\n");
        const testFindings = checkLuauRobloxFile("test/Engine.spec.luau", luau);
        assert.deepEqual(testFindings.map((f) => f.rule), ["luau_deprecated_wait"]);

        const prodFindings = checkLuauRobloxFile("src/Engine.luau", luau);
        assert.deepEqual(
            prodFindings.map((f) => f.rule).sort(),
            ["luau_deprecated_wait", "luau_instance_new_parent", "luau_untracked_connect"],
        );
    });

    it("classifies flake.nix, migrations/*, and root *.sh as config/script and avoids Python/Luau over_exported FPs", async () => {
        assert.equal(classifyZone("flake.nix"), "config");
        assert.equal(classifyZone("migrations/versions/0001_init.py"), "script");
        assert.equal(classifyZone("packager.sh"), "script");

        const dir = mkdtempSync(join(tmpdir(), "plexer-p2-health-"));
        try {
            mkdirSync(join(dir, "src"), { recursive: true });
            writeFileSync(join(dir, "src", "main.py"), "from .helper import run_all\n\ndef entry():\n    return run_all()\n");
            writeFileSync(join(dir, "src", "helper.py"), "def internal_step(x):\n    return x + 1\n\ndef run_all():\n    return internal_step(1) + internal_step(2)\n");
            await buildGraph(dir, { quiet: true });
            const scan = await runHealthScan(dir, { save: false });
            const over = scan.findings.filter((f) => f.rule === "over_exported" && f.file.endsWith(".py"));
            assert.equal(over.length, 0, `Python should not emit over_exported: ${JSON.stringify(over)}`);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("prevents daemon CLI requests from inheriting the daemon process's ambient env session ID", () => {
        const prev = process.env.ANTIGRAVITY_CONVERSATION_ID;
        process.env.ANTIGRAVITY_CONVERSATION_ID = "ambient-host-session";
        try {
            const daemonCtx = createCliContext({}, "4.0.0", { inDaemon: true, sessionId: null });
            assert.equal(daemonCtx.getSessionId(), null);
            const daemonExplicit = createCliContext({}, "4.0.0", { inDaemon: true, sessionId: "client-123" });
            assert.equal(daemonExplicit.getSessionId(), "client-123");
            const cliCtx = createCliContext({}, "4.0.0", { inDaemon: false });
            assert.equal(cliCtx.getSessionId(), "ambient-host-session");
        } finally {
            if (prev === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
            else process.env.ANTIGRAVITY_CONVERSATION_ID = prev;
        }
    });

    it("rewrites multi-dot globs (test/*.test.js) and same-ext mixed glob+file greps losslessly", async () => {
        const dir = mkdtempSync(join(tmpdir(), "plexer-p2-glob-"));
        try {
            mkdirSync(join(dir, "test"), { recursive: true });
            mkdirSync(join(dir, "src"), { recursive: true });
            writeFileSync(join(dir, "src", "a.js"), "export const alpha = 1;\n");
            writeFileSync(join(dir, "src", "b.js"), "export const beta = 2;\n");
            writeFileSync(join(dir, "test", "a.test.js"), "import { alpha } from '../src/a.js';\nconsole.log(alpha);\n");
            writeFileSync(join(dir, "test", "helper.js"), "export const alpha = 99;\n");
            await buildGraph(dir, { quiet: true });

            const rwMultiDot = rewriteShellExplorationCommand('grep -n "alpha" test/*.test.js', { repoRoot: dir });
            assert.ok(rwMultiDot && rwMultiDot.includes("plexer grep") && rwMultiDot.includes("test/a.test.js") && !rwMultiDot.includes("helper.js"),
                `expected lossless multi-dot glob rewrite, got: ${rwMultiDot}`);

            const rwMixed = rewriteShellExplorationCommand('grep -n "alpha" src/a.js src/*.js', { repoRoot: dir });
            assert.ok(rwMixed && rwMixed.includes("plexer grep"), `expected mixed same-ext glob rewrite, got: ${rwMixed}`);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
