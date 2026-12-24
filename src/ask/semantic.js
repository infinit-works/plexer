/** Opt-in local semantic hybrid search over SQLite v4 `ask_embeddings` (int8-quantized vectors). */
import { resolve } from "node:path";
import { loadGraphCached, registerGraphCacheClearer } from "../context/graph-store.js";
import { contextDirFor } from "../context/node-file.js";
import {
    deleteAskEmbeddingsByNodeIds, getAllAskEmbeddings, getSqliteMeta, openSqliteStore, quantizeFloat32ToInt8,
    sameWalRevision, sqliteWalRevision, upsertAskEmbeddingsBatch, withSqliteTransaction,
} from "../storage/sqlite-store.js";
import { tryRealpath } from "../util/fs.js";
import { contentHash, searchBody } from "../util/id.js";
import { pathUnderPrefix } from "../util/paths.js";
import { readSourceFile } from "../util/source.js";
import { resolveSafeRepoFile, spanRange } from "../util/spans.js";
import { fetchAskDocRows } from "./ask-cache.js";
import { RRF_K } from "./fuse.js";
import { stemToken, tokenize, tokenizeExact } from "./tokenize.js";

export const DEFAULT_SEMANTIC_MODEL = "plexer-subword-v1";
const DEFAULT_SEMANTIC_DIM = 128;
const MAX_ONNX_PIPELINES = 2;
const MAX_HTTP_EMBED_BYTES = 16 * 1024 * 1024;
const embeddingsCache = new Map();
const cachedOnnxPipelines = new Map();

function evictEmbeddingsCacheForDir(outDir) {
    const prefix = `${resolve(outDir)}\0`;
    for (const key of embeddingsCache.keys()) if (key.startsWith(prefix)) embeddingsCache.delete(key);
}
registerGraphCacheClearer((outDir) => {
    if (outDir != null) {
        evictEmbeddingsCacheForDir(outDir);
    } else {
        embeddingsCache.clear();
        cachedOnnxPipelines.clear();
    }
});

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

function normalizeVector(raw) {
    const arr = raw instanceof Float32Array ? new Float32Array(raw) : Float32Array.from(raw || []);
    let normSq = 0;
    for (let i = 0; i < arr.length; i++) {
        const v = arr[i];
        if (!Number.isFinite(v)) { arr[i] = 0; continue; }
        normSq += v * v;
    }
    if (Number.isFinite(normSq) && normSq > 0) {
        const inv = 1 / Math.sqrt(normSq);
        for (let i = 0; i < arr.length; i++) arr[i] *= inv;
    } else {
        arr.fill(0);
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

async function readBoundedJson(res, maxBytes, targetUrl) {
    const contentLen = Number(res.headers?.get?.("content-length") ?? 0);
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
        throw new Error(`Embedding response from ${targetUrl} exceeded ${maxBytes} bytes`);
    }
    if (!res.body || typeof res.body.getReader !== "function") {
        const text = await res.text();
        if (Buffer.byteLength(text, "utf8") > maxBytes) {
            throw new Error(`Embedding response from ${targetUrl} exceeded ${maxBytes} bytes`);
        }
        return JSON.parse(text);
    }
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => {});
                throw new Error(`Embedding response from ${targetUrl} exceeded ${maxBytes} bytes`);
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock?.();
    }
    return JSON.parse(Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8"));
}

async function fetchLocalHttpEmbeddings(texts, endpoint, model, timeoutMs = 8000) {
    assertLoopback(endpoint);
    const u = new URL(endpoint), pathLower = u.pathname.toLowerCase().replace(/\/+$/, "");
    const targetUrl = pathLower === "" ? new URL("/api/embed", u).toString() : endpoint;
    const postJson = async (payload) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        timer.unref?.();
        try {
            const res = await fetch(targetUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload), redirect: "error", signal: controller.signal });
            if (!res.ok) throw new Error(`HTTP ${res.status} from ${targetUrl}`);
            return await readBoundedJson(res, MAX_HTTP_EMBED_BYTES, targetUrl);
        } finally {
            clearTimeout(timer);
        }
    };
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
}

/** @internal */
export async function tryLoadLocalOnnxEmbedder(model, loadTransformers = null) {
    const cacheKey = String(model ?? "");
    if (!cacheKey) return null;
    if (cachedOnnxPipelines.has(cacheKey)) {
        const hit = cachedOnnxPipelines.get(cacheKey);
        cachedOnnxPipelines.delete(cacheKey);
        cachedOnnxPipelines.set(cacheKey, hit);
        return hit;
    }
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
        if (cachedOnnxPipelines.size >= MAX_ONNX_PIPELINES) {
            const oldest = cachedOnnxPipelines.keys().next().value;
            if (oldest !== undefined) cachedOnnxPipelines.delete(oldest);
        }
        cachedOnnxPipelines.set(cacheKey, embedder);
        return embedder;
    } catch (err) {
        if (err instanceof TypeError || err instanceof ReferenceError || err instanceof SyntaxError) throw err;
        const code = err && typeof err === "object" ? String(err.code ?? "") : "";
        const msg = err instanceof Error ? err.message : String(err);
        if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND" || code === "ENOENT" || /cannot find module|not found locally|local_files_only/i.test(msg)) {
            return null;
        }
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

const docHash = (n, text, model, dim = DEFAULT_SEMANTIC_DIM) => {
    const bodyPart = n.body_hash ?? contentHash(text);
    const metaPart = `${n.path ?? ""}\0${n.name ?? ""}\0${n.signature ?? ""}\0${n.summary ?? ""}\0${bodyPart}`;
    return `${model}:${dim}:${contentHash(metaPart)}`;
};
const makeUpsertRow = (n, model, q, bodyHash, updatedAt) => ({
    nodeId: n.id, model, dim: q.dim, scale: q.scale, vector: q.vector, bodyHash, updatedAt,
});
const emptyBuildSummary = (model, dim) => ({
    model, dim, provider: "offline-fallback", totalNodes: 0, embedded: 0, skipped: 0, deleted: 0, elapsedMs: 0,
});

function buildNodeEmbeddingText(n, rootCtx, fileLineCache) {
    const base = `${n.name ?? ""} ${n.path ?? ""} ${n.signature ?? ""} ${n.summary ?? ""}`.trim();
    if (typeof n.body_text === "string" && n.body_text) return `${base}\n${n.body_text.slice(0, 1800)}`;
    if (!rootCtx?.absRoot || !n.path || !n.span) return base;
    let lines = fileLineCache.get(n.path);
    if (lines === undefined) {
        let txt = null;
        const safe = resolveSafeRepoFile(rootCtx.absRoot, rootCtx.realRoot, n.path);
        if (safe) {
            try {
                txt = readSourceFile(safe.realFile, safe.stat);
            } catch (err) {
                if (!(err && typeof err === "object" && "code" in err)) throw err;
            }
        }
        lines = txt ? txt.split(/\r?\n/) : null;
        if (fileLineCache.size >= 8) fileLineCache.delete(fileLineCache.keys().next().value);
        fileLineCache.set(n.path, lines);
    }
    const sr = lines ? spanRange(n.span) : null;
    return sr ? `${base}\n${searchBody(lines.slice(Math.max(0, sr.start - 1), Math.min(lines.length, sr.end)).join("\n"), 1800)}`.trim() : base;
}

function prepareEmbeddingBuild(dir, opts, requestedModel) {
    const root = resolve(dir), realRoot = tryRealpath(root) ?? root, outDir = contextDirFor(root, opts.contextDir);
    const rootCtx = { absRoot: root, realRoot };
    const graph = opts.graph ?? loadGraphCached(outDir);
    const nodes = Array.isArray(graph?.nodes) ? graph.nodes.filter((n) => n?.id) : [];
    if (!nodes.length) return { outDir, nodes, store: null };
    const store = openSqliteStore(outDir, { create: true });
    const version = getSqliteMeta(store, "graph_version");
    const { rows, isArray } = fetchAskDocRows(store, "SELECT node_id, model, body_hash, dim FROM ask_embeddings", null);
    let existingDim = opts.dim ?? (requestedModel === DEFAULT_SEMANTIC_MODEL && !opts.embedFn && !opts.semanticEndpoint ? DEFAULT_SEMANTIC_DIM : null);
    const existing = new Map();
    const allExistingIds = new Set();
    for (const r of rows) {
        const nodeId = isArray ? r[0] : r.node_id;
        const model = isArray ? r[1] : r.model;
        const bodyHash = isArray ? r[2] : r.body_hash;
        allExistingIds.add(nodeId);
        if (model !== requestedModel) continue;
        const dim = isArray ? r[3] : r.dim;
        existingDim ??= dim;
        if (dim === existingDim) existing.set(nodeId, bodyHash);
    }
    const effDim = existingDim ?? opts.dim ?? DEFAULT_SEMANTIC_DIM;
    const liveIds = new Set(), fileLineCache = new Map(), pending = [];
    let skipped = 0;
    for (const n of nodes) {
        liveIds.add(n.id);
        const text = buildNodeEmbeddingText(n, rootCtx, fileLineCache);
        const hash = docHash(n, text, requestedModel, effDim);
        if (!opts.force && existing.get(n.id) === hash) skipped++;
        else pending.push({ n, text, hash });
    }
    return { outDir, nodes, store, version, existingDim: effDim, pending, toDelete: [...allExistingIds].filter((id) => !liveIds.has(id)), skipped };
}

const encodeOfflineRows = (pending, dim, now, reuseHash = false) =>
    pending.map(({ n, text, hash }) => makeUpsertRow(
        n, DEFAULT_SEMANTIC_MODEL, quantizeFloat32ToInt8(encodeOfflineLatentVector(text, dim)),
        reuseHash ? hash : docHash(n, text, DEFAULT_SEMANTIC_MODEL, dim), now,
    ));

function commitAndSummarize(prep, toUpsert, meta, t0) {
    withSqliteTransaction(prep.store, () => {
        if (prep.version !== getSqliteMeta(prep.store, "graph_version")) throw new Error("Graph changed during embedding. Retry with the current graph.");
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
    const prep = prepareEmbeddingBuild(dir, opts, DEFAULT_SEMANTIC_MODEL);
    if (!prep.store) return emptyBuildSummary(DEFAULT_SEMANTIC_MODEL, dim);
    return commitAndSummarize(prep, encodeOfflineRows(prep.pending, dim, Date.now(), true), { model: DEFAULT_SEMANTIC_MODEL, dim, provider: "offline-fallback" }, t0);
}

export async function buildAskEmbeddings(dir, opts = {}) {
    const t0 = performance.now();
    const { model: requestedModel, endpoint, dim: defaultDim } = resolveConfig(opts);
    const prep = prepareEmbeddingBuild(dir, opts, requestedModel);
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
            toUpsert.push(makeUpsertRow(n, batchModel, q, batchModel === requestedModel && q.dim === prep.existingDim ? hash : docHash(n, text, batchModel, q.dim), now));
        }
    }
    if (prep.skipped && (fellBackMidRun || batchProvider === "offline-fallback" && (batchModel !== requestedModel || endpoint))) {
        if (prep.version !== getSqliteMeta(prep.store, "graph_version")) throw new Error("Graph changed during embedding. Retry with the current graph.");
        const summary = buildAskEmbeddingsSync(dir, { ...opts, force: true });
        return { ...summary, fallbackReason, elapsedMs: Number((performance.now() - t0).toFixed(1)) };
    }
    if (prep.skipped && batchDim && batchDim !== prep.existingDim) throw new Error("Embedding dimension changed. Rebuild embeddings with force enabled.");
    const finalRows = fellBackMidRun ? encodeOfflineRows(prep.pending, defaultDim, now) : toUpsert;
    const meta = fellBackMidRun
        ? { model: DEFAULT_SEMANTIC_MODEL, dim: defaultDim, provider: "offline-fallback", fallbackReason }
        : { model: batchModel ?? requestedModel, dim: batchDim || prep.existingDim || defaultDim, provider: batchProvider ?? "offline-fallback", fallbackReason };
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

/** @internal */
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
    const { model: activeModel, endpoint } = resolveConfig(opts);
    const isOffline = activeModel === DEFAULT_SEMANTIC_MODEL;
    let rows = loadCachedEmbeddings(outDir, activeModel);
    const validNodeCount = Array.isArray(graph?.nodes) ? graph.nodes.reduce((acc, n) => acc + (n?.id ? 1 : 0), 0) : 0;
    if (opts.autoBuildEmbeddings === true && isOffline && !opts.semanticQueryVector && !endpoint && !opts.embedFn &&
        (!rows?.length || rows.length < validNodeCount)) {
        if (!rows?.length && loadCachedEmbeddings(outDir, null)?.length) return [];
        buildAskEmbeddingsSync(dir, { contextDir: outDir, graph, dim: rows?.[0]?.dim });
        rows = loadCachedEmbeddings(outDir, activeModel);
    }
    if (!rows?.length) return [];
    if (!isOffline && !opts.semanticQueryVector && !opts.embedFn && !endpoint) return [];
    const dim = rows[0].dim || DEFAULT_SEMANTIC_DIM;
    const qVec = resolveSemanticQueryVectorSync(query, dim, opts);
    if (!qVec?.length) return [];

    const minSim = opts.semanticMinSim ?? (isOffline ? 0.28 : 0.34);
    const byId = graph?._byId, inPrefix = opts.inPrefix ?? null;
    const qToks = tokenize(query).filter((t) => t.length >= 3);
    const qTrigrams = qToks.flatMap((t) => (t.length >= 5 ? [t.slice(0, 3), t.slice(1, 4)] : []));
    const scored = [];
    for (const r of rows) {
        if (r.dim !== qVec.length || !r.scale || !Number.isFinite(r.scale)) continue;
        const node = byId?.get(r.nodeId);
        if (inPrefix && (!node || !pathUnderPrefix(node.path, inPrefix))) continue;
        let dot = 0;
        for (let i = 0, len = Math.min(r.vector.length, qVec.length); i < len; i++) dot += r.vector[i] * qVec[i];
        const sim = dot * r.scale;
        if (!Number.isFinite(sim) || sim < minSim || (isOffline && sim < 0.42 && byId && !hasSubwordOrTokenOverlap(qToks, qTrigrams, node))) continue;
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
