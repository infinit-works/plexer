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

Plexer parses 36 languages plus cross-file links across docs, manifests, workflows, and assets into a local SQLite database inside `<repo>/plexer/`. Bundled WASM Tree-sitter grammars require no external compiler. Incremental rebuilds update only changed files and their affected importers.

---

<div align="center">

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-read-dark.svg"><img alt="Read less hit the right lines" src="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-read.svg"></picture>

<div align="left">

Requires **Node.js >= 22.13**.

```bash
npm install -g @plexer/cli
plexer init --global   # Install global skills, hooks, and CLI link
plexer init            # Index this repository and wire detected coding agents
```

After setup, Plexer works in the background with your coding agent:

- Injects compact symbol pointers before a prompt runs, and stays silent on unrelated or doc-only requests. On Claude Code it also skips short replies, git requests, and app messages, and includes source only when the prompt names a file or symbol.
- Compresses long passing test and build logs while keeping full failure traces intact. On Claude Code, hooks only add context and never change or approve a command, so logs stay as they are.
- Runs fast syntax and code-hygiene checks on edited lines right after each change.
- Surfaces affected callers, tests, docs, and workflows after edits so coupled files stay in sync. On Claude Code it mentions a doc or manifest only when the edit changed something it repeats, such as a symbol, signature, or command-line flag.
- Rebuilds an index after an upgrade only when the new version changes how code is indexed.

Use `plexer config` to toggle any background layer, `plexer setup --check` to audit host wiring, or `plexer uninstall --yes` to remove everything cleanly.

</div>

---

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-ship-dark.svg"><img alt="Ship faster spend fewer tokens" src="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-ship.svg"></picture>

<a href="https://github.com/infinit-works/plexer/blob/main/bench/README.md"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/infinit-works/plexer/main/assets/chart-small-dark.svg"><img src="https://raw.githubusercontent.com/infinit-works/plexer/main/assets/chart-small.svg" width="100%" alt="Plexer v4.0.0 Benchmark Summary across 456 paired live sessions"></picture></a>

</div>

Across **456 paired live sessions** on unseen procedural and obfuscated repos up to 4,650 files (6 suites, 3 anonymized high-tier models, commit `688f7aa`), Plexer cuts v3 Main API cost by **24.2%** (`-31.9%` input cost, `-44.2%` input tokens), tool calls by **55.3%**, and wall time by **23.9%** at `60/60` pass. On Cross-Artifact Drift, it lifts catch rate from **77.8% to 93.1%** (`+11` saves, `0` regressions) while cutting cost by **26.7%**. Gains are smaller on tiny repos, greenfield files, and one-line edits; see [`bench/README.md`](https://github.com/infinit-works/plexer/blob/main/bench/README.md) for per-model tables, methodology, and all 18 offline `$0` gates.

---

## Supported Agents

`plexer init` detects installed agents and writes matching instructions, skills, hooks, or MCP config (`plexer init --list-agents` lists all 12 IDs).

| Agent | Setup | Extras |
| :--- | :--- | :--- |
| **Claude Code** | Skill + hooks | Statusline, optional `--mcp` |
| **Google Antigravity** | Plugin + skills + hooks | Live graph explorer sidecar, optional `--mcp` |
| **Codex / `AGENTS.md` CLIs** | `AGENTS.md` + skill + hooks | Optional `--mcp` (`CODEX_HOME` supported) |
| **Gemini CLI** | `GEMINI.md` + skill + hooks | Optional `--mcp` |
| **Cursor** | `.cursor/rules/plexer.mdc` + hooks | MCP enabled by default |

Plexer also configures **Windsurf**, **GitHub Copilot**, **OpenCode**, **Kiro**, **Grok**, **Hermes Agent**, and **AdaL**. Hookless editors connect over stdio with `plexer mcp`, and multi-root workspaces in `.code-workspace` or `plexer/workspace.json` federate automatically.

## Commands You Might Run

Your agent invokes Plexer's search, span-read, batching, and refactoring commands automatically (see `plexer --help` or [`src/index.d.ts`](https://github.com/infinit-works/plexer/blob/main/src/index.d.ts)). Commands you will run directly:

| Command | What it does |
| :--- | :--- |
| `plexer init [dir]` | Index the repository and wire detected agents (`--global` for global skills and hooks) |
| `plexer explore "<question>"` | Answer "how does X work" or connect two symbols, with source, call paths, and impact |
| `plexer status` | Show index freshness, daemon state, and indexed counts |
| `plexer health` | Audit dead code, duplication, architecture, AI slop, and integrity (`check`, `fix`, `trend`) |
| `plexer viz` | Open the local interactive graph and treemap explorer (`--export <dir>` for static HTML) |
| `plexer blast --base main` | List confidence-tiered callers (`WILL BREAK` / `LIKELY` / `MAY`), tests, and coupled docs for a diff |
| `plexer trace <sym\|file>` | Trace bidirectional execution flows from entrypoints to downstream sinks and artifacts |
| `plexer config` | Toggle individual background hook layers on or off |
| `plexer uninstall --yes` | Remove host wiring and local index files |

Upgrading from v2 or v3? See [`MIGRATION-v3.md`](https://github.com/infinit-works/plexer/blob/main/MIGRATION-v3.md).

## Supported Languages

Plexer bundles WASM Tree-sitter grammars for **36 languages and single-file components**, plus cross-file link tracking across Markdown, MDX, RST, AsciiDoc, HTML, CSS/SCSS, JSON/YAML/TOML configs, and CI workflows.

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
  <a href="https://kohltastrophe.github.io/kohltastrophe/sponsors.svg"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsors-dark.svg" /><img src="https://kohltastrophe/kohltastrophe/badges/sponsors-light.svg" alt="Sponsors" /></picture></a>
</p>
