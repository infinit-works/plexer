/**
 * Post-edit LSP diagnostics delta tracking & deferred pending-file draining
 * (`src/hooks/engine/lsp-delta.js`).
 */
import { resolve } from 'node:path';
import {
    diagnosticFingerprint,
    filterDeltaDiagnostics,
    formatPostEditLspAdvisory,
    isNegativeTestFixturePath,
} from '../../lsp/format.js';

const MAX_LAST_LSP_DIAGS = 64;
const MAX_PENDING_LSP_FILES = 16;
const PENDING_LSP_TTL_MS = 60_000;
const DEFAULT_WARM_LSP_WAIT_MS = 200;
const WARM_LSP_POLL_MS = 20;

function setLastLspDiags(agyState, lspKey, fingerprints) {
    if (!agyState || typeof agyState !== 'object') return;
    const map = agyState.lastLspDiags && typeof agyState.lastLspDiags === 'object' ? agyState.lastLspDiags : {};
    delete map[lspKey];
    if (fingerprints?.length) {
        map[lspKey] = fingerprints.slice(0, 128);
        const keys = Object.keys(map);
        while (keys.length > MAX_LAST_LSP_DIAGS) delete map[keys.shift()];
    }
    agyState.lastLspDiags = map;
}

function updatePendingLspFiles(agyState, key, nextEntry = null) {
    if (!agyState || typeof agyState !== 'object') return;
    const prev = Array.isArray(agyState.pendingLspFiles) ? agyState.pendingLspFiles : [];
    const next = prev.filter((item) => item && `${item.absRoot}::${item.rel}` !== key);
    if (nextEntry) next.push(nextEntry);
    agyState.pendingLspFiles = next.slice(-MAX_PENDING_LSP_FILES);
}

function isCachedLspFresh(cached, pending) {
    if (!cached?.warm) return false;
    if (cached.updatedAt === undefined && cached.version === undefined && cached.seq === undefined) return true;
    if (pending.targetVersion != null && cached.version != null) return cached.version >= pending.targetVersion;
    if (pending.prevVersion != null && cached.version != null && cached.version > pending.prevVersion) return true;
    if (typeof cached.seq === 'number' && typeof pending.prevSeq === 'number' && cached.seq > 0) {
        return cached.seq > pending.prevSeq;
    }
    const upd = Number(cached.updatedAt ?? 0);
    return upd > 0 && upd > (pending.prevUpdatedAt ?? 0) && upd >= (pending.afterTs ?? 0);
}

function applyLspDiagnosticsSnapshot(agyState, pending, cached) {
    const lspKey = `${pending.absRoot}::${pending.rel}`;
    const diags = Array.isArray(cached?.diagnostics) ? cached.diagnostics : [];
    if (!diags.length) {
        setLastLspDiags(agyState, lspKey, null);
        return null;
    }
    const prevFps = Array.isArray(agyState?.lastLspDiags?.[lspKey]) ? agyState.lastLspDiags[lspKey] : null;
    const hasPrior = Boolean(prevFps && prevFps.length > 0);
    const delta = filterDeltaDiagnostics(diags, {
        beforeFingerprints: hasPrior ? prevFps : null,
        touchedLines: hasPrior ? null : pending.touchedLines,
        relFile: pending.rel,
    });
    setLastLspDiags(agyState, lspKey, diags.map(diagnosticFingerprint));
    return delta.length > 0 ? (formatPostEditLspAdvisory(delta, pending.rel, { maxItems: 3, maxBytes: 260 }) || null) : null;
}

export function collectPostEditLspAdvisory(ctx) {
    const { repoRoot, absRoot, rel, afterText, agyState, touchedLines, opts } = ctx;
    if (!opts?.lspPool || !afterText || isNegativeTestFixturePath(rel)) return null;
    try {
        const root = absRoot || resolve(repoRoot);
        const key = `${root}::${rel}`;
        const beforeSnap = opts.lspPool.getCachedDiagnostics(repoRoot, rel);
        const prevUpdatedAt = Number(beforeSnap?.updatedAt ?? 0);
        const prevVersion = beforeSnap?.version ?? null;
        const prevSeq = typeof beforeSnap?.seq === 'number' ? beforeSnap.seq : null;
        const afterTs = Date.now();
        const notifyRes = opts.lspPool.notifyFileChanged(repoRoot, rel, afterText);
        const pending = {
            absRoot: root,
            rel,
            touchedLines: Array.isArray(touchedLines) ? touchedLines.slice(0, 64) : null,
            afterTs,
            prevUpdatedAt,
            prevVersion,
            prevSeq,
            targetVersion: notifyRes?.version ?? null,
            warm: Boolean(notifyRes?.warm || beforeSnap?.warm),
        };
        const cached = opts.lspPool.getCachedDiagnostics(repoRoot, rel);
        if (isCachedLspFresh(cached, pending)) {
            updatePendingLspFiles(agyState, key, null);
            return applyLspDiagnosticsSnapshot(agyState, pending, cached);
        }
        if (!notifyRes || notifyRes.warm || notifyRes.queued) updatePendingLspFiles(agyState, key, pending);
    } catch { /* LSP advisory is strictly best-effort and non-blocking */ }
    return null;
}

export function hasWarmPendingLspForFile(agyState, repoRoot, rel) {
    if (!agyState || !Array.isArray(agyState.pendingLspFiles) || !repoRoot || !rel) return false;
    const key = `${resolve(repoRoot)}::${rel}`;
    return agyState.pendingLspFiles.some((item) => item && item.warm === true && `${item.absRoot}::${item.rel}` === key);
}

export async function waitForWarmPendingLspAdvisory(agyState, repoRoot, rel, opts = {}) {
    if (!opts?.lspPool || !agyState || !Array.isArray(agyState.pendingLspFiles) || !repoRoot || !rel) return null;
    const absRoot = resolve(repoRoot);
    const key = `${absRoot}::${rel}`;
    const pending = agyState.pendingLspFiles.find((item) => item && item.warm === true && `${item.absRoot}::${item.rel}` === key);
    if (!pending) return null;
    const rawWait = Number(opts.warmLspWaitMs ?? DEFAULT_WARM_LSP_WAIT_MS);
    const timeoutMs = Number.isFinite(rawWait) && rawWait > 0 ? Math.min(rawWait, 1000) : 0;
    if (timeoutMs <= 0) return null;
    const pollMs = Math.max(5, Math.min(Number(opts.warmLspPollMs) || WARM_LSP_POLL_MS, timeoutMs));
    const deadline = Date.now() + timeoutMs;
    while (true) {
        let cached = null;
        try {
            cached = opts.lspPool.getCachedDiagnostics(absRoot, rel);
        } catch (err) {
            if (err) break;
        }
        if (isCachedLspFresh(cached, pending)) {
            updatePendingLspFiles(agyState, key, null);
            return applyLspDiagnosticsSnapshot(agyState, pending, cached);
        }
        const rem = deadline - Date.now();
        if (rem <= 0) break;
        await new Promise((r) => { const t = setTimeout(r, Math.min(pollMs, rem)); t.unref?.(); });
    }
    return null;
}

export async function collectPostEditLspAdvisoryAsync(ctx, waitOpts = {}) {
    const immediate = collectPostEditLspAdvisory(ctx);
    if (immediate) return immediate;
    const { repoRoot, absRoot, rel, agyState, opts } = ctx;
    return waitForWarmPendingLspAdvisory(agyState, absRoot || repoRoot, rel, { ...opts, ...waitOpts });
}

export function drainPendingLspDiagnostics(agyState, opts = {}) {
    if (!opts?.lspPool || !Array.isArray(agyState?.pendingLspFiles) || !agyState.pendingLspFiles.length) return [];
    const now = Date.now();
    const remaining = [];
    const advisories = [];
    for (const pending of agyState.pendingLspFiles) {
        if (!pending?.absRoot || !pending?.rel || isNegativeTestFixturePath(pending.rel)) continue;
        try {
            const cached = opts.lspPool.getCachedDiagnostics(pending.absRoot, pending.rel);
            if (isCachedLspFresh(cached, pending)) {
                const line = applyLspDiagnosticsSnapshot(agyState, pending, cached);
                if (line) advisories.push(line);
                continue;
            }
        } catch { /* best-effort */ }
        if (now - Number(pending.afterTs ?? 0) < PENDING_LSP_TTL_MS) remaining.push(pending);
    }
    agyState.pendingLspFiles = remaining.slice(-MAX_PENDING_LSP_FILES);
    return advisories;
}
