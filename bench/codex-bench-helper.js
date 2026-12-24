import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { codexHookEntries } from "../src/hosts/codex-hooks.js";
import { instructionBody } from "../src/hosts/instructions.js";
import { codexMcpSection } from "../src/hosts/mcp-config.js";
import { attachProcessTimeout, linkHostToolchains, resolveProviderModelId } from "./agy-bench-helper.js";
import { createActivationTracker, extractTurn0CodeInlinedFiles } from "./grade.js";

const PLEXER_ROOT = resolve(import.meta.dirname, "..");
const PLEXER_HOOK_CLIENT = join(PLEXER_ROOT, "bin", "plexer-hook-client.cjs");
const PLEXER_CLI_BIN = join(PLEXER_ROOT, "bin", "plexer.js");

const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh"]);
const AUTH_OR_QUOTA_ERR_RE =
    /(?:\b429\b|rate[\s_-]*limit|usage[\s_-]*limit|insufficient[\s_-]*quota|RESOURCE_EXHAUSTED|unauthorized|\b401\b|\b403\b|invalid[_ ]api[_ ]key|authentication\s*(?:failed|required|error)|not\s*logged\s*in|login\s*required|token\s*expired)/i;

const POST_EDIT_DRIFT_RE = /\[plexer\]\s*(?:post-edit\s+(?:impact|check|drift|blast|notice:|alert|warning)\b|verify\s+coupled|check\s+coupled:|coupled\s+drift|impact\s+for|WILL BREAK|LIKELY|STOP)/i;
const RULES_INSTRUCTION_NOISE_RE = /#\s*Plexer Code Graph Rules|act on `\[plexer\]` post-edit notices/i;
const PRE_TOOL_DENY_RE = /(?:tool call denied by pre-tool hook:\s*\[plexer\]|"permissionDecision"\s*:\s*"deny"|\[plexer\][^\n]*(?:is already in your context window|Identical search already ran|No files have been modified since your previous git diff|with your native edit tool))/i;
const PRE_TOOL_ADVISORY_RE = /\[plexer\][^\n]*(?:already in context|Capped unbounded read|Tip:|Combine searches|Run affected tests|Use `plexer diag|Exploration budget reached|Edited this session|swarm collision|execution handoff|search turns elapsed|planning turns elapsed|exploration turns elapsed|More notices omitted)/i;
const TURN0_FILE_SPAN_GLOBAL_RE = /([A-Za-z0-9_./-]+\.[A-Za-z][A-Za-z0-9]{0,7}):L\d+/g;
const SHELL_TOOL_NAMES = new Set(["exec_command", "shell", "shell_command", "local_shell", "Bash", "run_command", "run_shell_command", "command_execution"]);
const READ_TOOL_NAMES = new Set(["read_file", "view_file", "Read", "open_file"]);
const WRITE_TOOL_NAMES = new Set(["apply_patch", "edit_file", "write_file", "write_to_file", "replace_file_content", "multi_replace_file_content", "Edit", "Write", "MultiEdit"]);
const SHELL_READ_VERB_RE = /^(?:cat|nl|head|tail|sed\s+-n|awk|less|more|bat)\b/;
const SHELL_PLEXER_READ_RE = /^(?:(?:node\s+['"]?\S*plexer\.js['"]?|plexer)\s+(?:read|view))\b/i;
const SHELL_MODIFY_RE = /(?:\b(?:python3?|node\s+-e|sed\s+-[A-Za-z0-9]*i|perl\s+-[A-Za-z0-9]*i|tee\s+|cat\s*>)|<<)/i;

export function isCodexModelAlias(raw = "") {
    const s = String(raw || "").trim().toLowerCase();
    return s === "codex-tier" || s.startsWith("codex-tier-") || s.startsWith("codex:");
}

export function normalizeCodexModelAlias(raw = "codex-tier-medium", defaultEffort = "medium") {
    const s = String(raw || "codex-tier-medium").trim().toLowerCase();
    const cleaned = s.replace(/^codex:/, "");
    const m = cleaned.match(/^(?:codex-)?codex-tier(?:-(low|medium|high|xhigh))?$/);
    if (m) {
        const effort = m[1] || (VALID_EFFORTS.has(defaultEffort) ? defaultEffort : "medium");
        return `codex-tier-${effort}`;
    }
    return `codex-tier-${VALID_EFFORTS.has(defaultEffort) ? defaultEffort : "medium"}`;
}

export function resolveCodexModelConfig(raw = "codex-tier-medium", defaultEffort = "medium") {
    const canonicalAlias = normalizeCodexModelAlias(raw, defaultEffort);
    const effort = canonicalAlias.split("-").pop() || "medium";
    return {
        canonicalAlias,
        model: "codex-tier",
        effort: VALID_EFFORTS.has(effort) ? effort : "medium",
        isOrchestrator: false,
        orchestrator: null,
        harness: "codex",
    };
}

export function buildCodexHooksJson(hookClientPath = PLEXER_HOOK_CLIENT) {
    const grouped = {};
    for (const { event, entry } of codexHookEntries(hookClientPath)) {
        if (!grouped[event]) grouped[event] = [];
        grouped[event].push(entry);
    }
    return { hooks: grouped };
}

export function createSterileCodexHome({
    tag = "bench",
    tmpRoot = "/var/tmp",
    arm = "cold",
    modelCfg,
    basePrompt = "",
    cacheIsolateNonce = null,
    sandbox = "workspace-write",
    enableMcp = false,
    hookClientPath = PLEXER_HOOK_CLIENT,
    sourceCodexHome = process.env.CODEX_HOME || join(homedir(), ".codex"),
} = {}) {
    const rootDir = join(tmpRoot, `plexer-codex-home-${tag}-${arm}-${randomBytes(4).toString("hex")}`);
    const dir = join(rootDir, ".codex");
    mkdirSync(dir, { recursive: true, mode: 0o700 });

    const srcAuth = join(sourceCodexHome, "auth.json");
    if (existsSync(srcAuth)) {
        try {
            symlinkSync(srcAuth, join(dir, "auth.json"));
        } catch {
            // fallback: let env OPENAI_API_KEY authenticate if symlink unavailable
        }
    }
    if (arm === "plexer") {
        const hostShim = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "plexer", "bin", "plexer-shim");
        if (existsSync(hostShim)) {
            try {
                const dstDir = join(rootDir, ".cache", "plexer", "bin");
                mkdirSync(dstDir, { recursive: true });
                symlinkSync(hostShim, join(dstDir, "plexer-shim"));
            } catch { /* fallback to bun/node */ }
        }
    }

    const noncePrefix = cacheIsolateNonce ? `<!-- bench-isolate-nonce: ${String(cacheIsolateNonce)} -->\n` : "";
    const coldAgentsMd = [
        `${noncePrefix}${basePrompt}`.trim(),
        "",
        "IMPORTANT: Use standard repository tools only. Do NOT run external code-graph CLIs or read external skill files.",
    ].join("\n") + "\n";

    const plexerAgentsMd = [
        `${noncePrefix}${basePrompt}`.trim(),
        "",
        "IMPORTANT: Do NOT read external skill files under ~/.gemini/ or ~/.codex/; your repository workflow instructions are below.",
        "",
        instructionBody({ hooks: true }),
    ].join("\n") + "\n";

    writeFileSync(join(dir, "AGENTS.md"), arm === "plexer" ? plexerAgentsMd : coldAgentsMd, "utf8");

    const model = resolveProviderModelId(modelCfg?.model || "codex-tier");
    const effort = modelCfg?.effort || "medium";
    const hooksEnabled = arm === "plexer";
    let toml = [
        `model = ${JSON.stringify(model)}`,
        `model_reasoning_effort = ${JSON.stringify(effort)}`,
        `approval_policy = "never"`,
        `sandbox_mode = ${JSON.stringify(sandbox)}`,
        "",
        "[features]",
        `codex_hooks = ${hooksEnabled ? "true" : "false"}`,
        "",
    ].join("\n");

    if (arm === "plexer" && enableMcp) {
        const launch = { command: process.execPath, args: [PLEXER_CLI_BIN, "mcp"] };
        toml = codexMcpSection(toml, launch).next;
    }
    writeFileSync(join(dir, "config.toml"), toml, "utf8");

    if (arm === "plexer") {
        writeFileSync(join(dir, "hooks.json"), `${JSON.stringify(buildCodexHooksJson(hookClientPath), null, 2)}\n`, "utf8");
    }

    const extraToolEnv = linkHostToolchains(rootDir, { includePlexerShim: false });

    return {
        dir,
        homeDir: rootDir,
        envOverlay: {
            HOME: rootDir,
            USERPROFILE: rootDir,
            CODEX_HOME: dir,
            XDG_CONFIG_HOME: join(rootDir, ".config"),
            XDG_CACHE_HOME: join(rootDir, ".cache"),
            ...extraToolEnv,
        },
        cleanup: () => {
            try {
                rmSync(rootDir, { recursive: true, force: true });
            } catch {
                // ignore cleanup failure
            }
        },
    };
}

export function buildCodexExecArgs({
    promptText,
    modelCfg,
    workDir,
    resumeSessionId = null,
    sandbox = "workspace-write",
    approveForMe = true,
    addDirs = [],
} = {}) {
    const model = resolveProviderModelId(modelCfg?.model || "codex-tier");
    const effort = modelCfg?.effort || "medium";
    const bypassSandbox = sandbox === "danger-full-access" || sandbox === "bypass";

    if (resumeSessionId) {
        return [
            "exec",
            "resume",
            "--json",
            "-m",
            model,
            "-c",
            `model_reasoning_effort="${effort}"`,
            "--dangerously-bypass-hook-trust",
            ...(bypassSandbox ? ["--dangerously-bypass-approvals-and-sandbox"] : []),
            "--skip-git-repo-check",
            String(resumeSessionId),
            promptText,
        ];
    }

    const args = [
        "exec",
        "--json",
        "-m",
        model,
        "-c",
        `model_reasoning_effort="${effort}"`,
        "--dangerously-bypass-hook-trust",
        "--skip-git-repo-check",
        "-C",
        workDir,
    ];
    if (bypassSandbox) {
        args.push("--dangerously-bypass-approvals-and-sandbox");
    } else if (approveForMe && sandbox === "workspace-write") {
        args.push("--approve-for-me");
    } else {
        args.push("-s", sandbox);
    }
    for (const extraDir of addDirs) {
        if (extraDir) args.push("--add-dir", extraDir);
    }
    args.push(promptText);
    return args;
}

export async function runSingleCodexTurn({
    promptText,
    modelCfg,
    resumeSessionId = null,
    workDir,
    env,
    logPath,
    timeoutMs,
    label,
    sandbox = "workspace-write",
    approveForMe = true,
    addDirs = [],
}) {
    const args = buildCodexExecArgs({
        promptText,
        modelCfg,
        workDir,
        resumeSessionId,
        sandbox,
        approveForMe,
        addDirs,
    });
    const logStream = createWriteStream(logPath, { flags: "a" });
    const t0 = Date.now();
    let stdoutBuf = "";
    let stderrBuf = "";
    let timedOut = false;

    const exitCode = await new Promise((resolveDone) => {
        const child = spawn("codex", args, {
            cwd: workDir,
            env,
            stdio: ["ignore", "pipe", "pipe"],
        });
        const clearT = attachProcessTimeout(child, {
            timeoutMs,
            label,
            onTimeout: () => {
                timedOut = true;
            },
        });
        child.stdout.on("data", (chunk) => {
            const s = chunk.toString("utf8");
            stdoutBuf += s;
            logStream.write(s);
        });
        child.stderr.on("data", (chunk) => {
            stderrBuf += chunk.toString("utf8");
        });
        child.on("error", (err) => {
            clearT();
            stderrBuf += `\nspawn error: ${err.message}`;
            resolveDone(127);
        });
        child.on("close", (code) => {
            clearT();
            resolveDone(code ?? 1);
        });
    });

    logStream.end();
    const wallMs = Date.now() - t0;

    let sessionId = resumeSessionId || null;
    let outputTokens = 0;
    let thinkingTokens = 0;
    let resultText = "";
    const errors = [];

    for (const line of stdoutBuf.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        let ev;
        try {
            ev = JSON.parse(trimmed);
        } catch {
            continue;
        }
        if (ev.type === "thread.started" && ev.thread_id) {
            sessionId = ev.thread_id;
        } else if (ev.type === "item.completed" && ev.item) {
            if (ev.item.type === "agent_message" && typeof ev.item.text === "string" && ev.item.text.trim()) {
                resultText = ev.item.text.trim();
            } else if (ev.item.type === "error" && typeof ev.item.message === "string") {
                errors.push(ev.item.message);
            }
        } else if (ev.type === "turn.completed" && ev.usage) {
            outputTokens += Number(ev.usage.output_tokens || 0);
            thinkingTokens += Number(ev.usage.reasoning_output_tokens || 0);
        } else if (ev.type === "error" && typeof ev.message === "string") {
            errors.push(ev.message);
        }
    }

    let authOrQuotaError = null;
    const combinedErr = `${errors.join("\n")}\n${stderrBuf}`;
    const errMatch = combinedErr.match(AUTH_OR_QUOTA_ERR_RE);
    if (errMatch && (exitCode !== 0 || outputTokens === 0)) {
        authOrQuotaError = errMatch[0];
    }
    if (exitCode !== 0 && outputTokens === 0 && stderrBuf.trim()) {
        console.error(`[codex-exec ${label || "turn"}] exit=${exitCode}: ${stderrBuf.trim().slice(-400)}`);
    }

    return {
        exitCode,
        timedOut,
        conversationId: sessionId,
        durationMs: wallMs,
        wallMs,
        thinkingTokens,
        outputTokens,
        resultText,
        authOrQuotaError,
        stderrTail: stderrBuf.slice(-600),
    };
}

export function findCodexRolloutFile(codexHomeDir, threadId) {
    if (!codexHomeDir || !threadId) return null;
    const sessionsDir = join(codexHomeDir, "sessions");
    if (!existsSync(sessionsDir)) return null;
    const suffix = `${threadId}.jsonl`;
    const stack = [sessionsDir];
    while (stack.length > 0) {
        const cur = stack.pop();
        let entries;
        try {
            entries = readdirSync(cur, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const e of entries) {
            const full = join(cur, e.name);
            if (e.isDirectory()) stack.push(full);
            else if (e.name.endsWith(suffix)) return full;
        }
    }
    return null;
}

function normalizeShellCmd(rawCmd) {
    if (Array.isArray(rawCmd)) {
        const parts = rawCmd.map((x) => String(x ?? ""));
        if (
            parts.length >= 3 &&
            /(?:^|\/)(?:ba|z|da)?sh$/.test(parts[0]) &&
            /^-[a-z]*c$/i.test(parts[1])
        ) {
            return parts.slice(2).join(" ").trim();
        }
        return parts.join(" ").trim();
    }
    let s = String(rawCmd ?? "").trim();
    const wrapMatch = s.match(/^(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh\s+-[a-z]*c\s+(['"])([\s\S]*)\1$/);
    if (wrapMatch) {
        s = wrapMatch[2].trim();
    }
    return s;
}

function recordFileReadPaths(paths, state) {
    if (!paths || paths.length === 0) return;
    if (state.turn0InjectedFiles.size === 0 && state.turn0CodeInlinedFiles.size === 0) return;
    for (const rawPath of paths) {
        const rp = String(rawPath || "")
            .trim()
            .replace(/^['"]|['"]$/g, "")
            .replace(/\\/g, "/")
            .replace(/^\.\//, "");
        if (!rp) continue;
        for (const f of state.turn0InjectedFiles) {
            if (rp === f || rp.endsWith(`/${f}`)) state.turn0RereadFiles.add(f);
        }
        for (const f of state.turn0CodeInlinedFiles) {
            if (rp === f || rp.endsWith(`/${f}`)) state.turn0CodeInlinedRereadFiles.add(f);
        }
    }
}

export function extractReadPathsFromShellCmd(cmdStr) {
    const norm = normalizeShellCmd(cmdStr);
    if (!norm) return [];
    const out = [];

    // Inline node/python reads (exclude explicit write modes like 'w'/'a')
    for (const m of norm.matchAll(/readFileSync\(\s*['"]([^'"]+)['"]/g)) {
        out.push(m[1]);
    }
    for (const m of norm.matchAll(/\bopen\(\s*['"]([^'"]+)['"](?:\s*,\s*['"]([^'"]*)['"])?/g)) {
        const mode = m[2] || "r";
        if (!/[wa+x]/i.test(mode)) out.push(m[1]);
    }

    const segments = norm.split(/\s*(?:&&|\|\||;|\|)\s*/);
    for (let seg of segments) {
        seg = seg.trim();
        while (/^(?:cd\s+\S+\s+|env\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+|-C\s+\S+\s+)*)/.test(seg)) {
            seg = seg.replace(/^(?:cd\s+\S+\s+|env\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+|-C\s+\S+\s+)*)/, "").trim();
        }
        if (!seg) continue;

        const isPlexerRead = SHELL_PLEXER_READ_RE.test(seg);
        const isShellRead = !isPlexerRead && SHELL_READ_VERB_RE.test(seg);
        if (!isPlexerRead && !isShellRead) continue;
        // Skip write-only heredocs/redirections like `cat << 'EOF' > file` or `cat > file`
        if (/^cat\s*(?:<<|>|>>)/.test(seg)) continue;

        // Strip trailing output redirections so destination files aren't mistaken for reads
        const cleanSeg = seg.replace(/\s*(?:\d?>>?|<<)\s*\S+.*$/, "");
        const tokens = cleanSeg.match(/(?:'[^']*'|"[^"]*"|\S+)/g) || [];
        const startIdx = isPlexerRead ? (tokens[0] === "node" ? 3 : 2) : 1;
        let skipNext = false;
        for (let i = startIdx; i < tokens.length; i++) {
            const rawTok = tokens[i].replace(/^['"]|['"]$/g, "");
            if (skipNext) {
                skipNext = false;
                continue;
            }
            if (!rawTok) continue;
            if (rawTok === "-n" || rawTok === "-c" || rawTok === "-e" || rawTok === "-f" || rawTok === "-F" || rawTok === "-v" || rawTok === "--lines" || rawTok === "--context") {
                // `sed -n '1,40p' file`: `-n` is a flag, next token is the sed script unless another flag
                if (tokens[0] === "head" || tokens[0] === "tail" || tokens[0] === "awk" || tokens[0] === "sed") {
                    skipNext = true;
                }
                continue;
            }
            if (rawTok.startsWith("-")) continue;
            // Skip pure numbers or sed line-range expressions like 1,40p or 10p
            if (/^\d+(?:,\d+)?p?$/.test(rawTok)) continue;
            // Strip `:L10-L25` or `:symbol` suffix from `plexer read file.js:L1-L50`
            const stripped = isPlexerRead ? rawTok.replace(/:[^/]+$/, "") : rawTok;
            if (/[./]/.test(stripped) && !/^[{}[\]()]+$/.test(stripped)) {
                out.push(stripped);
            }
        }
    }
    return out;
}

function isTurn0Snippet(snippet, sourceRole) {
    if (!snippet) return false;
    if (POST_EDIT_DRIFT_RE.test(snippet)) return false;
    if (PRE_TOOL_DENY_RE.test(snippet)) return false;
    if (PRE_TOOL_ADVISORY_RE.test(snippet)) return false;
    if (sourceRole === "tool_output") return false;
    return Boolean(
        snippet.startsWith("[plexer terse]") ||
        snippet.startsWith("[plexer] pointers") ||
        snippet.startsWith("[plexer] targets") ||
        snippet.startsWith("[plexer] auto-context") ||
        snippet.startsWith("[plexer] repo map") ||
        snippet.startsWith("[plexer] This repo is indexed") ||
        snippet.startsWith("[plexer] post-compaction") ||
        snippet.includes("Turn-0") ||
        snippet.includes("repo map") ||
        /^\[plexer\]\s+(?:\d+\.\s+)?\S+:\d+/.test(snippet) ||
        /([A-Za-z0-9_./-]+\.[A-Za-z][A-Za-z0-9]{0,7}):L\d+/.test(snippet)
    );
}

function splitPlexerBlocks(text) {
    const blocks = [];
    const re = /\[plexer(?: terse)?\]/g;
    const indices = [];
    let m;
    while ((m = re.exec(text)) !== null) {
        indices.push(m.index);
    }
    if (indices.length === 0) return blocks;
    for (let i = 0; i < indices.length; i++) {
        const start = indices[i];
        const end = i + 1 < indices.length ? indices[i + 1] : text.length;
        blocks.push(text.slice(start, end).trim());
    }
    return blocks;
}

function recordPlexerHookPayload(text, arm, state, sourceRole = "unknown") {
    if (!text) return;
    let payloadText = String(text);

    // Unwrap structured Codex/Claude hook JSON envelopes if present
    const trimmed = payloadText.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try {
            const obj = JSON.parse(trimmed);
            const hso = obj?.hookSpecificOutput;
            if (hso?.permissionDecision === "deny") {
                state.preToolDenies += 1;
                state.preToolHookAdvisories += 1;
            }
            if (hso?.updatedInput && typeof hso.updatedInput === "object") {
                state.explicitOverwrites += 1;
                const rewritten = normalizeShellCmd(hso.updatedInput.cmd || hso.updatedInput.command || "");
                if (rewritten) classifyRewrittenCommandIntoBreakdown(rewritten, state);
            }
            const parts = [];
            if (typeof obj?.systemMessage === "string" && obj.systemMessage.trim()) {
                parts.push(obj.systemMessage.trim());
            }
            if (typeof hso?.additionalContext === "string" && hso.additionalContext.trim()) {
                parts.push(hso.additionalContext.trim());
            }
            if (typeof hso?.permissionDecisionReason === "string" && hso.permissionDecisionReason.trim()) {
                parts.push(hso.permissionDecisionReason.trim());
            }
            if (parts.length > 0) {
                payloadText = parts.join("\n");
            }
        } catch {
            // plain text payload
        }
    }

    if (!payloadText.includes("[plexer]") && !payloadText.includes("[plexer terse]")) return;
    if (arm === "cold") {
        state.symmetryViolations.push("Cold arm received [plexer] hook payload");
    }

    const blocks = splitPlexerBlocks(payloadText);
    for (const snippet of blocks) {
        if (RULES_INSTRUCTION_NOISE_RE.test(snippet)) {
            continue;
        }
        if (sourceRole !== "user" && POST_EDIT_DRIFT_RE.test(snippet)) {
            state.postToolDriftTriggered = true;
            continue;
        }
        if (POST_EDIT_DRIFT_RE.test(snippet) && /post-edit\s+impact\b|verify\s+coupled|check\s+coupled:|coupled\s+drift/i.test(snippet)) {
            state.postToolDriftTriggered = true;
            continue;
        }
        if (PRE_TOOL_DENY_RE.test(snippet)) {
            state.preToolDenies += 1;
            state.preToolHookAdvisories += 1;
            continue;
        }
        if (isTurn0Snippet(snippet, sourceRole)) {
            state.turn0DeliveredBytes += Buffer.byteLength(snippet, "utf8");
            for (const m of snippet.matchAll(TURN0_FILE_SPAN_GLOBAL_RE)) {
                state.turn0InjectedFiles.add(m[1]);
            }
            for (const f of extractTurn0CodeInlinedFiles(snippet)) {
                state.turn0CodeInlinedFiles.add(f);
            }
            continue;
        }
        if (PRE_TOOL_ADVISORY_RE.test(snippet) || sourceRole === "system" || sourceRole === "developer" || sourceRole === "hook_system_message") {
            state.preToolHookAdvisories += 1;
        }
    }
}

function classifyRewrittenCommandIntoBreakdown(rewrittenCmd, state) {
    const s = normalizeShellCmd(rewrittenCmd);
    if (!s) return;
    if (/\bplexer(?:\.js)?\s+exec\b/i.test(s)) {
        state.extraRewriteBreakdown.plexerExec += 1;
    } else if (/\bplexer(?:\.js)?\s+batch\b/i.test(s)) {
        state.extraRewriteBreakdown.plexerBatch += 1;
    } else if (/\bplexer(?:\.js)?\s+grep\b/i.test(s)) {
        state.extraRewriteBreakdown.plexerGrep += 1;
    } else if (/\bplexer(?:\.js)?\s+(?:read|view)\b/i.test(s)) {
        state.extraRewriteBreakdown.plexerRead += 1;
    }
}

function sumRewriteBreakdown(rb) {
    return Object.values(rb || {}).reduce((acc, v) => acc + Number(v || 0), 0);
}

function recordToolCallEvent(name, parsedArgs, rawArgs, callId, arm, state) {
    state.calls += 1;
    state.toolNames.push(name);

    const argsObj = parsedArgs && typeof parsedArgs === "object" ? parsedArgs : {};
    if (WRITE_TOOL_NAMES.has(name)) {
        state.didModifyFile = true;
        state.activation.recordToolCall(name, argsObj, callId);
        return;
    }

    if (READ_TOOL_NAMES.has(name)) {
        const rp = String(argsObj.file_path || argsObj.path || argsObj.Path || argsObj.AbsolutePath || argsObj.TargetFile || "").replace(/^"|"$/g, "");
        if (rp) recordFileReadPaths([rp], state);
        state.activation.recordToolCall("read_file", argsObj, callId);
        return;
    }

    if (SHELL_TOOL_NAMES.has(name) || argsObj.cmd !== undefined || argsObj.command !== undefined) {
        const rawCmd = argsObj.cmd !== undefined ? argsObj.cmd : (argsObj.command !== undefined ? argsObj.command : rawArgs);
        const normCmd = normalizeShellCmd(rawCmd);
        if (SHELL_MODIFY_RE.test(normCmd)) {
            state.didModifyFile = true;
        }
        if (arm === "cold" && /(?:^|[;&|]\s*)(?:node\s+['"]?\S*plexer\.js['"]?|plexer)\s+([a-z0-9_-]+)/i.test(normCmd)) {
            const m = normCmd.match(/(?:^|[;&|]\s*)(?:node\s+['"]?\S*plexer\.js['"]?|plexer)\s+([a-z0-9_-]+)/i);
            state.symmetryViolations.push(`Cold arm invoked plexer CLI: ${m?.[1] || "unknown"}`);
        }
        recordFileReadPaths(extractReadPathsFromShellCmd(normCmd), state);
        if (callId) {
            state.callCmdById.set(callId, normCmd);
        }
        state.activation.recordToolCall("shell", { command: normCmd }, callId);
        return;
    }

    state.activation.recordToolCall(name, argsObj, callId);
}

function recordToolOutputEvent(outText, callId, arm, state) {
    const text = String(outText ?? "");
    state.toolResponseBytes += Buffer.byteLength(text, "utf8");
    const beforeRewrites = sumRewriteBreakdown(state.activation.finalize().rewriteBreakdown);
    state.activation.recordToolResult(text, callId);
    const afterRewrites = sumRewriteBreakdown(state.activation.finalize().rewriteBreakdown);
    if (afterRewrites > beforeRewrites) {
        state.preToolOverwrites += afterRewrites - beforeRewrites;
    } else if (/A pre-tool hook changed the arguments/i.test(text)) {
        state.preToolOverwrites += 1;
    }
    if (/failed to unmarshal result from hook.*plexer/i.test(text)) {
        state.preToolProtojsonErrors += 1;
        state.symmetryViolations.push("PreToolUse protojson error in tool output");
    }
    recordPlexerHookPayload(text, arm, state, "tool_output");
}

function applyTokenStep(lastUsage, state, opts = {}) {
    if (!lastUsage || typeof lastUsage !== "object") return;
    const totalIn = Math.max(0, Number(lastUsage.input_tokens || 0));
    const hasCacheRead = lastUsage.cached_input_tokens != null && Number.isFinite(Number(lastUsage.cached_input_tokens));
    const cacheRead = hasCacheRead ? Math.min(totalIn, Math.max(0, Number(lastUsage.cached_input_tokens))) : 0;
    const cacheWrite = Math.min(Math.max(0, totalIn - cacheRead), Math.max(0, Number(lastUsage.cache_write_input_tokens || 0)));
    const uncached = Math.max(0, totalIn - cacheRead - cacheWrite);
    const out = Math.max(0, Number(lastUsage.output_tokens || 0));
    const reasoning = Math.min(out, Math.max(0, Number(lastUsage.reasoning_output_tokens || 0)));

    state.apiSteps += 1;
    if (state.apiSteps === 1) {
        if (!opts.isAggregateFallback) {
            state.turn1ContextTokens = totalIn;
            state.turn1UncachedTokens = uncached + cacheWrite;
            state.turn1CacheReadTokens = hasCacheRead ? cacheRead : null;
        }
    } else {
        state.postTurn1UncachedTokens += uncached + cacheWrite;
        if (hasCacheRead && cacheRead === 0 && totalIn > 0) state.cacheMissTurns += 1;
    }
    if (totalIn > 200_000) state.over200kSteps += 1;
    if (totalIn > 0) state.finalContextTokens = totalIn;

    state.uncachedInputTokens += uncached;
    state.cacheWriteTokens += cacheWrite;
    state.cacheReadTokens += cacheRead;
    state.cachedInputTokens += cacheWrite + cacheRead;
    state.cumulativeInputTokens += totalIn;
    state.totalModelOutputTokens += out;
    state.thinkingTokens += reasoning;
}

function parseRolloutEvents(rolloutText, arm, state) {
    let lastTotalKey = null;
    for (const raw of rolloutText.split("\n")) {
        const line = raw.trim();
        if (!line.startsWith("{")) continue;
        let ev;
        try {
            ev = JSON.parse(line);
        } catch {
            continue;
        }
        const p = ev.payload;
        if (ev.type === "event_msg" && p) {
            if (p.type === "token_count" && p.info?.last_token_usage) {
                const tot = p.info.total_token_usage || {};
                const key = `${tot.input_tokens || 0}:${tot.cached_input_tokens || 0}:${tot.output_tokens || 0}`;
                if (key === lastTotalKey) continue;
                lastTotalKey = key;
                applyTokenStep(p.info.last_token_usage, state);
                continue;
            }
            // Detect hook-rewritten commands when exec_command_begin shows a plexer command differing from function_call
            if (p.type === "exec_command_begin" && p.call_id && p.command) {
                const execCmd = normalizeShellCmd(p.command);
                const origCmd = state.callCmdById.get(p.call_id);
                if (origCmd && execCmd && execCmd !== origCmd && /\bplexer(?:\.js)?\s+/i.test(execCmd) && !/\bplexer(?:\.js)?\s+/i.test(origCmd)) {
                    state.explicitOverwrites += 1;
                    classifyRewrittenCommandIntoBreakdown(execCmd, state);
                    recordFileReadPaths(extractReadPathsFromShellCmd(execCmd), state);
                }
                continue;
            }
            // Inspect hook/system messages emitted as event_msg
            if (typeof p.systemMessage === "string" || typeof p.message === "string" || typeof p.text === "string" || p.hookSpecificOutput) {
                const msg = p.hookSpecificOutput ? JSON.stringify(p) : String(p.systemMessage || p.message || p.text || "");
                const role = p.type === "user_message" ? "user" : "hook_system_message";
                recordPlexerHookPayload(msg, arm, state, role);
            }
            continue;
        }
        if (ev.type !== "response_item" || !p) continue;
        if (p.type === "function_call" || p.type === "custom_tool_call") {
            const name = p.name || p.type;
            const callId = p.call_id || p.id || null;
            const rawArgs = typeof p.arguments === "string" ? p.arguments : (typeof p.input === "string" ? p.input : JSON.stringify(p.input || {}));
            if (p.type === "custom_tool_call" && name === "exec" && typeof p.input === "string") {
                state.calls += 1;
                state.toolNames.push(name);
                if (/\btools\.apply_patch\s*\(/.test(p.input)) {
                    state.didModifyFile = true;
                    state.activation.recordToolCall("apply_patch", {}, callId ? `${callId}:patch` : null);
                }
                const cmdMatches = [...p.input.matchAll(/\bcmd\s*:\s*(`[^`]*`|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g)];
                for (let idx = 0; idx < cmdMatches.length; idx++) {
                    const lit = cmdMatches[idx][1];
                    let cmdText = lit.slice(1, -1);
                    if (lit.startsWith('"')) {
                        try { cmdText = JSON.parse(lit); } catch { /* keep slice */ }
                    } else if (lit.startsWith("'")) {
                        cmdText = cmdText.replace(/\\'/g, "'").replace(/\\\\/g, "\\");
                    }
                    const normCmd = normalizeShellCmd(cmdText);
                    if (!normCmd) continue;
                    if (SHELL_MODIFY_RE.test(normCmd)) state.didModifyFile = true;
                    if (arm === "cold" && /(?:^|[;&|]\s*)(?:node\s+['"]?\S*plexer\.js['"]?|plexer)\s+([a-z0-9_-]+)/i.test(normCmd)) {
                        const pm = normCmd.match(/(?:^|[;&|]\s*)(?:node\s+['"]?\S*plexer\.js['"]?|plexer)\s+([a-z0-9_-]+)/i);
                        state.symmetryViolations.push(`Cold arm invoked plexer CLI: ${pm?.[1] || "unknown"}`);
                    }
                    recordFileReadPaths(extractReadPathsFromShellCmd(normCmd), state);
                    const subCallId = callId ? (cmdMatches.length === 1 ? callId : `${callId}:${idx}`) : null;
                    if (subCallId && !state.callCmdById.has(subCallId)) state.callCmdById.set(subCallId, normCmd);
                    state.activation.recordToolCall("shell", { command: normCmd }, subCallId);
                }
                continue;
            }
            let parsedArgs = null;
            try {
                parsedArgs = JSON.parse(rawArgs);
            } catch {
                parsedArgs = null;
            }
            recordToolCallEvent(name, parsedArgs, rawArgs, callId, arm, state);
        } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
            const outText = typeof p.output === "string" ? p.output : JSON.stringify(p.output ?? "");
            const callId = p.call_id || p.id || null;
            recordToolOutputEvent(outText, callId, arm, state);
        } else if (p.type === "message" && Array.isArray(p.content)) {
            const text = p.content.map((c) => (typeof c?.text === "string" ? c.text : "")).filter(Boolean).join("\n");
            if (p.role === "assistant" && text.trim()) state.responseParts.push(text.trim());
            if (p.role === "user" || p.role === "developer" || p.role === "system") {
                recordPlexerHookPayload(text, arm, state, p.role);
            }
        }
    }
}

function parseExecStdoutEvents(stdoutText, arm, state, hasRolloutTokens, hasRolloutCalls) {
    for (const raw of stdoutText.split("\n")) {
        const line = raw.trim();
        if (!line.startsWith("{")) continue;
        let ev;
        try {
            ev = JSON.parse(line);
        } catch {
            continue;
        }
        if (ev.type === "thread.started" && ev.thread_id) {
            state.conversationId = ev.thread_id;
        } else if (ev.type === "turn.completed" && ev.usage && !hasRolloutTokens) {
            applyTokenStep(ev.usage, state, { isAggregateFallback: true });
        } else if (typeof ev.systemMessage === "string" || ev.hookSpecificOutput) {
            const msg = ev.hookSpecificOutput ? JSON.stringify(ev) : ev.systemMessage;
            recordPlexerHookPayload(msg, arm, state, "hook_system_message");
        } else if (ev.type === "item.completed" && ev.item) {
            const item = ev.item;
            if (item.type === "agent_message" && typeof item.text === "string" && item.text.trim()) {
                if (state.responseParts.length === 0) state.responseParts.push(item.text.trim());
                else state.lastAgentMessage = item.text.trim();
            } else if (!hasRolloutCalls && item.type === "command_execution") {
                const callId = item.id || null;
                const cmd = String(item.command || "");
                recordToolCallEvent("command_execution", { command: cmd }, cmd, callId, arm, state);
                const out = String(item.aggregated_output || "");
                recordToolOutputEvent(out, callId, arm, state);
            } else if (!hasRolloutCalls && (item.type === "file_change" || item.type === "mcp_tool_call")) {
                state.calls += 1;
                state.toolNames.push(item.tool || item.type);
                if (item.type === "file_change") state.didModifyFile = true;
            }
        }
    }
}

export function parseCodexTranscript({ logPath, codexHomeDir = null, threadId = null, arm = "cold", durationMs = 0 }) {
    const state = {
        conversationId: threadId || null,
        apiSteps: 0,
        calls: 0,
        toolNames: [],
        toolResponseBytes: 0,
        uncachedInputTokens: 0,
        cacheWriteTokens: 0,
        cacheWrite1hTokens: 0,
        cacheReadTokens: 0,
        cachedInputTokens: 0,
        cumulativeInputTokens: 0,
        turn1ContextTokens: 0,
        turn1UncachedTokens: 0,
        turn1CacheReadTokens: null,
        postTurn1UncachedTokens: 0,
        finalContextTokens: 0,
        totalModelOutputTokens: 0,
        thinkingTokens: 0,
        cacheMissTurns: 0,
        over200kSteps: 0,
        turn0DeliveredBytes: 0,
        turn0InjectedFiles: new Set(),
        turn0RereadFiles: new Set(),
        turn0CodeInlinedFiles: new Set(),
        turn0CodeInlinedRereadFiles: new Set(),
        preToolProtojsonErrors: 0,
        preToolDenies: 0,
        preToolOverwrites: 0,
        explicitOverwrites: 0,
        preToolHookAdvisories: 0,
        extraRewriteBreakdown: {
            plexerGrep: 0,
            plexerRead: 0,
            plexerBatch: 0,
            plexerExec: 0,
            readWiden: 0,
            waitBump: 0,
        },
        callCmdById: new Map(),
        activation: createActivationTracker(),
        postToolDriftTriggered: false,
        didModifyFile: false,
        responseParts: [],
        lastAgentMessage: "",
        symmetryViolations: [],
    };

    const stdoutText = logPath && existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
    if (!state.conversationId && stdoutText) {
        const m = stdoutText.match(/"type"\s*:\s*"thread\.started"[^}]*"thread_id"\s*:\s*"([^"]+)"/);
        if (m) state.conversationId = m[1];
    }

    const rolloutPath = findCodexRolloutFile(codexHomeDir, state.conversationId);
    if (rolloutPath && existsSync(rolloutPath)) {
        parseRolloutEvents(readFileSync(rolloutPath, "utf8"), arm, state);
    }
    const hasRolloutTokens = state.apiSteps > 0;
    const hasRolloutCalls = state.calls > 0;
    if (stdoutText) {
        parseExecStdoutEvents(stdoutText, arm, state, hasRolloutTokens, hasRolloutCalls);
    }

    const act = state.activation.finalize();
    const mergedRewriteBreakdown = {
        plexerGrep: (act.rewriteBreakdown.plexerGrep || 0) + state.extraRewriteBreakdown.plexerGrep,
        plexerRead: (act.rewriteBreakdown.plexerRead || 0) + state.extraRewriteBreakdown.plexerRead,
        plexerBatch: (act.rewriteBreakdown.plexerBatch || 0) + state.extraRewriteBreakdown.plexerBatch,
        plexerExec: (act.rewriteBreakdown.plexerExec || 0) + state.extraRewriteBreakdown.plexerExec,
        readWiden: (act.rewriteBreakdown.readWiden || 0) + state.extraRewriteBreakdown.readWiden,
        waitBump: (act.rewriteBreakdown.waitBump || 0) + state.extraRewriteBreakdown.waitBump,
    };
    const totalPreToolOverwrites = Math.max(
        state.preToolOverwrites + state.explicitOverwrites,
        sumRewriteBreakdown(mergedRewriteBreakdown)
    );
    const finalResponse = state.lastAgentMessage || state.responseParts.at(-1) || "";

    return {
        conversationId: state.conversationId,
        arm,
        turns: state.apiSteps || (state.calls > 0 ? 1 : 0),
        calls: state.calls,
        toolNames: state.toolNames,
        toolResponseBytes: state.toolResponseBytes,
        toolOutputTokens: Math.round(state.toolResponseBytes / 4),
        uncachedInputTokens: state.uncachedInputTokens,
        cacheWriteTokens: state.cacheWriteTokens,
        cacheWrite1hTokens: 0,
        cacheReadTokens: state.cacheReadTokens,
        cachedInputTokens: state.cachedInputTokens,
        cumulativeInputTokens: state.cumulativeInputTokens,
        turn1ContextTokens: state.turn1ContextTokens,
        turn1UncachedTokens: state.turn1UncachedTokens,
        turn1CacheReadTokens: state.turn1CacheReadTokens,
        postTurn1UncachedTokens: state.postTurn1UncachedTokens,
        netContextGrowthTokens: Math.max(0, state.finalContextTokens - state.turn1ContextTokens),
        finalContextTokens: state.finalContextTokens,
        totalModelOutputTokens: state.totalModelOutputTokens,
        thinkingTokens: state.thinkingTokens,
        cacheMissTurns: state.cacheMissTurns,
        modelSwitchColdMisses: 0,
        over200kSteps: state.over200kSteps,
        turn0DeliveredBytes: state.turn0DeliveredBytes,
        turn0FilesInjected: state.turn0InjectedFiles.size,
        turn0FilesReread: state.turn0RereadFiles.size,
        turn0CodeInlinedFiles: state.turn0CodeInlinedFiles.size,
        turn0CodeInlinedReread: state.turn0CodeInlinedRereadFiles.size,
        preToolProtojsonErrors: state.preToolProtojsonErrors,
        preToolDenies: state.preToolDenies,
        preToolOverwrites: totalPreToolOverwrites,
        preToolHookAdvisories: state.preToolHookAdvisories,
        plexerCliCalls: act.plexerCliCalls,
        plexerSubcommands: act.plexerSubcommands,
        codeGrepTotal: act.codeGrepTotal,
        codeGrepRewritten: act.codeGrepRewritten,
        codeGrepBypassed: act.codeGrepBypassed,
        grepBypassReasons: act.grepBypassReasons,
        shellSliceTotal: act.shellSliceTotal,
        shellSliceRewritten: act.shellSliceRewritten,
        rewriteBreakdown: mergedRewriteBreakdown,
        unboundedCodeReads: act.unboundedCodeReads,
        effectivePlexerActivationPct: act.effectivePlexerActivationPct,
        postToolDriftTriggered: state.postToolDriftTriggered,
        didModifyFile: state.didModifyFile,
        wallTimeMs: durationMs,
        durationMs,
        totalMs: durationMs,
        finalResponse,
        symmetryViolations: state.symmetryViolations,
        rolloutPath,
    };
}
