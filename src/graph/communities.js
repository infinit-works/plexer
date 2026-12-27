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
import { compareUtf16, isTestPath } from "../util/paths.js";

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

function dominantDirLabel(files) {
    const counts = new Map();
    for (const f of files) {
        const parts = f.split("/");
        const key = parts.length > 2 ? `${parts[0]}/${parts[1]}` : parts.length === 2 ? parts[0] : "(root)";
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    let best = "(root)",
        bestN = -1;
    for (const [k, n] of counts) {
        if (n > bestN || (n === bestN && compareUtf16(k, best) < 0)) {
            best = k;
            bestN = n;
        }
    }
    return best;
}

/**
 * Compute deterministic subsystem communities from a loaded Plexer graph.
 */
export function computeSubsystemCommunities(graph, { maxClusters = 12, minFiles = 2, maxIterations = 12 } = {}) {
    const clusterCap = Number.isFinite(Number(maxClusters)) ? Math.max(0, Math.floor(Number(maxClusters))) : 12;
    if (clusterCap === 0) return { clusters: [], bridges: [], totalClusteredFiles: 0 };
    const nodes = graph?.nodes ?? [];
    const edges = graph?.edges ?? [];
    const nodeById = graph?._byId ?? new Map(nodes.map((n) => [n.id, n]));
    const prodFiles = new Set();
    for (const n of nodes) {
        if (n?.kind === "file" && n.path && !isTestPath(n.path)) prodFiles.add(n.path);
    }
    const sortedFiles = [...prodFiles].sort(compareUtf16);
    if (sortedFiles.length < minFiles) return { clusters: [], bridges: [], totalClusteredFiles: 0 };

    // Build undirected weighted file adjacency map for community affinity + directed counts for bridges.
    const adj = new Map(sortedFiles.map((f) => [f, new Map()]));
    const dirEdges = [];
    for (const e of edges) {
        const w = CLUSTER_EDGE_WEIGHTS[e.relation];
        if (!w || e.typeOnly) continue;
        const sf = fileOfNode(e.source, nodeById);
        const tf = fileOfNode(e.target, nodeById);
        if (!sf || !tf || sf === tf || !adj.has(sf) || !adj.has(tf)) continue;
        const sm = adj.get(sf),
            tm = adj.get(tf);
        sm.set(tf, (sm.get(tf) ?? 0) + w);
        tm.set(sf, (tm.get(sf) ?? 0) + w);
        dirEdges.push([sf, tf, w]);
    }

    // Seed each file with its directory group (2-level prefix) to anchor stable subsystem boundaries,
    // then let weighted label propagation merge tightly coupled cross-directory subsystems.
    const labels = new Map();
    for (const f of sortedFiles) {
        const parts = f.split("/");
        labels.set(f, parts.length > 2 ? `${parts[0]}/${parts[1]}` : parts.length === 2 ? parts[0] : f);
    }

    for (let iter = 0; iter < maxIterations; iter++) {
        let changed = 0;
        for (const f of sortedFiles) {
            const nbrs = adj.get(f);
            if (!nbrs || nbrs.size === 0) continue;
            const scores = new Map();
            // Mild self-retention prevents oscillation on balanced bridges.
            const cur = labels.get(f);
            scores.set(cur, 1.5);
            for (const [nf, w] of nbrs) {
                const nl = labels.get(nf);
                scores.set(nl, (scores.get(nl) ?? 0) + w);
            }
            let bestLabel = cur,
                bestScore = -1;
            for (const [lbl, sc] of scores) {
                if (sc > bestScore || (sc === bestScore && compareUtf16(lbl, bestLabel) < 0)) {
                    bestLabel = lbl;
                    bestScore = sc;
                }
            }
            if (bestLabel !== cur) {
                labels.set(f, bestLabel);
                changed++;
            }
        }
        if (changed === 0) break;
    }

    const membersByLabel = new Map();
    for (const f of sortedFiles) {
        const lbl = labels.get(f);
        if (!membersByLabel.has(lbl)) membersByLabel.set(lbl, []);
        membersByLabel.get(lbl).push(f);
    }

    const inDeg = graph._inDegree ?? computeInDegree(graph);
    const symsByFile = new Map();
    for (const n of nodes) {
        if (!n?.path || isFileLikeNode(n) || !prodFiles.has(n.path)) continue;
        if (!symsByFile.has(n.path)) symsByFile.set(n.path, []);
        symsByFile.get(n.path).push(n);
    }

    const rawClusters = [];
    const fileToClusterId = new Map();
    const usedIds = new Map();
    const groups = [...membersByLabel.values()]
        .filter((files) => files.length >= minFiles)
        .sort((a, b) => b.length - a.length || compareUtf16(a[0], b[0]))
        .slice(0, clusterCap);

    for (const files of groups) {
        const baseLabel = dominantDirLabel(files);
        const seenN = (usedIds.get(baseLabel) ?? 0) + 1;
        usedIds.set(baseLabel, seenN);
        const id = seenN === 1 ? baseLabel : `${baseLabel}#${seenN}`;
        const fileSet = new Set(files);
        let internalW = 0,
            incidentW = 0;
        for (const f of files) {
            for (const [nf, w] of adj.get(f) ?? []) {
                incidentW += w;
                if (fileSet.has(nf)) internalW += w;
            }
        }
        const cohesion = incidentW > 0 ? Math.round((internalW / incidentW) * 100) / 100 : 1;
        const hubs = files
            .flatMap((f) => symsByFile.get(f) ?? [])
            .map((n) => ({ name: n.name, path: n.path, inDegree: inDeg.get(n.id) ?? 0 }))
            .filter((h) => h.inDegree > 0)
            .sort((a, b) => b.inDegree - a.inDegree || compareUtf16(a.name, b.name) || compareUtf16(a.path, b.path))
            .slice(0, 3);
        const dirs = [...new Set(files.map((f) => (f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "(root)")))].sort(
            compareUtf16,
        );
        rawClusters.push({
            id,
            files: files.length,
            cohesion,
            dirs: dirs.slice(0, 4),
            hubs,
            sampleFiles: files.slice(0, 4),
        });
        for (const f of files) fileToClusterId.set(f, id);
    }

    const bridgeCounts = new Map();
    for (const [sf, tf, w] of dirEdges) {
        const sc = fileToClusterId.get(sf),
            tc = fileToClusterId.get(tf);
        if (!sc || !tc || sc === tc) continue;
        const key = `${sc}\0${tc}`;
        bridgeCounts.set(key, (bridgeCounts.get(key) ?? 0) + w);
    }
    const bridges = [...bridgeCounts.entries()]
        .map(([k, weight]) => {
            const [from, to] = k.split("\0");
            return { from, to, weight };
        })
        .sort((a, b) => b.weight - a.weight || compareUtf16(a.from, b.from) || compareUtf16(a.to, b.to))
        .slice(0, 12);

    return {
        clusters: rawClusters,
        bridges,
        totalClusteredFiles: rawClusters.reduce((acc, c) => acc + c.files, 0),
    };
}
