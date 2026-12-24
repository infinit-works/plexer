/**
 * Debounced speculative RAM pre-warm oracle cache (`src/blast/oracle/speculative.js`).
 */
import { resolve } from 'node:path';
import { tryRealpath } from '../../util/fs.js';

const defaultCompute = (_absRoot, _editGen, _graphRev, ctx) => ({
    blastSummary: ctx?.blastSummary ?? null,
    coupledTests: Array.isArray(ctx?.coupledTests) ? ctx.coupledTests : [],
    healthAlerts: Array.isArray(ctx?.healthAlerts) ? ctx.healthAlerts : [],
});

export function createSpeculativeOracle({ maxRepos = 8, debounceMs = 120, ttlMs = 0, computeFn = null, onError = null } = {}) {
    const rawMax = Number(maxRepos);
    const cap = Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : 8;
    const rawDelay = Number(debounceMs);
    const delay = Number.isFinite(rawDelay) && rawDelay >= 0 ? rawDelay : 120;
    const entryTtl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : 0;
    const compute = typeof computeFn === 'function' ? computeFn : defaultCompute;
    const reportError = (err, meta) => {
        if (typeof onError !== 'function') return;
        try { onError(err, meta); } catch { /* never throw from background error reporter */ }
    };
    const cache = new Map(), pending = new Map(), latestGen = new Map(), epochs = new Map(), realKeyCache = new Map();
    const stats = { hits: 0, misses: 0, warms: 0, staleDiscards: 0 };
    let clearEpoch = 0;

    const keyOf = (absRoot) => {
        const r = resolve(String(absRoot ?? ''));
        const hit = realKeyCache.get(r);
        if (hit !== undefined) return hit;
        const resolved = tryRealpath(r) || r;
        if (realKeyCache.size >= 64) realKeyCache.delete(realKeyCache.keys().next().value);
        realKeyCache.set(r, resolved);
        return resolved;
    };
    const cancelPending = (key) => {
        const p = pending.get(key);
        if (!p) return;
        if (p.timer) clearTimeout(p.timer);
        if (p.immediate) clearImmediate(p.immediate);
        pending.delete(key);
    };
    const runWarm = async (key, editGen, graphRev, ctx, epoch, myClear) => {
        const stale = () => clearEpoch !== myClear || epochs.get(key) !== epoch || latestGen.get(key) !== editGen;
        if (stale()) { stats.staleDiscards++; return; }
        let res;
        try {
            res = await Promise.resolve().then(() => compute(key, editGen, graphRev, ctx));
        } catch (err) {
            reportError(err, { absRoot: key, editGen, graphRev });
            return;
        }
        if (stale()) { stats.staleDiscards++; return; }
        cache.delete(key);
        cache.set(key, {
            ...(res && typeof res === 'object' ? res : {}),
            blastSummary: res?.blastSummary ?? null,
            coupledTests: Array.isArray(res?.coupledTests) ? res.coupledTests : [],
            healthAlerts: Array.isArray(res?.healthAlerts) ? res.healthAlerts : [],
            editGen, graphRev: graphRev ?? null, computedAt: Date.now(),
        });
        while (cache.size > cap) cache.delete(cache.keys().next().value);
        stats.warms++;
    };

    return {
        scheduleWarm(absRoot, editGen, graphRev = null, ctx = null) {
            if (!absRoot) return false;
            const key = keyOf(absRoot), prevGen = latestGen.get(key);
            if (typeof editGen === 'number' && typeof prevGen === 'number' && editGen < prevGen) { stats.staleDiscards++; return false; }
            cancelPending(key);
            latestGen.set(key, editGen);
            const epoch = (epochs.get(key) || 0) + 1, myClear = clearEpoch;
            epochs.set(key, epoch);
            const slot = { timer: null, immediate: null };
            slot.timer = setTimeout(() => {
                slot.timer = null;
                slot.immediate = setImmediate(() => {
                    if (pending.get(key) === slot) pending.delete(key);
                    void runWarm(key, editGen, graphRev, ctx, epoch, myClear).catch((err) => {
                        reportError(err, { absRoot: key, editGen, graphRev });
                    });
                });
                slot.immediate?.unref?.();
            }, delay);
            slot.timer?.unref?.();
            pending.set(key, slot);
            return true;
        },
        getCached(absRoot, editGen, graphRev = null) {
            if (!absRoot) { stats.misses++; return null; }
            const key = keyOf(absRoot), entry = cache.get(key);
            if (entry && entry.editGen === editGen && (graphRev === null || graphRev === undefined || entry.graphRev === graphRev)) {
                if (entryTtl > 0 && Date.now() - entry.computedAt > entryTtl) {
                    cache.delete(key);
                    stats.misses++;
                    return null;
                }
                cache.delete(key); cache.set(key, entry); stats.hits++; return entry;
            }
            stats.misses++;
            return null;
        },
        invalidate(absRoot) {
            if (!absRoot) return;
            const key = keyOf(absRoot);
            cancelPending(key);
            epochs.set(key, (epochs.get(key) || 0) + 1);
            latestGen.delete(key);
            cache.delete(key);
        },
        clear() {
            clearEpoch++;
            for (const key of [...pending.keys()]) cancelPending(key);
            cache.clear(); latestGen.clear(); epochs.clear(); realKeyCache.clear();
        },
        getStats: () => ({ ...stats, cachedRepos: cache.size }),
    };
}
