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
