/** Brings the index up to date before a prompt is answered from it. */
import { existsSync } from "node:fs";
import { invalidateGraphCaches } from "../../context/graph-store.js";
import { envTruthy, wiringPath } from "../../context/node-file.js";
import { driftCount, hasIncompatibleExtractor, isClean, probeDrift } from "../../graph/fingerprint.js";
import { ensureFreshGraph } from "../../graph/refresh.js";
import { hasPlexerIndex, isAutoBuildableRepo } from "../../graph/root.js";
import { sqliteHasGraph } from "../../storage/sqlite-store.js";
import { contextDirFor } from "../../util/paths.js";
import { escapeRegExp } from "../../util/spans.js";
import { hooksAreOff } from "../agy-context.js";
import { triggerBackgroundSync } from "../engine/post-tool/edit-blast.js";

/** How long a prompt waits for a small refresh: with one repository, with several, and when it names a changed file. */
const WAIT_MS = 750,
    WAIT_EACH_MS = 250,
    WAIT_NAMED_MS = 2500;
/** With more changed files than this, the refresh runs in the background. */
const MAX_CHANGED = 3,
    MAX_CHANGED_NAMED = 50;

export const hasIndex = (outDir) => sqliteHasGraph(outDir) || existsSync(wiringPath(outDir));

/** Whether a repository can have an index: it has one now, had one before, or may be indexed without asking. */
export const isIndexable = (dir) => existsSync(contextDirFor(dir)) || hasPlexerIndex(dir) || isAutoBuildableRepo(dir);

function promptMentionsDriftedFile(prompt, drift) {
    if (typeof prompt !== "string" || !prompt.trim() || !drift) return false;
    for (const raw of [...(drift.changed ?? []), ...(drift.added ?? [])]) {
        const rel = String(raw ?? "")
            .replace(/\\/g, "/")
            .replace(/^\.\//, "");
        if (!rel) continue;
        if (prompt.includes(rel)) return true;
        const base = rel.slice(rel.lastIndexOf("/") + 1);
        if (
            base.includes(".") &&
            new RegExp(`(?:^|[\\s\`'"(\\[/])${escapeRegExp(base)}(?:$|[\\s\`'")\\]:,;.?!])`).test(prompt)
        )
            return true;
    }
    return false;
}

function verifiedAfterRefresh(result, wsDir, outDir, opts) {
    if (result?.refreshed) return true;
    if (result?.refreshed !== false || result.note || result.drift || result.timedOut || envTruthy("PLEXER_NO_REFRESH"))
        return false;
    // Another writer may have finished between the initial probe and the lock.
    // Drop cached graph data and verify against disk before using its result.
    if (typeof opts.onGraphRefreshed === "function") opts.onGraphRefreshed(wsDir);
    else invalidateGraphCaches(outDir);
    if (!hasIndex(outDir)) return false;
    const current = probeDrift(wsDir, outDir);
    return current != null && isClean(current);
}

/** @returns {Promise<Set<string>>} The repositories whose index matches the files on disk. */
export async function refreshWorkspaceDirs(workspaceDirs, opts = {}) {
    const verified = new Set();
    const budgetMs = opts.inlineRefreshBudgetMs ?? (workspaceDirs.length === 1 ? WAIT_MS : WAIT_EACH_MS);
    const scheduleBg = (wsDir) =>
        typeof opts.scheduleRefresh === "function" ? opts.scheduleRefresh(wsDir) : triggerBackgroundSync(wsDir);
    for (const wsDir of workspaceDirs) {
        if (hooksAreOff(opts.envFlags)) continue;
        const outDir = contextDirFor(wsDir);
        if (!isIndexable(wsDir)) continue;
        const refresh = () => ensureFreshGraph(wsDir, { coldBuild: opts.coldBuild });
        const executeLocked = () =>
            typeof opts.withRepoLock === "function" ? opts.withRepoLock(wsDir, refresh) : refresh();
        // Session start only has to begin a full build. The first prompt waits for it.
        const startColdBuild = () => {
            Promise.resolve()
                .then(executeLocked)
                .then((fresh) => {
                    if (fresh?.refreshed) opts.onGraphRefreshed?.(wsDir);
                })
                .catch((err) => {
                    if (process.env.PLEXER_DEBUG) console.error(`[plexer] full build failed (${err?.message ?? err})`);
                });
        };
        try {
            if (!hasIndex(outDir)) {
                if (opts.detachColdBuild) {
                    startColdBuild();
                    continue;
                }
                const fresh = await executeLocked();
                if (verifiedAfterRefresh(fresh, wsDir, outDir, opts)) verified.add(wsDir);
                if (fresh?.refreshed && typeof opts.onGraphRefreshed === "function") opts.onGraphRefreshed(wsDir);
                continue;
            }
            const drift =
                typeof opts.probeDrift === "function" ? opts.probeDrift(wsDir, outDir) : probeDrift(wsDir, outDir);
            const namedDrifted = promptMentionsDriftedFile(opts.prompt, drift);
            // A single-root upgrade needs a cold build. Bound it like a named
            // change and avoid multiplying the wait across a workspace.
            const upgrade = drift === null && workspaceDirs.length === 1 && hasIncompatibleExtractor(outDir);
            // An upgrade build that is already running is worth the same bounded wait.
            if (
                !namedDrifted &&
                !upgrade &&
                typeof opts.hasInFlightRefresh === "function" &&
                opts.hasInFlightRefresh(wsDir)
            )
                continue;
            if (upgrade && opts.detachColdBuild) {
                startColdBuild();
                continue;
            }
            if (drift === null ? !upgrade : driftCount(drift) > (namedDrifted ? MAX_CHANGED_NAMED : MAX_CHANGED)) {
                scheduleBg(wsDir);
                continue;
            }
            if (drift && isClean(drift)) {
                verified.add(wsDir);
                continue;
            }
            const waitMs =
                namedDrifted || (upgrade && opts.inlineRefreshBudgetMs == null)
                    ? (opts.namedDriftBudgetMs ?? Math.max(budgetMs, WAIT_NAMED_MS))
                    : budgetMs;
            let timer = null;
            // Reuse this synchronous probe only when nothing can yield before
            // lock acquisition. The graph lock re-probes after any wait.
            const refreshPromise =
                opts.withRepoLock || opts.probeDrift || opts.hasInFlightRefresh
                    ? Promise.resolve().then(executeLocked)
                    : ensureFreshGraph(wsDir, { probeDrift: () => drift });
            refreshPromise
                .then((fresh) => {
                    if (fresh?.refreshed && typeof opts.onGraphRefreshed === "function") opts.onGraphRefreshed(wsDir);
                })
                .catch((err) => {
                    if (process.env.PLEXER_DEBUG)
                        console.error(`[plexer] inline refresh failed (${err?.message ?? err})`);
                });
            const winner = await Promise.race([
                refreshPromise,
                new Promise((res) => {
                    timer = setTimeout(() => res({ timedOut: true }), waitMs);
                }),
            ]);
            if (timer) clearTimeout(timer);
            if (verifiedAfterRefresh(winner, wsDir, outDir, opts)) verified.add(wsDir);
            if (winner?.timedOut && typeof opts.scheduleRefresh !== "function") triggerBackgroundSync(wsDir);
        } catch (err) {
            if (process.env.PLEXER_DEBUG) console.error(`[plexer] drift refresh failed (${err?.message ?? err})`);
        }
    }
    return verified;
}
