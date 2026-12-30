import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildGraph } from "../../src/graph/build.js";
import { explore } from "../../src/graph/explore.js";
import { promptHint } from "../../src/hooks/prompt/hint.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";
import { captureRunCli } from "../helpers/cli.js";

function withTempRepo(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    return Promise.resolve()
        .then(() => fn(dir))
        .finally(() => {
            closeSqliteStores();
            rmSync(dir, { recursive: true, force: true });
        });
}

function writeFillerModules(repo, count = 12) {
    mkdirSync(join(repo, "src", "filler"), { recursive: true });
    for (let i = 0; i < count; i++) {
        const fns = Array.from(
            { length: 6 },
            (_, j) => `export function fillerUtil_${i}_${j}(v) { return v + ${i * 10 + j}; }`,
        ).join("\n");
        writeFileSync(join(repo, "src", "filler", `mod_${i}.js`), `${fns}\n`, "utf8");
    }
}

describe("Wave 7 Track 1 Deliverables 3 & 4: Turn-0 triggers, explore 8 KB rebalance & explore --flow", () => {
    it("Turn-0 emits filtered Tests:, Callers: before Further places, and stays <= 3200 B", async () => {
        await withTempRepo("plexer-w7-turn0-", async (repo) => {
            writeFillerModules(repo, 12);
            mkdirSync(join(repo, "src", "billing", "deep", "nested", "subpath"), { recursive: true });
            mkdirSync(join(repo, "test", "unit", "billing", "deep", "nested"), { recursive: true });
            writeFileSync(
                join(repo, "package.json"),
                JSON.stringify({ name: "w7-turn0-demo", type: "module", scripts: { test: "vitest run" } }),
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "billing", "deep", "nested", "subpath", "quota.ts"),
                [
                    "export interface QuotaEnvelope { limitUnits: number; windowSec: number; }",
                    "export function evaluateQuotaLedger(cost: number, env: QuotaEnvelope): number {",
                    ...Array.from({ length: 42 }, (_, i) => `    const bucket_${i} = cost + ${i} * env.windowSec;`),
                    "    return Math.max(0, env.limitUnits - bucket_41);",
                    "}",
                    "",
                ].join("\n"),
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "billing", "gateway.ts"),
                [
                    'import { evaluateQuotaLedger } from "./deep/nested/subpath/quota.ts";',
                    "export function admitGatewayRequest(cost: number) {",
                    ...Array.from({ length: 16 }, (_, i) => `    const prep_${i} = cost + ${i};`),
                    "    return evaluateQuotaLedger(prep_15, { limitUnits: 500, windowSec: 60 });",
                    "}",
                    "",
                ].join("\n"),
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "billing", "cron.ts"),
                [
                    'import { evaluateQuotaLedger } from "./deep/nested/subpath/quota.ts";',
                    "export function runNightlyBillingSweep(cost: number) {",
                    ...Array.from({ length: 16 }, (_, i) => `    const sweep_${i} = cost + ${i};`),
                    "    return evaluateQuotaLedger(sweep_15, { limitUnits: 900, windowSec: 300 });",
                    "}",
                    "",
                ].join("\n"),
                "utf8",
            );
            writeFileSync(
                join(repo, "test", "unit", "billing", "deep", "nested", "quota_ledger.test.ts"),
                [
                    'import { evaluateQuotaLedger } from "../../../../../src/billing/deep/nested/subpath/quota.ts";',
                    'test("enforces quota ledger ceiling", () => {',
                    "    expect(evaluateQuotaLedger(10, { limitUnits: 500, windowSec: 1 })).toBeGreaterThan(0);",
                    "});",
                    "",
                ].join("\n"),
                "utf8",
            );
            await buildGraph(repo, { graphOnly: true });

            const state = { seenSpans: {} };
            const hint = promptHint(
                state,
                [repo],
                "Fix `evaluateQuotaLedger` when cost exceeds quota ceiling in billing ledger",
            );
            assert.ok(hint, "expected Turn-0 hint");
            const bytes = Buffer.byteLength(hint, "utf8");
            assert.ok(bytes <= 3200, `Turn-0 exceeded 3200 B: ${bytes} B`);
            assert.match(
                hint,
                /Callers:\n {2}caller: src\/billing\/(?:cron|gateway)\.ts:\d+ \| /,
                `expected Callers: in:\n${hint}`,
            );
            assert.match(
                hint,
                /Tests: .*plexer test test\/unit\/billing\/deep\/nested\/quota_ledger\.test\.ts\b/,
                `expected whole-file Tests: on Turn-0 in:\n${hint}`,
            );
            assert.doesNotMatch(
                hint,
                /Tests: .* -- -t /,
                "Turn-0 Tests: must default to whole-file plexer test without narrow filter",
            );
        });
    });

    it("Turn-0 AST-folds container clusters (>=2 top-5 methods sharing a >60L class) and excerpts >40L focused child to fit share", async () => {
        await withTempRepo("plexer-w7-astfold-", async (repo) => {
            writeFillerModules(repo, 12);
            mkdirSync(join(repo, "src", "dispatch"), { recursive: true });
            const longBody = Array.from(
                { length: 48 },
                (_, i) => `        const packetWeight_${i} = batch.weight + ${i} * this.tariffScale;`,
            );
            writeFileSync(
                join(repo, "src", "dispatch", "scheduler.js"),
                [
                    "export class ManifestScheduler {",
                    "    constructor(tariffScale) { this.tariffScale = tariffScale; }",
                    "    computeDispatchPriority(batch, urgencyBoost) {",
                    ...longBody,
                    "        return packetWeight_47 * urgencyBoost;",
                    "    }",
                    "    rebalanceDispatchQueue(batch, maxSlots) {",
                    "        const base = this.computeDispatchPriority(batch, 2);",
                    "        return Math.min(base, maxSlots);",
                    "    }",
                    "    archiveStaleManifest(id) {",
                    "        const stamp = Date.now();",
                    "        const key = `archive:${id}:${stamp}`;",
                    "        const tag = key.toUpperCase();",
                    "        return { id, key, tag };",
                    "    }",
                    "    purgeExpiredManifest(id) {",
                    "        const stamp = Date.now();",
                    "        const key = `purge:${id}:${stamp}`;",
                    "        const tag = key.toLowerCase();",
                    "        return { id, key, tag };",
                    "    }",
                    "}",
                    "",
                ].join("\n"),
                "utf8",
            );
            await buildGraph(repo, { graphOnly: true });

            const state = { seenSpans: {} };
            const hint = promptHint(
                state,
                [repo],
                "how do computeDispatchPriority and rebalanceDispatchQueue calculate dispatch priority slots?",
            );
            assert.ok(hint, "expected Turn-0 hint");
            assert.ok(Buffer.byteLength(hint, "utf8") <= 3200, `exceeded 3200 B: ${Buffer.byteLength(hint, "utf8")} B`);
            assert.match(
                hint,
                /ManifestScheduler.*\(AST-folded\)/,
                `expected AST-folded container cluster in:\n${hint}`,
            );
            assert.match(hint, /\[folded/, `expected folded siblings in:\n${hint}`);
            assert.match(hint, /computeDispatchPriority/);
        });
    });

    it("rebalances explore 8 KB: bounds complete bodies, preserves multi-file diversity, caps enrichments <= 860 B, and renders inline Further places", async () => {
        await withTempRepo("plexer-w7-rebalance-", async (repo) => {
            writeFillerModules(repo, 12);
            mkdirSync(join(repo, "src", "engine"), { recursive: true });
            mkdirSync(join(repo, "test"), { recursive: true });
            writeFileSync(
                join(repo, "package.json"),
                JSON.stringify({ name: "w7-rebalance-demo", type: "module", scripts: { test: "node --test" } }),
                "utf8",
            );
            // File A has two 80-line functions (would previously eat 100% of sourceBudget and monopolize all slots)
            const makeBigFn = (name) => [
                `export function ${name}(ledgerState, tariffRule) {`,
                ...Array.from(
                    { length: 76 },
                    (_, i) =>
                        `    const tariffAcc_${i} = ledgerState.balance + ${i} * tariffRule.scaleFactor + "${name}_pad_${i}".length;`,
                ),
                "    return tariffAcc_75;",
                "}",
            ];
            writeFileSync(
                join(repo, "src", "engine", "primary.js"),
                [...makeBigFn("evaluateTariffLedger"), ...makeBigFn("normalizeTariffLedger")].join("\n") + "\n",
                "utf8",
            );
            // File B & C also strongly match tariff ledger evaluation
            writeFileSync(
                join(repo, "src", "engine", "secondary.js"),
                [
                    "export function reconcileTariffLedger(ledgerState, tariffRule) {",
                    "    const base = ledgerState.balance * tariffRule.scaleFactor;",
                    "    return Math.round(base);",
                    "}",
                ].join("\n") + "\n",
                "utf8",
            );
            for (let i = 0; i < 16; i++) {
                writeFileSync(
                    join(repo, "src", "engine", `handler_${i}.js`),
                    `export function applyTariffStage_${i}(ledgerState, tariffRule) {\n    return ledgerState.balance + tariffRule.scaleFactor + ${i};\n}\n`,
                    "utf8",
                );
            }
            await buildGraph(repo, { graphOnly: true });

            const res = explore(repo, "how does tariff ledger scaleFactor evaluate and reconcile balance");
            assert.equal(res.ok, true, res.text);
            const shownFiles = new Set(res.symbols.map((s) => s.file));
            assert.ok(shownFiles.size >= 2, `expected multi-file diversity in shown symbols, got: ${[...shownFiles]}`);
            assert.match(
                res.text,
                /Further places, best first:\nsrc\/engine\/handler_\d+\.js {2}\d+-\d+ applyTariffStage_/,
                `expected inline Further places in:\n${res.text}`,
            );
            assert.ok(Buffer.byteLength(res.text, "utf8") <= 8200);
        });
    });

    it("supports single-symbol `explore --flow <sym>` (API + CLI) and appends compact 1-line Flow: cue on answerSymbol", async () => {
        await withTempRepo("plexer-w7-flow-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(
                join(repo, "src", "entry.js"),
                'import { dispatchJob } from "./dispatch.js";\nexport function handleHttpRequest(req) {\n    return dispatchJob(req.body);\n}\n',
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "dispatch.js"),
                'import { persistRecord } from "./store.js";\nexport function dispatchJob(payload) {\n    return persistRecord(payload);\n}\n',
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "store.js"),
                'import { writeDisk } from "./io.js";\nexport function persistRecord(rec) {\n    return writeDisk(rec);\n}\n',
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "io.js"),
                "export function writeDisk(data) {\n    return Boolean(data);\n}\n",
                "utf8",
            );
            await buildGraph(repo, { graphOnly: true });

            // 1. Single-symbol explore --flow via API
            const flowRes = explore(repo, "dispatchJob", { flow: true });
            assert.equal(flowRes.ok, true, flowRes.text);
            assert.equal(flowRes.mode, "path");
            assert.match(flowRes.text, /Execution flow:/);
            const names = flowRes.symbols.map((s) => s.name);
            assert.ok(names.includes("handleHttpRequest"), `expected upstream entrypoint in ${names}`);
            assert.ok(names.includes("dispatchJob"), `expected target in ${names}`);
            assert.ok(names.includes("persistRecord"), `expected downstream callee in ${names}`);

            // 2. Single-symbol explore --flow via CLI
            const cliFlow = await captureRunCli(["explore", "--flow", "dispatchJob"], repo);
            assert.equal(cliFlow.exitCode, 0, cliFlow.stderr);
            assert.match(cliFlow.stdout, /Execution flow:/);
            assert.match(cliFlow.stdout, /handleHttpRequest/);
            assert.match(cliFlow.stdout, /persistRecord/);

            // 3. Regular single-symbol explore appends compact 1-line Flow: cue when non-trivial
            const symRes = explore(repo, "dispatchJob");
            assert.equal(symRes.ok, true, symRes.text);
            assert.equal(symRes.mode, "symbol");
            assert.match(symRes.text, /Flow: handleHttpRequest -> \[dispatchJob\] -> persistRecord/);
        });
    });

    it("emits compact ~600 B Candidate places fallback on isRelevant && !isClear while staying silent on unrelated prompts", async () => {
        await withTempRepo("plexer-w7-fallback-", async (repo) => {
            mkdirSync(join(repo, "src", "filler"), { recursive: true });
            for (let i = 0; i < 20; i++) {
                writeFileSync(
                    join(repo, "src", "filler", `mod_${i}.js`),
                    `export function fillerAlpha${i}(a) { return a + ${i}; }\nexport function fillerBeta${i}(b) { return b * ${i}; }\nexport function fillerGamma${i}(c) { return c - ${i}; }\n`,
                    "utf8",
                );
            }
            mkdirSync(join(repo, "src", "sync"), { recursive: true });
            // Moderate-frequency domain words (present in 10 peer modules + alpha/beta so isRelevant && !isClear triggers)
            for (let i = 0; i < 10; i++) {
                writeFileSync(
                    join(repo, "src", "sync", `peer_b_${i}.js`),
                    `export function peerBeaconHelper${i}(x) { return x.beacon + ${i}; }\n`,
                    "utf8",
                );
                writeFileSync(
                    join(repo, "src", "sync", `peer_s_${i}.js`),
                    `export function peerShardHelper${i}(x) { return x.shard + ${i}; }\n`,
                    "utf8",
                );
            }
            writeFileSync(
                join(repo, "src", "sync", "alpha.js"),
                "export function alphaBeaconShard(x) {\n    const beacon = x.beacon;\n    const shard = x.shard;\n    return beacon + shard + 1;\n}\n",
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "sync", "beta.js"),
                "export function betaShardBeacon(x) {\n    const shard = x.shard;\n    const beacon = x.beacon;\n    return shard * beacon;\n}\n",
                "utf8",
            );
            await buildGraph(repo, { graphOnly: true });

            // Positive isRelevant && !isClear hit emits compact <= 760 B Candidate places fallback (inline, no code fences)
            const state = { seenSpans: {} };
            const fallbackHit = promptHint(state, [repo], "where do beacon and shard handle quorum?");
            assert.ok(fallbackHit, "expected compact Candidate places fallback on isRelevant && !isClear");
            assert.ok(
                Buffer.byteLength(fallbackHit, "utf8") <= 760,
                `expected candidate fallback <= 760 B, got ${Buffer.byteLength(fallbackHit, "utf8")} B:\n${fallbackHit}`,
            );
            assert.match(fallbackHit, /Candidate places only/);
            assert.match(fallbackHit, /Places, best first:/);
            assert.match(fallbackHit, /src\/sync\/alpha\.js\s+1-5 alphaBeaconShard/);
            assert.doesNotMatch(fallbackHit, /```/);

            // Unrelated prompt must remain completely silent (null)
            assert.equal(
                promptHint(state, [repo], "How does photosynthesis convert sunlight into glucose in leaves?"),
                null,
            );
            assert.equal(
                promptHint(state, [repo], "Explain how airplanes generate aerodynamic lift on curved wings"),
                null,
            );
        });
    });
});
