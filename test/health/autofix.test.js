import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph } from "../../src/index.js";
import { applyHealthFixes, BUILTIN_FIXERS, listAvailableFixers } from "../../src/health/autofix.js";

const created = [];

function makeTempRepo(prefix) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    created.push(dir);
    return dir;
}

after(() => {
    for (const dir of created) {
        try {
            rmSync(dir, { recursive: true, force: true });
        } catch {
            /* ignore cleanup errors */
        }
    }
});

describe("health autofix v2: 4 new safe AST fixers + atomic --test / --rollback-on-fail", () => {
    it("registers all 4 existing fixers and 4 new fixers in BUILTIN_FIXERS", () => {
        const repo = makeTempRepo("plexer-af2-list-");
        const ids = new Set(listAvailableFixers(repo).map((f) => f.id));
        for (const expected of [
            "debug-logs",
            "unused-imports",
            "dead-exports",
            "commented-code",
            "unreachable-code",
            "identical-branch",
            "dead-private-symbol",
            "test-only",
        ]) {
            assert.ok(ids.has(expected), `expected fixer "${expected}" in BUILTIN_FIXERS`);
        }
        assert.equal(BUILTIN_FIXERS.length, 8);
    });

    it("unreachable_code: removes dead statements after terminators but REFUSES hoisted functions and TS type/interface decls", async () => {
        const repo = makeTempRepo("plexer-af2-unreach-");
        mkdirSync(join(repo, "src"), { recursive: true });

        const tsFile = join(repo, "src", "flow.ts");
        const tsSource = [
            "export function run(flag: boolean): number {",
            "    if (flag) {",
            "        return helper();",
            "        const deadAfterReturn = 99;",
            "        function helper(): number { return 7; }",
            "        type LocalAlias = number;",
            "        interface LocalShape { value: number }",
            "    }",
            "    const alive = 1;",
            "    return alive;",
            "}",
            "",
        ].join("\n");
        writeFileSync(tsFile, tsSource, "utf8");

        const pyFile = join(repo, "src", "flow.py");
        const pySource = ["def compute(x):", "    return x + 1", "    dead_val = 42", ""].join("\n");
        writeFileSync(pyFile, pySource, "utf8");

        const findings = [
            // Genuine dead statement after return (line 4) -> MUST remove
            { rule: "unreachable_code", file: "src/flow.ts", line: 4, endLine: 4, waived: false },
            // Hoisted function_declaration (line 5) -> MUST refuse
            { rule: "unreachable_code", file: "src/flow.ts", line: 5, endLine: 5, waived: false },
            // TS type_alias_declaration (line 6) -> MUST refuse
            { rule: "unreachable_code", file: "src/flow.ts", line: 6, endLine: 6, waived: false },
            // TS interface_declaration (line 7) -> MUST refuse
            { rule: "unreachable_code", file: "src/flow.ts", line: 7, endLine: 7, waived: false },
            // Reachable statement with no preceding terminator (line 9) -> MUST refuse
            { rule: "unreachable_code", file: "src/flow.ts", line: 9, endLine: 9, waived: false },
            // Python dead statement after return (line 3) -> MUST remove
            { rule: "unreachable_code", file: "src/flow.py", line: 3, endLine: 3, waived: false },
        ];

        const dry = await applyHealthFixes(repo, findings, { rule: "unreachable_code", apply: false });
        assert.equal(dry.ok, true);
        assert.equal(dry.dryRun, true);
        assert.equal(dry.filesChanged, 2);
        assert.equal(readFileSync(tsFile, "utf8"), tsSource, "dry-run must not modify files");

        const res = await applyHealthFixes(repo, findings, { rule: "unreachable_code", apply: true });
        assert.equal(res.ok, true);
        assert.equal(res.applied, true);
        assert.equal(res.rolledBack, false);
        assert.equal(res.filesChanged, 2);

        const tsAfter = readFileSync(tsFile, "utf8");
        assert.equal(tsAfter.includes("deadAfterReturn"), false, "unreachable const after return must be removed");
        assert.ok(
            tsAfter.includes("function helper(): number { return 7; }"),
            "hoisted function_declaration must be preserved",
        );
        assert.ok(tsAfter.includes("type LocalAlias = number;"), "type_alias_declaration must be preserved");
        assert.ok(
            tsAfter.includes("interface LocalShape { value: number }"),
            "interface_declaration must be preserved",
        );
        assert.ok(tsAfter.includes("const alive = 1;"), "reachable statement must be preserved");

        const pyAfter = readFileSync(pyFile, "utf8");
        assert.equal(pyAfter.includes("dead_val"), false, "Python unreachable statement after return must be removed");
        assert.ok(pyAfter.includes("return x + 1"), "Python return statement must remain");
    });

    it("identical_branch: simplifies pure-condition identical if/else to { body }, but REFUSES side-effecting conditions", async () => {
        const repo = makeTempRepo("plexer-af2-branch-");
        mkdirSync(join(repo, "src"), { recursive: true });

        const jsFile = join(repo, "src", "branch.js");
        const source = [
            "export function pureSimple(flag) {",
            "    if (flag) { return 1; } else { return 1; }",
            "}",
            "export function pureCompound(a, b) {",
            "    if (typeof a === 'number' && !b) {",
            "        return a + 1;",
            "    } else {",
            "        // same branch with comment",
            "        return a + 1;",
            "    }",
            "}",
            "export function impureCall(mutate) {",
            "    if (mutate()) { return 1; } else { return 1; }",
            "}",
            "export function impureNew(Box) {",
            "    if (new Box()) { return 1; } else { return 1; }",
            "}",
            "export function impureAssign(x) {",
            "    if ((x = 2)) { return 1; } else { return 1; }",
            "}",
            "export function impureUpdate(x) {",
            "    if (x++) { return 1; } else { return 1; }",
            "}",
            "export async function impureAwait(check) {",
            "    if (await check()) { return 1; } else { return 1; }",
            "}",
            "export function impureDelete(obj) {",
            "    if (delete obj.k) { return 1; } else { return 1; }",
            "}",
            "export function differentBranches(flag) {",
            "    if (flag) { return 1; } else { return 2; }",
            "}",
            "export function impureMember(b) {",
            "    if (typeof b === 'object' && !b?.disabled) { return 1; } else { return 1; }",
            "}",
            "",
        ].join("\n");
        writeFileSync(jsFile, source, "utf8");

        const findings = [
            { rule: "identical_branch", file: "src/branch.js", line: 2, endLine: 2, waived: false },
            { rule: "identical_branches", file: "src/branch.js", line: 5, endLine: 10, waived: false },
            { rule: "identical_branch", file: "src/branch.js", line: 13, endLine: 13, waived: false },
            { rule: "identical_branch", file: "src/branch.js", line: 16, endLine: 16, waived: false },
            { rule: "identical_branch", file: "src/branch.js", line: 19, endLine: 19, waived: false },
            { rule: "identical_branch", file: "src/branch.js", line: 22, endLine: 22, waived: false },
            { rule: "identical_branch", file: "src/branch.js", line: 25, endLine: 25, waived: false },
            { rule: "identical_branch", file: "src/branch.js", line: 28, endLine: 28, waived: false },
            { rule: "identical_branch", file: "src/branch.js", line: 31, endLine: 31, waived: false },
            { rule: "identical_branch", file: "src/branch.js", line: 34, endLine: 34, waived: false },
        ];

        const res = await applyHealthFixes(repo, findings, { rule: "identical_branch", apply: true });
        assert.equal(res.ok, true);
        assert.equal(res.applied, true);
        assert.equal(res.filesChanged, 1);
        assert.equal(res.totalEdits, 2, "only the 2 pure identical if/else blocks should be simplified");

        const after = readFileSync(jsFile, "utf8");
        assert.ok(
            after.includes("export function pureSimple(flag) {\n    { return 1; }\n}"),
            `expected simplified block, got:\n${after}`,
        );
        assert.equal(
            after.includes("if (typeof a === 'number'"),
            false,
            "pure compound identical if/else must be simplified",
        );
        assert.ok(
            after.includes("if (mutate()) { return 1; } else { return 1; }"),
            "call_expression condition must be refused",
        );
        assert.ok(
            after.includes("if (new Box()) { return 1; } else { return 1; }"),
            "new_expression condition must be refused",
        );
        assert.ok(
            after.includes("if ((x = 2)) { return 1; } else { return 1; }"),
            "assignment_expression condition must be refused",
        );
        assert.ok(
            after.includes("if (x++) { return 1; } else { return 1; }"),
            "update_expression condition must be refused",
        );
        assert.ok(
            after.includes("if (await check()) { return 1; } else { return 1; }"),
            "await_expression condition must be refused",
        );
        assert.ok(
            after.includes("if (delete obj.k) { return 1; } else { return 1; }"),
            "delete unary condition must be refused",
        );
        assert.ok(
            after.includes("if (flag) { return 1; } else { return 2; }"),
            "non-identical branches must be refused",
        );
        // HV-011: member access may invoke a getter, so `!b?.disabled` is not a pure condition
        assert.ok(
            after.includes("if (typeof b === 'object' && !b?.disabled) { return 1; } else { return 1; }"),
            "member-access condition must be refused",
        );
    });

    it("dead_private_symbol: deletes unexported unreferenced helpers but REFUSES exported, class, or referenced symbols", async () => {
        const repo = makeTempRepo("plexer-af2-dead-");
        mkdirSync(join(repo, "src"), { recursive: true });

        const jsFile = join(repo, "src", "helpers.js");
        const source = [
            "function orphan() {",
            "    return 42;",
            "}",
            "const unusedArrow = (x) => x * 2;",
            "export function exportedUnused() {",
            "    return 99;",
            "}",
            "function reexportedLater() {",
            "    return 7;",
            "}",
            "function usedInternally() {",
            "    return 10;",
            "}",
            "class UnusedClass {}",
            "const multiA = 1, multiB = 2;",
            "export function entry() {",
            "    return usedInternally() + multiB;",
            "}",
            "export { reexportedLater };",
            "",
        ].join("\n");
        writeFileSync(jsFile, source, "utf8");

        const findings = [
            {
                rule: "dead_private_symbol",
                file: "src/helpers.js",
                line: 1,
                endLine: 3,
                symbol: "orphan",
                waived: false,
            },
            { rule: "dead_symbol", file: "src/helpers.js", line: 4, endLine: 4, symbol: "unusedArrow", waived: false },
            {
                rule: "dead_private_symbol",
                file: "src/helpers.js",
                line: 5,
                endLine: 7,
                symbol: "exportedUnused",
                waived: false,
            },
            {
                rule: "dead_private_symbol",
                file: "src/helpers.js",
                line: 8,
                endLine: 10,
                symbol: "reexportedLater",
                waived: false,
            },
            {
                rule: "dead_symbol",
                file: "src/helpers.js",
                line: 11,
                endLine: 13,
                symbol: "usedInternally",
                waived: false,
            },
            {
                rule: "dead_symbol",
                file: "src/helpers.js",
                line: 14,
                endLine: 14,
                symbol: "UnusedClass",
                waived: false,
            },
            {
                rule: "dead_private_symbol",
                file: "src/helpers.js",
                line: 15,
                endLine: 15,
                symbol: "multiA",
                waived: false,
            },
        ];

        const res = await applyHealthFixes(repo, findings, { rule: "dead_private_symbol", apply: true });
        assert.equal(res.ok, true);
        assert.equal(res.applied, true);
        assert.equal(res.filesChanged, 1);
        assert.equal(res.totalEdits, 2, "only orphan() and unusedArrow should be removed");

        const after = readFileSync(jsFile, "utf8");
        assert.equal(after.includes("function orphan()"), false, "unexported unreferenced function must be deleted");
        assert.equal(
            after.includes("unusedArrow"),
            false,
            "unexported unreferenced single-declarator const must be deleted",
        );
        assert.ok(after.includes("export function exportedUnused()"), "exported function must never be deleted");
        assert.ok(after.includes("function reexportedLater()"), "symbol referenced in export {} must never be deleted");
        assert.ok(
            after.includes("function usedInternally()"),
            "symbol referenced elsewhere in file must never be deleted",
        );
        assert.ok(after.includes("class UnusedClass {}"), "class_declaration must never be deleted");
        assert.ok(
            after.includes("const multiA = 1, multiB = 2;"),
            "multi-declarator lexical_declaration must never be deleted",
        );
    });

    it("test_only: strips .only() in test files cleanly and refuses production files, comments, and strings", async () => {
        const repo = makeTempRepo("plexer-af2-only-");
        mkdirSync(join(repo, "test"), { recursive: true });
        mkdirSync(join(repo, "src"), { recursive: true });

        const testFile = join(repo, "test", "sample.test.js");
        const testSource = [
            'describe.only("suite", () => {',
            '    it.only("case 1", () => {});',
            '    test.only("case 2", () => {});',
            '    suite.only("nested", () => { context.only("ctx", () => {}); });',
            '    // it.only("commented", () => {});',
            "    const text = \"describe.only('str')\";",
            "});",
            "",
        ].join("\n");
        writeFileSync(testFile, testSource, "utf8");

        const prodFile = join(repo, "src", "runner.js");
        const prodSource = 'export function run(it) { return it.only("not-a-test"); }\n';
        writeFileSync(prodFile, prodSource, "utf8");

        const findings = [
            { rule: "test_only", file: "test/sample.test.js", line: 1, endLine: 1, waived: false },
            { rule: "test_only", file: "test/sample.test.js", line: 2, endLine: 2, waived: false },
            { rule: "test_only", file: "test/sample.test.js", line: 3, endLine: 3, waived: false },
            { rule: "test_only", file: "test/sample.test.js", line: 4, endLine: 4, waived: false },
            { rule: "test_only", file: "test/sample.test.js", line: 5, endLine: 5, waived: false },
            { rule: "test_only", file: "test/sample.test.js", line: 6, endLine: 6, waived: false },
            { rule: "test_only", file: "src/runner.js", line: 1, endLine: 1, waived: false },
        ];

        const res = await applyHealthFixes(repo, findings, { rule: "test_only", apply: true });
        assert.equal(res.ok, true);
        assert.equal(res.applied, true);
        assert.equal(res.filesChanged, 1);
        assert.equal(res.totalEdits, 5);

        const testAfter = readFileSync(testFile, "utf8");
        assert.ok(testAfter.includes('describe("suite", () => {'), "describe.only must become describe");
        assert.ok(testAfter.includes('it("case 1", () => {});'), "it.only must become it");
        assert.ok(testAfter.includes('test("case 2", () => {});'), "test.only must become test");
        assert.ok(
            testAfter.includes('suite("nested", () => { context("ctx", () => {}); });'),
            "suite.only and context.only must be stripped",
        );
        assert.ok(testAfter.includes('// it.only("commented", () => {});'), "comment must remain untouched");
        assert.ok(testAfter.includes("const text = \"describe.only('str')\";"), "string literal must remain untouched");
        assert.equal(readFileSync(prodFile, "utf8"), prodSource, "production file must never be edited by test_only");
    });

    it("atomic multi-file write: restores already-written files from exact original Buffer if a later file fails to write", async (t) => {
        if (typeof process.getuid === "function" && process.getuid() === 0) {
            t.skip("chmod 0o444 does not block writes as root");
            return;
        }
        const repo = makeTempRepo("plexer-af2-atomic-");
        mkdirSync(join(repo, "src"), { recursive: true });

        const fileA = join(repo, "src", "a.js");
        const fileB = join(repo, "src", "b.js");
        const origA = Buffer.from("export function a() {\r\n    console.log('a');\r\n    return 1;\r\n}\r\n", "utf8");
        const origB = Buffer.from("export function b() {\n    console.log('b');\n    return 2;\n}\n", "utf8");
        writeFileSync(fileA, origA);
        writeFileSync(fileB, origB);
        chmodSync(fileB, 0o444);

        try {
            const findings = [
                { rule: "debug_log", file: "src/a.js", line: 2, endLine: 2, waived: false },
                { rule: "debug_log", file: "src/b.js", line: 2, endLine: 2, waived: false },
            ];
            const res = await applyHealthFixes(repo, findings, { rule: "debug-logs", apply: true });
            assert.equal(res.ok, false);
            assert.equal(res.applied, false);
            assert.equal(res.rolledBack, true);
            assert.equal(
                Buffer.compare(readFileSync(fileA), origA),
                0,
                "fileA must be restored to exact original CRLF bytes",
            );
            assert.equal(Buffer.compare(readFileSync(fileB), origB), 0, "fileB must remain exact original bytes");
        } finally {
            chmodSync(fileB, 0o644);
        }
    });

    it("atomic --apply --test: keeps edits on passing coupled test, preserves edits on failing test by default, and rolls back exact bytes ONLY when rollbackOnFail: true", async () => {
        const repo = makeTempRepo("plexer-af2-test-");
        mkdirSync(join(repo, "src"), { recursive: true });
        mkdirSync(join(repo, "test"), { recursive: true });
        writeFileSync(
            join(repo, "package.json"),
            JSON.stringify({ name: "af2-test-demo", type: "module", scripts: { test: "node --test" } }),
            "utf8",
        );

        const mathFile = join(repo, "src", "math.js");
        const testFile = join(repo, "test", "math.test.js");

        // Case 1: Passing coupled test keeps edits
        const origPassingBuf = Buffer.from(
            ["export function add(a, b) {", "    console.log('trace', a, b);", "    return a + b;", "}", ""].join("\n"),
            "utf8",
        );
        writeFileSync(mathFile, origPassingBuf);
        writeFileSync(
            testFile,
            [
                'import { test } from "node:test";',
                'import assert from "node:assert/strict";',
                'import { add } from "../src/math.js";',
                'test("add works", () => { assert.equal(add(2, 3), 5); });',
                "",
            ].join("\n"),
            "utf8",
        );
        await buildGraph(repo, { force: true });

        const passRes = await applyHealthFixes(
            repo,
            [{ rule: "debug_log", file: "src/math.js", line: 2, endLine: 2, waived: false }],
            { rule: "debug-logs", apply: true, test: true },
        );
        assert.equal(passRes.ok, true);
        assert.equal(passRes.applied, true);
        assert.equal(passRes.rolledBack, false);
        assert.equal(passRes.testsFailed, false);
        assert.equal(passRes.testResult?.ok, true);
        assert.equal(passRes.testResult?.skipped, false);
        assert.equal(
            readFileSync(mathFile, "utf8").includes("console.log"),
            false,
            "passing coupled test must keep applied edits",
        );

        // Case 2: Failing coupled test preserves edits by default (rollbackOnFail: false)
        const origFailingBuf = Buffer.from(
            [
                "export function add(a, b) {\r",
                "    console.log('trace', a, b);\r",
                "    return a + b;\r",
                "}\r",
                "",
            ].join("\n"),
            "utf8",
        );
        writeFileSync(mathFile, origFailingBuf);
        writeFileSync(
            testFile,
            [
                'import { test } from "node:test";',
                'import assert from "node:assert/strict";',
                'import { add } from "../src/math.js";',
                'test("intentionally fails", () => { assert.equal(add(2, 3), 999); });',
                "",
            ].join("\n"),
            "utf8",
        );

        const failKeepRes = await applyHealthFixes(
            repo,
            [{ rule: "debug_log", file: "src/math.js", line: 2, endLine: 2, waived: false }],
            { rule: "debug-logs", apply: true, test: true, rollbackOnFail: false },
        );
        assert.equal(failKeepRes.ok, false);
        assert.equal(failKeepRes.applied, true);
        assert.equal(failKeepRes.rolledBack, false);
        assert.equal(failKeepRes.testsFailed, true);
        assert.equal(failKeepRes.testResult?.ok, false);
        assert.equal(failKeepRes.testResult?.skipped, false);
        assert.equal(
            readFileSync(mathFile, "utf8").includes("console.log"),
            false,
            "default rollbackOnFail: false must preserve applied edits on disk",
        );

        // Case 3: Failing coupled test with rollbackOnFail: true restores exact original bytes across multiple files
        const extraFile = join(repo, "src", "extra.js");
        const origExtraBuf = Buffer.from(
            "export function extra() {\n    console.log('extra');\n    return 7;\n}\n",
            "utf8",
        );
        writeFileSync(mathFile, origFailingBuf);
        writeFileSync(extraFile, origExtraBuf);
        const failRollbackRes = await applyHealthFixes(
            repo,
            [
                { rule: "debug_log", file: "src/math.js", line: 2, endLine: 2, waived: false },
                { rule: "debug_log", file: "src/extra.js", line: 2, endLine: 2, waived: false },
            ],
            { rule: "debug-logs", apply: true, test: true, rollbackOnFail: true },
        );
        assert.equal(failRollbackRes.ok, false);
        assert.equal(failRollbackRes.applied, false);
        assert.equal(failRollbackRes.rolledBack, true);
        assert.equal(failRollbackRes.testsFailed, true);
        assert.equal(failRollbackRes.testResult?.ok, false);
        assert.equal(failRollbackRes.testResult?.skipped, false);
        assert.equal(
            Buffer.compare(readFileSync(mathFile), origFailingBuf),
            0,
            "rollbackOnFail: true must restore exact original Buffer bytes on src/math.js (including CRLF)",
        );
        assert.equal(
            Buffer.compare(readFileSync(extraFile), origExtraBuf),
            0,
            "rollbackOnFail: true must restore exact original Buffer bytes on src/extra.js",
        );
    });

    it("HV-001: preserves live default and kept named imports in combined import declarations", async () => {
        const repo = makeTempRepo("plexer-af-hv001-");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(
            join(repo, "src", "x.js"),
            "export default 1;\nexport const kept = 2;\nexport const unused = 3;\n",
            "utf8",
        );
        const consumer = join(repo, "src", "a.js");
        writeFileSync(
            consumer,
            'import def, { unused, kept } from "./x.js";\nexport const out = def + kept;\n',
            "utf8",
        );

        const res = await applyHealthFixes(
            repo,
            [{ rule: "unused_import", file: "src/a.js", line: 1, symbol: "unused", waived: false }],
            { rule: "unused_import", apply: true },
        );
        assert.equal(res.ok, true);
        assert.equal(res.totalEdits, 1);
        assert.equal(
            readFileSync(consumer, "utf8"),
            'import def, { kept } from "./x.js";\nexport const out = def + kept;\n',
        );
    });
});
