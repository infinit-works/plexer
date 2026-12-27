# Benchmarks

How well does Plexer know a codebase, and does it warn when an edit breaks something? Correct answers come from compilers, type checkers and real commits. For everyday questions a model picked them from the code, without seeing any tool's answer. Results, starting with where Plexer loses, are in [RESULTS.md](RESULTS.md).

```bash
npm run bench          # Plexer on five projects, two to three minutes, run after every change
npm run bench:full     # all questions and edits, the other tools and speed; writes RESULTS.md
npm run bench:sealed   # projects kept aside; every look is logged in sealed-looks.md
npm run bench:truth    # rebuilds the correct answers; needs the tools below
```

Add `-- --suite graph --project chi` to run a part. `PLEXER_BENCH_ROOT=../old npm run bench` scores another checkout of Plexer.

## What is measured

| Suite                         | Question                                                                     | Correct answer                                                                               |
| :---------------------------- | :--------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------- |
| Graph                         | Who uses this function or type?                                              | The language's own compiler index                                                            |
| Retrieval                     | Given a request, does the first answer contain the code to change?           | The functions a real commit changed; the request is its message                              |
| Retrieval, everyday questions | Given a question the way people type it, does the answer show a right place? | Places picked by a model that read the code and saw no tool's answer; any one of them counts |
| Drift                         | After an edit, is the broken code named, and nothing else?                   | New type errors in other files; labels for settings, flags, routes and docs                  |
| Speed                         | How long do builds, questions, updates and hooks take?                       |                                                                                              |
| Live                          | Does Claude Code solve real tasks for less?                                  | The project's own tests                                                                      |

The exact rules are in the comment at the top of each suite's file.

## Projects

|            | Tuning  | Sealed       |
| :--------- | :------ | :----------- |
| TypeScript | hono    | zod          |
| Python     | flask   | click, httpx |
| Go         | chi     | cobra, gin   |
| Rust       | ripgrep | clap         |
| Luau       | Ion     | flux         |

All are pinned in [corpus.lock.json](corpus.lock.json) and downloaded to `~/.cache/plexer-bench`. We read failures only in tuning projects. A sealed project whose failures we read becomes a tuning project.

## Fairness

- Every tool runs its released commands on its own fresh checkout, with a clean `PATH` and home folder. Default settings are the main score, and a better setting is listed next to it when there is one.
- No tool can reach a language server. Plexer can use one in daily work, but the same servers produce the correct answers here.
- Matching rules were committed before any tool was scored. What a checker cannot decide counts neither for nor against a tool.
- Retrieval checkouts contain nothing newer than the parent commit. Requests that already name the code are scored apart.
- Three independent reviewers looked for unfair treatment of other tools, wrong answers and ways to game the scores. What they found was fixed. Four more recalculated the first full results from the raw data, and checked one Go project with a second compiler tool. Every score matched; the flaws they found in the rules and the wording were fixed before the current results.
- Breaking Plexer on purpose lowers its scores: dropping half its call links, searching for the wrong words, warning about everything, and never warning. Two runs give the same scores.
- 125 definitions per tool were compared through the real `callers` commands. Codegraph knows no more there than in the stored graph we score. Plexer falls back to a word search when the graph has no link, which finds more real uses and many more wrong ones, and is not scored.
- The correct answers, fed in as if they were a tool's output, score 100% in the graph and drift suites. The one exception is the function score on hono, 99.6%, where some lines define the same name twice.
- A link that a tool itself marks as a guess, from an interface to every implementation, counts neither for nor against it. That is mostly codegraph on Rust, and one kind of link that Plexer hides by default.
- Nothing in `src/` may mention a benchmark project, commit or answer. A test checks this.

## Settings of each tool

| Tool             | Version                          | Index                                  | Main search                                                                           | Also measured                                                  | Why                                                                                                                            |
| :--------------- | :------------------------------- | :------------------------------------- | :------------------------------------------------------------------------------------ | :------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------- |
| Plexer           | this checkout                    | `plexer build`                         | `plexer explore "<request>"`                                                          | what the prompt hook adds before Claude Code reads the request | `SKILL.md` tells agents to start with `explore`                                                                                |
| Plexer `0e05d44` | the commit before this benchmark | same                                   | same                                                                                  | same                                                           | shows what changed since                                                                                                       |
| codegraph        | 1.6.7                            | `codegraph init .`, `sync` after edits | `codegraph explore "<request>"`                                                       | `query --limit 50`, `context`                                  | README: "Reach for `codegraph_explore` for almost anything", and `context` is "for a task description"                         |
| codebase-memory  | 0.13.0                           | `cli index_repository`                 | `cli search_graph --query "<request>"`                                                | `--max-output-tokens 8000 --limit 200`                         | README: every tool "can be invoked as a local, one-shot command"; semantic search takes keywords, so sentences go to `--query` |
| no graph         |                                  | none                                   | functions ranked by the words they share with the request (BM25), as a list of places | the same ranking with source code printed                      | the floor any graph should beat. The graph suite uses a whole-word search instead, given the names to look for                 |

Nothing limits a tool except the size at which an answer is scored. The graph suite reads each tool's whole index, so no output limit applies there. Codegraph's telemetry is off. Its background service is off too; the fairness review measured no slowdown from that.

## Limits

- One or two projects per language. Differences smaller than the printed ranges mean nothing.
- Ion and flux belong to Plexer's author, so Luau results are preliminary.
- Flask was used to fix drift bugs before this benchmark existed, and Click appeared in an older one.
- Compilers miss dynamic calls, so some links counted wrong are real.
- By hand, 2 of 150 sampled uses were wrong (Flask, since fixed, and Ion), and 2 of 50 sampled definitions missed a real use (both in Ion).
- Every tool can read the project's history up to the parent commit. Plexer's ranking does not use it.
- Commit messages describe finished work, by people who know the code, so they share words with it. People ask for changes less precisely, which is why the everyday questions exist. Prefixes such as `fix(cors):` are removed, which makes a few requests very hard for every tool.
- The everyday questions, 15 per project, were written and checked by a model that read the code but never this repository or a tool's answer. They cover functions, types, constants and top-level code; the commit questions cover only functions.
- A list of places fits about four times as many functions in 8 KB as an answer with source code does. The word ranking is therefore also scored with source printed, and every tool has a second score for the share of the wanted source lines it prints, where a list of places gets zero.
- Drift edits to files that were added or deleted are not covered. Each file of a commit is applied alone. In 105 of the 119 real edits that broke something, the same commit also fixed every broken file, so a warning there tells the author what else has to change, not about a mistake. Six of the 33 Flask edits break only type annotations. Most generated edits break something by design, and say nothing about how often it happens.
- No false alarm among the harmless edits does not mean that there are none. A review with about 500 small edits, written to trick the check and judged by compilers, first found 191 false alarms. 12 are left. Five of these compile but change what the caller gets, such as swapped parameters of the same type. The others are real faults, such as Kotlin classes on one line and names that a compiler generates.
- Settings, flags, routes and docs were labelled by a model that read the history without seeing any tool's output. The labels do not cover code files, so the two alarms counted there name code that calls a deleted function.
- No other tool here has a post-edit hook. codebase-memory's `detect_changes` and codegraph's `impact` answer a related question and are not measured, so drift is compared only with two text searches: for the names an edit stopped declaring, and for the names on declarations that it changed or removed.
- Plexer with language servers is not scored, because the same servers wrote the answers. Its score would only show that they agree with themselves.
- There is no hand-labelled set for dynamic calls. Reading samples of disagreements found links compilers miss, but too few to score.
- luau-lsp does not know Roblox's own types here, so Ion and flux start with many errors, and only new ones count. Ion has just 11 real edits to check and none broke anything.
- Each drift edit is applied three times: by the edit tool, by a script in the shell, and by a script whose command runs on until Plexer has read the new code. The first is the main table, the others have their own. The everyday run leaves out the second. Commands that change several files are covered by tests only, not by the score.
- Drift is scored with Plexer's syntax checker already loaded, as in a session that is under way. Plexer loads it in the background, so in real use the first edit or two can get a different note.
- Methods declared in a Go interface are not scored. In chi that leaves out 39 uses and changes no score by more than one point.
- Two of Plexer's real catches name the right file for a wrong reason: applying a commit piece by piece removes a function before it is added back.
- The scan for benchmark names in `src/` cannot see an encoded or reworded special case.

## The live suite

Does Claude Code solve whole tasks for less? It does the same 36 tasks without a tool, with Plexer and with codegraph.

```bash
node bench/live.js --prepare                            # chooses the tasks, no sessions
node bench/live.js --dry                                # goes through all setups without Claude
node bench/live.js --live --model <id> --sessions 108
node bench/live.js --report
```

Sessions cost money or plan usage, so nothing starts them by itself. It needs Linux and root, because every session gets its own file system.

**Tasks.** Nine commits each from zod, click, cobra and clap, which Plexer was not tuned on. A script takes the newest ones whose tests fail before the commit and pass after it, twice. Five of the nine change several files, or as many as a project has. The prompt is the whole commit message without links, issue numbers and signatures. The list is in [live/tasks.json](live/tasks.json) and was committed before the first session that counts. Two parts of the projects' tests are left out: cobra's `TestFailGen`, which fails for root, and clap's `unicode` feature, whose packages are not downloaded here.

**Setups.** Each tool is installed as its own instructions say, with the index built beforehand:

- none: Claude Code as it is
- Plexer: the package from this repository, `plexer init`
- codegraph 1.6.7: `codegraph install --target=claude --yes`, `codegraph init`

**Same for all.** One exact Opus version at high effort, the same built-in tools, 20 minutes at most, and a new home folder. A task's three setups run close together in random order.

**Kept apart.** A session sees only its own project. The benchmark, the solutions, other sessions and newer copies of the project do not exist there, and Git holds no later history. The internet is within reach, so commands that could fetch the answer are listed and read one by one.

**Fixed before the first session:**

- The main result is the total cost against no tool, over all tasks, solved or not. Its 95% interval comes from drawing whole tasks again.
- A tool is called cheaper only if that whole interval is below zero and it does not clearly solve fewer tasks, meaning the 95% interval of that difference is not below zero either.
- A session that hits the time limit counts, as not solved if the tests fail. Only technical errors are repeated, such as a usage limit or a lost connection, and at most four times.
- 36 tasks show cost differences of roughly 10% or more. They do not show small differences in solved tasks.
- The run pauses at 95% of the plan's weekly usage and goes on later, so the setups of a few tasks may lie further apart.
- Plexer is frozen at commit c4e104d until the last session is done.

A pilot of 24 sessions without a tool came first ([live/pilot-runs.jsonl](live/pilot-runs.jsonl)). Claude solved each task either both times or never, so cost says more than solved tasks. Six more sessions checked the three setups and do not count. Five are in [live/check-runs.jsonl](live/check-runs.jsonl); the sixth, chi with Plexer, was cut off by our own time limit and not repeated.

## Tools for `bench:truth`

Everything goes in `~/.cache/plexer-bench/tools`: `scip/` (npm: `@sourcegraph/scip-typescript` 0.6.2, `@sourcegraph/scip-python` 0.6.8, `@scip-code/scip` 0.10.0, `typescript` 6.0.3, `pyright` 1.1.414), `ts7/` (npm: `typescript` 7.1.2), `go/scip-go`, `go/gocheck` (built from [truth/gocheck](truth/gocheck)), and `luau/luau-lsp`. Rust needs `rust-analyzer` from rustup. Rivals go in `codegraph/` (npm: `@colbymchenry/codegraph` 1.6.7) and `cbm/` (`codebase-memory-mcp` 0.13.0, built from its tag). The live suite needs `live-python/`, a virtual environment with Flask's dependencies and pytest 8.2.2.
