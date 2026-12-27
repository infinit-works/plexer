import { linkCode } from "../../src/graph/resolve.js";

/** The links between these symbols. */
export const resolveEdges = (nodes, rawEdges, opts) => linkCode(nodes, rawEdges, opts).edges;
