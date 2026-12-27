import "../helpers/surface-helpers.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { buildGraph } from "../../src/graph/build.js";
import { handleHostPostTool, handleHostStopHook } from "../../src/hooks/engine/post-tool.js";

const PKG_ROOT = resolve(import.meta.dirname, "..", "..");
const _HOOK_RUNNER = join(PKG_ROOT, "bin", "plexer-hook-run.sh");

async function withTmpRepo(prefix, files, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try {
        for (const [rel, content] of Object.entries(files)) {
            const full = join(dir, rel);
            mkdirSync(dirname(full), { recursive: true });
            writeFileSync(full, content, "utf8");
        }
        return await fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

describe("v4.8 Cost, Wall-Time & Anti-Drift Optimizations", () => {
    it("surfaces concrete runtime drift inline on PostToolUse and blocks Stop for guarded-default dynamic_load breaks", async () => {
        await withTmpRepo(
            "plexer-v48-drift-",
            {
                "src/plugins/tax_plugin.js": [
                    "export function computeTax(amount) { return Math.round(amount * 0.08); }",
                    "export default function handleEntry(entry) { return { tax: computeTax(entry.subtotal) }; }",
                    "",
                ].join("\n"),
                "src/loader.js": [
                    'import { readdirSync } from "node:fs";',
                    "export async function runPlugins(entry) {",
                    "    const out = [];",
                    '    for (const f of readdirSync(new URL("./plugins", import.meta.url))) {',
                    "        const mod = await import(new URL(`./plugins/${f}`, import.meta.url).href);",
                    "        out.push(mod.default(entry));",
                    "    }",
                    "    return out;",
                    "}",
                    "",
                ].join("\n"),
            },
            async (dir) => {
                await buildGraph(dir);
                const pluginPath = join(dir, "src/plugins/tax_plugin.js");
                const before = [
                    "export function computeTax(amount) { return Math.round(amount * 0.08); }",
                    "export default function handleEntry(entry) { return { tax: computeTax(entry.subtotal) }; }",
                ].join("\n");
                const after = [
                    "export function computeTax(amount, opts = {}) {",
                    '    if (!opts?.roundingMode) throw new Error("missing roundingMode");',
                    "    return Math.round(amount * 0.08);",
                    "}",
                    "export default function handleEntry(entry, opts = {}) {",
                    '    if (!opts?.roundingMode) throw new Error("missing roundingMode");',
                    "    return { tax: computeTax(entry.subtotal, opts) };",
                    "}",
                ].join("\n");
                writeFileSync(pluginPath, `${after}\n`, "utf8");
                const patch = `*** Begin Patch\n*** Update File: src/plugins/tax_plugin.js\n@@\n${before
                    .split("\n")
                    .map((l) => `-${l}`)
                    .join("\n")}\n${after
                    .split("\n")
                    .map((l) => `+${l}`)
                    .join("\n")}\n*** End Patch`;
                const store = new Map();
                const opts = { captureStdout: true, sessionStore: store, envFlags: { noDaemon: true } };
                const postRaw = handleHostPostTool(
                    "codex",
                    {
                        cwd: dir,
                        session_id: "v48-s1",
                        turn_id: "t1",
                        tool_name: "apply_patch",
                        tool_input: { input: patch },
                    },
                    opts,
                );
                const postCtx = JSON.parse(postRaw)?.hookSpecificOutput?.additionalContext || "";
                assert.match(postCtx, /⚠ contract break: handleEntry needs `opts` -> src\/loader\.js:L6/);

                const stopRaw = handleHostStopHook(
                    {
                        cwd: dir,
                        session_id: "v48-s1",
                        turn_id: "t1",
                        hook_event_name: "Stop",
                        stop_hook_active: false,
                    },
                    opts,
                );
                const stopObj = JSON.parse(stopRaw);
                assert.equal(stopObj.decision, "block");
                assert.match(stopObj.reason, /src\/loader\.js/);
            },
        );
    });
});
