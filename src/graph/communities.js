/**
 * Deterministic subsystem community clustering over the file-level code graph
 * (`src/graph/communities.js`).
 *
 * Uses weighted Gauss-Seidel label propagation over `imports`, `calls`, `reexports`,
 * `extends`, `implements`, and `mount_link` edges with strict UTF-16 tie-breaking so output is
 * byte-for-byte deterministic (prompt-cache safe) and runs in <25ms on 5k files.
 */
import { computeInDegree } from "../context/symbol-query.js";
import { isFileLikeNode } from "../util/fs.js";
import { compareUtf16, isTestPath, pushMap } from "../util/paths.js";

const CLUSTER_EDGE_WEIGHTS = Object.freeze({
    calls: 3,
    reexports: 3,
    extends: 2,
    implements: 2,
    imports: 2,
    mount_link: 2,
});

function fileOfNode(id, nodeById) {
    const n = nodeById.get(id);
    if (n?.path) return n.path;
    if (typeof id !== "string") return "";
    const hash = id.indexOf("#");
    return hash > 0 ? id.slice(0, hash) : id;
}

/** The first two folders of a file. */
function dirPrefix(file, inRoot) {
    const parts = file.split("/");
    return parts.length > 2 ? `${parts[0]}/${parts[1]}` : parts.length === 2 ? parts[0] : inRoot;
}

const addTo = (counts, key, n) => counts.set(key, (counts.get(key) ?? 0) + n);

function highestKey(counts) {
    let best = "",
        bestCount = -1;
    for (const [key, n] of counts) {
        if (n > bestCount || (n === bestCount && compareUtf16(key, best) < 0)) {
            best = key;
            bestCount = n;
        }
    }
    return best;
}

function dominantDirLabel(files) {
    const counts = new Map();
    for (const f of files) addTo(counts, dirPrefix(f, "(root)"), 1);
    return highestKey(counts);
}

/** The links between files that show affinity: the summed weight per neighbor in both ways, and each link by itself. */
function weighFileLinks(graph, files, nodeById) {
    const neighbors = new Map(files.map((f) => [f, new Map()]));
    const links = [];
    for (const e of graph.edges ?? []) {
        const weight = CLUSTER_EDGE_WEIGHTS[e.relation];
        if (!weight || e.typeOnly) continue;
        const from = fileOfNode(e.source, nodeById),
            to = fileOfNode(e.target, nodeById);
        if (from === to || !neighbors.has(from) || !neighbors.has(to)) continue;
        addTo(neighbors.get(from), to, weight);
        addTo(neighbors.get(to), from, weight);
        links.push([from, to, weight]);
    }
    return { neighbors, links };
}

/** Starts from the folder of each file, so that borders stay stable, and then merges what is tightly coupled. */
function propagateLabels(files, neighbors, maxIterations) {
    const labels = new Map(files.map((f) => [f, dirPrefix(f, f)]));
    for (let iter = 0; iter < maxIterations; iter++) {
        let changed = false;
        for (const f of files) {
            if (neighbors.get(f).size === 0) continue;
            const current = labels.get(f);
            // A small bonus for the current label prevents oscillation on balanced bridges.
            const scores = new Map([[current, 1.5]]);
            for (const [other, weight] of neighbors.get(f)) addTo(scores, labels.get(other), weight);
            const best = highestKey(scores);
            if (best === current) continue;
            labels.set(f, best);
            changed = true;
        }
        if (!changed) break;
    }
    return labels;
}

/** The part of the links of these files that stays among them. */
function cohesionOf(files, neighbors) {
    const own = new Set(files);
    let internal = 0,
        total = 0;
    for (const f of files) {
        for (const [other, weight] of neighbors.get(f)) {
            total += weight;
            if (own.has(other)) internal += weight;
        }
    }
    return total > 0 ? Math.round((internal / total) * 100) / 100 : 1;
}

function bridgesBetween(links, clusterOf) {
    const weights = new Map();
    for (const [source, target, weight] of links) {
        const from = clusterOf.get(source),
            to = clusterOf.get(target);
        if (from && to && from !== to) addTo(weights, `${from}\0${to}`, weight);
    }
    return [...weights]
        .map(([key, weight]) => {
            const [from, to] = key.split("\0");
            return { from, to, weight };
        })
        .sort((a, b) => b.weight - a.weight || compareUtf16(a.from, b.from) || compareUtf16(a.to, b.to))
        .slice(0, 12);
}

/**
 * Compute deterministic subsystem communities from a loaded Plexer graph.
 */
export function computeSubsystemCommunities(graph, { maxClusters = 12, minFiles = 2, maxIterations = 12 } = {}) {
    const clusterCap = Number.isFinite(Number(maxClusters)) ? Math.max(0, Math.floor(Number(maxClusters))) : 12;
    const nodes = graph?.nodes ?? [];
    const symbolsByFile = new Map();
    for (const n of nodes) if (n?.kind === "file" && n.path && !isTestPath(n.path)) symbolsByFile.set(n.path, []);
    const files = [...symbolsByFile.keys()].sort(compareUtf16);
    if (clusterCap === 0 || files.length < minFiles) return { clusters: [], bridges: [], totalClusteredFiles: 0 };
    for (const n of nodes) if (n && !isFileLikeNode(n)) symbolsByFile.get(n.path)?.push(n);

    const nodeById = graph._byId ?? new Map(nodes.map((n) => [n.id, n]));
    const { neighbors, links } = weighFileLinks(graph, files, nodeById);
    const filesByLabel = new Map();
    for (const [f, label] of propagateLabels(files, neighbors, maxIterations)) pushMap(filesByLabel, label, f);

    const inDegree = graph._inDegree ?? computeInDegree(graph);
    const hubsOf = (members) =>
        members
            .flatMap((f) => symbolsByFile.get(f))
            .map((n) => ({ name: n.name, path: n.path, inDegree: inDegree.get(n.id) ?? 0 }))
            .filter((h) => h.inDegree > 0)
            .sort((a, b) => b.inDegree - a.inDegree || compareUtf16(a.name, b.name) || compareUtf16(a.path, b.path))
            .slice(0, 3);

    const clusterOf = new Map();
    const timesUsed = new Map();
    const clusters = [...filesByLabel.values()]
        .filter((members) => members.length >= minFiles)
        .sort((a, b) => b.length - a.length || compareUtf16(a[0], b[0]))
        .slice(0, clusterCap)
        .map((members) => {
            const label = dominantDirLabel(members);
            addTo(timesUsed, label, 1);
            const id = timesUsed.get(label) === 1 ? label : `${label}#${timesUsed.get(label)}`;
            for (const f of members) clusterOf.set(f, id);
            const dirs = new Set(members.map((f) => (f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "(root)")));
            return {
                id,
                files: members.length,
                cohesion: cohesionOf(members, neighbors),
                dirs: [...dirs].sort(compareUtf16).slice(0, 4),
                hubs: hubsOf(members),
                sampleFiles: members.slice(0, 4),
            };
        });
    return {
        clusters,
        bridges: bridgesBetween(links, clusterOf),
        totalClusteredFiles: clusters.reduce((sum, c) => sum + c.files, 0),
    };
}
