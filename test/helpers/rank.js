/** The places that `explore` chooses from, best first, without its source and lists. */
import { rank } from "../../src/ask/rank.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { contextDirFor } from "../../src/util/paths.js";

export function rankPlaces(root, question, within) {
    const outDir = contextDirFor(root),
        graph = loadGraphCached(outDir);
    const idx = { nodeById: graph._byId, inEdges: graph._inEdges, outEdges: graph._outEdges };
    return rank(outDir, question, { idx, within, nodeOf: (id) => idx.nodeById.get(id) });
}

/** Pointers such as `src/a.js:L1-L4`: sections of documents that match better than any code, then symbols. */
export function pointersFor(root, question, within) {
    const { sections, ranked } = rankPlaces(root, question, within);
    return [...sections, ...ranked].map(({ node: { path, span } }) => `${path}:${span}`);
}
