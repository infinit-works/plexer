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

_Plexer gives coding agents a map of your code. They ask one question instead of opening file after file, and they hear about it when an edit breaks code somewhere else._

[![CI](https://img.shields.io/github/actions/workflow/status/infinit-works/plexer/release.yml?style=for-the-badge)](https://github.com/infinit-works/plexer/actions/workflows/release.yml) [![npm](https://img.shields.io/npm/v/@plexer/cli?style=for-the-badge)](https://www.npmjs.com/package/@plexer/cli) [![License](https://img.shields.io/github/license/infinit-works/plexer?style=for-the-badge)](https://github.com/infinit-works/plexer/blob/main/LICENSE) [![GitHub Release](https://img.shields.io/github/v/release/infinit-works/plexer?style=for-the-badge)](https://github.com/infinit-works/plexer/releases)

---

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-index-dark.svg"><img alt="Index once stay current" src="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-index.svg"></picture>

</div>

Requires **Node.js 22.13 or newer**. Everything runs on your computer. There is no account, model or compiler to set up.

```bash
npm install -g @plexer/cli
plexer init --global   # connect the coding agents on this computer
plexer init            # index this repository
```

From then on it works by itself:

- **You ask for something.** When your request clearly matches code in the repository, the agent gets the best places to look, with source if you named a symbol. Otherwise Plexer adds nothing.
- **The agent looks around.** `plexer explore` answers "how does X work" with the source, the call path and further places. `plexer callers` lists every use it knows, with the line.
- **The agent edits.** When a caller no longer fits the changed code, the agent hears which line, and once more at the end if it is still broken.

The index lives in `plexer/` inside the repository, stays out of Git, and follows your edits. After an edit Plexer reads only the changed files again and links again whatever they can affect.

<div align="center">

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-read-dark.svg"><img alt="Read less hit the right lines" src="https://raw.githubusercontent.com/infinit-works/plexer/main/.github/img/h3-read.svg"></picture>

</div>

This is [chi](https://github.com/go-chi/chi), a Go router. One question, shortened here to two of its places:

````console
$ plexer explore "how are middlewares chained"
chain.go:L18-L20  Middlewares.HandlerFunc
```
18: func (mws Middlewares) HandlerFunc(h http.HandlerFunc) http.Handler {
19: 	return &ChainHandler{h, chain(mws, h), mws}
20: }
```

chain.go:L36-L49  chain  ← Middlewares.HandlerFunc, line 19
```
36: func chain(middlewares []func(http.Handler) http.Handler, endpoint http.Handler) http.Handler {
37: 	// Return ahead of time if there aren't any middlewares for the chain
…
````

Then the agent gives `chain` another parameter and updates the calls in the same file. One call elsewhere is left, and this comes back with the edit:

```text
⚠ contract break: chain needs `endpoint` -> mux.go:L526
```

## Results

Measured on seven projects that were kept aside while Plexer was built: zod, click, httpx, cobra, gin, clap and flux. The right answers come from compilers, type checkers and real commits. "Best other" is the best of [codegraph](https://github.com/colbymchenry/codegraph), [codebase-memory](https://github.com/DeusData/codebase-memory-mcp) and a plain word search without any graph.

| | Plexer | Best other |
| :--- | ---: | ---: |
| **Who uses this?** Files found and right, without Luau | **94%** | 85%, codegraph |
| The same for Luau | **81%** | 13%, codebase-memory |
| **Everyday question:** a right place in the first 8 KB | **82%** | 47%, word search |
| **Request from a real commit** that does not name the code: share of the code to change in the first 8 KB | 72% | 72%, word search |
| The same, counting only code whose source is printed | 25% | **27%**, word search |
| **Real edits that broke other files:** the agent is warned | 55% | **73%**, word search |
| Warned files that really broke | **84%** | 5%, word search |

**Where others are better**

- Searching for every changed name catches more broken edits than Plexer's warnings do. About 19 of 20 files that it names are fine, though, so Plexer only warns when it is sure.
- codebase-memory indexes a large project faster (clap: 3.0 s, Plexer 3.9 s) and needs less than half the memory.
- Changes to settings, flags and routes are hard for every tool here, and Plexer warns about almost none of them.

These figures say how well Plexer knows a codebase. Whether an agent solves whole tasks for less money is measured next, and will be published here either way. [How it is measured](https://github.com/infinit-works/plexer/blob/main/bench/README.md) · [All results](https://github.com/infinit-works/plexer/blob/main/bench/RESULTS.md) · [Every look at the projects kept aside](https://github.com/infinit-works/plexer/blob/main/bench/sealed-looks.md)

## Supported Agents

`plexer init` finds the agents you have installed and sets up each one. `plexer init --list-agents` lists all 12.

| Agent | Setup | Extras |
| :--- | :--- | :--- |
| **Claude Code** | Skill + hooks | Statusline, optional `--mcp` |
| **Google Antigravity** | Plugin + skills + hooks | Map of the code in a side panel, optional `--mcp` |
| **Codex / `AGENTS.md` CLIs** | `AGENTS.md` + skill + hooks | Optional `--mcp` (`CODEX_HOME` supported) |
| **Gemini CLI** | `GEMINI.md` + skill + hooks | Optional `--mcp` |
| **Cursor** | `.cursor/rules/plexer.mdc` + hooks | MCP enabled by default |

**Windsurf**, **GitHub Copilot**, **OpenCode**, **Kiro**, **Grok**, **Hermes Agent** and **AdaL** work too. Agents without hooks connect with `plexer mcp`.

On Claude Code, hooks only add context. They never change or approve a command, and `plexer init` allows only read-only commands such as `explore`, `read` and `grep` without asking. On hosts that support it, long logs of passing tests and builds are shortened, and failures stay complete.

## Commands for You

Your agent uses the others by itself. `plexer --help` lists them all, and [`src/index.d.ts`](https://github.com/infinit-works/plexer/blob/main/src/index.d.ts) describes the JavaScript API.

| Command | What it does |
| :--- | :--- |
| `plexer explore "<question>"` | How something works, how X reaches Y, or all about one symbol |
| `plexer blast --base main` | What a branch broke, who uses what it changed, and the tests that reach it |
| `plexer test` | Run the tests that a change reaches |
| `plexer health` | Dead code, copies, tangled folders and likely bugs. `check` looks only at your changes |
| `plexer viz` | An interactive map of the code in the browser. `--export <dir>` writes it as a page |
| `plexer status` | Whether the index is current, and what is in it |
| `plexer config` | Turn single hooks on or off |
| `plexer uninstall --yes` | Remove everything that Plexer wrote |

Upgrading from v2 or v3? See [`MIGRATION-v3.md`](https://github.com/infinit-works/plexer/blob/main/MIGRATION-v3.md).

## Supported Languages

**36 languages and component formats**, with [Tree-sitter](https://tree-sitter.github.io) grammars included. Plexer also follows links from Markdown, MDX, RST, AsciiDoc, HTML, CSS, SCSS, JSON, YAML, TOML and CI workflows to the code.

<details>
<summary>All 36, with file extensions</summary>

| Support | Count | Languages and Extensions |
| :--- | :---: | :--- |
| **In depth** | 16 | TypeScript (`.ts`, `.mts`, `.cts`, `.tsx`), JavaScript (`.js`, `.mjs`, `.cjs`, `.jsx`), Python (`.py`, `.pyi`), Go (`.go`), Java (`.java`), Kotlin (`.kt`, `.kts`), Swift (`.swift`), PHP (`.php`), R (`.r`, `.R`), Rust (`.rs`), C (`.c`, `.h`), C++ (`.cpp`, `.cc`, `.cxx`, `.hpp`, `.hh`, `.hxx`, `.h++`, `.c++`, `.inl`, `.ipp`, `.tpp`, `.ixx`), C# (`.cs`), Ruby (`.rb`), Elixir (`.ex`, `.exs`), Luau (`.luau`, plus Rojo `default.project.json` and `.luaurc`) |
| **Basic** | 17 | Scala (`.scala`, `.sc`), Solidity (`.sol`), OCaml (`.ml`, `.mli`), Zig (`.zig`), Dart (`.dart`), Clojure (`.clj`, `.cljs`, `.cljc`, `.bb`), Nix (`.nix`), Lua (`.lua`), Bash (`.sh`, `.bash`, `.zsh`), SQL (`.sql`), HCL (`.tf`, `.tfvars`, `.hcl`), Protobuf (`.proto`), GraphQL (`.graphql`, `.gql`), Objective-C (`.m`, `.mm`), Haskell (`.hs`), Gleam (`.gleam`), CUDA (`.cu`, `.cuh`) |
| **Components** | 3 | Vue (`.vue`), Svelte (`.svelte`), Astro (`.astro`) |

</details>

## Sponsors

Plexer is free and [MIT-licensed](https://github.com/infinit-works/plexer/blob/main/LICENSE). If Plexer is useful to you or your team, you can support its development through [GitHub Sponsors](https://github.com/sponsors/kohltastrophe) or [Ko-fi](https://ko-fi.com/kohltastrophe).

<p align="center">
  <a href="https://github.com/sponsors/kohltastrophe"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsor-github-dark.svg" /><img src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsor-github-light.svg" alt="GitHub Sponsors" width="390" /></picture></a><a href="https://ko-fi.com/kohltastrophe"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsor-kofi-dark.svg" /><img src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsor-kofi-light.svg" alt="Ko-fi" width="390" /></picture></a>
</p>

<p align="center">
  <a href="https://kohltastrophe.github.io/kohltastrophe/sponsors.svg"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsors-dark.svg" /><img src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsors-light.svg" alt="Sponsors" /></picture></a>
</p>
