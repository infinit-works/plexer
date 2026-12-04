/**
 * Query-time packed SQLite posting lookup, snapshot caching, and legacy index hydration.
 */
import { resolve } from "node:path";
import { loadFileCached } from "../context/graph-store.js";
import {
    SQLITE_SCHEMA_VERSION,
    getAllSqliteMeta,
    openSqliteStore,
    prepareArrayStmt,
    prepareStmt,
    sameWalRevision,
    sqliteStoreExists,
    sqliteWalRevision,
} from "../storage/sqlite-store.js";
import { readJson } from "../util/state.js";
import {
    ASK_INDEX_VERSION,
    EMPTY_PACKED_POSTINGS,
    IN_PLACEHOLDERS_BY_SIZE,
    MAX_ASK_SNAPSHOT_CACHE,
    askIndexCache,
    askIndexPath,
    askIndexSqliteCache,
    askQuerySnapshotCache,
    decodePostingsBlob,
    fetchAskDocRows,
    padBucketArgs,
    pickPow2InBucket,
} from "./ask-cache.js";
import { stemCounts } from "./tokenize.js";
import {
    createLazyAskVocab,
    deserializeVocab,
    loadAskVocabFromSqlite,
    pairs,
    registerLegacyAskIndexFallbackLoader,
} from "./vocab.js";
import { ASK_CHANNELS, bagLen, emptyFieldLens } from "./worker-encode.js";

const MAX_CACHED_POSTING_TERMS_PER_CHAN = 512;
const MAX_SNAPSHOT_DOCS_BY_ID = 1024;

function normalizeAvgLens(raw) {
    const out = emptyFieldLens();
    if (!raw || typeof raw !== "object")
        return out;
    for (const ch of ASK_CHANNELS) {
        const v = Number(raw[ch]);
        out[ch] = Number.isFinite(v) ? v : 0;
    }
    return out;
}

function readAskSqliteIndexMeta(store) {
    let meta;
    try {
        meta = getAllSqliteMeta(store);
    }
    catch {
        return null;
    }
    if (meta.schema_version !== String(SQLITE_SCHEMA_VERSION))
        return null;
    let docCount = Number(meta.doc_count ?? 0);
    if (!Number.isFinite(docCount) || docCount <= 0) {
        docCount = Number(prepareStmt(store, "SELECT COUNT(*) AS cnt FROM ask_docs").get()?.cnt ?? 0);
        if (docCount <= 0)
            return null;
    }
    let avgLens = emptyFieldLens();
    if (meta.avg_lens_json) {
        try { avgLens = normalizeAvgLens(JSON.parse(meta.avg_lens_json)); }
        catch { avgLens = emptyFieldLens(); }
    }
    const vocabReady = meta.vocab_ready === "1";
    const postingsPacked = meta.postings_packed === "1";
    const rawVocabJson = meta.vocab_json ?? null;
    let parsedVocab = null;
    return {
        docCount,
        avgLens,
        postingsPacked,
        get vocab() {
            if (parsedVocab !== null)
                return parsedVocab;
            if (vocabReady) {
                parsedVocab = createLazyAskVocab(store.outDir, store, docCount);
                return parsedVocab;
            }
            if (rawVocabJson) {
                try {
                    parsedVocab = deserializeVocab(JSON.parse(rawVocabJson), docCount);
                    return parsedVocab;
                }
                catch {
                    parsedVocab = deserializeVocab(null, docCount);
                    return parsedVocab;
                }
            }
            parsedVocab = deserializeVocab(null, docCount);
            return parsedVocab;
        },
    };
}

function collectNormalizedChannelTerms(rawTerms) {
    const termSet = new Set();
    for (const t of rawTerms) {
        if (typeof t !== "string")
            continue;
        const norm = t.trim().toLowerCase();
        if (norm)
            termSet.add(norm);
    }
    return [...termSet];
}

function setBoundedMapEntry(map, key, value, maxEntries) {
    if (!map.has(key) && map.size >= maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined)
            map.delete(oldest);
    }
    map.set(key, value);
}

function setBoundedChannelPosting(chanCache, term, value) {
    setBoundedMapEntry(chanCache, term, value, MAX_CACHED_POSTING_TERMS_PER_CHAN);
}

function setBoundedSnapshotDoc(docsById, docId, doc) {
    setBoundedMapEntry(docsById, docId, doc, MAX_SNAPSHOT_DOCS_BY_ID);
}

function collectMissingCachedPostings(terms, chanCache, dfMap, packedMap, hitDocIds) {
    if (!chanCache)
        return terms;
    const missing = [];
    for (const term of terms) {
        const cached = chanCache.get(term);
        if (!cached) {
            missing.push(term);
            continue;
        }
        if (cached.df > 0)
            dfMap.set(term, cached.df);
        const packed = cached.packed;
        if (packed.length > 0) {
            packedMap.set(term, packed);
            if (hitDocIds) {
                for (let i = 0; i < packed.length; i += 2)
                    hitDocIds.add(packed[i]);
            }
        }
    }
    return missing;
}

function applyPackedPostingChunkRows(store, ch, sub, dfMap, packedMap, hitDocIds, chanCache) {
    const bucket = pickPow2InBucket(sub.length);
    const placeholders = IN_PLACEHOLDERS_BY_SIZE.get(bucket);
    const sql = `SELECT term, df, postings FROM ask_term_postings WHERE channel = ? AND term IN (${placeholders})`;
    const args = [ch, ...padBucketArgs(sub, bucket)];
    const arrayStmt = prepareArrayStmt(store, sql);
    const rows = arrayStmt ? arrayStmt.all(...args) : prepareStmt(store, sql).all(...args);
    const isArr = Boolean(arrayStmt);
    const seenHit = new Set();
    for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const term = isArr ? r[0] : r.term;
        if (seenHit.has(term)) continue;
        seenHit.add(term);
        const packed = decodePostingsBlob(isArr ? r[2] : r.postings);
        const df = Number((isArr ? r[1] : r.df) ?? (packed.length >>> 1));
        dfMap.set(term, df);
        packedMap.set(term, packed);
        if (hitDocIds) for (let j = 0; j < packed.length; j += 2) hitDocIds.add(packed[j]);
        if (chanCache) setBoundedChannelPosting(chanCache, term, { df, packed });
    }
    if (!chanCache) return;
    for (let i = 0; i < sub.length; i++) {
        if (!seenHit.has(sub[i])) setBoundedChannelPosting(chanCache, sub[i], { df: 0, packed: EMPTY_PACKED_POSTINGS });
    }
}

function applyUnpackedPostingChunkRows(store, ch, sub, dfMap, packedMap, hitDocIds, chanCache) {
    const bucket = pickPow2InBucket(sub.length);
    const placeholders = IN_PLACEHOLDERS_BY_SIZE.get(bucket);
    const sql = `SELECT term, doc_id, tf FROM ask_postings WHERE channel = ? AND term IN (${placeholders})`;
    const args = [ch, ...padBucketArgs(sub, bucket)];
    const grouped = new Map(sub.map((t) => [t, []]));
    const arrayStmt = prepareArrayStmt(store, sql);
    const rows = arrayStmt ? arrayStmt.all(...args) : prepareStmt(store, sql).all(...args);
    const isArr = Boolean(arrayStmt);
    for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const docId = Number(isArr ? r[1] : r.doc_id);
        if (hitDocIds) hitDocIds.add(docId);
        grouped.get(isArr ? r[0] : r.term)?.push(docId, Number(isArr ? r[2] : r.tf));
    }
    for (const t of sub) {
        const raw = grouped.get(t);
        if (raw.length > 0) {
            const packed = Int32Array.from(raw);
            const df = packed.length >>> 1;
            dfMap.set(t, df);
            packedMap.set(t, packed);
            if (chanCache) setBoundedChannelPosting(chanCache, t, { df, packed });
        } else if (chanCache) {
            setBoundedChannelPosting(chanCache, t, { df: 0, packed: EMPTY_PACKED_POSTINGS });
        }
    }
}

function queryChannelPostingsPacked(store, ch, terms, dfMap, packedMap, hitDocIds, chanCache = null, postingsPacked = false) {
    const targetTerms = collectMissingCachedPostings(terms, chanCache, dfMap, packedMap, hitDocIds);
    for (let off = 0; off < targetTerms.length; off += 256) {
        const sub = targetTerms.slice(off, off + 256);
        if (postingsPacked) applyPackedPostingChunkRows(store, ch, sub, dfMap, packedMap, hitDocIds, chanCache);
        else applyUnpackedPostingChunkRows(store, ch, sub, dfMap, packedMap, hitDocIds, chanCache);
    }
}

const ASK_DOCS_SELECT_SQL =
    "SELECT doc_id, node_id, path, kind, name, span, signature, summary, exported, len_name, len_path, len_sig, len_summary, len_literals, len_body, len_exact, pagerank FROM ask_docs";

class AskHydratedDoc {
    constructor(r, isArray = false) {
        const a = isArray ? r : [
            r.doc_id, r.node_id, r.path, r.kind, r.name, r.span,
            r.signature, r.summary, r.exported,
            r.len_name, r.len_path, r.len_sig, r.len_summary, r.len_literals, r.len_body, r.len_exact,
            r.pagerank,
        ];
        this.docId = Number(a[0]);
        this.nodeId = a[1];
        this.path = a[2];
        this.kind = a[3];
        this.name = a[4];
        this.span = a[5];
        this.signature = a[6] ?? null;
        this.summary = a[7] ?? null;
        this.exported = Boolean(a[8]);
        this.pagerank = Number(a[16] ?? 0);
        const bodyLen = Number(a[14] ?? 0);
        this.fieldLens = {
            name: Number(a[9] ?? 0),
            path: Number(a[10] ?? 0),
            sig: Number(a[11] ?? 0),
            summary: Number(a[12] ?? 0),
            literals: Number(a[13] ?? 0),
            body: bodyLen,
            stem: bodyLen,
            exact_ident: Number(a[15] ?? 0),
        };
        this._normSpan = undefined;
        this._lexStatic = null;
    }
}

function hydrateMissingAskDocs(store, missingIds, docsById, bounded = false) {
    for (let off = 0; off < missingIds.length; off += 512) {
        const slice = missingIds.slice(off, off + 512);
        const bucket = pickPow2InBucket(slice.length);
        const placeholders = IN_PLACEHOLDERS_BY_SIZE.get(bucket);
        const { rows, isArray } = fetchAskDocRows(
            store,
            `${ASK_DOCS_SELECT_SQL} WHERE doc_id IN (${placeholders})`,
            padBucketArgs(slice, bucket),
        );
        for (let i = 0; i < rows.length; i++) {
            const doc = new AskHydratedDoc(rows[i], isArray);
            if (bounded)
                setBoundedSnapshotDoc(docsById, doc.docId, doc);
            else
                docsById.set(doc.docId, doc);
        }
    }
}

function clampDocLen16(v) {
    return v > 65535 ? 65535 : v < 0 ? 0 : v;
}

function recordAskDocTableRow(tables, r, isArray) {
    const id = Number(isArray ? r[0] : r.doc_id);
    if (id <= 0 || id >= tables.cap) return;
    tables.valid[id] = 1;
    tables.isDoc[id] = (isArray ? r[1] : r.kind) === "doc" ? 1 : 0;
    tables.lenName[id] = clampDocLen16(Number(isArray ? r[2] : r.len_name));
    tables.lenPath[id] = clampDocLen16(Number(isArray ? r[3] : r.len_path));
    tables.lenSig[id] = clampDocLen16(Number(isArray ? r[4] : r.len_sig));
    tables.lenSummary[id] = clampDocLen16(Number(isArray ? r[5] : r.len_summary));
    tables.lenLiterals[id] = clampDocLen16(Number(isArray ? r[6] : r.len_literals));
    tables.lenBody[id] = clampDocLen16(Number(isArray ? r[7] : r.len_body));
    tables.lenExact[id] = clampDocLen16(Number(isArray ? r[8] : r.len_exact));
    tables.pagerank[id] = Number((isArray ? r[9] : r.pagerank) ?? 0);
}

function loadSnapshotDocTables(store, snapshot) {
    if (snapshot.docTables) return snapshot.docTables;
    const maxDocId = Number(prepareStmt(store, "SELECT MAX(doc_id) AS m FROM ask_docs").get()?.m ?? 0);
    const cap = Math.max(1, maxDocId + 1);
    const tables = {
        cap,
        lenName: new Uint16Array(cap),
        lenPath: new Uint16Array(cap),
        lenSig: new Uint16Array(cap),
        lenSummary: new Uint16Array(cap),
        lenLiterals: new Uint16Array(cap),
        lenBody: new Uint16Array(cap),
        lenExact: new Uint16Array(cap),
        pagerank: new Float32Array(cap),
        isDoc: new Uint8Array(cap),
        valid: new Uint8Array(cap),
    };
    const sql = "SELECT doc_id, kind, len_name, len_path, len_sig, len_summary, len_literals, len_body, len_exact, pagerank FROM ask_docs";
    const arrStmt = prepareArrayStmt(store, sql);
    const iter = arrStmt ? arrStmt.iterate() : prepareStmt(store, sql).iterate();
    for (const r of iter) recordAskDocTableRow(tables, r, Boolean(arrStmt));
    snapshot.docTables = tables;
    return tables;
}

function loadAskHitDocsByIds(store, hitDocIds, snapshot) {
    const docs = new Map();
    if (hitDocIds.size === 0)
        return docs;
    const docsById = snapshot ? snapshot.docsById : new Map();
    const missingIds = [];
    for (const id of hitDocIds) {
        if (!docsById.has(id))
            missingIds.push(id);
    }
    if (missingIds.length > 0)
        hydrateMissingAskDocs(store, missingIds, docsById, Boolean(snapshot));
    for (const id of hitDocIds) {
        const doc = docsById.get(id);
        if (doc)
            docs.set(id, doc);
    }
    return docs;
}

function getOrLoadAskQuerySnapshot(outDir, store) {
    const key = resolve(outDir);
    const rev = sqliteWalRevision(key);
    const dataVersion = Number(prepareStmt(store, "PRAGMA data_version").get()?.data_version ?? 0);
    const cached = askQuerySnapshotCache.get(key);
    if (rev && cached && sameWalRevision(cached.rev, rev) && cached.dataVersion === dataVersion) {
        askQuerySnapshotCache.delete(key);
        askQuerySnapshotCache.set(key, cached);
        return cached;
    }
    const metaInfo = readAskSqliteIndexMeta(store);
    if (!metaInfo) return null;
    const entry = { rev, dataVersion, metaInfo, docsById: new Map(), postingsByChan: new Map(), docTables: null };
    if (askQuerySnapshotCache.has(key))
        askQuerySnapshotCache.delete(key);
    else if (askQuerySnapshotCache.size >= MAX_ASK_SNAPSHOT_CACHE) {
        const oldest = askQuerySnapshotCache.keys().next().value;
        if (oldest !== undefined)
            askQuerySnapshotCache.delete(oldest);
    }
    askQuerySnapshotCache.set(key, entry);
    return entry;
}

function ingestPluralPackedBatchRows(rows, isArr, wantByChan, df, packedPostings, snapshot) {
    for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const ch = isArr ? r[0] : r.channel;
        const term = isArr ? r[1] : r.term;
        const wantSet = wantByChan.get(ch);
        if (!wantSet || !wantSet.has(term)) continue;
        wantSet.delete(term);
        const packed = decodePostingsBlob(isArr ? r[3] : r.postings);
        const d = Number((isArr ? r[2] : r.df) ?? (packed.length >>> 1));
        df[ch].set(term, d);
        packedPostings[ch].set(term, packed);
        setBoundedChannelPosting(snapshot.postingsByChan.get(ch), term, { df: d, packed });
    }
}

function cacheEmptyPluralPostings(wantByChan, snapshot) {
    for (const [ch, remaining] of wantByChan) {
        if (remaining.size === 0) continue;
        const chanCache = snapshot.postingsByChan.get(ch);
        for (const term of remaining) setBoundedChannelPosting(chanCache, term, { df: 0, packed: EMPTY_PACKED_POSTINGS });
    }
}

/**
 * Packed `Int32Array` posting lookup for `ask`: defers full `ask_docs` row hydration
 * until after phase-1 BM25F scoring over typed numeric doc-length arrays.
 */
function queryPluralPackedChannelsBatch(store, snapshot, pluralChans, batchMissingByChan, pluralTermsUnion, df, packedPostings) {
    const allTerms = [...pluralTermsUnion];
    const chBucket = pluralChans.length <= 4 ? 4 : 5;
    const chPlaceholders = IN_PLACEHOLDERS_BY_SIZE.get(chBucket) ?? Array.from({ length: chBucket }, () => "?").join(",");
    const paddedChans = padBucketArgs(pluralChans, chBucket);
    const wantByChan = new Map(pluralChans.map((ch) => [ch, new Set(batchMissingByChan.get(ch))]));
    for (let off = 0; off < allTerms.length; off += 256) {
        const sub = allTerms.slice(off, off + 256);
        const tBucket = pickPow2InBucket(sub.length);
        const tPlaceholders = IN_PLACEHOLDERS_BY_SIZE.get(tBucket);
        const sql = `SELECT channel, term, df, postings FROM ask_term_postings WHERE channel IN (${chPlaceholders}) AND term IN (${tPlaceholders})`;
        const args = [...paddedChans, ...padBucketArgs(sub, tBucket)];
        const arrayStmt = prepareArrayStmt(store, sql);
        const rows = arrayStmt ? arrayStmt.all(...args) : prepareStmt(store, sql).all(...args);
        ingestPluralPackedBatchRows(rows, Boolean(arrayStmt), wantByChan, df, packedPostings, snapshot);
    }
    cacheEmptyPluralPostings(wantByChan, snapshot);
}

function collectFastPostingChannelPlan(store, snapshot, termsByChannel, df, packedPostings) {
    const pluralChans = [];
    const batchMissingByChan = new Map();
    const pluralTermsUnion = new Set();
    const specialChans = [];
    for (const ch of ASK_CHANNELS) {
        df[ch] = new Map();
        packedPostings[ch] = new Map();
        const terms = termsByChannel?.[ch] ? collectNormalizedChannelTerms(termsByChannel[ch]) : [];
        if (terms.length === 0) continue;
        let chanCache = snapshot.postingsByChan.get(ch);
        if (!chanCache) snapshot.postingsByChan.set(ch, (chanCache = new Map()));
        if (!snapshot.metaInfo.postingsPacked) {
            queryChannelPostingsPacked(store, ch, terms, df[ch], packedPostings[ch], null, chanCache, false);
            continue;
        }
        const missing = collectMissingCachedPostings(terms, chanCache, df[ch], packedPostings[ch], null);
        if (missing.length === 0) continue;
        if (ch === "stem" || ch === "literals" || ch === "exact_ident") specialChans.push([ch, missing]);
        else {
            pluralChans.push(ch);
            batchMissingByChan.set(ch, missing);
            for (const m of missing) pluralTermsUnion.add(m);
        }
    }
    return { pluralChans, batchMissingByChan, pluralTermsUnion, specialChans };
}

function executeFastPostingChannelPlan(store, snapshot, plan, df, packedPostings) {
    const { pluralChans, batchMissingByChan, pluralTermsUnion, specialChans } = plan;
    for (const [ch, missing] of specialChans) {
        queryChannelPostingsPacked(store, ch, missing, df[ch], packedPostings[ch], null, snapshot.postingsByChan.get(ch), true);
    }
    if (pluralChans.length === 1) {
        const ch = pluralChans[0];
        queryChannelPostingsPacked(store, ch, batchMissingByChan.get(ch), df[ch], packedPostings[ch], null, snapshot.postingsByChan.get(ch), true);
    }
    else if (pluralChans.length > 1 && pluralTermsUnion.size > 0) {
        queryPluralPackedChannelsBatch(store, snapshot, pluralChans, batchMissingByChan, pluralTermsUnion, df, packedPostings);
    }
}

export function queryAskPostingsFast(outDir, termsByChannel = {}) {
    const store = openSqliteStore(outDir, { create: false, readOnly: true });
    if (!store) return null;
    const snapshot = getOrLoadAskQuerySnapshot(outDir, store);
    if (!snapshot) return null;
    const docTables = loadSnapshotDocTables(store, snapshot);
    const df = {};
    const packedPostings = {};
    const plan = collectFastPostingChannelPlan(store, snapshot, termsByChannel, df, packedPostings);
    executeFastPostingChannelPlan(store, snapshot, plan, df, packedPostings);
    return {
        docCount: snapshot.metaInfo.docCount,
        avgLens: snapshot.metaInfo.avgLens,
        df,
        packedPostings,
        docTables,
        vocab: snapshot.metaInfo.vocab,
        hydrateDocs(docIds) {
            const activeStore = store.closed ? openSqliteStore(outDir, { create: false, readOnly: true }) : store;
            return activeStore ? loadAskHitDocsByIds(activeStore, docIds instanceof Set ? docIds : new Set(docIds), snapshot) : new Map();
        },
    };
}

export function queryAskPostings(outDir, termsByChannel = {}) {
    const store = openSqliteStore(outDir, { create: false, readOnly: true });
    if (!store) return null;
    const snapshot = getOrLoadAskQuerySnapshot(outDir, store);
    if (!snapshot) return null;

    const df = {};
    const postings = {};
    const packedByChan = {};
    const hitDocIds = new Set();
    for (const ch of ASK_CHANNELS) {
        df[ch] = new Map();
        packedByChan[ch] = new Map();
        const rawTerms = termsByChannel?.[ch];
        if (!rawTerms) continue;
        const terms = collectNormalizedChannelTerms(rawTerms);
        if (terms.length > 0) {
            let chanCache = snapshot.postingsByChan.get(ch);
            if (!chanCache)
                snapshot.postingsByChan.set(ch, (chanCache = new Map()));
            queryChannelPostingsPacked(store, ch, terms, df[ch], packedByChan[ch], hitDocIds, chanCache, snapshot.metaInfo.postingsPacked);
        }
    }
    for (const ch of ASK_CHANNELS) {
        const pMap = new Map();
        for (const [term, packed] of packedByChan[ch]) {
            const pairsList = new Array(packed.length >>> 1);
            for (let i = 0, j = 0; i < packed.length; i += 2, j++)
                pairsList[j] = [packed[i], packed[i + 1]];
            pMap.set(term, pairsList);
        }
        postings[ch] = pMap;
    }

    return {
        docCount: snapshot.metaInfo.docCount,
        avgLens: snapshot.metaInfo.avgLens,
        df,
        docs: loadAskHitDocsByIds(store, hitDocIds, snapshot),
        postings,
        vocab: snapshot.metaInfo.vocab,
    };
}

function buildVocabHydrated(raw, dfMap, stemDfMap) {
    const vocab = raw.vocab ?? {};
    return {
        dfMap,
        stemDf: stemDfMap,
        nameTokens: new Set(vocab.nameToks ?? []),
        nameStems: new Map(vocab.nameStemCounts ?? []),
        pathTokens: new Set(vocab.pathToks ?? []),
        compoundSymbols: new Map(vocab.compoundSymbols ?? []),
        nDocs: raw.docCount || 100,
    };
}

function hydrateAskIndex(raw) {
    if (!raw)
        return null;
    const dfMap = new Map(raw.df);
    const stemDfMap = new Map();
    const byId = new Map();
    for (const d of raw.docs) {
        const name = new Map(d.name);
        const path = new Map(d.path);
        const body = new Map(d.body);
        const nameStems = stemCounts(name);
        const pathStems = stemCounts(path);
        const bodyStems = stemCounts(body);
        const docStems = new Set([...nameStems.keys(), ...pathStems.keys(), ...bodyStems.keys()]);
        for (const st of docStems) {
            stemDfMap.set(st, (stemDfMap.get(st) ?? 0) + 1);
        }
        byId.set(d.id, {
            id: d.id,
            name,
            path,
            body,
            nameStems,
            pathStems,
            bodyStems,
            bodyLen: bagLen(d.body),
        });
    }
    Object.defineProperties(raw, {
        _hydrated: {
            value: { dfMap, stemDfMap, byId },
            enumerable: false,
            configurable: true,
        },
        vocabHydrated: {
            value: buildVocabHydrated(raw, dfMap, stemDfMap),
            enumerable: false,
            configurable: true,
        },
    });
    return raw;
}

function addAskDocFieldPosting(docEntry, ch, term, tf) {
    if (ch === "name") docEntry.name.set(term, tf);
    else if (ch === "path") docEntry.path.set(term, tf);
    else docEntry.body.set(term, (docEntry.body.get(term) ?? 0) + tf);
}

function loadAskRawVocabFromMeta(store, meta) {
    if (meta.vocab_ready === "1") {
        const loaded = loadAskVocabFromSqlite(store, 0);
        return {
            compoundSymbols: pairs(loaded.compoundSymbols),
            nameToks: [...loaded.nameTokens].sort(),
            nameStemCounts: pairs(loaded.nameStems),
            pathToks: [...loaded.pathTokens].sort(),
        };
    }
    if (!meta.vocab_json) return null;
    try {
        return JSON.parse(meta.vocab_json);
    } catch {
        return null;
    }
}

function populateDocsFromPackedPostings(store, docIdToIdx, docs) {
    const sql = "SELECT channel, term, postings FROM ask_term_postings WHERE channel IN ('name', 'path', 'sig', 'summary', 'body')";
    const { rows, isArray } = fetchAskDocRows(store, sql, null);
    for (const r of rows) {
        const ch = isArray ? r[0] : r.channel;
        const term = isArray ? r[1] : r.term;
        const arr = decodePostingsBlob(isArray ? r[2] : r.postings);
        for (let j = 0; j < arr.length; j += 2) {
            const idx = docIdToIdx.get(arr[j]);
            if (idx !== undefined) addAskDocFieldPosting(docs[idx], ch, term, arr[j + 1]);
        }
    }
}

function populateDocsFromUnpackedPostings(store, docIdToIdx, docs) {
    const sql = "SELECT channel, term, doc_id, tf FROM ask_postings WHERE channel IN ('name', 'path', 'sig', 'summary', 'body')";
    const arrStmt = prepareArrayStmt(store, sql);
    const rows = arrStmt ? arrStmt.all() : prepareStmt(store, sql).all();
    const isArray = Boolean(arrStmt);
    for (const r of rows) {
        const idx = docIdToIdx.get(Number(isArray ? r[2] : r.doc_id));
        if (idx === undefined) continue;
        addAskDocFieldPosting(docs[idx], isArray ? r[0] : r.channel, isArray ? r[1] : r.term, Number(isArray ? r[3] : r.tf));
    }
}

function populateAskDocsFromPostings(store, postingsPacked, docIdToIdx, docs) {
    if (postingsPacked === "1") {
        populateDocsFromPackedPostings(store, docIdToIdx, docs);
        return;
    }
    populateDocsFromUnpackedPostings(store, docIdToIdx, docs);
}

function readAskIndexFromSqlite(outDir) {
    const store = openSqliteStore(outDir, { create: false, readOnly: true });
    if (!store) return null;
    let meta;
    try {
        meta = getAllSqliteMeta(store);
    } catch {
        return null;
    }
    const rawVocab = loadAskRawVocabFromMeta(store, meta);
    if (!rawVocab) return null;

    const docRows = prepareStmt(store, "SELECT doc_id, node_id FROM ask_docs WHERE kind != 'doc' ORDER BY node_id").all();
    const docIdToIdx = new Map();
    const docs = docRows.map((r, i) => {
        docIdToIdx.set(Number(r.doc_id), i);
        return { id: r.node_id, h: "", name: new Map(), path: new Map(), body: new Map() };
    });
    populateAskDocsFromPostings(store, meta.postings_packed, docIdToIdx, docs);

    const df = new Map();
    let totalBodyLen = 0;
    for (let i = 0; i < docs.length; i++) {
        const d = docs[i];
        for (const t of new Set([...d.name.keys(), ...d.path.keys(), ...d.body.keys()])) df.set(t, (df.get(t) ?? 0) + 1);
        for (const c of d.body.values()) totalBodyLen += c;
        docs[i] = { id: d.id, h: "", name: [...d.name.entries()], path: [...d.path.entries()], body: [...d.body.entries()] };
    }
    return {
        version: ASK_INDEX_VERSION,
        avgBodyLen: docs.length ? totalBodyLen / docs.length : 0,
        df: [...df.entries()],
        docCount: docs.length,
        vocab: rawVocab,
        docs,
    };
}

/**
 * Backward-compatible reader for the ask index. Hydrates symbol/file docs (`kind != 'doc'`)
 * from `<outDir>/.cache/index.sqlite` when present, falling back to legacy `.cache/ask-index.json`.
 */
export function readAskIndex(outDir) {
    if (sqliteStoreExists(outDir)) {
        const fromSql = readAskIndexFromSqlite(outDir);
        if (fromSql)
            return fromSql;
    }
    const raw = readJson(askIndexPath(outDir));
    if (!raw ||
        typeof raw !== "object" ||
        raw.version !== ASK_INDEX_VERSION ||
        !raw.vocab ||
        typeof raw.vocab !== "object" ||
        typeof raw.docCount !== "number" ||
        typeof raw.avgBodyLen !== "number" ||
        !Array.isArray(raw.df) ||
        !Array.isArray(raw.docs) ||
        raw.docCount !== raw.docs.length) {
        return null;
    }
    return raw;
}

/**
 * Cached hydrated reader preserving `_hydrated` and `vocabHydrated` properties for legacy callers
 * while keying invalidation on SQLite main+WAL revision.
 */
export function loadAskIndexCached(outDir) {
    const key = resolve(outDir);
    const rev = sqliteWalRevision(key);
    if (rev) {
        const cached = askIndexSqliteCache.get(key);
        if (cached && sameWalRevision(cached.rev, rev)) {
            return cached.value;
        }
        const hydrated = hydrateAskIndex(readAskIndexFromSqlite(key));
        if (hydrated) {
            askIndexSqliteCache.set(key, { rev, value: hydrated });
            return hydrated;
        }
        askIndexSqliteCache.delete(key);
    }
    const path = askIndexPath(outDir);
    return loadFileCached(askIndexCache, path, () => hydrateAskIndex(readAskIndex(outDir)));
}

registerLegacyAskIndexFallbackLoader(loadAskIndexCached);
