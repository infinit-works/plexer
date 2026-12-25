import { openSync, writeSync } from "node:fs";
import { wordsOfFile } from "../ask/words.js";
import { encodeWorkerAskFile } from "../ask/worker-encode.js";
import { tryCloseSync } from "../util/fs.js";
import { contentHash } from "../util/id.js";
import { readSourceFileUncached } from "../util/read-cache.js";
import { astCasLangKey, readAstCasEntry, writeAstCasEntry } from "./ast-cas.js";

const DEPTH_SPEC_MODULES = {
    typescript: ["./extract/ts-js.js", "tsJsSpec"],
    tsx: ["./extract/ts-js.js", "tsJsSpec"],
    python: ["./extract/python.js", "pythonSpec"],
    go: ["./extract/go.js", "goSpec"],
    java: ["./extract/java.js", "javaSpec"],
    kotlin: ["./extract/kotlin.js", "kotlinSpec"],
    swift: ["./extract/swift.js", "swiftSpec"],
    php: ["./extract/php.js", "phpSpec"],
    r: ["./extract/r.js", "rSpec"],
};

let genericModPromise = null;
let containerModPromise = null;
const loadedDepthSpecs = {};
let depthExtractorFn = null;

async function loadDepthModForLangs(depthLangs) {
    if (!depthLangs?.size) return null;
    const missing = [...depthLangs]
        .filter((l) => !loadedDepthSpecs[l] && DEPTH_SPEC_MODULES[l])
        .map((l) => import(DEPTH_SPEC_MODULES[l][0]).then((m) => [l, m[DEPTH_SPEC_MODULES[l][1]]]));
    const [coreMod, loadedPairs] = await Promise.all([
        import("./extract/core.js"),
        missing.length ? Promise.all(missing) : [],
    ]);
    for (const [lang, spec] of loadedPairs) loadedDepthSpecs[lang] = spec;
    if (!depthExtractorFn || loadedPairs.length > 0) depthExtractorFn = coreMod.createDepthExtractor(loadedDepthSpecs);
    await coreMod.warmDepthGrammars(depthLangs);
    return { extractFile: depthExtractorFn };
}

function appendWorkerAskChunk(askState, askBuf) {
    const needEnd = askState.cursor + askBuf.byteLength;
    if (needEnd > askState.buf.length) {
        let nextCap = askState.buf.length;
        while (nextCap < needEnd) nextCap <<= 1;
        const grown = Buffer.allocUnsafe(nextCap);
        if (askState.cursor > 0) askState.buf.copy(grown, 0, 0, askState.cursor);
        askState.buf = grown;
    }
    askState.buf.set(askBuf, askState.cursor);
    const baseOff = askState.cursor;
    askState.cursor = needEnd;
    return baseOff;
}

function workerCasLangKey(it) {
    return astCasLangKey({
        lang: it.lang || null,
        container: it.containerName ? { name: it.containerName } : null,
        generic: it.genericName ? { name: it.genericName } : null,
        luauMode: Boolean(it.luauMode),
    });
}

function finalizeWorkerResult(base, hash, source, nodes, rawEdges, warningObj, casHit, collectAskPayloads, vocabCounts, askState) {
    const words = collectAskPayloads ? { words: wordsOfFile(nodes, source) } : {};
    const relOffsets = collectAskPayloads && askState.fd >= 0 && nodes.length > 0 ? [] : null;
    const askBuf = collectAskPayloads && nodes.length > 0 ? encodeWorkerAskFile(nodes, vocabCounts, relOffsets, askState.dict) : null;
    if (askBuf && askState.fd >= 0) {
        const baseOff = appendWorkerAskChunk(askState, askBuf);
        for (let oi = 0; oi < relOffsets.length; oi++) relOffsets[oi] += baseOff;
        return { ...base, ...words, hash, nodes, rawEdges, askOffs: relOffsets, error: null, ...(casHit ? { casHit: true } : {}), ...warningObj };
    }
    return { ...base, ...words, hash, nodes, rawEdges, ...(askBuf ? { askBuf: new Uint8Array(askBuf) } : {}), error: null, ...(casHit ? { casHit: true } : {}), ...warningObj };
}

function parseSingleWorkerMiss(miss, mods, collectAskPayloads, vocabCounts, askState, casWriteStamp, deferredCas, adapters = null) {
    const { it, base, source, hash, langKey } = miss;
    try {
        const extracted = it.lang
            ? mods.depthMod.extractFile(it.rel, source, it.lang, adapters ? { bodyHash: hash, adapters } : { bodyHash: hash })
            : it.containerName
                ? mods.containerMod.extractContainer(it.rel, source, mods.containerMod.containerLangOf(it.rel))
                : it.genericName
                    ? mods.genericMod.extractGeneric(it.rel, source, mods.genericMod.genericLangOf(it.rel)?.name ?? it.genericName, it.luauMode ? { luauMode: true } : null)
                    : null;
        const nodes = extracted?.nodes ?? [];
        const rawEdges = extracted?.rawEdges ?? [];
        const warningObj = extracted?.warning ? { warning: extracted.warning } : {};
        if (casWriteStamp && !extracted?.warning && langKey) {
            // Search encoding clears body_text before deferred cache writes run.
            const cachedNodes = deferredCas && collectAskPayloads
                ? nodes.map((n) => n.body_text === undefined ? n : { ...n })
                : nodes;
            const entry = { stamp: casWriteStamp, relPath: it.rel, hash, langKey, nodes: cachedNodes, rawEdges };
            if (deferredCas) deferredCas.push(entry);
            else writeAstCasEntry(entry);
        }
        return finalizeWorkerResult(base, hash, source, nodes, rawEdges, warningObj, false, collectAskPayloads, vocabCounts, askState);
    } catch (err) {
        return { ...base, hash, nodes: [], rawEdges: [], error: `${it.rel}: parse failed — ${err instanceof Error ? err.message : String(err)}` };
    }
}

async function runWorkerBatch(rawItems, collectAskPayloads = false, askChunkPath = null, casReadStamp = null, casWriteStamp = null, adapters = null) {
    const items = Array.isArray(rawItems) ? rawItems : [];
    const vocabCounts = collectAskPayloads ? new Map() : null;
    const fd = collectAskPayloads && askChunkPath ? openSync(askChunkPath, "wx", 0o600) : -1;
    const askState = {
        fd,
        dict: fd >= 0 ? { chMaps: Array.from({ length: 8 }, () => new Map()), entries: [] } : null,
        cursor: 0,
        buf: fd >= 0 ? Buffer.allocUnsafe(1024 * 1024) : null,
    };
    const results = new Array(items.length);
    const misses = [];
    const depthLangs = new Set();
    const genericLangs = new Set();
    const containerLangs = new Set();
    const prewarmPromise = !casReadStamp ? (() => {
        for (const it of items) {
            if (it.lang) depthLangs.add(it.lang);
            if (it.genericName) genericLangs.add(it.genericName);
            if (it.luauMode) genericLangs.add("luau");
            if (it.containerName) containerLangs.add(it.containerName);
        }
        return Promise.all([
            loadDepthModForLangs(depthLangs),
            genericLangs.size ? (genericModPromise ??= import("./generic.js")).then(async (m) => { await m.warmGenericGrammars(genericLangs); return m; }) : null,
            containerLangs.size ? (containerModPromise ??= import("./container.js")).then(async (m) => { await m.warmContainerGrammars(containerLangs); return m; }) : null,
        ]);
    })() : null;
    try {
        if (prewarmPromise) {
            const [depthMod, genericMod, containerMod] = await prewarmPromise;
            const mods = { depthMod, genericMod, containerMod };
            const deferredCas = (casWriteStamp && items.length > 64) ? [] : null;
            for (let i = 0; i < items.length; i++) {
                const it = items[i];
                const base = { rel: it.rel, size: it.size, mtimeMs: it.mtimeMs, label: it.label };
                let source = null;
                try { source = it.prepared?.source ?? readSourceFileUncached(it.abs); }
                catch (err) {
                    results[i] = { ...base, hash: "", nodes: [], rawEdges: [], error: `${it.rel}: ${err instanceof Error ? err.message : String(err)}` };
                    continue;
                }
                if (source === null) {
                    results[i] = { ...base, hash: "", nodes: [], rawEdges: [], error: null };
                    continue;
                }
                const hash = it.prepared?.hash ?? contentHash(source);
                const langKey = casWriteStamp ? workerCasLangKey(it) : null;
                results[i] = parseSingleWorkerMiss({ idx: i, it, base, source, hash, langKey }, mods, collectAskPayloads, vocabCounts, askState, casWriteStamp, deferredCas, adapters);
            }
            for (let written = 0; askState.fd >= 0 && written < askState.cursor;) {
                written += writeSync(askState.fd, askState.buf, written, askState.cursor - written);
            }
            scheduleDeferredCas(deferredCas);
            return {
                results,
                vocabPairs: vocabCounts,
                ...(askState.fd >= 0 && askState.cursor > 0 ? { askChunkPath, termDict: askState.dict?.entries ?? null } : {}),
            };
        }
        for (let i = 0; i < items.length; i++) {
            const it = items[i];
            const base = { rel: it.rel, size: it.size, mtimeMs: it.mtimeMs, label: it.label };
            let source = null;
            try { source = it.prepared?.source ?? readSourceFileUncached(it.abs); }
            catch (err) {
                results[i] = { ...base, hash: "", nodes: [], rawEdges: [], error: `${it.rel}: ${err instanceof Error ? err.message : String(err)}` };
                continue;
            }
            if (source === null) {
                results[i] = { ...base, hash: "", nodes: [], rawEdges: [], error: null };
                continue;
            }
            const hash = it.prepared?.hash ?? contentHash(source);
            const langKey = (casReadStamp || casWriteStamp) ? workerCasLangKey(it) : null;
            if (!it.prepared && casReadStamp && langKey) {
                const hit = readAstCasEntry({ stamp: casReadStamp, relPath: it.rel, hash, langKey });
                if (hit) {
                    results[i] = finalizeWorkerResult(base, hash, source, hit.nodes, hit.rawEdges, {}, true, collectAskPayloads, vocabCounts, askState);
                    continue;
                }
            }
            if (it.lang) depthLangs.add(it.lang);
            if (it.genericName) genericLangs.add(it.genericName);
            if (it.luauMode) genericLangs.add("luau");
            if (it.containerName) containerLangs.add(it.containerName);
            misses.push({ idx: i, it, base, source, hash, langKey });
        }
        const deferredCas = (casWriteStamp && misses.length > 64) ? [] : null;
        if (misses.length > 0) {
            const [depthMod, genericMod, containerMod] = await Promise.all([
                loadDepthModForLangs(depthLangs),
                genericLangs.size ? (genericModPromise ??= import("./generic.js")).then(async (m) => { await m.warmGenericGrammars(genericLangs); return m; }) : null,
                containerLangs.size ? (containerModPromise ??= import("./container.js")).then(async (m) => { await m.warmContainerGrammars(containerLangs); return m; }) : null,
            ]);
            const mods = { depthMod, genericMod, containerMod };
            for (let m = 0; m < misses.length; m++) {
                const miss = misses[m];
                results[miss.idx] = parseSingleWorkerMiss(miss, mods, collectAskPayloads, vocabCounts, askState, casWriteStamp, deferredCas, adapters);
                misses[m] = null;
            }
        }
        for (let written = 0; askState.fd >= 0 && written < askState.cursor;) {
            written += writeSync(askState.fd, askState.buf, written, askState.cursor - written);
        }
        scheduleDeferredCas(deferredCas);
    } finally {
        if (askState.fd >= 0) tryCloseSync(askState.fd);
    }
    return {
        results,
        vocabPairs: vocabCounts,
        ...(askState.fd >= 0 && askState.cursor > 0 ? { askChunkPath, termDict: askState.dict?.entries ?? null } : {}),
    };
}

const pendingDeferredCas = [];

function flushPendingDeferredCas(budgetMs = 0) {
    const deadline = budgetMs > 0 ? Date.now() + budgetMs : 0;
    while (pendingDeferredCas.length > 0) {
        const batch = pendingDeferredCas[0];
        let done = true;
        for (let i = 0; i < batch.length; i++) {
            if (batch[i]) {
                writeAstCasEntry(batch[i]);
                batch[i] = null;
                if (deadline && Date.now() >= deadline) { done = false; break; }
            }
        }
        if (done) pendingDeferredCas.shift();
        else break;
    }
}

function scheduleDeferredCas(deferredCas) {
    if (!deferredCas?.length) return;
    pendingDeferredCas.push(deferredCas);
}

if (typeof process.send === "function") {
    process.once("disconnect", () => process.exit(0));
    process.on("message", (msg) => {
        if (msg?.shutdown) { flushPendingDeferredCas(25); process.exit(0); return; }
        runWorkerBatch(msg?.items, Boolean(msg?.collectAskPayloads), msg?.askChunkPath ?? null, msg?.casReadStamp ?? null, msg?.casWriteStamp ?? null, msg?.adapters ?? null)
            .then((payload) => process.send(payload, () => { if (pendingDeferredCas.length) setImmediate(flushPendingDeferredCas); }))
            .catch((err) => process.send({ fatal: err instanceof Error ? err.stack || err.message : String(err) }, () => process.exit(1)));
    });
}
