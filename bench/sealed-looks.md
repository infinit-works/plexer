
## 2026-12-25, zod, click, httpx, cobra, gin, clap, flux

The run failed and showed no scores.

## 2026-12-25, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 1970 s (all processes together: drift 1999 s, retrieval 3404 s, offtopic 135 s, graph 159 s, speed 532 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer. A dash means there was nothing to score.

Measured on 2026-12-25, Intel(R) Xeon(R) Processor @ 2.10GHz, 4 cores, with plexer 4.0.0, Plexer 0e05d44 (before this benchmark), codegraph 1.6.7, codebase-memory 0.13.0.

### Where Plexer loses, and where it wins

|  | Plexer | best other |
| :-- | --: | --: |
| Code to change shown in 8 KB, request does not name it | 41% | 72%, no graph |
| Real breaking edits that get a warning | 20% | 51%, search for vanished names |
| Generated breaking edits that get a warning | 15% | 24%, search for vanished names |
| Files that use a definition | 76% | 85%, codegraph |
| Code to change shown in 8 KB, request names it | 80% | 85%, no graph |
| Files that use a definition, Luau | 84% | 13%, codebase-memory |

### Graph: which files use a definition?

| project | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :-- | --: | --: | --: | --: | --: |
| zod (typescript) | 56% (91% right, 40% found) ±5 | 56% (91% right, 40% found) ±5 | 69% (94% right, 54% found) ±5 | 44% (80% right, 30% found) ±6 | 27% (16% right, 100% found) ±3 |
| click (python) | 86% (99% right, 77% found) ±7 | 86% (99% right, 77% found) ±7 | 87% (99% right, 78% found) ±4 | 79% (82% right, 76% found) ±7 | 11% (6% right, 100% found) ±3 |
| httpx (python) | 79% (99% right, 66% found) ±5 | 79% (99% right, 66% found) ±5 | 75% (99% right, 60% found) ±7 | 69% (82% right, 60% found) ±6 | 26% (15% right, 92% found) ±4 |
| cobra (go) | 89% (99% right, 82% found) ±9 | 89% (99% right, 82% found) ±9 | 95% (99% right, 92% found) ±3 | 96% (92% right, 100% found) ±4 | 84% (72% right, 100% found) ±6 |
| gin (go) | 80% (98% right, 67% found) ±5 | 80% (98% right, 67% found) ±5 | 97% (99% right, 96% found) ±2 | 89% (86% right, 93% found) ±3 | 41% (26% right, 100% found) ±5 |
| clap (rust) | 68% (95% right, 53% found) ±6 | 68% (95% right, 53% found) ±6 | 86% (96% right, 78% found) ±3 | 66% (74% right, 59% found) ±5 | 20% (11% right, 100% found) ±3 |
| flux (luau) | 84% (79% right, 90% found) ±5 | 84% (79% right, 90% found) ±5 | 3% (18% right, 2% found) ±2 | 13% (22% right, 10% found) ±4 | 10% (5% right, 100% found) ±1 |
| **mean without Luau** | **76%** (66–85) | **76%** (66–85) | **85%** (76–93) | **74%** (59–86) | **35%** (20–56) |

### Graph: which functions use it?

| project | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :-- | --: | --: | --: | --: | --: |
| zod (typescript) | 58% (96% right, 41% found) | 58% (96% right, 41% found) | 79% (98% right, 66% found) | 65% (73% right, 58% found) | 29% (17% right, 100% found) |
| click (python) | 75% (100% right, 60% found) | 75% (100% right, 60% found) | 87% (100% right, 78% found) | 63% (69% right, 58% found) | 4% (2% right, 100% found) |
| httpx (python) | 75% (99% right, 60% found) | 75% (99% right, 60% found) | 67% (99% right, 51% found) | 53% (64% right, 46% found) | 26% (16% right, 81% found) |
| cobra (go) | 82% (99% right, 70% found) | 82% (99% right, 70% found) | 92% (100% right, 85% found) | 96% (93% right, 99% found) | 88% (78% right, 100% found) |
| gin (go) | 75% (96% right, 61% found) | 75% (96% right, 61% found) | 90% (100% right, 81% found) | 89% (85% right, 93% found) | 48% (32% right, 100% found) |
| clap (rust) | 67% (94% right, 52% found) | 67% (94% right, 52% found) | 82% (93% right, 73% found) | 63% (72% right, 56% found) | 18% (10% right, 100% found) |
| flux (luau) | 89% (88% right, 91% found) | 89% (88% right, 91% found) | 23% (90% right, 13% found) | 13% (70% right, 7% found) | 37% (22% right, 100% found) |
| **mean without Luau** | **72%** (65–77) | **72%** (65–77) | **83%** (75–89) | **71%** (60–84) | **36%** (18–59) |

### Graph: share of files found, by kind of use, without Luau

|  | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :-- | --: | --: | --: | --: | --: |
| calls | 66% | 66% | 74% | 46% | 100% |
| uses of types | 17% | 17% | 61% | 62% | 99% |
| names defined more than once | 44% | 44% | 56% | 23% | 100% |
| uses of module-level values (not in the scores above) | 14% | 14% | 15% | 88% | 100% |

### Retrieval: 138 requests that do not name the code (main score)

| tool | in 2 KB | in 4 KB | in 8 KB | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 35% (28–43) | 36% (29–44) | 41% (33–49) | 29% | 54% | 57% | 23% | 41% | 6.3 KB |
| Plexer `ask` (alternative) | 16% (11–23) | 24% (18–32) | 26% (19–33) | 20% | 39% | 31% | 14% | 26% | 4.7 KB |
| Plexer 0e05d44 `explore` | 35% (28–43) | 36% (29–44) | 41% (33–49) | 29% | 54% | 57% | 23% | 41% | 6.3 KB |
| Plexer 0e05d44 `ask` (alternative) | 16% (11–23) | 24% (18–32) | 26% (19–33) | 20% | 39% | 31% | 14% | 26% | 4.7 KB |
| codegraph `explore` | 14% (9–20) | 17% (11–23) | 21% (15–27) | 5% | 32% | 44% | 3% | 36% | 16.8 KB |
| codegraph `query` (alternative) | 19% (13–25) | 28% (20–35) | 31% (24–38) | 16% | 60% | 36% | 15% | 31% | 4.5 KB |
| codegraph `context` (alternative) | 20% (13–26) | 21% (14–27) | 21% (14–27) | 6% | 34% | 29% | 13% | 21% | 3.5 KB |
| codebase-memory `search_graph` | 20% (14–26) | 25% (18–31) | 27% (20–34) | 20% | 41% | 39% | 9% | 27% | 4.8 KB |
| codebase-memory `search_graph, more rows` (alternative) | 20% (14–26) | 25% (18–32) | 33% (26–41) | 21% | 51% | 51% | 11% | 44% | 16.6 KB |
| no graph `word ranking` | 45% (38–52) | 59% (52–67) | 72% (65–78) | 67% | 76% | 86% | 58% | 83% | 16.1 KB |
| no graph `word ranking, with source` (alternative) | 14% (9–19) | 19% (14–25) | 29% (22–36) | 34% | 34% | 32% | 17% | 45% | 42.7 KB |

### Retrieval: 22 requests that name the code (easy)

| tool | in 2 KB | in 4 KB | in 8 KB | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 73% (57–87) | 73% (57–87) | 80% (66–93) | 72% | 91% | 89% | 25% | 80% | 6.2 KB |
| Plexer `ask` (alternative) | 47% (28–66) | 71% (56–87) | 74% (59–89) | 74% | 80% | 60% | 100% | 74% | 4.8 KB |
| Plexer 0e05d44 `explore` | 73% (57–87) | 73% (57–87) | 80% (66–93) | 72% | 91% | 89% | 25% | 80% | 6.2 KB |
| Plexer 0e05d44 `ask` (alternative) | 47% (28–66) | 71% (56–87) | 74% (59–89) | 74% | 80% | 60% | 100% | 74% | 4.8 KB |
| codegraph `explore` | 43% (29–60) | 49% (34–65) | 58% (43–75) | 34% | 91% | 53% | 75% | 80% | 17.5 KB |
| codegraph `query` (alternative) | 44% (28–63) | 58% (38–77) | 61% (43–78) | 27% | 89% | 80% | 75% | 61% | 4.9 KB |
| codegraph `context` (alternative) | 43% (26–60) | 43% (26–60) | 44% (27–61) | 23% | 68% | 47% | 50% | 44% | 3.8 KB |
| codebase-memory `search_graph` | 71% (56–84) | 74% (60–86) | 75% (62–87) | 78% | 84% | 67% | 25% | 75% | 5.0 KB |
| codebase-memory `search_graph, more rows` (alternative) | 71% (56–84) | 75% (61–87) | 83% (73–94) | 78% | 88% | 100% | 25% | 87% | 19.3 KB |
| no graph `word ranking` | 56% (39–73) | 74% (59–88) | 85% (72–96) | 98% | 75% | 71% | 100% | 95% | 19.3 KB |
| no graph `word ranking, with source` (alternative) | 32% (15–49) | 38% (21–56) | 44% (27–61) | 43% | 63% | 22% | 25% | 63% | 43.2 KB |

### Retrieval: requests that have nothing to do with the project

| tool | correctly named no code | code files named | answer size |
| :-- | --: | --: | --: |
| Plexer | 0 of 24 | 5.5 | 5.3 KB |
| Plexer 0e05d44 | 0 of 24 | 5.5 | 5.3 KB |
| codegraph | 0 of 24 | 9.5 | 18.4 KB |
| codebase-memory | 0 of 24 | 17.4 | 5.0 KB |
| no graph | 0 of 24 | 44.7 | 18.7 KB |

### Drift: 332 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: zod 27 of 502 (170 commits could not be checked), click 36 of 589 (262 commits could not be checked), cobra 13 of 239 (151 commits could not be checked), clap 40 of 442 (93 commits could not be checked), flux 16 of 180 (4 commits could not be checked) edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 402 of all 684 edits below. Half of those notes are under 525 bytes and 95% under 1786. Of the real edits that broke nothing, 61 of 142 got a note. 155 edits count neither as breaking nor as harmless, because the checker could not tell. 9 warnings named files that no checker covers.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 27 of 132 (14–28%) | 86% (65–100%) | 13% | 0 of 142 | 8/27 | 10/36 | 0/13 | 8/40 | 1/16 |
| Plexer, any file it lists | 61 of 132 (37–55%) | 12% (8–16%) | 34% | 49 of 142 | 8/27 | 27/36 | 2/13 | 14/40 | 10/16 |
| search for names no longer declared | 67 of 132 (42–59%) | 8% (5–15%) | 47% | 13 of 142 | 5/27 | 24/36 | 10/13 | 18/40 | 10/16 |
| Plexer 0e05d44, explicit warnings | 27 of 132 (14–28%) | 86% (65–100%) | 13% | 0 of 142 | 8/27 | 10/36 | 0/13 | 8/40 | 1/16 |

### Drift: 352 generated edits

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 27 of 179 (10–21%) | 97% (92–100%) | 7% | 0 of 76 | 14/50 | 4/28 | 5/43 | 3/47 | 1/11 |
| Plexer, any file it lists | 77 of 179 (36–50%) | 20% (16–25%) | 20% | 25 of 76 | 25/50 | 17/28 | 9/43 | 21/47 | 5/11 |
| search for names no longer declared | 43 of 179 (18–30%) | 13% (7–38%) | 16% | 0 of 76 | 6/50 | 9/28 | 13/43 | 11/47 | 4/11 |
| Plexer 0e05d44, explicit warnings | 27 of 179 (10–21%) | 97% (92–100%) | 7% | 0 of 76 | 14/50 | 4/28 | 5/43 | 3/47 | 1/11 |

### Drift: explicit warnings by kind of edit

| edit | zod | click | cobra | clap | flux |
| :-- | --: | --: | --: | --: | --: |
| rename | 5/6 | 4/5 | 1/6 | 1/6 | 0/3 |
| remove | 2/6 | 0/4 | 2/6 | 1/6 | 0/1 |
| hide | 4/5 | – | – | 1/6 | 1/3 |
| add a parameter | 3/6 | 0/4 | 2/5 | 0/4 | 0/1 |
| drop a parameter | 0/3 | 0/6 | 0/6 | 0/4 | broke nothing |
| reorder parameters | 0/6 | 0/5 | 0/5 | 0/6 | broke nothing |
| retype a parameter | 0/5 | 0/2 | 0/6 | 0/2 | 0/3 |
| retype the result | 0/4 | 0/1 | 0/5 | 0/5 | broke nothing |
| make it async | 0/5 | broke nothing | – | 0/6 | – |
| rename a field | 0/4 | 0/1 | 0/4 | 0/2 | broke nothing |

### Speed: typical time (slowest run)

| project | tool | first index | one question, from the shell | answer correct after an edit | question to a running server* | post-edit hook, harmless edit | peak memory while indexing |
| :-- | --: | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 4.5 s (4.6 s) | 322 ms (357 ms) | 1.1 s (1.1 s) | 32 ms (64 ms) | 42 ms (78 ms) | 598 MB |
| zod | Plexer 0e05d44 | 4.5 s (4.5 s) | 316 ms (334 ms) | 1.1 s (1.2 s) | 33 ms (79 ms) | 45 ms (84 ms) | 589 MB |
| zod | codegraph | 5.2 s (5.3 s) | 417 ms (485 ms) | 1.2 s (1.2 s) | 100 ms (166 ms) | – | 820 MB |
| zod | codebase-memory | 3.0 s (3.0 s) | 504 ms (508 ms) | never (never) | 41 ms (77 ms) | – | 207 MB |
| click | Plexer | 1.6 s (1.6 s) | 184 ms (205 ms) | 584 ms (599 ms) | 18 ms (44 ms) | 58 ms (77 ms) | 545 MB |
| click | Plexer 0e05d44 | 1.6 s (1.6 s) | 181 ms (204 ms) | 583 ms (615 ms) | 17 ms (44 ms) | 59 ms (81 ms) | 490 MB |
| click | codegraph | 1.9 s (1.9 s) | 301 ms (354 ms) | 919 ms (929 ms) | 45 ms (156 ms) | – | 343 MB |
| click | codebase-memory | 1.8 s (1.8 s) | 502 ms (503 ms) | 2.3 s (2.3 s) | 17 ms (28 ms) | – | 183 MB |
| cobra | Plexer | 881 ms (936 ms) | 153 ms (163 ms) | 359 ms (364 ms) | 20 ms (38 ms) | 39 ms (52 ms) | 396 MB |
| cobra | Plexer 0e05d44 | 891 ms (902 ms) | 150 ms (162 ms) | 363 ms (370 ms) | 18 ms (37 ms) | 40 ms (52 ms) | 392 MB |
| cobra | codegraph | 937 ms (950 ms) | 311 ms (316 ms) | 709 ms (717 ms) | 47 ms (196 ms) | – | 305 MB |
| cobra | codebase-memory | 1.5 s (1.5 s) | 502 ms (515 ms) | 1.5 s (1.8 s) | 15 ms (19 ms) | – | 147 MB |
| clap | Plexer | 5.9 s (6.0 s) | 253 ms (273 ms) | 1.1 s (1.2 s) | 17 ms (45 ms) | 136 ms (193 ms) | 714 MB |
| clap | Plexer 0e05d44 | 5.9 s (6.1 s) | 256 ms (275 ms) | 1.1 s (1.2 s) | 21 ms (57 ms) | 136 ms (183 ms) | 707 MB |
| clap | codegraph | 3.4 s (3.5 s) | 361 ms (402 ms) | 1.4 s (1.4 s) | 82 ms (256 ms) | – | 534 MB |
| clap | codebase-memory | 2.8 s (2.8 s) | 501 ms (504 ms) | 3.1 s (3.3 s) | 21 ms (51 ms) | – | 219 MB |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 hooks. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** Plexer's has no `explore`, so this is `ask`, a shorter answer. codegraph runs `codegraph_explore` and codebase-memory `search_graph`.
