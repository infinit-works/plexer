import "../helpers/surface-helpers.js";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../../src/cli/cli-main.js";
import { buildGraph } from "../../src/graph/build.js";
import { createWorkingCapsuleStore } from "../../src/daemon/working-capsule.js";
import { buildPostEditGuardAdvisory } from "../../src/hooks/engine/post-tool/edit-blast.js";

function makeTempRepo() {
    const root = mkdtempSync(join(tmpdir(), "plexer-w6-cli-"));
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "test"), { recursive: true });
    writeFileSync(
        join(root, "src/math.js"),
        [
            "export function computeTotal(price, tax) {",
            "  return price + tax;",
            "}",
            "export function helperDouble(n) {",
            "  return n * 2;",
            "}",
            "",
        ].join("\n"),
    );
    writeFileSync(
        join(root, "src/app.js"),
        [
            "import { computeTotal } from './math.js';",
            "export function checkout(a, b) {",
            "  return computeTotal(a, b);",
            "}",
            "",
        ].join("\n"),
    );
    writeFileSync(
        join(root, "test/math.test.js"),
        [
            "import assert from 'node:assert/strict';",
            "import { computeTotal } from '../src/math.js';",
            "assert.equal(computeTotal(10, 2), 12);",
            "",
        ].join("\n"),
    );
    return root;
}

async function runCliCaptured(argv, cwd, extraIo = {}) {
    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    const ExitSig = class extends Error {
        constructor(c) {
            super();
            this.code = c;
        }
    };
    try {
        await runCli(["node", "plexer", ...argv], {
            isCaptured: true,
            cwd,
            writeOut: (s) => {
                stdout += String(s);
            },
            writeErr: (s) => {
                stderr += String(s);
            },
            exit: (c = 0) => {
                throw new ExitSig(Number(c) || 0);
            },
            ...extraIo,
        });
    } catch (e) {
        if (e instanceof ExitSig) exitCode = e.code;
        else throw e;
    }
    return { stdout, stderr, exitCode };
}

test("Wave 6 CLI integration: explore, DAG batch, refactor dry-run, diag, and post-edit LSP+radar", async () => {
    const root = makeTempRepo();
    try {
        await buildGraph(root);

        // 1. plexer explore <symbol>
        const aboutRes = await runCliCaptured(["explore", "src/math.js:computeTotal", "--no-refresh"], root);
        assert.equal(aboutRes.exitCode, 0, aboutRes.stderr);
        assert.match(aboutRes.stdout, /## Target/);
        assert.match(aboutRes.stdout, /computeTotal/);
        assert.match(aboutRes.stdout, /src\/app\.js/);

        // 2. plexer batch declarative DAG payload
        const dagPayload = JSON.stringify([
            { id: "find", cmd: "grep computeTotal --in src" },
            { id: "inspect", after: "find", on: "ok", cmd: ["read", "--skeleton", "$find.files[0]"] },
        ]);
        const dagRes = await runCliCaptured(["batch", dagPayload], root);
        assert.equal(dagRes.exitCode, 0, dagRes.stderr);
        assert.match(dagRes.stdout, /dag: 2 ran, 0 skipped, 0 failed/);
        assert.match(dagRes.stdout, /computeTotal/);

        // 3. plexer refactor change-signature (dry-run by default)
        const refRes = await runCliCaptured(
            ["refactor", "change-signature", "src/math.js:computeTotal", "--reorder", "tax,price", "--no-refresh"],
            root,
        );
        assert.equal(refRes.exitCode, 0, refRes.stderr);
        assert.match(refRes.stdout, /dry-run|planned/i);

        // 4. plexer diag (graceful even when no tsconfig/LSP present)
        const diagRes = await runCliCaptured(["diag"], root);
        assert.equal(diagRes.exitCode, 0, diagRes.stderr);

        // 5. Post-edit advisory integrates Swarm Conflict Radar + warm LSP diagnostics
        const capsule = createWorkingCapsuleStore();
        capsule.recordEdit(root, { sessionId: "agent-A", relFile: "src/math.js", symbols: ["computeTotal"] });
        const fakeLspPool = {
            notifyFileChanged() {},
            getCachedDiagnostics() {
                return {
                    warm: true,
                    langId: "typescript",
                    diagnostics: [
                        {
                            file: "src/math.js",
                            line: 2,
                            col: 3,
                            severity: "error",
                            code: "TS2322",
                            message: "Type string is not assignable to number",
                        },
                    ],
                };
            },
        };
        const guard = buildPostEditGuardAdvisory(
            root,
            join(root, "src/math.js"),
            "src/math.js",
            {},
            { old_string: "return price + tax;", new_string: "return price + tax + 1;" },
            { sessionId: "agent-B", workingCapsule: capsule, lspPool: fakeLspPool, warmContracts: false },
        );
        assert.match(guard.advisory || "", /\[plexer lsp\]/);
        assert.match(guard.advisory || "", /TS2322/);
        assert.match(guard.advisory || "", /\[plexer\] other sessions are editing here/);
        assert.match(guard.advisory || "", /agent-A/);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
