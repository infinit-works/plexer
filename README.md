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

_Plexer builds a local SQLite code graph for coding agents. It indexes symbols, call edges, cross-file links, and exact line spans so agents fetch definitions, callers, and blast radius without reading whole files._

[![CI](https://img.shields.io/github/actions/workflow/status/infinit-works/plexer/release.yml?style=for-the-badge)](https://github.com/infinit-works/plexer/actions/workflow/status/infinit-works/plexer/release.yml) [![npm](https://img.shields.io/npm/v/@plexer/cli?style=for-the-badge)](https://www.npmjs.com/package/@plexer/cli) [![License](https://img.shields.io/github/license/infinit-works/plexer?style=for-the-badge)](https://github.com/infinit-works/plexer/blob/main/LICENSE) [![GitHub Release](https://img.shields.io/github/v/release/infinit-works/plexer?style=for-the-badge)](https://github.com/infinit-works/plexer/releases)

---

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-index-dark.svg"><img alt="Index once stay current" src="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-index.svg"></picture>

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/infinit-works/plexer/main/assets/how-it-works-dark.svg"><img src="https://raw.githubusercontent.com/infinit-works/plexer/main/assets/how-it-works.svg" width="100%" alt="How Plexer works: bundled WASM Tree-sitter parses 36 languages and single-file components into a local SQLite code graph with incremental rebuilds, serving line spans, lifecycle hooks, callers, blast radius, health triage, interactive graph visualization, and MCP across 12 hosts."></picture>

</div>

Bundled WASM Tree-sitter grammars parse 36 languages, single-file components, and cross-file links across docs, manifests, workflows, and assets into `<repo>/plexer/`. When files change, incremental rebuilds update only the edited modules and their affected importers.

---

<div align="center">

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-read-dark.svg"><img alt="Read less hit the right lines" src="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-read.svg"></picture>

<div align="left">

Requires **Node.js >= 22.13** (uses built-in `node:sqlite`).

```bash
npm install -g @plexer/cli

plexer init --global   # Install global CLI link, skills, and lifecycle hooks
plexer init            # Index this repository (<repo>/plexer/) and wire detected hosts

plexer ask "parseWalkDepth" -n 1                  # Rank symbols with callers and source
plexer callers parseWalkDepth --depth 2           # Trace incoming callers across 2 hops
plexer read src/graph/traverse.js:parseWalkDepth  # Read exact <file:symbol> or <file:Lx-Ly>
plexer blast --base main --markdown               # Compute diff blast radius against main
plexer viz                                        # Open the local graph explorer
```

Sample output (`plexer ask "parseWalkDepth" -n 1`):

```text
plexer ask — "parseWalkDepth"  (lexical)

1. parseWalkDepth · function — src/graph/traverse.js:L239-L248
   Parse a walk depth (`number | "all" | "full" | "max" | undefined`) into a positive integer or `Infinity` (returns `NaN` when invalid).
   related: ← resolveTraceDepth (src/mcp/tools.js:L276-L281)
   call sites (5):
     ← blastRadius (src/blast/blast.js:L1057-L1103) → L1060: const parsedDepth = parseWalkDepth(opts?.depth, 2);
     ← blastRadiusFromDir (src/blast/blast.js:L63-L86) → L75: const parsedDepth = parseWalkDepth(dirOpts.depth, 2);
     ← blastRadiusIn (src/blast/blast.js:L1518-L1561) → L1523: const parsedDepth = parseWalkDepth(depth, 2);
     ← resolveCliDepth (src/graph/traverse-cli.js:L799-L808) → L802: const d = parseWalkDepth(raw, defaultDepth);
     ← callers (src/index.js:L780-L794) → L782: const depth = parseWalkDepth(opts.depth, 1);

239: export function parseWalkDepth(raw, defaultDepth = 1) {
240:     if (raw === undefined || raw === null)
241:         return defaultDepth;
242:     if (raw === Number.POSITIVE_INFINITY)
243:         return Number.POSITIVE_INFINITY;
244:     if (typeof raw === "string" && /^(all|full|max)$/i.test(raw.trim()))
245:         return Number.POSITIVE_INFINITY;
246:     const d = Number(raw);
247:     return Number.isFinite(d) && d >= 1 ? Math.floor(d) : Number.NaN;
248: }
```

Once initialized, lifecycle hooks work in the background across Antigravity, Claude Code, Codex, Gemini CLI, and Cursor. They inject relevant code spans on the first turn while staying silent (`0 B`) on unrelated or doc-only prompts. During a session, hooks deduplicate repeated reads, compress noisy test and build output, check edited files for syntax errors, and surface coupled docs or configs when code changes. You can toggle any hook layer with `plexer config` or remove host wiring with `plexer uninstall --yes`.

</div>

---

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-ship-dark.svg"><img alt="Ship faster spend fewer tokens" src="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-ship.svg"></picture>

<a href="https://github.com/infinit-works/plexer/blob/main/bench/README.md"><img src="https://raw.githubusercontent.com/infinit-works/plexer/main/assets/chart-small.svg" width="100%" alt="Plexer v3 Uncontaminated Multi-Model Benchmark Summary across Gemini 4 Neon High, Orchestrator, Hydrogen High, Claude Opus 5.5 High, and Claude Sonnet 5.5 High"></a>

</div>

We benchmarked Plexer across **600 live sessions** on procedural codebases (0% pretraining exposure) and symbol-obfuscated repositories up to 4,650 files. Every task passed on both arms (`100/100` task medians), with API cost measured at `2026-12` list rates including thinking tokens.

| Model Configuration (`v3.4`, `N=3`, 20 tasks each) | API Cost (`Cold → plexer`) | Tool Calls | Wall Time |
| :--- | :---: | :---: | :---: |
| **`Gemini 4 Neon (High)`** | **-34.1%** (`$5.27 → $3.47`) | **-51.0%** | **-29.3%** |
| **`Gemini 4 Hydrogen (High)`** | **-28.2%** (`$2.42 → $1.74`) | **-42.8%** | **-23.0%** |
| **`Orchestrator (Neon H → Hydrogen H)`** | **-30.7%** (`$5.58 → $3.87`) | **-48.2%** | **-26.6%** |
| **`Claude Opus 5.5 (High)`** | **-31.8%** (`$5.42 → $3.70`) | **-32.6%** | **-26.3%** |
| **`Claude Sonnet 5.5 (High)`** | **-23.9%** (`$1.60 → $1.22`) | **-17.1%** | **-18.4%** |
| **Combined (600 sessions)** | **-31.0%** (`$20.30 → $14.00`) | **-43.1%** | **-26.1%** |

On a separate 12-task drift-correctness suite where unit tests pass after editing code alone while coupled workflows, manifests, schemas, or docs break, Plexer produces **17 saves with 0 regressions and 0 unrelated edits** across 4 models. It raises catch rates from **16.7% to 75.0%** (`+58.3pp`, **-21.2%** cost) on `Gemini 4 Hydrogen (High)`, **33.3% to 75.0%** (`+41.7pp`) on `Claude Sonnet 5.5 (High)`, and **41.7% to 83.3%** (`+41.7pp`, **-5.9%** wall time) on `Claude Opus 5.5 (High)`. `Gemini 4 Neon (High)` holds **100%** accuracy at **-41.1%** cost and **-40.1%** wall time.

See [`bench/README.md`](https://github.com/infinit-works/plexer/blob/main/bench/README.md) for locked holdout splits (`-30.0%` combined), middleware stress tests (`-51.5%` on Neon High), statistical significance, cache-normalization notes, and offline `$0` suites (`npm run eval:zero`).

---

## Hosts & Integrations

`plexer init` detects installed agents (`plexer init --list-agents` lists all 12 IDs) and writes matching instructions, skills, hooks, or MCP config.

| Host | ID | Setup | Hooks & Extras | MCP (`plexer mcp`) |
| :--- | :--- | :--- | :--- | :--- |
| **Claude Code** | `claude` | Skill + instructions | Full hooks + statusline | Opt-in (`--mcp`) |
| **Google Antigravity** | `antigravity` | Plugin + skills | Full hooks + live viz sidecar | Opt-in (`--mcp`) |
| **Codex / `AGENTS.md` CLIs** | `agents` | `AGENTS.md` + skill | Full hooks | Opt-in (`--mcp`) |
| **Gemini CLI** | `gemini` | `GEMINI.md` + skill | Prompt + tool hooks | Opt-in (`--mcp`) |
| **Cursor** | `cursor` | `.cursor/rules/plexer.mdc` | Prompt + post-edit hooks | Default on |

Plexer also configures rules and default MCP wiring for **Windsurf** (`windsurf`), **GitHub Copilot** (`copilot`), **OpenCode** (`opencode`), **Kiro** (`kiro`), and **Grok** (`grok`), plus CLI instructions/skills for **Hermes Agent** (`hermes`) and **AdaL** (`adal`).

Editors without hooks connect over stdio via `plexer mcp`, which exposes 2 compact tools (`plexer_batch` and `plexer_edit`) by default or all 9 individual tools with `--legacy-tools`. Queries automatically federate multi-root workspaces declared in `.code-workspace` or `plexer/workspace.json`.

## Codebase Health & Visualization

`plexer health` combines static AST and graph checks (dead code, duplicates, coupling, security traps, and broken cross-file links) with guided review dimensions. Findings go into a persistent triage queue in `plexer/.health/` managed with `scan`, `next`, `plan`, `resolve`, `autofix --dry-run`, and `move`.

`plexer viz` opens a local interactive graph explorer with `Files`, `Symbols`, `Blast`, and health `Treemap` views. The `Files` tab renders every repository file, cross-file edge, and broken link target, and `--export <dir>` writes a single standalone HTML page. In Google Antigravity, the bundled plugin opens the explorer directly in a live sidecar pane.

## CLI Reference

Query commands refresh modified files automatically and support `--json`, `--dir <path>`, `--session <id>`, and `--no-daemon`.

| Command | What it does |
| :--- | :--- |
| `plexer init [dir]` | Build `<repo>/plexer/` and wire detected hosts (`--global` for global skills and hooks) |
| `plexer ask <queries...>` | Rank matching symbols with callers and `<n>:` source excerpts |
| `plexer callers <symbols...>` | Walk incoming callers (`callees` walks outgoing; `impact` defaults to depth 2) |
| `plexer skeleton <files...>` | Print symbol signatures, line spans, and doc summaries without bodies |
| `plexer read <spans...>` | Read exact `<file:symbol>` or `<file:Lx-Ly>` spans (`view` folds sibling bodies) |
| `plexer batch "<cmd> ;; ..."` | Run multiple graph, view, or edit commands in one call |
| `plexer patch <file:sym\|Lx-Ly>` | Replace a symbol or range with Tree-sitter syntax verification and rollback |
| `plexer rename <old> <new>` | Graph-guided, syntax-verified symbol rename across files |
| `plexer blast [baseOrDir]` | Compute git diff blast radius with test coverage and owner hints |
| `plexer health [sub]` | Audit codebase health and work through the `plexer/.health/` queue |
| `plexer viz [dir]` | Open the local graph explorer or export standalone HTML |

<details>
<summary>All 25 CLI commands and flags</summary>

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
| `plexer read <spans...>` | Read exact `<n>:` ranges for `<file:symbol>` or `<file:Lx-Ly>` spans (`--fold`, `--full`, `--callers`, `--json`, `--no-refresh`). |
| `plexer view <file> [syms...]` | Render an AST-folded file view (`--max-bytes <n>`, `--json`, `--no-refresh`). |
| `plexer batch "<cmd> ;; ..."` | Run multiple graph, view, or edit commands in one invocation capped under 9 KB stdout (`--max-bytes <n>`, `--json`). |
| `plexer patch <file:sym\|Lx-Ly>` | Replace a symbol or range from stdin or `--file` with syntax verification and rollback (`--dry-run`, `--force`, `--json`). |
| `plexer rename <old> <new>` | Graph-guided, syntax-verified multi-file symbol rename (`--in <path>`, `--dry-run`, `--force`, `--json`). |
| `plexer exec -- <cmd...>` | Compress shell output (`tests`, `git`, `lint`, `generic`) with raw-log spill files and daemon caching (`--b64 <cmd>`, `--max-bytes <n>`, `--no-cache`). |
| `plexer grep <patterns...>` | Search indexed files by regex or fixed string (`-i`, `-F`/`--fixed`, `-C <lines>`, `--source`, `--no-source`, `--full`, `--in <path>`, `--json`, `--no-refresh`). |
| `plexer callers <symbols...>` | Walk incoming edges (`--direction <in\|out>`, `-d`/`--depth <n\|all>`, `--source`, `--no-source`, `--full`, `--in <path>`, `--json`, `--no-refresh`). |
| `plexer callees <symbols...>` | Walk outgoing edges (`-d`/`--depth <n\|all>`, `--source`, `--no-source`, `--full`, `--in <path>`, `--json`, `--no-refresh`). |
| `plexer impact <symbols...>` | Walk 2-hop incoming callers (`-d`/`--depth <n\|all>`, `--source`, `--no-source`, `--full`, `--in <path>`, `--json`, `--no-refresh`). |
| `plexer map [dir]` | Summarize directory clusters, hub symbols, and git churn (`--max-dirs <n>`, `--churn`, `--json`, `--no-refresh`). |
| `plexer dossier [dir]` | Print or rebuild the cached Repo Dossier of verified project commands and hubs (`--refresh`, `--json`). |
| `plexer blast [baseOrDir] [dir]` | Compute git diff blast radius (`--base <ref>`, `-d`/`--depth <n\|all>`, `--format <text\|markdown\|mermaid\|json>`, `--markdown`, `--mermaid`, `--json`, `--export-viz <dir>`, `--title <text>`, `--no-owners`, `--pr-author <who...>`, `--no-refresh`). |
| `plexer config [get\|set\|reset]` | Toggle middleware layers (`execCompress`, `terse`, `syntaxGuard`, `compactGuard`, `dossier`, `turn2Starvation`, `antiDoublePay`, `--global`, `--json`). |
| `plexer viz [dir]` | Serve the local graph explorer (`-p <port>`, `--no-open`, `--export <dir>`, `--title <text>`, `--tabs <context,code,files,symbols,outline,treemap>`). |
| `plexer mcp [dir]` | Start the JSON-RPC 2.0 stdio MCP server (`plexer_batch` + `plexer_edit`, or `--legacy-tools` for all 9 individual tools). |
| `plexer health [args...]` | Scan codebase health and manage `plexer/.health/` (`scan`, `next`, `backlog`, `status`, `show`, `resolve`, `suppress`, `plan`, `review`, `autofix`, `move`, `tree`, `viz`, `detect`, `zone`, `exclude`, `directives`, `config`, `prompt`). |

</details>

## Supported Languages

Plexer ships bundled WASM Tree-sitter grammars for **36 languages and single-file components**, so indexing works with no external compiler toolchain. It also tracks cross-file links across Markdown, MDX, RST, AsciiDoc, HTML, CSS/SCSS, JSON/YAML/TOML manifests, CI workflows, and static code I/O.

<details>
<summary>All 36 languages and file extensions</summary>

| Tier | Count | Languages and Extensions |
| :--- | :---: | :--- |
| **Depth & promoted extraction** | 16 | TypeScript (`.ts`, `.mts`, `.cts`, `.tsx`), JavaScript (`.js`, `.mjs`, `.cjs`, `.jsx`), Python (`.py`, `.pyi`), Go (`.go`), Java (`.java`), Kotlin (`.kt`, `.kts`), Swift (`.swift`), PHP (`.php`), R (`.r`, `.R`), Rust (`.rs`), C (`.c`, `.h`), C++ (`.cpp`, `.cc`, `.cxx`, `.hpp`, `.hh`, `.hxx`, `.h++`, `.c++`, `.inl`, `.ipp`, `.tpp`, `.ixx`), C# (`.cs`), Ruby (`.rb`), Elixir (`.ex`, `.exs`), Luau (`.luau`, plus Rojo `default.project.json` and `.luaurc`) |
| **Breadth tier** | 17 | Scala (`.scala`, `.sc`), Solidity (`.sol`), OCaml (`.ml`, `.mli`), Zig (`.zig`), Dart (`.dart`), Clojure (`.clj`, `.cljs`, `.cljc`, `.bb`), Nix (`.nix`), Lua (`.lua`), Bash (`.sh`, `.bash`, `.zsh`), SQL (`.sql`), HCL (`.tf`, `.tfvars`, `.hcl`), Protobuf (`.proto`), GraphQL (`.graphql`, `.gql`), Objective-C (`.m`, `.mm`), Haskell (`.hs`), Gleam (`.gleam`), CUDA (`.cu`, `.cuh`) |
| **Container SFCs** | 3 | Vue (`.vue`), Svelte (`.svelte`), Astro (`.astro`) |

</details>

## Architecture

Plexer stores parsed symbols, call edges, BM25F search postings, and optional int8 semantic vectors in a local SQLite WAL database (`<repo>/plexer/.cache/index.sqlite`). Project manifests (`package.json`, `tsconfig.json`, `Cargo.toml`, `go.mod`, `pyproject.toml`, `default.project.json`, `.luaurc`) auto-mount referenced local dependencies while skipping unreferenced vendor trees. Repeated CLI and hook calls route through the `plexerd` background daemon to keep hot graphs in memory (`--no-daemon` bypasses it). Upgrading from v2? See [`MIGRATION-v3.md`](https://github.com/infinit-works/plexer/blob/main/MIGRATION-v3.md).

## Programmatic API

Ships with TypeScript types in [`src/index.d.ts`](https://github.com/infinit-works/plexer/blob/main/src/index.d.ts) and supports single queries, batched arrays, and multi-root workspaces.

```ts
import { Plexer, formatAsk, formatReadSpans, formatSkeleton } from "@plexer/cli";

const plexer = new Plexer();
await plexer.graph("/path/to/repo");

const hit = plexer.ask("/path/to/repo", "freshness fingerprints", { source: true });
const apis = plexer.skeleton("/path/to/repo", ["src/graph/fingerprint.js", "src/graph/workspace.js"]);
const refs = plexer.callers("/path/to/repo", "probeDrift", { depth: 2 });
const span = plexer.read("/path/to/repo", ["src/graph/fingerprint.js:probeDrift"]);

console.log(formatAsk(hit));
console.log(formatSkeleton(apis[0]));
console.log(formatReadSpans(span));
console.log(`${refs.length} caller matches`);
```

## Sponsors

Plexer is free and MIT-licensed. If Plexer is useful to you or your team, you can support its development through [GitHub Sponsors](https://github.com/sponsors/kohltastrophe) or [Ko-fi](https://ko-fi.com/kohltastrophe).

<div align="center">
  <a href="https://github.com/sponsors/kohltastrophe"><img src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsor-github.svg" alt="GitHub Sponsors" /></a>&nbsp;&nbsp;<a href="https://ko-fi.com/kohltastrophe"><img src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsor-kofi.svg" alt="Ko-fi" /></a>
  <br/><br/>
  <a href="https://github.com/sponsors/kohltastrophe"><img src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsors.svg" alt="Sponsors" /></a>
</div>
