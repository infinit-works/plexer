import "../helpers/surface-helpers.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph } from "../../src/graph/build.js";
import { handleTurn0Hook } from "../../src/hooks/engine/prompt.js";
import { handleHostPostTool } from "../../src/hooks/engine/post-tool.js";
import { textReport } from "../../src/blast/render.js";
import { runCli } from "../../src/cli/cli-main.js";

async function withTempRepo(fn) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-v45-"));
    try {
        return await fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

describe("cost and wall-time invariants", () => {
    it("names the function and its callers before a signature change", async () => {
        await withTempRepo(async (repo) => {
            mkdirSync(join(repo, "src", "callers"), { recursive: true });
            mkdirSync(join(repo, "test"), { recursive: true });
            writeFileSync(
                join(repo, "package.json"),
                JSON.stringify({ name: "demo", type: "module", scripts: { test: "node --test" } }),
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "rate.js"),
                "export function computeRate(a, b) {\n  return a + b;\n}\n",
                "utf8",
            );
            for (let i = 1; i <= 8; i++) {
                writeFileSync(
                    join(repo, "src", "callers", `c${i}.js`),
                    `import { computeRate } from '../rate.js';\nexport const run${i} = (x) => computeRate(x, ${i});\n`,
                    "utf8",
                );
            }
            writeFileSync(
                join(repo, "test", "rate.test.js"),
                'import { computeRate } from "../src/rate.js";\nconsole.log(computeRate(1, 2));\n',
                "utf8",
            );
            await buildGraph(repo);

            const store = new Map();
            const raw = await handleTurn0Hook(
                "codex",
                {
                    cwd: repo,
                    session_id: "v45-t0-1",
                    model: "gpt-6.3-codex-tier",
                    prompt: "Update `computeRate` signature to require a third context arg and migrate all callers.",
                },
                { captureStdout: true, sessionStore: store },
            );
            const parsed = JSON.parse(raw);
            const ctx = parsed?.hookSpecificOutput?.additionalContext || "";
            assert.match(ctx, /computeRate/);
            assert.match(ctx, /src\/callers\/c\d\.js/);
        });
    });

    it("suppresses false-positive post-edit blast on callers updated in the same atomic multi-file patch", async () => {
        await withTempRepo(async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(join(repo, "src", "calc.js"), "export function addTax(n) {\n  return n * 1.1;\n}\n", "utf8");
            writeFileSync(
                join(repo, "src", "a.js"),
                'import { addTax } from "./calc.js";\nexport const fa = () => addTax(10);\n',
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "b.js"),
                'import { addTax } from "./calc.js";\nexport const fb = () => addTax(20);\n',
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "c.js"),
                'import { addTax } from "./calc.js";\nexport const fc = () => addTax(30);\n',
                "utf8",
            );
            await buildGraph(repo);

            // Simulate atomic multi-file apply_patch updating calc.js AND all 3 callers
            writeFileSync(
                join(repo, "src", "calc.js"),
                "export function addTax(n, rate) {\n  return n * rate;\n}\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "a.js"),
                'import { addTax } from "./calc.js";\nexport const fa = () => addTax(10, 1.1);\n',
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "b.js"),
                'import { addTax } from "./calc.js";\nexport const fb = () => addTax(20, 1.1);\n',
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "c.js"),
                'import { addTax } from "./calc.js";\nexport const fc = () => addTax(30, 1.1);\n',
                "utf8",
            );
            const patchInput = [
                "*** Begin Patch",
                "*** Update File: src/calc.js",
                "-export function addTax(n) {",
                "+export function addTax(n, rate) {",
                "*** Update File: src/a.js",
                "-export const fa = () => addTax(10);",
                "+export const fa = () => addTax(10, 1.1);",
                "*** Update File: src/b.js",
                "-export const fb = () => addTax(20);",
                "+export const fb = () => addTax(20, 1.1);",
                "*** Update File: src/c.js",
                "-export const fc = () => addTax(30);",
                "+export const fc = () => addTax(30, 1.1);",
                "*** End Patch",
            ].join("\n");

            const store = new Map();
            const raw = await handleHostPostTool(
                "codex",
                {
                    cwd: repo,
                    session_id: "v45-patch-1",
                    tool_name: "apply_patch",
                    tool_input: { input: patchInput },
                },
                { captureStdout: true, sessionStore: store },
            );
            assert.ok(
                raw.trim() === "" || raw.trim() === "{}",
                `atomic patch covering callee + all callers should not emit false-positive caller blast, got: ${raw}`,
            );
        });
    });

    it("renders compact clean blast textReport when 0 dependents remain outside changed files", () => {
        const out = textReport({
            basis: "working tree diff",
            depth: 2,
            changed: ["src/a.js", "src/b.js", "src/c.js"],
            areas: [
                { label: "src/a", files: ["src/a.js"], tests: "covered", reached: 1, behavioural: 1 },
                { label: "src/b", files: ["src/b.js"], tests: "covered", reached: 1, behavioural: 1 },
            ],
            seeds: [{ id: "s1" }],
            modules: [],
            testModules: [{ files: ["test/a.test.js"] }],
            artifactLinks: [],
            coChanges: [],
            layerViolations: [],
            healthHotspots: [],
            reviewers: [],
            deleted: [],
            unindexed: [],
            unmapped: [],
            unknownFiles: [],
            brokenImports: [],
        });
        assert.match(out, /impacted: 0 outside changed files/);
        assert.match(out, /no indexed dependents outside the changed files themselves/);
        assert.ok(
            Buffer.byteLength(out, "utf8") < 300,
            `expected compact clean blast report, got ${Buffer.byteLength(out, "utf8")}B`,
        );
    });

    it("forwards --full in plexer batch to read ops", async () => {
        await withTempRepo(async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            const body = Array.from({ length: 60 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
            writeFileSync(join(repo, "src", "a.js"), body, "utf8");
            writeFileSync(join(repo, "src", "b.js"), body, "utf8");
            await buildGraph(repo);

            const sid = `v45-batch-${randomUUID()}`;
            let out1 = "",
                err1 = "";
            await runCli(
                ["node", "plexer", "batch", "--session", sid, "read src/a.js:L1-L20", "read src/b.js:L1-L20"],
                {
                    cwd: repo,
                    isCaptured: true,
                    writeOut: (s) => {
                        out1 += s;
                    },
                    writeErr: (s) => {
                        err1 += s;
                    },
                    exit: (c) => {
                        if (c) throw new Error(`exit ${c}: ${err1}`);
                    },
                },
            );
            assert.match(out1, /v0 = 0/);

            let out2 = "",
                err2 = "";
            await runCli(
                ["node", "plexer", "batch", "--full", "--session", sid, "read src/a.js:L1-L20", "read src/b.js:L1-L20"],
                {
                    cwd: repo,
                    isCaptured: true,
                    writeOut: (s) => {
                        out2 += s;
                    },
                    writeErr: (s) => {
                        err2 += s;
                    },
                    exit: (c) => {
                        if (c) throw new Error(`exit ${c}: ${err2}`);
                    },
                },
            );
            assert.match(
                out2,
                /v0 = 0/,
                "batch --full must forward --full to read ops instead of emitting [seen] stub",
            );
            assert.doesNotMatch(out2, /\[seen:/);
        });
    });
});
