/**
 * Full and incremental SQLite BM25 posting writer (`writeAskIndex`).
 */
import { existsSync, fstatSync, openSync, readSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { isArtifactNode } from "../context/symbol-query.js";
import {
    cleanupLegacyCacheFiles, checkpointSqliteStore, createBatchInserter, getAllSqliteMeta,
    getSqliteMeta, openSqliteStore, prepareArrayStmt, prepareStmt, setSqliteMetaMany,
    sqliteStorePath, withSqliteTransaction,
} from "../storage/sqlite-store.js";
import { isFileLikeNode, tryCloseSync, tryRealpath, tryUnlinkSync } from "../util/fs.js";
import { searchBody } from "../util/id.js";
import { isNestedFixtureSubprojectPath, isTestPath } from "../util/paths.js";
import { readSourceFile } from "../util/source.js";
import { resolveSafeRepoFile, spanRange } from "../util/spans.js";
import { IN_PLACEHOLDERS_BY_SIZE, decodeDocTermsBlob, decodePostingsBlob, invalidateLocalAskCaches, padBucketArgs, pickPow2InBucket } from "./ask-cache.js";
import { loadAskMarkdownDocs, resolvePreloadedMarkdownDocs } from "./docs-md.js";
import { computeStaticPagerankArray, computeStaticPageranks } from "./static-pr.js";
import { stemToken, tokenizeRegularAndExact } from "./tokenize.js";
import { applyAskVocabDeltasTx, collectNodeVocabDeltas, inferOwnerFromNodeId, writeFullAskVocabTx } from "./vocab.js";
import { ASK_CHANNELS, buildChannelPostings, emptyFieldLens, recordNodeVocabFromChannels } from "./worker-encode.js";

const ASK_DOCS_BATCH_PREFIX = "INSERT INTO ask_docs(doc_id, node_id, path, kind, name, span, signature, summary, exported, len_name, len_path, len_sig, len_summary, len_literals, len_body, len_exact, pagerank, terms_blob)";
const ASK_DOC_INSERT_SQL = `${ASK_DOCS_BATCH_PREFIX} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const STALE_DOC_COLS = "SELECT doc_id, node_id, path, kind, name, pagerank, len_name, len_path, len_sig, len_summary, len_literals, len_body, len_exact FROM ask_docs";
const TERMS_BLOB_MAGIC = Buffer.from([0x54, 0x42, 0x5a, 0x01]);
const TERMS_BLOB_MASK_MAGIC = Buffer.from([0x54, 0x42, 0x5a, 0x02]);
const EMPTY_TERMS_BLOB = Buffer.from([0x54, 0x42, 0x4d, 0x02]);
const FIXTURE_SEGMENT_RE = /(?:^|\/)(?:fixtures?|__fixtures__|testdata)\//i;
const PATH_CHANNEL_IDX = ASK_CHANNELS.indexOf("path");
const STEM_CHANNEL_IDX = ASK_CHANNELS.indexOf("stem");
const BODY_CHANNEL_IDX = ASK_CHANNELS.indexOf("body");
const MAX_BODY_TERMS_PER_DOC = 20;
const MAX_TERMS_BLOB_INFLATE_BYTES = 4 * 1024 * 1024;
const MASK_TERMS_DEFLATE_MIN_BYTES = 1024;
let maskEncodeScratch = Buffer.allocUnsafe(16384);
const sharedPreTermMasks = new Map();
const sharedPreCoveredStems = new Set();

const isAskFixtureNode = (n) => typeof n?.path === "string" && Boolean(n.path) && (isNestedFixtureSubprojectPath(n.path) || FIXTURE_SEGMENT_RE.test(n.path.replace(/\\/g, "/")));
const isTestOrBenchPath = (p) => Boolean(p && (isTestPath(p) || /^bench\//i.test(String(p).replace(/\\/g, "/"))));
const compactAskTextField = (v) => (typeof v === "string" && v ? (v.replace(/\s+/g, " ").trim() || null) : null);

function selectTopBodyTerms(bodyMap, maxTerms = MAX_BODY_TERMS_PER_DOC) {
    if (!bodyMap || bodyMap.size <= maxTerms) return bodyMap;
    return new Map([...bodyMap.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || (a[0] < b[0] ? -1 : 1)).slice(0, maxTerms));
}

function shouldKeepAskPostingTerm(ch, term, nodePath = "", isChildCoveredFile = false) {
    if (!term || (isChildCoveredFile && (ch === "body" || ch === "stem" || ch === "literals"))) return false;
    if (ch === "literals") return !isTestOrBenchPath(nodePath) && term.length >= 4 && term.length <= 20 && /^[a-z0-9_.-]+$/i.test(term) && /[a-z_]/i.test(term);
    if (ch === "body" || ch === "stem") return term.length >= 3 && term.length <= 32 && !isTestOrBenchPath(nodePath);
    return true;
}

function ensureMaskScratch(need, pos) {
    if (need <= maskEncodeScratch.length) return maskEncodeScratch;
    let cap = maskEncodeScratch.length;
    while (cap < need) cap <<= 1;
    const next = Buffer.allocUnsafe(cap);
    next.set(maskEncodeScratch.subarray(0, pos), 0);
    return (maskEncodeScratch = next);
}

function finalizeMaskBlob(buf, pos, arena = null) {
    const rawLen = pos - 4;
    if (rawLen === 0) return EMPTY_TERMS_BLOB;
    if (rawLen < MASK_TERMS_DEFLATE_MIN_BYTES) {
        buf[0] = 0x54; buf[1] = 0x42; buf[2] = 0x4d; buf[3] = 0x02;
        if (arena && pos <= arena.buf.length) {
            if (arena.off + pos > arena.buf.length) arena.flush();
            const start = arena.off;
            buf.copy(arena.buf, start, 0, pos);
            arena.off = start + pos;
            return arena.buf.subarray(start, arena.off);
        }
        const out = Buffer.allocUnsafe(pos);
        buf.copy(out, 0, 0, pos);
        return out;
    }
    const deflated = deflateRawSync(buf.subarray(4, pos), { level: 1 });
    if (deflated.length + 4 < rawLen) {
        const out = Buffer.allocUnsafe(4 + deflated.length);
        TERMS_BLOB_MASK_MAGIC.copy(out, 0);
        deflated.copy(out, 4);
        return out;
    }
    buf[0] = 0x54; buf[1] = 0x42; buf[2] = 0x4d; buf[3] = 0x02;
    const out = Buffer.allocUnsafe(pos);
    buf.copy(out, 0, 0, pos);
    return out;
}

function encodeMaskTermsMap(termMasks, arena = null) {
    if (!termMasks.size) return EMPTY_TERMS_BLOB;
    let buf = maskEncodeScratch, pos = 4;
    for (const [term, mask] of termMasks) {
        buf = ensureMaskScratch(pos + term.length * 3 + 3, pos);
        const byteLen = buf.write(term, pos + 3, "utf8");
        if (byteLen > 65535) continue;
        buf[pos] = mask; buf[pos + 1] = (byteLen >>> 8) & 0xff; buf[pos + 2] = byteLen & 0xff;
        pos += 3 + byteLen;
    }
    return finalizeMaskBlob(buf, pos, arena);
}

function encodeChunkTermMasksFast(l2g, touchedCount, arena) {
    if (touchedCount === 0) return EMPTY_TERMS_BLOB;
    const { _docMask: docMask, _docCoveredStem: docCoveredStem, _docEpoch: docEpoch, _docTouched: docTouched, _uTermBytes: uTermBytes } = l2g;
    let buf = maskEncodeScratch, pos = 4;
    const stemBit = 1 << STEM_CHANNEL_IDX;
    for (let i = 0; i < touchedCount; i++) {
        const uid = docTouched[i];
        let mask = docMask[uid];
        docMask[uid] = 0;
        if ((mask & stemBit) && docCoveredStem[uid] === docEpoch) { mask &= ~stemBit; if (!mask) continue; }
        const tb = uTermBytes[uid], byteLen = tb.length;
        if (byteLen > 65535) continue;
        buf = ensureMaskScratch(pos + 3 + byteLen, pos);
        buf[pos] = mask; buf[pos + 1] = (byteLen >>> 8) & 0xff; buf[pos + 2] = byteLen & 0xff;
        tb.copy(buf, pos + 3);
        pos += 3 + byteLen;
    }
    return finalizeMaskBlob(buf, pos, arena);
}

function compressChannelsToTermsBlob(channels, nodePath = "", isChildCoveredFile = false, bodyCap = MAX_BODY_TERMS_PER_DOC) {
    const termMasks = new Map();
    const coveredStems = new Set();
    const cappedBody = selectTopBodyTerms(channels.body, bodyCap);
    const cappedStem = selectTopBodyTerms(channels.stem, bodyCap);
    for (let ci = 0; ci < ASK_CHANNELS.length; ci++) {
        if (ci === PATH_CHANNEL_IDX) continue;
        const ch = ASK_CHANNELS[ci];
        const map = ch === "body" ? cappedBody : ch === "stem" ? cappedStem : channels[ch];
        if (!map?.size) continue;
        const bit = 1 << ci;
        for (const term of map.keys()) {
            if (!shouldKeepAskPostingTerm(ch, term, nodePath, isChildCoveredFile)) continue;
            if (ci === BODY_CHANNEL_IDX) {
                termMasks.set(term, (termMasks.get(term) ?? 0) | bit);
                coveredStems.add(stemToken(term));
            } else if (ci === STEM_CHANNEL_IDX) {
                if (!coveredStems.has(term)) termMasks.set(term, (termMasks.get(term) ?? 0) | bit);
            } else {
                termMasks.set(term, (termMasks.get(term) ?? 0) | bit);
            }
        }
    }
    return encodeMaskTermsMap(termMasks);
}

function decodeMaskTermsBuffer(raw, rowPath) {
    const out = [];
    for (let pos = 0; pos + 3 <= raw.length;) {
        const mask = raw[pos++], len = (raw[pos++] << 8) | raw[pos++];
        if (pos + len > raw.length) break;
        const term = raw.toString("utf8", pos, pos + len);
        pos += len;
        for (let ci = 0; ci < ASK_CHANNELS.length; ci++) {
            if (mask & (1 << ci)) {
                out.push([ASK_CHANNELS[ci], term]);
                if (ci === BODY_CHANNEL_IDX) out.push(["stem", stemToken(term)]);
            }
        }
    }
    if (rowPath) {
        const pathMap = new Map(), exactMap = new Map();
        tokenizeRegularAndExact(rowPath, pathMap, exactMap);
        for (const t of pathMap.keys()) out.push(["path", t]);
        for (const t of exactMap.keys()) out.push(["exact_ident", t]);
    }
    return out;
}

function decodeStoredDocTermsBlob(blob, rowPath = "") {
    if (!blob || blob.byteLength < 3) return [];
    const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
    if (buf.length >= 4 && buf[0] === 0x54 && buf[1] === 0x42) {
        if (buf[2] === 0x5a && buf[3] === 0x02) return decodeMaskTermsBuffer(inflateRawSync(buf.subarray(4), { maxOutputLength: MAX_TERMS_BLOB_INFLATE_BYTES }), rowPath);
        if (buf[2] === 0x4d && buf[3] === 0x02) return decodeMaskTermsBuffer(buf.subarray(4), rowPath);
        if (buf[2] === TERMS_BLOB_MAGIC[2] && buf[3] === TERMS_BLOB_MAGIC[3]) return decodeDocTermsBlob(inflateRawSync(buf.subarray(4), { maxOutputLength: MAX_TERMS_BLOB_INFLATE_BYTES }));
    }
    return decodeDocTermsBlob(buf);
}

function inferRepoRoot(outDir, opts) {
    if (opts?.root) return resolve(opts.root);
    const absOut = resolve(outDir);
    if (basename(absOut) === "plexer") return dirname(absOut);
    return (existsSync(join(absOut, "README.md")) || existsSync(join(absOut, "docs")) || existsSync(join(absOut, ".git"))) ? absOut : null;
}

function resolveBodyTextForNode(n, repoRoot, fileLineCache) {
    if (typeof n.body_text === "string") return n.body_text;
    if (!repoRoot || !n.path || !n.span) return "";
    let lines = fileLineCache.get(n.path);
    if (lines === undefined) {
        let text = null;
        const absRoot = fileLineCache._absRoot ?? (fileLineCache._absRoot = resolve(repoRoot));
        const realRoot = fileLineCache._realRoot ?? (fileLineCache._realRoot = tryRealpath(absRoot) ?? absRoot);
        const safe = resolveSafeRepoFile(absRoot, realRoot, n.path);
        if (safe) {
            try {
                text = readSourceFile(safe.realFile, safe.stat);
            } catch (err) {
                if (!(err && typeof err === "object" && "code" in err)) throw err;
            }
        }
        lines = text ? text.split(/\r?\n/) : null;
        if (fileLineCache.size >= 4) fileLineCache.delete(fileLineCache.keys().next().value);
        fileLineCache.set(n.path, lines);
    }
    const range = lines ? spanRange(n.span) : null;
    if (!range) return "";
    const slice = lines.slice(Math.max(0, range.start - 1), Math.min(lines.length, range.end)).join("\n");
    const testOrBench = isTestOrBenchPath(n.path);
    return searchBody(slice, isFileLikeNode(n) ? (testOrBench ? 1500 : 6000) : (testOrBench ? 2500 : 5000));
}

function computeAvgLensAndDfSql(store) {
    const r = prepareStmt(store, "SELECT COUNT(*) AS cnt, COALESCE(SUM(len_name),0) AS s_name, COALESCE(SUM(len_path),0) AS s_path, COALESCE(SUM(len_sig),0) AS s_sig, COALESCE(SUM(len_summary),0) AS s_summary, COALESCE(SUM(len_literals),0) AS s_literals, COALESCE(SUM(len_body),0) AS s_body, COALESCE(SUM(len_exact),0) AS s_exact FROM ask_docs").get();
    const docCount = Number(r?.cnt ?? 0);
    const sums = { name: Number(r?.s_name ?? 0), path: Number(r?.s_path ?? 0), sig: Number(r?.s_sig ?? 0), summary: Number(r?.s_summary ?? 0), literals: Number(r?.s_literals ?? 0), body: Number(r?.s_body ?? 0), stem: Number(r?.s_body ?? 0), exact_ident: Number(r?.s_exact ?? 0) };
    const avgLens = emptyFieldLens();
    if (docCount > 0) for (const ch of ASK_CHANNELS) avgLens[ch] = sums[ch] / docCount;
    return { docCount, avgLens, sums };
}

function normalizeWriteOpts(arg) {
    if (!arg) return {};
    if (arg instanceof Set || Array.isArray(arg)) return { dirtyPaths: new Set(arg) };
    if (typeof arg === "object") return ("version" in arg && Array.isArray(arg.docs)) ? { prior: arg } : arg;
    return {};
}

function pushDocRow(target, docId, n, lName, lPath, lSig, lSummary, lLiterals, lBody, lExact, pr, blob) {
    const args = [docId, n.id, n.path ?? "", n.kind ?? "unknown", n.name ?? "", n.span ?? "L1-L1", compactAskTextField(n.signature), compactAskTextField(n.summary), n.exported ? 1 : 0, lName, lPath, lSig, lSummary, lLiterals, lBody, lExact, pr, blob];
    if (typeof target.push === "function") target.push(...args);
    else target.run(...args);
}

function createSlabPostingTable() {
    const SLAB_SHIFT = 16, SLAB_SIZE = 1 << SLAB_SHIFT, SLAB_MASK = SLAB_SIZE - 1;
    const slabDoc = [new Int32Array(SLAB_SIZE)], slabTf = [new Uint16Array(SLAB_SIZE)], slabPrev = [new Int32Array(SLAB_SIZE)];
    let nextPosting = 0, termCount = 0, termCap = 16384;
    let head = new Int32Array(termCap).fill(-1), dfArr = new Int32Array(termCap);
    const termToTid = ASK_CHANNELS.map(() => new Map());
    const getOrAddTid = (ci, term) => {
        const tMap = termToTid[ci];
        let tid = tMap.get(term);
        if (tid === undefined) {
            tid = termCount++;
            if (tid >= termCap) {
                termCap <<= 1;
                const nh = new Int32Array(termCap).fill(-1); nh.set(head); head = nh;
                const nd = new Int32Array(termCap); nd.set(dfArr); dfArr = nd;
            }
            tMap.set(term, tid);
        }
        return tid;
    };
    const pushTidPosting = (tid, docId, tf) => {
        const pIdx = nextPosting++, sIdx = pIdx >>> SLAB_SHIFT;
        if (sIdx >= slabDoc.length) { slabDoc.push(new Int32Array(SLAB_SIZE)); slabTf.push(new Uint16Array(SLAB_SIZE)); slabPrev.push(new Int32Array(SLAB_SIZE)); }
        const off = pIdx & SLAB_MASK;
        slabDoc[sIdx][off] = docId; slabTf[sIdx][off] = tf > 65535 ? 65535 : tf; slabPrev[sIdx][off] = head[tid];
        head[tid] = pIdx; dfArr[tid]++;
    };
    return {
        SLAB_SHIFT, SLAB_MASK, slabDoc, slabTf, slabPrev, termToTid,
        getHead: () => head, getDfArr: () => dfArr, getOrAddTid, pushTidPosting,
        pushTermPosting: (ci, term, docId, tf) => pushTidPosting(getOrAddTid(ci, term), docId, tf),
        release: () => { slabDoc.length = slabTf.length = slabPrev.length = 0; head = dfArr = null; termToTid.fill(null); },
    };
}

function readAskChunkFileSlice(fp, sharedChunkBuf) {
    let fd = -1, nextShared = sharedChunkBuf, chunkBuf = null;
    try {
        fd = openSync(fp, "r");
        const byteLen = Number(fstatSync(fd).size);
        if (byteLen > 0) {
            if (byteLen > nextShared.length) nextShared = Buffer.allocUnsafe(byteLen);
            let off = 0;
            while (off < byteLen) { const n = readSync(fd, nextShared, off, byteLen - off, off); if (n <= 0) break; off += n; }
            chunkBuf = nextShared.subarray(0, off);
        }
    } finally { tryCloseSync(fd); tryUnlinkSync(fp); }
    return { chunkBuf, nextShared };
}

function filterAskCodeNodes(nodes, includeFixtures, alreadySorted) {
    if (!Array.isArray(nodes) || !nodes.length) return [];
    const fixtureByPath = includeFixtures ? null : new Map();
    const out = [];
    for (const n of nodes) {
        if (!n || isArtifactNode(n)) continue;
        if (fixtureByPath && typeof n.path === "string" && n.path) {
            let isFix = fixtureByPath.get(n.path);
            if (isFix === undefined) fixtureByPath.set(n.path, (isFix = isAskFixtureNode(n)));
            if (isFix) continue;
        }
        out.push(n);
    }
    return alreadySorted ? out : out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function emitPreEncodedAskDoc(docBatch, slabs, lensSums, docId, n, pr, buf, off, localToGlobal = null, filesWithChildren = null, docBlobArena = null) {
    const lName = buf[off] | (buf[off + 1] << 8), lPath = buf[off + 2] | (buf[off + 3] << 8);
    const lSig = buf[off + 4] | (buf[off + 5] << 8), lSummary = buf[off + 6] | (buf[off + 7] << 8);
    const lLiterals = buf[off + 8] | (buf[off + 9] << 8), lBody = buf[off + 10] | (buf[off + 11] << 8), lExact = buf[off + 12] | (buf[off + 13] << 8);
    const tLen = (buf[off + 14] | (buf[off + 15] << 8) | (buf[off + 16] << 16) | (buf[off + 17] << 24)) >>> 0;
    const tfCount = (buf[off + 18] | (buf[off + 19] << 8) | (buf[off + 20] << 16) | (buf[off + 21] << 24)) >>> 0;
    const termsStart = off + 22, termsEnd = termsStart + tLen;
    const isChildCoveredFile = Boolean(n.kind === "file" && filesWithChildren?.has(n.path));
    const skipBodyLit = isChildCoveredFile || isTestOrBenchPath(n.path ?? "");
    const effLiterals = skipBodyLit ? 0 : lLiterals;
    const effBody = skipBodyLit ? 0 : lBody;
    const bodyCap = n.kind === "doc" ? 100 : MAX_BODY_TERMS_PER_DOC;
    lensSums.name += lName; lensSums.path += lPath; lensSums.sig += lSig; lensSums.summary += lSummary;
    lensSums.literals += effLiterals; lensSums.body += effBody; lensSums.stem += effBody; lensSums.exact_ident += lExact;
    let bodySeen = 0, stemSeen = 0, termsBlob;
    if (localToGlobal) {
        const { _chanKind: chanKindArr, _lTidBit: lTidBit, _lTidToUTerm: lTidToUTerm, _lTidStemUTerm: lTidStemUTerm, _docMask: docMask, _docCoveredStem: docCoveredStem, _docTouched: docTouched } = localToGlobal;
        const docEpoch = ++localToGlobal._docEpoch;
        let touchedCount = 0;
        for (let k = 0, tp = termsEnd; k < tfCount; k++, tp += 6) {
            const lTid = (buf[tp] | (buf[tp + 1] << 8) | (buf[tp + 2] << 16) | (buf[tp + 3] << 24)) >>> 0;
            const gTid = localToGlobal[lTid];
            if (gTid < 0) continue;
            const ck = chanKindArr ? chanKindArr[lTid] : 0;
            if ((skipBodyLit && ck !== 0) || (ck === 1 && ++bodySeen > bodyCap) || (ck === 2 && ++stemSeen > bodyCap)) continue;
            slabs.pushTidPosting(gTid, docId, buf[tp + 4] | (buf[tp + 5] << 8));
            const bit = lTidBit?.[lTid];
            if (bit) {
                const uid = lTidToUTerm[lTid];
                if (docMask[uid] === 0) docTouched[touchedCount++] = uid;
                docMask[uid] |= bit;
                const sUid = lTidStemUTerm[lTid];
                if (sUid >= 0) docCoveredStem[sUid] = docEpoch;
            }
        }
        termsBlob = lTidBit ? encodeChunkTermMasksFast(localToGlobal, touchedCount, docBlobArena) : EMPTY_TERMS_BLOB;
    } else {
        sharedPreTermMasks.clear(); sharedPreCoveredStems.clear();
        for (let p = termsStart, tfOff = termsEnd; p + 3 <= termsEnd; tfOff += 2) {
            const ci = buf[p++], len = (buf[p++] << 8) | buf[p++];
            const term = buf.toString("utf8", p, p + len);
            p += len;
            const ch = ASK_CHANNELS[ci];
            if (!shouldKeepAskPostingTerm(ch, term, n.path ?? "", isChildCoveredFile)) continue;
            if ((ch === "body" && ++bodySeen > bodyCap) || (ch === "stem" && ++stemSeen > bodyCap)) continue;
            slabs.pushTermPosting(ci, term, docId, buf[tfOff] | (buf[tfOff + 1] << 8));
            if (ci === BODY_CHANNEL_IDX) { sharedPreTermMasks.set(term, (sharedPreTermMasks.get(term) ?? 0) | (1 << ci)); sharedPreCoveredStems.add(stemToken(term)); }
            else if (ci !== PATH_CHANNEL_IDX && !(ci === STEM_CHANNEL_IDX && sharedPreCoveredStems.has(term))) { sharedPreTermMasks.set(term, (sharedPreTermMasks.get(term) ?? 0) | (1 << ci)); }
        }
        termsBlob = encodeMaskTermsMap(sharedPreTermMasks, docBlobArena);
    }
    pushDocRow(docBatch, docId, n, lName, lPath, lSig, lSummary, effLiterals, effBody, lExact, pr, termsBlob);
}

function flushFullAskSlabPostings(store, slabs) {
    const blobArena = new Uint8Array(512 * 1024);
    const arenaWords = new Int32Array(blobArena.buffer);
    let blobArenaOff = 0;
    const termBatch = createBatchInserter(store, "INSERT INTO ask_term_postings(channel, term, df, postings)", 4, 2000, () => { blobArenaOff = 0; });
    const head = slabs.getHead(), dfArr = slabs.getDfArr();
    const channelOrder = Array.from({ length: ASK_CHANNELS.length }, (_, i) => i).sort((a, b) => (ASK_CHANNELS[a] < ASK_CHANNELS[b] ? -1 : ASK_CHANNELS[a] > ASK_CHANNELS[b] ? 1 : 0));
    for (const ci of channelOrder) {
        const ch = ASK_CHANNELS[ci], tMap = slabs.termToTid[ci];
        for (const term of [...tMap.keys()].sort()) {
            const tid = tMap.get(term), df = dfArr[tid];
            if (df <= 0) continue;
            const byteLen = df * 8;
            const pooled = byteLen <= blobArena.length;
            if (pooled && blobArenaOff + byteLen > blobArena.length) termBatch.flush();
            const packBuf = pooled ? arenaWords : new Int32Array(df * 2);
            const start = pooled ? blobArenaOff : 0;
            let p = head[tid];
            for (let w = (start + byteLen) / 4 - 2; w >= start / 4; w -= 2) {
                if (p < 0) throw new Error("Posting list shorter than its document frequency");
                const sIdx = p >>> slabs.SLAB_SHIFT, off = p & slabs.SLAB_MASK;
                packBuf[w] = slabs.slabDoc[sIdx][off]; packBuf[w + 1] = slabs.slabTf[sIdx][off]; p = slabs.slabPrev[sIdx][off];
            }
            if (p !== -1) throw new Error("Invalid posting list tail");
            if (pooled) blobArenaOff += byteLen;
            termBatch.push(ch, term, df, new Uint8Array(packBuf.buffer, start, byteLen));
        }
        slabs.termToTid[ci] = null;
    }
    termBatch.flush();
    slabs.slabDoc.length = slabs.slabTf.length = slabs.slabPrev.length = 0;
}

function buildChunkLocalToGlobal(rawDict, slabs) {
    if (!Array.isArray(rawDict) || !rawDict.length) return null;
    const dictCount = rawDict.length >>> 1;
    const localToGlobal = new Int32Array(dictCount), chanKind = new Uint8Array(dictCount);
    const lTidBit = new Uint8Array(dictCount), lTidToUTerm = new Int32Array(dictCount), lTidStemUTerm = new Int32Array(dictCount).fill(-1);
    const uTermIdByStr = new Map(), uTermBytes = [], bodyIndices = [];
    for (let k = 0; k < dictCount; k++) {
        const ci = rawDict[k << 1], ch = ASK_CHANNELS[ci], term = rawDict[(k << 1) + 1];
        if (ch === "body") chanKind[k] = 1; else if (ch === "stem") chanKind[k] = 2; else if (ch === "literals") chanKind[k] = 3;
        const gTid = shouldKeepAskPostingTerm(ch, term, "") ? slabs.getOrAddTid(ci, term) : -1;
        localToGlobal[k] = gTid;
        if (gTid >= 0 && ci !== PATH_CHANNEL_IDX) {
            lTidBit[k] = 1 << ci;
            let uid = uTermIdByStr.get(term);
            if (uid === undefined) { uid = uTermBytes.length; uTermIdByStr.set(term, uid); uTermBytes.push(Buffer.from(term, "utf8")); }
            lTidToUTerm[k] = uid;
            if (ci === BODY_CHANNEL_IDX) bodyIndices.push(k);
        }
    }
    for (const k of bodyIndices) { const sUid = uTermIdByStr.get(stemToken(rawDict[(k << 1) + 1])); if (sUid !== undefined) lTidStemUTerm[k] = sUid; }
    const uCount = uTermBytes.length;
    return Object.assign(localToGlobal, { _chanKind: chanKind, _lTidBit: lTidBit, _lTidToUTerm: lTidToUTerm, _lTidStemUTerm: lTidStemUTerm, _uTermBytes: uTermBytes, _docMask: new Uint8Array(uCount), _docCoveredStem: new Int32Array(uCount), _docTouched: new Int32Array(uCount), _docEpoch: 0 });
}

function writeFullAskIndexTx(store, codeNodes, mdNodes, pageranks, repoRoot, fileLineCache, docsDigest, askNodeMeta = null, workerVocabCounts = null) {
    const ex = store.db.prepare("SELECT EXISTS(SELECT 1 FROM ask_docs) AS d, EXISTS(SELECT 1 FROM ask_term_postings) AS t, EXISTS(SELECT 1 FROM ask_vocab) AS v").get();
    if (ex?.d || ex?.t || ex?.v) {
        store.db.exec("DROP INDEX IF EXISTS idx_ask_postings_doc; DROP INDEX IF EXISTS idx_ask_docs_path; DELETE FROM ask_df; DELETE FROM ask_postings; DELETE FROM ask_term_postings; DELETE FROM ask_docs; DELETE FROM ask_vocab;");
    }
    const allDocs = mdNodes.length > 0 ? [...codeNodes, ...mdNodes] : codeNodes;
    const docBlobArena = { buf: Buffer.allocUnsafe(512 * 1024), off: 0, flush: null };
    const docBatch = createBatchInserter(store, ASK_DOCS_BATCH_PREFIX, 18, 450, () => { docBlobArena.off = 0; });
    docBlobArena.flush = () => docBatch.flush();
    const chunkFiles = Array.isArray(askNodeMeta?.chunkFiles) && askNodeMeta.chunkFiles.length > 0 ? askNodeMeta.chunkFiles : null;
    const slabs = createSlabPostingTable(), lensSums = emptyFieldLens(), vocabCounts = new Map();
    if (Array.isArray(workerVocabCounts)) {
        for (const counts of workerVocabCounts) {
            if (!(counts instanceof Map) && !Array.isArray(counts)) continue;
            for (const [k, cnt] of counts) vocabCounts.set(k, (vocabCounts.get(k) ?? 0) + cnt);
        }
    }
    const filesWithChildren = new Set();
    for (const n of allDocs) if (n?.path && n.kind !== "file" && n.kind !== "doc" && !isFileLikeNode(n)) filesWithChildren.add(n.path);
    const pathCache = { path: null, pathMap: null, pathExactMap: null, pathVocabTokens: null };
    const tmpCompounds = new Map();
    const channelPool = { name: new Map(), sig: new Map(), summary: new Map(), body: new Map(), literals: new Map(), stem: new Map(), exact_ident: new Map() };
    const prIsArr = pageranks instanceof Float64Array;
    const nodePr = (n, i) => (n.kind === "doc" ? 0 : prIsArr ? pageranks[i] : (pageranks?.get(n.id) ?? 0));
    const emitFallback = (docId, n, pr) => {
        const bodyText = n.kind === "doc" ? (n.body_text ?? "") : resolveBodyTextForNode(n, repoRoot, fileLineCache);
        const { channels, fieldLens } = buildChannelPostings(n, bodyText, pathCache, channelPool);
        if (n.kind !== "doc" && n.body_text !== undefined) n.body_text = undefined;
        recordNodeVocabFromChannels(n, channels.path, channels.name, pathCache, tmpCompounds, vocabCounts);
        const isChildCovered = Boolean(n.kind === "file" && filesWithChildren.has(n.path));
        const skipBodyLit = isChildCovered || isTestOrBenchPath(n.path ?? "");
        const effLiterals = skipBodyLit ? 0 : fieldLens.literals;
        const effBody = skipBodyLit ? 0 : fieldLens.body;
        const bodyCap = n.kind === "doc" ? 100 : MAX_BODY_TERMS_PER_DOC;
        const cappedBody = selectTopBodyTerms(channels.body, bodyCap), cappedStem = selectTopBodyTerms(channels.stem, bodyCap);
        pushDocRow(docBatch, docId, n, fieldLens.name, fieldLens.path, fieldLens.sig, fieldLens.summary, effLiterals, effBody, fieldLens.exact_ident, pr, compressChannelsToTermsBlob(channels, n.path ?? "", isChildCovered, bodyCap));
        for (let ci = 0; ci < ASK_CHANNELS.length; ci++) {
            const ch = ASK_CHANNELS[ci];
            lensSums[ch] += (ch === "literals" ? effLiterals : (ch === "body" || ch === "stem") ? effBody : fieldLens[ch]);
            for (const [term, tf] of (ch === "body" ? cappedBody : ch === "stem" ? cappedStem : channels[ch])) {
                if (shouldKeepAskPostingTerm(ch, term, n.path ?? "", isChildCovered)) slabs.pushTermPosting(ci, term, docId, tf);
            }
        }
    };
    const emitBucket = (indices, chunkBuf, l2g, startDocId) => {
        let nextId = startDocId;
        for (const i of indices) {
            const n = allDocs[i], pre = askNodeMeta?.get(n) ?? null;
            if (chunkBuf && pre) emitPreEncodedAskDoc(docBatch, slabs, lensSums, nextId++, n, nodePr(n, i), chunkBuf, pre.off, l2g, filesWithChildren, docBlobArena);
            else if (!chunkBuf && pre?.buf) emitPreEncodedAskDoc(docBatch, slabs, lensSums, nextId++, n, nodePr(n, i), pre.buf, pre.off, null, filesWithChildren, docBlobArena);
            else emitFallback(nextId++, n, nodePr(n, i));
        }
        return nextId;
    };
    if (!chunkFiles) {
        emitBucket(Array.from({ length: allDocs.length }, (_, i) => i), null, null, 1);
    } else {
        const chunkBuckets = Array.from({ length: chunkFiles.length }, () => []), fallbackIndices = [];
        for (let i = 0; i < allDocs.length; i++) {
            const pre = askNodeMeta?.get(allDocs[i]);
            if (pre && pre.fi >= 0 && pre.fi < chunkFiles.length) chunkBuckets[pre.fi].push(i);
            else fallbackIndices.push(i);
        }
        const chunkTermDicts = askNodeMeta?.chunkTermDicts ?? null;
        let nextDocId = 1, sharedChunkBuf = Buffer.allocUnsafe(1024 * 1024);
        for (let fi = 0; fi < chunkFiles.length; fi++) {
            const sliceRes = chunkFiles[fi] ? readAskChunkFileSlice(chunkFiles[fi], sharedChunkBuf) : { chunkBuf: null, nextShared: sharedChunkBuf };
            sharedChunkBuf = sliceRes.nextShared;
            const l2g = chunkTermDicts ? buildChunkLocalToGlobal(chunkTermDicts[fi], slabs) : null;
            if (chunkTermDicts) chunkTermDicts[fi] = null;
            nextDocId = emitBucket(chunkBuckets[fi], sliceRes.chunkBuf, l2g, nextDocId);
            docBatch.flush();
            chunkBuckets[fi] = null;
        }
        chunkFiles.length = 0;
        emitBucket(fallbackIndices, null, null, nextDocId);
    }
    docBatch.flush();
    askNodeMeta?.clear?.();
    flushFullAskSlabPostings(store, slabs);
    slabs.release();
    const vocabBatch = createBatchInserter(store, "INSERT INTO ask_vocab(kind, token, df)", 3, 2500);
    for (const k of [...vocabCounts.keys()].sort()) {
        const df = vocabCounts.get(k);
        if (df > 0) { const nul = k.indexOf("\0"); vocabBatch.push(k.slice(0, nul), k.slice(nul + 1), df); }
    }
    vocabBatch.flush();
    store.db.exec("CREATE INDEX IF NOT EXISTS idx_ask_docs_path ON ask_docs(path);");
    const docCount = allDocs.length, avgLens = emptyFieldLens();
    if (docCount > 0) for (const ch of ASK_CHANNELS) avgLens[ch] = lensSums[ch] / docCount;
    setSqliteMetaMany(store, { doc_count: String(docCount), avg_lens_json: JSON.stringify(avgLens), lens_sums_json: JSON.stringify(lensSums), vocab_ready: "1", postings_packed: "1", docs_hash: docsDigest });
}

function collectIncrementalAskStaleDocs(store, codeNodes, touchedPaths, explicitDeletedPaths, docsUnchanged) {
    const maxDocId = Number(prepareStmt(store, "SELECT MAX(doc_id) AS m FROM ask_docs").get()?.m ?? 0);
    const staleRows = [], oldPrByNodeId = new Map(), seenStaleId = new Set();
    const markRowStale = (r) => {
        if (seenStaleId.has(r.doc_id)) return;
        seenStaleId.add(r.doc_id); staleRows.push(r);
        if (r.kind !== "doc") oldPrByNodeId.set(r.node_id, Number(r.pagerank ?? 0));
    };
    if (explicitDeletedPaths !== null) {
        const list = [...touchedPaths];
        for (let off = 0; off < list.length; off += 256) {
            const sub = list.slice(off, off + 256), bucket = pickPow2InBucket(sub.length);
            for (const r of prepareStmt(store, `${STALE_DOC_COLS} WHERE path IN (${IN_PLACEHOLDERS_BY_SIZE.get(bucket)})`).all(...padBucketArgs(sub, bucket))) {
                if (r.kind !== "doc") markRowStale(r);
            }
        }
        if (!docsUnchanged) for (const r of prepareStmt(store, `${STALE_DOC_COLS} WHERE kind = 'doc'`).all()) markRowStale(r);
        return { existingDocRows: null, maxDocId, staleRows, oldPrByNodeId };
    }
    const existingDocRows = prepareStmt(store, STALE_DOC_COLS).all();
    const existingNodeIds = new Set(), codePathSet = new Set(codeNodes.map((n) => n.path).filter(Boolean));
    const codeNodeIdSet = new Set(codeNodes.map((n) => n.id).filter(Boolean)), rowsByPath = new Map();
    for (const r of existingDocRows) {
        existingNodeIds.add(r.node_id);
        if (r.kind === "doc") { if (!docsUnchanged) markRowStale(r); continue; }
        const vanished = !codePathSet.has(r.path);
        if (touchedPaths.has(r.path) || vanished || !codeNodeIdSet.has(r.node_id)) {
            markRowStale(r);
            if (!vanished && !touchedPaths.has(r.path)) {
                touchedPaths.add(r.path);
                for (const prRow of rowsByPath.get(r.path) ?? []) markRowStale(prRow);
                rowsByPath.delete(r.path);
            }
            continue;
        }
        let arr = rowsByPath.get(r.path); if (!arr) rowsByPath.set(r.path, (arr = [])); arr.push(r);
    }
    for (const n of codeNodes) {
        if (touchedPaths.has(n.path) || existingNodeIds.has(n.id)) continue;
        touchedPaths.add(n.path);
        for (const prRow of rowsByPath.get(n.path) ?? []) markRowStale(prRow);
        rowsByPath.delete(n.path);
    }
    return { existingDocRows, maxDocId, staleRows, oldPrByNodeId };
}

function parseStoredLensSums(rawJson) {
    if (!rawJson) return null;
    try {
        const parsed = JSON.parse(rawJson);
        if (!parsed || typeof parsed !== "object") return null;
        const out = emptyFieldLens();
        for (const ch of ASK_CHANNELS) { const v = Number(parsed[ch]); if (!Number.isFinite(v)) return null; out[ch] = v; }
        return out;
    } catch { return null; }
}

function subtractRowLensFromSums(lensSums, row, docCount) {
    if (!lensSums) return docCount;
    lensSums.name = Math.max(0, lensSums.name - Number(row.len_name ?? 0));
    lensSums.path = Math.max(0, lensSums.path - Number(row.len_path ?? 0));
    lensSums.sig = Math.max(0, lensSums.sig - Number(row.len_sig ?? 0));
    lensSums.summary = Math.max(0, lensSums.summary - Number(row.len_summary ?? 0));
    lensSums.literals = Math.max(0, lensSums.literals - Number(row.len_literals ?? 0));
    lensSums.body = Math.max(0, lensSums.body - Number(row.len_body ?? 0));
    lensSums.stem = Math.max(0, lensSums.stem - Number(row.len_body ?? 0));
    lensSums.exact_ident = Math.max(0, lensSums.exact_ident - Number(row.len_exact ?? 0));
    return Math.max(0, docCount - 1);
}

function filterStaleIdsFromPrevPosting(prevArr, staleSorted, staleDocIds, mergeScratch) {
    if (!prevArr?.length) return 0;
    if (!staleSorted.length) { mergeScratch.set(prevArr, 0); return prevArr.length; }
    let outLen = 0;
    if (staleSorted.length <= 32 && prevArr.length >= 64) {
        const prevPairs = prevArr.length >>> 1;
        let srcPair = 0;
        for (const sd of staleSorted) {
            let lo = srcPair, hi = prevPairs;
            while (lo < hi) { const mid = (lo + hi) >>> 1; if (prevArr[mid << 1] < sd) lo = mid + 1; else hi = mid; }
            if (lo > srcPair) { const sl = prevArr.subarray(srcPair << 1, lo << 1); mergeScratch.set(sl, outLen); outLen += sl.length; }
            srcPair = (lo < prevPairs && prevArr[lo << 1] === sd) ? lo + 1 : lo;
        }
        if (srcPair < prevPairs) { const tail = prevArr.subarray(srcPair << 1); mergeScratch.set(tail, outLen); outLen += tail.length; }
        return outLen;
    }
    for (let j = 0; j < prevArr.length; j += 2) {
        if (!staleDocIds.has(prevArr[j])) { mergeScratch[outLen++] = prevArr[j]; mergeScratch[outLen++] = prevArr[j + 1]; }
    }
    return outLen;
}

function scanMissingBlobPostingsTx(store, missingBlobIds, touchedByChan) {
    const sql = "SELECT channel, term, postings FROM ask_term_postings";
    const arrStmt = prepareArrayStmt(store, sql), rows = arrStmt ? arrStmt.all() : prepareStmt(store, sql).all(), isArr = Boolean(arrStmt);
    for (const r of rows) {
        const tm = touchedByChan.get(isArr ? r[0] : r.channel), term = isArr ? r[1] : r.term;
        if (!tm || tm.has(term)) continue;
        const arr = decodePostingsBlob(isArr ? r[2] : r.postings);
        for (let i = 0; i < arr.length; i += 2) if (missingBlobIds.has(arr[i])) { tm.set(term, null); break; }
    }
}

function collectStalePackedDocTermsTx(store, staleRows, touchedByChan, lensSums, initialDocCount) {
    const staleDocIds = new Set(), missingBlobIds = new Set();
    const selectDocTerms = prepareStmt(store, "SELECT terms_blob FROM ask_docs WHERE doc_id = ?");
    const deleteDocById = prepareStmt(store, "DELETE FROM ask_docs WHERE doc_id = ?");
    let docCount = initialDocCount;
    for (const row of staleRows) {
        const oldDocId = Number(row.doc_id);
        staleDocIds.add(oldDocId);
        docCount = subtractRowLensFromSums(lensSums, row, docCount);
        const dtRow = selectDocTerms.get(oldDocId);
        if (dtRow?.terms_blob) {
            for (const [ch, term] of decodeStoredDocTermsBlob(dtRow.terms_blob, row.path)) {
                const tm = touchedByChan.get(ch);
                if (tm && !tm.has(term)) tm.set(term, null);
            }
        } else missingBlobIds.add(oldDocId);
        deleteDocById.run(oldDocId);
    }
    if (missingBlobIds.size > 0) scanMissingBlobPostingsTx(store, missingBlobIds, touchedByChan);
    return { staleDocIds, docCount };
}

function insertIncrementalPackedDocsTx(store, opts) {
    const { nodesToInsert, maxDocId, pageranks, oldPrByNodeId, repoRoot, fileLineCache, touchedByChan, lensSums } = opts;
    let docCount = opts.docCount;
    const filesWithChildren = new Set();
    for (const n of nodesToInsert) if (n?.path && n.kind !== "file" && n.kind !== "doc" && !isFileLikeNode(n)) filesWithChildren.add(n.path);
    const insertDoc = prepareStmt(store, ASK_DOC_INSERT_SQL);
    const pathCache = { path: null, pathMap: null, pathExactMap: null, pathVocabTokens: null };
    let nextDocId = maxDocId + 1;
    for (const n of nodesToInsert) {
        const docId = nextDocId++, isDoc = n.kind === "doc";
        const bodyText = isDoc ? (n.body_text ?? "") : resolveBodyTextForNode(n, repoRoot, fileLineCache);
        const { channels, fieldLens } = buildChannelPostings(n, bodyText, pathCache);
        if (!isDoc && n.body_text !== undefined) n.body_text = undefined;
        const pr = isDoc ? 0 : (pageranks ? (pageranks.get(n.id) ?? 0) : (oldPrByNodeId?.get(n.id) ?? 0.05));
        const isChildCovered = Boolean(n.kind === "file" && filesWithChildren.has(n.path));
        const skipBodyLit = isChildCovered || isTestOrBenchPath(n.path ?? "");
        const effLiterals = skipBodyLit ? 0 : fieldLens.literals;
        const effBody = skipBodyLit ? 0 : fieldLens.body;
        const bodyCap = isDoc ? 100 : MAX_BODY_TERMS_PER_DOC;
        pushDocRow(insertDoc, docId, n, fieldLens.name, fieldLens.path, fieldLens.sig, fieldLens.summary, effLiterals, effBody, fieldLens.exact_ident, pr, compressChannelsToTermsBlob(channels, n.path ?? "", isChildCovered, bodyCap));
        for (const ch of ASK_CHANNELS) {
            const tm = touchedByChan.get(ch);
            for (const [term, tf] of (ch === "body" || ch === "stem" ? selectTopBodyTerms(channels[ch], bodyCap) : channels[ch])) {
                if (!shouldKeepAskPostingTerm(ch, term, n.path ?? "", isChildCovered)) continue;
                let added = tm.get(term); if (!added) tm.set(term, (added = [])); added.push(docId, tf);
            }
        }
        if (lensSums) {
            for (const ch of ASK_CHANNELS) lensSums[ch] += (ch === "literals" ? effLiterals : (ch === "body" || ch === "stem") ? effBody : fieldLens[ch]);
            docCount++;
        }
    }
    return docCount;
}

function loadExistingChannelPostingsTx(store, ch, terms) {
    const existingByTerm = new Map();
    for (let off = 0; off < terms.length; off += 256) {
        const sub = terms.slice(off, off + 256), bucket = pickPow2InBucket(sub.length);
        const sql = `SELECT term, postings FROM ask_term_postings WHERE channel = ? AND term IN (${IN_PLACEHOLDERS_BY_SIZE.get(bucket)})`;
        const arrStmt = prepareArrayStmt(store, sql), args = [ch, ...padBucketArgs(sub, bucket)];
        const rows = arrStmt ? arrStmt.all(...args) : prepareStmt(store, sql).all(...args), isArr = Boolean(arrStmt);
        for (const r of rows) existingByTerm.set(isArr ? r[0] : r.term, decodePostingsBlob(isArr ? r[1] : r.postings));
    }
    return existingByTerm;
}

function stageMergedPostingBlob(state, byteLen, termMergeBatch) {
    if (byteLen > state.arena.length) return state.bytes.slice(0, byteLen);
    if (state.arenaOff + byteLen > state.arena.length) termMergeBatch.flush();
    state.arena.set(state.bytes.subarray(0, byteLen), state.arenaOff);
    const blobArg = state.arena.subarray(state.arenaOff, state.arenaOff + byteLen);
    state.arenaOff += byteLen;
    return blobArg;
}

function mergeTouchedPackedPostingsTx(store, touchedByChan, staleDocIds) {
    const staleSorted = [...staleDocIds].sort((a, b) => a - b);
    const scratch = new Int32Array(4096);
    const state = { scratch, bytes: new Uint8Array(scratch.buffer), arena: new Uint8Array(256 * 1024), arenaOff: 0 };
    const upsertTerm = prepareStmt(store, "INSERT OR REPLACE INTO ask_term_postings(channel, term, df, postings) VALUES (?, ?, ?, ?)");
    const delTerm = prepareStmt(store, "DELETE FROM ask_term_postings WHERE channel = ? AND term = ?");
    const termMergeBatch = createBatchInserter(store, "INSERT OR REPLACE INTO ask_term_postings(channel, term, df, postings)", 4, 64, () => { state.arenaOff = 0; });
    for (const [ch, tm] of touchedByChan) {
        if (!tm.size) continue;
        const terms = [...tm.keys()], existingByTerm = loadExistingChannelPostingsTx(store, ch, terms), useBatch = terms.length > 8;
        for (const term of terms) {
            const prevArr = existingByTerm.get(term), added = tm.get(term);
            const maxNeed = (prevArr?.length ?? 0) + (added?.length ?? 0);
            if (maxNeed > state.scratch.length) {
                let cap = state.scratch.length; while (cap < maxNeed) cap <<= 1;
                state.scratch = new Int32Array(cap); state.bytes = new Uint8Array(state.scratch.buffer);
            }
            let outLen = filterStaleIdsFromPrevPosting(prevArr, staleSorted, staleDocIds, state.scratch);
            if (added) for (let j = 0; j < added.length; j++) state.scratch[outLen++] = added[j];
            const nextDf = outLen >>> 1, byteLen = outLen << 2;
            if (nextDf === 0) { delTerm.run(ch, term); continue; }
            if (!useBatch) { upsertTerm.run(ch, term, nextDf, state.bytes.subarray(0, byteLen)); continue; }
            termMergeBatch.push(ch, term, nextDf, stageMergedPostingBlob(state, byteLen, termMergeBatch));
        }
        if (useBatch) termMergeBatch.flush();
    }
}

function updateIncrementalPackedPostingsTx(store, opts) {
    const { staleRows, nodesToInsert, maxDocId, pageranks, oldPrByNodeId, repoRoot, fileLineCache, lensSums, docCount: initialDocCount } = opts;
    const touchedByChan = new Map(ASK_CHANNELS.map((ch) => [ch, new Map()]));
    const { staleDocIds, docCount: afterDeleteCount } = collectStalePackedDocTermsTx(store, staleRows, touchedByChan, lensSums, initialDocCount);
    const docCount = insertIncrementalPackedDocsTx(store, {
        nodesToInsert, maxDocId, pageranks, oldPrByNodeId, repoRoot, fileLineCache, touchedByChan, lensSums, docCount: afterDeleteCount,
    });
    mergeTouchedPackedPostingsTx(store, touchedByChan, staleDocIds);
    return docCount;
}

function updateIncrementalUnpackedPostingsTx(store, opts) {
    const { staleRows, nodesToInsert, maxDocId, pageranks, oldPrByNodeId, repoRoot, fileLineCache, lensSums } = opts;
    let docCount = opts.docCount;
    const dfDelta = new Map();
    const bumpDf = (ch, term, d) => { const k = `${ch}\0${term}`; dfDelta.set(k, (dfDelta.get(k) ?? 0) + d); };
    const selP = prepareStmt(store, "SELECT channel, term FROM ask_postings WHERE doc_id = ?");
    const delP = prepareStmt(store, "DELETE FROM ask_postings WHERE doc_id = ?");
    const delD = prepareStmt(store, "DELETE FROM ask_docs WHERE doc_id = ?");
    for (const row of staleRows) {
        docCount = subtractRowLensFromSums(lensSums, row, docCount);
        for (const r of selP.all(row.doc_id)) bumpDf(r.channel, r.term, -1);
        delP.run(row.doc_id); delD.run(row.doc_id);
    }
    const filesWithChildren = new Set();
    for (const n of nodesToInsert) if (n?.path && n.kind !== "file" && n.kind !== "doc" && !isFileLikeNode(n)) filesWithChildren.add(n.path);
    const insertDoc = prepareStmt(store, ASK_DOC_INSERT_SQL);
    const insertPosting = prepareStmt(store, "INSERT INTO ask_postings(channel, term, doc_id, tf) VALUES (?, ?, ?, ?)");
    let nextDocId = maxDocId + 1;
    for (const n of nodesToInsert) {
        const docId = nextDocId++, isDoc = n.kind === "doc";
        const bodyText = isDoc ? (n.body_text ?? "") : resolveBodyTextForNode(n, repoRoot, fileLineCache);
        const { channels, fieldLens } = buildChannelPostings(n, bodyText);
        if (!isDoc && n.body_text !== undefined) n.body_text = undefined;
        const pr = isDoc ? 0 : (pageranks ? (pageranks.get(n.id) ?? 0) : (oldPrByNodeId?.get(n.id) ?? 0.05));
        const isChildCovered = Boolean(n.kind === "file" && filesWithChildren.has(n.path));
        const skipBodyLit = isChildCovered || isTestOrBenchPath(n.path ?? "");
        const effLiterals = skipBodyLit ? 0 : fieldLens.literals;
        const effBody = skipBodyLit ? 0 : fieldLens.body;
        pushDocRow(insertDoc, docId, n, fieldLens.name, fieldLens.path, fieldLens.sig, fieldLens.summary, effLiterals, effBody, fieldLens.exact_ident, pr, null);
        for (const ch of ASK_CHANNELS) {
            for (const [term, tf] of channels[ch]) {
                if (shouldKeepAskPostingTerm(ch, term, n.path, isChildCovered)) { insertPosting.run(ch, term, docId, tf); bumpDf(ch, term, 1); }
            }
        }
        if (lensSums) {
            for (const ch of ASK_CHANNELS) lensSums[ch] += (ch === "literals" ? effLiterals : (ch === "body" || ch === "stem") ? effBody : fieldLens[ch]);
            docCount++;
        }
    }
    const selDf = prepareStmt(store, "SELECT df FROM ask_df WHERE channel = ? AND term = ?");
    const upsDf = prepareStmt(store, "INSERT OR REPLACE INTO ask_df(channel, term, df) VALUES (?, ?, ?)");
    const delDf = prepareStmt(store, "DELETE FROM ask_df WHERE channel = ? AND term = ?");
    for (const [k, delta] of dfDelta) {
        if (!delta) continue;
        const sep = k.indexOf("\0"), ch = k.slice(0, sep), term = k.slice(sep + 1);
        const nextDf = Number(selDf.get(ch, term)?.df ?? 0) + delta;
        if (nextDf <= 0) delDf.run(ch, term); else upsDf.run(ch, term, nextDf);
    }
    return docCount;
}

const isUnchangedAskNode = (a, b) => Boolean(a && b && a.body_hash && a.body_hash === b.body_hash && a.id === b.id && a.path === b.path
    && a.kind === b.kind && a.name === b.name && a.span === b.span && (a.signature ?? null) === (b.signature ?? null)
    && (a.summary ?? null) === (b.summary ?? null) && Boolean(a.exported) === Boolean(b.exported)
    && (a.owner ?? null) === (b.owner ?? null) && Boolean(a.dependency) === Boolean(b.dependency));

function writeIncrementalAskIndexTx(store, opts) {
    const {
        codeNodes, mdNodes, dirtyPaths, deletedPaths, pageranks, repoRoot, fileLineCache,
        docsDigest, prevMeta, docsUnchanged, existingDocCount, prevTouchedNodes, dirtyNodes,
    } = opts;
    const touchedPaths = new Set([...(dirtyPaths ?? []), ...(deletedPaths ?? [])]);
    const initialTouched = new Set(touchedPaths);
    const deletedSet = deletedPaths ?? new Set();
    const { existingDocRows, maxDocId, staleRows: rawStaleRows, oldPrByNodeId } = collectIncrementalAskStaleDocs(store, codeNodes, touchedPaths, deletedPaths, docsUnchanged);
    const extraPaths = new Set();
    for (const p of touchedPaths) if (!initialTouched.has(p) && !deletedSet.has(p)) extraPaths.add(p);
    let dirtyCodeNodes;
    if (Array.isArray(dirtyNodes)) {
        const baseDirty = deletedSet.size ? dirtyNodes.filter((n) => !deletedSet.has(n.path)) : dirtyNodes;
        dirtyCodeNodes = extraPaths.size > 0
            ? [...baseDirty, ...codeNodes.filter((n) => extraPaths.has(n.path))]
            : baseDirty;
    } else {
        dirtyCodeNodes = codeNodes.filter((n) => touchedPaths.has(n.path) && !deletedSet.has(n.path));
    }
    const packedMode = prevMeta?.postings_packed === "1";
    let unchangedIds = null;
    if (packedMode && !pageranks?.size && Array.isArray(prevTouchedNodes) && prevTouchedNodes.length && dirtyCodeNodes.length) {
        const prevById = new Map(prevTouchedNodes.filter((p) => p?.id).map((p) => [p.id, p]));
        for (const n of dirtyCodeNodes) {
            if (n?.id && !deletedSet.has(n.path) && !extraPaths.has(n.path) && isUnchangedAskNode(prevById.get(n.id), n)) {
                (unchangedIds ??= new Set()).add(n.id);
            }
        }
    }
    const staleRows = unchangedIds ? rawStaleRows.filter((r) => r.kind === "doc" || !unchangedIds.has(r.node_id)) : rawStaleRows;
    const changedDirty = unchangedIds ? dirtyCodeNodes.filter((n) => !unchangedIds.has(n.id)) : dirtyCodeNodes;
    const lensSums = parseStoredLensSums(prevMeta?.lens_sums_json);
    let docCount = Number(prevMeta?.doc_count ?? existingDocCount);
    if (!Number.isFinite(docCount) || docCount < 0) docCount = existingDocCount;
    const vocabDelta = new Map();
    if (prevMeta?.vocab_ready === "1") {
        const toVocabRow = (r) => ({ id: r.node_id, path: r.path, kind: r.kind, name: r.name, owner: inferOwnerFromNodeId(r.node_id) });
        const rawOld = Array.isArray(prevTouchedNodes)
            ? (extraPaths.size > 0
                ? [...prevTouchedNodes, ...rawStaleRows.filter((r) => r.kind !== "doc" && extraPaths.has(r.path)).map(toVocabRow)]
                : prevTouchedNodes)
            : rawStaleRows.filter((r) => r.kind !== "doc").map(toVocabRow);
        const oldVocab = unchangedIds ? rawOld.filter((n) => !unchangedIds.has(n.id)) : rawOld;
        if (oldVocab.length) collectNodeVocabDeltas(oldVocab, vocabDelta, -1);
        if (changedDirty.length) collectNodeVocabDeltas(changedDirty, vocabDelta, 1);
        if (vocabDelta.size) applyAskVocabDeltasTx(store, vocabDelta);
    } else writeFullAskVocabTx(store, codeNodes);
    const nodesToInsert = [...changedDirty, ...(docsUnchanged ? [] : mdNodes)];
    if (staleRows.length || nodesToInsert.length) {
        docCount = (packedMode ? updateIncrementalPackedPostingsTx : updateIncrementalUnpackedPostingsTx)(store, {
            staleRows, nodesToInsert, maxDocId, pageranks, oldPrByNodeId, repoRoot, fileLineCache, lensSums, docCount,
        });
    }
    if (pageranks?.size) {
        const updatePr = prepareStmt(store, "UPDATE ask_docs SET pagerank = ? WHERE doc_id = ?");
        const allCodeRows = existingDocRows ?? prepareStmt(store, "SELECT doc_id, node_id, path, kind, pagerank FROM ask_docs WHERE kind != 'doc'").all();
        for (const r of allCodeRows) {
            if (r.kind === "doc" || touchedPaths.has(r.path)) continue;
            const nextPr = pageranks.get(r.node_id) ?? 0;
            if (Math.abs((r.pagerank ?? 0) - nextPr) > 1e-6) updatePr.run(nextPr, r.doc_id);
        }
    }
    let finalSums = lensSums, avgLens;
    if (finalSums) { avgLens = emptyFieldLens(); if (docCount > 0) for (const ch of ASK_CHANNELS) avgLens[ch] = finalSums[ch] / docCount; }
    else ({ docCount, avgLens, sums: finalSums } = computeAvgLensAndDfSql(store));
    setSqliteMetaMany(store, { doc_count: String(docCount), avg_lens_json: JSON.stringify(avgLens), lens_sums_json: JSON.stringify(finalSums), vocab_ready: "1", ...(packedMode ? { postings_packed: "1" } : {}), docs_hash: docsDigest });
}

function resolveAskMarkdownDocsForWrite(opts, repoRoot, outDir, canIncremental, prevMeta) {
    if (opts.includeDocs === false) return { mdNodes: [], docsDigest: "disabled", docsUnchanged: Boolean(canIncremental && prevMeta?.docs_hash === "disabled") };
    if (Array.isArray(opts.markdownDocs)) {
        const res = resolvePreloadedMarkdownDocs(opts.markdownDocs, opts.docsDigest, canIncremental ? prevMeta?.docs_hash : undefined, repoRoot);
        return { ...res, docsUnchanged: Boolean(canIncremental && prevMeta?.docs_hash !== undefined && prevMeta.docs_hash === res.docsDigest) };
    }
    if (canIncremental && typeof opts.docsDigest === "string" && prevMeta?.docs_hash === opts.docsDigest) return { mdNodes: [], docsDigest: opts.docsDigest, docsUnchanged: true };
    const loaded = loadAskMarkdownDocs(repoRoot, opts.includeDocs, { outDir });
    const docsDigest = typeof opts.docsDigest === "string" ? opts.docsDigest : loaded.docsDigest;
    return { mdNodes: loaded.mdNodes, docsDigest, docsUnchanged: Boolean(canIncremental && prevMeta?.docs_hash !== undefined && prevMeta.docs_hash === docsDigest) };
}

export function writeAskIndex(outDir, graph, optsOrPrior) {
    const opts = normalizeWriteOpts(optsOrPrior);
    const store = openSqliteStore(outDir, { create: true });
    const repoRoot = inferRepoRoot(outDir, opts);
    const includeFixtures = opts.includeFixtures === true;
    const filterList = (arr) => (Array.isArray(arr) ? arr.filter((n) => Boolean(n) && !isArtifactNode(n) && (includeFixtures || !isAskFixtureNode(n))) : arr);
    const filteredDirtyNodes = filterList(opts.dirtyNodes), filteredPrevTouched = filterList(opts.prevTouchedNodes);
    const dirtyPaths = opts.dirtyPaths ? new Set(opts.dirtyPaths) : null;
    const deletedPaths = opts.deletedPaths ? new Set(opts.deletedPaths) : null;
    const forceFull = opts.fullRebuild === true || (!dirtyPaths && !deletedPaths);
    const metaSnap = !forceFull ? getAllSqliteMeta(store) : null;
    let existingDocCount = 0;
    let needsCompaction = false;
    if (!forceFull) {
        const mc = Number(metaSnap?.doc_count ?? 0);
        existingDocCount = Number.isFinite(mc) && mc > 0 ? mc : Number(prepareStmt(store, "SELECT COUNT(*) AS cnt FROM ask_docs").get()?.cnt ?? 0);
        if (existingDocCount > 0 && Array.isArray(graph?.nodes) && graph.nodes.length > 0) {
            const curMaxDocId = Number(prepareStmt(store, "SELECT MAX(doc_id) AS m FROM ask_docs").get()?.m ?? 0);
            if (curMaxDocId > 256 && curMaxDocId > existingDocCount * 2) needsCompaction = true;
        }
    }
    const canIncremental = !forceFull && !needsCompaction && existingDocCount > 0;
    const prevMeta = canIncremental ? metaSnap : null;
    const touchedCount = (dirtyPaths?.size ?? 0) + (deletedPaths?.size ?? 0);
    const providedPr = opts.pageranks;
    const skipAllCodeNodes = Boolean(canIncremental && deletedPaths !== null && prevMeta?.vocab_ready === "1" && Array.isArray(filteredDirtyNodes) && touchedCount <= 32 && !providedPr);
    const codeNodes = skipAllCodeNodes ? [] : filterAskCodeNodes(graph?.nodes ?? [], includeFixtures, Boolean(opts.alreadySorted));
    const prUsable = providedPr && (!(providedPr instanceof Float64Array) || providedPr.length === codeNodes.length);
    let pageranks = prUsable ? providedPr : (!canIncremental ? computeStaticPagerankArray(codeNodes, graph?.edges ?? []) : touchedCount > 32 ? computeStaticPageranks(codeNodes, graph?.edges ?? []) : null);
    if (canIncremental && pageranks instanceof Float64Array) {
        const prMap = new Map();
        for (let i = 0; i < codeNodes.length; i++) prMap.set(codeNodes[i].id, pageranks[i]);
        pageranks = prMap;
    }
    const loadedMd = resolveAskMarkdownDocsForWrite(opts, repoRoot, outDir, canIncremental, prevMeta);
    const mdNodes = includeFixtures ? loadedMd.mdNodes : loadedMd.mdNodes.filter((n) => !isAskFixtureNode(n));
    const legacyAlreadyCleaned = prevMeta ? prevMeta.legacy_cleaned === "1" : getSqliteMeta(store, "legacy_cleaned") === "1";
    withSqliteTransaction(store, () => {
        const fileLineCache = new Map();
        if (!canIncremental) writeFullAskIndexTx(store, codeNodes, mdNodes, pageranks, repoRoot, fileLineCache, loadedMd.docsDigest, opts.askNodeMeta ?? null, opts.workerVocabCounts ?? null);
        else writeIncrementalAskIndexTx(store, {
            codeNodes, mdNodes, dirtyPaths, deletedPaths, pageranks, repoRoot, fileLineCache,
            docsDigest: loadedMd.docsDigest, prevMeta, docsUnchanged: loadedMd.docsUnchanged,
            existingDocCount, prevTouchedNodes: filteredPrevTouched, dirtyNodes: filteredDirtyNodes,
        });
    });
    if (!legacyAlreadyCleaned) {
        cleanupLegacyCacheFiles(outDir);
        withSqliteTransaction(store, () => setSqliteMetaMany(store, { legacy_cleaned: "1" }));
    }
    if (!canIncremental && store.txDepth === 0 && Number(store.db.prepare("PRAGMA freelist_count").get()?.freelist_count ?? 0) > 256) store.db.exec("VACUUM;");
    if (store.txDepth === 0) checkpointSqliteStore(outDir, "PASSIVE");
    invalidateLocalAskCaches(outDir);
    return sqliteStorePath(outDir);
}
