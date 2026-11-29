/**
 * Ask vocabulary persistence, lazy SQLite DF lookups, and WAL-keyed caching.
 */
import { resolve } from "node:path";
import {
    SQLITE_SCHEMA_VERSION,
    createBatchInserter,
    getAllSqliteMeta,
    openSqliteStore,
    prepareArrayStmt,
    prepareStmt,
    sameWalRevision,
    sqliteWalRevision,
} from "../storage/sqlite-store.js";
import {
    askQuerySnapshotCache,
    askVocabCache,
    decodePostingsBlob,
} from "./ask-cache.js";
import { stemToken, tokenize } from "./tokenize.js";
import { recordNodeCompoundVocab } from "./worker-encode.js";

export function pairs(m) {
    return [...m.entries()];
}

export function deserializeVocab(rawVocab, docCount) {
    const v = rawVocab && typeof rawVocab === "object" ? rawVocab : {};
    return {
        nDocs: Number(docCount) || 100,
        nameTokens: new Set(v.nameToks ?? []),
        nameStems: new Map(v.nameStemCounts ?? []),
        pathTokens: new Set(v.pathToks ?? []),
        compoundSymbols: new Map(v.compoundSymbols ?? []),
    };
}

export function inferOwnerFromNodeId(nodeId) {
    const hash = String(nodeId ?? "").indexOf("#");
    if (hash === -1)
        return null;
    const frag = String(nodeId).slice(hash + 1);
    const dot = frag.lastIndexOf(".");
    if (dot > 0)
        return frag.slice(0, dot);
    const colon = frag.lastIndexOf(":");
    if (colon > 0)
        return frag.slice(0, colon);
    return null;
}

function addNodeVocabTokenSet(tokens, delta, kind, sign) {
    const seen = new Set();
    for (const t of tokens) {
        if (t.length >= 3 && !seen.has(t)) {
            seen.add(t);
            const k = `${kind}\0${t}`;
            delta.set(k, (delta.get(k) ?? 0) + sign);
        }
    }
}

export function collectNodeVocabDeltas(nodes, delta, sign) {
    const tmpCompounds = new Map();
    const bump = (kind, token) => {
        const k = `${kind}\0${token}`;
        delta.set(k, (delta.get(k) ?? 0) + sign);
    };
    for (const n of nodes) {
        if (!n || n.kind === "doc") continue;
        tmpCompounds.clear();
        recordNodeCompoundVocab(n, tmpCompounds);
        for (const [ck, cv] of tmpCompounds) bump("compound", `${ck}\0${cv}`);
        addNodeVocabTokenSet(tokenize(n.path ?? ""), delta, "path_tok", sign);
        if (n.kind === "file") continue;
        const nameToks = tokenize(n.name ?? "").filter((t) => t.length >= 3);
        addNodeVocabTokenSet(nameToks, delta, "name_tok", sign);
        addNodeVocabTokenSet(nameToks.map(stemToken), delta, "name_stem", sign);
    }
}

export function writeFullAskVocabTx(store, codeNodes) {
    store.db.exec("DELETE FROM ask_vocab;");
    const countsMap = new Map();
    collectNodeVocabDeltas(codeNodes, countsMap, 1);
    const batch = createBatchInserter(store, "INSERT INTO ask_vocab(kind, token, df)", 3, 800);
    const keys = [...countsMap.keys()].sort();
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const df = countsMap.get(k);
        if (!df || df <= 0)
            continue;
        const nul = k.indexOf("\0");
        batch.push(k.slice(0, nul), k.slice(nul + 1), df);
    }
    batch.flush();
}

export function applyAskVocabDeltasTx(store, vocabDelta) {
    if (!vocabDelta || vocabDelta.size === 0)
        return;
    const sel = prepareStmt(store, "SELECT df FROM ask_vocab WHERE kind = ? AND token = ?");
    const upsert = prepareStmt(store, "INSERT OR REPLACE INTO ask_vocab(kind, token, df) VALUES (?, ?, ?)");
    const del = prepareStmt(store, "DELETE FROM ask_vocab WHERE kind = ? AND token = ?");
    for (const [k, d] of vocabDelta) {
        if (!d)
            continue;
        const nul = k.indexOf("\0");
        const kind = k.slice(0, nul);
        const token = k.slice(nul + 1);
        const cur = Number(sel.get(kind, token)?.df ?? 0);
        const next = cur + d;
        if (next <= 0)
            del.run(kind, token);
        else
            upsert.run(kind, token, next);
    }
}

function recordSqliteVocabRow(kind, tok, df, pathTokens, nameTokens, nameStems, compoundSymbols) {
    if (kind === "path_tok") { pathTokens.add(tok); return; }
    if (kind === "name_tok") { nameTokens.add(tok); return; }
    if (kind === "name_stem") { nameStems.set(tok, Number(df)); return; }
    if (kind !== "compound") return;
    const nul = tok.indexOf("\0");
    if (nul <= 0) return;
    const key = tok.slice(0, nul);
    if (!compoundSymbols.has(key)) compoundSymbols.set(key, tok.slice(nul + 1));
}

export function loadAskVocabFromSqlite(store, docCount) {
    const nameTokens = new Set();
    const nameStems = new Map();
    const pathTokens = new Set();
    const compoundSymbols = new Map();
    const sql = "SELECT kind, token, df FROM ask_vocab";
    const arrStmt = prepareArrayStmt(store, sql);
    const iter = arrStmt ? arrStmt.iterate() : prepareStmt(store, sql).iterate();
    for (const r of iter) {
        if (arrStmt) recordSqliteVocabRow(r[0], r[1], r[2], pathTokens, nameTokens, nameStems, compoundSymbols);
        else recordSqliteVocabRow(r.kind, r.token, r.df, pathTokens, nameTokens, nameStems, compoundSymbols);
    }
    return { nDocs: Number(docCount) || 100, nameTokens, nameStems, pathTokens, compoundSymbols };
}

export function createLazyAskVocab(outDirKey, initialStore, docCount) {
    let fullLoaded = null;
    const ensureFull = () => {
        if (fullLoaded)
            return fullLoaded;
        const active = openSqliteStore(outDirKey, { create: false, readOnly: true }) ?? initialStore;
        fullLoaded = loadAskVocabFromSqlite(active, docCount);
        return fullLoaded;
    };
    const activeStore = () => openSqliteStore(outDirKey, { create: false, readOnly: true }) ?? initialStore;
    const pointCache = {
        nameTok: new Map(),
        pathTok: new Map(),
        nameStem: new Map(),
        compound: new Map(),
        hasCompound: null,
    };
    const setMemo = (m, k, v) => {
        if (m.size > 4096)
            m.clear();
        m.set(k, v);
        return v;
    };
    const makeLazyTokenSet = (kind, cache, selectFull) => ({
        has(tok) {
            if (fullLoaded) return selectFull(fullLoaded).has(tok);
            const hit = cache.get(tok);
            if (hit !== undefined) return hit;
            const st = activeStore();
            if (!st) return false;
            const row = prepareStmt(st, `SELECT 1 FROM ask_vocab WHERE kind = '${kind}' AND token = ? LIMIT 1`).get(String(tok));
            return setMemo(cache, tok, Boolean(row));
        },
        get size() { return selectFull(ensureFull()).size; },
        [Symbol.iterator]() { return selectFull(ensureFull())[Symbol.iterator](); },
        keys() { return selectFull(ensureFull()).keys(); },
        values() { return selectFull(ensureFull()).values(); },
        forEach(cb, thisArg) { return selectFull(ensureFull()).forEach(cb, thisArg); },
    });
    const nameTokens = makeLazyTokenSet("name_tok", pointCache.nameTok, (f) => f.nameTokens);
    const pathTokens = makeLazyTokenSet("path_tok", pointCache.pathTok, (f) => f.pathTokens);
    const nameStems = {
        get(stem) {
            if (fullLoaded) return fullLoaded.nameStems.get(stem);
            if (pointCache.nameStem.has(stem)) return pointCache.nameStem.get(stem);
            const st = activeStore();
            if (!st) return undefined;
            const row = prepareStmt(st, "SELECT df FROM ask_vocab WHERE kind = 'name_stem' AND token = ? LIMIT 1").get(String(stem));
            return setMemo(pointCache.nameStem, stem, row ? Number(row.df) : undefined);
        },
        has(stem) { return this.get(stem) !== undefined; },
        get size() { return ensureFull().nameStems.size; },
        [Symbol.iterator]() { return ensureFull().nameStems[Symbol.iterator](); },
        keys() { return ensureFull().nameStems.keys(); },
        values() { return ensureFull().nameStems.values(); },
        entries() { return ensureFull().nameStems.entries(); },
        forEach(cb, thisArg) { return ensureFull().nameStems.forEach(cb, thisArg); },
    };
    const compoundSymbols = {
        hasAny() {
            if (fullLoaded) return fullLoaded.compoundSymbols.size > 0;
            if (pointCache.hasCompound !== null) return pointCache.hasCompound;
            const st = activeStore();
            if (!st) return false;
            pointCache.hasCompound = Boolean(prepareStmt(st, "SELECT 1 FROM ask_vocab WHERE kind = 'compound' LIMIT 1").get());
            return pointCache.hasCompound;
        },
        get(key) {
            if (fullLoaded) return fullLoaded.compoundSymbols.get(key);
            if (pointCache.compound.has(key)) return pointCache.compound.get(key);
            const st = activeStore();
            if (!st) return undefined;
            const k = String(key);
            const row = prepareStmt(st, "SELECT token FROM ask_vocab WHERE kind = 'compound' AND token >= ? AND token < ? LIMIT 1").get(`${k}\0`, `${k}\x01`);
            let val;
            if (row && typeof row.token === "string") {
                const nul = row.token.indexOf("\0");
                if (nul > 0) val = row.token.slice(nul + 1);
            }
            return setMemo(pointCache.compound, key, val);
        },
        has(key) { return this.get(key) !== undefined; },
        get size() { return ensureFull().compoundSymbols.size; },
        [Symbol.iterator]() { return ensureFull().compoundSymbols[Symbol.iterator](); },
        keys() { return ensureFull().compoundSymbols.keys(); },
        values() { return ensureFull().compoundSymbols.values(); },
        entries() { return ensureFull().compoundSymbols.entries(); },
        forEach(cb, thisArg) { return ensureFull().compoundSymbols.forEach(cb, thisArg); },
    };
    return {
        isLazy: true,
        nDocs: Number(docCount) || 100,
        nameTokens,
        nameStems,
        pathTokens,
        compoundSymbols,
    };
}

class LazySqliteDfMap extends Map {
    constructor(load) {
        super();
        this._load = load;
    }

    get(k) {
        if (super.has(k))
            return super.get(k);
        const v = this._load(k);
        super.set(k, v);
        return v;
    }
}

function queryVocabDocIds(activeStore, sql, keyVal) {
    const arrStmt = prepareArrayStmt(activeStore, sql);
    if (arrStmt)
        return { rows: arrStmt.all(String(keyVal)), isArray: true };
    return { rows: prepareStmt(activeStore, sql).all(String(keyVal)), isArray: false };
}

function countNonDocRowIds(rows, isArray, docKindIds, dedupSet) {
    if (rows.length === 0)
        return 0;
    if (rows.length === 1) {
        const singleId = isArray ? Number(rows[0][0]) : Number(rows[0].doc_id);
        return docKindIds.has(singleId) ? 0 : 1;
    }
    if (dedupSet) {
        dedupSet.clear();
        for (let i = 0; i < rows.length; i++) {
            const id = isArray ? Number(rows[i][0]) : Number(rows[i].doc_id);
            if (!docKindIds.has(id))
                dedupSet.add(id);
        }
        return dedupSet.size;
    }
    let count = 0;
    for (let i = 0; i < rows.length; i++) {
        const id = isArray ? Number(rows[i][0]) : Number(rows[i].doc_id);
        if (!docKindIds.has(id))
            count++;
    }
    return count;
}

function countPackedDfRows(rows, isArray, docKindIds, seenDocIds) {
    seenDocIds.clear();
    for (let i = 0; i < rows.length; i++) {
        const arr = decodePostingsBlob(isArray ? rows[i][0] : rows[i].postings);
        for (let j = 0; j < arr.length; j += 2) {
            if (!docKindIds.has(arr[j])) seenDocIds.add(arr[j]);
        }
    }
    return seenDocIds.size;
}

function countPackedStemRows(rows, isArray, docKindIds) {
    let cnt = 0;
    for (let i = 0; i < rows.length; i++) {
        const arr = decodePostingsBlob(isArray ? rows[i][0] : rows[i].postings);
        for (let j = 0; j < arr.length; j += 2) {
            if (!docKindIds.has(arr[j])) cnt++;
        }
    }
    return cnt;
}

function attachLazyPackedVocabDfMaps(value, getStore, docKindIds, seenDocIds) {
    const packedDfSql = "SELECT postings FROM ask_term_postings WHERE channel IN ('name', 'path', 'sig', 'summary', 'body') AND term = ?";
    const packedStemBlobSql = "SELECT postings FROM ask_term_postings WHERE channel = 'stem' AND term = ?";
    const packedStemDfSql = "SELECT df FROM ask_term_postings WHERE channel = 'stem' AND term = ?";
    value.dfMap = new LazySqliteDfMap((term) => {
        const activeStore = getStore();
        if (!activeStore) return 0;
        const { rows, isArray } = queryVocabDocIds(activeStore, packedDfSql, term);
        return countPackedDfRows(rows, isArray, docKindIds, seenDocIds);
    });
    value.stemDf = new LazySqliteDfMap((stem) => {
        const activeStore = getStore();
        if (!activeStore) return 0;
        if (docKindIds.size === 0) return Number(prepareStmt(activeStore, packedStemDfSql).get(String(stem))?.df ?? 0);
        const { rows, isArray } = queryVocabDocIds(activeStore, packedStemBlobSql, stem);
        return countPackedStemRows(rows, isArray, docKindIds);
    });
}

function attachLazySqliteVocabDfMaps(value, key, initialStore, docKindIds, postingsPacked = false) {
    let cachedStore = initialStore;
    const getStore = () => {
        if (!cachedStore || cachedStore.closed) cachedStore = openSqliteStore(key, { create: false, readOnly: true });
        return cachedStore;
    };
    const seenDocIds = new Set();
    if (postingsPacked) {
        attachLazyPackedVocabDfMaps(value, getStore, docKindIds, seenDocIds);
        return;
    }
    const dfSql = "SELECT doc_id FROM ask_postings WHERE channel IN ('name', 'path', 'sig', 'summary', 'body') AND term = ?";
    const stemSql = "SELECT doc_id FROM ask_postings WHERE channel = 'stem' AND term = ?";
    value.dfMap = new LazySqliteDfMap((term) => {
        const activeStore = getStore();
        if (!activeStore) return 0;
        const { rows, isArray } = queryVocabDocIds(activeStore, dfSql, term);
        return countNonDocRowIds(rows, isArray, docKindIds, seenDocIds);
    });
    value.stemDf = new LazySqliteDfMap((stem) => {
        const activeStore = getStore();
        if (!activeStore) return 0;
        if (docKindIds.size === 0) {
            return Number(prepareStmt(activeStore, "SELECT df FROM ask_df WHERE channel = 'stem' AND term = ?").get(String(stem))?.df ?? 0);
        }
        const { rows, isArray } = queryVocabDocIds(activeStore, stemSql, stem);
        return countNonDocRowIds(rows, isArray, docKindIds, null);
    });
}

let legacyAskIndexFallbackLoader = null;
export function registerLegacyAskIndexFallbackLoader(fn) {
    legacyAskIndexFallbackLoader = fn;
}

/**
 * Load ask vocabulary `{ nDocs, dfMap, stemDf, nameTokens, nameStems, pathTokens, compoundSymbols }`
 * directly from SQLite `ask_vocab` / `meta.vocab_json` with lazy per-term DF lookups (excluding `kind = 'doc'`).
 */
export function loadAskVocabCached(outDir) {
    const key = resolve(outDir);
    const rev = sqliteWalRevision(key);
    if (!rev) {
        askVocabCache.delete(key);
        const legacy = legacyAskIndexFallbackLoader ? legacyAskIndexFallbackLoader(outDir) : null;
        return legacy?.vocabHydrated ?? null;
    }
    const cached = askVocabCache.get(key);
    if (cached && sameWalRevision(cached.rev, rev))
        return cached.value;
    const store = openSqliteStore(key, { create: false, readOnly: true });
    if (!store)
        return null;
    const meta = getAllSqliteMeta(store);
    if (meta.schema_version !== String(SQLITE_SCHEMA_VERSION))
        return null;
    const codeDocCount = Number(prepareStmt(store, "SELECT COUNT(*) AS c FROM ask_docs WHERE kind != 'doc'").get()?.c ?? 0);
    const snapEntry = askQuerySnapshotCache.get(key);
    let value = snapEntry && sameWalRevision(snapEntry.rev, rev) ? snapEntry.metaInfo?.vocab ?? null : null;
    if (!value && meta.vocab_ready === "1") {
        value = createLazyAskVocab(key, store, codeDocCount || 100);
    }
    else if (!value && meta.vocab_json) {
        let parsedVocab = null;
        try {
            parsedVocab = JSON.parse(meta.vocab_json);
        }
        catch {
            return null;
        }
        value = deserializeVocab(parsedVocab, codeDocCount || 100);
    }
    else if (!value) {
        const postRev = sqliteWalRevision(key) ?? rev;
        askVocabCache.set(key, { rev: postRev, value: null });
        return null;
    }
    if (!value.dfMap || !value.stemDf) {
        const docKindIds = new Set(prepareStmt(store, "SELECT doc_id FROM ask_docs WHERE kind = 'doc'").all().map((r) => Number(r.doc_id)));
        attachLazySqliteVocabDfMaps(value, key, store, docKindIds, meta.postings_packed === "1");
    }
    const postRev = sqliteWalRevision(key) ?? rev;
    askVocabCache.set(key, { rev: postRev, value });
    return value;
}
