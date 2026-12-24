/**
 * Query-time packed SQLite posting lookup, snapshot caching, and legacy index hydration.
 */
import { resolve } from "node:path";
import { loadFileCached } from "../context/graph-store.js";
import {
    SQLITE_SCHEMA_VERSION, getAllSqliteMeta, openSqliteStore, prepareArrayStmt,
    prepareStmt, sameWalRevision, sqliteStoreExists, sqliteWalRevision,
} from "../storage/sqlite-store.js";
import { readJson } from "../util/state.js";
import {
    ASK_INDEX_VERSION, EMPTY_PACKED_POSTINGS, IN_PLACEHOLDERS_BY_SIZE, MAX_ASK_SNAPSHOT_CACHE,
    askIndexCache, askIndexPath, askIndexSqliteCache, askQuerySnapshotCache,
    decodePostingsBlob, fetchAskDocRows, padBucketArgs, pickPow2InBucket,
} from "./ask-cache.js";
import { stemCounts } from "./tokenize.js";
import { createLazyAskVocab, deserializeVocab, loadAskVocabFromSqlite, pairs, registerLegacyAskIndexFallbackLoader } from "./vocab.js";
import { ASK_CHANNELS, bagLen, emptyFieldLens } from "./worker-encode.js";

const MAX_CACHED_POSTING_TERMS_PER_CHAN = 512;
const MAX_SNAPSHOT_DOCS_BY_ID = 1024;
const ASK_DOCS_SELECT_SQL = "SELECT doc_id, node_id, path, kind, name, span, signature, summary, exported, len_name, len_path, len_sig, len_summary, len_literals, len_body, len_exact, pagerank FROM ask_docs";

function setBounded(map, key, value, maxEntries) {
    if (!map.has(key) && map.size >= maxEntries) map.delete(map.keys().next().value);
    map.set(key, value);
}

function readAskSqliteIndexMeta(store) {
    let meta;
    try { meta = getAllSqliteMeta(store); } catch { return null; }
    if (meta.schema_version !== String(SQLITE_SCHEMA_VERSION)) return null;
    let docCount = Number(meta.doc_count ?? 0);
    if (!Number.isFinite(docCount) || docCount <= 0) {
        docCount = Number(prepareStmt(store, "SELECT COUNT(*) AS cnt FROM ask_docs").get()?.cnt ?? 0);
        if (docCount <= 0) return null;
    }
    const avgLens = emptyFieldLens();
    if (meta.avg_lens_json) {
        try {
            const raw = JSON.parse(meta.avg_lens_json);
            if (raw && typeof raw === "object") {
                for (const ch of ASK_CHANNELS) { const v = Number(raw[ch]); avgLens[ch] = Number.isFinite(v) ? v : 0; }
            }
        } catch { /* defaults */ }
    }
    const vocabReady = meta.vocab_ready === "1";
    const rawVocabJson = meta.vocab_json ?? null;
    let parsedVocab = null;
    return {
        docCount, avgLens, postingsPacked: meta.postings_packed === "1",
        get vocab() {
            if (parsedVocab !== null) return parsedVocab;
            if (vocabReady) return (parsedVocab = createLazyAskVocab(store.outDir, store, docCount));
            if (rawVocabJson) {
                try { return (parsedVocab = deserializeVocab(JSON.parse(rawVocabJson), docCount)); }
                catch { /* fallback */ }
            }
            return (parsedVocab = deserializeVocab(null, docCount));
        },
    };
}

function collectNormalizedChannelTerms(rawTerms) {
    const set = new Set();
    for (const t of rawTerms) {
        if (typeof t !== "string") continue;
        const norm = t.trim().toLowerCase();
        if (norm) set.add(norm);
    }
    return [...set];
}

function channelTermsForQuery(termsByChannel) {
    // BM25F passes the same plural forms to several fields. Keep reuse local to this query.
    const shared = termsByChannel?.name;
    let normalized;
    return (ch) => {
        const raw = termsByChannel?.[ch];
        if (!raw) return [];
        if (raw === shared && Array.isArray(raw)) return normalized ??= collectNormalizedChannelTerms(raw);
        return collectNormalizedChannelTerms(raw);
    };
}

function collectMissingCachedPostings(terms, chanCache, dfMap, packedMap, hitDocIds) {
    if (!chanCache) return terms;
    const missing = [];
    for (const term of terms) {
        const cached = chanCache.get(term);
        if (!cached) { missing.push(term); continue; }
        if (cached.df > 0) dfMap.set(term, cached.df);
        if (cached.packed.length > 0) {
            packedMap.set(term, cached.packed);
            if (hitDocIds) for (let i = 0; i < cached.packed.length; i += 2) hitDocIds.add(cached.packed[i]);
        }
    }
    return missing;
}

function queryRows(store, sql, args) {
    const arrStmt = prepareArrayStmt(store, sql);
    return { rows: arrStmt ? arrStmt.all(...args) : prepareStmt(store, sql).all(...args), isArr: Boolean(arrStmt) };
}

function queryChannelPostingsPacked(store, ch, terms, dfMap, packedMap, hitDocIds, chanCache = null, postingsPacked = false) {
    const targetTerms = collectMissingCachedPostings(terms, chanCache, dfMap, packedMap, hitDocIds);
    for (let off = 0; off < targetTerms.length; off += 256) {
        const sub = targetTerms.slice(off, off + 256);
        const bucket = pickPow2InBucket(sub.length);
        const ph = IN_PLACEHOLDERS_BY_SIZE.get(bucket);
        const args = [ch, ...padBucketArgs(sub, bucket)];
        if (postingsPacked) {
            const { rows, isArr } = queryRows(store, `SELECT term, df, postings FROM ask_term_postings WHERE channel = ? AND term IN (${ph})`, args);
            const seen = new Set();
            for (const r of rows) {
                const term = isArr ? r[0] : r.term;
                if (seen.has(term)) continue;
                seen.add(term);
                const packed = decodePostingsBlob(isArr ? r[2] : r.postings);
                const df = Number((isArr ? r[1] : r.df) ?? (packed.length >>> 1));
                dfMap.set(term, df); packedMap.set(term, packed);
                if (hitDocIds) for (let j = 0; j < packed.length; j += 2) hitDocIds.add(packed[j]);
                if (chanCache) setBounded(chanCache, term, { df, packed }, MAX_CACHED_POSTING_TERMS_PER_CHAN);
            }
            if (chanCache) for (const t of sub) if (!seen.has(t)) setBounded(chanCache, t, { df: 0, packed: EMPTY_PACKED_POSTINGS }, MAX_CACHED_POSTING_TERMS_PER_CHAN);
        } else {
            const { rows, isArr } = queryRows(store, `SELECT term, doc_id, tf FROM ask_postings WHERE channel = ? AND term IN (${ph})`, args);
            const grouped = new Map(sub.map((t) => [t, []]));
            for (const r of rows) {
                const docId = Number(isArr ? r[1] : r.doc_id);
                if (hitDocIds) hitDocIds.add(docId);
                grouped.get(isArr ? r[0] : r.term)?.push(docId, Number(isArr ? r[2] : r.tf));
            }
            for (const t of sub) {
                const raw = grouped.get(t);
                if (raw.length > 0) {
                    const packed = Int32Array.from(raw), df = packed.length >>> 1;
                    dfMap.set(t, df); packedMap.set(t, packed);
                    if (chanCache) setBounded(chanCache, t, { df, packed }, MAX_CACHED_POSTING_TERMS_PER_CHAN);
                } else if (chanCache) {
                    setBounded(chanCache, t, { df: 0, packed: EMPTY_PACKED_POSTINGS }, MAX_CACHED_POSTING_TERMS_PER_CHAN);
                }
            }
        }
    }
}

class AskHydratedDoc {
    constructor(r, isArray = false) {
        const a = isArray ? r : [
            r.doc_id, r.node_id, r.path, r.kind, r.name, r.span, r.signature, r.summary, r.exported,
            r.len_name, r.len_path, r.len_sig, r.len_summary, r.len_literals, r.len_body, r.len_exact, r.pagerank,
        ];
        this.docId = Number(a[0]);
        this.nodeId = a[1]; this.path = a[2]; this.kind = a[3]; this.name = a[4]; this.span = a[5];
        this.signature = a[6] ?? null; this.summary = a[7] ?? null;
        this.exported = Boolean(a[8]);
        this.pagerank = Number(a[16] ?? 0);
        const bodyLen = Number(a[14] ?? 0);
        this.fieldLens = {
            name: Number(a[9] ?? 0), path: Number(a[10] ?? 0), sig: Number(a[11] ?? 0),
            summary: Number(a[12] ?? 0), literals: Number(a[13] ?? 0), body: bodyLen, stem: bodyLen, exact_ident: Number(a[15] ?? 0),
        };
        this._normSpan = undefined;
        this._lexStatic = null;
    }
}

function loadSnapshotDocTables(store, snapshot) {
    if (snapshot.docTables) return snapshot.docTables;
    const cap = Math.max(1, Number(prepareStmt(store, "SELECT MAX(doc_id) AS m FROM ask_docs").get()?.m ?? 0) + 1);
    const lenName = new Uint16Array(cap), lenPath = new Uint16Array(cap), lenSig = new Uint16Array(cap);
    const lenSummary = new Uint16Array(cap), lenLiterals = new Uint16Array(cap), lenBody = new Uint16Array(cap), lenExact = new Uint16Array(cap);
    const pagerank = new Float32Array(cap), isDoc = new Uint8Array(cap), valid = new Uint8Array(cap);
    const sql = "SELECT doc_id, kind = 'doc', len_name, len_path, len_sig, len_summary, len_literals, len_body, len_exact, pagerank FROM ask_docs";
    const arrStmt = prepareArrayStmt(store, sql);
    let validCount = 0;
    if (arrStmt) {
        for (const r of arrStmt.iterate()) {
            const id = r[0];
            if (id <= 0 || id >= cap) continue;
            valid[id] = 1;
            validCount++;
            if (r[1]) isDoc[id] = 1;
            const l2 = r[2]; lenName[id] = l2 > 65535 ? 65535 : l2 > 0 ? l2 : 0;
            const l3 = r[3]; lenPath[id] = l3 > 65535 ? 65535 : l3 > 0 ? l3 : 0;
            const l4 = r[4]; lenSig[id] = l4 > 65535 ? 65535 : l4 > 0 ? l4 : 0;
            const l5 = r[5]; lenSummary[id] = l5 > 65535 ? 65535 : l5 > 0 ? l5 : 0;
            const l6 = r[6]; lenLiterals[id] = l6 > 65535 ? 65535 : l6 > 0 ? l6 : 0;
            const l7 = r[7]; lenBody[id] = l7 > 65535 ? 65535 : l7 > 0 ? l7 : 0;
            const l8 = r[8]; lenExact[id] = l8 > 65535 ? 65535 : l8 > 0 ? l8 : 0;
            pagerank[id] = r[9] || 0;
        }
    } else {
        const clamp = (v) => (v > 65535 ? 65535 : v > 0 ? v : 0);
        for (const r of prepareStmt(store, "SELECT doc_id, kind, len_name, len_path, len_sig, len_summary, len_literals, len_body, len_exact, pagerank FROM ask_docs").iterate()) {
            const id = Number(r.doc_id);
            if (id <= 0 || id >= cap) continue;
            valid[id] = 1;
            validCount++;
            if (r.kind === "doc") isDoc[id] = 1;
            lenName[id] = clamp(Number(r.len_name)); lenPath[id] = clamp(Number(r.len_path));
            lenSig[id] = clamp(Number(r.len_sig)); lenSummary[id] = clamp(Number(r.len_summary));
            lenLiterals[id] = clamp(Number(r.len_literals)); lenBody[id] = clamp(Number(r.len_body));
            lenExact[id] = clamp(Number(r.len_exact)); pagerank[id] = Number(r.pagerank ?? 0);
        }
    }
    return (snapshot.docTables = { cap, validCount, lenName, lenPath, lenSig, lenSummary, lenLiterals, lenBody, lenExact, pagerank, isDoc, valid });
}

function loadAskHitDocsByIds(store, hitDocIds, snapshot) {
    const docs = new Map();
    // Keep requested order and pin hits before a batch can evict them from the snapshot.
    const docsById = snapshot?.docsById;
    const missingIds = [];
    for (const id of hitDocIds ?? []) {
        if (docs.has(id)) continue;
        const doc = docsById?.get(id);
        docs.set(id, doc);
        if (!doc) missingIds.push(id);
    }
    for (let off = 0; off < missingIds.length; off += 512) {
        const slice = missingIds.slice(off, off + 512);
        const bucket = pickPow2InBucket(slice.length);
        const { rows, isArray } = fetchAskDocRows(store, `${ASK_DOCS_SELECT_SQL} WHERE doc_id IN (${IN_PLACEHOLDERS_BY_SIZE.get(bucket)})`, padBucketArgs(slice, bucket));
        for (const r of rows) {
            const doc = new AskHydratedDoc(r, isArray);
            if (docsById) setBounded(docsById, doc.docId, doc, MAX_SNAPSHOT_DOCS_BY_ID);
            if (docs.has(doc.docId)) docs.set(doc.docId, doc);
        }
    }
    for (const id of missingIds) if (!docs.get(id)) docs.delete(id);
    return docs;
}

function getOrLoadAskQuerySnapshot(outDir, store) {
    const key = resolve(outDir);
    const rev = sqliteWalRevision(key);
    const dataVersion = Number(prepareStmt(store, "PRAGMA data_version").get()?.data_version ?? 0);
    const cached = askQuerySnapshotCache.get(key);
    if (rev && cached && sameWalRevision(cached.rev, rev) && cached.dataVersion === dataVersion) {
        askQuerySnapshotCache.delete(key); askQuerySnapshotCache.set(key, cached);
        return cached;
    }
    const metaInfo = readAskSqliteIndexMeta(store);
    if (!metaInfo) return null;
    const entry = { rev, dataVersion, metaInfo, docsById: new Map(), postingsByChan: new Map(), docTables: null, scopedMap: new Map() };
    askQuerySnapshotCache.delete(key);
    setBounded(askQuerySnapshotCache, key, entry, MAX_ASK_SNAPSHOT_CACHE);
    return entry;
}

function queryPluralPackedChannelsBatch(store, snapshot, pluralChans, allTerms, df, packedPostings) {
    const chBucket = pluralChans.length <= 4 ? 4 : 5;
    const chPh = IN_PLACEHOLDERS_BY_SIZE.get(chBucket) ?? Array.from({ length: chBucket }, () => "?").join(",");
    const paddedChans = padBucketArgs(pluralChans, chBucket);
    for (let off = 0; off < allTerms.length; off += 256) {
        const sub = allTerms.slice(off, off + 256);
        const tBucket = pickPow2InBucket(sub.length);
        const { rows, isArr } = queryRows(
            store,
            `SELECT channel, term, df, postings FROM ask_term_postings WHERE channel IN (${chPh}) AND term IN (${IN_PLACEHOLDERS_BY_SIZE.get(tBucket)})`,
            [...paddedChans, ...padBucketArgs(sub, tBucket)],
        );
        for (const r of rows) {
            const ch = isArr ? r[0] : r.channel, term = isArr ? r[1] : r.term;
            const packed = decodePostingsBlob(isArr ? r[3] : r.postings);
            const d = Number((isArr ? r[2] : r.df) ?? (packed.length >>> 1));
            df[ch].set(term, d); packedPostings[ch].set(term, packed);
            setBounded(snapshot.postingsByChan.get(ch), term, { df: d, packed }, MAX_CACHED_POSTING_TERMS_PER_CHAN);
        }
    }
    for (const ch of pluralChans) {
        const chanCache = snapshot.postingsByChan.get(ch);
        for (const term of allTerms) {
            if (!packedPostings[ch].has(term)) setBounded(chanCache, term, { df: 0, packed: EMPTY_PACKED_POSTINGS }, MAX_CACHED_POSTING_TERMS_PER_CHAN);
        }
    }
}

const MAX_SCOPED_DOC_TABLES = 8;

function scopedDocTables(store, snapshot, inPrefix) {
    const tables = loadSnapshotDocTables(store, snapshot);
    if (!inPrefix) return tables;
    const prefixes = Array.isArray(inPrefix) ? inPrefix : [inPrefix];
    if (!prefixes.length || prefixes.includes("")) return tables;
    const key = JSON.stringify(prefixes);
    const scopedMap = snapshot.scopedMap ?? (snapshot.scopedMap = new Map());
    const hit = scopedMap.get(key);
    if (hit) {
        scopedMap.delete(key);
        scopedMap.set(key, hit);
        return hit;
    }
    // The binary range from "/" to "0" includes exactly the descendants, even for wildcard characters.
    const stmt = prepareStmt(store, "SELECT doc_id FROM ask_docs WHERE path = ? OR (path >= ? AND path < ?)");
    const valid = new Uint8Array(tables.cap);
    let validCount = 0;
    for (const p of prefixes) {
        for (const { doc_id } of stmt.all(p, p + "/", p + "0")) {
            if (doc_id > 0 && doc_id < tables.cap && !valid[doc_id]) {
                valid[doc_id] = 1;
                validCount++;
            }
        }
    }
    const scoped = { ...tables, valid, validCount };
    setBounded(scopedMap, key, scoped, MAX_SCOPED_DOC_TABLES);
    return scoped;
}

export function queryAskPostingsFast(outDir, termsByChannel = {}, inPrefix = null) {
    const store = openSqliteStore(outDir, { create: false, readOnly: true });
    const snapshot = store ? getOrLoadAskQuerySnapshot(outDir, store) : null;
    if (!snapshot) return null;
    const docTables = scopedDocTables(store, snapshot, inPrefix);
    const df = {}, packedPostings = {}, batches = [];
    const termsFor = channelTermsForQuery(termsByChannel);
    for (const ch of ASK_CHANNELS) {
        df[ch] = new Map(); packedPostings[ch] = new Map();
        const terms = termsFor(ch);
        if (!terms.length) continue;
        let chanCache = snapshot.postingsByChan.get(ch);
        if (!chanCache) snapshot.postingsByChan.set(ch, (chanCache = new Map()));
        if (!snapshot.metaInfo.postingsPacked || ch === "stem" || ch === "literals" || ch === "exact_ident") {
            queryChannelPostingsPacked(store, ch, terms, df[ch], packedPostings[ch], null, chanCache, snapshot.metaInfo.postingsPacked);
            continue;
        }
        const missing = collectMissingCachedPostings(terms, chanCache, df[ch], packedPostings[ch], null);
        if (!missing.length) continue;
        // Only batch identical misses. A union also reads unrelated, potentially large blobs.
        const batch = batches.find((b) => b.terms.length === missing.length && b.terms.every((t, i) => t === missing[i]));
        if (batch) batch.channels.push(ch);
        else batches.push({ channels: [ch], terms: missing });
    }
    for (const { channels, terms } of batches) {
        const ch = channels[0];
        if (channels.length === 1) queryChannelPostingsPacked(store, ch, terms, df[ch], packedPostings[ch], null, snapshot.postingsByChan.get(ch), true);
        else queryPluralPackedChannelsBatch(store, snapshot, channels, terms, df, packedPostings);
    }
    return {
        docCount: snapshot.metaInfo.docCount, avgLens: snapshot.metaInfo.avgLens, df, packedPostings, docTables, vocab: snapshot.metaInfo.vocab,
        hydrateDocs(docIds) {
            const activeStore = store.closed ? openSqliteStore(outDir, { create: false, readOnly: true }) : store;
            return activeStore ? loadAskHitDocsByIds(activeStore, docIds, snapshot) : new Map();
        },
    };
}

export function queryAskPostings(outDir, termsByChannel = {}) {
    const store = openSqliteStore(outDir, { create: false, readOnly: true });
    const snapshot = store ? getOrLoadAskQuerySnapshot(outDir, store) : null;
    if (!snapshot) return null;
    const df = {}, postings = {}, packedByChan = {}, hitDocIds = new Set();
    const termsFor = channelTermsForQuery(termsByChannel);
    for (const ch of ASK_CHANNELS) {
        df[ch] = new Map(); packedByChan[ch] = new Map();
        const terms = termsFor(ch);
        if (terms.length) {
            let chanCache = snapshot.postingsByChan.get(ch);
            if (!chanCache) snapshot.postingsByChan.set(ch, (chanCache = new Map()));
            queryChannelPostingsPacked(store, ch, terms, df[ch], packedByChan[ch], hitDocIds, chanCache, snapshot.metaInfo.postingsPacked);
        }
    }
    for (const ch of ASK_CHANNELS) {
        const pMap = new Map();
        for (const [term, packed] of packedByChan[ch]) {
            const list = new Array(packed.length >>> 1);
            for (let i = 0, j = 0; i < packed.length; i += 2, j++) list[j] = [packed[i], packed[i + 1]];
            pMap.set(term, list);
        }
        postings[ch] = pMap;
    }
    return { docCount: snapshot.metaInfo.docCount, avgLens: snapshot.metaInfo.avgLens, df, docs: loadAskHitDocsByIds(store, hitDocIds, snapshot), postings, vocab: snapshot.metaInfo.vocab };
}

function hydrateAskIndex(raw) {
    if (!raw) return null;
    const dfMap = new Map(raw.df), stemDfMap = new Map(), byId = new Map();
    for (const d of raw.docs) {
        const name = new Map(d.name), path = new Map(d.path), body = new Map(d.body);
        const nameStems = stemCounts(name), pathStems = stemCounts(path), bodyStems = stemCounts(body);
        for (const st of new Set([...nameStems.keys(), ...pathStems.keys(), ...bodyStems.keys()])) stemDfMap.set(st, (stemDfMap.get(st) ?? 0) + 1);
        byId.set(d.id, { id: d.id, name, path, body, nameStems, pathStems, bodyStems, bodyLen: bagLen(d.body) });
    }
    const v = raw.vocab ?? {};
    Object.defineProperties(raw, {
        _hydrated: { value: { dfMap, stemDfMap, byId }, enumerable: false, configurable: true },
        vocabHydrated: {
            value: { dfMap, stemDf: stemDfMap, nameTokens: new Set(v.nameToks ?? []), nameStems: new Map(v.nameStemCounts ?? []), pathTokens: new Set(v.pathToks ?? []), compoundSymbols: new Map(v.compoundSymbols ?? []), nDocs: raw.docCount || 100 },
            enumerable: false, configurable: true,
        },
    });
    return raw;
}

function readAskIndexFromSqlite(outDir) {
    const store = openSqliteStore(outDir, { create: false, readOnly: true });
    if (!store) return null;
    let meta;
    try { meta = getAllSqliteMeta(store); } catch { return null; }
    let rawVocab = null;
    if (meta.vocab_ready === "1") {
        const l = loadAskVocabFromSqlite(store, 0);
        rawVocab = { compoundSymbols: pairs(l.compoundSymbols), nameToks: [...l.nameTokens].sort(), nameStemCounts: pairs(l.nameStems), pathToks: [...l.pathTokens].sort() };
    } else if (meta.vocab_json) {
        try { rawVocab = JSON.parse(meta.vocab_json); } catch { rawVocab = null; }
    }
    if (!rawVocab) return null;
    const docIdToIdx = new Map();
    const docs = prepareStmt(store, "SELECT doc_id, node_id FROM ask_docs WHERE kind != 'doc' ORDER BY node_id").all().map((r, i) => {
        docIdToIdx.set(Number(r.doc_id), i);
        return { id: r.node_id, h: "", name: new Map(), path: new Map(), body: new Map() };
    });
    const addField = (d, ch, term, tf) => {
        if (ch === "name") d.name.set(term, tf);
        else if (ch === "path") d.path.set(term, tf);
        else d.body.set(term, (d.body.get(term) ?? 0) + tf);
    };
    if (meta.postings_packed === "1") {
        const { rows, isArray } = fetchAskDocRows(store, "SELECT channel, term, postings FROM ask_term_postings WHERE channel IN ('name', 'path', 'sig', 'summary', 'body')", null);
        for (const r of rows) {
            const ch = isArray ? r[0] : r.channel, term = isArray ? r[1] : r.term, arr = decodePostingsBlob(isArray ? r[2] : r.postings);
            for (let j = 0; j < arr.length; j += 2) { const idx = docIdToIdx.get(arr[j]); if (idx !== undefined) addField(docs[idx], ch, term, arr[j + 1]); }
        }
    } else {
        const { rows, isArr } = queryRows(store, "SELECT channel, term, doc_id, tf FROM ask_postings WHERE channel IN ('name', 'path', 'sig', 'summary', 'body')", []);
        for (const r of rows) {
            const idx = docIdToIdx.get(Number(isArr ? r[2] : r.doc_id));
            if (idx !== undefined) addField(docs[idx], isArr ? r[0] : r.channel, isArr ? r[1] : r.term, Number(isArr ? r[3] : r.tf));
        }
    }
    const df = new Map();
    let totalBodyLen = 0;
    for (let i = 0; i < docs.length; i++) {
        const d = docs[i];
        for (const t of new Set([...d.name.keys(), ...d.path.keys(), ...d.body.keys()])) df.set(t, (df.get(t) ?? 0) + 1);
        for (const c of d.body.values()) totalBodyLen += c;
        docs[i] = { id: d.id, h: "", name: [...d.name.entries()], path: [...d.path.entries()], body: [...d.body.entries()] };
    }
    return { version: ASK_INDEX_VERSION, avgBodyLen: docs.length ? totalBodyLen / docs.length : 0, df: [...df.entries()], docCount: docs.length, vocab: rawVocab, docs };
}

export function readAskIndex(outDir) {
    if (sqliteStoreExists(outDir)) {
        const fromSql = readAskIndexFromSqlite(outDir);
        if (fromSql) return fromSql;
    }
    const raw = readJson(askIndexPath(outDir));
    if (!raw || typeof raw !== "object" || raw.version !== ASK_INDEX_VERSION || !raw.vocab || typeof raw.vocab !== "object"
        || typeof raw.docCount !== "number" || typeof raw.avgBodyLen !== "number" || !Array.isArray(raw.df)
        || !Array.isArray(raw.docs) || raw.docCount !== raw.docs.length) {
        return null;
    }
    return raw;
}

export function loadAskIndexCached(outDir) {
    const key = resolve(outDir);
    const rev = sqliteWalRevision(key);
    if (rev) {
        const cached = askIndexSqliteCache.get(key);
        if (cached && sameWalRevision(cached.rev, rev)) return cached.value;
        const hydrated = hydrateAskIndex(readAskIndexFromSqlite(key));
        if (hydrated) { askIndexSqliteCache.set(key, { rev, value: hydrated }); return hydrated; }
        askIndexSqliteCache.delete(key);
    }
    return loadFileCached(askIndexCache, askIndexPath(outDir), () => hydrateAskIndex(readAskIndex(outDir)));
}

registerLegacyAskIndexFallbackLoader(loadAskIndexCached);
