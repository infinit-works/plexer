/**
 * Serialize a {@link GraphV1} to `<contextDir>/.graph/wiring.json`.
 */
import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fsyncSync, mkdirSync, openSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { tryCloseSync, tryRmSync, writeAllSync, writeFileAtomic } from "../util/fs.js";
import { contentHash } from "../util/id.js";

let writeSeq = 0;

export function compareUtf16(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}

export function edgeOrder(a, b) {
    return compareUtf16(a.source, b.source) || compareUtf16(a.relation, b.relation) || compareUtf16(a.target, b.target);
}

function stripBodyText(node) {
    if (node.body_text === undefined) return node;
    const { body_text: _ignored, ...rest } = node;
    return rest;
}

function sortedNodesEdges(graph, opts) {
    const already = Boolean(opts?.alreadySorted);
    return {
        nodes: already ? graph.nodes : [...graph.nodes].sort((a, b) => compareUtf16(a.id, b.id)),
        edges: already ? graph.edges : [...graph.edges].sort(edgeOrder),
    };
}

export function serializeGraph(graph, opts = {}) {
    const { nodes, edges } = sortedNodesEdges(graph, opts);
    const json = JSON.stringify({ ...graph, nodes: nodes.map(stripBodyText), edges });
    return { json, graphHash: contentHash(json) };
}

export function writeSerializedGraph(json, outDir) {
    const path = join(outDir, ".graph", "wiring.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileAtomic(path, json);
    return path;
}

export function writeGraphStreaming(graph, outDir, opts = {}) {
    const keys = Object.keys(graph);
    if (keys.length !== 3 || !Object.hasOwn(graph, "meta") || !Object.hasOwn(graph, "nodes") || !Object.hasOwn(graph, "edges")) {
        const { json, graphHash } = serializeGraph(graph, opts);
        writeSerializedGraph(json, outDir);
        return graphHash;
    }
    const { nodes, edges } = sortedNodesEdges(graph, opts);
    const path = join(outDir, ".graph", "wiring.json");
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.${++writeSeq}.tmp`;
    const hash = createHash("sha256");
    let fd = null;
    const emit = (chunk) => { hash.update(chunk); writeAllSync(fd, chunk); };
    const emitArray = (items, mapItem) => {
        emit("[");
        for (let off = 0; off < items.length; off += 256) {
            const end = Math.min(items.length, off + 256);
            const parts = new Array(end - off);
            for (let i = off; i < end; i++) parts[i - off] = JSON.stringify(mapItem ? mapItem(items[i]) : items[i]);
            emit((off === 0 ? "" : ",") + parts.join(","));
        }
        emit("]");
    };
    try {
        const openFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
        fd = openSync(tmp, openFlags, 0o666);
        emit(`{"meta":${JSON.stringify(graph.meta)},"nodes":`);
        emitArray(nodes, stripBodyText);
        emit(',"edges":');
        emitArray(edges, null);
        emit("}");
        fsyncSync(fd);
        closeSync(fd);
        fd = null;
        renameSync(tmp, path);
        return hash.digest("hex");
    } catch (e) {
        if (fd !== null) tryCloseSync(fd);
        tryRmSync(tmp, { force: true });
        throw e;
    }
}

export function writeGraph(graph, outDir, opts = {}) {
    if (typeof opts?.serializedJson === "string") return writeSerializedGraph(opts.serializedJson, outDir);
    return writeSerializedGraph(serializeGraph(graph, opts).json, outDir);
}
