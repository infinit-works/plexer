/**
 * Non-root Codex CLI (`codex exec --json`) live benchmark runner.
 *
 * Isolates every run in a fresh `/var/tmp/live-<rand>/` copy with a sterile HOME
 * and `CODEX_HOME` (zero personal config/hooks/skills/MCPs), configures `none`,
 * `plexer`, or `codegraph`, verifies pre-run isolation, runs `codex exec --json`,
 * parses JSONL events + token usage, and computes transparent USD cost.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { codexHookEntries } from "../../src/hosts/hooks.js";
import { antigravityPluginRules } from "../../src/hosts/instructions.js";
import { CACHE } from "../corpus.js";
import {
    CODEGRAPH_INSTRUCTIONS,
    codegraphBinPath,
    linkHostToolchains,
    PRICING_TABLE_VERSION,
    parsePlexerEnvOverrides,
    resolvePackedPlexerPaths,
    shutdownBenchDaemon,
} from "./agy-runner.js";
import { OUTSIDE } from "./session.js";
import { packPlexer } from "./setups.js";
import { materializeRunDirect, prepareTaskDirect, runTestsDirect } from "./tasks.js";

const DEFAULT_MINUTES = 20;
const RUN_PREFIX = "/var/tmp/live-";

const BASE_INSTRUCTIONS = [
    "Make the requested change in this repository, then stop. Work only inside this directory. Nobody can answer questions, so use your judgment.",
].join("\n\n");

/** Published OpenAI / Codex per-1M-token USD pricing rates. */
export const CODEX_PRICING_USD_PER_M = {
    "gpt-5.4": { uncachedInput: 2.5, cacheRead: 0.25, output: 15.0 },
    "gpt-5.3-codex": { uncachedInput: 1.75, cacheRead: 0.175, output: 14.0 },
    "gpt-5.2-codex": { uncachedInput: 1.75, cacheRead: 0.175, output: 14.0 },
    "gpt-5.1-codex": { uncachedInput: 1.25, cacheRead: 0.125, output: 10.0 },
    "gpt-5-codex": { uncachedInput: 1.25, cacheRead: 0.125, output: 10.0 },
    "gpt-5": { uncachedInput: 1.25, cacheRead: 0.125, output: 10.0 },
    "gpt-5-mini": { uncachedInput: 0.25, cacheRead: 0.025, output: 2.0 },
    "gpt-5-nano": { uncachedInput: 0.05, cacheRead: 0.005, output: 0.4 },
    o3: { uncachedInput: 2.0, cacheRead: 0.5, output: 8.0 },
    "o4-mini": { uncachedInput: 1.1, cacheRead: 0.275, output: 4.4 },
};

const AUTH_OR_QUOTA_ERR_RE =
    /(?:\b429\b|rate[_ ]limit|insufficient_quota|invalid[_ ]api[_ ]key|authentication\s*(?:failed|required|error)|not\s*logged\s*in|OPENAI_API_KEY)/i;

const DRIFT_WARNING_RE =
    /(?:⚠\s*(?:contract break|stale):|\[plexer\]\s*(?:post-edit impact for|Verify these apparent contract mismatches|blast radius for|syntax guard:|ast guard\s*\())/i;

const PLEXER_LEAK_RE = /(?:\[plexer\]|plexer\/INDEX\.md|⚠\s*contract break:|⚠\s*stale:)/;

const CODEX_AUTH_FILES = ["auth.json", "credentials.json", ".credentials.json"];

function sanitizeSlug(value) {
    return String(value || "codex")
        .trim()
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "");
}

function roundUsd(value) {
    return Number((Number.isFinite(value) ? value : 0).toFixed(6));
}

function tomlStr(value) {
    return JSON.stringify(String(value));
}

/** True when `model` names an OpenAI / Codex CLI model ID. */
export function isCodexModel(model) {
    const text = String(model || "")
        .trim()
        .toLowerCase();
    return Boolean(
        text.startsWith("gpt-") ||
            text.startsWith("codex-") ||
            text.includes("-codex") ||
            /^o[134](?:$|[-.])/.test(text),
    );
}

/** Resolve published per-1M-token USD pricing for a Codex/OpenAI model ID. */
export function resolveCodexPricing(modelName = "gpt-5.3-codex") {
    const raw = String(modelName || "")
        .trim()
        .toLowerCase();
    const pick = (modelKey, unknownModel = false) => {
        const rates = CODEX_PRICING_USD_PER_M[modelKey];
        return {
            version: PRICING_TABLE_VERSION,
            modelKey,
            uncachedInput: rates.uncachedInput,
            cacheWrite: 0,
            cacheRead: rates.cacheRead,
            output: rates.output,
            thinkingBilledAsOutput: true,
            unknownModel,
        };
    };
    if (!raw) return pick("gpt-5.3-codex", true);
    if (CODEX_PRICING_USD_PER_M[raw]) return pick(raw, false);
    if (raw.includes("gpt-5.4")) return pick("gpt-5.4", false);
    if (raw.includes("gpt-5.3")) return pick("gpt-5.3-codex", false);
    if (raw.includes("gpt-5.2")) return pick("gpt-5.2-codex", false);
    if (raw.includes("mini") && raw.startsWith("gpt-5")) return pick("gpt-5-mini", false);
    if (raw.includes("nano") && raw.startsWith("gpt-5")) return pick("gpt-5-nano", false);
    if (raw.includes("gpt-5.1")) return pick("gpt-5.1-codex", false);
    if (raw.startsWith("gpt-5") || raw.includes("codex")) return pick("gpt-5-codex", false);
    if (raw.startsWith("o4-mini")) return pick("o4-mini", false);
    if (raw.startsWith("o3")) return pick("o3", false);
    return pick("gpt-5.3-codex", true);
}

/** Compute transparent USD API cost for a Codex CLI run (`tokens.input` is uncached input). */
export function computeCodexCostUsd({ tokens, model }) {
    const r = resolveCodexPricing(model);
    const input = Math.max(0, Number(tokens?.input) || 0);
    const cacheRead = Math.max(0, Number(tokens?.cacheRead) || 0);
    const output = Math.max(0, Number(tokens?.output) || 0);
    const usd = (input * r.uncachedInput + cacheRead * r.cacheRead + output * r.output) / 1_000_000;
    return { usd: roundUsd(usd), pricingRates: r };
}

/**
 * Create a sterile HOME and `CODEX_HOME` containing only auth files and host developer toolchains.
 * Never links personal `config.toml`, `hooks.json`, `AGENTS.md`, or `skills/`.
 */
export function createSterileCodexHome(
    slug = "run",
    {
        realHome = homedir(),
        realCodexHome = process.env.CODEX_HOME || join(realHome, ".codex"),
        tmpRoot = "/var/tmp",
        includePlexerShim = false,
    } = {},
) {
    const homeDir = mkdtempSync(join(tmpRoot, `plexer-live-codex-home-${sanitizeSlug(slug)}-`));
    const codexDir = join(homeDir, ".codex");
    mkdirSync(codexDir, { recursive: true });
    for (const rel of CODEX_AUTH_FILES) {
        const src = join(realCodexHome, rel);
        const dst = join(codexDir, rel);
        if (existsSync(src) && !existsSync(dst)) {
            try {
                symlinkSync(src, dst);
            } catch {
                // Ignore unsupported symlink race
            }
        }
    }
    const gitconfig = join(realHome, ".gitconfig");
    if (existsSync(gitconfig)) {
        try {
            symlinkSync(gitconfig, join(homeDir, ".gitconfig"));
        } catch {
            // Ignore
        }
    }
    const toolchainEnv = linkHostToolchains(homeDir, { realHome, includePlexerShim });
    return {
        homeDir,
        codexDir,
        toolchainEnv,
        cleanup() {
            rmSync(homeDir, { recursive: true, force: true });
        },
    };
}

/** Build the Codex `hooks.json` object using Plexer's canonical Codex hook definitions. */
export function buildPlexerCodexHooksJson(shimPath) {
    const hooks = {};
    for (const { event, entry } of codexHookEntries(shimPath)) {
        (hooks[event] ??= []).push(entry);
    }
    return { hooks };
}

/** Build sterile `$CODEX_HOME/config.toml` for the requested setup arm. */
export function buildCodexConfigToml({ setup, workDir = "", codegraphBin = codegraphBinPath() }) {
    const lines = ['approval_policy = "never"', 'sandbox_mode = "danger-full-access"', ""];
    if (setup === "plexer") {
        lines.push("[features]", "codex_hooks = true", "");
    } else if (setup === "codegraph") {
        lines.push(
            "[mcp_servers.codegraph]",
            `command = ${tomlStr(codegraphBin)}`,
            `args = ["serve", "--dir", ${tomlStr(workDir)}]`,
            "",
        );
    }
    return lines.join("\n");
}

function writeCodexHookShim(shimPath, { hookClientCjs, hookRunSh }) {
    mkdirSync(dirname(shimPath), { recursive: true });
    const runner = existsSync(hookRunSh)
        ? `exec "${hookRunSh}" "$@"`
        : `exec "${process.execPath}" "${hookClientCjs}" "$@"`;
    writeFileSync(shimPath, `#!/bin/sh\n${runner}\n`, "utf8");
    chmodSync(shimPath, 0o755);
}

/** Configure a single Codex benchmark arm (`none`, `plexer`, or `codegraph`) in `workDir` and `sterileHome`. */
export function configureCodexArm({
    setup,
    workDir,
    sterileHome,
    toolchainEnv = {},
    plexerEnv = {},
    packedPlexerPrefix = null,
    codegraphBin = null,
}) {
    const safePlexerEnv = parsePlexerEnvOverrides(plexerEnv);
    const t0 = Date.now();
    const { homeDir, codexDir } = sterileHome;
    const baseEnv = {
        ...process.env,
        ...toolchainEnv,
        ...sterileHome.toolchainEnv,
        HOME: homeDir,
        CODEX_HOME: codexDir,
        CODEX_PROJECT_DIR: workDir,
    };

    let sockPath = null;
    let resolvedPrefix = packedPlexerPrefix;
    const extraPath = [];
    const env = { ...baseEnv };
    const agentInstructions = [BASE_INSTRUCTIONS];

    if (setup === "plexer") {
        resolvedPrefix = resolvedPrefix ?? packPlexer();
        const { binDir, plexerBin, hookClientCjs, hookRunSh } = resolvePackedPlexerPaths(resolvedPrefix);
        extraPath.push(binDir);
        sockPath = `/var/tmp/px-codex-${randomBytes(5).toString("hex")}.sock`;
        env.PLEXER_DAEMON_SOCK = sockPath;
        Object.assign(env, safePlexerEnv);
        const shimPath = join(codexDir, "hooks", "plexer");
        writeCodexHookShim(shimPath, { hookClientCjs, hookRunSh });
        writeFileSync(
            join(codexDir, "hooks.json"),
            `${JSON.stringify(buildPlexerCodexHooksJson(shimPath), null, 2)}\n`,
            "utf8",
        );
        agentInstructions.push(antigravityPluginRules());
        const buildEnv = { ...env, PATH: `${extraPath.join(":")}:${env.PATH ?? ""}` };
        execFileSync(plexerBin, ["build", "--no-daemon"], {
            cwd: workDir,
            env: buildEnv,
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 180_000,
        });
    } else if (setup === "codegraph") {
        const bin = codegraphBin ?? codegraphBinPath();
        if (!existsSync(bin)) throw new Error(`codegraph binary not found at ${bin}`);
        extraPath.push(dirname(bin));
        env.CODEGRAPH_TELEMETRY = "0";
        env.DO_NOT_TRACK = "1";
        agentInstructions.push(CODEGRAPH_INSTRUCTIONS);
        const initEnv = { ...env, PATH: `${extraPath.join(":")}:${env.PATH ?? ""}` };
        execFileSync(bin, ["init"], {
            cwd: workDir,
            env: initEnv,
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 180_000,
        });
    }

    writeFileSync(
        join(codexDir, "config.toml"),
        buildCodexConfigToml({ setup, workDir, codegraphBin: codegraphBin ?? codegraphBinPath() }),
        "utf8",
    );
    writeFileSync(join(codexDir, "AGENTS.md"), `${agentInstructions.join("\n\n")}\n`, "utf8");
    if (extraPath.length) env.PATH = `${extraPath.join(":")}:${env.PATH ?? ""}`;

    const changed = execFileSync("git", ["status", "--short", "--untracked-files=no"], {
        cwd: workDir,
        encoding: "utf8",
    }).trim();

    return {
        env,
        sockPath,
        packedPlexerPrefix: resolvedPrefix,
        plexerEnv: safePlexerEnv,
        setupSeconds: (Date.now() - t0) / 1000,
        changed,
    };
}

/** Fail fast before spending API tokens if sterile Codex isolation was violated. */
export function verifyCodexIsolation({
    setup,
    workDir,
    sterileHomeDir,
    codexDir = join(sterileHomeDir, ".codex"),
    env,
}) {
    if (env.HOME !== sterileHomeDir) throw new Error(`Codex isolation breach: HOME=${env.HOME}`);
    if (env.CODEX_HOME !== codexDir) throw new Error(`Codex isolation breach: CODEX_HOME=${env.CODEX_HOME}`);
    if (!existsSync(join(codexDir, "config.toml"))) throw new Error("Codex config.toml missing");
    if (!existsSync(join(codexDir, "AGENTS.md"))) throw new Error("Codex AGENTS.md missing");
    const hasHooks = existsSync(join(codexDir, "hooks.json"));
    const hasPlexerDir = existsSync(join(workDir, ".plexer"));
    const hasCgDir = existsSync(join(workDir, ".codegraph"));
    if (setup === "none") {
        if (hasHooks || hasPlexerDir || hasCgDir) {
            throw new Error(`Codex none arm contaminated: hooks=${hasHooks} plexer=${hasPlexerDir} cg=${hasCgDir}`);
        }
    } else if (setup === "plexer") {
        if (!hasHooks || !hasPlexerDir || hasCgDir) {
            throw new Error(`Codex plexer arm invalid: hooks=${hasHooks} plexer=${hasPlexerDir} cg=${hasCgDir}`);
        }
    } else if (setup === "codegraph") {
        if (hasHooks || hasPlexerDir || !hasCgDir) {
            throw new Error(`Codex codegraph arm invalid: hooks=${hasHooks} plexer=${hasPlexerDir} cg=${hasCgDir}`);
        }
    }
}

/** Build `codex exec --json` CLI arguments for one benchmark run. */
export function buildCodexCliArgs({ model, effort = "high", workDir, prompt }) {
    const args = ["exec", "--json", "--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check"];
    if (model) args.push("--model", model);
    if (effort) args.push("-c", `model_reasoning_effort=${effort}`);
    if (workDir) args.push("-C", workDir);
    args.push(prompt);
    return args;
}

function isToolUseEvent(setup, item) {
    if (setup === "plexer") {
        if (item.type === "command_execution" && /\bplexer\b/.test(item.command ?? "")) return true;
        if (item.type === "mcp_tool_call" && /plexer/i.test(`${item.server ?? ""} ${item.tool ?? ""}`)) return true;
    } else if (setup === "codegraph") {
        if (item.type === "command_execution" && /\bcodegraph\b/.test(item.command ?? "")) return true;
        if (item.type === "mcp_tool_call" && /codegraph/i.test(`${item.server ?? ""} ${item.tool ?? ""}`)) return true;
    }
    return false;
}

function inspectEventTextForSignals(text, state, setup) {
    if (!text) return;
    if (DRIFT_WARNING_RE.test(text)) state.driftWarnings += 1;
    if (text.includes("[plexer]")) {
        state.notes += 1;
        state.noteBytes += Buffer.byteLength(text, "utf8");
    }
    if (setup !== "plexer" && PLEXER_LEAK_RE.test(text)) state.leakDetected = true;
    const outMatch = OUTSIDE.exec(text);
    if (outMatch && !state.outside.includes(outMatch[0])) state.outside.push(outMatch[0]);
}

/** Parse `codex exec --json` NDJSON output into normalized session telemetry & USD cost. */
export function parseCodexJsonl(stdout, { setup = "none", model = "gpt-5.3-codex", stderr = "", exitCode = 0 } = {}) {
    const tokens = { input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 };
    const state = {
        threadId: null,
        turns: 0,
        calls: 0,
        toolUses: 0,
        notes: 0,
        noteBytes: 0,
        driftWarnings: 0,
        leakDetected: false,
        outside: [],
        hasResult: false,
        isError: false,
        authOrQuotaError: null,
    };

    for (const rawLine of String(stdout || "").split("\n")) {
        const line = rawLine.trim();
        if (!line.startsWith("{")) continue;
        let ev;
        try {
            ev = JSON.parse(line);
        } catch {
            continue;
        }
        if (ev.type === "thread.started" && ev.thread_id) {
            state.threadId = ev.thread_id;
        } else if (ev.type === "turn.completed") {
            state.turns += 1;
            state.hasResult = true;
            const u = ev.usage ?? {};
            const totalIn = Math.max(0, Number(u.input_tokens) || 0);
            const cachedIn = Math.min(totalIn, Math.max(0, Number(u.cached_input_tokens) || 0));
            tokens.input += totalIn - cachedIn;
            tokens.cacheRead += cachedIn;
            tokens.output += Math.max(0, Number(u.output_tokens) || 0);
        } else if (ev.type === "turn.failed" || ev.type === "error") {
            state.isError = true;
            const msg = ev.error?.message ?? ev.message ?? "";
            if (AUTH_OR_QUOTA_ERR_RE.test(msg)) state.authOrQuotaError ??= msg.slice(0, 200);
        } else if (ev.type === "item.completed" && ev.item) {
            const item = ev.item;
            if (item.type === "command_execution" || item.type === "mcp_tool_call" || item.type === "file_change") {
                state.calls += 1;
                if (isToolUseEvent(setup, item)) state.toolUses += 1;
            }
            const outText = [
                item.command,
                item.aggregated_output,
                item.output,
                item.text,
                typeof item.result === "string" ? item.result : JSON.stringify(item.result ?? ""),
            ]
                .filter(Boolean)
                .join("\n");
            inspectEventTextForSignals(outText, state, setup);
        }
    }

    if (AUTH_OR_QUOTA_ERR_RE.test(stderr)) {
        state.authOrQuotaError ??= stderr.trim().slice(0, 200);
    }
    if (exitCode !== 0 && !state.hasResult) state.isError = true;
    const { usd, pricingRates } = computeCodexCostUsd({ tokens, model });
    return { ...state, tokens, usd, pricingRates };
}

function runCodexProcess({ args, workDir, env, timeoutMs, bin = "codex" }) {
    return new Promise((resolveDone) => {
        const startedAt = Date.now();
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let killTimer = null;

        const child = spawn(bin, args, { cwd: workDir, env, stdio: ["ignore", "pipe", "pipe"] });
        const timer = setTimeout(() => {
            timedOut = true;
            try {
                child.kill("SIGTERM");
            } catch {
                // Ignore
            }
            killTimer = setTimeout(() => {
                try {
                    child.kill("SIGKILL");
                } catch {
                    // Ignore
                }
            }, 5_000);
            killTimer.unref?.();
        }, timeoutMs);
        timer.unref?.();

        child.stdout.setEncoding("utf8").on("data", (chunk) => {
            stdout += chunk;
        });
        child.stderr.setEncoding("utf8").on("data", (chunk) => {
            stderr += chunk;
        });
        child.on("error", (err) => {
            clearTimeout(timer);
            if (killTimer) clearTimeout(killTimer);
            resolveDone({
                exitCode: 127,
                stdout,
                stderr: `${stderr}\nspawn error: ${err.message}`,
                timedOut,
                wallMs: Date.now() - startedAt,
            });
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            if (killTimer) clearTimeout(killTimer);
            resolveDone({
                exitCode: code ?? 1,
                stdout,
                stderr,
                timedOut,
                wallMs: Date.now() - startedAt,
            });
        });
    });
}

/** Run one non-root Codex CLI dry check for a task and setup (no API call). */
export async function dryRunCodex(task, setup, { checkTests = true, plexerEnv = {} } = {}) {
    const safePlexerEnv = parsePlexerEnvOverrides(plexerEnv);
    await prepareTaskDirect(task);
    const runDir = mkdtempSync(RUN_PREFIX);
    const sterileHome = createSterileCodexHome(`${task.project}-${setup}`, {
        tmpRoot: "/var/tmp",
        includePlexerShim: setup === "plexer",
    });
    let sockPath = null;
    try {
        const { workDir, env: toolchainEnv } = materializeRunDirect(task, runDir);
        const configured = configureCodexArm({
            setup,
            workDir,
            sterileHome,
            toolchainEnv,
            plexerEnv: safePlexerEnv,
        });
        sockPath = configured.sockPath;
        verifyCodexIsolation({
            setup,
            workDir,
            sterileHomeDir: sterileHome.homeDir,
            codexDir: sterileHome.codexDir,
            env: configured.env,
        });

        let before = { passed: false, output: "" };
        let after = { passed: true, output: "" };
        if (checkTests) {
            before = await runTestsDirect(task, workDir, { solved: false, env: toolchainEnv, runDir });
            after = await runTestsDirect(task, workDir, { solved: true, env: toolchainEnv, runDir });
        }
        const ok = (!checkTests || (!before.passed && after.passed)) && !configured.changed;
        return {
            ok,
            setupSeconds: configured.setupSeconds,
            changed: configured.changed,
            beforePassed: before.passed,
            afterPassed: after.passed,
            beforeTail: before.output.slice(-600),
            afterTail: after.output.slice(-600),
        };
    } finally {
        await shutdownBenchDaemon(sockPath);
        sterileHome.cleanup();
        rmSync(runDir, { recursive: true, force: true });
    }
}

/** Run one live Codex CLI session on one task with one setup, then grade via the project's tests. */
export async function solveCodex({
    task,
    setup,
    model = "gpt-5.3-codex",
    effort = "high",
    minutes = DEFAULT_MINUTES,
    plexerEnv = {},
    codexBin = "codex",
}) {
    const safePlexerEnv = parsePlexerEnvOverrides(plexerEnv);
    await prepareTaskDirect(task);
    const runDir = mkdtempSync(RUN_PREFIX);
    const sterileHome = createSterileCodexHome(`${task.project}-${task.commit.slice(0, 8)}-${setup}`, {
        tmpRoot: "/var/tmp",
        includePlexerShim: setup === "plexer",
    });
    let sockPath = null;
    try {
        const { workDir, env: toolchainEnv } = materializeRunDirect(task, runDir);
        const configured = configureCodexArm({
            setup,
            workDir,
            sterileHome,
            toolchainEnv,
            plexerEnv: safePlexerEnv,
        });
        sockPath = configured.sockPath;
        verifyCodexIsolation({
            setup,
            workDir,
            sterileHomeDir: sterileHome.homeDir,
            codexDir: sterileHome.codexDir,
            env: configured.env,
        });

        const args = buildCodexCliArgs({ model, effort, workDir, prompt: task.request });
        const proc = await runCodexProcess({
            args,
            workDir,
            env: configured.env,
            timeoutMs: minutes * 60_000,
            bin: codexBin,
        });
        const parsed = parseCodexJsonl(proc.stdout, {
            setup,
            model,
            stderr: proc.stderr,
            exitCode: proc.exitCode,
        });

        let diffStdout = "";
        try {
            execFileSync("git", ["add", "-AN"], { cwd: workDir, stdio: "ignore" });
            diffStdout = execFileSync("git", ["diff", readFileSync(join(workDir, ".git", "start"), "utf8").trim()], {
                cwd: workDir,
                encoding: "utf8",
                maxBuffer: 1 << 26,
                stdio: ["ignore", "pipe", "ignore"],
            });
        } catch {
            // Keep empty diff on git failure
        }

        const { passed, output } = await runTestsDirect(task, workDir, {
            solved: false,
            env: toolchainEnv,
            runDir,
        });

        const sessionName = `${task.project}-${task.commit.slice(0, 8)}-${setup}-${sanitizeSlug(model)}`;
        const logsDir = join(CACHE, "live", "sessions");
        mkdirSync(logsDir, { recursive: true });
        writeFileSync(join(logsDir, `${sessionName}.jsonl`), proc.stdout);
        writeFileSync(join(logsDir, `${sessionName}.txt`), `${diffStdout}\n${output}\n${proc.stderr}`);

        const technical =
            !proc.timedOut &&
            Boolean(
                parsed.authOrQuotaError ||
                    parsed.isError ||
                    proc.exitCode !== 0 ||
                    (!parsed.hasResult && parsed.tokens.output === 0),
            );

        const row = {
            project: task.project,
            commit: task.commit,
            setup,
            agent: "codex",
            model,
            effort,
            threadId: parsed.threadId,
            technical,
            passed,
            timedOut: proc.timedOut,
            leakDetected: parsed.leakDetected,
            usd: parsed.usd,
            pricingRates: parsed.pricingRates,
            tokens: parsed.tokens,
            turns: parsed.turns,
            seconds: Math.round(proc.wallMs / 1000),
            calls: parsed.calls,
            toolUses: parsed.toolUses,
            notes: parsed.notes,
            noteBytes: parsed.noteBytes,
            driftWarnings: parsed.driftWarnings,
            plexerEnv: configured.plexerEnv,
            setupSeconds: Math.round(configured.setupSeconds * 10) / 10,
            outside: parsed.outside,
            ...(parsed.authOrQuotaError ? { errorReason: parsed.authOrQuotaError } : {}),
        };
        return { row, planUsed: 0 };
    } finally {
        await shutdownBenchDaemon(sockPath);
        sterileHome.cleanup();
        rmSync(runDir, { recursive: true, force: true });
    }
}
