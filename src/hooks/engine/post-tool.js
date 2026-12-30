/** After a tool ran: what an edit broke, what was read, and what a shell command changed. */
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { whenReady } from "../../blast/breaks.js";
import { nearestPlexerRoot } from "../../graph/root.js";
import { pickRepoForTargetPath, findNearestRepoAncestor } from "../agy/workspace-paths.js";
import { contextDirFor } from "../../util/paths.js";
import { readStats } from "../../util/state.js";
import { isIgnoredTouchedPath } from "../agy-transcript.js";
import {
    HOST_KINDS,
    activeWorkspaceDirs,
    emitHookPayload,
    hooksAreOff,
    labelPrefixForRepo,
    loadAgyContext,
    pruneStaleAgySessions,
    readEngineSession,
    resolveHostProjectDir,
    resolveHostSessionId,
    resolveToolTargetPath,
    saveAgyContext,
} from "../agy-context.js";
import { unquoteArg } from "../../util/spans.js";
import { EDIT_TOOL_RE, PLAN_ENTER_TOOL_RE, PLAN_EXIT_TOOL_RE, READ_TOOL_RE, SHELL_TOOL_RE } from "../tool-names.js";
import {
    contractTask,
    hasPendingContractOrDriftChecks,
    pendingEdits,
    verifyContractChecks,
} from "./contract-checks.js";
import { drainPendingLspDiagnostics, hasWarmPendingLspForFile, waitForWarmPendingLspAdvisory } from "./lsp-delta.js";
import {
    appendPendingAdvisory,
    applyAgyEditWorkerResults,
    applyEditedFileGuard,
    clearFailedEditSpans,
    coalesceEditSnapshots,
    completeAgyEditSnapshot,
    editTargetsByPath,
    extractWorkerStateSlice,
    fitAdvisories,
    handleStop,
    prepareAgyEditSnapshot,
    recordEditBlastForAgy,
    recordSessionEditedFiles,
    resolveRepoRel,
} from "./post-tool/edit-blast.js";
import { changesOfCommand, forgetCommands } from "./post-tool/changed-files.js";
import {
    applyShellPostToolEffects,
    checkExitCode,
    extractNormalizedShellCmd,
    hasToolErrorPayload,
    inspectShellEffects,
    recordReadPostTool,
    stagePlanHandoff,
} from "./post-tool/shell-read.js";

function resolveShellExecCwd(toolArgs, fallbackRoot) {
    const rawCwd = unquoteArg(toolArgs?.workdir ?? toolArgs?.cwd ?? toolArgs?.Cwd ?? "");
    if (!rawCwd) return fallbackRoot;
    const resolved = isAbsolute(rawCwd) ? resolve(rawCwd) : resolve(fallbackRoot, rawCwd);
    return existsSync(resolved) ? resolved : fallbackRoot;
}

const shellEdits = ({ root, effects }) =>
    [...(effects?.shellEdit?.changed ?? []), ...(effects?.shellEdit?.gone ?? [])].map((file) => ({ root, file }));

/** The command and what it did. `root` is the project that it changed, or else the one that it ran in. */
function readShellCall({ toolArgs, input, sid, dir, repoRoot, opts }) {
    const changes = changesOfCommand(sid, input, repoRoot),
        root = changes?.root ?? repoRoot;
    const cmd = extractNormalizedShellCmd(toolArgs),
        shellOpts = { ...opts, execCwd: resolveShellExecCwd(toolArgs, dir) };
    return { cmd, root, shellOpts, effects: inspectShellEffects(cmd, root, shellOpts, changes) };
}

function dispatchAgyShellTool({ agyState, labelDirsFor, input, shell: { cmd, root, shellOpts, effects } }) {
    if (
        !agyState.cliUnavailableReported &&
        cmd &&
        /^(?:plexer\s|\(if \[ -x "\$\(command -v plexer\))/.test(cmd) &&
        Number(checkExitCode(input)) === 127
    ) {
        agyState.cliUnavailableReported = true;
        appendPendingAdvisory(
            agyState,
            "[plexer] Command exited 127. Use available MCP or local tools. Report unchecked work. Check sandbox paths with plexer setup --check --agents antigravity outside the sandbox.",
        );
    }
    if (cmd) {
        const effRoot = effects?.shellRead?.repoRoot || root;
        const prefix = labelPrefixForRepo(labelDirsFor(effRoot), effRoot);
        appendPendingAdvisory(
            agyState,
            applyShellPostToolEffects({ agyState, repoRoot: root, prefix, cmd, input, opts: shellOpts, effects }),
        );
    }
}

function agyTargets({ input, targetPath, repoRoot, dir }) {
    const targets = editTargetsByPath(input, repoRoot || dir || process.cwd());
    return { targets, editTargets: targets.size ? [...targets.keys()] : targetPath ? [targetPath] : [] };
}

const agyEdits = (call) =>
    agyTargets(call)
        .editTargets.map((path) => {
            const root = pickRepoForTargetPath(path, call.workspaceDirs, call.repoRoot);
            return { root, file: resolveRepoRel(root, path)?.rel };
        })
        .filter(({ file }) => file);

function dispatchAgyEditTools({
    agyState,
    input,
    toolArgs,
    targetPath,
    workspaceDirs,
    repoRoot,
    dir,
    labelDirsFor,
    callOpts,
}) {
    const { targets, editTargets } = agyTargets({ input, targetPath, repoRoot, dir });
    if (hasToolErrorPayload(input)) {
        for (const ep of editTargets) {
            const epRepo = pickRepoForTargetPath(ep, workspaceDirs, repoRoot);
            clearFailedEditSpans(agyState, epRepo, ep, labelPrefixForRepo(labelDirsFor(epRepo), epRepo), true);
        }
        return [];
    }
    agyState.editedInPrompt = true;
    const resolvedEdits = [];
    for (const ep of editTargets) {
        const epRepo = pickRepoForTargetPath(ep, workspaceDirs, repoRoot);
        const loc = resolveRepoRel(epRepo, ep);
        const prefix = labelPrefixForRepo(labelDirsFor(epRepo), epRepo);
        resolvedEdits.push({ ep, epRepo, loc, prefix });
        if (loc?.rel) {
            recordSessionEditedFiles(agyState, [loc.rel], prefix, epRepo);
        }
    }
    for (const { ep, epRepo } of resolvedEdits) {
        recordEditBlastForAgy(labelDirsFor(epRepo), epRepo, ep, agyState, callOpts, targets.get(ep) ?? toolArgs);
    }
    return [];
}

function persistAgySessionAfterEdit(sid, agyState, opts) {
    if (typeof opts.scheduleSessionFlush === "function") {
        opts.sessionCache?.set(sid, agyState);
        opts.scheduleSessionFlush(sid);
        return;
    }
    saveAgyContext(sid, agyState, opts);
}

async function runDeferredAgyEditSnapshots({ snapshots, agyState, sid, callOpts, opts }) {
    let effectiveSnaps = coalesceEditSnapshots(snapshots);
    if (!effectiveSnaps.length) return;
    if (typeof opts.runEditInWorker === "function") {
        const workerOpts = {
            sessionId: callOpts.sessionId,
            contractTask: callOpts.contractTask,
            quietPostEditImpact: callOpts.quietPostEditImpact,
            maxBytes: callOpts.maxBytes,
            envFlags: callOpts.envFlags,
            globalConfigPath: callOpts.globalConfigPath,
            warmContracts: callOpts.warmContracts,
        };
        const out = await opts.runEditInWorker({
            snapshots: effectiveSnaps,
            stateSlice: extractWorkerStateSlice(agyState),
            callOpts: workerOpts,
        });
        if (out?.coalesced) return;
        if (Array.isArray(out?.snapshots) && out.snapshots.length) effectiveSnaps = out.snapshots;
        if (out?.ok) {
            applyAgyEditWorkerResults(effectiveSnaps, out.results, out.stateDelta, agyState, callOpts);
            persistAgySessionAfterEdit(sid, agyState, opts);
            return;
        }
    }
    const readyTargets = effectiveSnaps.map(({ repoRoot: root, rel: file }) => ({ root, file }));
    await whenReady(readyTargets, () => {
        for (const snap of effectiveSnaps) completeAgyEditSnapshot(snap, agyState, callOpts);
        persistAgySessionAfterEdit(sid, agyState, opts);
    });
}

function scheduleDeferredAgyEditTools({
    agyState,
    sid,
    input,
    toolArgs,
    targetPath,
    workspaceDirs,
    repoRoot,
    dir,
    labelDirsFor,
    callOpts,
    opts,
}) {
    const { targets, editTargets } = agyTargets({ input, targetPath, repoRoot, dir });
    if (hasToolErrorPayload(input)) {
        for (const ep of editTargets) {
            const epRepo = pickRepoForTargetPath(ep, workspaceDirs, repoRoot);
            clearFailedEditSpans(agyState, epRepo, ep, labelPrefixForRepo(labelDirsFor(epRepo), epRepo), true);
        }
        return false;
    }
    agyState.editedInPrompt = true;
    const snapshots = [];
    for (const ep of editTargets) {
        const epRepo = pickRepoForTargetPath(ep, workspaceDirs, repoRoot);
        const snap = prepareAgyEditSnapshot(
            labelDirsFor(epRepo),
            epRepo,
            ep,
            agyState,
            callOpts,
            targets.get(ep) ?? toolArgs,
        );
        if (snap) snapshots.push(snap);
        else {
            const loc = resolveRepoRel(epRepo, ep);
            if (loc?.rel)
                recordSessionEditedFiles(agyState, [loc.rel], labelPrefixForRepo(labelDirsFor(epRepo), epRepo), epRepo);
        }
    }
    if (!snapshots.length) return false;
    if (typeof opts.scheduleSessionFlush === "function") persistAgySessionAfterEdit(sid, agyState, opts);
    if (typeof opts.deferEditSnapshots === "function") {
        opts.deferEditSnapshots({
            snapshots,
            run: (batchedSnapshots) =>
                runDeferredAgyEditSnapshots({ snapshots: batchedSnapshots, agyState, sid, callOpts, opts }),
        });
        return true;
    }
    opts.deferSessionTask(() => runDeferredAgyEditSnapshots({ snapshots, agyState, sid, callOpts, opts }));
    return true;
}

export function handleAgyPostTool(input, opts = {}) {
    if (hooksAreOff(opts.envFlags)) return emitHookPayload("{}\n", opts);
    const fallbackEdit = Boolean(opts._fallbackLastEditedFile);
    const directTarget = resolveToolTargetPath(input);
    const { sid, agyState, dir } = loadAgyContext(
        input,
        fallbackEdit && !directTarget ? opts : { ...opts, skipTranscriptParse: true },
    );
    const workspaceDirs = activeWorkspaceDirs(input, agyState, dir, opts);
    const isIndexedDir = (d) => Boolean(d && !hooksAreOff(opts.envFlags) && existsSync(contextDirFor(d)));
    const indexedDirs = workspaceDirs.filter(isIndexedDir);
    const storedIndexed = Array.isArray(agyState?.workspaceIndexedDirs)
        ? agyState.workspaceIndexedDirs.filter(isIndexedDir)
        : [];
    const labelDirsFor = (repo) => {
        const absRepo = resolve(repo);
        if (indexedDirs.some((d) => resolve(d) === absRepo)) return indexedDirs;
        if (storedIndexed.some((d) => resolve(d) === absRepo)) return storedIndexed;
        return [repo];
    };
    const toolName = String(input?.toolCall?.name ?? input?.tool_name ?? (fallbackEdit ? "edit_file" : ""));
    const toolArgs = input?.toolCall?.args ?? input?.tool_input ?? input?.args ?? {};
    const targetPath = resolveToolTargetPath(input) || (fallbackEdit ? agyState.lastEditedFile : "");
    if (fallbackEdit) agyState.lastEditedFile = null;
    const repoRoot = pickRepoForTargetPath(
        targetPath,
        workspaceDirs,
        (fallbackEdit && targetPath ? findNearestRepoAncestor(targetPath) : null) ?? dir,
    );
    const callOpts = {
        ...opts,
        sessionId: opts.sessionId || sid,
        contractTask: contractTask(agyState, input, "agy"),
        quietPostEditImpact: opts.quietPostEditImpact ?? (!fallbackEdit && !agyState.isOrchestratorModel),
    };

    const finish = (lines = []) => {
        for (const line of lines) if (line) appendPendingAdvisory(agyState, line);
        saveAgyContext(sid, agyState, opts);
        return emitHookPayload("{}\n", opts);
    };
    if (PLAN_ENTER_TOOL_RE.test(toolName)) {
        const m = String(input?.modelName ?? input?.model ?? "").trim();
        Object.assign(agyState, {
            isOrchestratorModel: true,
            orchestratorPhase: "plan",
            pendingPlanHandoff: null,
            pendingPlanText: null,
            pendingPlanWorkspaceDirs: [],
            pendingPlanSpans: [],
            pendingPlanAwaitApproval: false,
            ...(m ? { executorModel: m } : {}),
        });
        return finish();
    }
    if (
        stagePlanHandoff({
            workspaceDirs,
            toolName,
            toolInput: toolArgs,
            input,
            targetPath,
            agyState,
            opts: { ...callOpts, deferHandoffBuild: true },
        }) ||
        hooksAreOff(opts.envFlags)
    )
        return finish();
    if (READ_TOOL_RE.test(toolName)) {
        recordReadPostTool({
            agyState,
            workspaceDirs: labelDirsFor(repoRoot),
            repoRoot,
            targetPath,
            toolArgs,
            input,
            opts: callOpts,
        });
    } else if (SHELL_TOOL_RE.test(toolName)) {
        const shell = readShellCall({ toolArgs, input, sid, dir: repoRoot, repoRoot, opts: callOpts });
        return whenReady(shellEdits(shell), () => {
            dispatchAgyShellTool({ agyState, labelDirsFor, input, shell });
            return finish();
        });
    } else if (EDIT_TOOL_RE.test(toolName)) {
        if (!fallbackEdit && typeof opts.deferSessionTask === "function") {
            const deferred = scheduleDeferredAgyEditTools({
                agyState,
                sid,
                input,
                toolArgs,
                targetPath,
                workspaceDirs,
                repoRoot,
                dir,
                labelDirsFor,
                callOpts,
                opts,
            });
            return deferred ? emitHookPayload("{}\n", opts) : finish();
        }
        return whenReady(agyEdits({ input, targetPath, workspaceDirs, repoRoot, dir }), () => {
            dispatchAgyEditTools({
                agyState,
                input,
                toolArgs,
                targetPath,
                workspaceDirs,
                repoRoot,
                dir,
                labelDirsFor,
                callOpts,
            });
            return finish();
        });
    }
    return finish();
}

export const handleAgyPostEdit = (input, opts = {}) =>
    handleAgyPostTool(input, { ...opts, _fallbackLastEditedFile: true });

function isStopTaskClosed(state, task) {
    return Boolean(task && (state?.closedContractTask === task || state?.closedContractTasks?.includes(task)));
}

function closeStopTask(state, task) {
    if (!state || !task) return;
    const closed = new Set(state.closedContractTasks ?? []);
    if (state.closedContractTask) closed.add(state.closedContractTask);
    closed.add(task);
    const pinned = [
        ...(state.pendingContractChecks ?? []).map((c) => c.task),
        ...(state.pendingDriftChecks ?? []).map((c) => c.task),
    ].filter((id) => closed.has(id));
    state.closedContractTasks = [...new Set([...closed].slice(-8).concat(pinned))];
    delete state.closedContractTask;
}

function evaluateStopLspErrors(state, roots, input, host, opts, { wasClosed, contractReason }) {
    if (!opts?.lspPool || !Array.isArray(state?.pendingLspFiles) || !state.pendingLspFiles.length) {
        return contractReason;
    }
    const task = contractTask(state, input, host);
    if (!task) return contractReason;
    if (host === "agy" && input.fullyIdle !== true) return contractReason;
    const agyAbort = host === "agy" && (input.error || input.terminationReason !== "NO_TOOL_CALL");
    const continued =
        host === "agy"
            ? input.continuationActive === true || (typeof input.executionNum === "number" && input.executionNum > 0)
            : input.stop_hook_active === true;
    const activeRoots = roots?.length ? new Set(roots.map((r) => resolve(r))) : null;
    const lspErrors = drainPendingLspDiagnostics(state, {
        lspPool: opts.lspPool,
        errorsOnly: true,
        requireDeltaBasis: true,
        activeRoots,
    });
    if (agyAbort || continued || wasClosed) {
        if (agyAbort || continued) closeStopTask(state, task);
        return contractReason;
    }
    if (!lspErrors.length) return contractReason;
    if (contractReason) return `${contractReason}\n${lspErrors.join("\n")}`;
    closeStopTask(state, task);
    return (
        "[plexer] Verify these newly introduced type-checker errors before reporting success. Fix them or report anything unresolved.\n" +
        lspErrors.join("\n")
    );
}

export function handleAgyStop(input, opts = {}) {
    const allow = '{"decision":"allow"}\n';
    if (hooksAreOff(opts.envFlags)) return emitHookPayload(allow, opts);
    if (!opts.sessionStore && Math.random() < 0.05) {
        try {
            pruneStaleAgySessions();
        } catch {
            /* ignore */
        }
    }
    const { sid, agyState, dir } = loadAgyContext(input, opts);
    forgetCommands();
    const roots = activeWorkspaceDirs(input, agyState, dir, opts);
    const hasChecks = hasPendingContractOrDriftChecks(agyState);
    const hasLsp = Boolean(opts.lspPool && agyState?.pendingLspFiles?.length);
    const task = contractTask(agyState, input, "agy");
    const wasClosed = isStopTaskClosed(agyState, task);
    return whenReady(pendingEdits(agyState), () => {
        const contractReason = hasChecks ? verifyContractChecks(agyState, roots, input, "agy") : null;
        const reason = evaluateStopLspErrors(agyState, roots, input, "agy", opts, { wasClosed, contractReason });
        if (agyState._dirtyTranscriptOffset || hasChecks || hasLsp) saveAgyContext(sid, agyState, opts);
        for (const wsDir of roots) {
            if (hooksAreOff(opts.envFlags)) continue;
            if (typeof opts.scheduleRefresh === "function") {
                if (existsSync(contextDirFor(wsDir)) && readStats(wsDir)?.dirty) opts.scheduleRefresh(wsDir);
            } else handleStop(input, wsDir);
        }
        return emitHookPayload(reason ? JSON.stringify({ decision: "continue", reason }) + "\n" : allow, opts);
    });
}

const emitContextIfAny = (hostKind, ctx, opts, event) => {
    const spec = HOST_KINDS[hostKind] ?? HOST_KINDS.claude;
    return emitHookPayload(
        ctx
            ? `${JSON.stringify({ hookSpecificOutput: { hookEventName: event ?? spec.postToolEvent, additionalContext: ctx } })}\n`
            : spec.emptyPostTool,
        opts,
    );
};

function mergeHostPostContext(primary, drainedLsp) {
    const parts = [...(Array.isArray(drainedLsp) ? drainedLsp : []), ...(primary ? [primary] : [])].filter(Boolean);
    return parts.length ? parts.join("\n") : "";
}

function resolveHostLabelDirs(input, agyState, repo, opts) {
    const isIndexed = (d) => Boolean(d && !hooksAreOff(opts.envFlags) && existsSync(contextDirFor(d)));
    const absRepo = resolve(repo);
    const stored = Array.isArray(agyState?.workspaceIndexedDirs) ? agyState.workspaceIndexedDirs.filter(isIndexed) : [];
    if (stored.some((d) => resolve(d) === absRepo)) return stored;
    const discovered = activeWorkspaceDirs(input, agyState, repo, opts).filter(isIndexed);
    return discovered.some((d) => resolve(d) === absRepo) ? discovered : [repo];
}

function handleHostReadTool({ hostKind, root, targetPath, sid, toolInput, input, opts }) {
    const readPath = targetPath && resolve(root, targetPath);
    const targetRepo = nearestPlexerRoot(readPath || root)?.root ?? root;
    if (hooksAreOff(opts.envFlags) || !existsSync(contextDirFor(targetRepo)))
        return emitContextIfAny(hostKind, "", opts);
    const agyState = readEngineSession(sid, opts);
    const labelDirs = resolveHostLabelDirs(input, agyState, targetRepo, opts);
    recordReadPostTool({
        agyState,
        workspaceDirs: labelDirs,
        repoRoot: targetRepo,
        targetPath: readPath,
        toolArgs: toolInput,
        input,
        hostKind,
        opts,
    });
    const drainedLsp = drainPendingLspDiagnostics(agyState, opts);
    saveAgyContext(sid, agyState, opts);
    return emitContextIfAny(hostKind, mergeHostPostContext(null, drainedLsp), opts);
}

function handleHostShellTool({ hostKind, rawDir, root, sid, toolInput, input, opts }) {
    const shell = readShellCall({ toolArgs: toolInput, input, sid, dir: rawDir, repoRoot: root, opts });
    if (!shell.effects && !opts.lspPool) return emitContextIfAny(hostKind, "", opts);
    return whenReady(shellEdits(shell), () => finishHostShellTool({ hostKind, sid, shell, input, opts }));
}

function finishHostShellTool({ hostKind, sid, shell: { cmd, root, effects, shellOpts }, input, opts }) {
    const agyState = readEngineSession(sid, opts);
    agyState.seenSpans = agyState.seenSpans && typeof agyState.seenSpans === "object" ? agyState.seenSpans : {};
    const effRoot = effects?.shellRead?.repoRoot || root;
    const prefix =
        effects?.shellEdit || effects?.isGitMut || effects?.shellRead
            ? labelPrefixForRepo(resolveHostLabelDirs(input, agyState, effRoot, opts), effRoot)
            : "";
    const editOpts = {
        ...shellOpts,
        maxBytes: hostKind === "claude" ? 620 : 780,
        contractTask: contractTask(agyState, input, hostKind),
    };
    const msg = applyShellPostToolEffects({ agyState, repoRoot: root, prefix, cmd, input, opts: editOpts, effects });
    const drainedLsp = drainPendingLspDiagnostics(agyState, opts);
    if (effects || drainedLsp.length) saveAgyContext(sid, agyState, opts);
    // Claude Code has an event of its own for a command that failed, and wants its name back.
    const event = input.hook_event_name === "PostToolUseFailure" ? input.hook_event_name : undefined;
    return emitContextIfAny(hostKind, mergeHostPostContext(msg, drainedLsp), opts, event);
}

function handleHostEditTools({ hostKind, rawDir, root, toolName, toolInput, targetPath, sid, input, opts }) {
    const targets = editTargetsByPath(input, toolName === "apply_patch" ? rawDir : root);
    const editedList = targets.size ? [...targets.keys()] : targetPath ? [targetPath] : [];
    const emptyRes = () =>
        hostKind === "cursor" ? emitHookPayload("{}\n", opts) : emitContextIfAny(hostKind, "", opts);
    if (hasToolErrorPayload(input)) {
        if (editedList.length > 0) {
            const agyState = readEngineSession(sid, opts);
            for (const edited of editedList) {
                const absEdited = isAbsolute(edited) ? edited : join(root, edited);
                const epRepo = hostKind === "cursor" ? root : (nearestPlexerRoot(absEdited)?.root ?? root);
                clearFailedEditSpans(
                    agyState,
                    epRepo,
                    edited,
                    labelPrefixForRepo(resolveHostLabelDirs(input, agyState, epRepo, opts), epRepo),
                );
            }
            saveAgyContext(sid, agyState, opts);
        }
        return emptyRes();
    }
    if (editedList.length === 0) return emptyRes();
    const edits = editedList
        .map((edited) => {
            const absEdited = isAbsolute(edited) ? edited : join(root, edited);
            const targetRepo = hostKind === "cursor" ? root : (nearestPlexerRoot(absEdited)?.root ?? root);
            return { edited, absEdited, targetRepo, rel: resolveRepoRel(targetRepo, absEdited)?.rel ?? "" };
        })
        .filter(
            ({ absEdited, targetRepo }) =>
                (hostKind === "cursor" || !hooksAreOff(opts.envFlags)) && !isIgnoredTouchedPath(absEdited, targetRepo),
        );
    return whenReady(
        edits.filter(({ rel }) => rel).map(({ targetRepo, rel }) => ({ root: targetRepo, file: rel })),
        () =>
            finishHostEditTools({
                hostKind,
                sid,
                edits,
                targets,
                toolInput,
                input,
                opts,
                isOnlyEdit: editedList.length === 1,
            }),
    );
}

function finishHostEditTools({ hostKind, sid, edits, targets, toolInput, input, opts, isOnlyEdit }) {
    const agyState = readEngineSession(sid, opts);
    const advisories = [];
    const warmTargets = [];
    const guardOpts = {
        ...opts,
        sessionId: opts.sessionId || sid,
        maxBytes: hostKind === "claude" ? 620 : 780,
        contractTask: contractTask(agyState, input, hostKind),
        ...(isOnlyEdit
            ? { originalText: input.tool_response?.originalFile, isNewFile: input.tool_response?.type === "create" }
            : {}),
    };
    const resolvedEdits = edits.map((edit) => ({
        ...edit,
        prefix: labelPrefixForRepo(resolveHostLabelDirs(input, agyState, edit.targetRepo, opts), edit.targetRepo),
    }));
    for (const { targetRepo, rel, prefix } of resolvedEdits) {
        if (rel) recordSessionEditedFiles(agyState, [rel], prefix, targetRepo);
    }
    for (const { edited, absEdited, targetRepo, rel, prefix } of resolvedEdits) {
        const advisory = applyEditedFileGuard({
            agyState,
            repoRoot: targetRepo,
            absEdited,
            rel,
            prefix,
            toolArgs: targets.get(edited) ?? toolInput,
            opts: guardOpts,
            clearTrackers: true,
        });
        if (advisory) advisories.push(advisory);
        if (rel && opts.lspPool && hasWarmPendingLspForFile(agyState, targetRepo, rel)) {
            warmTargets.push({ repoRoot: targetRepo, rel });
        }
    }
    const finalize = (warmLines = []) => {
        const drainedLsp = drainPendingLspDiagnostics(agyState, opts);
        const combined = fitAdvisories(
            mergeHostPostContext(advisories.join("\n"), [...warmLines.filter(Boolean), ...drainedLsp]),
        );
        if (hostKind === "cursor") {
            appendPendingAdvisory(agyState, combined || null);
            saveAgyContext(sid, agyState, opts);
            return emitHookPayload("{}\n", opts);
        }
        saveAgyContext(sid, agyState, opts);
        return emitContextIfAny(hostKind, combined, opts);
    };
    if (warmTargets.length > 0) {
        return Promise.all(
            warmTargets.map((wt) => waitForWarmPendingLspAdvisory(agyState, wt.repoRoot, wt.rel, opts)),
        ).then((lines) => finalize(lines));
    }
    return finalize();
}

export function handleHostPostTool(hostKind, input, opts = {}) {
    const spec = HOST_KINDS[hostKind] ?? HOST_KINDS.claude;
    const rawDir = resolveHostProjectDir(input, opts.envFlags),
        root = nearestPlexerRoot(rawDir)?.root ?? rawDir;
    if (hooksAreOff(opts.envFlags)) return emitHookPayload(spec.emptyPostTool, opts);
    const toolName = String(input?.tool_name ?? input?.toolName ?? input?.toolCall?.name ?? spec.defaultPostToolName);
    const toolInput = input?.tool_input ?? input?.toolCall?.args ?? input?.args ?? {};
    const targetPath = unquoteArg(toolInput?.file_path ?? toolInput?.path ?? toolInput?.Path ?? input?.file_path ?? "");
    const sid = resolveHostSessionId(input, opts.envFlags);

    if (READ_TOOL_RE.test(toolName))
        return handleHostReadTool({ hostKind, root, targetPath, sid, toolInput, input, opts });
    if (SHELL_TOOL_RE.test(toolName))
        return handleHostShellTool({ hostKind, rawDir, root, sid, toolInput, input, opts });
    if (PLAN_EXIT_TOOL_RE.test(toolName)) {
        const agyState = readEngineSession(sid, opts);
        const labelDirs = resolveHostLabelDirs(input, agyState, root, opts);
        const handoff = stagePlanHandoff({
            workspaceDirs: labelDirs,
            toolName,
            toolInput,
            input,
            targetPath,
            agyState,
            opts,
        });
        if (handoff?.text) {
            agyState.pendingPlanHandoff = null;
            agyState.pendingPlanSpans = [];
        }
        const drainedLsp = drainPendingLspDiagnostics(agyState, opts);
        saveAgyContext(sid, agyState, opts);
        return emitContextIfAny(hostKind, mergeHostPostContext(handoff?.text ?? "", drainedLsp), opts);
    }
    if (EDIT_TOOL_RE.test(toolName) || (hostKind === "cursor" && toolName === "afterFileEdit")) {
        return handleHostEditTools({ hostKind, rawDir, root, toolName, toolInput, targetPath, sid, input, opts });
    }
    return hostKind === "cursor" ? emitHookPayload("{}\n", opts) : emitContextIfAny(hostKind, "", opts);
}

export function handleHostStopHook(input, opts = {}) {
    const rawDir = resolveHostProjectDir(input, opts.envFlags),
        root = nearestPlexerRoot(rawDir)?.root ?? rawDir;
    if (hooksAreOff(opts.envFlags)) return emitHookPayload("", opts);
    handleStop(input, root);
    const sid = resolveHostSessionId(input, opts.envFlags);
    forgetCommands();
    const task = contractTask(null, input, "claude");
    if (task) {
        const state = readEngineSession(sid, opts);
        const hasChecks = hasPendingContractOrDriftChecks(state);
        const hasLsp = Boolean(opts.lspPool && state?.pendingLspFiles?.length);
        if (hasChecks || hasLsp) {
            const activeRoots = [
                ...new Set(
                    [
                        root,
                        ...(state?.pendingContractChecks ?? []).map((c) => c?.root),
                        ...(state?.pendingDriftChecks ?? []).map((c) => c?.root),
                        ...(state?.pendingLspFiles ?? []).map((c) => c?.absRoot),
                    ].filter(Boolean),
                ),
            ];
            const wasClosed = isStopTaskClosed(state, task);
            return whenReady(pendingEdits(state), () => {
                const contractReason = hasChecks ? verifyContractChecks(state, activeRoots, input, "codex") : null;
                const reason = evaluateStopLspErrors(state, activeRoots, input, "codex", opts, {
                    wasClosed,
                    contractReason,
                });
                saveAgyContext(sid, state, opts);
                return emitHookPayload(reason ? JSON.stringify({ decision: "block", reason }) + "\n" : "", opts);
            });
        }
    }
    return emitHookPayload("", opts);
}
