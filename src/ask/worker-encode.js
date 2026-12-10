/** Minimal dependency-free worker encoder for ask postings & vocab payloads. */
import { basename } from "node:path";
import { counts, extractLiterals, stemCounts, stemToken, tokenize, tokenizeRegularAndExact } from "./tokenize.js";

export const ASK_CHANNELS = ["name", "path", "sig", "summary", "literals", "body", "stem", "exact_ident"];
const HEADER_LEN_CHANNELS = ["name", "path", "sig", "summary", "literals", "body", "exact_ident"];
export const emptyFieldLens = () => ({ name: 0, path: 0, sig: 0, summary: 0, literals: 0, body: 0, stem: 0, exact_ident: 0 });

export function bagLen(p) {
    let n = 0;
    if (p instanceof Map) for (const c of p.values()) n += c;
    else if (Array.isArray(p)) for (const [, c] of p) n += c;
    return n;
}

export function recordNodeCompoundVocab(n, compoundSymbols) {
    if (n.path) {
        const base = basename(n.path).replace(/\.[a-z0-9]+$/i, "");
        if (base.length >= 6) compoundSymbols.set(base.toLowerCase(), base);
    }
    if (n.kind === "file" || !n.name) return;
    const bare = n.name.split(/[.:#]/).pop() ?? "";
    const bareToks = tokenize(bare);
    if (bare.length >= 6 && (!bare.includes("_") || bareToks.length >= 3 || bareToks.some((t) => t.length >= 7))) {
        compoundSymbols.set(bare.toLowerCase(), bare);
        for (const variant of [
            bare.replace(/^_+/, "").replaceAll("_", "").toLowerCase(),
            bare.replace(/^(?:_?(?:on|handle|is)_|(?:on|handle|is|get)(?=[A-Z]))/, "").replaceAll("_", "").toLowerCase(),
        ]) {
            if (variant.length >= 6 && !compoundSymbols.has(variant)) compoundSymbols.set(variant, bare);
        }
    }
    if (
        n.owner && !bare.includes("_") && !/[A-Z]/.test(bare.slice(1)) &&
        n.owner !== "Command" && !/^(?:module|exports|window|global|self|this)$/i.test(n.owner) && !n.owner.startsWith("Socket")
    ) {
        const qualKey = `${stemToken(n.owner.toLowerCase())}${stemToken(bare.toLowerCase())}`;
        if (qualKey.length >= 8 && !compoundSymbols.has(qualKey)) compoundSymbols.set(qualKey, `${n.owner}.${bare}`);
    }
}

export function buildChannelPostings(doc, bodyText, pathCache = null, pool = null) {
    const docPath = doc.path ?? "";
    let pathMap, pathExactMap;
    if (pathCache?.path === docPath && pathCache.pathMap) {
        ({ pathMap, pathExactMap } = pathCache);
    } else {
        pathMap = new Map();
        pathExactMap = new Map();
        tokenizeRegularAndExact(docPath, pathMap, pathExactMap);
        if (pathCache) Object.assign(pathCache, { path: docPath, pathMap, pathExactMap, pathVocabTokens: null });
    }
    const getMap = (k) => (pool ? (pool[k].clear(), pool[k]) : new Map());
    const exactMap = pool ? getMap("exact_ident") : new Map(pathExactMap);
    if (pool) for (const [k, v] of pathExactMap) exactMap.set(k, v);
    const channels = { path: pathMap, exact_ident: exactMap };
    for (const [k, text] of [["name", doc.name], ["sig", doc.signature], ["summary", doc.summary], ["body", bodyText]]) {
        tokenizeRegularAndExact(text ?? "", (channels[k] = getMap(k)), exactMap);
    }
    const litText = doc.signature || doc.summary ? `${doc.signature ?? ""} ${doc.summary ?? ""} ${bodyText ?? ""}` : (bodyText ?? "");
    channels.literals = counts(extractLiterals(litText), pool ? getMap("literals") : null);
    channels.stem = stemCounts(channels.body, pool ? getMap("stem") : null);
    const fieldLens = Object.fromEntries(ASK_CHANNELS.map((ch) => [ch, bagLen(channels[ch])]));
    return { channels, fieldLens };
}

export function recordNodeVocabFromChannels(n, pathMap, nameMap, pathCache, tmpCompounds, vocabCounts) {
    if (!n || n.kind === "doc") return;
    const bump = (k) => vocabCounts.set(k, (vocabCounts.get(k) ?? 0) + 1);
    tmpCompounds.clear();
    recordNodeCompoundVocab(n, tmpCompounds);
    for (const [ck, cv] of tmpCompounds) bump(`compound\0${ck}\0${cv}`);
    let pathToks = pathCache.path === (n.path ?? "") ? pathCache.pathVocabTokens : null;
    if (!pathToks) {
        pathToks = [...pathMap.keys()].filter((t) => t.length >= 3);
        if (pathCache.path === (n.path ?? "")) pathCache.pathVocabTokens = pathToks;
    }
    for (const t of pathToks) bump(`path_tok\0${t}`);
    if (n.kind === "file") return;
    const seenStem = new Set();
    for (const t of nameMap.keys()) {
        if (t.length < 3) continue;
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
    let pos = 0, buf = DOC_TERMS_SCRATCH;
    for (let ci = 0; ci < ASK_CHANNELS.length; ci++) {
        const map = channels[ASK_CHANNELS[ci]];
        if (!map?.size) continue;
        for (const term of map.keys()) {
            const byteLen = Buffer.byteLength(term, "utf8");
            if (byteLen > 65535) continue;
            if (pos + 3 + byteLen > buf.length) {
                const grown = Buffer.allocUnsafe(Math.max(buf.length * 2, pos + 3 + byteLen));
                buf.copy(grown, 0, 0, pos);
                buf = grown;
            }
            buf[pos++] = ci;
            buf[pos++] = (byteLen >>> 8) & 0xff;
            buf[pos++] = byteLen & 0xff;
            pos += buf.write(term, pos, byteLen, "utf8");
        }
    }
    return copy ? Uint8Array.from(buf.subarray(0, pos)) : buf.subarray(0, pos);
}

let WORKER_PACK_SCRATCH = new Uint8Array(256 * 1024);
function writeU16(b, o, v) {
    b[o] = v & 0xff;
    b[o + 1] = (v >>> 8) & 0xff;
}
function writeU32(b, o, v) {
    writeU16(b, o, v);
    writeU16(b, o + 2, v >>> 16);
}

export function encodeWorkerAskFile(nodes, vocabCounts, outOffsets = null, workerDict = null) {
    if (!Array.isArray(nodes) || !nodes.length) return null;
    const pathCache = { path: null, pathMap: null, pathExactMap: null, pathVocabTokens: null };
    const channelPool = Object.fromEntries(ASK_CHANNELS.filter((c) => c !== "path").map((c) => [c, new Map()]));
    const tmpCompounds = new Map(), stride = workerDict ? 6 : 2;
    let totalBytes = 0;
    for (const n of nodes) {
        if (outOffsets) outOffsets.push(totalBytes);
        const { channels, fieldLens } = buildChannelPostings(n, typeof n.body_text === "string" ? n.body_text : "", pathCache, channelPool);
        if (n.kind !== "doc" && n.body_text !== undefined) n.body_text = undefined;
        if (vocabCounts) recordNodeVocabFromChannels(n, channels.path, channels.name, pathCache, tmpCompounds, vocabCounts);
        const termsBlob = encodeDocTermsBlob(channels, false);
        const tfCount = ASK_CHANNELS.reduce((acc, ch) => acc + (channels[ch]?.size ?? 0), 0);
        const tLen = termsBlob.byteLength, needEnd = totalBytes + 22 + tLen + tfCount * stride;
        if (needEnd > WORKER_PACK_SCRATCH.length) {
            let cap = WORKER_PACK_SCRATCH.length;
            while (cap < needEnd) cap <<= 1;
            const grown = new Uint8Array(cap);
            if (totalBytes > 0) grown.set(WORKER_PACK_SCRATCH.subarray(0, totalBytes), 0);
            WORKER_PACK_SCRATCH = grown;
        }
        const rec = WORKER_PACK_SCRATCH;
        HEADER_LEN_CHANNELS.forEach((ch, hi) => writeU16(rec, totalBytes + hi * 2, fieldLens[ch]));
        writeU32(rec, totalBytes + 14, tLen);
        writeU32(rec, totalBytes + 18, tfCount);
        rec.set(termsBlob, totalBytes + 22);
        let tfPos = totalBytes + 22 + tLen, written = 0;
        for (let ci = 0; ci < ASK_CHANNELS.length; ci++) {
            const map = channels[ASK_CHANNELS[ci]];
            if (!map?.size) continue;
            const dMap = workerDict?.chMaps[ci];
            for (const [term, tf] of map) {
                if (term.length > 20000 && Buffer.byteLength(term, "utf8") > 65535) continue;
                if (workerDict) {
                    let tid = dMap.get(term);
                    if (tid === undefined) {
                        tid = workerDict.entries.length >>> 1;
                        workerDict.entries.push(ci, term);
                        dMap.set(term, tid);
                    }
                    writeU32(rec, tfPos, tid);
                    tfPos += 4;
                }
                writeU16(rec, tfPos, tf > 65535 ? 65535 : tf);
                tfPos += 2;
                written++;
            }
        }
        if (written !== tfCount) writeU32(rec, totalBytes + 18, written);
        totalBytes = tfPos;
    }
    return WORKER_PACK_SCRATCH.subarray(0, totalBytes);
}
