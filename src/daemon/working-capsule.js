/**
 * What the sessions of each repository edited lately, and what those edits broke. `plexerd` keeps it in memory only,
 * to tell a session after a compaction, and to warn when two sessions edit the same code.
 */
import { resolve } from "node:path";
import { tryRealpath } from "../util/fs.js";
import { isTestPath } from "../util/paths.js";
import { normalizeRelFile } from "../util/spans.js";
import { truncateUtf8Bytes } from "../util/truncate.js";

const DEFAULT_MAX_REPOS = 8;
const DEFAULT_CAPSULE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_CAPSULE_MAX_BYTES = 1200;
const DEFAULT_CONFLICT_WINDOW_MS = 15 * 60 * 1000;

const IS_WIN32 = process.platform === "win32";
const MAX_EDITS_PER_REPO = 24;
const MAX_TOUCHES_PER_REPO = 128;
const MAX_SYMBOLS_PER_FILE = 12;
const MAX_ALERTS_PER_FILE = 8;
const MAX_CONFLICT_WARNING_BYTES = 280;

const SCRATCH_PATH_RE = /(?:^|\/)(?:testdata|fixtures?|__fixtures__|__mocks__|tmp|temp|scratch)\/|\.(?:tmp|bak|swp)$/i;
const CONE_RELATIONS = new Set([
    "calls",
    "imports",
    "reexports",
    "references",
    "instantiates",
    "extends",
    "implements",
    "overrides",
]);

const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function isTestOrScratchPath(relFile) {
    const norm = normalizeRelFile(relFile);
    if (!norm) return false;
    return isTestPath(norm) || SCRATCH_PATH_RE.test(norm);
}

const shortSymbolName = (name) => name.slice(name.lastIndexOf(".") + 1);

function inferPathFromGraphId(id) {
    if (typeof id !== "string" || !id) return "";
    const raw = id.startsWith("file:") ? id.slice(5) : id;
    const sepIdx = raw.indexOf("#") >= 0 ? raw.indexOf("#") : raw.indexOf("::");
    return normalizeRelFile(sepIdx > 0 ? raw.slice(0, sepIdx) : raw);
}

/**
 * The files one edge away from `relFile`, or from the given symbols in it if the graph knows them.
 * Maps each to the roles it plays: "caller", "callee" or both.
 */
function findNeighborFiles(graph, relFile, symbols) {
    const pathById = new Map();
    const fileIds = new Set();
    const symbolIds = new Set();
    for (const n of graph.nodes ?? []) {
        if (!n?.id) continue;
        const path = normalizeRelFile(n.path || inferPathFromGraphId(n.id));
        pathById.set(n.id, path);
        if (path !== relFile) continue;
        fileIds.add(n.id);
        const name = String(n.name || "").trim();
        if (n.kind !== "file" && [name, shortSymbolName(name), n.id].some((s) => symbols.has(s))) symbolIds.add(n.id);
    }
    const seedIds = symbolIds.size > 0 ? symbolIds : fileIds;
    const pathOf = (id) => pathById.get(id) ?? inferPathFromGraphId(id);
    const isSeed = (id) => (seedIds.size > 0 ? seedIds.has(id) : pathOf(id) === relFile);

    const neighbors = new Map();
    const addNeighbor = (id, role) => {
        const path = pathOf(id);
        if (!path || path === relFile) return;
        if (!neighbors.has(path)) neighbors.set(path, new Set());
        neighbors.get(path).add(role);
    };
    for (const e of graph.edges ?? []) {
        if (!e?.source || !e.target || (e.relation && !CONE_RELATIONS.has(e.relation))) continue;
        if (isSeed(e.target)) addNeighbor(e.source, "caller");
        if (isSeed(e.source)) addNeighbor(e.target, "callee");
    }
    return neighbors;
}

const RAW_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_HEX_ID_RE = /^[0-9a-f]{24,}$/i;

function formatSessionTag(sessionId) {
    const raw = String(sessionId ?? "").trim();
    if (!raw) return "other";
    if (RAW_UUID_RE.test(raw) || LONG_HEX_ID_RE.test(raw)) return `s:${raw.slice(0, 8)}`;
    return raw.length > 24 ? `${raw.slice(0, 20)}…` : raw;
}

export function formatConflictWarning({ direct = [], cone = [] } = {}, { includeCone = false } = {}) {
    const section = (label, items, describe) => {
        const extra = items.length > 3 ? ` +${items.length - 3} more` : "";
        return items.length > 0 && `${label}: ${items.slice(0, 3).map(describe).join(", ")}${extra}`;
    };
    const sections = [
        section("same file", direct, (d) => {
            const symbols = (d.overlapSymbols.length > 0 ? d.overlapSymbols : d.symbols).slice(0, 2);
            return `${formatSessionTag(d.sessionId)} on ${d.relFile}${symbols.length > 0 ? ` (${symbols.join(",")})` : ""}`;
        }),
        includeCone
            ? section("linked", cone, (c) => `${formatSessionTag(c.sessionId)} on ${c.relFile} (${c.direction})`)
            : false,
    ].filter(Boolean);
    if (sections.length === 0) return "";
    return truncateUtf8Bytes(
        `[plexer] other sessions are editing here: ${sections.join(" | ")}`,
        MAX_CONFLICT_WARNING_BYTES,
    );
}

const cleanInline = (s, maxLen = 160) => {
    const norm = String(s ?? "")
        .replace(/\s+/g, " ")
        .trim();
    return norm.length > maxLen ? `${norm.slice(0, maxLen - 1)}…` : norm;
};

const cleanList = (items, maxLen) => (items ?? []).map((item) => cleanInline(item, maxLen)).filter(Boolean);

const sortedUnique = (items, max) => [...new Set(items)].sort(cmpStr).slice(0, max);

function mergeSymbols(known, added) {
    const merged = new Set(known);
    for (const symbol of cleanList(added, 64)) {
        merged.add(symbol);
        if (merged.size >= MAX_SYMBOLS_PER_FILE) break;
    }
    return sortedUnique(merged, MAX_SYMBOLS_PER_FILE);
}

const normSessionId = (sid) => String(sid ?? "").trim() || null;

function canonicalRepoKey(absRoot) {
    const real = tryRealpath(absRoot) || resolve(absRoot);
    return IS_WIN32 ? real.toLowerCase() : real;
}

function dropOldest(map, maxEntries) {
    if (map.size <= maxEntries) return;
    let [oldestKey, oldest] = map.entries().next().value;
    for (const [key, entry] of map) {
        if (entry.ts < oldest.ts) [oldestKey, oldest] = [key, entry];
    }
    map.delete(oldestKey);
}

function formatAlerts(edits) {
    const alerts = edits.flatMap((e) => [
        ...e.contractBreaks.map((text) => `contract(${e.relFile}): ${text}`),
        ...e.driftLinks.map((text) => `drift(${e.relFile}): ${text}`),
    ]);
    return alerts.length > 0 && `alerts: ${alerts.slice(0, 6).join("; ")}`;
}

function formatEdits(edits) {
    const parts = edits
        .slice(0, 8)
        .map((e) => (e.symbols.length ? `${e.relFile} (${e.symbols.slice(0, 4).join(", ")})` : e.relFile));
    return parts.length > 0 && `edited: ${parts.join("; ")}`;
}

/** Adds each line that fits. Cuts a longer one short, or leaves it out if there is almost no room. */
function joinWithinBytes(header, lines, maxBytes) {
    let text = header;
    for (const line of lines) {
        const room = maxBytes - Buffer.byteLength(text) - 1;
        if (Buffer.byteLength(line) <= room || room >= 20) text += `\n${truncateUtf8Bytes(line, room)}`;
    }
    return text;
}

class WorkingCapsuleStore {
    #maxRepos;
    #ttlMs;
    #now;
    #repos = new Map(); // repo key -> { edits, touches }, least recently used first

    constructor({ maxRepos = DEFAULT_MAX_REPOS, ttlMs = DEFAULT_CAPSULE_TTL_MS, nowFn = Date.now } = {}) {
        this.#maxRepos = maxRepos;
        this.#ttlMs = ttlMs;
        this.#now = nowFn;
    }

    #touchRepo(absRoot, now) {
        const key = canonicalRepoKey(absRoot);
        let entry = this.#repos.get(key);
        if (!entry) {
            if (this.#repos.size >= this.#maxRepos) this.prune(now);
            if (this.#repos.size >= this.#maxRepos) this.#repos.delete(this.#repos.keys().next().value);
            entry = { edits: new Map(), touches: new Map() };
        }
        this.#repos.delete(key);
        this.#repos.set(key, entry);
        return entry;
    }

    #dropExpired(map, now) {
        for (const [key, item] of map) {
            if (now - item.ts > this.#ttlMs) map.delete(key);
        }
    }

    /** Forgets what is too old, and the repo itself if nothing is left. */
    #pruneRepo(key, now) {
        const entry = this.#repos.get(key);
        for (const map of [entry.edits, entry.touches]) this.#dropExpired(map, now);
        if (entry.edits.size + entry.touches.size === 0) this.#repos.delete(key);
    }

    prune(now = this.#now()) {
        const before = this.#repos.size;
        for (const key of this.#repos.keys()) this.#pruneRepo(key, now);
        return before - this.#repos.size;
    }

    #recordTouch(entry, sessionId, relFile, symbols, ts) {
        const key = `${sessionId}\0${relFile}`;
        const merged = mergeSymbols(entry.touches.get(key)?.symbols, symbols);
        entry.touches.set(key, { sessionId, relFile, symbols: merged, ts });
        dropOldest(entry.touches, MAX_TOUCHES_PER_REPO);
    }

    recordEdit(absRoot, { sessionId, relFile, symbols, contractBreaks, driftLinks, now = this.#now() }) {
        const file = normalizeRelFile(relFile);
        if (!file) return false;
        const entry = this.#touchRepo(absRoot, now);
        const { edits } = entry;
        const sid = normSessionId(sessionId);
        const merged = mergeSymbols(edits.get(file)?.symbols, symbols);
        edits.set(file, {
            relFile: file,
            symbols: merged,
            contractBreaks: sortedUnique(cleanList(contractBreaks, 120), MAX_ALERTS_PER_FILE),
            driftLinks: sortedUnique(cleanList(driftLinks, 120), MAX_ALERTS_PER_FILE),
            sessionId: sid,
            ts: now,
        });
        dropOldest(edits, MAX_EDITS_PER_REPO);
        if (sid) this.#recordTouch(entry, sid, file, merged, now);
        return true;
    }

    /** Other sessions in the same checkout/worktree that recently edited the same file (`direct`, or `cone` if opted in). */
    detectSessionConflicts(
        absRoot,
        {
            sessionId,
            relFile,
            symbols,
            graph,
            includeCone = false,
            windowMs = DEFAULT_CONFLICT_WINDOW_MS,
            now = this.#now(),
        },
    ) {
        const file = normalizeRelFile(relFile);
        const entry = this.#repos.get(canonicalRepoKey(absRoot));
        if (!file || !entry) return { direct: [], cone: [] };

        this.#dropExpired(entry.touches, now);
        const sid = normSessionId(sessionId);
        const others = [...entry.touches.values()]
            .filter((t) => now - t.ts <= windowMs && t.sessionId !== sid)
            .sort((a, b) => cmpStr(a.sessionId, b.sessionId) || cmpStr(a.relFile, b.relFile));
        const symbolSet = new Set(cleanList(symbols, 64));
        const direct = others
            .filter((t) => t.relFile === file)
            .map((t) => ({
                sessionId: t.sessionId,
                relFile: file,
                symbols: t.symbols,
                overlapSymbols: t.symbols.filter((s) => symbolSet.has(s)),
            }));
        if (!includeCone || !graph || direct.length === others.length) return { direct, cone: [] };

        const neighbors = findNeighborFiles(graph, file, symbolSet);
        const cone = others
            .filter((t) => neighbors.has(t.relFile))
            .map((t) => {
                const roles = [...neighbors.get(t.relFile)];
                return {
                    sessionId: t.sessionId,
                    relFile: t.relFile,
                    direction: roles.length > 1 ? "both" : roles[0],
                };
            });
        return { direct, cone };
    }

    /** Null if there is nothing to tell, or only what `forSessionId` did itself and has not lost to a compaction. */
    formatCapsule(
        absRoot,
        {
            forSessionId,
            postCompact = false,
            includeTests = false,
            maxBytes = DEFAULT_CAPSULE_MAX_BYTES,
            now = this.#now(),
        } = {},
    ) {
        const key = canonicalRepoKey(absRoot);
        const entry = this.#repos.get(key);
        if (!entry) return null;
        this.#pruneRepo(key, now);

        const edits = [...entry.edits.values()].sort((a, b) => cmpStr(a.relFile, b.relFile));
        const sid = normSessionId(forSessionId);
        if (edits.length === 0 || (!postCompact && sid && edits.every((e) => e.sessionId === sid))) return null;

        const shown = edits.filter((e) => includeTests || !isTestOrScratchPath(e.relFile));
        const lines = [formatAlerts(edits), formatEdits(shown.length > 0 ? shown : edits)];
        const header = "[plexer] recent edits";
        const text = joinWithinBytes(header, lines.filter(Boolean), maxBytes);
        return text === header ? null : text;
    }

    clear() {
        this.#repos.clear();
    }

    getStats() {
        return { repos: this.#repos.size };
    }

    // Callers get the store passed in and do not import this file.
    formatConflictWarning(conflicts, opts) {
        return formatConflictWarning(conflicts, opts);
    }
}

export const createWorkingCapsuleStore = (options) => new WorkingCapsuleStore(options);
