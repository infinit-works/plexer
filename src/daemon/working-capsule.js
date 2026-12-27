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

function shortSymbolName(name) {
    const s = String(name || "").trim();
    if (!s) return "";
    const dot = s.lastIndexOf(".");
    return dot >= 0 ? s.slice(dot + 1) : s;
}

function inferPathFromGraphId(id) {
    if (typeof id !== "string" || !id) return "";
    const raw = id.startsWith("file:") ? id.slice(5) : id;
    const sepIdx = raw.indexOf("#") >= 0 ? raw.indexOf("#") : raw.indexOf("::");
    return normalizeRelFile(sepIdx > 0 ? raw.slice(0, sepIdx) : raw);
}

function buildOneHopNeighbors(graph, relFile, mySymSet) {
    const neighbors = new Map();
    if (!graph || (!Array.isArray(graph.nodes) && !Array.isArray(graph.edges))) return neighbors;
    const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
    const edges = Array.isArray(graph.edges) ? graph.edges : [];
    const nodeById = new Map();
    const fileNodeIds = new Set();
    const matchedSymNodeIds = new Set();

    for (const n of nodes) {
        if (!n || !n.id) continue;
        nodeById.set(n.id, n);
        const p = normalizeRelFile(n.path || inferPathFromGraphId(n.id));
        if (p !== relFile) continue;
        fileNodeIds.add(n.id);
        if (mySymSet.size > 0 && n.kind !== "file") {
            const name = String(n.name || "");
            const short = shortSymbolName(name);
            if (mySymSet.has(name) || mySymSet.has(short) || mySymSet.has(n.id)) {
                matchedSymNodeIds.add(n.id);
            }
        }
    }

    const seedIds = matchedSymNodeIds.size > 0 ? matchedSymNodeIds : fileNodeIds;
    const resolveEndpoint = (id) => {
        const node = nodeById.get(id);
        const path = normalizeRelFile(node?.path || inferPathFromGraphId(id));
        const sym = node && node.kind !== "file" ? shortSymbolName(node.name) : "";
        return { path, sym };
    };
    const recordNeighbor = (nPath, nSym, direction, relation) => {
        if (!nPath || nPath === relFile) return;
        let slot = neighbors.get(nPath);
        if (!slot) {
            slot = { file: nPath, symbols: new Set(), directions: new Set(), relations: new Set() };
            neighbors.set(nPath, slot);
        }
        if (nSym) slot.symbols.add(nSym);
        slot.directions.add(direction);
        if (relation) slot.relations.add(relation);
    };

    for (const e of edges) {
        if (!e || !e.source || !e.target) continue;
        if (e.relation && !CONE_RELATIONS.has(e.relation)) continue;
        const src = resolveEndpoint(e.source);
        const tgt = resolveEndpoint(e.target);
        const srcIsSeed = seedIds.size > 0 ? seedIds.has(e.source) : src.path === relFile;
        const tgtIsSeed = seedIds.size > 0 ? seedIds.has(e.target) : tgt.path === relFile;
        if (tgtIsSeed && src.path && src.path !== relFile) {
            recordNeighbor(src.path, src.sym, "caller", e.relation || "calls");
        }
        if (srcIsSeed && tgt.path && tgt.path !== relFile) {
            recordNeighbor(tgt.path, tgt.sym, "callee", e.relation || "calls");
        }
    }
    return neighbors;
}

export function formatConflictWarning(conflicts) {
    if (!conflicts || typeof conflicts !== "object") return "";
    const direct = Array.isArray(conflicts.direct) ? conflicts.direct : [];
    const cone = Array.isArray(conflicts.cone) ? conflicts.cone : [];
    if (direct.length === 0 && cone.length === 0) return "";

    const sections = [];
    if (direct.length > 0) {
        const shown = direct.slice(0, 3).map((d) => {
            const syms =
                Array.isArray(d.overlapSymbols) && d.overlapSymbols.length > 0
                    ? d.overlapSymbols
                    : Array.isArray(d.symbols)
                      ? d.symbols
                      : [];
            const symPart = syms.length > 0 ? ` (${syms.slice(0, 2).join(",")})` : "";
            return `${d.sessionId} on ${d.relFile}${symPart}`;
        });
        const extra = direct.length > 3 ? ` +${direct.length - 3} more` : "";
        sections.push(`direct: ${shown.join(", ")}${extra}`);
    }
    if (cone.length > 0) {
        const shown = cone.slice(0, 3).map((c) => {
            const dir = c.direction || (Array.isArray(c.directions) ? c.directions.join("/") : "neighbor");
            return `${c.sessionId} on ${c.relFile} (${dir})`;
        });
        const extra = cone.length > 3 ? ` +${cone.length - 3} more` : "";
        sections.push(`1-hop: ${shown.join(", ")}${extra}`);
    }
    return truncateUtf8(`[plexer swarm-radar] ${sections.join(" | ")}`, MAX_CONFLICT_WARNING_BYTES);
}

const cleanInline = (s, maxLen = 160) => {
    const norm = String(s ?? "")
        .replace(/\s+/g, " ")
        .trim();
    return norm.length > maxLen ? `${norm.slice(0, maxLen - 1)}…` : norm;
};

const normSessionId = (sid) => (sid == null || String(sid).trim() === "" ? null : String(sid).trim());

function canonicalRepoKey(absRoot) {
    if (!absRoot || typeof absRoot !== "string") return null;
    const key = tryRealpath(absRoot) || resolve(absRoot);
    return IS_WIN32 ? key.toLowerCase() : key;
}

function truncateUtf8(text, maxBytes) {
    if (maxBytes <= 0) return "";
    if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
    if (maxBytes <= Buffer.byteLength("…", "utf8")) return "";
    return truncateUtf8Bytes(text, maxBytes, "…");
}

function evictOldestMapEntry(map, maxEntries) {
    while (map.size > maxEntries) {
        let oldestKey = null;
        let oldestTs = Infinity;
        for (const [k, v] of map) {
            if (v.ts < oldestTs) {
                oldestTs = v.ts;
                oldestKey = k;
            }
        }
        if (oldestKey === null) break;
        map.delete(oldestKey);
    }
}

function appendBoundedLine(lines, usedBytes, line, maxBytes) {
    const sepBytes = lines.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (usedBytes + sepBytes + lineBytes <= maxBytes) {
        lines.push(line);
        return usedBytes + sepBytes + lineBytes;
    }
    const avail = maxBytes - usedBytes - sepBytes;
    if (avail < 20) return usedBytes;
    const clipped = truncateUtf8(line, avail);
    if (!clipped) return usedBytes;
    lines.push(clipped);
    return usedBytes + sepBytes + Buffer.byteLength(clipped, "utf8");
}

export function createWorkingCapsuleStore({
    maxRepos = DEFAULT_MAX_REPOS,
    ttlMs = DEFAULT_CAPSULE_TTL_MS,
    nowFn = Date.now,
} = {}) {
    const repoCap = Number.isInteger(maxRepos) && maxRepos > 0 ? maxRepos : DEFAULT_MAX_REPOS;
    const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_CAPSULE_TTL_MS;
    const getNow = typeof nowFn === "function" ? nowFn : Date.now;
    const repos = new Map();

    function touchRepo(key, now) {
        let entry = repos.get(key);
        if (entry) {
            repos.delete(key);
            entry.updatedAt = now;
            repos.set(key, entry);
            return entry;
        }
        if (repos.size >= repoCap) prune(now);
        while (repos.size >= repoCap) {
            const oldest = repos.keys().next().value;
            if (oldest === undefined) break;
            repos.delete(oldest);
        }
        entry = { root: key, updatedAt: now, edits: new Map(), reads: new Map(), touches: new Map(), failure: null };
        repos.set(key, entry);
        return entry;
    }

    function pruneEntry(key, entry, now) {
        for (const [f, e] of entry.edits) {
            if (now - e.ts > ttl) entry.edits.delete(f);
        }
        for (const [f, r] of entry.reads) {
            if (now - r.ts > ttl) entry.reads.delete(f);
        }
        for (const [tk, t] of entry.touches) {
            if (now - t.ts > ttl) entry.touches.delete(tk);
        }
        if (entry.failure && now - entry.failure.ts > ttl) {
            entry.failure = null;
        }
        if (
            (entry.edits.size === 0 && entry.reads.size === 0 && entry.touches.size === 0 && !entry.failure) ||
            now - entry.updatedAt > ttl
        ) {
            repos.delete(key);
            return false;
        }
        return true;
    }

    function upsertSessionTouch(entry, sid, file, symbols, ts) {
        if (!sid || !file) return;
        const touchKey = `${sid}\0${file}`;
        const prev = entry.touches.get(touchKey);
        const symSet = new Set(prev?.symbols ?? []);
        for (const s of Array.isArray(symbols) ? symbols : []) {
            const c = cleanInline(s, 64);
            if (c) symSet.add(c);
            if (symSet.size >= MAX_SYMBOLS_PER_FILE) break;
        }
        entry.touches.set(touchKey, {
            sessionId: sid,
            relFile: file,
            symbols: [...symSet].sort(cmpStr).slice(0, MAX_SYMBOLS_PER_FILE),
            ts,
        });
        evictOldestMapEntry(entry.touches, MAX_TOUCHES_PER_REPO);
    }

    function prune(now = getNow()) {
        let removed = 0;
        for (const [key, entry] of [...repos.entries()]) {
            if (!pruneEntry(key, entry, now)) removed++;
        }
        return removed;
    }

    function recordEdit(
        absRoot,
        { sessionId = null, relFile = "", symbols = [], contractBreaks = [], driftLinks = [], now = undefined } = {},
    ) {
        const key = canonicalRepoKey(absRoot);
        const file = normalizeRelFile(relFile);
        if (!key || !file) return false;
        const ts = Number.isFinite(now) ? now : getNow();
        const entry = touchRepo(key, ts);
        const sid = normSessionId(sessionId);
        const prev = entry.edits.get(file);
        const symSet = new Set(prev?.symbols ?? []);
        for (const s of Array.isArray(symbols) ? symbols : []) {
            const c = cleanInline(s, 64);
            if (c) symSet.add(c);
            if (symSet.size >= MAX_SYMBOLS_PER_FILE) break;
        }
        const breaks = [
            ...new Set(
                (Array.isArray(contractBreaks) ? contractBreaks : []).map((x) => cleanInline(x, 120)).filter(Boolean),
            ),
        ]
            .sort(cmpStr)
            .slice(0, MAX_ALERTS_PER_FILE);
        const drifts = [
            ...new Set((Array.isArray(driftLinks) ? driftLinks : []).map((x) => cleanInline(x, 120)).filter(Boolean)),
        ]
            .sort(cmpStr)
            .slice(0, MAX_ALERTS_PER_FILE);
        const sortedSyms = [...symSet].sort(cmpStr).slice(0, MAX_SYMBOLS_PER_FILE);
        entry.edits.set(file, {
            relFile: file,
            symbols: sortedSyms,
            contractBreaks: breaks,
            driftLinks: drifts,
            sessionId: sid,
            ts,
            count: (prev?.count ?? 0) + 1,
        });
        evictOldestMapEntry(entry.edits, MAX_EDITS_PER_REPO);
        if (sid) upsertSessionTouch(entry, sid, file, sortedSyms, ts);
        return true;
    }

    function recordSessionTouch(absRoot, { sessionId = null, relFile = "", symbols = [], now = undefined } = {}) {
        const key = canonicalRepoKey(absRoot);
        const sid = normSessionId(sessionId);
        const file = normalizeRelFile(relFile);
        if (!key || !sid || !file) return false;
        const ts = Number.isFinite(now) ? now : getNow();
        const entry = touchRepo(key, ts);
        upsertSessionTouch(entry, sid, file, symbols, ts);
        return true;
    }

    function detectSessionConflicts(
        absRoot,
        {
            sessionId = null,
            relFile = "",
            symbols = [],
            graph = null,
            windowMs = DEFAULT_CONFLICT_WINDOW_MS,
            now = undefined,
        } = {},
    ) {
        const empty = { direct: [], cone: [] };
        const key = canonicalRepoKey(absRoot);
        const file = normalizeRelFile(relFile);
        if (!key || !file) return empty;
        const entry = repos.get(key);
        if (!entry || entry.touches.size === 0) return empty;

        const ts = Number.isFinite(now) ? now : getNow();
        const win = Number.isFinite(windowMs) && windowMs >= 0 ? windowMs : DEFAULT_CONFLICT_WINDOW_MS;
        const mySid = normSessionId(sessionId);
        const mySymSet = new Set(
            (Array.isArray(symbols) ? symbols : []).map((s) => cleanInline(s, 64)).filter(Boolean),
        );

        const activeOtherTouches = [];
        for (const [tk, t] of entry.touches) {
            const age = ts - t.ts;
            if (age > ttl) {
                entry.touches.delete(tk);
                continue;
            }
            if (age > win) continue;
            if (mySid && t.sessionId === mySid) continue;
            activeOtherTouches.push(t);
        }
        if (activeOtherTouches.length === 0) return empty;

        const direct = [];
        for (const t of activeOtherTouches) {
            if (t.relFile !== file) continue;
            direct.push({
                sessionId: t.sessionId,
                relFile: t.relFile,
                symbols: [...t.symbols],
                overlapSymbols: mySymSet.size > 0 ? t.symbols.filter((s) => mySymSet.has(s)) : [],
                lastTouchMs: t.ts,
            });
        }
        direct.sort((a, b) => cmpStr(a.sessionId, b.sessionId) || cmpStr(a.relFile, b.relFile));

        const cone = [];
        if (graph) {
            const neighborMap = buildOneHopNeighbors(graph, file, mySymSet);
            if (neighborMap.size > 0) {
                for (const t of activeOtherTouches) {
                    if (t.relFile === file) continue;
                    const info = neighborMap.get(t.relFile);
                    if (!info) continue;
                    const directions = [...info.directions].sort(cmpStr);
                    const relations = [...info.relations].sort(cmpStr);
                    const neighborSyms = [...info.symbols].sort(cmpStr);
                    const matchedSymbols = t.symbols.filter((s) => info.symbols.has(s));
                    cone.push({
                        sessionId: t.sessionId,
                        relFile: t.relFile,
                        symbols: [...t.symbols],
                        neighborSymbols: neighborSyms,
                        matchedSymbols,
                        direction: directions.length > 1 ? "both" : directions[0] || "neighbor",
                        directions,
                        relations,
                        lastTouchMs: t.ts,
                    });
                }
                cone.sort((a, b) => cmpStr(a.sessionId, b.sessionId) || cmpStr(a.relFile, b.relFile));
            }
        }
        return { direct, cone };
    }

    function recordFailure(absRoot, { sessionId = null, cmd = "", summary = "", frames = [], now = undefined } = {}) {
        const key = canonicalRepoKey(absRoot);
        const cleanCmd = cleanInline(cmd, 120);
        const cleanSummary = cleanInline(summary, 200);
        if (!key || (!cleanCmd && !cleanSummary)) return false;
        const ts = Number.isFinite(now) ? now : getNow();
        const entry = touchRepo(key, ts);
        entry.failure = {
            cmd: cleanCmd,
            summary: cleanSummary,
            frames: (Array.isArray(frames) ? frames : [])
                .map((f) => cleanInline(f, 120))
                .filter(Boolean)
                .slice(0, MAX_FRAMES),
            sessionId: normSessionId(sessionId),
            ts,
        };
        return true;
    }

    function recordRead(absRoot, { sessionId = null, relFile = "", span = "", now = undefined } = {}) {
        const key = canonicalRepoKey(absRoot);
        const file = normalizeRelFile(relFile);
        if (!key || !file) return false;
        const ts = Number.isFinite(now) ? now : getNow();
        const entry = touchRepo(key, ts);
        const prev = entry.reads.get(file);
        const spans = prev ? [...prev.spans] : [];
        const cleanSpan = cleanInline(span, 40);
        if (cleanSpan) {
            const idx = spans.indexOf(cleanSpan);
            if (idx >= 0) spans.splice(idx, 1);
            spans.push(cleanSpan);
            while (spans.length > MAX_SPANS_PER_READ) spans.shift();
        }
        entry.reads.set(file, {
            relFile: file,
            spans,
            sessionId: normSessionId(sessionId),
            ts,
            count: (prev?.count ?? 0) + 1,
        });
        evictOldestMapEntry(entry.reads, MAX_READS_PER_REPO);
        return true;
    }

    function clearFailures(absRoot) {
        const key = canonicalRepoKey(absRoot);
        if (!key) return false;
        const entry = repos.get(key);
        if (!entry || !entry.failure) return false;
        entry.failure = null;
        if (entry.edits.size === 0 && entry.reads.size === 0 && entry.touches.size === 0) repos.delete(key);
        return true;
    }

    function formatCapsule(
        absRoot,
        {
            forSessionId = null,
            postCompact = false,
            includeTests = false,
            maxBytes = DEFAULT_CAPSULE_MAX_BYTES,
            now = undefined,
        } = {},
    ) {
        const key = canonicalRepoKey(absRoot);
        if (!key) return null;
        const ts = Number.isFinite(now) ? now : getNow();
        const entry = repos.get(key);
        if (!entry || !pruneEntry(key, entry, ts)) return null;

        const edits = [...entry.edits.values()].sort((a, b) => cmpStr(a.relFile, b.relFile));
        const reads = [...entry.reads.values()].sort((a, b) => cmpStr(a.relFile, b.relFile));
        const failure = entry.failure;
        if (edits.length === 0 && reads.length === 0 && !failure) return null;

        const targetSid = normSessionId(forSessionId);
        if (!postCompact && targetSid) {
            const hasForeignEdit = edits.some((e) => e.sessionId !== targetSid);
            const hasForeignRead = reads.some((r) => r.sessionId !== targetSid);
            const hasForeignFailure = Boolean(failure && failure.sessionId !== targetSid);
            if (!hasForeignEdit && !hasForeignRead && !hasForeignFailure) return null;
        }

        const capBytes = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : DEFAULT_CAPSULE_MAX_BYTES;
        const header = "[plexer capsule]";
        if (Buffer.byteLength(header, "utf8") >= capBytes) return truncateUtf8(header, capBytes);

        const lines = [header];
        let used = Buffer.byteLength(header, "utf8");

        if (failure) {
            const head =
                failure.cmd && failure.summary ? `${failure.cmd} — ${failure.summary}` : failure.summary || failure.cmd;
            const frameTail = failure.frames.length ? ` [${failure.frames.slice(0, 3).join(" | ")}]` : "";
            used = appendBoundedLine(lines, used, `fail: ${head}${frameTail}`, capBytes);
        }

        const alertParts = [];
        for (const e of edits) {
            for (const cb of e.contractBreaks) alertParts.push(`contract(${e.relFile}): ${cb}`);
            for (const dl of e.driftLinks) alertParts.push(`drift(${e.relFile}): ${dl}`);
            if (alertParts.length >= 6) break;
        }
        if (alertParts.length > 0) {
            used = appendBoundedLine(lines, used, `alerts: ${alertParts.slice(0, 6).join("; ")}`, capBytes);
        }

        const prodEdits = includeTests ? edits : edits.filter((e) => !isTestOrScratchPath(e.relFile));
        const displayEdits = prodEdits.length > 0 ? prodEdits : edits;
        if (displayEdits.length > 0) {
            const editParts = displayEdits.slice(0, 8).map((e) => {
                const syms = [...e.symbols].sort(cmpStr).slice(0, 4);
                return syms.length ? `${e.relFile} (${syms.join(", ")})` : e.relFile;
            });
            used = appendBoundedLine(lines, used, `edited: ${editParts.join("; ")}`, capBytes);
        }

        const hotByFile = new Map();
        for (const e of displayEdits) hotByFile.set(e.relFile, { file: e.relFile, span: "" });
        const prodReads = includeTests ? reads : reads.filter((r) => !isTestOrScratchPath(r.relFile));
        const displayReads = prodReads.length > 0 || prodEdits.length > 0 ? prodReads : reads;
        for (const r of displayReads) {
            const canonicalSpan = r.spans.length ? [...r.spans].sort(compareSpanLabels)[0] : "";
            const cur = hotByFile.get(r.relFile);
            if (cur) {
                if (canonicalSpan) cur.span = canonicalSpan;
            } else {
                hotByFile.set(r.relFile, { file: r.relFile, span: canonicalSpan });
            }
        }
        const hotList = [...hotByFile.values()].sort((a, b) => cmpStr(a.file, b.file)).slice(0, 6);
        if (hotList.length > 0) {
            const hotParts = hotList.map((h) => (h.span ? `${h.file}:${h.span}` : h.file));
            used = appendBoundedLine(lines, used, `hot: ${hotParts.join(", ")}`, capBytes);
        }

        if (lines.length <= 1) return null;
        return truncateUtf8(lines.join("\n"), capBytes);
    }

    function clear(absRoot = null) {
        if (absRoot == null) {
            repos.clear();
            return;
        }
        const key = canonicalRepoKey(absRoot);
        if (key) repos.delete(key);
    }

    function getStats() {
        let totalEdits = 0;
        let totalReads = 0;
        let totalTouches = 0;
        let activeFailures = 0;
        for (const entry of repos.values()) {
            totalEdits += entry.edits.size;
            totalReads += entry.reads.size;
            totalTouches += entry.touches.size;
            if (entry.failure) activeFailures++;
        }
        return {
            repos: repos.size,
            maxRepos: repoCap,
            ttlMs: ttl,
            totalEdits,
            totalReads,
            totalTouches,
            activeFailures,
            repoRoots: [...repos.keys()],
        };
    }

    return {
        recordEdit,
        recordFailure,
        recordRead,
        clearFailures,
        formatCapsule,
        recordSessionTouch,
        detectSessionConflicts,
        formatConflictWarning,
        prune,
        clear,
        getStats,
    };
}
