/**
 * Canonical ordered manifest of zero-dependency ESM modules under `src/viewer/`.
 * Shared by static export (`src/viz/export.js`), standalone server (`src/viz/serve.js`),
 * and the Antigravity sidecar (`sidecars/viz/main.mjs`).
 */
export const VIEWER_ESM_ORDER = Object.freeze([
    "state.js",
    "curves.js",
    "vendor/pretext.js",
    "text-layout.js",
    "transport.js",
    "quadtree.js",
    "layout.js",
    "lod.js",
    "gl-renderer.js",
    "renderer.js",
    "outline.js",
    "inspector.js",
    "treemap.js",
    "sidecar.js",
    "app.js",
]);
