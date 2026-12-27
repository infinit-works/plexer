import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";
import { buildGraph } from "../../src/graph/build.js";
import { handleAgyPreInvocation } from "../../src/hooks/engine/agy-prompt.js";
import { dispatchHostEvent } from "../../src/hooks/dispatch.js";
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
    test("a prompt that names no code gets places without source", async (t) => {
        const context = contextOf(
            await (await makeRepo(t, PARCELS)).prompt("the customs tariff for a country comes out too low"),
        );
        assert.match(context, /Places, best first:\nsrc\/tariff\.js\n {2}1-3 {2}customsTariff/);
        assert.doesNotMatch(context, /```/);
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
    test("a command before the request does not hide it", async (t) => {
        assert.match(
            contextOf(await (await makeRepo(t, PARCELS)).prompt("/plan round up in `weighParcel`")),
            /weighParcel/,
        );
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
