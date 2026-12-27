/**
 * RAM-only, repo-scoped working-set capsule store for `plexerd`.
 *
 * Tracks live edited files/symbols, unresolved test/build failures, contract
 * breaks, drift links, and hot read files strictly partitioned by canonical
 * repository realpath. Never persists to disk; bounded by LRU repo cap and TTL.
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
const MAX_READS_PER_REPO = 32;
const MAX_TOUCHES_PER_REPO = 128;
const MAX_SYMBOLS_PER_FILE = 12;
const MAX_ALERTS_PER_FILE = 8;
const MAX_FRAMES = 6;
const MAX_SPANS_PER_READ = 4;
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

function compareSpanLabels(a, b) {
    const parse = (s) => {
        const m = /^L?(\d+)(?:-L?(\d+))?/.exec(String(s ?? ""));
        return m ? [Number(m[1]), m[2] ? Number(m[2]) : Number(m[1])] : null;
    };
    const pa = parse(a),
        pb = parse(b);
    if (pa && pb) return pa[0] - pb[0] || pa[1] - pb[1] || cmpStr(a, b);
    if (pa) return -1;
    if (pb) return 1;
    return cmpStr(a, b);
}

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

export function formatConflictWarning({ direct, cone }) {
    const section = (label, items, describe) => {
        const extra = items.length > 3 ? ` +${items.length - 3} more` : "";
        return items.length > 0 && `${label}: ${items.slice(0, 3).map(describe).join(", ")}${extra}`;
    };
    const sections = [
        section("direct", direct, (d) => {
            const symbols = (d.overlapSymbols.length > 0 ? d.overlapSymbols : d.symbols).slice(0, 2);
            return `${d.sessionId} on ${d.relFile}${symbols.length > 0 ? ` (${symbols.join(",")})` : ""}`;
        }),
        section("1-hop", cone, (c) => `${c.sessionId} on ${c.relFile} (${c.direction})`),
    ].filter(Boolean);
    if (sections.length === 0) return "";
    return truncateUtf8Bytes(`[plexer swarm-radar] ${sections.join(" | ")}`, MAX_CONFLICT_WARNING_BYTES);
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
    const key = tryRealpath(absRoot) || resolve(absRoot);
    return IS_WIN32 ? key.toLowerCase() : key;
}

function dropOldest(map, maxEntries) {
    if (map.size <= maxEntries) return;
    let [oldestKey, oldest] = map.entries().next().value;
    for (const [key, entry] of map) {
        if (entry.ts < oldest.ts) [oldestKey, oldest] = [key, entry];
    }
    map.delete(oldestKey);
}

function formatFailure({ cmd, summary, frames }) {
    const where = frames.length ? ` [${frames.slice(0, 3).join(" | ")}]` : "";
    return `fail: ${[cmd, summary].filter(Boolean).join(" — ")}${where}`;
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

function formatHotFiles(edits, reads) {
    const spanByFile = new Map(edits.map((e) => [e.relFile, ""]));
    for (const r of reads) spanByFile.set(r.relFile, [...r.spans].sort(compareSpanLabels)[0] ?? "");
    const parts = [...spanByFile]
        .sort(([a], [b]) => cmpStr(a, b))
        .slice(0, 6)
        .map(([file, span]) => (span ? `${file}:${span}` : file));
    return parts.length > 0 && `hot: ${parts.join(", ")}`;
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
    #repos = new Map(); // repo key -> { edits, reads, touches, failure }, least recently used first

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
            entry = { edits: new Map(), reads: new Map(), touches: new Map(), failure: null };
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
        for (const map of [entry.edits, entry.reads, entry.touches]) this.#dropExpired(map, now);
        if (entry.failure && now - entry.failure.ts > this.#ttlMs) entry.failure = null;
        this.#forgetIfEmpty(key, entry);
    }

    #forgetIfEmpty(key, { edits, reads, touches, failure }) {
        if (edits.size + reads.size + touches.size === 0 && !failure) this.#repos.delete(key);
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

    recordSessionTouch(absRoot, { sessionId, relFile, symbols, now = this.#now() }) {
        const sid = normSessionId(sessionId);
        const file = normalizeRelFile(relFile);
        if (!sid || !file) return false;
        this.#recordTouch(this.#touchRepo(absRoot, now), sid, file, symbols, now);
        return true;
    }

    /** Other sessions that recently edited the same file (`direct`) or a file one graph edge away (`cone`). */
    detectSessionConflicts(
        absRoot,
        { sessionId, relFile, symbols, graph, windowMs = DEFAULT_CONFLICT_WINDOW_MS, now = this.#now() },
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
        if (!graph || direct.length === others.length) return { direct, cone: [] };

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

    recordFailure(absRoot, { sessionId, cmd, summary, frames, now = this.#now() }) {
        const failure = {
            cmd: cleanInline(cmd, 120),
            summary: cleanInline(summary, 200),
            frames: cleanList(frames, 120).slice(0, MAX_FRAMES),
            sessionId: normSessionId(sessionId),
            ts: now,
        };
        if (!failure.cmd && !failure.summary) return false;
        this.#touchRepo(absRoot, now).failure = failure;
        return true;
    }

    recordRead(absRoot, { sessionId, relFile, span, now = this.#now() }) {
        const file = normalizeRelFile(relFile);
        if (!file) return false;
        const { reads } = this.#touchRepo(absRoot, now);
        const cleanSpan = cleanInline(span, 40);
        let spans = reads.get(file)?.spans ?? [];
        if (cleanSpan) spans = [...spans.filter((s) => s !== cleanSpan), cleanSpan].slice(-MAX_SPANS_PER_READ);
        reads.set(file, { relFile: file, spans, sessionId: normSessionId(sessionId), ts: now });
        dropOldest(reads, MAX_READS_PER_REPO);
        return true;
    }

    clearFailures(absRoot) {
        const key = canonicalRepoKey(absRoot);
        const entry = this.#repos.get(key);
        if (!entry?.failure) return false;
        entry.failure = null;
        this.#forgetIfEmpty(key, entry);
        return true;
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

        const { failure } = entry;
        const edits = [...entry.edits.values()].sort((a, b) => cmpStr(a.relFile, b.relFile));
        const reads = [...entry.reads.values()];
        const known = [...edits, ...reads, ...(failure ? [failure] : [])];
        const sid = normSessionId(forSessionId);
        if (known.length === 0 || (!postCompact && sid && known.every((item) => item.sessionId === sid))) return null;

        const isShown = (item) => includeTests || !isTestOrScratchPath(item.relFile);
        const prodEdits = edits.filter(isShown);
        const prodReads = reads.filter(isShown);
        const shownEdits = prodEdits.length > 0 ? prodEdits : edits;
        const shownReads = prodReads.length > 0 || prodEdits.length > 0 ? prodReads : reads;
        const lines = [
            failure && formatFailure(failure),
            formatAlerts(edits),
            formatEdits(shownEdits),
            formatHotFiles(shownEdits, shownReads),
        ];
        const header = "[plexer capsule]";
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
    formatConflictWarning(conflicts) {
        return formatConflictWarning(conflicts);
    }
}

export const createWorkingCapsuleStore = (options) => new WorkingCapsuleStore(options);
