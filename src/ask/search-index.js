/**
 * The word index behind `explore` and `ask`: which symbols use a word, and how often.
 *
 * `search_docs` has one row per symbol. `search_terms` has one row per word, with its (symbol, weight) pairs as
 * varints.
 * An edited file gets new symbol numbers, and no number is used twice. Pairs that point at removed numbers are skipped
 * when read, and dropped when their word is next written or when half of all numbers are gone.
 */
import {
    SQLITE_SCHEMA_VERSION,
    createBatchInserter,
    getSqliteMeta,
    openSqliteStore,
    prepareStmt,
    setSqliteMeta,
} from "../storage/sqlite-store.js";
import { NOT_ALL_INDEXED, searchWords } from "./words.js";

/** The store in `outDir`, or null when it has no word index of this version. */
export function openSearchIndex(outDir) {
    const store = openSqliteStore(outDir, { create: false, readOnly: true });
    return store &&
        getSqliteMeta(store, "schema_version") === String(SQLITE_SCHEMA_VERSION) &&
        getSqliteMeta(store, "search_ready") === "1"
        ? store
        : null;
}

function encodePairs(pairs) {
    const bytes = [];
    let previous = 0;
    const push = (value) => {
        while (value > 127) {
            bytes.push((value & 127) | 128);
            value >>>= 7;
        }
        bytes.push(value);
    };
    for (let i = 0; i < pairs.length; i += 2) {
        push(pairs[i] - previous);
        push(pairs[i + 1]);
        previous = pairs[i];
    }
    return Uint8Array.from(bytes);
}

/** @returns {number[]} Alternating symbol number and weight, by ascending number, of the numbers `live` has. */
function decodePairs(bytes, live) {
    const pairs = [];
    let at = 0,
        doc = 0;
    const read = () => {
        let value = 0,
            shift = 0,
            byte;
        do {
            byte = bytes[at++];
            value |= (byte & 127) << shift;
            shift += 7;
        } while (byte > 127);
        return value;
    };
    while (at < bytes.length) {
        doc += read();
        const weight = read();
        if (live.has(doc)) pairs.push(doc, weight);
    }
    return pairs;
}

/** Numbers the symbols of `files` from `next` on and groups their hits by word. */
function addFiles(store, files, next) {
    const docs = createBatchInserter(store, "INSERT INTO search_docs(id, node_id, path, length)", 4),
        byTerm = new Map();
    for (const [path, words] of files) {
        const terms = words.terms.split("\n"),
            { ids, lengths, hits } = words;
        for (let i = 0; i < hits.length; i += 3) {
            const term = terms[hits[i + 1]];
            let pairs = byTerm.get(term);
            if (!pairs) byTerm.set(term, (pairs = []));
            pairs.push(next + hits[i], hits[i + 2]);
        }
        ids.forEach((id, i) => docs.push(next + i, id, path, lengths[i]));
        next += ids.length;
    }
    docs.flush();
    setSqliteMeta(store, "search_last_id", String(next - 1));
    return byTerm;
}

function writeTerms(store, byTerm) {
    const terms = createBatchInserter(store, "INSERT INTO search_terms(term, pairs)", 2);
    for (const [term, pairs] of byTerm) if (pairs.length) terms.push(term, encodePairs(pairs));
    terms.flush();
}

/** Replaces the whole index. @param {Iterable<[string, object]>} files Path and `wordsOfFile` result. */
export function writeSearchIndex(store, files) {
    store.db.exec("DELETE FROM search_docs; DELETE FROM search_terms;");
    writeTerms(
        store,
        [...addFiles(store, files, 1)].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    );
}

/** Numbers the remaining symbols from 1 again. */
function renumber(store) {
    const docs = prepareStmt(store, "SELECT id, node_id, path, length FROM search_docs ORDER BY id").all(),
        terms = prepareStmt(store, "SELECT term, pairs FROM search_terms ORDER BY term").all();
    const newId = new Map(docs.map(({ id }, i) => [id, i + 1]));
    store.db.exec("DELETE FROM search_docs; DELETE FROM search_terms;");
    const rows = createBatchInserter(store, "INSERT INTO search_docs(id, node_id, path, length)", 4);
    for (const { id, node_id: nodeId, path, length } of docs) rows.push(newId.get(id), nodeId, path, length);
    rows.flush();
    setSqliteMeta(store, "search_last_id", String(docs.length));
    writeTerms(
        store,
        terms.map(({ term, pairs }) => [
            term,
            decodePairs(pairs, newId).map((value, i) => (i % 2 ? value : newId.get(value))),
        ]),
    );
}

/** Replaces the symbols of the `removed` paths by those of `files`. */
export function updateSearchIndex(store, removed, files) {
    const last = Number(getSqliteMeta(store, "search_last_id"));
    const forget = prepareStmt(store, "DELETE FROM search_docs WHERE path = ?");
    for (const path of removed) forget.run(path);
    const live = new Set(
            prepareStmt(store, "SELECT id FROM search_docs")
                .all()
                .map(({ id }) => id),
        ),
        added = addFiles(store, files, last + 1);
    const load = prepareStmt(store, "SELECT pairs FROM search_terms WHERE term = ?"),
        save = prepareStmt(store, "INSERT OR REPLACE INTO search_terms(term, pairs) VALUES (?, ?)");
    for (const [term, pairs] of added) {
        const known = load.get(term);
        save.run(term, encodePairs([...(known ? decodePairs(known.pairs, live) : []), ...pairs]));
    }
    if (live.size < last / 2) renumber(store);
}

/** @returns {{ nodeIds: Map<number, string>, lengths: Map<number, number>, average: number }} */
export function readSearchDocs(store) {
    const nodeIds = new Map(),
        lengths = new Map();
    let total = 0;
    for (const { id, node_id: nodeId, length } of prepareStmt(
        store,
        "SELECT id, node_id, length FROM search_docs",
    ).all()) {
        nodeIds.set(id, nodeId);
        lengths.set(id, length);
        total += length;
    }
    return { nodeIds, lengths, average: total / Math.max(1, nodeIds.size) };
}

/** Alternating symbol number and weight of every symbol in `live` that uses the word. */
export function readPairs(store, term, live) {
    const row = prepareStmt(store, "SELECT pairs FROM search_terms WHERE term = ?").get(term);
    return row ? decodePairs(row.pairs, live) : [];
}

/** Whether one letter was left out, added, changed or swapped with its neighbour. */
function isOneSlipAway(a, b) {
    let start = 0,
        end = 0;
    while (start < a.length && a[start] === b[start]) start++;
    while (end < a.length - start && end < b.length - start && a.at(-1 - end) === b.at(-1 - end)) end++;
    const x = a.slice(start, a.length - end),
        y = b.slice(start, b.length - end);
    return x.length + y.length <= 1 || (x.length === 1 && y.length === 1) || (x.length === 2 && x[1] + x[0] === y);
}

/** The most used word that a misspelled one may stand for. The first letter is taken to be right. */
export function closestWord(store, word) {
    const near = prepareStmt(
        store,
        "SELECT term FROM search_terms WHERE term > ? AND term < ? AND length(term) BETWEEN ? AND ? ORDER BY length(pairs) DESC",
    ).all(word[0], `${word[0]}~`, word.length - 1, word.length + 1);
    return near.find(({ term }) => isOneSlipAway(word, term))?.term;
}

/**
 * Which of `paths` may use a name: those the index says do, and those with text it does not hold. Very common words are
 * only indexed as names, so they rule out nothing.
 */
export function pathsUsingName(store, name, paths) {
    const pathOf = new Map(
            prepareStmt(store, "SELECT id, path FROM search_docs")
                .all()
                .map(({ id, path }) => [id, path]),
        ),
        indexed = new Set(pathOf.values());
    const holding = (word) =>
        new Set(
            readPairs(store, word, pathOf)
                .filter((_, i) => i % 2 === 0)
                .map((id) => pathOf.get(id)),
        );
    const partly = holding(NOT_ALL_INDEXED),
        users = searchWords(name).map(holding);
    return paths.filter((path) => !indexed.has(path) || partly.has(path) || users.every((files) => files.has(path)));
}
