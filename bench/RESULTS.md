Tuning projects. 1912 s (all processes together: drift 1966 s, retrieval 3035 s, plain 481 s, graph 85 s, speed 520 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-27, Intel(R) Xeon(R) Processor @ 2.10GHz, 4 cores, with plexer 4.0.0, Plexer 0e05d44 (before this benchmark), codegraph 1.6.7, codebase-memory 0.13.0.

### Where Plexer loses, and where it wins

|                                                                        | Plexer |                                    best other |
| :--------------------------------------------------------------------- | -----: | --------------------------------------------: |
| Generated breaking edits that get a warning                            |    68% | 85%, search for names on changed declarations |
| Code to change named or printed in 8 KB, request names it              |    96% |                  96%, no graph `word ranking` |
| Source of the code to change printed in 8 KB, request does not name it |    41% |     41%, no graph `word ranking, with source` |
| Real breaking edits that get a warning                                 |    66% | 66%, search for names on changed declarations |
| Code to change named or printed in 8 KB, request does not name it      |    78% |                  71%, no graph `word ranking` |
| Files that use a definition                                            |   100% |                                89%, codegraph |
| Files that use a definition, Luau                                      |    94% |                          77%, codebase-memory |
| Everyday questions with a right place printed in 8 KB                  |    40% |                      18%, codegraph `explore` |
| Everyday questions with a right place named or printed in 8 KB         |    82% |                  50%, no graph `word ranking` |
| Files named for generated edits that really broke                      |    87% | 11%, search for names on changed declarations |
| Files named for real edits that really broke                           |    99% |  4%, search for names on changed declarations |

### Graph: which files use a definition?

| project               |                           Plexer |                 Plexer 0e05d44 |                      codegraph |                codebase-memory |                        no graph |
| :-------------------- | -------------------------------: | -----------------------------: | -----------------------------: | -----------------------------: | ------------------------------: |
| hono (typescript)     |   99% (100% right, 99% found) ±0 |  76% (98% right, 62% found) ±4 |  84% (99% right, 72% found) ±5 |  69% (81% right, 60% found) ±6 |  48% (31% right, 100% found) ±6 |
| flask (python)        | 100% (100% right, 100% found) ±0 |  89% (97% right, 83% found) ±4 |  88% (99% right, 79% found) ±4 |  84% (86% right, 82% found) ±5 |   12% (7% right, 100% found) ±3 |
| chi (go)              | 100% (100% right, 100% found) ±0 | 69% (79% right, 61% found) ±13 | 97% (100% right, 94% found) ±3 | 70% (66% right, 74% found) ±12 | 53% (36% right, 100% found) ±11 |
| ripgrep (rust)        |  100% (100% right, 99% found) ±0 |  60% (95% right, 43% found) ±4 |  87% (95% right, 80% found) ±2 |  69% (66% right, 73% found) ±4 |   13% (7% right, 100% found) ±1 |
| ion (luau)            |   94% (88% right, 100% found) ±3 |  93% (88% right, 99% found) ±3 | 62% (99% right, 45% found) ±11 |  77% (76% right, 79% found) ±8 |  37% (23% right, 100% found) ±7 |
| **mean without Luau** |                **100%** (99–100) |                **73%** (64–84) |                **89%** (85–95) |                **73%** (69–80) |                 **32%** (13–52) |

### Graph: which functions use it?

| project               |                        Plexer |             Plexer 0e05d44 |                   codegraph |            codebase-memory |                    no graph |
| :-------------------- | ----------------------------: | -------------------------: | --------------------------: | -------------------------: | --------------------------: |
| hono (typescript)     |   99% (100% right, 97% found) | 71% (94% right, 57% found) |  79% (99% right, 66% found) | 65% (71% right, 60% found) |  58% (41% right, 98% found) |
| flask (python)        |   99% (100% right, 99% found) | 84% (97% right, 73% found) | 85% (100% right, 74% found) | 72% (75% right, 69% found) |   8% (4% right, 100% found) |
| chi (go)              | 100% (100% right, 100% found) | 67% (86% right, 55% found) | 91% (100% right, 84% found) | 76% (72% right, 80% found) | 66% (49% right, 100% found) |
| ripgrep (rust)        | 100% (100% right, 100% found) | 59% (98% right, 42% found) |  72% (96% right, 57% found) | 57% (66% right, 50% found) |  10% (5% right, 100% found) |
| ion (luau)            |    92% (89% right, 96% found) | 92% (89% right, 95% found) |  81% (99% right, 68% found) | 69% (77% right, 63% found) | 52% (35% right, 100% found) |
| **mean without Luau** |              **99%** (99–100) |            **70%** (62–79) |             **82%** (75–90) |            **67%** (61–75) |              **36%** (9–64) |

### Graph: share of files found, by kind of use, without Luau

|                                                       | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :---------------------------------------------------- | -----: | -------------: | --------: | --------------: | -------: |
| calls                                                 |   100% |            71% |       81% |             65% |     100% |
| uses of types                                         |    99% |            39% |       90% |             81% |     100% |
| names defined more than once                          |    99% |            54% |       74% |             52% |     100% |
| uses of module-level values (not in the scores above) |    76% |            49% |       65% |             83% |      99% |

### Retrieval: 124 requests that do not name the code (main score)

| tool                                                    |     in 2 KB |     in 4 KB |     in 8 KB | hono, 8 KB | flask, 8 KB | chi, 8 KB | ripgrep, 8 KB | source printed, 8 KB | whole answer | answer size |
| :------------------------------------------------------ | ----------: | ----------: | ----------: | ---------: | ----------: | --------: | ------------: | -------------------: | -----------: | ----------: |
| Plexer `explore`                                        | 36% (28–44) | 54% (46–62) | 78% (72–85) |        79% |         76% |       80% |           79% |                  41% |          78% |      7.3 KB |
| Plexer `ask` (alternative)                              | 32% (25–40) | 46% (38–54) | 54% (46–62) |        46% |         55% |       61% |           54% |                  26% |          54% |      4.5 KB |
| Plexer 0e05d44 `explore`                                | 27% (20–35) | 28% (22–36) | 35% (27–43) |        34% |         30% |       42% |           34% |                  18% |          35% |      6.2 KB |
| Plexer 0e05d44 `ask` (alternative)                      | 17% (11–24) | 31% (23–39) | 34% (26–42) |        29% |         34% |       47% |           28% |                  18% |          34% |      4.7 KB |
| codegraph `explore`                                     | 16% (10–22) | 20% (14–26) | 26% (19–33) |        22% |         32% |       42% |           13% |                  15% |          37% |     15.1 KB |
| codegraph `query` (alternative)                         | 18% (12–24) | 31% (23–38) | 31% (23–38) |        23% |         36% |       37% |           29% |                   1% |          31% |      4.2 KB |
| codegraph `context` (alternative)                       | 19% (13–26) | 19% (13–26) | 20% (13–26) |        21% |         20% |       26% |           14% |                  14% |          20% |      3.7 KB |
| codebase-memory `search_graph`                          | 24% (17–32) | 32% (24–40) | 37% (29–45) |        23% |         29% |       60% |           37% |                   0% |          37% |      4.4 KB |
| codebase-memory `search_graph, more rows` (alternative) | 24% (17–32) | 32% (24–40) | 40% (32–48) |        24% |         36% |       67% |           38% |                   0% |          49% |     15.1 KB |
| no graph `word ranking`                                 | 53% (44–60) | 63% (54–71) | 71% (63–77) |        72% |         79% |       83% |           55% |                   0% |          80% |     14.6 KB |
| no graph `word ranking, with source` (alternative)      | 24% (17–32) | 32% (24–40) | 42% (34–50) |        39% |         56% |       52% |           26% |                  41% |          52% |     23.2 KB |

### Retrieval: 36 requests that name the code (easy)

| tool                                                    |     in 2 KB |     in 4 KB |     in 8 KB | hono, 8 KB | flask, 8 KB | chi, 8 KB | ripgrep, 8 KB | source printed, 8 KB | whole answer | answer size |
| :------------------------------------------------------ | ----------: | ----------: | ----------: | ---------: | ----------: | --------: | ------------: | -------------------: | -----------: | ----------: |
| Plexer `explore`                                        | 66% (51–79) | 86% (77–95) | 96% (91–99) |       100% |         91% |      100% |           83% |                  73% |          96% |      7.6 KB |
| Plexer `ask` (alternative)                              | 69% (54–82) | 84% (73–93) | 86% (75–95) |        75% |         89% |       90% |           82% |                  48% |          86% |      4.5 KB |
| Plexer 0e05d44 `explore`                                | 82% (71–94) | 82% (71–94) | 87% (76–96) |        63% |         91% |       99% |           82% |                  61% |          87% |      6.0 KB |
| Plexer 0e05d44 `ask` (alternative)                      | 73% (61–86) | 82% (72–92) | 83% (74–93) |        63% |         86% |       95% |           76% |                  36% |          83% |      4.6 KB |
| codegraph `explore`                                     | 68% (53–82) | 70% (57–83) | 81% (69–92) |        56% |         82% |       99% |           63% |                  61% |          86% |     14.6 KB |
| codegraph `query` (alternative)                         | 74% (60–86) | 81% (70–90) | 81% (70–90) |        94% |         73% |       85% |           57% |                   1% |          81% |      4.1 KB |
| codegraph `context` (alternative)                       | 55% (39–70) | 55% (40–70) | 55% (40–70) |        38% |         75% |       60% |           25% |                  45% |          55% |      3.6 KB |
| codebase-memory `search_graph`                          | 75% (64–86) | 85% (76–94) | 85% (77–94) |        75% |         92% |       94% |           60% |                   0% |          85% |      4.0 KB |
| codebase-memory `search_graph, more rows` (alternative) | 75% (64–86) | 85% (76–94) | 88% (79–96) |        81% |         92% |       96% |           60% |                   0% |          94% |     14.1 KB |
| no graph `word ranking`                                 | 81% (70–91) | 91% (82–98) | 96% (92–99) |       100% |         96% |      100% |           77% |                   0% |          98% |     16.0 KB |
| no graph `word ranking, with source` (alternative)      | 37% (23–50) | 48% (34–63) | 58% (44–73) |        38% |         65% |       75% |           22% |                  58% |          83% |     27.6 KB |

### Retrieval: 60 everyday questions, one right place is enough

| tool                                      |     in 2 KB |     in 4 KB |     in 8 KB | hono, 8 KB | flask, 8 KB | chi, 8 KB | ripgrep, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :---------------------------------------- | ----------: | ----------: | ----------: | ---------: | ----------: | --------: | ------------: | --------: | -----------: | --------: | ----------: | ---------: | --------------: | ------------------------: | ----------: |
| Plexer `explore`                          | 40% (28–53) | 53% (42–65) | 82% (72–90) |        80% |         73% |       80% |           93% |       81% |          92% |       92% |         75% |        75% |             50% |                       40% |      7.0 KB |
| Plexer `ask`                              | 23% (13–35) | 43% (32–57) | 53% (42–65) |        60% |         53% |       47% |           53% |       56% |          67% |       50% |         50% |        50% |             25% |                       23% |      4.5 KB |
| Plexer 0e05d44 `explore`                  | 37% (25–48) | 37% (25–48) | 47% (33–60) |        47% |         47% |       47% |           47% |       44% |          50% |       67% |         50% |        38% |              0% |                       32% |      6.8 KB |
| Plexer 0e05d44 `ask`                      | 25% (15–37) | 32% (22–43) | 37% (25–50) |        27% |         53% |       33% |           33% |       25% |          50% |       33% |         38% |        50% |             25% |                       20% |      4.9 KB |
| codegraph `explore`                       |  13% (5–23) |  15% (7–25) | 23% (13–35) |        13% |         27% |       27% |           27% |       13% |          50% |       17% |         38% |        13% |              0% |                       18% |     15.6 KB |
| codegraph `query`                         | 23% (13–35) | 35% (23–47) | 42% (30–53) |         7% |         47% |       73% |           40% |       50% |          42% |       42% |         38% |        50% |              0% |                        0% |      5.0 KB |
| codegraph `context`                       |  13% (7–22) |  13% (7–22) |  13% (7–22) |        13% |         13% |       13% |           13% |       13% |          33% |        8% |         13% |         0% |              0% |                        7% |      3.9 KB |
| codebase-memory `search_graph`            | 22% (12–32) | 32% (20–43) | 37% (25–48) |         7% |         47% |       53% |           40% |       38% |          33% |       67% |         38% |        13% |              0% |                        0% |      4.5 KB |
| codebase-memory `search_graph, more rows` | 22% (12–32) | 32% (20–43) | 47% (33–58) |        13% |         60% |       67% |           47% |       44% |          50% |       67% |         63% |        25% |              0% |                        0% |     17.8 KB |
| no graph `word ranking`                   | 30% (20–40) | 42% (30–55) | 50% (37–63) |        47% |         60% |       53% |           40% |       63% |          42% |       83% |         38% |        25% |              0% |                        0% |     18.2 KB |
| no graph `word ranking, with source`      |   8% (2–15) |  10% (3–18) |  12% (3–20) |        20% |         13% |        7% |            7% |        6% |          17% |        8% |         38% |         0% |              0% |                       12% |     32.2 KB |

### Retrieval: requests that have nothing to do with the project

| tool                                      | named no code | under 1 KB | code files named | answer size |
| :---------------------------------------- | ------------: | ---------: | ---------------: | ----------: |
| Plexer `explore`                          |       0 of 32 |   29 of 32 |              7.2 |      1.5 KB |
| Plexer `ask`                              |       0 of 32 |   18 of 32 |              3.6 |      1.6 KB |
| Plexer 0e05d44 `explore`                  |       1 of 32 |    1 of 32 |              8.2 |      5.6 KB |
| Plexer 0e05d44 `ask`                      |       0 of 32 |    0 of 32 |              6.9 |      4.8 KB |
| codegraph `explore`                       |       0 of 32 |    0 of 32 |             11.9 |     15.7 KB |
| codegraph `query`                         |       0 of 32 |    0 of 32 |             21.2 |      5.1 KB |
| codegraph `context`                       |       0 of 32 |    0 of 32 |              4.1 |      4.0 KB |
| codebase-memory `search_graph`            |       0 of 32 |    0 of 32 |             20.8 |      4.7 KB |
| codebase-memory `search_graph, more rows` |       0 of 32 |    0 of 32 |             50.6 |     17.9 KB |
| no graph `word ranking`                   |       0 of 32 |    0 of 32 |             54.1 |     16.7 KB |
| no graph `word ranking, with source`      |       0 of 32 |    0 of 32 |             11.3 |     29.4 KB |

### Drift: 290 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: hono 40 of 523 (19 commits could not be checked), flask 33 of 462 (488 commits could not be checked), chi 6 of 123 (178 commits could not be checked), ripgrep 40 of 469 (9 commits could not be checked), ion 0 of 11 edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 437 of all 701 edits below. Half of those notes are under 579 bytes and 95% under 1576. Of the real edits that broke nothing, 26 of 137 got a note. 119 edits count neither as breaking nor as harmless, because the checker could not tell. In 224 edits the edited file has errors of its own, which can keep a checker from reading others. There, 25 files that Plexer named and the checker did not count neither as right nor as wrong. 31 warnings named files that no checker covers.

|                                          | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, hono | caught, flask | caught, chi | caught, ripgrep | caught, ion |
| :--------------------------------------- | --------------------: | ---------------------: | -----------------: | ---------------------------------: | -----------: | ------------: | ----------: | --------------: | ----------: |
| Plexer's explicit warnings               |    79 of 119 (58–75%) |          99% (95–100%) |                48% |                           0 of 137 |        19/40 |         26/33 |         6/6 |           28/40 |           – |
| Plexer, any file it lists                |    97 of 119 (74–89%) |           39% (31–47%) |                59% |                          18 of 137 |        29/40 |         28/33 |         6/6 |           34/40 |           – |
| search for names no longer declared      |    48 of 119 (32–49%) |              4% (2–8%) |                32% |                           5 of 137 |        12/40 |         16/33 |         3/6 |           17/40 |           – |
| search for names on changed declarations |    78 of 119 (57–74%) |              4% (2–6%) |                72% |                          19 of 137 |        27/40 |         21/33 |         3/6 |           27/40 |           – |
| Plexer 0e05d44, explicit warnings        |    23 of 119 (13–27%) |          90% (71–100%) |                13% |                           0 of 137 |        10/40 |         10/33 |         1/6 |            2/40 |           – |

### Drift: 342 generated edits

|                                          | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, hono | caught, flask | caught, chi | caught, ripgrep | caught, ion |
| :--------------------------------------- | --------------------: | ---------------------: | -----------------: | ---------------------------------: | -----------: | ------------: | ----------: | --------------: | ----------: |
| Plexer's explicit warnings               |   138 of 202 (62–74%) |           87% (78–96%) |                49% |                            0 of 66 |        37/50 |         17/27 |       32/45 |           29/45 |       23/35 |
| Plexer, any file it lists                |   174 of 202 (81–91%) |           45% (38–53%) |                71% |                           28 of 66 |        44/50 |         20/27 |       38/45 |           41/45 |       31/35 |
| search for names no longer declared      |    55 of 202 (21–34%) |           24% (14–53%) |                25% |                            0 of 66 |        10/50 |         12/27 |       15/45 |            6/45 |       12/35 |
| search for names on changed declarations |   171 of 202 (80–89%) |            11% (8–16%) |                77% |                           34 of 66 |        40/50 |         23/27 |       42/45 |           35/45 |       31/35 |
| Plexer 0e05d44, explicit warnings        |    39 of 202 (14–25%) |        100% (100–100%) |                15% |                            0 of 66 |        20/50 |          8/27 |        5/45 |            1/45 |        5/35 |

### Drift: 69 real edits to settings, flags, routes and names used in text

|                                          | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, hono | caught, flask | caught, chi | caught, ripgrep | caught, ion |
| :--------------------------------------- | --------------------: | ---------------------: | -----------------: | ---------------------------------: | -----------: | ------------: | ----------: | --------------: | ----------: |
| Plexer's explicit warnings               |        0 of 19 (0–0%) |              0% (0–0%) |                 0% |                            2 of 39 |          0/4 |          0/15 |           – |               – |           – |
| Plexer, any file it lists                |       2 of 19 (0–27%) |            20% (0–44%) |                11% |                           11 of 39 |          0/4 |          2/15 |           – |               – |           – |
| search for names no longer declared      |       2 of 19 (0–27%) |            12% (0–26%) |                 8% |                            5 of 39 |          1/4 |          1/15 |           – |               – |           – |
| search for names on changed declarations |       4 of 19 (5–42%) |            13% (3–25%) |                14% |                           10 of 39 |          1/4 |          3/15 |           – |               – |           – |
| Plexer 0e05d44, explicit warnings        |        0 of 19 (0–0%) |              0% (0–0%) |                 0% |                            1 of 39 |          0/4 |          0/15 |           – |               – |           – |

### Drift: explicit warnings by kind of edit

| edit               | hono |         flask | chi | ripgrep |           ion |
| :----------------- | ---: | ------------: | --: | ------: | ------------: |
| rename             |  6/6 |           5/6 | 6/6 |     6/6 |           5/6 |
| remove             |  6/6 |           6/6 | 6/6 |     5/5 |           6/6 |
| hide               |  6/6 |             – |   – |     5/6 |           6/6 |
| add a parameter    |  6/6 |           3/3 | 5/6 |     4/4 |           3/3 |
| drop a parameter   |  5/5 |           2/5 | 6/6 |     2/2 | broke nothing |
| reorder parameters |  4/6 |           1/5 | 5/5 |     6/6 |           2/3 |
| retype a parameter |  2/6 | broke nothing | 0/6 |     0/5 |           0/3 |
| retype the result  |  0/4 |           0/1 | 0/6 |     0/5 |           0/4 |
| make it async      |  1/2 |           0/1 |   – |     1/5 |             – |
| rename a field     |  1/3 |             – | 4/4 |     0/1 |           1/4 |

### Speed: typical time (slowest run)

| project |            tool |     first index | one question, from the shell | answer correct after an edit | question to a running server* | hook after adding a function | hook after an edit inside one | hook after renaming one | hook after adding one to the largest file | peak memory while indexing |
| :------ | --------------: | --------------: | ---------------------------: | ---------------------------: | ----------------------------: | ---------------------------: | ----------------------------: | ----------------------: | ----------------------------------------: | -------------------------: |
| hono    |          Plexer |   3.3 s (3.4 s) |              159 ms (185 ms) |                1.1 s (1.1 s) |                 15 ms (20 ms) |               72 ms (119 ms) |                 65 ms (94 ms) |         149 ms (204 ms) |                           209 ms (239 ms) |                     521 MB |
| hono    |  Plexer 0e05d44 |   3.8 s (3.9 s) |              246 ms (255 ms) |                1.2 s (1.7 s) |                 20 ms (31 ms) |                57 ms (83 ms) |                53 ms (114 ms) |           50 ms (82 ms) |                           286 ms (342 ms) |                     573 MB |
| hono    |       codegraph |   4.9 s (5.0 s) |              408 ms (453 ms) |                1.4 s (1.5 s) |                 45 ms (79 ms) |                            – |                             – |                       – |                                         – |                     667 MB |
| hono    | codebase-memory |   2.8 s (2.8 s) |              532 ms (559 ms) |                3.1 s (3.2 s) |                 16 ms (21 ms) |                            – |                             – |                       – |                                         – |                     193 MB |
| flask   |          Plexer |   1.2 s (1.3 s) |              126 ms (135 ms) |              632 ms (662 ms) |                 12 ms (18 ms) |               87 ms (124 ms) |                 66 ms (79 ms) |         161 ms (186 ms) |                           111 ms (126 ms) |                     318 MB |
| flask   |  Plexer 0e05d44 |   1.4 s (1.4 s) |              200 ms (211 ms) |              728 ms (743 ms) |                 19 ms (31 ms) |              103 ms (129 ms) |                94 ms (103 ms) |         130 ms (154 ms) |                           121 ms (166 ms) |                     424 MB |
| flask   |       codegraph |   1.8 s (1.9 s) |              389 ms (419 ms) |                1.1 s (1.1 s) |                58 ms (207 ms) |                            – |                             – |                       – |                                         – |                     346 MB |
| flask   | codebase-memory |   1.8 s (1.8 s) |              531 ms (536 ms) |                2.1 s (2.2 s) |                 20 ms (28 ms) |                            – |                             – |                       – |                                         – |                     164 MB |
| chi     |          Plexer | 896 ms (924 ms) |              116 ms (140 ms) |              396 ms (415 ms) |                  8 ms (12 ms) |                54 ms (85 ms) |                 44 ms (50 ms) |           47 ms (71 ms) |                             58 ms (73 ms) |                     270 MB |
| chi     |  Plexer 0e05d44 |  994 ms (1.1 s) |              176 ms (204 ms) |              447 ms (458 ms) |                 20 ms (31 ms) |                44 ms (63 ms) |                 40 ms (48 ms) |           41 ms (45 ms) |                             60 ms (74 ms) |                     266 MB |
| chi     |       codegraph |   1.2 s (1.2 s) |              385 ms (410 ms) |              908 ms (942 ms) |                34 ms (184 ms) |                            – |                             – |                       – |                                         – |                     325 MB |
| chi     | codebase-memory |   1.5 s (1.6 s) |              539 ms (569 ms) |                1.9 s (1.9 s) |                 14 ms (25 ms) |                            – |                             – |                       – |                                         – |                     147 MB |
| ripgrep |          Plexer |   2.5 s (2.6 s) |              154 ms (175 ms) |              901 ms (934 ms) |                 16 ms (29 ms) |               85 ms (124 ms) |                 53 ms (92 ms) |           68 ms (92 ms) |                           246 ms (331 ms) |                     490 MB |
| ripgrep |  Plexer 0e05d44 |   3.4 s (3.4 s) |              279 ms (324 ms) |              552 ms (572 ms) |                 24 ms (39 ms) |                48 ms (70 ms) |                 45 ms (92 ms) |           45 ms (50 ms) |                           205 ms (236 ms) |                     472 MB |
| ripgrep |       codegraph |   2.9 s (3.1 s) |              488 ms (539 ms) |              889 ms (945 ms) |               102 ms (360 ms) |                            – |                             – |                       – |                                         – |                     500 MB |
| ripgrep | codebase-memory |   2.5 s (2.8 s) |              531 ms (539 ms) |                3.1 s (3.1 s) |                 35 ms (67 ms) |                            – |                             – |                       – |                                         – |                     199 MB |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 hooks of each kind. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** Plexer runs `explore`; its older version has only `ask` there, a shorter answer. codegraph runs `codegraph_explore` and codebase-memory `search_graph`.
