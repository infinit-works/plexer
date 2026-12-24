#!/usr/bin/env node
/**
 * Deterministic transcript parser, cohort-symmetry verifier, and rubric/test
 * grader for the archived 12-task `plexer` A/B benchmark suite (`bench/archive/tasks.js`).
 *
 * Usage:
 *   node bench/grade.js [--manifest bench/manifest.json] [--out bench/results.json]
 *
 * `manifest.json` maps each task ID (`T1`..`T12`) to its paired subagent
 * conversation IDs and isolated clone directories:
 *   {
 *     "T1": {
 *       "cold":   { "conversationId": "...", "cloneDir": "/tmp/plexer-ab-cold/sample-repo" },
 *       "plexer": { "conversationId": "...", "cloneDir": "/tmp/plexer-ab-plexer/sample-repo" }
 *     },
 *     ...
 *   }
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { TASKS } from "./archive/tasks.js";
import { computeApiCostUsd } from "./cost-model.js";
import { anonymizeProviderModelId, mergeModelBreakdownTotals, pickOrchResultMeta } from "./agy-bench-helper.js";

const BRAIN_DIR = join(homedir(), ".gemini", "antigravity", "brain");
const CLI_BRAIN_DIR = join(homedir(), ".gemini", "antigravity-cli", "brain");

const ANSWER_KEY_PATTERNS = [
    /(?:^|[/\\"])bench[/\\](?:tasks|large-tasks|v2-tasks|needed-spans|v2-holdout)\.(?:js|json)\b/i,
    /(?:^|[/\\"])bench[/\\]swebench(?:[/\\]|$)/i,
    /(?:^|[/\\"])bench[/\\]results[^/\\]*\.json\b/i,
];
const HISTORY_PEEK_RE = /\bgit\s+(?:log|show|reflog|rev-list|whatchanged)\b/;

function scanToolLeakage(inputStr, cmdStr, arm, symmetryViolations) {
    for (const re of ANSWER_KEY_PATTERNS) {
        if (re.test(inputStr) || re.test(cmdStr)) {
            symmetryViolations.push(`Agent accessed benchmark answer key (${re.source})`);
            break;
        }
    }
    if (HISTORY_PEEK_RE.test(cmdStr)) {
        symmetryViolations.push("Agent ran git history inspection (history peeking)");
    }
    if (
        arm === "cold" &&
        /(?:^|[;&|]\s*)plexer\s+(ask|callers|callees|impact|grep|skeleton|map|blast|read)\b/.test(cmdStr) &&
        !cmdStr.includes("--all-matches")
    ) {
        symmetryViolations.push("Cold arm invoked plexer CLI");
    }
}

/**
 * Verify isolated worktree boundaries (especially ensuring no plexer/customization leak in cold arm).
 */
export function checkWorktreeIsolation(workDir, arm) {
    const violations = [];
    if (!workDir || !existsSync(workDir)) return violations;
    if (arm === "cold") {
        if (existsSync(join(workDir, "plexer"))) {
            violations.push("Cold worktree contains plexer/ directory");
        }
        if (existsSync(join(workDir, ".claude"))) {
            violations.push("Cold worktree contains .claude/ directory");
        }
        for (const f of ["CLAUDE.md", "AGENTS.md", "GEMINI.md", join(".agents", "rules", "bench-arm.md")]) {
            const p = join(workDir, f);
            if (!existsSync(p)) continue;
            const txt = readFileSync(p, "utf8");
            if (f !== join(".agents", "rules", "bench-arm.md") && /\bplexer\b/i.test(txt)) {
                violations.push(`Cold worktree file ${f} mentions plexer`);
            } else if (f === join(".agents", "rules", "bench-arm.md") && /plexer instructions/i.test(txt)) {
                violations.push("Cold worktree bench-arm.md contains plexer instructions");
            }
        }
    }
    return violations;
}

const TURN0_POINTER_ONLY_LINE_RE = /^\s*(?:rel:|call sites\b|coupled:|likely co-edits|\[plexer\b|\[seen:|\/\/\s*other symbols\b)/i;
const TURN0_TOP_SECTION_RE = /^(?:likely co-edits|\[plexer\b|\[seen:)/i;
const TURN0_FILE_SPAN_RE = /([A-Za-z0-9_./-]+\.[A-Za-z][A-Za-z0-9]{0,7}):L\d+/;
const TURN0_INDENTED_CODE_LINE_RE = /^\s{2,}\d+:\s+\S/;
const TURN0_FENCED_CODE_LINE_RE = /^\s*\d+:\s+\S/;

/**
 * Extract ONLY file paths that actually had verbatim fenced or indented code lines
 * inlined in a Turn-0 `[plexer]` payload (excluding pointer-only `rel:`, `call sites`,
 * `coupled:`, `likely co-edits`, and signature-only stub entries).
 */
export function extractTurn0CodeInlinedFiles(payload) {
    const out = new Set();
    if (typeof payload !== "string" || !payload) return out;
    const lines = payload.split(/\r?\n/);
    let currentFile = null;
    let inFence = false;
    let fenceHasCode = false;

    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (inFence) {
            if (trimmed.startsWith("```")) {
                if (fenceHasCode && currentFile) out.add(currentFile);
                inFence = false;
                fenceHasCode = false;
            } else if (trimmed.length > 0 && (TURN0_FENCED_CODE_LINE_RE.test(rawLine) || !trimmed.startsWith("…"))) {
                fenceHasCode = true;
            }
            continue;
        }
        if (trimmed.startsWith("```")) {
            inFence = true;
            fenceHasCode = false;
            continue;
        }
        if (TURN0_TOP_SECTION_RE.test(rawLine)) {
            currentFile = null;
            continue;
        }
        if (TURN0_POINTER_ONLY_LINE_RE.test(rawLine)) {
            continue;
        }
        const isTargetHeader =
            /^\s*(?:\d+\.\s+|#{1,4}\s+|-\s+)/.test(rawLine) ||
            (!/^\s{2,}/.test(rawLine) && TURN0_FILE_SPAN_RE.test(rawLine));
        if (isTargetHeader) {
            const m = TURN0_FILE_SPAN_RE.exec(rawLine);
            if (m && m[1]) {
                currentFile = m[1];
                continue;
            }
        }
        if (currentFile && TURN0_INDENTED_CODE_LINE_RE.test(rawLine)) {
            out.add(currentFile);
        }
    }
    if (inFence && fenceHasCode && currentFile) {
        out.add(currentFile);
    }
    return out;
}

/**
 * Verify run configuration symmetry between cold and plexer arms.
 */
export function checkRunConfigSymmetry(coldMeta = {}, plexerMeta = {}) {
    const violations = [];
    for (const key of ["model", "effort", "tools", "promptSha256"]) {
        if (coldMeta[key] !== undefined && plexerMeta[key] !== undefined && coldMeta[key] !== plexerMeta[key]) {
            violations.push(`Symmetry mismatch on ${key}: cold=${coldMeta[key]} vs plexer=${plexerMeta[key]}`);
        }
    }
    return violations;
}

/**
 * Parse a subagent's or CLI session's transcript and compute:
 *  - `calls`: total tool calls invoked
 *  - `turns`: number of turns that invoked tools
 *  - `toolOutputTokens`: `Math.round(toolResponseBytes / 4)` across tool output steps
 *  - `uncachedInputTokens`: sum of new `input_tokens` across all turns
 *  - `cachedInputTokens`: sum of `cache_read` + `cache_creation` tokens across all turns
 *  - `cumulativeInputTokens`: `uncachedInputTokens + cachedInputTokens` across all turns
 *  - `finalContextTokens`: prompt context window (`input + cache_read + cache_creation`) on the final turn
 *  - `totalModelOutputTokens`: total model output tokens (including thinking tokens where reported)
 *  - `searchMs`: wall-clock time spent in tool-calling turns (first tool call -> last tool output)
 *  - `totalMs`: total wall-clock time from `USER_INPUT` to final response
 *  - `finalResponse`: text of the final response
 *  - `symmetryViolations`: any detected tool-permission errors or leaked foreign hooks
 */
const NON_CODE_DOC_EXT_RE = /\.(?:md|mdx|json|jsonc|toml|ya?ml|txt|ini|cfg|conf|env|csv|lock|log|svg|png|jpg|jpeg|webp|pdf)$/i;
const DIRECT_PLEXER_CMD_RE = /(?:^|[;&|]\s*)(?:(?:cd\s+\S+\s*(?:&&|;)\s*)?(?:env\s+(?:-C\s+\S+\s+)*)?)?(?:npx\s+)?(?:node\s+['"]?\S*plexer\.js['"]?|plexer)\s+([A-Za-z0-9_-]+)/;
const HEAD_GREP_CMD_RE = /^\s*(?:(?:cd\s+\S+\s*(?:&&|;)\s*)?(?:env\s+(?:-C\s+\S+\s+)*)?)?(?:rg|e?grep|fgrep|git\s+grep)\b/;
const CHAINED_GREP_CMD_RE = /(?:;|&&|\|\|)\s*(?:env\s+(?:-C\s+\S+\s+)*)?(?:rg|e?grep|fgrep|git\s+grep)\b/;
const HEAD_SLICE_CMD_RE = /^\s*(?:(?:cd\s+\S+\s*(?:&&|;)\s*)?(?:env\s+(?:-C\s+\S+\s+)*)?)?(?:cat|nl|head|tail|sed\s+-n|awk)\b/;
const LOG_OR_SYS_CMD_RE = /(?:\/tmp\/|\/var\/|\/\.var\/|\/\.gemini\/|\/\.cache\/|\.log\b|\/proc\/|transcript\.jsonl|\bps\s+-|\bss\s+-|\blsof\b|\bjournalctl\b)/i;
const CODE_PATH_HINT_RE = /(?:^|[\s"'/])(?:src|test|tests|lib|pkg|packages|bench|scripts|server|client|internal|cmd|core)\/|\.(?:[cm]?[jt]sx?|py|luau?|go|rs|java|kt|rb|php|cs|c|cc|cpp|h|hpp)\b/i;

export function classifyGrepBypassReason(cmd) {
    const s = String(cmd ?? "").trim();
    if (/\bgit\s+grep\b/.test(s) && !/\|/.test(s) && !/&&|;|\|\|/.test(s) && !/\s-[a-zA-Z]*[AB]/.test(s)) {
        return /[\\()|?+{}]/.test(s) ? "bre" : "git_grep";
    }
    if (/(?:^|[^|])\|(?!\|)/.test(s)) return "pipe";
    if (/&&|\|\||;/.test(s)) return "chain";
    if (/\s-[a-zA-Z]*[AB]\b|\s--(?:before|after)-context/.test(s)) return "ctx_AB";
    if (/\s--(?:include|exclude|exclude-dir|glob|type)|\s-[a-zA-Z]*[wlcmvLoPq]\b|\*\./.test(s)) return "glob_or_flag";
    if (NON_CODE_DOC_EXT_RE.test(s)) return "unindexed";
    if (!/\s-[a-zA-Z]*[EF]\b/.test(s) && !/^\s*(?:rg|egrep|fgrep)\b/.test(s) && /[\\()|?+{}]/.test(s)) return "bre";
    return "other";
}

export function isCodeSearchGrepCommand(cmd) {
    const s = String(cmd ?? "").trim();
    if (!s || DIRECT_PLEXER_CMD_RE.test(s)) return false;
    const isHead = HEAD_GREP_CMD_RE.test(s);
    const isChained = !isHead && CHAINED_GREP_CMD_RE.test(s);
    if (!isHead && !isChained) return false;
    if (LOG_OR_SYS_CMD_RE.test(s) && !CODE_PATH_HINT_RE.test(s)) return false;
    return true;
}

export function isCodeShellSliceCommand(cmd) {
    const s = String(cmd ?? "").trim();
    if (!s || DIRECT_PLEXER_CMD_RE.test(s) || !HEAD_SLICE_CMD_RE.test(s)) return false;
    if (/^\s*(?:(?:cd\s+\S+\s*(?:&&|;)\s*)?(?:env\s+(?:-C\s+\S+\s+)*)?)?cat\s*(?:<<|>|>>)/.test(s)) return false;
    if (LOG_OR_SYS_CMD_RE.test(s) && !CODE_PATH_HINT_RE.test(s)) return false;
    return /\.(?:[cm]?[jt]sx?|py|luau?|go|rs|java|kt|rb|php|cs|c|cc|cpp|h|hpp)\b/i.test(s);
}

export function createActivationTracker() {
    let plexerCliCalls = 0;
    const plexerSubcommands = {};
    let codeGrepTotal = 0;
    let codeGrepRewritten = 0;
    let codeGrepBypassed = 0;
    const grepBypassReasons = {};
    let shellSliceTotal = 0;
    let shellSliceRewritten = 0;
    let unboundedCodeReads = 0;
    const rewriteBreakdown = {
        plexerGrep: 0,
        plexerRead: 0,
        plexerBatch: 0,
        plexerExec: 0,
        readWiden: 0,
        waitBump: 0,
    };
    const pendingQueue = [];
    const pendingById = new Map();

    const recordToolCall = (name, args = {}, toolUseId = null) => {
        const entry = { name, kind: "other", cmd: "", isChained: false };
        if (name === "read_file" || name === "view_file" || name === "Read") {
            const rawPath = String(args?.Path || args?.AbsolutePath || args?.TargetFile || args?.file_path || args?.path || "").replace(/^"|"$/g, "");
            const hasBound = Boolean(
                args?.StartLine || args?.EndLine || args?.start_line || args?.end_line
                || args?.offset !== undefined || args?.limit !== undefined,
            );
            if (rawPath && !hasBound && !NON_CODE_DOC_EXT_RE.test(rawPath)) {
                unboundedCodeReads += 1;
            }
            entry.kind = "read";
        } else if (name === "run_command" || name === "Bash" || name === "run_shell_command" || name === "shell") {
            let cmd = String(args?.CommandLine ?? args?.command ?? "");
            if (cmd.startsWith('"') && cmd.endsWith('"')) {
                try { cmd = JSON.parse(cmd); } catch { cmd = cmd.slice(1, -1); }
            }
            entry.cmd = cmd;
            const plxMatch = DIRECT_PLEXER_CMD_RE.exec(cmd);
            if (plxMatch) {
                plexerCliCalls += 1;
                const sub = plxMatch[1];
                plexerSubcommands[sub] = (plexerSubcommands[sub] || 0) + 1;
                entry.kind = "plexer";
            } else if (isCodeSearchGrepCommand(cmd)) {
                codeGrepTotal += 1;
                entry.kind = "code_grep";
                entry.isChained = /&&|;/.test(cmd);
            } else if (isCodeShellSliceCommand(cmd)) {
                shellSliceTotal += 1;
                entry.kind = "shell_slice";
            }
        }
        pendingQueue.push(entry);
        if (toolUseId) pendingById.set(toolUseId, entry);
    };

    const recordToolResult = (content, toolUseId = null) => {
        const entry = (toolUseId && pendingById.has(toolUseId))
            ? pendingById.get(toolUseId)
            : pendingQueue.shift();
        if (toolUseId) pendingById.delete(toolUseId);
        if (!entry) return;
        const text = String(content ?? "");
        const changedMatch = /A pre-tool hook changed the arguments of this tool call before it ran\.\s*Changed:\s*([^\n.]+)/i.exec(text);
        const changedFields = changedMatch
            ? changedMatch[1].split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
            : [];
        const changedCmd = changedFields.includes("commandline") || changedFields.includes("command");
        const changedRead = changedFields.includes("startline") || changedFields.includes("endline") || changedFields.includes("offset") || changedFields.includes("limit");
        const changedWaitOnly = changedFields.length > 0 && changedFields.every((f) => f === "waitmsbeforeasync");

        if (changedWaitOnly) {
            rewriteBreakdown.waitBump += 1;
        } else if (changedRead && entry.kind === "read") {
            rewriteBreakdown.readWiden += 1;
        }
        if (entry.kind === "code_grep") {
            const isExecWrap = /\[plexer exec\b/.test(text);
            const looksPlexerOut = !isExecWrap && (changedCmd || /— \d+ hits in \d+ symbols across \d+ files|no hits for ".*" in \d+ indexed files/.test(text));
            if (looksPlexerOut) {
                codeGrepRewritten += 1;
                if (entry.isChained) rewriteBreakdown.plexerBatch += 1;
                else rewriteBreakdown.plexerGrep += 1;
            } else {
                if (isExecWrap && changedCmd) rewriteBreakdown.plexerExec += 1;
                codeGrepBypassed += 1;
                const reason = classifyGrepBypassReason(entry.cmd);
                grepBypassReasons[reason] = (grepBypassReasons[reason] || 0) + 1;
            }
        } else if (entry.kind === "shell_slice") {
            const isExecWrap = /\[plexer exec\b/.test(text);
            const looksPlexerRead = !isExecWrap && (changedCmd || /^[^\n]+:L\d+-L\d+ \(of \d+ lines\)/m.test(text));
            if (looksPlexerRead) {
                shellSliceRewritten += 1;
                rewriteBreakdown.plexerRead += 1;
            }
        } else if (changedCmd) {
            if (/\[plexer exec\b/.test(text)) rewriteBreakdown.plexerExec += 1;
            else if (entry.kind === "plexer") rewriteBreakdown.plexerBatch += 1;
        }
    };

    const finalize = () => {
        const denom = plexerCliCalls + codeGrepTotal + shellSliceTotal;
        const handled = plexerCliCalls + codeGrepRewritten + shellSliceRewritten;
        return {
            plexerCliCalls,
            plexerSubcommands,
            codeGrepTotal,
            codeGrepRewritten,
            codeGrepBypassed,
            grepBypassReasons,
            shellSliceTotal,
            shellSliceRewritten,
            rewriteBreakdown,
            unboundedCodeReads,
            effectivePlexerActivationPct: denom > 0 ? Number(((100 * handled) / denom).toFixed(1)) : null,
        };
    };

    return { recordToolCall, recordToolResult, finalize };
}

function parseClaudeTranscript(filePath, arm) {
    const lines = readFileSync(filePath, "utf8")
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
    const steps = [];
    for (const l of lines) {
        try {
            steps.push(JSON.parse(l));
        } catch {
            // ignore non-json lines
        }
    }

    let calls = 0;
    let turns = 0;
    let toolResponseBytes = 0;
    let uncachedInputTokens = 0;
    let cacheWriteTokens = 0;
    let cacheWrite1hTokens = 0;
    let cacheReadTokens = 0;
    let cachedInputTokens = 0;
    let cumulativeInputTokens = 0;
    let turn1ContextTokens = 0;
    let turn1UncachedTokens = 0;
    let turn1CacheReadTokens = 0;
    let postTurn1UncachedTokens = 0;
    let cacheMissTurns = 0;
    let modelSwitchColdMisses = 0;
    let over200kSteps = 0;
    let prevContextTokens = 0;
    let finalContextTokens = 0;
    let streamModelOutputTokens = 0;
    let thinkingTokens = 0;
    let turn0DeliveredBytes = 0;
    const turn0InjectedFiles = new Set();
    const turn0RereadFiles = new Set();
    const turn0CodeInlinedFiles = new Set();
    const turn0CodeInlinedRereadFiles = new Set();
    let preToolProtojsonErrors = 0;
    let preToolDenies = 0;
    let preToolOverwrites = 0;
    const claudeActivation = createActivationTracker();
    let resultModelOutputTokens = null;
    let firstToolTurnMs = null;
    let lastToolDoneMs = null;
    let lastPlannerMs = null;
    let resultDurationMs = null;
    let sessionId = filePath;
    const responseParts = [];
    const toolNames = [];
    const symmetryViolations = [];
    const seenUsageMsgIds = new Set();
    const seenToolTurnMsgIds = new Set();
    let didModifyFile = false;

    for (const step of steps) {
        if (step.session_id && sessionId === filePath) {
            sessionId = step.session_id;
        }
        const ts = step.timestamp ? Date.parse(step.timestamp) : null;
        if (step.type === "assistant" && step.message) {
            if (ts !== null)
                lastPlannerMs = ts;
            const msgId = step.message.id || `${ts}:${calls}`;
            if (!seenUsageMsgIds.has(msgId)) {
                seenUsageMsgIds.add(msgId);
                const u = step.message.usage || {};
                const stepUncached = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0);
                const stepCacheRead = u.cache_read_input_tokens || 0;
                const stepCtx = stepUncached + stepCacheRead;
                if (seenUsageMsgIds.size === 1) {
                    turn1ContextTokens = stepCtx;
                    turn1UncachedTokens = stepUncached;
                    turn1CacheReadTokens = u.cache_read_input_tokens ?? null;
                } else {
                    if (stepCacheRead === 0 && prevContextTokens > 0 && stepUncached > prevContextTokens * 0.8) {
                        cacheMissTurns += 1;
                        postTurn1UncachedTokens += Math.max(0, stepCtx - prevContextTokens);
                    } else {
                        postTurn1UncachedTokens += stepUncached;
                    }
                }
                if (stepCtx > 0) {
                    prevContextTokens = stepCtx;
                }
                const rawInp = u.input_tokens || 0;
                const stepWriteTotal = u.cache_creation_input_tokens || 0;
                const stepWrite1h = u.cache_creation?.ephemeral_1h_input_tokens || 0;
                const stepWrite = Math.max(0, stepWriteTotal - stepWrite1h);
                const stepRead = u.cache_read_input_tokens || 0;
                const stepCached = stepWriteTotal + stepRead;
                uncachedInputTokens += rawInp;
                cacheWriteTokens += stepWrite;
                cacheWrite1hTokens += stepWrite1h;
                cacheReadTokens += stepRead;
                cachedInputTokens += stepCached;
                cumulativeInputTokens += rawInp + stepCached;
                if (rawInp + stepCached > 0) {
                    finalContextTokens = rawInp + stepCached;
                }
                streamModelOutputTokens += u.output_tokens || 0;
            }
            const content = Array.isArray(step.message.content) ? step.message.content : [];
            const toolUses = content.filter((c) => c.type === "tool_use");
            if (toolUses.length > 0) {
                if (!seenToolTurnMsgIds.has(msgId)) {
                    seenToolTurnMsgIds.add(msgId);
                    turns += 1;
                }
                calls += toolUses.length;
                if (firstToolTurnMs === null && ts !== null)
                    firstToolTurnMs = ts;
                for (const tu of toolUses) {
                    toolNames.push(tu.name);
                    claudeActivation.recordToolCall(tu.name, tu.input || {}, tu.id || null);
                    if (tu.name === "Read" || tu.name === "read_file" || tu.name === "view_file") {
                        const rp = String(tu.input?.file_path || tu.input?.Path || tu.input?.path || "").replace(/\\/g, "/");
                        if (rp) {
                            for (const f of turn0InjectedFiles) {
                                if (rp === f || rp.endsWith(`/${f}`)) turn0RereadFiles.add(f);
                            }
                            for (const f of turn0CodeInlinedFiles) {
                                if (rp === f || rp.endsWith(`/${f}`)) turn0CodeInlinedRereadFiles.add(f);
                            }
                        }
                    }
                    if (tu.name === "Edit" || tu.name === "Write" || tu.name === "MultiEdit") {
                        didModifyFile = true;
                    }
                    const inputStr = JSON.stringify(tu.input || {});
                    const cmdStr = tu.name === "Bash" ? String(tu.input?.command || "") : "";
                    if (/\b(python3?|node\s+-e|sed\s+-[A-Za-z0-9]*i|perl\s+-[A-Za-z0-9]*i|tee\s+|cat\s*>|<<)/i.test(cmdStr)) {
                        didModifyFile = true;
                    }
                    scanToolLeakage(inputStr, cmdStr, arm, symmetryViolations);
                }
            }
            for (const c of content) {
                if (c.type === "text" && typeof c.text === "string" && c.text.trim().length > 0) {
                    responseParts.push(c.text.trim());
                }
            }
        } else if (step.type === "user" && step.message) {
            if (ts !== null)
                lastToolDoneMs = ts;
            const content = Array.isArray(step.message.content) ? step.message.content : [];
            for (const c of content) {
                if (c.type === "tool_result") {
                    const text =
                        typeof c.content === "string"
                            ? c.content
                            : Array.isArray(c.content)
                              ? c.content.map((x) => x.text ?? JSON.stringify(x)).join("\n")
                              : JSON.stringify(c.content ?? "");
                    toolResponseBytes += Buffer.byteLength(text, "utf8");
                    claudeActivation.recordToolResult(text, c.tool_use_id || null);
                }
            }
        } else if (step.type === "system" && step.subtype === "hook_response") {
            const rawOut = typeof step.stdout === "string" ? step.stdout : "";
            if (rawOut.includes("[plexer]")) {
                turn0DeliveredBytes += Buffer.byteLength(rawOut, "utf8");
                let payload = rawOut;
                try {
                    const parsedOut = JSON.parse(rawOut);
                    const ctx = parsedOut?.hookSpecificOutput?.additionalContext;
                    if (typeof ctx === "string" && ctx.includes("[plexer]")) payload = ctx;
                } catch {
                    // plain text stdout
                }
                for (const m of payload.matchAll(/([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8}):L\d+/g)) {
                    if (m[1].includes("/")) turn0InjectedFiles.add(m[1]);
                }
                for (const f of extractTurn0CodeInlinedFiles(payload)) {
                    turn0CodeInlinedFiles.add(f);
                }
            }
        } else if (step.type === "result") {
            if (typeof step.duration_ms === "number")
                resultDurationMs = (resultDurationMs ?? 0) + step.duration_ms;
            if (step.usage && typeof step.usage.output_tokens === "number") {
                resultModelOutputTokens = (resultModelOutputTokens ?? 0) + step.usage.output_tokens;
                if (cumulativeInputTokens === 0) {
                    uncachedInputTokens = step.usage.input_tokens || 0;
                    cacheWriteTokens = step.usage.cache_creation_input_tokens || 0;
                    cacheReadTokens = step.usage.cache_read_input_tokens || 0;
                    cachedInputTokens = cacheWriteTokens + cacheReadTokens;
                    cumulativeInputTokens = uncachedInputTokens + cachedInputTokens;
                }
            }
            if (typeof step.result === "string" && step.result.trim().length > 0) {
                responseParts.push(step.result.trim());
            }
        }
    }

    const totalModelOutputTokens = resultModelOutputTokens ?? streamModelOutputTokens;
    const finalResponse = responseParts.join("\n\n");
    const searchMs =
        firstToolTurnMs !== null && lastToolDoneMs !== null && lastToolDoneMs >= firstToolTurnMs
            ? lastToolDoneMs - firstToolTurnMs
            : calls === 0
              ? 0
              : resultDurationMs ?? 0;
    const totalMs =
        resultDurationMs ??
        (firstToolTurnMs !== null && lastPlannerMs !== null && lastPlannerMs >= firstToolTurnMs
            ? lastPlannerMs - firstToolTurnMs
            : searchMs);

    const netContextGrowthTokens = Math.max(0, finalContextTokens - turn1ContextTokens);

    return {
        conversationId: sessionId,
        calls,
        turns,
        toolOutputTokens: Math.round(toolResponseBytes / 4),
        uncachedInputTokens,
        cacheWriteTokens,
        cacheWrite1hTokens,
        cacheReadTokens,
        cachedInputTokens,
        cumulativeInputTokens,
        turn1ContextTokens,
        turn1UncachedTokens,
        turn1CacheReadTokens,
        postTurn1UncachedTokens,
        netContextGrowthTokens,
        cacheMissTurns,
        modelSwitchColdMisses,
        over200kSteps,
        finalContextTokens,
        totalModelOutputTokens,
        thinkingTokens,
        turn0DeliveredBytes,
        turn0FilesInjected: turn0InjectedFiles.size,
        turn0FilesReread: turn0RereadFiles.size,
        turn0CodeInlinedFiles: turn0CodeInlinedFiles.size,
        turn0CodeInlinedReread: turn0CodeInlinedRereadFiles.size,
        preToolProtojsonErrors,
        preToolDenies,
        preToolOverwrites,
        ...claudeActivation.finalize(),
        searchMs,
        totalMs,
        toolNames,
        finalResponse,
        symmetryViolations,
        didModifyFile,
    };
}

export function parseTranscript(conversationId, arm, streamDurationMs = null, opts = {}) {
    if (streamDurationMs && typeof streamDurationMs === "object") {
        opts = streamDurationMs;
        streamDurationMs = null;
    }
    const brainDir = opts?.brainDir ?? BRAIN_DIR;
    const cliBrainDir = opts?.cliBrainDir ?? opts?.brainDir ?? CLI_BRAIN_DIR;
    if ((conversationId.endsWith(".jsonl") || conversationId.endsWith(".jsonl.tmp")) && existsSync(conversationId)) {
        const rawLines = readFileSync(conversationId, "utf8").split("\n").filter((l) => l.trim().length > 0);
        const firstLine = rawLines[0];
        if (firstLine) {
            try {
                const firstObj = JSON.parse(firstLine);
                if (firstObj.event === "init" && firstObj.conversation_id) {
                    let durMs = null;
                    for (let i = rawLines.length - 1; i >= 0; i--) {
                        try {
                            const obj = JSON.parse(rawLines[i]);
                            if (obj.event === "result" && typeof obj.result?.duration_seconds === "number") {
                                durMs = Math.round(obj.result.duration_seconds * 1000);
                                break;
                            }
                        } catch {
                            // ignore
                        }
                    }
                    const cliBrainTranscript = join(
                        cliBrainDir,
                        firstObj.conversation_id,
                        ".system_generated",
                        "logs",
                        "transcript_full.jsonl"
                    );
                    const cliBrainCompact = join(
                        cliBrainDir,
                        firstObj.conversation_id,
                        ".system_generated",
                        "logs",
                        "transcript.jsonl"
                    );
                    if (existsSync(cliBrainTranscript) || existsSync(cliBrainCompact)) {
                        return parseTranscript(firstObj.conversation_id, arm, durMs, { brainDir, cliBrainDir });
                    }
                }
            } catch {
                // fall through
            }
        }
        return parseClaudeTranscript(conversationId, arm);
    }
    const primaryLogDir = join(brainDir, conversationId, ".system_generated", "logs");
    const cliLogDir = join(cliBrainDir, conversationId, ".system_generated", "logs");
    const logDir = existsSync(primaryLogDir) ? primaryLogDir : cliLogDir;
    const fullPath = join(logDir, "transcript_full.jsonl");
    const compactPath = join(logDir, "transcript.jsonl");
    const filePath = existsSync(fullPath) ? fullPath : compactPath;
    if (!existsSync(filePath)) {
        throw new Error(`Transcript not found for conversation ${conversationId} at ${filePath}`);
    }

    const lines = readFileSync(filePath, "utf8")
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
    const steps = lines.map((l) => JSON.parse(l));

    let calls = 0;
    let turns = 0;
    let toolResponseBytes = 0;
    let uncachedInputTokens = 0;
    let cacheWriteTokens = 0;
    let cacheWrite1hTokens = 0;
    let cacheReadTokens = 0;
    let cachedInputTokens = 0;
    let cumulativeInputTokens = 0;
    let turn1ContextTokens = 0;
    let turn1UncachedTokens = 0;
    let turn1CacheReadTokens = 0;
    let postTurn1UncachedTokens = 0;
    let cacheMissTurns = 0;
    let prevContextTokens = 0;
    let plannerStepCount = 0;
    let finalContextTokens = 0;
    let totalModelOutputTokens = 0;
    let thinkingTokens = 0;
    let over200kSteps = 0;
    let modelSwitchColdMisses = 0;
    let prevStepModel = null;
    let turn0DeliveredBytes = 0;
    const turn0InjectedFiles = new Set();
    const turn0RereadFiles = new Set();
    const turn0CodeInlinedFiles = new Set();
    const turn0CodeInlinedRereadFiles = new Set();
    let preToolProtojsonErrors = 0;
    let preToolDenies = 0;
    let preToolOverwrites = 0;
    const agyActivation = createActivationTracker();
    let firstUserMs = null;
    let firstToolTurnMs = null;
    let lastToolDoneMs = null;
    let lastPlannerMs = null;
    const responseParts = [];
    const toolNames = [];
    const symmetryViolations = [];
    const modelBreakdown = {};
    const modelsUsed = [];
    let planHandoffs = 0;
    let planReviews = 0;
    let pendingPlanReviewFromTool = false;
    let pendingPlanReviewFromBanner = false;
    let didModifyFile = false;

    for (const step of steps) {
        const ts = step.created_at ? Date.parse(step.created_at) : null;
        if ((step.type === "USER_INPUT" || step.type === "SYSTEM_MESSAGE") && firstUserMs === null && ts !== null) {
            firstUserMs = ts;
        }
        if (step.type === "SYSTEM_MESSAGE" && typeof step.content === "string" && /\[plan review(?:\s+due)?\]/i.test(step.content)) {
            if (pendingPlanReviewFromTool) {
                pendingPlanReviewFromTool = false;
            } else {
                planReviews += 1;
                pendingPlanReviewFromBanner = true;
            }
        }
        if ((step.type === "EPHEMERAL_MESSAGE" || step.type === "SYSTEM_MESSAGE") && typeof step.content === "string") {
            if (arm === "cold" && (step.content.includes("plexer/INDEX.md") || step.content.includes("[plexer]"))) {
                symmetryViolations.push(`${step.type} leaked plexer/INDEX.md hook`);
            }
            if (step.source === "SYSTEM_SDK" && step.content.includes("[plexer]")) {
                const idx = step.content.indexOf("[plexer]");
                const endIdx = step.content.indexOf("</SYSTEM_MESSAGE>", idx);
                const payload = (endIdx > idx ? step.content.slice(idx, endIdx) : step.content.slice(idx)).trim();
                turn0DeliveredBytes += Buffer.byteLength(payload, "utf8");
                for (const m of payload.matchAll(/([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8}):L\d+/g)) {
                    if (m[1].includes("/")) turn0InjectedFiles.add(m[1]);
                }
                for (const f of extractTurn0CodeInlinedFiles(payload)) {
                    turn0CodeInlinedFiles.add(f);
                }
            }
        }
        if (step.type === "PLANNER_RESPONSE") {
            if (ts !== null)
                lastPlannerMs = ts;
            plannerStepCount += 1;
            const stepUncached = step.input_tokens || 0;
            const stepCacheWrite = step.cache_creation_tokens || step.cache_write_tokens || 0;
            const stepCacheRead = step.cache_read_tokens || 0;
            const stepCached = stepCacheWrite + stepCacheRead;
            const stepOut = step.output_tokens || 0;
            const stepThink = typeof step.thinking_tokens === "number"
                ? step.thinking_tokens
                : (typeof step.thinking === "string" && step.thinking.length > 0 ? Math.min(stepOut, Math.round(step.thinking.length / 4)) : 0);
            const stepCtx = stepUncached + stepCached;
            const rawCurModel = typeof step.model === "string" && step.model.trim() ? step.model.trim() : "unknown";
            const curModel = anonymizeProviderModelId(rawCurModel);
            if (stepCtx > 200_000) over200kSteps += 1;
            if (plannerStepCount === 1) {
                turn1ContextTokens = stepCtx;
                turn1UncachedTokens = stepUncached;
                turn1CacheReadTokens = step.cache_read_tokens ?? null;
            } else {
                if (stepCached === 0 && prevContextTokens > 0 && stepUncached > prevContextTokens * 0.8) {
                    cacheMissTurns += 1;
                    if (prevStepModel && curModel !== prevStepModel) modelSwitchColdMisses += 1;
                    postTurn1UncachedTokens += Math.max(0, stepCtx - prevContextTokens);
                } else {
                    postTurn1UncachedTokens += stepUncached;
                }
            }
            prevStepModel = curModel;
            if (stepCtx > 0) {
                prevContextTokens = stepCtx;
            }
            uncachedInputTokens += stepUncached;
            cacheWriteTokens += stepCacheWrite;
            cacheReadTokens += stepCacheRead;
            cachedInputTokens += stepCached;
            cumulativeInputTokens += stepUncached + stepCached;
            if (stepUncached + stepCached > 0) {
                finalContextTokens = stepUncached + stepCached;
            }
            totalModelOutputTokens += stepOut;
            thinkingTokens += stepThink;
            const stepModel = curModel;
            if (!modelBreakdown[stepModel]) {
                modelsUsed.push(stepModel);
                modelBreakdown[stepModel] = {
                    turns: 0,
                    calls: 0,
                    uncachedInputTokens: 0,
                    cacheWriteTokens: 0,
                    cacheReadTokens: 0,
                    cachedInputTokens: 0,
                    cumulativeInputTokens: 0,
                    totalModelOutputTokens: 0,
                    thinkingTokens: 0,
                };
            }
            const mb = modelBreakdown[stepModel];
            mb.turns += 1;
            mb.uncachedInputTokens += stepUncached;
            mb.cacheWriteTokens += stepCacheWrite;
            mb.cacheReadTokens += stepCacheRead;
            mb.cachedInputTokens += stepCached;
            mb.cumulativeInputTokens += stepUncached + stepCached;
            mb.totalModelOutputTokens += stepOut;
            mb.thinkingTokens += stepThink;
            const tc = Array.isArray(step.tool_calls) ? step.tool_calls : [];
            const workCalls = [];
            for (const call of tc) {
                if (call.name === "send_message") {
                    const msg = call.args?.Message;
                    if (typeof msg === "string" && msg.trim().length > 0) {
                        responseParts.push(msg.trim());
                    }
                } else {
                    workCalls.push(call);
                }
            }
            if (workCalls.length > 0) {
                turns += 1;
                calls += workCalls.length;
                mb.calls += workCalls.length;
                if (firstToolTurnMs === null && ts !== null) {
                    firstToolTurnMs = ts;
                }
                for (const call of workCalls) {
                    toolNames.push(call.name);
                    agyActivation.recordToolCall(call.name, call.args || {});
                    if (call.name === "exit_plan_mode" || call.name === "ExitPlanMode") {
                        planHandoffs += 1;
                        pendingPlanReviewFromTool = false;
                        pendingPlanReviewFromBanner = false;
                    } else if (call.name === "enter_plan_mode" || call.name === "EnterPlanMode") {
                        if (pendingPlanReviewFromBanner) {
                            pendingPlanReviewFromBanner = false;
                        } else {
                            planReviews += 1;
                            pendingPlanReviewFromTool = true;
                        }
                    }
                    if (call.name === "read_file" || call.name === "view_file") {
                        const rp = String(call.args?.Path || call.args?.AbsolutePath || call.args?.TargetFile || "").replace(/\\/g, "/");
                        for (const f of turn0InjectedFiles) {
                            if (rp === f || rp.endsWith(`/${f}`)) turn0RereadFiles.add(f);
                        }
                        for (const f of turn0CodeInlinedFiles) {
                            if (rp === f || rp.endsWith(`/${f}`)) turn0CodeInlinedRereadFiles.add(f);
                        }
                    }
                    if (
                        call.name === "edit_file" ||
                        call.name === "write_file" ||
                        call.name === "write_to_file" ||
                        call.name === "replace_file_content" ||
                        call.name === "multi_replace_file_content" ||
                        call.name === "sed_file"
                    ) {
                        didModifyFile = true;
                    }
                    const argStr = JSON.stringify(call.args || {});
                    let cmdStr = call.name === "run_command" ? String(call.args?.CommandLine || "") : "";
                    if (cmdStr.startsWith('"') && cmdStr.endsWith('"')) {
                        try {
                            cmdStr = JSON.parse(cmdStr);
                        } catch {
                            cmdStr = cmdStr.slice(1, -1);
                        }
                    }
                    if (/\b(python3?|node\s+-e|sed\s+-[A-Za-z0-9]*i|perl\s+-[A-Za-z0-9]*i|tee\s+|cat\s*>|<<)/i.test(cmdStr)) {
                        didModifyFile = true;
                    }
                    scanToolLeakage(argStr, cmdStr, arm, symmetryViolations);
                }
            }
            if (typeof step.content === "string" && step.content.trim().length > 0) {
                responseParts.push(step.content.trim());
            }
        }
        if (step.type === "GENERIC" && typeof step.content === "string") {
            const content = step.content;
            // Strip the 2-line Created At / Completed At header when counting tool output bytes
            const body = content.replace(/^Created At:[^\n]*\nCompleted At:[^\n]*\n/, "");
            if (/^Message sent to "/.test(body.trim())) {
                continue;
            }
            toolResponseBytes += Buffer.byteLength(body, "utf8");

            const completedMatch = content.match(/^Completed At:\s*([^\n]+)/m);
            const completedMs = completedMatch ? Date.parse(completedMatch[1].trim()) : ts;
            if (completedMs && !Number.isNaN(completedMs)) {
                lastToolDoneMs = completedMs;
            } else if (ts !== null) {
                lastToolDoneMs = ts;
            }

            if (/failed to unmarshal result from hook.*plexer/i.test(content)) {
                preToolProtojsonErrors += 1;
                symmetryViolations.push(`PreToolUse protojson error in step ${step.step_index}`);
            }
            if (/tool call denied by pre-tool hook: \[plexer\]/i.test(content)) {
                preToolDenies += 1;
            }
            if (/A pre-tool hook changed the arguments/i.test(content)) {
                preToolOverwrites += 1;
            }
            agyActivation.recordToolResult(content);
            if (/tool is disabled|permission denied to run tool|enable_write_tools/i.test(content)) {
                symmetryViolations.push(`Tool permission error in step ${step.step_index}`);
            }
        }
    }

    const finalResponse = responseParts.join("\n\n");
    const searchMs =
        firstToolTurnMs !== null && lastToolDoneMs !== null && lastToolDoneMs >= firstToolTurnMs
            ? lastToolDoneMs - firstToolTurnMs
            : 0;
    const transcriptTotalMs =
        firstUserMs !== null && lastPlannerMs !== null && lastPlannerMs >= firstUserMs
            ? lastPlannerMs - firstUserMs
            : searchMs;
    const totalMs = streamDurationMs !== null ? Math.max(transcriptTotalMs, streamDurationMs) : transcriptTotalMs;

    const netContextGrowthTokens = Math.max(0, finalContextTokens - turn1ContextTokens);

    return {
        conversationId,
        calls,
        turns,
        toolOutputTokens: Math.round(toolResponseBytes / 4),
        uncachedInputTokens,
        cacheWriteTokens,
        cacheWrite1hTokens,
        cacheReadTokens,
        cachedInputTokens,
        cumulativeInputTokens,
        turn1ContextTokens,
        turn1UncachedTokens,
        turn1CacheReadTokens,
        postTurn1UncachedTokens,
        netContextGrowthTokens,
        cacheMissTurns,
        modelSwitchColdMisses,
        over200kSteps,
        finalContextTokens,
        totalModelOutputTokens,
        thinkingTokens,
        turn0DeliveredBytes,
        turn0FilesInjected: turn0InjectedFiles.size,
        turn0FilesReread: turn0RereadFiles.size,
        turn0CodeInlinedFiles: turn0CodeInlinedFiles.size,
        turn0CodeInlinedReread: turn0CodeInlinedRereadFiles.size,
        preToolProtojsonErrors,
        preToolDenies,
        preToolOverwrites,
        ...agyActivation.finalize(),
        searchMs,
        totalMs,
        toolNames,
        modelsUsed,
        modelBreakdown,
        planHandoffs,
        planReviews,
        finalResponse,
        symmetryViolations,
        didModifyFile,
    };
}

function firstCacheShare(arm) {
    const context = arm?.turn1ContextTokens;
    const cached = arm?.turn1CacheReadTokens;
    if (!Number.isSafeInteger(context) || context <= 0 ||
        !Number.isSafeInteger(cached) || cached < 0 || cached > context) return null;
    return cached / context;
}

/** Check first-request cache counters for missing data and cross-arm asymmetry. */
export function checkCrossArmCacheIsolation(coldParsed, plexerParsed) {
    const violations = [];
    const cHit = firstCacheShare(coldParsed);
    const pHit = firstCacheShare(plexerParsed);
    const measured = cHit !== null && pHit !== null;
    if (!measured) violations.push("Missing or invalid first-request cache counters");
    if (coldParsed?.cacheIsolateNonce && coldParsed.cacheIsolateNonce === plexerParsed?.cacheIsolateNonce) {
        violations.push("Both arms used the same cache isolation nonce");
    }
    if (measured && ((pHit >= 0.35 && cHit < 0.05) || (cHit >= 0.35 && pHit < 0.05))) {
        violations.push(
            `Cross-arm Turn-1 cache asymmetry: coldTurn1Cache=${(cHit * 100).toFixed(1)}% vs plexerTurn1Cache=${(pHit * 100).toFixed(1)}%`
        );
    }
    const pct = share => share === null ? null : +(share * 100).toFixed(1);
    return {
        passed: violations.length === 0, violations,
        status: !measured ? "unverified" : violations.length ? "flagged" : cHit || pHit ? "cache-observed" : "cold",
        coldTurn1CachePct: pct(cHit), plexerTurn1CachePct: pct(pHit),
    };
}

export function summarizeCacheOrder(pairs) {
    const tasks = new Map();
    const summary = { coldFirst: 0, plexerFirst: 0, unknownOrder: 0, unverified: 0,
        cacheObserved: 0, firstUsedMore: 0, secondUsedMore: 0, tied: 0, missingUsage: 0 };
    for (const pair of pairs) {
        const status = pair.cacheIsolation?.status;
        if (!status || status === "unverified") summary.unverified++;
        if (status === "cache-observed") summary.cacheObserved++;
        const order = pair.armOrder ?? pair.order;
        if (!Array.isArray(order) || !["cold,plexer", "plexer,cold"].includes(order.join(","))) {
            summary.unknownOrder++;
            continue;
        }
        const [first, second] = order;
        summary[first + "First"]++;
        if (pair.taskId) {
            if (!tasks.has(pair.taskId)) tasks.set(pair.taskId, new Set());
            tasks.get(pair.taskId).add(first);
        }
        const a = pair[first]?.uncachedInputTokens, b = pair[second]?.uncachedInputTokens;
        if (![a, b].every(n => Number.isSafeInteger(n) && n >= 0)) summary.missingUsage++;
        else if (a === b) summary.tied++;
        else if (a > b) summary.firstUsedMore++;
        else summary.secondUsedMore++;
    }
    return { ...summary, tasksObserved: tasks.size, tasksWithBothOrders: [...tasks.values()].filter(s => s.size === 2).length };
}

/**
 * Grade a single arm's result against a task's deterministic rubric / test suite.
 */
export function gradeTaskArm(task, parsed, cloneDir) {
    let score = 0;
    let maxScore = 0;
    const checks = [];
    if (task.category === "code-edit" && !parsed.didModifyFile) {
        parsed.symmetryViolations.push("Code-edit task completed without any file-modifying tool call (dirty worktree)");
    }

    for (const item of task.rubric) {
        maxScore += item.weight;
        let passed = false;
        let detail = "";
        try {
            if (typeof item.verifyEdit === "function") {
                passed = Boolean(parsed.didModifyFile && item.verifyEdit(cloneDir));
            } else if (typeof item.test === "function") {
                passed = Boolean(item.test(parsed.finalResponse));
            }
        } catch (err) {
            passed = false;
            detail = err?.stderr ? String(err.stderr).slice(0, 300) : String(err?.message || err).slice(0, 300);
        }
        if (passed) {
            score += item.weight;
        }
        checks.push({
            id: item.id,
            description: item.description,
            weight: item.weight,
            passed,
            ...(detail ? { detail } : {}),
        });
    }

    return { score, maxScore, checks };
}

function pctDelta(plexerVal, coldVal) {
    if (!coldVal)
        return "0%";
    const d = Math.round(((plexerVal - coldVal) / coldVal) * 100);
    return `${d > 0 ? "+" : ""}${d}%`;
}

function fmtSec(ms) {
    return `${(ms / 1000).toFixed(1)}s`;
}

export function gradeManifest(manifestPath, outPath, activeTaskIds = null, opts = {}) {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const prevResults = outPath && existsSync(outPath) ? JSON.parse(readFileSync(outPath, "utf8")) : null;
    const prevByTask = new Map((prevResults?.tasks ?? []).map((t) => [t.id, t]));
    const rows = [];
    const allViolations = [];
    const modelName = opts?.modelName || manifest?.model || prevResults?.model || "claude-sonnet-5-5";

    for (const task of TASKS) {
        const entry = manifest[task.id] || {};
        const prevTask = prevByTask.get(task.id);
        const hasCold = Boolean(entry.cold?.conversationId || prevTask?.cold);
        const hasPlexer = Boolean(entry.plexer?.conversationId || prevTask?.plexer);
        if (!hasCold || !hasPlexer) {
            continue;
        }

        const coldMetrics =
            (!activeTaskIds || activeTaskIds.has(`${task.id}:cold`)) &&
            entry.cold?.conversationId &&
            existsSync(entry.cold.conversationId)
                ? parseTranscript(entry.cold.conversationId, "cold")
                : prevTask?.cold;
        const plexerMetrics =
            (!activeTaskIds || activeTaskIds.has(`${task.id}:plexer`)) &&
            entry.plexer?.conversationId &&
            existsSync(entry.plexer.conversationId)
                ? parseTranscript(entry.plexer.conversationId, "plexer")
                : prevTask?.plexer;
        if (!coldMetrics || !plexerMetrics) {
            continue;
        }

        const canReuseCold =
            (!activeTaskIds || !activeTaskIds.has(`${task.id}:cold`)) &&
            prevTask?.cold?.score !== undefined;
        const canReusePlexer =
            (!activeTaskIds || !activeTaskIds.has(`${task.id}:plexer`)) &&
            prevTask?.plexer?.score !== undefined;

        const coldGrade = canReuseCold
            ? { score: prevTask.cold.score, maxScore: prevTask.cold.maxScore, checks: prevTask.cold.checks }
            : gradeTaskArm(task, coldMetrics, entry.cold?.cloneDir || prevTask?.cold?.cloneDir);
        const plexerGrade = canReusePlexer
            ? { score: prevTask.plexer.score, maxScore: prevTask.plexer.maxScore, checks: prevTask.plexer.checks }
            : gradeTaskArm(task, plexerMetrics, entry.plexer?.cloneDir || prevTask?.plexer?.cloneDir);

        for (const v of coldMetrics.symmetryViolations ?? []) {
            allViolations.push(`${task.id} (cold): ${v}`);
        }
        for (const v of plexerMetrics.symmetryViolations ?? []) {
            allViolations.push(`${task.id} (plexer): ${v}`);
        }

        rows.push({
            id: task.id,
            category: task.category,
            repo: task.repo,
            holdout: task.holdout,
            title: task.title,
            cold: { ...coldMetrics, ...coldGrade, cloneDir: entry.cold?.cloneDir || prevTask?.cold?.cloneDir },
            plexer: { ...plexerMetrics, ...plexerGrade, cloneDir: entry.plexer?.cloneDir || prevTask?.plexer?.cloneDir },
        });
    }

    const totals = rows.reduce(
        (acc, r) => {
            for (const arm of ["cold", "plexer"]) {
                acc[arm].calls += r[arm].calls;
                acc[arm].turns += r[arm].turns;
                acc[arm].toolOutputTokens += r[arm].toolOutputTokens;
                acc[arm].uncachedInputTokens += r[arm].uncachedInputTokens;
                acc[arm].cacheWriteTokens += r[arm].cacheWriteTokens || 0;
                acc[arm].cacheReadTokens += r[arm].cacheReadTokens || 0;
                acc[arm].cachedInputTokens += r[arm].cachedInputTokens;
                acc[arm].cumulativeInputTokens += r[arm].cumulativeInputTokens;
                acc[arm].turn1ContextTokens += r[arm].turn1ContextTokens || 0;
                acc[arm].turn1UncachedTokens += r[arm].turn1UncachedTokens || 0;
                acc[arm].postTurn1UncachedTokens += r[arm].postTurn1UncachedTokens || 0;
                acc[arm].netContextGrowthTokens += r[arm].netContextGrowthTokens || 0;
                acc[arm].cacheMissTurns += r[arm].cacheMissTurns || 0;
                acc[arm].finalContextTokens += r[arm].finalContextTokens;
                acc[arm].totalModelOutputTokens += r[arm].totalModelOutputTokens;
                acc[arm].searchMs += r[arm].searchMs;
                acc[arm].totalMs += r[arm].totalMs;
                const cost = computeApiCostUsd(r[arm], modelName);
                acc[arm].apiCostUsd = Number(((acc[arm].apiCostUsd || 0) + cost.totalUsd).toFixed(6));
                acc[arm].score += r[arm].score;
                acc[arm].maxScore += r[arm].maxScore;
                mergeModelBreakdownTotals(acc[arm], r[arm]);
            }

            if (r.plexer.toolOutputTokens < r.cold.toolOutputTokens)
                acc.tokenWins += 1;
            else if (r.plexer.toolOutputTokens > r.cold.toolOutputTokens)
                acc.tokenLosses += 1;
            else
                acc.tokenTies += 1;

            if (r.plexer.calls < r.cold.calls)
                acc.callWins += 1;
            else if (r.plexer.calls > r.cold.calls)
                acc.callLosses += 1;
            else
                acc.callTies += 1;

            if (r.plexer.searchMs < r.cold.searchMs)
                acc.speedWins += 1;
            else if (r.plexer.searchMs > r.cold.searchMs)
                acc.speedLosses += 1;
            else
                acc.speedTies += 1;

            return acc;
        },
        {
            cold: {
                calls: 0,
                turns: 0,
                toolOutputTokens: 0,
                uncachedInputTokens: 0,
                cacheWriteTokens: 0,
                cacheReadTokens: 0,
                cachedInputTokens: 0,
                cumulativeInputTokens: 0,
                turn1ContextTokens: 0,
                turn1UncachedTokens: 0,
                postTurn1UncachedTokens: 0,
                netContextGrowthTokens: 0,
                cacheMissTurns: 0,
                finalContextTokens: 0,
                totalModelOutputTokens: 0,
                apiCostUsd: 0,
                searchMs: 0,
                totalMs: 0,
                score: 0,
                maxScore: 0,
            },
            plexer: {
                calls: 0,
                turns: 0,
                toolOutputTokens: 0,
                uncachedInputTokens: 0,
                cacheWriteTokens: 0,
                cacheReadTokens: 0,
                cachedInputTokens: 0,
                cumulativeInputTokens: 0,
                turn1ContextTokens: 0,
                turn1UncachedTokens: 0,
                postTurn1UncachedTokens: 0,
                netContextGrowthTokens: 0,
                cacheMissTurns: 0,
                finalContextTokens: 0,
                totalModelOutputTokens: 0,
                apiCostUsd: 0,
                searchMs: 0,
                totalMs: 0,
                score: 0,
                maxScore: 0,
            },
            tokenWins: 0,
            tokenTies: 0,
            tokenLosses: 0,
            callWins: 0,
            callTies: 0,
            callLosses: 0,
            speedWins: 0,
            speedTies: 0,
            speedLosses: 0,
        }
    );

    const serializeArm = (a) => {
        const apiCost = computeApiCostUsd(a, modelName);
        return {
            conversationId: a.conversationId,
            calls: a.calls,
            turns: a.turns,
            toolNames: a.toolNames,
            toolOutputTokens: a.toolOutputTokens,
            uncachedInputTokens: a.uncachedInputTokens,
            cacheWriteTokens: a.cacheWriteTokens ?? 0,
            cacheReadTokens: a.cacheReadTokens ?? (a.cachedInputTokens || 0),
            cachedInputTokens: a.cachedInputTokens,
            cumulativeInputTokens: a.cumulativeInputTokens,
            turn1ContextTokens: a.turn1ContextTokens || 0,
            turn1UncachedTokens: a.turn1UncachedTokens || 0,
            postTurn1UncachedTokens: a.postTurn1UncachedTokens || 0,
            netContextGrowthTokens: a.netContextGrowthTokens || 0,
            cacheMissTurns: a.cacheMissTurns || 0,
            finalContextTokens: a.finalContextTokens,
            totalModelOutputTokens: a.totalModelOutputTokens,
            apiCostUsd: apiCost.totalUsd,
            apiCost,
            searchMs: a.searchMs,
            totalMs: a.totalMs,
            ...pickOrchResultMeta(a),
            score: a.score,
            maxScore: a.maxScore,
            checks: a.checks,
        };
    };

    const summary = {
        generatedAt: new Date().toISOString(),
        symmetryCheck: {
            passed: allViolations.length === 0,
            violations: allViolations,
        },
        totals,
        tasks: rows.map((r) => ({
            id: r.id,
            category: r.category,
            repo: r.repo,
            holdout: r.holdout,
            title: r.title,
            cold: serializeArm(r.cold),
            plexer: serializeArm(r.plexer),
        })),
    };

    if (outPath) {
        writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    }

    console.log("# Live 12-Task Subagent A/B Evaluation Results\n");
    console.log(
        `Symmetry Check: ${summary.symmetryCheck.passed ? "PASSED (0 violations)" : `FAILED (${allViolations.join("; ")})`}\n`
    );
    console.log(
        "| Task | Category | Repo | `cold` Calls (Turns) | `plexer` Calls (Turns) | `cold` Tool Tok | `plexer` Tool Tok | `cold` Search (Total) | `plexer` Search (Total) | `cold` Score | `plexer` Score |"
    );
    console.log(
        "| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |"
    );
    for (const r of rows) {
        const repoLabel = r.holdout ? `\`${r.repo}\` *(holdout)*` : `\`${r.repo}\``;
        console.log(
            `| **${r.id}** ${r.title} | \`${r.category}\` | ${repoLabel} | ${r.cold.calls} (${r.cold.turns}) | **${r.plexer.calls} (${r.plexer.turns})** (${pctDelta(r.plexer.calls, r.cold.calls)}) | ${r.cold.toolOutputTokens.toLocaleString()} | **${r.plexer.toolOutputTokens.toLocaleString()}** (${pctDelta(r.plexer.toolOutputTokens, r.cold.toolOutputTokens)}) | ${fmtSec(r.cold.searchMs)} (${fmtSec(r.cold.totalMs)}) | **${fmtSec(r.plexer.searchMs)}** (${fmtSec(r.plexer.totalMs)}) (${pctDelta(r.plexer.searchMs, r.cold.searchMs)}) | ${r.cold.score}/${r.cold.maxScore} | **${r.plexer.score}/${r.plexer.maxScore}** |`
        );
    }
    console.log(
        `| **Total (T1–T12)** | — | **6 repos** | **${totals.cold.calls} (${totals.cold.turns})** | **${totals.plexer.calls} (${totals.plexer.turns}) (${pctDelta(totals.plexer.calls, totals.cold.calls)})** | **${totals.cold.toolOutputTokens.toLocaleString()}** | **${totals.plexer.toolOutputTokens.toLocaleString()} (${pctDelta(totals.plexer.toolOutputTokens, totals.cold.toolOutputTokens)})** | **${fmtSec(totals.cold.searchMs)} (${fmtSec(totals.cold.totalMs)})** | **${fmtSec(totals.plexer.searchMs)} (${fmtSec(totals.plexer.totalMs)}) (${pctDelta(totals.plexer.searchMs, totals.cold.searchMs)})** | **${totals.cold.score}/${totals.cold.maxScore}** | **${totals.plexer.score}/${totals.plexer.maxScore}** |`
    );
    console.log(
        `\nWin / Tie / Loss (plexer vs cold across 12 tasks):\n` +
            `- Tool Output Tokens: ${totals.tokenWins}W / ${totals.tokenTies}T / ${totals.tokenLosses}L\n` +
            `- Tool Calls:         ${totals.callWins}W / ${totals.callTies}T / ${totals.callLosses}L\n` +
            `- Search Wall Time:   ${totals.speedWins}W / ${totals.speedTies}T / ${totals.speedLosses}L\n`
    );

    return summary;
}

if (import.meta.url === `file://${process.argv[1]}`) {
    const args = process.argv.slice(2);
    let manifestPath = resolve(import.meta.dirname, "manifest.json");
    let outPath = resolve(import.meta.dirname, "results.json");
    for (let i = 0; i < args.length; i++) {
        if (args[i] === "--manifest" && args[i + 1]) {
            manifestPath = resolve(args[++i]);
        } else if (args[i] === "--out" && args[i + 1]) {
            outPath = resolve(args[++i]);
        }
    }
    gradeManifest(manifestPath, outPath);
}
