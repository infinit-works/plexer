# Migrating from Plexer v2 to v3 and v4

Coming from v3, read [Upgrade steps](#upgrade-steps) and [Changes in v4](#changes-in-v4). Coming from v2, read all of it.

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
- Packed `ask_term_postings` and `ask_vocab` tables for faster BM25F queries and incremental updates.

When `ensureSchema` opens a database whose `meta.schema_version` is missing or `< 4` (or lacks `graph_edges.sites_blob`, or `graph_edges.confidence`), it drops the legacy schema tables and recreates v4 tables without crashing.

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

Edges now carry 1-based AST call-site line numbers in `sites_blob` and `EdgeV1.sites`. Commands such as `plexer callers` and `plexer blast` use these line numbers to pinpoint exact call sites and compute confidence-weighted risk scores.

### 19-language depth promotion

Alongside the 9 core depth languages (TypeScript, JavaScript, Python, Go, Java, Kotlin, Swift, PHP, R), Luau, and the 3 single-file component containers (Vue, Svelte, Astro), v3 promotes **Rust, C, C++, C#, Ruby, and Elixir** to depth-tier extraction. All 19 depth-tier languages now emit full symbol, edge, and exact call-site records.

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
| `plexer build` | Always wrote `.graph/wiring.json` | Writes SQLite v4 only by default; added `--export-wiring` |

### TypeScript declaration updates (`src/index.d.ts`)

- `GraphEdge.confidence` adds `"ambiguous"` alongside `"extracted"`, `"inferred"`, and `"interface_dispatch"`.
- `BlastImpactedSymbol` adds `siteCount?: number` and `confidence?: "extracted" | "inferred" | "interface_dispatch" | "ambiguous"`.
- `BlastResult` adds `risk?: BlastRisk` with `score`, `level` (`"low" | "medium" | "high" | "critical"`), `siteCount`, `confidenceWeightedSites`, `directDependents`, `transitiveDependents`, `impactedFiles`, `untestedAreas`, `staleAreas`, `layerViolations`, and `coChanges`.

---

## Changes in v4

- `CheckGraphResult` drops the permanently empty `pending` and `pendingIds` fields (`src/index.d.ts`).
- `runGrepCommand` throws a structured error (with `exitCode`) on failure instead of terminating the host process directly.
- `runCallersCommand` is gone. `Plexer#callers` returns the same data, now with the call lines (`sites`) and `confidence` of each hit.
- `plexer callers --json`: hits have `sites` and `confidence`, and the `note` field is gone. An empty `hits` says the same.
- `addGraphLearning` now defaults `kind` to `"note"` (previously `"invariant"` in `src/storage/learnings.js`, aligning with CLI `argv.js`).
- Commands that did the same as another one are gone. The old names stop with a line that says what to use:

  | Gone | Use |
  | :--- | :--- |
  | `plexer ask "<question>"`, `plexer pack <symbol>`, `plexer pack --for-bug "<symptom>"` | `plexer explore "<question or symbol>"` |
  | `plexer trace <symbol>` | `plexer explore "<from> <to>"` for the path between two symbols, or `plexer callers <symbol> --depth 3` |
  | `plexer skeleton <file>` (`outline`, `symbols`) | `plexer read --skeleton <file>` |
  | `plexer dossier` | `plexer map`, which now also says how to test, build and lint |
  | `plexer batch` with steps that wait for each other (`after`, `on`, `$id.files`) | separate commands, one after another |
  | `plexer batch --ask`, `--skeleton` | `plexer batch "explore <question>" "read --skeleton <file>"` |
  | MCP `plexer_find_code`, `plexer_file_api` | `plexer_explore`, `plexer_read` with `skeleton: true` |
  | MCP batch operations `ask`, `find`, `trace`, `dossier`, `skeleton` | `explore`, `map`, and `read` with `skeleton: true` |
  | JS `ask`, `formatAsk`, `federateAsk`, `traceExecutionFlow`, `formatTraceText`, `Plexer#ask` | `explore`, `federateExplore`, `Plexer#explore` |
  | JS `buildConfidenceTiers`, `formatConfidenceTiersText` and `confidenceTiers` in the JSON of `blast` (`WILL BREAK` / `LIKELY` / `MAY`) | `contractBreaks` for what is proven, `callers`, `tests`, `driftLinks` and their `totals` for the rest |

- `plexer explore` takes `--in <path>` to look only there, and names a section of the documentation when one matches better than any code. `skeleton` in the JS API no longer takes `allMatches`: an ambiguous name lists the matching paths.
- Semantic search is gone: it found no more code than the word ranking. This removes `askAsync`, the `semantic*` options, `--semantic`, `--semantic-model` and `--semantic-endpoint`. `--graph-rank` and `--no-graph-rank` are gone too, because links between symbols always count.
- The context that comes with a prompt is now the short form of `plexer explore`: up to 2,000 bytes of places, or 4,000 with source when the prompt names a symbol. It stays silent unless the index clearly has what the prompt asks for. The repository map, the project summary, hints between model calls and the exploration guard are gone. So are their settings `dossier`, `turn2Starvation`, `antiDoublePayTurn0`, `exploreEditStage1At`, `midLoop` and `exploreGuard`, with their environment variables.
- Rules about which folder must not import which are read from `layerRules` in `plexer.json` alone, as `{ "from", "to", "reason" }`. `plexer/.health/config.json`, `plan.json` and the spelling `layer_rules` no longer count. Imports of types alone are always allowed.
- `plexer rename <file:name>` renames the function of the file when a method has the same name, and writes nothing when it is not certain which one a line means. A function inside another one is `<file:outer.inner>`.
- The note that asks for short answers is off by default. `plexer config set terse true` turns it on.
- MCP startup from an unusable root with empty `roots` no longer trusts arbitrary indexed repositories on disk; set `PLEXER_MCP_TRUST_INDEXED=1` to opt into the previous fallback.
- `PLEXER_BENCH_HIDE_CLI` and `PLEXER_ENABLE_BENCH_HOOKS` are removed from production binaries, shims, and hook clients. Use `PLEXER_DISABLED=1` and `PLEXER_DISABLE_HOOKS=1`.
- Private tool matchers were removed from production hooks and test compression; configure custom tools in `middleware.json` via `extraTestRunners` (`PLEXER_EXTRA_TEST_RUNNERS`). Every shell command is looked at, so `extraPostShellWatch` is gone.
- `plexer setup` automatically invokes `ensureNativeShim()` when configuring hosts, so no separate manual shim install step is required.
