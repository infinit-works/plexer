/**
 * Post-read span tracking, plan handoff staging, and shell effect tracking (`src/hooks/engine/post-tool/shell-read.js`).
 */
import { createHash } from "node:crypto";
import { existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { buildPlanExecutionHandoff, resolvePlanTargetFiles } from "../../agy/plan-handoff.js";
import {
    detectShellSourceEdit,
    detectShellSourceRead,
    resolveSafeCdTarget,
    splitSafeChainedCommands,
    tokenizeShellSegment,
} from "../../agy/shell-rewrite.js";
import { recordConfirmedCoverage } from "../../../ask/coverage.js";
import { recordWorkingSetCheck, recordWorkingSetEdit } from "../../agy/working-set.js";
import { isLintOrBuildCommand } from "../../../exec/filters/lint.js";
import { isTestRunnerCommand } from "../../../exec/filters/tests.js";
import { isWithinRoot, tryCloseSync, tryRealpath, tryStatSync } from "../../../util/fs.js";
import { contextDirFor, isSensitivePath } from "../../../util/paths.js";
import {
    AGY_READ_MAX_BYTES,
    AGY_READ_MAX_LINES,
    clearReadWarnings,
    computeBoundedLinesEndLine,
    invalidateEditedSpans,
    invalidateSpanIfModified,
    isOutsideRelativePath,
    mergeSpan,
    normalizeRelFile,
    resolveSafeRepoFile,
    stampSeenMtime,
} from "../../../util/spans.js";
import { resolveBudgetTier } from "../../prompt/budget.js";
import { isIgnoredTouchedPath } from "../../agy-transcript.js";
import { labelPrefixForRepo, resolveHookMiddlewareCfg, unquoteArg } from "../../agy-context.js";
import { PLAN_EXIT_TOOL_RE } from "../../tool-names.js";
import {
    adviseOnGoneFiles,
    buildPostEditGuardAdvisory,
    clearTurn0SeenKey,
    markEditMutationOnState,
    notifyFileEditedAsync,
    recordSessionEditedFiles,
    resolveRepoRel,
} from "./edit-blast.js";

const GIT_MUTATION_RE =
    /\bgit\s+(?:checkout|switch|pull|restore|reset|apply|am|cherry-pick|revert|merge|rebase|stash\s+(?:pop|apply))\b/;
const MAX_SHELL_EDITS_CHECKED = 8;

function computeEffectiveReadEndLine(absTarget, startLine, maxReqEnd = Infinity, repoRoot = null) {
    const reqCap =
        Number.isFinite(maxReqEnd) && maxReqEnd >= startLine
            ? Math.min(maxReqEnd, startLine + AGY_READ_MAX_LINES - 1)
            : startLine + AGY_READ_MAX_LINES - 1;
    let fd = null;
    try {
        let openPath = absTarget;
        if (repoRoot) {
            const absRepo = resolve(repoRoot),
                realRepo = tryRealpath(absRepo);
            const rel = normalizeRelFile(relative(absRepo, resolve(absTarget)));
            const safe =
                realRepo && !isOutsideRelativePath(rel)
                    ? resolveSafeRepoFile(absRepo, realRepo, rel, { maxBytes: 0 })
                    : null;
            if (!safe) return reqCap;
            openPath = safe.realFile;
        } else if (isSensitivePath(absTarget)) {
            return reqCap;
        }
        const st = openPath && existsSync(openPath) ? statSync(openPath) : null;
        if (!st?.isFile() || !st.size) return reqCap;
        fd = openSync(openPath, "r");
        let byteStart = 0;
        if (startLine > 1) {
            const scanBuf = Buffer.allocUnsafe(65536),
                limit = Math.min(st.size, 8 * 1024 * 1024);
            let pos = 0,
                line = 1;
            byteStart = null;
            while (pos < limit && byteStart === null) {
                const n = readSync(fd, scanBuf, 0, Math.min(65536, limit - pos), pos);
                if (n <= 0) break;
                for (let i = 0; i < n; i++)
                    if (scanBuf[i] === 10 && ++line >= startLine) {
                        byteStart = pos + i + 1;
                        break;
                    }
                pos += n;
            }
            if (byteStart === null || byteStart >= st.size) return startLine;
        }
        const toRead = Math.min(AGY_READ_MAX_BYTES + 4096, st.size - byteStart),
            buf = Buffer.allocUnsafe(toRead);
        let total = 0;
        while (total < toRead) {
            const n = readSync(fd, buf, total, toRead - total, byteStart + total);
            if (n <= 0) break;
            total += n;
        }
        if (!total) return startLine;
        const lines = buf
            .subarray(0, total)
            .toString("utf8")
            .split(/\r\n|\n/);
        if (lines.length > 1 && lines[lines.length - 1] === "" && byteStart + total >= st.size) lines.pop();
        return computeBoundedLinesEndLine(lines, startLine, reqCap, true);
    } catch {
        return reqCap;
    } finally {
        if (fd !== null) tryCloseSync(fd);
    }
}

const toolResult = (input) =>
    input?.toolCall?.output ?? input?.tool_response ?? input?.toolOutput ?? input?.output ?? input?.result;

function extractToolOutputText(input) {
    const r = toolResult(input);
    if (typeof r === "string") return r;
    return (
        [r?.text, r?.content, r?.output, r?.output?.text, r?.stdout].find(
            (value) => typeof value === "string" && value,
        ) ?? ""
    );
}

export function checkExitCode(input, parseShellOutput = true) {
    const result = toolResult(input);
    const code =
        input?.toolCall?.exitCode ??
        input?.toolCall?.exit_code ??
        result?.exitCode ??
        result?.exit_code ??
        result?.output?.exitCode ??
        result?.output?.exit_code ??
        input?.exitCode ??
        input?.exit_code;
    const status =
        code ??
        (parseShellOutput
            ? /^[ \t]*(?:Process|Command) (?:exited with code (-?\d+)\.?[ \t]*$|running with session ID\b)/im.exec(
                  extractToolOutputText(input),
              )?.[1]
            : null);
    if (
        hasToolErrorPayload(input) ||
        hasToolErrorPayload(input?.toolCall) ||
        hasToolErrorPayload(result) ||
        hasToolErrorPayload(result?.output)
    ) {
        return Number.isSafeInteger(Number(status)) && Number(status) !== 0 ? Number(status) : 1;
    }
    return status ?? null;
}

export function isPlanToolCall(toolName, toolInput, input, targetPath = "") {
    if (PLAN_EXIT_TOOL_RE.test(toolName)) return true;
    if (
        !/^(?:write_file|edit_file|write_to_file|replace_file_content)$/i.test(toolName) ||
        !targetPath ||
        basename(targetPath).toLowerCase() !== "implementation_plan.md"
    )
        return false;
    if (toolInput?.ArtifactMetadata?.RequestFeedback === false) return false;
    if (toolInput?.ArtifactMetadata?.RequestFeedback === true) return true;
    const artDir = input?.artifactDirectoryPath ?? "";
    if (!artDir || !targetPath.toLowerCase().endsWith(".md")) return false;
    const rel = relative(resolve(artDir), resolve(targetPath));
    return !isOutsideRelativePath(rel);
}

function readBoundedPlan(p, allowedRoot = null) {
    if (!p || !existsSync(p)) return "";
    try {
        if (allowedRoot && !isWithinRoot(p, allowedRoot, { allowEqual: false })) return "";
        const st = statSync(p);
        if (!st.isFile() || st.size > 65536) return "";
        return readFileSync(p, "utf8");
    } catch {
        return "";
    }
}

export function stagePlanHandoff({ workspaceDirs, toolName, toolInput, input, targetPath, agyState, opts = {} }) {
    if (!isPlanToolCall(toolName, toolInput, input, targetPath)) return null;
    const isExit = PLAN_EXIT_TOOL_RE.test(toolName);
    let planText;
    const artDir =
        typeof input?.artifactDirectoryPath === "string" && input.artifactDirectoryPath.trim()
            ? input.artifactDirectoryPath.trim()
            : null;
    if (isExit) {
        const direct =
            toolInput?.plan ??
            toolInput?.Plan ??
            toolInput?.planContent ??
            toolInput?.Instructions ??
            toolInput?.ImplementationPlan ??
            toolInput?.summary ??
            toolInput?.Summary ??
            input?.toolCall?.output ??
            input?.tool_response ??
            "";
        planText =
            typeof direct === "string" && direct.trim()
                ? direct
                : artDir
                  ? readBoundedPlan(join(artDir, "implementation_plan.md"), artDir).trim()
                  : "";
    } else {
        const inline =
            toolInput?.CodeContent ??
            toolInput?.Content ??
            toolInput?.content ??
            toolInput?.ReplacementContent ??
            toolInput?.new_string ??
            "";
        const disk = readBoundedPlan(targetPath, artDir);
        planText = disk && disk.length >= String(inline).length ? disk : String(inline || disk);
    }
    if (!planText) return null;
    if (isExit) {
        const m = String(input?.modelName ?? input?.model ?? "").trim();
        Object.assign(agyState, {
            isOrchestratorModel: true,
            orchestratorPhase: "execute",
            editedInPrompt: false,
            pendingPlanAwaitApproval: false,
            pendingBlastRadius: null,
            ...(m ? { plannerModel: m } : {}),
        });
    }
    const planRefs = new Set();
    const planTargetFiles = resolvePlanTargetFiles(workspaceDirs, planText, { ...opts, planRefs });
    const pendingPlanRefs = [...planRefs];
    const planHash = createHash("sha256")
        .update(`${String(planText).trim()}\n---\n${[...planTargetFiles].sort().join(",")}`)
        .digest("hex")
        .slice(0, 16);
    if (agyState.pendingPlanHash === planHash || agyState.lastEmittedPlanHash === planHash) {
        if (isExit) agyState.pendingPlanAwaitApproval = false;
        return {
            text: agyState.pendingPlanHandoff ?? null,
            spans: agyState.pendingPlanSpans ?? [],
            targetFiles: planTargetFiles,
            skippedDuplicate: true,
        };
    }
    if (isExit && opts?.deferHandoffBuild) {
        Object.assign(agyState, {
            pendingPlanHandoff: null,
            pendingPlanSpans: [],
            pendingPlanText: pendingPlanRefs.map((ref) => "`" + ref + "`").join(" "),
            pendingPlanRefs,
            pendingPlanHash: planHash,
            pendingPlanWorkspaceDirs: [...workspaceDirs],
            pendingPlanAwaitApproval: false,
        });
        if (planTargetFiles.length)
            agyState.planTargetFiles = [...new Set([...(agyState.planTargetFiles ?? []), ...planTargetFiles])];
        return { text: null, spans: [], targetFiles: planTargetFiles, deferred: true };
    }
    const budgetTier = resolveBudgetTier(input, {
        qualityProfile: resolveHookMiddlewareCfg(workspaceDirs[0] || null, opts).qualityProfile,
    });
    const handoff = buildPlanExecutionHandoff(workspaceDirs, planText, agyState, {
        getGraph: opts?.getGraph,
        budgetTier,
        includeExecuteDirective: isExit,
    });
    if (!handoff?.text) return null;
    Object.assign(agyState, {
        pendingPlanHandoff: handoff.text,
        pendingPlanSpans: handoff.spans ?? [],
        pendingPlanHash: planHash,
        pendingPlanText: null,
        pendingPlanRefs,
        pendingPlanWorkspaceDirs: [...workspaceDirs],
        pendingPlanAwaitApproval: !isExit,
    });
    if (handoff.targetFiles?.length)
        agyState.planTargetFiles = [...new Set([...(agyState.planTargetFiles ?? []), ...handoff.targetFiles])];
    return handoff;
}

export function recordReadPostTool({
    agyState,
    workspaceDirs,
    repoRoot,
    targetPath,
    toolArgs,
    input = null,
    hostKind = null,
    opts = {},
}) {
    if (!repoRoot || !targetPath || isIgnoredTouchedPath(targetPath, repoRoot) || !existsSync(contextDirFor(repoRoot)))
        return null;
    const loc = resolveRepoRel(repoRoot, targetPath);
    if (!loc) return null;
    const key = `${labelPrefixForRepo(workspaceDirs, repoRoot)}${loc.rel}`;
    const exitCode = checkExitCode(input, false);
    if (exitCode != null && Number.isSafeInteger(Number(exitCode)) && Number(exitCode) !== 0) {
        clearReadWarnings(agyState, key);
        // The requested span may have been widened before the tool failed.
        for (const field of ["seenSpans", "seenMtimes", "seenVersions", "fileSliceCounts", "lastFileReadEnd"]) {
            delete agyState[field]?.[key];
        }
        if (agyState.lastReadRelFile === loc.rel) agyState.lastReadRelFile = null;
        return null;
    }
    const outText = extractToolOutputText(input);
    const rm =
        outText &&
        (/\bShowing lines\s+(\d+)\s*[-–]\s*(\d+)\b/i.exec(outText) ||
            /\bPartial read\s*\(\s*lines\s+(\d+)\s*[-–]\s*(\d+)\b/i.exec(outText));
    const outputRange =
        rm && Number(rm[1]) >= 1 && Number(rm[2]) >= Number(rm[1])
            ? { start: Number(rm[1]), end: Number(rm[2]) }
            : null;
    if ((toolArgs?.ByteOffset ?? "") !== "" && !outputRange) return null;
    let parsedStart = Number(toolArgs?.StartLine ?? toolArgs?.start_line ?? 1);
    if ((toolArgs?.StartLine ?? toolArgs?.start_line ?? "") === "" && (toolArgs?.offset ?? "") !== "") {
        const off = Number(toolArgs.offset);
        parsedStart =
            (hostKind === "gemini" || off === 0) && Number.isFinite(off) && off >= 0 ? Math.floor(off) + 1 : off;
    }
    const startLine = outputRange ? outputRange.start : Math.max(1, Number(parsedStart) || 1);
    const limit = Number(toolArgs?.limit ?? 0);
    const explicitEnd = Number(toolArgs?.EndLine ?? toolArgs?.end_line ?? (limit > 0 ? startLine + limit - 1 : 0));
    let endLine = computeEffectiveReadEndLine(
        loc.absPath,
        startLine,
        Number.isFinite(explicitEnd) && explicitEnd >= startLine ? explicitEnd : Infinity,
        repoRoot,
    );
    if (outputRange) endLine = Math.min(endLine, outputRange.end);
    if (endLine < startLine) return null;

    agyState.seenSpans = agyState.seenSpans && typeof agyState.seenSpans === "object" ? agyState.seenSpans : {};
    const st = tryStatSync(loc.absPath);
    invalidateSpanIfModified(agyState, key, st);
    if (!st?.isFile()) return null;
    mergeSpan(agyState.seenSpans, key, startLine, endLine);
    stampSeenMtime(agyState, key, st);
    agyState.lastTouchedPath = loc.absPath;
    agyState.lastReadRelFile = loc.rel;
    return loc.rel;
}

function unwrapExecCommandForCheck(rawCmd) {
    const cmd = String(rawCmd || "").trim();
    const b64m = cmd && /\bplexer(?:\.js)?['"]?\s+exec\b[^]*?--b64\s+['"]?([A-Za-z0-9+/=_-]+)['"]?/.exec(cmd);
    if (b64m?.[1]) {
        try {
            const decoded = Buffer.from(b64m[1], "base64").toString("utf8").trim();
            if (decoded) return decoded;
        } catch {
            /* ignore */
        }
    }
    return (cmd && /\bplexer(?:\.js)?['"]?\s+exec\b[^\n]*?\s--\s+(.+)$/.exec(cmd)?.[1]?.trim()) || cmd;
}

export const hasToolErrorPayload = (i) =>
    Boolean(
        i?.is_error ||
            i?.isError === true ||
            (typeof i?.error === "string" && i.error.trim()) ||
            (i?.error && typeof i.error === "object") ||
            i?.tool_response?.is_error ||
            i?.tool_response?.isError === true,
    );

export function extractNormalizedShellCmd(toolArgs) {
    const raw = toolArgs?.CommandLine ?? toolArgs?.command ?? toolArgs?.cmd ?? "";
    return Array.isArray(raw)
        ? raw.length === 3 && /^-[a-z]*c$/i.test(String(raw[1] ?? ""))
            ? String(raw[2] ?? "")
            : raw.join(" ")
        : unquoteArg(raw);
}

export function inspectShellEffects(cmd, repoRoot, opts) {
    if (!cmd) return null;
    const isGitMut = GIT_MUTATION_RE.test(cmd);
    const shellEdit = !isGitMut
        ? detectShellSourceEdit(cmd, repoRoot, opts.getGraph, { includeRedirects: true, execCwd: opts.execCwd })
        : null;
    const shellRead = !isGitMut && !shellEdit ? detectShellSourceRead(cmd, repoRoot, opts.execCwd ?? repoRoot) : null;
    const inner = unwrapExecCommandForCheck(cmd);
    const extraTestRunners = resolveHookMiddlewareCfg(repoRoot, opts).extraTestRunners;
    const runnerOpts = {
        repoRoot,
        ...(Array.isArray(extraTestRunners) && extraTestRunners.length > 0 ? { extraTestRunners } : {}),
        ...(opts?.envFlags?.middlewareEnv ? { env: { ...process.env, ...opts.envFlags.middlewareEnv } } : {}),
    };
    const check = inner && (isTestRunnerCommand(inner, runnerOpts) || isLintOrBuildCommand(inner)) ? inner : null;
    return isGitMut || shellEdit || shellRead || check ? { isGitMut, shellEdit, shellRead, check } : null;
}

export function applyShellPostToolEffects({
    agyState,
    repoRoot,
    prefix = "",
    cmd,
    input,
    opts,
    effects = inspectShellEffects(cmd, repoRoot, opts),
}) {
    if (!effects) return null;
    const { isGitMut, shellEdit, shellRead, check } = effects;
    const invFiles = (rels) => {
        for (const r of rels) {
            invalidateEditedSpans(agyState.seenSpans, r, 1);
            clearTurn0SeenKey(agyState, r);
            delete agyState.seenMtimes?.[r];
            delete agyState.seenVersions?.[r];
        }
    };
    let msg = null;
    if (shellEdit) {
        invFiles([...shellEdit.files, ...shellEdit.gone].flatMap((rel) => (prefix ? [rel, `${prefix}${rel}`] : [rel])));
        recordSessionEditedFiles(agyState, shellEdit.files, prefix, repoRoot);
        for (const rel of shellEdit.files) recordWorkingSetEdit(agyState, rel, null);
        markEditMutationOnState(agyState);
        const notes = shellEdit.files.slice(0, MAX_SHELL_EDITS_CHECKED).map(
            (rel) =>
                buildPostEditGuardAdvisory(repoRoot, resolve(repoRoot, rel), rel, agyState, null, {
                    ...opts,
                    prefix,
                }).advisory,
        );
        msg =
            [...notes, adviseOnGoneFiles(repoRoot, shellEdit.gone, agyState, opts)].filter(Boolean).join("\n") || null;
        notifyFileEditedAsync(opts.onFileEdited, repoRoot);
    } else if (isGitMut) {
        let execDir = opts?.execCwd ? resolve(opts.execCwd) : resolve(repoRoot);
        const segs = splitSafeChainedCommands(cmd) ?? [];
        let gitSeg = cmd;
        if (segs.length >= 2) {
            const firstToks = tokenizeShellSegment(segs[0]);
            if (firstToks?.[0] === "cd" && firstToks.length === 2) {
                execDir = resolveSafeCdTarget(execDir, firstToks[1]) ?? execDir;
                gitSeg = segs[segs.length - 1];
            }
        }
        const toks = tokenizeShellSegment(gitSeg) ?? [],
            dd = toks.indexOf("--");
        const pathArgs = dd >= 0 ? toks.slice(dd + 1) : [];
        const rels = pathArgs.map((arg) => resolveRepoRel(repoRoot, resolve(execDir, arg))?.rel);
        if (
            rels.length &&
            /\bgit\s+(?:checkout|restore)\b/.test(gitSeg) &&
            rels.every((rel) => rel && tryStatSync(resolve(repoRoot, rel))?.isFile())
        ) {
            invFiles(rels.flatMap((rel) => (prefix ? [rel, `${prefix}${rel}`] : [rel])));
        } else {
            agyState.seenSpans = {};
            agyState.seenMtimes = {};
            agyState.seenVersions = {};
            agyState.turn0SeenKeys = [];
            agyState.emittedImpactKeys = [];
            agyState.emittedBlastFiles = [];
            agyState.seenSearchKeys = [];
            agyState.fileSliceCounts = {};
            agyState.lastFileReadEnd = {};
            agyState.editedFilesInPrompt = [];
        }
        markEditMutationOnState(agyState);
        notifyFileEditedAsync(opts.onFileEdited, repoRoot);
    }
    if (
        shellRead?.spans?.length &&
        agyState &&
        !hasToolErrorPayload(input) &&
        Number(checkExitCode(input) ?? 0) === 0
    ) {
        const readRoot = shellRead.repoRoot || repoRoot;
        for (const sp of shellRead.spans) {
            if (!sp?.rel) continue;
            const key = prefix ? `${prefix}${sp.rel}` : sp.rel;
            recordConfirmedCoverage(agyState, readRoot, key, sp.rel, sp.start, sp.end);
        }
    }
    if (check) recordWorkingSetCheck(agyState, check, checkExitCode(input));
    return msg;
}
