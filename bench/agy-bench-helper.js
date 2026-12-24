import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const BASE_AGY_MODELS = {
    "frontier-a-low": { model: "frontier-a-low", effort: "low" },
    "frontier-a-medium": { model: "frontier-a-medium", effort: "medium" },
    "frontier-a-high": { model: "frontier-a-high", effort: "high" },
    "frontier-a-xhigh": { model: "frontier-a-xhigh", effort: "xhigh" },
    "frontier-d-low": { model: "frontier-d-low", effort: "low" },
    "frontier-d-medium": { model: "frontier-d-medium", effort: "medium" },
    "frontier-d-high": { model: "frontier-d-high", effort: "high" },
    "frontier-b-low": { model: "frontier-b-low", effort: "low" },
    "frontier-b-medium": { model: "frontier-b-medium", effort: "medium" },
    "frontier-b-high": { model: "frontier-b-high", effort: "high" },
    "frontier-b-xhigh": { model: "frontier-b-xhigh", effort: "xhigh" },
    "frontier-c-low": { model: "frontier-c-low", effort: "low" },
    "frontier-c-medium": { model: "frontier-c-medium", effort: "medium" },
    "frontier-c-high": { model: "frontier-c-high", effort: "high" },
    "frontier-c-xhigh": { model: "frontier-c-xhigh", effort: "xhigh" },
    sonnet: { model: "claude-sonnet-5-5-medium", effort: "medium" },
    "sonnet-agy": { model: "claude-sonnet-5-5-medium", effort: "medium" },
    "sonnet-5-5": { model: "claude-sonnet-5-5-high", effort: "high" },
    "sonnet-5-5-high": { model: "claude-sonnet-5-5-high", effort: "high" },
    "claude-sonnet-5-5-high": { model: "claude-sonnet-5-5-high", effort: "high" },
    "claude-sonnet-5-5-medium": { model: "claude-sonnet-5-5-medium", effort: "medium" },
    opus: { model: "claude-opus-5-5-medium", effort: "medium" },
    "opus-agy": { model: "claude-opus-5-5-medium", effort: "medium" },
    "opus-5-5": { model: "claude-opus-5-5-high", effort: "high" },
    "opus-5-5-high": { model: "claude-opus-5-5-high", effort: "high" },
    "claude-opus-5-5-high": { model: "claude-opus-5-5-high", effort: "high" },
    "claude-opus-5-5-medium": { model: "claude-opus-5-5-medium", effort: "medium" },
    "orch-frontier-a-c-high": {
        model: "orchestrator-frontier-a",
        effort: null,
        isOrchestrator: true,
        orchestrator: {
            planner: "frontier-a-high",
            executor: "frontier-c-high",
        },
    },
    "orch-frontier-a-b-high": {
        model: "orchestrator-frontier-a",
        effort: null,
        isOrchestrator: true,
        orchestrator: {
            planner: "frontier-a-high",
            executor: "frontier-b-high",
        },
    },
    "orch-frontier-a-high": {
        model: "orchestrator-frontier-a",
        effort: null,
        isOrchestrator: true,
        orchestrator: {
            planner: "frontier-a-high",
            executor: "frontier-b-high",
        },
    },
    "orch-frontier-a": {
        model: "orchestrator-frontier-a",
        effort: null,
        isOrchestrator: true,
        orchestrator: {
            planner: "frontier-a-high",
            executor: "frontier-b-high",
        },
    },
    "orch-frontier-a-high-b-xhigh": {
        model: "orchestrator-frontier-a",
        effort: null,
        isOrchestrator: true,
        orchestrator: {
            planner: "frontier-a-high",
            executor: "frontier-b-xhigh",
        },
    },
    "orch-frontier-a-h-b-xh": {
        model: "orchestrator-frontier-a",
        effort: null,
        isOrchestrator: true,
        orchestrator: {
            planner: "frontier-a-high",
            executor: "frontier-b-xhigh",
        },
    },
    "orch-frontier-a-b-xhigh": {
        model: "orchestrator-frontier-a",
        effort: null,
        isOrchestrator: true,
        orchestrator: {
            planner: "frontier-a-xhigh",
            executor: "frontier-b-xhigh",
        },
    },
    "orch-frontier-a-xhigh": {
        model: "orchestrator-frontier-a",
        effort: null,
        isOrchestrator: true,
        orchestrator: {
            planner: "frontier-a-xhigh",
            executor: "frontier-b-xhigh",
        },
    },
};

let cachedModelMapRaw = null;
let cachedModelMap = null;

/**
 * Parse optional runtime model map from `PLEXER_BENCH_MODEL_MAP` (JSON object).
 * Maps anonymized public aliases (e.g. `frontier-a-high`) to local provider CLI
 * identifiers at spawn time and reverses them when recording transcripts or pricing.
 * Values may be either a string or `{ cli: string, aliases?: string[] }`.
 */
export function parseRuntimeModelMap(env = process.env) {
    const raw = typeof env?.PLEXER_BENCH_MODEL_MAP === "string" ? env.PLEXER_BENCH_MODEL_MAP.trim() : "";
    if (!raw) return { forward: new Map(), reverseExact: new Map(), reverseSubstr: [] };
    if (env === process.env && raw === cachedModelMapRaw && cachedModelMap) return cachedModelMap;
    const forward = new Map();
    const reverseExact = new Map();
    const reverseSubstr = [];
    try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            for (const [canonical, entry] of Object.entries(parsed)) {
                const key = String(canonical || "").trim();
                if (!key) continue;
                let cli = null;
                const aliases = [];
                if (typeof entry === "string" && entry.trim()) {
                    cli = entry.trim();
                    aliases.push(cli);
                } else if (entry && typeof entry === "object") {
                    if (typeof entry.cli === "string" && entry.cli.trim()) {
                        cli = entry.cli.trim();
                        aliases.push(cli);
                    }
                    if (Array.isArray(entry.aliases)) {
                        for (const a of entry.aliases) {
                            if (typeof a === "string" && a.trim()) aliases.push(a.trim());
                        }
                    }
                }
                if (cli) forward.set(key.toLowerCase(), cli);
                for (const a of aliases) {
                    const low = a.toLowerCase();
                    if (!reverseExact.has(low)) reverseExact.set(low, key);
                    reverseSubstr.push([low, key]);
                }
            }
        }
    } catch {
        // Ignore malformed env JSON and fall back to pass-through
    }
    reverseSubstr.sort((a, b) => b[0].length - a[0].length);
    const built = { forward, reverseExact, reverseSubstr };
    if (env === process.env) {
        cachedModelMapRaw = raw;
        cachedModelMap = built;
    }
    return built;
}

export function resolveProviderModelId(aliasOrModel, env = process.env) {
    const s = String(aliasOrModel || "").trim();
    if (!s) return s;
    const { forward } = parseRuntimeModelMap(env);
    return forward.get(s.toLowerCase()) || s;
}

export function anonymizeProviderModelId(rawModel, env = process.env) {
    const s = String(rawModel || "").trim();
    if (!s) return s;
    const { reverseExact, reverseSubstr } = parseRuntimeModelMap(env);
    const low = s.toLowerCase();
    const exact = reverseExact.get(low);
    if (exact) return exact;
    for (const [needle, canonical] of reverseSubstr) {
        if (needle.length >= 4 && low.includes(needle)) return canonical;
    }
    return s;
}

function sanitizeSlug(s) {
    return String(s || "")
        .trim()
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "");
}

function resolveOrchestratorWrapper(planner) {
    const p = String(planner || "").toLowerCase();
    if (p.includes("frontier-d")) return "gemini-pro-orchestrator";
    return "orchestrator-frontier-a";
}

export function normalizeAgyModelAlias(raw = "sonnet") {
    const s = String(raw || "sonnet").trim();
    if (s === "orch-frontier-a-c-high") {
        return "orch-frontier-a-c-high";
    }
    if (s === "orch-frontier-a" || s === "orch-frontier-a-high" || s === "orch-frontier-a-b-high") {
        return "orch-frontier-a-b-high";
    }
    if (s === "orch-frontier-a-h-b-xh" || s === "orch-frontier-a-high-b-xhigh") {
        return "orch-frontier-a-high-b-xhigh";
    }
    if (s === "orch-frontier-a-xhigh" || s === "orch-frontier-a-b-xhigh") {
        return "orch-frontier-a-b-xhigh";
    }
    if (s === "opus-5-5" || s === "opus-5-5-high" || s === "claude-opus-5-5-high") {
        return "opus-5-5-high";
    }
    if (s === "sonnet-5-5" || s === "sonnet-5-5-high" || s === "claude-sonnet-5-5-high") {
        return "sonnet-5-5-high";
    }
    if (s.startsWith("orch:")) {
        const [, planner, executor] = s.split(":");
        return `orch-${sanitizeSlug(planner || "planner")}-${sanitizeSlug(executor || "executor")}`;
    }
    return s.startsWith("orch-") ||
        s.startsWith("frontier-a") ||
        s.startsWith("frontier-b") ||
        s.startsWith("frontier-c") ||
        s.startsWith("frontier-d") ||
        s.startsWith("gemini-") ||
        s.endsWith("-agy")
        ? s
        : s.replace(/^claude-/, "").replace(/-5-5$/, "");
}

export function isAgyModelAlias(mArg, env = process.env) {
    if (env?.FORCE_CLAUDE_CLI === "1") return false;
    const s = String(mArg || "");
    return Boolean(
        env?.FORCE_AGY_CLI === "1" ||
            s.startsWith("orch-") ||
            s.startsWith("orch:") ||
            s.startsWith("frontier-a") ||
            s.startsWith("frontier-b") ||
            s.startsWith("frontier-c") ||
            s.startsWith("frontier-d") ||
            s.startsWith("gemini-") ||
            s.endsWith("-agy")
    );
}

export function resolveAgyModelConfig(rawAlias = "frontier-b-medium", defaultEffort = "medium") {
    const raw = String(rawAlias || "frontier-b-medium").trim();
    if (raw.startsWith("orch:")) {
        const parts = raw.split(":");
        const planner = (parts[1] || "frontier-a-high").trim();
        const executor = (parts[2] || "frontier-b-high").trim();
        const resolvedPlanner = BASE_AGY_MODELS[planner]?.model || planner;
        const resolvedExecutor = BASE_AGY_MODELS[executor]?.model || executor;
        return {
            canonicalAlias: normalizeAgyModelAlias(raw),
            model: resolveOrchestratorWrapper(resolvedPlanner),
            effort: null,
            isOrchestrator: true,
            orchestrator: {
                planner: resolvedPlanner,
                executor: resolvedExecutor,
            },
        };
    }
    const canonicalAlias = normalizeAgyModelAlias(raw);
    const hit = BASE_AGY_MODELS[raw] || BASE_AGY_MODELS[canonicalAlias];
    if (hit) {
        return {
            canonicalAlias,
            model: hit.model,
            effort: hit.effort ?? null,
            isOrchestrator: Boolean(hit.isOrchestrator),
            orchestrator: hit.orchestrator ? { ...hit.orchestrator } : null,
        };
    }
    if (raw.startsWith("gemini-pro-orchestrator")) {
        return {
            canonicalAlias,
            model: raw,
            effort: null,
            isOrchestrator: true,
            orchestrator: null,
        };
    }
    return {
        canonicalAlias,
        model: raw,
        effort: defaultEffort,
        isOrchestrator: false,
        orchestrator: null,
    };
}

/**
 * Create an isolated temporary HOME for Orchestrator benchmark runs (where `--agent` cannot
 * be passed without disabling dual-model Orchestrator mode). Only auth & CLI transcript storage
 * are symlinked; `.gemini/config` and `.gemini/skills` stay empty so zero personal plugins,
 * rules, skills, or MCP servers load.
 */
const HOST_TOOLCHAIN_REL_PATHS = [
    ".rokit",
    ".cargo",
    ".rustup",
    "go",
    ".nvm",
    ".pyenv",
    ".volta",
    ".bun",
    ".deno",
    ".rbenv",
    ".npm",
    ".pnpm-store",
    join(".local", "bin"),
    join(".cache", "go-build"),
    join(".cache", "pip"),
    join(".cache", ".bun"),
    join(".cache", "uv"),
];

/**
 * Symlink non-agent host developer toolchains & build caches into a sterile
 * temporary HOME and return toolchain env overrides (ROKIT_ROOT, CARGO_HOME,
 * RUSTUP_HOME, GOPATH, GOCACHE). Forwarding `.rokit` + `ROKIT_ROOT` is also
 * required to prevent Rokit 1.2.x shims on PATH from recursively spawning
 * themselves when `HOME` points at an empty temp directory.
 */
export function linkHostToolchains(targetHome, { realHome = homedir(), includePlexerShim = true } = {}) {
    const linkIfExists = (srcRel, dstRel = srcRel) => {
        const src = join(realHome, srcRel);
        const dst = join(targetHome, dstRel);
        if (existsSync(src) && !existsSync(dst)) {
            try {
                mkdirSync(dirname(dst), { recursive: true });
                symlinkSync(src, dst);
            } catch {
                // ignore symlink race / unsupported platform
            }
        }
    };

    for (const rel of HOST_TOOLCHAIN_REL_PATHS) {
        linkIfExists(rel);
    }
    if (includePlexerShim) {
        linkIfExists(join(".cache", "plexer", "bin"));
    }

    const extraToolEnv = {};
    const rokitDir = process.env.ROKIT_ROOT || join(realHome, ".rokit");
    if (existsSync(rokitDir)) extraToolEnv.ROKIT_ROOT = rokitDir;
    const cargoDir = join(realHome, ".cargo");
    if (existsSync(cargoDir)) extraToolEnv.CARGO_HOME = cargoDir;
    const rustupDir = join(realHome, ".rustup");
    if (existsSync(rustupDir)) extraToolEnv.RUSTUP_HOME = rustupDir;
    const goDir = join(realHome, "go");
    if (existsSync(goDir)) extraToolEnv.GOPATH = goDir;
    const goCacheDir = join(realHome, ".cache", "go-build");
    if (existsSync(goCacheDir)) extraToolEnv.GOCACHE = goCacheDir;
    return extraToolEnv;
}

export function createSterileBenchHome(prefix = "agy", tmpRoot = process.env.PLEXER_BENCH_TMP || "/tmp") {
    const realHome = homedir();
    const homeDir = join(tmpRoot, `plexer-agy-bench-home-${sanitizeSlug(prefix)}-${process.pid}`);
    rmSync(homeDir, { recursive: true, force: true });
    mkdirSync(join(homeDir, ".config"), { recursive: true });
    mkdirSync(join(homeDir, ".gemini", "config", "plugins"), { recursive: true });
    mkdirSync(join(homeDir, ".gemini", "config", "rules"), { recursive: true });
    mkdirSync(join(homeDir, ".gemini", "config", "skills"), { recursive: true });
    mkdirSync(join(homeDir, ".gemini", "config", "agents"), { recursive: true });
    mkdirSync(join(homeDir, ".gemini", "skills"), { recursive: true });

    const linkIfExists = (srcRel, dstRel = srcRel) => {
        const src = join(realHome, srcRel);
        const dst = join(homeDir, dstRel);
        if (existsSync(src)) {
            mkdirSync(dirname(dst), { recursive: true });
            symlinkSync(src, dst);
        }
    };
    linkIfExists(join(".config", "antigravity"));
    linkIfExists(join(".config", "Antigravity"));
    linkIfExists(join(".gemini", "antigravity-cli"));
    linkIfExists(join(".gemini", "antigravity-unified-session"));
    linkIfExists(join(".gemini", "jetski-standalone-oauth-token"));
    linkIfExists(".gitconfig");
    // Host developer toolchains & build caches (never .gemini/config, .gemini/skills, .agents, .claude)
    const extraToolEnv = linkHostToolchains(homeDir, { realHome, includePlexerShim: true });

    return {
        homeDir,
        envOverlay: {
            HOME: homeDir,
            XDG_CONFIG_HOME: join(homeDir, ".config"),
            ...extraToolEnv,
        },
        cleanup: () => rmSync(homeDir, { recursive: true, force: true }),
    };
}

function makeAgentMd(name, desc, body, hooksPath = null) {
    return [
        "---",
        `name: ${name}`,
        `description: ${desc}`,
        "tools:",
        "  - view_file",
        "  - multi_replace_file_content",
        "  - replace_file_content",
        "  - write_to_file",
        "  - run_command",
        "  - manage_task",
        ...(hooksPath ? ["hooks:", `  - ${hooksPath}`] : []),
        "hidden: true",
        "inheritCustomizations: false",
        "inheritMcp: false",
        "---",
        "",
        "# Agent System Instructions",
        "",
        body,
        "",
    ].join("\n");
}

function ensureExcludeEntries(workDir) {
    const excludePath = join(workDir, ".git", "info", "exclude");
    if (!existsSync(excludePath)) return;
    const cur = readFileSync(excludePath, "utf8");
    const additions = [];
    for (const pat of [".agents/", "plexer/"]) {
        if (!cur.includes(pat)) additions.push(pat);
    }
    if (additions.length > 0) {
        writeFileSync(excludePath, `${cur.trimEnd()}\n${additions.join("\n")}\n`, "utf8");
    }
}

export function configureAgyWorktreeArm({
    workDir,
    arm,
    modelCfg,
    basePrompt,
    agyRuleBody,
    agyHooksJson,
    suiteDesc = "A/B benchmarking",
    includeWaitHint = true,
    cacheIsolateNonce = null,
}) {
    ensureExcludeEntries(workDir);
    const agentsRoot = join(workDir, ".agents");
    const agentsDir = join(agentsRoot, "agents");
    const rulesDir = join(agentsRoot, "rules");
    const hooksPath = join(agentsRoot, "hooks.json");

    const waitSuffix = includeWaitHint && !basePrompt.includes("WaitMsBeforeAsync")
        ? "\nWhen running shell commands with `run_command`, always set `WaitMsBeforeAsync: 10000` so commands complete synchronously."
        : "";
    const noncePrefix = cacheIsolateNonce
        ? `<!-- bench-isolate-nonce: ${String(cacheIsolateNonce)} -->\n`
        : "";
    const coldBody = `${noncePrefix}${basePrompt}${waitSuffix}\n\nIMPORTANT: Do NOT read or use any external skill files under ~/.gemini/ or ~/.agents/ or run \`plexer\` commands; use standard repository tools only.`;
    const plexerBody = `${noncePrefix}${basePrompt}${waitSuffix}\n\nIMPORTANT: Do NOT read external skill files under ~/.gemini/ or ~/.agents/; your plexer instructions are already loaded below.\n\n${agyRuleBody}`;

    if (modelCfg?.isOrchestrator) {
        rmSync(agentsDir, { recursive: true, force: true });
        mkdirSync(rulesDir, { recursive: true });
        for (const f of readdirSync(rulesDir)) {
            if (f !== "bench-arm.md") rmSync(join(rulesDir, f), { recursive: true, force: true });
        }
        const selectedBody = arm === "plexer" ? plexerBody : coldBody;
        writeFileSync(
            join(rulesDir, "bench-arm.md"),
            `---\ntrigger: always_on\n---\n\n# Benchmark Arm Instructions (${arm})\n\n${selectedBody}\n`,
            "utf8"
        );
    } else {
        rmSync(rulesDir, { recursive: true, force: true });
        mkdirSync(agentsDir, { recursive: true });
        writeFileSync(
            join(agentsDir, "bench-cold.md"),
            makeAgentMd("bench-cold", `Cold baseline software engineering agent for ${suiteDesc}.`, coldBody),
            "utf8"
        );
        writeFileSync(
            join(agentsDir, "bench-plexer.md"),
            makeAgentMd("bench-plexer", `Plexer-equipped software engineering agent for ${suiteDesc}.`, plexerBody, hooksPath),
            "utf8"
        );
    }

    if (arm === "plexer") {
        writeFileSync(hooksPath, `${agyHooksJson}\n`, "utf8");
    } else if (existsSync(hooksPath)) {
        rmSync(hooksPath, { force: true });
    }
}

export function buildAgyCliArgs({ promptText, arm, modelCfg, resumeCid = null, env = process.env }) {
    const resumeArgs = resumeCid ? ["--resume", String(resumeCid)] : [];
    if (modelCfg?.isOrchestrator) {
        const args = [
            ...resumeArgs,
            "--model",
            resolveProviderModelId(modelCfg.model, env),
        ];
        if (modelCfg.orchestrator) {
            args.push(
                "--settings",
                JSON.stringify({
                    orchestrator: {
                        planner: resolveProviderModelId(modelCfg.orchestrator.planner, env),
                        executor: resolveProviderModelId(modelCfg.orchestrator.executor, env),
                    },
                })
            );
        }
        args.push(
            "--output-format",
            "stream-json",
            "--dangerously-skip-permissions",
            "--disable-slash-commands",
            "-p",
            promptText
        );
        return args;
    }
    return [
        ...resumeArgs,
        "--agent",
        arm === "plexer" ? "bench-plexer" : "bench-cold",
        "--model",
        resolveProviderModelId(modelCfg.model, env),
        "--effort",
        modelCfg.effort || "medium",
        "--output-format",
        "stream-json",
        "--dangerously-skip-permissions",
        "--disable-slash-commands",
        "-p",
        promptText,
    ];
}

export function pickOrchResultMeta(parsed, env = process.env) {
    if (!parsed || !((parsed.modelsUsed?.length ?? 0) > 1 || (parsed.planHandoffs ?? 0) > 0 || (parsed.planReviews ?? 0) > 0)) {
        return {};
    }
    const rawUsed = Array.isArray(parsed.modelsUsed) ? parsed.modelsUsed : [];
    const modelsUsed = [...new Set(rawUsed.map((m) => anonymizeProviderModelId(m, env)))];
    const modelBreakdown = {};
    for (const [m, stats] of Object.entries(parsed.modelBreakdown || {})) {
        const key = anonymizeProviderModelId(m, env);
        const dst = (modelBreakdown[key] = modelBreakdown[key] || {
            turns: 0,
            calls: 0,
            uncachedInputTokens: 0,
            cacheWriteTokens: 0,
            cacheReadTokens: 0,
            cachedInputTokens: 0,
            cumulativeInputTokens: 0,
            totalModelOutputTokens: 0,
            thinkingTokens: 0,
        });
        dst.turns += stats.turns || 0;
        dst.calls += stats.calls || 0;
        dst.uncachedInputTokens += stats.uncachedInputTokens || 0;
        dst.cacheWriteTokens += stats.cacheWriteTokens || 0;
        dst.cacheReadTokens += stats.cacheReadTokens || 0;
        dst.cachedInputTokens += stats.cachedInputTokens || 0;
        dst.cumulativeInputTokens += stats.cumulativeInputTokens || 0;
        dst.totalModelOutputTokens += stats.totalModelOutputTokens || 0;
        dst.thinkingTokens += stats.thinkingTokens || 0;
    }
    return {
        modelsUsed,
        modelBreakdown,
        planHandoffs: parsed.planHandoffs || 0,
        planReviews: parsed.planReviews || 0,
    };
}

export function mergeModelBreakdownTotals(dstArm, srcArm) {
    if (!srcArm || (!srcArm.planHandoffs && !srcArm.planReviews && !srcArm.modelBreakdown)) return;
    dstArm.planHandoffs = (dstArm.planHandoffs || 0) + (srcArm.planHandoffs || 0);
    dstArm.planReviews = (dstArm.planReviews || 0) + (srcArm.planReviews || 0);
    if (!srcArm.modelBreakdown) return;
    dstArm.modelBreakdown = dstArm.modelBreakdown || {};
    for (const [m, stats] of Object.entries(srcArm.modelBreakdown)) {
        const dst = (dstArm.modelBreakdown[m] = dstArm.modelBreakdown[m] || {
            turns: 0,
            calls: 0,
            uncachedInputTokens: 0,
            cacheWriteTokens: 0,
            cacheReadTokens: 0,
            cachedInputTokens: 0,
            cumulativeInputTokens: 0,
            totalModelOutputTokens: 0,
        });
        dst.turns += stats.turns || 0;
        dst.calls += stats.calls || 0;
        dst.uncachedInputTokens += stats.uncachedInputTokens || 0;
        dst.cacheWriteTokens += stats.cacheWriteTokens || 0;
        dst.cacheReadTokens += stats.cacheReadTokens || 0;
        dst.cachedInputTokens += stats.cachedInputTokens || 0;
        dst.cumulativeInputTokens += stats.cumulativeInputTokens || 0;
        dst.totalModelOutputTokens += stats.totalModelOutputTokens || 0;
    }
}

export function attachProcessTimeout(
    child,
    {
        timeoutMs = Number(process.env.PLEXER_BENCH_TIMEOUT_MS) || 25 * 60_000,
        label = "bench child",
        onTimeout,
    } = {}
) {
    if (!child || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return () => {};
    }
    let killTimer = null;
    const timer = setTimeout(() => {
        console.error(`[timeout] ${label} exceeded ${Math.round(timeoutMs / 1000)}s — killing`);
        try {
            onTimeout?.();
        } catch {
            // ignore
        }
        try {
            child.kill("SIGTERM");
        } catch {
            // ignore
        }
        killTimer = setTimeout(() => {
            try {
                child.kill("SIGKILL");
            } catch {
                // ignore
            }
        }, 5000);
        killTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();
    return () => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
    };
}

export async function shutdownBenchDaemon(sockPath) {
    await new Promise((resolveDone) => {
        if (!existsSync(sockPath)) {
            resolveDone();
            return;
        }
        const sock = createConnection(sockPath);
        const timer = setTimeout(() => {
            sock.destroy();
            resolveDone();
        }, 200);
        sock.on("connect", () => {
            sock.write(`${JSON.stringify({ id: 1, type: "shutdown" })}\n`);
            clearTimeout(timer);
            sock.end();
            resolveDone();
        });
        sock.on("error", () => {
            clearTimeout(timer);
            resolveDone();
        });
    });
    rmSync(sockPath, { force: true });
}

export function buildPlexerClaudeSettingsJson(plexerHookClient) {
    const cmd = (ev) => `env PLEXER_DISABLE_HOOKS=0 ${process.execPath} ${JSON.stringify(plexerHookClient)} ${ev}`;
    return JSON.stringify(
        {
            hooks: {
                SessionStart: [{ matcher: "startup|resume|compact", hooks: [{ type: "command", command: cmd("session-start"), timeout: 8 }] }],
                UserPromptSubmit: [{ hooks: [{ type: "command", command: cmd("prompt"), timeout: 15 }] }],
                PreToolUse: [
                    { matcher: "Read|Bash|Grep|Glob", hooks: [{ type: "command", command: cmd("pre-tool-use"), timeout: 10 }] },
                ],
                PostToolUse: [
                    { matcher: "Write|Edit|MultiEdit", hooks: [{ type: "command", command: cmd("post-edit"), timeout: 10 }] },
                    { matcher: "Read|ExitPlanMode|Bash", hooks: [{ type: "command", command: cmd("post-tool-use"), timeout: 8 }] },
                ],
            },
        },
        null,
        2
    );
}

export function buildPlexerAgyHooksJson(plexerHookClient) {
    const hookRunner = join(dirname(plexerHookClient), "plexer-hook-run.sh");
    const cmd = (ev) => existsSync(hookRunner)
        ? `sh ${JSON.stringify(hookRunner)} ${JSON.stringify(plexerHookClient)} ${ev}`
        : `${process.execPath} ${JSON.stringify(plexerHookClient)} ${ev}`;
    return JSON.stringify(
        {
            "plexer-hooks": {
                SessionStart: [{ type: "command", command: cmd("agy-session-start"), timeout: 5 }],
                PreInvocation: [{ type: "command", command: cmd("agy-pre-invocation"), timeout: 15 }],
                PreToolUse: [
                    {
                        matcher: "read_file|view_file|run_command|grep_search|find_by_name",
                        hooks: [{ type: "command", command: cmd("agy-pre-tool"), timeout: 10 }],
                    },
                ],
                PostToolUse: [
                    {
                        matcher: "edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|read_file|view_file|run_command|exit_plan_mode|enter_plan_mode",
                        hooks: [{ type: "command", command: cmd("agy-post-tool"), timeout: 10 }],
                    },
                ],
                Stop: [{ type: "command", command: cmd("agy-stop"), timeout: 10 }],
            },
        },
        null,
        2
    );
}
