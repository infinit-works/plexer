import { resolve } from 'node:path';
import { extractExportedSymbols } from '../../blast/oracle/exports.js';
import {
    extractRemovedCliFlags, recheckContractCallers, recheckRuntimeArtifactDrift,
} from '../../blast/oracle/recheck.js';
import { diffCodeContractSnapshots } from '../../graph/contract-facts.js';
import { truncateUtf8Bytes } from '../../util/truncate.js';
import { promptDigest } from '../session.js';

const CONTRACT_CHECK_FILE_RE = /\.(?:[mc]?[jt]sx?|pyi?|go|rs|luau?)$/i;
const RUNTIME_DRIFT_RELATIONS = new Set(['workflow_link', 'manifest_link', 'mount_link', 'dynamic_load', 'schema_link']);

export function contractTask(state, input, host) {
    if (host === 'agy') return input.conversationId
        ? `agy:${state.lastProcessedStep ?? -1}:${promptDigest(state.lastProcessedPrompt) ?? ''}` : null;
    return input.turn_id && input.session_id ? `codex:${input.turn_id}` : null;
}

export function rememberContractChecks(state, root, findings, task) {
    let pending = state.pendingContractChecks ?? [];
    for (const { file, symbol, callers, beforeMinArgs } of findings) {
        if (!CONTRACT_CHECK_FILE_RE.test(file)) continue;
        pending = pending.filter((c) => c.root !== root || c.file !== file || c.symbol !== symbol);
        pending.push({ root, file, symbol, callers, beforeMinArgs, task });
    }
    if (pending.length) state.pendingContractChecks = pending.slice(-8);
}

export function rememberRuntimeDriftChecks(state, root, { file, beforeText, afterText, driftLinks, task }) {
    if (!root || !file || !beforeText || !afterText || !Array.isArray(driftLinks) || !driftLinks.length) return [];
    const runtimeTargets = driftLinks.filter((d) => d && RUNTIME_DRIFT_RELATIONS.has(d.relation) && (d.target || d.path));
    if (!runtimeTargets.length) return [];
    const removedFlags = extractRemovedCliFlags(beforeText, afterText);
    const removedExports = [];
    const signatureChanges = [];
    if (CONTRACT_CHECK_FILE_RE.test(file)) {
        const beforeExp = extractExportedSymbols(beforeText, file);
        const afterExp = extractExportedSymbols(afterText, file);
        for (const [sym, beforeInfo] of beforeExp.entries()) {
            const afterInfo = afterExp.get(sym);
            if (!afterInfo) {
                if (sym.length >= 3) removedExports.push(sym);
                continue;
            }
            if (!beforeInfo?.callable || !afterInfo?.callable || sym.length < 2) continue;
            const reqGrew = afterInfo.minRequiredArgs > beforeInfo.minRequiredArgs;
            const beforeKeys = beforeInfo.requiredObjectKeys ?? [];
            const afterKeys = afterInfo.requiredObjectKeys ?? [];
            const keysGrew = afterKeys.some((k) => !beforeKeys.includes(k));
            if (reqGrew || keysGrew) {
                signatureChanges.push({
                    symbol: sym,
                    beforeMinArgs: beforeInfo.minRequiredArgs,
                    afterMinArgs: afterInfo.minRequiredArgs,
                    beforeMaxArgs: beforeInfo.maxArgs,
                    afterMaxArgs: afterInfo.maxArgs,
                    ...(beforeKeys.length ? { beforeRequiredObjectKeys: beforeKeys } : {}),
                    ...(afterKeys.length ? { afterRequiredObjectKeys: afterKeys } : {}),
                    isClass: afterInfo.kind === 'class',
                });
            }
        }
    }
    const contractDelta = diffCodeContractSnapshots(beforeText, afterText, file, { rootDir: root, skipBeforeDiskDeps: true });
    const candidateTokens = [...new Set([
        ...removedFlags, ...removedExports,
        ...(contractDelta?.removedEnvKeys ?? []),
        ...(contractDelta?.removedSchemaCols ?? []),
    ])].slice(0, 12);
    const candidateSigs = signatureChanges.slice(0, 6);
    const requiredAdditions = [...new Set([
        ...(contractDelta?.addedRequiredCliFlags ?? []),
        ...(contractDelta?.addedRequiredFields ?? []),
    ])].slice(0, 8);
    const requiredSchemaCols = [...new Set(contractDelta?.addedSchemaCols ?? [])].slice(0, 6);
    const removedRoutes = [...new Set(contractDelta?.removedHttpPaths ?? [])].slice(0, 6);
    if (!candidateTokens.length && !candidateSigs.length && !requiredAdditions.length && !requiredSchemaCols.length && !removedRoutes.length) return [];
    let pending = state?.pendingDriftChecks ?? [];
    const immediate = [];
    for (const link of runtimeTargets) {
        const artifactPath = link.target || link.path;
        const matched = recheckRuntimeArtifactDrift(root, {
            file, artifactPath, tokens: candidateTokens, signatureChanges: candidateSigs,
            requiredAdditions, requiredSchemaCols, removedRoutes,
        });
        if (!Array.isArray(matched) || !matched.length) continue;
        immediate.push({ artifactPath, relation: link.relation, staleRefs: matched.slice(0, 4) });
        if (!state || !task) continue;
        const existing = pending.find((c) => c.root === root && c.file === file && c.artifactPath === artifactPath);
        const mergeStr = (prev, next, cap) => [...new Set([...(prev ?? []), ...(next ?? [])])].slice(0, cap);
        const mergeSigs = (prev, next) => {
            const bySym = new Map();
            for (const s of [...(prev ?? []), ...(next ?? [])]) {
                if (s?.symbol) bySym.set(s.symbol, s);
            }
            return [...bySym.values()].slice(0, 6);
        };
        const mergedTokens = mergeStr(existing?.tokens, candidateTokens.filter((t) => matched.includes(t)), 6);
        const mergedSigs = candidateSigs.length || existing?.signatureChanges?.length ? mergeSigs(existing?.signatureChanges, candidateSigs) : [];
        const mergedReqAdd = mergeStr(existing?.requiredAdditions, requiredAdditions.filter((r) => matched.includes(`missing:${r}`)), 6);
        const mergedSchemaCols = mergeStr(existing?.requiredSchemaCols, requiredSchemaCols.filter((c) => matched.includes(`missing_col:${c}`)), 6);
        const mergedRoutes = mergeStr(existing?.removedRoutes, removedRoutes.filter((r) => matched.includes(`stale_route:${r}`)), 6);
        pending = pending.filter((c) => c.root !== root || c.file !== file || c.artifactPath !== artifactPath);
        pending.push({
            root, file, artifactPath, relation: link.relation,
            tokens: mergedTokens,
            ...(mergedSigs.length ? { signatureChanges: mergedSigs } : {}),
            ...(mergedReqAdd.length ? { requiredAdditions: mergedReqAdd } : {}),
            ...(mergedSchemaCols.length ? { requiredSchemaCols: mergedSchemaCols } : {}),
            ...(mergedRoutes.length ? { removedRoutes: mergedRoutes } : {}),
            task,
        });
    }
    if (state && task && pending.length) state.pendingDriftChecks = pending.slice(-16);
    return immediate;
}

export function compactStaleRef(ref) {
    const s = String(ref ?? '').trim();
    if (!s) return '';
    const arity = /^([^@]+)@(L\d+)\(passes (\d+), requires (\d+)\)$/.exec(s);
    if (arity) return `${arity[1]}@${arity[2]}(${arity[3]}/${arity[4]} args)`;
    if (s.startsWith('missing_col:')) return `missing col ${s.slice(12)}`;
    if (s.startsWith('missing:')) return `missing ${s.slice(8)}`;
    if (s.startsWith('stale_route:')) return `stale ${s.slice(12)}`;
    return s.length > 36 ? `${s.slice(0, 35)}…` : s;
}

export function formatImmediateRuntimeDrift(findings, { maxBytes = 175 } = {}) {
    if (!Array.isArray(findings) || !findings.length) return null;
    const parts = [];
    for (const f of findings.slice(0, 3)) {
        if (!f?.artifactPath || !Array.isArray(f.staleRefs) || !f.staleRefs.length) continue;
        const refs = f.staleRefs.slice(0, 2).map(compactStaleRef).filter(Boolean).join(', ');
        if (refs) parts.push(`${f.artifactPath} (${refs})`);
    }
    if (!parts.length) return null;
    const line = `⚠ runtime drift: ${parts.join(', ')}`;
    return Buffer.byteLength(line, 'utf8') <= maxBytes ? line : truncateUtf8Bytes(line, maxBytes);
}

export function hasPendingContractOrDriftChecks(state) {
    return Boolean(state?.pendingContractChecks?.length || state?.pendingDriftChecks?.length);
}

function closeTask(state, task) {
    const closed = new Set(state.closedContractTasks ?? []);
    if (state.closedContractTask) closed.add(state.closedContractTask);
    closed.add(task);
    // Pin unresolved tasks even if delayed stops arrive after many newer turns.
    const pinned = [
        ...(state.pendingContractChecks ?? []).map((c) => c.task),
        ...(state.pendingDriftChecks ?? []).map((c) => c.task),
    ].filter((id) => closed.has(id));
    state.closedContractTasks = [...new Set([...closed].slice(-8).concat(pinned))];
    delete state.closedContractTask;
}

/** Revalidates callers and runtime drift links; spends at most one continuation per task across all findings. */
export function verifyContractChecks(state, roots, input, host) {
    if (!hasPendingContractOrDriftChecks(state)) return null;
    const task = contractTask(state, input, host);
    if (!task) return null;
    if (host === 'agy' && (input.error || input.terminationReason !== 'NO_TOOL_CALL')) {
        closeTask(state, task);
        return null;
    }
    if (host === 'agy' && input.fullyIdle !== true) return null;
    const continued = host === 'agy'
        ? input.continuationActive === true || (typeof input.executionNum === 'number' && input.executionNum > 0)
        : input.stop_hook_active === true;
    if (continued) closeTask(state, task);
    const closed = state.closedContractTask === task || state.closedContractTasks?.includes(task);
    const active = new Set(roots.map((root) => resolve(root)));
    const issues = [];
    if (state.pendingContractChecks?.length) {
        state.pendingContractChecks = state.pendingContractChecks.filter((check) => {
            if (!active.has(check.root)) return true;
            const callers = recheckContractCallers(check.root, check);
            if (!callers) return true;
            if (!callers.length) return false;
            if (check.task === task && !closed) {
                issues.push(JSON.stringify({ symbol: check.symbol, file: check.file, callers: callers.map((c) => `${c.file}:L${c.line}`) }));
            }
            return true;
        });
    }
    if (state.pendingDriftChecks?.length) {
        state.pendingDriftChecks = state.pendingDriftChecks.filter((check) => {
            if (!active.has(check.root)) return true;
            const stillBroken = recheckRuntimeArtifactDrift(check.root, check);
            if (!stillBroken) return true;
            if (!stillBroken.length) return false;
            if (check.task === task && !closed) {
                issues.push(JSON.stringify({ drift: check.artifactPath, relation: check.relation, edited: check.file, staleRefs: stillBroken }));
            }
            return true;
        });
    }
    if (!issues.length) return null;
    closeTask(state, task);
    return '[plexer] Verify these apparent contract mismatches before reporting success. Check the affected callers and run a targeted test if available. Report anything unresolved.\n'
        + truncateUtf8Bytes(issues.join('\n'), 550);
}
