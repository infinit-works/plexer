/** File-first round-robin selection over ranked candidates or pre-grouped queues. */
const clampLimit = (limit) => (Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : Number.POSITIVE_INFINITY);

function drainByDepth(queues, cursors, startDepth, out, cap) {
    for (let depth = startDepth; out.length < cap; depth++) {
        let added = false;
        for (let i = 0; i < queues.length && out.length < cap; i++) {
            if (depth >= queues[i].length) continue;
            if (!cursors) {
                out.push(queues[i][depth]);
                added = true;
            } else if (cursors[i] === depth) {
                out.push(queues[i][cursors[i]++]);
                added = true;
            } else if (cursors[i] > depth) {
                added = true;
            }
        }
        if (!added) break;
    }
    return out;
}

export function fileFirstRoundRobin(ranked, limit = Number.POSITIVE_INFINITY) {
    const cap = clampLimit(limit);
    if (cap === 0) return [];
    const grouped = new Map();
    for (const c of ranked) {
        const q = grouped.get(c.group);
        if (q) q.push(c.value);
        else grouped.set(c.group, [c.value]);
    }
    return drainByDepth([...grouped.values()], null, 0, [], cap);
}

export function roundRobinQueues(queues, limit = Number.POSITIVE_INFINITY) {
    const cap = clampLimit(limit);
    const nonEmpty = cap > 0 ? queues.filter((q) => q.length > 0) : [];
    if (!nonEmpty.length) return [];
    const topScore = typeof nonEmpty[0][0]?.score === "number" ? nonEmpty[0][0].score : null;
    if (topScore === null || topScore <= 0) return drainByDepth(nonEmpty, null, 0, [], cap);

    const cursors = nonEmpty.map(() => 0);
    const out = [];
    let nextLeader = 0;
    while (out.length < cap && nextLeader < nonEmpty.length) {
        if (nextLeader === 0) {
            out.push(nonEmpty[0][cursors[0]++]);
            nextLeader++;
            continue;
        }
        const leaderScore = nonEmpty[nextLeader][0]?.score ?? 0;
        let bestIdx = -1;
        let bestEff = -1;
        for (let i = 0; i < Math.min(3, nextLeader); i++) {
            const d = cursors[i];
            if (d < 1 || d > 3 || d >= nonEmpty[i].length) continue;
            const eff = (nonEmpty[i][d]?.score ?? 0) * (d === 1 ? 0.88 : d === 2 ? 0.78 : 0.70);
            if (eff >= topScore * 0.28 && eff > bestEff) {
                bestEff = eff;
                bestIdx = i;
            }
        }
        if (bestIdx >= 0 && bestEff >= leaderScore) {
            out.push(nonEmpty[bestIdx][cursors[bestIdx]++]);
        } else {
            out.push(nonEmpty[nextLeader][cursors[nextLeader]++]);
            nextLeader++;
        }
    }
    return drainByDepth(nonEmpty, cursors, 1, out, cap);
}
