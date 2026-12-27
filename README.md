<img align="right" src="https://raw.githubusercontent.com/infinit-works/plexer/main/assets/logo.svg" width="96" alt="">

# Plexer

Plexer gives coding agents a map of your code. They ask one question instead of opening file after file, and they hear about it when an edit breaks code somewhere else.

[![npm](https://img.shields.io/npm/v/@plexer/cli)](https://www.npmjs.com/package/@plexer/cli) [![CI](https://img.shields.io/github/actions/workflow/status/infinit-works/plexer/release.yml)](https://github.com/infinit-works/plexer/actions/workflows/release.yml) [![License](https://img.shields.io/github/license/infinit-works/plexer)](https://github.com/infinit-works/plexer/blob/main/LICENSE) · [Benchmarks](https://github.com/infinit-works/plexer/blob/main/bench/README.md) · [Releases](https://github.com/infinit-works/plexer/releases) · [Discord](https://discord.gg/kohl)

```bash
npm install -g @plexer/cli
plexer init --global   # connect the coding agents on this computer
plexer init            # index this repository
```

It needs **Node.js 22.13 or newer**. Everything runs on your computer, without an account, a model or a compiler.

From then on it works by itself:

- **You ask for something.** When your request clearly matches code in the repository, the agent gets the best places to look, with source if you named a symbol. Otherwise Plexer adds nothing.
- **The agent looks around.** `plexer explore` answers "how does X work" with the source, how the places call each other, and further places. `plexer callers` lists every use it knows, with the line.
- **The agent edits.** When a caller no longer fits the changed code, the agent hears which line, and once more at the end if it is still broken.

The index lives in `plexer/` inside the repository and stays out of Git. After an edit Plexer reads only the changed files again and links again whatever they can affect.

## An example

This is [chi](https://github.com/go-chi/chi), a Go router. The answer is shortened here to the first two of its places:

````console
$ plexer explore "how are middlewares chained"
chain.go:L12-L14  Middlewares.Handler
```
12: func (mws Middlewares) Handler(h http.Handler) http.Handler {
13: 	return &ChainHandler{h, chain(mws, h), mws}
14: }
```

chain.go:L36-L49  chain  ← Middlewares.Handler, line 13
```
36: func chain(middlewares []func(http.Handler) http.Handler, endpoint http.Handler) http.Handler {
37: 	// Return ahead of time if there aren't any middlewares for the chain
…
````

Then the agent gives `chain` another parameter and updates the calls in the same file. One call elsewhere is left, and this comes back with the edit, followed by the tests that reach it. It also notices changes that a shell command made, be it `sed`, a script or a patch, but warned about fewer of those in projects it was not tuned on. Plexer looks at the files after each command. It misses changes that the same command also commits, files that were never committed, and what a background command does later:

```text
⚠ contract break: chain needs `endpoint` -> mux.go:L526
```

## Results

Measured on projects that were kept aside while Plexer was built: zod, click, httpx, cobra, gin, clap and flux. They have been measured once at the end of each larger change since, never to tune on, and [every look is logged](https://github.com/infinit-works/plexer/blob/main/bench/sealed-looks.md). "Best other" is the best of [codegraph](https://github.com/colbymchenry/codegraph), [codebase-memory](https://github.com/DeusData/codebase-memory-mcp) and a plain word search. The two graph tools do not warn about edits, so there it is the word search alone.

| | Plexer | Best other |
| :--- | ---: | ---: |
| **Who uses this?** Files found and right, in six projects | **94%** | 85%, codegraph |
| **Everyday question:** a right place in the first 8 KB. zod, click, cobra | **82%** | 47%, word search |
| **Request from a real commit** that does not name the code: share of the code to change in the first 8 KB. zod, click, cobra, clap | 72% | 72%, word search |
| **Real edits that broke other files:** the agent is warned. The four and flux | 55% | **73%**, word search |
| Warned files that really broke | **84%** | 5%, word search |

**Where others are better**

- **Broken edits.** Searching for every changed name catches more of them than Plexer's warnings do. About 19 of 20 files that it names are fine, though, so Plexer only warns when it is sure.
- **Short answers to requests from commits.** In the first 2 KB the word search has 45% of the code to change and Plexer 22%. In its whole answer, which is more than twice as long, it has 83% and Plexer 72%.
- **Edits by a script.** The 55% are for edits with the edit tool. For the same edits by a script it is 46%, and 43% when the command also runs until Plexer has read the new code.
- **Uses of constants and other values of a module.** codebase-memory finds 88% of the files, Plexer 38%.
- **First index of a large project, and memory.** codebase-memory takes 2.8 s for clap, Plexer 3.4 s, and it needs less than half the memory.
- **Luau.** Plexer finds and gets right 81%, the others at most 13%. An older version of Plexer was better, at 84%.
- **Settings, flags and routes.** Of 19 edits that broke only such places, in the projects it is tuned on, Plexer warned about none and a search for the changed names found 4.

The right answers come from compilers, type checkers and real commits. For the everyday questions a model picked them from the code, without seeing any tool's answer.

### Whole tasks with Claude Code

The figures above say how well Plexer knows a codebase. Here Claude Code did 36 real tasks from zod, click, cobra and clap, once with each setup:

| | No tool | Plexer | codegraph |
| :--- | ---: | ---: | ---: |
| Solved | 26 of 36 | 26 of 36 | 26 of 36 |
| Total cost | $31.79 | $29.70 | $35.01 |
| Against no tool, 95% interval | | −13% to +1% | +4% to +17% |

**Plexer is not shown to save money.** It cost 7% less, which can still be chance. codegraph cost 10% more. The warnings after an edit hardly played a part, because Claude edits mostly with Python scripts in the shell and Plexer did not notice those then. It does now, and that has not been tried in whole tasks yet.

[Details of the 108 sessions](https://github.com/infinit-works/plexer/blob/main/bench/RESULTS.md#live-whole-tasks-with-claude-code) · [How it is measured](https://github.com/infinit-works/plexer/blob/main/bench/README.md) · [All results on the projects kept aside](https://github.com/infinit-works/plexer/blob/main/bench/sealed-looks.md) · [On the projects used for tuning](https://github.com/infinit-works/plexer/blob/main/bench/RESULTS.md)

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

`init` writes the skill and hooks into the repository, and with `--global` into the settings of the agents in your home folder. `--dry-run` lists every file first.

What the hooks may do depends on the agent:

- **Claude Code:** they add context, and when an edit left broken callers behind, they send the agent back to them once before it finishes. They never change or approve a command. `plexer init` allows only read-only commands such as `explore`, `read` and `grep` without asking.
- **Codex, Gemini CLI and Antigravity:** they also replace some shell reads, searches and test runs with the Plexer command that gives a shorter answer, and **approve that replacement themselves**. Failures in long logs stay complete. `plexer config set execCompress false` turns the log part off, and `plexer init --no-hooks` all of it.

## Commands

Your agent uses the others by itself. `plexer --help` lists them all, and [`src/index.d.ts`](https://github.com/infinit-works/plexer/blob/main/src/index.d.ts) describes the JavaScript API.

| Command | What it does |
| :--- | :--- |
| `plexer explore "<question>"` | How something works, how X reaches Y, or all about one symbol |
| `plexer blast --base main` | What a branch broke, who uses what it changed, and the tests that reach it. `--diff` for the working tree |
| `plexer test` | Run the tests that a change reaches |
| `plexer health` | Dead code, copies, tangled folders and likely bugs. `check` looks only at your changes |
| `plexer viz` | An interactive map of the code in the browser. `--export <dir>` writes it as a page |
| `plexer status` | Whether the index is current, and what is in it |
| `plexer config` | Show or change the settings |
| `plexer uninstall --yes` | Remove what Plexer wrote here and in the settings of your agents. The parse cache in `~/.cache/plexer` stays |

Without uncommitted changes, `blast --diff`, `test` and `health check` look at the last commit.

<details>
<summary>Settings</summary>

`plexer config --help` lists the settings, and `plexer config set <key> <value>` changes one, with `--global` for all repositories. These environment variables turn off larger parts:

| Variable | Effect |
| :--- | :--- |
| `PLEXER_DISABLED=1` | Plexer is off: no hooks, and its commands stop |
| `PLEXER_DISABLE_HOOKS=1` | No hooks |
| `PLEXER_NO_DAEMON=1` | Commands do not use the background service |
| `PLEXER_NO_WATCH=1` | The background service does not watch files |
| `PLEXER_NO_REFRESH=1` | Commands answer from the index as it is |
| `PLEXER_NO_STATUSLINE=1` | `init` adds no status line to Claude Code |
| `PLEXER_DIR=<path>` | Folder of the index, like `--dir` |
| `PLEXER_DEBUG=1` | Say why something was skipped |

`plexer.json` in the repository can say which folders must not import which. `plexer blast` names each import that breaks a rule:

```json
{ "layerRules": [{ "from": "src/client/**", "to": "src/server/**", "reason": "the client runs in a browser" }] }
```

</details>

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
