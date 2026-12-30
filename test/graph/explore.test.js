import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { explore } from "../../src/graph/explore.js";
import { buildGraph } from "../../src/graph/build.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";

const CLI = resolve(import.meta.dirname, "..", "..", "bin", "plexer.js");

const FILES = {
    "src/upload/controller.js": `import { validateUpload } from './validate.js';
import { storeWithRetry } from './store.js';
export function handleUpload(request) {
    const file = validateUpload(request.file);
    return storeWithRetry(file, 3);
}
`,
    "src/upload/validate.js": `export function validateUpload(file) {
    if (!file) throw new Error('missing file');
    return file;
}
`,
    "src/upload/store.js": `import { writeBlob } from '../storage/blob.js';
import { backoffDelay } from '../util/backoff.js';
export function storeWithRetry(file, attempts) {
    for (let i = 0; i < attempts; i++) {
        try { return writeBlob(file); } catch { backoffDelay(i); }
    }
    return null;
}
`,
    "src/storage/blob.js": "export function writeBlob(file) {\n    return file.id;\n}\n",
    "src/util/backoff.js": "export function backoffDelay(attempt) {\n    return 100 * 2 ** attempt;\n}\n",
    "src/banner.js": `export function drawBanner() {\n    return "${"#".repeat(60_000)}";\n}\n`,
    "src/routes.js":
        "const unrelatedLine = 1;\n\n\n\n\n// list the warehouse pallets\napp.get('/warehouse/pallets', (req, res) => res.send([]));\n",
    "docs/operations.md":
        "# Operations\n\n## Quarantine\nOperators follow the quarantine policy for broken shipments.\n",
    "src/turbine.js": "import { drawBanner } from './banner.js';\ndrawBanner();\n",
    "src/settings.js": `export default { ${Array.from({ length: 60 }, (_, i) => `setting${i}: ${i}`).join(", ")}, harbourCranes: 4 };\n`,
    "src/billing/tax.js": "export function computeTax(amount) {\n    return amount * 0.2;\n}\n",
    "src/shapes.js": `${["Circle", "Square", "Oval", "Line", "Star"].map((name) => `export class ${name}Upload {\n    render(ctx) {\n        return ctx.upload('${name}');\n    }\n}`).join("\n")}\n`,
    "src/signal.js": `export function createCounter() {
    let count = 0;
    function bumpCounter() {
        count += 1;
        return count;
    }
    return { bumpCounter };
}
`,
    "test/upload.test.js":
        "import { handleUpload } from '../src/upload/controller.js';\ntest('handleUpload stores', () => handleUpload({ file: { id: 1 } }));\n",
    "package.json": '{ "name": "fixture", "main": "src/upload/controller.js" }\n',
};

describe("plexer explore", () => {
    let repo;
    before(async () => {
        repo = mkdtempSync(join(tmpdir(), "plexer-explore-"));
        for (const [path, text] of Object.entries(FILES)) {
            mkdirSync(join(repo, path, ".."), { recursive: true });
            writeFileSync(join(repo, path), text);
        }
        await buildGraph(repo, { graphOnly: true });
    });
    after(() => {
        closeSqliteStores();
        rmSync(repo, { recursive: true, force: true });
    });
    const namesIn = (result) => result.symbols.map((s) => s.name);

    it("answers a question with the connected flow, callers first, and its source", () => {
        const result = explore(repo, "how does an upload get stored and retried when it fails");
        assert.equal(result.mode, "flow");
        assert.equal(result.confident, true);
        const names = namesIn(result);
        for (const name of ["handleUpload", "storeWithRetry", "writeBlob"])
            assert.ok(names.includes(name), `${name} missing from ${names}`);
        assert.ok(names.indexOf("handleUpload") < names.indexOf("storeWithRetry"));
        assert.match(result.text, /src\/upload\/store\.js:L3-L8 {2}storeWithRetry {2}← handleUpload, line 5/);
        assert.match(result.text, /5: {5}return storeWithRetry\(file, 3\);/);
    });

    it("finds a function by a word that only its body has", () => {
        assert.ok(namesIn(explore(repo, "where is the missing file error thrown")).includes("validateUpload"));
    });

    it("answers an unrelated question cleanly with no code file paths", () => {
        const result = explore(repo, "how does photosynthesis work in plants");
        assert.equal(result.confident, false);
        assert.ok(Buffer.byteLength(result.text) < 1000 && !result.text.includes("```"), result.text);
        assert.doesNotMatch(result.text, /Closest:/);
        assert.doesNotMatch(result.text, /src\/[\w./-]+\.js/);
    });

    it("prepends a compact Top places map before source blocks without duplicating immediately visible source", () => {
        const result = explore(repo, "how does an upload get stored and retried when it fails", { budgetBytes: 1500 });
        const topAt = result.text.indexOf("Top places:\n");
        const fenceAt = result.text.indexOf("```");
        assert.ok(topAt > 0 && topAt < fenceAt && topAt < 500, result.text);
        const topEnd = result.text.indexOf("\n\n", topAt);
        const topMap = result.text.slice(topAt, topEnd > topAt ? topEnd : fenceAt);
        assert.doesNotMatch(
            topMap,
            new RegExp(`\\b${result.symbols[0].name}\\b`),
            "first shown block must not repeat in Top places",
        );
    });

    it("deprioritizes thin pass-through wrappers in favor of substantive implementations", async () => {
        const root = mkdtempSync(join(tmpdir(), "plexer-explore-wrapper-")),
            file = (name) => join(root, name);
        writeFileSync(
            file("impl.js"),
            [
                "export function reconcileShipment(shipment, rules) {",
                "    const checked = [];",
                "    for (const item of shipment.items) {",
                "        if (!item.sku) continue;",
                "        const rate = rules[item.zone] ?? 1;",
                "        checked.push({ sku: item.sku, fee: item.weight * rate });",
                "    }",
                "    return { id: shipment.id, total: checked.reduce((a, b) => a + b.fee, 0), checked };",
                "}",
            ].join("\n"),
        );
        writeFileSync(
            file("wrap.js"),
            [
                'import { reconcileShipment } from "./impl.js";',
                "export function dispatchShipment(shipment, rules) {",
                "    return reconcileShipment(shipment, rules);",
                "}",
            ].join("\n"),
        );
        await buildGraph(root, { graphOnly: true });
        try {
            const result = explore(root, "how does dispatchShipment reconcile shipment weight and fee", {
                budgetBytes: 1200,
            });
            const implIdx = result.symbols.findIndex((s) => s.name === "reconcileShipment");
            assert.ok(implIdx >= 0, `expected reconcileShipment in ${JSON.stringify(result.symbols)}`);
            // When query does not name the wrapper, substantive implementation prints first.
            const unnamed = explore(root, "reconcile shipment weight rules fee", { budgetBytes: 950 });
            assert.equal(unnamed.symbols[0]?.name, "reconcileShipment");
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("packs contiguous executable lines in excerpts for medium-large functions", async () => {
        const root = mkdtempSync(join(tmpdir(), "plexer-explore-excerpt-")),
            file = (name) => join(root, name);
        const body = [
            "export function computeSettlement(",
            "    ledger,",
            "    currency,",
            "    roundingMode,",
            ") {",
            "    /*",
            ...Array.from({ length: 24 }, (_, i) => `     * Detailed accounting note paragraph ${i}.`),
            "     */",
            "    let subtotal = 0;",
            "    const adjustments = [];",
            ...Array.from(
                { length: 28 },
                (_, i) => `    const entry${i} = ledger.entries[${i}]?.amount ?? 0; subtotal += entry${i};`,
            ),
            "    if (roundingMode === 'floor') subtotal = Math.floor(subtotal);",
            "    return { currency, subtotal, adjustments };",
            "}",
        ].join("\n");
        writeFileSync(file("settlement.js"), body);
        await buildGraph(root, { graphOnly: true });
        try {
            const result = explore(root, "how does settlement rounding compute subtotal");
            const printedLines = result.text.split("\n").filter((l) => /^\d+: /.test(l));
            const execLines = printedLines.filter((l) => /entry\d+/.test(l));
            assert.ok(printedLines.length >= 28, `expected >= 28 printed lines, got ${printedLines.length}`);
            assert.ok(execLines.length >= 22, `expected >= 22 executable body lines, got ${execLines.length}`);
            assert.match(result.text, /roundingMode,/);
            assert.match(result.text, /Math\.floor\(subtotal\)/);
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("discounts comment-heavy prose so tight excerpts still show executable code and body-referenced types", async () => {
        const root = mkdtempSync(join(tmpdir(), "plexer-explore-comment-body-"));
        try {
            mkdirSync(join(root, "src"), { recursive: true });
            writeFileSync(join(root, "src/state.ts"), "export enum WalkOutcome { Continue, Skip, Quit }\n");
            const lines = [
                'import type { WalkOutcome } from "./state.ts";',
                "export function evaluateTokenMatch(input: string, pattern: string) {",
                ...Array.from(
                    { length: 24 },
                    (_, i) => `    // Note ${i}: regex token match optimization for empty string pattern`,
                ),
                "    let outcome: WalkOutcome | null = null;",
                "    if (!pattern) return outcome;",
                "    const trimmed = input.trim();",
                "    if (trimmed.startsWith(pattern)) return trimmed;",
                "    return null;",
                "}",
            ];
            writeFileSync(join(root, "src/matcher.ts"), `${lines.join("\n")}\n`);
            await buildGraph(root, { graphOnly: true });
            const res = explore(root, "fix regex token match optimization when pattern is empty string", {
                budgetBytes: 1800,
            });
            assert.match(res.text, /if \(!pattern\) return outcome;/);
            assert.match(res.text, /trimmed\.startsWith\(pattern\)/);

            const full = explore(root, "fix regex token match optimization when pattern is empty string");
            assert.match(full.text, /Types:\nsrc\/state\.ts\n {2}1: export enum WalkOutcome/);
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("does not let a test caller hoist ahead of the top-ranked production symbol", async () => {
        const root = mkdtempSync(join(tmpdir(), "plexer-explore-test-order-")),
            file = (name) => join(root, name);
        mkdirSync(join(root, "src"), { recursive: true });
        mkdirSync(join(root, "test"), { recursive: true });
        writeFileSync(
            file("src/sunset.js"),
            [
                "export function applySunsetHeader(headers, date) {",
                "    headers.set('Sunset', date.toUTCString());",
                "    return headers;",
                "}",
            ].join("\n"),
        );
        writeFileSync(
            file("test/sunset.test.js"),
            [
                'import { applySunsetHeader } from "../src/sunset.js";',
                "export function testSunsetHeader() {",
                "    const headers = new Map();",
                ...Array.from({ length: 20 }, (_, i) => `    applySunsetHeader(headers, new Date(${i}));`),
                "    return headers;",
                "}",
            ].join("\n"),
        );
        await buildGraph(root, { graphOnly: true });
        try {
            const result = explore(root, "how does sunset header get applied");
            assert.equal(result.symbols[0]?.name, "applySunsetHeader");
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    for (const question of [
        "how does photosynthesis work in plants",
        "how does kubernetes schedule pods onto nodes",
        "what happens when a pull request targets a protected branch",
        "how is the weather in Paris changing this week",
        "how does a mortgage work? Explain what happens when interest rates go up, and trace the effect on monthly payments.",
        "how do airplanes stay in the air? Follow the flow of air from the front of the wing to the back, and explain what happens when the angle is too steep.",
        "how does the immune system respond to a virus? Trace it from first contact to recovery, including how memory cells are made.",
    ]) {
        it(`is not confident about another subject: ${question}`, () => assert.ok(!explore(repo, question).confident));
    }

    it("does not let look-alike methods crowd out the flow", () => {
        const names = namesIn(explore(repo, "how does an upload render"));
        assert.ok(names.filter((name) => name.endsWith(".render")).length <= 2, String(names));
    });

    it("prints a closure once, inside the function that creates it", () => {
        const { text } = explore(repo, "how does the counter get created and bumped");
        assert.match(text, /3: {5}function bumpCounter/);
        assert.equal(text.split("function bumpCounter").length, 2, "printed once");
    });

    it("connects two named symbols through every hop, in either order", () => {
        const forward = explore(repo, "handleUpload writeBlob");
        assert.equal(forward.mode, "path");
        assert.deepEqual(namesIn(forward), ["handleUpload", "storeWithRetry", "writeBlob"]);
        const backward = explore(repo, "how does writeBlob reach handleUpload");
        assert.deepEqual(namesIn(backward), ["handleUpload", "storeWithRetry", "writeBlob"]);
        assert.match(backward.text, /opposite to the order asked/);
    });

    it("names the shared caller when two symbols never call each other, and says so when nothing joins them", () => {
        const shared = explore(repo, "writeBlob backoffDelay");
        assert.match(shared.text, /do not call each other\. Both run under storeWithRetry/);
        const apart = explore(repo, "writeBlob computeTax");
        assert.match(apart.text, /No static call path joins writeBlob and computeTax/);
        assert.deepEqual(namesIn(apart), ["writeBlob", "computeTax"]);
    });

    it("shows one symbol with the text of each call", () => {
        const result = explore(repo, "who calls storeWithRetry");
        assert.equal(result.mode, "symbol");
        assert.match(
            result.text,
            /← src\/upload\/controller\.js:5 · handleUpload \(calls\): return storeWithRetry\(file, 3\);/,
        );
        assert.match(explore(repo, "src/upload/store.js:storeWithRetry").text, /## Target\nstoreWithRetry/);
        assert.match(explore(repo, "src/upload/store.js").text, /storeWithRetry[\s\S]*handleUpload/);
    });

    it("keeps the byte budget and lists what it did not print", () => {
        const small = explore(repo, "how does an upload get stored and retried", { budgetBytes: 1400 });
        assert.ok(Buffer.byteLength(small.text) <= 1400);
        assert.match(small.text, /Further places, best first:\nsrc\//);
    });

    it("keeps the budget when a line or the question is very long", () => {
        const long = explore(repo, "how is the banner drawn", { budgetBytes: 2000 });
        assert.match(long.text, /drawBanner/);
        assert.ok(Buffer.byteLength(long.text) <= 2000, `${Buffer.byteLength(long.text)} bytes`);
        const log = `computeTax fails with this log: ${"worker 17 finished step 4 at 12:01 ".repeat(500)}`;
        assert.ok(explore(repo, log).text.length < 8000);
        assert.ok(explore(repo, "zzqx ".repeat(4000)).text.length < 400);
    });

    it("shows code outside functions", () => {
        const { ok, text } = explore(repo, "where are the warehouse pallets listed");
        assert.ok(ok, text);
        assert.match(text, /src\/routes\.js[\s\S]*app\.get\('\/warehouse\/pallets'/);
        assert.doesNotMatch(text, /unrelatedLine/);
    });

    it("lists a file that only its path or a long line describes", () => {
        for (const [question, file] of [
            ["how does the turbine work", "src/turbine.js"],
            ["where are the harbour cranes configured", "src/settings.js"],
        ]) {
            const { text } = explore(repo, question);
            assert.ok(text.includes(file), text);
        }
    });

    it("finds a symbol named twice without a path to itself", () => {
        assert.doesNotMatch(
            explore(repo, "who calls computeTax and what does computeTax return").text,
            /do not call each other/,
        );
    });

    it("prints the next match when the best one is gone, shorter than indexed or too long", async () => {
        const root = mkdtempSync(join(tmpdir(), "plexer-explore-stale-")),
            file = (name) => join(root, name);
        writeFileSync(
            file("best.js"),
            `${"\n".repeat(30)}export function palletWarehouse(pallet) {\n    return pallet.warehouse;\n}\n`,
        );
        writeFileSync(file("next.js"), "export function palletSmall(pallet) {\n    return pallet;\n}\n");
        writeFileSync(file("other.js"), "export function invoiceTotal(invoice) {\n    return invoice;\n}\n");
        await buildGraph(root, { graphOnly: true });
        writeFileSync(file("best.js"), "\n");
        const shorter = explore(root, "where is the pallet warehouse");
        assert.doesNotMatch(shorter.text, /```\w*\n\s*```/);
        assert.match(shorter.text, /1: export function palletSmall/);
        rmSync(file("best.js"));
        assert.match(explore(root, "where is the pallet warehouse").text, /1: export function palletSmall/);
        writeFileSync(
            file("best.js"),
            `export function palletWarehouse(pallet) {\n${`    pallet.warehouse("${"x".repeat(230)}");\n`.repeat(60)}}\n`,
        );
        await buildGraph(root, { graphOnly: true });
        assert.match(
            explore(root, "where is the pallet warehouse", { budgetBytes: 1500 }).text,
            /1: export function palletSmall/,
        );
        rmSync(root, { recursive: true, force: true });
    });

    it("is not confident about a long request on another subject", () => {
        assert.ok(
            !explore(
                repo,
                "Our nightly job that sends the monthly invoices to customers crashed again. It wrote half of the letters, then the mail server refused the connection and nobody noticed. Please add an alert and send a file with the missing letters to accounting.",
            ).confident,
        );
    });

    it("finds the function a request names among words that no code has", () => {
        const request =
            "Give `backoffDelay` a mandatory seventh parameter for telemetry consumers and migrate everybody accordingly, please.";
        assert.match(explore(repo, request).text, /src\/util\/backoff\.js:L\d+-L\d+ {2}backoffDelay/);
        assert.ok(explore(repo, request, { isHint: true }).ok);
    });

    it("fails plainly instead of guessing", () => {
        assert.equal(explore(repo, "zzqx wvvk").ok, false);
        assert.equal(explore(repo, "").mode, "empty");
        assert.match(explore(mkdtempSync(join(tmpdir(), "plexer-explore-empty-")), "anything").text, /plexer build/);
    });

    it("does not claim that editing a function body breaks files that only mention its path", () => {
        assert.doesNotMatch(explore(repo, "src/upload/controller.js:handleUpload").text, /WILL BREAK/);
    });

    it("shows a whole file without calling it cut off, and finds it by the end of its path", () => {
        const { text } = explore(repo, "storage/blob.js");
        assert.match(text, /^src\/storage\/blob\.js:L1-L3 \(of 3 lines\)$/m);
        assert.doesNotMatch(text, /truncated/);
    });

    it("shows only the requested lines, with the callers of the file", () => {
        const { text } = explore(repo, "src/billing/tax.js:L2-L2");
        assert.match(text, /L2-L2 \(of 3 lines\)\n```js\n2:     return amount \* 0\.2;\n```/);
    });

    it("shows every symbol with exactly the given name", () => {
        const { text } = explore(repo, "src/shapes.js:render");
        for (const line of [2, 7, 12]) assert.match(text, new RegExp(`src/shapes\\.js:L${line}-L${line + 2} `));
    });

    it("points to the documentation when it matches better than any code", () => {
        assert.match(
            explore(repo, "which quarantine policy do the operators follow").text,
            /^In the documentation: docs\/operations\.md:L3-L5 "Quarantine"/m,
        );
        assert.doesNotMatch(explore(repo, "how is an upload stored and retried").text, /In the documentation/);
        assert.doesNotMatch(
            explore(repo, "which quarantine policy do the operators follow", { isHint: true }).text,
            /In the documentation/,
        );
    });

    it("keeps to the given paths, for names and for questions", () => {
        assert.match(
            explore(repo, "handleUpload", { in: "test" }).text,
            /Nothing in the index matches|upload\.test\.js/,
        );
        const { symbols } = explore(repo, "how is an upload stored and retried", { in: "src/upload/" });
        assert.ok(
            symbols.length > 0 && symbols.every(({ file }) => file.startsWith("src/upload/")),
            JSON.stringify(symbols),
        );
        assert.throws(() => explore(repo, "handleUpload", { in: "src/nothing" }), /nothing indexed under/);
    });

    it("AST-folds large files instead of blunt 80-line truncation", async () => {
        const root = mkdtempSync(join(tmpdir(), "plexer-explore-fold-file-"));
        try {
            mkdirSync(join(root, "src"), { recursive: true });
            const fns = Array.from({ length: 12 }, (_, i) =>
                [
                    `export function stageHandler_${i}(payload) {`,
                    ...Array.from({ length: 8 }, (__, j) => `    const v${j} = payload.step_${j} ?? ${i + j};`),
                    `    return v0 + v7;`,
                    "}",
                ].join("\n"),
            );
            writeFileSync(join(root, "src/pipeline.js"), `${fns.join("\n\n")}\n`);
            await buildGraph(root, { graphOnly: true });
            const { text } = explore(root, "src/pipeline.js");
            assert.match(text, /AST-folded/);
            assert.match(text, /stageHandler_11/, "late functions past line 80 should remain visible via AST folding");
            assert.doesNotMatch(text, /\[truncated at L80\]/);
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("appends compact referenced local types and coupled Tests footer in flow mode", async () => {
        const root = mkdtempSync(join(tmpdir(), "plexer-explore-pack-"));
        try {
            mkdirSync(join(root, "src/billing"), { recursive: true });
            mkdirSync(join(root, "test"), { recursive: true });
            writeFileSync(
                join(root, "package.json"),
                JSON.stringify({ name: "billing-demo", type: "module", scripts: { test: "node --test" } }),
            );
            writeFileSync(
                join(root, "src/billing/types.ts"),
                [
                    "export interface LedgerConfig {",
                    "    currency: string;",
                    "    limit: number;",
                    "}",
                    "export type PrecisionRule = 'floor' | 'ceil' | 'nearest';",
                ].join("\n") + "\n",
            );
            writeFileSync(
                join(root, "src/billing/settle.ts"),
                [
                    'import type { LedgerConfig, PrecisionRule } from "./types.ts";',
                    "export function applyRebateSurcharge(amount: number, cfg: LedgerConfig, rule: PrecisionRule): number {",
                    "    const capped = Math.min(amount, cfg.limit);",
                    "    const afterRebate = capped - 5;",
                    "    return rule === 'floor' ? Math.floor(afterRebate) : Math.ceil(afterRebate);",
                    "}",
                ].join("\n") + "\n",
            );
            writeFileSync(
                join(root, "test/settle.test.js"),
                'import { applyRebateSurcharge } from "../src/billing/settle.ts";\ntest("settles", () => applyRebateSurcharge(10, { currency: "USD", limit: 100 }, "floor"));\n',
            );
            await buildGraph(root, { graphOnly: true });
            const res = explore(root, "how does the rebate surcharge apply the cap before rounding");
            assert.match(res.text, /Types:\n[\s\S]*LedgerConfig/);
            assert.match(res.text, /PrecisionRule/);
            assert.match(
                res.text,
                /Test contracts \(test\/settle\.test\.js\):[\s\S]*Run: plexer test test\/settle\.test\.js -- --test-name-pattern settles/,
            );
            assert.doesNotMatch(
                res.text,
                /^Tests:/m,
                "redundant Tests: footer must be suppressed when Test contracts already emits Run: plexer test",
            );
            const typesBlock = res.text.slice(
                res.text.indexOf("Types:\n"),
                res.text.indexOf("\n\n", res.text.indexOf("Types:\n")),
            );
            assert.ok(Buffer.byteLength(typesBlock) <= 380, `Types block too large: ${Buffer.byteLength(typesBlock)}B`);
            // Unrelated query emits neither Types nor Tests.
            const unrelated = explore(root, "how does photosynthesis work in rainforest leaves");
            assert.doesNotMatch(unrelated.text, /\bTypes:\n|\bTests:|\bTest contracts\b/);
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("defers a redundant pass-through wrapper whose delegate is already shown and keeps room for same-file peers in hints", async () => {
        const root = mkdtempSync(join(tmpdir(), "plexer-explore-hint-pack-"));
        try {
            mkdirSync(join(root, "src"), { recursive: true });
            const pad = Array.from(
                { length: 42 },
                (_, i) => `    const step${i} = payload.items[${i}] ?? "${i}"; total += step${i}.length;`,
            ).join("\n");
            writeFileSync(
                join(root, "src/pipeline.js"),
                [
                    "export const defaultLedgerLayout = '[time] [level] [module]';",
                    "export function buildLedgerLogger(app) {",
                    "    const out = { layout: defaultLedgerLayout, name: app.name };",
                    "    return out;",
                    "}",
                    "export function getLedgerLogger(app) {",
                    ...Array.from(
                        { length: 18 },
                        (_, i) => `    // Detailed wrapper doc note ${i} about ledger layout`,
                    ),
                    "    return buildLedgerLogger(app);",
                    "}",
                    "export function summarizePayload(payload) {",
                    "    let total = 0;",
                    pad,
                    "    return total;",
                    "}",
                    "export function finalizePayload(payload) {",
                    "    return summarizePayload(payload) + payload.checksum;",
                    "}",
                ].join("\n") + "\n",
            );
            // Add enough sibling modules so hint source-inlining activates cleanly.
            for (let i = 0; i < 10; i++) {
                writeFileSync(
                    join(root, `src/mod${i}.js`),
                    Array.from(
                        { length: 6 },
                        (_, j) => `export function helper_${i}_${j}(x) { return x + ${j}; }`,
                    ).join("\n") + "\n",
                );
            }
            await buildGraph(root, { graphOnly: true });

            // Wrapper whose delegate (`buildLedgerLogger`) already printed must not starve `defaultLedgerLayout`.
            const loggerHint = explore(root, "where is the default ledger layout configured for buildLedgerLogger", {
                isHint: true,
                budgetBytes: 1700,
            });
            assert.match(loggerHint.text, /defaultLedgerLayout = '\[time\]/);

            // Same-file peer symbols share hint source budget instead of letting block 1 consume 88%.
            const peerHint = explore(root, "how do summarizePayload and finalizePayload process payload checksum", {
                isHint: true,
                budgetBytes: 3200,
            });
            const symNames = peerHint.symbols.map((s) => s.name);
            assert.ok(symNames.includes("summarizePayload"), `missing summarizePayload in ${symNames}`);
            assert.ok(symNames.includes("finalizePayload"), `missing finalizePayload in ${symNames}`);
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("runs from the CLI and inside a batch", () => {
        const run = (...args) =>
            execFileSync(process.execPath, [CLI, ...args], {
                cwd: repo,
                encoding: "utf8",
                env: { ...process.env, PLEXER_NO_DAEMON: "1" },
            });
        assert.equal(JSON.parse(run("explore", "handleUpload", "writeBlob", "--json")).mode, "path");
        assert.match(
            run("batch", "explore writeBlob", "read src/billing/tax.js:L1-L2"),
            /# explore: writeBlob[\s\S]*computeTax/,
        );
    });

    it("AST-folds >45L containers on Turn-0 hints even when querying the container directly and keeps compact Types/Tests", async () => {
        const root = mkdtempSync(join(tmpdir(), "plexer-explore-w5-container-"));
        try {
            mkdirSync(join(root, "src"), { recursive: true });
            mkdirSync(join(root, "test"), { recursive: true });
            writeFileSync(
                join(root, "package.json"),
                JSON.stringify({ name: "container-demo", type: "module", scripts: { test: "node --test" } }),
            );
            writeFileSync(
                join(root, "src/types.ts"),
                "export interface SettlementRule {\n    cap: number;\n    precision: number;\n}\n",
            );
            const methods = Array.from({ length: 7 }, (_, i) =>
                [
                    `    stage_${i}(amount: number, rule: SettlementRule): number {`,
                    `        const a = amount + ${i};`,
                    `        const b = Math.min(a, rule.cap);`,
                    `        const c = b * 2;`,
                    `        const d = c - 1;`,
                    `        return d;`,
                    "    }",
                ].join("\n"),
            );
            writeFileSync(
                join(root, "src/engine.ts"),
                [
                    'import type { SettlementRule } from "./types.ts";',
                    "export class LedgerEngine {",
                    "    region: string = 'us';",
                    ...methods,
                    "}",
                ].join("\n") + "\n",
            );
            writeFileSync(
                join(root, "test/engine.test.js"),
                'import { LedgerEngine } from "../src/engine.ts";\ntest("runs", () => new LedgerEngine().stage_0(10, { cap: 100, precision: 2 }));\n',
            );
            await buildGraph(root, { graphOnly: true });
            const res = explore(root, "how does LedgerEngine apply settlement stages", {
                isHint: true,
                budgetBytes: 3200,
            });
            assert.ok(res.ok, res.text);
            assert.match(res.text, /\(AST-folded\)/, `expected AST-folded container in:\n${res.text}`);
            assert.match(res.text, /Types:\n[\s\S]*SettlementRule/, `expected compact Types in:\n${res.text}`);
            assert.match(res.text, /Tests: test\/engine\.test\.js -> plexer test test\/engine\.test\.js\b/);
            assert.doesNotMatch(res.text, /Tests: .* -- /, "Turn-0 Tests: must default to whole-file plexer test");
            assert.doesNotMatch(res.text, /Run: node --test/, "Turn-0 hint must use plexer test, not raw node --test");
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("resolves workspace-aware Cargo test commands for non-crates members and skips tests/common helpers", async () => {
        const root = mkdtempSync(join(tmpdir(), "plexer-explore-w5-cargo-"));
        try {
            mkdirSync(join(root, "pkg-core/src"), { recursive: true });
            mkdirSync(join(root, "pkg-core/tests/common"), { recursive: true });
            writeFileSync(join(root, "Cargo.toml"), '[workspace]\nmembers = ["pkg-core"]\n');
            writeFileSync(join(root, "pkg-core/Cargo.toml"), '[package]\nname = "ledger-core"\nversion = "0.1.0"\n');
            writeFileSync(
                join(root, "pkg-core/src/types.rs"),
                "pub struct QuotaLimit {\n    pub ceiling: u64,\n    pub precision: u8,\n}\n",
            );
            writeFileSync(
                join(root, "pkg-core/src/engine.rs"),
                [
                    "use crate::types::QuotaLimit;",
                    "pub fn compute_ledger_stage(amount: u64, rule: &QuotaLimit) -> u64 {",
                    "    amount.min(rule.ceiling).saturating_mul(2)",
                    "}",
                ].join("\n") + "\n",
            );
            writeFileSync(join(root, "pkg-core/tests/common/mod.rs"), "pub fn fixture_rule() -> u64 { 100 }\n");
            writeFileSync(
                join(root, "pkg-core/tests/engine_integration.rs"),
                "use ledger_core::engine::compute_ledger_stage;\n#[test]\nfn engine_runs() { let _ = compute_ledger_stage; }\n",
            );
            await buildGraph(root, { graphOnly: true });
            const res = explore(root, "how does compute_ledger_stage multiply an amount", {
                budgetBytes: 3200,
            });
            assert.ok(res.ok, res.text);
            assert.match(res.text, /Types:\n[\s\S]*QuotaLimit/, `expected compact Types in:\n${res.text}`);
            assert.match(
                res.text,
                /Test contracts \(pkg-core\/tests\/engine_integration\.rs\):[\s\S]*Run: plexer test pkg-core\/tests\/engine_integration\.rs -- engine_runs/,
                `expected workspace-aware test contract command in:\n${res.text}`,
            );
            assert.doesNotMatch(res.text, /tests\/common\/mod\.rs/, "must skip Rust test helpers in test contracts");
            const hintRes = explore(root, "how does compute_ledger_stage multiply an amount", {
                isHint: true,
                budgetBytes: 3200,
            });
            assert.match(
                hintRes.text,
                /Tests: pkg-core\/tests\/engine_integration\.rs -> plexer test pkg-core\/tests\/engine_integration\.rs\b/,
                `expected Turn-0 hint to route through whole-file plexer test in:\n${hintRes.text}`,
            );
            assert.doesNotMatch(
                hintRes.text,
                /Tests: .* -- /,
                "Turn-0 hint must not anchor on narrow single-test filter",
            );
            assert.doesNotMatch(hintRes.text, /cargo test/, "Turn-0 hint must not emit raw cargo test command");
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("keeps Rust unit tests under src/tests/... runnable while skipping crate-root tests/ helpers", async () => {
        const root = mkdtempSync(join(tmpdir(), "plexer-explore-w5-rust-srctests-"));
        try {
            mkdirSync(join(root, "src/tests/sub"), { recursive: true });
            mkdirSync(join(root, "tests/helpers"), { recursive: true });
            writeFileSync(join(root, "Cargo.toml"), '[package]\nname = "unit-demo"\nversion = "0.1.0"\n');
            writeFileSync(join(root, "src/lib.rs"), "pub mod scheduler;\n#[cfg(test)]\nmod tests;\n");
            writeFileSync(
                join(root, "src/scheduler.rs"),
                "pub fn schedule_dispatch_slot(slot: u64) -> u64 {\n    slot.saturating_add(1)\n}\n",
            );
            writeFileSync(
                join(root, "src/tests/sub/scheduler_test.rs"),
                "use crate::scheduler::schedule_dispatch_slot;\n#[test]\nfn runs_slot() { assert_eq!(schedule_dispatch_slot(1), 2); }\n",
            );
            writeFileSync(
                join(root, "tests/helpers/scheduler_setup.rs"),
                "use unit_demo::scheduler::schedule_dispatch_slot;\npub fn make_slot() -> u64 { schedule_dispatch_slot(2) }\n",
            );
            await buildGraph(root, { graphOnly: true });
            const res = explore(root, "how does schedule_dispatch_slot advance a slot", {
                budgetBytes: 3200,
            });
            assert.ok(res.ok, res.text);
            assert.match(
                res.text,
                /Test contracts \(src\/tests\/sub\/scheduler_test\.rs\):[\s\S]*Run: plexer test src\/tests\/sub\/scheduler_test\.rs -- runs_slot/,
                `expected src/tests/sub/scheduler_test.rs to stay runnable in:\n${res.text}`,
            );
            assert.doesNotMatch(
                res.text,
                /(?:Tests:|Test contracts \().*tests\/helpers\/scheduler_setup\.rs/,
                "must still skip crate-root tests/helpers/scheduler_setup.rs",
            );
            const hintRes = explore(root, "how does schedule_dispatch_slot advance a slot", {
                isHint: true,
                budgetBytes: 3200,
            });
            assert.match(
                hintRes.text,
                /Tests: src\/tests\/sub\/scheduler_test\.rs -> plexer test src\/tests\/sub\/scheduler_test\.rs\b/,
                `expected Turn-0 hint to route through whole-file plexer test in:\n${hintRes.text}`,
            );
            assert.doesNotMatch(
                hintRes.text,
                /Tests: .* -- /,
                "Turn-0 hint must not anchor on narrow single-test filter",
            );
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("expands multi-line top-level tables and preserves up to 96 chars in Further places for top-level lines", async () => {
        const root = mkdtempSync(join(tmpdir(), "plexer-explore-w5-toplevel-"));
        try {
            mkdirSync(join(root, "src"), { recursive: true });
            writeFileSync(
                join(root, "src/routes.js"),
                [
                    "export const DEFAULT_WAREHOUSE_DISPATCH_TABLE = {",
                    "    expressPalletChannel: '/api/v2/warehouse/pallets/express-dispatch-queue',",
                    "    priorityCrateChannel: '/api/v2/warehouse/crates/priority-dispatch-queue',",
                    "};",
                ].join("\n") + "\n",
            );
            writeFileSync(
                join(root, "src/secondary.js"),
                "export const SECONDARY_WAREHOUSE_EXPRESS_DISPATCH_ROUTE_CONFIG_TABLE = '/api/v2/warehouse/pallets/secondary-long-path';\n",
            );
            await buildGraph(root, { graphOnly: true });
            const res = explore(root, "where is the warehouse express pallet dispatch table configured", {
                budgetBytes: 3200,
            });
            assert.ok(res.ok, res.text);
            assert.match(res.text, /DEFAULT_WAREHOUSE_DISPATCH_TABLE/);
            assert.match(res.text, /expressPalletChannel/);
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("keeps 46-100L container bodies intact on Turn-0 and compacts repeated owners in inline Top places", async () => {
        const root = mkdtempSync(join(tmpdir(), "plexer-explore-w51-compact-"));
        try {
            mkdirSync(join(root, "src"), { recursive: true });
            const padLines = Array.from({ length: 46 }, (_, i) => `        const slot_${i} = seed + ${i};`);
            writeFileSync(
                join(root, "src/container.js"),
                [
                    "export class LedgerEnvelopeBuilder {",
                    "    prepare(seed) {",
                    ...padLines,
                    "        return slot_0 + slot_45;",
                    "    }",
                    "}",
                    "",
                ].join("\n"),
            );
            writeFileSync(
                join(root, "src/codec.js"),
                [
                    "export class LedgerEnvelopeCodec {",
                    "    encodeEnvelope(x) { return x + 1; }",
                    "    decodeEnvelope(x) { return x - 1; }",
                    "    verifyEnvelope(x) { return x > 0; }",
                    "    sealEnvelope(x) { return x * 2; }",
                    "}",
                    "",
                ].join("\n"),
            );
            await buildGraph(root, { graphOnly: true });
            const res = explore(root, "how does LedgerEnvelopeBuilder handle envelope codec operations", {
                isHint: true,
                budgetBytes: 3200,
            });
            assert.ok(res.ok, res.text);
            assert.doesNotMatch(
                res.text,
                /AST-folded outline/,
                "46-100L container must not be starved into outlineOnly",
            );
            assert.match(res.text, /const slot_0 = seed \+ 0;/, "46-100L container body should stay readable");
            assert.match(
                res.text,
                /Top places:[\s\S]*src\/codec\.js\s+\d+-\d+\s+LedgerEnvelopeCodec\.\w+,\s+(?!LedgerEnvelopeCodec\.)\w+/,
                `expected compact inline owner dedup in:\n${res.text}`,
            );
        } finally {
            closeSqliteStores();
            rmSync(root, { recursive: true, force: true });
        }
    });
});
