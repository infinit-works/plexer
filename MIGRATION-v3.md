# Migrating from Plexer v2 to v3 and v4

Plexer v3 moved graph persistence to SQLite v4, dropped eager `.graph/wiring.json` writes on default builds, promoted six more languages to depth-tier call-site extraction, added opt-in local semantic hybrid retrieval, and replaced the `plexer viz` frontend with zero-bundler ESM modules. Plexer v4 builds on the same SQLite store and adds `plexer pack`, `plexer trace`, `plexer test`, `plexer diag`, `plexer refactor`, confidence-tiered `plexer blast`, and the optional native IPC shim.

## Upgrade steps

```bash
npm install -g @plexer/cli@4.0.0
plexer build
```

You do not need to delete `plexer/` before upgrading. On the first run, Plexer detects any legacy `< v4` database, drops the old tables cleanly, and rebuilds `plexer/.cache/index.sqlite`.

If you use global host wiring (Claude Code, Google Antigravity, Codex, Gemini CLI, or Cursor), refresh your installed skills and hooks once after upgrading:

```bash
plexer setup
```

---

## Storage and cache changes

### SQLite v4 canonical store (`index.sqlite`)

Plexer v3 sets `SQLITE_SCHEMA_VERSION = 4` in `plexer/.cache/index.sqlite` (`node:sqlite` WAL mode). Schema v4 adds:

- `graph_edges.sites_blob` and `graph_edges.confidence` (`extracted`, `inferred`, `ambiguous`) for exact AST call-site lines and Blast Radius v4 risk scoring.
- `ask_embeddings` for int8-quantized local semantic vectors.
- Packed `ask_term_postings` and `ask_vocab` tables for faster BM25F queries and incremental updates.

When `ensureSchema` opens a database whose `meta.schema_version` is missing or `< 4` (or lacks `ask_embeddings`, `graph_edges.sites_blob`, or `graph_edges.confidence`), it drops the legacy schema tables and recreates v4 tables without crashing.

### Non-eager `.graph/wiring.json`

In v2, `plexer build` and query-time refreshes serialized `plexer/.graph/wiring.json` on every run. In v3, builds and refreshes write only to `plexer/.cache/index.sqlite` by default.

If downstream tooling reads `plexer/.graph/wiring.json` directly, pass `--export-wiring`:

```bash
plexer build --export-wiring
```

In the programmatic API, pass `{ exportWiring: true }` to `buildGraph`.

---

## Extraction and call-site changes

### Exact AST call-site lines (`sites_blob` / `EdgeV1.sites`)

Edges now carry 1-based AST call-site line numbers in `sites_blob` and `EdgeV1.sites`. Commands such as `plexer ask`, `plexer callers`, and `plexer blast` use these line numbers to pinpoint exact call sites and compute confidence-weighted risk scores.

### 19-language depth promotion

Alongside the 9 core depth languages (TypeScript, JavaScript, Python, Go, Java, Kotlin, Swift, PHP, R), Luau, and the 3 single-file component containers (Vue, Svelte, Astro), v3 promotes **Rust, C, C++, C#, Ruby, and Elixir** to depth-tier extraction. All 19 depth-tier languages now emit full symbol, edge, and exact call-site records.

On `npm run bench:extract` across all 36 bundled languages and cross-artifact linkers:

- `symbolF1 = 1.0000`
- `edgeF1 = 1.0000`
- `callSiteExactRate = 1.0000`
- `falsePositiveRate = 0.0000` (`0/162` traps)

---

## Opt-in local semantic hybrid retrieval

`plexer build --semantic` indexes int8-quantized vectors into `ask_embeddings`, and `plexer ask --semantic` blends semantic similarity with BM25F and graph-rank scores:

```bash
plexer build --semantic
plexer ask "retry with exponential backoff" --semantic
```

By default, Plexer uses the offline zero-dependency `plexer-subword-v1` encoder (128 dimensions). To use a local embedding server instead, pass `--semantic-model <model>` and `--semantic-endpoint <url>` on both `build` and `ask`.

For security, `--semantic-endpoint` enforces a strict loopback guard: only `127.0.0.1`, `localhost`, and `[::1]` URLs are accepted (Ollama `/api/embed` or `/api/embeddings`, or OpenAI-compatible `/v1/embeddings`). Non-loopback URLs are rejected.

---

## `plexer viz` overhaul

The interactive viewer in `src/viewer/` now runs as zero-bundler native ESM modules:

- **Viewport Quadtree, LOD, and WebGL/Canvas rendering:** `layout.js`, `quadtree.js`, `lod.js`, `renderer.js`, and `gl-renderer.js` handle `O(log N)` frustum culling, hit-testing, and zoom-adaptive level of detail with warm layout caching.
- **Columnar gzip + SSE deltas:** `transport.js` decodes `plexer-cg-v2` payloads and applies live Server-Sent Events (SSE) deltas without full reloads.
- **Native in-app treemap:** `treemap.js` renders `/api/treemap-data` directly inside the viewer instead of rebuilding an iframe.
- **Standalone export:** `plexer viz --export <dir>` (and `plexer blast --export-viz <dir>`) still outputs a single self-contained `index.html` with an inlined Blob Worker and embedded data.

---

## CLI and API breaking changes

### Removed and changed CLI flags

| Command | v2 behavior | v3 behavior |
| :--- | :--- | :--- |
| `plexer init --no-agents` | Skipped writing host files | **Removed.** Use `plexer init --agents <ids...>` (for example, `plexer init --agents claude`) or `--no-hooks` / `--no-mcp` |
| `plexer init -y` / `--yes` | No-op non-interactive flag | **Removed.** `plexer init` is non-interactive by default; `-y` / `--yes` remains required on `plexer uninstall` / `plexer retract` |
| `plexer init --agents` / `setup --agents` | Exact canonical IDs | Accepts comma- or space-separated lists, maps `codex`/`openai-codex` -> `agents`, `agy` -> `antigravity`, `claude-code` -> `claude`, and rejects unknown IDs |
| `plexer build` | Always wrote `.graph/wiring.json` | Writes SQLite v4 only by default; added `--export-wiring`, `--semantic`, `--semantic-model`, `--semantic-endpoint` |
| `plexer ask` | Lexical + graph rank only | Added `--semantic`, `--semantic-model`, `--semantic-endpoint` |

### TypeScript declaration updates (`src/index.d.ts`)

- `GraphEdge.confidence` adds `"ambiguous"` alongside `"extracted"`, `"inferred"`, and `"interface_dispatch"`.
- `BuildGraphOptions` and `AskOptions` add `semantic`, `semanticModel`, and `semanticEndpoint`.
- `BuildGraphResult` adds `semantic?: { vectors?: number; model?: string; [key: string]: unknown }`.
- `BlastImpactedSymbol` adds `siteCount?: number` and `confidence?: "extracted" | "inferred" | "interface_dispatch" | "ambiguous"`.
- `BlastResult` adds `risk?: BlastRisk` with `score`, `level` (`"low" | "medium" | "high" | "critical"`), `siteCount`, `confidenceWeightedSites`, `directDependents`, `transitiveDependents`, `impactedFiles`, `untestedAreas`, `staleAreas`, `layerViolations`, and `coChanges`.

---

## v4.0.0 API and configuration breaking cleanups

- `CheckGraphResult` drops the permanently empty `pending` and `pendingIds` fields (`src/index.d.ts`).
- `runCallersCommand` and `runGrepCommand` throw structured errors (with `exitCode`) on failure instead of terminating the host process directly.
- `addGraphLearning` now defaults `kind` to `"note"` (previously `"invariant"` in `src/storage/learnings.js`, aligning with CLI `argv.js`).
- `ask({ semantic: true })` is read-only by default; pass `autoBuildEmbeddings: true` to build missing offline embeddings during a query.
- MCP startup from an unusable root with empty `roots` no longer trusts arbitrary indexed repositories on disk; set `PLEXER_MCP_TRUST_INDEXED=1` to opt into the previous fallback.
- `PLEXER_BENCH_HIDE_CLI` and `PLEXER_ENABLE_BENCH_HOOKS` are removed from production binaries, shims, and hook clients. Use `PLEXER_DISABLED=1` and `PLEXER_DISABLE_HOOKS=1`.
- Private tool matchers were removed from production hooks and test compression; configure custom tools in `middleware.json` via `extraPostShellWatch` (`PLEXER_EXTRA_POST_SHELL_WATCH`) and `extraTestRunners` (`PLEXER_EXTRA_TEST_RUNNERS`).
- `plexer setup` automatically invokes `ensureNativeShim()` when configuring hosts, so no separate manual shim install step is required.
