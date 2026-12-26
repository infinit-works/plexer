Tuning projects. 1680 s (all processes together: drift 1633 s, retrieval 2813 s, plain 460 s, graph 81 s, speed 434 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-26, Intel(R) Xeon(R) Processor @ 2.10GHz, 4 cores, with plexer 4.0.0, Plexer 0e05d44 (before this benchmark), codegraph 1.6.7, codebase-memory 0.13.0.

### Where Plexer loses, and where it wins

|  | Plexer | best other |
| :-- | --: | --: |
| Real breaking edits that get a warning | 19% | 40%, search for vanished names |
| Generated breaking edits that get a warning | 19% | 27%, search for vanished names |
| Code to change named or printed in 8 KB, request names it | 96% | 96%, no graph `word ranking` |
| Source of the code to change printed in 8 KB, request does not name it | 41% | 41%, no graph `word ranking, with source` |
| Code to change named or printed in 8 KB, request does not name it | 78% | 71%, no graph `word ranking` |
| Files that use a definition | 100% | 89%, codegraph |
| Files that use a definition, Luau | 93% | 77%, codebase-memory |
| Everyday questions with a right place printed in 8 KB | 40% | 18%, codegraph `explore` |
| Everyday questions with a right place named or printed in 8 KB | 82% | 50%, no graph `word ranking` |

### Graph: which files use a definition?

| project | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :-- | --: | --: | --: | --: | --: |
| hono (typescript) | 99% (100% right, 99% found) ±0 | 76% (98% right, 62% found) ±4 | 84% (99% right, 72% found) ±5 | 69% (81% right, 60% found) ±6 | 48% (31% right, 100% found) ±6 |
| flask (python) | 100% (100% right, 100% found) ±0 | 89% (97% right, 83% found) ±4 | 88% (99% right, 79% found) ±4 | 84% (86% right, 82% found) ±5 | 12% (7% right, 100% found) ±3 |
| chi (go) | 100% (100% right, 100% found) ±0 | 69% (79% right, 61% found) ±13 | 97% (100% right, 94% found) ±3 | 70% (66% right, 74% found) ±12 | 53% (36% right, 100% found) ±11 |
| ripgrep (rust) | 100% (100% right, 99% found) ±0 | 60% (95% right, 43% found) ±4 | 87% (95% right, 80% found) ±2 | 69% (66% right, 73% found) ±4 | 13% (7% right, 100% found) ±1 |
| ion (luau) | 93% (88% right, 99% found) ±3 | 93% (88% right, 99% found) ±3 | 62% (99% right, 45% found) ±11 | 77% (76% right, 79% found) ±7 | 37% (23% right, 100% found) ±7 |
| **mean without Luau** | **100%** (99–100) | **73%** (64–84) | **89%** (85–95) | **73%** (69–80) | **32%** (13–52) |

### Graph: which functions use it?

| project | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :-- | --: | --: | --: | --: | --: |
| hono (typescript) | 99% (100% right, 97% found) | 71% (94% right, 57% found) | 79% (99% right, 66% found) | 65% (71% right, 60% found) | 58% (41% right, 98% found) |
| flask (python) | 99% (100% right, 99% found) | 84% (97% right, 73% found) | 85% (100% right, 74% found) | 72% (75% right, 69% found) | 8% (4% right, 100% found) |
| chi (go) | 100% (100% right, 100% found) | 67% (86% right, 55% found) | 91% (100% right, 84% found) | 76% (72% right, 80% found) | 66% (49% right, 100% found) |
| ripgrep (rust) | 100% (100% right, 100% found) | 59% (98% right, 42% found) | 72% (96% right, 57% found) | 57% (66% right, 50% found) | 10% (5% right, 100% found) |
| ion (luau) | 92% (89% right, 95% found) | 92% (89% right, 95% found) | 81% (99% right, 68% found) | 69% (77% right, 63% found) | 52% (35% right, 100% found) |
| **mean without Luau** | **99%** (99–100) | **70%** (62–79) | **82%** (75–90) | **67%** (61–75) | **36%** (9–64) |

### Graph: share of files found, by kind of use, without Luau

|  | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :-- | --: | --: | --: | --: | --: |
| calls | 100% | 71% | 81% | 65% | 100% |
| uses of types | 99% | 39% | 90% | 81% | 100% |
| names defined more than once | 99% | 54% | 74% | 52% | 100% |
| uses of module-level values (not in the scores above) | 76% | 49% | 65% | 83% | 99% |

### Retrieval: 124 requests that do not name the code (main score)

| tool | in 2 KB | in 4 KB | in 8 KB | hono, 8 KB | flask, 8 KB | chi, 8 KB | ripgrep, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 36% (28–44) | 54% (46–62) | 78% (72–85) | 79% | 76% | 80% | 79% | 41% | 78% | 7.3 KB |
| Plexer `ask` (alternative) | 32% (25–40) | 46% (38–54) | 54% (46–62) | 46% | 55% | 61% | 54% | 26% | 54% | 4.5 KB |
| Plexer 0e05d44 `explore` | 27% (20–35) | 28% (22–36) | 35% (27–43) | 34% | 30% | 42% | 34% | 18% | 35% | 6.2 KB |
| Plexer 0e05d44 `ask` (alternative) | 17% (11–24) | 31% (23–39) | 34% (26–42) | 29% | 34% | 47% | 28% | 18% | 34% | 4.7 KB |
| codegraph `explore` | 16% (10–22) | 20% (14–26) | 26% (19–33) | 22% | 32% | 42% | 13% | 15% | 37% | 15.1 KB |
| codegraph `query` (alternative) | 18% (12–24) | 31% (23–38) | 31% (23–38) | 23% | 36% | 37% | 29% | 1% | 31% | 4.2 KB |
| codegraph `context` (alternative) | 19% (13–26) | 19% (13–26) | 20% (13–26) | 21% | 20% | 26% | 14% | 14% | 20% | 3.7 KB |
| codebase-memory `search_graph` | 24% (17–32) | 32% (24–40) | 37% (29–45) | 23% | 29% | 60% | 37% | 0% | 37% | 4.4 KB |
| codebase-memory `search_graph, more rows` (alternative) | 24% (17–32) | 32% (24–40) | 40% (32–48) | 24% | 36% | 67% | 38% | 0% | 49% | 15.1 KB |
| no graph `word ranking` | 53% (44–60) | 63% (54–71) | 71% (63–77) | 72% | 79% | 83% | 55% | 0% | 80% | 14.6 KB |
| no graph `word ranking, with source` (alternative) | 24% (17–32) | 32% (24–40) | 42% (34–50) | 39% | 56% | 52% | 26% | 41% | 52% | 23.2 KB |

### Retrieval: 36 requests that name the code (easy)

| tool | in 2 KB | in 4 KB | in 8 KB | hono, 8 KB | flask, 8 KB | chi, 8 KB | ripgrep, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 66% (51–79) | 86% (77–95) | 96% (91–99) | 100% | 91% | 100% | 83% | 73% | 96% | 7.6 KB |
| Plexer `ask` (alternative) | 69% (54–82) | 84% (73–93) | 86% (75–95) | 75% | 89% | 90% | 82% | 48% | 86% | 4.5 KB |
| Plexer 0e05d44 `explore` | 82% (71–94) | 82% (71–94) | 87% (76–96) | 63% | 91% | 99% | 82% | 61% | 87% | 6.0 KB |
| Plexer 0e05d44 `ask` (alternative) | 73% (61–86) | 82% (72–92) | 83% (74–93) | 63% | 86% | 95% | 76% | 36% | 83% | 4.6 KB |
| codegraph `explore` | 68% (53–82) | 70% (57–83) | 81% (69–92) | 56% | 82% | 99% | 63% | 61% | 86% | 14.6 KB |
| codegraph `query` (alternative) | 74% (60–86) | 81% (70–90) | 81% (70–90) | 94% | 73% | 85% | 57% | 1% | 81% | 4.1 KB |
| codegraph `context` (alternative) | 55% (39–70) | 55% (40–70) | 55% (40–70) | 38% | 75% | 60% | 25% | 45% | 55% | 3.6 KB |
| codebase-memory `search_graph` | 75% (64–86) | 85% (76–94) | 85% (77–94) | 75% | 92% | 94% | 60% | 0% | 85% | 4.0 KB |
| codebase-memory `search_graph, more rows` (alternative) | 75% (64–86) | 85% (76–94) | 88% (79–96) | 81% | 92% | 96% | 60% | 0% | 94% | 14.1 KB |
| no graph `word ranking` | 81% (70–91) | 91% (82–98) | 96% (92–99) | 100% | 96% | 100% | 77% | 0% | 98% | 16.0 KB |
| no graph `word ranking, with source` (alternative) | 37% (23–50) | 48% (34–63) | 58% (44–73) | 38% | 65% | 75% | 22% | 58% | 83% | 27.6 KB |

### Retrieval: 60 everyday questions, one right place is enough

| tool | in 2 KB | in 4 KB | in 8 KB | hono, 8 KB | flask, 8 KB | chi, 8 KB | ripgrep, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 40% (28–53) | 53% (42–65) | 82% (72–90) | 80% | 73% | 80% | 93% | 81% | 92% | 92% | 75% | 75% | 50% | 40% | 7.0 KB |
| Plexer `ask` | 23% (13–35) | 43% (32–57) | 53% (42–65) | 60% | 53% | 47% | 53% | 56% | 67% | 50% | 50% | 50% | 25% | 23% | 4.5 KB |
| Plexer 0e05d44 `explore` | 37% (25–48) | 37% (25–48) | 47% (33–60) | 47% | 47% | 47% | 47% | 44% | 50% | 67% | 50% | 38% | 0% | 32% | 6.8 KB |
| Plexer 0e05d44 `ask` | 25% (15–37) | 32% (22–43) | 37% (25–50) | 27% | 53% | 33% | 33% | 25% | 50% | 33% | 38% | 50% | 25% | 20% | 4.9 KB |
| codegraph `explore` | 13% (5–23) | 15% (7–25) | 23% (13–35) | 13% | 27% | 27% | 27% | 13% | 50% | 17% | 38% | 13% | 0% | 18% | 15.6 KB |
| codegraph `query` | 23% (13–35) | 35% (23–47) | 42% (30–53) | 7% | 47% | 73% | 40% | 50% | 42% | 42% | 38% | 50% | 0% | 0% | 5.0 KB |
| codegraph `context` | 13% (7–22) | 13% (7–22) | 13% (7–22) | 13% | 13% | 13% | 13% | 13% | 33% | 8% | 13% | 0% | 0% | 7% | 3.9 KB |
| codebase-memory `search_graph` | 22% (12–32) | 32% (20–43) | 37% (25–48) | 7% | 47% | 53% | 40% | 38% | 33% | 67% | 38% | 13% | 0% | 0% | 4.5 KB |
| codebase-memory `search_graph, more rows` | 22% (12–32) | 32% (20–43) | 47% (33–58) | 13% | 60% | 67% | 47% | 44% | 50% | 67% | 63% | 25% | 0% | 0% | 17.8 KB |
| no graph `word ranking` | 30% (20–40) | 42% (30–55) | 50% (37–63) | 47% | 60% | 53% | 40% | 63% | 42% | 83% | 38% | 25% | 0% | 0% | 18.2 KB |
| no graph `word ranking, with source` | 8% (2–15) | 10% (3–18) | 12% (3–20) | 20% | 13% | 7% | 7% | 6% | 17% | 8% | 38% | 0% | 0% | 12% | 32.2 KB |

### Retrieval: requests that have nothing to do with the project

| tool | named no code | under 1 KB | code files named | answer size |
| :-- | --: | --: | --: | --: |
| Plexer `explore` | 0 of 32 | 29 of 32 | 7.2 | 1.5 KB |
| Plexer `ask` | 0 of 32 | 18 of 32 | 3.6 | 1.6 KB |
| Plexer 0e05d44 `explore` | 1 of 32 | 1 of 32 | 8.2 | 5.6 KB |
| Plexer 0e05d44 `ask` | 0 of 32 | 0 of 32 | 6.9 | 4.8 KB |
| codegraph `explore` | 0 of 32 | 0 of 32 | 11.9 | 15.7 KB |
| codegraph `query` | 0 of 32 | 0 of 32 | 21.2 | 5.1 KB |
| codegraph `context` | 0 of 32 | 0 of 32 | 4.1 | 4.0 KB |
| codebase-memory `search_graph` | 0 of 32 | 0 of 32 | 20.8 | 4.7 KB |
| codebase-memory `search_graph, more rows` | 0 of 32 | 0 of 32 | 50.6 | 17.9 KB |
| no graph `word ranking` | 0 of 32 | 0 of 32 | 54.1 | 16.7 KB |
| no graph `word ranking, with source` | 0 of 32 | 0 of 32 | 11.3 | 29.4 KB |

### Drift: 290 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: hono 40 of 523 (19 commits could not be checked), flask 33 of 462 (488 commits could not be checked), chi 6 of 123 (178 commits could not be checked), ripgrep 40 of 469 (9 commits could not be checked), ion 0 of 11 edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 430 of all 701 edits below. Half of those notes are under 513 bytes and 95% under 1495. Of the real edits that broke nothing, 54 of 137 got a note. 119 edits count neither as breaking nor as harmless, because the checker could not tell. 11 warnings named files that no checker covers.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, hono | caught, flask | caught, chi | caught, ripgrep | caught, ion |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 23 of 119 (13–27%) | 100% (100–100%) | 13% | 0 of 137 | 10/40 | 10/33 | 1/6 | 2/40 | – |
| Plexer, any file it lists | 69 of 119 (48–66%) | 20% (14–26%) | 42% | 36 of 137 | 22/40 | 22/33 | 3/6 | 22/40 | – |
| search for names no longer declared | 48 of 119 (32–49%) | 4% (2–8%) | 32% | 5 of 137 | 12/40 | 16/33 | 3/6 | 17/40 | – |
| Plexer 0e05d44, explicit warnings | 23 of 119 (13–27%) | 90% (71–100%) | 13% | 0 of 137 | 10/40 | 10/33 | 1/6 | 2/40 | – |

### Drift: 342 generated edits

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, hono | caught, flask | caught, chi | caught, ripgrep | caught, ion |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 39 of 202 (14–25%) | 100% (100–100%) | 15% | 0 of 66 | 19/50 | 8/27 | 6/45 | 1/45 | 5/35 |
| Plexer, any file it lists | 111 of 202 (48–62%) | 48% (40–58%) | 47% | 17 of 66 | 35/50 | 19/27 | 11/45 | 28/45 | 18/35 |
| search for names no longer declared | 55 of 202 (21–34%) | 24% (14–53%) | 25% | 0 of 66 | 10/50 | 12/27 | 15/45 | 6/45 | 12/35 |
| Plexer 0e05d44, explicit warnings | 39 of 202 (14–25%) | 100% (100–100%) | 15% | 0 of 66 | 20/50 | 8/27 | 5/45 | 1/45 | 5/35 |

### Drift: 69 real edits to settings, flags, routes and names used in text

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, hono | caught, flask | caught, chi | caught, ripgrep | caught, ion |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 0 of 19 (0–0%) | 0% (0–0%) | 0% | 1 of 39 | 0/4 | 0/15 | – | – | – |
| Plexer, any file it lists | 4 of 19 (4–43%) | 35% (6–60%) | 19% | 7 of 39 | 1/4 | 3/15 | – | – | – |
| search for names no longer declared | 2 of 19 (0–27%) | 12% (0–26%) | 8% | 5 of 39 | 1/4 | 1/15 | – | – | – |
| Plexer 0e05d44, explicit warnings | 0 of 19 (0–0%) | 0% (0–0%) | 0% | 1 of 39 | 0/4 | 0/15 | – | – | – |

### Drift: explicit warnings by kind of edit

| edit | hono | flask | chi | ripgrep | ion |
| :-- | --: | --: | --: | --: | --: |
| rename | 5/6 | 3/6 | 4/6 | 0/6 | 1/6 |
| remove | 4/6 | 4/6 | 1/6 | 0/5 | 0/6 |
| hide | 6/6 | – | – | 0/6 | 4/6 |
| add a parameter | 4/6 | 1/3 | 1/6 | 1/4 | 0/3 |
| drop a parameter | 0/5 | 0/5 | 0/6 | 0/2 | broke nothing |
| reorder parameters | 0/6 | 0/5 | 0/5 | 0/6 | 0/3 |
| retype a parameter | 0/6 | broke nothing | 0/6 | 0/5 | 0/3 |
| retype the result | 0/4 | 0/1 | 0/6 | 0/5 | 0/4 |
| make it async | 0/2 | 0/1 | – | 0/5 | – |
| rename a field | 0/3 | – | 0/4 | 0/1 | 0/4 |

### Speed: typical time (slowest run)

| project | tool | first index | one question, from the shell | answer correct after an edit | question to a running server* | post-edit hook, harmless edit | peak memory while indexing |
| :-- | --: | --: | --: | --: | --: | --: | --: |
| hono | Plexer | 3.0 s (3.2 s) | 164 ms (192 ms) | 1.4 s (1.4 s) | 15 ms (19 ms) | 67 ms (111 ms) | 523 MB |
| hono | Plexer 0e05d44 | 3.3 s (3.6 s) | 258 ms (289 ms) | 1.2 s (1.2 s) | 23 ms (32 ms) | 57 ms (94 ms) | 589 MB |
| hono | codegraph | 4.4 s (4.8 s) | 412 ms (460 ms) | 1.4 s (1.4 s) | 48 ms (94 ms) | – | 672 MB |
| hono | codebase-memory | 2.5 s (2.8 s) | 550 ms (622 ms) | 3.1 s (3.2 s) | 16 ms (21 ms) | – | 198 MB |
| flask | Plexer | 1.2 s (1.3 s) | 120 ms (126 ms) | 662 ms (686 ms) | 11 ms (16 ms) | 98 ms (133 ms) | 417 MB |
| flask | Plexer 0e05d44 | 1.3 s (1.4 s) | 194 ms (206 ms) | 686 ms (691 ms) | 18 ms (31 ms) | 96 ms (158 ms) | 524 MB |
| flask | codegraph | 1.8 s (1.8 s) | 362 ms (387 ms) | 992 ms (1.0 s) | 49 ms (168 ms) | – | 346 MB |
| flask | codebase-memory | 1.8 s (1.8 s) | 530 ms (557 ms) | 2.1 s (2.1 s) | 19 ms (26 ms) | – | 166 MB |
| chi | Plexer | 820 ms (846 ms) | 102 ms (107 ms) | 384 ms (402 ms) | 7 ms (11 ms) | 43 ms (63 ms) | 567 MB |
| chi | Plexer 0e05d44 | 896 ms (942 ms) | 159 ms (185 ms) | 403 ms (412 ms) | 20 ms (32 ms) | 44 ms (67 ms) | 558 MB |
| chi | codegraph | 1.1 s (1.1 s) | 311 ms (324 ms) | 799 ms (820 ms) | 33 ms (172 ms) | – | 325 MB |
| chi | codebase-memory | 1.5 s (1.5 s) | 526 ms (529 ms) | 1.8 s (1.9 s) | 14 ms (25 ms) | – | 154 MB |
| ripgrep | Plexer | 2.4 s (2.5 s) | 152 ms (159 ms) | 1.1 s (1.1 s) | 16 ms (26 ms) | 53 ms (79 ms) | 780 MB |
| ripgrep | Plexer 0e05d44 | 3.2 s (3.3 s) | 275 ms (312 ms) | 532 ms (538 ms) | 22 ms (37 ms) | 52 ms (70 ms) | 756 MB |
| ripgrep | codegraph | 2.7 s (2.7 s) | 453 ms (512 ms) | 886 ms (906 ms) | 99 ms (318 ms) | – | 501 MB |
| ripgrep | codebase-memory | 2.5 s (2.8 s) | 535 ms (554 ms) | 3.2 s (3.3 s) | 34 ms (62 ms) | – | 202 MB |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 hooks. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** Plexer runs `explore`; its older version has only `ask` there, a shorter answer. codegraph runs `codegraph_explore` and codebase-memory `search_graph`.
