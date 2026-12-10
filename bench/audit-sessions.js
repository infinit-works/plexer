#!/usr/bin/env node
/**
 * Local Real-Session Activation Auditor & Live Replay Benchmark (`bench/audit-sessions.js`).
 *
 * Scans local Antigravity session transcripts (`~/.gemini/antigravity/brain/*`),
 * reports historical Plexer activation / raw-grep bypass telemetry, and replays
 * every historical code `grep`/`rg`/`git grep`/`sed`/`awk`/`cat | head` command
 * through the CURRENT `evaluateAgyPreTool` against each command's real repo graph
 * to measure exact before -> after interception lift with $0 API cost.
 *
 * Usage:
 *   node bench/audit-sessions.js [--days 7] [--limit 80] [--dir <brainDir>] [--exclude-id <cid>] [--json]
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { evaluateAgyPreTool } from "../src/hooks/engine/pre-tool.js";
import { emptyAgySession } from "../src/hooks/session.js";
import { loadGraphCached } from "../src/context/graph-store.js";
import { nearestPlexerRoot } from "../src/graph/root.js";
import { contextDirFor } from "../src/util/paths.js";
import { normalizeRelFile } from "../src/util/spans.js";
import { tokenizeShellSegment, unwrapEnvCommandTokens, unwrapHarmlessShellTail } from "../src/hooks/agy/shell-rewrite.js";
import {
    classifyGrepBypassReason,
    createActivationTracker,
    isCodeSearchGrepCommand,
    isCodeShellSliceCommand,
} from "./grade.js";

function parseArgs(argv) {
    const getVal = (flag, dflt) => {
        const idx = argv.indexOf(flag);
        return idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("--") ? argv[idx + 1] : dflt;
    };
    return {
        days: Math.max(1, Number(getVal("--days", "7")) || 7),
        limit: Math.max(1, Number(getVal("--limit", "80")) || 80),
        brainDir: resolve(getVal("--dir", join(homedir(), ".gemini", "antigravity", "brain"))),
        excludeId: getVal("--exclude-id", process.env.ANTIGRAVITY_CONVERSATION_ID || ""),
        json: argv.includes("--json"),
    };
}

function unquoteJsonStr(val) {
    if (typeof val !== "string") return "";
    const t = val.trim();
    if (t.startsWith('"') && t.endsWith('"')) {
        try {
            const p = JSON.parse(t);
            if (typeof p === "string") return p;
        } catch {
            // fall through
        }
    }
    return t;
}

function detectSessionRepoRoot(steps) {
    const counts = new Map();
    const pathRe = /(?:^|[\s"'=])(\/(?:home|Users|workspace|srv|opt)\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){1,6})/g;
    for (const s of steps) {
        if (s.type !== "PLANNER_RESPONSE" || !Array.isArray(s.tool_calls)) continue;
        for (const tc of s.tool_calls) {
            const args = tc.args || {};
            for (const key of ["Path", "AbsolutePath", "TargetFile", "CommandLine"]) {
                const raw = unquoteJsonStr(args[key]);
                if (!raw) continue;
                for (const m of raw.matchAll(pathRe)) {
                    const cand = m[1];
                    if (cand.includes("/.gemini/") || cand.includes("/.var/") || cand.includes("/.cache/")) continue;
                    const hit = nearestPlexerRoot(cand)?.root;
                    if (hit && existsSync(contextDirFor(hit))) {
                        counts.set(hit, (counts.get(hit) || 0) + 1);
                    }
                }
            }
        }
    }
    let best = null;
    let bestCount = 0;
    for (const [root, cnt] of counts) {
        if (cnt > bestCount) {
            best = root;
            bestCount = cnt;
        }
    }
    return best;
}

function expandHomePath(raw) {
    return typeof raw === "string" && raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
}

function extractGrepTargetPaths(cmd, sessionRepo) {
    const unwrappedTail = unwrapHarmlessShellTail(cmd);
    const rawTokens = tokenizeShellSegment(unwrappedTail ? unwrappedTail.cmd : cmd);
    if (!rawTokens || rawTokens.length === 0) return { execDir: sessionRepo, targets: [] };
    const env = unwrapEnvCommandTokens(rawTokens);
    const tokens = env?.rest?.length ? env.rest : rawTokens;
    const execDir = env?.envCwd ? resolve(sessionRepo, expandHomePath(env.envCwd)) : sessionRepo;
    let startIdx = 1;
    if (tokens[0] === "git" && tokens[1] === "grep") startIdx = 2;
    else if (!/^(?:e?grep|fgrep|rg)$/.test(tokens[0])) return { execDir, targets: [] };

    let hasExplicitPattern = false;
    const pos = [];
    for (let i = startIdx; i < tokens.length; i++) {
        const t = tokens[i];
        if (t === "--") {
            pos.push(...tokens.slice(i + 1));
            break;
        }
        if (t === "-e" || t === "--regexp") { hasExplicitPattern = true; i++; continue; }
        if (t.startsWith("--regexp=")) { hasExplicitPattern = true; continue; }
        if (["-A", "-B", "-C", "-m", "-g", "--glob", "--include", "--exclude", "--exclude-dir", "--context", "--before-context", "--after-context", "--max-count"].includes(t)) {
            i++;
            continue;
        }
        if (t.startsWith("-")) continue;
        pos.push(t);
    }
    const targets = hasExplicitPattern ? pos : pos.slice(1);
    return { execDir, targets };
}

function graphHasIndexedTarget(graph, rel) {
    if (!graph?.nodes?.length) return false;
    const norm = normalizeRelFile(rel);
    if (!norm || norm === ".") return graph.nodes.some((n) => n?.kind === "file");
    return graph.nodes.some((n) => {
        if (n?.kind !== "file" || !n.path) return false;
        const p = normalizeRelFile(n.path);
        return p === norm || p.startsWith(`${norm}/`);
    });
}

function expandSimpleBracePathsForAudit(raw) {
    const m = /^([^{}]*)\{([^{}]+)\}([^{}]*)$/.exec(raw);
    if (!m) return [raw];
    return m[2].split(",").map((part) => `${m[1]}${part}${m[3]}`);
}

function inspectTargetsOnDiskAndGraph(targets, execDir) {
    if (!targets.length) return { missingOnDisk: false, unindexedTarget: false };
    let missingCount = 0;
    let totalChecked = 0;
    for (const raw of targets) {
        for (const item of expandSimpleBracePathsForAudit(raw)) {
            const expanded = expandHomePath(item);
            if (!expanded || expanded === "-" || expanded === ".") continue;
            const clean = expanded.replace(/\/(?:\*\*\/)?\*\.[^/]+$/, "") || expanded;
            if (/[*?[\]]/.test(clean)) return { missingOnDisk: false, unindexedTarget: true };
            const absP = resolve(execDir, clean);
            totalChecked += 1;
            if (!existsSync(absP)) {
                missingCount += 1;
                continue;
            }
            const repo = nearestPlexerRoot(absP)?.root;
            if (!repo || !existsSync(contextDirFor(repo))) {
                return { missingOnDisk: false, unindexedTarget: true };
            }
            const rel = normalizeRelFile(relative(resolve(repo), absP));
            const graph = loadGraphCached(contextDirFor(repo));
            if (!graphHasIndexedTarget(graph, rel)) {
                return { missingOnDisk: false, unindexedTarget: true };
            }
        }
    }
    return { missingOnDisk: totalChecked > 0 && missingCount > 0, unindexedTarget: false };
}

function classifyIneligibleReason(cmd, sessionRepo = null) {
    if (/\.(?:md|mdx|txt|json|jsonc|toml|ya?ml|html?|css|svg|reg)\b|\/docs\//i.test(cmd)) return "doc_or_config";
    if (/\|\s*(?:grep|rg|sed|awk|wc|sort|cut|xargs|uniq|tr|jq|tail|cat)\b/.test(cmd)) return "complex_pipe";
    if (/\n/.test(cmd)) return "multiline_script";
    if (/(?:^|\s)-(?:[a-zA-Z]*[vLoPq][a-zA-Z]*)\b/.test(cmd)) return "unsupported_flag";
    if (/\|\|(?!\s*(?:true|:)\s*$)/.test(cmd)) return "or_control_flow";
    if (/\.claude\/worktrees\//.test(cmd)) return "unindexed_worktree";
    if (/(?:&&|;)\s*(?!cd\b|echo\b|printf\b|env\b|grep\b|egrep\b|fgrep\b|rg\b|git\s+grep\b|cat\b|nl\b|head\b|tail\b|sed\b|awk\b|plexer\b)/.test(cmd)) return "mixed_command_chain";
    if (/^(?!\s*(?:cd\b|echo\b|printf\b|env\b|grep\b|egrep\b|fgrep\b|rg\b|git\s+grep\b|cat\b|nl\b|head\b|tail\b|sed\b|awk\b|plexer\b))/.test(cmd)) return "mixed_command_chain";
    if (sessionRepo) {
        const { execDir, targets } = extractGrepTargetPaths(cmd, sessionRepo);
        const check = inspectTargetsOnDiskAndGraph(targets, execDir);
        if (check.unindexedTarget) return "unindexed_target";
    }
    return null;
}

function isHeredocOrWriteSlice(cmd) {
    return /\n/.test(cmd) || /(?:^|\s)cat\s*(?:<<|>{1,2})/.test(cmd) || /(?:^|[^0-9&>])>{1,2}\s*(?!&|\/dev\/null\b)/.test(cmd);
}

function classifyIneligibleSliceReason(cmd, sessionRepo = null) {
    if (isHeredocOrWriteSlice(cmd)) return "heredoc_or_write";
    if (/\|\s*(?:cat|grep|rg|awk|wc|sort|cut|xargs|uniq|tr|jq|diff)\b/.test(cmd)) return "complex_pipe";
    if (/(?:&&|;)\s*(?!cd\b|echo\b|printf\b|env\b|cat\b|nl\b|head\b|tail\b|sed\b|awk\b|plexer\b)/.test(cmd)) return "mixed_command_chain";
    if (/^(?!\s*(?:cd\b|echo\b|printf\b|env\b|cat\b|nl\b|head\b|tail\b|sed\b|awk\b|plexer\b))/.test(cmd)) return "mixed_command_chain";
    if (/\/\.gemini\/antigravity\/brain\/|\/scratch\//.test(cmd)) return "out_of_repo_scratch";
    if (/[*?[\]]/.test(cmd)) return "glob_slice";
    if (sessionRepo) {
        const unwrapped = unwrapHarmlessShellTail(cmd);
        const toks = tokenizeShellSegment(unwrapped ? unwrapped.cmd : cmd) || [];
        const fileToks = toks.slice(1).filter((t) => !t.startsWith("-") && /\.[A-Za-z0-9]+$/.test(t));
        const check = inspectTargetsOnDiskAndGraph(fileToks, sessionRepo);
        if (check.missingOnDisk) return "deleted_path";
        if (check.unindexedTarget) return "unindexed_target";
    }
    return null;
}

function auditSessions(opts) {
    if (!existsSync(opts.brainDir)) {
        console.error(`Brain directory not found: ${opts.brainDir}`);
        process.exit(1);
    }
    const nowMs = Date.now();
    const cutoffMs = nowMs - opts.days * 86400 * 1000;
    const candidates = [];
    for (const name of readdirSync(opts.brainDir)) {
        if (opts.excludeId && name === opts.excludeId) continue;
        const tPath = join(opts.brainDir, name, ".system_generated", "logs", "transcript.jsonl");
        if (!existsSync(tPath)) continue;
        const st = statSync(tPath, { throwIfNoEntry: false });
        if (!st?.isFile() || st.mtimeMs < cutoffMs) continue;
        // Skip actively written transcript (modified in the last 30s) when no explicit --exclude-id
        if (!opts.excludeId && nowMs - st.mtimeMs < 30_000) continue;
        candidates.push({ id: name, path: tPath, mtimeMs: st.mtimeMs });
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const selected = candidates.slice(0, opts.limit);

    const agg = {
        sessionsScanned: selected.length,
        userTurnsTotal: 0,
        userTurnsWithPlexer: 0,
        plexerCliCalls: 0,
        codeGrepTotal: 0,
        codeGrepRewrittenBefore: 0,
        codeGrepBypassedBefore: 0,
        shellSliceTotal: 0,
        shellSliceRewrittenBefore: 0,
        unboundedCodeReads: 0,
        subagentMaxContextTokens: 0,
        bypassReasonsBefore: {},
        // Replay metrics on indexed repos
        replayIndexedCodeGreps: 0,
        replayEligibleCodeGreps: 0,
        replayIneligibleReasons: {},
        replayRewrittenBefore: 0,
        replayRewrittenAfter: 0,
        replayStillBypassedAfter: 0,
        replayEligibleBypassedAfter: 0,
        replayStillBypassedReasons: {},
        replayIndexedSlices: 0,
        replayEligibleSlices: 0,
        replayIneligibleSliceReasons: {},
        replaySlicesRewrittenAfter: 0,
        sampleRemainingBypasses: [],
    };

    for (const sess of selected) {
        const lines = readFileSync(sess.path, "utf8").split("\n").filter(Boolean);
        const steps = [];
        for (const ln of lines) {
            try { steps.push(JSON.parse(ln)); } catch { /* skip malformed line */ }
        }
        const tracker = createActivationTracker();
        const sessionRepo = detectSessionRepoRoot(steps);
        let isSubagentSess = false;

        for (let i = 0; i < steps.length; i++) {
            const st = steps[i];
            if (st.type === "USER_INPUT") {
                agg.userTurnsTotal += 1;
                const uTxt = String(st.content || "");
                if (/Review Shard|Verify Candidate Review|Read-only audit of assigned paths/i.test(uTxt)) {
                    isSubagentSess = true;
                }
                for (let j = i + 1; j < Math.min(i + 4, steps.length); j++) {
                    if (steps[j].type === "PLANNER_RESPONSE") break;
                    if (steps[j].type === "SYSTEM_MESSAGE" && String(steps[j].content || "").includes("[plexer]")) {
                        agg.userTurnsWithPlexer += 1;
                        break;
                    }
                }
            } else if (st.type === "PLANNER_RESPONSE") {
                const ctxTok = (Number(st.input_tokens) || 0) + (Number(st.cache_read_tokens) || 0);
                if (isSubagentSess && ctxTok > agg.subagentMaxContextTokens) {
                    agg.subagentMaxContextTokens = ctxTok;
                }
                const tcs = Array.isArray(st.tool_calls) ? st.tool_calls : [];
                const outputs = [];
                let j = i + 1;
                while (j < steps.length && steps[j].type !== "PLANNER_RESPONSE" && steps[j].type !== "USER_INPUT" && outputs.length < tcs.length) {
                    if (steps[j].type === "GENERIC") {
                        const c = String(steps[j].content || "");
                        if (!/^Message sent to "/.test(c)) outputs.push(c);
                    }
                    j++;
                }
                for (let k = 0; k < tcs.length; k++) {
                    const tc = tcs[k];
                    const resText = outputs[k] || "";
                    tracker.recordToolCall(tc.name, tc.args || {});
                    tracker.recordToolResult(resText);

                    if (tc.name === "run_command" && sessionRepo) {
                        const cmd = unquoteJsonStr(tc.args?.CommandLine ?? tc.args?.command);
                        const wasRewritten = /Changed:[^\n]*\bCommandLine\b/i.test(resText);
                        if (isCodeSearchGrepCommand(cmd)) {
                            // Skip historical commands referencing deleted ephemeral worktrees that no longer exist on disk
                            const absPaths = [...cmd.matchAll(/(\/(?:home|Users|tmp|var\/tmp)\/[^\s"'|;&]+)/g)].map((m) => m[1]);
                            if (absPaths.length > 0 && absPaths.every((p) => !existsSync(p.replace(/\*.*$/, "")))) continue;
                            const sim = evaluateAgyPreTool(
                                { toolCall: { name: "run_command", args: { CommandLine: cmd } } },
                                { repoRoot: sessionRepo, agyState: emptyAgySession() },
                            );
                            const rwCmd = sim?.overwrite?.CommandLine || "";
                            const nowPlexer = /\bplexer(?:\.js)?['"]?\s+(?:grep|_batch)\b/.test(rwCmd);
                            let targetCheck = { missingOnDisk: false, unindexedTarget: false };
                            if (!nowPlexer && !/[;&]/.test(cmd)) {
                                const { execDir, targets } = extractGrepTargetPaths(cmd, sessionRepo);
                                targetCheck = inspectTargetsOnDiskAndGraph(targets, execDir);
                                if (targetCheck.missingOnDisk) continue;
                            }
                            agg.replayIndexedCodeGreps += 1;
                            if (wasRewritten) agg.replayRewrittenBefore += 1;
                            const ineligible = nowPlexer ? null : (targetCheck.unindexedTarget ? "unindexed_target" : classifyIneligibleReason(cmd, sessionRepo));
                            if (!ineligible) agg.replayEligibleCodeGreps += 1;
                            else agg.replayIneligibleReasons[ineligible] = (agg.replayIneligibleReasons[ineligible] || 0) + 1;
                            if (nowPlexer) {
                                agg.replayRewrittenAfter += 1;
                            } else {
                                agg.replayStillBypassedAfter += 1;
                                const r = ineligible || classifyGrepBypassReason(cmd);
                                agg.replayStillBypassedReasons[r] = (agg.replayStillBypassedReasons[r] || 0) + 1;
                                if (!ineligible) {
                                    agg.replayEligibleBypassedAfter += 1;
                                    if (agg.sampleRemainingBypasses.length < 15) {
                                        agg.sampleRemainingBypasses.push({ sid: sess.id.slice(0, 8), reason: r, cmd: cmd.slice(0, 140) });
                                    }
                                }
                            }
                        } else if (isCodeShellSliceCommand(cmd)) {
                            if (isHeredocOrWriteSlice(cmd)) continue;
                            agg.replayIndexedSlices += 1;
                            const sim = evaluateAgyPreTool(
                                { toolCall: { name: "run_command", args: { CommandLine: cmd } } },
                                { repoRoot: sessionRepo, agyState: emptyAgySession() },
                            );
                            const rwCmd = sim?.overwrite?.CommandLine || "";
                            const sliceOk = /\bplexer(?:\.js)?['"]?\s+(?:read|_batch)\b/.test(rwCmd);
                            const sliceInel = sliceOk ? null : classifyIneligibleSliceReason(cmd, sessionRepo);
                            if (!sliceInel) agg.replayEligibleSlices += 1;
                            else agg.replayIneligibleSliceReasons[sliceInel] = (agg.replayIneligibleSliceReasons[sliceInel] || 0) + 1;
                            if (sliceOk) {
                                agg.replaySlicesRewrittenAfter += 1;
                            }
                        }
                    }
                }
            }
        }

        const fin = tracker.finalize();
        agg.plexerCliCalls += fin.plexerCliCalls;
        agg.codeGrepTotal += fin.codeGrepTotal;
        agg.codeGrepRewrittenBefore += fin.codeGrepRewritten;
        agg.codeGrepBypassedBefore += fin.codeGrepBypassed;
        agg.shellSliceTotal += fin.shellSliceTotal;
        agg.shellSliceRewrittenBefore += fin.shellSliceRewritten;
        agg.unboundedCodeReads += fin.unboundedCodeReads;
        for (const [k, v] of Object.entries(fin.grepBypassReasons)) {
            agg.bypassReasonsBefore[k] = (agg.bypassReasonsBefore[k] || 0) + v;
        }
    }

    const beforePct = agg.replayIndexedCodeGreps > 0
        ? Number(((100 * agg.replayRewrittenBefore) / agg.replayIndexedCodeGreps).toFixed(1))
        : 0;
    const afterPct = agg.replayIndexedCodeGreps > 0
        ? Number(((100 * agg.replayRewrittenAfter) / agg.replayIndexedCodeGreps).toFixed(1))
        : 0;

    const eligibleAfterPct = agg.replayEligibleCodeGreps > 0
        ? Number(((100 * agg.replayRewrittenAfter) / agg.replayEligibleCodeGreps).toFixed(1))
        : 0;

    const summary = {
        ...agg,
        replayBeforeRewritePct: beforePct,
        replayAfterRewritePct: afterPct,
        replayEligibleAfterPct: eligibleAfterPct,
        replayDeltaPp: Number((afterPct - beforePct).toFixed(1)),
    };

    if (opts.json) {
        console.log(JSON.stringify(summary, null, 2));
        return;
    }

    console.log(`=== Plexer Real-Session Activation Audit (last ${opts.days}d, ${agg.sessionsScanned} sessions) ===`);
    console.log(`  User turns w/ [plexer]    : ${agg.userTurnsWithPlexer}/${agg.userTurnsTotal} (${agg.userTurnsTotal ? ((100 * agg.userTurnsWithPlexer) / agg.userTurnsTotal).toFixed(1) : "0.0"}%)`);
    console.log(`  Direct plexer CLI calls   : ${agg.plexerCliCalls}`);
    console.log(`  Historical code greps     : ${agg.codeGrepTotal} (rewritten=${agg.codeGrepRewrittenBefore}, bypassed=${agg.codeGrepBypassedBefore})`);
    console.log(`  Historical bypass reasons : ${JSON.stringify(agg.bypassReasonsBefore)}`);
    console.log(`  Historical shell slices   : ${agg.shellSliceTotal} (rewritten=${agg.shellSliceRewrittenBefore})`);
    console.log(`  Unbounded code read_file  : ${agg.unboundedCodeReads}`);
    if (agg.subagentMaxContextTokens > 0) {
        console.log(`  Peak subagent context     : ${Math.round(agg.subagentMaxContextTokens / 1000)}K tokens`);
    }
    console.log(`\n=== Live PreToolUse Replay Against Indexed Session Repos ===`);
    console.log(`  Indexed code greps        : ${agg.replayIndexedCodeGreps} (lossless-eligible: ${agg.replayEligibleCodeGreps})`);
    console.log(`  Rewritten BEFORE -> AFTER : ${agg.replayRewrittenBefore} (${beforePct}%) -> ${agg.replayRewrittenAfter} (${afterPct}%)  [+${summary.replayDeltaPp}pp]`);
    console.log(`  Lossless-eligible capture : ${agg.replayRewrittenAfter}/${agg.replayEligibleCodeGreps} (${eligibleAfterPct}%)`);
    console.log(`  Legitimately non-rewritten: ${JSON.stringify(agg.replayIneligibleReasons)}`);
    console.log(`  Eligible still bypassed   : ${agg.replayEligibleBypassedAfter}`);
    const sliceEligiblePct = agg.replayEligibleSlices > 0
        ? Number(((100 * agg.replaySlicesRewrittenAfter) / agg.replayEligibleSlices).toFixed(1))
        : 0;
    console.log(`  Indexed slices AFTER      : ${agg.replaySlicesRewrittenAfter}/${agg.replayIndexedSlices} (lossless-eligible: ${agg.replaySlicesRewrittenAfter}/${agg.replayEligibleSlices} = ${sliceEligiblePct}%)`);
    if (Object.keys(agg.replayIneligibleSliceReasons).length > 0) {
        console.log(`  Ineligible slice reasons  : ${JSON.stringify(agg.replayIneligibleSliceReasons)}`);
    }
    if (agg.sampleRemainingBypasses.length > 0) {
        console.log(`\n  Sample remaining legitimate/complex bypasses (top ${agg.sampleRemainingBypasses.length}):`);
        for (const s of agg.sampleRemainingBypasses) {
            console.log(`    [${s.sid}] (${s.reason}) ${s.cmd}`);
        }
    }
}

auditSessions(parseArgs(process.argv.slice(2)));
