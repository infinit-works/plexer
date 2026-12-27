import { existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { incomingEdges } from "../format.js";
import { loadGraphCached } from "../../context/graph-store.js";
import { isOutsideRelativePath, normalizeRelFile } from "../../util/spans.js";
import { isWithinRoot, lruMapSet, tryCloseSync, tryRealpath, readJson } from "../../util/fs.js";
import { agyLastRepoPath, agyTempDir } from "../../util/state.js";
import { agySessionPath, readAgySession } from "../../util/session.js";
import { sqliteWalRevision } from "../../storage/sqlite-store.js";
import { contextDirFor } from "../../util/paths.js";
import { isValidConversationId } from "../tool-names.js";

const IGNORED_ROLES = new Set(["narrator", "monitor"]);
const WRITE_TOOLS = new Set([
    "write_to_file",
    "replace_file_content",
    "multi_replace_file_content",
    "write_file",
    "edit_file",
    "delete_file",
    "edit",
    "write",
    "multiedit",
]);
const READ_TOOLS = new Set(["view_file", "read_file", "read"]);
const TARGET_KEYS = ["TargetFile", "AbsolutePath", "Path", "path", "file_path", "target_file", "filePath"];
const STALE_SWARM_ROSTER_MS = 24 * 60 * 60 * 1000;
const TRANSCRIPT_CHUNK_BYTES = 65536;
const TRANSCRIPT_MAX_SCAN_BYTES = 4 * 1024 * 1024;
const MAX_CACHED_TOUCHES = 5000;
const BRAIN_SCAN_TTL_MS = 5000;
const transcriptTouchCache = new Map();
const brainSwarmIndexCache = new Map();

function safeBrainChildPath(appData, convId, ...rest) {
    if (!isValidConversationId(convId)) return null;
    const brainDir = join(appData, "brain");
    const convDir = join(brainDir, convId);
    if (!isWithinRoot(convDir, brainDir, { allowEqual: false })) return null;
    return rest.length ? join(convDir, ...rest) : convDir;
}

function statMtimeMs(p) {
    try {
        return Math.round(statSync(p).mtimeMs);
    } catch {
        return 0;
    }
}

export function findAppDataDirs(opts = {}) {
    if (Array.isArray(opts.appDataDirs)) return [...new Set(opts.appDataDirs.filter(Boolean).map((p) => resolve(p)))];
    const candidates = [];
    const execDir = opts.executableDataDir ?? process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    if (execDir) {
        let cur = resolve(execDir);
        for (let i = 0; i < 6; i++) {
            if (basename(cur) === "sidecar_data") {
                candidates.push(dirname(cur));
                break;
            }
            const parent = dirname(cur);
            if (parent === cur) break;
            cur = parent;
        }
    }
    for (const sub of ["antigravity", "antigravity-cli"]) {
        const d = join(homedir(), ".gemini", sub);
        if (existsSync(d)) candidates.push(d);
    }
    const out = [],
        seen = new Set();
    for (const dir of candidates) {
        if (!dir || !existsSync(dir)) continue;
        const norm = tryRealpath(dir);
        if (!seen.has(norm)) {
            seen.add(norm);
            out.push(dir);
        }
    }
    return out;
}

function toRepoRelPath(rawTarget, repoRoot, realRepoRoot, altRoot = null, indexedRelSet = null) {
    if (typeof rawTarget !== "string" || !rawTarget.trim()) return null;
    const trimmed = rawTarget.trim();
    if (!isAbsolute(trimmed)) {
        const rel = normalizeRelFile(trimmed);
        return !isOutsideRelativePath(rel) ? rel : null;
    }
    const tryRoots = [realRepoRoot, resolve(repoRoot), ...(altRoot ? [tryRealpath(altRoot), resolve(altRoot)] : [])];
    const realTarget = existsSync(trimmed) ? tryRealpath(trimmed) : resolve(trimmed);
    for (const root of tryRoots) {
        const rel = normalizeRelFile(relative(root, realTarget));
        if (!isOutsideRelativePath(rel)) return rel;
    }
    if (!indexedRelSet?.size) return null;
    const normAbs = trimmed.replace(/\\/g, "/");
    let best = null;
    for (const c of indexedRelSet) if (normAbs.endsWith(`/${c}`) && (!best || c.length > best.length)) best = c;
    return best;
}

function recordTouch(touches, touchSeen, kind, rawTarget) {
    const key = `${kind}\0${rawTarget}`;
    if (touchSeen.has(key)) return;
    if (touches.length >= MAX_CACHED_TOUCHES) {
        const dropped = touches.shift();
        if (dropped) touchSeen.delete(`${dropped.kind}\0${dropped.rawTarget}`);
    }
    touchSeen.add(key);
    touches.push({ kind, rawTarget });
}

function parseTranscriptDelta(transcriptPath, startOffset, endOffset, touches, touchSeen) {
    let effStart = startOffset;
    if (endOffset - effStart > TRANSCRIPT_MAX_SCAN_BYTES) effStart = endOffset - TRANSCRIPT_MAX_SCAN_BYTES;
    const skippedHead = effStart > startOffset;
    const byteLen = endOffset - effStart;
    if (byteLen <= 0) return endOffset;
    let fd = null;
    const tryLine = (line) => {
        if (!line) return false;
        try {
            for (const call of JSON.parse(line)?.tool_calls ?? []) {
                const name = String(call?.name ?? "")
                    .trim()
                    .toLowerCase();
                const kind = WRITE_TOOLS.has(name) ? "edited" : READ_TOOLS.has(name) ? "read" : null;
                if (!kind) continue;
                const args = call?.args ?? call?.arguments ?? call?.input ?? {};
                const rawTarget = TARGET_KEYS.map((k) => args?.[k])
                    .find((v) => typeof v === "string" && v.trim())
                    ?.trim();
                if (rawTarget) recordTouch(touches, touchSeen, kind, rawTarget);
            }
            return true;
        } catch {
            return false;
        }
    };
    try {
        fd = openSync(transcriptPath, "r");
        const chunk = Buffer.alloc(Math.min(TRANSCRIPT_CHUNK_BYTES, byteLen));
        const parts = [];
        let totalRead = 0;
        while (totalRead < byteLen) {
            const want = Math.min(chunk.length, byteLen - totalRead);
            const n = readSync(fd, chunk, 0, want, effStart + totalRead);
            if (n <= 0) break;
            parts.push(Buffer.from(chunk.subarray(0, n)));
            totalRead += n;
        }
        if (!totalRead) return effStart;
        const rawSlice = parts.length === 1 ? parts[0] : Buffer.concat(parts, totalRead);
        let sliceStart = 0;
        if (skippedHead) {
            const firstNl = rawSlice.indexOf(0x0a);
            if (firstNl === -1) return endOffset;
            sliceStart = firstNl + 1;
        }
        const slice = sliceStart > 0 ? rawSlice.subarray(sliceStart) : rawSlice;
        const lastNl = slice.lastIndexOf(0x0a);
        let parsedEnd = effStart + sliceStart;
        if (lastNl !== -1) {
            for (const line of slice
                .subarray(0, lastNl + 1)
                .toString("utf8")
                .split("\n"))
                if (line.trim()) tryLine(line);
            parsedEnd = effStart + sliceStart + lastNl + 1;
        }
        const tailBuf = slice.subarray(lastNl + 1);
        if (tailBuf.length) {
            const tailText = tailBuf.toString("utf8").trim();
            if (!tailText || tryLine(tailText)) parsedEnd = effStart + totalRead;
        }
        return parsedEnd;
    } catch {
        return startOffset;
    } finally {
        if (fd !== null) tryCloseSync(fd);
    }
}

function readTranscriptTouchSets(transcriptPath, repoRoot, realRepoRoot, altRoot, indexedRelSet) {
    const edited = new Set(),
        read = new Set();
    if (!transcriptPath || !existsSync(transcriptPath)) return { edited, read };
    let st;
    try {
        st = statSync(transcriptPath);
    } catch {
        transcriptTouchCache.delete(transcriptPath);
        return { edited, read };
    }
    const cached = transcriptTouchCache.get(transcriptPath);
    let touches;
    if (cached && cached.dev === st.dev && cached.ino === st.ino && st.size >= cached.offset) {
        if (st.size > cached.offset)
            cached.offset = parseTranscriptDelta(
                transcriptPath,
                cached.offset,
                st.size,
                cached.touches,
                cached.touchSeen,
            );
        cached.mtimeMs = st.mtimeMs;
        cached.size = st.size;
        lruMapSet(transcriptTouchCache, transcriptPath, cached, 64);
        touches = cached.touches;
    } else {
        touches = [];
        const touchSeen = new Set();
        const offset = parseTranscriptDelta(transcriptPath, 0, st.size, touches, touchSeen);
        lruMapSet(
            transcriptTouchCache,
            transcriptPath,
            { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size, offset, touches, touchSeen },
            64,
        );
    }
    for (const { kind, rawTarget } of touches) {
        const rel = toRepoRelPath(rawTarget, repoRoot, realRepoRoot, altRoot, indexedRelSet);
        if (rel) (kind === "edited" ? edited : read).add(rel);
    }
    return { edited, read };
}

function indexRosterFileMembers(entry, coordinatorId, membersPath, now, includeStale) {
    const clearCoord = () => {
        for (const [k, v] of entry.memberToCoord) if (v.coordinatorId === coordinatorId) entry.memberToCoord.delete(k);
    };
    const curMtime = statMtimeMs(membersPath);
    if (!curMtime || (!includeStale && now - curMtime > STALE_SWARM_ROSTER_MS)) {
        entry.rosterFiles.delete(membersPath);
        clearCoord();
        return;
    }
    if (entry.rosterFiles.get(membersPath) === curMtime) return;
    entry.rosterFiles.set(membersPath, curMtime);
    clearCoord();
    const members = readJson(membersPath)?.members;
    for (const m of members && typeof members === "object" ? Object.values(members) : []) {
        if (isValidConversationId(m?.conversation_id))
            entry.memberToCoord.set(m.conversation_id, { coordinatorId, membersPath });
    }
}

export function locateSwarmRoster(conversationId, appDataDirsOrOpts, maybeOpts = {}) {
    if (!isValidConversationId(conversationId)) return null;
    const isArr = Array.isArray(appDataDirsOrOpts);
    const opts = isArr
        ? (maybeOpts ?? {})
        : appDataDirsOrOpts && typeof appDataDirsOrOpts === "object"
          ? appDataDirsOrOpts
          : (maybeOpts ?? {});
    const appDataDirs = isArr
        ? appDataDirsOrOpts
        : Array.isArray(opts.appDataDirs)
          ? opts.appDataDirs
          : findAppDataDirs(opts);
    for (const appData of appDataDirs) {
        const directMembers = safeBrainChildPath(appData, conversationId, ".system_generated", "swarm", "members.json");
        if (!directMembers || !existsSync(directMembers)) continue;
        const roster = readJson(directMembers);
        if (roster && typeof roster === "object")
            return { appData, coordinatorId: conversationId, membersPath: directMembers, roster };
    }
    if (opts?.skipBrainScan === true) return null;
    const now = Date.now(),
        includeStale = opts?.includeStale === true;
    for (const appData of appDataDirs) {
        const brainDir = join(appData, "brain");
        if (!existsSync(brainDir)) continue;
        const dirMtime = statMtimeMs(brainDir);
        const entry =
            brainSwarmIndexCache.get(brainDir) ??
            brainSwarmIndexCache
                .set(brainDir, { dirMtime: -1, scannedAt: 0, rosterFiles: new Map(), memberToCoord: new Map() })
                .get(brainDir);
        if (entry.dirMtime !== dirMtime && (entry.scannedAt === 0 || now - entry.scannedAt >= BRAIN_SCAN_TTL_MS)) {
            entry.dirMtime = dirMtime;
            entry.scannedAt = now;
            let entries = [];
            try {
                entries = readdirSync(brainDir, { withFileTypes: true });
            } catch {
                continue;
            }
            for (const dirent of entries) {
                if (!dirent.isDirectory()) continue;
                const id = dirent.name;
                if (!isValidConversationId(id)) continue;
                const candidate = join(brainDir, id, ".system_generated", "swarm", "members.json");
                if (!existsSync(candidate)) continue;
                const mp = safeBrainChildPath(appData, id, ".system_generated", "swarm", "members.json");
                if (mp) indexRosterFileMembers(entry, id, mp, now, includeStale);
            }
        }
        for (const mp of [...entry.rosterFiles.keys()])
            indexRosterFileMembers(entry, basename(dirname(dirname(dirname(mp)))), mp, now, includeStale);
        const hit = entry.memberToCoord.get(conversationId);
        const roster = hit ? readJson(hit.membersPath) : null;
        if (roster && typeof roster === "object")
            return { appData, coordinatorId: hit.coordinatorId, membersPath: hit.membersPath, roster };
    }
    return null;
}

function buildIndexedRelSet(graph) {
    const out = new Set();
    for (const n of graph?.nodes ?? []) {
        if (n?.kind === "file" && n.path) {
            const rel = normalizeRelFile(n.path);
            if (!isOutsideRelativePath(rel)) out.add(rel);
        }
    }
    return out;
}

export function discoverConversationSwarm(conversationId, repoRoot, opts = {}) {
    const found = locateSwarmRoster(conversationId, findAppDataDirs(opts), opts);
    if (!found) return { coordinatorId: conversationId || null, title: null, membersPath: null, workers: [] };
    const realRepoRoot = tryRealpath(repoRoot);
    const ctxDir = contextDirFor(repoRoot);
    const graph = opts.graph ?? (existsSync(ctxDir) ? loadGraphCached(ctxDir) : null);
    const indexedRelSet = buildIndexedRelSet(graph);
    const workers = [];
    for (const [name, member] of Object.entries(found.roster?.members ?? {})) {
        if (
            !member ||
            member.state === "killed" ||
            IGNORED_ROLES.has(name.toLowerCase()) ||
            IGNORED_ROLES.has(String(member.role ?? "").toLowerCase())
        )
            continue;
        const workerConvId = isValidConversationId(member.conversation_id) ? member.conversation_id : null;
        const transcriptPath = workerConvId
            ? safeBrainChildPath(found.appData, workerConvId, ".system_generated", "logs", "transcript.jsonl")
            : null;
        const { edited, read } = readTranscriptTouchSets(
            transcriptPath,
            repoRoot,
            realRepoRoot,
            member.workspace_path || member.cwd || null,
            indexedRelSet,
        );
        const workerAgy = workerConvId ? readAgySession(workerConvId) : null;
        for (const rel of [...(workerAgy?.emittedBlastFiles ?? []), ...(workerAgy?.workingSet?.editedFiles ?? [])]) {
            const norm = normalizeRelFile(rel);
            if (!isOutsideRelativePath(norm)) edited.add(norm);
        }
        workers.push({
            name,
            role: member.role || name,
            conversationId: workerConvId,
            model: member.model || null,
            state: member.state || "unknown",
            workspace: member.workspace || "inherit",
            transcriptPath,
            editedFiles: [...edited].sort(),
            readFiles: [...read].sort(),
        });
    }
    return {
        coordinatorId: found.coordinatorId,
        title: found.roster?.title || null,
        membersPath: found.membersPath,
        workers,
    };
}

export function findLatestAgySessionForRepo(repoRoot) {
    const dir = agyTempDir({ create: false });
    if (!existsSync(dir)) return { sid: null, state: null };
    const realTarget = tryRealpath(repoRoot);
    let bestSid = null,
        bestMtime = 0,
        bestState = null,
        files = [];
    try {
        files = readdirSync(dir);
    } catch {
        return { sid: null, state: null };
    }
    for (const f of files) {
        if (!f.startsWith("plexer-agy-") || !f.endsWith(".json")) continue;
        const sid = f.slice(11, -5);
        if (!sid || sid === "last-repo") continue;
        const full = join(dir, f);
        const mtime = statMtimeMs(full);
        if (mtime <= bestMtime) continue;
        const state = readJson(full);
        if (!state || typeof state !== "object") continue;
        const touched = state.lastTouchedPath ? tryRealpath(dirname(state.lastTouchedPath)) : "";
        const matches =
            state.workspaceIndexedDirs?.some((d) => tryRealpath(d) === realTarget) ||
            (touched && (touched === realTarget || touched.startsWith(`${realTarget}/`)));
        if (matches) {
            bestSid = sid;
            bestMtime = mtime;
            bestState = state;
        }
    }
    return { sid: bestSid, state: bestState };
}

export function computeSidecarRev({ repoRoot, sid, appDataDirs, skipBrainScan } = {}) {
    if (!repoRoot) return "empty";
    const ctxDir = contextDirFor(repoRoot);
    const walRev = sqliteWalRevision(ctxDir);
    const graphMtime =
        (walRev ? Math.round(walRev.mtimeMs + walRev.walMtimeMs) : 0) +
        statMtimeMs(join(ctxDir, ".graph", "wiring.json")) +
        statMtimeMs(join(ctxDir, ".health", "state.json"));
    const sessMtime = sid
        ? statMtimeMs(agySessionPath(sid, { create: false }))
        : statMtimeMs(agyLastRepoPath({ create: false }));
    let swarmMtime = 0;
    if (sid) {
        const found = locateSwarmRoster(sid, findAppDataDirs({ appDataDirs }), { skipBrainScan });
        if (found) {
            swarmMtime = statMtimeMs(found.membersPath);
            for (const m of Object.values(found.roster?.members ?? {})) {
                const txPath = safeBrainChildPath(
                    found.appData,
                    m?.conversation_id,
                    ".system_generated",
                    "logs",
                    "transcript.jsonl",
                );
                if (txPath) swarmMtime += statMtimeMs(txPath);
            }
        }
    }
    return `${graphMtime}:${sessMtime}:${swarmMtime}`;
}

function ensureActivityEntry(activity, rel) {
    return (
        activity.get(rel) ??
        activity.set(rel, { editors: new Map(), readers: new Map(), retrieved: false, retrievedSpans: [] }).get(rel)
    );
}

function addUniqueActor(map, key, actor) {
    if (!map.has(key)) map.set(key, actor);
}

function resolveActiveAgySession(resolvedRoot, sid) {
    let activeSid = sid || null;
    let agyState = activeSid ? readAgySession(activeSid) : null;
    if (!agyState) {
        const latest = findLatestAgySessionForRepo(resolvedRoot);
        if (latest.state) {
            activeSid = latest.sid;
            agyState = latest.state;
        }
    }
    return { activeSid, agyState };
}

function recordAgyStateActivity(activity, ctx) {
    const { agyState, resolvedRoot, realRepoRoot, indexedRelSet, stripRepo, coordActor } = ctx;
    if (!agyState) return;
    for (const rawRel of [...(agyState.emittedBlastFiles ?? []), ...(agyState.workingSet?.editedFiles ?? [])]) {
        const rel = normalizeRelFile(stripRepo(rawRel));
        if (!isOutsideRelativePath(rel))
            addUniqueActor(ensureActivityEntry(activity, rel).editors, "coordinator", {
                ...coordActor,
                action: "edited",
            });
    }
    if (agyState.lastEditedFile) {
        const rel = toRepoRelPath(agyState.lastEditedFile, resolvedRoot, realRepoRoot, null, indexedRelSet);
        if (rel)
            addUniqueActor(ensureActivityEntry(activity, rel).editors, "coordinator", {
                ...coordActor,
                action: "edited",
            });
    }
    for (const rawKey of Object.keys(agyState.seenSpans ?? {})) {
        const rel = normalizeRelFile(stripRepo(rawKey));
        if (!isOutsideRelativePath(rel)) ensureActivityEntry(activity, rel).retrieved = true;
    }
}

function recordTranscriptAndSwarmActivity(activity, ctx) {
    const { activeSid, appDataDirs, swarm, resolvedRoot, realRepoRoot, indexedRelSet, coordActor } = ctx;
    if (activeSid && isValidConversationId(activeSid)) {
        for (const appData of findAppDataDirs({ appDataDirs })) {
            const tx = safeBrainChildPath(appData, activeSid, ".system_generated", "logs", "transcript.jsonl");
            if (!tx || !existsSync(tx)) continue;
            const { edited, read } = readTranscriptTouchSets(tx, resolvedRoot, realRepoRoot, null, indexedRelSet);
            for (const rel of edited)
                addUniqueActor(ensureActivityEntry(activity, rel).editors, "coordinator", {
                    ...coordActor,
                    action: "edited",
                });
            for (const rel of read)
                addUniqueActor(ensureActivityEntry(activity, rel).readers, "coordinator", {
                    ...coordActor,
                    action: "read",
                });
            break;
        }
    }
    for (const w of swarm.workers) {
        const actor = {
            name: w.name,
            role: w.role,
            conversationId: w.conversationId,
            model: w.model,
            state: w.state,
            workspace: w.workspace,
            isSwarmWorker: true,
        };
        for (const rel of w.editedFiles)
            addUniqueActor(ensureActivityEntry(activity, rel).editors, `worker:${w.name}`, {
                ...actor,
                action: "edited",
            });
        for (const rel of w.readFiles)
            addUniqueActor(ensureActivityEntry(activity, rel).readers, `worker:${w.name}`, {
                ...actor,
                action: "read",
            });
    }
}

function addEditedFileNodes(sortedEntries, out) {
    let collisionCount = 0;
    for (const [relFile, entry] of sortedEntries) {
        if (!entry.editors.size) continue;
        const isCol = entry.editors.size >= 2;
        if (isCol) collisionCount++;
        const type = isCol ? "collision" : "changed";
        const editorList = [...entry.editors.values()];
        const readerList = [...entry.readers.values()].filter(
            (r) => !entry.editors.has(r.isSwarmWorker ? `worker:${r.name}` : r.name),
        );
        const who = editorList.map((e) => (e.isSwarmWorker ? `@${e.name}` : "coordinator"));
        const node = {
            id: `${type}:${relFile}`,
            name: relFile,
            type,
            relFile,
            file: relFile,
            summary: isCol
                ? `Concurrent edit collision: ${who.join(" and ")} both edited ${relFile}.`
                : `Edited in this session${who.length ? ` by ${who.join(", ")}` : ""}.`,
            sources: entry.retrievedSpans.length ? entry.retrievedSpans.slice(0, 6) : [relFile],
            workers: [...editorList, ...readerList].filter((a) => a.conversationId),
        };
        out.nodes.push(node);
        out.nodeByRel.set(relFile, node);
        out.editedRels.push(relFile);
    }
    return collisionCount;
}

function collectAffectedCallers(ctx) {
    const { graph, resolvedRoot, editedRels, nodeByRel, pushEdge } = ctx;
    const byId = graph._byId ?? new Map((graph.nodes ?? []).map((n) => [n.id, n]));
    const affectedMap = new Map();
    for (const relFile of editedRels) {
        const targetNode = nodeByRel.get(relFile);
        let callers = [];
        try {
            callers = incomingEdges(graph, join(resolvedRoot, relFile), resolvedRoot) || [];
        } catch {
            /* ignore */
        }
        for (const edge of callers.slice(0, 12)) {
            const src = byId.get(edge.source),
                callerRel = normalizeRelFile(src?.path);
            if (!callerRel || callerRel === relFile) continue;
            const symLabel = src?.name || callerRel;
            const existing = nodeByRel.get(callerRel);
            if (existing) {
                pushEdge(existing.id, targetNode.id, "depends_on", `${symLabel} calls edited code in ${relFile}`);
                continue;
            }
            const slot =
                affectedMap.get(callerRel) ??
                affectedMap.set(callerRel, { callers: [], targets: new Set(), descriptions: new Map() }).get(callerRel);
            slot.targets.add(targetNode.id);
            slot.callers.push({ symbol: symLabel, span: src?.span || "" });
            slot.descriptions.set(targetNode.id, `${symLabel} calls edited code in ${relFile}`);
        }
    }
    return affectedMap;
}

function addAffectedCallerNodes(ctx) {
    const { graph, editedRels, activity, nodes, nodeByRel, pushEdge } = ctx;
    if (!graph || !editedRels.length) return;
    const affectedMap = collectAffectedCallers(ctx);
    for (const [callerRel, info] of affectedMap) {
        const id = `affected:${callerRel}`,
            act = activity.get(callerRel);
        const node = {
            id,
            name: callerRel,
            type: "affected",
            relFile: callerRel,
            file: callerRel,
            summary: `Not edited directly. ${info.callers.length} reference${info.callers.length === 1 ? "" : "s"} reach edited code.`,
            sources: info.callers.slice(0, 6).map((c) => (c.span ? `${callerRel}:${c.span}` : callerRel)),
            workers: act ? [...act.readers.values()].filter((a) => a.conversationId) : [],
        };
        nodes.push(node);
        nodeByRel.set(callerRel, node);
        for (const targetId of info.targets)
            pushEdge(id, targetId, "depends_on", info.descriptions.get(targetId) || "calls or imports edited file");
    }
}

function addRetrievedFileNodes(sortedEntries, nodes, nodeByRel) {
    let retrievedAdded = 0;
    for (const [relFile, entry] of sortedEntries) {
        if (nodeByRel.has(relFile) || (!entry.retrieved && !entry.readers.size) || retrievedAdded >= 16) continue;
        retrievedAdded++;
        const readerList = [...entry.readers.values()];
        const byWho = readerList.filter((a) => a.isSwarmWorker).map((a) => `@${a.name}`);
        const node = {
            id: `retrieved:${relFile}`,
            name: relFile,
            type: "retrieved",
            relFile,
            file: relFile,
            summary: entry.retrieved
                ? `Retrieved in session context${byWho.length ? ` (also read by ${byWho.join(", ")})` : ""}.`
                : `Read by ${byWho.join(", ") || "session"} without edits.`,
            sources: entry.retrievedSpans.length ? entry.retrievedSpans.slice(0, 6) : [relFile],
            workers: readerList.filter((a) => a.conversationId),
        };
        nodes.push(node);
        nodeByRel.set(relFile, node);
    }
}

function addCrossFileReferenceEdges(graph, nodeByRel, edges, pushEdge) {
    if (!graph?.edges || nodeByRel.size <= 1) return;
    const nodeBySymId = new Map();
    if (graph._nodesByPath instanceof Map) {
        for (const [rel, node] of nodeByRel)
            for (const sym of graph._nodesByPath.get(rel) ?? []) nodeBySymId.set(sym.id, node);
    } else {
        for (const sym of graph.nodes ?? []) {
            const rel = normalizeRelFile(sym.path);
            if (rel && nodeByRel.has(rel)) nodeBySymId.set(sym.id, nodeByRel.get(rel));
        }
    }
    const iterEdges =
        graph._outEdges instanceof Map
            ? [...nodeBySymId.keys()].flatMap((id) => graph._outEdges.get(id) ?? [])
            : graph.edges;
    for (const e of iterEdges) {
        const s = nodeBySymId.get(e.source),
            d = nodeBySymId.get(e.target);
        if (!s || !d || s.id === d.id) continue;
        pushEdge(s.id, d.id, e.relation || "references", `${s.relFile} references ${d.relFile}`);
        if (edges.length >= 160) break;
    }
}

export function buildAgyContextGraph({ repoRoot, sid = null, appDataDirs } = {}) {
    const resolvedRoot = resolve(repoRoot || process.cwd());
    const realRepoRoot = tryRealpath(resolvedRoot);
    const repoName = basename(realRepoRoot) || basename(resolvedRoot);
    const ctxDir = contextDirFor(resolvedRoot);
    const graph = existsSync(ctxDir) ? loadGraphCached(ctxDir) : null;
    const indexedRelSet = buildIndexedRelSet(graph);
    const { activeSid, agyState } = resolveActiveAgySession(resolvedRoot, sid);
    const swarm = activeSid
        ? discoverConversationSwarm(activeSid, resolvedRoot, { appDataDirs, graph })
        : { coordinatorId: null, title: null, membersPath: null, workers: [] };

    const activity = new Map();
    const stripRepo = (raw) => {
        const s = String(raw);
        return s.startsWith(`${repoName}/`) ? s.slice(repoName.length + 1) : s;
    };
    const coordActor = {
        name: "coordinator",
        role: "coordinator",
        conversationId: swarm.coordinatorId || activeSid || null,
        model: null,
        state: "active",
        isSwarmWorker: false,
    };
    const actCtx = {
        agyState,
        activeSid,
        appDataDirs,
        swarm,
        resolvedRoot,
        realRepoRoot,
        indexedRelSet,
        stripRepo,
        coordActor,
    };
    recordAgyStateActivity(activity, actCtx);
    recordTranscriptAndSwarmActivity(activity, actCtx);

    const sortedEntries = [...activity.entries()].sort((a, b) => {
        const sc = (e) => (e.editors.size >= 2 ? 0 : e.editors.size === 1 ? 1 : e.retrieved ? 2 : 3);
        return sc(a[1]) - sc(b[1]) || a[0].localeCompare(b[0]);
    });
    const nodes = [],
        edges = [],
        edgeSeen = new Set(),
        nodeByRel = new Map(),
        editedRels = [];
    const pushEdge = (source, target, relation, description) => {
        const key = `${source}->${target}`;
        if (edgeSeen.has(key)) return;
        edgeSeen.add(key);
        edges.push({ source, target, relation, description });
    };

    const collisionCount = addEditedFileNodes(sortedEntries, { nodes, nodeByRel, editedRels });
    addAffectedCallerNodes({ graph, resolvedRoot, editedRels, activity, nodes, nodeByRel, pushEdge });
    addRetrievedFileNodes(sortedEntries, nodes, nodeByRel);
    addCrossFileReferenceEdges(graph, nodeByRel, edges, pushEdge);

    return {
        meta: {
            repoName,
            repoRoot: resolvedRoot,
            repoUri: pathToFileURL(resolvedRoot).href,
            sid: activeSid,
            swarmTitle: swarm.title,
            workers: swarm.workers.map((w) => ({
                name: w.name,
                role: w.role,
                conversationId: w.conversationId,
                model: w.model,
                state: w.state,
            })),
            collisionCount,
            nodeCount: nodes.length,
            edgeCount: edges.length,
            emptyNote:
                nodes.length === 0
                    ? "No edited, affected, or retrieved files recorded for this session yet."
                    : undefined,
        },
        nodes,
        edges,
    };
}
