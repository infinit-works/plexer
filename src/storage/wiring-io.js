/**
 * Serialize a {@link GraphV1} to `<contextDir>/.graph/wiring.json`.
 */
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { tryCloseSync, tryRmSync } from "../util/fs.js";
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
    const tmp = `${path}.${process.pid}.${++writeSeq}.tmp`;
    try {
        writeFileSync(tmp, json);
        renameSync(tmp, path);
    } catch (e) {
        tryRmSync(tmp, { force: true });
        throw e;
    }
    return path;
}

export function writeGraphStreaming(graph, outDir, opts = {}) {
    const keys = Object.keys(graph);
    if (keys.length !== 3 || keys[0] !== "meta" || keys[1] !== "nodes" || keys[2] !== "edges") {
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
    const emit = (chunk) => { hash.update(chunk); writeSync(fd, chunk); };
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
        fd = openSync(tmp, "w");
        emit(`{"meta":${JSON.stringify(graph.meta)},"nodes":`);
        emitArray(nodes, stripBodyText);
        emit(',"edges":');
        emitArray(edges, null);
        emit("}");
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
