import { renderStatusline, renderSubagent } from './format.js';
import { contextDirFor } from '../context/node-file.js';
import { nearestPlexerRoot } from '../graph/root.js';
import { openSqliteStore, readGraphCountsFromSqlite, readGraphMetaFromSqlite } from '../storage/sqlite-store.js';
import {
    readStats,
    readSession,
    emptyStats,
    readWiring,
    computeStats,
    readStdin,
    projectDir,
} from '../util/state.js';
/**
 * The statusline's fast path is the hook-maintained cache (plexer/.cache/stats.json).
 * When it's absent — a fresh checkout, or a plain `plexer build` that doesn't write the
 * cache — fall back to reading the canonical SQLite graph (or wiring.json) so the bar
 * reflects reality immediately instead of showing "not built". Still a pure read (no
 * subprocess): the cache is preferred because it carries live dirty/stale state.
 */
export function resolveStats(dir) {
    const cached = readStats(dir);
    if (cached && cached.nodeCount > 0)
        return cached;
    const outDir = contextDirFor(dir);
    const store = openSqliteStore(outDir, { create: false, readOnly: true });
    if (store) {
        const meta = readGraphMetaFromSqlite(store);
        if (meta) {
            const counts = readGraphCountsFromSqlite(store);
            return {
                ...emptyStats(),
                ...(cached ?? {}),
                nodeCount: counts.nodeCount,
                edgeCount: counts.edgeCount,
                languages: Array.isArray(meta.languages) ? meta.languages : [],
                totalCount: counts.nodeCount,
            };
        }
    }
    const wiring = readWiring(dir);
    if (wiring)
        return { ...emptyStats(), ...(cached ?? {}), ...computeStats(wiring) };
    return cached ?? null;
}
export function main() {
    const input = readStdin();
    const rawDir = projectDir(input);
    const dir = nearestPlexerRoot(rawDir)?.root ?? rawDir;
    const agent = input?.agent?.name;
    if (agent) {
        const session = readSession(dir, input.session_id || 'default');
        process.stdout.write(renderSubagent(agent, session));
        return;
    }
    const stats = resolveStats(dir);
    const raw = input?.context_window?.used_percentage;
    const usedPct = typeof raw === 'number' ? Math.round(raw) : null;
    const usage = input?.context_window?.current_usage;
    const hasUsage = usage && (
        typeof usage.input_tokens === 'number'
        || typeof usage.cache_read_input_tokens === 'number'
        || typeof usage.cache_creation_input_tokens === 'number'
    );
    const ctxTokens = hasUsage
        ? (Number(usage.input_tokens) || 0)
            + (Number(usage.cache_read_input_tokens) || 0)
            + (Number(usage.cache_creation_input_tokens) || 0)
        : null;
    process.stdout.write(renderStatusline(stats, { usedPct, ctxTokens }).join('\n'));
}
