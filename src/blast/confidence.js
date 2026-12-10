/**
 * Deterministic 3-tier confidence classification (`WILL BREAK` / `LIKELY` / `MAY`)
 * shared across `plexer blast`, `post-edit impact`, and `plexer pack`.
 */
export {
    buildConfidenceTiers,
    classifyArtifactLinkConfidence,
    classifyHitConfidence,
    formatConfidenceTiersText,
} from "../util/confidence.js";
