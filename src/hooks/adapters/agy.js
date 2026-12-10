/**
 * Antigravity host hook adapter (`src/hooks/adapters/agy.js`).
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { contextDirFor } from '../../util/paths.js';
import { pickRepoForTargetPath } from '../agy/multi-workspace.js';
import {
    activeWorkspaceDirs, emitHookPayload, isEarlyIsolatedBenchCall, isIsolatedBenchDir,
    labelPrefixForRepo, loadAgyContext, resolveToolTargetPath, saveAgyContext,
} from '../agy-context.js';
import { parseAgyTranscript } from '../agy-transcript.js';
import { evaluateAgyPreTool } from '../engine/pre-tool.js';
import { handleAgyPostEdit, handleAgyPostTool, handleAgyStop } from '../engine/post-tool.js';
import { lazyTurn0 } from './claude.js';

export { handleAgyPostEdit, handleAgyPostTool, handleAgyStop };
export const handleAgyPreInvocation = lazyTurn0('handleAgyPreInvocation');
export const handleAgySessionStart = lazyTurn0('handleAgySessionStart');
export const handlePreCompactHook = lazyTurn0('handlePreCompactHook');

export function handleAgyPreTool(input, opts = {}) {
    if (isEarlyIsolatedBenchCall(input, opts)) return emitHookPayload('{"decision":"allow"}\n', opts);
    const { sid, agyState, dir } = loadAgyContext(input, { ...opts, skipTranscriptParse: true });
    if (agyState?.turn0Delivered === 'pending' && input?.transcriptPath) parseAgyTranscript(input.transcriptPath, agyState);
    const workspaceDirs = activeWorkspaceDirs(input, agyState, dir, opts);
    const targetRepo = pickRepoForTargetPath(resolveToolTargetPath(input), workspaceDirs, dir);
    if (isIsolatedBenchDir(dir, opts.envFlags) || isIsolatedBenchDir(targetRepo, opts.envFlags)) return emitHookPayload('{"decision":"allow"}\n', opts);

    const indexedDirs = workspaceDirs.filter((d) => !isIsolatedBenchDir(d, opts.envFlags) && existsSync(contextDirFor(d)));
    const storedIndexed = Array.isArray(agyState?.workspaceIndexedDirs) ? agyState.workspaceIndexedDirs.filter((d) => d && !isIsolatedBenchDir(d, opts.envFlags) && existsSync(contextDirFor(d))) : [];
    const labelDirs = indexedDirs.some((d) => resolve(d) === resolve(targetRepo))
        ? indexedDirs
        : (storedIndexed.some((d) => resolve(d) === resolve(targetRepo)) ? storedIndexed : [targetRepo]);

    const raw = evaluateAgyPreTool(input, {
        repoRoot: targetRepo, agyState, getGraph: opts.getGraph, lspPool: opts.lspPool,
        relPrefix: labelPrefixForRepo(labelDirs, targetRepo), sessionId: sid, hostKind: 'agy', envFlags: opts.envFlags,
    });
    if (typeof raw?.additionalContext === 'string' && raw.additionalContext.trim() && agyState && typeof agyState === 'object') {
        const adv = raw.additionalContext.trim();
        if (!agyState.pendingAdvisory) agyState.pendingAdvisory = adv;
        else if (!agyState.pendingAdvisory.includes(adv) && agyState.pendingAdvisory.length < 1000) agyState.pendingAdvisory = `${agyState.pendingAdvisory}\n${adv}`;
    }
    const clean = {
        decision: raw?.decision || 'allow',
        ...(typeof raw?.reason === 'string' && raw.reason ? { reason: raw.reason } : {}),
        ...(Array.isArray(raw?.permissionOverrides) && raw.permissionOverrides.length ? { permissionOverrides: raw.permissionOverrides } : {}),
        ...(raw?.overwrite && typeof raw.overwrite === 'object' && Object.keys(raw.overwrite).length ? { overwrite: raw.overwrite } : {}),
    };
    saveAgyContext(sid, agyState, opts);
    return emitHookPayload(`${JSON.stringify(clean)}\n`, opts);
}
