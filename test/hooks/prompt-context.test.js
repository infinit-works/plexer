import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { buildGraph } from "../../src/graph/build.js";
import { handleAgyPreInvocation } from "../../src/hooks/engine/agy-prompt.js";
import { dispatchHostEvent } from "../../src/hooks/dispatch.js";
import { addGraphLearning } from "../../src/storage/learnings.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";
import { contextDirFor } from "../../src/util/paths.js";
import { checkoutFixture, writeFiles } from "../helpers/fixture.js";
import { makeRepo } from "../helpers/hook-repo.js";

const KINDS = [
    "validator",
    "normalizer",
    "formatter",
    "mapper",
    "serializer",
    "filter",
    "scorer",
    "partitioner",
    "codec",
    "sampler",
    "projector",
    "accumulator",
];

/** Twelve small modules and an index per service, so the relevant files are a few among many. */
const unrelatedModules = (services) =>
    Object.fromEntries(
        services.flatMap((service) => {
            const name = (kind) => `${service}${kind[0].toUpperCase()}${kind.slice(1)}`;
            return [
                [
                    `services/${service}/index.js`,
                    KINDS.map((kind) => `export { ${name(kind)} } from "./${kind}.js";\n`).join(""),
                ],
                ...KINDS.map((kind) => [
                    `services/${service}/${kind}.js`,
                    `export function ${name(kind)}(record, opts = {}) {
    const value = Number(record?.value ?? 0) + Number(opts.weight ?? 1);
    return { service: "${service}", stage: "${kind}", computed: Math.round(value * 100) / 100 };
}
`,
                ]),
            ];
        }),
    );

/** The hook's raw answer to the first prompt of a session. */
async function answer(t, fixture, prompt, services = []) {
    const root = checkoutFixture(t, `prompt-context/${fixture}`);
    writeFiles(root, unrelatedModules(services));
    await buildGraph(root);
    return handleAgyPreInvocation(
        { conversationId: fixture, workspacePaths: [root], prompt },
        { captureStdout: true, sessionStore: new Map() },
    );
}

describe("a prompt that describes two symptoms gets both faulty files", () => {
    const cases = [
        {
            fixture: "telemetry",
            services: [
                "ingest",
                "enrich",
                "route",
                "quota",
                "rollup",
                "alert",
                "archive",
                "audit",
                "dispatch",
                "ledger",
            ],
            files: ["services/rollup/window.js", "services/quota/enforcer.js"],
            prompt: "In this repository, telemetry pipeline runs exhibit two defects under counter resets and exact burst limits: (1) when a monotonic counter wraps below its previous sample within a rollup window, the aggregated delta becomes negative instead of counting from the reset value, and (2) requests whose cost equals the exact remaining burst allowance are incorrectly rejected as over-quota. Diagnose the root causes across the pipeline and fix both defects so all checks pass.",
        },
        {
            fixture: "shipping",
            services: [
                "cart",
                "pricing",
                "inventory",
                "allocation",
                "shipping",
                "customs",
                "carrier",
                "notify",
                "returns",
                "settlement",
            ],
            files: ["services/shipping/tariffs.js", "services/settlement/reconciler.js"],
            prompt: "In this repository, fulfillment orchestration fails two billing invariants: (1) orders with only zero-weight digital items produce NaN settlement totals instead of cleanly charging their base item amounts, and (2) hazardous parcel shipments have the hazard multiplier mistakenly applied to the flat handling fee rather than only to the base zone rate before adding handling. Diagnose the root causes and fix both defects.",
        },
    ];
    for (const { fixture, services, files, prompt } of cases) {
        test(fixture, async (t) => {
            const out = await answer(t, fixture, prompt, services);
            for (const path of files) assert.ok(out.includes(path), `${path} in ${out}`);
        });
    }
});

describe("a prompt that names code gets its source", () => {
    const cases = [
        {
            fixture: "ledger",
            first: "parseReconcileArgs",
            prompt: "Update `parseReconcileArgs` and `reconcileLedger` so a non-empty `--region <code>` flag is required, and update unit tests accordingly.",
        },
        {
            fixture: "cache",
            first: "LayeredCache",
            prompt: "Add namespace-scoped invalidation via `invalidateNamespace(prefix)` to `LayeredCache` so all keys matching `<prefix>:` are evicted and counted in `stats.invalidations`. Update unit tests.",
        },
    ];
    for (const { fixture, first, prompt } of cases) {
        test(fixture, async (t) => {
            const out = await answer(t, fixture, prompt);
            assert.match(out, new RegExp(`:L\\d+-L\\d+  ${first}`));
        });
    }
});

describe("a prompt for a small edit to a named non-code file adds nothing", () => {
    const cases = [
        [
            "config-only",
            "Update `config/service.json` to set `requestTimeoutMs` to `15000` and `maxIdleConnections` to `24`. Leave all other fields and files unchanged.",
        ],
        [
            "readme-only",
            "Fix the typo `occured` -> `occurred` and `seperate` -> `separate` in `README.md`. Do not modify any code files.",
        ],
    ];
    for (const [fixture, prompt] of cases) {
        test(fixture, async (t) => assert.equal((await answer(t, fixture, prompt)).trim(), "{}"));
    }
});

const PARCELS = {
    "src/parcel.js": "export function weighParcel(parcel) {\n    return parcel.items.length * parcel.unit;\n}\n",
    "src/app.js": "export function start() {}\n",
    "src/tariff.js": "export function customsTariff(parcel, country) {\n    return parcel.value * country.rate;\n}\n",
    ...Object.fromEntries(
        ["label", "route", "invoice", "manifest", "address", "carrier"].map((name) => [
            `src/${name}.js`,
            `export function ${name}Text(order) {\n    return order.${name};\n}\n`,
        ]),
    ),
};
const contextOf = (out) => (out.trim() ? JSON.parse(out).hookSpecificOutput.additionalContext : "");

describe("the prompt hook speaks only when the index clearly has the answer", () => {
    test("a prompt that names no code in a tiny repo gets places-only with a clear header and actionable next command", async (t) => {
        const context = contextOf(
            await (await makeRepo(t, PARCELS)).prompt("the customs tariff for a country comes out too low"),
        );
        assert.match(context, /Candidate places only \(no source shown\)/);
        assert.match(context, /plexer explore/);
        assert.match(context, /Places, best first:\nsrc\/tariff\.js\n {2}1-3 {2}customsTariff/);
        assert.match(context, /Next: `plexer batch "read src\/tariff\.js --fold --focus customsTariff"/);
        assert.doesNotMatch(context, /```/);
    });
    test("a high-confidence unnamed prompt in a real-sized repo inlines compact source and triggers learnings", async (t) => {
        const files = {
            ...unrelatedModules(["ingest", "route", "archive", "audit", "dispatch"]),
            "src/billing/tariff.js":
                [
                    "export function calculateCustomsTariff(shipment, destinationCountry) {",
                    "    const declaredValue = shipment.subtotalCents + shipment.insuranceCents;",
                    "    const dutyRate = destinationCountry.customsDutyRate ?? 0.05;",
                    "    return Math.round(declaredValue * dutyRate);",
                    "}",
                ].join("\n") + "\n",
        };
        const repo = await makeRepo(t, files);
        addGraphLearning(contextDirFor(repo.root), {
            kind: "invariant",
            scopePath: "src/billing/tariff.js",
            symbol: "calculateCustomsTariff",
            note: "Always round customs duty in integer cents.",
        });
        const context = contextOf(
            await repo.prompt("customs duty tariff calculation for destination country shipments returns wrong cents"),
        );
        assert.match(context, /treat it as read/);
        assert.match(context, /src\/billing\/tariff\.js:L1-L5 {2}calculateCustomsTariff/);
        assert.match(context, /Always round customs duty in integer cents/);
        assert.ok(Buffer.byteLength(context, "utf8") <= 3276, `Turn-0 exceeded 3.2 KB: ${Buffer.byteLength(context)}B`);
    });
    test("a prompt that names a symbol gets its source, and Plexer remembers it as read", async (t) => {
        const repo = await makeRepo(t, PARCELS),
            context = contextOf(await repo.prompt("`weighParcel` should round up"));
        assert.match(
            context,
            /treat it as read[\s\S]*src\/parcel\.js:L1-L3 {2}weighParcel[\s\S]*2: {5}return parcel\.items/,
        );
        assert.deepEqual(repo.opts.sessionStore.get(repo.claude.session_id).seenSpans["src/parcel.js"], [[1, 3]]);
    });
    test("a prompt with several headings gets the function of each", async (t) => {
        const prompt =
            "## Weight\n- `weighParcel` in `src/parcel.js` rejects empty parcels.\n## Customs\n- `customsTariff` in `src/tariff.js` rounds up.";
        const context = contextOf(await (await makeRepo(t, PARCELS)).prompt(prompt));
        for (const name of ["weighParcel", "customsTariff"]) assert.match(context, new RegExp(`:L1-L3 {2}${name}`));
    });
    test("the same places are not shown twice in a row", async (t) => {
        const repo = await makeRepo(t, PARCELS),
            ask = async () => contextOf(await repo.prompt("fix `weighParcel`"));
        assert.notEqual(await ask(), "");
        assert.equal(await ask(), "");
    });
    test("source that the agent has read is not shown again, until it changes", async (t) => {
        const repo = await makeRepo(t, PARCELS),
            ask = async (prompt) => contextOf(await repo.prompt(prompt));
        for (const file of ["src/parcel.js", "src/tariff.js"])
            repo.postTool("Read", { file_path: join(repo.root, file) }, { type: "text" });
        assert.equal(await ask("fix `weighParcel`"), "");
        writeFiles(repo.root, { "src/parcel.js": PARCELS["src/parcel.js"].replace("unit", "weight") });
        assert.match(await ask("fix `weighParcel` again"), /parcel\.weight/);
    });
    for (const [name, prompt] of [
        ["a reply", "yes, both"],
        ["a one-word reply that is also a function", "start"],
        ["a git request", "commit and push"],
        ["another topic", "Write a limerick about the sea at night"],
        [
            "a finished background task",
            "<task-notification>\n<summary>weighParcel in src/parcel.js finished</summary>\n</task-notification>",
        ],
        [
            "a request to leave the repository alone",
            "Do not read the repository. What does `weighParcel` usually mean in logistics?",
        ],
    ]) {
        test(`${name} gets nothing`, async (t) => assert.equal(await (await makeRepo(t, PARCELS)).prompt(prompt), ""));
    }
    test("host UI/meta slash commands are skipped outright while grounded /compact tasks and custom slash commands search", async (t) => {
        const repo = await makeRepo(t, PARCELS);
        for (const cmd of [
            "/compact",
            "/compact plexer should save more cost and wall time on this repo",
            "/clear",
            "/help weighParcel",
            "/cost weighParcel",
            "/model weighParcel",
            "/status weighParcel",
            "/resume weighParcel",
            "/memory weighParcel",
            "/plan",
            "/plan discuss overall architecture and cost savings",
            "/swarm audit weighParcel",
            "/grill-me",
            "/grill-me discuss the roadmap for next quarter",
            "/learn weighParcel",
            "/boost weighParcel",
            "/schedule weighParcel",
            "/browser weighParcel",
            "/teamwork weighParcel",
            "/plugin weighParcel",
            "/theme weighParcel",
            "/tasks weighParcel",
            "/commit weighParcel",
            "/review weighParcel",
            "/simplify weighParcel",
        ]) {
            assert.equal(await repo.prompt(cmd), "", `expected ${cmd} to be skipped`);
        }
        assert.match(
            contextOf(await repo.prompt("/compact round up in `weighParcel` in src/parcel.js")),
            /weighParcel/,
        );
        assert.match(
            contextOf(await (await makeRepo(t, PARCELS)).prompt("/fix round up in `customsTariff`")),
            /customsTariff/,
        );
    });
    test("discounts repo-basename words so high-level repo discussion does not misfire Turn-0", async (t) => {
        const outer = mkdtempSync(join(tmpdir(), "plexer-reponame-"));
        const repoDir = join(outer, "plexer");
        mkdirSync(repoDir, { recursive: true });
        t.after(() => {
            closeSqliteStores();
            rmSync(outer, { recursive: true, force: true });
        });
        writeFiles(repoDir, {
            ...unrelatedModules(["ingest", "route", "archive", "audit"]),
            "src/plexer-client.js":
                [
                    "export function resolveSocketPathFast(timeoutMs) {",
                    "    // minimize startup cost and time",
                    "    return timeoutMs > 0 ? '/tmp/plexer.sock' : '';",
                    "}",
                ].join("\n") + "\n",
            "test/cost-walltime.test.js":
                [
                    "export function testPlexerApiCostWallTime() {",
                    "    return { apiCost: 1, wallTime: 2, saved: true };",
                    "}",
                ].join("\n") + "\n",
        });
        await buildGraph(repoDir, { graphOnly: true });
        const meta = await dispatchHostEvent(
            "user-prompt-submit",
            {
                session_id: "repo-meta-1",
                cwd: repoDir,
                prompt: "plexer should be able to save more on API cost and wall time",
            },
            { captureStdout: true, sessionStore: new Map(), envFlags: {} },
        );
        assert.equal(meta, "", "high-level repo discussion mentioning basename should not misfire");
        const grounded = contextOf(
            await dispatchHostEvent(
                "user-prompt-submit",
                {
                    session_id: "repo-meta-2",
                    cwd: repoDir,
                    prompt: "Update `resolveSocketPathFast` to handle empty timeoutMs",
                },
                { captureStdout: true, sessionStore: new Map(), envFlags: {} },
            ),
        );
        assert.match(grounded, /resolveSocketPathFast/);
    });
    test("does not suppress grounded everyday questions when multiple modules share a common method name", async (t) => {
        const files = {
            ...unrelatedModules(["ingest", "route", "archive", "audit", "dispatch"]),
            "src/codecs/json-codec.js": [
                "export class JsonCodec {",
                "    parse(rawPayload, options = {}) {",
                "        const strict = options.strictMode ?? true;",
                "        return strict ? JSON.parse(rawPayload) : { rawPayload };",
                "    }",
                "}",
            ].join("\n"),
            "src/codecs/yaml-codec.js": [
                "export class YamlCodec {",
                "    parse(rawPayload, options = {}) {",
                "        const strict = options.strictMode ?? true;",
                "        return { format: 'yaml', strict, rawPayload };",
                "    }",
                "}",
            ].join("\n"),
            "src/codecs/toml-codec.js": [
                "export class TomlCodec {",
                "    parse(rawPayload, options = {}) {",
                "        const strict = options.strictMode ?? true;",
                "        return { format: 'toml', strict, rawPayload };",
                "    }",
                "}",
            ].join("\n"),
        };
        const repo = await makeRepo(t, files);
        const context = contextOf(
            await repo.prompt("how do the codecs handle raw payload decoding when strict mode is disabled?"),
        );
        assert.match(context, /src\/codecs\/(json|yaml|toml)-codec\.js/, `expected codec hint, got:\n${context}`);
    });
    test("the terse note is off until someone turns it on", async (t) => {
        const repo = await makeRepo(t, PARCELS);
        assert.doesNotMatch(contextOf(await repo.prompt("fix `weighParcel`")), /terse/);
        repo.opts.envFlags.middlewareEnv = { PLEXER_TERSE: "1" };
        assert.match(contextOf(await repo.prompt("yes, both")), /^\[plexer terse\]/);
        assert.equal(await repo.prompt("go ahead"), "");
    });
});

describe("every host gets the same hint", () => {
    const prompt = "round up in `weighParcel`";
    for (const [event, textOf] of [
        ["codex-prompt", contextOf],
        ["gemini-before-agent", contextOf],
        ["cursor-before-submit", (out) => JSON.parse(out).additional_context],
        ["agy-pre-invocation", (out) => JSON.parse(out).injectSteps[0].systemMessage.systemMessage],
    ]) {
        test(event, async (t) => {
            const repo = await makeRepo(t, PARCELS),
                claude = contextOf(await repo.prompt(prompt));
            const input = { session_id: event, cwd: repo.root, workspacePaths: [repo.root], prompt };
            assert.equal(textOf(await dispatchHostEvent(event, input, repo.opts)), claude);
        });
    }
});

test("with several repositories the best one answers and paths name it", async (t) => {
    const parcels = await makeRepo(t, PARCELS),
        other = await makeRepo(t, { "src/menu.js": "export function openMenu() {}\n" });
    const out = await dispatchHostEvent(
        "agy-pre-invocation",
        { session_id: "s", workspacePaths: [other.root, parcels.root], prompt: "round up in `weighParcel`" },
        parcels.opts,
    );
    const [, label] = JSON.parse(out).injectSteps[0].systemMessage.systemMessage.match(/^## (.*)\/$/m);
    assert.ok(parcels.root.endsWith(label));
    assert.ok(parcels.opts.sessionStore.get("s").seenSpans[`${label}/src/parcel.js`]);
});

test("Turn-0 stays strictly <= 3200 UTF-8 bytes with Types:, 1-line Tests:, Next: batch hint, and learnings", async (t) => {
    const files = {
        ...unrelatedModules(["ingest", "route", "archive", "audit", "dispatch"]),
        "package.json": JSON.stringify({ name: "turn0-demo", type: "module", scripts: { test: "node --test" } }),
        "src/billing/types.ts":
            ["export interface DutySchedule {", "    isoRegion: string;", "    rateScale: number;", "}"].join("\n") +
            "\n",
        "src/billing/tariff.ts":
            [
                'import type { DutySchedule } from "./types.ts";',
                "export function calculateCustomsTariff(shipment: { subtotalCents: number }, schedule: DutySchedule) {",
                ...Array.from(
                    { length: 48 },
                    (_, i) => `    const lineItem_${i} = shipment.subtotalCents + ${i} * schedule.rateScale;`,
                ),
                "    return Math.round((shipment.subtotalCents * schedule.rateScale) / 10000);",
                "}",
            ].join("\n") + "\n",
        "src/billing/surcharge.ts":
            [
                "export function calculateCustomsSurcharge(shipment: { subtotalCents: number }) {",
                "    return Math.round(shipment.subtotalCents * 0.02);",
                "}",
            ].join("\n") + "\n",
        "test/tariff.test.js":
            'import { calculateCustomsTariff } from "../src/billing/tariff.ts";\ntest("duty", () => calculateCustomsTariff({ subtotalCents: 1000 }, { isoRegion: "US", rateScale: 500 }));\n',
    };
    const repo = await makeRepo(t, files);
    addGraphLearning(contextDirFor(repo.root), {
        kind: "invariant",
        scopePath: "src/billing/tariff.ts",
        symbol: "calculateCustomsTariff",
        note: "Keep tariff rounding strictly deterministic in integer cents.",
    });
    const context = contextOf(
        await repo.prompt("how do `calculateCustomsTariff` and customs surcharge round subtotal cents?"),
    );
    const bytes = Buffer.byteLength(context, "utf8");
    assert.ok(bytes <= 3200, `Turn-0 must stay <= 3200 UTF-8 bytes, got ${bytes}B:\n${context}`);
    assert.match(context, /treat it as read/);
    assert.match(context, /Types:\n[\s\S]*DutySchedule/, `expected Types: in Turn-0:\n${context}`);
    assert.match(context, /Tests: test\/tariff\.test\.js -> plexer test test\/tariff\.test\.js\b/);
    assert.doesNotMatch(context, /Tests: .* -- /, "Turn-0 Tests: must default to whole-file plexer test");
    assert.doesNotMatch(context, /Run: node --test/, "Turn-0 Tests: must route through plexer test, not raw runner");
    assert.match(context, /^Next: `plexer batch "read /m, `expected 1-line Next: batch hint in:\n${context}`);
});

test("Turn-0 drops non-code coupled links before clipping Further places and packs source hints 1-line-per-file", async (t) => {
    const files = {
        ...unrelatedModules(["ingest", "route", "archive", "audit", "dispatch"]),
        "package.json": JSON.stringify({
            name: "tight-turn0-demo",
            type: "module",
            bin: { "tight-cli": "src/customs/primary.js" },
        }),
        "README.md":
            "# Customs\nSee `src/customs/primary.js` (`computePrimaryCustomsDuty`) and `package.json` for CLI config.\n",
        "src/customs/primary.js":
            [
                "export function computePrimaryCustomsDuty(order, schedule) {",
                ...Array.from(
                    { length: 42 },
                    (_, i) => `    const customsStep_${i} = order.subtotal + ${i} * schedule.dutyRate;`,
                ),
                "    return customsStep_41;",
                "}",
            ].join("\n") + "\n",
        ...Object.fromEntries(
            Array.from({ length: 14 }, (_, i) => [
                `src/customs/handler_${i}.js`,
                [
                    `export function computeCustomsHandler_${i}(order, schedule) {`,
                    `    const dutySubtotal = order.subtotal * schedule.dutyRate + ${i};`,
                    `    return dutySubtotal;`,
                    "}",
                    `export function validateCustomsHandler_${i}(order) {`,
                    `    return order.subtotal > ${i};`,
                    "}",
                ].join("\n") + "\n",
            ]),
        ),
    };
    const repo = await makeRepo(t, files);
    const context = contextOf(
        await repo.prompt(
            "how does `computePrimaryCustomsDuty` interact with customs duty handlers and dutyRate validation?",
        ),
    );
    const bytes = Buffer.byteLength(context, "utf8");
    assert.ok(bytes <= 3200, `Turn-0 must stay <= 3200 B, got ${bytes}B:\n${context}`);
    assert.match(context, /treat it as read/);
    assert.match(
        context,
        /src\/customs\/handler_\d+\.js {2}\d+-\d+ /,
        `expected compact 1-line-per-file place entries in:\n${context}`,
    );
    assert.match(
        context,
        /Further places, best first:\nsrc\/customs\/handler_/,
        `expected Further places preserved instead of nuked by coupled links:\n${context}`,
    );
});

test("Turn-0 compacts distant sibling methods inside huge containers so (AST-folded) fits within share and <= 3200 B", async (t) => {
    const classLines = ["export class FreightRouter {", "    constructor(baseRate) { this.baseRate = baseRate; }", ""];
    for (let i = 1; i <= 36; i++) {
        classLines.push(`    processManifestStage_${i}(parcelBatch, routeContext) {`);
        classLines.push(`        const weight = parcelBatch.items.length + ${i};`);
        classLines.push(`        return weight * this.baseRate + routeContext.zoneOffset;`);
        classLines.push("    }", "");
    }
    classLines.push(
        "    calculatePriorityTariff(parcelBatch, urgencyFactor) {",
        "        const baseCost = parcelBatch.totalWeight * this.baseRate;",
        "        return Math.round(baseCost * urgencyFactor + 150);",
        "    }",
        "}",
        "",
    );
    const repo = await makeRepo(t, {
        ...unrelatedModules(["ingest", "route", "archive", "audit", "dispatch"]),
        "src/freight/router.js": classLines.join("\n"),
    });
    const context = contextOf(
        await repo.prompt("Update `FreightRouter` and `calculatePriorityTariff` to cap urgencyFactor before rounding"),
    );
    const bytes = Buffer.byteLength(context, "utf8");
    assert.ok(bytes <= 3200, `Turn-0 must stay <= 3200 B, got ${bytes}B:\n${context}`);
    assert.match(context, /FreightRouter.*\(AST-folded\)/, `expected (AST-folded) container in Turn-0:\n${context}`);
    assert.match(context, /Math\.round\(baseCost \* urgencyFactor \+ 150\)/);
    assert.match(context, /members folded/);
});

test("Turn-0 expands Types up to 240B and appends 1-line plexer test single-test filter when budget permits, staying <= 3200 B", async (t) => {
    const repo = await makeRepo(t, {
        ...unrelatedModules(["ingest", "route", "archive"]),
        "package.json": JSON.stringify({ name: "turn0-w6a-demo", type: "module", scripts: { test: "vitest run" } }),
        "src/ledger/types.ts": [
            "export interface RateSchedule {",
            "    ceilingUnits: number;",
            "    windowMillis: number;",
            "}",
            "export interface AdmitReceipt {",
            "    granted: boolean;",
            "    leftoverUnits: number;",
            "}",
            "",
        ].join("\n"),
        "src/ledger/enforcer.ts": [
            'import type { RateSchedule, AdmitReceipt } from "./types.ts";',
            "export function evaluateBurstQuota(cost: number, sched: RateSchedule): AdmitReceipt {",
            "    const leftover = sched.ceilingUnits - cost;",
            "    return { granted: leftover >= 0, leftoverUnits: Math.max(0, leftover) };",
            "}",
            "",
        ].join("\n"),
        "src/ledger/gateway.ts": [
            'import { evaluateBurstQuota } from "./enforcer.ts";',
            "export function dispatchTicket(cost: number) {",
            "    return evaluateBurstQuota(cost, { ceilingUnits: 100, windowMillis: 60000 });",
            "}",
            "",
        ].join("\n"),
        "test/enforcer.test.ts": [
            'import { evaluateBurstQuota } from "../src/ledger/enforcer.ts";',
            'test("allows exact burst quota limit", () => {',
            "    expect(evaluateBurstQuota(10, { ceilingUnits: 10, windowMillis: 1000 }).granted).toBe(true);",
            "});",
            "",
        ].join("\n"),
    });
    const context = contextOf(
        await repo.prompt("Update `evaluateBurstQuota` so exact remaining burst limit is allowed"),
    );
    const bytes = Buffer.byteLength(context, "utf8");
    assert.ok(bytes <= 3200, `Turn-0 exceeded 3200 B: ${bytes}B:\n${context}`);
    assert.match(context, /Types:\nsrc\/ledger\/types\.ts/);
    assert.match(context, /RateSchedule/);
    assert.match(context, /AdmitReceipt/);
    const typesStart = context.indexOf("Types:\n");
    const typesEnd = context.indexOf("\n\n", typesStart);
    const typesBytes = Buffer.byteLength(
        context.slice(typesStart, typesEnd > typesStart ? typesEnd : undefined),
        "utf8",
    );
    assert.ok(
        typesBytes > 130 && typesBytes <= 240,
        `expected expanded Turn-0 Types in (130, 240]B, got ${typesBytes}B`,
    );
    assert.match(context, /Tests: test\/enforcer\.test\.ts -> plexer test test\/enforcer\.test\.ts\b/);
    assert.doesNotMatch(context, /Tests: .* -- /, "Turn-0 Tests: must default to whole-file plexer test");
    assert.doesNotMatch(context, /\(or:|vitest run/);
});
