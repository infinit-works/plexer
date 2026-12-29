import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { extractTopTestContracts, formatSingleTestFilterCommand } from "../../src/context/test-links.js";
import { buildGraph } from "../../src/graph/build.js";
import { explore } from "../../src/graph/explore.js";
import { buildPlanExecutionHandoff } from "../../src/hooks/agy/plan-handoff.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";

function withTempRepo(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    return Promise.resolve()
        .then(() => fn(dir))
        .finally(() => {
            closeSqliteStores();
            rmSync(dir, { recursive: true, force: true });
        });
}

describe("Wave 6A diagnostic slices: complete bodies, imported types, caller contracts, and test filters", () => {
    it("prefers complete bodies for top ranked symbols <=90 lines and expands Types up to 600B with 1-hop barrel imports", async () => {
        await withTempRepo("plexer-w6a-complete-", async (repo) => {
            mkdirSync(join(repo, "src", "models"), { recursive: true });
            mkdirSync(join(repo, "src", "billing"), { recursive: true });
            mkdirSync(join(repo, "test"), { recursive: true });
            writeFileSync(
                join(repo, "package.json"),
                JSON.stringify({ name: "ledger-demo", type: "module", scripts: { test: "vitest run" } }),
            );
            writeFileSync(
                join(repo, "src", "models", "ledger-types.ts"),
                [
                    "export interface SettlementWindow {",
                    "    zoneCode: string;",
                    "    maxBatchCents: number;",
                    "}",
                    "export interface RoundingPolicy {",
                    "    strategy: 'floor' | 'ceil' | 'nearest';",
                    "    minorUnitScale: number;",
                    "}",
                    "export class AuditReceipt {",
                    "    referenceId: string = '';",
                    "    totalCents: number = 0;",
                    "}",
                    "export interface TariffOverride {",
                    "    countryIso: string;",
                    "    exemptThreshold: number;",
                    "}",
                    "export type CurrencyTag = 'USD' | 'EUR' | 'GBP' | 'JPY';",
                    "",
                ].join("\n"),
            );
            writeFileSync(
                join(repo, "src", "models", "index.ts"),
                'export { SettlementWindow, RoundingPolicy, AuditReceipt, TariffOverride, CurrencyTag } from "./ledger-types.ts";\n',
            );
            const bodyLines = Array.from(
                { length: 68 },
                (_, i) => `    const sum_${i} = baseAmount + ${i} * policy.minorUnitScale;`,
            );
            writeFileSync(
                join(repo, "src", "billing", "settle.ts"),
                [
                    'import { SettlementWindow, RoundingPolicy, AuditReceipt, TariffOverride, CurrencyTag } from "../models/index.ts";',
                    "export function computeBatchSettlement(",
                    "    baseAmount: number,",
                    "    win: SettlementWindow,",
                    "    policy: RoundingPolicy,",
                    "    override: TariffOverride,",
                    "    currency: CurrencyTag,",
                    "): AuditReceipt {",
                    ...bodyLines,
                    "    const capped = Math.min(sum_67, win.maxBatchCents);",
                    "    const adjusted = capped > override.exemptThreshold ? capped - 10 : capped;",
                    "    return { referenceId: `${currency}-${win.zoneCode}`, totalCents: adjusted };",
                    "}",
                    "",
                ].join("\n"),
            );
            const callerPad = Array.from({ length: 18 }, (_, i) => `    const pad_${i} = amount + ${i};`);
            writeFileSync(
                join(repo, "src", "billing", "dispatcher.ts"),
                [
                    'import { computeBatchSettlement } from "./settle.ts";',
                    "export function runNightlyDispatch(amount: number) {",
                    ...callerPad,
                    "    const receipt = computeBatchSettlement(pad_0, { zoneCode: 'NA', maxBatchCents: 9000 }, { strategy: 'floor', minorUnitScale: 10 }, { countryIso: 'US', exemptThreshold: 500 }, 'USD');",
                    "    return receipt.totalCents;",
                    "}",
                    "",
                ].join("\n"),
            );
            writeFileSync(
                join(repo, "src", "billing", "exporter.ts"),
                [
                    'import { computeBatchSettlement } from "./settle.ts";',
                    "export function exportSettlementCsv(amount: number) {",
                    ...callerPad,
                    "    return computeBatchSettlement(pad_0, { zoneCode: 'EU', maxBatchCents: 5000 }, { strategy: 'ceil', minorUnitScale: 1 }, { countryIso: 'DE', exemptThreshold: 200 }, 'EUR');",
                    "}",
                    "",
                ].join("\n"),
            );
            writeFileSync(
                join(repo, "src", "billing", "auditor.ts"),
                [
                    'import { computeBatchSettlement } from "./settle.ts";',
                    "export function auditLedgerBatch(amount: number) {",
                    ...callerPad,
                    "    return computeBatchSettlement(pad_0, { zoneCode: 'AP', maxBatchCents: 7000 }, { strategy: 'nearest', minorUnitScale: 2 }, { countryIso: 'JP', exemptThreshold: 100 }, 'JPY');",
                    "}",
                    "",
                ].join("\n"),
            );
            writeFileSync(
                join(repo, "test", "settle.test.ts"),
                [
                    'import { computeBatchSettlement } from "../src/billing/settle.ts";',
                    'test("unrelated smoke check", () => {',
                    "    expect(1 + 1).toBe(2);",
                    "});",
                    'test("caps batch settlement at maxBatchCents threshold", () => {',
                    "    const out = computeBatchSettlement(100, { zoneCode: 'NA', maxBatchCents: 400 }, { strategy: 'floor', minorUnitScale: 5 }, { countryIso: 'US', exemptThreshold: 300 }, 'USD');",
                    "    expect(out.totalCents).toBe(390);",
                    "    expect(out.referenceId).toBe('USD-NA');",
                    "});",
                    "",
                ].join("\n"),
            );
            await buildGraph(repo, { graphOnly: true });

            const res = explore(repo, "how does computeBatchSettlement cap maxBatchCents and exemptThreshold");
            assert.equal(res.ok, true, res.text);
            // Complete body (79 lines <= 90, ~4.7KB > old 2.7KB share) shown without mid-function `…` or `(excerpt)`
            assert.match(res.text, /src\/billing\/settle\.ts:L2-L80 {2}computeBatchSettlement(?: {2}←[^\n]+)?\n```/);
            assert.doesNotMatch(res.text, /computeBatchSettlement.*\(excerpt\)/);
            assert.match(res.text, /const sum_0 =/);
            assert.match(res.text, /const sum_34 =/);
            assert.match(res.text, /const sum_67 =/);

            // 1-hop barrel-imported types including class return type AuditReceipt, cap raised to 600B
            assert.match(res.text, /Types:\nsrc\/models\/ledger-types\.ts/);
            assert.match(res.text, /SettlementWindow/);
            assert.match(res.text, /RoundingPolicy/);
            assert.match(res.text, /AuditReceipt/);
            const typesStart = res.text.indexOf("Types:\n");
            const typesEnd = res.text.indexOf("\n\n", typesStart);
            const typesBlock = res.text.slice(typesStart, typesEnd > typesStart ? typesEnd : undefined);
            assert.ok(
                Buffer.byteLength(typesBlock, "utf8") <= 600,
                `Types exceeded 600B: ${Buffer.byteLength(typesBlock)}B`,
            );

            // External caller call-site contract strip
            assert.match(res.text, /Callers:\n {2}caller: src\/billing\/(?:auditor|dispatcher|exporter)\.ts:\d+ \| /);

            // Highest-BM25 test assertions + runnable single-test filter via plexer test (never `(or: ...)`)
            assert.match(res.text, /Test contracts \(test\/settle\.test\.ts\):/);
            assert.match(
                res.text,
                /caps batch settlement at maxBatchCents threshold: expect\(out\.totalCents\)\.toBe\(390\)/,
            );
            assert.doesNotMatch(res.text, /unrelated smoke check/);
            assert.match(
                res.text,
                /Run: plexer test test\/settle\.test\.ts -- -t "caps batch settlement at maxBatchCents threshold"/,
            );
            assert.doesNotMatch(res.text, /\(or:/);
        });
    });

    it("emits compact external caller call-site lines in buildPlanExecutionHandoff", async () => {
        await withTempRepo("plexer-w6a-handoff-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(
                join(repo, "src", "parser.ts"),
                "export function parseManifest(raw: string, opts: { strict: boolean }) {\n    return opts.strict ? raw.trim() : raw;\n}\n",
            );
            writeFileSync(
                join(repo, "src", "loader.ts"),
                [
                    'import { parseManifest } from "./parser.ts";',
                    "export function loadConfigFile(body: string) {",
                    "    const parsed = parseManifest(body, { strict: true });",
                    "    return parsed;",
                    "}",
                    "",
                ].join("\n"),
            );
            await buildGraph(repo, { graphOnly: true });
            const handoff = buildPlanExecutionHandoff(
                [repo],
                "Update `parseManifest` in `src/parser.ts` to validate trailing whitespace.",
                { seenSpans: {} },
                { maxBytes: 2400 },
            );
            assert.ok(handoff?.text, "expected plan handoff");
            assert.match(
                handoff.text,
                /unseen callers:\n {2}caller: src\/loader\.ts:3 \| const parsed = parseManifest\(body, \{ strict: true \}\);/,
            );
        });
    });

    it("extracts BM25-ranked test assertions and formats runnable plexer test filters across Python, Go, Rust, JS", () => {
        const pyLines = [
            "def test_other():",
            "    assert 1 == 1",
            "",
            "def test_tariff_rounding_floor():",
            "    res = compute_tariff(105, mode='floor')",
            "    assert res == 100",
            "    assert isinstance(res, int)",
        ];
        const pyContracts = extractTopTestContracts(pyLines, {
            queryTerms: ["tariff", "rounding", "floor"],
            symbolNames: ["compute_tariff"],
        });
        assert.equal(pyContracts[0].name, "test_tariff_rounding_floor");
        assert.deepEqual(pyContracts[0].assertions, ["assert res == 100", "assert isinstance(res, int)"]);
        assert.equal(
            formatSingleTestFilterCommand("pytest", "tests/test_tariff.py", pyContracts[0].name),
            "plexer test tests/test_tariff.py -- -k test_tariff_rounding_floor",
        );

        const goLines = [
            "func TestHealthPing(t *testing.T) {",
            '    t.Fatal("ping failed")',
            "}",
            "func TestQuotaBurstLimit(t *testing.T) {",
            "    if !allowBurst(10, 10) {",
            '        t.Fatalf("want exact burst allowed, got rejected")',
            "    }",
            "}",
        ];
        const goContracts = extractTopTestContracts(goLines, {
            queryTerms: ["quota", "burst", "limit"],
            symbolNames: ["allowBurst"],
        });
        assert.equal(goContracts[0].name, "TestQuotaBurstLimit");
        assert.match(goContracts[0].assertions[0], /t\.Fatalf/);
        assert.equal(
            formatSingleTestFilterCommand("go-test", "pkg/quota_test.go", goContracts[0].name),
            "plexer test pkg/quota_test.go -- -run TestQuotaBurstLimit",
        );

        const rustLines = [
            "#[test]",
            "fn parses_empty_frame() {",
            '    assert_eq!(decode_frame(b""), Ok(0));',
            "}",
            "#[tokio::test]",
            "async fn rejects_corrupt_checksum() {",
            '    let res = verify_checksum(b"bad").await;',
            "    assert!(res.is_err());",
            "}",
        ];
        const rsContracts = extractTopTestContracts(rustLines, {
            queryTerms: ["corrupt", "checksum"],
            symbolNames: ["verify_checksum"],
        });
        assert.equal(rsContracts[0].name, "rejects_corrupt_checksum");
        assert.equal(rsContracts[0].assertions[0], "assert!(res.is_err());");
        assert.equal(
            formatSingleTestFilterCommand("cargo-test", "crates/net/tests/checksum.rs", rsContracts[0].name),
            "plexer test crates/net/tests/checksum.rs -- rejects_corrupt_checksum",
        );

        assert.equal(
            formatSingleTestFilterCommand("vitest", "test/a.test.ts", "handles empty input"),
            'plexer test test/a.test.ts -- -t "handles empty input"',
        );
        assert.equal(
            formatSingleTestFilterCommand("node-test", "test/a.test.js", "handles empty input"),
            'plexer test test/a.test.js -- --test-name-pattern "handles empty input"',
        );
    });

    it("emits regex-valid matching literal filters (or safe unfiltered fallback) for metacharacters and >48-char test names", () => {
        const regexRunners = [
            { kind: "vitest", flagRe: /-- -t (?:"([^"]+)"|(\S+))$/ },
            { kind: "jest", flagRe: /-- -t (?:"([^"]+)"|(\S+))$/ },
            { kind: "bun", flagRe: /-- -t (?:"([^"]+)"|(\S+))$/ },
            { kind: "node-test", flagRe: /-- --test-name-pattern (?:"([^"]+)"|(\S+))$/ },
            { kind: "go-test", flagRe: /-- -run (?:"([^"]+)"|(\S+))$/ },
        ];
        const trickyNames = [
            "handles (foo) + bar",
            "handles array [a, b, c, d, e, f, g, h, i, j, k, l, m, n, o] without overflow",
            "parses long prefix before [unclosed bracket and many extra words past forty eight chars",
            "rejects a+b*c? (v1) when strict",
        ];

        for (const { kind, flagRe } of regexRunners) {
            for (const name of trickyNames) {
                const cmd = formatSingleTestFilterCommand(kind, "test/spec.test.js", name);
                assert.ok(cmd.startsWith("plexer test test/spec.test.js"), `${kind}: unexpected cmd ${cmd}`);
                const match = cmd.match(flagRe);
                assert.ok(match, `${kind}: expected filter pattern for "${name}", got "${cmd}"`);
                const pat = match[1] ?? match[2];
                assert.ok(pat.length >= 3 && pat.length <= 48, `${kind}: bad length ${pat.length} for "${pat}"`);
                let re;
                assert.doesNotThrow(() => {
                    re = new RegExp(pat);
                }, `${kind}: invalid regex "${pat}" from "${name}"`);
                assert.equal(re.test(name), true, `${kind}: regex /${pat}/ did not match "${name}"`);
            }
        }

        // Pure metacharacter / too-short test names fall back cleanly to unfiltered `plexer test <target>`
        assert.equal(
            formatSingleTestFilterCommand("vitest", "test/spec.test.ts", "()[]+*?"),
            "plexer test test/spec.test.ts",
        );
        assert.equal(
            formatSingleTestFilterCommand("node-test", "test/spec.test.js", "a[b]"),
            "plexer test test/spec.test.js",
        );
        assert.equal(formatSingleTestFilterCommand("pytest", "tests/test_x.py", "()[]"), "plexer test tests/test_x.py");
    });
});
