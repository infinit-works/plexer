/**
 * Opt-in local semantic hybrid search over SQLite v4 `ask_embeddings` (int8-quantized vectors).
 *
 * Supports:
 *  1. Custom `embedFn(texts, opts)` (for tests/plugins)
 *  2. Local loopback HTTP providers (Ollama `/api/embed` or `/api/embeddings`, OpenAI-compatible `/v1/embeddings` on `127.0.0.1` / `localhost`)
 *  3. Optional lazily-loaded local WASM/ONNX embedding package (offline `local_files_only`)
 *  4. Always-available zero-dependency offline subword/co-occurrence latent vector fallback (`plexer-subword-v1`)
 */
import { join, resolve } from "node:path";
import { MessageChannel, Worker, receiveMessageOnPort } from "node:worker_threads";
import { registerGraphCacheClearer } from "../context/graph-store.js";
import { contextDirFor } from "../context/node-file.js";
import { loadGraphCached } from "../context/graph-store.js";
import {
    deleteAskEmbeddingsByNodeIds,
    getAllAskEmbeddings,
    openSqliteStore,
    prepareArrayStmt,
    prepareStmt,
    quantizeFloat32ToInt8,
    sameWalRevision,
    sqliteWalRevision,
    upsertAskEmbeddingsBatch,
    withSqliteTransaction,
} from "../storage/sqlite-store.js";
import { contentHash, searchBody } from "../util/id.js";
import { readSourceFile } from "../util/source.js";
import { spanRange } from "../util/span.js";
import { pathUnderPrefix } from "../util/paths.js";
import { stemToken, tokenize, tokenizeExact } from "./tokenize.js";

export const DEFAULT_SEMANTIC_MODEL = "plexer-subword-v1";
export const DEFAULT_SEMANTIC_DIM = 128;

const MAX_EMBEDDINGS_CACHE = 4;
const embeddingsCache = new Map();

registerGraphCacheClearer((outDir) => {
    if (outDir !== undefined && outDir !== null)
        embeddingsCache.delete(resolve(outDir));
    else
        embeddingsCache.clear();
});

// Deterministic FNV-1a 32-bit string hash + secondary mixing hash for signed projection
function hash32(str, seed = 0x811c9dc5) {
    let h = seed >>> 0;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h;
}

// Curated software-engineering concept clusters for zero-dependency semantic bridging
const CONCEPT_GROUPS = [
    ["auth", "jwt", "token", "oauth", "pkce", "session", "bearer", "verify", "signature", "credential", "login", "cookie", "csrf"],
    ["retry", "backoff", "jitter", "exponential", "circuit", "breaker", "timeout", "throttle", "rate", "quota", "bucket", "limit"],
    ["cache", "warm", "warmup", "prefetch", "hydrat", "evict", "lru", "ttl", "stale", "snapshot", "memo"],
    ["checkpoint", "atomic", "fsync", "temp", "tempfile", "rename", "recover", "recovery", "crash", "durable", "flush", "persist"],
    ["wal", "checksum", "crc", "crc32", "frame", "record", "segment", "compact", "compaction", "tombstone", "sst", "lsm"],
    ["bloom", "probabilistic", "membership", "filter", "bitmap", "hash", "digest", "merkle", "sha", "sha256", "sha512", "hmac"],
    ["schedule", "scheduler", "cron", "heap", "priority", "queue", "dispatch", "worker", "job", "task", "poll"],
    ["spring", "harmonic", "velocity", "damping", "physics", "motion", "interpolat", "tween", "easing", "animation"],
    ["undo", "redo", "history", "snapshot", "stack", "revers", "edit", "delta", "patch", "diff"],
    ["lock", "lease", "mutex", "renew", "advisory", "contention", "concurrent", "transaction", "deadlock"],
    ["parse", "parser", "lexer", "lex", "ast", "syntax", "grammar", "tokenize", "scan", "tree"],
    ["serialize", "deserial", "encode", "decode", "varint", "leb128", "bitwidth", "pack", "unpack", "buffer", "wire", "codec", "protocol"],
    ["graph", "edge", "caller", "callee", "traverse", "cycle", "blast", "impact", "depend", "import", "reexport", "barrel"],
    ["test", "spec", "assert", "expect", "mock", "fixture", "coverage", "unit", "suite"],
    ["sqlite", "sql", "index", "posting", "bm25", "query", "schema", "migrate", "migration", "table"],
    ["tls", "ssl", "x509", "certificate", "cert", "pin", "pinning", "mtls", "handshake", "cipher"],
    ["socket", "ipc", "pipe", "rpc", "daemon", "stream", "websocket", "frame", "hangup", "eof"],
    ["histogram", "percentile", "p99", "p95", "p50", "latency", "metric", "telemetry", "rollup", "meter"],
    ["raft", "quorum", "election", "leader", "vote", "consensus", "shard", "replica", "partition"],
    ["ui", "layout", "viewport", "responsive", "breakpoint", "render", "template", "component", "widget", "bound", "clipping"],
];

const TOKEN_TO_CONCEPTS = new Map();
for (let ci = 0; ci < CONCEPT_GROUPS.length; ci++) {
    for (const kw of CONCEPT_GROUPS[ci]) {
        let list = TOKEN_TO_CONCEPTS.get(kw);
        if (!list) {
            list = [];
            TOKEN_TO_CONCEPTS.set(kw, list);
        }
        list.push(ci);
    }
}

function projectFeature(vec, dim, key, weight) {
    const h1 = hash32(key, 0x811c9dc5);
    const h2 = hash32(key, 0x9e3779b9);
    const idx1 = h1 % dim;
    const sign1 = (h1 & 0x80000000) ? -1 : 1;
    vec[idx1] += sign1 * weight;
    const idx2 = h2 % dim;
    const sign2 = (h2 & 0x80000000) ? -1 : 1;
    vec[idx2] += sign2 * weight * 0.5;
}

/**
 * Deterministic zero-dependency subword + stem + concept-cluster + bigram latent vector encoder.
 * Produces an L2-normalized `Float32Array(dim)`.
 */
function projectLatentTokenFeatures(vec, dim, tok, w) {
    projectFeature(vec, dim, `tok:${tok}`, w * 1.4);
    const st = stemToken(tok);
    if (st && st !== tok) projectFeature(vec, dim, `stem:${st}`, w * 1.2);
    if (tok.length >= 4) {
        const padded = `^${tok}$`;
        for (let i = 0; i + 3 <= padded.length; i++) projectFeature(vec, dim, `tri:${padded.slice(i, i + 3)}`, w * 0.38);
        for (let i = 0; i + 4 <= padded.length; i++) projectFeature(vec, dim, `quad:${padded.slice(i, i + 4)}`, w * 0.45);
    }
    const clusters = TOKEN_TO_CONCEPTS.get(tok) ?? TOKEN_TO_CONCEPTS.get(st);
    if (clusters) {
        for (const cid of clusters) projectFeature(vec, dim, `concept:${cid}`, w * 1.15);
        return;
    }
    if (tok.length < 5) return;
    for (const [kw, cids] of TOKEN_TO_CONCEPTS) {
        if (kw.length >= 5 && (tok.startsWith(kw) || kw.startsWith(tok))) {
            for (const cid of cids) projectFeature(vec, dim, `concept:${cid}`, w * 0.85);
        }
    }
}

export function encodeOfflineLatentVector(text, dim = DEFAULT_SEMANTIC_DIM) {
    const vec = new Float32Array(dim);
    if (!text || typeof text !== "string") return vec;
    const toks = tokenize(text);
    const seen = new Map();
    for (const t of toks) seen.set(t, (seen.get(t) ?? 0) + 1);
    for (const ex of tokenizeExact(text)) {
        if (!seen.has(ex)) seen.set(ex, 0.5);
    }
    for (const [tok, rawWeight] of seen) projectLatentTokenFeatures(vec, dim, tok, Math.min(2.5, 1 + Math.log1p(rawWeight)));
    for (let i = 0; i + 1 < toks.length && i < 64; i++) {
        projectFeature(vec, dim, `bi:${toks[i]}_${toks[i + 1]}`, 0.75);
    }
    let normSq = 0;
    for (let i = 0; i < dim; i++) normSq += vec[i] * vec[i];
    if (normSq > 0) {
        const inv = 1 / Math.sqrt(normSq);
        for (let i = 0; i < dim; i++) vec[i] *= inv;
    }
    return vec;
}

/** Validate that `endpoint` points strictly to a local loopback host (`127.0.0.1`, `localhost`, `[::1]`). */
export function isLoopbackEndpoint(endpoint) {
    if (!endpoint || typeof endpoint !== "string")
        return false;
    try {
        const u = new URL(endpoint);
        if (u.protocol !== "http:" && u.protocol !== "https:")
            return false;
        const host = u.hostname.toLowerCase();
        return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
    }
    catch {
        return false;
    }
}

function normalizeVector(raw) {
    const arr = raw instanceof Float32Array ? raw : Float32Array.from(raw || []);
    let normSq = 0;
    for (let i = 0; i < arr.length; i++)
        normSq += arr[i] * arr[i];
    if (normSq > 0) {
        const inv = 1 / Math.sqrt(normSq);
        for (let i = 0; i < arr.length; i++)
            arr[i] *= inv;
    }
    return arr;
}

async function fetchLocalHttpEmbeddings(texts, endpoint, model, timeoutMs = 8000) {
    if (!isLoopbackEndpoint(endpoint))
        throw new Error(`Refusing non-loopback semanticEndpoint "${endpoint}" — only 127.0.0.1/localhost/[::1] allowed`);
    const u = new URL(endpoint);
    const pathLower = u.pathname.toLowerCase();
    const isOpenAi = pathLower.endsWith("/v1/embeddings");
    const isLegacyOllama = pathLower.endsWith("/api/embeddings");
    const targetUrl = (pathLower === "/" || pathLower === "")
        ? new URL("/api/embed", u).toString()
        : endpoint;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
        if (isLegacyOllama) {
            const vectors = [];
            for (const text of texts) {
                const res = await fetch(targetUrl, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ model, prompt: text }),
                    signal: controller.signal,
                });
                if (!res.ok)
                    throw new Error(`HTTP ${res.status} from ${targetUrl}`);
                const data = await res.json();
                if (!Array.isArray(data?.embedding))
                    throw new Error(`Invalid Ollama embedding payload from ${targetUrl}`);
                vectors.push(normalizeVector(data.embedding));
            }
            return vectors;
        }
        const body = isOpenAi
            ? { model, input: texts }
            : { model, input: texts };
        const res = await fetch(targetUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
            signal: controller.signal,
        });
        if (!res.ok)
            throw new Error(`HTTP ${res.status} from ${targetUrl}`);
        const data = await res.json();
        if (Array.isArray(data?.embeddings))
            return data.embeddings.map(normalizeVector);
        if (Array.isArray(data?.data)) {
            const sorted = [...data.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
            return sorted.map((d) => normalizeVector(d.embedding));
        }
        if (Array.isArray(data?.embedding))
            return [normalizeVector(data.embedding)];
        throw new Error(`Unrecognized local embedding response from ${targetUrl}`);
    }
    finally {
        clearTimeout(timer);
    }
}

let cachedOnnxPipeline = undefined;
async function tryLoadLocalOnnxEmbedder(model) {
    if (cachedOnnxPipeline !== undefined)
        return cachedOnnxPipeline;
    if (process.env.PLEXER_ENABLE_ONNX !== "1")
        return null;
    try {
        const tf = await import("@huggingface/transformers");
        if (typeof tf?.pipeline === "function") {
            const pipe = await tf.pipeline("feature-extraction", model, { local_files_only: true });
            cachedOnnxPipeline = async (texts) => {
                const out = [];
                for (const t of texts) {
                    const res = await pipe(t, { pooling: "mean", normalize: true });
                    out.push(normalizeVector(res.data ?? res));
                }
                return out;
            };
            return cachedOnnxPipeline;
        }
    }
    catch {
        cachedOnnxPipeline = null;
        return null;
    }
    cachedOnnxPipeline = null;
    return null;
}

/**
 * Embed an array of texts using:
 *  1. `opts.embedFn` if provided
 *  2. Local loopback HTTP endpoint (`opts.semanticEndpoint`)
 *  3. Optional local WASM/ONNX package if `PLEXER_ENABLE_ONNX=1` and installed locally
 *  4. Always-available zero-dependency offline subword/co-occurrence latent fallback
 */
export async function embedTexts(texts, opts = {}) {
    const model = opts.semanticModel ?? process.env.PLEXER_SEMANTIC_MODEL ?? DEFAULT_SEMANTIC_MODEL;
    const endpoint = opts.semanticEndpoint ?? process.env.PLEXER_SEMANTIC_ENDPOINT ?? null;
    const dim = opts.dim ?? DEFAULT_SEMANTIC_DIM;

    if (typeof opts.embedFn === "function") {
        const res = await opts.embedFn(texts, { model, endpoint, dim });
        return {
            vectors: res.map(normalizeVector),
            model,
            provider: "custom",
            fallbackReason: null,
        };
    }

    if (endpoint) {
        if (!isLoopbackEndpoint(endpoint))
            throw new Error(`Refusing non-loopback semanticEndpoint "${endpoint}" — only 127.0.0.1/localhost/[::1] allowed`);
        try {
            const vectors = await fetchLocalHttpEmbeddings(texts, endpoint, model, opts.timeoutMs ?? 8000);
            return { vectors, model, provider: "http-local", fallbackReason: null };
        }
        catch (err) {
            if (opts.fallbackOnUnavailable === false)
                throw err;
            const vectors = texts.map((t) => encodeOfflineLatentVector(t, dim));
            return {
                vectors,
                model: DEFAULT_SEMANTIC_MODEL,
                provider: "offline-fallback",
                fallbackReason: err instanceof Error ? err.message : String(err),
            };
        }
    }

    if (model !== DEFAULT_SEMANTIC_MODEL) {
        const onnx = await tryLoadLocalOnnxEmbedder(model);
        if (onnx) {
            const vectors = await onnx(texts);
            return { vectors, model, provider: "onnx-local", fallbackReason: null };
        }
    }

    return {
        vectors: texts.map((t) => encodeOfflineLatentVector(t, dim)),
        model: DEFAULT_SEMANTIC_MODEL,
        provider: "offline-fallback",
        fallbackReason: null,
    };
}

function buildNodeEmbeddingText(n, root, fileLineCache) {
    const base = `${n.name ?? ""} ${n.path ?? ""} ${n.signature ?? ""} ${n.summary ?? ""}`.trim();
    if (typeof n.body_text === "string" && n.body_text)
        return `${base}\n${n.body_text.slice(0, 1800)}`;
    if (!root || !n.path || !n.span)
        return base;
    let lines = fileLineCache.get(n.path);
    if (lines === undefined) {
        const txt = readSourceFile(join(root, n.path));
        lines = txt ? txt.split(/\r?\n/) : null;
        if (fileLineCache.size >= 8)
            fileLineCache.delete(fileLineCache.keys().next().value);
        fileLineCache.set(n.path, lines);
    }
    if (!lines)
        return base;
    const sr = spanRange(n.span);
    if (!sr)
        return base;
    const slice = lines.slice(Math.max(0, sr.start - 1), Math.min(lines.length, sr.end)).join("\n");
    return `${base}\n${searchBody(slice, 1800)}`.trim();
}

function computeEmbeddingDocHash(n, text, modelTag) {
    const core = n.body_hash ?? contentHash(text);
    return `${modelTag}:${core}`;
}

function readExistingEmbeddingHashes(store, model) {
    const map = new Map();
    const sql = model
        ? "SELECT node_id, body_hash FROM ask_embeddings WHERE model = ?"
        : "SELECT node_id, body_hash FROM ask_embeddings";
    const arrStmt = prepareArrayStmt(store, sql);
    const rows = arrStmt ? (model ? arrStmt.all(model) : arrStmt.all()) : (model ? prepareStmt(store, sql).all(model) : prepareStmt(store, sql).all());
    for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        if (arrStmt)
            map.set(r[0], r[1]);
        else
            map.set(r.node_id, r.body_hash);
    }
    return map;
}

function collectEmbeddingTargets(dir, opts) {
    const root = resolve(dir);
    const outDir = contextDirFor(root, opts.contextDir);
    const graph = opts.graph ?? loadGraphCached(outDir);
    if (!graph || !Array.isArray(graph.nodes))
        return { root, outDir, nodes: [] };
    const nodes = graph.nodes.filter((n) => n && n.id);
    return { root, outDir, nodes };
}

/**
 * Synchronously build/update offline int8 embeddings (`plexer-subword-v1`) in SQLite v4 `ask_embeddings`.
 */
export function buildAskEmbeddingsSync(dir, opts = {}) {
    const t0 = performance.now();
    const { root, outDir, nodes } = collectEmbeddingTargets(dir, opts);
    if (nodes.length === 0) {
        return { model: DEFAULT_SEMANTIC_MODEL, dim: DEFAULT_SEMANTIC_DIM, provider: "offline-fallback", totalNodes: 0, embedded: 0, skipped: 0, deleted: 0, elapsedMs: 0 };
    }
    const store = openSqliteStore(outDir, { create: true });
    const model = DEFAULT_SEMANTIC_MODEL;
    const dim = opts.dim ?? DEFAULT_SEMANTIC_DIM;
    const existing = opts.force ? new Map() : readExistingEmbeddingHashes(store, model);
    const liveIds = new Set();
    const fileLineCache = new Map();
    const toUpsert = [];
    let skipped = 0;
    const now = Date.now();
    for (const n of nodes) {
        liveIds.add(n.id);
        const text = buildNodeEmbeddingText(n, root, fileLineCache);
        const bHash = computeEmbeddingDocHash(n, text, model);
        if (!opts.force && existing.get(n.id) === bHash) {
            skipped++;
            continue;
        }
        const vec = encodeOfflineLatentVector(text, dim);
        const q = quantizeFloat32ToInt8(vec);
        toUpsert.push({
            nodeId: n.id,
            model,
            dim: q.dim,
            scale: q.scale,
            vector: q.vector,
            bodyHash: bHash,
            updatedAt: now,
        });
    }
    const toDelete = [];
    for (const oldId of existing.keys()) {
        if (!liveIds.has(oldId))
            toDelete.push(oldId);
    }
    withSqliteTransaction(store, () => {
        if (toDelete.length > 0)
            deleteAskEmbeddingsByNodeIds(store, toDelete);
        if (toUpsert.length > 0)
            upsertAskEmbeddingsBatch(store, toUpsert);
    });
    embeddingsCache.delete(resolve(outDir));
    return {
        model,
        dim,
        provider: "offline-fallback",
        totalNodes: nodes.length,
        embedded: toUpsert.length,
        skipped,
        deleted: toDelete.length,
        elapsedMs: Number((performance.now() - t0).toFixed(1)),
    };
}

/**
 * Build and persist int8-quantized semantic embeddings in SQLite v4 `ask_embeddings`.
 * Supports local loopback endpoints (Ollama / OpenAI-compatible), optional local WASM/ONNX,
 * custom `embedFn`, and zero-dependency offline fallback (`plexer-subword-v1`).
 */
export async function buildAskEmbeddings(dir, opts = {}) {
    const t0 = performance.now();
    const { root, outDir, nodes } = collectEmbeddingTargets(dir, opts);
    if (nodes.length === 0) {
        return {
            model: opts.semanticModel ?? DEFAULT_SEMANTIC_MODEL,
            dim: opts.dim ?? DEFAULT_SEMANTIC_DIM,
            provider: "offline-fallback",
            totalNodes: 0,
            embedded: 0,
            skipped: 0,
            deleted: 0,
            elapsedMs: 0,
        };
    }
    const endpoint = opts.semanticEndpoint ?? process.env.PLEXER_SEMANTIC_ENDPOINT ?? null;
    if (endpoint && !isLoopbackEndpoint(endpoint))
        throw new Error(`Refusing non-loopback semanticEndpoint "${endpoint}" — only 127.0.0.1/localhost/[::1] allowed`);

    const requestedModel = opts.semanticModel ?? process.env.PLEXER_SEMANTIC_MODEL ?? DEFAULT_SEMANTIC_MODEL;
    const store = openSqliteStore(outDir, { create: true });
    const existing = opts.force ? new Map() : readExistingEmbeddingHashes(store, endpoint || opts.embedFn ? requestedModel : null);
    const liveIds = new Set();
    const fileLineCache = new Map();
    const pendingNodes = [];
    const pendingTexts = [];
    const pendingHashes = [];
    let skipped = 0;

    for (const n of nodes) {
        liveIds.add(n.id);
        const text = buildNodeEmbeddingText(n, root, fileLineCache);
        const bHash = computeEmbeddingDocHash(n, text, requestedModel);
        if (!opts.force && existing.get(n.id) === bHash) {
            skipped++;
            continue;
        }
        pendingNodes.push(n);
        pendingTexts.push(text);
        pendingHashes.push(bHash);
    }

    const toDelete = [];
    for (const oldId of existing.keys()) {
        if (!liveIds.has(oldId))
            toDelete.push(oldId);
    }

    let resolvedModel = requestedModel;
    let provider = "offline-fallback";
    let fallbackReason = null;
    let dim = opts.dim ?? DEFAULT_SEMANTIC_DIM;
    const batchSize = Math.max(1, Number(opts.batchSize ?? 64));
    const toUpsert = [];
    const now = Date.now();

    for (let off = 0; off < pendingTexts.length; off += batchSize) {
        const textSlice = pendingTexts.slice(off, off + batchSize);
        const embedded = await embedTexts(textSlice, opts);
        resolvedModel = embedded.model;
        provider = embedded.provider;
        fallbackReason = embedded.fallbackReason ?? fallbackReason;
        for (let i = 0; i < embedded.vectors.length; i++) {
            const vec = embedded.vectors[i];
            dim = vec.length || dim;
            const q = quantizeFloat32ToInt8(vec);
            const n = pendingNodes[off + i];
            const bHash = resolvedModel === requestedModel
                ? pendingHashes[off + i]
                : computeEmbeddingDocHash(n, pendingTexts[off + i], resolvedModel);
            toUpsert.push({
                nodeId: n.id,
                model: resolvedModel,
                dim: q.dim,
                scale: q.scale,
                vector: q.vector,
                bodyHash: bHash,
                updatedAt: now,
            });
        }
    }

    withSqliteTransaction(store, () => {
        if (toDelete.length > 0)
            deleteAskEmbeddingsByNodeIds(store, toDelete);
        if (toUpsert.length > 0)
            upsertAskEmbeddingsBatch(store, toUpsert);
    });
    embeddingsCache.delete(resolve(outDir));

    return {
        model: resolvedModel,
        dim,
        provider,
        fallbackReason,
        totalNodes: nodes.length,
        embedded: toUpsert.length,
        skipped,
        deleted: toDelete.length,
        elapsedMs: Number((performance.now() - t0).toFixed(1)),
    };
}

function loadCachedEmbeddings(outDir, model = null) {
    const key = resolve(outDir);
    const rev = sqliteWalRevision(key);
    if (!rev)
        return null;
    const cacheKey = `${key}\0${model ?? "*"}`;
    const cached = embeddingsCache.get(cacheKey);
    if (cached && sameWalRevision(cached.rev, rev)) {
        embeddingsCache.delete(cacheKey);
        embeddingsCache.set(cacheKey, cached);
        return cached.rows;
    }
    const store = openSqliteStore(key, { create: false, readOnly: true });
    if (!store)
        return null;
    const rows = getAllAskEmbeddings(store, model);
    if (embeddingsCache.size >= MAX_EMBEDDINGS_CACHE) {
        const oldest = embeddingsCache.keys().next().value;
        if (oldest !== undefined)
            embeddingsCache.delete(oldest);
    }
    embeddingsCache.set(cacheKey, { rev, rows });
    return rows;
}

function scoreInt8Cosine(rowVector, scale, queryVec) {
    const len = Math.min(rowVector.length, queryVec.length);
    if (len === 0 || !scale)
        return 0;
    let dot = 0;
    for (let i = 0; i < len; i++)
        dot += rowVector[i] * queryVec[i];
    return dot * scale;
}

function hasSubwordOrTokenOverlap(qToks, qTrigrams, node) {
    if (!node)
        return false;
    const text = `${node.name ?? ""} ${node.path ?? ""} ${node.signature ?? ""} ${node.summary ?? ""}`.toLowerCase();
    for (const t of qToks) {
        if (text.includes(t) || text.includes(stemToken(t).slice(0, Math.min(5, stemToken(t).length))))
            return true;
    }
    if (qTrigrams.length > 0) {
        let triHits = 0;
        for (const tri of qTrigrams) {
            if (text.includes(tri))
                triHits++;
        }
        if (triHits >= 2)
            return true;
    }
    return false;
}

const SYNC_WORKER_CODE = `
const { workerData } = require("node:worker_threads");
const { signalBuf, port, texts, endpoint, model, timeoutMs } = workerData;
const ctrl = new Int32Array(signalBuf);
(async () => {
    try {
        const u = new URL(endpoint);
        const pathLower = u.pathname.toLowerCase();
        const isLegacyOllama = pathLower.endsWith("/api/embeddings");
        const targetUrl = (pathLower === "/" || pathLower === "") ? new URL("/api/embed", u).toString() : endpoint;
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), timeoutMs);
        const body = isLegacyOllama ? { model, prompt: texts[0] } : { model, input: texts };
        const res = await fetch(targetUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
            signal: ac.signal,
        });
        clearTimeout(timer);
        if (!res.ok) throw new Error("HTTP " + res.status);
        const data = await res.json();
        let vec = null;
        if (Array.isArray(data?.embeddings)) vec = data.embeddings[0];
        else if (Array.isArray(data?.data)) vec = [...data.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))[0]?.embedding;
        else if (Array.isArray(data?.embedding)) vec = data.embedding;
        if (!Array.isArray(vec)) throw new Error("Unrecognized embedding response");
        port.postMessage({ ok: true, vector: vec });
    } catch (err) {
        port.postMessage({ ok: false, error: err && err.message ? err.message : String(err) });
    } finally {
        try { port.close(); } catch (err) { if (err?.code !== "ERR_IPC_CHANNEL_CLOSED") throw err; }
        Atomics.store(ctrl, 0, 1);
        Atomics.notify(ctrl, 0, 1);
    }
})();
`;

function fetchLocalHttpVectorSync(text, endpoint, model, timeoutMs = 8000) {
    if (!isLoopbackEndpoint(endpoint))
        throw new Error(`Refusing non-loopback semanticEndpoint "${endpoint}" — only 127.0.0.1/localhost/[::1] allowed`);
    const signalBuf = new SharedArrayBuffer(4);
    const ctrl = new Int32Array(signalBuf);
    const { port1, port2 } = new MessageChannel();
    let workerErr = null;
    const worker = new Worker(SYNC_WORKER_CODE, {
        eval: true,
        workerData: { signalBuf, port: port2, texts: [text], endpoint, model, timeoutMs },
        transferList: [port2],
    });
    worker.on("error", (err) => {
        workerErr = err.message;
        Atomics.store(ctrl, 0, 1);
        Atomics.notify(ctrl, 0, 1);
    });
    Atomics.wait(ctrl, 0, 0, timeoutMs + 500);
    const msg = receiveMessageOnPort(port1)?.message ?? null;
    try { port1.close(); } catch (err) { if (err?.code !== "ERR_IPC_CHANNEL_CLOSED") throw err; }
    void worker.terminate().catch((err) => (err?.code === "ERR_WORKER_NOT_RUNNING" ? null : String(err?.message ?? err)));
    if (workerErr)
        throw new Error(workerErr);
    if (!msg || !msg.ok)
        throw new Error(msg?.error ?? `Timed out fetching local embeddings from ${endpoint}`);
    return normalizeVector(msg.vector);
}

/**
 * Resolve a normalized semantic query vector synchronously when possible
 * (precomputed `semanticQueryVector`, sync `embedFn`, loopback HTTP via Worker, or offline latent vector).
 */
export function resolveSemanticQueryVectorSync(query, dim, opts = {}) {
    if (opts.semanticQueryVector)
        return normalizeVector(opts.semanticQueryVector);
    const model = opts.semanticModel ?? process.env.PLEXER_SEMANTIC_MODEL ?? DEFAULT_SEMANTIC_MODEL;
    const endpoint = opts.semanticEndpoint ?? process.env.PLEXER_SEMANTIC_ENDPOINT ?? null;
    if (typeof opts.embedFn === "function") {
        const out = opts.embedFn([query], { model, endpoint, dim });
        if (out && typeof out.then !== "function" && Array.isArray(out) && out[0])
            return normalizeVector(out[0]);
    }
    if (endpoint) {
        if (!isLoopbackEndpoint(endpoint))
            throw new Error(`Refusing non-loopback semanticEndpoint "${endpoint}" — only 127.0.0.1/localhost/[::1] allowed`);
        try {
            return fetchLocalHttpVectorSync(query, endpoint, model, opts.timeoutMs ?? 8000);
        }
        catch (err) {
            if (opts.fallbackOnUnavailable === false)
                throw err;
            return null;
        }
    }
    return encodeOfflineLatentVector(query, dim);
}

/**
 * Query int8 semantic embeddings in `ask_embeddings` (building offline vectors lazily if missing)
 * and return top-K `{ id, sim, model }` candidates above the calibrated similarity floor.
 */
function loadSemanticRowsWithFallback(dir, outDir, opts) {
    const requestedModel = opts.semanticModel ?? null;
    let rows = loadCachedEmbeddings(outDir, requestedModel);
    if ((!rows || rows.length === 0) && requestedModel) rows = loadCachedEmbeddings(outDir, null);
    if ((!rows || rows.length === 0) && !opts.semanticQueryVector && !opts.semanticEndpoint) {
        buildAskEmbeddingsSync(dir, { contextDir: outDir, graph: opts.graphRef });
        rows = loadCachedEmbeddings(outDir, DEFAULT_SEMANTIC_MODEL);
    }
    return rows;
}

function buildQuerySubwordTrigrams(qToks) {
    const qTrigrams = [];
    for (const t of qToks) {
        if (t.length >= 5) qTrigrams.push(t.slice(0, 3), t.slice(1, 4));
    }
    return qTrigrams;
}

export function querySemanticCandidates(dir, outDir, query, graph, opts = {}) {
    if (!outDir || !query) return [];
    const rows = loadSemanticRowsWithFallback(dir, outDir, { ...opts, graphRef: graph });
    if (!rows || rows.length === 0) return [];
    const activeModel = rows[0].model;
    const dim = rows[0].dim || DEFAULT_SEMANTIC_DIM;
    const resolvedVec = resolveSemanticQueryVectorSync(query, dim, { ...opts, semanticModel: opts.semanticModel ?? activeModel });
    const qVec = resolvedVec ?? (dim === DEFAULT_SEMANTIC_DIM ? encodeOfflineLatentVector(query, dim) : null);
    if (!qVec || qVec.length === 0) return [];

    const isOfflineModel = activeModel === DEFAULT_SEMANTIC_MODEL;
    const minSim = opts.semanticMinSim ?? (isOfflineModel ? 0.28 : 0.34);
    const byId = graph?._byId;
    const inPrefix = opts.inPrefix ?? null;
    const qToks = tokenize(query).filter((t) => t.length >= 3);
    const qTrigrams = buildQuerySubwordTrigrams(qToks);
    const scored = [];
    for (const r of rows) {
        if (r.dim !== qVec.length) continue;
        const node = byId?.get(r.nodeId);
        if (inPrefix && node && !pathUnderPrefix(node.path, inPrefix)) continue;
        const sim = scoreInt8Cosine(r.vector, r.scale, qVec);
        if (sim < minSim) continue;
        if (isOfflineModel && sim < 0.42 && byId && !hasSubwordOrTokenOverlap(qToks, qTrigrams, node)) continue;
        scored.push({ id: r.nodeId, sim, model: r.model });
    }
    scored.sort((a, b) => b.sim - a.sim || a.id.localeCompare(b.id));
    return scored.slice(0, opts.semanticTopK ?? 48);
}

function buildSemanticRankTables(semanticCandidates, byId, inPrefix) {
    const semRank = new Map();
    const semSim = new Map();
    for (const s of semanticCandidates) {
        if (inPrefix) {
            const sn = byId?.get(s.id);
            if (!sn || !pathUnderPrefix(sn.path, inPrefix)) continue;
        }
        if (!semRank.has(s.id)) {
            semRank.set(s.id, semRank.size + 1);
            semSim.set(s.id, s.sim);
        }
    }
    return { semRank, semSim };
}

/**
 * Fuse semantic candidates with BM25F + PPR `singleCandidates` via calibrated RRF.
 * Preserves `[0, 1]` normalization and never manufactures strong lexical anchors for OOB queries.
 */
export function fuseLexicalAndSemanticCandidates(singleCandidates, semanticCandidates, byId, testFactor, opts = {}) {
    if (!Array.isArray(semanticCandidates) || semanticCandidates.length === 0) return singleCandidates;
    const RRF_K = 60;
    const semWeight = Number.isFinite(opts.semanticWeight) ? opts.semanticWeight : 0.45;
    const inPrefix = opts.inPrefix ?? null;
    const sortedLex = [...singleCandidates].sort((a, b) => b.baseline - a.baseline || a.id.localeCompare(b.id));
    const candById = new Map(sortedLex.map((c) => [c.id, c]));
    const { semRank, semSim } = buildSemanticRankTables(semanticCandidates, byId, inPrefix);

    const out = sortedLex.map((c) => {
        const sr = semRank.get(c.id);
        const rrfBonus = sr ? semWeight * ((RRF_K + 1) / (RRF_K + sr)) * 0.55 : 0;
        return { ...c, semantic: sr ? (semSim.get(c.id) ?? 0) : 0, baseline: c.baseline * (1 + rrfBonus) };
    });

    const rescueMinSim = opts.semanticRescueMinSim ?? 0.36;
    for (const s of semanticCandidates) {
        if (candById.has(s.id) || s.sim < rescueMinSim || !semRank.has(s.id)) continue;
        const n = byId.get(s.id);
        if (!n || (inPrefix && !pathUnderPrefix(n.path, inPrefix))) continue;
        const rankFactor = testFactor ? testFactor(n.path, n) : 1;
        const rrfNorm = (RRF_K + 1) / (RRF_K + (semRank.get(s.id) ?? 48));
        const baseline = Math.min(0.62, s.sim * semWeight * rrfNorm * 1.15) * rankFactor;
        if (baseline > 0) out.push({ id: s.id, n, lexical: 0, graph: 0, semantic: s.sim, rankFactor, baseline });
    }
    const maxBaseline = out.reduce((m, c) => (c.baseline > m ? c.baseline : m), 0);
    if (maxBaseline > 0) for (const c of out) c.baseline /= maxBaseline;
    return out;
}
