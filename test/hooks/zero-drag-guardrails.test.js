import '../helpers/surface-helpers.js';
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph } from "../../src/index.js";
import { handleAgyPreInvocation } from "../../src/hooks/engine/turn0.js";
import {
    detectPromptIntent,
    isConversationalOrMetaSlashPrompt,
    isGreenfieldNewFilePrompt,
    shouldSuppressLowRoiTurn0,
} from "../../src/hooks/prompt/intent.js";

function makeTinyIndexedRepo(fileCount = 3) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-zero-drag-"));
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "tiny-app", type: "module" }));
    writeFileSync(
        join(dir, "src", "tax.js"),
        [
            "/** Calculate invoice regional tax rate. */",
            "export function calcRegionalTax(subtotal, rate) {",
            "    return subtotal * rate;",
            "}",
            "export function calcNetTotal(subtotal, rate) {",
            "    return subtotal + calcRegionalTax(subtotal, rate);",
            "}",
            "",
        ].join("\n"),
    );
    for (let i = 1; i < fileCount; i++) {
        writeFileSync(
            join(dir, "src", `helper${i}.js`),
            `import { calcRegionalTax } from "./tax.js";\nexport function runHelper${i}(v) { return calcRegionalTax(v, 0.1); }\n`,
        );
    }
    return dir;
}

describe("Low-End Zero-Drag Turn-0 Guardrails", () => {
    it("emits 0 B and suppresses pending plan-handoff on pure conversational /grill-me and /compact slash prompts", async () => {
        assert.equal(
            isConversationalOrMetaSlashPrompt("/grill-me i want to ensure the benchmarks show both best potential and worst-case floor"),
            true,
        );
        assert.equal(isConversationalOrMetaSlashPrompt("/compact"), true);
        assert.equal(isConversationalOrMetaSlashPrompt("/btw what is the release cadence"), true);
        // /plan and code-referencing prompts must NOT be suppressed as conversational meta
        assert.equal(isConversationalOrMetaSlashPrompt("/plan trace how calcRegionalTax computes VAT"), false);
        assert.equal(isConversationalOrMetaSlashPrompt("/grill-me review `calcRegionalTax` in src/tax.js"), false);

        const dir = makeTinyIndexedRepo(16);
        try {
            await buildGraph(dir, { graphOnly: true });
            const store = new Map();
            store.set("zd-grill-1", {
                pendingPlanText: "Update src/tax.js calcRegionalTax to support zero-rate tiers.",
                pendingPlanWorkspaceDirs: [dir],
                pendingPlanAwaitApproval: false,
            });
            const raw = await handleAgyPreInvocation({
                conversationId: "zd-grill-1",
                cwd: dir,
                workspacePaths: [dir],
                prompt: "/grill-me i want to align on benchmark reporting and chart layout",
                modelName: "frontier-a-high",
            }, { captureStdout: true, sessionStore: store, envFlags: { disableHooks: false } });
            const parsed = JSON.parse(raw || "{}");
            const msg = parsed?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
            assert.equal(Buffer.byteLength(msg, "utf8"), 0, `expected 0 B on /grill-me, got: ${msg}`);

            const compactRaw = await handleAgyPreInvocation({
                conversationId: "zd-compact-1",
                cwd: dir,
                workspacePaths: [dir],
                prompt: "/compact summarize our session",
                modelName: "frontier-a-high",
            }, { captureStdout: true, sessionStore: new Map(), envFlags: { disableHooks: false } });
            const compactMsg = JSON.parse(compactRaw || "{}")?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
            assert.equal(Buffer.byteLength(compactMsg, "utf8"), 0, `expected 0 B on /compact, got: ${compactMsg}`);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("emits 0 B on pure greenfield standalone new-file prompts while preserving integration prompts", async () => {
        assert.equal(
            isGreenfieldNewFilePrompt("Create a brand-new standalone utility module for formatting CSV headers from scratch"),
            true,
        );
        assert.equal(
            isGreenfieldNewFilePrompt("Write a new standalone helper script to validate ISO dates"),
            true,
        );
        assert.equal(
            isGreenfieldNewFilePrompt("Add a new helper function to src/tax.js and update existing callers"),
            false,
        );

        const dir = makeTinyIndexedRepo(16);
        try {
            await buildGraph(dir, { graphOnly: true });
            const raw = await handleAgyPreInvocation({
                conversationId: "zd-green-1",
                cwd: dir,
                workspacePaths: [dir],
                prompt: "Create a brand-new standalone utility module for formatting CSV headers from scratch.",
                modelName: "frontier-a-high",
            }, { captureStdout: true, sessionStore: new Map(), envFlags: { disableHooks: false } });
            const msg = JSON.parse(raw || "{}")?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
            assert.equal(Buffer.byteLength(msg, "utf8"), 0, `expected 0 B on greenfield prompt, got: ${msg}`);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("auto-quiets Turn-0 (0 B) on tiny <15 code-file repos unless explicitly naming a file/symbol or asking for callers", async () => {
        assert.equal(
            shouldSuppressLowRoiTurn0(
                "how does invoice billing calculate tax",
                { confidenceTier: "high", coverage: 0.7, coverageStrong: 0.4, repoCodeFileCount: 6, hits: [] },
                { repoCodeFileCount: 6 },
            ),
            true,
        );
        assert.equal(
            shouldSuppressLowRoiTurn0(
                "who calls calcRegionalTax",
                { confidenceTier: "high", coverage: 0.7, coverageStrong: 0.4, wantsCallSites: true, repoCodeFileCount: 6, hits: [] },
                { repoCodeFileCount: 6 },
            ),
            false,
        );

        const dir = makeTinyIndexedRepo(4);
        try {
            await buildGraph(dir, { graphOnly: true });
            // 1. Generic unnamed prompt on 4-file repo -> 0 B
            const rawQuiet = await handleAgyPreInvocation({
                conversationId: "zd-tiny-quiet",
                cwd: dir,
                workspacePaths: [dir],
                prompt: "how does regional tax calculation work in this project",
                modelName: "frontier-a-high",
            }, { captureStdout: true, sessionStore: new Map(), envFlags: { disableHooks: false } });
            const quietMsg = JSON.parse(rawQuiet || "{}")?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
            assert.equal(Buffer.byteLength(quietMsg, "utf8"), 0, `expected 0 B on tiny repo generic prompt, got: ${quietMsg}`);

            // 2. Explicitly named symbol on 4-file repo -> still inlines complete body!
            const rawNamed = await handleAgyPreInvocation({
                conversationId: "zd-tiny-named",
                cwd: dir,
                workspacePaths: [dir],
                prompt: "Update `calcRegionalTax` in `src/tax.js` to clamp negative rates",
                modelName: "frontier-a-high",
            }, { captureStdout: true, sessionStore: new Map(), envFlags: { disableHooks: false } });
            const namedMsg = JSON.parse(rawNamed || "{}")?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
            assert.match(namedMsg, /calcRegionalTax/, "explicitly named symbol on tiny repo must still surface");
            assert.match(namedMsg, /\(complete\)/, "complete <=60L explicit symbol on tiny repo must inline");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("an explicit read-only request overrides edit intent", () => {
        const intent = detectPromptIntent("We plan to change the signature of `validate_fencing_token`. Map all callers and blast radius. Do not edit any files.");
        assert.equal(intent.editEnvelope, false);
        assert.equal(intent.wantsCallSites, true);
    });

    for (const [name, prompt, suppressed] of [
        ["a README typo gets no context", "Fix the typo `comit` -> `commit` in `README.md`. Do not modify any code files.", true],
        ["a config value change gets no context", "Update `config/defaults.json` to change `settlementCutoffHourUtc` from 21 to 22.", true],
        ["a code fix still gets context", "Fix fee rounding bug in `src/clearing/fee-engine.js`.", false],
    ]) {
        it(`${name} when the file is named exactly`, () => {
            const retrieval = { isEditPrompt: true, confidenceTier: "high", hits: [] };
            assert.equal(shouldSuppressLowRoiTurn0(prompt, retrieval, { hasPinned: true, hasExplicitPathMatch: true }), suppressed);
        });
    }
});
