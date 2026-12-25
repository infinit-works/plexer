/**
 * The word index behind `explore` and `ask`: which symbols use a word, and how often.
 *
 * `search_docs` has one row per symbol. `search_terms` has one row per word, with its (symbol, weight) pairs as varints.
 * An edited file gets new symbol numbers. Pairs that point at removed numbers are skipped when read, and dropped when
 * their word is next written or when half of all numbers are gone.
 */
import { createBatchInserter, prepareStmt } from "../storage/sqlite-store.js";
import { searchWords } from "./words.js";

function encodePairs(pairs) {
    const bytes = [];
    let previous = 0;
    const push = (value) => { while (value > 127) { bytes.push((value & 127) | 128); value >>>= 7; } bytes.push(value); };
    for (let i = 0; i < pairs.length; i += 2) { push(pairs[i] - previous); push(pairs[i + 1]); previous = pairs[i]; }
    return Uint8Array.from(bytes);
}

/** @returns {number[]} Alternating symbol number and weight, by ascending number, of the numbers `live` has. */
function decodePairs(bytes, live) {
    const pairs = [];
    let at = 0, doc = 0;
    const read = () => { let value = 0, shift = 0, byte; do { byte = bytes[at++]; value |= (byte & 127) << shift; shift += 7; } while (byte > 127); return value; };
    while (at < bytes.length) {
        doc += read();
        const weight = read();
        if (live.has(doc)) pairs.push(doc, weight);
    }
    return pairs;
}

/** Numbers the symbols of `files` from `next` on and groups their hits by word. */
function addFiles(store, files, next) {
    const docs = createBatchInserter(store, "INSERT INTO search_docs(id, node_id, path, length)", 4), byTerm = new Map();
    for (const [path, words] of files) {
        const terms = words.terms.split("\n"), { ids, lengths, hits } = words;
        for (let i = 0; i < hits.length; i += 3) {
            const term = terms[hits[i + 1]];
            let pairs = byTerm.get(term);
            if (!pairs) byTerm.set(term, pairs = []);
            pairs.push(next + hits[i], hits[i + 2]);
        }
        ids.forEach((id, i) => docs.push(next + i, id, path, lengths[i]));
        next += ids.length;
    }
    docs.flush();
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
    writeTerms(store, [...addFiles(store, files, 1)].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
}

/** Numbers the remaining symbols from 1 again. */
function renumber(store) {
    const docs = prepareStmt(store, "SELECT id, node_id, path, length FROM search_docs ORDER BY id").all(), terms = prepareStmt(store, "SELECT term, pairs FROM search_terms ORDER BY term").all();
    const newId = new Map(docs.map(({ id }, i) => [id, i + 1]));
    store.db.exec("DELETE FROM search_docs; DELETE FROM search_terms;");
    const rows = createBatchInserter(store, "INSERT INTO search_docs(id, node_id, path, length)", 4);
    for (const { id, node_id: nodeId, path, length } of docs) rows.push(newId.get(id), nodeId, path, length);
    rows.flush();
    writeTerms(store, terms.map(({ term, pairs }) => [term, decodePairs(pairs, newId).map((value, i) => (i % 2 ? value : newId.get(value)))]));
}

/** Replaces the symbols of the `removed` paths by those of `files`. */
export function updateSearchIndex(store, removed, files) {
    const last = prepareStmt(store, "SELECT MAX(id) AS id FROM search_docs").get().id ?? 0;
    const forget = prepareStmt(store, "DELETE FROM search_docs WHERE path = ?");
    for (const path of removed) forget.run(path);
    const live = new Set(prepareStmt(store, "SELECT id FROM search_docs").all().map(({ id }) => id)), added = addFiles(store, files, last + 1);
    const load = prepareStmt(store, "SELECT pairs FROM search_terms WHERE term = ?"), save = prepareStmt(store, "INSERT OR REPLACE INTO search_terms(term, pairs) VALUES (?, ?)");
    for (const [term, pairs] of added) {
        const known = load.get(term);
        save.run(term, encodePairs([...(known ? decodePairs(known.pairs, live) : []), ...pairs]));
    }
    if (live.size < last / 2) renumber(store);
}

/** @returns {{ nodeIds: Map<number, string>, lengths: Map<number, number>, average: number }} */
export function readSearchDocs(store) {
    const nodeIds = new Map(), lengths = new Map();
    let total = 0;
    for (const { id, node_id: nodeId, length } of prepareStmt(store, "SELECT id, node_id, length FROM search_docs").all()) {
        nodeIds.set(id, nodeId);
        lengths.set(id, length);
        total += length;
    }
    return { nodeIds, lengths, average: total / Math.max(1, nodeIds.size) };
}

/** Alternating symbol number and weight of every live symbol that uses the word. */
export function readPairs(store, term, docs) {
    const row = prepareStmt(store, "SELECT pairs FROM search_terms WHERE term = ?").get(term);
    return row ? decodePairs(row.pairs, docs.nodeIds) : [];
}

/** Paths of the files that use every word of `name`, or null when the index cannot tell. */
export function filesWithName(store, name) {
    const words = searchWords(name);
    if (!words.length || !store) return null;
    const pathOf = new Map(prepareStmt(store, "SELECT id, path FROM search_docs").all().map(({ id, path }) => [id, path])), docs = { nodeIds: pathOf };
    if (!pathOf.size) return null;
    const files = words.map((word) => new Set(readPairs(store, word, docs).filter((_, i) => i % 2 === 0).map((id) => pathOf.get(id))));
    return files.reduce((all, some) => new Set([...all].filter((path) => some.has(path))));
}
