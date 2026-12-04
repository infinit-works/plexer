/**
 * Full and incremental SQLite BM25 posting writer (`writeAskIndex`).
 */
import { existsSync, fstatSync, openSync, readSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isArtifactNode } from "../context/symbol-query.js";
import {
    cleanupLegacyCacheFiles,
    checkpointSqliteStore,
    createBatchInserter,
    getAllSqliteMeta,
    getSqliteMeta,
    openSqliteStore,
    prepareArrayStmt,
    prepareStmt,
    setSqliteMetaMany,
    sqliteStorePath,
    withSqliteTransaction,
} from "../storage/sqlite-store.js";
import { isFileLikeNode, tryCloseSync, tryUnlinkSync } from "../util/fs.js";
import { searchBody } from "../util/id.js";
import { readSourceFile } from "../util/source.js";
import { spanRange } from "../util/span.js";
import {
    IN_PLACEHOLDERS_BY_SIZE,
    decodeDocTermsBlob,
    decodePostingsBlob,
    invalidateLocalAskCaches,
    padBucketArgs,
    pickPow2InBucket,
} from "./ask-cache.js";
import { loadAskMarkdownDocs, resolvePreloadedMarkdownDocs } from "./docs-md.js";
import { computeStaticPagerankArray, computeStaticPageranks } from "./static-pr.js";
import {
    applyAskVocabDeltasTx,
    collectNodeVocabDeltas,
    inferOwnerFromNodeId,
    writeFullAskVocabTx,
} from "./vocab.js";
import {
    ASK_CHANNELS,
    buildChannelPostings,
    emptyFieldLens,
    encodeDocTermsBlob,
    recordNodeVocabFromChannels,
} from "./worker-encode.js";

const ASK_DOCS_BATCH_PREFIX = `INSERT INTO ask_docs(
    doc_id, node_id, path, kind, name, span, signature, summary, exported,
    len_name, len_path, len_sig, len_summary, len_literals, len_body, len_exact, pagerank, terms_blob
)`;

const ASK_DOC_INSERT_SQL = `${ASK_DOCS_BATCH_PREFIX} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function inferRepoRoot(outDir, opts) {
    if (opts?.root)
        return resolve(opts.root);
    const absOut = resolve(outDir);
    if (basename(absOut) === "plexer")
        return dirname(absOut);
    if (existsSync(join(absOut, "README.md")) || existsSync(join(absOut, "docs")) || existsSync(join(absOut, ".git")))
        return absOut;
    return null;
}

function resolveBodyTextForNode(n, repoRoot, fileLineCache) {
    if (typeof n.body_text === "string")
        return n.body_text;
    if (!repoRoot || !n.path || !n.span)
        return "";
    let lines = fileLineCache.get(n.path);
    if (lines === undefined) {
        const text = readSourceFile(join(repoRoot, n.path));
        lines = text ? text.split(/\r?\n/) : null;
        if (fileLineCache.size >= 4) {
            const oldest = fileLineCache.keys().next().value;
            if (oldest !== undefined)
                fileLineCache.delete(oldest);
        }
        fileLineCache.set(n.path, lines);
    }
    if (!lines)
        return "";
    const range = spanRange(n.span);
    if (!range)
        return "";
    const slice = lines.slice(Math.max(0, range.start - 1), Math.min(lines.length, range.end)).join("\n");
    return searchBody(slice, isFileLikeNode(n) ? 16000 : 5000);
}

function computeAvgLensAndDfSql(store) {
    const row = prepareStmt(
        store,
        `SELECT COUNT(*) AS cnt,
            COALESCE(SUM(len_name), 0) AS s_name,
            COALESCE(SUM(len_path), 0) AS s_path,
            COALESCE(SUM(len_sig), 0) AS s_sig,
            COALESCE(SUM(len_summary), 0) AS s_summary,
            COALESCE(SUM(len_literals), 0) AS s_literals,
            COALESCE(SUM(len_body), 0) AS s_body,
            COALESCE(SUM(len_exact), 0) AS s_exact
        FROM ask_docs`,
    ).get();
    const docCount = Number(row?.cnt ?? 0);
    const sums = {
        name: Number(row?.s_name ?? 0),
        path: Number(row?.s_path ?? 0),
        sig: Number(row?.s_sig ?? 0),
        summary: Number(row?.s_summary ?? 0),
        literals: Number(row?.s_literals ?? 0),
        body: Number(row?.s_body ?? 0),
        stem: Number(row?.s_body ?? 0),
        exact_ident: Number(row?.s_exact ?? 0),
    };
    const avgLens = emptyFieldLens();
    if (docCount > 0) {
        for (const ch of ASK_CHANNELS) {
            avgLens[ch] = sums[ch] / docCount;
        }
    }
    return { docCount, avgLens, sums };
}

function normalizeWriteOpts(thirdArg) {
    if (!thirdArg)
        return {};
    if (thirdArg instanceof Set || Array.isArray(thirdArg)) {
        return { dirtyPaths: new Set(thirdArg) };
    }
    if (typeof thirdArg === "object") {
        if ("version" in thirdArg && Array.isArray(thirdArg.docs)) {
            return { prior: thirdArg };
        }
        return thirdArg;
    }
    return {};
}

function readBufTermStr(buf, start, len) {
    if (len <= 8) {
        for (let i = 0; i < len; i++) {
            if (buf[start + i] >= 0x80)
                return buf.toString("utf8", start, start + len);
        }
        switch (len) {
            case 0: return "";
            case 1: return String.fromCharCode(buf[start]);
            case 2: return String.fromCharCode(buf[start], buf[start + 1]);
            case 3: return String.fromCharCode(buf[start], buf[start + 1], buf[start + 2]);
            case 4: return String.fromCharCode(buf[start], buf[start + 1], buf[start + 2], buf[start + 3]);
            case 5: return String.fromCharCode(buf[start], buf[start + 1], buf[start + 2], buf[start + 3], buf[start + 4]);
            case 6: return String.fromCharCode(buf[start], buf[start + 1], buf[start + 2], buf[start + 3], buf[start + 4], buf[start + 5]);
            case 7: return String.fromCharCode(buf[start], buf[start + 1], buf[start + 2], buf[start + 3], buf[start + 4], buf[start + 5], buf[start + 6]);
            case 8: return String.fromCharCode(buf[start], buf[start + 1], buf[start + 2], buf[start + 3], buf[start + 4], buf[start + 5], buf[start + 6], buf[start + 7]);
        }
    }
    if (len <= 20) {
        let s = "";
        for (let i = 0; i < len; i++) {
            const b = buf[start + i];
            if (b >= 0x80)
                return buf.toString("utf8", start, start + len);
            s += String.fromCharCode(b);
        }
        return s;
    }
    return buf.toString("utf8", start, start + len);
}

function insertSingleAskDoc(n, docId, pageranks, fallbackPrById, repoRoot, fileLineCache, insertDoc, insertPosting, onDfTerm) {
    const bodyText = n.kind === "doc" ? (n.body_text ?? "") : resolveBodyTextForNode(n, repoRoot, fileLineCache);
    const { channels, fieldLens } = buildChannelPostings(n, bodyText);
    if (n.kind !== "doc" && n.body_text !== undefined)
        n.body_text = undefined;
    const pr = n.kind === "doc"
        ? 0
        : pageranks
            ? (pageranks.get(n.id) ?? 0)
            : (fallbackPrById?.get(n.id) ?? 0.05);
    insertDoc.run(
        docId, n.id, n.path ?? "", n.kind ?? "unknown", n.name ?? "", n.span ?? "L1-L1",
        n.signature ?? null, n.summary ?? null, n.exported ? 1 : 0,
        fieldLens.name, fieldLens.path, fieldLens.sig, fieldLens.summary,
        fieldLens.literals, fieldLens.body, fieldLens.exact_ident, pr, null,
    );
    for (const ch of ASK_CHANNELS) {
        for (const [term, tf] of channels[ch]) {
            insertPosting.run(ch, term, docId, tf);
            onDfTerm(ch, term);
        }
    }
    return fieldLens;
}

function createSlabPostingTable() {
    const SLAB_SHIFT = 16;
    const SLAB_SIZE = 1 << SLAB_SHIFT;
    const SLAB_MASK = SLAB_SIZE - 1;
    const slabDoc = [new Int32Array(SLAB_SIZE)];
    const slabTf = [new Uint16Array(SLAB_SIZE)];
    const slabPrev = [new Int32Array(SLAB_SIZE)];
    let nextPosting = 0;
    let termCount = 0;
    let termCap = 16384;
    let head = new Int32Array(termCap).fill(-1);
    let dfArr = new Int32Array(termCap);
    const termToTid = ASK_CHANNELS.map(() => new Map());

    const getOrAddTid = (ci, term) => {
        const tMap = termToTid[ci];
        let tid = tMap.get(term);
        if (tid === undefined) {
            tid = termCount++;
            if (tid >= termCap) {
                termCap <<= 1;
                const nextHead = new Int32Array(termCap).fill(-1);
                nextHead.set(head);
                head = nextHead;
                const nextDf = new Int32Array(termCap);
                nextDf.set(dfArr);
                dfArr = nextDf;
            }
            tMap.set(term, tid);
        }
        return tid;
    };

    const pushTidPosting = (tid, docId, tf) => {
        const pIdx = nextPosting++;
        const sIdx = pIdx >>> SLAB_SHIFT;
        if (sIdx >= slabDoc.length) {
            slabDoc.push(new Int32Array(SLAB_SIZE));
            slabTf.push(new Uint16Array(SLAB_SIZE));
            slabPrev.push(new Int32Array(SLAB_SIZE));
        }
        const off = pIdx & SLAB_MASK;
        slabDoc[sIdx][off] = docId;
        slabTf[sIdx][off] = tf > 65535 ? 65535 : tf;
        slabPrev[sIdx][off] = head[tid];
        head[tid] = pIdx;
        dfArr[tid]++;
    };

    const release = () => {
        slabDoc.length = 0;
        slabTf.length = 0;
        slabPrev.length = 0;
        head = null;
        dfArr = null;
        for (let i = 0; i < termToTid.length; i++) termToTid[i] = null;
    };

    return {
        SLAB_SHIFT, SLAB_MASK, slabDoc, slabTf, slabPrev, termToTid,
        getHead: () => head,
        getDfArr: () => dfArr,
        getOrAddTid,
        pushTidPosting,
        pushTermPosting: (ci, term, docId, tf) => pushTidPosting(getOrAddTid(ci, term), docId, tf),
        release,
    };
}

function readAskChunkFileSlice(fp, sharedChunkBuf) {
    let fd = -1;
    let nextShared = sharedChunkBuf;
    let chunkBuf = null;
    try {
        fd = openSync(fp, "r");
        const byteLen = Number(fstatSync(fd).size);
        if (byteLen > 0) {
            if (byteLen > nextShared.length) nextShared = Buffer.allocUnsafe(byteLen);
            let readOff = 0;
            while (readOff < byteLen) {
                const n = readSync(fd, nextShared, readOff, byteLen - readOff, readOff);
                if (n <= 0) break;
                readOff += n;
            }
            chunkBuf = nextShared.subarray(0, readOff);
        }
    } finally {
        tryCloseSync(fd);
        tryUnlinkSync(fp);
    }
    return { chunkBuf, nextShared };
}

function emitPreEncodedAskDoc(docBatch, slabs, lensSums, docId, n, pr, buf, off, localToGlobal = null) {
    const lName = buf[off] | (buf[off + 1] << 8);
    const lPath = buf[off + 2] | (buf[off + 3] << 8);
    const lSig = buf[off + 4] | (buf[off + 5] << 8);
    const lSummary = buf[off + 6] | (buf[off + 7] << 8);
    const lLiterals = buf[off + 8] | (buf[off + 9] << 8);
    const lBody = buf[off + 10] | (buf[off + 11] << 8);
    const lExact = buf[off + 12] | (buf[off + 13] << 8);
    const tLen = (buf[off + 14] | (buf[off + 15] << 8) | (buf[off + 16] << 16) | (buf[off + 17] << 24)) >>> 0;
    const tfCount = (buf[off + 18] | (buf[off + 19] << 8) | (buf[off + 20] << 16) | (buf[off + 21] << 24)) >>> 0;
    const termsStart = off + 22;
    const termsEnd = termsStart + tLen;
    docBatch.push(
        docId, n.id, n.path ?? "", n.kind ?? "unknown", n.name ?? "", n.span ?? "L1-L1",
        n.signature ?? null, n.summary ?? null, n.exported ? 1 : 0,
        lName, lPath, lSig, lSummary, lLiterals, lBody, lExact, pr,
        buf.subarray(termsStart, termsEnd),
    );
    lensSums.name += lName; lensSums.path += lPath; lensSums.sig += lSig; lensSums.summary += lSummary;
    lensSums.literals += lLiterals; lensSums.body += lBody; lensSums.stem += lBody; lensSums.exact_ident += lExact;
    if (localToGlobal) {
        for (let k = 0, tp = termsEnd; k < tfCount; k++, tp += 6) {
            const lTid = (buf[tp] | (buf[tp + 1] << 8) | (buf[tp + 2] << 16) | (buf[tp + 3] << 24)) >>> 0;
            slabs.pushTidPosting(localToGlobal[lTid], docId, buf[tp + 4] | (buf[tp + 5] << 8));
        }
        return;
    }
    for (let p = termsStart, tfOff = termsEnd; p + 3 <= termsEnd; tfOff += 2) {
        const ci = buf[p++];
        const len = (buf[p++] << 8) | buf[p++];
        const term = readBufTermStr(buf, p, len);
        p += len;
        slabs.pushTermPosting(ci, term, docId, buf[tfOff] | (buf[tfOff + 1] << 8));
    }
}

function flushFullAskSlabPostings(store, slabs) {
    let blobArena = new Uint8Array(512 * 1024);
    let blobArenaOff = 0;
    const termBatch = createBatchInserter(store, "INSERT INTO ask_term_postings(channel, term, df, postings)", 4, 1100, () => { blobArenaOff = 0; });
    let packBuf = new Int32Array(4096);
    let packBytes = new Uint8Array(packBuf.buffer);
    const head = slabs.getHead();
    const dfArr = slabs.getDfArr();
    const channelOrder = Array.from({ length: ASK_CHANNELS.length }, (_, idx) => idx)
        .sort((a, b) => (ASK_CHANNELS[a] < ASK_CHANNELS[b] ? -1 : ASK_CHANNELS[a] > ASK_CHANNELS[b] ? 1 : 0));
    for (const ci of channelOrder) {
        const ch = ASK_CHANNELS[ci];
        const tMap = slabs.termToTid[ci];
        for (const term of [...tMap.keys()].sort()) {
            const tid = tMap.get(term);
            const df = dfArr[tid];
            const needI32 = df << 1;
            const byteLen = df << 3;
            if (needI32 > packBuf.length) {
                let cap = packBuf.length;
                while (cap < needI32) cap <<= 1;
                packBuf = new Int32Array(cap);
                packBytes = new Uint8Array(packBuf.buffer);
            }
            for (let w = needI32 - 2, p = head[tid]; p >= 0; w -= 2) {
                const sIdx = p >>> slabs.SLAB_SHIFT;
                const off = p & slabs.SLAB_MASK;
                packBuf[w] = slabs.slabDoc[sIdx][off];
                packBuf[w + 1] = slabs.slabTf[sIdx][off];
                p = slabs.slabPrev[sIdx][off];
            }
            let blobArg;
            if (byteLen <= blobArena.length) {
                if (blobArenaOff + byteLen > blobArena.length) termBatch.flush();
                blobArena.set(packBytes.subarray(0, byteLen), blobArenaOff);
                blobArg = blobArena.subarray(blobArenaOff, blobArenaOff + byteLen);
                blobArenaOff += byteLen;
            } else {
                blobArg = packBytes.slice(0, byteLen);
            }
            termBatch.push(ch, term, df, blobArg);
        }
        slabs.termToTid[ci] = null;
    }
    termBatch.flush();
}

function flushAskVocabTable(store, vocabCounts) {
    const vocabBatch = createBatchInserter(store, "INSERT INTO ask_vocab(kind, token, df)", 3, 1500);
    for (const k of [...vocabCounts.keys()].sort()) {
        const df = vocabCounts.get(k);
        if (!df || df <= 0) continue;
        const nul = k.indexOf("\0");
        vocabBatch.push(k.slice(0, nul), k.slice(nul + 1), df);
    }
    vocabBatch.flush();
}

function createFallbackAskDocEmitter(repoRoot, fileLineCache, docBatch, slabs, lensSums, vocabCounts) {
    const pathCache = { path: null, pathMap: null, pathExactMap: null, pathVocabTokens: null };
    const tmpCompounds = new Map();
    const channelPool = {
        name: new Map(), sig: new Map(), summary: new Map(), body: new Map(),
        literals: new Map(), stem: new Map(), exact_ident: new Map(),
    };
    return (docId, n, pr) => {
        const bodyText = n.kind === "doc" ? (n.body_text ?? "") : resolveBodyTextForNode(n, repoRoot, fileLineCache);
        const { channels, fieldLens } = buildChannelPostings(n, bodyText, pathCache, channelPool);
        if (n.kind !== "doc" && n.body_text !== undefined) n.body_text = undefined;
        recordNodeVocabFromChannels(n, channels.path, channels.name, pathCache, tmpCompounds, vocabCounts);
        docBatch.push(
            docId, n.id, n.path ?? "", n.kind ?? "unknown", n.name ?? "", n.span ?? "L1-L1",
            n.signature ?? null, n.summary ?? null, n.exported ? 1 : 0,
            fieldLens.name, fieldLens.path, fieldLens.sig, fieldLens.summary,
            fieldLens.literals, fieldLens.body, fieldLens.exact_ident, pr,
            encodeDocTermsBlob(channels, true),
        );
        for (let ci = 0; ci < ASK_CHANNELS.length; ci++) {
            const ch = ASK_CHANNELS[ci];
            lensSums[ch] += fieldLens[ch];
            for (const [term, tf] of channels[ch]) slabs.pushTermPosting(ci, term, docId, tf);
        }
    };
}

function partitionAskDocsByChunk(allDocs, askNodeMeta, chunkCount) {
    const chunkBuckets = Array.from({ length: chunkCount }, () => []);
    const fallbackIndices = [];
    for (let i = 0; i < allDocs.length; i++) {
        const pre = askNodeMeta ? askNodeMeta.get(allDocs[i]) : null;
        if (pre && pre.fi >= 0 && pre.fi < chunkCount) chunkBuckets[pre.fi].push(i);
        else fallbackIndices.push(i);
    }
    return { chunkBuckets, fallbackIndices };
}

function buildChunkLocalToGlobal(rawDict, slabs) {
    if (!Array.isArray(rawDict) || rawDict.length === 0)
        return null;
    const localToGlobal = new Int32Array(rawDict.length >>> 1);
    for (let k = 0; k < localToGlobal.length; k++) {
        localToGlobal[k] = slabs.getOrAddTid(rawDict[k << 1], rawDict[(k << 1) + 1]);
    }
    return localToGlobal;
}

function emitAskDocsBucket(indices, allDocs, askNodeMeta, chunkBuf, localToGlobal, nodePr, docBatch, slabs, lensSums, emitFallback, startDocId) {
    let nextDocId = startDocId;
    for (const i of indices) {
        const n = allDocs[i];
        const pre = askNodeMeta ? askNodeMeta.get(n) : null;
        if (chunkBuf && pre) {
            emitPreEncodedAskDoc(docBatch, slabs, lensSums, nextDocId++, n, nodePr(n, i), chunkBuf, pre.off, localToGlobal);
        }
        else if (!chunkBuf && pre?.buf) {
            emitPreEncodedAskDoc(docBatch, slabs, lensSums, nextDocId++, n, nodePr(n, i), pre.buf, pre.off);
        }
        else {
            emitFallback(nextDocId++, n, nodePr(n, i));
        }
    }
    return nextDocId;
}

function emitFullAskDocsLoop(
    allDocs, askNodeMeta, chunkFiles, pageranks, prIsArr, repoRoot, fileLineCache,
    docBatch, slabs, lensSums, vocabCounts,
) {
    const emitFallback = createFallbackAskDocEmitter(repoRoot, fileLineCache, docBatch, slabs, lensSums, vocabCounts);
    const nodePr = (n, i) => (n.kind === "doc" ? 0 : prIsArr ? pageranks[i] : (pageranks?.get(n.id) ?? 0));
    if (!chunkFiles) {
        for (let i = 0; i < allDocs.length; i++) {
            const n = allDocs[i];
            const pre = askNodeMeta ? askNodeMeta.get(n) : null;
            if (pre?.buf) emitPreEncodedAskDoc(docBatch, slabs, lensSums, i + 1, n, nodePr(n, i), pre.buf, pre.off);
            else emitFallback(i + 1, n, nodePr(n, i));
        }
        return;
    }
    const { chunkBuckets, fallbackIndices } = partitionAskDocsByChunk(allDocs, askNodeMeta, chunkFiles.length);
    const chunkTermDicts = askNodeMeta?.chunkTermDicts ?? null;
    let nextDocId = 1;
    let sharedChunkBuf = Buffer.allocUnsafe(1024 * 1024);
    for (let fi = 0; fi < chunkFiles.length; fi++) {
        const sliceRes = chunkFiles[fi] ? readAskChunkFileSlice(chunkFiles[fi], sharedChunkBuf) : { chunkBuf: null, nextShared: sharedChunkBuf };
        sharedChunkBuf = sliceRes.nextShared;
        const localToGlobal = chunkTermDicts ? buildChunkLocalToGlobal(chunkTermDicts[fi], slabs) : null;
        if (chunkTermDicts) chunkTermDicts[fi] = null;
        nextDocId = emitAskDocsBucket(chunkBuckets[fi], allDocs, askNodeMeta, sliceRes.chunkBuf, localToGlobal, nodePr, docBatch, slabs, lensSums, emitFallback, nextDocId);
        docBatch.flush();
        chunkBuckets[fi] = null;
    }
    chunkFiles.length = 0;
    emitAskDocsBucket(fallbackIndices, allDocs, askNodeMeta, null, null, nodePr, docBatch, slabs, lensSums, emitFallback, nextDocId);
}

function writeFullAskIndexTx(store, codeNodes, mdNodes, pageranks, repoRoot, fileLineCache, docsDigest, askNodeMeta = null, workerVocabCounts = null) {
    const existsRow = store.db.prepare(
        "SELECT EXISTS(SELECT 1 FROM ask_docs) AS d, EXISTS(SELECT 1 FROM ask_term_postings) AS t, EXISTS(SELECT 1 FROM ask_vocab) AS v"
    ).get();
    if (existsRow?.d || existsRow?.t || existsRow?.v) {
        store.db.exec("DROP INDEX IF EXISTS idx_ask_postings_doc; DROP INDEX IF EXISTS idx_ask_docs_path; DELETE FROM ask_df; DELETE FROM ask_postings; DELETE FROM ask_term_postings; DELETE FROM ask_docs; DELETE FROM ask_vocab;");
    }
    const allDocs = mdNodes.length > 0 ? [...codeNodes, ...mdNodes] : codeNodes;
    const docBatch = createBatchInserter(store, ASK_DOCS_BATCH_PREFIX, 18, 250);
    const chunkFiles = Array.isArray(askNodeMeta?.chunkFiles) && askNodeMeta.chunkFiles.length > 0 ? askNodeMeta.chunkFiles : null;
    const slabs = createSlabPostingTable();
    const lensSums = emptyFieldLens();
    const vocabCounts = new Map();
    if (Array.isArray(workerVocabCounts)) {
        for (const pairsList of workerVocabCounts) {
            if (!Array.isArray(pairsList)) continue;
            for (const [k, cnt] of pairsList) vocabCounts.set(k, (vocabCounts.get(k) ?? 0) + cnt);
        }
    }
    emitFullAskDocsLoop(allDocs, askNodeMeta, chunkFiles, pageranks, pageranks instanceof Float64Array, repoRoot, fileLineCache, docBatch, slabs, lensSums, vocabCounts);
    docBatch.flush();
    flushFullAskSlabPostings(store, slabs);
    slabs.release();
    flushAskVocabTable(store, vocabCounts);
    store.db.exec("CREATE INDEX IF NOT EXISTS idx_ask_docs_path ON ask_docs(path);");
    const docCount = allDocs.length;
    const avgLens = emptyFieldLens();
    if (docCount > 0) for (const ch of ASK_CHANNELS) avgLens[ch] = lensSums[ch] / docCount;
    setSqliteMetaMany(store, {
        doc_count: String(docCount), avg_lens_json: JSON.stringify(avgLens), lens_sums_json: JSON.stringify(lensSums),
        vocab_ready: "1", postings_packed: "1", docs_hash: docsDigest,
    });
}

function queryAskDocsByPaths(store, pathSet) {
    const out = [];
    const list = [...pathSet];
    const sqlPrefix =
        "SELECT doc_id, node_id, path, kind, name, pagerank, len_name, len_path, len_sig, len_summary, len_literals, len_body, len_exact FROM ask_docs WHERE path IN (";
    for (let off = 0; off < list.length; off += 256) {
        const sub = list.slice(off, off + 256);
        const bucket = pickPow2InBucket(sub.length);
        const placeholders = IN_PLACEHOLDERS_BY_SIZE.get(bucket);
        const rows = prepareStmt(store, `${sqlPrefix}${placeholders})`).all(...padBucketArgs(sub, bucket));
        for (const r of rows)
            out.push(r);
    }
    return out;
}

function collectExplicitStaleAskDocs(store, touchedPaths, docsUnchanged, maxDocId) {
    const staleRows = [];
    const oldPrByNodeId = new Map();
    const seenStaleId = new Set();
    if (touchedPaths.size > 0) {
        for (const r of queryAskDocsByPaths(store, touchedPaths)) {
            if (r.kind === "doc") continue;
            seenStaleId.add(r.doc_id);
            staleRows.push(r);
            oldPrByNodeId.set(r.node_id, Number(r.pagerank ?? 0));
        }
    }
    if (!docsUnchanged) {
        const docRows = prepareStmt(store, "SELECT doc_id, node_id, path, kind, name, pagerank, len_name, len_path, len_sig, len_summary, len_literals, len_body, len_exact FROM ask_docs WHERE kind = 'doc'").all();
        for (const r of docRows) {
            if (seenStaleId.has(r.doc_id)) continue;
            seenStaleId.add(r.doc_id);
            staleRows.push(r);
        }
    }
    return { existingDocRows: null, maxDocId, staleRows, oldPrByNodeId };
}

function collectIncrementalAskStaleDocs(store, codeNodes, touchedPaths, explicitDeletedPaths, docsUnchanged) {
    const maxDocId = Number(prepareStmt(store, "SELECT MAX(doc_id) AS m FROM ask_docs").get()?.m ?? 0);
    if (explicitDeletedPaths !== null) return collectExplicitStaleAskDocs(store, touchedPaths, docsUnchanged, maxDocId);

    const staleRows = [];
    const oldPrByNodeId = new Map();
    const seenStaleId = new Set();
    const existingDocRows = prepareStmt(store, "SELECT doc_id, node_id, path, kind, name, pagerank, len_name, len_path, len_sig, len_summary, len_literals, len_body, len_exact FROM ask_docs").all();
    const existingNodeIds = new Set();
    const codePathSet = new Set(codeNodes.map((n) => n.path).filter(Boolean));
    const codeNodeIdSet = new Set(codeNodes.map((n) => n.id).filter(Boolean));
    const rowsByPath = new Map();
    const markRowStale = (r) => {
        if (seenStaleId.has(r.doc_id)) return;
        seenStaleId.add(r.doc_id);
        staleRows.push(r);
        if (r.kind !== "doc") oldPrByNodeId.set(r.node_id, Number(r.pagerank ?? 0));
    };
    for (const r of existingDocRows) {
        existingNodeIds.add(r.node_id);
        if (r.kind === "doc") { if (!docsUnchanged) markRowStale(r); continue; }
        const pathVanished = !codePathSet.has(r.path);
        if (touchedPaths.has(r.path) || pathVanished || !codeNodeIdSet.has(r.node_id)) {
            markRowStale(r);
            if (!pathVanished && !touchedPaths.has(r.path)) {
                touchedPaths.add(r.path);
                for (const prRow of rowsByPath.get(r.path) ?? []) markRowStale(prRow);
                rowsByPath.delete(r.path);
            }
            continue;
        }
        const arr = rowsByPath.get(r.path) ?? [];
        arr.push(r);
        rowsByPath.set(r.path, arr);
    }
    for (const n of codeNodes) {
        if (touchedPaths.has(n.path) || existingNodeIds.has(n.id)) continue;
        touchedPaths.add(n.path);
        for (const prRow of rowsByPath.get(n.path) ?? []) markRowStale(prRow);
        rowsByPath.delete(n.path);
    }
    return { existingDocRows, maxDocId, staleRows, oldPrByNodeId };
}

function applyAskDfDeltaStatements(store, dfDelta) {
    const selectDf = prepareStmt(store, "SELECT df FROM ask_df WHERE channel = ? AND term = ?");
    const upsertDf = prepareStmt(store, "INSERT OR REPLACE INTO ask_df(channel, term, df) VALUES (?, ?, ?)");
    const deleteDf = prepareStmt(store, "DELETE FROM ask_df WHERE channel = ? AND term = ?");
    for (const [k, delta] of dfDelta) {
        if (delta === 0)
            continue;
        const sep = k.indexOf("\0");
        const ch = k.slice(0, sep);
        const term = k.slice(sep + 1);
        const curRow = selectDf.get(ch, term);
        const nextDf = (curRow ? Number(curRow.df) : 0) + delta;
        if (nextDf <= 0)
            deleteDf.run(ch, term);
        else
            upsertDf.run(ch, term, nextDf);
    }
}

function parseStoredLensSums(rawJson) {
    if (!rawJson)
        return null;
    try {
        const parsed = JSON.parse(rawJson);
        if (!parsed || typeof parsed !== "object")
            return null;
        const out = emptyFieldLens();
        for (const ch of ASK_CHANNELS) {
            const v = Number(parsed[ch]);
            if (!Number.isFinite(v))
                return null;
            out[ch] = v;
        }
        return out;
    }
    catch {
        return null;
    }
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

function fetchExistingPackedPostingsMap(store, ch, terms) {
    const existingByTerm = new Map();
    for (let off = 0; off < terms.length; off += 256) {
        const sub = terms.slice(off, off + 256);
        const bucket = pickPow2InBucket(sub.length);
        const sql = `SELECT term, postings FROM ask_term_postings WHERE channel = ? AND term IN (${IN_PLACEHOLDERS_BY_SIZE.get(bucket)})`;
        const arrStmt = prepareArrayStmt(store, sql);
        const rows = arrStmt ? arrStmt.all(ch, ...padBucketArgs(sub, bucket)) : prepareStmt(store, sql).all(ch, ...padBucketArgs(sub, bucket));
        const isArr = Boolean(arrStmt);
        for (const r of rows) existingByTerm.set(isArr ? r[0] : r.term, decodePostingsBlob(isArr ? r[1] : r.postings));
    }
    return existingByTerm;
}

function findPostingPairLowerBound(prevArr, loStart, prevPairs, targetDocId) {
    let lo = loStart;
    let hi = prevPairs;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (prevArr[mid << 1] < targetDocId) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

function filterStaleIdsBinarySearch(prevArr, staleSorted, mergeScratch) {
    const prevPairs = prevArr.length >>> 1;
    let outLen = 0;
    let srcPair = 0;
    for (const sd of staleSorted) {
        const lo = findPostingPairLowerBound(prevArr, srcPair, prevPairs, sd);
        if (lo > srcPair) {
            const slice = prevArr.subarray(srcPair << 1, lo << 1);
            mergeScratch.set(slice, outLen);
            outLen += slice.length;
        }
        srcPair = (lo < prevPairs && prevArr[lo << 1] === sd) ? lo + 1 : lo;
    }
    if (srcPair < prevPairs) {
        const tail = prevArr.subarray(srcPair << 1);
        mergeScratch.set(tail, outLen);
        outLen += tail.length;
    }
    return outLen;
}

function filterStaleIdsLinear(prevArr, staleDocIds, mergeScratch) {
    let outLen = 0;
    for (let j = 0; j < prevArr.length; j += 2) {
        if (!staleDocIds.has(prevArr[j])) {
            mergeScratch[outLen++] = prevArr[j];
            mergeScratch[outLen++] = prevArr[j + 1];
        }
    }
    return outLen;
}

function filterStaleIdsFromPrevPosting(prevArr, staleSorted, staleDocIds, mergeScratch) {
    if (!prevArr || prevArr.length === 0) return 0;
    if (staleSorted.length === 0) {
        mergeScratch.set(prevArr, 0);
        return prevArr.length;
    }
    if (staleSorted.length <= 32 && prevArr.length >= 64) {
        return filterStaleIdsBinarySearch(prevArr, staleSorted, mergeScratch);
    }
    return filterStaleIdsLinear(prevArr, staleDocIds, mergeScratch);
}

function mergeChannelPackedPostingsTx(store, ch, tm, staleSorted, staleDocIds, scratchState) {
    const terms = [...tm.keys()];
    const existingByTerm = fetchExistingPackedPostingsMap(store, ch, terms);
    const useBatchUpsert = terms.length > 8;
    for (const term of terms) {
        const prevArr = existingByTerm.get(term);
        const added = tm.get(term);
        const maxNeeded = (prevArr ? prevArr.length : 0) + (added ? added.length : 0);
        if (maxNeeded > scratchState.mergeScratch.length) {
            let nextCap = scratchState.mergeScratch.length;
            while (nextCap < maxNeeded) nextCap <<= 1;
            scratchState.mergeScratch = new Int32Array(nextCap);
            scratchState.mergeBytes = new Uint8Array(scratchState.mergeScratch.buffer);
        }
        let outLen = filterStaleIdsFromPrevPosting(prevArr, staleSorted, staleDocIds, scratchState.mergeScratch);
        if (added) for (let j = 0; j < added.length; j++) scratchState.mergeScratch[outLen++] = added[j];
        const nextDf = outLen >>> 1;
        const byteLen = outLen << 2;
        if (nextDf === 0) { scratchState.delTerm.run(ch, term); continue; }
        if (!useBatchUpsert) { scratchState.upsertTerm.run(ch, term, nextDf, scratchState.mergeBytes.subarray(0, byteLen)); continue; }
        let blobArg;
        if (byteLen <= scratchState.mergeArena.length) {
            if (scratchState.mergeArenaOff + byteLen > scratchState.mergeArena.length) scratchState.termMergeBatch.flush();
            scratchState.mergeArena.set(scratchState.mergeBytes.subarray(0, byteLen), scratchState.mergeArenaOff);
            blobArg = scratchState.mergeArena.subarray(scratchState.mergeArenaOff, scratchState.mergeArenaOff + byteLen);
            scratchState.mergeArenaOff += byteLen;
        } else {
            blobArg = scratchState.mergeBytes.slice(0, byteLen);
        }
        scratchState.termMergeBatch.push(ch, term, nextDf, blobArg);
    }
    if (useBatchUpsert) scratchState.termMergeBatch.flush();
}

function removeStalePackedDocsTx(store, staleRows, lensSums, initialDocCount, touchedByChan) {
    const staleDocIds = new Set();
    const selectDocTerms = prepareStmt(store, "SELECT terms_blob FROM ask_docs WHERE doc_id = ?");
    const deleteDocById = prepareStmt(store, "DELETE FROM ask_docs WHERE doc_id = ?");
    let docCount = initialDocCount;
    for (const row of staleRows) {
        const oldDocId = Number(row.doc_id);
        staleDocIds.add(oldDocId);
        docCount = subtractRowLensFromSums(lensSums, row, docCount);
        const dtRow = selectDocTerms.get(oldDocId);
        if (dtRow?.terms_blob) {
            for (const [ch, term] of decodeDocTermsBlob(dtRow.terms_blob)) {
                const tm = touchedByChan.get(ch);
                if (tm && !tm.has(term)) tm.set(term, null);
            }
        }
        deleteDocById.run(oldDocId);
    }
    return { staleDocIds, docCount };
}

function recordInsertedNodeChannels(channels, docId, touchedByChan) {
    for (const ch of ASK_CHANNELS) {
        const tm = touchedByChan.get(ch);
        for (const [term, tf] of channels[ch]) {
            let added = tm.get(term);
            if (!added) tm.set(term, (added = []));
            added.push(docId, tf);
        }
    }
}

function insertIncrementalPackedDocsTx(
    store, nodesToInsert, maxDocId, pageranks, oldPrByNodeId, repoRoot, fileLineCache, lensSums, initialDocCount, touchedByChan,
) {
    const insertDoc = prepareStmt(store, ASK_DOC_INSERT_SQL);
    const pathCache = { path: null, pathMap: null, pathExactMap: null, pathVocabTokens: null };
    let nextDocId = maxDocId + 1;
    let docCount = initialDocCount;
    for (const n of nodesToInsert) {
        const docId = nextDocId++;
        const isDoc = n.kind === "doc";
        const bodyText = isDoc ? (n.body_text ?? "") : resolveBodyTextForNode(n, repoRoot, fileLineCache);
        const { channels, fieldLens } = buildChannelPostings(n, bodyText, pathCache);
        if (!isDoc && n.body_text !== undefined) n.body_text = undefined;
        const pr = isDoc ? 0 : (pageranks ? (pageranks.get(n.id) ?? 0) : (oldPrByNodeId?.get(n.id) ?? 0.05));
        insertDoc.run(
            docId, n.id, n.path ?? "", n.kind ?? "unknown", n.name ?? "", n.span ?? "L1-L1",
            n.signature ?? null, n.summary ?? null, n.exported ? 1 : 0,
            fieldLens.name, fieldLens.path, fieldLens.sig, fieldLens.summary,
            fieldLens.literals, fieldLens.body, fieldLens.exact_ident, pr, encodeDocTermsBlob(channels),
        );
        recordInsertedNodeChannels(channels, docId, touchedByChan);
        if (lensSums) {
            for (const ch of ASK_CHANNELS) lensSums[ch] += fieldLens[ch];
            docCount++;
        }
    }
    return docCount;
}

function createPackedMergeScratchState(store) {
    const mergeScratch = new Int32Array(4096);
    const scratchState = {
        mergeScratch,
        mergeBytes: new Uint8Array(mergeScratch.buffer),
        mergeArena: new Uint8Array(256 * 1024),
        mergeArenaOff: 0,
        upsertTerm: prepareStmt(store, "INSERT OR REPLACE INTO ask_term_postings(channel, term, df, postings) VALUES (?, ?, ?, ?)"),
        termMergeBatch: null,
        delTerm: prepareStmt(store, "DELETE FROM ask_term_postings WHERE channel = ? AND term = ?"),
    };
    scratchState.termMergeBatch = createBatchInserter(
        store, "INSERT OR REPLACE INTO ask_term_postings(channel, term, df, postings)", 4, 64,
        () => { scratchState.mergeArenaOff = 0; },
    );
    return scratchState;
}

function updateIncrementalPackedPostingsTx(
    store, staleRows, nodesToInsert, maxDocId, pageranks, oldPrByNodeId, repoRoot, fileLineCache, lensSums, initialDocCount,
) {
    const touchedByChan = new Map(ASK_CHANNELS.map((ch) => [ch, new Map()]));
    const removed = removeStalePackedDocsTx(store, staleRows, lensSums, initialDocCount, touchedByChan);
    const docCount = insertIncrementalPackedDocsTx(
        store, nodesToInsert, maxDocId, pageranks, oldPrByNodeId, repoRoot, fileLineCache, lensSums, removed.docCount, touchedByChan,
    );
    const staleSorted = [...removed.staleDocIds].sort((a, b) => a - b);
    const scratchState = createPackedMergeScratchState(store);
    for (const [ch, tm] of touchedByChan) {
        if (tm.size > 0) mergeChannelPackedPostingsTx(store, ch, tm, staleSorted, removed.staleDocIds, scratchState);
    }
    return docCount;
}

function updateIncrementalUnpackedPostingsTx(
    store, staleRows, nodesToInsert, maxDocId, pageranks, oldPrByNodeId, repoRoot, fileLineCache, lensSums, docCount,
) {
    const dfDelta = new Map();
    const bumpDf = (ch, term, delta) => { const k = `${ch}\0${term}`; dfDelta.set(k, (dfDelta.get(k) ?? 0) + delta); };
    const selectDocPostings = prepareStmt(store, "SELECT channel, term FROM ask_postings WHERE doc_id = ?");
    const deletePostingsByDoc = prepareStmt(store, "DELETE FROM ask_postings WHERE doc_id = ?");
    const deleteDocById = prepareStmt(store, "DELETE FROM ask_docs WHERE doc_id = ?");
    for (const row of staleRows) {
        docCount = subtractRowLensFromSums(lensSums, row, docCount);
        for (const prRow of selectDocPostings.all(row.doc_id)) bumpDf(prRow.channel, prRow.term, -1);
        deletePostingsByDoc.run(row.doc_id);
        deleteDocById.run(row.doc_id);
    }
    const insertDoc = prepareStmt(store, ASK_DOC_INSERT_SQL);
    const insertPosting = prepareStmt(store, "INSERT INTO ask_postings(channel, term, doc_id, tf) VALUES (?, ?, ?, ?)");
    let nextDocId = maxDocId + 1;
    for (const n of nodesToInsert) {
        const fl = insertSingleAskDoc(n, nextDocId++, pageranks, oldPrByNodeId, repoRoot, fileLineCache, insertDoc, insertPosting, (ch, term) => bumpDf(ch, term, 1));
        if (lensSums) { for (const ch of ASK_CHANNELS) lensSums[ch] += fl[ch]; docCount++; }
    }
    applyAskDfDeltaStatements(store, dfDelta);
    return docCount;
}

function writeIncrementalAskIndexTx(
    store, codeNodes, mdNodes, dirtyPaths, deletedPaths, pageranks, repoRoot, fileLineCache, docsDigest, prevMeta, docsUnchanged, existingDocCount, prevTouchedNodes, dirtyNodes,
) {
    const touchedPaths = new Set([...(dirtyPaths ?? []), ...(deletedPaths ?? [])]);
    const { existingDocRows, maxDocId, staleRows, oldPrByNodeId } = collectIncrementalAskStaleDocs(
        store, codeNodes, touchedPaths, deletedPaths, docsUnchanged,
    );
    const lensSums = parseStoredLensSums(prevMeta?.lens_sums_json);
    let docCount = Number(prevMeta?.doc_count ?? existingDocCount);
    if (!Number.isFinite(docCount) || docCount < 0) docCount = existingDocCount;
    const packedMode = prevMeta?.postings_packed === "1";
    const vocabDelta = new Map();
    if (prevMeta?.vocab_ready === "1") {
        const oldVocabNodes = Array.isArray(prevTouchedNodes)
            ? prevTouchedNodes
            : staleRows.filter((r) => r.kind !== "doc").map((r) => ({ id: r.node_id, path: r.path, kind: r.kind, name: r.name, owner: inferOwnerFromNodeId(r.node_id) }));
        collectNodeVocabDeltas(oldVocabNodes, vocabDelta, -1);
    }
    const deletedSet = deletedPaths ?? new Set();
    const dirtyCodeNodes = Array.isArray(dirtyNodes)
        ? (deletedSet.size === 0 ? dirtyNodes : dirtyNodes.filter((n) => !deletedSet.has(n.path)))
        : codeNodes.filter((n) => touchedPaths.has(n.path) && !deletedSet.has(n.path));
    const nodesToInsert = [...dirtyCodeNodes, ...(docsUnchanged ? [] : mdNodes)];
    if (prevMeta?.vocab_ready === "1") {
        collectNodeVocabDeltas(dirtyCodeNodes, vocabDelta, 1);
        applyAskVocabDeltasTx(store, vocabDelta);
    } else {
        writeFullAskVocabTx(store, codeNodes);
    }
    docCount = packedMode
        ? updateIncrementalPackedPostingsTx(store, staleRows, nodesToInsert, maxDocId, pageranks, oldPrByNodeId, repoRoot, fileLineCache, lensSums, docCount)
        : updateIncrementalUnpackedPostingsTx(store, staleRows, nodesToInsert, maxDocId, pageranks, oldPrByNodeId, repoRoot, fileLineCache, lensSums, docCount);

    if (pageranks && pageranks.size > 0) {
        const updatePr = prepareStmt(store, "UPDATE ask_docs SET pagerank = ? WHERE doc_id = ?");
        const allCodeRows = existingDocRows ?? prepareStmt(store, "SELECT doc_id, node_id, path, kind, pagerank FROM ask_docs WHERE kind != 'doc'").all();
        for (const r of allCodeRows) {
            if (r.kind === "doc" || touchedPaths.has(r.path)) continue;
            const nextPr = pageranks.get(r.node_id) ?? 0;
            if (Math.abs((r.pagerank ?? 0) - nextPr) > 1e-6) updatePr.run(nextPr, r.doc_id);
        }
    }
    let finalSums = lensSums;
    let avgLens;
    if (finalSums) {
        avgLens = emptyFieldLens();
        if (docCount > 0) for (const ch of ASK_CHANNELS) avgLens[ch] = finalSums[ch] / docCount;
    } else {
        const computed = computeAvgLensAndDfSql(store);
        docCount = computed.docCount;
        avgLens = computed.avgLens;
        finalSums = computed.sums;
    }
    setSqliteMetaMany(store, {
        doc_count: String(docCount), avg_lens_json: JSON.stringify(avgLens), lens_sums_json: JSON.stringify(finalSums),
        vocab_ready: "1", ...(packedMode ? { postings_packed: "1" } : {}), docs_hash: docsDigest,
    });
}

function resolveAskMarkdownDocsForWrite(opts, repoRoot, canIncremental, prevMeta) {
    if (opts.includeDocs === false) {
        return { mdNodes: [], docsDigest: "disabled", docsUnchanged: Boolean(canIncremental && prevMeta?.docs_hash === "disabled") };
    }
    if (Array.isArray(opts.markdownDocs)) {
        const resolved = resolvePreloadedMarkdownDocs(opts.markdownDocs, opts.docsDigest, canIncremental ? prevMeta?.docs_hash : undefined);
        return { ...resolved, docsUnchanged: Boolean(canIncremental && prevMeta?.docs_hash !== undefined && prevMeta.docs_hash === resolved.docsDigest) };
    }
    if (canIncremental && typeof opts.docsDigest === "string" && prevMeta?.docs_hash === opts.docsDigest) {
        return { mdNodes: [], docsDigest: opts.docsDigest, docsUnchanged: true };
    }
    const loaded = loadAskMarkdownDocs(repoRoot, opts.includeDocs);
    const docsDigest = typeof opts.docsDigest === "string" ? opts.docsDigest : loaded.docsDigest;
    return { mdNodes: loaded.mdNodes, docsDigest, docsUnchanged: Boolean(canIncremental && prevMeta?.docs_hash !== undefined && prevMeta.docs_hash === docsDigest) };
}

/**
 * Write multi-channel BM25 postings (`name`, `path`, `sig`, `summary`, `literals`,
 * `body`, `stem`, `exact_ident`) plus markdown `doc` sections into `<outDir>/.cache/index.sqlite`
 * inside a single `BEGIN IMMEDIATE ... COMMIT` transaction.
 *
 * Supports incremental `dirtyPaths` / `deletedPaths` updates when `index.sqlite` is populated.
 */
export function writeAskIndex(outDir, graph, optsOrPrior) {
    const opts = normalizeWriteOpts(optsOrPrior);
    const store = openSqliteStore(outDir, { create: true });
    const repoRoot = inferRepoRoot(outDir, opts);
    const rawNodes = (graph?.nodes ?? []).filter((n) => !isArtifactNode(n));
    const codeNodes = opts.alreadySorted ? rawNodes : [...rawNodes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const filteredDirtyNodes = Array.isArray(opts.dirtyNodes) ? opts.dirtyNodes.filter((n) => !isArtifactNode(n)) : opts.dirtyNodes;
    const filteredPrevTouched = Array.isArray(opts.prevTouchedNodes) ? opts.prevTouchedNodes.filter((n) => !isArtifactNode(n)) : opts.prevTouchedNodes;
    const dirtyPaths = opts.dirtyPaths ? new Set(opts.dirtyPaths) : null;
    const deletedPaths = opts.deletedPaths ? new Set(opts.deletedPaths) : null;
    const forceFull = opts.fullRebuild === true || (!dirtyPaths && !deletedPaths);
    const metaSnap = !forceFull ? getAllSqliteMeta(store) : null;
    let existingDocCount = 0;
    if (!forceFull) {
        const metaCount = Number(metaSnap?.doc_count ?? 0);
        existingDocCount = Number.isFinite(metaCount) && metaCount > 0 ? metaCount : Number(prepareStmt(store, "SELECT COUNT(*) AS cnt FROM ask_docs").get()?.cnt ?? 0);
    }
    const canIncremental = !forceFull && existingDocCount > 0;
    const prevMeta = canIncremental ? metaSnap : null;
    const touchedCount = (dirtyPaths?.size ?? 0) + (deletedPaths?.size ?? 0);
    const providedPr = opts.pageranks;
    const prUsable = providedPr && (!(providedPr instanceof Float64Array) || providedPr.length === codeNodes.length);
    const pageranks = prUsable
        ? providedPr
        : (!canIncremental
            ? computeStaticPagerankArray(codeNodes, graph?.edges ?? [])
            : touchedCount > 32 ? computeStaticPageranks(codeNodes, graph?.edges ?? []) : null);
    const { mdNodes, docsDigest, docsUnchanged } = resolveAskMarkdownDocsForWrite(opts, repoRoot, canIncremental, prevMeta);
    const legacyAlreadyCleaned = prevMeta ? prevMeta.legacy_cleaned === "1" : getSqliteMeta(store, "legacy_cleaned") === "1";

    withSqliteTransaction(store, () => {
        const fileLineCache = new Map();
        if (!canIncremental) {
            writeFullAskIndexTx(store, codeNodes, mdNodes, pageranks, repoRoot, fileLineCache, docsDigest, opts.askNodeMeta ?? null, opts.workerVocabCounts ?? null);
            return;
        }
        writeIncrementalAskIndexTx(store, codeNodes, mdNodes, dirtyPaths, deletedPaths, pageranks, repoRoot, fileLineCache, docsDigest, prevMeta, docsUnchanged, existingDocCount, filteredPrevTouched, filteredDirtyNodes);
    });
    if (!legacyAlreadyCleaned) {
        cleanupLegacyCacheFiles(outDir);
        withSqliteTransaction(store, () => setSqliteMetaMany(store, { legacy_cleaned: "1" }));
    }
    if (store.txDepth === 0) checkpointSqliteStore(outDir, "PASSIVE");
    invalidateLocalAskCaches(outDir);
    return sqliteStorePath(outDir);
}
