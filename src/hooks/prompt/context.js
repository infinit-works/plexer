/**
 * What the agent gets with a prompt: notices that wait, an approved plan, a hint where to look, and work in progress.
 */
import { resolve } from "node:path";
import { filterDirsForExternalSubagentPrompt } from "../agy/subagent.js";
import { drainPendingLspDiagnostics } from "../engine/lsp-delta.js";
import { resetSessionForCompaction } from "../../util/session.js";
import { takeCompactionAnchor } from "./anchor.js";
import { promptHint } from "./hint.js";
import { isAppMessage } from "./limits.js";
import { takePlan } from "./plan.js";

export const MAX_CONTEXT = 12_000;
const TERSE =
    "[plexer terse] Skip narration between tool calls. Batch reads and edits. Do not reread or reprint unchanged code. Keep final answers clear, exact and short.";
const MAX_CAPSULE_BYTES = 1200;

export function startPrompt(agyState) {
    Object.assign(agyState, {
        turn0Matched: false,
        turn0Delivered: null,
        turn0EmitStep: -1,
        turn0SeenKeys: [],
        editedInPrompt: false,
        editedFilesInPrompt: [],
        promptTurnCount: (agyState.promptTurnCount ?? 0) + 1,
    });
}

/** What was seen or edited in one repository says nothing about another. */
export function setIndexedWorkspaces(agyState, indexedDirs) {
    const roots = indexedDirs.map((dir) => resolve(dir)),
        previous = agyState.workspaceIndexedDirs ?? [];
    if (previous.length && previous.every((dir) => !roots.includes(dir))) {
        resetSessionForCompaction(agyState);
        Object.assign(agyState, {
            lastTouchedPath: null,
            lastEditedFile: null,
            pendingBlastRadius: null,
            pendingLspFiles: [],
            editedFilesInSession: [],
            editedFilesInPrompt: [],
            promptTurnCount: 0,
        });
    }
    if (previous.some((dir) => !roots.includes(dir)))
        Object.assign(agyState, { workingSet: null, postCompactAnchorFiles: [], postCompactWorkingSetReady: false });
    agyState.workspaceIndexedDirs = roots;
}

export function takeNotices(agyState, opts) {
    const notices = [
        agyState.pendingAdvisory,
        ...drainPendingLspDiagnostics(agyState, opts),
        agyState.pendingBlastRadius,
    ].filter(Boolean);
    agyState.pendingAdvisory = null;
    agyState.pendingBlastRadius = null;
    return notices;
}

/** Recent failures, alerts and edits: after a compaction those of this session, otherwise only those of another one. */
function workingCapsule(dir, opts, postCompact) {
    try {
        return opts.workingCapsule?.formatCapsule(dir, {
            forSessionId: opts.sessionId || null,
            postCompact,
            maxBytes: MAX_CAPSULE_BYTES,
        });
    } catch {
        return null;
    }
}

/** @returns {string[]} The parts of the context for a new prompt, the most urgent first. */
export function contextForPrompt(agyState, dirs, { rawPrompt, input, cfg, verified, wasCompacted = false, opts }) {
    startPrompt(agyState);
    const parts = [...takeNotices(agyState, opts), takePlan(agyState, { rawPrompt, input, workspaceDirs: dirs, opts })];
    if (isAppMessage(rawPrompt)) return parts.filter(Boolean);
    let searched = dirs.filter((dir) => verified.has(dir));
    if (agyState.isReadOnlySubagent) {
        const { hasExternalPaths, matchingDirs } = filterDirsForExternalSubagentPrompt(rawPrompt, searched);
        if (hasExternalPaths) searched = matchingDirs;
    }
    const hint = promptHint(agyState, searched, rawPrompt),
        anchor = takeCompactionAnchor(agyState, dirs, { verified, getGraph: opts.getGraph });
    parts.push(hint);
    if (cfg.terse && !agyState.terseEmitted) {
        parts.push(TERSE);
        agyState.terseEmitted = true;
    }
    parts.push(anchor);
    if (dirs.length && (hint || anchor || wasCompacted))
        parts.push(workingCapsule(dirs[0], opts, Boolean(anchor || wasCompacted)));
    return parts.filter(Boolean);
}
