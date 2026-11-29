/**
 * Minimal dependency-free worker encoder for ask postings & vocab payloads.
 * Kept isolated from `node:sqlite`, `sqlite-store`, and `graph-store` so
 * worker processes boot quickly with minimal module graph overhead.
 */
import { basename } from "node:path";
import {
    counts,
    extractLiterals,
    stemCounts,
    stemToken,
    tokenize,
    tokenizeRegularAndExact,
} from "./tokenize.js";

export const ASK_CHANNELS = [
    "name",
    "path",
    "sig",
    "summary",
    "literals",
    "body",
    "stem",
    "exact_ident",
];

export function emptyFieldLens() {
    return {
        name: 0,
        path: 0,
        sig: 0,
        summary: 0,
        literals: 0,
        body: 0,
        stem: 0,
        exact_ident: 0,
    };
}

export function bagLen(p) {
    let n = 0;
    if (p instanceof Map) {
        for (const c of p.values())
            n += c;
    }
    else if (Array.isArray(p)) {
        for (const [, c] of p)
            n += c;
    }
    return n;
}

function isQualifiedCompoundOwner(owner, bare) {
    return Boolean(owner &&
        !bare.includes("_") &&
        !/[A-Z]/.test(bare.slice(1)) &&
        owner !== "Command" &&
        !/^(?:module|exports|window|global|self|this)$/i.test(owner) &&
        !owner.startsWith("Socket"));
}

export function recordNodeCompoundVocab(n, compoundSymbols) {
    if (n.path) {
        const base = basename(n.path).replace(/\.[a-z0-9]+$/i, "");
        if (base.length >= 6)
            compoundSymbols.set(base.toLowerCase(), base);
    }
    if (n.kind === "file" || !n.name)
        return;
    const bare = n.name.split(/[.:#]/).pop() ?? "";
    const bareToks = tokenize(bare);
    if (bare.length >= 6 && (!bare.includes("_") || bareToks.length >= 3 || bareToks.some((t) => t.length >= 7))) {
        compoundSymbols.set(bare.toLowerCase(), bare);
        const flat = bare.replace(/^_+/, "").replaceAll("_", "").toLowerCase();
        if (flat.length >= 6 && !compoundSymbols.has(flat))
            compoundSymbols.set(flat, bare);
        const strippedPrefix = bare.replace(/^(?:_?(?:on|handle|is)_|(?:on|handle|is|get)(?=[A-Z]))/, "");
        const flatStripped = strippedPrefix.replaceAll("_", "").toLowerCase();
        if (flatStripped.length >= 6 && !compoundSymbols.has(flatStripped))
            compoundSymbols.set(flatStripped, bare);
    }
    if (isQualifiedCompoundOwner(n.owner, bare)) {
        const qualKey = `${stemToken(n.owner.toLowerCase())}${stemToken(bare.toLowerCase())}`;
        if (qualKey.length >= 8 && !compoundSymbols.has(qualKey))
            compoundSymbols.set(qualKey, `${n.owner}.${bare}`);
    }
}

export function buildChannelPostings(doc, bodyText, pathCache = null, pool = null) {
    const docPath = doc.path ?? "";
    let pathMap;
    let pathExactMap;
    if (pathCache && pathCache.path === docPath && pathCache.pathMap) {
        pathMap = pathCache.pathMap;
        pathExactMap = pathCache.pathExactMap;
    }
    else {
        pathMap = new Map();
        pathExactMap = new Map();
        tokenizeRegularAndExact(docPath, pathMap, pathExactMap);
        if (pathCache) {
            pathCache.path = docPath;
            pathCache.pathMap = pathMap;
            pathCache.pathExactMap = pathExactMap;
            pathCache.pathVocabTokens = null;
        }
    }

    let exactMap;
    let nameMap;
    let sigMap;
    let summaryMap;
    let bodyMap;
    let literalsMap;
    let stemMap;
    if (pool) {
        exactMap = pool.exact_ident;
        exactMap.clear();
        for (const [k, v] of pathExactMap)
            exactMap.set(k, v);
        nameMap = pool.name;
        nameMap.clear();
        sigMap = pool.sig;
        sigMap.clear();
        summaryMap = pool.summary;
        summaryMap.clear();
        bodyMap = pool.body;
        bodyMap.clear();
        literalsMap = pool.literals;
        literalsMap.clear();
        stemMap = pool.stem;
        stemMap.clear();
    }
    else {
        exactMap = new Map(pathExactMap);
        nameMap = new Map();
        sigMap = new Map();
        summaryMap = new Map();
        bodyMap = new Map();
        literalsMap = null;
        stemMap = null;
    }

    tokenizeRegularAndExact(doc.name ?? "", nameMap, exactMap);
    tokenizeRegularAndExact(doc.signature ?? "", sigMap, exactMap);
    tokenizeRegularAndExact(doc.summary ?? "", summaryMap, exactMap);
    tokenizeRegularAndExact(bodyText ?? "", bodyMap, exactMap);

    const litText = (doc.signature || doc.summary)
        ? `${doc.signature ?? ""} ${doc.summary ?? ""} ${bodyText ?? ""}`
        : (bodyText ?? "");
    literalsMap = counts(extractLiterals(litText), literalsMap);

    // Index ONLY `body` tokens in `stem` so path/name stems never leak into phantom body TF.
    stemMap = stemCounts(bodyMap, stemMap);

    const channels = {
        name: nameMap,
        path: pathMap,
        sig: sigMap,
        summary: summaryMap,
        literals: literalsMap,
        body: bodyMap,
        stem: stemMap,
        exact_ident: exactMap,
    };
    const fieldLens = {
        name: bagLen(nameMap),
        path: bagLen(pathMap),
        sig: bagLen(sigMap),
        summary: bagLen(summaryMap),
        literals: bagLen(literalsMap),
        body: bagLen(bodyMap),
        stem: bagLen(stemMap),
        exact_ident: bagLen(exactMap),
    };
    return { channels, fieldLens };
}

export function recordNodeVocabFromChannels(n, pathMap, nameMap, pathCache, tmpCompounds, vocabCounts) {
    if (!n || n.kind === "doc")
        return;
    const bump = (k) => vocabCounts.set(k, (vocabCounts.get(k) ?? 0) + 1);
    tmpCompounds.clear();
    recordNodeCompoundVocab(n, tmpCompounds);
    for (const [ck, cv] of tmpCompounds)
        bump(`compound\0${ck}\0${cv}`);
    let pathToks = pathCache.path === (n.path ?? "") ? pathCache.pathVocabTokens : null;
    if (!pathToks) {
        pathToks = [];
        for (const t of pathMap.keys()) {
            if (t.length >= 3)
                pathToks.push(t);
        }
        if (pathCache.path === (n.path ?? ""))
            pathCache.pathVocabTokens = pathToks;
    }
    for (let i = 0; i < pathToks.length; i++)
        bump(`path_tok\0${pathToks[i]}`);
    if (n.kind === "file")
        return;
    const seenStem = new Set();
    for (const t of nameMap.keys()) {
        if (t.length < 3)
            continue;
        bump(`name_tok\0${t}`);
        const s = stemToken(t);
        if (!seenStem.has(s)) {
            seenStem.add(s);
            bump(`name_stem\0${s}`);
        }
    }
}

const DOC_TERMS_SCRATCH = Buffer.allocUnsafe(65536);

export function encodeDocTermsBlob(channels, copy = false) {
    let pos = 0;
    let buf = DOC_TERMS_SCRATCH;
    for (let ci = 0; ci < ASK_CHANNELS.length; ci++) {
        const map = channels[ASK_CHANNELS[ci]];
        if (!map || map.size === 0)
            continue;
        for (const term of map.keys()) {
            const byteLen = Buffer.byteLength(term, "utf8");
            if (byteLen > 65535)
                continue;
            const need = pos + 3 + byteLen;
            if (need > buf.length) {
                const grown = Buffer.allocUnsafe(Math.max(buf.length * 2, need));
                buf.copy(grown, 0, 0, pos);
                buf = grown;
            }
            buf[pos++] = ci;
            buf[pos++] = (byteLen >>> 8) & 0xff;
            buf[pos++] = byteLen & 0xff;
            pos += buf.write(term, pos, byteLen, "utf8");
        }
    }
    if (!copy)
        return buf.subarray(0, pos);
    const out = new Uint8Array(pos);
    out.set(buf.subarray(0, pos));
    return out;
}

let WORKER_PACK_SCRATCH = new Uint8Array(256 * 1024);

function ensureWorkerScratchCapacity(totalBytes, needEnd) {
    if (needEnd <= WORKER_PACK_SCRATCH.length) return WORKER_PACK_SCRATCH;
    let nextCap = WORKER_PACK_SCRATCH.length;
    while (nextCap < needEnd) nextCap <<= 1;
    const grown = new Uint8Array(nextCap);
    if (totalBytes > 0) grown.set(WORKER_PACK_SCRATCH.subarray(0, totalBytes), 0);
    WORKER_PACK_SCRATCH = grown;
    return WORKER_PACK_SCRATCH;
}

function writeUInt16LETo(buf, off, val) {
    buf[off] = val & 0xff;
    buf[off + 1] = (val >>> 8) & 0xff;
}

function writeUInt32LETo(buf, off, val) {
    buf[off] = val & 0xff;
    buf[off + 1] = (val >>> 8) & 0xff;
    buf[off + 2] = (val >>> 16) & 0xff;
    buf[off + 3] = (val >>> 24) & 0xff;
}

function writeWorkerEncodedRecordPostings(rec, off, tLen, tfCount, channels, workerDict) {
    let tfPos = off + 22 + tLen;
    let writtenCount = 0;
    const useDict = Boolean(workerDict);
    for (let ci = 0; ci < ASK_CHANNELS.length; ci++) {
        const map = channels[ASK_CHANNELS[ci]];
        if (!map || map.size === 0) continue;
        const dMap = useDict ? workerDict.chMaps[ci] : null;
        for (const [term, tf] of map) {
            if (term.length > 20000 && Buffer.byteLength(term, "utf8") > 65535) continue;
            const clampedTf = tf > 65535 ? 65535 : tf;
            if (useDict) {
                let tid = dMap.get(term);
                if (tid === undefined) {
                    tid = workerDict.entries.length >>> 1;
                    workerDict.entries.push(ci, term);
                    dMap.set(term, tid);
                }
                writeUInt32LETo(rec, tfPos, tid);
                tfPos += 4;
            }
            writeUInt16LETo(rec, tfPos, clampedTf);
            tfPos += 2;
            writtenCount++;
        }
    }
    if (writtenCount !== tfCount) writeUInt32LETo(rec, off + 18, writtenCount);
    return tfPos;
}

export function encodeWorkerAskFile(nodes, vocabCounts, outOffsets = null, workerDict = null) {
    if (!Array.isArray(nodes) || nodes.length === 0) return null;
    const pathCache = { path: null, pathMap: null, pathExactMap: null, pathVocabTokens: null };
    const channelPool = {
        name: new Map(), sig: new Map(), summary: new Map(), body: new Map(),
        literals: new Map(), stem: new Map(), exact_ident: new Map(),
    };
    const tmpCompounds = new Map();
    const stride = workerDict ? 6 : 2;
    let totalBytes = 0;

    for (let i = 0; i < nodes.length; i++) {
        if (outOffsets) outOffsets.push(totalBytes);
        const n = nodes[i];
        const bodyText = typeof n.body_text === "string" ? n.body_text : "";
        const { channels, fieldLens } = buildChannelPostings(n, bodyText, pathCache, channelPool);
        if (n.kind !== "doc" && n.body_text !== undefined) n.body_text = undefined;
        if (vocabCounts) recordNodeVocabFromChannels(n, channels.path, channels.name, pathCache, tmpCompounds, vocabCounts);

        const termsBlob = encodeDocTermsBlob(channels, false);
        let tfCount = 0;
        for (let ci = 0; ci < ASK_CHANNELS.length; ci++) tfCount += channels[ASK_CHANNELS[ci]]?.size ?? 0;
        const tLen = termsBlob.byteLength;
        const rec = ensureWorkerScratchCapacity(totalBytes, totalBytes + 22 + tLen + (tfCount * stride));
        writeUInt16LETo(rec, totalBytes, fieldLens.name);
        writeUInt16LETo(rec, totalBytes + 2, fieldLens.path);
        writeUInt16LETo(rec, totalBytes + 4, fieldLens.sig);
        writeUInt16LETo(rec, totalBytes + 6, fieldLens.summary);
        writeUInt16LETo(rec, totalBytes + 8, fieldLens.literals);
        writeUInt16LETo(rec, totalBytes + 10, fieldLens.body);
        writeUInt16LETo(rec, totalBytes + 12, fieldLens.exact_ident);
        writeUInt32LETo(rec, totalBytes + 14, tLen);
        writeUInt32LETo(rec, totalBytes + 18, tfCount);
        rec.set(termsBlob, totalBytes + 22);
        totalBytes = writeWorkerEncodedRecordPostings(rec, totalBytes, tLen, tfCount, channels, workerDict);
    }
    return WORKER_PACK_SCRATCH.subarray(0, totalBytes);
}
