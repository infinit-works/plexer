/**
 * Non-root Antigravity (`agy`) live benchmark runner.
 *
 * Isolates every run in a fresh `/var/tmp/live-<rand>/` copy with a sterile HOME
 * (zero personal plugins/rules/skills/MCPs), configures `none`, `plexer`, or `codegraph`,
 * verifies pre-run isolation, runs `agy --output-format stream-json`, parses both
 * stream-json and the brain `transcript_full.jsonl` log, and computes transparent USD cost.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
    accessSync,
    chmodSync,
    constants as fsConstants,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CACHE } from "../corpus.js";
import { OUTSIDE } from "./session.js";
import { packPlexer } from "./setups.js";
import { materializeRunDirect, prepareTaskDirect, runTestsDirect } from "./tasks.js";

const DEFAULT_MINUTES = 20;
const RUN_PREFIX = "/var/tmp/live-";
const AGY_TOOLS = ["read_file", "edit_file", "write_file", "run_command", "manage_task"];

const BASE_INSTRUCTIONS = [
    "Make the requested change in this repository, then stop. Work only inside this directory. Nobody can answer questions, so use your judgment.",
    "When running shell commands with `run_command`, always set `WaitMsBeforeAsync: 10000` so commands complete synchronously.",
].join("\n\n");

/** Authentic instructions matching `codegraph install --target=claude --yes` (v1.6.7). */
export const CODEGRAPH_INSTRUCTIONS = [
    "## CodeGraph",
    "",
    "In repositories indexed by CodeGraph (a `.codegraph/` directory exists at the repo root), reach for it BEFORE grep/find or reading files when you need to understand or locate code:",
    "",
    "- **MCP tool** (when available): `codegraph_explore` answers most code questions in one call: the relevant symbols' verbatim source plus the call paths between them, including dynamic-dispatch hops grep can't follow. Name a file or symbol in the query to read its current line-numbered source. If it's listed but deferred, load it by name via tool search.",
    '- **Shell** (always works): `codegraph explore "<symbol names or question>"` prints the same output.',
    "",
    "If there is no `.codegraph/` directory, skip CodeGraph entirely; indexing is the user's decision.",
].join("\n");

export const PRICING_TABLE_VERSION = "2026-12";

/** Published per-1M-token USD pricing rates (thinking tokens billed inside output). */
export const AGY_PRICING_USD_PER_M = {
    "gemini-4-neon": { uncachedInput: 3.0, cacheWrite: 3.0, cacheRead: 0.15, output: 15.0 },
    "gemini-helium": { uncachedInput: 1.5, cacheWrite: 1.5, cacheRead: 0.075, output: 7.5 },
    "gemini-4-hydrogen": { uncachedInput: 1.5, cacheWrite: 1.5, cacheRead: 0.075, output: 7.5 },
    "gemini-4-carbon": { uncachedInput: 4.0, cacheWrite: 4.0, cacheRead: 0.2, output: 20.0 },
    "claude-opus-5-6": { uncachedInput: 4.0, cacheWrite: 5.0, cacheWrite1h: 8.0, cacheRead: 0.2, output: 20.0 },
    "claude-opus-5-5": { uncachedInput: 4.0, cacheWrite: 5.0, cacheWrite1h: 8.0, cacheRead: 0.2, output: 20.0 },
    "claude-sonnet-5-5": { uncachedInput: 2.0, cacheWrite: 2.5, cacheWrite1h: 4.0, cacheRead: 0.1, output: 10.0 },
};

const AUTH_OR_QUOTA_ERR_RE =
    /(?:\b429\b|RESOURCE_EXHAUSTED|Third-party quota reached|oauth_not_allowed_for_organization|oauth_org_not_allowed|invalid[_ ]api[_ ]key|authentication\s*(?:failed|required|error)|not\s*logged\s*in)/i;

const DRIFT_WARNING_RE =
    /(?:⚠\s*(?:contract break|stale):|\[plexer\]\s*(?:post-edit impact for|Verify these apparent contract mismatches|blast radius for|syntax guard:|ast guard\s*\())/i;

const PRE_TOOL_REWRITE_RE = /^A pre-tool hook changed the arguments\b/i;

const BG_TASK_PRE_TOOL_REWRITE_RE =
    /Task id "[^"]+" finished with result:\r?\nA pre-tool hook changed the arguments\b/i;

const PLEXER_LEAK_RE = /(?:\[plexer\]|plexer\/INDEX\.md|⚠\s*contract break:|⚠\s*stale:)/;

const AGY_MIDDLE_TRUNC_RE = /<truncated\s+\d+\s+of\s+(\d+)\s+bytes\s+from\s+the\s+middle/gi;
const AGY_MIDDLE_TRUNC_MIN_BYTES = 10_240;

const SAFE_PLEXER_ENV_KEY_RE = /^PLEXER_[A-Z0-9_]+$/;
const FORBIDDEN_PLEXER_ENV_KEYS = new Set(["PLEXER_DISABLED", "PLEXER_DAEMON_SOCK", "PLEXER_PKG_ROOT"]);
const REPO_HOOKS_JSON = fileURLToPath(new URL("../../hooks.json", import.meta.url));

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

const AUTH_SYMLINK_REL_PATHS = [
    join(".config", "antigravity"),
    join(".config", "Antigravity"),
    join(".gemini", "antigravity-cli"),
    join(".gemini", "antigravity-unified-session"),
    join(".gemini", "jetski-standalone-oauth-token"),
    ".gitconfig",
];

function sanitizeSlug(value) {
    return String(value || "agy")
        .trim()
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "");
}

function roundUsd(value) {
    return Number((Number.isFinite(value) ? value : 0).toFixed(6));
}

export function isAgyModel(model) {
    const text = String(model || "")
        .trim()
        .toLowerCase();
    return Boolean(
        text.startsWith("gemini-") ||
            text.startsWith("frontier-") ||
            text.startsWith("orch-") ||
            text.startsWith("orch:") ||
            text.endsWith("-agy"),
    );
}

export function isOrchestratorModel(model) {
    const text = String(model || "")
        .trim()
        .toLowerCase();
    return text.startsWith("gemini-pro-orchestrator") || text.startsWith("orch-") || text.startsWith("orch:");
}

export function resolveAgyEffort(model, effort = "high", explicitEffort = false) {
    if (explicitEffort && effort) return effort;
    const match = /-(low|medium|high|xhigh|max)$/i.exec(String(model || "").trim());
    if (match) return match[1].toLowerCase();
    return effort || "high";
}

/** Resolve published per-1M-token USD pricing for a Gemini or Claude model ID. */
export function resolveAgyPricing(modelName = "gemini-4-neon-high") {
    const raw = String(modelName || "")
        .trim()
        .toLowerCase();
    const pick = (modelKey, unknownModel = false) => {
        const rates = AGY_PRICING_USD_PER_M[modelKey];
        return {
            version: PRICING_TABLE_VERSION,
            modelKey,
            uncachedInput: rates.uncachedInput,
            cacheWrite: rates.cacheWrite,
            cacheWrite1h: rates.cacheWrite1h ?? rates.cacheWrite,
            cacheRead: rates.cacheRead,
            output: rates.output,
            thinkingBilledAsOutput: true,
            unknownModel,
        };
    };
    if (!raw) return pick("gemini-4-neon", true);
    if (AGY_PRICING_USD_PER_M[raw]) return pick(raw, false);
    if (raw.includes("neon") || raw.includes("frontier-a")) return pick("gemini-4-neon", false);
    if (raw.includes("helium") || raw.includes("frontier-c")) return pick("gemini-helium", false);
    if (raw.includes("hydrogen") || raw.includes("frontier-b")) return pick("gemini-4-hydrogen", false);
    if (raw.includes("carbon") || raw.includes("frontier-d")) return pick("gemini-4-carbon", false);
    if (raw.includes("opus-5-6")) return pick("claude-opus-5-6", false);
    if (raw.includes("opus")) return pick("claude-opus-5-5", false);
    if (raw.includes("sonnet")) return pick("claude-sonnet-5-5", false);
    return pick("gemini-4-neon", true);
}

function priceTokens(tokens, modelName) {
    const r = resolveAgyPricing(modelName);
    const input = Math.max(0, Number(tokens?.input) || 0);
    const cacheWrite5m = Math.max(0, Number(tokens?.cacheWrite5m) || 0);
    const cacheWrite1h = Math.max(0, Number(tokens?.cacheWrite1h) || 0);
    const cacheRead = Math.max(0, Number(tokens?.cacheRead) || 0);
    const output = Math.max(0, Number(tokens?.output) || 0);
    const usd =
        (input * r.uncachedInput +
            cacheWrite5m * r.cacheWrite +
            cacheWrite1h * r.cacheWrite1h +
            cacheRead * r.cacheRead +
            output * r.output) /
        1_000_000;
    return { usd: roundUsd(usd), pricingRates: r };
}

/**
 * Compute USD API cost for an `agy` run.
 * Sums each model in `modelBreakdown` at its own rates when multiple models executed,
 * and prefers the executed model from `modelBreakdown` for single-model Orchestrator runs.
 */
export function computeAgyCostUsd({ tokens, model, modelBreakdown = null }) {
    const entries =
        modelBreakdown && typeof modelBreakdown === "object"
            ? Object.entries(modelBreakdown).filter(([key]) => key && key !== "unknown")
            : [];
    if (entries.length > 1) {
        let total = 0;
        const byModel = {};
        for (const [subModel, subTokens] of entries) {
            const part = priceTokens(subTokens, subModel);
            total += part.usd;
            byModel[subModel] = part.pricingRates;
        }
        return {
            usd: roundUsd(total),
            pricingRates: {
                version: PRICING_TABLE_VERSION,
                modelKey: "orchestrator",
                byModel,
                thinkingBilledAsOutput: true,
            },
        };
    }
    const modelPricing = resolveAgyPricing(model);
    const breakdownModel = entries[0]?.[0] || "";
    const preferBreakdown =
        entries.length === 1 &&
        (isOrchestratorModel(model) || modelPricing.unknownModel) &&
        (!resolveAgyPricing(breakdownModel).unknownModel || modelPricing.unknownModel);
    const effectiveModel = preferBreakdown ? breakdownModel : model;
    return priceTokens(tokens ?? entries[0]?.[1], effectiveModel);
}

/**
 * Symlink non-agent host developer toolchains and build caches into a sterile HOME
 * and return toolchain env overrides. Never links `.gemini/config`, `.gemini/skills`, `.agents`, or `.claude`.
 */
export function linkHostToolchains(targetHome, { realHome = homedir(), includePlexerShim = false } = {}) {
    const linkIfExists = (srcRel, dstRel = srcRel) => {
        const src = join(realHome, srcRel);
        const dst = join(targetHome, dstRel);
        if (existsSync(src) && !existsSync(dst)) {
            try {
                mkdirSync(dirname(dst), { recursive: true });
                symlinkSync(src, dst);
            } catch {
                // Ignore symlink race or unsupported filesystem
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

/**
 * Create an isolated temporary HOME for Antigravity live benchmark runs.
 * Keeps `.gemini/config/{plugins,rules,skills,agents}`, `.gemini/skills`, and `.agents` empty
 * so live personal plugins (including `~/.gemini/config/plugins/plexer`) never leak into any arm.
 */
export function createSterileBenchHome(
    prefix = "agy",
    { tmpRoot = process.env.PLEXER_BENCH_TMP || "/var/tmp", realHome = homedir(), includePlexerShim = false } = {},
) {
    mkdirSync(tmpRoot, { recursive: true });
    const rand = randomBytes(4).toString("hex");
    const homeDir = join(tmpRoot, `plexer-agy-bench-home-${sanitizeSlug(prefix)}-${process.pid}-${rand}`);
    rmSync(homeDir, { recursive: true, force: true });
    mkdirSync(join(homeDir, ".config"), { recursive: true });
    mkdirSync(join(homeDir, ".gemini", "config", "plugins"), { recursive: true });
    mkdirSync(join(homeDir, ".gemini", "config", "rules"), { recursive: true });
    mkdirSync(join(homeDir, ".gemini", "config", "skills"), { recursive: true });
    mkdirSync(join(homeDir, ".gemini", "config", "agents"), { recursive: true });
    mkdirSync(join(homeDir, ".gemini", "skills"), { recursive: true });
    mkdirSync(join(homeDir, ".agents"), { recursive: true });

    for (const rel of AUTH_SYMLINK_REL_PATHS) {
        const src = join(realHome, rel);
        const dst = join(homeDir, rel);
        if (existsSync(src) && !existsSync(dst)) {
            mkdirSync(dirname(dst), { recursive: true });
            symlinkSync(src, dst);
        }
    }

    const extraToolEnv = linkHostToolchains(homeDir, { realHome, includePlexerShim });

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

export function codegraphBinPath(cacheDir = CACHE) {
    return join(cacheDir, "tools", "codegraph", "node_modules", ".bin", "codegraph");
}

export function buildCodegraphMcpConfig(workDir, { codegraphBin = codegraphBinPath() } = {}) {
    return {
        mcpServers: {
            codegraph: {
                command: codegraphBin,
                args: ["serve", "--mcp", "--no-telemetry", "--no-watch", "--path", workDir],
                env: {
                    CODEGRAPH_TELEMETRY: "0",
                    DO_NOT_TRACK: "1",
                },
                disabled: false,
            },
        },
    };
}

/** Write `<sterileHome>/.gemini/config/mcp_config.json` with mode 0600. */
export function writeCodegraphMcpConfig(sterileHome, workDir, opts = {}) {
    const configDir = join(sterileHome, ".gemini", "config");
    mkdirSync(configDir, { recursive: true });
    const mcpPath = join(configDir, "mcp_config.json");
    const cfg = buildCodegraphMcpConfig(workDir, opts);
    writeFileSync(mcpPath, `${JSON.stringify(cfg, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSync(mcpPath, 0o600);
    return { mcpPath, config: cfg };
}

export function parsePlexerEnvOverrides(raw) {
    if (!raw) return {};
    const pairs = [];
    if (Array.isArray(raw)) {
        for (const item of raw) {
            const text = String(item ?? "");
            const eq = text.indexOf("=");
            if (eq <= 0) throw new Error(`invalid --plexer-env entry "${text}": expected KEY=VAL`);
            pairs.push([text.slice(0, eq), text.slice(eq + 1)]);
        }
    } else if (typeof raw === "object") {
        for (const [k, v] of Object.entries(raw)) {
            if (v === undefined) continue;
            pairs.push([String(k), String(v)]);
        }
    } else {
        throw new Error(`invalid plexerEnv value: expected array of KEY=VAL or object`);
    }

    const out = {};
    for (const [key, val] of pairs) {
        if (!SAFE_PLEXER_ENV_KEY_RE.test(key)) {
            throw new Error(`unsupported --plexer-env key "${key}": only uppercase PLEXER_* overrides are allowed`);
        }
        if (FORBIDDEN_PLEXER_ENV_KEYS.has(key)) {
            throw new Error(`forbidden --plexer-env key "${key}": cannot override harness isolation variables`);
        }
        if (/[\0\r\n]/.test(val)) {
            throw new Error(`invalid --plexer-env value for "${key}": control characters are not allowed`);
        }
        out[key] = val;
    }
    return Object.fromEntries(
        Object.keys(out)
            .sort()
            .map((k) => [k, out[k]]),
    );
}

export function resolvePackedPlexerPaths(prefix) {
    const pkgRoot = join(prefix, "lib", "node_modules", "@plexer", "cli");
    return {
        prefix,
        binDir: join(prefix, "bin"),
        pkgRoot,
        plexerBin: join(prefix, "bin", "plexer"),
        hooksJson: join(pkgRoot, "hooks.json"),
        hookRunSh: join(pkgRoot, "bin", "plexer-hook-run.sh"),
        hookClientCjs: join(pkgRoot, "bin", "plexer-hook-client.cjs"),
        rulesMd: join(pkgRoot, "rules", "AGENTS.md"),
        skillMd: join(pkgRoot, "skills", "plexer", "SKILL.md"),
    };
}

function rewriteHookCommandPaths(command, hookRunSh, hookClientCjs) {
    return String(command || "")
        .replace(/(?:"[^"]*plexer-hook-run\.sh"|'[^']*plexer-hook-run\.sh'|\S*plexer-hook-run\.sh)/g, () =>
            JSON.stringify(hookRunSh),
        )
        .replace(/(?:"[^"]*plexer-hook-client\.cjs"|'[^']*plexer-hook-client\.cjs'|\S*plexer-hook-client\.cjs)/g, () =>
            JSON.stringify(hookClientCjs),
        );
}

function rewriteHookNode(node, hookRunSh, hookClientCjs) {
    if (Array.isArray(node)) return node.map((item) => rewriteHookNode(item, hookRunSh, hookClientCjs));
    if (!node || typeof node !== "object") return node;
    const out = {};
    for (const [k, v] of Object.entries(node)) {
        out[k] =
            k === "command" && typeof v === "string"
                ? rewriteHookCommandPaths(v, hookRunSh, hookClientCjs)
                : rewriteHookNode(v, hookRunSh, hookClientCjs);
    }
    return out;
}

/**
 * Derive `.agents/hooks.json` dynamically from packed `@plexer/cli`'s `hooks.json`,
 * rewriting only script paths while preserving all matchers, events, and timeouts.
 */
export function buildPlexerAgyHooksJson(hookRunSh, hookClientCjs, { sourceHooksPath = null } = {}) {
    const derivedFromRun = hookRunSh ? join(dirname(dirname(hookRunSh)), "hooks.json") : null;
    const hooksSource =
        (sourceHooksPath && existsSync(sourceHooksPath) && sourceHooksPath) ||
        (derivedFromRun && existsSync(derivedFromRun) && derivedFromRun) ||
        REPO_HOOKS_JSON;
    if (!existsSync(hooksSource)) {
        throw new Error(`packed plexer hooks.json missing at ${hooksSource}`);
    }
    const parsed = JSON.parse(readFileSync(hooksSource, "utf8"));
    const group = parsed?.plexer ?? parsed?.["plexer-hooks"] ?? Object.values(parsed ?? {})[0];
    if (!group || typeof group !== "object") {
        throw new Error(`invalid plexer hooks.json structure at ${hooksSource}`);
    }
    return JSON.stringify({ "plexer-hooks": rewriteHookNode(group, hookRunSh, hookClientCjs) }, null, 2);
}

function stripFrontmatter(markdown) {
    const text = String(markdown || "");
    const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n*/.exec(text);
    return (match ? text.slice(match[0].length) : text).trim();
}

function extractSkillDescription(markdown) {
    const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(markdown || ""));
    if (!match) return "Finds code, callers, and edit impact with Plexer.";
    const block = match[1];
    const folded = /description:\s*>-\r?\n((?:[ \t]+.+\r?\n?)+)/.exec(block);
    if (folded) {
        return folded[1]
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .join(" ");
    }
    const single = /description:\s*(.+)/.exec(block);
    return single ? single[1].trim().replace(/^["']|["']$/g, "") : "Finds code, callers, and edit impact with Plexer.";
}

export function makeAgyAgentMd({ name, description, body, hooksPath = null, inheritMcp = false }) {
    return [
        "---",
        `name: ${name}`,
        `description: ${description}`,
        "tools:",
        ...AGY_TOOLS.map((tool) => `  - ${tool}`),
        ...(hooksPath ? ["hooks:", `  - ${hooksPath}`] : []),
        "hidden: true",
        "inheritCustomizations: false",
        `inheritMcp: ${inheritMcp ? "true" : "false"}`,
        "---",
        "",
        "# Agent System Instructions",
        "",
        body.trim(),
        "",
    ].join("\n");
}

function appendGitExcludes(workDir, patterns) {
    const excludePath = join(workDir, ".git", "info", "exclude");
    if (!existsSync(excludePath)) return;
    const current = readFileSync(excludePath, "utf8");
    const existing = new Set(current.split(/\r?\n/).map((line) => line.trim()));
    const additions = patterns.filter((pat) => pat && !existing.has(pat));
    if (additions.length) {
        writeFileSync(excludePath, `${current.trimEnd()}\n${additions.join("\n")}\n`, "utf8");
    }
}

function buildSanitizedBaseEnv(extraPath = []) {
    const clean = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (value === undefined) continue;
        if (/^(?:ANTIGRAVITY_|AGY_|PLEXER_|PLUGIN_ROOT$)/i.test(key)) continue;
        clean[key] = value;
    }
    const hostPath = String(clean.PATH || "/usr/local/bin:/usr/bin:/bin")
        .split(":")
        .filter((dir) => dir && !dir.includes("/.gemini/config/plugins/plexer"));
    const mergedPath = [...new Set([...extraPath.filter(Boolean), ...hostPath])];
    clean.PATH = mergedPath.join(":");
    return clean;
}

/**
 * Configure one `agy` arm (`none`, `plexer`, or `codegraph`) in an isolated workDir + sterileHome.
 * Builds the tool index (`plexer build` or `codegraph init --yes --local-only .`) and writes the arm's agent config.
 */
export function configureAgyArm({
    setup,
    workDir,
    runDir,
    sterileHome,
    toolchainEnv = {},
    model = "gemini-4-neon-high",
    packedPlexerPrefix = null,
    codegraphBin = codegraphBinPath(),
    plexerEnv = {},
}) {
    if (!["none", "plexer", "codegraph"].includes(setup)) {
        throw new Error(`unsupported agy setup: ${setup}`);
    }
    const safePlexerEnv = parsePlexerEnvOverrides(plexerEnv);
    const agentsRoot = join(workDir, ".agents");
    const agentsDir = join(agentsRoot, "agents");
    const rulesDir = join(agentsRoot, "rules");
    const hooksPath = join(agentsRoot, "hooks.json");
    const orchestrator = isOrchestratorModel(model);

    rmSync(agentsRoot, { recursive: true, force: true });
    appendGitExcludes(workDir, [".agents/", "plexer/", ".codegraph/"]);

    const extraPath = [...(toolchainEnv.PATH ?? [])];
    const restToolchainEnv = { ...toolchainEnv };
    delete restToolchainEnv.PATH;
    let armEnv = {};
    let setupSeconds = 0;
    let body = BASE_INSTRUCTIONS;
    let inheritMcp = false;
    let sockPath = null;
    let resolvedPackedPrefix = null;

    if (setup === "none") {
        armEnv = {
            PLEXER_DISABLED: "1",
            PLEXER_DISABLE_HOOKS: "1",
        };
    } else if (setup === "plexer") {
        const prefix = packedPlexerPrefix || packPlexer();
        resolvedPackedPrefix = prefix;
        const plexer = resolvePackedPlexerPaths(prefix);
        if (!existsSync(plexer.plexerBin)) throw new Error(`packed plexer missing at ${plexer.plexerBin}`);
        if (!existsSync(plexer.hookRunSh) || !existsSync(plexer.hookClientCjs)) {
            throw new Error(`packed plexer hook scripts missing under ${plexer.pkgRoot}`);
        }
        extraPath.unshift(plexer.binDir);
        sockPath = join(runDir, "plexerd.sock");
        armEnv = {
            ...safePlexerEnv,
            PLEXER_DISABLE_HOOKS: "0",
            PLEXER_DAEMON_SOCK: sockPath,
            PLEXER_PKG_ROOT: plexer.pkgRoot,
        };
        const t0 = performance.now();
        execFileSync(plexer.plexerBin, ["build", workDir], {
            cwd: workDir,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            env: {
                ...buildSanitizedBaseEnv(extraPath),
                ...sterileHome.envOverlay,
                ...restToolchainEnv,
                ...armEnv,
                PLEXER_NO_DAEMON: "1",
                TMPDIR: "/var/tmp",
            },
        });
        setupSeconds = (performance.now() - t0) / 1000;

        mkdirSync(agentsRoot, { recursive: true });
        writeFileSync(
            hooksPath,
            `${buildPlexerAgyHooksJson(plexer.hookRunSh, plexer.hookClientCjs, { sourceHooksPath: plexer.hooksJson })}\n`,
            "utf8",
        );

        // Mirror Antigravity plugin usage: packed rules/AGENTS.md + skills/plexer/SKILL.md availability.
        const rulesText = existsSync(plexer.rulesMd) ? stripFrontmatter(readFileSync(plexer.rulesMd, "utf8")) : "";
        let skillSection = "";
        if (existsSync(plexer.skillMd)) {
            const skillDestDir = join(agentsRoot, "skills", "plexer");
            const skillDestPath = join(skillDestDir, "SKILL.md");
            mkdirSync(skillDestDir, { recursive: true });
            copyFileSync(plexer.skillMd, skillDestPath);
            const desc = extractSkillDescription(readFileSync(plexer.skillMd, "utf8"));
            skillSection = [
                "## Available Skills",
                "",
                `- plexer (${skillDestPath}): ${desc}`,
                "Read the skill file with `read_file` if you need detailed Plexer command examples.",
            ].join("\n");
        }
        body = [BASE_INSTRUCTIONS, rulesText, skillSection].filter(Boolean).join("\n\n");
    } else if (setup === "codegraph") {
        if (!existsSync(codegraphBin)) throw new Error(`codegraph binary missing at ${codegraphBin}`);
        extraPath.unshift(dirname(codegraphBin));
        armEnv = {
            PLEXER_DISABLED: "1",
            PLEXER_DISABLE_HOOKS: "1",
            CODEGRAPH_TELEMETRY: "0",
            DO_NOT_TRACK: "1",
        };
        const t0 = performance.now();
        execFileSync(codegraphBin, ["init", "--yes", "--local-only", "."], {
            cwd: workDir,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            env: {
                ...buildSanitizedBaseEnv(extraPath),
                ...sterileHome.envOverlay,
                ...restToolchainEnv,
                ...armEnv,
                TMPDIR: "/var/tmp",
            },
        });
        setupSeconds = (performance.now() - t0) / 1000;
        writeCodegraphMcpConfig(sterileHome.homeDir, workDir, { codegraphBin });
        inheritMcp = true;
        body = `${BASE_INSTRUCTIONS}\n\n${CODEGRAPH_INSTRUCTIONS}`;
    }

    if (orchestrator) {
        mkdirSync(rulesDir, { recursive: true });
        writeFileSync(
            join(rulesDir, "bench-arm.md"),
            `---\ntrigger: always_on\n---\n\n# Benchmark Arm Instructions (${setup})\n\n${body}\n`,
            "utf8",
        );
    } else {
        mkdirSync(agentsDir, { recursive: true });
        const agentName = `bench-${setup}`;
        writeFileSync(
            join(agentsDir, `${agentName}.md`),
            makeAgyAgentMd({
                name: agentName,
                description: `Live benchmark ${setup} agent`,
                body,
                hooksPath: setup === "plexer" ? hooksPath : null,
                inheritMcp,
            }),
            "utf8",
        );
    }

    // Hide any extra untracked files created by tool setup so git diff sees only agent edits.
    const untracked = execFileSync("git", ["ls-files", "-o", "--exclude-standard", "--directory"], {
        cwd: workDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
    })
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    if (untracked.length) appendGitExcludes(workDir, untracked);

    const changed = execFileSync("git", ["status", "--porcelain"], {
        cwd: workDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
    }).trim();

    const env = {
        ...buildSanitizedBaseEnv(extraPath),
        ...sterileHome.envOverlay,
        ...restToolchainEnv,
        ...armEnv,
        PYTHONDONTWRITEBYTECODE: "1",
        TMPDIR: "/var/tmp",
    };

    return {
        env,
        setupSeconds,
        changed,
        sockPath,
        packedPlexerPrefix: resolvedPackedPrefix,
        plexerEnv: setup === "plexer" ? safePlexerEnv : {},
    };
}

function findExecutableOnPath(binName, pathEnv) {
    for (const dir of String(pathEnv || "").split(":")) {
        if (!dir) continue;
        const candidate = join(dir, binName);
        try {
            if (!statSync(candidate).isFile()) continue;
            accessSync(candidate, fsConstants.X_OK);
            return candidate;
        } catch {
            // Try next PATH entry
        }
    }
    return null;
}

function isPathInsideDir(targetPath, rootDir) {
    const absTarget = resolve(targetPath);
    const absRoot = resolve(rootDir);
    if (absTarget !== absRoot && !absTarget.startsWith(`${absRoot}${sep}`)) return false;
    try {
        const realTarget = realpathSync(absTarget);
        const realRoot = realpathSync(absRoot);
        return realTarget === realRoot || realTarget.startsWith(`${realRoot}${sep}`);
    } catch {
        return true;
    }
}

/**
 * Verify strict arm isolation before running `agy`.
 * Throws an Error listing every violation if anything is misconfigured.
 */
export function verifyAgyIsolation({
    setup,
    workDir,
    sterileHomeDir,
    env,
    model = "gemini-4-neon-high",
    packedPlexerPrefix = null,
}) {
    const errors = [];
    const mustBeEmpty = [
        join(sterileHomeDir, ".gemini", "config", "plugins"),
        join(sterileHomeDir, ".gemini", "config", "rules"),
        join(sterileHomeDir, ".gemini", "config", "skills"),
        join(sterileHomeDir, ".gemini", "config", "agents"),
        join(sterileHomeDir, ".gemini", "skills"),
        join(sterileHomeDir, ".agents"),
    ];
    for (const dir of mustBeEmpty) {
        if (!existsSync(dir)) {
            errors.push(`sterile directory missing: ${dir}`);
        } else if (readdirSync(dir).length > 0) {
            errors.push(`sterile directory not empty: ${dir}`);
        }
    }

    const mcpPath = join(sterileHomeDir, ".gemini", "config", "mcp_config.json");
    const hooksPath = join(workDir, ".agents", "hooks.json");
    const plexerIndexDir = join(workDir, "plexer");
    const codegraphIndexDir = join(workDir, ".codegraph");
    const orchestrator = isOrchestratorModel(model);

    if (!orchestrator) {
        const agentsDir = join(workDir, ".agents", "agents");
        const expectedAgent = `bench-${setup}.md`;
        const agentFiles = existsSync(agentsDir) ? readdirSync(agentsDir).filter((f) => f.endsWith(".md")) : [];
        if (agentFiles.length !== 1 || agentFiles[0] !== expectedAgent) {
            errors.push(`expected only ${expectedAgent} in .agents/agents, found: ${agentFiles.join(", ") || "none"}`);
        } else {
            const md = readFileSync(join(agentsDir, expectedAgent), "utf8");
            if (!md.includes("inheritCustomizations: false")) {
                errors.push(`${expectedAgent} must set inheritCustomizations: false`);
            }
            if (setup === "codegraph" && !md.includes("inheritMcp: true")) {
                errors.push(`${expectedAgent} must set inheritMcp: true`);
            }
            if (setup !== "codegraph" && !md.includes("inheritMcp: false")) {
                errors.push(`${expectedAgent} must set inheritMcp: false`);
            }
            if (setup === "plexer" && !md.includes(`  - ${hooksPath}`)) {
                errors.push(`${expectedAgent} must wire hooks: [${hooksPath}]`);
            }
            if (setup !== "plexer" && /\nhooks:/i.test(md)) {
                errors.push(`${expectedAgent} must not declare hooks`);
            }
        }
    }

    if (existsSync(join(workDir, ".git"))) {
        const startFile = join(workDir, ".git", "start");
        if (!existsSync(startFile)) errors.push("missing .git/start marker");
        const extraCommits = execFileSync("git", ["rev-list", "--all", "--not", "HEAD"], {
            cwd: workDir,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (extraCommits) errors.push("workDir .git contains commits beyond HEAD");
        const tags = execFileSync("git", ["tag"], {
            cwd: workDir,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (tags) errors.push(`workDir .git contains tags: ${tags}`);
    }

    if (setup === "none") {
        if (env.PLEXER_DISABLED !== "1" || env.PLEXER_DISABLE_HOOKS !== "1") {
            errors.push("none arm must set PLEXER_DISABLED=1 and PLEXER_DISABLE_HOOKS=1");
        }
        if (existsSync(hooksPath)) errors.push("none arm must not have .agents/hooks.json");
        if (existsSync(plexerIndexDir)) errors.push("none arm must not have plexer/ index");
        if (existsSync(codegraphIndexDir)) errors.push("none arm must not have .codegraph/ index");
        if (existsSync(mcpPath)) errors.push("none arm must not have mcp_config.json");
    } else if (setup === "plexer") {
        if (env.PLEXER_DISABLED === "1" || env.PLEXER_DISABLE_HOOKS !== "0") {
            errors.push("plexer arm must enable hooks and unset PLEXER_DISABLED");
        }
        if (!env.PLEXER_DAEMON_SOCK) errors.push("plexer arm missing PLEXER_DAEMON_SOCK");
        if (!existsSync(hooksPath)) {
            errors.push("plexer arm missing .agents/hooks.json");
        } else {
            const hooksText = readFileSync(hooksPath, "utf8");
            for (const ev of ["agy-session-start", "agy-pre-invocation", "agy-pre-tool", "agy-post-tool", "agy-stop"]) {
                if (!hooksText.includes(ev)) errors.push(`plexer hooks.json missing event ${ev}`);
            }
        }
        if (!existsSync(plexerIndexDir)) errors.push("plexer arm missing pre-built plexer/ index");
        if (existsSync(codegraphIndexDir)) errors.push("plexer arm must not have .codegraph/ index");
        if (existsSync(mcpPath)) errors.push("plexer arm must not have mcp_config.json");
        const expectedPrefix =
            packedPlexerPrefix || (env.PLEXER_PKG_ROOT ? resolve(env.PLEXER_PKG_ROOT, "..", "..", "..", "..") : null);
        if (expectedPrefix) {
            const resolvedPlexer = findExecutableOnPath("plexer", env.PATH);
            if (!resolvedPlexer || !isPathInsideDir(resolvedPlexer, expectedPrefix)) {
                errors.push(
                    `plexer arm \`which plexer\` resolved to ${resolvedPlexer || "(not found)"}, expected inside ${expectedPrefix}`,
                );
            }
        }
    } else if (setup === "codegraph") {
        if (env.PLEXER_DISABLED !== "1" || env.PLEXER_DISABLE_HOOKS !== "1") {
            errors.push("codegraph arm must set PLEXER_DISABLED=1 and PLEXER_DISABLE_HOOKS=1");
        }
        if (existsSync(hooksPath)) errors.push("codegraph arm must not have .agents/hooks.json");
        if (existsSync(plexerIndexDir)) errors.push("codegraph arm must not have plexer/ index");
        if (!existsSync(codegraphIndexDir)) errors.push("codegraph arm missing pre-built .codegraph/ index");
        if (!existsSync(mcpPath)) {
            errors.push("codegraph arm missing mcp_config.json");
        } else {
            const mode = statSync(mcpPath).mode & 0o777;
            if (mode !== 0o600) errors.push(`codegraph mcp_config.json mode is ${mode.toString(8)}, expected 600`);
            const parsed = JSON.parse(readFileSync(mcpPath, "utf8"));
            const cg = parsed?.mcpServers?.codegraph;
            if (!cg || cg.disabled !== false || !Array.isArray(cg.args) || !cg.args.includes(workDir)) {
                errors.push("codegraph mcp_config.json missing enabled codegraph server for workDir");
            }
        }
    }

    if (errors.length) {
        throw new Error(`agy isolation check failed (${setup}):\n- ${errors.join("\n- ")}`);
    }
    return { ok: true };
}

export function buildAgyCliArgs({ setup, model, effort, prompt, orchestratorSettings = null }) {
    if (isOrchestratorModel(model)) {
        const args = ["--no-server", "--model", model];
        if (orchestratorSettings) {
            args.push("--settings", JSON.stringify({ orchestrator: orchestratorSettings }));
        }
        args.push(
            "--output-format",
            "stream-json",
            "--dangerously-skip-permissions",
            "--disable-slash-commands",
            "-p",
            prompt,
        );
        return args;
    }
    return [
        "--no-server",
        "--agent",
        `bench-${setup}`,
        "--model",
        model,
        "--effort",
        effort,
        "--output-format",
        "stream-json",
        "--dangerously-skip-permissions",
        "--disable-slash-commands",
        "-p",
        prompt,
    ];
}

/** Parse `agy --output-format stream-json` NDJSON output and detect auth/quota failures. */
export function parseAgyStreamJson(stdout, stderr = "", exitCode = 0) {
    let conversationId = null;
    let durationMs = null;
    let outputTokens = 0;
    let thinkingTokens = 0;
    let resultText = "";
    let hasResult = false;
    let isError = false;

    for (const rawLine of String(stdout || "").split("\n")) {
        const line = rawLine.trim();
        if (!line.startsWith("{")) continue;
        try {
            const obj = JSON.parse(line);
            if (obj.conversation_id) conversationId = String(obj.conversation_id);
            if (obj.event === "error") isError = true;
            if (obj.event === "result" && obj.result) {
                hasResult = true;
                if (typeof obj.result.duration_seconds === "number") {
                    durationMs = Math.round(obj.result.duration_seconds * 1000);
                }
                if (typeof obj.result.usage?.output_tokens === "number") {
                    outputTokens = obj.result.usage.output_tokens;
                }
                if (typeof obj.result.usage?.thinking_tokens === "number") {
                    thinkingTokens = obj.result.usage.thinking_tokens;
                }
                if (typeof obj.result.text === "string") {
                    resultText = obj.result.text;
                }
                if (obj.result.is_error || obj.result.error) {
                    isError = true;
                }
            }
        } catch {
            // Ignore truncated final line on timeout
        }
    }

    const combined = `${stdout || ""}\n${stderr || ""}`;
    const errMatch = combined.match(AUTH_OR_QUOTA_ERR_RE);
    const authOrQuotaError = errMatch && (exitCode !== 0 || outputTokens === 0) ? errMatch[0] : null;

    return {
        conversationId,
        durationMs,
        outputTokens,
        thinkingTokens,
        resultText,
        hasResult,
        isError,
        authOrQuotaError,
    };
}

function unquoteShellArg(raw) {
    let cmd = String(raw ?? "");
    if (cmd.startsWith('"') && cmd.endsWith('"')) {
        try {
            cmd = JSON.parse(cmd);
        } catch {
            cmd = cmd.slice(1, -1);
        }
    }
    return cmd;
}

function parseToolArgs(rawArgs) {
    if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) return rawArgs;
    if (typeof rawArgs === "string") {
        const trimmed = rawArgs.trim();
        if (trimmed.startsWith("{")) {
            try {
                const parsed = JSON.parse(trimmed);
                if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
            } catch {
                // Ignore malformed JSON args
            }
        }
    }
    return {};
}

function splitShellSegments(rawCmd) {
    const src = String(rawCmd ?? "");
    const segs = [];
    let cur = "";
    let quote = null;
    const flush = () => {
        const t = cur.trim();
        if (t) segs.push(t);
        cur = "";
    };
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (quote) {
            if (quote === '"' && ch === "\\" && i + 1 < src.length) {
                cur += ch + src[++i];
                continue;
            }
            cur += ch;
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            cur += ch;
            continue;
        }
        if (ch === "\\" && i + 1 < src.length) {
            cur += ch + src[++i];
            continue;
        }
        if (ch === "\n" || ch === ";" || ch === "|") {
            flush();
            if (ch === "|" && src[i + 1] === "|") i++;
            continue;
        }
        if (ch === "&" && src[i + 1] === "&") {
            flush();
            i++;
            continue;
        }
        cur += ch;
    }
    flush();
    return segs;
}

function tokenizeCommandHead(segment) {
    const tokens = [];
    let cur = "";
    let quote = null;
    let inTok = false;
    for (let i = 0; i < segment.length; i++) {
        const ch = segment[i];
        if (quote) {
            if (quote === '"' && ch === "\\" && i + 1 < segment.length) {
                cur += segment[++i];
                continue;
            }
            if (ch === quote) quote = null;
            else cur += ch;
            inTok = true;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            inTok = true;
            continue;
        }
        if (ch === "\\" && i + 1 < segment.length) {
            cur += segment[++i];
            inTok = true;
            continue;
        }
        if (/\s/.test(ch)) {
            if (inTok) {
                tokens.push(cur);
                cur = "";
                inTok = false;
                if (tokens.length >= 16) break;
            }
            continue;
        }
        cur += ch;
        inTok = true;
    }
    if (inTok) tokens.push(cur);
    return tokens;
}

function isCliCommandInvocation(rawCmd, toolName) {
    const binRe = new RegExp(`^(?:.*[\\\\/])?${toolName}(?:\\.exe)?$`, "i");
    const jsEntryRe = new RegExp(`(?:^|[\\\\/])${toolName}\\.(?:[cm]?js)$`, "i");
    for (const seg of splitShellSegments(rawCmd)) {
        const cleaned = seg.replace(/^[({`]+/, "").trim();
        const toks = tokenizeCommandHead(cleaned);
        let idx = 0;
        while (idx < toks.length) {
            const t = toks[idx];
            if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
                idx++;
                continue;
            }
            if (t === "env") {
                idx++;
                while (idx < toks.length) {
                    const a = toks[idx];
                    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) {
                        idx++;
                    } else if (/^-[CuS]$|^--(?:chdir|unset|split-string)$/.test(a)) {
                        idx += 2;
                    } else if (a.startsWith("-")) {
                        idx++;
                    } else {
                        break;
                    }
                }
                continue;
            }
            if (t === "time" || t === "command" || t === "exec") {
                idx++;
                while (idx < toks.length && toks[idx].startsWith("-")) idx++;
                continue;
            }
            if (t === "timeout") {
                idx++;
                while (idx < toks.length && toks[idx].startsWith("-")) {
                    if (/^-(?:s|k)$|^--(?:signal|kill-after)$/.test(toks[idx])) idx += 2;
                    else idx++;
                }
                if (idx < toks.length) idx++; // duration token
                continue;
            }
            if (t === "npx" || t === "pnpx" || t === "bunx") {
                idx++;
                while (idx < toks.length && toks[idx].startsWith("-")) idx++;
                continue;
            }
            break;
        }
        const head = toks[idx];
        if (!head) continue;
        if (binRe.test(head)) return true;
        if (/^(?:.*[\\/])?(?:node|bun)(?:\.exe)?$/i.test(head)) {
            let j = idx + 1;
            while (j < toks.length && toks[j].startsWith("-")) {
                if (/^-(?:r|C)$|^--(?:import|loader|require|env-file|conditions)$/.test(toks[j])) j += 2;
                else j++;
            }
            if (j < toks.length && jsEntryRe.test(toks[j])) return true;
        }
    }
    return false;
}

function isAgyToolUse(setup, call) {
    const name = String(call?.name || "");
    const args = parseToolArgs(call?.args);
    const mcpServer =
        name === "call_mcp_tool"
            ? unquoteShellArg(args.ServerName ?? args.serverName ?? args.server_name ?? "")
                  .trim()
                  .toLowerCase()
            : "";
    const mcpTool =
        name === "call_mcp_tool"
            ? unquoteShellArg(args.ToolName ?? args.toolName ?? args.tool_name ?? "")
                  .trim()
                  .toLowerCase()
            : "";
    if (setup === "plexer") {
        if (/^(?:mcp__)?plexer(?:$|[_-])/i.test(name)) return true;
        if (name === "call_mcp_tool") {
            return mcpServer === "plexer" || /^(?:mcp__)?plexer(?:$|[_-])/i.test(mcpTool);
        }
        if (name === "run_command") {
            return isCliCommandInvocation(unquoteShellArg(args.CommandLine ?? args.command), "plexer");
        }
        if (name === "read_file" || name === "view_file") {
            const target = String(args.Path ?? args.AbsolutePath ?? args.TargetFile ?? "").replace(/\\/g, "/");
            return target.endsWith("skills/plexer/SKILL.md");
        }
        return false;
    }
    if (setup === "codegraph") {
        if (/^(?:mcp__)?codegraph/i.test(name)) return true;
        if (name === "call_mcp_tool") {
            return mcpServer === "codegraph" || /^(?:mcp__)?codegraph/i.test(mcpTool);
        }
        if (name === "run_command") {
            return isCliCommandInvocation(unquoteShellArg(args.CommandLine ?? args.command), "codegraph");
        }
        return false;
    }
    return false;
}

/** Locate `transcript_full.jsonl` (falling back to `transcript.jsonl`) in the Antigravity CLI brain directory. */
export function resolveBrainTranscriptPath(conversationId, { brainDir } = {}) {
    if (!conversationId) return null;
    const base = brainDir ?? join(homedir(), ".gemini", "antigravity-cli", "brain");
    const logDir = join(base, conversationId, ".system_generated", "logs");
    const fullPath = join(logDir, "transcript_full.jsonl");
    if (existsSync(fullPath)) return fullPath;
    const compactPath = join(logDir, "transcript.jsonl");
    if (existsSync(compactPath)) return compactPath;
    return null;
}

function extractPlexerNotePayload(content) {
    const markers = ["[plexer]", "⚠ contract break:", "⚠ stale:"];
    let start = -1;
    for (const marker of markers) {
        const idx = content.indexOf(marker);
        if (idx !== -1 && (start === -1 || idx < start)) start = idx;
    }
    if (start === -1) return null;
    const end = content.indexOf("</SYSTEM_MESSAGE>", start);
    return (end > start ? content.slice(start, end) : content.slice(start)).trim();
}

function countAgyMiddleTruncations(text) {
    if (!text || !text.includes("<truncated ")) return 0;
    let count = 0;
    for (const match of text.matchAll(AGY_MIDDLE_TRUNC_RE)) {
        if (Number(match[1]) > AGY_MIDDLE_TRUNC_MIN_BYTES) count += 1;
    }
    return count;
}

/**
 * Parse an Antigravity brain transcript (`transcript_full.jsonl` or `transcript.jsonl`)
 * combined with `stream-json` summary metrics.
 */
export function parseAgyTranscript(transcriptPath, { setup = "none", stream = {}, model = "gemini-4-neon-high" } = {}) {
    const steps = [];
    if (transcriptPath && existsSync(transcriptPath)) {
        for (const rawLine of readFileSync(transcriptPath, "utf8").split("\n")) {
            const line = rawLine.trim();
            if (!line) continue;
            try {
                steps.push(JSON.parse(line));
            } catch {
                // Ignore truncated line
            }
        }
    }

    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, thinking: 0 };
    const modelBreakdown = {};
    const outside = [];
    let turns = 0;
    let calls = 0;
    let toolUses = 0;
    let notes = 0;
    let noteBytes = 0;
    let driftWarnings = 0;
    let preToolRewrites = 0;
    let leakDetected = false;
    let preToolHookErrors = 0;
    let middleTruncations = 0;
    let firstTs = null;
    let lastTs = null;

    for (const step of steps) {
        const ts = step.created_at ? Date.parse(step.created_at) : Number.NaN;
        if (Number.isFinite(ts)) {
            if (firstTs === null) firstTs = ts;
            lastTs = ts;
        }

        if ((step.type === "SYSTEM_MESSAGE" || step.type === "EPHEMERAL_MESSAGE") && typeof step.content === "string") {
            middleTruncations += countAgyMiddleTruncations(step.content);
            if (setup !== "plexer" && PLEXER_LEAK_RE.test(step.content)) {
                leakDetected = true;
            }
            if (step.source === "SYSTEM_SDK") {
                const payload = extractPlexerNotePayload(step.content);
                if (payload) {
                    notes += 1;
                    noteBytes += Buffer.byteLength(payload, "utf8");
                    if (DRIFT_WARNING_RE.test(payload)) {
                        driftWarnings += 1;
                    }
                }
            } else if (step.type === "SYSTEM_MESSAGE" && BG_TASK_PRE_TOOL_REWRITE_RE.test(step.content)) {
                preToolRewrites += 1;
            }
        } else if (step.type === "PLANNER_RESPONSE") {
            const stepInput = Number(step.input_tokens) || 0;
            const stepWrite5m = Number(step.cache_creation_tokens ?? step.cache_write_tokens) || 0;
            const stepWrite1h = Number(step.cache_write_1h_tokens) || 0;
            const stepRead = Number(step.cache_read_tokens) || 0;
            const stepOut = Number(step.output_tokens) || 0;
            const stepThink =
                typeof step.thinking_tokens === "number"
                    ? step.thinking_tokens
                    : typeof step.thinking === "string" && step.thinking.length > 0
                      ? Math.min(stepOut, Math.round(step.thinking.length / 4))
                      : 0;

            tokens.input += stepInput;
            tokens.cacheWrite5m += stepWrite5m;
            tokens.cacheWrite1h += stepWrite1h;
            tokens.cacheRead += stepRead;
            tokens.output += stepOut;
            tokens.thinking += stepThink;

            const stepModel = typeof step.model === "string" && step.model.trim() ? step.model.trim() : "unknown";
            const bucket = (modelBreakdown[stepModel] ??= {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite5m: 0,
                cacheWrite1h: 0,
                thinking: 0,
            });
            bucket.input += stepInput;
            bucket.cacheWrite5m += stepWrite5m;
            bucket.cacheWrite1h += stepWrite1h;
            bucket.cacheRead += stepRead;
            bucket.output += stepOut;
            bucket.thinking += stepThink;

            const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
            const workCalls = toolCalls.filter((call) => call?.name !== "send_message");
            if (workCalls.length > 0) {
                turns += 1;
                calls += workCalls.length;
                for (const call of workCalls) {
                    if (isAgyToolUse(setup, call)) toolUses += 1;
                    if (call.name === "run_command") {
                        const cmdArgs = parseToolArgs(call.args);
                        const cmd = unquoteShellArg(cmdArgs.CommandLine ?? cmdArgs.command);
                        if (OUTSIDE.test(cmd)) outside.push(cmd);
                    }
                }
            }
        } else if (step.type === "GENERIC" && typeof step.content === "string") {
            const body = step.content.replace(/^Created At:[^\r\n]*\r?\n(?:Completed At:[^\r\n]*\r?\n)?/, "");
            middleTruncations += countAgyMiddleTruncations(body);
            if (PRE_TOOL_REWRITE_RE.test(body.trimStart())) {
                preToolRewrites += 1;
            }
            if (/failed to unmarshal result from hook.*plexer/i.test(body)) {
                preToolHookErrors += 1;
            }
            if (
                setup !== "plexer" &&
                /(?:tool call denied by pre-tool hook: \[plexer\]|\[plexer\] (?:post-edit|Capped|Edit |No files|Identical search|Verify these))/i.test(
                    body,
                )
            ) {
                leakDetected = true;
            }
        }
    }

    // Stream-json usage provides authoritative thinking tokens on single-model runs and fallback output on timeout.
    const knownModels = Object.keys(modelBreakdown).filter((key) => key !== "unknown");
    if (knownModels.length <= 1 && (stream.thinkingTokens || 0) > 0) {
        tokens.thinking = stream.thinkingTokens;
    }
    if (tokens.output === 0 && (stream.outputTokens || 0) > 0) {
        tokens.output = stream.outputTokens;
    }

    const { usd, pricingRates } = computeAgyCostUsd({ tokens, model, modelBreakdown });
    const transcriptDurationMs = firstTs !== null && lastTs !== null && lastTs >= firstTs ? lastTs - firstTs : 0;
    const durationMs =
        typeof stream.durationMs === "number"
            ? Math.max(stream.durationMs, transcriptDurationMs)
            : transcriptDurationMs;

    return {
        tokens,
        usd,
        pricingRates,
        modelBreakdown,
        turns,
        calls,
        toolUses,
        notes,
        noteBytes,
        driftWarnings,
        preToolRewrites,
        outside,
        leakDetected,
        preToolHookErrors,
        middleTruncations,
        durationMs,
        stepCount: steps.length,
    };
}

/** Cleanly shut down a per-run `plexerd` Unix socket daemon (authenticating with `daemon.token` when present). */
export async function shutdownBenchDaemon(sockPath) {
    if (!sockPath) return;
    const tokenPath = join(dirname(sockPath), "daemon.token");
    await new Promise((resolveDone) => {
        if (!existsSync(sockPath)) {
            resolveDone();
            return;
        }
        let token = null;
        try {
            if (existsSync(tokenPath)) token = readFileSync(tokenPath, "utf8").trim() || null;
        } catch {
            // Ignore unreadable token
        }
        const sock = createConnection(sockPath);
        const timer = setTimeout(() => {
            sock.destroy();
            resolveDone();
        }, 400);
        sock.on("connect", () => {
            const payload = token ? { id: 1, type: "shutdown", token } : { id: 1, type: "shutdown" };
            sock.write(`${JSON.stringify(payload)}\n`);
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
    rmSync(tokenPath, { force: true });
}

function runAgyProcess({ args, workDir, env, timeoutMs }) {
    return new Promise((resolveDone) => {
        const startedAt = Date.now();
        const child = spawn("agy", args, {
            cwd: workDir,
            env,
            stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let killTimer = null;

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
            }, 5000);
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

/** Run one non-root Antigravity dry check for a task and setup (no API call). */
export async function dryRunAgy(task, setup, { model = "gemini-4-neon-high", checkTests = true, plexerEnv = {} } = {}) {
    const safePlexerEnv = parsePlexerEnvOverrides(plexerEnv);
    await prepareTaskDirect(task);
    const runDir = mkdtempSync(RUN_PREFIX);
    const sterileHome = createSterileBenchHome(`${task.project}-${setup}`, {
        tmpRoot: "/var/tmp",
        includePlexerShim: setup === "plexer",
    });
    let sockPath = null;
    try {
        const { workDir, env: toolchainEnv } = materializeRunDirect(task, runDir);
        const configured = configureAgyArm({
            setup,
            workDir,
            runDir,
            sterileHome,
            toolchainEnv,
            model,
            plexerEnv: safePlexerEnv,
        });
        sockPath = configured.sockPath;
        verifyAgyIsolation({
            setup,
            workDir,
            sterileHomeDir: sterileHome.homeDir,
            env: configured.env,
            model,
            packedPlexerPrefix: configured.packedPlexerPrefix,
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

/** Run one live Antigravity session on one task with one setup, then grade via the project's tests. */
export async function solveAgy({
    task,
    setup,
    model,
    effort = "high",
    explicitEffort = false,
    minutes = DEFAULT_MINUTES,
    brainDir = undefined,
    plexerEnv = {},
}) {
    const safePlexerEnv = parsePlexerEnvOverrides(plexerEnv);
    await prepareTaskDirect(task);
    const effectiveEffort = resolveAgyEffort(model, effort, explicitEffort);
    const runDir = mkdtempSync(RUN_PREFIX);
    const sterileHome = createSterileBenchHome(`${task.project}-${task.commit.slice(0, 8)}-${setup}`, {
        tmpRoot: "/var/tmp",
        includePlexerShim: setup === "plexer",
    });
    let sockPath = null;
    try {
        const { workDir, env: toolchainEnv } = materializeRunDirect(task, runDir);
        const configured = configureAgyArm({
            setup,
            workDir,
            runDir,
            sterileHome,
            toolchainEnv,
            model,
            plexerEnv: safePlexerEnv,
        });
        sockPath = configured.sockPath;
        verifyAgyIsolation({
            setup,
            workDir,
            sterileHomeDir: sterileHome.homeDir,
            env: configured.env,
            model,
            packedPlexerPrefix: configured.packedPlexerPrefix,
        });

        const args = buildAgyCliArgs({
            setup,
            model,
            effort: effectiveEffort,
            prompt: task.request,
        });
        const proc = await runAgyProcess({
            args,
            workDir,
            env: configured.env,
            timeoutMs: minutes * 60_000,
        });
        const stream = parseAgyStreamJson(proc.stdout, proc.stderr, proc.exitCode);
        const transcriptPath = resolveBrainTranscriptPath(stream.conversationId, { brainDir });
        const parsed = parseAgyTranscript(transcriptPath, { setup, stream, model });

        // Capture agent diff before tests reset test files.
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
                stream.authOrQuotaError ||
                    stream.isError ||
                    proc.exitCode !== 0 ||
                    !stream.hasResult ||
                    (!transcriptPath && parsed.tokens.output === 0),
            );

        const durationMs = parsed.durationMs > 0 ? parsed.durationMs : proc.wallMs;
        const row = {
            project: task.project,
            commit: task.commit,
            setup,
            agent: "agy",
            model,
            effort: effectiveEffort,
            conversationId: stream.conversationId,
            technical,
            passed,
            timedOut: proc.timedOut,
            leakDetected: parsed.leakDetected,
            usd: parsed.usd,
            pricingRates: parsed.pricingRates,
            modelBreakdown: parsed.modelBreakdown,
            tokens: parsed.tokens,
            turns: parsed.turns,
            seconds: Math.round(durationMs / 1000),
            calls: parsed.calls,
            toolUses: parsed.toolUses,
            notes: parsed.notes,
            noteBytes: parsed.noteBytes,
            driftWarnings: parsed.driftWarnings,
            preToolRewrites: parsed.preToolRewrites,
            preToolHookErrors: parsed.preToolHookErrors,
            middleTruncations: parsed.middleTruncations,
            plexerEnv: configured.plexerEnv,
            setupSeconds: Math.round(configured.setupSeconds * 10) / 10,
            outside: parsed.outside,
            ...(stream.authOrQuotaError ? { errorReason: stream.authOrQuotaError } : {}),
        };
        return { row, planUsed: 0 };
    } finally {
        await shutdownBenchDaemon(sockPath);
        sterileHome.cleanup();
        rmSync(runDir, { recursive: true, force: true });
    }
}
