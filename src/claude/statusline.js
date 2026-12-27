import { renderStatusline, renderSubagent } from "../hooks/format.js";
import { readWiring } from "../context/graph-store.js";
import { contextDirFor } from "../context/node-file.js";
import { nearestPlexerRoot } from "../graph/root.js";
import { openSqliteStore, readGraphCountsFromSqlite, readGraphMetaFromSqlite } from "../storage/sqlite-store.js";
import { readStats, readSession, emptyStats, computeStats, readStdin, projectDir } from "../util/state.js";

function resolveStats(dir) {
    const cached = readStats(dir);
    if (cached && cached.nodeCount > 0) return cached;
    const store = openSqliteStore(contextDirFor(dir), { create: false, readOnly: true });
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
    return wiring ? { ...emptyStats(), ...(cached ?? {}), ...computeStats(wiring) } : (cached ?? null);
}

export function main() {
    const input = readStdin();
    const rawDir = projectDir(input);
    const dir = nearestPlexerRoot(rawDir)?.root ?? rawDir;
    const agent = input?.agent?.name;
    if (agent) {
        process.stdout.write(renderSubagent(agent, readSession(dir, input.session_id || "default")));
        return;
    }
    const raw = input?.context_window?.used_percentage;
    const usedPct = typeof raw === "number" ? Math.round(raw) : null;
    const u = input?.context_window?.current_usage;
    const tokenKeys = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];
    const hasUsage = u && tokenKeys.some((k) => typeof u[k] === "number");
    const ctxTokens = hasUsage ? tokenKeys.reduce((s, k) => s + (Number(u[k]) || 0), 0) : null;
    process.stdout.write(renderStatusline(resolveStats(dir), { usedPct, ctxTokens }).join("\n"));
}
