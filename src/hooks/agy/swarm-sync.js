/** Antigravity agents that work on one task: what they share, and a warning when two edit the same file. */
import { statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { readAgySession } from "../../util/session.js";
import { isOutsideRelativePath, mergeSpan, normalizeRelFile } from "../../util/spans.js";
import { discoverConversationSwarm, findAppDataDirs, locateSwarmRoster } from "./context-graph.js";

const ROSTER_MISS_TTL_MS = 5000;
const rosterLookupCache = new Map();
const mtimeMsSafe = (p) => {
    try {
        return Math.round(statSync(p).mtimeMs);
    } catch {
        return 0;
    }
};

function resolveSwarmLookup(conversationId, opts = {}) {
    if (!conversationId || conversationId === "default") return null;
    const skipBrainScan = Boolean(opts.skipBrainScan || opts.agyState?.isSwarmMember === false);
    const useCache = !Array.isArray(opts.appDataDirs);
    const now = Date.now(),
        cacheKey = `${conversationId}\0${skipBrainScan ? "1" : "0"}`;
    if (useCache) {
        const cached = rosterLookupCache.get(cacheKey);
        if (cached) {
            if (!cached.found && now - cached.checkedAt < ROSTER_MISS_TTL_MS) return null;
            if (cached.found && mtimeMsSafe(cached.found.membersPath) === cached.mtimeMs) return cached.found;
        }
    }
    const found = locateSwarmRoster(conversationId, { appDataDirs: findAppDataDirs(opts), skipBrainScan });
    if (useCache) {
        if (rosterLookupCache.size >= 128) rosterLookupCache.delete(rosterLookupCache.keys().next().value);
        rosterLookupCache.set(cacheKey, { found, mtimeMs: found ? mtimeMsSafe(found.membersPath) : 0, checkedAt: now });
    }
    return found;
}

export function seedForkedSwarmSession(conversationId, agyState, opts = {}) {
    if (!conversationId || !agyState || typeof agyState !== "object" || agyState.swarmForkChecked) return false;
    agyState.swarmForkChecked = true;
    const skipBrainScan = Boolean(
        opts.skipBrainScan ||
            agyState.isSwarmMember === false ||
            (!Array.isArray(opts.appDataDirs) && agyState.hasDirectUserInput && !agyState.subagentSenderId),
    );
    const found = resolveSwarmLookup(conversationId, { ...opts, agyState, skipBrainScan });
    if (!found) {
        agyState.isSwarmMember = false;
        return false;
    }
    agyState.isSwarmMember = true;
    if (found.coordinatorId === conversationId) return false;
    Object.assign(agyState, {
        isSwarmWorker: true,
        orchestratorPhase: null,
        isOrchestratorModel: false,
        planTargetFiles: [],
        pendingPlanText: null,
        pendingPlanHandoff: null,
        pendingPlanAwaitApproval: false,
    });
    const entry = Object.entries(found.roster?.members ?? {}).find(([, m]) => m?.conversation_id === conversationId);
    const forkRef = String(entry?.[1]?.fork ?? entry?.[1]?.forked_from ?? entry?.[1]?.forkedFrom ?? "").trim();
    const srcConvId = !forkRef
        ? null
        : forkRef.toLowerCase() === "coordinator"
          ? found.coordinatorId
          : found.roster?.members?.[forkRef]?.conversation_id || (/^[0-9a-f-]{8,}$/i.test(forkRef) ? forkRef : null);
    if (!srcConvId || srcConvId === conversationId) return false;
    const srcState =
        typeof opts.readSessionFn === "function" ? opts.readSessionFn(srcConvId) : readAgySession(srcConvId);
    if (!srcState || typeof srcState !== "object") return false;
    if (!Object.keys(agyState.seenSpans ?? {}).length && srcState.seenSpans && typeof srcState.seenSpans === "object") {
        agyState.seenSpans = agyState.seenSpans && typeof agyState.seenSpans === "object" ? agyState.seenSpans : {};
        for (const [k, ranges] of Object.entries(srcState.seenSpans)) {
            for (const pair of Array.isArray(ranges) ? ranges : [])
                if (Array.isArray(pair) && pair.length >= 2) mergeSpan(agyState.seenSpans, k, pair[0], pair[1]);
        }
    }
    return true;
}

export function checkSwarmEditCollision(conversationId, repoRoot, targetPath, agyState, opts = {}) {
    if (!conversationId || !repoRoot || !targetPath || !agyState) return null;
    const found = resolveSwarmLookup(conversationId, {
        ...opts,
        agyState,
        skipBrainScan: Boolean(opts.skipBrainScan || agyState.isSwarmMember === false),
    });
    if (!found) return null;
    agyState.isSwarmMember = true;
    const relTarget = normalizeRelFile(relative(resolve(repoRoot), resolve(repoRoot, targetPath)));
    if (isOutsideRelativePath(relTarget)) return null;
    agyState.emittedSwarmCollisions = Array.isArray(agyState.emittedSwarmCollisions)
        ? agyState.emittedSwarmCollisions
        : [];
    if (agyState.emittedSwarmCollisions.includes(relTarget)) return null;

    const matchesRel = (ef) => normalizeRelFile(ef) === relTarget;
    const swarm = discoverConversationSwarm(conversationId, repoRoot, { appDataDirs: opts.appDataDirs });
    const peer = (swarm.workers ?? []).find(
        (w) => w && w.state !== "killed" && w.conversationId !== conversationId && w.editedFiles?.some(matchesRel),
    );
    let hitLabel = peer ? `@${peer.name}` : null;
    if (!hitLabel && found.coordinatorId && found.coordinatorId !== conversationId) {
        const cs =
            typeof opts.readSessionFn === "function"
                ? opts.readSessionFn(found.coordinatorId)
                : readAgySession(found.coordinatorId);
        if ([...(cs?.emittedBlastFiles ?? []), ...(cs?.workingSet?.editedFiles ?? [])].some(matchesRel))
            hitLabel = "coordinator";
    }
    if (!hitLabel) return null;
    agyState.emittedSwarmCollisions.push(relTarget);
    const msg = `[plexer] swarm collision warning: ${hitLabel} also edited ${relTarget} in this swarm — inspect recent changes before overwriting.`;
    if (!opts.preTool) {
        agyState.pendingBlastRadius = agyState.pendingBlastRadius
            ? agyState.pendingBlastRadius.includes(msg)
                ? agyState.pendingBlastRadius
                : `${agyState.pendingBlastRadius}\n${msg}`
            : msg;
    }
    return msg;
}
