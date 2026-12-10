/** Opt-in local semantic hybrid search over SQLite v4 `ask_embeddings` (int8-quantized vectors). */
import { join, resolve } from "node:path";
import { loadGraphCached, registerGraphCacheClearer } from "../context/graph-store.js";
import { contextDirFor } from "../context/node-file.js";
import {
    deleteAskEmbeddingsByNodeIds, getAllAskEmbeddings, openSqliteStore, quantizeFloat32ToInt8,
    sameWalRevision, sqliteWalRevision, upsertAskEmbeddingsBatch, withSqliteTransaction,
} from "../storage/sqlite-store.js";
import { contentHash, searchBody } from "../util/id.js";
import { pathUnderPrefix, pushMap } from "../util/paths.js";
import { readSourceFile } from "../util/source.js";
import { spanRange } from "../util/spans.js";
import { fetchAskDocRows } from "./ask-cache.js";
import { RRF_K } from "./fuse.js";
import { stemToken, tokenize, tokenizeExact } from "./tokenize.js";

export const DEFAULT_SEMANTIC_MODEL = "plexer-subword-v1";
const DEFAULT_SEMANTIC_DIM = 128;
const embeddingsCache = new Map();
const cachedOnnxPipelines = new Map();

function evictEmbeddingsCacheForDir(outDir) {
    const prefix = `${resolve(outDir)}\0`;
    for (const key of embeddingsCache.keys()) if (key.startsWith(prefix)) embeddingsCache.delete(key);
}
registerGraphCacheClearer((outDir) => (outDir != null ? evictEmbeddingsCacheForDir(outDir) : embeddingsCache.clear()));

const resolveConfig = (opts = {}) => ({
    model: opts.semanticModel ?? process.env.PLEXER_SEMANTIC_MODEL ?? DEFAULT_SEMANTIC_MODEL,
    endpoint: opts.semanticEndpoint ?? process.env.PLEXER_SEMANTIC_ENDPOINT ?? null,
    dim: opts.dim ?? DEFAULT_SEMANTIC_DIM,
});

function hash32(str, seed = 0x811c9dc5) {
    let h = seed >>> 0;
    for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 0x01000193) >>> 0;
    return h;
}

const TOKEN_TO_CONCEPTS = new Map();
[
    "auth jwt token oauth pkce session bearer verify signature credential login cookie csrf|retry backoff jitter exponential circuit breaker timeout throttle rate quota bucket limit",
    "cache warm warmup prefetch hydrat evict lru ttl stale snapshot memo|checkpoint atomic fsync temp tempfile rename recover recovery crash durable flush persist",
    "wal checksum crc crc32 frame record segment compact compaction tombstone sst lsm|bloom probabilistic membership filter bitmap hash digest merkle sha sha256 sha512 hmac",
    "schedule scheduler cron heap priority queue dispatch worker job task poll|spring harmonic velocity damping physics motion interpolat tween easing animation",
    "undo redo history snapshot stack revers edit delta patch diff|lock lease mutex renew advisory contention concurrent transaction deadlock",
    "parse parser lexer lex ast syntax grammar tokenize scan tree|serialize deserial encode decode varint leb128 bitwidth pack unpack buffer wire codec protocol",
    "graph edge caller callee traverse cycle blast impact depend import reexport barrel|test spec assert expect mock fixture coverage unit suite",
    "sqlite sql index posting bm25 query schema migrate migration table|tls ssl x509 certificate cert pin pinning mtls handshake cipher",
    "socket ipc pipe rpc daemon stream websocket frame hangup eof|histogram percentile p99 p95 p50 latency metric telemetry rollup meter",
    "raft quorum election leader vote consensus shard replica partition|ui layout viewport responsive breakpoint render template component widget bound clipping",
].join("|").split("|").forEach((group, ci) => {
    for (const kw of group.split(" ")) pushMap(TOKEN_TO_CONCEPTS, kw, ci);
});

function normalizeVector(raw) {
    const arr = raw instanceof Float32Array ? raw : Float32Array.from(raw || []);
    let normSq = 0;
    for (let i = 0; i < arr.length; i++) normSq += arr[i] * arr[i];
    if (normSq > 0) {
        const inv = 1 / Math.sqrt(normSq);
        for (let i = 0; i < arr.length; i++) arr[i] *= inv;
    }
    return arr;
}

function encodeOfflineLatentVector(text, dim = DEFAULT_SEMANTIC_DIM) {
    const vec = new Float32Array(dim);
    if (!text || typeof text !== "string") return vec;
    const project = (key, weight) => {
        const h1 = hash32(key, 0x811c9dc5), h2 = hash32(key, 0x9e3779b9);
        vec[h1 % dim] += (h1 & 0x80000000 ? -1 : 1) * weight;
        vec[h2 % dim] += (h2 & 0x80000000 ? -1 : 1) * weight * 0.5;
    };
    const toks = tokenize(text), seen = new Map();
    for (const t of toks) seen.set(t, (seen.get(t) ?? 0) + 1);
    for (const ex of tokenizeExact(text)) if (!seen.has(ex)) seen.set(ex, 0.5);
    for (const [tok, rawWeight] of seen) {
        const w = Math.min(2.5, 1 + Math.log1p(rawWeight)), st = stemToken(tok);
        project(`tok:${tok}`, w * 1.4);
        if (st && st !== tok) project(`stem:${st}`, w * 1.2);
        if (tok.length >= 4) {
            const padded = `^${tok}$`;
            for (let i = 0; i + 3 <= padded.length; i++) project(`tri:${padded.slice(i, i + 3)}`, w * 0.38);
            for (let i = 0; i + 4 <= padded.length; i++) project(`quad:${padded.slice(i, i + 4)}`, w * 0.45);
        }
        const clusters = TOKEN_TO_CONCEPTS.get(tok) ?? TOKEN_TO_CONCEPTS.get(st);
        if (clusters) {
            for (const cid of clusters) project(`concept:${cid}`, w * 1.15);
        } else if (tok.length >= 5) {
            for (const [kw, cids] of TOKEN_TO_CONCEPTS) {
                if (kw.length >= 5 && (tok.startsWith(kw) || kw.startsWith(tok))) {
                    for (const cid of cids) project(`concept:${cid}`, w * 0.85);
                }
            }
        }
    }
    for (let i = 0; i + 1 < toks.length && i < 64; i++) project(`bi:${toks[i]}_${toks[i + 1]}`, 0.75);
    return normalizeVector(vec);
}

export function isLoopbackEndpoint(endpoint) {
    if (!endpoint || typeof endpoint !== "string") return false;
    try {
        const u = new URL(endpoint);
        return (u.protocol === "http:" || u.protocol === "https:") &&
            ["127.0.0.1", "localhost", "::1", "[::1]"].includes(u.hostname.toLowerCase());
    } catch { return false; }
}

function assertLoopback(endpoint) {
    if (!isLoopbackEndpoint(endpoint)) {
        throw new Error(`Refusing non-loopback semanticEndpoint "${endpoint}" — only 127.0.0.1/localhost/[::1] allowed`);
    }
}

async function fetchLocalHttpEmbeddings(texts, endpoint, model, timeoutMs = 8000) {
    assertLoopback(endpoint);
    const u = new URL(endpoint), pathLower = u.pathname.toLowerCase();
    const targetUrl = pathLower === "/" || pathLower === "" ? new URL("/api/embed", u).toString() : endpoint;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    const postJson = async (payload) => {
        const res = await fetch(targetUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload), redirect: "error", signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status} from ${targetUrl}`);
        return res.json();
    };
    try {
        if (pathLower.endsWith("/api/embeddings")) {
            const vectors = [];
            for (const prompt of texts) {
                const data = await postJson({ model, prompt });
                if (!Array.isArray(data?.embedding)) throw new Error(`Invalid Ollama embedding payload from ${targetUrl}`);
                vectors.push(normalizeVector(data.embedding));
            }
            return vectors;
        }
        const data = await postJson({ model, input: texts });
        const raw = Array.isArray(data?.embeddings) ? data.embeddings
            : Array.isArray(data?.data) ? [...data.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((d) => d.embedding)
            : Array.isArray(data?.embedding) && texts.length === 1 ? [data.embedding] : null;
        if (!raw) {
            throw new Error(Array.isArray(data?.embedding)
                ? `Single-embedding response from ${targetUrl} for batch of ${texts.length} texts`
                : `Unrecognized local embedding response from ${targetUrl}`);
        }
        if (raw.length !== texts.length) {
            throw new Error(`Local embedding count mismatch from ${targetUrl}: got ${raw.length}, expected ${texts.length}`);
        }
        return raw.map(normalizeVector);
    } finally { clearTimeout(timer); }
}

export async function tryLoadLocalOnnxEmbedder(model, loadTransformers = null) {
    const cacheKey = String(model ?? "");
    if (!cacheKey) return null;
    if (cachedOnnxPipelines.has(cacheKey)) return cachedOnnxPipelines.get(cacheKey);
    if (process.env.PLEXER_ENABLE_ONNX !== "1" && typeof loadTransformers !== "function") return null;
    try {
        const tf = typeof loadTransformers === "function" ? await loadTransformers(cacheKey) : await import("@huggingface/transformers");
        if (typeof tf?.pipeline !== "function") return null;
        const pipe = await tf.pipeline("feature-extraction", cacheKey, { local_files_only: true });
        const embedder = async (texts) => {
            const out = [];
            for (const t of texts) {
                const res = await pipe(t, { pooling: "mean", normalize: true });
                out.push(normalizeVector(res.data ?? res));
            }
            return out;
        };
        cachedOnnxPipelines.set(cacheKey, embedder);
        return embedder;
    } catch (err) {
        if (err instanceof TypeError || err instanceof ReferenceError || err instanceof SyntaxError) throw err;
        if (err && typeof err === "object" && ("code" in err || err instanceof Error)) return null;
        throw err;
    }
}

const offlineResult = (texts, dim, fallbackReason = null) => ({
    vectors: texts.map((t) => encodeOfflineLatentVector(t, dim)),
    model: DEFAULT_SEMANTIC_MODEL, provider: "offline-fallback", fallbackReason,
});

export async function embedTexts(texts, opts = {}) {
    const { model, endpoint, dim } = resolveConfig(opts);
    const checkCount = (res, label) => {
        if (!Array.isArray(res) || res.length !== texts.length) {
            throw new Error(`${label} returned ${Array.isArray(res) ? res.length : typeof res} vectors, expected ${texts.length}`);
        }
        return res;
    };
    if (typeof opts.embedFn === "function") {
        const res = checkCount(await opts.embedFn(texts, { model, endpoint, dim }), "Custom embedFn");
        return { vectors: res.map(normalizeVector), model, provider: "custom", fallbackReason: null };
    }
    if (endpoint) {
        assertLoopback(endpoint);
        try {
            return { vectors: await fetchLocalHttpEmbeddings(texts, endpoint, model, opts.timeoutMs ?? 8000), model, provider: "http-local", fallbackReason: null };
        } catch (err) {
            if (opts.fallbackOnUnavailable === false) throw err;
            return offlineResult(texts, dim, err instanceof Error ? err.message : String(err));
        }
    }
    if (model !== DEFAULT_SEMANTIC_MODEL) {
        const onnx = await tryLoadLocalOnnxEmbedder(model, opts._onnxLoader);
        if (onnx) return { vectors: checkCount(await onnx(texts), "ONNX embedder"), model, provider: "onnx-local", fallbackReason: null };
    }
    return offlineResult(texts, dim);
}

const docHash = (n, text, model) => `${model}:${n.body_hash ?? contentHash(text)}`;
const makeUpsertRow = (n, model, q, bodyHash, updatedAt) => ({
    nodeId: n.id, model, dim: q.dim, scale: q.scale, vector: q.vector, bodyHash, updatedAt,
});
const emptyBuildSummary = (model, dim) => ({
    model, dim, provider: "offline-fallback", totalNodes: 0, embedded: 0, skipped: 0, deleted: 0, elapsedMs: 0,
});

function buildNodeEmbeddingText(n, root, fileLineCache) {
    const base = `${n.name ?? ""} ${n.path ?? ""} ${n.signature ?? ""} ${n.summary ?? ""}`.trim();
    if (typeof n.body_text === "string" && n.body_text) return `${base}\n${n.body_text.slice(0, 1800)}`;
    if (!root || !n.path || !n.span) return base;
    let lines = fileLineCache.get(n.path);
    if (lines === undefined) {
        const txt = readSourceFile(join(root, n.path));
        lines = txt ? txt.split(/\r?\n/) : null;
        if (fileLineCache.size >= 8) fileLineCache.delete(fileLineCache.keys().next().value);
        fileLineCache.set(n.path, lines);
    }
    const sr = lines ? spanRange(n.span) : null;
    return sr ? `${base}\n${searchBody(lines.slice(Math.max(0, sr.start - 1), Math.min(lines.length, sr.end)).join("\n"), 1800)}`.trim() : base;
}

function prepareEmbeddingBuild(dir, opts, requestedModel, existingFilterModel) {
    const root = resolve(dir), outDir = contextDirFor(root, opts.contextDir);
    const graph = opts.graph ?? loadGraphCached(outDir);
    const nodes = Array.isArray(graph?.nodes) ? graph.nodes.filter((n) => n?.id) : [];
    if (!nodes.length) return { outDir, nodes, store: null };
    const store = openSqliteStore(outDir, { create: true });
    const { rows, isArray } = fetchAskDocRows(store, "SELECT node_id, model, body_hash FROM ask_embeddings", null);
    const existing = new Map();
    const allExistingIds = new Set();
    for (const r of rows) {
        const nodeId = isArray ? r[0] : r.node_id;
        const model = isArray ? r[1] : r.model;
        const bodyHash = isArray ? r[2] : r.body_hash;
        allExistingIds.add(nodeId);
        if (!existingFilterModel || model === existingFilterModel) existing.set(nodeId, bodyHash);
    }
    const liveIds = new Set(), fileLineCache = new Map(), pending = [];
    let skipped = 0;
    for (const n of nodes) {
        liveIds.add(n.id);
        const text = buildNodeEmbeddingText(n, root, fileLineCache);
        const hash = docHash(n, text, requestedModel);
        if (!opts.force && existing.get(n.id) === hash) skipped++;
        else pending.push({ n, text, hash });
    }
    return { outDir, nodes, store, pending, toDelete: [...allExistingIds].filter((id) => !liveIds.has(id)), skipped };
}

const encodeOfflineRows = (pending, dim, now, reuseHash = false) =>
    pending.map(({ n, text, hash }) => makeUpsertRow(
        n, DEFAULT_SEMANTIC_MODEL, quantizeFloat32ToInt8(encodeOfflineLatentVector(text, dim)),
        reuseHash ? hash : docHash(n, text, DEFAULT_SEMANTIC_MODEL), now,
    ));

function commitAndSummarize(prep, toUpsert, meta, t0) {
    withSqliteTransaction(prep.store, () => {
        if (prep.toDelete.length) deleteAskEmbeddingsByNodeIds(prep.store, prep.toDelete);
        if (toUpsert.length) upsertAskEmbeddingsBatch(prep.store, toUpsert);
    });
    evictEmbeddingsCacheForDir(prep.outDir);
    return {
        ...meta, totalNodes: prep.nodes.length, embedded: toUpsert.length,
        skipped: prep.skipped, deleted: prep.toDelete.length,
        elapsedMs: Number((performance.now() - t0).toFixed(1)),
    };
}

export function buildAskEmbeddingsSync(dir, opts = {}) {
    const t0 = performance.now(), dim = opts.dim ?? DEFAULT_SEMANTIC_DIM;
    const prep = prepareEmbeddingBuild(dir, opts, DEFAULT_SEMANTIC_MODEL, opts.force ? null : DEFAULT_SEMANTIC_MODEL);
    if (!prep.store) return emptyBuildSummary(DEFAULT_SEMANTIC_MODEL, dim);
    return commitAndSummarize(prep, encodeOfflineRows(prep.pending, dim, Date.now(), true), { model: DEFAULT_SEMANTIC_MODEL, dim, provider: "offline-fallback" }, t0);
}

export async function buildAskEmbeddings(dir, opts = {}) {
    const t0 = performance.now();
    const { model: requestedModel, endpoint, dim: defaultDim } = resolveConfig(opts);
    const prep = prepareEmbeddingBuild(dir, opts, requestedModel, opts.force ? null : (endpoint || opts.embedFn ? requestedModel : null));
    if (!prep.store) return emptyBuildSummary(opts.semanticModel ?? DEFAULT_SEMANTIC_MODEL, defaultDim);
    if (endpoint) assertLoopback(endpoint);

    let batchModel = null, batchProvider = null, batchDim = null, fallbackReason = null, fellBackMidRun = false;
    const batchSize = Math.max(1, Number(opts.batchSize ?? 64)), toUpsert = [], now = Date.now();
    for (let off = 0; off < prep.pending.length; off += batchSize) {
        const slice = prep.pending.slice(off, off + batchSize);
        const embedded = await embedTexts(slice.map((p) => p.text), opts);
        if (batchModel !== null && (embedded.model !== batchModel || embedded.provider !== batchProvider)) {
            if (embedded.provider === "offline-fallback" && opts.fallbackOnUnavailable !== false) {
                fellBackMidRun = true;
                fallbackReason = embedded.fallbackReason ?? fallbackReason ?? "provider fell back mid-batch";
                break;
            }
            throw new Error(`Inconsistent embedding provider/model across batches (${batchProvider}/${batchModel} vs ${embedded.provider}/${embedded.model})`);
        }
        batchModel = embedded.model;
        batchProvider = embedded.provider;
        fallbackReason = embedded.fallbackReason ?? fallbackReason;
        for (let i = 0; i < embedded.vectors.length; i++) {
            const q = quantizeFloat32ToInt8(embedded.vectors[i]);
            if (batchDim !== null && q.dim !== batchDim) throw new Error(`Inconsistent embedding dimension across batches (${batchDim} vs ${q.dim})`);
            batchDim = q.dim;
            const { n, text, hash } = slice[i];
            toUpsert.push(makeUpsertRow(n, batchModel, q, batchModel === requestedModel ? hash : docHash(n, text, batchModel), now));
        }
    }
    const finalRows = fellBackMidRun ? encodeOfflineRows(prep.pending, defaultDim, now) : toUpsert;
    const meta = fellBackMidRun
        ? { model: DEFAULT_SEMANTIC_MODEL, dim: defaultDim, provider: "offline-fallback", fallbackReason }
        : { model: batchModel ?? requestedModel, dim: batchDim || defaultDim, provider: batchProvider ?? "offline-fallback", fallbackReason };
    return commitAndSummarize(prep, finalRows, meta, t0);
}

function loadCachedEmbeddings(outDir, model = null) {
    const key = resolve(outDir), rev = sqliteWalRevision(key);
    if (!rev) return null;
    const cacheKey = `${key}\0${model ?? "*"}`, cached = embeddingsCache.get(cacheKey);
    if (cached && sameWalRevision(cached.rev, rev)) {
        embeddingsCache.delete(cacheKey);
        embeddingsCache.set(cacheKey, cached);
        return cached.rows;
    }
    const store = openSqliteStore(key, { create: false, readOnly: true });
    if (!store) return null;
    const rows = getAllAskEmbeddings(store, model);
    if (embeddingsCache.size >= 4) embeddingsCache.delete(embeddingsCache.keys().next().value);
    embeddingsCache.set(cacheKey, { rev, rows });
    return rows;
}

export function resolveSemanticQueryVectorSync(query, dim, opts = {}) {
    if (opts.semanticQueryVector) return normalizeVector(opts.semanticQueryVector);
    const { model, endpoint } = resolveConfig(opts);
    if (typeof opts.embedFn === "function") {
        const out = opts.embedFn([query], { model, endpoint, dim });
        if (out && typeof out.then === "function") {
            out.catch(() => {});
            if (opts.fallbackOnUnavailable === false) throw new Error("Async embedFn cannot be used with synchronous ask(); use askAsync() instead");
            return null;
        }
        return Array.isArray(out) && out[0] ? normalizeVector(out[0]) : null;
    }
    if (endpoint) {
        assertLoopback(endpoint);
        if (opts.fallbackOnUnavailable === false) throw new Error("HTTP semanticEndpoint cannot be used with synchronous ask(); use askAsync() instead");
        return null;
    }
    return encodeOfflineLatentVector(query, dim);
}

function hasSubwordOrTokenOverlap(qToks, qTrigrams, node) {
    if (!node) return false;
    const text = `${node.name ?? ""} ${node.path ?? ""} ${node.signature ?? ""} ${node.summary ?? ""}`.toLowerCase();
    for (const t of qToks) {
        const st = stemToken(t);
        if (text.includes(t) || text.includes(st.slice(0, Math.min(5, st.length)))) return true;
    }
    return qTrigrams.filter((tri) => text.includes(tri)).length >= 2;
}

export function querySemanticCandidates(dir, outDir, query, graph, opts = {}) {
    if (!outDir || !query) return [];
    const reqModel = opts.semanticModel ?? null;
    let rows = loadCachedEmbeddings(outDir, reqModel);
    if (!rows?.length && reqModel) rows = loadCachedEmbeddings(outDir, null);
    if (!rows?.length && !opts.semanticQueryVector && !opts.semanticEndpoint) {
        buildAskEmbeddingsSync(dir, { contextDir: outDir, graph });
        rows = loadCachedEmbeddings(outDir, DEFAULT_SEMANTIC_MODEL);
    }
    if (!rows?.length) return [];
    const activeModel = rows[0].model, dim = rows[0].dim || DEFAULT_SEMANTIC_DIM;
    const qVec = resolveSemanticQueryVectorSync(query, dim, { ...opts, semanticModel: opts.semanticModel ?? activeModel })
        ?? (dim === DEFAULT_SEMANTIC_DIM ? encodeOfflineLatentVector(query, dim) : null);
    if (!qVec?.length) return [];

    const isOffline = activeModel === DEFAULT_SEMANTIC_MODEL;
    const minSim = opts.semanticMinSim ?? (isOffline ? 0.28 : 0.34);
    const byId = graph?._byId, inPrefix = opts.inPrefix ?? null;
    const qToks = tokenize(query).filter((t) => t.length >= 3);
    const qTrigrams = qToks.flatMap((t) => (t.length >= 5 ? [t.slice(0, 3), t.slice(1, 4)] : []));
    const scored = [];
    for (const r of rows) {
        if (r.dim !== qVec.length || !r.scale) continue;
        const node = byId?.get(r.nodeId);
        if (inPrefix && node && !pathUnderPrefix(node.path, inPrefix)) continue;
        let dot = 0;
        for (let i = 0, len = Math.min(r.vector.length, qVec.length); i < len; i++) dot += r.vector[i] * qVec[i];
        const sim = dot * r.scale;
        if (sim < minSim || (isOffline && sim < 0.42 && byId && !hasSubwordOrTokenOverlap(qToks, qTrigrams, node))) continue;
        scored.push({ id: r.nodeId, sim, model: r.model });
    }
    return scored.sort((a, b) => b.sim - a.sim || a.id.localeCompare(b.id)).slice(0, opts.semanticTopK ?? 48);
}

export function fuseLexicalAndSemanticCandidates(singleCandidates, semanticCandidates, byId, testFactor, opts = {}) {
    if (!Array.isArray(semanticCandidates) || !semanticCandidates.length) return singleCandidates;
    const semWeight = Number.isFinite(opts.semanticWeight) ? opts.semanticWeight : 0.45;
    const inPrefix = opts.inPrefix ?? null;
    const sortedLex = [...singleCandidates].sort((a, b) => b.baseline - a.baseline || a.id.localeCompare(b.id));
    const candIds = new Set(sortedLex.map((c) => c.id));
    const semInfo = new Map();
    for (const s of semanticCandidates) {
        if (inPrefix) {
            const sn = byId?.get(s.id);
            if (!sn || !pathUnderPrefix(sn.path, inPrefix)) continue;
        }
        if (!semInfo.has(s.id)) semInfo.set(s.id, { rank: semInfo.size + 1, sim: s.sim });
    }
    const out = sortedLex.map((c) => {
        const info = semInfo.get(c.id);
        return { ...c, semantic: info?.sim ?? 0, baseline: c.baseline * (1 + (info ? semWeight * ((RRF_K + 1) / (RRF_K + info.rank)) * 0.55 : 0)) };
    });
    const rescueMinSim = opts.semanticRescueMinSim ?? 0.36;
    for (const [id, { rank, sim }] of semInfo) {
        const n = !candIds.has(id) && sim >= rescueMinSim ? byId.get(id) : null;
        if (!n) continue;
        const rankFactor = testFactor ? testFactor(n.path, n) : 1;
        const baseline = Math.min(0.62, sim * semWeight * ((RRF_K + 1) / (RRF_K + rank)) * 1.15) * rankFactor;
        if (baseline > 0) out.push({ id, n, lexical: 0, graph: 0, semantic: sim, rankFactor, baseline });
    }
    return out;
}
