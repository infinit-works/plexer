import { openSync, writeSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { encodeWorkerAskFile } from "../ask/worker-encode.js";
import { tryCloseSync } from "../util/fs.js";
import { contentHash } from "../util/id.js";
import { readSourceFile } from "../util/source.js";

const DEPTH_SPEC_LOADERS = {
    typescript: () => import("./extract/ts-js.js").then((m) => ["typescript", m.tsJsSpec]),
    tsx: () => import("./extract/ts-js.js").then((m) => ["tsx", m.tsJsSpec]),
    python: () => import("./extract/python.js").then((m) => ["python", m.pythonSpec]),
    go: () => import("./extract/go.js").then((m) => ["go", m.goSpec]),
    java: () => import("./extract/java.js").then((m) => ["java", m.javaSpec]),
    kotlin: () => import("./extract/kotlin.js").then((m) => ["kotlin", m.kotlinSpec]),
    swift: () => import("./extract/swift.js").then((m) => ["swift", m.swiftSpec]),
    php: () => import("./extract/php.js").then((m) => ["php", m.phpSpec]),
    r: () => import("./extract/r.js").then((m) => ["r", m.rSpec]),
};

let genericModPromise = null;
let containerModPromise = null;
const loadedDepthSpecs = {};
let depthExtractorFn = null;
const loadGenericMod = () => (genericModPromise ??= import("./generic.js"));
const loadContainerMod = () => (containerModPromise ??= import("./container.js"));

async function loadDepthModForLangs(depthLangs) {
    if (!depthLangs || depthLangs.size === 0)
        return null;
    const missing = [];
    for (const lang of depthLangs) {
        if (!loadedDepthSpecs[lang] && DEPTH_SPEC_LOADERS[lang])
            missing.push(DEPTH_SPEC_LOADERS[lang]());
    }
    const [coreMod, loadedPairs] = await Promise.all([
        import("./extract/core.js"),
        missing.length > 0 ? Promise.all(missing) : Promise.resolve([]),
    ]);
    for (const [lang, spec] of loadedPairs)
        loadedDepthSpecs[lang] = spec;
    if (!depthExtractorFn || loadedPairs.length > 0)
        depthExtractorFn = coreMod.createDepthExtractor(loadedDepthSpecs);
    await coreMod.warmDepthGrammars(depthLangs);
    return { extractFile: depthExtractorFn };
}

function extractSingleWorkerItem(it, source, mods, bodyHash) {
    if (it.lang) return mods.depthMod.extractFile(it.rel, source, it.lang, { bodyHash });
    if (it.containerName) return mods.containerMod.extractContainer(it.rel, source, mods.containerMod.containerLangOf(it.rel));
    if (it.genericName) {
        return mods.genericMod.extractGeneric(
            it.rel, source, mods.genericMod.genericLangOf(it.rel)?.name ?? it.genericName,
            it.luauMode ? { luauMode: true } : null,
        );
    }
    return null;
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

function processSingleWorkerItem(it, mods, collectAskPayloads, vocabCounts, askState) {
    let source = null;
    try { source = readSourceFile(it.abs); }
    catch (err) {
        return { rel: it.rel, size: it.size, mtimeMs: it.mtimeMs, hash: "", label: it.label, nodes: [], rawEdges: [], error: `${it.rel}: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (source === null) {
        return { rel: it.rel, size: it.size, mtimeMs: it.mtimeMs, hash: "", label: it.label, nodes: [], rawEdges: [], error: null };
    }
    const hash = contentHash(source);
    try {
        const extracted = extractSingleWorkerItem(it, source, mods, hash);
        const nodes = extracted?.nodes ?? [];
        const warning = extracted?.warning ?? null;
        const relOffsets = collectAskPayloads && askState.fd >= 0 && nodes.length > 0 ? [] : null;
        const askBuf = collectAskPayloads && nodes.length > 0
            ? encodeWorkerAskFile(nodes, vocabCounts, relOffsets, askState.dict)
            : null;
        if (askBuf && askState.fd >= 0) {
            const baseOff = appendWorkerAskChunk(askState, askBuf);
            for (let oi = 0; oi < relOffsets.length; oi++) relOffsets[oi] += baseOff;
            return { rel: it.rel, size: it.size, mtimeMs: it.mtimeMs, hash, label: it.label, nodes, rawEdges: extracted?.rawEdges ?? [], askOffs: relOffsets, error: null, ...(warning ? { warning } : {}) };
        }
        return {
            rel: it.rel, size: it.size, mtimeMs: it.mtimeMs, hash, label: it.label,
            nodes, rawEdges: extracted?.rawEdges ?? [], ...(askBuf ? { askBuf: new Uint8Array(askBuf) } : {}), error: null, ...(warning ? { warning } : {}),
        };
    } catch (err) {
        return { rel: it.rel, size: it.size, mtimeMs: it.mtimeMs, hash, label: it.label, nodes: [], rawEdges: [], error: `${it.rel}: parse failed — ${err instanceof Error ? err.message : String(err)}` };
    }
}

async function runWorkerBatch(rawItems, collectAskPayloads = false, askChunkPath = null) {
    const items = Array.isArray(rawItems) ? rawItems : [];
    const depthLangs = new Set();
    const genericLangs = new Set();
    const containerLangs = new Set();
    for (const it of items) {
        if (it.lang) depthLangs.add(it.lang);
        if (it.genericName) genericLangs.add(it.genericName);
        if (it.luauMode) genericLangs.add("luau");
        if (it.containerName) containerLangs.add(it.containerName);
    }
    const [depthMod, genericMod, containerMod] = await Promise.all([
        loadDepthModForLangs(depthLangs),
        genericLangs.size ? loadGenericMod().then(async (m) => { await m.warmGenericGrammars(genericLangs); return m; }) : Promise.resolve(null),
        containerLangs.size ? loadContainerMod().then(async (m) => { await m.warmContainerGrammars(containerLangs); return m; }) : Promise.resolve(null),
    ]);
    const mods = { depthMod, genericMod, containerMod };
    const vocabCounts = collectAskPayloads ? new Map() : null;
    const fd = collectAskPayloads && askChunkPath ? openSync(askChunkPath, "w") : -1;
    const askState = {
        fd,
        dict: fd >= 0 ? { chMaps: Array.from({ length: 8 }, () => new Map()), entries: [] } : null,
        cursor: 0,
        buf: fd >= 0 ? Buffer.allocUnsafe(1024 * 1024) : null,
    };
    const results = new Array(items.length);
    try {
        for (let i = 0; i < items.length; i++) results[i] = processSingleWorkerItem(items[i], mods, collectAskPayloads, vocabCounts, askState);
        for (let written = 0; askState.fd >= 0 && written < askState.cursor;) {
            written += writeSync(askState.fd, askState.buf, written, askState.cursor - written);
        }
    } finally {
        if (askState.fd >= 0) tryCloseSync(askState.fd);
    }
    return {
        results,
        vocabPairs: vocabCounts ? [...vocabCounts.entries()] : null,
        ...(askState.fd >= 0 && askState.cursor > 0 ? { askChunkPath, termDict: askState.dict?.entries ?? null } : {}),
    };
}

if (parentPort && workerData) {
    runWorkerBatch(workerData.items, Boolean(workerData.collectAskPayloads), workerData.askChunkPath ?? null)
        .then((payload) => parentPort.postMessage(payload))
        .catch((err) => {
            parentPort.postMessage({
                fatal: err instanceof Error ? err.stack || err.message : String(err),
            });
        });
}
else if (typeof process.send === "function") {
    process.once("disconnect", () => process.exit(0));
    process.once("message", (msg) => {
        runWorkerBatch(msg?.items, Boolean(msg?.collectAskPayloads), msg?.askChunkPath ?? null)
            .then((payload) => {
                process.send(payload);
            })
            .catch((err) => {
                process.send(
                    { fatal: err instanceof Error ? err.stack || err.message : String(err) },
                    () => process.exit(1),
                );
            });
    });
}
