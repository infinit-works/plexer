/** Prompt, session start and compaction for Claude Code, Codex and Cursor. */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { readWorkspaceMeta } from "../../context/workspace-path.js";
import { nearestPlexerRoot } from "../../graph/root.js";
import { contextDirFor } from "../../util/paths.js";
import {
    HOST_KINDS,
    emitHookPayload,
    fitAgyEphemeral,
    hooksAreOff,
    readEngineSession,
    resolveHookMiddlewareCfg,
    resolveHostProjectDir,
    resolveHostSessionId,
    saveAgyContext,
} from "../agy-context.js";
import { capturePreCompactionTargets } from "../agy-transcript.js";
import { isReadOnlySubagentInput } from "../agy/subagent.js";
import { MAX_CONTEXT, contextForPrompt, setIndexedWorkspaces, startPrompt } from "../prompt/context.js";
import { forbidsRepoReads } from "../prompt/limits.js";
import { hasIndex, refreshWorkspaceDirs } from "../prompt/refresh.js";
import { workspaceDirsOf } from "../prompt/workspaces.js";
import { resetSessionForCompaction } from "../../util/session.js";

export function orderIndexedDirsDeterministic(dirs) {
    if (!Array.isArray(dirs) || dirs.length <= 1) return Array.isArray(dirs) ? [...dirs] : [];
    const seen = new Set();
    seen.add(resolve(dirs[0]));
    const rest = [];
    for (let i = 1; i < dirs.length; i++) {
        const canon = resolve(dirs[i]);
        if (seen.has(canon)) continue;
        seen.add(canon);
        rest.push(dirs[i]);
    }
    rest.sort((a, b) => {
        const ra = resolve(a);
        const rb = resolve(b);
        return ra < rb ? -1 : ra > rb ? 1 : 0;
    });
    return [dirs[0], ...rest];
}

function formatHostTurn0Output(hostKind, additionalContext) {
    if (hostKind === "cursor")
        return `${JSON.stringify(additionalContext ? { continue: true, additional_context: additionalContext } : { continue: true })}\n`;
    const spec = HOST_KINDS[hostKind] ?? HOST_KINDS.claude;
    return additionalContext
        ? `${JSON.stringify({ hookSpecificOutput: { hookEventName: spec.turn0Event, additionalContext } })}\n`
        : spec.emptyTurn0;
}

export function resetCompactSessionState(_dir, _sid, agyState) {
    resetSessionForCompaction(agyState, { captureAnchors: capturePreCompactionTargets });
    if (agyState && typeof agyState === "object") {
        agyState.readSnapshots = {};
        agyState.readTurn = 0;
    }
}

export async function handleSessionStartHook(input, opts = {}) {
    const rawDir = resolveHostProjectDir(input, opts.envFlags);
    const root = nearestPlexerRoot(rawDir)?.root ?? rawDir;
    if (hooksAreOff(opts.envFlags)) return emitHookPayload("", opts);
    const sid = resolveHostSessionId(input, opts.envFlags);
    if (input?.source === "compact" || input?.reason === "compact" || input?.trigger === "compact") {
        const agyState = readEngineSession(sid, opts);
        resetCompactSessionState(root, sid, agyState);
        saveAgyContext(sid, agyState, opts);
    }
    await refreshWorkspaceDirs([root], { ...opts, detachColdBuild: typeof opts.coldBuild === "function" });
    return emitHookPayload("", opts);
}

export async function handlePreCompactHook(input, opts = {}) {
    if (hooksAreOff(opts.envFlags)) return emitHookPayload("{}\n", opts);
    const sid = resolveHostSessionId(input, opts.envFlags);
    const agyState = readEngineSession(sid, opts);
    capturePreCompactionTargets(agyState);
    if (
        agyState.workingSet ||
        agyState.pendingContractChecks?.length ||
        agyState.pendingDriftChecks?.length ||
        agyState.postCompactAnchorFiles?.length > 0
    )
        agyState.postCompactWorkingSetReady = true;
    agyState.preCompactSnapshotAt = Date.now();
    saveAgyContext(sid, agyState, opts);
    return emitHookPayload("{}\n", opts);
}

export async function handleTurn0Hook(hostKind, input, opts = {}) {
    const answer = (context) => emitHookPayload(formatHostTurn0Output(hostKind, context), opts);
    if (hooksAreOff(opts.envFlags)) return answer("");
    const rawDir = resolveHostProjectDir(input, opts.envFlags),
        root = nearestPlexerRoot(rawDir)?.root ?? rawDir;
    const rawPrompt = String(
        input?.prompt ?? input?.userPrompt ?? input?.lastUserInput ?? input?.agentMessage ?? "",
    ).trim();
    const sid = resolveHostSessionId(input, opts.envFlags),
        agyState = readEngineSession(sid, opts);
    Object.assign(agyState, {
        hasActivePrompt: true,
        testedInPrompt: [],
        editedFileSeqInPrompt: {},
        coupledTestStopContinued: false,
        rawTruncNudgeSent: false,
    });
    const workspaceDirs = forbidsRepoReads(rawPrompt) ? [] : workspaceDirsOf(rawDir, root, input, agyState, opts);
    const verified = await refreshWorkspaceDirs(workspaceDirs, { ...opts, prompt: rawPrompt });
    const indexedDirs = orderIndexedDirsDeterministic(
        workspaceDirs.filter(
            (dir) =>
                existsSync(contextDirFor(dir)) &&
                (hasIndex(contextDirFor(dir)) || !readWorkspaceMeta(dir, contextDirFor(dir))),
        ),
    );
    let context = "";
    if (indexedDirs.length) {
        setIndexedWorkspaces(agyState, indexedDirs);
        agyState.isReadOnlySubagent = isReadOnlySubagentInput(input, rawPrompt);
        const cfg = resolveHookMiddlewareCfg(indexedDirs[0], opts);
        context = fitAgyEphemeral(
            contextForPrompt(agyState, indexedDirs, { rawPrompt, input, cfg, verified, opts }).join("\n\n"),
            MAX_CONTEXT,
        );
    } else startPrompt(agyState);
    saveAgyContext(sid, agyState, opts);
    return answer(context);
}
