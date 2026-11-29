/**
 * Luau depth-equivalent extractor & module-aware edge resolver for plexer.
 * Thin facade over modular `src/graph/luau/*` components.
 */
export { normalizeLuauForParse } from "./luau/normalize.js";
export { extractLuau } from "./luau/extract-calls.js";
export { resolveLuauEdges } from "./luau/resolve-edges.js";
