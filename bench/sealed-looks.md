## 2026-12-25, zod, click, httpx, cobra, gin, clap, flux

The run failed and showed no scores.

## 2026-12-25, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 1970 s (all processes together: drift 1999 s, retrieval 3404 s, offtopic 135 s, graph 159 s, speed 532 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer. A dash means there was nothing to score.

Measured on 2026-12-25, Intel(R) Xeon(R) Processor @ 2.10GHz, 4 cores, with plexer 4.0.0, Plexer 0e05d44 (before this benchmark), codegraph 1.6.7, codebase-memory 0.13.0.

### Where Plexer loses, and where it wins

|                                                        | Plexer |                     best other |
| :----------------------------------------------------- | -----: | -----------------------------: |
| Code to change shown in 8 KB, request does not name it |    41% |                  72%, no graph |
| Real breaking edits that get a warning                 |    20% | 51%, search for vanished names |
| Generated breaking edits that get a warning            |    15% | 24%, search for vanished names |
| Files that use a definition                            |    76% |                 85%, codegraph |
| Code to change shown in 8 KB, request names it         |    80% |                  85%, no graph |
| Files that use a definition, Luau                      |    84% |           13%, codebase-memory |

### Graph: which files use a definition?

| project               |                        Plexer |                Plexer 0e05d44 |                     codegraph |                codebase-memory |                       no graph |
| :-------------------- | ----------------------------: | ----------------------------: | ----------------------------: | -----------------------------: | -----------------------------: |
| zod (typescript)      | 56% (91% right, 40% found) ±5 | 56% (91% right, 40% found) ±5 | 69% (94% right, 54% found) ±5 |  44% (80% right, 30% found) ±6 | 27% (16% right, 100% found) ±3 |
| click (python)        | 86% (99% right, 77% found) ±7 | 86% (99% right, 77% found) ±7 | 87% (99% right, 78% found) ±4 |  79% (82% right, 76% found) ±7 |  11% (6% right, 100% found) ±3 |
| httpx (python)        | 79% (99% right, 66% found) ±5 | 79% (99% right, 66% found) ±5 | 75% (99% right, 60% found) ±7 |  69% (82% right, 60% found) ±6 |  26% (15% right, 92% found) ±4 |
| cobra (go)            | 89% (99% right, 82% found) ±9 | 89% (99% right, 82% found) ±9 | 95% (99% right, 92% found) ±3 | 96% (92% right, 100% found) ±4 | 84% (72% right, 100% found) ±6 |
| gin (go)              | 80% (98% right, 67% found) ±5 | 80% (98% right, 67% found) ±5 | 97% (99% right, 96% found) ±2 |  89% (86% right, 93% found) ±3 | 41% (26% right, 100% found) ±5 |
| clap (rust)           | 68% (95% right, 53% found) ±6 | 68% (95% right, 53% found) ±6 | 86% (96% right, 78% found) ±3 |  66% (74% right, 59% found) ±5 | 20% (11% right, 100% found) ±3 |
| flux (luau)           | 84% (79% right, 90% found) ±5 | 84% (79% right, 90% found) ±5 |   3% (18% right, 2% found) ±2 |  13% (22% right, 10% found) ±4 |  10% (5% right, 100% found) ±1 |
| **mean without Luau** |               **76%** (66–85) |               **76%** (66–85) |               **85%** (76–93) |                **74%** (59–86) |                **35%** (20–56) |

### Graph: which functions use it?

| project               |                      Plexer |              Plexer 0e05d44 |                   codegraph |            codebase-memory |                    no graph |
| :-------------------- | --------------------------: | --------------------------: | --------------------------: | -------------------------: | --------------------------: |
| zod (typescript)      |  58% (96% right, 41% found) |  58% (96% right, 41% found) |  79% (98% right, 66% found) | 65% (73% right, 58% found) | 29% (17% right, 100% found) |
| click (python)        | 75% (100% right, 60% found) | 75% (100% right, 60% found) | 87% (100% right, 78% found) | 63% (69% right, 58% found) |   4% (2% right, 100% found) |
| httpx (python)        |  75% (99% right, 60% found) |  75% (99% right, 60% found) |  67% (99% right, 51% found) | 53% (64% right, 46% found) |  26% (16% right, 81% found) |
| cobra (go)            |  82% (99% right, 70% found) |  82% (99% right, 70% found) | 92% (100% right, 85% found) | 96% (93% right, 99% found) | 88% (78% right, 100% found) |
| gin (go)              |  75% (96% right, 61% found) |  75% (96% right, 61% found) | 90% (100% right, 81% found) | 89% (85% right, 93% found) | 48% (32% right, 100% found) |
| clap (rust)           |  67% (94% right, 52% found) |  67% (94% right, 52% found) |  82% (93% right, 73% found) | 63% (72% right, 56% found) | 18% (10% right, 100% found) |
| flux (luau)           |  89% (88% right, 91% found) |  89% (88% right, 91% found) |  23% (90% right, 13% found) |  13% (70% right, 7% found) | 37% (22% right, 100% found) |
| **mean without Luau** |             **72%** (65–77) |             **72%** (65–77) |             **83%** (75–89) |            **71%** (60–84) |             **36%** (18–59) |

### Graph: share of files found, by kind of use, without Luau

|                                                       | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :---------------------------------------------------- | -----: | -------------: | --------: | --------------: | -------: |
| calls                                                 |    66% |            66% |       74% |             46% |     100% |
| uses of types                                         |    17% |            17% |       61% |             62% |      99% |
| names defined more than once                          |    44% |            44% |       56% |             23% |     100% |
| uses of module-level values (not in the scores above) |    14% |            14% |       15% |             88% |     100% |

### Retrieval: 138 requests that do not name the code (main score)

| tool                                                    |     in 2 KB |     in 4 KB |     in 8 KB | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | whole answer | answer size |
| :------------------------------------------------------ | ----------: | ----------: | ----------: | --------: | ----------: | ----------: | ---------: | -----------: | ----------: |
| Plexer `explore`                                        | 35% (28–43) | 36% (29–44) | 41% (33–49) |       29% |         54% |         57% |        23% |          41% |      6.3 KB |
| Plexer `ask` (alternative)                              | 16% (11–23) | 24% (18–32) | 26% (19–33) |       20% |         39% |         31% |        14% |          26% |      4.7 KB |
| Plexer 0e05d44 `explore`                                | 35% (28–43) | 36% (29–44) | 41% (33–49) |       29% |         54% |         57% |        23% |          41% |      6.3 KB |
| Plexer 0e05d44 `ask` (alternative)                      | 16% (11–23) | 24% (18–32) | 26% (19–33) |       20% |         39% |         31% |        14% |          26% |      4.7 KB |
| codegraph `explore`                                     |  14% (9–20) | 17% (11–23) | 21% (15–27) |        5% |         32% |         44% |         3% |          36% |     16.8 KB |
| codegraph `query` (alternative)                         | 19% (13–25) | 28% (20–35) | 31% (24–38) |       16% |         60% |         36% |        15% |          31% |      4.5 KB |
| codegraph `context` (alternative)                       | 20% (13–26) | 21% (14–27) | 21% (14–27) |        6% |         34% |         29% |        13% |          21% |      3.5 KB |
| codebase-memory `search_graph`                          | 20% (14–26) | 25% (18–31) | 27% (20–34) |       20% |         41% |         39% |         9% |          27% |      4.8 KB |
| codebase-memory `search_graph, more rows` (alternative) | 20% (14–26) | 25% (18–32) | 33% (26–41) |       21% |         51% |         51% |        11% |          44% |     16.6 KB |
| no graph `word ranking`                                 | 45% (38–52) | 59% (52–67) | 72% (65–78) |       67% |         76% |         86% |        58% |          83% |     16.1 KB |
| no graph `word ranking, with source` (alternative)      |  14% (9–19) | 19% (14–25) | 29% (22–36) |       34% |         34% |         32% |        17% |          45% |     42.7 KB |

### Retrieval: 22 requests that name the code (easy)

| tool                                                    |     in 2 KB |     in 4 KB |     in 8 KB | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | whole answer | answer size |
| :------------------------------------------------------ | ----------: | ----------: | ----------: | --------: | ----------: | ----------: | ---------: | -----------: | ----------: |
| Plexer `explore`                                        | 73% (57–87) | 73% (57–87) | 80% (66–93) |       72% |         91% |         89% |        25% |          80% |      6.2 KB |
| Plexer `ask` (alternative)                              | 47% (28–66) | 71% (56–87) | 74% (59–89) |       74% |         80% |         60% |       100% |          74% |      4.8 KB |
| Plexer 0e05d44 `explore`                                | 73% (57–87) | 73% (57–87) | 80% (66–93) |       72% |         91% |         89% |        25% |          80% |      6.2 KB |
| Plexer 0e05d44 `ask` (alternative)                      | 47% (28–66) | 71% (56–87) | 74% (59–89) |       74% |         80% |         60% |       100% |          74% |      4.8 KB |
| codegraph `explore`                                     | 43% (29–60) | 49% (34–65) | 58% (43–75) |       34% |         91% |         53% |        75% |          80% |     17.5 KB |
| codegraph `query` (alternative)                         | 44% (28–63) | 58% (38–77) | 61% (43–78) |       27% |         89% |         80% |        75% |          61% |      4.9 KB |
| codegraph `context` (alternative)                       | 43% (26–60) | 43% (26–60) | 44% (27–61) |       23% |         68% |         47% |        50% |          44% |      3.8 KB |
| codebase-memory `search_graph`                          | 71% (56–84) | 74% (60–86) | 75% (62–87) |       78% |         84% |         67% |        25% |          75% |      5.0 KB |
| codebase-memory `search_graph, more rows` (alternative) | 71% (56–84) | 75% (61–87) | 83% (73–94) |       78% |         88% |        100% |        25% |          87% |     19.3 KB |
| no graph `word ranking`                                 | 56% (39–73) | 74% (59–88) | 85% (72–96) |       98% |         75% |         71% |       100% |          95% |     19.3 KB |
| no graph `word ranking, with source` (alternative)      | 32% (15–49) | 38% (21–56) | 44% (27–61) |       43% |         63% |         22% |        25% |          63% |     43.2 KB |

### Retrieval: requests that have nothing to do with the project

| tool            | correctly named no code | code files named | answer size |
| :-------------- | ----------------------: | ---------------: | ----------: |
| Plexer          |                 0 of 24 |              5.5 |      5.3 KB |
| Plexer 0e05d44  |                 0 of 24 |              5.5 |      5.3 KB |
| codegraph       |                 0 of 24 |              9.5 |     18.4 KB |
| codebase-memory |                 0 of 24 |             17.4 |      5.0 KB |
| no graph        |                 0 of 24 |             44.7 |     18.7 KB |

### Drift: 332 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: zod 27 of 502 (170 commits could not be checked), click 36 of 589 (262 commits could not be checked), cobra 13 of 239 (151 commits could not be checked), clap 40 of 442 (93 commits could not be checked), flux 16 of 180 (4 commits could not be checked) edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 402 of all 684 edits below. Half of those notes are under 525 bytes and 95% under 1786. Of the real edits that broke nothing, 61 of 142 got a note. 155 edits count neither as breaking nor as harmless, because the checker could not tell. 9 warnings named files that no checker covers.

|                                     | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :---------------------------------- | --------------------: | ---------------------: | -----------------: | ---------------------------------: | ----------: | ------------: | ------------: | -----------: | -----------: |
| Plexer's explicit warnings          |    27 of 132 (14–28%) |          86% (65–100%) |                13% |                           0 of 142 |        8/27 |         10/36 |          0/13 |         8/40 |         1/16 |
| Plexer, any file it lists           |    61 of 132 (37–55%) |            12% (8–16%) |                34% |                          49 of 142 |        8/27 |         27/36 |          2/13 |        14/40 |        10/16 |
| search for names no longer declared |    67 of 132 (42–59%) |             8% (5–15%) |                47% |                          13 of 142 |        5/27 |         24/36 |         10/13 |        18/40 |        10/16 |
| Plexer 0e05d44, explicit warnings   |    27 of 132 (14–28%) |          86% (65–100%) |                13% |                           0 of 142 |        8/27 |         10/36 |          0/13 |         8/40 |         1/16 |

### Drift: 352 generated edits

|                                     | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :---------------------------------- | --------------------: | ---------------------: | -----------------: | ---------------------------------: | ----------: | ------------: | ------------: | -----------: | -----------: |
| Plexer's explicit warnings          |    27 of 179 (10–21%) |          97% (92–100%) |                 7% |                            0 of 76 |       14/50 |          4/28 |          5/43 |         3/47 |         1/11 |
| Plexer, any file it lists           |    77 of 179 (36–50%) |           20% (16–25%) |                20% |                           25 of 76 |       25/50 |         17/28 |          9/43 |        21/47 |         5/11 |
| search for names no longer declared |    43 of 179 (18–30%) |            13% (7–38%) |                16% |                            0 of 76 |        6/50 |          9/28 |         13/43 |        11/47 |         4/11 |
| Plexer 0e05d44, explicit warnings   |    27 of 179 (10–21%) |          97% (92–100%) |                 7% |                            0 of 76 |       14/50 |          4/28 |          5/43 |         3/47 |         1/11 |

### Drift: explicit warnings by kind of edit

| edit               | zod |         click | cobra | clap |          flux |
| :----------------- | --: | ------------: | ----: | ---: | ------------: |
| rename             | 5/6 |           4/5 |   1/6 |  1/6 |           0/3 |
| remove             | 2/6 |           0/4 |   2/6 |  1/6 |           0/1 |
| hide               | 4/5 |             – |     – |  1/6 |           1/3 |
| add a parameter    | 3/6 |           0/4 |   2/5 |  0/4 |           0/1 |
| drop a parameter   | 0/3 |           0/6 |   0/6 |  0/4 | broke nothing |
| reorder parameters | 0/6 |           0/5 |   0/5 |  0/6 | broke nothing |
| retype a parameter | 0/5 |           0/2 |   0/6 |  0/2 |           0/3 |
| retype the result  | 0/4 |           0/1 |   0/5 |  0/5 | broke nothing |
| make it async      | 0/5 | broke nothing |     – |  0/6 |             – |
| rename a field     | 0/4 |           0/1 |   0/4 |  0/2 | broke nothing |

### Speed: typical time (slowest run)

| project |            tool |     first index | one question, from the shell | answer correct after an edit | question to a running server* | post-edit hook, harmless edit | peak memory while indexing |
| :------ | --------------: | --------------: | ---------------------------: | ---------------------------: | ----------------------------: | ----------------------------: | -------------------------: |
| zod     |          Plexer |   4.5 s (4.6 s) |              322 ms (357 ms) |                1.1 s (1.1 s) |                 32 ms (64 ms) |                 42 ms (78 ms) |                     598 MB |
| zod     |  Plexer 0e05d44 |   4.5 s (4.5 s) |              316 ms (334 ms) |                1.1 s (1.2 s) |                 33 ms (79 ms) |                 45 ms (84 ms) |                     589 MB |
| zod     |       codegraph |   5.2 s (5.3 s) |              417 ms (485 ms) |                1.2 s (1.2 s) |               100 ms (166 ms) |                             – |                     820 MB |
| zod     | codebase-memory |   3.0 s (3.0 s) |              504 ms (508 ms) |                never (never) |                 41 ms (77 ms) |                             – |                     207 MB |
| click   |          Plexer |   1.6 s (1.6 s) |              184 ms (205 ms) |              584 ms (599 ms) |                 18 ms (44 ms) |                 58 ms (77 ms) |                     545 MB |
| click   |  Plexer 0e05d44 |   1.6 s (1.6 s) |              181 ms (204 ms) |              583 ms (615 ms) |                 17 ms (44 ms) |                 59 ms (81 ms) |                     490 MB |
| click   |       codegraph |   1.9 s (1.9 s) |              301 ms (354 ms) |              919 ms (929 ms) |                45 ms (156 ms) |                             – |                     343 MB |
| click   | codebase-memory |   1.8 s (1.8 s) |              502 ms (503 ms) |                2.3 s (2.3 s) |                 17 ms (28 ms) |                             – |                     183 MB |
| cobra   |          Plexer | 881 ms (936 ms) |              153 ms (163 ms) |              359 ms (364 ms) |                 20 ms (38 ms) |                 39 ms (52 ms) |                     396 MB |
| cobra   |  Plexer 0e05d44 | 891 ms (902 ms) |              150 ms (162 ms) |              363 ms (370 ms) |                 18 ms (37 ms) |                 40 ms (52 ms) |                     392 MB |
| cobra   |       codegraph | 937 ms (950 ms) |              311 ms (316 ms) |              709 ms (717 ms) |                47 ms (196 ms) |                             – |                     305 MB |
| cobra   | codebase-memory |   1.5 s (1.5 s) |              502 ms (515 ms) |                1.5 s (1.8 s) |                 15 ms (19 ms) |                             – |                     147 MB |
| clap    |          Plexer |   5.9 s (6.0 s) |              253 ms (273 ms) |                1.1 s (1.2 s) |                 17 ms (45 ms) |               136 ms (193 ms) |                     714 MB |
| clap    |  Plexer 0e05d44 |   5.9 s (6.1 s) |              256 ms (275 ms) |                1.1 s (1.2 s) |                 21 ms (57 ms) |               136 ms (183 ms) |                     707 MB |
| clap    |       codegraph |   3.4 s (3.5 s) |              361 ms (402 ms) |                1.4 s (1.4 s) |                82 ms (256 ms) |                             – |                     534 MB |
| clap    | codebase-memory |   2.8 s (2.8 s) |              501 ms (504 ms) |                3.1 s (3.3 s) |                 21 ms (51 ms) |                             – |                     219 MB |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 hooks. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** Plexer's has no `explore`, so this is `ask`, a shorter answer. codegraph runs `codegraph_explore` and codebase-memory `search_graph`.

## 2026-12-25, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 2415 s (all processes together: drift 2427 s, retrieval 3898 s, plain 416 s, graph 190 s, speed 669 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-25, Intel(R) Xeon(R) Processor @ 2.10GHz, 4 cores, with plexer 4.0.0, Plexer 0e05d44 (before this benchmark), codegraph 1.6.7, codebase-memory 0.13.0.

### Where Plexer loses, and where it wins

|                                                                        | Plexer |                                best other |
| :--------------------------------------------------------------------- | -----: | ----------------------------------------: |
| Real breaking edits that get a warning                                 |    20% |            51%, search for vanished names |
| Generated breaking edits that get a warning                            |    15% |            24%, search for vanished names |
| Files that use a definition                                            |    76% |                            85%, codegraph |
| Source of the code to change printed in 8 KB, request does not name it |    26% | 27%, no graph `word ranking, with source` |
| Code to change named or printed in 8 KB, request does not name it      |    72% |              72%, no graph `word ranking` |
| Code to change named or printed in 8 KB, request names it              |    90% |              85%, no graph `word ranking` |
| Everyday questions with a right place printed in 8 KB                  |    38% |                  16%, codegraph `context` |
| Everyday questions with a right place named or printed in 8 KB         |    76% |              47%, no graph `word ranking` |
| Files that use a definition, Luau                                      |    84% |                      13%, codebase-memory |

### Graph: which files use a definition?

| project               |                        Plexer |                Plexer 0e05d44 |                     codegraph |                codebase-memory |                       no graph |
| :-------------------- | ----------------------------: | ----------------------------: | ----------------------------: | -----------------------------: | -----------------------------: |
| zod (typescript)      | 56% (91% right, 40% found) ±5 | 56% (91% right, 40% found) ±5 | 69% (94% right, 54% found) ±5 |  44% (80% right, 30% found) ±6 | 27% (16% right, 100% found) ±3 |
| click (python)        | 86% (99% right, 77% found) ±7 | 86% (99% right, 77% found) ±7 | 87% (99% right, 78% found) ±4 |  79% (82% right, 76% found) ±7 |  11% (6% right, 100% found) ±3 |
| httpx (python)        | 79% (99% right, 66% found) ±5 | 79% (99% right, 66% found) ±5 | 75% (99% right, 60% found) ±7 |  69% (82% right, 60% found) ±7 |  26% (15% right, 92% found) ±4 |
| cobra (go)            | 89% (99% right, 82% found) ±9 | 89% (99% right, 82% found) ±9 | 95% (99% right, 92% found) ±3 | 96% (92% right, 100% found) ±4 | 84% (72% right, 100% found) ±6 |
| gin (go)              | 80% (98% right, 67% found) ±5 | 80% (98% right, 67% found) ±5 | 97% (99% right, 96% found) ±2 |  89% (86% right, 93% found) ±3 | 41% (26% right, 100% found) ±5 |
| clap (rust)           | 68% (95% right, 53% found) ±6 | 68% (95% right, 53% found) ±6 | 86% (96% right, 78% found) ±3 |  66% (74% right, 59% found) ±5 | 20% (11% right, 100% found) ±3 |
| flux (luau)           | 84% (79% right, 90% found) ±5 | 84% (79% right, 90% found) ±5 |   3% (18% right, 2% found) ±2 |  13% (22% right, 10% found) ±4 |  10% (5% right, 100% found) ±1 |
| **mean without Luau** |               **76%** (66–85) |               **76%** (66–85) |               **85%** (76–93) |                **74%** (59–86) |                **35%** (20–56) |

### Graph: which functions use it?

| project               |                      Plexer |              Plexer 0e05d44 |                   codegraph |            codebase-memory |                    no graph |
| :-------------------- | --------------------------: | --------------------------: | --------------------------: | -------------------------: | --------------------------: |
| zod (typescript)      |  58% (96% right, 41% found) |  58% (96% right, 41% found) |  79% (98% right, 66% found) | 65% (73% right, 58% found) | 29% (17% right, 100% found) |
| click (python)        | 75% (100% right, 60% found) | 75% (100% right, 60% found) | 87% (100% right, 78% found) | 63% (69% right, 58% found) |   4% (2% right, 100% found) |
| httpx (python)        |  75% (99% right, 60% found) |  75% (99% right, 60% found) |  67% (99% right, 51% found) | 53% (64% right, 46% found) |  26% (16% right, 81% found) |
| cobra (go)            |  82% (99% right, 70% found) |  82% (99% right, 70% found) | 92% (100% right, 85% found) | 96% (93% right, 99% found) | 88% (78% right, 100% found) |
| gin (go)              |  75% (96% right, 61% found) |  75% (96% right, 61% found) | 90% (100% right, 81% found) | 89% (85% right, 93% found) | 48% (32% right, 100% found) |
| clap (rust)           |  67% (94% right, 52% found) |  67% (94% right, 52% found) |  82% (93% right, 73% found) | 63% (72% right, 56% found) | 18% (10% right, 100% found) |
| flux (luau)           |  89% (88% right, 91% found) |  89% (88% right, 91% found) |  23% (90% right, 13% found) |  13% (70% right, 7% found) | 37% (22% right, 100% found) |
| **mean without Luau** |             **72%** (65–77) |             **72%** (65–77) |             **83%** (75–89) |            **71%** (60–84) |             **36%** (18–59) |

### Graph: share of files found, by kind of use, without Luau

|                                                       | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :---------------------------------------------------- | -----: | -------------: | --------: | --------------: | -------: |
| calls                                                 |    66% |            66% |       74% |             46% |     100% |
| uses of types                                         |    17% |            17% |       61% |             62% |      99% |
| names defined more than once                          |    44% |            44% |       56% |             23% |     100% |
| uses of module-level values (not in the scores above) |    14% |            14% |       15% |             88% |     100% |

### Retrieval: 138 requests that do not name the code (main score)

| tool                                                    |     in 2 KB |     in 4 KB |     in 8 KB | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :------------------------------------------------------ | ----------: | ----------: | ----------: | --------: | ----------: | ----------: | ---------: | -------------------: | -----------: | ----------: |
| Plexer `explore`                                        | 23% (17–29) | 39% (31–47) | 72% (65–79) |       74% |         68% |         87% |        60% |                  26% |          72% |      7.1 KB |
| Plexer `ask` (alternative)                              | 26% (19–33) | 38% (30–46) | 42% (34–50) |       44% |         58% |         41% |        27% |                  18% |          42% |      4.5 KB |
| Plexer 0e05d44 `explore`                                | 35% (28–43) | 36% (29–44) | 41% (33–49) |       29% |         54% |         57% |        23% |                  19% |          41% |      6.3 KB |
| Plexer 0e05d44 `ask` (alternative)                      | 16% (11–23) | 24% (18–32) | 26% (19–33) |       20% |         39% |         31% |        14% |                  10% |          26% |      4.7 KB |
| codegraph `explore`                                     |  14% (9–20) | 17% (11–23) | 21% (15–27) |        5% |         32% |         44% |         3% |                  10% |          36% |     16.8 KB |
| codegraph `query` (alternative)                         | 19% (13–25) | 28% (20–35) | 31% (24–38) |       16% |         60% |         36% |        15% |                   1% |          31% |      4.5 KB |
| codegraph `context` (alternative)                       | 20% (13–26) | 21% (14–27) | 21% (14–27) |        6% |         34% |         29% |        13% |                  10% |          21% |      3.5 KB |
| codebase-memory `search_graph`                          | 20% (14–26) | 25% (18–31) | 27% (20–34) |       20% |         41% |         39% |         9% |                   0% |          27% |      4.8 KB |
| codebase-memory `search_graph, more rows` (alternative) | 20% (14–26) | 25% (18–32) | 33% (26–41) |       21% |         51% |         51% |        11% |                   0% |          44% |     16.6 KB |
| no graph `word ranking`                                 | 45% (38–52) | 59% (52–67) | 72% (65–78) |       67% |         76% |         86% |        58% |                   0% |          83% |     16.1 KB |
| no graph `word ranking, with source` (alternative)      |  14% (9–19) | 19% (14–25) | 29% (22–36) |       34% |         34% |         32% |        17% |                  27% |          45% |     42.7 KB |

### Retrieval: 22 requests that name the code (easy)

| tool                                                    |     in 2 KB |     in 4 KB |     in 8 KB | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :------------------------------------------------------ | ----------: | ----------: | ----------: | --------: | ----------: | ----------: | ---------: | -------------------: | -----------: | ----------: |
| Plexer `explore`                                        | 54% (37–71) | 74% (60–88) | 90% (81–98) |       84% |         93% |         93% |       100% |                  62% |          90% |      7.8 KB |
| Plexer `ask` (alternative)                              | 47% (31–64) | 70% (54–86) | 80% (66–93) |       85% |         84% |         60% |       100% |                  36% |          80% |      4.9 KB |
| Plexer 0e05d44 `explore`                                | 73% (57–87) | 73% (57–87) | 80% (66–93) |       72% |         91% |         89% |        25% |                  50% |          80% |      6.2 KB |
| Plexer 0e05d44 `ask` (alternative)                      | 47% (28–66) | 71% (56–87) | 74% (59–89) |       74% |         80% |         60% |       100% |                  37% |          74% |      4.8 KB |
| codegraph `explore`                                     | 43% (29–60) | 49% (34–65) | 58% (43–75) |       34% |         91% |         53% |        75% |                  31% |          80% |     17.5 KB |
| codegraph `query` (alternative)                         | 44% (28–63) | 58% (38–77) | 61% (43–78) |       27% |         89% |         80% |        75% |                   1% |          61% |      4.9 KB |
| codegraph `context` (alternative)                       | 43% (26–60) | 43% (26–60) | 44% (27–61) |       23% |         68% |         47% |        50% |                  37% |          44% |      3.8 KB |
| codebase-memory `search_graph`                          | 71% (56–84) | 74% (60–86) | 75% (62–87) |       78% |         84% |         67% |        25% |                   0% |          75% |      5.0 KB |
| codebase-memory `search_graph, more rows` (alternative) | 71% (56–84) | 75% (61–87) | 83% (73–94) |       78% |         88% |        100% |        25% |                   0% |          87% |     19.3 KB |
| no graph `word ranking`                                 | 56% (39–73) | 74% (59–88) | 85% (72–96) |       98% |         75% |         71% |       100% |                   0% |          95% |     19.3 KB |
| no graph `word ranking, with source` (alternative)      | 32% (15–49) | 38% (21–56) | 44% (27–61) |       43% |         63% |         22% |        25% |                  45% |          63% |     43.2 KB |

### Retrieval: 45 everyday questions, one right place is enough

| tool                                      |     in 2 KB |     in 4 KB |     in 8 KB | zod, 8 KB | click, 8 KB | cobra, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :---------------------------------------- | ----------: | ----------: | ----------: | --------: | ----------: | ----------: | --------: | -----------: | --------: | ----------: | ---------: | --------------: | ------------------------: | ----------: |
| Plexer `explore`                          | 27% (16–40) | 44% (31–58) | 76% (62–87) |       67% |         80% |         80% |       67% |          78% |      100% |         83% |        67% |             33% |                       38% |      7.2 KB |
| Plexer `ask`                              | 38% (24–51) | 42% (29–58) | 47% (33–62) |       13% |         73% |         53% |       50% |          33% |       56% |         83% |        33% |              0% |                       33% |      4.8 KB |
| Plexer 0e05d44 `explore`                  | 38% (24–53) | 38% (24–53) | 42% (29–58) |       27% |         53% |         47% |       42% |          33% |       44% |         83% |        33% |              0% |                       36% |      6.9 KB |
| Plexer 0e05d44 `ask`                      |   9% (2–18) | 27% (16–40) | 29% (16–42) |        7% |         40% |         40% |       17% |          44% |       22% |         67% |        17% |              0% |                       18% |      4.7 KB |
| codegraph `explore`                       |   9% (2–18) |  11% (2–22) |  20% (9–31) |        0% |         40% |         20% |       25% |          11% |       11% |         50% |        17% |              0% |                        7% |     17.1 KB |
| codegraph `query`                         | 27% (13–40) | 38% (24–51) | 38% (24–51) |       13% |         47% |         53% |       42% |           0% |       56% |         83% |        17% |             33% |                        0% |      5.3 KB |
| codegraph `context`                       | 22% (11–36) | 22% (11–36) | 24% (13–38) |        7% |         33% |         33% |       25% |          11% |       11% |         50% |        17% |             67% |                       16% |      4.3 KB |
| codebase-memory `search_graph`            | 27% (16–40) | 36% (22–49) | 38% (24–51) |        7% |         67% |         40% |       25% |          22% |       56% |         67% |        50% |              0% |                        0% |      5.0 KB |
| codebase-memory `search_graph, more rows` | 27% (16–40) | 36% (22–49) | 40% (27–53) |        7% |         67% |         47% |       33% |          22% |       56% |         67% |        50% |              0% |                        0% |     19.4 KB |
| no graph `word ranking`                   | 29% (18–42) | 42% (29–56) | 47% (31–60) |       27% |         53% |         60% |       50% |          44% |       78% |         67% |         0% |              0% |                        0% |     20.7 KB |
| no graph `word ranking, with source`      |   7% (0–16) |   9% (2–18) |   9% (2–18) |        0% |         27% |          0% |        8% |           0% |       11% |         33% |         0% |              0% |                        9% |     63.2 KB |

### Retrieval: requests that have nothing to do with the project

| tool                                      | named no code | under 1 KB | code files named | answer size |
| :---------------------------------------- | ------------: | ---------: | ---------------: | ----------: |
| Plexer `explore`                          |       0 of 24 |   19 of 24 |              7.5 |      2.2 KB |
| Plexer `ask`                              |       1 of 24 |   14 of 24 |              2.2 |      1.8 KB |
| Plexer 0e05d44 `explore`                  |       1 of 24 |    2 of 24 |              5.8 |      5.3 KB |
| Plexer 0e05d44 `ask`                      |       0 of 24 |    0 of 24 |              3.8 |      4.4 KB |
| codegraph `explore`                       |       0 of 24 |    0 of 24 |             10.8 |     17.8 KB |
| codegraph `query`                         |       0 of 24 |    0 of 24 |             15.3 |      5.6 KB |
| codegraph `context`                       |       0 of 24 |    0 of 24 |              3.5 |      4.0 KB |
| codebase-memory `search_graph`            |       0 of 24 |    0 of 24 |             16.9 |      4.8 KB |
| codebase-memory `search_graph, more rows` |       0 of 24 |    0 of 24 |             40.1 |     18.4 KB |
| no graph `word ranking`                   |       0 of 24 |    0 of 24 |             39.5 |     19.0 KB |
| no graph `word ranking, with source`      |       0 of 24 |    0 of 24 |             11.3 |     50.0 KB |

### Drift: 332 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: zod 27 of 502 (170 commits could not be checked), click 36 of 589 (262 commits could not be checked), cobra 13 of 239 (151 commits could not be checked), clap 40 of 442 (93 commits could not be checked), flux 16 of 180 (4 commits could not be checked) edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 402 of all 684 edits below. Half of those notes are under 525 bytes and 95% under 1786. Of the real edits that broke nothing, 61 of 142 got a note. 155 edits count neither as breaking nor as harmless, because the checker could not tell. 9 warnings named files that no checker covers.

|                                     | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :---------------------------------- | --------------------: | ---------------------: | -----------------: | ---------------------------------: | ----------: | ------------: | ------------: | -----------: | -----------: |
| Plexer's explicit warnings          |    27 of 132 (14–28%) |          86% (65–100%) |                13% |                           0 of 142 |        8/27 |         10/36 |          0/13 |         8/40 |         1/16 |
| Plexer, any file it lists           |    61 of 132 (37–55%) |            12% (8–16%) |                34% |                          49 of 142 |        8/27 |         27/36 |          2/13 |        14/40 |        10/16 |
| search for names no longer declared |    67 of 132 (42–59%) |             8% (5–15%) |                47% |                          13 of 142 |        5/27 |         24/36 |         10/13 |        18/40 |        10/16 |
| Plexer 0e05d44, explicit warnings   |    27 of 132 (14–28%) |          86% (65–100%) |                13% |                           0 of 142 |        8/27 |         10/36 |          0/13 |         8/40 |         1/16 |

### Drift: 352 generated edits

|                                     | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :---------------------------------- | --------------------: | ---------------------: | -----------------: | ---------------------------------: | ----------: | ------------: | ------------: | -----------: | -----------: |
| Plexer's explicit warnings          |    27 of 179 (10–21%) |          97% (92–100%) |                 7% |                            0 of 76 |       14/50 |          4/28 |          5/43 |         3/47 |         1/11 |
| Plexer, any file it lists           |    77 of 179 (36–50%) |           20% (16–25%) |                20% |                           25 of 76 |       25/50 |         17/28 |          9/43 |        21/47 |         5/11 |
| search for names no longer declared |    43 of 179 (18–30%) |            13% (7–38%) |                16% |                            0 of 76 |        6/50 |          9/28 |         13/43 |        11/47 |         4/11 |
| Plexer 0e05d44, explicit warnings   |    27 of 179 (10–21%) |          97% (92–100%) |                 7% |                            0 of 76 |       14/50 |          4/28 |          5/43 |         3/47 |         1/11 |

### Drift: explicit warnings by kind of edit

| edit               | zod |         click | cobra | clap |          flux |
| :----------------- | --: | ------------: | ----: | ---: | ------------: |
| rename             | 5/6 |           4/5 |   1/6 |  1/6 |           0/3 |
| remove             | 2/6 |           0/4 |   2/6 |  1/6 |           0/1 |
| hide               | 4/5 |             – |     – |  1/6 |           1/3 |
| add a parameter    | 3/6 |           0/4 |   2/5 |  0/4 |           0/1 |
| drop a parameter   | 0/3 |           0/6 |   0/6 |  0/4 | broke nothing |
| reorder parameters | 0/6 |           0/5 |   0/5 |  0/6 | broke nothing |
| retype a parameter | 0/5 |           0/2 |   0/6 |  0/2 |           0/3 |
| retype the result  | 0/4 |           0/1 |   0/5 |  0/5 | broke nothing |
| make it async      | 0/5 | broke nothing |     – |  0/6 |             – |
| rename a field     | 0/4 |           0/1 |   0/4 |  0/2 | broke nothing |

### Speed: typical time (slowest run)

| project |            tool |    first index | one question, from the shell | answer correct after an edit | question to a running server* | post-edit hook, harmless edit | peak memory while indexing |
| :------ | --------------: | -------------: | ---------------------------: | ---------------------------: | ----------------------------: | ----------------------------: | -------------------------: |
| zod     |          Plexer |  5.3 s (5.4 s) |              220 ms (346 ms) |                1.4 s (1.8 s) |                 31 ms (51 ms) |                 57 ms (87 ms) |                     542 MB |
| zod     |  Plexer 0e05d44 |  5.4 s (5.5 s) |              410 ms (502 ms) |                1.4 s (1.5 s) |                 48 ms (96 ms) |                65 ms (128 ms) |                     615 MB |
| zod     |       codegraph |  6.2 s (6.6 s) |              566 ms (698 ms) |                1.5 s (1.8 s) |               139 ms (271 ms) |                             – |                     795 MB |
| zod     | codebase-memory |  3.5 s (4.2 s) |              615 ms (717 ms) |                never (never) |                 51 ms (90 ms) |                             – |                     211 MB |
| click   |          Plexer |  1.9 s (2.0 s) |              161 ms (196 ms) |              759 ms (844 ms) |                 15 ms (31 ms) |                82 ms (109 ms) |                     497 MB |
| click   |  Plexer 0e05d44 |  2.2 s (2.3 s) |              251 ms (271 ms) |              746 ms (830 ms) |                 23 ms (54 ms) |                77 ms (128 ms) |                     512 MB |
| click   |       codegraph |  2.4 s (2.6 s) |              427 ms (542 ms) |                1.2 s (1.4 s) |                50 ms (209 ms) |                             – |                     337 MB |
| click   | codebase-memory |  2.6 s (3.0 s) |              554 ms (707 ms) |                2.7 s (2.9 s) |                 18 ms (31 ms) |                             – |                     174 MB |
| cobra   |          Plexer | 977 ms (1.1 s) |              126 ms (137 ms) |              455 ms (506 ms) |                 11 ms (20 ms) |                 51 ms (60 ms) |                     386 MB |
| cobra   |  Plexer 0e05d44 |  1.1 s (1.2 s) |              209 ms (230 ms) |              481 ms (526 ms) |                 22 ms (45 ms) |                 49 ms (67 ms) |                     393 MB |
| cobra   |       codegraph |  1.1 s (1.3 s) |              427 ms (483 ms) |               911 ms (1.0 s) |                62 ms (240 ms) |                             – |                     305 MB |
| cobra   | codebase-memory |  1.8 s (2.0 s) |              555 ms (662 ms) |                1.9 s (2.3 s) |                 16 ms (21 ms) |                             – |                     150 MB |
| clap    |          Plexer |  7.7 s (8.2 s) |              181 ms (197 ms) |                1.6 s (1.7 s) |                 27 ms (35 ms) |               201 ms (285 ms) |                     704 MB |
| clap    |  Plexer 0e05d44 |  7.8 s (8.6 s) |              326 ms (357 ms) |                1.6 s (1.8 s) |                 29 ms (67 ms) |               219 ms (282 ms) |                     707 MB |
| clap    |       codegraph |  4.5 s (5.1 s) |              470 ms (551 ms) |                1.9 s (2.3 s) |               102 ms (342 ms) |                             – |                     533 MB |
| clap    | codebase-memory |  3.6 s (4.2 s) |              544 ms (551 ms) |                4.2 s (4.7 s) |                 27 ms (87 ms) |                             – |                     203 MB |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 hooks. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** Plexer runs `explore`; its older version has only `ask` there, a shorter answer. codegraph runs `codegraph_explore` and codebase-memory `search_graph`.

## 2026-12-26, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 2161 s (all processes together: drift 2287 s, retrieval 3624 s, plain 382 s, graph 168 s, speed 534 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-26, Intel(R) Xeon(R) Processor @ 2.10GHz, 4 cores, with plexer 4.0.0, Plexer 0e05d44 (before this benchmark), codegraph 1.6.7, codebase-memory 0.13.0.

### Where Plexer loses, and where it wins

|                                                                        | Plexer |                                best other |
| :--------------------------------------------------------------------- | -----: | ----------------------------------------: |
| Real breaking edits that get a warning                                 |    23% |            51%, search for vanished names |
| Generated breaking edits that get a warning                            |    16% |            24%, search for vanished names |
| Source of the code to change printed in 8 KB, request does not name it |    25% | 27%, no graph `word ranking, with source` |
| Code to change named or printed in 8 KB, request does not name it      |    72% |              72%, no graph `word ranking` |
| Code to change named or printed in 8 KB, request names it              |    90% |              85%, no graph `word ranking` |
| Files that use a definition                                            |    94% |                            85%, codegraph |
| Everyday questions with a right place printed in 8 KB                  |    33% |                  16%, codegraph `context` |
| Everyday questions with a right place named or printed in 8 KB         |    82% |              47%, no graph `word ranking` |
| Files that use a definition, Luau                                      |    84% |                      13%, codebase-memory |

### Graph: which files use a definition?

| project               |                           Plexer |                Plexer 0e05d44 |                     codegraph |                codebase-memory |                       no graph |
| :-------------------- | -------------------------------: | ----------------------------: | ----------------------------: | -----------------------------: | -----------------------------: |
| zod (typescript)      |    87% (95% right, 80% found) ±3 | 56% (91% right, 40% found) ±5 | 69% (94% right, 54% found) ±5 |  44% (80% right, 30% found) ±6 | 27% (16% right, 100% found) ±3 |
| click (python)        |   97% (100% right, 95% found) ±3 | 86% (99% right, 77% found) ±7 | 87% (99% right, 78% found) ±4 |  79% (82% right, 76% found) ±7 |  11% (6% right, 100% found) ±3 |
| httpx (python)        |    94% (99% right, 90% found) ±3 | 79% (99% right, 66% found) ±5 | 75% (99% right, 60% found) ±7 |  69% (82% right, 60% found) ±6 |  26% (15% right, 92% found) ±4 |
| cobra (go)            | 100% (100% right, 100% found) ±0 | 89% (99% right, 82% found) ±9 | 95% (99% right, 92% found) ±3 | 96% (92% right, 100% found) ±4 | 84% (72% right, 100% found) ±6 |
| gin (go)              |   98% (100% right, 97% found) ±1 | 80% (98% right, 67% found) ±5 | 97% (99% right, 96% found) ±2 |  89% (86% right, 93% found) ±3 | 41% (26% right, 100% found) ±5 |
| clap (rust)           |   89% (100% right, 80% found) ±2 | 68% (95% right, 53% found) ±6 | 86% (96% right, 78% found) ±3 |  66% (74% right, 59% found) ±5 | 20% (11% right, 100% found) ±3 |
| flux (luau)           |    84% (79% right, 90% found) ±5 | 84% (79% right, 90% found) ±5 |   3% (18% right, 2% found) ±2 |  13% (22% right, 10% found) ±4 |  10% (5% right, 100% found) ±1 |
| **mean without Luau** |                  **94%** (90–98) |               **76%** (66–85) |               **85%** (76–93) |                **74%** (59–86) |                **35%** (20–56) |

### Graph: which functions use it?

| project               |                        Plexer |              Plexer 0e05d44 |                   codegraph |            codebase-memory |                    no graph |
| :-------------------- | ----------------------------: | --------------------------: | --------------------------: | -------------------------: | --------------------------: |
| zod (typescript)      |    92% (99% right, 87% found) |  58% (96% right, 41% found) |  79% (98% right, 66% found) | 65% (73% right, 58% found) | 29% (17% right, 100% found) |
| click (python)        |   98% (100% right, 97% found) | 75% (100% right, 60% found) | 87% (100% right, 78% found) | 63% (69% right, 58% found) |   4% (2% right, 100% found) |
| httpx (python)        |   89% (100% right, 81% found) |  75% (99% right, 60% found) |  67% (99% right, 51% found) | 53% (64% right, 46% found) |  26% (16% right, 81% found) |
| cobra (go)            | 100% (100% right, 100% found) |  82% (99% right, 70% found) | 92% (100% right, 85% found) | 96% (93% right, 99% found) | 88% (78% right, 100% found) |
| gin (go)              |   99% (100% right, 99% found) |  75% (96% right, 61% found) | 90% (100% right, 81% found) | 89% (85% right, 93% found) | 48% (32% right, 100% found) |
| clap (rust)           |    94% (99% right, 89% found) |  67% (94% right, 52% found) |  82% (93% right, 73% found) | 63% (72% right, 56% found) | 18% (10% right, 100% found) |
| flux (luau)           |    89% (88% right, 91% found) |  89% (88% right, 91% found) |  23% (90% right, 13% found) |  13% (70% right, 7% found) | 37% (22% right, 100% found) |
| **mean without Luau** |               **95%** (92–98) |             **72%** (65–77) |             **83%** (75–89) |            **71%** (60–84) |             **36%** (18–59) |

### Graph: share of files found, by kind of use, without Luau

|                                                       | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :---------------------------------------------------- | -----: | -------------: | --------: | --------------: | -------: |
| calls                                                 |    81% |            66% |       74% |             46% |     100% |
| uses of types                                         |    95% |            17% |       61% |             62% |      99% |
| names defined more than once                          |    75% |            44% |       56% |             23% |     100% |
| uses of module-level values (not in the scores above) |    38% |            14% |       15% |             88% |     100% |

### Retrieval: 138 requests that do not name the code (main score)

| tool                                                    |     in 2 KB |     in 4 KB |     in 8 KB | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :------------------------------------------------------ | ----------: | ----------: | ----------: | --------: | ----------: | ----------: | ---------: | -------------------: | -----------: | ----------: |
| Plexer `explore`                                        | 22% (16–29) | 37% (29–46) | 72% (65–79) |       77% |         67% |         87% |        60% |                  25% |          72% |      7.1 KB |
| Plexer `ask` (alternative)                              | 23% (16–29) | 36% (29–44) | 42% (34–50) |       52% |         55% |         41% |        23% |                  17% |          42% |      4.5 KB |
| Plexer 0e05d44 `explore`                                | 35% (28–43) | 36% (29–44) | 41% (33–49) |       29% |         54% |         57% |        23% |                  19% |          41% |      6.3 KB |
| Plexer 0e05d44 `ask` (alternative)                      | 16% (11–23) | 24% (18–32) | 26% (19–33) |       20% |         39% |         31% |        14% |                  10% |          26% |      4.7 KB |
| codegraph `explore`                                     |  14% (9–20) | 17% (11–23) | 21% (15–27) |        5% |         32% |         44% |         3% |                  10% |          36% |     16.8 KB |
| codegraph `query` (alternative)                         | 19% (13–25) | 28% (20–35) | 31% (24–38) |       16% |         60% |         36% |        15% |                   1% |          31% |      4.5 KB |
| codegraph `context` (alternative)                       | 20% (13–26) | 21% (14–27) | 21% (14–27) |        6% |         34% |         29% |        13% |                  10% |          21% |      3.5 KB |
| codebase-memory `search_graph`                          | 20% (14–26) | 25% (18–31) | 27% (20–34) |       20% |         41% |         39% |         9% |                   0% |          27% |      4.8 KB |
| codebase-memory `search_graph, more rows` (alternative) | 20% (14–26) | 25% (18–32) | 33% (26–41) |       21% |         51% |         51% |        11% |                   0% |          44% |     16.6 KB |
| no graph `word ranking`                                 | 45% (38–52) | 59% (52–67) | 72% (65–78) |       67% |         76% |         86% |        58% |                   0% |          83% |     16.1 KB |
| no graph `word ranking, with source` (alternative)      |  14% (9–19) | 19% (14–25) | 29% (22–36) |       34% |         34% |         32% |        17% |                  27% |          45% |     42.7 KB |

### Retrieval: 22 requests that name the code (easy)

| tool                                                    |     in 2 KB |     in 4 KB |     in 8 KB | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :------------------------------------------------------ | ----------: | ----------: | ----------: | --------: | ----------: | ----------: | ---------: | -------------------: | -----------: | ----------: |
| Plexer `explore`                                        | 49% (35–64) | 74% (60–88) | 90% (81–98) |       84% |         93% |         93% |       100% |                  62% |          90% |      7.8 KB |
| Plexer `ask` (alternative)                              | 48% (33–62) | 67% (51–82) | 77% (64–91) |       79% |         84% |         60% |       100% |                  39% |          77% |      4.9 KB |
| Plexer 0e05d44 `explore`                                | 73% (57–87) | 73% (57–87) | 80% (66–93) |       72% |         91% |         89% |        25% |                  50% |          80% |      6.2 KB |
| Plexer 0e05d44 `ask` (alternative)                      | 47% (28–66) | 71% (56–87) | 74% (59–89) |       74% |         80% |         60% |       100% |                  37% |          74% |      4.8 KB |
| codegraph `explore`                                     | 43% (29–60) | 49% (34–65) | 58% (43–75) |       34% |         91% |         53% |        75% |                  31% |          80% |     17.5 KB |
| codegraph `query` (alternative)                         | 44% (28–63) | 58% (38–77) | 61% (43–78) |       27% |         89% |         80% |        75% |                   1% |          61% |      4.9 KB |
| codegraph `context` (alternative)                       | 43% (26–60) | 43% (26–60) | 44% (27–61) |       23% |         68% |         47% |        50% |                  37% |          44% |      3.8 KB |
| codebase-memory `search_graph`                          | 71% (56–84) | 74% (60–86) | 75% (62–87) |       78% |         84% |         67% |        25% |                   0% |          75% |      5.0 KB |
| codebase-memory `search_graph, more rows` (alternative) | 71% (56–84) | 75% (61–87) | 83% (73–94) |       78% |         88% |        100% |        25% |                   0% |          87% |     19.3 KB |
| no graph `word ranking`                                 | 56% (39–73) | 74% (59–88) | 85% (72–96) |       98% |         75% |         71% |       100% |                   0% |          95% |     19.3 KB |
| no graph `word ranking, with source` (alternative)      | 32% (15–49) | 38% (21–56) | 44% (27–61) |       43% |         63% |         22% |        25% |                  45% |          63% |     43.2 KB |

### Retrieval: 45 everyday questions, one right place is enough

| tool                                      |     in 2 KB |     in 4 KB |     in 8 KB | zod, 8 KB | click, 8 KB | cobra, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :---------------------------------------- | ----------: | ----------: | ----------: | --------: | ----------: | ----------: | --------: | -----------: | --------: | ----------: | ---------: | --------------: | ------------------------: | ----------: |
| Plexer `explore`                          | 24% (13–38) | 40% (27–53) | 82% (71–93) |       73% |         87% |         87% |       75% |          78% |      100% |         83% |        83% |             67% |                       33% |      7.2 KB |
| Plexer `ask`                              | 33% (20–47) | 38% (24–51) | 47% (31–62) |       13% |         73% |         53% |       50% |          44% |       56% |         67% |        33% |              0% |                       31% |      4.8 KB |
| Plexer 0e05d44 `explore`                  | 38% (24–53) | 38% (24–53) | 42% (29–58) |       27% |         53% |         47% |       42% |          33% |       44% |         83% |        33% |              0% |                       36% |      6.9 KB |
| Plexer 0e05d44 `ask`                      |   9% (2–18) | 27% (16–40) | 29% (16–42) |        7% |         40% |         40% |       17% |          44% |       22% |         67% |        17% |              0% |                       18% |      4.7 KB |
| codegraph `explore`                       |   9% (2–18) |  11% (2–22) |  20% (9–31) |        0% |         40% |         20% |       25% |          11% |       11% |         50% |        17% |              0% |                        7% |     17.1 KB |
| codegraph `query`                         | 27% (13–40) | 38% (24–51) | 38% (24–51) |       13% |         47% |         53% |       42% |           0% |       56% |         83% |        17% |             33% |                        0% |      5.3 KB |
| codegraph `context`                       | 22% (11–36) | 22% (11–36) | 24% (13–38) |        7% |         33% |         33% |       25% |          11% |       11% |         50% |        17% |             67% |                       16% |      4.3 KB |
| codebase-memory `search_graph`            | 27% (16–40) | 36% (22–49) | 38% (24–51) |        7% |         67% |         40% |       25% |          22% |       56% |         67% |        50% |              0% |                        0% |      5.0 KB |
| codebase-memory `search_graph, more rows` | 27% (16–40) | 36% (22–49) | 40% (27–53) |        7% |         67% |         47% |       33% |          22% |       56% |         67% |        50% |              0% |                        0% |     19.4 KB |
| no graph `word ranking`                   | 29% (18–42) | 42% (29–56) | 47% (31–60) |       27% |         53% |         60% |       50% |          44% |       78% |         67% |         0% |              0% |                        0% |     20.7 KB |
| no graph `word ranking, with source`      |   7% (0–16) |   9% (2–18) |   9% (2–18) |        0% |         27% |          0% |        8% |           0% |       11% |         33% |         0% |              0% |                        9% |     63.2 KB |

### Retrieval: requests that have nothing to do with the project

| tool                                      | named no code | under 1 KB | code files named | answer size |
| :---------------------------------------- | ------------: | ---------: | ---------------: | ----------: |
| Plexer `explore`                          |       0 of 24 |   19 of 24 |              7.3 |      2.2 KB |
| Plexer `ask`                              |       1 of 24 |   14 of 24 |              2.3 |      1.8 KB |
| Plexer 0e05d44 `explore`                  |       1 of 24 |    2 of 24 |              5.8 |      5.3 KB |
| Plexer 0e05d44 `ask`                      |       0 of 24 |    0 of 24 |              3.8 |      4.4 KB |
| codegraph `explore`                       |       0 of 24 |    0 of 24 |             10.8 |     17.8 KB |
| codegraph `query`                         |       0 of 24 |    0 of 24 |             15.3 |      5.6 KB |
| codegraph `context`                       |       0 of 24 |    0 of 24 |              3.5 |      4.0 KB |
| codebase-memory `search_graph`            |       0 of 24 |    0 of 24 |             16.9 |      4.8 KB |
| codebase-memory `search_graph, more rows` |       0 of 24 |    0 of 24 |             40.1 |     18.4 KB |
| no graph `word ranking`                   |       0 of 24 |    0 of 24 |             39.5 |     19.0 KB |
| no graph `word ranking, with source`      |       0 of 24 |    0 of 24 |             11.3 |     50.0 KB |

### Drift: 332 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: zod 27 of 502 (170 commits could not be checked), click 36 of 589 (262 commits could not be checked), cobra 13 of 239 (151 commits could not be checked), clap 40 of 442 (93 commits could not be checked), flux 16 of 180 (4 commits could not be checked) edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 424 of all 684 edits below. Half of those notes are under 540 bytes and 95% under 1775. Of the real edits that broke nothing, 64 of 142 got a note. 155 edits count neither as breaking nor as harmless, because the checker could not tell. 9 warnings named files that no checker covers.

|                                     | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :---------------------------------- | --------------------: | ---------------------: | -----------------: | ---------------------------------: | ----------: | ------------: | ------------: | -----------: | -----------: |
| Plexer's explicit warnings          |    30 of 132 (15–30%) |          85% (68–100%) |                14% |                           0 of 142 |        8/27 |         10/36 |          3/13 |         8/40 |         1/16 |
| Plexer, any file it lists           |    71 of 132 (43–62%) |           15% (11–20%) |                40% |                          53 of 142 |       11/27 |         28/36 |          6/13 |        16/40 |        10/16 |
| search for names no longer declared |    67 of 132 (42–59%) |             8% (5–15%) |                47% |                          13 of 142 |        5/27 |         24/36 |         10/13 |        18/40 |        10/16 |
| Plexer 0e05d44, explicit warnings   |    27 of 132 (14–28%) |          86% (65–100%) |                13% |                           0 of 142 |        8/27 |         10/36 |          0/13 |         8/40 |         1/16 |

### Drift: 352 generated edits

|                                     | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :---------------------------------- | --------------------: | ---------------------: | -----------------: | ---------------------------------: | ----------: | ------------: | ------------: | -----------: | -----------: |
| Plexer's explicit warnings          |    28 of 179 (10–21%) |          97% (92–100%) |                 7% |                            0 of 76 |       14/50 |          4/28 |          6/43 |         3/47 |         1/11 |
| Plexer, any file it lists           |    82 of 179 (39–53%) |           23% (17–28%) |                22% |                           26 of 76 |       26/50 |         17/28 |         10/43 |        24/47 |         5/11 |
| search for names no longer declared |    43 of 179 (18–30%) |            13% (7–38%) |                16% |                            0 of 76 |        6/50 |          9/28 |         13/43 |        11/47 |         4/11 |
| Plexer 0e05d44, explicit warnings   |    27 of 179 (10–21%) |          97% (92–100%) |                 7% |                            0 of 76 |       14/50 |          4/28 |          5/43 |         3/47 |         1/11 |

### Drift: explicit warnings by kind of edit

| edit               | zod |         click | cobra | clap |          flux |
| :----------------- | --: | ------------: | ----: | ---: | ------------: |
| rename             | 5/6 |           4/5 |   2/6 |  1/6 |           0/3 |
| remove             | 2/6 |           0/4 |   2/6 |  1/6 |           0/1 |
| hide               | 4/5 |             – |     – |  1/6 |           1/3 |
| add a parameter    | 3/6 |           0/4 |   2/5 |  0/4 |           0/1 |
| drop a parameter   | 0/3 |           0/6 |   0/6 |  0/4 | broke nothing |
| reorder parameters | 0/6 |           0/5 |   0/5 |  0/6 | broke nothing |
| retype a parameter | 0/5 |           0/2 |   0/6 |  0/2 |           0/3 |
| retype the result  | 0/4 |           0/1 |   0/5 |  0/5 | broke nothing |
| make it async      | 0/5 | broke nothing |     – |  0/6 |             – |
| rename a field     | 0/4 |           0/1 |   0/4 |  0/2 | broke nothing |

### Speed: typical time (slowest run)

| project |            tool |     first index | one question, from the shell | answer correct after an edit | question to a running server* | post-edit hook, harmless edit | peak memory while indexing |
| :------ | --------------: | --------------: | ---------------------------: | ---------------------------: | ----------------------------: | ----------------------------: | -------------------------: |
| zod     |          Plexer |   3.8 s (3.9 s) |              195 ms (227 ms) |                1.8 s (1.8 s) |                 26 ms (42 ms) |                 53 ms (74 ms) |                     644 MB |
| zod     |  Plexer 0e05d44 |   4.5 s (4.6 s) |              323 ms (349 ms) |                1.1 s (1.1 s) |                 38 ms (82 ms) |                 54 ms (85 ms) |                     616 MB |
| zod     |       codegraph |   5.2 s (5.3 s) |              431 ms (495 ms) |                1.3 s (1.3 s) |               108 ms (176 ms) |                             – |                     807 MB |
| zod     | codebase-memory |   3.0 s (3.0 s) |              504 ms (521 ms) |                never (never) |                 42 ms (79 ms) |                             – |                     210 MB |
| click   |          Plexer |   1.4 s (1.5 s) |              120 ms (130 ms) |              727 ms (735 ms) |                 11 ms (17 ms) |                 65 ms (83 ms) |                     417 MB |
| click   |  Plexer 0e05d44 |   1.6 s (1.7 s) |              188 ms (214 ms) |              597 ms (616 ms) |                 18 ms (47 ms) |                 68 ms (96 ms) |                     500 MB |
| click   |       codegraph |   1.9 s (1.9 s) |              312 ms (370 ms) |              954 ms (996 ms) |                45 ms (159 ms) |                             – |                     337 MB |
| click   | codebase-memory |   2.0 s (2.0 s) |              506 ms (513 ms) |                2.3 s (2.3 s) |                 17 ms (28 ms) |                             – |                     184 MB |
| cobra   |          Plexer | 820 ms (854 ms) |              110 ms (126 ms) |              388 ms (406 ms) |                 11 ms (19 ms) |                 45 ms (68 ms) |                     420 MB |
| cobra   |  Plexer 0e05d44 | 962 ms (991 ms) |              167 ms (179 ms) |              410 ms (415 ms) |                 20 ms (40 ms) |                 43 ms (58 ms) |                     392 MB |
| cobra   |       codegraph |  998 ms (1.0 s) |              345 ms (369 ms) |              792 ms (800 ms) |                52 ms (199 ms) |                             – |                     305 MB |
| cobra   | codebase-memory |   1.5 s (1.5 s) |              517 ms (532 ms) |                1.8 s (1.9 s) |                 15 ms (19 ms) |                             – |                     150 MB |
| clap    |          Plexer |   3.6 s (3.8 s) |              177 ms (200 ms) |                1.5 s (1.6 s) |                 20 ms (27 ms) |               152 ms (217 ms) |                     752 MB |
| clap    |  Plexer 0e05d44 |   6.4 s (6.5 s) |              279 ms (298 ms) |                1.2 s (1.3 s) |                 19 ms (51 ms) |               149 ms (204 ms) |                     719 MB |
| clap    |       codegraph |   3.6 s (3.7 s) |              397 ms (467 ms) |                1.5 s (1.6 s) |                89 ms (280 ms) |                             – |                     544 MB |
| clap    | codebase-memory |   3.0 s (3.0 s) |              515 ms (522 ms) |                3.4 s (3.4 s) |                 22 ms (58 ms) |                             – |                     229 MB |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 hooks. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** Plexer runs `explore`; its older version has only `ask` there, a shorter answer. codegraph runs `codegraph_explore` and codebase-memory `search_graph`.

## 2026-12-26, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 2471 s (all processes together: drift 3135 s, retrieval 3738 s, plain 399 s, graph 182 s, speed 597 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-26, Intel(R) Xeon(R) Processor @ 2.10GHz, 4 cores, with plexer 4.0.0, Plexer 0e05d44 (before this benchmark), codegraph 1.6.7, codebase-memory 0.13.0.

### Where Plexer loses, and where it wins

|                                                                        | Plexer |                                    best other |
| :--------------------------------------------------------------------- | -----: | --------------------------------------------: |
| Generated breaking edits that get a warning                            |    61% | 83%, search for names on changed declarations |
| Real breaking edits that get a warning                                 |    55% | 73%, search for names on changed declarations |
| Source of the code to change printed in 8 KB, request does not name it |    25% |     27%, no graph `word ranking, with source` |
| Code to change named or printed in 8 KB, request does not name it      |    72% |                  72%, no graph `word ranking` |
| Code to change named or printed in 8 KB, request names it              |    90% |                  85%, no graph `word ranking` |
| Files that use a definition                                            |    94% |                                85%, codegraph |
| Everyday questions with a right place printed in 8 KB                  |    33% |                      16%, codegraph `context` |
| Everyday questions with a right place named or printed in 8 KB         |    82% |                  47%, no graph `word ranking` |
| Files that use a definition, Luau                                      |    81% |                          13%, codebase-memory |
| Files named for real edits that really broke                           |    84% |  5%, search for names on changed declarations |
| Files named for generated edits that really broke                      |    95% |  8%, search for names on changed declarations |

### Graph: which files use a definition?

| project               |                           Plexer |                Plexer 0e05d44 |                     codegraph |                codebase-memory |                       no graph |
| :-------------------- | -------------------------------: | ----------------------------: | ----------------------------: | -----------------------------: | -----------------------------: |
| zod (typescript)      |    87% (95% right, 80% found) ±3 | 56% (91% right, 40% found) ±5 | 69% (94% right, 54% found) ±5 |  44% (80% right, 30% found) ±6 | 27% (16% right, 100% found) ±3 |
| click (python)        |   97% (100% right, 95% found) ±3 | 86% (99% right, 77% found) ±7 | 87% (99% right, 78% found) ±4 |  79% (82% right, 76% found) ±7 |  11% (6% right, 100% found) ±3 |
| httpx (python)        |    94% (99% right, 90% found) ±3 | 79% (99% right, 66% found) ±5 | 75% (99% right, 60% found) ±7 |  69% (82% right, 60% found) ±7 |  26% (15% right, 92% found) ±4 |
| cobra (go)            | 100% (100% right, 100% found) ±0 | 89% (99% right, 82% found) ±9 | 95% (99% right, 92% found) ±3 | 96% (92% right, 100% found) ±4 | 84% (72% right, 100% found) ±6 |
| gin (go)              |   98% (100% right, 97% found) ±1 | 80% (98% right, 67% found) ±5 | 97% (99% right, 96% found) ±2 |  89% (86% right, 93% found) ±3 | 41% (26% right, 100% found) ±5 |
| clap (rust)           |   89% (100% right, 80% found) ±2 | 68% (95% right, 53% found) ±6 | 86% (96% right, 78% found) ±3 |  66% (74% right, 59% found) ±5 | 20% (11% right, 100% found) ±3 |
| flux (luau)           |    81% (70% right, 98% found) ±6 | 84% (79% right, 90% found) ±5 |   3% (18% right, 2% found) ±2 |  13% (22% right, 10% found) ±4 |  10% (5% right, 100% found) ±1 |
| **mean without Luau** |                  **94%** (90–98) |               **76%** (66–85) |               **85%** (76–93) |                **74%** (59–86) |                **35%** (20–56) |

### Graph: which functions use it?

| project               |                        Plexer |              Plexer 0e05d44 |                   codegraph |            codebase-memory |                    no graph |
| :-------------------- | ----------------------------: | --------------------------: | --------------------------: | -------------------------: | --------------------------: |
| zod (typescript)      |    92% (99% right, 87% found) |  58% (96% right, 41% found) |  79% (98% right, 66% found) | 65% (73% right, 58% found) | 29% (17% right, 100% found) |
| click (python)        |   98% (100% right, 97% found) | 75% (100% right, 60% found) | 87% (100% right, 78% found) | 63% (69% right, 58% found) |   4% (2% right, 100% found) |
| httpx (python)        |   89% (100% right, 81% found) |  75% (99% right, 60% found) |  67% (99% right, 51% found) | 53% (64% right, 46% found) |  26% (16% right, 81% found) |
| cobra (go)            | 100% (100% right, 100% found) |  82% (99% right, 70% found) | 92% (100% right, 85% found) | 96% (93% right, 99% found) | 88% (78% right, 100% found) |
| gin (go)              |   99% (100% right, 99% found) |  75% (96% right, 61% found) | 90% (100% right, 81% found) | 89% (85% right, 93% found) | 48% (32% right, 100% found) |
| clap (rust)           |    94% (99% right, 89% found) |  67% (94% right, 52% found) |  82% (93% right, 73% found) | 63% (72% right, 56% found) | 18% (10% right, 100% found) |
| flux (luau)           |    88% (82% right, 95% found) |  89% (88% right, 91% found) |  23% (90% right, 13% found) |  13% (70% right, 7% found) | 37% (22% right, 100% found) |
| **mean without Luau** |               **95%** (92–98) |             **72%** (65–77) |             **83%** (75–89) |            **71%** (60–84) |             **36%** (18–59) |

### Graph: share of files found, by kind of use, without Luau

|                                                       | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :---------------------------------------------------- | -----: | -------------: | --------: | --------------: | -------: |
| calls                                                 |    81% |            66% |       74% |             46% |     100% |
| uses of types                                         |    95% |            17% |       61% |             62% |      99% |
| names defined more than once                          |    75% |            44% |       56% |             23% |     100% |
| uses of module-level values (not in the scores above) |    38% |            14% |       15% |             88% |     100% |

### Retrieval: 138 requests that do not name the code (main score)

| tool                                                    |     in 2 KB |     in 4 KB |     in 8 KB | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :------------------------------------------------------ | ----------: | ----------: | ----------: | --------: | ----------: | ----------: | ---------: | -------------------: | -----------: | ----------: |
| Plexer `explore`                                        | 22% (16–29) | 37% (29–46) | 72% (65–79) |       77% |         67% |         87% |        60% |                  25% |          72% |      7.1 KB |
| Plexer `ask` (alternative)                              | 23% (16–29) | 36% (29–44) | 42% (34–50) |       52% |         55% |         41% |        23% |                  17% |          42% |      4.5 KB |
| Plexer 0e05d44 `explore`                                | 35% (28–43) | 36% (29–44) | 41% (33–49) |       29% |         54% |         57% |        23% |                  19% |          41% |      6.3 KB |
| Plexer 0e05d44 `ask` (alternative)                      | 16% (11–23) | 24% (18–32) | 26% (19–33) |       20% |         39% |         31% |        14% |                  10% |          26% |      4.7 KB |
| codegraph `explore`                                     |  14% (9–20) | 17% (11–23) | 21% (15–27) |        5% |         32% |         44% |         3% |                  10% |          36% |     16.8 KB |
| codegraph `query` (alternative)                         | 19% (13–25) | 28% (20–35) | 31% (24–38) |       16% |         60% |         36% |        15% |                   1% |          31% |      4.5 KB |
| codegraph `context` (alternative)                       | 20% (13–26) | 21% (14–27) | 21% (14–27) |        6% |         34% |         29% |        13% |                  10% |          21% |      3.5 KB |
| codebase-memory `search_graph`                          | 20% (14–26) | 25% (18–31) | 27% (20–34) |       20% |         41% |         39% |         9% |                   0% |          27% |      4.8 KB |
| codebase-memory `search_graph, more rows` (alternative) | 20% (14–26) | 25% (18–32) | 33% (26–41) |       21% |         51% |         51% |        11% |                   0% |          44% |     16.6 KB |
| no graph `word ranking`                                 | 45% (38–52) | 59% (52–67) | 72% (65–78) |       67% |         76% |         86% |        58% |                   0% |          83% |     16.1 KB |
| no graph `word ranking, with source` (alternative)      |  14% (9–19) | 19% (14–25) | 29% (22–36) |       34% |         34% |         32% |        17% |                  27% |          45% |     42.7 KB |

### Retrieval: 22 requests that name the code (easy)

| tool                                                    |     in 2 KB |     in 4 KB |     in 8 KB | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :------------------------------------------------------ | ----------: | ----------: | ----------: | --------: | ----------: | ----------: | ---------: | -------------------: | -----------: | ----------: |
| Plexer `explore`                                        | 49% (35–64) | 74% (60–88) | 90% (81–98) |       84% |         93% |         93% |       100% |                  62% |          90% |      7.8 KB |
| Plexer `ask` (alternative)                              | 48% (33–62) | 67% (51–82) | 77% (64–91) |       79% |         84% |         60% |       100% |                  39% |          77% |      4.9 KB |
| Plexer 0e05d44 `explore`                                | 73% (57–87) | 73% (57–87) | 80% (66–93) |       72% |         91% |         89% |        25% |                  50% |          80% |      6.2 KB |
| Plexer 0e05d44 `ask` (alternative)                      | 47% (28–66) | 71% (56–87) | 74% (59–89) |       74% |         80% |         60% |       100% |                  37% |          74% |      4.8 KB |
| codegraph `explore`                                     | 43% (29–60) | 49% (34–65) | 58% (43–75) |       34% |         91% |         53% |        75% |                  31% |          80% |     17.5 KB |
| codegraph `query` (alternative)                         | 44% (28–63) | 58% (38–77) | 61% (43–78) |       27% |         89% |         80% |        75% |                   1% |          61% |      4.9 KB |
| codegraph `context` (alternative)                       | 43% (26–60) | 43% (26–60) | 44% (27–61) |       23% |         68% |         47% |        50% |                  37% |          44% |      3.8 KB |
| codebase-memory `search_graph`                          | 71% (56–84) | 74% (60–86) | 75% (62–87) |       78% |         84% |         67% |        25% |                   0% |          75% |      5.1 KB |
| codebase-memory `search_graph, more rows` (alternative) | 71% (56–84) | 75% (61–87) | 83% (73–94) |       78% |         88% |        100% |        25% |                   0% |          87% |     19.3 KB |
| no graph `word ranking`                                 | 56% (39–73) | 74% (59–88) | 85% (72–96) |       98% |         75% |         71% |       100% |                   0% |          95% |     19.3 KB |
| no graph `word ranking, with source` (alternative)      | 32% (15–49) | 38% (21–56) | 44% (27–61) |       43% |         63% |         22% |        25% |                  45% |          63% |     43.2 KB |

### Retrieval: 45 everyday questions, one right place is enough

| tool                                      |     in 2 KB |     in 4 KB |     in 8 KB | zod, 8 KB | click, 8 KB | cobra, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :---------------------------------------- | ----------: | ----------: | ----------: | --------: | ----------: | ----------: | --------: | -----------: | --------: | ----------: | ---------: | --------------: | ------------------------: | ----------: |
| Plexer `explore`                          | 24% (13–38) | 40% (27–53) | 82% (71–93) |       73% |         87% |         87% |       75% |          78% |      100% |         83% |        83% |             67% |                       33% |      7.2 KB |
| Plexer `ask`                              | 33% (20–47) | 38% (24–51) | 47% (31–62) |       13% |         73% |         53% |       50% |          44% |       56% |         67% |        33% |              0% |                       31% |      4.8 KB |
| Plexer 0e05d44 `explore`                  | 38% (24–53) | 38% (24–53) | 42% (29–58) |       27% |         53% |         47% |       42% |          33% |       44% |         83% |        33% |              0% |                       36% |      6.9 KB |
| Plexer 0e05d44 `ask`                      |   9% (2–18) | 27% (16–40) | 29% (16–42) |        7% |         40% |         40% |       17% |          44% |       22% |         67% |        17% |              0% |                       18% |      4.7 KB |
| codegraph `explore`                       |   9% (2–18) |  11% (2–22) |  20% (9–31) |        0% |         40% |         20% |       25% |          11% |       11% |         50% |        17% |              0% |                        7% |     17.1 KB |
| codegraph `query`                         | 27% (13–40) | 38% (24–51) | 38% (24–51) |       13% |         47% |         53% |       42% |           0% |       56% |         83% |        17% |             33% |                        0% |      5.3 KB |
| codegraph `context`                       | 22% (11–36) | 22% (11–36) | 24% (13–38) |        7% |         33% |         33% |       25% |          11% |       11% |         50% |        17% |             67% |                       16% |      4.3 KB |
| codebase-memory `search_graph`            | 27% (16–40) | 36% (22–49) | 38% (24–51) |        7% |         67% |         40% |       25% |          22% |       56% |         67% |        50% |              0% |                        0% |      5.0 KB |
| codebase-memory `search_graph, more rows` | 27% (16–40) | 36% (22–49) | 40% (27–53) |        7% |         67% |         47% |       33% |          22% |       56% |         67% |        50% |              0% |                        0% |     19.4 KB |
| no graph `word ranking`                   | 29% (18–42) | 42% (29–56) | 47% (31–60) |       27% |         53% |         60% |       50% |          44% |       78% |         67% |         0% |              0% |                        0% |     20.7 KB |
| no graph `word ranking, with source`      |   7% (0–16) |   9% (2–18) |   9% (2–18) |        0% |         27% |          0% |        8% |           0% |       11% |         33% |         0% |              0% |                        9% |     63.2 KB |

### Retrieval: requests that have nothing to do with the project

| tool                                      | named no code | under 1 KB | code files named | answer size |
| :---------------------------------------- | ------------: | ---------: | ---------------: | ----------: |
| Plexer `explore`                          |       0 of 24 |   19 of 24 |              7.3 |      2.2 KB |
| Plexer `ask`                              |       1 of 24 |   14 of 24 |              2.3 |      1.8 KB |
| Plexer 0e05d44 `explore`                  |       1 of 24 |    2 of 24 |              5.8 |      5.3 KB |
| Plexer 0e05d44 `ask`                      |       0 of 24 |    0 of 24 |              3.8 |      4.4 KB |
| codegraph `explore`                       |       0 of 24 |    0 of 24 |             10.8 |     17.8 KB |
| codegraph `query`                         |       0 of 24 |    0 of 24 |             15.3 |      5.6 KB |
| codegraph `context`                       |       0 of 24 |    0 of 24 |              3.5 |      4.0 KB |
| codebase-memory `search_graph`            |       0 of 24 |    0 of 24 |             16.9 |      4.8 KB |
| codebase-memory `search_graph, more rows` |       0 of 24 |    0 of 24 |             40.1 |     18.4 KB |
| no graph `word ranking`                   |       0 of 24 |    0 of 24 |             39.5 |     19.0 KB |
| no graph `word ranking, with source`      |       0 of 24 |    0 of 24 |             11.3 |     50.0 KB |

### Drift: 332 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: zod 27 of 502 (170 commits could not be checked), click 36 of 589 (262 commits could not be checked), cobra 13 of 239 (151 commits could not be checked), clap 40 of 442 (93 commits could not be checked), flux 16 of 180 (4 commits could not be checked) edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 469 of all 684 edits below. Half of those notes are under 545 bytes and 95% under 1832. Of the real edits that broke nothing, 50 of 142 got a note. 155 edits count neither as breaking nor as harmless, because the checker could not tell. In 233 edits the edited file has errors of its own, which can keep a checker from reading others. There, 45 files that Plexer named and the checker did not count neither as right nor as wrong. 55 warnings named files that no checker covers.

|                                          | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :--------------------------------------- | --------------------: | ---------------------: | -----------------: | ---------------------------------: | ----------: | ------------: | ------------: | -----------: | -----------: |
| Plexer's explicit warnings               |    72 of 132 (46–62%) |           84% (71–95%) |                42% |                           2 of 142 |        7/27 |         24/36 |         13/13 |        19/40 |         9/16 |
| Plexer, any file it lists                |   106 of 132 (74–88%) |           38% (32–46%) |                68% |                          34 of 142 |       13/27 |         33/36 |         13/13 |        33/40 |        14/16 |
| search for names no longer declared      |    67 of 132 (42–59%) |             8% (5–15%) |                47% |                          13 of 142 |        5/27 |         24/36 |         10/13 |        18/40 |        10/16 |
| search for names on changed declarations |    97 of 132 (66–81%) |              5% (3–8%) |                67% |                          37 of 142 |       12/27 |         31/36 |         12/13 |        28/40 |        14/16 |
| Plexer 0e05d44, explicit warnings        |    27 of 132 (14–28%) |          86% (65–100%) |                13% |                           0 of 142 |        8/27 |         10/36 |          0/13 |         8/40 |         1/16 |

### Drift: 352 generated edits

|                                          | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :--------------------------------------- | --------------------: | ---------------------: | -----------------: | ---------------------------------: | ----------: | ------------: | ------------: | -----------: | -----------: |
| Plexer's explicit warnings               |   110 of 179 (54–68%) |          95% (90–100%) |                29% |                            0 of 76 |       31/50 |         22/28 |         28/43 |        22/47 |         7/11 |
| Plexer, any file it lists                |   155 of 179 (82–91%) |           47% (40–56%) |                45% |                           24 of 76 |       38/50 |         24/28 |         38/43 |        45/47 |        10/11 |
| search for names no longer declared      |    43 of 179 (18–30%) |            13% (7–38%) |                16% |                            0 of 76 |        6/50 |          9/28 |         13/43 |        11/47 |         4/11 |
| search for names on changed declarations |   148 of 179 (77–88%) |             8% (5–14%) |                72% |                           41 of 76 |       36/50 |         21/28 |         40/43 |        40/47 |        11/11 |
| Plexer 0e05d44, explicit warnings        |    27 of 179 (10–21%) |          97% (92–100%) |                 7% |                            0 of 76 |       14/50 |          4/28 |          5/43 |         3/47 |         1/11 |

### Drift: explicit warnings by kind of edit

| edit               | zod |         click | cobra | clap |          flux |
| :----------------- | --: | ------------: | ----: | ---: | ------------: |
| rename             | 6/6 |           5/5 |   6/6 |  4/6 |           3/3 |
| remove             | 6/6 |           2/4 |   6/6 |  1/6 |           1/1 |
| hide               | 5/5 |             – |     – |  2/6 |           3/3 |
| add a parameter    | 5/6 |           4/4 |   4/5 |  3/4 |           0/1 |
| drop a parameter   | 2/3 |           6/6 |   6/6 |  4/4 | broke nothing |
| reorder parameters | 4/6 |           4/5 |   3/5 |  6/6 | broke nothing |
| retype a parameter | 0/5 |           0/2 |   0/6 |  0/2 |           0/3 |
| retype the result  | 0/4 |           0/1 |   0/5 |  0/5 | broke nothing |
| make it async      | 2/5 | broke nothing |     – |  1/6 |             – |
| rename a field     | 1/4 |           1/1 |   3/4 |  1/2 | broke nothing |

### Speed: typical time (slowest run)

| project |            tool |     first index | one question, from the shell | answer correct after an edit | question to a running server* | hook after adding a function | hook after renaming one | peak memory while indexing |
| :------ | --------------: | --------------: | ---------------------------: | ---------------------------: | ----------------------------: | ---------------------------: | ----------------------: | -------------------------: |
| zod     |          Plexer |   4.3 s (4.4 s) |              219 ms (258 ms) |                2.0 s (2.1 s) |                 28 ms (46 ms) |                67 ms (96 ms) |          63 ms (132 ms) |                     624 MB |
| zod     |  Plexer 0e05d44 |   4.9 s (5.0 s) |              358 ms (397 ms) |                1.2 s (1.3 s) |                 39 ms (76 ms) |               57 ms (120 ms) |           47 ms (85 ms) |                     588 MB |
| zod     |       codegraph |   5.6 s (6.0 s) |              484 ms (582 ms) |                1.3 s (1.5 s) |               113 ms (169 ms) |                            – |                       – |                     810 MB |
| zod     | codebase-memory |   3.3 s (3.3 s) |              527 ms (601 ms) |                never (never) |                 42 ms (79 ms) |                            – |                       – |                     214 MB |
| click   |          Plexer |   1.5 s (1.5 s) |              134 ms (147 ms) |              687 ms (709 ms) |                 13 ms (19 ms) |              103 ms (149 ms) |         105 ms (117 ms) |                     435 MB |
| click   |  Plexer 0e05d44 |   1.7 s (1.7 s) |              199 ms (230 ms) |              635 ms (644 ms) |                 20 ms (53 ms) |                64 ms (88 ms) |           65 ms (91 ms) |                     513 MB |
| click   |       codegraph |   2.1 s (2.1 s) |              338 ms (387 ms) |                1.0 s (1.1 s) |                49 ms (163 ms) |                            – |                       – |                     340 MB |
| click   | codebase-memory |   2.0 s (2.1 s) |              519 ms (544 ms) |                2.3 s (2.7 s) |                 19 ms (31 ms) |                            – |                       – |                     179 MB |
| cobra   |          Plexer | 848 ms (907 ms) |              117 ms (130 ms) |              422 ms (498 ms) |                 11 ms (20 ms) |                55 ms (74 ms) |           48 ms (62 ms) |                     443 MB |
| cobra   |  Plexer 0e05d44 |  984 ms (1.1 s) |              173 ms (186 ms) |              429 ms (458 ms) |                 20 ms (39 ms) |                43 ms (59 ms) |           38 ms (45 ms) |                     400 MB |
| cobra   |       codegraph |   1.1 s (1.2 s) |              346 ms (416 ms) |              823 ms (917 ms) |                52 ms (205 ms) |                            – |                       – |                     292 MB |
| cobra   | codebase-memory |   1.5 s (1.5 s) |              518 ms (651 ms) |                1.9 s (2.1 s) |                 16 ms (19 ms) |                            – |                       – |                     143 MB |
| clap    |          Plexer |   3.9 s (4.0 s) |              181 ms (196 ms) |                1.6 s (1.7 s) |                 21 ms (32 ms) |              518 ms (636 ms) |         506 ms (576 ms) |                     795 MB |
| clap    |  Plexer 0e05d44 |   6.4 s (6.7 s) |              288 ms (298 ms) |                1.3 s (1.3 s) |                 20 ms (50 ms) |              155 ms (236 ms) |         135 ms (189 ms) |                     727 MB |
| clap    |       codegraph |   3.9 s (3.9 s) |              396 ms (445 ms) |                1.6 s (1.6 s) |                84 ms (128 ms) |                            – |                       – |                     541 MB |
| clap    | codebase-memory |   3.0 s (3.3 s) |              518 ms (524 ms) |                3.6 s (3.7 s) |                 23 ms (54 ms) |                            – |                       – |                     222 MB |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 hooks of each kind. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** Plexer runs `explore`; its older version has only `ask` there, a shorter answer. codegraph runs `codegraph_explore` and codebase-memory `search_graph`.

## 2026-12-27, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 2473 s (all processes together: drift 2889 s, retrieval 3753 s, plain 406 s, graph 186 s, speed 650 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-27, Intel(R) Xeon(R) Processor @ 2.10GHz, 4 cores, with plexer 4.0.0, Plexer 0e05d44 (before this benchmark), codegraph 1.6.7, codebase-memory 0.13.0.

### Where Plexer loses, and where it wins

|                                                                        | Plexer |                                    best other |
| :--------------------------------------------------------------------- | -----: | --------------------------------------------: |
| Generated breaking edits that get a warning                            |    61% | 83%, search for names on changed declarations |
| Real breaking edits that get a warning                                 |    55% | 73%, search for names on changed declarations |
| Source of the code to change printed in 8 KB, request does not name it |    25% |     27%, no graph `word ranking, with source` |
| Code to change named or printed in 8 KB, request does not name it      |    72% |                  72%, no graph `word ranking` |
| Code to change named or printed in 8 KB, request names it              |    90% |                  85%, no graph `word ranking` |
| Files that use a definition                                            |    94% |                                85%, codegraph |
| Everyday questions with a right place printed in 8 KB                  |    33% |                      16%, codegraph `context` |
| Everyday questions with a right place named or printed in 8 KB         |    82% |                  47%, no graph `word ranking` |
| Files that use a definition, Luau                                      |    81% |                          13%, codebase-memory |
| Files named for real edits that really broke                           |    84% |  5%, search for names on changed declarations |
| Files named for generated edits that really broke                      |    95% |  8%, search for names on changed declarations |

### Graph: which files use a definition?

| project               |                           Plexer |                Plexer 0e05d44 |                     codegraph |                codebase-memory |                       no graph |
| :-------------------- | -------------------------------: | ----------------------------: | ----------------------------: | -----------------------------: | -----------------------------: |
| zod (typescript)      |    87% (95% right, 80% found) ±3 | 56% (91% right, 40% found) ±5 | 69% (94% right, 54% found) ±5 |  44% (80% right, 30% found) ±6 | 27% (16% right, 100% found) ±3 |
| click (python)        |   97% (100% right, 95% found) ±3 | 86% (99% right, 77% found) ±7 | 87% (99% right, 78% found) ±4 |  79% (82% right, 76% found) ±7 |  11% (6% right, 100% found) ±3 |
| httpx (python)        |    94% (99% right, 90% found) ±3 | 79% (99% right, 66% found) ±5 | 75% (99% right, 60% found) ±7 |  69% (82% right, 60% found) ±6 |  26% (15% right, 92% found) ±4 |
| cobra (go)            | 100% (100% right, 100% found) ±0 | 89% (99% right, 82% found) ±9 | 95% (99% right, 92% found) ±3 | 96% (92% right, 100% found) ±4 | 84% (72% right, 100% found) ±6 |
| gin (go)              |   98% (100% right, 97% found) ±1 | 80% (98% right, 67% found) ±5 | 97% (99% right, 96% found) ±2 |  89% (86% right, 93% found) ±3 | 41% (26% right, 100% found) ±5 |
| clap (rust)           |   89% (100% right, 80% found) ±2 | 68% (95% right, 53% found) ±6 | 86% (96% right, 78% found) ±3 |  66% (74% right, 59% found) ±5 | 20% (11% right, 100% found) ±3 |
| flux (luau)           |    81% (70% right, 98% found) ±6 | 84% (79% right, 90% found) ±5 |   3% (18% right, 2% found) ±2 |  13% (22% right, 10% found) ±4 |  10% (5% right, 100% found) ±1 |
| **mean without Luau** |                  **94%** (90–98) |               **76%** (66–85) |               **85%** (76–93) |                **74%** (59–86) |                **35%** (20–56) |

### Graph: which functions use it?

| project               |                        Plexer |              Plexer 0e05d44 |                   codegraph |            codebase-memory |                    no graph |
| :-------------------- | ----------------------------: | --------------------------: | --------------------------: | -------------------------: | --------------------------: |
| zod (typescript)      |    92% (99% right, 87% found) |  58% (96% right, 41% found) |  79% (98% right, 66% found) | 65% (73% right, 58% found) | 29% (17% right, 100% found) |
| click (python)        |   98% (100% right, 97% found) | 75% (100% right, 60% found) | 87% (100% right, 78% found) | 63% (69% right, 58% found) |   4% (2% right, 100% found) |
| httpx (python)        |   89% (100% right, 81% found) |  75% (99% right, 60% found) |  67% (99% right, 51% found) | 53% (64% right, 46% found) |  26% (16% right, 81% found) |
| cobra (go)            | 100% (100% right, 100% found) |  82% (99% right, 70% found) | 92% (100% right, 85% found) | 96% (93% right, 99% found) | 88% (78% right, 100% found) |
| gin (go)              |   99% (100% right, 99% found) |  75% (96% right, 61% found) | 90% (100% right, 81% found) | 89% (85% right, 93% found) | 48% (32% right, 100% found) |
| clap (rust)           |    94% (99% right, 89% found) |  67% (94% right, 52% found) |  82% (93% right, 73% found) | 63% (72% right, 56% found) | 18% (10% right, 100% found) |
| flux (luau)           |    88% (82% right, 95% found) |  89% (88% right, 91% found) |  23% (90% right, 13% found) |  13% (70% right, 7% found) | 37% (22% right, 100% found) |
| **mean without Luau** |               **95%** (92–98) |             **72%** (65–77) |             **83%** (75–89) |            **71%** (60–84) |             **36%** (18–59) |

### Graph: share of files found, by kind of use, without Luau

|                                                       | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :---------------------------------------------------- | -----: | -------------: | --------: | --------------: | -------: |
| calls                                                 |    81% |            66% |       74% |             46% |     100% |
| uses of types                                         |    95% |            17% |       61% |             62% |      99% |
| names defined more than once                          |    75% |            44% |       56% |             23% |     100% |
| uses of module-level values (not in the scores above) |    38% |            14% |       15% |             88% |     100% |

### Retrieval: 138 requests that do not name the code (main score)

| tool                                                    |     in 2 KB |     in 4 KB |     in 8 KB | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :------------------------------------------------------ | ----------: | ----------: | ----------: | --------: | ----------: | ----------: | ---------: | -------------------: | -----------: | ----------: |
| Plexer `explore`                                        | 22% (16–29) | 37% (29–46) | 72% (65–79) |       77% |         67% |         87% |        60% |                  25% |          72% |      7.1 KB |
| Plexer `ask` (alternative)                              | 23% (16–29) | 36% (29–44) | 42% (34–50) |       52% |         55% |         41% |        23% |                  17% |          42% |      4.5 KB |
| Plexer 0e05d44 `explore`                                | 35% (28–43) | 36% (29–44) | 41% (33–49) |       29% |         54% |         57% |        23% |                  19% |          41% |      6.3 KB |
| Plexer 0e05d44 `ask` (alternative)                      | 16% (11–23) | 24% (18–32) | 26% (19–33) |       20% |         39% |         31% |        14% |                  10% |          26% |      4.7 KB |
| codegraph `explore`                                     |  14% (9–20) | 17% (11–23) | 21% (15–27) |        5% |         32% |         44% |         3% |                  10% |          36% |     16.8 KB |
| codegraph `query` (alternative)                         | 19% (13–25) | 28% (20–35) | 31% (24–38) |       16% |         60% |         36% |        15% |                   1% |          31% |      4.5 KB |
| codegraph `context` (alternative)                       | 20% (13–26) | 21% (14–27) | 21% (14–27) |        6% |         34% |         29% |        13% |                  10% |          21% |      3.5 KB |
| codebase-memory `search_graph`                          | 20% (14–26) | 25% (18–31) | 27% (20–34) |       20% |         41% |         39% |         9% |                   0% |          27% |      4.8 KB |
| codebase-memory `search_graph, more rows` (alternative) | 20% (14–26) | 25% (18–32) | 33% (26–41) |       21% |         51% |         51% |        11% |                   0% |          44% |     16.6 KB |
| no graph `word ranking`                                 | 45% (38–52) | 59% (52–67) | 72% (65–78) |       67% |         76% |         86% |        58% |                   0% |          83% |     16.1 KB |
| no graph `word ranking, with source` (alternative)      |  14% (9–19) | 19% (14–25) | 29% (22–36) |       34% |         34% |         32% |        17% |                  27% |          45% |     42.7 KB |

### Retrieval: 22 requests that name the code (easy)

| tool                                                    |     in 2 KB |     in 4 KB |     in 8 KB | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :------------------------------------------------------ | ----------: | ----------: | ----------: | --------: | ----------: | ----------: | ---------: | -------------------: | -----------: | ----------: |
| Plexer `explore`                                        | 49% (35–64) | 74% (60–88) | 90% (81–98) |       84% |         93% |         93% |       100% |                  62% |          90% |      7.8 KB |
| Plexer `ask` (alternative)                              | 48% (33–62) | 67% (51–82) | 77% (64–91) |       79% |         84% |         60% |       100% |                  39% |          77% |      4.9 KB |
| Plexer 0e05d44 `explore`                                | 73% (57–87) | 73% (57–87) | 80% (66–93) |       72% |         91% |         89% |        25% |                  50% |          80% |      6.2 KB |
| Plexer 0e05d44 `ask` (alternative)                      | 47% (28–66) | 71% (56–87) | 74% (59–89) |       74% |         80% |         60% |       100% |                  37% |          74% |      4.8 KB |
| codegraph `explore`                                     | 43% (29–60) | 49% (34–65) | 58% (43–75) |       34% |         91% |         53% |        75% |                  31% |          80% |     17.5 KB |
| codegraph `query` (alternative)                         | 44% (28–63) | 58% (38–77) | 61% (43–78) |       27% |         89% |         80% |        75% |                   1% |          61% |      4.9 KB |
| codegraph `context` (alternative)                       | 43% (26–60) | 43% (26–60) | 44% (27–61) |       23% |         68% |         47% |        50% |                  37% |          44% |      3.8 KB |
| codebase-memory `search_graph`                          | 71% (56–84) | 74% (60–86) | 75% (62–87) |       78% |         84% |         67% |        25% |                   0% |          75% |      5.0 KB |
| codebase-memory `search_graph, more rows` (alternative) | 71% (56–84) | 75% (61–87) | 83% (73–94) |       78% |         88% |        100% |        25% |                   0% |          87% |     19.3 KB |
| no graph `word ranking`                                 | 56% (39–73) | 74% (59–88) | 85% (72–96) |       98% |         75% |         71% |       100% |                   0% |          95% |     19.3 KB |
| no graph `word ranking, with source` (alternative)      | 32% (15–49) | 38% (21–56) | 44% (27–61) |       43% |         63% |         22% |        25% |                  45% |          63% |     43.2 KB |

### Retrieval: 45 everyday questions, one right place is enough

| tool                                      |     in 2 KB |     in 4 KB |     in 8 KB | zod, 8 KB | click, 8 KB | cobra, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :---------------------------------------- | ----------: | ----------: | ----------: | --------: | ----------: | ----------: | --------: | -----------: | --------: | ----------: | ---------: | --------------: | ------------------------: | ----------: |
| Plexer `explore`                          | 24% (13–38) | 40% (27–53) | 82% (71–93) |       73% |         87% |         87% |       75% |          78% |      100% |         83% |        83% |             67% |                       33% |      7.2 KB |
| Plexer `ask`                              | 33% (20–47) | 38% (24–51) | 47% (31–62) |       13% |         73% |         53% |       50% |          44% |       56% |         67% |        33% |              0% |                       31% |      4.8 KB |
| Plexer 0e05d44 `explore`                  | 38% (24–53) | 38% (24–53) | 42% (29–58) |       27% |         53% |         47% |       42% |          33% |       44% |         83% |        33% |              0% |                       36% |      6.9 KB |
| Plexer 0e05d44 `ask`                      |   9% (2–18) | 27% (16–40) | 29% (16–42) |        7% |         40% |         40% |       17% |          44% |       22% |         67% |        17% |              0% |                       18% |      4.7 KB |
| codegraph `explore`                       |   9% (2–18) |  11% (2–22) |  20% (9–31) |        0% |         40% |         20% |       25% |          11% |       11% |         50% |        17% |              0% |                        7% |     17.1 KB |
| codegraph `query`                         | 27% (13–40) | 38% (24–51) | 38% (24–51) |       13% |         47% |         53% |       42% |           0% |       56% |         83% |        17% |             33% |                        0% |      5.3 KB |
| codegraph `context`                       | 22% (11–36) | 22% (11–36) | 24% (13–38) |        7% |         33% |         33% |       25% |          11% |       11% |         50% |        17% |             67% |                       16% |      4.3 KB |
| codebase-memory `search_graph`            | 27% (16–40) | 36% (22–49) | 38% (24–51) |        7% |         67% |         40% |       25% |          22% |       56% |         67% |        50% |              0% |                        0% |      5.0 KB |
| codebase-memory `search_graph, more rows` | 27% (16–40) | 36% (22–49) | 40% (27–53) |        7% |         67% |         47% |       33% |          22% |       56% |         67% |        50% |              0% |                        0% |     19.4 KB |
| no graph `word ranking`                   | 29% (18–42) | 42% (29–56) | 47% (31–60) |       27% |         53% |         60% |       50% |          44% |       78% |         67% |         0% |              0% |                        0% |     20.7 KB |
| no graph `word ranking, with source`      |   7% (0–16) |   9% (2–18) |   9% (2–18) |        0% |         27% |          0% |        8% |           0% |       11% |         33% |         0% |              0% |                        9% |     63.2 KB |

### Retrieval: requests that have nothing to do with the project

| tool                                      | named no code | under 1 KB | code files named | answer size |
| :---------------------------------------- | ------------: | ---------: | ---------------: | ----------: |
| Plexer `explore`                          |       0 of 24 |   19 of 24 |              7.3 |      2.2 KB |
| Plexer `ask`                              |       1 of 24 |   14 of 24 |              2.3 |      1.8 KB |
| Plexer 0e05d44 `explore`                  |       1 of 24 |    2 of 24 |              5.8 |      5.3 KB |
| Plexer 0e05d44 `ask`                      |       0 of 24 |    0 of 24 |              3.8 |      4.4 KB |
| codegraph `explore`                       |       0 of 24 |    0 of 24 |             10.8 |     17.8 KB |
| codegraph `query`                         |       0 of 24 |    0 of 24 |             15.3 |      5.6 KB |
| codegraph `context`                       |       0 of 24 |    0 of 24 |              3.5 |      4.0 KB |
| codebase-memory `search_graph`            |       0 of 24 |    0 of 24 |             16.9 |      4.8 KB |
| codebase-memory `search_graph, more rows` |       0 of 24 |    0 of 24 |             40.1 |     18.4 KB |
| no graph `word ranking`                   |       0 of 24 |    0 of 24 |             39.5 |     19.0 KB |
| no graph `word ranking, with source`      |       0 of 24 |    0 of 24 |             11.3 |     50.0 KB |

### Drift: 332 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: zod 27 of 502 (170 commits could not be checked), click 36 of 589 (262 commits could not be checked), cobra 13 of 239 (151 commits could not be checked), clap 40 of 442 (93 commits could not be checked), flux 16 of 180 (4 commits could not be checked) edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 469 of all 684 edits below. Half of those notes are under 545 bytes and 95% under 1832. Of the real edits that broke nothing, 50 of 142 got a note. 155 edits count neither as breaking nor as harmless, because the checker could not tell. In 233 edits the edited file has errors of its own, which can keep a checker from reading others. There, 45 files that Plexer named and the checker did not count neither as right nor as wrong. 55 warnings named files that no checker covers.

|                                          | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :--------------------------------------- | --------------------: | ---------------------: | -----------------: | ---------------------------------: | ----------: | ------------: | ------------: | -----------: | -----------: |
| Plexer's explicit warnings               |    72 of 132 (46–62%) |           84% (71–95%) |                42% |                           2 of 142 |        7/27 |         24/36 |         13/13 |        19/40 |         9/16 |
| Plexer, any file it lists                |   106 of 132 (74–88%) |           38% (32–46%) |                68% |                          34 of 142 |       13/27 |         33/36 |         13/13 |        33/40 |        14/16 |
| search for names no longer declared      |    67 of 132 (42–59%) |             8% (5–15%) |                47% |                          13 of 142 |        5/27 |         24/36 |         10/13 |        18/40 |        10/16 |
| search for names on changed declarations |    97 of 132 (66–81%) |              5% (3–8%) |                67% |                          37 of 142 |       12/27 |         31/36 |         12/13 |        28/40 |        14/16 |
| Plexer 0e05d44, explicit warnings        |    27 of 132 (14–28%) |          86% (65–100%) |                13% |                           0 of 142 |        8/27 |         10/36 |          0/13 |         8/40 |         1/16 |

### Drift: 352 generated edits

|                                          | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :--------------------------------------- | --------------------: | ---------------------: | -----------------: | ---------------------------------: | ----------: | ------------: | ------------: | -----------: | -----------: |
| Plexer's explicit warnings               |   110 of 179 (54–68%) |          95% (90–100%) |                29% |                            0 of 76 |       31/50 |         22/28 |         28/43 |        22/47 |         7/11 |
| Plexer, any file it lists                |   155 of 179 (82–91%) |           47% (40–56%) |                45% |                           24 of 76 |       38/50 |         24/28 |         38/43 |        45/47 |        10/11 |
| search for names no longer declared      |    43 of 179 (18–30%) |            13% (7–38%) |                16% |                            0 of 76 |        6/50 |          9/28 |         13/43 |        11/47 |         4/11 |
| search for names on changed declarations |   148 of 179 (77–88%) |             8% (5–14%) |                72% |                           41 of 76 |       36/50 |         21/28 |         40/43 |        40/47 |        11/11 |
| Plexer 0e05d44, explicit warnings        |    27 of 179 (10–21%) |          97% (92–100%) |                 7% |                            0 of 76 |       14/50 |          4/28 |          5/43 |         3/47 |         1/11 |

### Drift: explicit warnings by kind of edit

| edit               | zod |         click | cobra | clap |          flux |
| :----------------- | --: | ------------: | ----: | ---: | ------------: |
| rename             | 6/6 |           5/5 |   6/6 |  4/6 |           3/3 |
| remove             | 6/6 |           2/4 |   6/6 |  1/6 |           1/1 |
| hide               | 5/5 |             – |     – |  2/6 |           3/3 |
| add a parameter    | 5/6 |           4/4 |   4/5 |  3/4 |           0/1 |
| drop a parameter   | 2/3 |           6/6 |   6/6 |  4/4 | broke nothing |
| reorder parameters | 4/6 |           4/5 |   3/5 |  6/6 | broke nothing |
| retype a parameter | 0/5 |           0/2 |   0/6 |  0/2 |           0/3 |
| retype the result  | 0/4 |           0/1 |   0/5 |  0/5 | broke nothing |
| make it async      | 2/5 | broke nothing |     – |  1/6 |             – |
| rename a field     | 1/4 |           1/1 |   3/4 |  1/2 | broke nothing |

### Speed: typical time (slowest run)

| project |            tool |     first index | one question, from the shell | answer correct after an edit | question to a running server* | hook after adding a function | hook after an edit inside one | hook after renaming one | hook after adding one to the largest file | peak memory while indexing |
| :------ | --------------: | --------------: | ---------------------------: | ---------------------------: | ----------------------------: | ---------------------------: | ----------------------------: | ----------------------: | ----------------------------------------: | -------------------------: |
| zod     |          Plexer |   4.2 s (4.3 s) |              225 ms (238 ms) |                1.7 s (1.8 s) |                 26 ms (43 ms) |               64 ms (126 ms) |                57 ms (105 ms) |          56 ms (134 ms) |                           332 ms (436 ms) |                     598 MB |
| zod     |  Plexer 0e05d44 |   5.0 s (5.1 s) |              352 ms (389 ms) |                1.2 s (1.3 s) |                 39 ms (82 ms) |               52 ms (100 ms) |                 48 ms (92 ms) |           46 ms (57 ms) |                           259 ms (284 ms) |                     597 MB |
| zod     |       codegraph |   5.8 s (5.9 s) |              502 ms (554 ms) |                1.3 s (1.4 s) |               117 ms (168 ms) |                            – |                             – |                       – |                                         – |                     802 MB |
| zod     | codebase-memory |   3.3 s (3.4 s) |              521 ms (531 ms) |                never (never) |                 41 ms (82 ms) |                            – |                             – |                       – |                                         – |                     211 MB |
| click   |          Plexer |   1.5 s (1.5 s) |              136 ms (149 ms) |              687 ms (751 ms) |                 13 ms (18 ms) |               74 ms (100 ms) |                 53 ms (65 ms) |          82 ms (102 ms) |                           118 ms (145 ms) |                     319 MB |
| click   |  Plexer 0e05d44 |   1.7 s (1.7 s) |              212 ms (239 ms) |              693 ms (717 ms) |                 19 ms (54 ms) |               70 ms (115 ms) |                63 ms (100 ms) |           56 ms (64 ms) |                           157 ms (189 ms) |                     409 MB |
| click   |       codegraph |   2.0 s (2.1 s) |              368 ms (420 ms) |                1.1 s (1.1 s) |                46 ms (182 ms) |                            – |                             – |                       – |                                         – |                     339 MB |
| click   | codebase-memory |   2.0 s (2.0 s) |              529 ms (535 ms) |                2.4 s (2.6 s) |                 17 ms (30 ms) |                            – |                             – |                       – |                                         – |                     185 MB |
| cobra   |          Plexer | 878 ms (899 ms) |              121 ms (131 ms) |              383 ms (386 ms) |                 10 ms (21 ms) |                47 ms (74 ms) |                 41 ms (45 ms) |           44 ms (63 ms) |                             85 ms (98 ms) |                     153 MB |
| cobra   |  Plexer 0e05d44 |   1.0 s (1.1 s) |              179 ms (190 ms) |              421 ms (441 ms) |                 22 ms (40 ms) |                44 ms (64 ms) |                 40 ms (51 ms) |           38 ms (53 ms) |                             83 ms (96 ms) |                     132 MB |
| cobra   |       codegraph |   1.1 s (1.1 s) |              380 ms (407 ms) |              825 ms (846 ms) |                60 ms (253 ms) |                            – |                             – |                       – |                                         – |                     299 MB |
| cobra   | codebase-memory |   1.5 s (1.5 s) |              530 ms (534 ms) |                1.9 s (1.9 s) |                 17 ms (20 ms) |                            – |                             – |                       – |                                         – |                     144 MB |
| clap    |          Plexer |   3.9 s (4.0 s) |              193 ms (211 ms) |                1.5 s (1.6 s) |                 21 ms (32 ms) |              298 ms (380 ms) |               217 ms (277 ms) |         283 ms (328 ms) |                           344 ms (423 ms) |                     505 MB |
| clap    |  Plexer 0e05d44 |   7.0 s (7.1 s) |              306 ms (329 ms) |                1.3 s (1.3 s) |                 20 ms (50 ms) |              156 ms (221 ms) |               143 ms (185 ms) |         139 ms (180 ms) |                           211 ms (253 ms) |                     451 MB |
| clap    |       codegraph |   3.8 s (4.1 s) |              450 ms (539 ms) |                1.6 s (1.6 s) |                84 ms (274 ms) |                            – |                             – |                       – |                                         – |                     531 MB |
| clap    | codebase-memory |   3.0 s (3.0 s) |              532 ms (544 ms) |                3.6 s (3.6 s) |                 22 ms (52 ms) |                            – |                             – |                       – |                                         – |                     222 MB |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 hooks of each kind. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** Plexer runs `explore`; its older version has only `ask` there, a shorter answer. codegraph runs `codegraph_explore` and codebase-memory `search_graph`.

## 2026-12-27, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 2287 s (all processes together: drift 2691 s, retrieval 3469 s, plain 382 s, graph 173 s, speed 596 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-27, Intel(R) Xeon(R) Processor @ 2.10GHz, 4 cores, with plexer 4.0.0, Plexer 0e05d44 (before this benchmark), codegraph 1.6.7, codebase-memory 0.13.0.

### Where Plexer loses, and where it wins

|  | Plexer | best other |
| :-- | --: | --: |
| Generated breaking edits that get a warning | 61% | 83%, search for names on changed declarations |
| Real breaking edits that get a warning | 55% | 73%, search for names on changed declarations |
| Source of the code to change printed in 8 KB, request does not name it | 25% | 27%, no graph `word ranking, with source` |
| Code to change named or printed in 8 KB, request does not name it | 72% | 72%, no graph `word ranking` |
| Code to change named or printed in 8 KB, request names it | 90% | 85%, no graph `word ranking` |
| Files that use a definition | 94% | 85%, codegraph |
| Everyday questions with a right place printed in 8 KB | 33% | 16%, codegraph `context` |
| Everyday questions with a right place named or printed in 8 KB | 82% | 47%, no graph `word ranking` |
| Files that use a definition, Luau | 81% | 13%, codebase-memory |
| Files named for real edits that really broke | 84% | 5%, search for names on changed declarations |
| Files named for generated edits that really broke | 95% | 8%, search for names on changed declarations |

### Graph: which files use a definition?

| project | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :-- | --: | --: | --: | --: | --: |
| zod (typescript) | 87% (95% right, 80% found) ±3 | 56% (91% right, 40% found) ±5 | 69% (94% right, 54% found) ±5 | 44% (80% right, 30% found) ±6 | 27% (16% right, 100% found) ±3 |
| click (python) | 97% (100% right, 95% found) ±3 | 86% (99% right, 77% found) ±7 | 87% (99% right, 78% found) ±4 | 79% (82% right, 76% found) ±7 | 11% (6% right, 100% found) ±3 |
| httpx (python) | 94% (99% right, 90% found) ±3 | 79% (99% right, 66% found) ±5 | 75% (99% right, 60% found) ±7 | 69% (82% right, 60% found) ±7 | 26% (15% right, 92% found) ±4 |
| cobra (go) | 100% (100% right, 100% found) ±0 | 89% (99% right, 82% found) ±9 | 95% (99% right, 92% found) ±3 | 96% (92% right, 100% found) ±4 | 84% (72% right, 100% found) ±6 |
| gin (go) | 98% (100% right, 97% found) ±1 | 80% (98% right, 67% found) ±5 | 97% (99% right, 96% found) ±2 | 89% (86% right, 93% found) ±3 | 41% (26% right, 100% found) ±5 |
| clap (rust) | 89% (100% right, 80% found) ±2 | 68% (95% right, 53% found) ±6 | 86% (96% right, 78% found) ±3 | 66% (74% right, 59% found) ±5 | 20% (11% right, 100% found) ±3 |
| flux (luau) | 81% (70% right, 98% found) ±6 | 84% (79% right, 90% found) ±5 | 3% (18% right, 2% found) ±2 | 13% (22% right, 10% found) ±4 | 10% (5% right, 100% found) ±1 |
| **mean without Luau** | **94%** (90–98) | **76%** (66–85) | **85%** (76–93) | **74%** (59–86) | **35%** (20–56) |

### Graph: which functions use it?

| project | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :-- | --: | --: | --: | --: | --: |
| zod (typescript) | 92% (99% right, 87% found) | 58% (96% right, 41% found) | 79% (98% right, 66% found) | 65% (73% right, 58% found) | 29% (17% right, 100% found) |
| click (python) | 98% (100% right, 97% found) | 75% (100% right, 60% found) | 87% (100% right, 78% found) | 63% (69% right, 58% found) | 4% (2% right, 100% found) |
| httpx (python) | 89% (100% right, 81% found) | 75% (99% right, 60% found) | 67% (99% right, 51% found) | 53% (64% right, 46% found) | 26% (16% right, 81% found) |
| cobra (go) | 100% (100% right, 100% found) | 82% (99% right, 70% found) | 92% (100% right, 85% found) | 96% (93% right, 99% found) | 88% (78% right, 100% found) |
| gin (go) | 99% (100% right, 99% found) | 75% (96% right, 61% found) | 90% (100% right, 81% found) | 89% (85% right, 93% found) | 48% (32% right, 100% found) |
| clap (rust) | 94% (99% right, 89% found) | 67% (94% right, 52% found) | 82% (93% right, 73% found) | 63% (72% right, 56% found) | 18% (10% right, 100% found) |
| flux (luau) | 88% (82% right, 95% found) | 89% (88% right, 91% found) | 23% (90% right, 13% found) | 13% (70% right, 7% found) | 37% (22% right, 100% found) |
| **mean without Luau** | **95%** (92–98) | **72%** (65–77) | **83%** (75–89) | **71%** (60–84) | **36%** (18–59) |

### Graph: share of files found, by kind of use, without Luau

|  | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :-- | --: | --: | --: | --: | --: |
| calls | 81% | 66% | 74% | 46% | 100% |
| uses of types | 95% | 17% | 61% | 62% | 99% |
| names defined more than once | 75% | 44% | 56% | 23% | 100% |
| uses of module-level values (not in the scores above) | 38% | 14% | 15% | 88% | 100% |

### Retrieval: 138 requests that do not name the code (main score)

| tool | in 2 KB | in 4 KB | in 8 KB | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 22% (16–29) | 37% (29–46) | 72% (65–79) | 77% | 67% | 87% | 60% | 25% | 72% | 7.1 KB |
| Plexer `prompt hook` (alternative) | 45% (37–53) | 54% (46–62) | 54% (46–62) | 63% | 52% | 70% | 34% | 5% | 54% | 1.9 KB |
| Plexer 0e05d44 `explore` | 35% (28–43) | 36% (29–44) | 41% (33–49) | 29% | 54% | 57% | 23% | 19% | 41% | 6.3 KB |
| Plexer 0e05d44 `prompt hook` (alternative) | 9% (5–14) | 9% (5–14) | 9% (5–14) | 6% | 13% | 11% | 5% | 0% | 9% | 0.5 KB |
| codegraph `explore` | 14% (9–20) | 17% (11–23) | 21% (15–27) | 5% | 32% | 44% | 3% | 10% | 36% | 16.8 KB |
| codegraph `query` (alternative) | 19% (13–25) | 28% (20–35) | 31% (24–38) | 16% | 60% | 36% | 15% | 1% | 31% | 4.5 KB |
| codegraph `context` (alternative) | 20% (13–26) | 21% (14–27) | 21% (14–27) | 6% | 34% | 29% | 13% | 10% | 21% | 3.5 KB |
| codebase-memory `search_graph` | 20% (14–26) | 25% (18–31) | 27% (20–34) | 20% | 41% | 39% | 9% | 0% | 27% | 4.8 KB |
| codebase-memory `search_graph, more rows` (alternative) | 20% (14–26) | 25% (18–32) | 33% (26–41) | 21% | 51% | 51% | 11% | 0% | 44% | 16.6 KB |
| no graph `word ranking` | 45% (38–52) | 59% (52–67) | 72% (65–78) | 67% | 76% | 86% | 58% | 0% | 83% | 16.1 KB |
| no graph `word ranking, with source` (alternative) | 14% (9–19) | 19% (14–25) | 29% (22–36) | 34% | 34% | 32% | 17% | 27% | 45% | 42.7 KB |

### Retrieval: 22 requests that name the code (easy)

| tool | in 2 KB | in 4 KB | in 8 KB | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 49% (35–64) | 74% (60–88) | 90% (81–98) | 84% | 93% | 93% | 100% | 62% | 90% | 7.8 KB |
| Plexer `prompt hook` (alternative) | 72% (57–87) | 76% (59–90) | 76% (59–90) | 84% | 79% | 51% | 100% | 41% | 76% | 3.3 KB |
| Plexer 0e05d44 `explore` | 73% (57–87) | 73% (57–87) | 80% (66–93) | 72% | 91% | 89% | 25% | 50% | 80% | 6.2 KB |
| Plexer 0e05d44 `prompt hook` (alternative) | 48% (30–66) | 48% (30–66) | 48% (30–66) | 47% | 61% | 27% | 75% | 13% | 48% | 1.5 KB |
| codegraph `explore` | 43% (29–60) | 49% (34–65) | 58% (43–75) | 34% | 91% | 53% | 75% | 31% | 80% | 17.5 KB |
| codegraph `query` (alternative) | 44% (28–63) | 58% (38–77) | 61% (43–78) | 27% | 89% | 80% | 75% | 1% | 61% | 4.9 KB |
| codegraph `context` (alternative) | 43% (26–60) | 43% (26–60) | 44% (27–61) | 23% | 68% | 47% | 50% | 37% | 44% | 3.8 KB |
| codebase-memory `search_graph` | 71% (56–84) | 74% (60–86) | 75% (62–87) | 78% | 84% | 67% | 25% | 0% | 75% | 5.1 KB |
| codebase-memory `search_graph, more rows` (alternative) | 71% (56–84) | 75% (61–87) | 83% (73–94) | 78% | 88% | 100% | 25% | 0% | 87% | 19.3 KB |
| no graph `word ranking` | 56% (39–73) | 74% (59–88) | 85% (72–96) | 98% | 75% | 71% | 100% | 0% | 95% | 19.3 KB |
| no graph `word ranking, with source` (alternative) | 32% (15–49) | 38% (21–56) | 44% (27–61) | 43% | 63% | 22% | 25% | 45% | 63% | 43.2 KB |

### Retrieval: 45 everyday questions, one right place is enough

| tool | in 2 KB | in 4 KB | in 8 KB | zod, 8 KB | click, 8 KB | cobra, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 24% (13–38) | 40% (27–53) | 82% (71–93) | 73% | 87% | 87% | 75% | 78% | 100% | 83% | 83% | 67% | 33% | 7.2 KB |
| Plexer `prompt hook` | 56% (42–69) | 58% (44–71) | 58% (44–71) | 33% | 73% | 67% | 42% | 78% | 78% | 67% | 50% | 0% | 0% | 1.7 KB |
| Plexer 0e05d44 `explore` | 38% (24–53) | 38% (24–53) | 42% (29–58) | 27% | 53% | 47% | 42% | 33% | 44% | 83% | 33% | 0% | 36% | 6.9 KB |
| Plexer 0e05d44 `prompt hook` | 11% (2–20) | 11% (2–20) | 11% (2–20) | 0% | 20% | 13% | 8% | 0% | 11% | 33% | 17% | 0% | 2% | 1.2 KB |
| codegraph `explore` | 9% (2–18) | 11% (2–22) | 20% (9–31) | 0% | 40% | 20% | 25% | 11% | 11% | 50% | 17% | 0% | 7% | 17.1 KB |
| codegraph `query` | 27% (13–40) | 38% (24–51) | 38% (24–51) | 13% | 47% | 53% | 42% | 0% | 56% | 83% | 17% | 33% | 0% | 5.3 KB |
| codegraph `context` | 22% (11–36) | 22% (11–36) | 24% (13–38) | 7% | 33% | 33% | 25% | 11% | 11% | 50% | 17% | 67% | 16% | 4.3 KB |
| codebase-memory `search_graph` | 27% (16–40) | 36% (22–49) | 38% (24–51) | 7% | 67% | 40% | 25% | 22% | 56% | 67% | 50% | 0% | 0% | 5.0 KB |
| codebase-memory `search_graph, more rows` | 27% (16–40) | 36% (22–49) | 40% (27–53) | 7% | 67% | 47% | 33% | 22% | 56% | 67% | 50% | 0% | 0% | 19.4 KB |
| no graph `word ranking` | 29% (18–42) | 42% (29–56) | 47% (31–60) | 27% | 53% | 60% | 50% | 44% | 78% | 67% | 0% | 0% | 0% | 20.7 KB |
| no graph `word ranking, with source` | 7% (0–16) | 9% (2–18) | 9% (2–18) | 0% | 27% | 0% | 8% | 0% | 11% | 33% | 0% | 0% | 9% | 63.2 KB |

### Retrieval: requests that have nothing to do with the project

| tool | named no code | under 1 KB | code files named | answer size |
| :-- | --: | --: | --: | --: |
| Plexer `explore` | 0 of 24 | 19 of 24 | 7.3 | 2.2 KB |
| Plexer `prompt hook` | 19 of 24 | 19 of 24 | 2.0 | 0.4 KB |
| Plexer 0e05d44 `explore` | 1 of 24 | 2 of 24 | 5.8 | 5.3 KB |
| Plexer 0e05d44 `prompt hook` | 17 of 24 | 22 of 24 | 0.9 | 0.2 KB |
| codegraph `explore` | 0 of 24 | 0 of 24 | 10.8 | 17.8 KB |
| codegraph `query` | 0 of 24 | 0 of 24 | 15.3 | 5.6 KB |
| codegraph `context` | 0 of 24 | 0 of 24 | 3.5 | 4.0 KB |
| codebase-memory `search_graph` | 0 of 24 | 0 of 24 | 17.0 | 4.8 KB |
| codebase-memory `search_graph, more rows` | 0 of 24 | 0 of 24 | 40.1 | 18.4 KB |
| no graph `word ranking` | 0 of 24 | 0 of 24 | 39.5 | 19.0 KB |
| no graph `word ranking, with source` | 0 of 24 | 0 of 24 | 11.3 | 50.0 KB |

### Drift: 332 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: zod 27 of 502 (170 commits could not be checked), click 36 of 589 (262 commits could not be checked), cobra 13 of 239 (151 commits could not be checked), clap 40 of 442 (93 commits could not be checked), flux 16 of 180 (4 commits could not be checked) edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 467 of all 684 edits below. Half of those notes are under 525 bytes and 95% under 1695. Of the real edits that broke nothing, 48 of 142 got a note. 155 edits count neither as breaking nor as harmless, because the checker could not tell. In 233 edits the edited file has errors of its own, which can keep a checker from reading others. There, 45 files that Plexer named and the checker did not count neither as right nor as wrong. 55 warnings named files that no checker covers.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 72 of 132 (46–62%) | 84% (71–95%) | 42% | 2 of 142 | 7/27 | 24/36 | 13/13 | 19/40 | 9/16 |
| Plexer, any file it lists | 106 of 132 (74–88%) | 38% (32–46%) | 68% | 32 of 142 | 13/27 | 33/36 | 13/13 | 33/40 | 14/16 |
| search for names no longer declared | 67 of 132 (42–59%) | 8% (5–15%) | 47% | 13 of 142 | 5/27 | 24/36 | 10/13 | 18/40 | 10/16 |
| search for names on changed declarations | 97 of 132 (66–81%) | 5% (3–8%) | 67% | 37 of 142 | 12/27 | 31/36 | 12/13 | 28/40 | 14/16 |
| Plexer 0e05d44, explicit warnings | 27 of 132 (14–28%) | 86% (65–100%) | 13% | 0 of 142 | 8/27 | 10/36 | 0/13 | 8/40 | 1/16 |

### Drift: 352 generated edits

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 110 of 179 (54–68%) | 95% (90–100%) | 29% | 0 of 76 | 31/50 | 22/28 | 28/43 | 22/47 | 7/11 |
| Plexer, any file it lists | 154 of 179 (81–91%) | 48% (41–56%) | 45% | 24 of 76 | 38/50 | 24/28 | 38/43 | 44/47 | 10/11 |
| search for names no longer declared | 43 of 179 (18–30%) | 13% (7–38%) | 16% | 0 of 76 | 6/50 | 9/28 | 13/43 | 11/47 | 4/11 |
| search for names on changed declarations | 148 of 179 (77–88%) | 8% (5–14%) | 72% | 41 of 76 | 36/50 | 21/28 | 40/43 | 40/47 | 11/11 |
| Plexer 0e05d44, explicit warnings | 27 of 179 (10–21%) | 97% (92–100%) | 7% | 0 of 76 | 14/50 | 4/28 | 5/43 | 3/47 | 1/11 |

### Drift: explicit warnings by kind of edit

| edit | zod | click | cobra | clap | flux |
| :-- | --: | --: | --: | --: | --: |
| rename | 6/6 | 5/5 | 6/6 | 4/6 | 3/3 |
| remove | 6/6 | 2/4 | 6/6 | 1/6 | 1/1 |
| hide | 5/5 | – | – | 2/6 | 3/3 |
| add a parameter | 5/6 | 4/4 | 4/5 | 3/4 | 0/1 |
| drop a parameter | 2/3 | 6/6 | 6/6 | 4/4 | broke nothing |
| reorder parameters | 4/6 | 4/5 | 3/5 | 6/6 | broke nothing |
| retype a parameter | 0/5 | 0/2 | 0/6 | 0/2 | 0/3 |
| retype the result | 0/4 | 0/1 | 0/5 | 0/5 | broke nothing |
| make it async | 2/5 | broke nothing | – | 1/6 | – |
| rename a field | 1/4 | 1/1 | 3/4 | 1/2 | broke nothing |

### Speed: typical time (slowest run)

| project | tool | first index | one question, from the shell | answer correct after an edit | question to a running server* | hook after adding a function | hook after an edit inside one | hook after renaming one | hook after adding one to the largest file | peak memory while indexing |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 3.7 s (3.8 s) | 212 ms (233 ms) | 1.5 s (1.6 s) | 26 ms (45 ms) | 66 ms (109 ms) | 42 ms (103 ms) | 63 ms (136 ms) | 294 ms (378 ms) | 608 MB |
| zod | Plexer 0e05d44 | 4.6 s (4.7 s) | 337 ms (361 ms) | 1.1 s (1.2 s) | 41 ms (71 ms) | 47 ms (84 ms) | 43 ms (86 ms) | 42 ms (94 ms) | 234 ms (272 ms) | 609 MB |
| zod | codegraph | 5.3 s (5.5 s) | 482 ms (545 ms) | 1.2 s (1.3 s) | 104 ms (166 ms) | – | – | – | – | 812 MB |
| zod | codebase-memory | 3.0 s (3.0 s) | 512 ms (525 ms) | never (never) | 40 ms (76 ms) | – | – | – | – | 213 MB |
| click | Plexer | 1.3 s (1.3 s) | 119 ms (129 ms) | 560 ms (579 ms) | 17 ms (20 ms) | 70 ms (103 ms) | 48 ms (64 ms) | 185 ms (218 ms) | 107 ms (150 ms) | 320 MB |
| click | Plexer 0e05d44 | 1.6 s (1.7 s) | 190 ms (217 ms) | 592 ms (618 ms) | 18 ms (50 ms) | 60 ms (79 ms) | 55 ms (84 ms) | 50 ms (59 ms) | 141 ms (151 ms) | 413 MB |
| click | codegraph | 1.9 s (2.0 s) | 338 ms (397 ms) | 965 ms (969 ms) | 42 ms (167 ms) | – | – | – | – | 341 MB |
| click | codebase-memory | 1.8 s (1.8 s) | 504 ms (506 ms) | 2.3 s (2.3 s) | 17 ms (28 ms) | – | – | – | – | 176 MB |
| cobra | Plexer | 785 ms (827 ms) | 107 ms (121 ms) | 340 ms (357 ms) | 11 ms (20 ms) | 42 ms (66 ms) | 34 ms (40 ms) | 37 ms (46 ms) | 75 ms (90 ms) | 152 MB |
| cobra | Plexer 0e05d44 | 910 ms (922 ms) | 163 ms (188 ms) | 381 ms (381 ms) | 18 ms (37 ms) | 40 ms (53 ms) | 35 ms (44 ms) | 33 ms (38 ms) | 72 ms (84 ms) | 130 MB |
| cobra | codegraph | 971 ms (999 ms) | 346 ms (386 ms) | 751 ms (763 ms) | 49 ms (210 ms) | – | – | – | – | 303 MB |
| cobra | codebase-memory | 1.5 s (1.5 s) | 505 ms (515 ms) | 1.8 s (1.8 s) | 16 ms (19 ms) | – | – | – | – | 143 MB |
| clap | Plexer | 3.4 s (3.5 s) | 170 ms (185 ms) | 1.4 s (1.4 s) | 21 ms (32 ms) | 248 ms (316 ms) | 175 ms (220 ms) | 242 ms (294 ms) | 306 ms (391 ms) | 500 MB |
| clap | Plexer 0e05d44 | 6.0 s (6.1 s) | 267 ms (298 ms) | 1.2 s (1.2 s) | 17 ms (44 ms) | 129 ms (170 ms) | 121 ms (158 ms) | 125 ms (137 ms) | 184 ms (203 ms) | 461 MB |
| clap | codegraph | 3.4 s (3.5 s) | 398 ms (442 ms) | 1.4 s (1.5 s) | 81 ms (272 ms) | – | – | – | – | 536 MB |
| clap | codebase-memory | 2.8 s (3.0 s) | 502 ms (505 ms) | 3.3 s (3.4 s) | 21 ms (49 ms) | – | – | – | – | 217 MB |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 hooks of each kind. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** Plexer runs `explore`; its older version has only `ask` there, a shorter answer. codegraph runs `codegraph_explore` and codebase-memory `search_graph`.

## 2026-12-27, live suite: zod, click, cobra, clap

108 Claude Code sessions, 36 of them with Plexer. Results are in [RESULTS.md](RESULTS.md#live-whole-tasks-with-claude-code). We read cost, calls and hook answers of all sessions, the commands that might have looked outside, and all commands of clap 1ca55413 and 3604b131, where Plexer cost more. Plexer did not change. What we learned about edits made by scripts comes from these projects, so a later live run needs other tasks.

## 2026-12-27, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 845 s (all processes together: drift 3330 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-27, Intel(R) Xeon(R) Processor @ 2.60GHz, 4 cores, with plexer 4.0.0.

### Drift: 332 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: zod 27 of 502 (170 commits could not be checked), click 36 of 589 (262 commits could not be checked), cobra 13 of 239 (151 commits could not be checked), clap 40 of 442 (93 commits could not be checked), flux 16 of 180 (4 commits could not be checked) edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 467 of all 684 edits below. Half of those notes are under 525 bytes and 95% under 1695. Of the real edits that broke nothing, 48 of 142 got a note. 155 edits count neither as breaking nor as harmless, because the checker could not tell. In 233 edits the edited file has errors of its own, which can keep a checker from reading others. There, 45 files that Plexer named and the checker did not count neither as right nor as wrong. 55 warnings named files that no checker covers.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 72 of 132 (46–62%) | 84% (71–95%) | 42% | 2 of 142 | 7/27 | 24/36 | 13/13 | 19/40 | 9/16 |
| Plexer, any file it lists | 106 of 132 (74–88%) | 38% (32–46%) | 68% | 32 of 142 | 13/27 | 33/36 | 13/13 | 33/40 | 14/16 |
| search for names no longer declared | 67 of 132 (42–59%) | 8% (5–15%) | 47% | 13 of 142 | 5/27 | 24/36 | 10/13 | 18/40 | 10/16 |
| search for names on changed declarations | 97 of 132 (66–81%) | 5% (3–8%) | 67% | 37 of 142 | 12/27 | 31/36 | 12/13 | 28/40 | 14/16 |

### Drift: 352 generated edits

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 110 of 179 (54–68%) | 95% (90–100%) | 29% | 0 of 76 | 31/50 | 22/28 | 28/43 | 22/47 | 7/11 |
| Plexer, any file it lists | 154 of 179 (81–91%) | 48% (41–56%) | 45% | 24 of 76 | 38/50 | 24/28 | 38/43 | 44/47 | 10/11 |
| search for names no longer declared | 43 of 179 (18–30%) | 13% (7–38%) | 16% | 0 of 76 | 6/50 | 9/28 | 13/43 | 11/47 | 4/11 |
| search for names on changed declarations | 148 of 179 (77–88%) | 8% (5–14%) | 72% | 41 of 76 | 36/50 | 21/28 | 40/43 | 40/47 | 11/11 |

### Drift: the same edits by a script in the shell

Plexer's explicit warnings. "And tests" means that the command ran on until Plexer had read the new code.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| real, by the edit tool | 72 of 132 (46–62%) | 84% (71–95%) | 42% | 2 of 142 | 7/27 | 24/36 | 13/13 | 19/40 | 9/16 |
| real, by a script | 61 of 132 (37–54%) | 100% (100–100%) | 33% | 0 of 142 | 7/27 | 22/36 | 13/13 | 18/40 | 1/16 |
| real, by a script and tests | 57 of 132 (34–51%) | 98% (94–100%) | 31% | 0 of 142 | 7/27 | 22/36 | 13/13 | 14/40 | 1/16 |
| generated, by the edit tool | 110 of 179 (54–68%) | 95% (90–100%) | 29% | 0 of 76 | 31/50 | 22/28 | 28/43 | 22/47 | 7/11 |
| generated, by a script | 110 of 179 (54–68%) | 95% (90–100%) | 29% | 0 of 76 | 31/50 | 22/28 | 28/43 | 22/47 | 7/11 |
| generated, by a script and tests | 109 of 179 (53–67%) | 95% (90–100%) | 28% | 0 of 76 | 30/50 | 22/28 | 28/43 | 22/47 | 7/11 |

### Drift: explicit warnings by kind of edit

| edit | zod | click | cobra | clap | flux |
| :-- | --: | --: | --: | --: | --: |
| rename | 6/6 | 5/5 | 6/6 | 4/6 | 3/3 |
| remove | 6/6 | 2/4 | 6/6 | 1/6 | 1/1 |
| hide | 5/5 | – | – | 2/6 | 3/3 |
| add a parameter | 5/6 | 4/4 | 4/5 | 3/4 | 0/1 |
| drop a parameter | 2/3 | 6/6 | 6/6 | 4/4 | broke nothing |
| reorder parameters | 4/6 | 4/5 | 3/5 | 6/6 | broke nothing |
| retype a parameter | 0/5 | 0/2 | 0/6 | 0/2 | 0/3 |
| retype the result | 0/4 | 0/1 | 0/5 | 0/5 | broke nothing |
| make it async | 2/5 | broke nothing | – | 1/6 | – |
| rename a field | 1/4 | 1/1 | 3/4 | 1/2 | broke nothing |

## 2026-12-28, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 3514 s (all processes together: drift 5448 s, retrieval 3930 s, plain 586 s, graph 237 s, speed 917 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-28, AMD Ryzen 7 5800X 8-Core Processor, 4 cores, with plexer 4.0.0, Plexer 0e05d44 (before this benchmark), codegraph 1.6.7, codebase-memory 0.13.0.

### Where Plexer loses, and where it wins

|  | Plexer | best other |
| :-- | --: | --: |
| Real breaking edits that get a warning | 52% | 73%, search for names on changed declarations |
| Code to change named or printed in 4 KB, request does not name it | 45% | 59%, no graph `word ranking` |
| Generated breaking edits that get a warning | 74% | 83%, search for names on changed declarations |
| Module-level values (file-level F1) | 84% | 92%, codebase-memory |
| Code to change named or printed in 2 KB, request does not name it | 43% | 45%, no graph `word ranking` |
| Code to change named or printed in 8 KB, request does not name it | 71% | 72%, no graph `word ranking` |
| Code-ready (>=50% source) in 8 KB, request does not name it | 28% | 27%, no graph `word ranking, with source` |
| Code-ready (>=50% source) in 2 KB, request does not name it | 13% | 10%, no graph `word ranking, with source` |
| Source of the code to change printed in 8 KB, request does not name it | 29% | 27%, no graph `word ranking, with source` |
| Code to change named or printed in 4 KB, request names it | 81% | 76%, codebase-memory `search_graph, more rows` |
| Everyday questions with a right place named or printed in 4 KB | 49% | 42%, no graph `word ranking` |
| Code to change named or printed in 2 KB, request names it | 79% | 72%, codebase-memory `search_graph` |
| Code-ready (>=50% source) in 4 KB, request does not name it | 24% | 17%, no graph `word ranking, with source` |
| Code to change named or printed in 8 KB, request names it | 92% | 85%, no graph `word ranking` |
| Files that use a definition | 94% | 83%, codegraph |
| All definitions including module-level values (file-level F1) | 93% | 78%, codegraph |
| Everyday questions with a right place named or printed in 2 KB | 49% | 29%, no graph `word ranking` |
| Everyday questions with a right place named or printed in 8 KB | 71% | 47%, no graph `word ranking` |
| Everyday questions with a right place printed in 8 KB | 40% | 16%, codegraph `context` |
| Unrelated requests that named no code | 79% | 42%, codegraph `prompt hook` |
| Files that use a definition, Luau | 81% | 13%, codebase-memory |
| Files named for generated edits that really broke | 96% | 8%, search for names on changed declarations |
| Files named for real edits that really broke | 100% | 5%, search for names on changed declarations |

### Graph: which files use a definition?

| project | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :-- | --: | --: | --: | --: | --: |
| zod (typescript) | 86% (95% right, 79% found) ±3 | 56% (91% right, 40% found) ±5 | 68% (94% right, 53% found) ±5 | 44% (80% right, 30% found) ±6 | 27% (16% right, 100% found) ±3 |
| click (python) | 97% (100% right, 95% found) ±3 | 86% (99% right, 77% found) ±7 | 85% (99% right, 74% found) ±4 | 74% (80% right, 69% found) ±8 | 11% (6% right, 100% found) ±3 |
| httpx (python) | 94% (99% right, 90% found) ±3 | 79% (99% right, 66% found) ±5 | 71% (99% right, 55% found) ±7 | 60% (76% right, 49% found) ±6 | 26% (15% right, 92% found) ±4 |
| cobra (go) | 100% (100% right, 100% found) ±0 | 89% (99% right, 82% found) ±9 | 95% (99% right, 92% found) ±3 | 96% (92% right, 100% found) ±4 | 84% (72% right, 100% found) ±6 |
| gin (go) | 98% (100% right, 97% found) ±1 | 80% (98% right, 67% found) ±5 | 97% (99% right, 96% found) ±2 | 89% (86% right, 93% found) ±3 | 41% (26% right, 100% found) ±5 |
| clap (rust) | 89% (100% right, 80% found) ±2 | 68% (95% right, 53% found) ±6 | 83% (96% right, 74% found) ±3 | 65% (73% right, 58% found) ±5 | 20% (11% right, 100% found) ±3 |
| flux (luau) | 81% (70% right, 98% found) ±6 | 84% (79% right, 90% found) ±5 | 3% (18% right, 2% found) ±2 | 13% (22% right, 10% found) ±4 | 10% (5% right, 100% found) ±1 |
| **mean without Luau** | **94%** (93–95) | **76%** (74–79) | **83%** (81–85) | **71%** (69–74) | **35%** (33–36) |

### Graph: which functions use it?

| project | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :-- | --: | --: | --: | --: | --: |
| zod (typescript) | 92% (99% right, 87% found) | 58% (96% right, 41% found) | 79% (98% right, 66% found) | 65% (73% right, 58% found) | 29% (17% right, 100% found) |
| click (python) | 98% (100% right, 97% found) | 75% (100% right, 60% found) | 87% (100% right, 78% found) | 63% (69% right, 58% found) | 4% (2% right, 100% found) |
| httpx (python) | 89% (100% right, 81% found) | 75% (99% right, 60% found) | 67% (99% right, 51% found) | 53% (64% right, 46% found) | 26% (16% right, 81% found) |
| cobra (go) | 100% (100% right, 100% found) | 82% (99% right, 70% found) | 92% (100% right, 85% found) | 96% (93% right, 99% found) | 88% (78% right, 100% found) |
| gin (go) | 99% (100% right, 99% found) | 75% (96% right, 61% found) | 90% (100% right, 81% found) | 89% (85% right, 93% found) | 48% (32% right, 100% found) |
| clap (rust) | 94% (99% right, 89% found) | 67% (94% right, 52% found) | 82% (93% right, 73% found) | 63% (72% right, 56% found) | 18% (10% right, 100% found) |
| flux (luau) | 88% (82% right, 95% found) | 89% (88% right, 91% found) | 23% (90% right, 13% found) | 13% (70% right, 7% found) | 37% (22% right, 100% found) |
| **mean without Luau** | **95%** (94–97) | **72%** (67–76) | **83%** (80–86) | **71%** (68–74) | **36%** (34–38) |

### Graph: module-level values (file-level F1)

| project | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :-- | --: | --: | --: | --: | --: |
| zod (typescript) | 32% (48% right, 24% found) | 29% (99% right, 17% found) | 15% (29% right, 10% found) | 88% (87% right, 88% found) | 18% (10% right, 100% found) |
| click (python) | 100% (100% right, 100% found) | 77% (100% right, 63% found) | 48% (100% right, 31% found) | 100% (100% right, 100% found) | 41% (25% right, 100% found) |
| httpx (python) | 98% (100% right, 96% found) | 26% (100% right, 15% found) | 0% (– right, 0% found) | 91% (83% right, 100% found) | 22% (12% right, 100% found) |
| cobra (go) | 100% (100% right, 100% found) | 0% (– right, 0% found) | 2% (100% right, 1% found) | 100% (100% right, 100% found) | 99% (97% right, 100% found) |
| gin (go) | 100% (100% right, 99% found) | 0% (– right, 0% found) | 2% (100% right, 1% found) | 84% (99% right, 73% found) | 70% (53% right, 100% found) |
| clap (rust) | 75% (100% right, 60% found) | 18% (100% right, 10% found) | 0% (– right, 0% found) | 89% (100% right, 80% found) | 31% (18% right, 100% found) |
| flux (luau) | 43% (29% right, 79% found) | 0% (0% right, 0% found) | 0% (0% right, 0% found) | 0% (– right, 0% found) | 0% (0% right, 98% found) |
| **mean without Luau** | **84%** (78–89) | **25%** (12–34) | **11%** (4–19) | **92%** (89–96) | **47%** (40–53) |

### Graph: all definitions including module-level values (file-level F1)

| project | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :-- | --: | --: | --: | --: | --: |
| zod (typescript) | 79% (91% right, 70% found) | 52% (91% right, 37% found) | 61% (87% right, 47% found) | 53% (82% right, 39% found) | 25% (14% right, 100% found) |
| click (python) | 97% (100% right, 95% found) | 86% (99% right, 76% found) | 84% (99% right, 73% found) | 75% (81% right, 70% found) | 11% (6% right, 100% found) |
| httpx (python) | 95% (99% right, 91% found) | 76% (99% right, 62% found) | 67% (99% right, 51% found) | 63% (77% right, 54% found) | 25% (15% right, 93% found) |
| cobra (go) | 100% (100% right, 100% found) | 78% (99% right, 65% found) | 84% (99% right, 73% found) | 97% (94% right, 100% found) | 87% (76% right, 100% found) |
| gin (go) | 99% (100% right, 97% found) | 71% (98% right, 56% found) | 89% (99% right, 80% found) | 89% (88% right, 90% found) | 44% (28% right, 100% found) |
| clap (rust) | 89% (100% right, 80% found) | 68% (95% right, 53% found) | 83% (96% right, 73% found) | 65% (73% right, 59% found) | 20% (11% right, 100% found) |
| flux (luau) | 74% (60% right, 95% found) | 78% (79% right, 78% found) | 3% (18% right, 2% found) | 12% (22% right, 8% found) | 1% (1% right, 100% found) |
| **mean without Luau** | **93%** (92–94) | **72%** (69–74) | **78%** (76–80) | **74%** (71–76) | **35%** (34–37) |

### Graph: share of files found, by kind of use, without Luau

|  | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :-- | --: | --: | --: | --: | --: |
| calls | 81% | 66% | 74% | 45% | 100% |
| uses of types | 93% | 17% | 54% | 58% | 99% |
| names defined more than once | 74% | 44% | 56% | 23% | 100% |
| uses of module-level values | 41% | 14% | 8% | 88% | 100% |

### Retrieval: 138 requests that do not name the code (main score)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 43% (35–51) | 45% (37–54) | 71% (63–78) | 13% / 24% / 28% | 78% | 71% | 78% | 58% | 29% | 71% | 7.1 KB |
| Plexer `prompt hook` (alternative) | 48% (39–55) | 55% (46–63) | 55% (46–63) | 5% / 6% / 6% | 61% | 52% | 69% | 40% | 7% | 55% | 1.5 KB |
| Plexer 0e05d44 `explore` | 35% (28–43) | 36% (29–44) | 41% (33–49) | 5% / 10% / 15% | 29% | 54% | 57% | 23% | 19% | 41% | 6.3 KB |
| Plexer 0e05d44 `prompt hook` (alternative) | 8% (4–13) | 8% (4–13) | 8% (4–13) | 0% / 0% / 0% | 4% | 13% | 11% | 5% | 0% | 8% | 0.5 KB |
| codegraph `explore` | 14% (9–20) | 17% (11–23) | 21% (15–27) | 1% / 4% / 9% | 5% | 32% | 44% | 3% | 10% | 36% | 16.8 KB |
| codegraph `prompt hook` (alternative) | 6% (3–10) | 7% (3–11) | 7% (4–11) | 0% / 1% / 2% | 5% | 11% | 13% | 1% | 2% | 7% | 3.5 KB |
| codegraph `query` (alternative) | 19% (13–25) | 28% (20–35) | 31% (24–38) | 0% / 0% / 0% | 16% | 60% | 36% | 15% | 1% | 31% | 4.5 KB |
| codegraph `context` (alternative) | 20% (13–26) | 21% (14–27) | 21% (14–27) | 5% / 8% / 9% | 6% | 34% | 29% | 13% | 10% | 21% | 3.5 KB |
| codebase-memory `search_graph` | 20% (14–26) | 24% (17–31) | 26% (20–33) | 0% / 0% / 0% | 20% | 41% | 37% | 9% | 0% | 26% | 4.8 KB |
| codebase-memory `search_graph, more rows` (alternative) | 20% (14–26) | 25% (18–32) | 33% (26–41) | 0% / 0% / 0% | 21% | 51% | 51% | 11% | 0% | 44% | 16.5 KB |
| no graph `word ranking` | 45% (38–52) | 59% (52–67) | 72% (65–78) | 0% / 0% / 0% | 67% | 76% | 86% | 58% | 0% | 83% | 16.1 KB |
| no graph `word ranking, with source` (alternative) | 14% (9–19) | 19% (14–25) | 29% (22–36) | 10% / 17% / 27% | 34% | 34% | 32% | 17% | 27% | 45% | 42.7 KB |

### Retrieval: 22 requests that name the code (easy)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 79% (66–91) | 81% (68–93) | 92% (86–98) | 43% / 64% / 66% | 90% | 96% | 93% | 75% | 68% | 92% | 7.8 KB |
| Plexer `prompt hook` (alternative) | 73% (59–87) | 79% (64–91) | 79% (64–91) | 39% / 45% / 45% | 84% | 93% | 51% | 75% | 44% | 79% | 2.9 KB |
| Plexer 0e05d44 `explore` | 73% (57–87) | 73% (57–87) | 80% (66–93) | 21% / 36% / 43% | 72% | 91% | 89% | 25% | 50% | 80% | 6.2 KB |
| Plexer 0e05d44 `prompt hook` (alternative) | 48% (30–66) | 48% (30–66) | 48% (30–66) | 13% / 13% / 13% | 47% | 61% | 27% | 75% | 13% | 48% | 1.4 KB |
| codegraph `explore` | 43% (29–60) | 49% (34–65) | 58% (43–75) | 1% / 6% / 32% | 34% | 91% | 53% | 75% | 31% | 80% | 17.5 KB |
| codegraph `prompt hook` (alternative) | 35% (20–53) | 42% (27–59) | 48% (33–67) | 1% / 6% / 31% | 34% | 91% | 10% | 75% | 29% | 51% | 7.1 KB |
| codegraph `query` (alternative) | 44% (28–63) | 58% (38–77) | 61% (43–78) | 0% / 0% / 0% | 27% | 89% | 80% | 75% | 1% | 61% | 4.9 KB |
| codegraph `context` (alternative) | 43% (26–60) | 43% (26–60) | 44% (27–61) | 22% / 36% / 36% | 23% | 68% | 47% | 50% | 37% | 44% | 3.8 KB |
| codebase-memory `search_graph` | 72% (58–85) | 76% (61–88) | 76% (63–89) | 0% / 0% / 0% | 78% | 84% | 73% | 25% | 0% | 76% | 5.0 KB |
| codebase-memory `search_graph, more rows` (alternative) | 72% (58–85) | 76% (62–88) | 83% (73–94) | 0% / 0% / 0% | 78% | 88% | 100% | 25% | 0% | 87% | 19.2 KB |
| no graph `word ranking` | 56% (39–73) | 74% (59–88) | 85% (72–96) | 0% / 0% / 0% | 98% | 75% | 71% | 100% | 0% | 95% | 19.3 KB |
| no graph `word ranking, with source` (alternative) | 32% (15–49) | 38% (21–56) | 44% (27–61) | 29% / 42% / 45% | 43% | 63% | 22% | 25% | 45% | 63% | 43.2 KB |

### Retrieval: 45 everyday questions, one right place is enough

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 49% (33–62) | 49% (33–62) | 71% (58–84) | 20% / 36% / 40% | 67% | 80% | 67% | 58% | 67% | 100% | 67% | 83% | 33% | 40% | 7.1 KB |
| Plexer `prompt hook` | 60% (44–76) | 60% (44–76) | 60% (44–76) | 0% / 0% / 0% | 53% | 73% | 53% | 50% | 78% | 78% | 67% | 50% | 0% | 0% | 1.0 KB |
| Plexer 0e05d44 `explore` | 38% (24–53) | 38% (24–53) | 42% (29–58) | 22% / 27% / 36% | 27% | 53% | 47% | 42% | 33% | 44% | 83% | 33% | 0% | 36% | 6.9 KB |
| Plexer 0e05d44 `prompt hook` | 11% (2–20) | 11% (2–20) | 11% (2–20) | 0% / 2% / 2% | 0% | 20% | 13% | 8% | 0% | 11% | 33% | 17% | 0% | 2% | 1.2 KB |
| codegraph `explore` | 9% (2–18) | 11% (2–22) | 20% (9–31) | 0% / 4% / 7% | 0% | 40% | 20% | 25% | 11% | 11% | 50% | 17% | 0% | 7% | 17.1 KB |
| codegraph `prompt hook` | 9% (2–18) | 11% (2–20) | 13% (4–24) | 0% / 4% / 7% | 0% | 27% | 13% | 8% | 11% | 11% | 50% | 0% | 0% | 7% | 3.6 KB |
| codegraph `query` | 27% (13–40) | 38% (24–51) | 38% (24–51) | 0% / 0% / 0% | 13% | 47% | 53% | 42% | 0% | 56% | 83% | 17% | 33% | 0% | 5.3 KB |
| codegraph `context` | 22% (11–36) | 22% (11–36) | 24% (13–38) | 11% / 16% / 16% | 7% | 33% | 33% | 25% | 11% | 11% | 50% | 17% | 67% | 16% | 4.3 KB |
| codebase-memory `search_graph` | 27% (16–40) | 36% (22–49) | 38% (24–51) | 0% / 0% / 0% | 7% | 67% | 40% | 25% | 22% | 56% | 67% | 50% | 0% | 0% | 5.0 KB |
| codebase-memory `search_graph, more rows` | 27% (16–40) | 36% (22–49) | 40% (27–53) | 0% / 0% / 0% | 7% | 67% | 47% | 33% | 22% | 56% | 67% | 50% | 0% | 0% | 19.4 KB |
| no graph `word ranking` | 29% (18–42) | 42% (29–56) | 47% (31–60) | 0% / 0% / 0% | 27% | 53% | 60% | 50% | 44% | 78% | 67% | 0% | 0% | 0% | 20.7 KB |
| no graph `word ranking, with source` | 7% (0–16) | 9% (2–18) | 9% (2–18) | 7% / 9% / 9% | 0% | 27% | 0% | 8% | 0% | 11% | 33% | 0% | 0% | 9% | 63.2 KB |

### Retrieval: requests that have nothing to do with the project

Primary score: **named no code** (a short answer that still names unrelated code files fails).

| tool | named no code | code files named | answer size | under 1 KB (secondary) |
| :-- | --: | --: | --: | --: |
| Plexer `explore` | 19 of 24 | 3.2 | 1.8 KB | 19 of 24 |
| Plexer `prompt hook` | 19 of 24 | 2.1 | 0.3 KB | 19 of 24 |
| Plexer 0e05d44 `explore` | 1 of 24 | 5.8 | 5.3 KB | 2 of 24 |
| Plexer 0e05d44 `prompt hook` | 17 of 24 | 0.9 | 0.2 KB | 22 of 24 |
| codegraph `explore` | 0 of 24 | 10.8 | 17.8 KB | 0 of 24 |
| codegraph `prompt hook` | 10 of 24 | 1.6 | 1.1 KB | 22 of 24 |
| codegraph `query` | 0 of 24 | 15.3 | 5.6 KB | 0 of 24 |
| codegraph `context` | 0 of 24 | 3.5 | 4.0 KB | 0 of 24 |
| codebase-memory `search_graph` | 0 of 24 | 16.9 | 4.8 KB | 0 of 24 |
| codebase-memory `search_graph, more rows` | 0 of 24 | 40.1 | 18.4 KB | 0 of 24 |
| no graph `word ranking` | 0 of 24 | 39.5 | 19.0 KB | 0 of 24 |
| no graph `word ranking, with source` | 0 of 24 | 11.3 | 50.0 KB | 0 of 24 |

### Drift: 332 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: zod 27 of 502 (170 commits could not be checked), click 36 of 589 (262 commits could not be checked), cobra 13 of 239 (151 commits could not be checked), clap 40 of 442 (93 commits could not be checked), flux 16 of 180 (4 commits could not be checked) edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 481 of all 684 edits below. Half of those notes are under 561 bytes and 95% under 1917. Of the real edits that broke nothing, 49 of 142 got a note. 155 edits count neither as breaking nor as harmless, because the checker could not tell. In 233 edits the edited file has errors of its own, which can keep a checker from reading others. There, 52 files that Plexer named and the checker did not count neither as right nor as wrong. 62 warnings named files that no checker covers.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 68 of 132 (42–60%) | 100% (100–100%) | 38% | 0 of 142 | 7/27 | 23/36 | 13/13 | 18/40 | 7/16 |
| Plexer, any file it lists | 106 of 132 (74–88%) | 38% (31–45%) | 70% | 32 of 142 | 13/27 | 33/36 | 13/13 | 33/40 | 14/16 |
| search for names no longer declared | 67 of 132 (42–59%) | 8% (5–15%) | 47% | 13 of 142 | 5/27 | 24/36 | 10/13 | 18/40 | 10/16 |
| search for names on changed declarations | 97 of 132 (66–81%) | 5% (3–8%) | 67% | 37 of 142 | 12/27 | 31/36 | 12/13 | 28/40 | 14/16 |
| Plexer 0e05d44, explicit warnings | 18 of 132 (8–19%) | 100% (100–100%) | 10% | 0 of 142 | 4/27 | 7/36 | 0/13 | 6/40 | 1/16 |

### Drift: 352 generated edits

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 132 of 179 (67–80%) | 96% (92–100%) | 43% | 0 of 76 | 38/50 | 23/28 | 34/43 | 28/47 | 9/11 |
| Plexer, any file it lists | 163 of 179 (87–95%) | 51% (44–60%) | 55% | 24 of 76 | 42/50 | 24/28 | 41/43 | 45/47 | 11/11 |
| search for names no longer declared | 43 of 179 (18–30%) | 13% (7–38%) | 16% | 0 of 76 | 6/50 | 9/28 | 13/43 | 11/47 | 4/11 |
| search for names on changed declarations | 148 of 179 (77–88%) | 8% (5–14%) | 72% | 41 of 76 | 36/50 | 21/28 | 40/43 | 40/47 | 11/11 |
| Plexer 0e05d44, explicit warnings | 27 of 179 (10–21%) | 97% (92–100%) | 7% | 0 of 76 | 14/50 | 4/28 | 5/43 | 3/47 | 1/11 |

### Drift: by edit method and host (Claude vs Antigravity)

Plexer's explicit final-state warnings. "And tests" means that the command ran on until Plexer had read the new code. Antigravity replays `agy-pre-invocation` -> `agy-pre-tool` -> `agy-post-tool` -> `agy-pre-invocation` -> `agy-stop` without `originalFile`.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| real, by the edit tool (Claude) | 68 of 132 (42–60%) | 100% (100–100%) | 38% | 0 of 142 | 7/27 | 23/36 | 13/13 | 18/40 | 7/16 |
| real, by a script (Claude) | 68 of 132 (42–60%) | 100% (100–100%) | 38% | 0 of 142 | 7/27 | 23/36 | 13/13 | 18/40 | 7/16 |
| real, by a script and tests (Claude) | 68 of 132 (42–60%) | 100% (100–100%) | 38% | 0 of 142 | 7/27 | 23/36 | 13/13 | 18/40 | 7/16 |
| real, by Antigravity edit tool | 68 of 132 (42–60%) | 100% (100–100%) | 38% | 0 of 142 | 7/27 | 23/36 | 13/13 | 18/40 | 7/16 |
| real, by Antigravity shell script | 68 of 132 (42–60%) | 100% (100–100%) | 38% | 0 of 142 | 7/27 | 23/36 | 13/13 | 18/40 | 7/16 |
| generated, by the edit tool (Claude) | 132 of 179 (67–80%) | 96% (92–100%) | 43% | 0 of 76 | 38/50 | 23/28 | 34/43 | 28/47 | 9/11 |
| generated, by a script (Claude) | 132 of 179 (67–80%) | 96% (92–100%) | 43% | 0 of 76 | 38/50 | 23/28 | 34/43 | 28/47 | 9/11 |
| generated, by a script and tests (Claude) | 132 of 179 (67–80%) | 96% (92–100%) | 43% | 0 of 76 | 38/50 | 23/28 | 34/43 | 28/47 | 9/11 |
| generated, by Antigravity edit tool | 132 of 179 (67–80%) | 96% (92–100%) | 43% | 0 of 76 | 38/50 | 23/28 | 34/43 | 28/47 | 9/11 |
| generated, by Antigravity shell script | 132 of 179 (67–80%) | 96% (92–100%) | 43% | 0 of 76 | 38/50 | 23/28 | 34/43 | 28/47 | 9/11 |

### Drift: explicit warnings by kind of edit

| edit | zod | click | cobra | clap | flux |
| :-- | --: | --: | --: | --: | --: |
| rename | 6/6 | 5/5 | 6/6 | 4/6 | 3/3 |
| remove | 6/6 | 2/4 | 6/6 | 1/6 | 1/1 |
| hide | 5/5 | – | – | 2/6 | 3/3 |
| add a parameter | 5/6 | 4/4 | 4/5 | 4/4 | 0/1 |
| drop a parameter | 2/3 | 6/6 | 6/6 | 4/4 | broke nothing |
| reorder parameters | 4/6 | 4/5 | 3/5 | 6/6 | broke nothing |
| retype a parameter | 4/5 | 0/2 | 5/6 | 1/2 | 2/3 |
| retype the result | 2/4 | 1/1 | 1/5 | 0/5 | broke nothing |
| make it async | 3/5 | broke nothing | – | 5/6 | – |
| rename a field | 1/4 | 1/1 | 3/4 | 1/2 | broke nothing |

### Speed: typical time (slowest run)

| project | tool | first index | one question, from the shell | answer correct after an edit | question to a running server* | peak memory while indexing |
| :-- | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 6.1 s (7.0 s) | 349 ms (1.2 s) | 553 ms (617 ms) | 46 ms (110 ms, 7.8 KB) | 769 MB |
| zod | Plexer 0e05d44 | 7.2 s (8.7 s) | 593 ms (1.8 s) | 1.5 s (1.8 s) | 39 ms (82 ms, 5.3 KB) | 1257 MB |
| zod | codegraph | 8.3 s (12.4 s) | 738 ms (2.8 s) | 1.3 s (1.6 s) | 108 ms (156 ms, 24.5 KB) | 911 MB |
| zod | codebase-memory | 6.5 s (7.4 s) | 522 ms (1.9 s) | never (never) | 35 ms (67 ms, 5.9 KB) | 191 MB |
| click | Plexer | 1.2 s (1.3 s) | 242 ms (680 ms) | 426 ms (539 ms) | 49 ms (123 ms, 7.8 KB) | 364 MB |
| click | Plexer 0e05d44 | 1.4 s (1.4 s) | 287 ms (878 ms) | 825 ms (961 ms) | 41 ms (143 ms, 4.8 KB) | 519 MB |
| click | codegraph | 1.6 s (1.7 s) | 578 ms (2.5 s) | 1.1 s (1.3 s) | 257 ms (915 ms, 14.6 KB) | 356 MB |
| click | codebase-memory | 1.7 s (3.0 s) | 564 ms (1.8 s) | 2.6 s (3.4 s) | 116 ms (214 ms, 5.6 KB) | 147 MB |
| cobra | Plexer | 972 ms (4.9 s) | 132 ms (151 ms) | 277 ms (300 ms) | 21 ms (60 ms, 7.8 KB) | 192 MB |
| cobra | Plexer 0e05d44 | 975 ms (5.5 s) | 171 ms (220 ms) | 434 ms (454 ms) | 20 ms (39 ms, 4.7 KB) | 149 MB |
| cobra | codegraph | 1.2 s (4.6 s) | 351 ms (413 ms) | 836 ms (944 ms) | 56 ms (89 ms, 14.0 KB) | 345 MB |
| cobra | codebase-memory | 2.2 s (8.9 s) | 495 ms (570 ms) | 1.8 s (1.8 s) | 14 ms (19 ms, 3.7 KB) | 160 MB |
| clap | Plexer | 2.5 s (4.1 s) | 176 ms (238 ms) | 794 ms (935 ms) | 30 ms (40 ms, 7.8 KB) | 660 MB |
| clap | Plexer 0e05d44 | 3.1 s (3.3 s) | 239 ms (328 ms) | 1.2 s (1.6 s) | 93 ms (251 ms, 5.0 KB) | 1072 MB |
| clap | codegraph | 3.1 s (3.3 s) | 347 ms (473 ms) | 1.5 s (2.0 s) | 77 ms (122 ms, 19.0 KB) | 647 MB |
| clap | codebase-memory | 2.5 s (2.5 s) | 464 ms (499 ms) | 3.3 s (4.1 s) | 23 ms (49 ms, 6.0 KB) | 190 MB |

### Speed: hook timings, typical time (slowest run)

| project | tool | Claude prompt | Claude edit (add) | Claude edit (inside) | Claude edit (rename) | Claude edit (largest file) | Claude stop | Antigravity pre-invocation | Antigravity post-tool | Antigravity stop |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 21 ms (25 ms) | 38 ms (111 ms) | 35 ms (94 ms) | 37 ms (71 ms) | 329 ms (487 ms) | 21 ms (27 ms) | 43 ms (775 ms) | 30 ms (79 ms) | 22 ms (31 ms) |
| zod | Plexer 0e05d44 | 26 ms (31 ms) | 48 ms (76 ms) | 45 ms (445 ms) | 42 ms (87 ms) | 195 ms (219 ms) | 13 ms (31 ms) | 32 ms (33 ms) | 41 ms (82 ms) | 16 ms (22 ms) |
| click | Plexer | 71 ms (119 ms) | 84 ms (171 ms) | 60 ms (101 ms) | 89 ms (117 ms) | 223 ms (354 ms) | 58 ms (68 ms) | 61 ms (546 ms) | 114 ms (189 ms) | 77 ms (330 ms) |
| click | Plexer 0e05d44 | 188 ms (613 ms) | 145 ms (736 ms) | 141 ms (191 ms) | 136 ms (160 ms) | 731 ms (2.0 s) | 106 ms (363 ms) | 182 ms (342 ms) | 354 ms (516 ms) | 141 ms (247 ms) |
| cobra | Plexer | 19 ms (25 ms) | 29 ms (71 ms) | 23 ms (30 ms) | 26 ms (30 ms) | 61 ms (92 ms) | 17 ms (65 ms) | 22 ms (182 ms) | 25 ms (30 ms) | 18 ms (28 ms) |
| cobra | Plexer 0e05d44 | 44 ms (98 ms) | 44 ms (63 ms) | 37 ms (46 ms) | 37 ms (43 ms) | 89 ms (122 ms) | 19 ms (43 ms) | 42 ms (63 ms) | 38 ms (44 ms) | 15 ms (20 ms) |
| clap | Plexer | 77 ms (108 ms) | 377 ms (838 ms) | 274 ms (336 ms) | 394 ms (445 ms) | 517 ms (660 ms) | 45 ms (55 ms) | 75 ms (728 ms) | 597 ms (802 ms) | 58 ms (88 ms) |
| clap | Plexer 0e05d44 | 32 ms (67 ms) | 409 ms (633 ms) | 334 ms (407 ms) | 419 ms (796 ms) | 465 ms (985 ms) | 18 ms (22 ms) | 38 ms (66 ms) | 133 ms (168 ms) | 16 ms (18 ms) |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 post-edit hooks, 10 prompt/stop hooks. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** median output size in KB is shown alongside latency because each server returns a different payload size (Plexer `explore`, codegraph `codegraph_explore`, codebase-memory `search_graph`).

## 2026-12-28, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 2305 s (all processes together: drift 7022 s, retrieval 937 s, plain 85 s, graph 50 s, speed 277 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-28, AMD Ryzen 7 5800X 8-Core Processor, 4 cores, with plexer 4.0.0.

### Graph: which files use a definition?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 86% (95% right, 79% found) ±3 |
| click (python) | 97% (100% right, 95% found) ±3 |
| httpx (python) | 94% (99% right, 90% found) ±3 |
| cobra (go) | 100% (100% right, 100% found) ±0 |
| gin (go) | 98% (100% right, 97% found) ±1 |
| clap (rust) | 89% (100% right, 80% found) ±2 |
| flux (luau) | 81% (70% right, 98% found) ±6 |
| **mean without Luau** | **94%** (93–95) |

### Graph: which functions use it?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 92% (99% right, 87% found) |
| click (python) | 98% (100% right, 97% found) |
| httpx (python) | 89% (100% right, 81% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 99% found) |
| clap (rust) | 94% (99% right, 89% found) |
| flux (luau) | 88% (82% right, 95% found) |
| **mean without Luau** | **95%** (94–97) |

### Graph: module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 32% (48% right, 24% found) |
| click (python) | 100% (100% right, 100% found) |
| httpx (python) | 98% (100% right, 96% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 100% (100% right, 99% found) |
| clap (rust) | 75% (100% right, 60% found) |
| flux (luau) | 43% (29% right, 79% found) |
| **mean without Luau** | **84%** (78–89) |

### Graph: all definitions including module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 79% (91% right, 70% found) |
| click (python) | 97% (100% right, 95% found) |
| httpx (python) | 95% (99% right, 91% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 97% found) |
| clap (rust) | 89% (100% right, 80% found) |
| flux (luau) | 74% (60% right, 95% found) |
| **mean without Luau** | **93%** (92–94) |

### Graph: share of files found, by kind of use, without Luau

|  | Plexer |
| :-- | --: |
| calls | 81% |
| uses of types | 93% |
| names defined more than once | 74% |
| uses of module-level values | 41% |

### Retrieval: 138 requests that do not name the code (main score)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 51% (43–59) | 53% (45–61) | 71% (64–79) | 12% / 24% / 27% | 77% | 72% | 80% | 58% | 29% | 71% | 7.0 KB |
| Plexer `prompt hook` (alternative) | 45% (37–53) | 53% (44–61) | 53% (44–61) | 9% / 12% / 12% | 60% | 57% | 66% | 31% | 14% | 53% | 2.2 KB |

### Retrieval: 22 requests that name the code (easy)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 80% (68–92) | 82% (70–94) | 93% (88–98) | 43% / 64% / 66% | 93% | 96% | 93% | 75% | 68% | 93% | 7.8 KB |
| Plexer `prompt hook` (alternative) | 75% (60–89) | 79% (65–92) | 79% (65–92) | 43% / 50% / 50% | 84% | 93% | 53% | 75% | 49% | 79% | 3.0 KB |

### Retrieval: 45 everyday questions, one right place is enough

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 49% (33–62) | 49% (33–62) | 78% (67–91) | 20% / 36% / 38% | 67% | 93% | 73% | 75% | 78% | 100% | 67% | 67% | 67% | 38% | 7.1 KB |
| Plexer `prompt hook` | 47% (31–62) | 58% (42–73) | 58% (42–73) | 29% / 29% / 29% | 53% | 67% | 53% | 50% | 67% | 78% | 67% | 50% | 0% | 29% | 2.7 KB |

### Retrieval: requests that have nothing to do with the project

Primary score: **named no code** (a short answer that still names unrelated code files fails).

| tool | named no code | code files named | answer size | under 1 KB (secondary) |
| :-- | --: | --: | --: | --: |
| Plexer `explore` | 19 of 24 | 4.1 | 1.7 KB | 19 of 24 |
| Plexer `prompt hook` | 19 of 24 | 2.4 | 0.5 KB | 19 of 24 |

### Drift: 332 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: zod 27 of 502 (170 commits could not be checked), click 36 of 589 (262 commits could not be checked), cobra 13 of 239 (151 commits could not be checked), clap 40 of 442 (93 commits could not be checked), flux 16 of 180 (4 commits could not be checked) edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 480 of all 684 edits below. Half of those notes are under 562 bytes and 95% under 1919. Of the real edits that broke nothing, 48 of 142 got a note. 155 edits count neither as breaking nor as harmless, because the checker could not tell. In 233 edits the edited file has errors of its own, which can keep a checker from reading others. There, 52 files that Plexer named and the checker did not count neither as right nor as wrong. 62 warnings named files that no checker covers.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 68 of 132 (42–60%) | 100% (100–100%) | 38% | 0 of 142 | 7/27 | 23/36 | 13/13 | 18/40 | 7/16 |
| Plexer, any file it lists | 106 of 132 (74–88%) | 38% (31–46%) | 70% | 31 of 142 | 13/27 | 33/36 | 13/13 | 33/40 | 14/16 |
| search for names no longer declared | 67 of 132 (42–59%) | 8% (5–15%) | 47% | 13 of 142 | 5/27 | 24/36 | 10/13 | 18/40 | 10/16 |
| search for names on changed declarations | 97 of 132 (66–81%) | 5% (3–8%) | 67% | 37 of 142 | 12/27 | 31/36 | 12/13 | 28/40 | 14/16 |

### Drift: 352 generated edits

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 132 of 179 (67–80%) | 96% (92–100%) | 43% | 0 of 76 | 38/50 | 23/28 | 34/43 | 28/47 | 9/11 |
| Plexer, any file it lists | 163 of 179 (87–95%) | 51% (44–60%) | 55% | 24 of 76 | 42/50 | 24/28 | 41/43 | 45/47 | 11/11 |
| search for names no longer declared | 43 of 179 (18–30%) | 13% (7–38%) | 16% | 0 of 76 | 6/50 | 9/28 | 13/43 | 11/47 | 4/11 |
| search for names on changed declarations | 148 of 179 (77–88%) | 8% (5–14%) | 72% | 41 of 76 | 36/50 | 21/28 | 40/43 | 40/47 | 11/11 |

### Drift: by edit method and host (Claude vs Antigravity)

Plexer's explicit final-state warnings. "And tests" means that the command ran on until Plexer had read the new code. Antigravity replays `agy-pre-invocation` -> `agy-pre-tool` -> `agy-post-tool` -> `agy-pre-invocation` -> `agy-stop` without `originalFile`.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| real, by the edit tool (Claude) | 68 of 132 (42–60%) | 100% (100–100%) | 38% | 0 of 142 | 7/27 | 23/36 | 13/13 | 18/40 | 7/16 |
| real, by a script (Claude) | 68 of 132 (42–60%) | 100% (100–100%) | 38% | 0 of 142 | 7/27 | 23/36 | 13/13 | 18/40 | 7/16 |
| real, by a script and tests (Claude) | 68 of 132 (42–60%) | 100% (100–100%) | 38% | 0 of 142 | 7/27 | 23/36 | 13/13 | 18/40 | 7/16 |
| real, by Antigravity edit tool | 68 of 132 (42–60%) | 100% (100–100%) | 38% | 0 of 142 | 7/27 | 23/36 | 13/13 | 18/40 | 7/16 |
| real, by Antigravity shell script | 68 of 132 (42–60%) | 100% (100–100%) | 38% | 0 of 142 | 7/27 | 23/36 | 13/13 | 18/40 | 7/16 |
| generated, by the edit tool (Claude) | 132 of 179 (67–80%) | 96% (92–100%) | 43% | 0 of 76 | 38/50 | 23/28 | 34/43 | 28/47 | 9/11 |
| generated, by a script (Claude) | 132 of 179 (67–80%) | 96% (92–100%) | 43% | 0 of 76 | 38/50 | 23/28 | 34/43 | 28/47 | 9/11 |
| generated, by a script and tests (Claude) | 131 of 179 (67–79%) | 96% (92–100%) | 42% | 0 of 76 | 37/50 | 23/28 | 34/43 | 28/47 | 9/11 |
| generated, by Antigravity edit tool | 132 of 179 (67–80%) | 96% (92–100%) | 43% | 0 of 76 | 38/50 | 23/28 | 34/43 | 28/47 | 9/11 |
| generated, by Antigravity shell script | 132 of 179 (67–80%) | 96% (92–100%) | 43% | 0 of 76 | 38/50 | 23/28 | 34/43 | 28/47 | 9/11 |

### Drift: explicit warnings by kind of edit

| edit | zod | click | cobra | clap | flux |
| :-- | --: | --: | --: | --: | --: |
| rename | 6/6 | 5/5 | 6/6 | 4/6 | 3/3 |
| remove | 6/6 | 2/4 | 6/6 | 1/6 | 1/1 |
| hide | 5/5 | – | – | 2/6 | 3/3 |
| add a parameter | 5/6 | 4/4 | 4/5 | 4/4 | 0/1 |
| drop a parameter | 2/3 | 6/6 | 6/6 | 4/4 | broke nothing |
| reorder parameters | 4/6 | 4/5 | 3/5 | 6/6 | broke nothing |
| retype a parameter | 4/5 | 0/2 | 5/6 | 1/2 | 2/3 |
| retype the result | 2/4 | 1/1 | 1/5 | 0/5 | broke nothing |
| make it async | 3/5 | broke nothing | – | 5/6 | – |
| rename a field | 1/4 | 1/1 | 3/4 | 1/2 | broke nothing |

### Speed: typical time (slowest run)

| project | tool | first index | one question, from the shell | answer correct after an edit | question to a running server* | peak memory while indexing |
| :-- | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 12.4 s (14.8 s) | 422 ms (502 ms) | 690 ms (1.1 s) | 57 ms (118 ms, 7.8 KB) | 821 MB |
| click | Plexer | 1.8 s (2.2 s) | 212 ms (394 ms) | 612 ms (726 ms) | 28 ms (104 ms, 7.8 KB) | 436 MB |
| cobra | Plexer | 1.0 s (2.0 s) | 197 ms (301 ms) | 336 ms (354 ms) | 31 ms (67 ms, 7.8 KB) | 204 MB |
| clap | Plexer | 4.0 s (4.5 s) | 275 ms (338 ms) | 974 ms (1.0 s) | 35 ms (51 ms, 7.8 KB) | 734 MB |

### Speed: hook timings, typical time (slowest run)

| project | tool | Claude prompt | Claude edit (add) | Claude edit (inside) | Claude edit (rename) | Claude edit (largest file) | Claude stop | Antigravity pre-invocation | Antigravity post-tool | Antigravity stop |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 40 ms (83 ms) | 61 ms (126 ms) | 36 ms (168 ms) | 54 ms (68 ms) | 392 ms (433 ms) | 56 ms (97 ms) | 38 ms (84 ms) | 62 ms (177 ms) | 34 ms (369 ms) |
| click | Plexer | 75 ms (215 ms) | 114 ms (171 ms) | 80 ms (192 ms) | 85 ms (159 ms) | 188 ms (392 ms) | 69 ms (162 ms) | 53 ms (107 ms) | 67 ms (92 ms) | 32 ms (56 ms) |
| cobra | Plexer | 75 ms (132 ms) | 34 ms (51 ms) | 33 ms (50 ms) | 35 ms (78 ms) | 125 ms (255 ms) | 61 ms (132 ms) | 60 ms (198 ms) | 62 ms (116 ms) | 37 ms (62 ms) |
| clap | Plexer | 71 ms (86 ms) | 310 ms (426 ms) | 211 ms (400 ms) | 303 ms (655 ms) | 402 ms (669 ms) | 37 ms (60 ms) | 27 ms (823 ms) | 257 ms (578 ms) | 29 ms (56 ms) |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 post-edit hooks, 10 prompt/stop hooks. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** median output size in KB is shown alongside latency because each server returns a different payload size (Plexer `explore`, codegraph `codegraph_explore`, codebase-memory `search_graph`).

## 2026-12-29, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 1347 s (all processes together: drift 4403 s, retrieval 399 s, plain 41 s, graph 14 s, speed 130 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-29, AMD Ryzen 7 5800X 8-Core Processor, 4 cores, with plexer 4.0.0.

### Graph: which files use a definition?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 83% (95% right, 73% found) ±3 |
| click (python) | 97% (100% right, 95% found) ±3 |
| httpx (python) | 94% (99% right, 90% found) ±3 |
| cobra (go) | 100% (100% right, 100% found) ±0 |
| gin (go) | 98% (100% right, 97% found) ±1 |
| clap (rust) | 89% (100% right, 80% found) ±2 |
| flux (luau) | 47% (39% right, 61% found) ±6 |
| **mean without Luau** | **94%** (93–95) |

### Graph: which functions use it?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 92% (99% right, 86% found) |
| click (python) | 98% (100% right, 97% found) |
| httpx (python) | 89% (100% right, 81% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 99% found) |
| clap (rust) | 94% (99% right, 89% found) |
| flux (luau) | 89% (83% right, 96% found) |
| **mean without Luau** | **95%** (94–97) |

### Graph: module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 66% (69% right, 63% found) |
| click (python) | 100% (100% right, 100% found) |
| httpx (python) | 98% (100% right, 96% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 100% (100% right, 99% found) |
| clap (rust) | 75% (100% right, 60% found) |
| flux (luau) | 38% (25% right, 78% found) |
| **mean without Luau** | **90%** (83–95) |

### Graph: all definitions including module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 80% (90% right, 72% found) |
| click (python) | 97% (100% right, 95% found) |
| httpx (python) | 95% (99% right, 91% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 97% found) |
| clap (rust) | 89% (100% right, 80% found) |
| flux (luau) | 46% (36% right, 63% found) |
| **mean without Luau** | **93%** (92–94) |

### Graph: share of files found, by kind of use, without Luau

|  | Plexer |
| :-- | --: |
| calls | 81% |
| uses of types | 83% |
| names defined more than once | 69% |
| uses of module-level values | 71% |

### Retrieval: 138 requests that do not name the code (main score)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 48% (40–57) | 49% (42–59) | 70% (62–78) | 12% / 21% / 28% | 73% | 68% | 84% | 58% | 30% | 70% | 7.0 KB |
| Plexer `prompt hook` (alternative) | 47% (40–56) | 56% (48–65) | 56% (48–65) | 10% / 13% / 13% | 64% | 57% | 70% | 38% | 15% | 56% | 2.4 KB |

### Retrieval: 22 requests that name the code (easy)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 82% (69–93) | 85% (72–96) | 94% (89–99) | 41% / 64% / 68% | 93% | 96% | 93% | 100% | 70% | 94% | 7.8 KB |
| Plexer `prompt hook` (alternative) | 77% (63–90) | 81% (66–93) | 81% (66–93) | 43% / 46% / 46% | 88% | 93% | 53% | 75% | 49% | 81% | 3.0 KB |

### Retrieval: 45 everyday questions, one right place is enough

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 51% (38–64) | 51% (38–64) | 73% (60–87) | 20% / 31% / 44% | 60% | 87% | 73% | 75% | 67% | 100% | 67% | 50% | 67% | 44% | 7.0 KB |
| Plexer `prompt hook` | 44% (29–58) | 53% (40–67) | 53% (40–67) | 20% / 20% / 20% | 40% | 67% | 53% | 42% | 67% | 78% | 67% | 33% | 0% | 20% | 2.6 KB |

### Retrieval: requests that have nothing to do with the project

Primary score: **named no code** (a short answer that still names unrelated code files fails).

| tool | named no code | code files named | answer size | under 1 KB (secondary) |
| :-- | --: | --: | --: | --: |
| Plexer `explore` | 19 of 24 | 3.8 | 1.8 KB | 19 of 24 |
| Plexer `prompt hook` | 19 of 24 | 2.2 | 0.5 KB | 19 of 24 |

### Drift: 332 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: zod 27 of 502 (170 commits could not be checked), click 36 of 589 (262 commits could not be checked), cobra 13 of 239 (151 commits could not be checked), clap 40 of 442 (93 commits could not be checked), flux 16 of 180 (4 commits could not be checked) edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 475 of all 684 edits below. Half of those notes are under 579 bytes and 95% under 2023. Of the real edits that broke nothing, 45 of 142 got a note. 155 edits count neither as breaking nor as harmless, because the checker could not tell. In 233 edits the edited file has errors of its own, which can keep a checker from reading others. There, 56 files that Plexer named and the checker did not count neither as right nor as wrong. 57 warnings named files that no checker covers.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 69 of 132 (43–61%) | 100% (100–100%) | 38% | 0 of 142 | 7/27 | 23/36 | 13/13 | 17/40 | 9/16 |
| Plexer, any file it lists | 107 of 132 (75–88%) | 38% (31–46%) | 70% | 29 of 142 | 13/27 | 33/36 | 13/13 | 33/40 | 15/16 |
| search for names no longer declared | 67 of 132 (42–59%) | 8% (5–15%) | 47% | 13 of 142 | 5/27 | 24/36 | 10/13 | 18/40 | 10/16 |
| search for names on changed declarations | 97 of 132 (66–81%) | 5% (3–8%) | 67% | 37 of 142 | 12/27 | 31/36 | 12/13 | 28/40 | 14/16 |

### Drift: 352 generated edits

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 135 of 179 (69–81%) | 96% (92–100%) | 44% | 0 of 76 | 40/50 | 23/28 | 34/43 | 29/47 | 9/11 |
| Plexer, any file it lists | 163 of 179 (87–95%) | 51% (43–59%) | 56% | 24 of 76 | 44/50 | 24/28 | 41/43 | 45/47 | 9/11 |
| search for names no longer declared | 43 of 179 (18–30%) | 13% (7–38%) | 16% | 0 of 76 | 6/50 | 9/28 | 13/43 | 11/47 | 4/11 |
| search for names on changed declarations | 148 of 179 (77–88%) | 8% (5–14%) | 72% | 41 of 76 | 36/50 | 21/28 | 40/43 | 40/47 | 11/11 |

### Drift: by edit method and host (Claude vs Antigravity)

Plexer's explicit final-state warnings. "And tests" means that the command ran on until Plexer had read the new code. Antigravity replays `agy-pre-invocation` -> `agy-pre-tool` -> `agy-post-tool` -> `agy-pre-invocation` -> `agy-stop` without `originalFile`.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| real, by the edit tool (Claude) | 69 of 132 (43–61%) | 100% (100–100%) | 38% | 0 of 142 | 7/27 | 23/36 | 13/13 | 17/40 | 9/16 |
| real, by a script (Claude) | 68 of 132 (42–60%) | 100% (100–100%) | 38% | 0 of 142 | 7/27 | 23/36 | 13/13 | 17/40 | 8/16 |
| real, by a script and tests (Claude) | 68 of 132 (42–60%) | 100% (100–100%) | 38% | 0 of 142 | 7/27 | 23/36 | 13/13 | 17/40 | 8/16 |
| real, by Antigravity edit tool | 69 of 132 (43–61%) | 100% (100–100%) | 38% | 0 of 142 | 7/27 | 23/36 | 13/13 | 17/40 | 9/16 |
| real, by Antigravity shell script | 68 of 132 (42–60%) | 100% (100–100%) | 38% | 0 of 142 | 7/27 | 23/36 | 13/13 | 17/40 | 8/16 |
| generated, by the edit tool (Claude) | 135 of 179 (69–81%) | 96% (92–100%) | 44% | 0 of 76 | 40/50 | 23/28 | 34/43 | 29/47 | 9/11 |
| generated, by a script (Claude) | 135 of 179 (69–81%) | 96% (92–100%) | 44% | 0 of 76 | 40/50 | 23/28 | 34/43 | 29/47 | 9/11 |
| generated, by a script and tests (Claude) | 132 of 179 (67–80%) | 96% (91–100%) | 43% | 0 of 76 | 37/50 | 23/28 | 34/43 | 29/47 | 9/11 |
| generated, by Antigravity edit tool | 135 of 179 (69–81%) | 96% (92–100%) | 44% | 0 of 76 | 40/50 | 23/28 | 34/43 | 29/47 | 9/11 |
| generated, by Antigravity shell script | 135 of 179 (69–81%) | 96% (92–100%) | 44% | 0 of 76 | 40/50 | 23/28 | 34/43 | 29/47 | 9/11 |

### Drift: explicit warnings by kind of edit

| edit | zod | click | cobra | clap | flux |
| :-- | --: | --: | --: | --: | --: |
| rename | 6/6 | 5/5 | 6/6 | 4/6 | 2/3 |
| remove | 6/6 | 2/4 | 6/6 | 1/6 | 1/1 |
| hide | 5/5 | – | – | 2/6 | 3/3 |
| add a parameter | 5/6 | 4/4 | 4/5 | 4/4 | 1/1 |
| drop a parameter | 3/3 | 6/6 | 6/6 | 4/4 | broke nothing |
| reorder parameters | 4/6 | 4/5 | 3/5 | 6/6 | broke nothing |
| retype a parameter | 5/5 | 0/2 | 5/6 | 2/2 | 2/3 |
| retype the result | 2/4 | 1/1 | 1/5 | 0/5 | broke nothing |
| make it async | 3/5 | broke nothing | – | 5/6 | – |
| rename a field | 1/4 | 1/1 | 3/4 | 1/2 | broke nothing |

### Speed: typical time (slowest run)

| project | tool | first index | one question, from the shell | answer correct after an edit | question to a running server* | peak memory while indexing |
| :-- | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 2.8 s (3.3 s) | 241 ms (294 ms) | 417 ms (420 ms) | 45 ms (92 ms, 7.8 KB) | 794 MB |
| click | Plexer | 1.1 s (1.1 s) | 134 ms (171 ms) | 314 ms (322 ms) | 17 ms (33 ms, 7.8 KB) | 448 MB |
| cobra | Plexer | 723 ms (729 ms) | 111 ms (147 ms) | 228 ms (233 ms) | 16 ms (39 ms, 7.8 KB) | 189 MB |
| clap | Plexer | 2.3 s (2.4 s) | 188 ms (214 ms) | 642 ms (650 ms) | 30 ms (45 ms, 7.8 KB) | 765 MB |

### Speed: hook timings, typical time (slowest run)

| project | tool | Claude prompt | Claude edit (add) | Claude edit (inside) | Claude edit (rename) | Claude edit (largest file) | Claude stop | Antigravity pre-invocation | Antigravity post-tool | Antigravity stop |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 18 ms (21 ms) | 30 ms (42 ms) | 20 ms (89 ms) | 32 ms (34 ms) | 328 ms (455 ms) | 19 ms (27 ms) | 57 ms (830 ms) | 15 ms (17 ms) | 19 ms (115 ms) |
| click | Plexer | 17 ms (87 ms) | 34 ms (50 ms) | 25 ms (56 ms) | 44 ms (49 ms) | 78 ms (92 ms) | 19 ms (27 ms) | 27 ms (214 ms) | 15 ms (16 ms) | 21 ms (66 ms) |
| cobra | Plexer | 23 ms (58 ms) | 21 ms (27 ms) | 19 ms (31 ms) | 21 ms (24 ms) | 53 ms (61 ms) | 19 ms (65 ms) | 22 ms (204 ms) | 15 ms (16 ms) | 19 ms (21 ms) |
| clap | Plexer | 35 ms (41 ms) | 157 ms (192 ms) | 112 ms (194 ms) | 165 ms (232 ms) | 214 ms (304 ms) | 20 ms (123 ms) | 18 ms (86 ms) | 16 ms (18 ms) | 268 ms (277 ms) |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 post-edit hooks, 10 prompt/stop hooks. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** median output size in KB is shown alongside latency because each server returns a different payload size (Plexer `explore`, codegraph `codegraph_explore`, codebase-memory `search_graph`).

## 2026-12-29, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 151 s (all processes together: retrieval 512 s, plain 51 s, graph 24 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-29, AMD Ryzen 7 5800X 8-Core Processor, 4 cores, with plexer 4.0.0.

### Graph: which files use a definition?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 86% (95% right, 79% found) ±3 |
| click (python) | 97% (100% right, 95% found) ±3 |
| httpx (python) | 94% (99% right, 90% found) ±3 |
| cobra (go) | 100% (100% right, 100% found) ±0 |
| gin (go) | 98% (100% right, 97% found) ±1 |
| clap (rust) | 89% (100% right, 80% found) ±2 |
| flux (luau) | 82% (69% right, 99% found) ±6 |
| **mean without Luau** | **94%** (93–95) |

### Graph: which functions use it?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 92% (99% right, 87% found) |
| click (python) | 98% (100% right, 97% found) |
| httpx (python) | 89% (100% right, 81% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 99% found) |
| clap (rust) | 94% (99% right, 89% found) |
| flux (luau) | 92% (85% right, 99% found) |
| **mean without Luau** | **95%** (94–97) |

### Graph: module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 31% (48% right, 23% found) |
| click (python) | 100% (100% right, 100% found) |
| httpx (python) | 98% (100% right, 96% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 100% (100% right, 99% found) |
| clap (rust) | 75% (100% right, 60% found) |
| flux (luau) | 38% (25% right, 78% found) |
| **mean without Luau** | **84%** (78–89) |

### Graph: all definitions including module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 79% (91% right, 70% found) |
| click (python) | 97% (100% right, 95% found) |
| httpx (python) | 95% (99% right, 91% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 97% found) |
| clap (rust) | 89% (100% right, 80% found) |
| flux (luau) | 73% (58% right, 96% found) |
| **mean without Luau** | **93%** (92–94) |

### Graph: share of files found, by kind of use, without Luau

|  | Plexer |
| :-- | --: |
| calls | 81% |
| uses of types | 93% |
| names defined more than once | 74% |
| uses of module-level values | 41% |

### Retrieval: 138 requests that do not name the code (main score)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 51% (43–59) | 52% (44–61) | 70% (62–77) | 11% / 20% / 29% | 73% | 68% | 83% | 57% | 31% | 70% | 7.0 KB |
| Plexer `prompt hook` (alternative) | 46% (38–54) | 55% (47–64) | 55% (47–64) | 9% / 11% / 11% | 62% | 54% | 72% | 35% | 13% | 55% | 2.4 KB |

### Retrieval: 22 requests that name the code (easy)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 80% (68–92) | 82% (70–94) | 92% (85–99) | 41% / 63% / 67% | 88% | 96% | 93% | 100% | 69% | 92% | 7.8 KB |
| Plexer `prompt hook` (alternative) | 75% (61–90) | 81% (66–93) | 81% (66–93) | 44% / 48% / 48% | 88% | 93% | 53% | 75% | 51% | 81% | 3.0 KB |

### Retrieval: 45 everyday questions, one right place is enough

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 53% (38–67) | 53% (38–67) | 76% (62–89) | 20% / 31% / 40% | 67% | 87% | 73% | 75% | 67% | 100% | 67% | 67% | 67% | 40% | 7.1 KB |
| Plexer `prompt hook` | 53% (38–67) | 58% (44–71) | 58% (44–71) | 22% / 24% / 24% | 47% | 67% | 60% | 42% | 67% | 78% | 67% | 67% | 0% | 24% | 2.7 KB |

### Retrieval: requests that have nothing to do with the project

Primary score: **named no code** (a short answer that still names unrelated code files fails).

| tool | named no code | code files named | answer size | under 1 KB (secondary) |
| :-- | --: | --: | --: | --: |
| Plexer `explore` | 19 of 24 | 3.9 | 1.8 KB | 19 of 24 |
| Plexer `prompt hook` | 19 of 24 | 2.2 | 0.5 KB | 19 of 24 |

## 2026-12-29, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 15 s (all processes together: graph 51 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-29, AMD Ryzen 7 5800X 8-Core Processor, 4 cores, with plexer 4.0.0.

### Graph: which files use a definition?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 83% (95% right, 74% found) ±3 |
| click (python) | 97% (100% right, 95% found) ±3 |
| httpx (python) | 94% (99% right, 90% found) ±3 |
| cobra (go) | 100% (100% right, 100% found) ±0 |
| gin (go) | 98% (100% right, 97% found) ±1 |
| clap (rust) | 89% (100% right, 80% found) ±2 |
| flux (luau) | 82% (69% right, 99% found) ±6 |
| **mean without Luau** | **94%** (93–95) |

### Graph: which functions use it?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 92% (99% right, 87% found) |
| click (python) | 98% (100% right, 97% found) |
| httpx (python) | 89% (100% right, 81% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 99% found) |
| clap (rust) | 94% (99% right, 89% found) |
| flux (luau) | 92% (85% right, 99% found) |
| **mean without Luau** | **95%** (94–97) |

### Graph: module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 65% (71% right, 61% found) |
| click (python) | 100% (100% right, 100% found) |
| httpx (python) | 98% (100% right, 96% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 100% (100% right, 99% found) |
| clap (rust) | 75% (100% right, 60% found) |
| flux (luau) | 38% (25% right, 78% found) |
| **mean without Luau** | **90%** (84–95) |

### Graph: all definitions including module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 80% (91% right, 72% found) |
| click (python) | 97% (100% right, 95% found) |
| httpx (python) | 95% (99% right, 91% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 97% found) |
| clap (rust) | 89% (100% right, 80% found) |
| flux (luau) | 73% (58% right, 96% found) |
| **mean without Luau** | **93%** (92–94) |

### Graph: share of files found, by kind of use, without Luau

|  | Plexer |
| :-- | --: |
| calls | 81% |
| uses of types | 83% |
| names defined more than once | 69% |
| uses of module-level values | 70% |

## 2026-12-29, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 1125 s (all processes together: drift 3530 s, retrieval 367 s, plain 40 s, graph 15 s, speed 136 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-29, AMD Ryzen 7 5800X 8-Core Processor, 4 cores, with plexer 4.0.0.

### Graph: which files use a definition?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 84% (95% right, 75% found) ±3 |
| click (python) | 97% (100% right, 95% found) ±3 |
| httpx (python) | 94% (99% right, 90% found) ±3 |
| cobra (go) | 100% (100% right, 100% found) ±0 |
| gin (go) | 98% (100% right, 97% found) ±1 |
| clap (rust) | 89% (100% right, 80% found) ±3 |
| flux (luau) | 82% (70% right, 99% found) ±6 |
| **mean without Luau** | **94%** (93–95) |

### Graph: which functions use it?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 92% (99% right, 87% found) |
| click (python) | 98% (100% right, 97% found) |
| httpx (python) | 89% (100% right, 81% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 99% found) |
| clap (rust) | 94% (99% right, 89% found) |
| flux (luau) | 92% (86% right, 99% found) |
| **mean without Luau** | **95%** (94–97) |

### Graph: module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 65% (71% right, 61% found) |
| click (python) | 100% (100% right, 100% found) |
| httpx (python) | 98% (100% right, 96% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 100% (100% right, 99% found) |
| clap (rust) | 75% (100% right, 60% found) |
| flux (luau) | 38% (25% right, 78% found) |
| **mean without Luau** | **90%** (83–95) |

### Graph: all definitions including module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 81% (91% right, 73% found) |
| click (python) | 97% (100% right, 95% found) |
| httpx (python) | 95% (99% right, 91% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 97% found) |
| clap (rust) | 89% (100% right, 80% found) |
| flux (luau) | 73% (59% right, 96% found) |
| **mean without Luau** | **93%** (92–94) |

### Graph: share of files found, by kind of use, without Luau

|  | Plexer |
| :-- | --: |
| calls | 81% |
| uses of types | 85% |
| names defined more than once | 70% |
| uses of module-level values | 70% |

### Retrieval: 138 requests that do not name the code (main score)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 51% (43–59) | 52% (44–61) | 70% (63–78) | 11% / 21% / 28% | 76% | 68% | 82% | 57% | 30% | 70% | 7.0 KB |
| Plexer `prompt hook` (alternative) | 38% (31–46) | 53% (45–61) | 53% (45–61) | 9% / 13% / 13% | 54% | 58% | 71% | 31% | 14% | 53% | 2.3 KB |

### Retrieval: 22 requests that name the code (easy)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 80% (68–92) | 82% (70–94) | 92% (85–99) | 41% / 65% / 70% | 88% | 96% | 93% | 100% | 70% | 92% | 7.8 KB |
| Plexer `prompt hook` (alternative) | 66% (52–80) | 81% (66–94) | 81% (66–94) | 44% / 49% / 49% | 85% | 95% | 49% | 100% | 51% | 81% | 2.9 KB |

### Retrieval: 45 everyday questions, one right place is enough

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 53% (38–67) | 53% (38–67) | 76% (62–89) | 20% / 29% / 36% | 67% | 87% | 73% | 75% | 67% | 100% | 67% | 67% | 67% | 36% | 7.1 KB |
| Plexer `prompt hook` | 47% (33–62) | 56% (42–69) | 56% (42–69) | 22% / 24% / 24% | 33% | 67% | 67% | 42% | 56% | 67% | 67% | 67% | 33% | 24% | 2.7 KB |

### Retrieval: requests that have nothing to do with the project

Primary score: **named no code** (a short answer that still names unrelated code files fails).

| tool | named no code | code files named | answer size | under 1 KB (secondary) |
| :-- | --: | --: | --: | --: |
| Plexer `explore` | 19 of 24 | 3.9 | 1.8 KB | 19 of 24 |
| Plexer `prompt hook` | 19 of 24 | 2.2 | 0.5 KB | 19 of 24 |

### Drift: 332 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: zod 27 of 502 (170 commits could not be checked), click 36 of 589 (262 commits could not be checked), cobra 13 of 239 (151 commits could not be checked), clap 40 of 442 (93 commits could not be checked), flux 16 of 180 (4 commits could not be checked) edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 480 of all 684 edits below. Half of those notes are under 605 bytes and 95% under 2031. Of the real edits that broke nothing, 46 of 142 got a note. 155 edits count neither as breaking nor as harmless, because the checker could not tell. In 233 edits the edited file has errors of its own, which can keep a checker from reading others. There, 60 files that Plexer named and the checker did not count neither as right nor as wrong. 62 warnings named files that no checker covers.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 73 of 132 (47–63%) | 99% (95–100%) | 41% | 1 of 142 | 7/27 | 23/36 | 13/13 | 21/40 | 9/16 |
| Plexer, any file it lists | 106 of 132 (74–87%) | 45% (38–54%) | 70% | 29 of 142 | 13/27 | 32/36 | 13/13 | 33/40 | 15/16 |
| search for names no longer declared | 67 of 132 (42–59%) | 8% (5–15%) | 47% | 13 of 142 | 5/27 | 24/36 | 10/13 | 18/40 | 10/16 |
| search for names on changed declarations | 97 of 132 (66–81%) | 5% (3–8%) | 67% | 37 of 142 | 12/27 | 31/36 | 12/13 | 28/40 | 14/16 |

### Drift: 352 generated edits

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 146 of 179 (75–87%) | 95% (91–99%) | 49% | 0 of 76 | 40/50 | 25/28 | 34/43 | 37/47 | 10/11 |
| Plexer, any file it lists | 167 of 179 (90–97%) | 62% (55–69%) | 56% | 24 of 76 | 44/50 | 25/28 | 41/43 | 47/47 | 10/11 |
| search for names no longer declared | 43 of 179 (18–30%) | 13% (7–38%) | 16% | 0 of 76 | 6/50 | 9/28 | 13/43 | 11/47 | 4/11 |
| search for names on changed declarations | 148 of 179 (77–88%) | 8% (5–14%) | 72% | 41 of 76 | 36/50 | 21/28 | 40/43 | 40/47 | 11/11 |

### Drift: by edit method and host (Claude vs Antigravity)

Plexer's explicit final-state warnings. "And tests" means that the command ran on until Plexer had read the new code. Antigravity replays `agy-pre-invocation` -> `agy-pre-tool` -> `agy-post-tool` -> `agy-pre-invocation` -> `agy-stop` without `originalFile`.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| real, by the edit tool (Claude) | 73 of 132 (47–63%) | 99% (95–100%) | 41% | 1 of 142 | 7/27 | 23/36 | 13/13 | 21/40 | 9/16 |
| real, by a script (Claude) | 72 of 132 (46–63%) | 99% (95–100%) | 41% | 1 of 142 | 7/27 | 23/36 | 13/13 | 21/40 | 8/16 |
| real, by a script and tests (Claude) | 72 of 132 (46–63%) | 99% (95–100%) | 41% | 1 of 142 | 7/27 | 23/36 | 13/13 | 21/40 | 8/16 |
| real, by Antigravity edit tool | 73 of 132 (47–63%) | 99% (95–100%) | 41% | 1 of 142 | 7/27 | 23/36 | 13/13 | 21/40 | 9/16 |
| real, by Antigravity shell script | 72 of 132 (46–63%) | 99% (95–100%) | 41% | 1 of 142 | 7/27 | 23/36 | 13/13 | 21/40 | 8/16 |
| generated, by the edit tool (Claude) | 146 of 179 (75–87%) | 95% (91–99%) | 49% | 0 of 76 | 40/50 | 25/28 | 34/43 | 37/47 | 10/11 |
| generated, by a script (Claude) | 146 of 179 (75–87%) | 95% (91–99%) | 49% | 0 of 76 | 40/50 | 25/28 | 34/43 | 37/47 | 10/11 |
| generated, by a script and tests (Claude) | 146 of 179 (75–87%) | 95% (91–99%) | 49% | 0 of 76 | 40/50 | 25/28 | 34/43 | 37/47 | 10/11 |
| generated, by Antigravity edit tool | 146 of 179 (75–87%) | 95% (91–99%) | 49% | 0 of 76 | 40/50 | 25/28 | 34/43 | 37/47 | 10/11 |
| generated, by Antigravity shell script | 146 of 179 (75–87%) | 95% (91–99%) | 49% | 0 of 76 | 40/50 | 25/28 | 34/43 | 37/47 | 10/11 |

### Drift: explicit warnings by kind of edit

| edit | zod | click | cobra | clap | flux |
| :-- | --: | --: | --: | --: | --: |
| rename | 6/6 | 5/5 | 6/6 | 6/6 | 3/3 |
| remove | 6/6 | 3/4 | 6/6 | 3/6 | 1/1 |
| hide | 5/5 | – | – | 6/6 | 3/3 |
| add a parameter | 5/6 | 4/4 | 4/5 | 4/4 | 1/1 |
| drop a parameter | 3/3 | 6/6 | 6/6 | 4/4 | broke nothing |
| reorder parameters | 4/6 | 5/5 | 3/5 | 6/6 | broke nothing |
| retype a parameter | 5/5 | 0/2 | 5/6 | 2/2 | 2/3 |
| retype the result | 2/4 | 1/1 | 1/5 | 0/5 | broke nothing |
| make it async | 3/5 | broke nothing | – | 5/6 | – |
| rename a field | 1/4 | 1/1 | 3/4 | 1/2 | broke nothing |

### Speed: typical time (slowest run)

| project | tool | first index | one question, from the shell | answer correct after an edit | question to a running server* | peak memory while indexing |
| :-- | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 2.9 s (3.0 s) | 280 ms (392 ms) | 415 ms (424 ms) | 68 ms (164 ms, 7.8 KB) | 763 MB |
| click | Plexer | 1.1 s (1.2 s) | 139 ms (174 ms) | 316 ms (324 ms) | 20 ms (47 ms, 7.8 KB) | 443 MB |
| cobra | Plexer | 732 ms (755 ms) | 122 ms (190 ms) | 228 ms (231 ms) | 21 ms (80 ms, 7.8 KB) | 205 MB |
| clap | Plexer | 2.4 s (2.4 s) | 212 ms (260 ms) | 651 ms (728 ms) | 40 ms (75 ms, 7.8 KB) | 750 MB |

### Speed: hook timings, typical time (slowest run)

| project | tool | Claude prompt | Claude edit (add) | Claude edit (inside) | Claude edit (rename) | Claude edit (largest file) | Claude stop | Antigravity pre-invocation | Antigravity post-tool | Antigravity stop |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 82 ms (135 ms) | 31 ms (43 ms) | 20 ms (87 ms) | 31 ms (41 ms) | 359 ms (434 ms) | 23 ms (24 ms) | 19 ms (56 ms) | 17 ms (62 ms) | 24 ms (243 ms) |
| click | Plexer | 36 ms (115 ms) | 34 ms (49 ms) | 25 ms (59 ms) | 44 ms (48 ms) | 78 ms (120 ms) | 24 ms (45 ms) | 31 ms (203 ms) | 17 ms (21 ms) | 24 ms (66 ms) |
| cobra | Plexer | 28 ms (93 ms) | 24 ms (30 ms) | 19 ms (35 ms) | 21 ms (25 ms) | 58 ms (81 ms) | 24 ms (38 ms) | 30 ms (132 ms) | 15 ms (22 ms) | 22 ms (25 ms) |
| clap | Plexer | 23 ms (84 ms) | 162 ms (183 ms) | 116 ms (194 ms) | 167 ms (249 ms) | 214 ms (313 ms) | 25 ms (103 ms) | 44 ms (512 ms) | 16 ms (20 ms) | 194 ms (305 ms) |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 post-edit hooks, 10 prompt/stop hooks. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** median output size in KB is shown alongside latency because each server returns a different payload size (Plexer `explore`, codegraph `codegraph_explore`, codebase-memory `search_graph`).

## 2026-12-29, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 31 s (all processes together: graph 87 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-29, AMD Ryzen 7 5800X 8-Core Processor, 4 cores, with plexer 4.0.0, codegraph 1.6.7, codebase-memory 0.13.0.

### Where Plexer loses, and where it wins

|  | Plexer | best other |
| :-- | --: | --: |
| Module-level values (file-level F1) | 90% | 92%, codebase-memory |
| Files that use a definition | 94% | 83%, codegraph |
| All definitions including module-level values (file-level F1) | 93% | 78%, codegraph |
| Files that use a definition, Luau | 82% | 13%, codebase-memory |

### Graph: which files use a definition?

| project | Plexer | codegraph | codebase-memory |
| :-- | --: | --: | --: |
| zod (typescript) | 84% (95% right, 75% found) ±3 | 68% (94% right, 53% found) ±5 | 44% (80% right, 30% found) ±6 |
| click (python) | 97% (100% right, 95% found) ±3 | 85% (99% right, 74% found) ±4 | 74% (80% right, 69% found) ±8 |
| httpx (python) | 94% (99% right, 90% found) ±3 | 71% (99% right, 55% found) ±7 | 60% (76% right, 49% found) ±6 |
| cobra (go) | 100% (100% right, 100% found) ±0 | 95% (99% right, 92% found) ±3 | 96% (92% right, 100% found) ±3 |
| gin (go) | 98% (100% right, 97% found) ±1 | 97% (99% right, 96% found) ±2 | 89% (86% right, 93% found) ±3 |
| clap (rust) | 89% (100% right, 80% found) ±3 | 83% (96% right, 74% found) ±3 | 65% (73% right, 58% found) ±5 |
| flux (luau) | 82% (70% right, 99% found) ±6 | 3% (18% right, 2% found) ±2 | 13% (22% right, 10% found) ±4 |
| **mean without Luau** | **94%** (93–95) | **83%** (81–85) | **71%** (69–74) |

### Graph: which functions use it?

| project | Plexer | codegraph | codebase-memory |
| :-- | --: | --: | --: |
| zod (typescript) | 92% (99% right, 87% found) | 79% (98% right, 66% found) | 65% (73% right, 58% found) |
| click (python) | 98% (100% right, 97% found) | 87% (100% right, 78% found) | 63% (69% right, 58% found) |
| httpx (python) | 89% (100% right, 81% found) | 67% (99% right, 51% found) | 53% (64% right, 46% found) |
| cobra (go) | 100% (100% right, 100% found) | 92% (100% right, 85% found) | 96% (93% right, 99% found) |
| gin (go) | 99% (100% right, 99% found) | 90% (100% right, 81% found) | 89% (85% right, 93% found) |
| clap (rust) | 94% (99% right, 89% found) | 82% (93% right, 73% found) | 63% (72% right, 56% found) |
| flux (luau) | 92% (86% right, 99% found) | 23% (90% right, 13% found) | 13% (70% right, 7% found) |
| **mean without Luau** | **95%** (94–97) | **83%** (80–86) | **71%** (68–74) |

### Graph: module-level values (file-level F1)

| project | Plexer | codegraph | codebase-memory |
| :-- | --: | --: | --: |
| zod (typescript) | 65% (71% right, 61% found) | 15% (29% right, 10% found) | 88% (87% right, 88% found) |
| click (python) | 100% (100% right, 100% found) | 48% (100% right, 31% found) | 100% (100% right, 100% found) |
| httpx (python) | 98% (100% right, 96% found) | 0% (– right, 0% found) | 91% (83% right, 100% found) |
| cobra (go) | 100% (100% right, 100% found) | 2% (100% right, 1% found) | 100% (100% right, 100% found) |
| gin (go) | 100% (100% right, 99% found) | 2% (100% right, 1% found) | 84% (99% right, 73% found) |
| clap (rust) | 75% (100% right, 60% found) | 0% (– right, 0% found) | 89% (100% right, 80% found) |
| flux (luau) | 38% (25% right, 78% found) | 0% (0% right, 0% found) | 0% (– right, 0% found) |
| **mean without Luau** | **90%** (83–95) | **11%** (4–19) | **92%** (89–96) |

### Graph: all definitions including module-level values (file-level F1)

| project | Plexer | codegraph | codebase-memory |
| :-- | --: | --: | --: |
| zod (typescript) | 81% (91% right, 73% found) | 61% (87% right, 47% found) | 53% (82% right, 39% found) |
| click (python) | 97% (100% right, 95% found) | 84% (99% right, 73% found) | 75% (81% right, 70% found) |
| httpx (python) | 95% (99% right, 91% found) | 67% (99% right, 51% found) | 63% (77% right, 54% found) |
| cobra (go) | 100% (100% right, 100% found) | 84% (99% right, 73% found) | 97% (94% right, 100% found) |
| gin (go) | 99% (100% right, 97% found) | 89% (99% right, 80% found) | 89% (88% right, 90% found) |
| clap (rust) | 89% (100% right, 80% found) | 83% (96% right, 73% found) | 65% (73% right, 59% found) |
| flux (luau) | 73% (59% right, 96% found) | 3% (18% right, 2% found) | 12% (22% right, 8% found) |
| **mean without Luau** | **93%** (92–94) | **78%** (76–80) | **74%** (71–76) |

### Graph: share of files found, by kind of use, without Luau

|  | Plexer | codegraph | codebase-memory |
| :-- | --: | --: | --: |
| calls | 81% | 74% | 45% |
| uses of types | 85% | 54% | 58% |
| names defined more than once | 70% | 56% | 23% |
| uses of module-level values | 70% | 8% | 88% |

## 2026-12-29, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 113 s (all processes together: retrieval 392 s, plain 36 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-29, AMD Ryzen 7 5800X 8-Core Processor, 4 cores, with plexer 4.0.0.

### Retrieval: 138 requests that do not name the code (main score)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 51% (43–59) | 52% (44–61) | 71% (63–78) | 11% / 21% / 28% | 76% | 68% | 83% | 57% | 30% | 71% | 7.0 KB |
| Plexer `prompt hook` (alternative) | 44% (36–52) | 54% (45–62) | 54% (45–62) | 9% / 13% / 13% | 59% | 57% | 68% | 34% | 14% | 54% | 2.3 KB |

### Retrieval: 22 requests that name the code (easy)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 80% (68–92) | 82% (70–94) | 92% (85–99) | 41% / 65% / 70% | 88% | 96% | 93% | 100% | 70% | 92% | 7.8 KB |
| Plexer `prompt hook` (alternative) | 73% (58–88) | 80% (64–93) | 80% (64–93) | 44% / 49% / 49% | 85% | 95% | 44% | 100% | 51% | 80% | 2.9 KB |

### Retrieval: 45 everyday questions, one right place is enough

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 53% (38–67) | 53% (38–67) | 76% (62–89) | 20% / 29% / 38% | 67% | 87% | 73% | 75% | 67% | 100% | 67% | 67% | 67% | 38% | 7.1 KB |
| Plexer `prompt hook` | 53% (38–67) | 56% (42–69) | 56% (42–69) | 22% / 22% / 22% | 33% | 67% | 67% | 42% | 56% | 67% | 67% | 67% | 33% | 22% | 2.7 KB |

### Retrieval: requests that have nothing to do with the project

Primary score: **named no code** (a short answer that still names unrelated code files fails).

| tool | named no code | code files named | answer size | under 1 KB (secondary) |
| :-- | --: | --: | --: | --: |
| Plexer `explore` | 19 of 24 | 3.9 | 1.8 KB | 19 of 24 |
| Plexer `prompt hook` | 19 of 24 | 2.2 | 0.5 KB | 19 of 24 |

## 2026-12-30, zod, click, httpx, cobra, gin, clap, flux

The run failed and showed no scores.

## 2026-12-30, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 41 s (all processes together: graph 114 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-30, AMD Ryzen 7 5800X 8-Core Processor, 4 cores, with plexer 4.0.0, codegraph 1.6.7, codebase-memory 0.13.0.

### Where Plexer loses, and where it wins

|  | Plexer | best other |
| :-- | --: | --: |
| Module-level values (file-level F1) | 90% | 92%, codebase-memory |
| Files that use a definition | 94% | 83%, codegraph |
| All definitions including module-level values (file-level F1) | 94% | 78%, codegraph |
| Files that use a definition, Luau | 77% | 13%, codebase-memory |

### Graph: which files use a definition?

| project | Plexer | codegraph | codebase-memory |
| :-- | --: | --: | --: |
| zod (typescript) | 84% (95% right, 75% found) ±3 | 68% (94% right, 53% found) ±5 | 44% (80% right, 30% found) ±6 |
| click (python) | 99% (100% right, 99% found) ±0 | 85% (99% right, 74% found) ±4 | 74% (80% right, 69% found) ±7 |
| httpx (python) | 94% (99% right, 90% found) ±3 | 71% (99% right, 55% found) ±7 | 60% (76% right, 49% found) ±6 |
| cobra (go) | 100% (100% right, 100% found) ±0 | 95% (99% right, 92% found) ±3 | 96% (92% right, 100% found) ±4 |
| gin (go) | 98% (100% right, 97% found) ±1 | 97% (99% right, 96% found) ±2 | 89% (86% right, 93% found) ±3 |
| clap (rust) | 89% (99% right, 81% found) ±3 | 83% (96% right, 74% found) ±3 | 65% (73% right, 58% found) ±5 |
| flux (luau) | 77% (75% right, 78% found) ±6 | 3% (18% right, 2% found) ±2 | 13% (22% right, 10% found) ±4 |
| **mean without Luau** | **94%** (93–95) | **83%** (81–85) | **71%** (69–74) |

### Graph: which functions use it?

| project | Plexer | codegraph | codebase-memory |
| :-- | --: | --: | --: |
| zod (typescript) | 92% (99% right, 87% found) | 79% (98% right, 66% found) | 65% (73% right, 58% found) |
| click (python) | 100% (100% right, 99% found) | 87% (100% right, 78% found) | 63% (69% right, 58% found) |
| httpx (python) | 89% (100% right, 81% found) | 67% (99% right, 51% found) | 53% (64% right, 46% found) |
| cobra (go) | 100% (100% right, 100% found) | 92% (100% right, 85% found) | 96% (93% right, 99% found) |
| gin (go) | 99% (100% right, 99% found) | 90% (100% right, 81% found) | 89% (85% right, 93% found) |
| clap (rust) | 94% (99% right, 89% found) | 82% (93% right, 73% found) | 63% (72% right, 56% found) |
| flux (luau) | 92% (89% right, 96% found) | 23% (90% right, 13% found) | 13% (70% right, 7% found) |
| **mean without Luau** | **96%** (94–97) | **83%** (80–86) | **71%** (69–74) |

### Graph: module-level values (file-level F1)

| project | Plexer | codegraph | codebase-memory |
| :-- | --: | --: | --: |
| zod (typescript) | 65% (71% right, 61% found) | 15% (29% right, 10% found) | 88% (87% right, 88% found) |
| click (python) | 100% (100% right, 100% found) | 48% (100% right, 31% found) | 100% (100% right, 100% found) |
| httpx (python) | 98% (100% right, 96% found) | 0% (– right, 0% found) | 91% (83% right, 100% found) |
| cobra (go) | 100% (100% right, 100% found) | 2% (100% right, 1% found) | 100% (100% right, 100% found) |
| gin (go) | 100% (100% right, 99% found) | 2% (100% right, 1% found) | 84% (99% right, 73% found) |
| clap (rust) | 75% (100% right, 60% found) | 0% (– right, 0% found) | 89% (100% right, 80% found) |
| flux (luau) | 36% (23% right, 80% found) | 0% (0% right, 0% found) | 0% (– right, 0% found) |
| **mean without Luau** | **90%** (83–95) | **11%** (4–19) | **92%** (89–96) |

### Graph: all definitions including module-level values (file-level F1)

| project | Plexer | codegraph | codebase-memory |
| :-- | --: | --: | --: |
| zod (typescript) | 81% (91% right, 73% found) | 61% (87% right, 47% found) | 53% (82% right, 39% found) |
| click (python) | 99% (100% right, 99% found) | 84% (99% right, 73% found) | 75% (81% right, 70% found) |
| httpx (python) | 95% (99% right, 91% found) | 67% (99% right, 51% found) | 63% (77% right, 54% found) |
| cobra (go) | 100% (100% right, 100% found) | 84% (99% right, 73% found) | 97% (94% right, 100% found) |
| gin (go) | 99% (100% right, 97% found) | 89% (99% right, 80% found) | 89% (88% right, 90% found) |
| clap (rust) | 89% (99% right, 81% found) | 83% (96% right, 73% found) | 65% (73% right, 59% found) |
| flux (luau) | 66% (58% right, 78% found) | 3% (18% right, 2% found) | 12% (22% right, 8% found) |
| **mean without Luau** | **94%** (93–95) | **78%** (76–80) | **74%** (71–76) |

### Graph: share of files found, by kind of use, without Luau

|  | Plexer | codegraph | codebase-memory |
| :-- | --: | --: | --: |
| calls | 82% | 74% | 45% |
| uses of types | 85% | 54% | 58% |
| names defined more than once | 71% | 56% | 23% |
| uses of module-level values | 70% | 8% | 88% |

## 2026-12-30, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 1880 s (all processes together: drift 6049 s, retrieval 546 s, plain 51 s, graph 20 s, speed 209 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-30, AMD Ryzen 7 5800X 8-Core Processor, 4 cores, with plexer 4.0.0.

### Graph: which files use a definition?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 84% (95% right, 75% found) ±3 |
| click (python) | 99% (100% right, 99% found) ±0 |
| httpx (python) | 94% (99% right, 90% found) ±3 |
| cobra (go) | 100% (100% right, 100% found) ±0 |
| gin (go) | 98% (100% right, 97% found) ±1 |
| clap (rust) | 89% (99% right, 81% found) ±3 |
| flux (luau) | 77% (75% right, 78% found) ±6 |
| **mean without Luau** | **94%** (93–95) |

### Graph: which functions use it?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 92% (99% right, 87% found) |
| click (python) | 100% (100% right, 99% found) |
| httpx (python) | 89% (100% right, 81% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 99% found) |
| clap (rust) | 94% (99% right, 89% found) |
| flux (luau) | 92% (89% right, 96% found) |
| **mean without Luau** | **96%** (94–97) |

### Graph: module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 65% (71% right, 61% found) |
| click (python) | 100% (100% right, 100% found) |
| httpx (python) | 98% (100% right, 96% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 100% (100% right, 99% found) |
| clap (rust) | 75% (100% right, 60% found) |
| flux (luau) | 36% (23% right, 80% found) |
| **mean without Luau** | **90%** (83–95) |

### Graph: all definitions including module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 81% (91% right, 73% found) |
| click (python) | 99% (100% right, 99% found) |
| httpx (python) | 95% (99% right, 91% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 97% found) |
| clap (rust) | 89% (99% right, 81% found) |
| flux (luau) | 66% (58% right, 78% found) |
| **mean without Luau** | **94%** (93–95) |

### Graph: share of files found, by kind of use, without Luau

|  | Plexer |
| :-- | --: |
| calls | 82% |
| uses of types | 85% |
| names defined more than once | 71% |
| uses of module-level values | 70% |

### Retrieval: 138 requests that do not name the code (main score)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 51% (43–59) | 53% (44–62) | 68% (60–76) | 11% / 21% / 28% | 72% | 68% | 79% | 55% | 30% | 68% | 7.0 KB |
| Plexer `prompt hook` (alternative) | 43% (36–52) | 55% (46–63) | 55% (46–63) | 9% / 12% / 12% | 59% | 60% | 71% | 32% | 14% | 55% | 2.3 KB |

### Retrieval: 22 requests that name the code (easy)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 80% (68–92) | 82% (70–94) | 87% (75–97) | 41% / 65% / 69% | 88% | 96% | 73% | 75% | 69% | 87% | 7.8 KB |
| Plexer `prompt hook` (alternative) | 73% (58–88) | 80% (64–93) | 80% (64–93) | 44% / 49% / 49% | 85% | 95% | 44% | 100% | 51% | 80% | 2.9 KB |

### Retrieval: 45 everyday questions, one right place is enough

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 56% (42–69) | 56% (42–69) | 69% (56–82) | 22% / 29% / 36% | 60% | 80% | 67% | 58% | 67% | 100% | 67% | 67% | 33% | 36% | 7.1 KB |
| Plexer `prompt hook` | 53% (38–67) | 58% (44–71) | 58% (44–71) | 22% / 22% / 22% | 40% | 67% | 67% | 42% | 67% | 67% | 67% | 67% | 33% | 22% | 2.7 KB |

### Retrieval: requests that have nothing to do with the project

Primary score: **named no code** (a short answer that still names unrelated code files fails).

| tool | named no code | code files named | answer size | under 1 KB (secondary) |
| :-- | --: | --: | --: | --: |
| Plexer `explore` | 19 of 24 | 3.4 | 1.8 KB | 19 of 24 |
| Plexer `prompt hook` | 19 of 24 | 2.2 | 0.5 KB | 19 of 24 |

### Drift: 332 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: zod 27 of 502 (170 commits could not be checked), click 36 of 589 (262 commits could not be checked), cobra 13 of 239 (151 commits could not be checked), clap 40 of 442 (93 commits could not be checked), flux 16 of 180 (4 commits could not be checked) edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 462 of all 684 edits below. Half of those notes are under 578 bytes and 95% under 1507. Of the real edits that broke nothing, 35 of 142 got a note. 155 edits count neither as breaking nor as harmless, because the checker could not tell. In 233 edits the edited file has errors of its own, which can keep a checker from reading others. There, 57 files that Plexer named and the checker did not count neither as right nor as wrong. 76 warnings named files that no checker covers.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 77 of 132 (50–67%) | 100% (100–100%) | 44% | 0 of 142 | 9/27 | 23/36 | 13/13 | 24/40 | 8/16 |
| Plexer, any file it lists | 98 of 132 (66–81%) | 50% (42–59%) | 64% | 20 of 142 | 15/27 | 27/36 | 13/13 | 31/40 | 12/16 |
| search for names no longer declared | 67 of 132 (42–59%) | 8% (5–15%) | 47% | 13 of 142 | 5/27 | 24/36 | 10/13 | 18/40 | 10/16 |
| search for names on changed declarations | 97 of 132 (66–81%) | 5% (3–8%) | 67% | 37 of 142 | 12/27 | 31/36 | 12/13 | 28/40 | 14/16 |

### Drift: 352 generated edits

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 148 of 179 (76–88%) | 97% (93–100%) | 47% | 0 of 76 | 38/50 | 25/28 | 38/43 | 38/47 | 9/11 |
| Plexer, any file it lists | 166 of 179 (89–96%) | 63% (55–71%) | 55% | 20 of 76 | 44/50 | 25/28 | 41/43 | 47/47 | 9/11 |
| search for names no longer declared | 43 of 179 (18–30%) | 13% (7–38%) | 16% | 0 of 76 | 6/50 | 9/28 | 13/43 | 11/47 | 4/11 |
| search for names on changed declarations | 148 of 179 (77–88%) | 8% (5–14%) | 72% | 41 of 76 | 36/50 | 21/28 | 40/43 | 40/47 | 11/11 |

### Drift: by edit method and host (Claude vs Antigravity)

Plexer's explicit final-state warnings. "And tests" means that the command ran on until Plexer had read the new code. Antigravity replays `agy-pre-invocation` -> `agy-pre-tool` -> `agy-post-tool` -> `agy-pre-invocation` -> `agy-stop` without `originalFile`.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| real, by the edit tool (Claude) | 77 of 132 (50–67%) | 100% (100–100%) | 44% | 0 of 142 | 9/27 | 23/36 | 13/13 | 24/40 | 8/16 |
| real, by a script (Claude) | 77 of 132 (50–67%) | 100% (100–100%) | 44% | 0 of 142 | 9/27 | 23/36 | 13/13 | 24/40 | 8/16 |
| real, by a script and tests (Claude) | 77 of 132 (50–67%) | 100% (100–100%) | 44% | 0 of 142 | 9/27 | 23/36 | 13/13 | 24/40 | 8/16 |
| real, by Antigravity edit tool | 77 of 132 (50–67%) | 100% (100–100%) | 44% | 0 of 142 | 9/27 | 23/36 | 13/13 | 24/40 | 8/16 |
| real, by Antigravity shell script | 77 of 132 (50–67%) | 100% (100–100%) | 44% | 0 of 142 | 9/27 | 23/36 | 13/13 | 24/40 | 8/16 |
| generated, by the edit tool (Claude) | 148 of 179 (76–88%) | 97% (93–100%) | 47% | 0 of 76 | 38/50 | 25/28 | 38/43 | 38/47 | 9/11 |
| generated, by a script (Claude) | 148 of 179 (76–88%) | 97% (93–100%) | 47% | 0 of 76 | 38/50 | 25/28 | 38/43 | 38/47 | 9/11 |
| generated, by a script and tests (Claude) | 148 of 179 (76–88%) | 97% (93–100%) | 47% | 0 of 76 | 38/50 | 25/28 | 38/43 | 38/47 | 9/11 |
| generated, by Antigravity edit tool | 148 of 179 (76–88%) | 95% (91–99%) | 49% | 0 of 76 | 38/50 | 25/28 | 38/43 | 38/47 | 9/11 |
| generated, by Antigravity shell script | 148 of 179 (76–88%) | 95% (91–99%) | 49% | 0 of 76 | 38/50 | 25/28 | 38/43 | 38/47 | 9/11 |

### Drift: explicit warnings by kind of edit

| edit | zod | click | cobra | clap | flux |
| :-- | --: | --: | --: | --: | --: |
| rename | 6/6 | 5/5 | 6/6 | 6/6 | 3/3 |
| remove | 6/6 | 3/4 | 6/6 | 3/6 | 1/1 |
| hide | 5/5 | – | – | 6/6 | 3/3 |
| add a parameter | 5/6 | 4/4 | 5/5 | 4/4 | 1/1 |
| drop a parameter | 3/3 | 6/6 | 6/6 | 4/4 | broke nothing |
| reorder parameters | 4/6 | 5/5 | 5/5 | 6/6 | broke nothing |
| retype a parameter | 3/5 | 0/2 | 5/6 | 2/2 | 1/3 |
| retype the result | 2/4 | 1/1 | 2/5 | 0/5 | broke nothing |
| make it async | 3/5 | broke nothing | – | 5/6 | – |
| rename a field | 1/4 | 1/1 | 3/4 | 2/2 | broke nothing |

### Speed: typical time (slowest run)

| project | tool | first index | one question, from the shell | answer correct after an edit | question to a running server* | peak memory while indexing |
| :-- | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 4.0 s (4.5 s) | 345 ms (532 ms) | 549 ms (588 ms) | 72 ms (177 ms, 7.8 KB) | 784 MB |
| click | Plexer | 1.5 s (1.8 s) | 195 ms (243 ms) | 491 ms (571 ms) | 33 ms (74 ms, 7.8 KB) | 434 MB |
| cobra | Plexer | 854 ms (895 ms) | 159 ms (222 ms) | 288 ms (292 ms) | 29 ms (79 ms, 7.8 KB) | 192 MB |
| clap | Plexer | 3.1 s (3.3 s) | 271 ms (377 ms) | 955 ms (1.0 s) | 51 ms (156 ms, 7.8 KB) | 824 MB |

### Speed: hook timings, typical time (slowest run)

| project | tool | Claude prompt | Claude edit (add) | Claude edit (inside) | Claude edit (rename) | Claude edit (largest file) | Claude stop | Antigravity pre-invocation | Antigravity post-tool | Antigravity stop |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 21 ms (31 ms) | 56 ms (118 ms) | 23 ms (97 ms) | 44 ms (63 ms) | 644 ms (763 ms) | 36 ms (72 ms) | 22 ms (776 ms) | 16 ms (243 ms) | 35 ms (37 ms) |
| click | Plexer | 39 ms (89 ms) | 63 ms (71 ms) | 32 ms (84 ms) | 56 ms (74 ms) | 106 ms (124 ms) | 37 ms (47 ms) | 43 ms (73 ms) | 17 ms (21 ms) | 40 ms (122 ms) |
| cobra | Plexer | 57 ms (115 ms) | 49 ms (92 ms) | 21 ms (41 ms) | 45 ms (55 ms) | 88 ms (110 ms) | 46 ms (117 ms) | 44 ms (340 ms) | 25 ms (45 ms) | 67 ms (144 ms) |
| clap | Plexer | 32 ms (41 ms) | 434 ms (651 ms) | 257 ms (400 ms) | 419 ms (579 ms) | 561 ms (659 ms) | 61 ms (65 ms) | 33 ms (784 ms) | 29 ms (635 ms) | 595 ms (738 ms) |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 post-edit hooks, 10 prompt/stop hooks. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** median output size in KB is shown alongside latency because each server returns a different payload size (Plexer `explore`, codegraph `codegraph_explore`, codebase-memory `search_graph`).

## 2026-12-30, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 1748 s (all processes together: drift 5745 s, retrieval 508 s, plain 59 s, graph 21 s, speed 163 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-30, AMD Ryzen 7 5800X 8-Core Processor, 4 cores, with plexer 4.0.0.

### Graph: which files use a definition?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 84% (95% right, 75% found) ±3 |
| click (python) | 99% (100% right, 99% found) ±0 |
| httpx (python) | 94% (99% right, 90% found) ±3 |
| cobra (go) | 100% (100% right, 100% found) ±0 |
| gin (go) | 98% (100% right, 97% found) ±1 |
| clap (rust) | 89% (99% right, 81% found) ±3 |
| flux (luau) | 59% (47% right, 78% found) ±9 |
| **mean without Luau** | **94%** (93–95) |

### Graph: which functions use it?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 92% (99% right, 87% found) |
| click (python) | 100% (100% right, 99% found) |
| httpx (python) | 89% (100% right, 81% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 99% found) |
| clap (rust) | 94% (99% right, 89% found) |
| flux (luau) | 89% (83% right, 96% found) |
| **mean without Luau** | **96%** (94–97) |

### Graph: module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 65% (71% right, 61% found) |
| click (python) | 100% (100% right, 100% found) |
| httpx (python) | 98% (100% right, 96% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 100% (100% right, 99% found) |
| clap (rust) | 75% (100% right, 60% found) |
| flux (luau) | 36% (23% right, 80% found) |
| **mean without Luau** | **90%** (83–95) |

### Graph: all definitions including module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 81% (91% right, 73% found) |
| click (python) | 99% (100% right, 99% found) |
| httpx (python) | 95% (99% right, 91% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 97% found) |
| clap (rust) | 89% (99% right, 81% found) |
| flux (luau) | 54% (41% right, 78% found) |
| **mean without Luau** | **94%** (93–95) |

### Graph: share of files found, by kind of use, without Luau

|  | Plexer |
| :-- | --: |
| calls | 82% |
| uses of types | 85% |
| names defined more than once | 71% |
| uses of module-level values | 70% |

### Retrieval: 138 requests that do not name the code (main score)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 52% (43–60) | 53% (45–61) | 68% (61–76) | 12% / 20% / 24% | 71% | 68% | 80% | 57% | 26% | 68% | 7.0 KB |
| Plexer `prompt hook` (alternative) | 44% (37–53) | 55% (47–64) | 55% (47–64) | 10% / 12% / 12% | 55% | 61% | 71% | 35% | 13% | 55% | 2.4 KB |

### Retrieval: 22 requests that name the code (easy)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 80% (68–92) | 82% (70–94) | 87% (77–97) | 38% / 61% / 65% | 90% | 96% | 67% | 100% | 64% | 87% | 7.8 KB |
| Plexer `prompt hook` (alternative) | 72% (57–88) | 80% (64–93) | 80% (64–93) | 44% / 48% / 48% | 85% | 95% | 44% | 100% | 53% | 80% | 2.9 KB |

### Retrieval: 45 everyday questions, one right place is enough

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 56% (42–69) | 56% (42–69) | 71% (58–84) | 22% / 33% / 40% | 60% | 80% | 73% | 58% | 78% | 100% | 67% | 67% | 33% | 40% | 7.1 KB |
| Plexer `prompt hook` | 53% (38–67) | 58% (44–71) | 58% (44–71) | 22% / 22% / 22% | 40% | 67% | 67% | 42% | 67% | 67% | 67% | 67% | 33% | 22% | 2.7 KB |

### Retrieval: requests that have nothing to do with the project

Primary score: **named no code** (a short answer that still names unrelated code files fails).

| tool | named no code | code files named | answer size | under 1 KB (secondary) |
| :-- | --: | --: | --: | --: |
| Plexer `explore` | 19 of 24 | 4.9 | 1.8 KB | 19 of 24 |
| Plexer `prompt hook` | 19 of 24 | 2.2 | 0.5 KB | 19 of 24 |

### Drift: 332 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: zod 27 of 502 (170 commits could not be checked), click 36 of 589 (262 commits could not be checked), cobra 13 of 239 (151 commits could not be checked), clap 40 of 442 (93 commits could not be checked), flux 16 of 180 (4 commits could not be checked) edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 483 of all 684 edits below. Half of those notes are under 593 bytes and 95% under 1970. Of the real edits that broke nothing, 46 of 142 got a note. 155 edits count neither as breaking nor as harmless, because the checker could not tell. In 233 edits the edited file has errors of its own, which can keep a checker from reading others. There, 58 files that Plexer named and the checker did not count neither as right nor as wrong. 76 warnings named files that no checker covers.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 82 of 132 (53–70%) | 100% (100–100%) | 50% | 0 of 142 | 9/27 | 24/36 | 13/13 | 28/40 | 8/16 |
| Plexer, any file it lists | 107 of 132 (75–88%) | 44% (37–53%) | 72% | 29 of 142 | 15/27 | 32/36 | 13/13 | 34/40 | 13/16 |
| search for names no longer declared | 67 of 132 (42–59%) | 8% (5–15%) | 47% | 13 of 142 | 5/27 | 24/36 | 10/13 | 18/40 | 10/16 |
| search for names on changed declarations | 97 of 132 (66–81%) | 5% (3–8%) | 67% | 37 of 142 | 12/27 | 31/36 | 12/13 | 28/40 | 14/16 |

### Drift: 352 generated edits

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 148 of 179 (76–88%) | 96% (92–99%) | 48% | 0 of 76 | 38/50 | 25/28 | 38/43 | 38/47 | 9/11 |
| Plexer, any file it lists | 166 of 179 (89–96%) | 62% (54–69%) | 56% | 24 of 76 | 44/50 | 25/28 | 41/43 | 47/47 | 9/11 |
| search for names no longer declared | 43 of 179 (18–30%) | 13% (7–38%) | 16% | 0 of 76 | 6/50 | 9/28 | 13/43 | 11/47 | 4/11 |
| search for names on changed declarations | 148 of 179 (77–88%) | 8% (5–14%) | 72% | 41 of 76 | 36/50 | 21/28 | 40/43 | 40/47 | 11/11 |

### Drift: by edit method and host (Claude vs Antigravity)

Plexer's explicit final-state warnings. "And tests" means that the command ran on until Plexer had read the new code. Antigravity replays `agy-pre-invocation` -> `agy-pre-tool` -> `agy-post-tool` -> `agy-pre-invocation` -> `agy-stop` without `originalFile`.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| real, by the edit tool (Claude) | 82 of 132 (53–70%) | 100% (100–100%) | 50% | 0 of 142 | 9/27 | 24/36 | 13/13 | 28/40 | 8/16 |
| real, by a script (Claude) | 82 of 132 (53–70%) | 100% (100–100%) | 49% | 0 of 142 | 9/27 | 24/36 | 13/13 | 28/40 | 8/16 |
| real, by a script and tests (Claude) | 82 of 132 (53–70%) | 100% (100–100%) | 49% | 0 of 142 | 9/27 | 24/36 | 13/13 | 28/40 | 8/16 |
| real, by Antigravity edit tool | 82 of 132 (53–70%) | 100% (100–100%) | 50% | 0 of 142 | 9/27 | 24/36 | 13/13 | 28/40 | 8/16 |
| real, by Antigravity shell script | 82 of 132 (53–70%) | 100% (100–100%) | 49% | 0 of 142 | 9/27 | 24/36 | 13/13 | 28/40 | 8/16 |
| generated, by the edit tool (Claude) | 148 of 179 (76–88%) | 96% (92–99%) | 48% | 0 of 76 | 38/50 | 25/28 | 38/43 | 38/47 | 9/11 |
| generated, by a script (Claude) | 148 of 179 (76–88%) | 96% (92–99%) | 48% | 0 of 76 | 38/50 | 25/28 | 38/43 | 38/47 | 9/11 |
| generated, by a script and tests (Claude) | 148 of 179 (76–88%) | 96% (92–99%) | 48% | 0 of 76 | 38/50 | 25/28 | 38/43 | 38/47 | 9/11 |
| generated, by Antigravity edit tool | 148 of 179 (76–88%) | 95% (91–99%) | 49% | 0 of 76 | 38/50 | 25/28 | 38/43 | 38/47 | 9/11 |
| generated, by Antigravity shell script | 148 of 179 (76–88%) | 95% (91–99%) | 49% | 0 of 76 | 38/50 | 25/28 | 38/43 | 38/47 | 9/11 |

### Drift: explicit warnings by kind of edit

| edit | zod | click | cobra | clap | flux |
| :-- | --: | --: | --: | --: | --: |
| rename | 6/6 | 5/5 | 6/6 | 6/6 | 3/3 |
| remove | 6/6 | 3/4 | 6/6 | 3/6 | 1/1 |
| hide | 5/5 | – | – | 6/6 | 3/3 |
| add a parameter | 5/6 | 4/4 | 5/5 | 4/4 | 1/1 |
| drop a parameter | 3/3 | 6/6 | 6/6 | 4/4 | broke nothing |
| reorder parameters | 4/6 | 5/5 | 5/5 | 6/6 | broke nothing |
| retype a parameter | 3/5 | 0/2 | 5/6 | 2/2 | 1/3 |
| retype the result | 2/4 | 1/1 | 2/5 | 0/5 | broke nothing |
| make it async | 3/5 | broke nothing | – | 5/6 | – |
| rename a field | 1/4 | 1/1 | 3/4 | 2/2 | broke nothing |

### Speed: typical time (slowest run)

| project | tool | first index | one question, from the shell | answer correct after an edit | question to a running server* | peak memory while indexing |
| :-- | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 3.9 s (4.5 s) | 407 ms (504 ms) | 557 ms (656 ms) | 110 ms (213 ms, 7.8 KB) | 779 MB |
| click | Plexer | 1.4 s (1.6 s) | 205 ms (271 ms) | 397 ms (420 ms) | 37 ms (69 ms, 7.8 KB) | 433 MB |
| cobra | Plexer | 822 ms (860 ms) | 177 ms (214 ms) | 247 ms (255 ms) | 46 ms (89 ms, 7.8 KB) | 187 MB |
| clap | Plexer | 2.9 s (3.1 s) | 269 ms (391 ms) | 793 ms (840 ms) | 45 ms (98 ms, 7.8 KB) | 782 MB |

### Speed: hook timings, typical time (slowest run)

| project | tool | Claude prompt | Claude edit (add) | Claude edit (inside) | Claude edit (rename) | Claude edit (largest file) | Claude stop | Antigravity pre-invocation | Antigravity post-tool | Antigravity stop |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 109 ms (233 ms) | 10 ms (15 ms) | 9 ms (12 ms) | 27 ms (37 ms) | 257 ms (418 ms) | 24 ms (54 ms) | 102 ms (952 ms) | 4 ms (5 ms) | 24 ms (88 ms) |
| click | Plexer | 30 ms (85 ms) | 16 ms (22 ms) | 15 ms (19 ms) | 37 ms (66 ms) | 53 ms (60 ms) | 24 ms (49 ms) | 32 ms (461 ms) | 4 ms (4 ms) | 32 ms (49 ms) |
| cobra | Plexer | 28 ms (64 ms) | 8 ms (11 ms) | 7 ms (9 ms) | 30 ms (44 ms) | 33 ms (44 ms) | 24 ms (32 ms) | 26 ms (368 ms) | 4 ms (5 ms) | 60 ms (116 ms) |
| clap | Plexer | 38 ms (66 ms) | 117 ms (148 ms) | 116 ms (283 ms) | 174 ms (324 ms) | 213 ms (272 ms) | 23 ms (26 ms) | 43 ms (827 ms) | 4 ms (5 ms) | 211 ms (298 ms) |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 post-edit hooks, 10 prompt/stop hooks. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** median output size in KB is shown alongside latency because each server returns a different payload size (Plexer `explore`, codegraph `codegraph_explore`, codebase-memory `search_graph`).

## 2026-12-30, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 442 s (all processes together: retrieval 654 s, plain 64 s, graph 24 s, speed 249 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-30, AMD Ryzen 7 5800X 8-Core Processor, 4 cores, with plexer 4.0.0.

Wave 7.1 locked look at `54c5d78` (`graph,retrieval,speed`). Drift is carried forward unchanged from Wave 7 (`7e50549`: 82/132 real explicit at 100% precision / 0 FA, 148/179 generated explicit at 0 FA) because `54c5d78` did not modify `src/blast/*`. Note on speed timings: host load average was ~32.7 from unrelated background workloads during this run, scaling untouched baselines (`first index`, `stop`, `post-tool`) ~1.5x to 2.1x vs `7e50549`.

### Graph: which files use a definition?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 84% (95% right, 75% found) ±3 |
| click (python) | 99% (100% right, 99% found) ±0 |
| httpx (python) | 94% (99% right, 90% found) ±3 |
| cobra (go) | 100% (100% right, 100% found) ±0 |
| gin (go) | 98% (100% right, 97% found) ±1 |
| clap (rust) | 89% (99% right, 81% found) ±3 |
| flux (luau) | 67% (59% right, 78% found) ±6 |
| **mean without Luau** | **94%** (93–95) |

### Graph: which functions use it?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 92% (99% right, 87% found) |
| click (python) | 100% (100% right, 99% found) |
| httpx (python) | 89% (100% right, 81% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 99% found) |
| clap (rust) | 94% (99% right, 89% found) |
| flux (luau) | 90% (85% right, 96% found) |
| **mean without Luau** | **96%** (94–97) |

### Graph: module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 65% (71% right, 61% found) |
| click (python) | 100% (100% right, 100% found) |
| httpx (python) | 98% (100% right, 96% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 100% (100% right, 99% found) |
| clap (rust) | 75% (100% right, 60% found) |
| flux (luau) | 36% (23% right, 80% found) |
| **mean without Luau** | **90%** (83–95) |

### Graph: all definitions including module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 81% (91% right, 73% found) |
| click (python) | 99% (100% right, 99% found) |
| httpx (python) | 95% (99% right, 91% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 97% found) |
| clap (rust) | 89% (99% right, 81% found) |
| flux (luau) | 60% (49% right, 78% found) |
| **mean without Luau** | **94%** (93–95) |

### Graph: share of files found, by kind of use, without Luau

|  | Plexer |
| :-- | --: |
| calls | 82% |
| uses of types | 85% |
| names defined more than once | 71% |
| uses of module-level values | 70% |

### Retrieval: 138 requests that do not name the code (main score)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 52% (43–60) | 53% (45–61) | 68% (61–76) | 12% / 20% / 24% | 71% | 68% | 80% | 57% | 26% | 68% | 7.0 KB |
| Plexer `prompt hook` (alternative) | 44% (37–53) | 55% (47–64) | 55% (47–64) | 10% / 12% / 12% | 55% | 61% | 71% | 35% | 13% | 55% | 2.4 KB |

### Retrieval: 22 requests that name the code (easy)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 80% (68–92) | 82% (70–94) | 87% (77–97) | 38% / 61% / 65% | 90% | 96% | 67% | 100% | 64% | 87% | 7.8 KB |
| Plexer `prompt hook` (alternative) | 72% (57–88) | 80% (64–93) | 80% (64–93) | 44% / 48% / 48% | 85% | 95% | 44% | 100% | 53% | 80% | 2.9 KB |

### Retrieval: 45 everyday questions, one right place is enough

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 56% (42–69) | 56% (42–69) | 71% (58–84) | 22% / 33% / 40% | 60% | 80% | 73% | 58% | 78% | 100% | 67% | 67% | 33% | 40% | 7.1 KB |
| Plexer `prompt hook` | 53% (38–67) | 58% (44–71) | 58% (44–71) | 22% / 22% / 22% | 40% | 67% | 67% | 42% | 67% | 67% | 67% | 67% | 33% | 22% | 2.7 KB |

### Retrieval: requests that have nothing to do with the project

Primary score: **named no code** (a short answer that still names unrelated code files fails).

| tool | named no code | code files named | answer size | under 1 KB (secondary) |
| :-- | --: | --: | --: | --: |
| Plexer `explore` | 19 of 24 | 4.9 | 1.8 KB | 19 of 24 |
| Plexer `prompt hook` | 19 of 24 | 2.2 | 0.5 KB | 19 of 24 |

### Speed: typical time (slowest run)

| project | tool | first index | one question, from the shell | answer correct after an edit | question to a running server* | peak memory while indexing |
| :-- | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 5.6 s (6.6 s) | 603 ms (1.2 s) | 820 ms (1.0 s) | 91 ms (173 ms, 7.8 KB) | 794 MB |
| click | Plexer | 2.0 s (2.3 s) | 286 ms (313 ms) | 569 ms (640 ms) | 38 ms (53 ms, 7.8 KB) | 435 MB |
| cobra | Plexer | 1.4 s (1.4 s) | 235 ms (249 ms) | 374 ms (399 ms) | 29 ms (59 ms, 7.8 KB) | 193 MB |
| clap | Plexer | 4.4 s (4.7 s) | 408 ms (454 ms) | 1.1 s (1.2 s) | 54 ms (112 ms, 7.8 KB) | 735 MB |

### Speed: hook timings, typical time (slowest run)

| project | tool | Claude prompt | Claude edit (add) | Claude edit (inside) | Claude edit (rename) | Claude edit (largest file) | Claude stop | Antigravity pre-invocation | Antigravity post-tool | Antigravity stop |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 103 ms (146 ms) | 17 ms (25 ms) | 16 ms (20 ms) | 46 ms (178 ms) | 349 ms (407 ms) | 72 ms (106 ms) | 95 ms (763 ms) | 9 ms (33 ms) | 43 ms (61 ms) |
| click | Plexer | 33 ms (61 ms) | 27 ms (33 ms) | 25 ms (30 ms) | 75 ms (165 ms) | 92 ms (119 ms) | 46 ms (75 ms) | 28 ms (647 ms) | 7 ms (12 ms) | 67 ms (73 ms) |
| cobra | Plexer | 36 ms (68 ms) | 14 ms (17 ms) | 12 ms (19 ms) | 52 ms (80 ms) | 60 ms (71 ms) | 59 ms (111 ms) | 32 ms (467 ms) | 7 ms (9 ms) | 116 ms (183 ms) |
| clap | Plexer | 64 ms (111 ms) | 204 ms (335 ms) | 209 ms (334 ms) | 337 ms (376 ms) | 476 ms (982 ms) | 45 ms (50 ms) | 58 ms (769 ms) | 9 ms (14 ms) | 443 ms (487 ms) |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 post-edit hooks, 10 prompt/stop hooks. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** median output size in KB is shown alongside latency because each server returns a different payload size (Plexer `explore`, codegraph `codegraph_explore`, codebase-memory `search_graph`).

## 2026-12-30, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 10 s (all processes together: graph 32 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-30, AMD Ryzen 7 5800X 8-Core Processor, 4 cores, with plexer 4.0.0.

Wave 7.2 locked graph confirmation at `2dda7b4` (`--suite graph --tool plexer --full`). Only Luau graph extraction changed from `54c5d78`, so retrieval, drift, and speed are carried forward unchanged from Wave 7 / Wave 7.1 (`7e50549` / `54c5d78`).

### Graph: which files use a definition?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 84% (95% right, 75% found) ±3 |
| click (python) | 99% (100% right, 99% found) ±0 |
| httpx (python) | 94% (99% right, 90% found) ±3 |
| cobra (go) | 100% (100% right, 100% found) ±0 |
| gin (go) | 98% (100% right, 97% found) ±1 |
| clap (rust) | 89% (99% right, 81% found) ±3 |
| flux (luau) | 76% (74% right, 78% found) ±6 |
| **mean without Luau** | **94%** (93–95) |

### Graph: which functions use it?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 92% (99% right, 87% found) |
| click (python) | 100% (100% right, 99% found) |
| httpx (python) | 89% (100% right, 81% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 99% found) |
| clap (rust) | 94% (99% right, 89% found) |
| flux (luau) | 92% (89% right, 96% found) |
| **mean without Luau** | **96%** (94–97) |

### Graph: module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 65% (71% right, 61% found) |
| click (python) | 100% (100% right, 100% found) |
| httpx (python) | 98% (100% right, 96% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 100% (100% right, 99% found) |
| clap (rust) | 75% (100% right, 60% found) |
| flux (luau) | 36% (23% right, 80% found) |
| **mean without Luau** | **90%** (83–95) |

### Graph: all definitions including module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 81% (91% right, 73% found) |
| click (python) | 99% (100% right, 99% found) |
| httpx (python) | 95% (99% right, 91% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 97% found) |
| clap (rust) | 89% (99% right, 81% found) |
| flux (luau) | 66% (57% right, 78% found) |
| **mean without Luau** | **94%** (93–95) |

### Graph: share of files found, by kind of use, without Luau

|  | Plexer |
| :-- | --: |
| calls | 82% |
| uses of types | 85% |
| names defined more than once | 71% |
| uses of module-level values | 70% |

## 2026-12-31, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 4634 s (all processes together: drift 15156 s, retrieval 1589 s, plain 188 s, graph 70 s, speed 376 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-31, Intel(R) Xeon(R) CPU @ 2.30GHz, 4 cores, with plexer 4.0.0.

### Graph: which files use a definition?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 84% (95% right, 76% found) ±3 |
| click (python) | 99% (100% right, 99% found) ±0 |
| httpx (python) | 94% (99% right, 90% found) ±3 |
| cobra (go) | 100% (100% right, 100% found) ±0 |
| gin (go) | 98% (100% right, 97% found) ±1 |
| clap (rust) | 89% (99% right, 81% found) ±3 |
| flux (luau) | 76% (74% right, 78% found) ±6 |
| **mean without Luau** | **94%** (93–95) |

### Graph: which functions use it?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 92% (99% right, 87% found) |
| click (python) | 100% (100% right, 99% found) |
| httpx (python) | 89% (100% right, 81% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 99% found) |
| clap (rust) | 94% (99% right, 89% found) |
| flux (luau) | 92% (89% right, 96% found) |
| **mean without Luau** | **96%** (94–97) |

### Graph: module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 65% (71% right, 61% found) |
| click (python) | 100% (100% right, 100% found) |
| httpx (python) | 98% (100% right, 96% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 100% (100% right, 99% found) |
| clap (rust) | 75% (100% right, 60% found) |
| flux (luau) | 36% (23% right, 80% found) |
| **mean without Luau** | **90%** (83–95) |

### Graph: all definitions including module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 81% (91% right, 74% found) |
| click (python) | 99% (100% right, 99% found) |
| httpx (python) | 95% (99% right, 91% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 97% found) |
| clap (rust) | 89% (99% right, 80% found) |
| flux (luau) | 66% (57% right, 78% found) |
| **mean without Luau** | **94%** (93–95) |

### Graph: share of files found, by kind of use, without Luau

|  | Plexer |
| :-- | --: |
| calls | 83% |
| uses of types | 85% |
| names defined more than once | 72% |
| uses of module-level values | 70% |

### Retrieval: 138 requests that do not name the code (main score)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 52% (43–60) | 53% (45–61) | 68% (61–76) | 12% / 20% / 24% | 71% | 68% | 80% | 57% | 26% | 68% | 7.0 KB |
| Plexer `prompt hook` (alternative) | 44% (37–53) | 55% (48–64) | 55% (48–64) | 10% / 12% / 12% | 59% | 61% | 71% | 34% | 13% | 55% | 2.4 KB |

### Retrieval: 22 requests that name the code (easy)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 80% (68–92) | 82% (70–94) | 87% (77–97) | 38% / 61% / 65% | 90% | 96% | 67% | 100% | 64% | 87% | 7.8 KB |
| Plexer `prompt hook` (alternative) | 72% (57–88) | 80% (64–93) | 80% (64–93) | 44% / 48% / 48% | 85% | 95% | 44% | 100% | 53% | 80% | 2.9 KB |

### Retrieval: 45 everyday questions, one right place is enough

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 56% (42–69) | 56% (42–69) | 71% (58–84) | 22% / 33% / 40% | 60% | 80% | 73% | 58% | 78% | 100% | 67% | 67% | 33% | 40% | 7.1 KB |
| Plexer `prompt hook` | 53% (38–67) | 58% (44–71) | 58% (44–71) | 22% / 22% / 22% | 40% | 67% | 67% | 42% | 67% | 67% | 67% | 67% | 33% | 22% | 2.7 KB |

### Retrieval: requests that have nothing to do with the project

Primary score: **named no code** (a short answer that still names unrelated code files fails).

| tool | named no code | code files named | answer size | under 1 KB (secondary) |
| :-- | --: | --: | --: | --: |
| Plexer `explore` | 19 of 24 | 4.8 | 1.8 KB | 19 of 24 |
| Plexer `prompt hook` | 19 of 24 | 2.2 | 0.5 KB | 19 of 24 |

### Drift: 332 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: zod 27 of 502 (170 commits could not be checked), click 36 of 589 (262 commits could not be checked), cobra 13 of 239 (151 commits could not be checked), clap 40 of 442 (93 commits could not be checked), flux 16 of 180 (4 commits could not be checked) edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 521 of all 684 edits below. Half of those notes are under 578 bytes and 95% under 1997. Of the real edits that broke nothing, 58 of 142 got a note. 155 edits count neither as breaking nor as harmless, because the checker could not tell. In 233 edits the edited file has errors of its own, which can keep a checker from reading others. There, 58 files that Plexer named and the checker did not count neither as right nor as wrong. 76 warnings named files that no checker covers.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 81 of 132 (53–70%) | 100% (100–100%) | 49% | 0 of 142 | 9/27 | 24/36 | 13/13 | 27/40 | 8/16 |
| Plexer, any file it lists | 109 of 132 (76–89%) | 37% (30–45%) | 73% | 43 of 142 | 15/27 | 34/36 | 13/13 | 33/40 | 14/16 |
| search for names no longer declared | 67 of 132 (42–59%) | 8% (5–15%) | 47% | 13 of 142 | 5/27 | 24/36 | 10/13 | 18/40 | 10/16 |
| search for names on changed declarations | 97 of 132 (66–81%) | 5% (3–8%) | 67% | 37 of 142 | 12/27 | 31/36 | 12/13 | 28/40 | 14/16 |

### Drift: 352 generated edits

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 148 of 179 (76–88%) | 96% (92–99%) | 48% | 0 of 76 | 38/50 | 25/28 | 38/43 | 38/47 | 9/11 |
| Plexer, any file it lists | 166 of 179 (89–96%) | 58% (50–65%) | 56% | 30 of 76 | 44/50 | 25/28 | 41/43 | 47/47 | 9/11 |
| search for names no longer declared | 43 of 179 (18–30%) | 13% (7–38%) | 16% | 0 of 76 | 6/50 | 9/28 | 13/43 | 11/47 | 4/11 |
| search for names on changed declarations | 148 of 179 (77–88%) | 8% (5–14%) | 72% | 41 of 76 | 36/50 | 21/28 | 40/43 | 40/47 | 11/11 |

### Drift: by edit method and host (Claude vs Antigravity)

Plexer's explicit final-state warnings. "And tests" means that the command ran on until Plexer had read the new code. Antigravity replays `agy-pre-invocation` -> `agy-pre-tool` -> `agy-post-tool` -> `agy-pre-invocation` -> `agy-stop` without `originalFile`.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| real, by the edit tool (Claude) | 81 of 132 (53–70%) | 100% (100–100%) | 49% | 0 of 142 | 9/27 | 24/36 | 13/13 | 27/40 | 8/16 |
| real, by a script (Claude) | 81 of 132 (53–70%) | 100% (100–100%) | 48% | 0 of 142 | 9/27 | 24/36 | 13/13 | 27/40 | 8/16 |
| real, by a script and tests (Claude) | 81 of 132 (53–70%) | 100% (100–100%) | 48% | 0 of 142 | 9/27 | 24/36 | 13/13 | 27/40 | 8/16 |
| real, by Antigravity edit tool | 81 of 132 (53–70%) | 100% (100–100%) | 49% | 0 of 142 | 9/27 | 24/36 | 13/13 | 27/40 | 8/16 |
| real, by Antigravity shell script | 81 of 132 (53–70%) | 100% (100–100%) | 48% | 0 of 142 | 9/27 | 24/36 | 13/13 | 27/40 | 8/16 |
| generated, by the edit tool (Claude) | 148 of 179 (76–88%) | 96% (92–99%) | 48% | 0 of 76 | 38/50 | 25/28 | 38/43 | 38/47 | 9/11 |
| generated, by a script (Claude) | 148 of 179 (76–88%) | 96% (92–99%) | 48% | 0 of 76 | 38/50 | 25/28 | 38/43 | 38/47 | 9/11 |
| generated, by a script and tests (Claude) | 148 of 179 (76–88%) | 96% (92–99%) | 48% | 0 of 76 | 38/50 | 25/28 | 38/43 | 38/47 | 9/11 |
| generated, by Antigravity edit tool | 148 of 179 (76–88%) | 95% (91–99%) | 49% | 0 of 76 | 38/50 | 25/28 | 38/43 | 38/47 | 9/11 |
| generated, by Antigravity shell script | 148 of 179 (76–88%) | 95% (91–99%) | 49% | 0 of 76 | 38/50 | 25/28 | 38/43 | 38/47 | 9/11 |

### Drift: explicit warnings by kind of edit

| edit | zod | click | cobra | clap | flux |
| :-- | --: | --: | --: | --: | --: |
| rename | 6/6 | 5/5 | 6/6 | 6/6 | 3/3 |
| remove | 6/6 | 3/4 | 6/6 | 3/6 | 1/1 |
| hide | 5/5 | – | – | 6/6 | 3/3 |
| add a parameter | 5/6 | 4/4 | 5/5 | 4/4 | 1/1 |
| drop a parameter | 3/3 | 6/6 | 6/6 | 4/4 | broke nothing |
| reorder parameters | 4/6 | 5/5 | 5/5 | 6/6 | broke nothing |
| retype a parameter | 3/5 | 0/2 | 5/6 | 2/2 | 1/3 |
| retype the result | 2/4 | 1/1 | 2/5 | 0/5 | broke nothing |
| make it async | 3/5 | broke nothing | – | 5/6 | – |
| rename a field | 1/4 | 1/1 | 3/4 | 2/2 | broke nothing |

### Speed: typical time (slowest run)

| project | tool | first index | one question, from the shell | answer correct after an edit | question to a running server* | peak memory while indexing |
| :-- | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 10.2 s (11.3 s) | 878 ms (1.0 s) | 1.3 s (4.2 s) | 155 ms (272 ms, 7.8 KB) | 658 MB |
| click | Plexer | 3.4 s (4.0 s) | 501 ms (589 ms) | 1.1 s (1.5 s) | 80 ms (144 ms, 7.8 KB) | 317 MB |
| cobra | Plexer | 1.8 s (2.0 s) | 367 ms (390 ms) | 528 ms (539 ms) | 38 ms (71 ms, 7.8 KB) | 138 MB |
| clap | Plexer | 7.2 s (7.9 s) | 631 ms (809 ms) | 1.7 s (1.8 s) | 78 ms (142 ms, 7.8 KB) | 493 MB |

### Speed: hook timings, typical time (slowest run)

| project | tool | Claude prompt | Claude edit (add) | Claude edit (inside) | Claude edit (rename) | Claude edit (largest file) | Claude stop | Antigravity pre-invocation | Antigravity post-tool | Antigravity stop |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 140 ms (203 ms) | 24 ms (43 ms) | 24 ms (208 ms) | 35 ms (49 ms) | 527 ms (692 ms) | 11 ms (15 ms) | 135 ms (764 ms) | 9 ms (17 ms) | 11 ms (34 ms) |
| click | Plexer | 40 ms (91 ms) | 45 ms (57 ms) | 40 ms (122 ms) | 73 ms (122 ms) | 137 ms (165 ms) | 10 ms (11 ms) | 43 ms (342 ms) | 9 ms (22 ms) | 51 ms (80 ms) |
| cobra | Plexer | 28 ms (83 ms) | 19 ms (45 ms) | 17 ms (41 ms) | 78 ms (107 ms) | 88 ms (111 ms) | 11 ms (15 ms) | 28 ms (156 ms) | 8 ms (10 ms) | 97 ms (154 ms) |
| clap | Plexer | 57 ms (144 ms) | 325 ms (385 ms) | 312 ms (458 ms) | 480 ms (681 ms) | 627 ms (672 ms) | 10 ms (11 ms) | 54 ms (812 ms) | 9 ms (19 ms) | 575 ms (635 ms) |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 post-edit hooks, 10 prompt/stop hooks. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** median output size in KB is shown alongside latency because each server returns a different payload size (Plexer `explore`, codegraph `codegraph_explore`, codebase-memory `search_graph`).

## 2026-12-31, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 4322 s (all processes together: drift 13861 s, retrieval 1491 s, plain 158 s, graph 63 s, speed 422 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-31, Intel(R) Xeon(R) CPU @ 2.30GHz, 4 cores, with plexer 4.0.0.

### Graph: which files use a definition?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 84% (95% right, 76% found) ±3 |
| click (python) | 99% (100% right, 99% found) ±0 |
| httpx (python) | 94% (99% right, 90% found) ±3 |
| cobra (go) | 100% (100% right, 100% found) ±0 |
| gin (go) | 98% (100% right, 97% found) ±1 |
| clap (rust) | 89% (99% right, 80% found) ±3 |
| flux (luau) | 76% (74% right, 78% found) ±6 |
| **mean without Luau** | **94%** (93–95) |

### Graph: which functions use it?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 92% (99% right, 87% found) |
| click (python) | 100% (100% right, 99% found) |
| httpx (python) | 89% (100% right, 81% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 99% found) |
| clap (rust) | 94% (99% right, 89% found) |
| flux (luau) | 92% (89% right, 96% found) |
| **mean without Luau** | **96%** (94–97) |

### Graph: module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 65% (71% right, 61% found) |
| click (python) | 100% (100% right, 100% found) |
| httpx (python) | 98% (100% right, 96% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 100% (100% right, 99% found) |
| clap (rust) | 75% (100% right, 60% found) |
| flux (luau) | 36% (23% right, 80% found) |
| **mean without Luau** | **90%** (83–95) |

### Graph: all definitions including module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 81% (91% right, 74% found) |
| click (python) | 99% (100% right, 99% found) |
| httpx (python) | 95% (99% right, 91% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 97% found) |
| clap (rust) | 89% (99% right, 80% found) |
| flux (luau) | 66% (57% right, 78% found) |
| **mean without Luau** | **94%** (93–95) |

### Graph: share of files found, by kind of use, without Luau

|  | Plexer |
| :-- | --: |
| calls | 83% |
| uses of types | 85% |
| names defined more than once | 72% |
| uses of module-level values | 70% |

### Retrieval: 138 requests that do not name the code (main score)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 52% (43–60) | 53% (45–61) | 68% (61–76) | 12% / 20% / 24% | 71% | 68% | 80% | 57% | 26% | 68% | 7.0 KB |
| Plexer `prompt hook` (alternative) | 44% (37–53) | 55% (48–64) | 55% (48–64) | 10% / 12% / 12% | 59% | 61% | 71% | 34% | 13% | 55% | 2.4 KB |

### Retrieval: 22 requests that name the code (easy)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 80% (68–92) | 82% (70–94) | 87% (77–97) | 38% / 61% / 65% | 90% | 96% | 67% | 100% | 64% | 87% | 7.8 KB |
| Plexer `prompt hook` (alternative) | 72% (57–88) | 80% (64–93) | 80% (64–93) | 44% / 48% / 48% | 85% | 95% | 44% | 100% | 53% | 80% | 2.9 KB |

### Retrieval: 45 everyday questions, one right place is enough

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 56% (42–69) | 56% (42–69) | 71% (58–84) | 22% / 33% / 40% | 60% | 80% | 73% | 58% | 78% | 100% | 67% | 67% | 33% | 40% | 7.1 KB |
| Plexer `prompt hook` | 53% (38–67) | 58% (44–71) | 58% (44–71) | 22% / 22% / 22% | 40% | 67% | 67% | 42% | 67% | 67% | 67% | 67% | 33% | 22% | 2.7 KB |

### Retrieval: requests that have nothing to do with the project

Primary score: **named no code** (a short answer that still names unrelated code files fails).

| tool | named no code | code files named | answer size | under 1 KB (secondary) |
| :-- | --: | --: | --: | --: |
| Plexer `explore` | 19 of 24 | 4.8 | 1.8 KB | 19 of 24 |
| Plexer `prompt hook` | 19 of 24 | 2.2 | 0.5 KB | 19 of 24 |

### Drift: 332 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: zod 27 of 502 (170 commits could not be checked), click 36 of 589 (262 commits could not be checked), cobra 13 of 239 (151 commits could not be checked), clap 40 of 442 (93 commits could not be checked), flux 16 of 180 (4 commits could not be checked) edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 521 of all 684 edits below. Half of those notes are under 579 bytes and 95% under 1997. Of the real edits that broke nothing, 58 of 142 got a note. 155 edits count neither as breaking nor as harmless, because the checker could not tell. In 233 edits the edited file has errors of its own, which can keep a checker from reading others. There, 58 files that Plexer named and the checker did not count neither as right nor as wrong. 76 warnings named files that no checker covers.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 82 of 132 (53–70%) | 100% (100–100%) | 50% | 0 of 142 | 9/27 | 24/36 | 13/13 | 28/40 | 8/16 |
| Plexer, any file it lists | 110 of 132 (76–90%) | 37% (30–45%) | 73% | 43 of 142 | 15/27 | 34/36 | 13/13 | 34/40 | 14/16 |
| search for names no longer declared | 67 of 132 (42–59%) | 8% (5–15%) | 47% | 13 of 142 | 5/27 | 24/36 | 10/13 | 18/40 | 10/16 |
| search for names on changed declarations | 97 of 132 (66–81%) | 5% (3–8%) | 67% | 37 of 142 | 12/27 | 31/36 | 12/13 | 28/40 | 14/16 |

### Drift: 352 generated edits

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 152 of 179 (79–90%) | 96% (92–99%) | 49% | 0 of 76 | 38/50 | 25/28 | 40/43 | 40/47 | 9/11 |
| Plexer, any file it lists | 166 of 179 (89–96%) | 58% (50–65%) | 56% | 30 of 76 | 44/50 | 25/28 | 41/43 | 47/47 | 9/11 |
| search for names no longer declared | 43 of 179 (18–30%) | 13% (7–38%) | 16% | 0 of 76 | 6/50 | 9/28 | 13/43 | 11/47 | 4/11 |
| search for names on changed declarations | 148 of 179 (77–88%) | 8% (5–14%) | 72% | 41 of 76 | 36/50 | 21/28 | 40/43 | 40/47 | 11/11 |

### Drift: by edit method and host (Claude vs Antigravity)

Plexer's explicit final-state warnings. "And tests" means that the command ran on until Plexer had read the new code. Antigravity replays `agy-pre-invocation` -> `agy-pre-tool` -> `agy-post-tool` -> `agy-pre-invocation` -> `agy-stop` without `originalFile`.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| real, by the edit tool (Claude) | 82 of 132 (53–70%) | 100% (100–100%) | 50% | 0 of 142 | 9/27 | 24/36 | 13/13 | 28/40 | 8/16 |
| real, by a script (Claude) | 82 of 132 (53–70%) | 100% (100–100%) | 49% | 0 of 142 | 9/27 | 24/36 | 13/13 | 28/40 | 8/16 |
| real, by a script and tests (Claude) | 82 of 132 (53–70%) | 100% (100–100%) | 49% | 0 of 142 | 9/27 | 24/36 | 13/13 | 28/40 | 8/16 |
| real, by Antigravity edit tool | 82 of 132 (53–70%) | 100% (100–100%) | 50% | 0 of 142 | 9/27 | 24/36 | 13/13 | 28/40 | 8/16 |
| real, by Antigravity shell script | 82 of 132 (53–70%) | 100% (100–100%) | 49% | 0 of 142 | 9/27 | 24/36 | 13/13 | 28/40 | 8/16 |
| generated, by the edit tool (Claude) | 152 of 179 (79–90%) | 96% (92–99%) | 49% | 0 of 76 | 38/50 | 25/28 | 40/43 | 40/47 | 9/11 |
| generated, by a script (Claude) | 152 of 179 (79–90%) | 96% (92–99%) | 49% | 0 of 76 | 38/50 | 25/28 | 40/43 | 40/47 | 9/11 |
| generated, by a script and tests (Claude) | 151 of 179 (79–89%) | 96% (92–99%) | 48% | 0 of 76 | 37/50 | 25/28 | 40/43 | 40/47 | 9/11 |
| generated, by Antigravity edit tool | 152 of 179 (79–90%) | 95% (91–99%) | 50% | 0 of 76 | 38/50 | 25/28 | 40/43 | 40/47 | 9/11 |
| generated, by Antigravity shell script | 152 of 179 (79–90%) | 95% (91–99%) | 50% | 0 of 76 | 38/50 | 25/28 | 40/43 | 40/47 | 9/11 |

### Drift: explicit warnings by kind of edit

| edit | zod | click | cobra | clap | flux |
| :-- | --: | --: | --: | --: | --: |
| rename | 6/6 | 5/5 | 6/6 | 6/6 | 3/3 |
| remove | 6/6 | 3/4 | 6/6 | 3/6 | 1/1 |
| hide | 5/5 | – | – | 6/6 | 3/3 |
| add a parameter | 5/6 | 4/4 | 5/5 | 4/4 | 1/1 |
| drop a parameter | 3/3 | 6/6 | 6/6 | 4/4 | broke nothing |
| reorder parameters | 4/6 | 5/5 | 5/5 | 6/6 | broke nothing |
| retype a parameter | 3/5 | 0/2 | 5/6 | 2/2 | 1/3 |
| retype the result | 2/4 | 1/1 | 4/5 | 2/5 | broke nothing |
| make it async | 3/5 | broke nothing | – | 5/6 | – |
| rename a field | 1/4 | 1/1 | 3/4 | 2/2 | broke nothing |

### Speed: typical time (slowest run)

| project | tool | first index | one question, from the shell | answer correct after an edit | question to a running server* | peak memory while indexing |
| :-- | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 9.3 s (9.7 s) | 834 ms (1.0 s) | 1.1 s (3.9 s) | 134 ms (264 ms, 7.8 KB) | 664 MB |
| click | Plexer | 4.1 s (4.4 s) | 499 ms (598 ms) | 853 ms (1.5 s) | 57 ms (83 ms, 7.8 KB) | 319 MB |
| cobra | Plexer | 2.8 s (3.6 s) | 415 ms (469 ms) | 629 ms (699 ms) | 46 ms (80 ms, 7.8 KB) | 139 MB |
| clap | Plexer | 9.0 s (15.9 s) | 861 ms (1.1 s) | 2.4 s (2.7 s) | 127 ms (210 ms, 7.8 KB) | 491 MB |

### Speed: hook timings, typical time (slowest run)

| project | tool | Claude prompt | Claude edit (add) | Claude edit (inside) | Claude edit (rename) | Claude edit (largest file) | Claude stop | Antigravity pre-invocation | Antigravity post-tool | Antigravity stop |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 146 ms (201 ms) | 22 ms (31 ms) | 21 ms (26 ms) | 81 ms (311 ms) | 496 ms (816 ms) | 11 ms (11 ms) | 141 ms (737 ms) | 8 ms (15 ms) | 12 ms (25 ms) |
| click | Plexer | 55 ms (99 ms) | 44 ms (56 ms) | 40 ms (141 ms) | 98 ms (117 ms) | 140 ms (185 ms) | 11 ms (19 ms) | 44 ms (347 ms) | 9 ms (12 ms) | 71 ms (90 ms) |
| cobra | Plexer | 30 ms (78 ms) | 22 ms (33 ms) | 21 ms (63 ms) | 79 ms (99 ms) | 99 ms (123 ms) | 11 ms (16 ms) | 29 ms (210 ms) | 9 ms (18 ms) | 48 ms (78 ms) |
| clap | Plexer | 64 ms (146 ms) | 436 ms (976 ms) | 323 ms (470 ms) | 483 ms (649 ms) | 651 ms (737 ms) | 11 ms (12 ms) | 57 ms (885 ms) | 9 ms (13 ms) | 590 ms (731 ms) |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 post-edit hooks, 10 prompt/stop hooks. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** median output size in KB is shown alongside latency because each server returns a different payload size (Plexer `explore`, codegraph `codegraph_explore`, codebase-memory `search_graph`).

## 2026-12-31, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 4269 s (all processes together: drift 13733 s, retrieval 1571 s, plain 165 s, graph 62 s, speed 382 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-31, Intel(R) Xeon(R) CPU @ 2.30GHz, 4 cores, with plexer 4.0.0.

### Graph: which files use a definition?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 84% (95% right, 76% found) ±3 |
| click (python) | 99% (100% right, 99% found) ±0 |
| httpx (python) | 94% (99% right, 90% found) ±3 |
| cobra (go) | 100% (100% right, 100% found) ±0 |
| gin (go) | 98% (100% right, 97% found) ±1 |
| clap (rust) | 80% (99% right, 67% found) ±3 |
| flux (luau) | 76% (74% right, 78% found) ±6 |
| **mean without Luau** | **93%** (92–94) |

### Graph: which functions use it?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 92% (99% right, 87% found) |
| click (python) | 100% (100% right, 99% found) |
| httpx (python) | 89% (100% right, 81% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 99% found) |
| clap (rust) | 84% (98% right, 74% found) |
| flux (luau) | 92% (89% right, 96% found) |
| **mean without Luau** | **94%** (93–96) |

### Graph: module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 65% (71% right, 61% found) |
| click (python) | 100% (100% right, 100% found) |
| httpx (python) | 98% (100% right, 96% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 100% (100% right, 99% found) |
| clap (rust) | 75% (100% right, 60% found) |
| flux (luau) | 36% (23% right, 80% found) |
| **mean without Luau** | **90%** (83–95) |

### Graph: all definitions including module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 81% (91% right, 74% found) |
| click (python) | 99% (100% right, 99% found) |
| httpx (python) | 95% (99% right, 91% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 97% found) |
| clap (rust) | 80% (99% right, 67% found) |
| flux (luau) | 66% (57% right, 78% found) |
| **mean without Luau** | **92%** (91–93) |

### Graph: share of files found, by kind of use, without Luau

|  | Plexer |
| :-- | --: |
| calls | 77% |
| uses of types | 84% |
| names defined more than once | 70% |
| uses of module-level values | 70% |

### Retrieval: 138 requests that do not name the code (main score)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 52% (44–60) | 53% (44–61) | 68% (60–75) | 12% / 21% / 24% | 71% | 68% | 80% | 56% | 26% | 68% | 6.9 KB |
| Plexer `prompt hook` (alternative) | 44% (36–52) | 55% (47–64) | 55% (47–64) | 10% / 12% / 12% | 59% | 61% | 71% | 33% | 13% | 55% | 2.4 KB |

### Retrieval: 22 requests that name the code (easy)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 80% (68–92) | 82% (70–94) | 87% (77–97) | 38% / 61% / 65% | 90% | 96% | 67% | 100% | 64% | 87% | 7.8 KB |
| Plexer `prompt hook` (alternative) | 72% (57–88) | 80% (64–93) | 80% (64–93) | 44% / 48% / 48% | 85% | 95% | 44% | 100% | 53% | 80% | 2.9 KB |

### Retrieval: 45 everyday questions, one right place is enough

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 56% (42–69) | 56% (42–69) | 71% (58–84) | 22% / 33% / 40% | 60% | 80% | 73% | 58% | 78% | 100% | 67% | 67% | 33% | 40% | 7.1 KB |
| Plexer `prompt hook` | 53% (38–67) | 58% (44–71) | 58% (44–71) | 22% / 22% / 22% | 40% | 67% | 67% | 42% | 67% | 67% | 67% | 67% | 33% | 22% | 2.7 KB |

### Retrieval: requests that have nothing to do with the project

Primary score: **named no code** (a short answer that still names unrelated code files fails).

| tool | named no code | code files named | answer size | under 1 KB (secondary) |
| :-- | --: | --: | --: | --: |
| Plexer `explore` | 19 of 24 | 4.8 | 1.8 KB | 19 of 24 |
| Plexer `prompt hook` | 19 of 24 | 2.2 | 0.5 KB | 19 of 24 |

### Drift: 332 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: zod 27 of 502 (170 commits could not be checked), click 36 of 589 (262 commits could not be checked), cobra 13 of 239 (151 commits could not be checked), clap 40 of 442 (93 commits could not be checked), flux 16 of 180 (4 commits could not be checked) edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 511 of all 684 edits below. Half of those notes are under 578 bytes and 95% under 2005. Of the real edits that broke nothing, 58 of 142 got a note. 155 edits count neither as breaking nor as harmless, because the checker could not tell. In 233 edits the edited file has errors of its own, which can keep a checker from reading others. There, 55 files that Plexer named and the checker did not count neither as right nor as wrong. 77 warnings named files that no checker covers.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 79 of 132 (52–67%) | 100% (100–100%) | 48% | 0 of 142 | 9/27 | 26/36 | 13/13 | 23/40 | 8/16 |
| Plexer, any file it lists | 105 of 132 (72–87%) | 36% (29–44%) | 72% | 43 of 142 | 15/27 | 34/36 | 13/13 | 29/40 | 14/16 |
| search for names no longer declared | 67 of 132 (42–59%) | 8% (5–15%) | 47% | 13 of 142 | 5/27 | 24/36 | 10/13 | 18/40 | 10/16 |
| search for names on changed declarations | 97 of 132 (66–81%) | 5% (3–8%) | 67% | 37 of 142 | 12/27 | 31/36 | 12/13 | 28/40 | 14/16 |

### Drift: 352 generated edits

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 144 of 179 (73–86%) | 96% (91–99%) | 46% | 0 of 76 | 38/50 | 25/28 | 40/43 | 32/47 | 9/11 |
| Plexer, any file it lists | 158 of 179 (84–93%) | 57% (49–64%) | 54% | 30 of 76 | 44/50 | 25/28 | 41/43 | 39/47 | 9/11 |
| search for names no longer declared | 43 of 179 (18–30%) | 13% (7–38%) | 16% | 0 of 76 | 6/50 | 9/28 | 13/43 | 11/47 | 4/11 |
| search for names on changed declarations | 148 of 179 (77–88%) | 8% (5–14%) | 72% | 41 of 76 | 36/50 | 21/28 | 40/43 | 40/47 | 11/11 |

### Drift: by edit method and host (Claude vs Antigravity)

Plexer's explicit final-state warnings. "And tests" means that the command ran on until Plexer had read the new code. Antigravity replays `agy-pre-invocation` -> `agy-pre-tool` -> `agy-post-tool` -> `agy-pre-invocation` -> `agy-stop` without `originalFile`.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| real, by the edit tool (Claude) | 79 of 132 (52–67%) | 100% (100–100%) | 48% | 0 of 142 | 9/27 | 26/36 | 13/13 | 23/40 | 8/16 |
| real, by a script (Claude) | 79 of 132 (52–67%) | 100% (100–100%) | 47% | 0 of 142 | 9/27 | 26/36 | 13/13 | 23/40 | 8/16 |
| real, by a script and tests (Claude) | 79 of 132 (52–67%) | 100% (100–100%) | 47% | 0 of 142 | 9/27 | 26/36 | 13/13 | 23/40 | 8/16 |
| real, by Antigravity edit tool | 79 of 132 (52–67%) | 100% (100–100%) | 48% | 0 of 142 | 9/27 | 26/36 | 13/13 | 23/40 | 8/16 |
| real, by Antigravity shell script | 79 of 132 (52–67%) | 100% (100–100%) | 47% | 0 of 142 | 9/27 | 26/36 | 13/13 | 23/40 | 8/16 |
| generated, by the edit tool (Claude) | 144 of 179 (73–86%) | 96% (91–99%) | 46% | 0 of 76 | 38/50 | 25/28 | 40/43 | 32/47 | 9/11 |
| generated, by a script (Claude) | 144 of 179 (73–86%) | 96% (91–99%) | 46% | 0 of 76 | 38/50 | 25/28 | 40/43 | 32/47 | 9/11 |
| generated, by a script and tests (Claude) | 144 of 179 (73–86%) | 96% (91–99%) | 46% | 0 of 76 | 38/50 | 25/28 | 40/43 | 32/47 | 9/11 |
| generated, by Antigravity edit tool | 144 of 179 (73–86%) | 95% (91–99%) | 48% | 0 of 76 | 38/50 | 25/28 | 40/43 | 32/47 | 9/11 |
| generated, by Antigravity shell script | 144 of 179 (73–86%) | 95% (91–99%) | 48% | 0 of 76 | 38/50 | 25/28 | 40/43 | 32/47 | 9/11 |

### Drift: explicit warnings by kind of edit

| edit | zod | click | cobra | clap | flux |
| :-- | --: | --: | --: | --: | --: |
| rename | 6/6 | 5/5 | 6/6 | 5/6 | 3/3 |
| remove | 6/6 | 3/4 | 6/6 | 3/6 | 1/1 |
| hide | 5/5 | – | – | 5/6 | 3/3 |
| add a parameter | 5/6 | 4/4 | 5/5 | 4/4 | 1/1 |
| drop a parameter | 3/3 | 6/6 | 6/6 | 4/4 | broke nothing |
| reorder parameters | 4/6 | 5/5 | 5/5 | 5/6 | broke nothing |
| retype a parameter | 3/5 | 0/2 | 5/6 | 2/2 | 1/3 |
| retype the result | 2/4 | 1/1 | 4/5 | 0/5 | broke nothing |
| make it async | 3/5 | broke nothing | – | 3/6 | – |
| rename a field | 1/4 | 1/1 | 3/4 | 1/2 | broke nothing |

### Speed: typical time (slowest run)

| project | tool | first index | one question, from the shell | answer correct after an edit | question to a running server* | peak memory while indexing |
| :-- | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 9.5 s (11.2 s) | 801 ms (972 ms) | 1.2 s (3.8 s) | 131 ms (253 ms, 7.8 KB) | 673 MB |
| click | Plexer | 3.1 s (4.1 s) | 503 ms (563 ms) | 937 ms (1.7 s) | 60 ms (120 ms, 7.8 KB) | 320 MB |
| cobra | Plexer | 2.0 s (2.3 s) | 366 ms (431 ms) | 584 ms (687 ms) | 40 ms (69 ms, 7.8 KB) | 136 MB |
| clap | Plexer | 7.7 s (8.4 s) | 612 ms (709 ms) | never (never) | 84 ms (134 ms, 7.8 KB) | 512 MB |

### Speed: hook timings, typical time (slowest run)

| project | tool | Claude prompt | Claude edit (add) | Claude edit (inside) | Claude edit (rename) | Claude edit (largest file) | Claude stop | Antigravity pre-invocation | Antigravity post-tool | Antigravity stop |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 145 ms (209 ms) | 23 ms (38 ms) | 22 ms (227 ms) | 81 ms (105 ms) | 500 ms (548 ms) | 11 ms (14 ms) | 144 ms (735 ms) | 8 ms (18 ms) | 12 ms (14 ms) |
| click | Plexer | 55 ms (93 ms) | 78 ms (88 ms) | 47 ms (131 ms) | 105 ms (122 ms) | 136 ms (158 ms) | 11 ms (14 ms) | 45 ms (320 ms) | 9 ms (23 ms) | 59 ms (79 ms) |
| cobra | Plexer | 31 ms (89 ms) | 19 ms (28 ms) | 19 ms (89 ms) | 75 ms (113 ms) | 89 ms (108 ms) | 11 ms (14 ms) | 29 ms (162 ms) | 8 ms (13 ms) | 39 ms (90 ms) |
| clap | Plexer | 46 ms (181 ms) | 267 ms (306 ms) | 270 ms (462 ms) | 416 ms (623 ms) | 570 ms (616 ms) | 12 ms (15 ms) | 58 ms (2.1 s) | 10 ms (15 ms) | 532 ms (558 ms) |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 post-edit hooks, 10 prompt/stop hooks. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** median output size in KB is shown alongside latency because each server returns a different payload size (Plexer `explore`, codegraph `codegraph_explore`, codebase-memory `search_graph`).

## 2026-12-31, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 4269 s (all processes together: drift 13797 s, retrieval 1589 s, plain 159 s, graph 60 s, speed 361 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-31, Intel(R) Xeon(R) CPU @ 2.30GHz, 4 cores, with plexer 4.0.0.

### Graph: which files use a definition?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 84% (95% right, 76% found) ±3 |
| click (python) | 99% (100% right, 99% found) ±0 |
| httpx (python) | 94% (99% right, 90% found) ±3 |
| cobra (go) | 100% (100% right, 100% found) ±0 |
| gin (go) | 98% (100% right, 97% found) ±1 |
| clap (rust) | 89% (99% right, 80% found) ±3 |
| flux (luau) | 76% (74% right, 78% found) ±6 |
| **mean without Luau** | **94%** (93–95) |

### Graph: which functions use it?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 92% (99% right, 87% found) |
| click (python) | 100% (100% right, 99% found) |
| httpx (python) | 89% (100% right, 81% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 99% found) |
| clap (rust) | 94% (99% right, 89% found) |
| flux (luau) | 92% (89% right, 96% found) |
| **mean without Luau** | **96%** (94–97) |

### Graph: module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 65% (71% right, 61% found) |
| click (python) | 100% (100% right, 100% found) |
| httpx (python) | 98% (100% right, 96% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 100% (100% right, 99% found) |
| clap (rust) | 75% (100% right, 60% found) |
| flux (luau) | 36% (23% right, 80% found) |
| **mean without Luau** | **90%** (83–95) |

### Graph: all definitions including module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 81% (91% right, 74% found) |
| click (python) | 99% (100% right, 99% found) |
| httpx (python) | 95% (99% right, 91% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 97% found) |
| clap (rust) | 89% (99% right, 80% found) |
| flux (luau) | 66% (57% right, 78% found) |
| **mean without Luau** | **94%** (93–95) |

### Graph: share of files found, by kind of use, without Luau

|  | Plexer |
| :-- | --: |
| calls | 83% |
| uses of types | 85% |
| names defined more than once | 72% |
| uses of module-level values | 70% |

### Retrieval: 138 requests that do not name the code (main score)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 52% (43–60) | 53% (45–61) | 68% (61–76) | 12% / 20% / 24% | 71% | 68% | 80% | 57% | 26% | 68% | 7.0 KB |
| Plexer `prompt hook` (alternative) | 44% (37–53) | 55% (48–64) | 55% (48–64) | 10% / 12% / 12% | 59% | 61% | 71% | 34% | 13% | 55% | 2.4 KB |

### Retrieval: 22 requests that name the code (easy)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 80% (68–92) | 82% (70–94) | 87% (77–97) | 38% / 61% / 65% | 90% | 96% | 67% | 100% | 64% | 87% | 7.8 KB |
| Plexer `prompt hook` (alternative) | 72% (57–88) | 80% (64–93) | 80% (64–93) | 44% / 48% / 48% | 85% | 95% | 44% | 100% | 53% | 80% | 2.9 KB |

### Retrieval: 45 everyday questions, one right place is enough

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 56% (42–69) | 56% (42–69) | 71% (58–84) | 22% / 33% / 40% | 60% | 80% | 73% | 58% | 78% | 100% | 67% | 67% | 33% | 40% | 7.1 KB |
| Plexer `prompt hook` | 53% (38–67) | 58% (44–71) | 58% (44–71) | 22% / 22% / 22% | 40% | 67% | 67% | 42% | 67% | 67% | 67% | 67% | 33% | 22% | 2.7 KB |

### Retrieval: requests that have nothing to do with the project

Primary score: **named no code** (a short answer that still names unrelated code files fails).

| tool | named no code | code files named | answer size | under 1 KB (secondary) |
| :-- | --: | --: | --: | --: |
| Plexer `explore` | 19 of 24 | 4.8 | 1.8 KB | 19 of 24 |
| Plexer `prompt hook` | 19 of 24 | 2.2 | 0.5 KB | 19 of 24 |

### Drift: 332 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: zod 27 of 502 (170 commits could not be checked), click 36 of 589 (262 commits could not be checked), cobra 13 of 239 (151 commits could not be checked), clap 40 of 442 (93 commits could not be checked), flux 16 of 180 (4 commits could not be checked) edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 521 of all 684 edits below. Half of those notes are under 580 bytes and 95% under 1997. Of the real edits that broke nothing, 58 of 142 got a note. 155 edits count neither as breaking nor as harmless, because the checker could not tell. In 233 edits the edited file has errors of its own, which can keep a checker from reading others. There, 58 files that Plexer named and the checker did not count neither as right nor as wrong. 77 warnings named files that no checker covers.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 84 of 132 (55–71%) | 100% (100–100%) | 50% | 0 of 142 | 9/27 | 26/36 | 13/13 | 28/40 | 8/16 |
| Plexer, any file it lists | 110 of 132 (76–90%) | 37% (30–45%) | 73% | 43 of 142 | 15/27 | 34/36 | 13/13 | 34/40 | 14/16 |
| search for names no longer declared | 67 of 132 (42–59%) | 8% (5–15%) | 47% | 13 of 142 | 5/27 | 24/36 | 10/13 | 18/40 | 10/16 |
| search for names on changed declarations | 97 of 132 (66–81%) | 5% (3–8%) | 67% | 37 of 142 | 12/27 | 31/36 | 12/13 | 28/40 | 14/16 |

### Drift: 352 generated edits

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 152 of 179 (79–90%) | 96% (92–99%) | 49% | 0 of 76 | 38/50 | 25/28 | 40/43 | 40/47 | 9/11 |
| Plexer, any file it lists | 166 of 179 (89–96%) | 58% (50–65%) | 56% | 30 of 76 | 44/50 | 25/28 | 41/43 | 47/47 | 9/11 |
| search for names no longer declared | 43 of 179 (18–30%) | 13% (7–38%) | 16% | 0 of 76 | 6/50 | 9/28 | 13/43 | 11/47 | 4/11 |
| search for names on changed declarations | 148 of 179 (77–88%) | 8% (5–14%) | 72% | 41 of 76 | 36/50 | 21/28 | 40/43 | 40/47 | 11/11 |

### Drift: by edit method and host (Claude vs Antigravity)

Plexer's explicit final-state warnings. "And tests" means that the command ran on until Plexer had read the new code. Antigravity replays `agy-pre-invocation` -> `agy-pre-tool` -> `agy-post-tool` -> `agy-pre-invocation` -> `agy-stop` without `originalFile`.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| real, by the edit tool (Claude) | 84 of 132 (55–71%) | 100% (100–100%) | 50% | 0 of 142 | 9/27 | 26/36 | 13/13 | 28/40 | 8/16 |
| real, by a script (Claude) | 84 of 132 (55–71%) | 100% (100–100%) | 50% | 0 of 142 | 9/27 | 26/36 | 13/13 | 28/40 | 8/16 |
| real, by a script and tests (Claude) | 84 of 132 (55–71%) | 100% (100–100%) | 50% | 0 of 142 | 9/27 | 26/36 | 13/13 | 28/40 | 8/16 |
| real, by Antigravity edit tool | 84 of 132 (55–71%) | 100% (100–100%) | 50% | 0 of 142 | 9/27 | 26/36 | 13/13 | 28/40 | 8/16 |
| real, by Antigravity shell script | 84 of 132 (55–71%) | 100% (100–100%) | 50% | 0 of 142 | 9/27 | 26/36 | 13/13 | 28/40 | 8/16 |
| generated, by the edit tool (Claude) | 152 of 179 (79–90%) | 96% (92–99%) | 49% | 0 of 76 | 38/50 | 25/28 | 40/43 | 40/47 | 9/11 |
| generated, by a script (Claude) | 152 of 179 (79–90%) | 96% (92–99%) | 49% | 0 of 76 | 38/50 | 25/28 | 40/43 | 40/47 | 9/11 |
| generated, by a script and tests (Claude) | 151 of 179 (79–89%) | 96% (92–99%) | 48% | 0 of 76 | 37/50 | 25/28 | 40/43 | 40/47 | 9/11 |
| generated, by Antigravity edit tool | 152 of 179 (79–90%) | 95% (91–99%) | 50% | 0 of 76 | 38/50 | 25/28 | 40/43 | 40/47 | 9/11 |
| generated, by Antigravity shell script | 152 of 179 (79–90%) | 95% (91–99%) | 50% | 0 of 76 | 38/50 | 25/28 | 40/43 | 40/47 | 9/11 |

### Drift: explicit warnings by kind of edit

| edit | zod | click | cobra | clap | flux |
| :-- | --: | --: | --: | --: | --: |
| rename | 6/6 | 5/5 | 6/6 | 6/6 | 3/3 |
| remove | 6/6 | 3/4 | 6/6 | 3/6 | 1/1 |
| hide | 5/5 | – | – | 6/6 | 3/3 |
| add a parameter | 5/6 | 4/4 | 5/5 | 4/4 | 1/1 |
| drop a parameter | 3/3 | 6/6 | 6/6 | 4/4 | broke nothing |
| reorder parameters | 4/6 | 5/5 | 5/5 | 6/6 | broke nothing |
| retype a parameter | 3/5 | 0/2 | 5/6 | 2/2 | 1/3 |
| retype the result | 2/4 | 1/1 | 4/5 | 2/5 | broke nothing |
| make it async | 3/5 | broke nothing | – | 5/6 | – |
| rename a field | 1/4 | 1/1 | 3/4 | 2/2 | broke nothing |

### Speed: typical time (slowest run)

| project | tool | first index | one question, from the shell | answer correct after an edit | question to a running server* | peak memory while indexing |
| :-- | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 9.1 s (9.4 s) | 919 ms (1.2 s) | 1.2 s (4.0 s) | 130 ms (267 ms, 7.8 KB) | 671 MB |
| click | Plexer | 3.2 s (4.1 s) | 519 ms (612 ms) | 905 ms (1.8 s) | 69 ms (99 ms, 7.8 KB) | 334 MB |
| cobra | Plexer | 2.1 s (3.0 s) | 384 ms (449 ms) | 581 ms (591 ms) | 59 ms (119 ms, 7.8 KB) | 135 MB |
| clap | Plexer | 7.4 s (7.6 s) | 617 ms (751 ms) | 1.7 s (1.8 s) | 78 ms (143 ms, 7.8 KB) | 488 MB |

### Speed: hook timings, typical time (slowest run)

| project | tool | Claude prompt | Claude edit (add) | Claude edit (inside) | Claude edit (rename) | Claude edit (largest file) | Claude stop | Antigravity pre-invocation | Antigravity post-tool | Antigravity stop |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 161 ms (226 ms) | 22 ms (31 ms) | 21 ms (27 ms) | 82 ms (297 ms) | 489 ms (559 ms) | 12 ms (14 ms) | 153 ms (746 ms) | 9 ms (23 ms) | 12 ms (17 ms) |
| click | Plexer | 44 ms (90 ms) | 43 ms (61 ms) | 39 ms (138 ms) | 98 ms (117 ms) | 135 ms (167 ms) | 11 ms (12 ms) | 47 ms (335 ms) | 9 ms (20 ms) | 58 ms (97 ms) |
| cobra | Plexer | 27 ms (94 ms) | 19 ms (46 ms) | 17 ms (20 ms) | 67 ms (98 ms) | 85 ms (104 ms) | 11 ms (15 ms) | 27 ms (169 ms) | 8 ms (10 ms) | 32 ms (51 ms) |
| clap | Plexer | 64 ms (169 ms) | 271 ms (313 ms) | 276 ms (460 ms) | 438 ms (805 ms) | 604 ms (654 ms) | 12 ms (16 ms) | 54 ms (900 ms) | 10 ms (24 ms) | 549 ms (617 ms) |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 post-edit hooks, 10 prompt/stop hooks. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** median output size in KB is shown alongside latency because each server returns a different payload size (Plexer `explore`, codegraph `codegraph_explore`, codebase-memory `search_graph`).

## 2026-12-31, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 4174 s (all processes together: drift 13554 s, retrieval 1509 s, plain 155 s, graph 60 s, speed 349 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-31, Intel(R) Xeon(R) CPU @ 2.30GHz, 4 cores, with plexer 4.0.0.

### Graph: which files use a definition?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 84% (95% right, 76% found) ±3 |
| click (python) | 99% (100% right, 99% found) ±0 |
| httpx (python) | 94% (99% right, 90% found) ±3 |
| cobra (go) | 100% (100% right, 100% found) ±0 |
| gin (go) | 98% (100% right, 97% found) ±1 |
| clap (rust) | 89% (99% right, 80% found) ±3 |
| flux (luau) | 76% (74% right, 78% found) ±6 |
| **mean without Luau** | **94%** (93–95) |

### Graph: which functions use it?

| project | Plexer |
| :-- | --: |
| zod (typescript) | 92% (99% right, 87% found) |
| click (python) | 100% (100% right, 99% found) |
| httpx (python) | 89% (100% right, 81% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 99% found) |
| clap (rust) | 94% (99% right, 89% found) |
| flux (luau) | 92% (89% right, 96% found) |
| **mean without Luau** | **96%** (94–97) |

### Graph: module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 65% (71% right, 61% found) |
| click (python) | 100% (100% right, 100% found) |
| httpx (python) | 98% (100% right, 96% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 100% (100% right, 99% found) |
| clap (rust) | 75% (100% right, 60% found) |
| flux (luau) | 36% (23% right, 80% found) |
| **mean without Luau** | **90%** (83–95) |

### Graph: all definitions including module-level values (file-level F1)

| project | Plexer |
| :-- | --: |
| zod (typescript) | 81% (91% right, 74% found) |
| click (python) | 99% (100% right, 99% found) |
| httpx (python) | 95% (99% right, 91% found) |
| cobra (go) | 100% (100% right, 100% found) |
| gin (go) | 99% (100% right, 97% found) |
| clap (rust) | 89% (99% right, 80% found) |
| flux (luau) | 66% (57% right, 78% found) |
| **mean without Luau** | **94%** (93–95) |

### Graph: share of files found, by kind of use, without Luau

|  | Plexer |
| :-- | --: |
| calls | 83% |
| uses of types | 85% |
| names defined more than once | 72% |
| uses of module-level values | 70% |

### Retrieval: 138 requests that do not name the code (main score)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 52% (43–60) | 53% (45–61) | 68% (61–76) | 12% / 20% / 24% | 71% | 68% | 80% | 57% | 26% | 68% | 7.0 KB |
| Plexer `prompt hook` (alternative) | 44% (37–53) | 55% (48–64) | 55% (48–64) | 10% / 12% / 12% | 59% | 61% | 71% | 34% | 13% | 55% | 2.4 KB |

### Retrieval: 22 requests that name the code (easy)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | clap, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 80% (68–92) | 82% (70–94) | 87% (77–97) | 38% / 61% / 65% | 90% | 96% | 67% | 100% | 64% | 87% | 7.8 KB |
| Plexer `prompt hook` (alternative) | 72% (57–88) | 80% (64–93) | 80% (64–93) | 44% / 48% / 48% | 85% | 95% | 44% | 100% | 53% | 80% | 2.9 KB |

### Retrieval: 45 everyday questions, one right place is enough

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | zod, 8 KB | click, 8 KB | cobra, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 56% (42–69) | 56% (42–69) | 71% (58–84) | 22% / 33% / 40% | 60% | 80% | 73% | 58% | 78% | 100% | 67% | 67% | 33% | 40% | 7.1 KB |
| Plexer `prompt hook` | 53% (38–67) | 58% (44–71) | 58% (44–71) | 22% / 22% / 22% | 40% | 67% | 67% | 42% | 67% | 67% | 67% | 67% | 33% | 22% | 2.7 KB |

### Retrieval: requests that have nothing to do with the project

Primary score: **named no code** (a short answer that still names unrelated code files fails).

| tool | named no code | code files named | answer size | under 1 KB (secondary) |
| :-- | --: | --: | --: | --: |
| Plexer `explore` | 19 of 24 | 4.8 | 1.8 KB | 19 of 24 |
| Plexer `prompt hook` | 19 of 24 | 2.2 | 0.5 KB | 19 of 24 |

### Drift: 332 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: zod 27 of 502 (170 commits could not be checked), click 36 of 589 (262 commits could not be checked), cobra 13 of 239 (151 commits could not be checked), clap 40 of 442 (93 commits could not be checked), flux 16 of 180 (4 commits could not be checked) edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 521 of all 684 edits below. Half of those notes are under 580 bytes and 95% under 1997. Of the real edits that broke nothing, 58 of 142 got a note. 155 edits count neither as breaking nor as harmless, because the checker could not tell. In 233 edits the edited file has errors of its own, which can keep a checker from reading others. There, 58 files that Plexer named and the checker did not count neither as right nor as wrong. 77 warnings named files that no checker covers.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 84 of 132 (55–71%) | 99% (96–100%) | 50% | 1 of 142 | 9/27 | 26/36 | 13/13 | 28/40 | 8/16 |
| Plexer, any file it lists | 110 of 132 (76–90%) | 37% (30–45%) | 73% | 43 of 142 | 15/27 | 34/36 | 13/13 | 34/40 | 14/16 |
| search for names no longer declared | 67 of 132 (42–59%) | 8% (5–15%) | 47% | 13 of 142 | 5/27 | 24/36 | 10/13 | 18/40 | 10/16 |
| search for names on changed declarations | 97 of 132 (66–81%) | 5% (3–8%) | 67% | 37 of 142 | 12/27 | 31/36 | 12/13 | 28/40 | 14/16 |

### Drift: 352 generated edits

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 152 of 179 (79–90%) | 96% (92–99%) | 49% | 0 of 76 | 38/50 | 25/28 | 40/43 | 40/47 | 9/11 |
| Plexer, any file it lists | 166 of 179 (89–96%) | 58% (50–65%) | 56% | 30 of 76 | 44/50 | 25/28 | 41/43 | 47/47 | 9/11 |
| search for names no longer declared | 43 of 179 (18–30%) | 13% (7–38%) | 16% | 0 of 76 | 6/50 | 9/28 | 13/43 | 11/47 | 4/11 |
| search for names on changed declarations | 148 of 179 (77–88%) | 8% (5–14%) | 72% | 41 of 76 | 36/50 | 21/28 | 40/43 | 40/47 | 11/11 |

### Drift: by edit method and host (Claude vs Antigravity)

Plexer's explicit final-state warnings. "And tests" means that the command ran on until Plexer had read the new code. Antigravity replays `agy-pre-invocation` -> `agy-pre-tool` -> `agy-post-tool` -> `agy-pre-invocation` -> `agy-stop` without `originalFile`.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| real, by the edit tool (Claude) | 84 of 132 (55–71%) | 99% (96–100%) | 50% | 1 of 142 | 9/27 | 26/36 | 13/13 | 28/40 | 8/16 |
| real, by a script (Claude) | 84 of 132 (55–71%) | 99% (96–100%) | 50% | 1 of 142 | 9/27 | 26/36 | 13/13 | 28/40 | 8/16 |
| real, by a script and tests (Claude) | 84 of 132 (55–71%) | 99% (96–100%) | 50% | 1 of 142 | 9/27 | 26/36 | 13/13 | 28/40 | 8/16 |
| real, by Antigravity edit tool | 84 of 132 (55–71%) | 99% (96–100%) | 50% | 1 of 142 | 9/27 | 26/36 | 13/13 | 28/40 | 8/16 |
| real, by Antigravity shell script | 84 of 132 (55–71%) | 99% (96–100%) | 50% | 1 of 142 | 9/27 | 26/36 | 13/13 | 28/40 | 8/16 |
| generated, by the edit tool (Claude) | 152 of 179 (79–90%) | 96% (92–99%) | 49% | 0 of 76 | 38/50 | 25/28 | 40/43 | 40/47 | 9/11 |
| generated, by a script (Claude) | 152 of 179 (79–90%) | 96% (92–99%) | 49% | 0 of 76 | 38/50 | 25/28 | 40/43 | 40/47 | 9/11 |
| generated, by a script and tests (Claude) | 151 of 179 (79–89%) | 96% (92–99%) | 48% | 0 of 76 | 37/50 | 25/28 | 40/43 | 40/47 | 9/11 |
| generated, by Antigravity edit tool | 152 of 179 (79–90%) | 95% (91–99%) | 50% | 0 of 76 | 38/50 | 25/28 | 40/43 | 40/47 | 9/11 |
| generated, by Antigravity shell script | 152 of 179 (79–90%) | 95% (91–99%) | 50% | 0 of 76 | 38/50 | 25/28 | 40/43 | 40/47 | 9/11 |

### Drift: explicit warnings by kind of edit

| edit | zod | click | cobra | clap | flux |
| :-- | --: | --: | --: | --: | --: |
| rename | 6/6 | 5/5 | 6/6 | 6/6 | 3/3 |
| remove | 6/6 | 3/4 | 6/6 | 3/6 | 1/1 |
| hide | 5/5 | – | – | 6/6 | 3/3 |
| add a parameter | 5/6 | 4/4 | 5/5 | 4/4 | 1/1 |
| drop a parameter | 3/3 | 6/6 | 6/6 | 4/4 | broke nothing |
| reorder parameters | 4/6 | 5/5 | 5/5 | 6/6 | broke nothing |
| retype a parameter | 3/5 | 0/2 | 5/6 | 2/2 | 1/3 |
| retype the result | 2/4 | 1/1 | 4/5 | 2/5 | broke nothing |
| make it async | 3/5 | broke nothing | – | 5/6 | – |
| rename a field | 1/4 | 1/1 | 3/4 | 2/2 | broke nothing |

### Speed: typical time (slowest run)

| project | tool | first index | one question, from the shell | answer correct after an edit | question to a running server* | peak memory while indexing |
| :-- | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 9.3 s (9.6 s) | 795 ms (974 ms) | 1.2 s (3.8 s) | 151 ms (272 ms, 7.8 KB) | 641 MB |
| click | Plexer | 3.0 s (3.7 s) | 479 ms (550 ms) | 844 ms (1.4 s) | 55 ms (85 ms, 7.8 KB) | 319 MB |
| cobra | Plexer | 1.8 s (2.4 s) | 353 ms (371 ms) | 536 ms (545 ms) | 41 ms (66 ms, 7.8 KB) | 137 MB |
| clap | Plexer | 7.3 s (7.6 s) | 662 ms (760 ms) | 1.7 s (1.7 s) | 76 ms (143 ms, 7.8 KB) | 491 MB |

### Speed: hook timings, typical time (slowest run)

| project | tool | Claude prompt | Claude edit (add) | Claude edit (inside) | Claude edit (rename) | Claude edit (largest file) | Claude stop | Antigravity pre-invocation | Antigravity post-tool | Antigravity stop |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| zod | Plexer | 147 ms (194 ms) | 25 ms (39 ms) | 23 ms (219 ms) | 81 ms (118 ms) | 487 ms (542 ms) | 12 ms (13 ms) | 144 ms (717 ms) | 10 ms (22 ms) | 13 ms (14 ms) |
| click | Plexer | 44 ms (109 ms) | 42 ms (49 ms) | 41 ms (135 ms) | 96 ms (112 ms) | 129 ms (154 ms) | 12 ms (15 ms) | 42 ms (299 ms) | 8 ms (21 ms) | 49 ms (68 ms) |
| cobra | Plexer | 27 ms (114 ms) | 19 ms (33 ms) | 17 ms (20 ms) | 65 ms (95 ms) | 88 ms (108 ms) | 12 ms (16 ms) | 31 ms (167 ms) | 8 ms (9 ms) | 34 ms (63 ms) |
| clap | Plexer | 56 ms (128 ms) | 267 ms (320 ms) | 263 ms (435 ms) | 419 ms (627 ms) | 562 ms (586 ms) | 12 ms (13 ms) | 57 ms (857 ms) | 9 ms (26 ms) | 528 ms (624 ms) |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 post-edit hooks, 10 prompt/stop hooks. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** median output size in KB is shown alongside latency because each server returns a different payload size (Plexer `explore`, codegraph `codegraph_explore`, codebase-memory `search_graph`).

## 2026-12-31, zod, click, httpx, cobra, gin, clap, flux

Sealed projects. 3406 s (all processes together: drift 13166 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-31, Intel(R) Xeon(R) CPU @ 2.30GHz, 4 cores, with plexer 4.0.0.

### Drift: 332 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: zod 27 of 502 (170 commits could not be checked), click 36 of 589 (262 commits could not be checked), cobra 13 of 239 (151 commits could not be checked), clap 40 of 442 (93 commits could not be checked), flux 16 of 180 (4 commits could not be checked) edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 521 of all 684 edits below. Half of those notes are under 580 bytes and 95% under 1997. Of the real edits that broke nothing, 58 of 142 got a note. 155 edits count neither as breaking nor as harmless, because the checker could not tell. In 233 edits the edited file has errors of its own, which can keep a checker from reading others. There, 58 files that Plexer named and the checker did not count neither as right nor as wrong. 77 warnings named files that no checker covers.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 84 of 132 (55–71%) | 100% (100–100%) | 50% | 0 of 142 | 9/27 | 26/36 | 13/13 | 28/40 | 8/16 |
| Plexer, any file it lists | 110 of 132 (76–90%) | 37% (30–45%) | 73% | 43 of 142 | 15/27 | 34/36 | 13/13 | 34/40 | 14/16 |
| search for names no longer declared | 67 of 132 (42–59%) | 8% (5–15%) | 47% | 13 of 142 | 5/27 | 24/36 | 10/13 | 18/40 | 10/16 |
| search for names on changed declarations | 97 of 132 (66–81%) | 5% (3–8%) | 67% | 37 of 142 | 12/27 | 31/36 | 12/13 | 28/40 | 14/16 |

### Drift: 352 generated edits

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 152 of 179 (79–90%) | 96% (92–99%) | 49% | 0 of 76 | 38/50 | 25/28 | 40/43 | 40/47 | 9/11 |
| Plexer, any file it lists | 166 of 179 (89–96%) | 58% (50–65%) | 56% | 30 of 76 | 44/50 | 25/28 | 41/43 | 47/47 | 9/11 |
| search for names no longer declared | 43 of 179 (18–30%) | 13% (7–38%) | 16% | 0 of 76 | 6/50 | 9/28 | 13/43 | 11/47 | 4/11 |
| search for names on changed declarations | 148 of 179 (77–88%) | 8% (5–14%) | 72% | 41 of 76 | 36/50 | 21/28 | 40/43 | 40/47 | 11/11 |

### Drift: by edit method and host (Claude vs Antigravity)

Plexer's explicit final-state warnings. "And tests" means that the command ran on until Plexer had read the new code. Antigravity replays `agy-pre-invocation` -> `agy-pre-tool` -> `agy-post-tool` -> `agy-pre-invocation` -> `agy-stop` without `originalFile`.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, zod | caught, click | caught, cobra | caught, clap | caught, flux |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| real, by the edit tool (Claude) | 84 of 132 (55–71%) | 100% (100–100%) | 50% | 0 of 142 | 9/27 | 26/36 | 13/13 | 28/40 | 8/16 |
| real, by a script (Claude) | 84 of 132 (55–71%) | 100% (100–100%) | 50% | 0 of 142 | 9/27 | 26/36 | 13/13 | 28/40 | 8/16 |
| real, by a script and tests (Claude) | 84 of 132 (55–71%) | 100% (100–100%) | 50% | 0 of 142 | 9/27 | 26/36 | 13/13 | 28/40 | 8/16 |
| real, by Antigravity edit tool | 84 of 132 (55–71%) | 100% (100–100%) | 50% | 0 of 142 | 9/27 | 26/36 | 13/13 | 28/40 | 8/16 |
| real, by Antigravity shell script | 84 of 132 (55–71%) | 100% (100–100%) | 50% | 0 of 142 | 9/27 | 26/36 | 13/13 | 28/40 | 8/16 |
| generated, by the edit tool (Claude) | 152 of 179 (79–90%) | 96% (92–99%) | 49% | 0 of 76 | 38/50 | 25/28 | 40/43 | 40/47 | 9/11 |
| generated, by a script (Claude) | 152 of 179 (79–90%) | 96% (92–99%) | 49% | 0 of 76 | 38/50 | 25/28 | 40/43 | 40/47 | 9/11 |
| generated, by a script and tests (Claude) | 152 of 179 (79–90%) | 96% (92–99%) | 49% | 0 of 76 | 38/50 | 25/28 | 40/43 | 40/47 | 9/11 |
| generated, by Antigravity edit tool | 152 of 179 (79–90%) | 95% (91–99%) | 50% | 0 of 76 | 38/50 | 25/28 | 40/43 | 40/47 | 9/11 |
| generated, by Antigravity shell script | 152 of 179 (79–90%) | 95% (91–99%) | 50% | 0 of 76 | 38/50 | 25/28 | 40/43 | 40/47 | 9/11 |

### Drift: explicit warnings by kind of edit

| edit | zod | click | cobra | clap | flux |
| :-- | --: | --: | --: | --: | --: |
| rename | 6/6 | 5/5 | 6/6 | 6/6 | 3/3 |
| remove | 6/6 | 3/4 | 6/6 | 3/6 | 1/1 |
| hide | 5/5 | – | – | 6/6 | 3/3 |
| add a parameter | 5/6 | 4/4 | 5/5 | 4/4 | 1/1 |
| drop a parameter | 3/3 | 6/6 | 6/6 | 4/4 | broke nothing |
| reorder parameters | 4/6 | 5/5 | 5/5 | 6/6 | broke nothing |
| retype a parameter | 3/5 | 0/2 | 5/6 | 2/2 | 1/3 |
| retype the result | 2/4 | 1/1 | 4/5 | 2/5 | broke nothing |
| make it async | 3/5 | broke nothing | – | 5/6 | – |
| rename a field | 1/4 | 1/1 | 3/4 | 2/2 | broke nothing |
