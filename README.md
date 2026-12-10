<div align="right">
<a href="https://github.com/infinit-works/plexer"><img align="left" src="https://raw.githubusercontent.com/infinit-works/plexer/main/assets/logo.svg" width="128" alt="Plexer"></a>
<a href="https://www.npmjs.com/package/@plexer/cli"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/main/.github/img/link-npm-dark.svg"><img alt="npm" src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/main/.github/img/link-npm.svg"></picture></a>
<a href="https://github.com/infinit-works/plexer/blob/main/bench/README.md"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/main/.github/img/link-benchmarks-dark.svg"><img alt="Benchmarks" src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/main/.github/img/link-benchmarks.svg"></picture></a>
<a href="https://github.com/infinit-works/plexer/releases"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/main/.github/img/link-download-dark.svg"><img alt="Download" src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/main/.github/img/link-download.svg"></picture></a>
<a href="https://discord.gg/kohl"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/main/.github/img/link-discord-dark.svg"><img alt="Discord" src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/main/.github/img/link-discord.svg"></picture></a>
</div>
<br/>
<br/>
<br/>
<br/>

<div align="center">

# Index once. Read less. Ship faster.

_Plexer builds a local code graph for AI coding agents. It tracks symbols, callers, cross-file links, and exact line ranges so your agent jumps straight to the code it needs instead of reading whole files._

[![CI](https://img.shields.io/github/actions/workflow/status/infinit-works/plexer/release.yml?style=for-the-badge)](https://github.com/infinit-works/plexer/actions/workflow/status/infinit-works/plexer/release.yml) [![npm](https://img.shields.io/npm/v/@plexer/cli?style=for-the-badge)](https://www.npmjs.com/package/@plexer/cli) [![License](https://img.shields.io/github/license/infinit-works/plexer?style=for-the-badge)](https://github.com/infinit-works/plexer/blob/main/LICENSE) [![GitHub Release](https://img.shields.io/github/v/release/infinit-works/plexer?style=for-the-badge)](https://github.com/infinit-works/plexer/releases)

---

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-index-dark.svg"><img alt="Index once stay current" src="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-index.svg"></picture>

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/infinit-works/plexer/main/assets/how-it-works-dark.svg"><img src="https://raw.githubusercontent.com/infinit-works/plexer/main/assets/how-it-works.svg" width="100%" alt="How Plexer works: bundled WASM Tree-sitter parses 36 languages and single-file components into a local SQLite code graph with incremental rebuilds, serving line spans, lifecycle hooks, callers, blast radius, health triage, interactive graph visualization, and MCP across 12 hosts."></picture>

</div>

Plexer parses 36 languages and cross-file links across docs, manifests, workflows, and assets into a local SQLite database inside `<repo>/plexer/`. No external compiler toolchain is required, and incremental rebuilds update only the files that changed and their affected importers.

---

<div align="center">

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-read-dark.svg"><img alt="Read less hit the right lines" src="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-read.svg"></picture>

<div align="left">

Requires **Node.js >= 22.13**.

```bash
npm install -g @plexer/cli
plexer init --global   # Install skills, hooks, and global CLI link
plexer init            # Index this repository and wire detected coding agents
```

After setup, Plexer works in the background with your coding agent:

- Injects compact symbol pointers before a prompt runs, and stays silent on unrelated or doc-only requests.
- Compresses long passing test and build logs while preserving full failure traces.
- Runs a fast syntax and code-hygiene check on edited lines right after each change.
- Surfaces affected callers, tests, docs, and workflows after edits so coupled files stay in sync.

Use `plexer config` to toggle any background layer, or `plexer uninstall --yes` to remove host wiring cleanly.

</div>

---

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-ship-dark.svg"><img alt="Ship faster spend fewer tokens" src="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-ship.svg"></picture>

<a href="https://github.com/infinit-works/plexer/blob/main/bench/README.md"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/infinit-works/plexer/main/assets/chart-small-dark.svg"><img src="https://raw.githubusercontent.com/infinit-works/plexer/main/assets/chart-small.svg" width="100%" alt="Plexer v4 Benchmark Summary across 1,228 live paired sessions covering Drift misses, full API cost, input token cost, cumulative input tokens, wall time, tool calls, and peak vs. low-end floor workloads"></picture></a>

</div>

Across **1,228 live paired sessions** across **6 uncontaminated suites** on unseen repositories (up to 4,650 files), Plexer cut **cumulative input tokens by 36.5%**, **input-only token cost by 31.8%**, **full API cost by 25.9%** (including thinking tokens), **tool calls by 43.5%**, and **wall time by 19.3%** across the 600 main benchmark runs (**59.5% cumulative input tokens**, **49.9% post-Turn-1 uncached tokens**, **44.4% input token cost**, **35.2% full API cost**, and **30.0% wall time** with **20/20 wins** on Gemini 4 Neon High). On multi-file stress workloads (`S1`-`S6`), savings reach **61.4% cumulative input tokens**, **54.1% input token cost**, and **45.0% full API cost**, and on the 8-pillar Peak suite (`K1`-`K8`, 144 runs), Plexer cuts **30.6% cumulative input tokens**, **21.3% input token cost**, and **16.1% full API cost** combined (**56.4% cumulative input tokens**, **39.3% post-Turn-1 uncached tokens**, **36.2% input token cost**, **32.6% full API cost**, and **27.5% wall time** with **8/8 wins** on Gemini 4 Neon High). Across cross-artifact drift tasks, Plexer caught **19** cross-file bugs that baseline runs missed with zero regressions and zero false-positive drift nudges. Savings are smaller on tiny repositories under 15 files, brand-new greenfield files, or single-line config and typo edits where agents already need little navigation. See [`bench/README.md`](https://github.com/infinit-works/plexer/blob/main/bench/README.md) for per-model results, token-vs-API cost breakdowns, methodology, and all 15 offline verification gates.

---

## Supported Agents

`plexer init` detects installed coding agents and writes matching instructions, skills, hooks, or MCP config (`plexer init --list-agents` lists all 12 IDs).

| Agent | Setup | Extras |
| :--- | :--- | :--- |
| **Claude Code** | Skill + hooks | Statusline, optional `--mcp` |
| **Google Antigravity** | Plugin + skills + hooks | Live graph explorer sidecar, optional `--mcp` |
| **Codex / `AGENTS.md` CLIs** | `AGENTS.md` + skill + hooks | Optional `--mcp` |
| **Gemini CLI** | `GEMINI.md` + skill + hooks | Optional `--mcp` |
| **Cursor** | `.cursor/rules/plexer.mdc` + hooks | MCP enabled by default |

Plexer also configures **Windsurf**, **GitHub Copilot**, **OpenCode**, **Kiro**, **Grok**, **Hermes Agent**, and **AdaL**. Editors without hook support connect over stdio with `plexer mcp`, and multi-root workspaces declared in `.code-workspace` or `plexer/workspace.json` federate automatically.

## Commands You Might Run

Your coding agent runs Plexer's search, span-read, refactoring, and diagnostic commands automatically (run `plexer --help` for the full CLI, or see [`src/index.d.ts`](https://github.com/infinit-works/plexer/blob/main/src/index.d.ts) for the TypeScript API). These are the main commands you will run directly:

| Command | What it does |
| :--- | :--- |
| `plexer init [dir]` | Index the repository and wire detected agents (`--global` for global skills and hooks) |
| `plexer status` | Check index freshness, daemon state, and indexed counts |
| `plexer health` | Audit architecture, dead code, duplication, and tests (`check` for fast diff gates, `fix` for autofixes, `trend` for score history) |
| `plexer viz` | Open the local interactive graph and treemap explorer (`--export <dir>` writes standalone HTML) |
| `plexer blast --base main` | Show confidence-tiered callers (`WILL BREAK` / `LIKELY` / `MAY`), tests, and coupled docs for your branch diff |
| `plexer trace <sym\|file>` | Trace bidirectional execution flows from entrypoints through a symbol to downstream sinks and artifacts |
| `plexer config` | Toggle individual background hook layers on or off |
| `plexer uninstall --yes` | Remove host wiring and local index files |

Upgrading from v2? See [`MIGRATION-v3.md`](https://github.com/infinit-works/plexer/blob/main/MIGRATION-v3.md).

## Supported Languages

Plexer ships bundled WASM Tree-sitter grammars for **36 languages and single-file components**, plus cross-file link tracking across Markdown, MDX, RST, AsciiDoc, HTML, CSS/SCSS, JSON/YAML/TOML configs, and CI workflows.

<details>
<summary>All 36 languages and file extensions</summary>

| Tier | Count | Languages and Extensions |
| :--- | :---: | :--- |
| **Depth & promoted extraction** | 16 | TypeScript (`.ts`, `.mts`, `.cts`, `.tsx`), JavaScript (`.js`, `.mjs`, `.cjs`, `.jsx`), Python (`.py`, `.pyi`), Go (`.go`), Java (`.java`), Kotlin (`.kt`, `.kts`), Swift (`.swift`), PHP (`.php`), R (`.r`, `.R`), Rust (`.rs`), C (`.c`, `.h`), C++ (`.cpp`, `.cc`, `.cxx`, `.hpp`, `.hh`, `.hxx`, `.h++`, `.c++`, `.inl`, `.ipp`, `.tpp`, `.ixx`), C# (`.cs`), Ruby (`.rb`), Elixir (`.ex`, `.exs`), Luau (`.luau`, plus Rojo `default.project.json` and `.luaurc`) |
| **Breadth tier** | 17 | Scala (`.scala`, `.sc`), Solidity (`.sol`), OCaml (`.ml`, `.mli`), Zig (`.zig`), Dart (`.dart`), Clojure (`.clj`, `.cljs`, `.cljc`, `.bb`), Nix (`.nix`), Lua (`.lua`), Bash (`.sh`, `.bash`, `.zsh`), SQL (`.sql`), HCL (`.tf`, `.tfvars`, `.hcl`), Protobuf (`.proto`), GraphQL (`.graphql`, `.gql`), Objective-C (`.m`, `.mm`), Haskell (`.hs`), Gleam (`.gleam`), CUDA (`.cu`, `.cuh`) |
| **Container SFCs** | 3 | Vue (`.vue`), Svelte (`.svelte`), Astro (`.astro`) |

</details>

## Sponsors

Plexer is free and [MIT-licensed](https://github.com/infinit-works/plexer/blob/main/LICENSE). If Plexer is useful to you or your team, you can support its development through [GitHub Sponsors](https://github.com/sponsors/kohltastrophe) or [Ko-fi](https://ko-fi.com/kohltastrophe).

<p align="center">
  <a href="https://github.com/sponsors/kohltastrophe"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsor-github-dark.svg" /><img src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsor-github-light.svg" alt="GitHub Sponsors" width="390" /></picture></a><a href="https://ko-fi.com/kohltastrophe"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsor-kofi-dark.svg" /><img src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsor-kofi-light.svg" alt="Ko-fi" width="390" /></picture></a>
</p>

<p align="center">
  <a href="https://kohltastrophe.github.io/kohltastrophe/sponsors.svg"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsors-dark.svg" /><img src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsors-light.svg" alt="Sponsors" /></picture></a>
</p>
