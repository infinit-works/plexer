/** Hooks of Google Antigravity. */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { contextDirFor } from "../../util/paths.js";
import { pickRepoForTargetPath } from "../agy/workspace-paths.js";
import {
    activeWorkspaceDirs,
    emitHookPayload,
    hooksAreOff,
    labelPrefixForRepo,
    loadAgyContext,
    resolveToolTargetPath,
    saveAgyContext,
} from "../agy-context.js";
import { parseAgyTranscript } from "../agy-transcript.js";
import { evaluateAgyPreTool } from "../engine/pre-tool.js";
import { SHELL_TOOL_RE } from "../tool-names.js";
import { noteCommand } from "../engine/post-tool/changed-files.js";
import { appendPendingAdvisory } from "../engine/post-tool/edit-blast.js";

export const handleAgyPreInvocation = async (...args) =>
    (await import("../engine/agy-prompt.js")).handleAgyPreInvocation(...args);
export const handleAgySessionStart = async (...args) =>
    (await import("../engine/agy-prompt.js")).handleAgySessionStart(...args);

export function handleAgyPreTool(input, opts = {}) {
    if (hooksAreOff(opts.envFlags)) return emitHookPayload('{"decision":"allow"}\n', opts);
    const { sid, agyState, dir } = loadAgyContext(input, { ...opts, skipTranscriptParse: true });
    if (agyState?.turn0Delivered === "pending" && input?.transcriptPath)
        parseAgyTranscript(input.transcriptPath, agyState);
    const workspaceDirs = activeWorkspaceDirs(input, agyState, dir, opts);
    const targetRepo = pickRepoForTargetPath(resolveToolTargetPath(input), workspaceDirs, dir);
    if (hooksAreOff(opts.envFlags)) return emitHookPayload('{"decision":"allow"}\n', opts);

    const indexedDirs = workspaceDirs.filter((d) => !hooksAreOff(opts.envFlags) && existsSync(contextDirFor(d)));
    const storedIndexed = Array.isArray(agyState?.workspaceIndexedDirs)
        ? agyState.workspaceIndexedDirs.filter((d) => d && !hooksAreOff(opts.envFlags) && existsSync(contextDirFor(d)))
        : [];
    const labelDirs = indexedDirs.some((d) => resolve(d) === resolve(targetRepo))
        ? indexedDirs
        : storedIndexed.some((d) => resolve(d) === resolve(targetRepo))
          ? storedIndexed
          : [targetRepo];

    const raw = evaluateAgyPreTool(input, {
        repoRoot: targetRepo,
        agyState,
        getGraph: opts.getGraph,
        lspPool: opts.lspPool,
        relPrefix: labelPrefixForRepo(labelDirs, targetRepo),
        sessionId: sid,
        hostKind: "agy",
        envFlags: opts.envFlags,
    });
    if (typeof raw?.additionalContext === "string" && (agyState.pendingAdvisory?.length ?? 0) < 1000) {
        appendPendingAdvisory(agyState, raw.additionalContext.trim());
    }
    const clean = {
        decision: raw?.decision || "allow",
        ...(typeof raw?.reason === "string" && raw.reason ? { reason: raw.reason } : {}),
        ...(Array.isArray(raw?.permissionOverrides) && raw.permissionOverrides.length
            ? { permissionOverrides: raw.permissionOverrides }
            : {}),
        ...(raw?.overwrite && typeof raw.overwrite === "object" && Object.keys(raw.overwrite).length
            ? { overwrite: raw.overwrite }
            : {}),
    };
    if (SHELL_TOOL_RE.test(String(input?.toolCall?.name ?? input?.tool_name ?? "")))
        noteCommand(targetRepo, sid, input);
    saveAgyContext(sid, agyState, opts);
    return emitHookPayload(`${JSON.stringify(clean)}\n`, opts);
}
