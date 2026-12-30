/** New diagnostics of a running language server after an edit. */
import { resolve } from "node:path";
import {
    diagnosticFingerprint,
    filterDeltaDiagnostics,
    formatPostEditLspAdvisory,
    isNegativeTestFixturePath,
} from "../../lsp/format.js";

const MAX_LAST_LSP_DIAGS = 64;
const MAX_PENDING_LSP_FILES = 16;
const MAX_ONE_HOP_IMPORTERS = 16;
const PENDING_LSP_TTL_MS = 60_000;
const DEFAULT_WARM_LSP_WAIT_MS = 200;
const WARM_LSP_POLL_MS = 20;
const IMPORTER_RELATIONS = new Set(["imports", "calls", "references", "extends", "implements"]);

const normRel = (p) =>
    String(p || "")
        .replace(/\\/g, "/")
        .replace(/^\.\//, "");

function setLastLspDiags(agyState, lspKey, fingerprints) {
    if (!agyState || typeof agyState !== "object") return;
    const map = agyState.lastLspDiags && typeof agyState.lastLspDiags === "object" ? agyState.lastLspDiags : {};
    delete map[lspKey];
    if (Array.isArray(fingerprints)) {
        map[lspKey] = fingerprints.slice(0, 128);
        const keys = Object.keys(map);
        while (keys.length > MAX_LAST_LSP_DIAGS) delete map[keys.shift()];
    }
    agyState.lastLspDiags = map;
}

function addEdgeSitesToLineSet(sites, lines) {
    for (const site of sites ?? []) {
        const ln = Number(typeof site === "object" ? site?.line : site);
        if (Number.isFinite(ln) && ln >= 1) lines.add(Math.floor(ln));
    }
}

function recordImporterEdge(edge, { byId, targetRel, lineSets, limit }) {
    if (edge.relation && !IMPORTER_RELATIONS.has(edge.relation)) return;
    const srcNode = byId.get(edge.source);
    const srcRel = normRel(srcNode?.path ?? String(edge.source ?? "").split("#")[0]);
    if (!srcRel || srcRel === targetRel || isNegativeTestFixturePath(srcRel)) return;
    let lines = lineSets.get(srcRel);
    if (!lines) {
        if (lineSets.size >= limit) return;
        lines = new Set();
        lineSets.set(srcRel, lines);
    }
    addEdgeSitesToLineSet(edge.sites, lines);
}

function collectOneHopImporters(graph, rel, limit = MAX_ONE_HOP_IMPORTERS) {
    const empty = { relatedFiles: [], relatedLineMap: null };
    if (!graph?._inEdges || !graph?._byId || !rel) return empty;
    const targetRel = normRel(rel);
    const targetIds = new Set([targetRel]);
    for (const node of graph._nodesByPath?.get(targetRel) ?? []) {
        if (node?.id) targetIds.add(node.id);
    }
    const lineSets = new Map();
    const ctx = { byId: graph._byId, targetRel, lineSets, limit };
    for (const id of targetIds) {
        for (const edge of graph._inEdges.get(id) ?? []) recordImporterEdge(edge, ctx);
    }
    if (lineSets.size === 0) return empty;
    const relatedLineMap = {};
    for (const [f, set] of lineSets) {
        if (set.size > 0) relatedLineMap[f] = [...set].sort((a, b) => a - b).slice(0, 32);
    }
    return {
        relatedFiles: [...lineSets.keys()],
        relatedLineMap: Object.keys(relatedLineMap).length ? relatedLineMap : null,
    };
}

function updatePendingLspFiles(agyState, key, nextEntry = null) {
    if (!agyState || typeof agyState !== "object") return;
    const prev = Array.isArray(agyState.pendingLspFiles) ? agyState.pendingLspFiles : [];
    const next = prev.filter((item) => item && `${item.absRoot}::${item.rel}` !== key);
    if (nextEntry) next.push(nextEntry);
    agyState.pendingLspFiles = next.slice(-MAX_PENDING_LSP_FILES);
}

function isCachedLspFresh(cached, pending) {
    if (!cached?.warm) return false;
    if (cached.source === "shadow") {
        if (!pending.shadow) return false;
        if (pending.shadowTargetVersion != null && cached.version != null) {
            return cached.version >= pending.shadowTargetVersion;
        }
        if (typeof cached.seq === "number" && cached.seq > (pending.prevShadowSeq ?? 0)) return true;
        const upd = Number(cached.updatedAt ?? 0);
        return upd > 0 && upd >= (pending.afterTs ?? 0);
    }
    if (cached.updatedAt === undefined && cached.version === undefined && cached.seq === undefined) return true;
    if (pending.targetVersion != null && cached.version != null) return cached.version >= pending.targetVersion;
    if (pending.prevVersion != null && cached.version != null && cached.version > pending.prevVersion) return true;
    if (typeof cached.seq === "number" && typeof pending.prevSeq === "number" && cached.seq > 0) {
        return cached.seq > pending.prevSeq;
    }
    const upd = Number(cached.updatedAt ?? 0);
    return upd > 0 && upd > (pending.prevUpdatedAt ?? 0) && upd >= (pending.afterTs ?? 0);
}

function filterOwnDiagnostics(agyState, pending, ownDiags, { errorsOnly, requireDeltaBasis }) {
    const lspKey = `${pending.absRoot}::${pending.rel}`;
    const prevFps = Array.isArray(agyState?.lastLspDiags?.[lspKey]) ? agyState.lastLspDiags[lspKey] : null;
    const hasPrior = Array.isArray(prevFps);
    const hasTouched = Array.isArray(pending.touchedLines) && pending.touchedLines.length > 0;
    let delta = [];
    if (ownDiags.length > 0 && (!requireDeltaBasis || hasPrior || hasTouched)) {
        delta = filterDeltaDiagnostics(ownDiags, {
            beforeFingerprints: hasPrior ? prevFps : null,
            touchedLines: hasPrior ? null : pending.touchedLines,
            relFile: pending.rel,
        });
        if (errorsOnly) delta = delta.filter((d) => d.severity === "error");
    }
    setLastLspDiags(agyState, lspKey, ownDiags.map(diagnosticFingerprint));
    return delta.length > 0
        ? formatPostEditLspAdvisory(delta, pending.rel, { maxItems: 3, maxBytes: 260 }) || null
        : null;
}

function evaluateSingleCallerDelta(agyState, pending, cached, callerRel, callerDiags, errorsOnly) {
    const callerKey = `${pending.absRoot}::${callerRel}`;
    const prevState = agyState?.lastLspDiags?.[callerKey];
    const prevPool = cached?.baselineFingerprints?.[callerRel];
    const prevFps = Array.isArray(prevState) ? prevState : Array.isArray(prevPool) ? prevPool : null;
    const callSites = pending?.relatedLineMap?.[callerRel];
    let delta = [];
    if (callerDiags.length > 0) {
        if (prevFps) {
            delta = filterDeltaDiagnostics(callerDiags, { beforeFingerprints: prevFps, relFile: callerRel });
        } else if (Array.isArray(callSites) && callSites.length > 0) {
            delta = filterDeltaDiagnostics(callerDiags, { touchedLines: callSites, relFile: callerRel });
        }
        if (errorsOnly) delta = delta.filter((d) => d.severity === "error");
    }
    setLastLspDiags(agyState, callerKey, callerDiags.map(diagnosticFingerprint));
    return delta.length > 0
        ? formatPostEditLspAdvisory(delta, callerRel, { maxItems: 2, maxBytes: 220 }) || null
        : null;
}

function filterCrossFileDiagnostics(agyState, pending, cached, crossByFile, { errorsOnly }) {
    const tracked = new Set([
        ...crossByFile.keys(),
        ...(Array.isArray(cached?.relatedFiles) ? cached.relatedFiles : []),
        ...(Array.isArray(pending?.relatedFiles) ? pending.relatedFiles : []),
    ]);
    const lines = [];
    for (const callerRel of tracked) {
        if (!callerRel || callerRel === pending.rel || isNegativeTestFixturePath(callerRel)) continue;
        const formatted = evaluateSingleCallerDelta(
            agyState,
            pending,
            cached,
            callerRel,
            crossByFile.get(callerRel) ?? [],
            errorsOnly,
        );
        if (formatted && lines.length < 3) lines.push(formatted);
    }
    return lines;
}

function applyLspDiagnosticsSnapshot(
    agyState,
    pending,
    cached,
    { errorsOnly = false, requireDeltaBasis = false } = {},
) {
    const diags = Array.isArray(cached?.diagnostics) ? cached.diagnostics : [];
    const targetRel = normRel(pending.rel);
    const ownDiags = [];
    const crossByFile = new Map();
    for (const d of diags) {
        if (!d || typeof d !== "object") continue;
        const df = normRel(d.file || "");
        if (!df || df === targetRel || df.endsWith(`/${targetRel}`)) {
            ownDiags.push(d);
        } else if (!isNegativeTestFixturePath(df)) {
            const list = crossByFile.get(df) ?? [];
            list.push(d);
            crossByFile.set(df, list);
        }
    }
    const ownLine = filterOwnDiagnostics(agyState, pending, ownDiags, { errorsOnly, requireDeltaBasis });
    const crossLines = filterCrossFileDiagnostics(agyState, pending, cached, crossByFile, { errorsOnly });
    const parts = [ownLine, ...crossLines].filter(Boolean);
    return parts.length > 0 ? parts.join("\n") : null;
}

export function collectPostEditLspAdvisory(ctx) {
    const { repoRoot, absRoot, rel, afterText, agyState, touchedLines, opts } = ctx;
    if (!opts?.lspPool || !afterText || isNegativeTestFixturePath(rel)) return null;
    try {
        const root = absRoot || resolve(repoRoot);
        const key = `${root}::${rel}`;
        const graph = ctx.graph ?? opts.getWarmGraph?.(repoRoot) ?? null;
        const { relatedFiles, relatedLineMap } = collectOneHopImporters(graph, rel);
        const beforeSnap = opts.lspPool.getCachedDiagnostics(repoRoot, rel);
        const beforeIsShadow = beforeSnap?.source === "shadow";
        const prevUpdatedAt = Number(beforeSnap?.updatedAt ?? 0);
        const prevVersion = beforeIsShadow ? null : (beforeSnap?.version ?? null);
        const prevSeq = !beforeIsShadow && typeof beforeSnap?.seq === "number" ? beforeSnap.seq : null;
        const prevShadowSeq = beforeIsShadow && typeof beforeSnap?.seq === "number" ? beforeSnap.seq : 0;
        const afterTs = Date.now();
        const notifyRes = opts.lspPool.notifyFileChanged(repoRoot, rel, afterText, { autoStartFastOnly: true });
        const shadowRes =
            !notifyRes?.warm && typeof opts.lspPool.scheduleShadowCheck === "function"
                ? opts.lspPool.scheduleShadowCheck(repoRoot, rel, {
                      timeoutMs: opts.shadowCheckTimeoutMs,
                      relatedFiles: relatedFiles.length ? relatedFiles : null,
                  })
                : null;
        const pending = {
            absRoot: root,
            rel,
            touchedLines: Array.isArray(touchedLines) ? touchedLines.slice(0, 64) : null,
            ...(relatedFiles.length ? { relatedFiles } : {}),
            ...(relatedLineMap ? { relatedLineMap } : {}),
            afterTs,
            prevUpdatedAt,
            prevVersion,
            prevSeq,
            prevShadowSeq,
            targetVersion: notifyRes?.version ?? null,
            shadowTargetVersion: shadowRes?.scheduled ? (shadowRes.version ?? null) : null,
            shadow: Boolean(shadowRes?.scheduled),
            warm: Boolean(notifyRes?.warm || (!beforeIsShadow && beforeSnap?.warm)),
        };
        const cached = opts.lspPool.getCachedDiagnostics(repoRoot, rel);
        if (isCachedLspFresh(cached, pending)) {
            updatePendingLspFiles(agyState, key, null);
            return applyLspDiagnosticsSnapshot(agyState, pending, cached);
        }
        if (!notifyRes || notifyRes.warm || notifyRes.queued || shadowRes?.scheduled) {
            updatePendingLspFiles(agyState, key, pending);
        }
    } catch {
        /* LSP advisory is strictly best-effort and non-blocking */
    }
    return null;
}

export function hasWarmPendingLspForFile(agyState, repoRoot, rel) {
    if (!agyState || !Array.isArray(agyState.pendingLspFiles) || !repoRoot || !rel) return false;
    const key = `${resolve(repoRoot)}::${rel}`;
    return agyState.pendingLspFiles.some(
        (item) => item && item.warm === true && `${item.absRoot}::${item.rel}` === key,
    );
}

export async function waitForWarmPendingLspAdvisory(agyState, repoRoot, rel, opts = {}) {
    if (!opts?.lspPool || !agyState || !Array.isArray(agyState.pendingLspFiles) || !repoRoot || !rel) return null;
    const absRoot = resolve(repoRoot);
    const key = `${absRoot}::${rel}`;
    const pending = agyState.pendingLspFiles.find(
        (item) => item && item.warm === true && `${item.absRoot}::${item.rel}` === key,
    );
    if (!pending) return null;
    const rawWait = Number(opts.warmLspWaitMs ?? DEFAULT_WARM_LSP_WAIT_MS);
    const timeoutMs = Number.isFinite(rawWait) && rawWait > 0 ? Math.min(rawWait, 1000) : 0;
    if (timeoutMs <= 0) return null;
    const pollMs = Math.max(5, Math.min(WARM_LSP_POLL_MS, timeoutMs));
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
        await new Promise((r) => setTimeout(r, Math.min(pollMs, rem)));
    }
    return null;
}

export function drainPendingLspDiagnostics(agyState, opts = {}) {
    if (!opts?.lspPool || !Array.isArray(agyState?.pendingLspFiles) || !agyState.pendingLspFiles.length) return [];
    const now = Date.now();
    const activeRoots = opts.activeRoots instanceof Set ? opts.activeRoots : null;
    const errorsOnly = Boolean(opts.errorsOnly);
    const requireDeltaBasis = Boolean(opts.requireDeltaBasis);
    const remaining = [];
    const advisories = [];
    for (const pending of agyState.pendingLspFiles) {
        if (!pending?.absRoot || !pending?.rel || isNegativeTestFixturePath(pending.rel)) continue;
        if (activeRoots && !activeRoots.has(resolve(pending.absRoot))) {
            if (now - Number(pending.afterTs ?? 0) < PENDING_LSP_TTL_MS) remaining.push(pending);
            continue;
        }
        try {
            const cached = opts.lspPool.getCachedDiagnostics(pending.absRoot, pending.rel);
            if (isCachedLspFresh(cached, pending)) {
                const line = applyLspDiagnosticsSnapshot(agyState, pending, cached, { errorsOnly, requireDeltaBasis });
                if (line) advisories.push(line);
                continue;
            }
        } catch {
            /* best-effort */
        }
        if (now - Number(pending.afterTs ?? 0) < PENDING_LSP_TTL_MS) remaining.push(pending);
    }
    agyState.pendingLspFiles = remaining.slice(-MAX_PENDING_LSP_FILES);
    return advisories;
}
