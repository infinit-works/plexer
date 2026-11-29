<div align="right">
<a href="https://github.com/infinit-works/plexer"><img align="left" src="https://raw.githubusercontent.com/infinit-works/plexer/main/assets/logo.svg" width="128" alt="Plexer"></a>
<a href="https://www.npmjs.com/package/@plexer/cli"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/link-npm-dark.svg"><img alt="npm" src="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/link-npm.svg"></picture></a>
<a href="https://github.com/infinit-works/plexer/blob/main/bench/README.md"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/link-benchmarks-dark.svg"><img alt="Benchmarks" src="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/link-benchmarks.svg"></picture></a>
<a href="https://github.com/infinit-works/plexer/releases"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/link-releases-dark.svg"><img alt="Releases" src="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/link-releases.svg"></picture></a>
<a href="https://discord.gg/kohl"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/main/.github/img/link-discord-dark.svg"><img alt="Discord" src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/main/.github/img/link-discord.svg"></picture></a>
</div>
<br/>
<br/>
<br/>
<br/>

<div align="center">

# Index once. Read less. Ship faster.

_Plexer builds a local SQLite code graph for coding agents. It indexes symbols, call edges, and exact line spans so agents retrieve definitions, callers, and blast radius without paging through files._

[![CI](https://img.shields.io/github/actions/workflow/status/infinit-works/plexer/release.yml?style=for-the-badge)](https://github.com/infinit-works/plexer/actions/workflow/status/infinit-works/plexer/release.yml) [![npm](https://img.shields.io/npm/v/@plexer/cli?style=for-the-badge)](https://www.npmjs.com/package/@plexer/cli) [![License](https://img.shields.io/github/license/infinit-works/plexer?style=for-the-badge)](https://github.com/infinit-works/plexer/blob/main/LICENSE) [![GitHub Release](https://img.shields.io/github/v/release/infinit-works/plexer?style=for-the-badge)](https://github.com/infinit-works/plexer/releases)

---

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-index-dark.svg"><img alt="Index once stay current" src="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-index.svg"></picture>

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/infinit-works/plexer/main/assets/how-it-works-dark.svg"><img src="https://raw.githubusercontent.com/infinit-works/plexer/main/assets/how-it-works.svg" width="100%" alt="How plexer works: your codebase (36 languages and SFCs) is parsed via WASM Tree-sitter into a local SQLite code graph with dirty-cone rebuilds, delivering Turn-0 line spans, lifecycle hooks, callers and blast radius, health queue, Canvas viz, and MCP across 12 hosts."></picture>

</div>

Bundled WASM Tree-sitter grammars parse 36 languages and single-file components into `<repo>/plexer/` backed by `node:sqlite` WAL storage. Dirty-cone rebuilds re-parse changed modules and affected importers.

---

<div align="center">

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-read-dark.svg"><img alt="Read less hit the right lines" src="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-read.svg"></picture>

<div align="left">

Requires **Node.js >= 22.13** (uses built-in `node:sqlite`).

```bash
npm install -g @plexer/cli

plexer init --global   # Link ~/.local/bin/plexer and install global skills, hooks, and opt-in MCP
plexer init            # Index this repository (<repo>/plexer/) and wire detected hosts

plexer ask "parseWalkDepth" -n 1                     # Rank symbols with call sites and <n>: source
plexer callers parseWalkDepth --depth 2              # Trace incoming callers across 2 hops
plexer skeleton src/graph/traverse.js                # List file signatures and line spans
plexer read src/graph/traverse.js:parseWalkDepth     # Read exact <file:symbol> or <file:Lx-Ly> spans
plexer blast --base main --markdown                  # Compute diff blast radius against main
plexer health scan                                   # Audit codebase health and build triage queue
plexer viz                                           # Open the local HTML5 Canvas explorer
```

Sample output (`plexer ask "parseWalkDepth" -n 1`):

```text
plexer ask — "parseWalkDepth"  (lexical)

1. parseWalkDepth · function — src/graph/traverse.js:L11-L20
   Parse a walk depth (`number | "all" | "full" | "max" | undefined`) into a positive integer or `Infinity` (returns `NaN` when invalid).
   related: ← resolveTraceDepth (src/mcp/tools.js:L319-L324)
   call sites (5):
     ← blastRadius (src/blast/blast.js:L921-L956) → 924: const parsedDepth = parseWalkDepth(opts?.depth, 2);
     ← blastRadiusFromDir (src/blast/blast.js:L60-L83) → 72: const parsedDepth = parseWalkDepth(dirOpts.depth, 2);
     ← blastRadiusIn (src/blast/blast.js:L1210-L1246) → 1215: const parsedDepth = parseWalkDepth(depth, 2);
     ← resolveCliDepth (src/graph/traverse-cli.js:L747-L756) → 750: const d = parseWalkDepth(raw, defaultDepth);
     ← callers (src/index.js:L813-L832) → 815: const depth = parseWalkDepth(opts.depth, 1);

11: export function parseWalkDepth(raw, defaultDepth = 1) {
12:     if (raw === undefined || raw === null)
13:         return defaultDepth;
14:     if (raw === Number.POSITIVE_INFINITY)
15:         return Number.POSITIVE_INFINITY;
16:     if (typeof raw === "string" && /^(all|full|max)$/i.test(raw.trim()))
17:         return Number.POSITIVE_INFINITY;
18:     const d = Number(raw);
19:     return Number.isFinite(d) && d >= 1 ? Math.floor(d) : Number.NaN;
20: }
```

Lifecycle hooks run automatically across Claude Code, Google Antigravity, Codex, Gemini CLI, and Cursor through the local `plexerd` socket daemon. On Turn 0, hooks emit `0 B` on unrelated prompts and inject grounded `<n>:` spans when indexed symbols match. Pre-tool hooks snap reads to unseen AST ranges, deduplicate repeated searches and diffs, and route shell lookups through `plexer`. Post-edit hooks refresh modified files and warn when signature changes affect callers. Run `plexer uninstall --yes` (or `plexer retract --yes`) to remove host wiring cleanly.

</div>

---

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-ship-dark.svg"><img alt="Ship faster spend fewer tokens" src="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-ship.svg"></picture>

<a href="https://github.com/infinit-works/plexer/blob/main/bench/README.md"><img src="https://raw.githubusercontent.com/infinit-works/plexer/main/assets/chart-small.svg" width="100%" alt="plexer Benchmark Summary: Engineering Tasks, SWE-bench Pro V2, and Large OSS Repositories"></a>

</div>

We ran **252 paired live evaluations (504 sessions)** against a cold baseline across **28 tasks**, **9 model configurations** (Google Antigravity `Gemini 4 Neon` `Medium`/`High`/`XHigh`, `Carbon`, `Hydrogen`, and `Orchestrator` `High`/`XHigh`, plus Claude Code `Opus 5.5` and `Sonnet 5.5`), and **11 repositories** up to **1,350+ files**. Overall, `plexer` cuts cumulative input tokens by **66.3%** (`171.4M → 57.7M`), tool output by **56.9%**, uncached input by **46.1%**, tool calls by **47.3%**, and search time by **36.1%**, while raising accuracy from `99.0%` to **`99.6%`**.

In v3, we added **Track B v2** (`bench/v2-tasks.js`), a de-leaked 4-tier OSS scale ladder (Small to Mega up to `facebook/react` and `microsoft/TypeScript`, including locked holdouts and negative controls, `npm run bench:leakage` `18/18` clean) verified with `--rm --network=none` Docker and native execution checks across **7 model configurations × 18 tasks × 3 paired trials** (**126 paired medians / 378 paired runs / 756 sessions**, `$230.59` live API spend). Full methodology, Track A regression checks, and Track B v2 breakdowns live in [`bench/README.md`](https://github.com/infinit-works/plexer/blob/main/bench/README.md).

| Benchmark Suite | API USD / Input Tokens | Tool Output | Tool Calls | Wall / Search Time | Accuracy |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **v1 Engineering tasks** (12 tasks, 6 repos, 108 pairs) | **-72.0%** cum (`53.37M → 14.95M`) | **-65.5%** (`2,277k → 786k`) | **-54.7%** (`1,937 → 877`) | **-44.2%** search (`11,484s → 6,403s`) | **100.0%** (`864/864` vs. `860/864`) |
| **v1 SWE-bench Pro V2** (8 OSS issues, 72 pairs) | **-65.1%** cum (`106.77M → 37.29M`) | **-48.8%** (`2,302k → 1,179k`) | **-42.3%** (`2,734 → 1,577`) | **-32.7%** search (`22,585s → 15,193s`) | **98.4%** (`567/576` vs. `563/576`) |
| **v1 Large OSS repos** (440–1,350+ files, 72 pairs) | **-51.1%** cum (`11.23M → 5.49M`) | **-55.7%** (`664k → 294k`) | **-46.2%** (`842 → 453`) | **-31.7%** search (`3,916s → 2,675s`) | **100.0%** (`72/72` vs. `70/72`) |
| **v1 All 252 paired evaluations** (28 tasks × 9 models) | **-66.3%** cum (`171.4M → 57.7M`) | **-56.9%** (`5,243k → 2,258k`) | **-47.3%** (`5,513 → 2,907`) | **-36.1%** search (`37,985s → 24,271s`) | **99.6%** (`2,007/2,016` vs. `1,995/2,016`) |
| **v2 Scale ladder (`N=3`, 7 models, 126 paired medians)** | **-32.2%** USD (`$45.53 → $30.87`) / **-57.1%** cum (`46.52M → 19.94M`) | **-34.5%** (`1,932.1k → 1,265.1k`) | **-30.0%** (`1,958 → 1,370`) | **-28.7%** wall (`11,445.5s → 8,159.9s`) | **97.6%** (`123/126` vs. `123/126`) |

Offline engine suites verify retrieval accuracy, negative controls, zero leakage (`npm run bench:leakage`), and 25k–50k node scale on SQLite v4:

| Offline Suite | Coverage | Measured Results |
| :--- | :--- | :--- |
| `npm run bench` | 24 queries across 6 repos | **100.0% Recall@1** (`24/24`), **1.000 MRR**, **0.41–2.03ms** `ask --source` (`0.00–0.07ms` for `callers`/`skeleton`/`map`) |
| `npm run bench:hard` | 116 hard & negative queries | **100.0% Recall@1**, **100.0% Recall@3**, **1.000 MRR**, **0.0%** negative false positives (`0/20`) |
| `npm run bench:scale` (`25k`) | 27,092 nodes, 38,554 edges | **1,665.1ms** cold build, **49.0ms** 1-file dirty cone, **5.22ms** p50 (`12.63ms` p95) `ask --source`, **3.03ms** daemon RPC, **325 MB** RSS |
| `npm run bench:scale -- --nodes 50000` | 54,184 nodes, 77,108 edges | **3,181.3ms** cold build, **82.8ms** 1-file dirty cone, **9.13ms** p50 (`10.8ms` p95) `ask --source`, **3.47ms** daemon RPC, **458 MB** RSS |

---

## Hosts & Integrations

`plexer init` detects installed coding agents (`plexer init --list-agents` lists all 12 IDs) and writes host instructions, skills, lifecycle hooks, or MCP configs.

| Host | ID | Instructions / Skills | Lifecycle Hooks & Extras | MCP (`plexer mcp`) |
| :--- | :--- | :--- | :--- | :--- |
| **Claude Code** | `claude` | Skill + instructions | Full hooks + statusline | Opt-in (`--mcp`) |
| **Google Antigravity** | `antigravity` | Antigravity 2 plugin + skills | Full hooks + live Canvas sidecar | Opt-in (`--mcp`) |
| **Codex / `AGENTS.md` CLIs** | `agents` | `AGENTS.md` + global skill | Full hooks (`~/.codex/hooks.json`) | Opt-in (`--mcp`) |
| **Gemini CLI** | `gemini` | `GEMINI.md` + global skill | `BeforeAgent` / `BeforeTool` / `AfterTool` hooks | Opt-in (`--mcp`) |
| **Cursor** | `cursor` | `.cursor/rules/plexer.mdc` | Prompt & post-edit hooks (`.cursor/hooks.json`) | Default on (`.cursor/mcp.json`) |
| **Windsurf** | `windsurf` | `.windsurf/rules/plexer.md` | — | Default on |
| **GitHub Copilot** | `copilot` | `.github/copilot-instructions.md` | — | Default on (`.vscode/mcp.json`) |
| **OpenCode** | `opencode` | `AGENTS.md` | — | Default on (`opencode.json`) |
| **Kiro** | `kiro` | `.kiro/steering/plexer.md` | — | Default on (`.kiro/settings/mcp.json`) |
| **Grok (xAI)** | `grok` | `.grok/skills/plexer/SKILL.md` | — | Default on (`.grok/config.toml`) |
| **Hermes Agent** | `hermes` | `AGENTS.md` | — | CLI via instructions |
| **AdaL** | `adal` | `.adal/skills/plexer/SKILL.md` | — | CLI via skill |

For editors without hook support, `plexer mcp` runs a newline-delimited JSON-RPC 2.0 stdio server exposing 9 `plexer_*` tools (`plexer_find_code`, `plexer_read`, `plexer_trace_calls`, `plexer_find_all`, `plexer_file_api`, `plexer_repo_map`, `plexer_blast`, `plexer_health`, `plexer_check_freshness`). Multi-root queries automatically federate repositories declared in `.code-workspace` or `plexer/workspace.json`.

## Codebase Health & Visualization

`plexer health` pairs 10 static AST and graph detector categories (duplicates, dead code, coupling, cohesion, tests, catches, types, traps, slop, and security, including Luau/Roblox checks) with 20 subjective review dimensions. Findings feed a persistent triage queue in `plexer/.health/` with commands for `scan`, `next`, `resolve`, `suppress`, `plan`, `review`, `autofix --dry-run`, `move`, and `viz`.

`plexer viz` serves a zero-bundler ESM HTML5 Canvas explorer with Web Worker Barnes-Hut layout, Structure-of-Arrays (SoA) + viewport quadtree LOD, columnar gzip + SSE delta updates, and a native in-app health treemap (or writes one self-contained HTML page with `--export <dir>`). In Google Antigravity, the bundled plugin (`plugin.json`, `hooks.json`) opens this explorer directly in a live sidecar pane (`sidecar://plexer/viz/`).

## CLI Reference

Global flags work across subcommands: `--dir <path>` overrides `<repo>/plexer`, `--session <id>` deduplicates repeated span reads, and `--no-daemon` skips the `plexerd` socket fast path. Query commands refresh modified files automatically unless `--no-refresh` is set, and support `--json`.

| Command | What it does |
| :--- | :--- |
| `plexer init [dir]` | Build `<repo>/plexer/` and wire detected hosts (`--global` for binary, skills, hooks, and opt-in `--mcp`) |
| `plexer ask <queries...>` | Rank symbols by BM25F and PageRank with inline `<n>:` source excerpts |
| `plexer skeleton <files...>` | Print symbol signatures, line spans, and doc summaries without reading full bodies |
| `plexer read <spans...>` | Read exact `<file:symbol>` or `<file:Lx-Ly>` spans and coalesce overlaps |
| `plexer callers <symbols...>` | Walk incoming callers (`callees` walks outgoing; `impact` defaults to depth 2) |
| `plexer grep <patterns...>` | Search indexed files by regex or fixed string grouped by enclosing symbol |
| `plexer map [dir]` | Summarize directory clusters, global hubs, and git churn hotspots |
| `plexer blast [baseOrDir]` | Compute git diff blast radius with test coverage and owner hints |
| `plexer health [sub]` | Scan codebase health and manage the `plexer/.health/` triage queue |
| `plexer viz [dir]` | Serve the local HTML5 Canvas viewer or export standalone HTML |

<details>
<summary>Full CLI reference (all 18 commands and flags)</summary>

| Command | Purpose and Flags |
| :--- | :--- |
| `plexer version` | Print the installed `@plexer/cli` version. |
| `plexer init [dir]` | Build `plexer/` and wire detected hosts (`-g`/`--global`, `--no-global`, `--no-bin`, `--no-skills`, `--no-build`, `--agents <ids...>`, `--all-agents`, `--list-agents`, `--mcp`, `--no-mcp`, `--no-hooks`, `--no-statusline`, `--dry-run`). |
| `plexer setup` | Install global binary symlink, skill symlinks, hooks, and optional `--mcp` (`--agents <ids...>`, `--no-bin`, `--no-skills`, `--mcp`, `--no-mcp`, `--no-hooks`, `--dry-run`). |
| `plexer uninstall [dir]` | Remove host wiring and optionally `plexer/` (`alias: retract`, `-y`/`--yes`, `--dry-run`, `--keep-cache`, `--no-global`, `--json`). |
| `plexer build [dir]` | Build or incrementally refresh the graph (`-e`/`--extensions <exts...>`, `--no-reuse`, `--follow-submodules`, `--follow-nested-repos`, `--include-dir <name>`, `--only-dir <path>`, `--cards`, `--export-wiring`, `--semantic`, `--semantic-model <model>`, `--semantic-endpoint <url>`, `--no-gitignore`, `--no-ignore`). |
| `plexer check [dir]` | Report added, changed, removed, or stale files against the built graph (`-e`, `--json`). |
| `plexer ask <queries...>` | Rank symbols by BM25F, PageRank, and optional `--semantic` similarity (`-n <limit>`, `--source`, `--no-source`, `--full`, `--in <path>`, `--no-graph-rank`, `--semantic`, `--semantic-model <model>`, `--semantic-endpoint <url>`, `--json`, `--no-refresh`). |
| `plexer skeleton <files...>` | List symbol signatures, line spans, and doc summaries (`--all-matches`, `--json`, `--no-refresh`). |
| `plexer read <spans...>` | Read exact `<n>:` ranges for `<file:symbol>` or `<file:Lx-Ly>` spans (`--full`, `--callers`, `--json`, `--no-refresh`). |
| `plexer grep <patterns...>` | Search indexed files by regex or fixed string (`-i`, `-F`/`--fixed`, `-C <lines>`, `--source`, `--no-source`, `--full`, `--in <path>`, `--json`, `--no-refresh`). |
| `plexer callers <symbols...>` | Walk incoming edges (`--direction <in\|out>`, `-d`/`--depth <n\|all>`, `--source`, `--no-source`, `--full`, `--in <path>`, `--json`, `--no-refresh`). |
| `plexer callees <symbols...>` | Walk outgoing edges (`-d`/`--depth <n\|all>`, `--source`, `--no-source`, `--full`, `--in <path>`, `--json`, `--no-refresh`). |
| `plexer impact <symbols...>` | Walk 2-hop incoming callers (`-d`/`--depth <n\|all>`, `--source`, `--no-source`, `--full`, `--in <path>`, `--json`, `--no-refresh`). |
| `plexer map [dir]` | Summarize directory clusters, hub symbols, and git churn (`--max-dirs <n>`, `--churn`, `--json`, `--no-refresh`). |
| `plexer blast [baseOrDir] [dir]` | Compute git diff blast radius (`--base <ref>`, `-d`/`--depth <n\|all>`, `--format <text\|markdown\|mermaid\|json>`, `--markdown`, `--mermaid`, `--json`, `--export-viz <dir>`, `--title <text>`, `--no-owners`, `--pr-author <who...>`, `--no-refresh`). |
| `plexer viz [dir]` | Serve the local HTML5 Canvas viewer (`-p <port>`, `--no-open`, `--export <dir>`, `--title <text>`, `--tabs <context,code,modules,symbols,outline,treemap>`). |
| `plexer mcp [dir]` | Start the newline-delimited JSON-RPC 2.0 MCP server exposing 9 `plexer_*` tools. |
| `plexer health [args...]` | Scan codebase health and manage `plexer/.health/` (`scan`, `next`, `backlog`, `status`, `show`, `resolve`, `suppress`, `plan`, `review`, `autofix`, `move`, `tree`, `viz`, `detect`, `zone`, `exclude`, `directives`, `config`, `prompt`). |

</details>

## Supported Languages

All **36 languages and single-file components** run via bundled WASM Tree-sitter grammars with no external compiler setup. Depth-tier resolution and exact AST call-site extraction cover **15 core and promoted languages** (TypeScript, JavaScript, Python, Go, Java, Kotlin, Swift, PHP, R, Rust, C, C++, C#, Ruby, Elixir) plus **Luau** and **3 SFC containers** (Vue, Svelte, Astro), reaching `1.0000` symbol/edge F1, `1.0000` call-site exactness, and `0/120` traps across all 20 grammars in `npm run bench:extract`. Breadth-tier parsing adds **17 languages** including Scala, Solidity, OCaml, Zig, Dart, Clojure, Nix, Lua, Bash, SQL, HCL, Protobuf, GraphQL, Objective-C, Haskell, Gleam, and CUDA.

<details>
<summary>All 36 languages and file extensions</summary>

| Tier | Count | Languages and Extensions |
| :--- | :---: | :--- |
| **Depth & promoted extraction** | 16 | TypeScript (`.ts`, `.mts`, `.cts`, `.tsx`), JavaScript (`.js`, `.mjs`, `.cjs`, `.jsx`), Python (`.py`, `.pyi`), Go (`.go`), Java (`.java`), Kotlin (`.kt`, `.kts`), Swift (`.swift`), PHP (`.php`), R (`.r`, `.R`), Rust (`.rs`), C (`.c`, `.h`), C++ (`.cpp`, `.cc`, `.cxx`, `.hpp`, `.hh`, `.hxx`, `.h++`, `.c++`, `.inl`, `.ipp`, `.tpp`, `.ixx`), C# (`.cs`), Ruby (`.rb`), Elixir (`.ex`, `.exs`), Luau (`.luau`, plus Rojo `default.project.json` and `.luaurc`) |
| **Breadth tier** | 17 | Scala (`.scala`, `.sc`), Solidity (`.sol`), OCaml (`.ml`, `.mli`), Zig (`.zig`), Dart (`.dart`), Clojure (`.clj`, `.cljs`, `.cljc`, `.bb`), Nix (`.nix`), Lua (`.lua`), Bash (`.sh`, `.bash`, `.zsh`), SQL (`.sql`), HCL (`.tf`, `.tfvars`, `.hcl`), Protobuf (`.proto`), GraphQL (`.graphql`, `.gql`), Objective-C (`.m`, `.mm`), Haskell (`.hs`), Gleam (`.gleam`), CUDA (`.cu`, `.cuh`) |
| **Container SFCs** | 3 | Vue (`.vue`), Svelte (`.svelte`), Astro (`.astro`) |

</details>

## Architecture

`plexer` persists parsed symbols, call-site edges, packed BM25F postings, and optional int8 semantic vectors in a canonical SQLite v4 WAL database (`<outDir>/.cache/index.sqlite`). Dirty-cone incremental updates, adaptive Turn-0 confidence scoring, and the `plexerd` Unix socket daemon keep repeated queries sub-millisecond to tens of milliseconds. Upgrading from v2? See [`MIGRATION-v3.md`](https://github.com/infinit-works/plexer/blob/main/MIGRATION-v3.md).

<details>
<summary>Storage layout, ranking, and daemon internals</summary>

- **Storage (`<outDir>/.cache/index.sqlite`, optional `<outDir>/.graph/wiring.json` via `--export-wiring`):** Schema-v4 SQLite WAL tables (`SQLITE_SCHEMA_VERSION = 4`) store file caches, dependency edges with `sites_blob` AST call-site lines, packed `Int32Array` `ask_term_postings` across 8 channels (`name`, `path`, `sig`, `summary`, `literals`, `body`, `stem`, `exact_ident`), and `ask_embeddings` for opt-in `--semantic` hybrid search (offline `plexer-subword-v1` fallback or loopback `127.0.0.1` / `localhost` Ollama/OpenAI-compatible providers). Legacy `< v4` caches are detected and rebuilt automatically.
- **Manifest mounts & dirty cones:** Project manifests (`default.project.json`, `.luaurc`, `tsconfig.json`, `package.json`, `Cargo.toml`, `go.mod`, `pyproject.toml`) auto-include referenced local dependencies while keeping unreferenced `vendor/` and `node_modules/` directories excluded. On edit, incremental dirty-cone rebuilds binary-merge updated posting slices across modified modules, their importers, and affected barrel re-exports.
- **Turn-0 routing & `plexerd`:** Prompt retrieval classifies prompts as `high` confidence (returning pinned definitions and crux excerpts) or `exploratory` (returning an 8-entry `candidateMap` with caller and callee counts). For repeated hook and CLI invocations, `plexerd` caches repository graphs and session seen-span state over a user-scoped Unix socket (`--no-daemon` bypasses the socket).

</details>

## Programmatic API

Ships with TypeScript declarations in [`src/index.d.ts`](https://github.com/infinit-works/plexer/blob/main/src/index.d.ts). `Plexer.ask`, `Plexer.skeleton`, `Plexer.grep`, and `Plexer.callers` accept a single string or `string[]` batches and federate `.code-workspace` or `plexer/workspace.json` configurations.

```ts
import { Plexer, formatAsk, formatReadSpans, formatSkeleton } from "@plexer/cli";

const plexer = new Plexer();
await plexer.graph("/path/to/repo");

// Single query, batched array query, or workspace federation (.code-workspace / plexer/workspace.json)
const hit = plexer.ask("/path/to/repo", "freshness fingerprints", { source: true });
const batch = plexer.ask("/path/to/app.code-workspace", ["auth guard", "session token"], { source: true });
const apis = plexer.skeleton("/path/to/repo", ["src/graph/fingerprint.js", "src/graph/workspace.js"]);
const refs = plexer.callers("/path/to/repo", ["probeDrift", "resolveSymbol"], { depth: 2 });

console.log(formatAsk(hit));
console.log(batch.map(formatAsk).join("\n"));
console.log(apis.map((s) => formatSkeleton(s)).join("\n"));
console.log(formatReadSpans(plexer.read("/path/to/repo", ["src/graph/fingerprint.js:probeDrift"])));
```

## Sponsors

Plexer is free and MIT-licensed. If Plexer is useful to you or your team, you can support its development through [GitHub Sponsors](https://github.com/sponsors/kohltastrophe) or [Ko-fi](https://ko-fi.com/kohltastrophe).

<div align="center">
  <a href="https://github.com/sponsors/kohltastrophe"><img src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsor-github.svg" alt="GitHub Sponsors" /></a>&nbsp;&nbsp;<a href="https://ko-fi.com/kohltastrophe"><img src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsor-kofi.svg" alt="Ko-fi" /></a>
  <br/><br/>
  <a href="https://github.com/sponsors/kohltastrophe"><img src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsors.svg" alt="Sponsors" /></a>
</div>

