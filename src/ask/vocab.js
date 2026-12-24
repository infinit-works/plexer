/** Ask vocabulary persistence, lazy SQLite DF lookups, and WAL-keyed caching. */
import { resolve } from "node:path";
import {
    SQLITE_SCHEMA_VERSION, createBatchInserter, getAllSqliteMeta, openSqliteStore,
    prepareArrayStmt, prepareStmt, sameWalRevision, sqliteWalRevision,
} from "../storage/sqlite-store.js";
import { askQuerySnapshotCache, askVocabCache, decodePostingsBlob, fetchAskDocRows } from "./ask-cache.js";
import { stemToken, tokenize } from "./tokenize.js";
import { recordNodeCompoundVocab } from "./worker-encode.js";

export const pairs = (m) => [...m.entries()];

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
    const s = String(nodeId ?? ""), hash = s.indexOf("#");
    if (hash === -1) return null;
    const frag = s.slice(hash + 1);
    const sep = frag.lastIndexOf(".") > 0 ? frag.lastIndexOf(".") : frag.lastIndexOf(":");
    return sep > 0 ? frag.slice(0, sep) : null;
}

export function collectNodeVocabDeltas(nodes, delta, sign) {
    const bump = (k) => delta.set(k, (delta.get(k) ?? 0) + sign);
    const addSet = (tokens, kind) => {
        for (const t of new Set(tokens)) if (t.length >= 3) bump(`${kind}\0${t}`);
    };
    const tmpCompounds = new Map();
    for (const n of nodes) {
        if (!n || n.kind === "doc") continue;
        tmpCompounds.clear();
        recordNodeCompoundVocab(n, tmpCompounds);
        for (const [ck, cv] of tmpCompounds) bump(`compound\0${ck}\0${cv}`);
        addSet(tokenize(n.path ?? ""), "path_tok");
        if (n.kind === "file") continue;
        const nameToks = tokenize(n.name ?? "").filter((t) => t.length >= 3);
        addSet(nameToks, "name_tok");
        addSet(nameToks.map(stemToken), "name_stem");
    }
}

export function writeFullAskVocabTx(store, codeNodes) {
    store.db.exec("DELETE FROM ask_vocab;");
    const countsMap = new Map();
    collectNodeVocabDeltas(codeNodes, countsMap, 1);
    const batch = createBatchInserter(store, "INSERT INTO ask_vocab(kind, token, df)", 3, 800);
    for (const k of [...countsMap.keys()].sort()) {
        const df = countsMap.get(k), nul = k.indexOf("\0");
        if (df > 0) batch.push(k.slice(0, nul), k.slice(nul + 1), df);
    }
    batch.flush();
}

export function applyAskVocabDeltasTx(store, vocabDelta) {
    if (!vocabDelta?.size) return;
    const sel = prepareStmt(store, "SELECT df FROM ask_vocab WHERE kind = ? AND token = ?");
    const upsert = prepareStmt(store, "INSERT OR REPLACE INTO ask_vocab(kind, token, df) VALUES (?, ?, ?)");
    const del = prepareStmt(store, "DELETE FROM ask_vocab WHERE kind = ? AND token = ?");
    for (const [k, d] of vocabDelta) {
        if (!d) continue;
        const nul = k.indexOf("\0"), kind = k.slice(0, nul), token = k.slice(nul + 1);
        const next = Number(sel.get(kind, token)?.df ?? 0) + d;
        if (next <= 0) del.run(kind, token);
        else upsert.run(kind, token, next);
    }
}

export function loadAskVocabFromSqlite(store, docCount) {
    const nameTokens = new Set(), pathTokens = new Set();
    const nameStems = new Map(), compoundSymbols = new Map();
    const sql = "SELECT kind, token, df FROM ask_vocab";
    const arrStmt = prepareArrayStmt(store, sql);
    for (const r of (arrStmt ?? prepareStmt(store, sql)).iterate()) {
        const [kind, tok, df] = arrStmt ? r : [r.kind, r.token, r.df];
        if (kind === "path_tok") pathTokens.add(tok);
        else if (kind === "name_tok") nameTokens.add(tok);
        else if (kind === "name_stem") nameStems.set(tok, Number(df));
        else if (kind === "compound") {
            const nul = tok.indexOf("\0");
            if (nul > 0 && !compoundSymbols.has(tok.slice(0, nul))) compoundSymbols.set(tok.slice(0, nul), tok.slice(nul + 1));
        }
    }
    return { nDocs: Number(docCount) || 100, nameTokens, nameStems, pathTokens, compoundSymbols };
}

export function createLazyAskVocab(outDirKey, initialStore, docCount) {
    let fullLoaded = null, hasCompoundCache = null;
    const activeStore = () => openSqliteStore(outDirKey, { create: false, readOnly: true }) ?? (!initialStore?.closed ? initialStore : null);
    const ensureFull = () => {
        if (fullLoaded) return fullLoaded;
        const st = activeStore();
        if (!st) return { nDocs: Number(docCount) || 100, nameTokens: new Set(), nameStems: new Map(), pathTokens: new Set(), compoundSymbols: new Map() };
        return (fullLoaded = loadAskVocabFromSqlite(st, docCount));
    };
    const cachedLookup = (prop, method, fallback, queryFn) => {
        const cache = new Map();
        return (key) => {
            if (fullLoaded) return fullLoaded[prop][method](key);
            if (cache.has(key)) return cache.get(key);
            const st = activeStore();
            if (!st) return fallback;
            const val = queryFn(st, String(key));
            if (cache.size > 4096) cache.clear();
            cache.set(key, val);
            return val;
        };
    };
    const makeLazyView = (prop, isMap, methods) => ({
        ...methods,
        get size() { return ensureFull()[prop].size; },
        [Symbol.iterator]() { return ensureFull()[prop][Symbol.iterator](); },
        ...Object.fromEntries(["keys", "values", "forEach", ...(isMap ? ["entries"] : [])].map((m) => [m, (...a) => ensureFull()[prop][m](...a)])),
    });
    const makeTokenSet = (kind, prop) => makeLazyView(prop, false, {
        has: cachedLookup(prop, "has", false, (st, k) => Boolean(prepareStmt(st, `SELECT 1 FROM ask_vocab WHERE kind = '${kind}' AND token = ? LIMIT 1`).get(k))),
    });
    const getStem = cachedLookup("nameStems", "get", undefined, (st, k) => {
        const row = prepareStmt(st, "SELECT df FROM ask_vocab WHERE kind = 'name_stem' AND token = ? LIMIT 1").get(k);
        return row ? Number(row.df) : undefined;
    });
    const getCompound = cachedLookup("compoundSymbols", "get", undefined, (st, k) => {
        const row = prepareStmt(st, "SELECT token FROM ask_vocab WHERE kind = 'compound' AND token >= ? AND token < ? LIMIT 1").get(`${k}\0`, `${k}\x01`);
        const nul = typeof row?.token === "string" ? row.token.indexOf("\0") : -1;
        return nul > 0 ? row.token.slice(nul + 1) : undefined;
    });
    return {
        isLazy: true,
        nDocs: Number(docCount) || 100,
        nameTokens: makeTokenSet("name_tok", "nameTokens"),
        pathTokens: makeTokenSet("path_tok", "pathTokens"),
        nameStems: makeLazyView("nameStems", true, { get: getStem, has: (k) => getStem(k) !== undefined }),
        compoundSymbols: makeLazyView("compoundSymbols", true, {
            get: getCompound,
            has: (k) => getCompound(k) !== undefined,
            hasAny() {
                if (fullLoaded) return fullLoaded.compoundSymbols.size > 0;
                if (hasCompoundCache !== null) return hasCompoundCache;
                const st = activeStore();
                return st ? (hasCompoundCache = Boolean(prepareStmt(st, "SELECT 1 FROM ask_vocab WHERE kind = 'compound' LIMIT 1").get())) : false;
            },
        }),
    };
}

class LazySqliteDfMap extends Map {
    constructor(load) {
        super();
        this._load = load;
    }
    get(k) {
        if (super.has(k)) return super.get(k);
        const v = this._load(k);
        super.set(k, v);
        return v;
    }
}

function attachLazySqliteVocabDfMaps(value, key, initialStore, docKindIds, packed = false) {
    let cachedStore = initialStore;
    const getStore = () => (!cachedStore || cachedStore.closed ? (cachedStore = openSqliteStore(key, { create: false, readOnly: true })) : cachedStore);
    const seenDocIds = new Set();
    const tbl = packed ? "ask_term_postings" : "ask_postings", col = packed ? "postings" : "doc_id";
    const fastStemSql = `SELECT df FROM ${packed ? "ask_term_postings" : "ask_df"} WHERE channel = 'stem' AND term = ?`;
    const makeDfMap = (sql, dedup, fastSql = null) => new LazySqliteDfMap((term) => {
        const st = getStore();
        if (!st) return 0;
        if (fastSql && !docKindIds.size) return Number(prepareStmt(st, fastSql).get(String(term))?.df ?? 0);
        const { rows, isArray } = fetchAskDocRows(st, sql, [String(term)]);
        if (!rows.length) return 0;
        if (dedup) dedup.clear();
        let cnt = 0;
        const add = (id) => {
            if (docKindIds.has(id)) return;
            if (dedup) dedup.add(id);
            else cnt++;
        };
        for (const r of rows) {
            if (packed) {
                const arr = decodePostingsBlob(isArray ? r[0] : r.postings);
                for (let j = 0; j < arr.length; j += 2) add(arr[j]);
            } else add(Number(isArray ? r[0] : r.doc_id));
        }
        return dedup ? dedup.size : cnt;
    });
    value.dfMap = makeDfMap(`SELECT ${col} FROM ${tbl} WHERE channel IN ('name', 'path', 'sig', 'summary', 'body') AND term = ?`, seenDocIds);
    value.stemDf = makeDfMap(`SELECT ${col} FROM ${tbl} WHERE channel = 'stem' AND term = ?`, null, fastStemSql);
}

let legacyAskIndexFallbackLoader = null;
export function registerLegacyAskIndexFallbackLoader(fn) {
    legacyAskIndexFallbackLoader = fn;
}

export function loadAskVocabCached(outDir) {
    const key = resolve(outDir), rev = sqliteWalRevision(key);
    if (!rev) {
        askVocabCache.delete(key);
        return (legacyAskIndexFallbackLoader ? legacyAskIndexFallbackLoader(outDir) : null)?.vocabHydrated ?? null;
    }
    const cached = askVocabCache.get(key);
    if (cached && sameWalRevision(cached.rev, rev)) return cached.value;
    const store = openSqliteStore(key, { create: false, readOnly: true });
    if (!store) return null;
    const meta = getAllSqliteMeta(store);
    if (meta.schema_version !== String(SQLITE_SCHEMA_VERSION)) return null;
    const codeDocCount = Number(prepareStmt(store, "SELECT COUNT(*) AS c FROM ask_docs WHERE kind != 'doc'").get()?.c ?? 0) || 100;
    const snap = askQuerySnapshotCache.get(key);
    let value = snap && sameWalRevision(snap.rev, rev) ? snap.metaInfo?.vocab ?? null : null;
    if (!value && meta.vocab_ready === "1") value = createLazyAskVocab(key, store, codeDocCount);
    else if (!value && meta.vocab_json) {
        try { value = deserializeVocab(JSON.parse(meta.vocab_json), codeDocCount); }
        catch { return null; }
    } else if (!value) {
        askVocabCache.set(key, { rev: sqliteWalRevision(key) ?? rev, value: null });
        return null;
    }
    if (!value.dfMap || !value.stemDf) {
        const docKindIds = new Set(prepareStmt(store, "SELECT doc_id FROM ask_docs WHERE kind = 'doc'").all().map((r) => Number(r.doc_id)));
        attachLazySqliteVocabDfMaps(value, key, store, docKindIds, meta.postings_packed === "1");
    }
    askVocabCache.set(key, { rev: sqliteWalRevision(key) ?? rev, value });
    return value;
}
