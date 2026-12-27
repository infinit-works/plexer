Tuning projects. 2401 s (all processes together: drift 3025 s, retrieval 3485 s, plain 636 s, graph 96 s, speed 589 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-27, Intel(R) Xeon(R) Processor @ 2.60GHz, 4 cores, with plexer 4.0.0, Plexer 0e05d44 (before this benchmark), codegraph 1.6.7, codebase-memory 0.13.0.

### Where Plexer loses, and where it wins

|  | Plexer | best other |
| :-- | --: | --: |
| Generated breaking edits that get a warning | 68% | 85%, search for names on changed declarations |
| Code to change named or printed in 8 KB, request names it | 96% | 96%, no graph `word ranking` |
| Real breaking edits that get a warning | 66% | 66%, search for names on changed declarations |
| Source of the code to change printed in 8 KB, request does not name it | 41% | 41%, no graph `word ranking, with source` |
| Code to change named or printed in 8 KB, request does not name it | 78% | 71%, no graph `word ranking` |
| Files that use a definition | 100% | 89%, codegraph |
| Files that use a definition, Luau | 94% | 77%, codebase-memory |
| Everyday questions with a right place printed in 8 KB | 40% | 18%, codegraph `explore` |
| Everyday questions with a right place named or printed in 8 KB | 82% | 50%, no graph `word ranking` |
| Files named for generated edits that really broke | 87% | 11%, search for names on changed declarations |
| Files named for real edits that really broke | 99% | 4%, search for names on changed declarations |

### Graph: which files use a definition?

| project | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :-- | --: | --: | --: | --: | --: |
| hono (typescript) | 99% (100% right, 99% found) ±0 | 76% (98% right, 62% found) ±4 | 84% (99% right, 72% found) ±5 | 69% (81% right, 60% found) ±6 | 48% (31% right, 100% found) ±6 |
| flask (python) | 100% (100% right, 100% found) ±0 | 89% (97% right, 83% found) ±4 | 88% (99% right, 79% found) ±4 | 84% (86% right, 82% found) ±5 | 12% (7% right, 100% found) ±3 |
| chi (go) | 100% (100% right, 100% found) ±0 | 69% (79% right, 61% found) ±13 | 97% (100% right, 94% found) ±3 | 70% (66% right, 74% found) ±12 | 53% (36% right, 100% found) ±11 |
| ripgrep (rust) | 100% (100% right, 99% found) ±0 | 60% (95% right, 43% found) ±4 | 87% (95% right, 80% found) ±2 | 69% (66% right, 73% found) ±4 | 13% (7% right, 100% found) ±1 |
| ion (luau) | 94% (88% right, 100% found) ±3 | 93% (88% right, 99% found) ±3 | 62% (99% right, 45% found) ±11 | 77% (76% right, 79% found) ±8 | 37% (23% right, 100% found) ±7 |
| **mean without Luau** | **100%** (99–100) | **73%** (64–84) | **89%** (85–95) | **73%** (69–80) | **32%** (13–52) |

### Graph: which functions use it?

| project | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :-- | --: | --: | --: | --: | --: |
| hono (typescript) | 99% (100% right, 97% found) | 71% (94% right, 57% found) | 79% (99% right, 66% found) | 65% (71% right, 60% found) | 58% (41% right, 98% found) |
| flask (python) | 99% (100% right, 99% found) | 84% (97% right, 73% found) | 85% (100% right, 74% found) | 72% (75% right, 69% found) | 8% (4% right, 100% found) |
| chi (go) | 100% (100% right, 100% found) | 67% (86% right, 55% found) | 91% (100% right, 84% found) | 76% (72% right, 80% found) | 66% (49% right, 100% found) |
| ripgrep (rust) | 100% (100% right, 100% found) | 59% (98% right, 42% found) | 72% (96% right, 57% found) | 57% (66% right, 50% found) | 10% (5% right, 100% found) |
| ion (luau) | 92% (89% right, 96% found) | 92% (89% right, 95% found) | 81% (99% right, 68% found) | 69% (77% right, 63% found) | 52% (35% right, 100% found) |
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
| Plexer `prompt hook` (alternative) | 59% (51–67) | 63% (55–70) | 63% (55–70) | 63% | 57% | 69% | 63% | 2% | 63% | 1.8 KB |
| Plexer 0e05d44 `explore` | 27% (20–35) | 28% (22–36) | 35% (27–43) | 34% | 30% | 42% | 34% | 18% | 35% | 6.2 KB |
| Plexer 0e05d44 `prompt hook` (alternative) | 14% (9–20) | 14% (9–20) | 14% (9–20) | 12% | 16% | 13% | 16% | 0% | 14% | 0.5 KB |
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
| Plexer `explore` | 66% (51–79) | 86% (77–95) | 96% (91–99) | 100% | 91% | 100% | 83% | 73% | 96% | 7.7 KB |
| Plexer `prompt hook` (alternative) | 76% (64–88) | 87% (77–95) | 87% (77–95) | 75% | 78% | 100% | 83% | 41% | 87% | 3.3 KB |
| Plexer 0e05d44 `explore` | 82% (71–94) | 82% (71–94) | 87% (76–96) | 63% | 91% | 99% | 82% | 61% | 87% | 6.0 KB |
| Plexer 0e05d44 `prompt hook` (alternative) | 73% (62–85) | 74% (63–86) | 74% (63–86) | 63% | 64% | 90% | 63% | 16% | 74% | 1.3 KB |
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
| Plexer `explore` | 40% (28–53) | 53% (42–65) | 82% (72–90) | 80% | 73% | 80% | 93% | 81% | 92% | 92% | 75% | 75% | 50% | 40% | 7.1 KB |
| Plexer `prompt hook` | 65% (53–77) | 67% (55–78) | 67% (55–78) | 60% | 67% | 73% | 67% | 81% | 75% | 58% | 50% | 63% | 50% | 2% | 1.6 KB |
| Plexer 0e05d44 `explore` | 37% (25–48) | 37% (25–48) | 47% (33–60) | 47% | 47% | 47% | 47% | 44% | 50% | 67% | 50% | 38% | 0% | 32% | 6.8 KB |
| Plexer 0e05d44 `prompt hook` | 20% (10–30) | 20% (10–30) | 22% (12–33) | 20% | 53% | 13% | 0% | 13% | 33% | 33% | 13% | 13% | 25% | 2% | 0.7 KB |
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
| Plexer `explore` | 0 of 32 | 28 of 32 | 7.8 | 1.7 KB |
| Plexer `prompt hook` | 28 of 32 | 28 of 32 | 1.5 | 0.2 KB |
| Plexer 0e05d44 `explore` | 1 of 32 | 1 of 32 | 8.2 | 5.6 KB |
| Plexer 0e05d44 `prompt hook` | 23 of 32 | 29 of 32 | 1.0 | 0.2 KB |
| codegraph `explore` | 0 of 32 | 0 of 32 | 11.9 | 15.7 KB |
| codegraph `query` | 0 of 32 | 0 of 32 | 21.2 | 5.1 KB |
| codegraph `context` | 0 of 32 | 0 of 32 | 4.1 | 4.0 KB |
| codebase-memory `search_graph` | 0 of 32 | 0 of 32 | 20.8 | 4.7 KB |
| codebase-memory `search_graph, more rows` | 0 of 32 | 0 of 32 | 50.7 | 17.9 KB |
| no graph `word ranking` | 0 of 32 | 0 of 32 | 54.1 | 16.7 KB |
| no graph `word ranking, with source` | 0 of 32 | 0 of 32 | 11.3 | 29.4 KB |

### Drift: 290 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: hono 40 of 523 (19 commits could not be checked), flask 33 of 462 (488 commits could not be checked), chi 6 of 123 (178 commits could not be checked), ripgrep 40 of 469 (9 commits could not be checked), ion 0 of 11 edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 434 of all 701 edits below. Half of those notes are under 560 bytes and 95% under 1540. Of the real edits that broke nothing, 26 of 137 got a note. 119 edits count neither as breaking nor as harmless, because the checker could not tell. In 224 edits the edited file has errors of its own, which can keep a checker from reading others. There, 25 files that Plexer named and the checker did not count neither as right nor as wrong. 31 warnings named files that no checker covers.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, hono | caught, flask | caught, chi | caught, ripgrep | caught, ion |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 79 of 119 (58–75%) | 99% (95–100%) | 48% | 0 of 137 | 19/40 | 26/33 | 6/6 | 28/40 | – |
| Plexer, any file it lists | 97 of 119 (74–89%) | 39% (31–47%) | 59% | 18 of 137 | 29/40 | 28/33 | 6/6 | 34/40 | – |
| search for names no longer declared | 48 of 119 (32–49%) | 4% (2–8%) | 32% | 5 of 137 | 12/40 | 16/33 | 3/6 | 17/40 | – |
| search for names on changed declarations | 78 of 119 (57–74%) | 4% (2–6%) | 72% | 19 of 137 | 27/40 | 21/33 | 3/6 | 27/40 | – |
| Plexer 0e05d44, explicit warnings | 23 of 119 (13–27%) | 90% (71–100%) | 13% | 0 of 137 | 10/40 | 10/33 | 1/6 | 2/40 | – |

### Drift: 342 generated edits

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, hono | caught, flask | caught, chi | caught, ripgrep | caught, ion |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 138 of 202 (62–74%) | 87% (78–96%) | 49% | 0 of 66 | 37/50 | 17/27 | 32/45 | 29/45 | 23/35 |
| Plexer, any file it lists | 174 of 202 (81–91%) | 45% (38–53%) | 71% | 28 of 66 | 44/50 | 20/27 | 38/45 | 41/45 | 31/35 |
| search for names no longer declared | 55 of 202 (21–34%) | 24% (14–53%) | 25% | 0 of 66 | 10/50 | 12/27 | 15/45 | 6/45 | 12/35 |
| search for names on changed declarations | 171 of 202 (80–89%) | 11% (8–16%) | 77% | 34 of 66 | 40/50 | 23/27 | 42/45 | 35/45 | 31/35 |
| Plexer 0e05d44, explicit warnings | 39 of 202 (14–25%) | 100% (100–100%) | 15% | 0 of 66 | 20/50 | 8/27 | 5/45 | 1/45 | 5/35 |

### Drift: the same edits by a script in the shell

Plexer's explicit warnings. "And tests" means that the command ran on until Plexer had read the new code.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, hono | caught, flask | caught, chi | caught, ripgrep | caught, ion |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| real, by the edit tool | 79 of 119 (58–75%) | 99% (95–100%) | 48% | 0 of 137 | 19/40 | 26/33 | 6/6 | 28/40 | – |
| real, by a script | 78 of 119 (57–73%) | 99% (95–100%) | 45% | 0 of 137 | 18/40 | 26/33 | 6/6 | 28/40 | – |
| real, by a script and tests | 78 of 119 (57–73%) | 99% (95–100%) | 46% | 0 of 137 | 18/40 | 26/33 | 6/6 | 28/40 | – |
| generated, by the edit tool | 138 of 202 (62–74%) | 87% (78–96%) | 49% | 0 of 66 | 37/50 | 17/27 | 32/45 | 29/45 | 23/35 |
| generated, by a script | 138 of 202 (62–74%) | 87% (78–96%) | 49% | 0 of 66 | 37/50 | 17/27 | 32/45 | 29/45 | 23/35 |
| generated, by a script and tests | 138 of 202 (62–74%) | 87% (78–96%) | 49% | 0 of 66 | 37/50 | 17/27 | 32/45 | 29/45 | 23/35 |

### Drift: 69 real edits to settings, flags, routes and names used in text

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, hono | caught, flask | caught, chi | caught, ripgrep | caught, ion |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 0 of 19 (0–0%) | 0% (0–0%) | 0% | 2 of 39 | 0/4 | 0/15 | – | – | – |
| Plexer, any file it lists | 2 of 19 (0–29%) | 21% (0–50%) | 11% | 10 of 39 | 0/4 | 2/15 | – | – | – |
| search for names no longer declared | 2 of 19 (0–25%) | 12% (0–26%) | 8% | 5 of 39 | 1/4 | 1/15 | – | – | – |
| search for names on changed declarations | 4 of 19 (0–41%) | 13% (0–25%) | 14% | 10 of 39 | 1/4 | 3/15 | – | – | – |
| Plexer 0e05d44, explicit warnings | 0 of 19 (0–0%) | 0% (0–0%) | 0% | 1 of 39 | 0/4 | 0/15 | – | – | – |

### Drift: explicit warnings by kind of edit

| edit | hono | flask | chi | ripgrep | ion |
| :-- | --: | --: | --: | --: | --: |
| rename | 6/6 | 5/6 | 6/6 | 6/6 | 5/6 |
| remove | 6/6 | 6/6 | 6/6 | 5/5 | 6/6 |
| hide | 6/6 | – | – | 5/6 | 6/6 |
| add a parameter | 6/6 | 3/3 | 5/6 | 4/4 | 3/3 |
| drop a parameter | 5/5 | 2/5 | 6/6 | 2/2 | broke nothing |
| reorder parameters | 4/6 | 1/5 | 5/5 | 6/6 | 2/3 |
| retype a parameter | 2/6 | broke nothing | 0/6 | 0/5 | 0/3 |
| retype the result | 0/4 | 0/1 | 0/6 | 0/5 | 0/4 |
| make it async | 1/2 | 0/1 | – | 1/5 | – |
| rename a field | 1/3 | – | 4/4 | 0/1 | 1/4 |

### Speed: typical time (slowest run)

| project | tool | first index | one question, from the shell | answer correct after an edit | question to a running server* | hook after adding a function | hook after an edit inside one | hook after renaming one | hook after adding one to the largest file | peak memory while indexing |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| hono | Plexer | 3.5 s (3.6 s) | 164 ms (181 ms) | 1.2 s (1.3 s) | 19 ms (23 ms) | 66 ms (155 ms) | 61 ms (119 ms) | 156 ms (301 ms) | 237 ms (288 ms) | 515 MB |
| hono | Plexer 0e05d44 | 4.1 s (4.3 s) | 260 ms (276 ms) | 1.2 s (1.4 s) | 21 ms (32 ms) | 57 ms (83 ms) | 57 ms (108 ms) | 55 ms (67 ms) | 304 ms (321 ms) | 569 MB |
| hono | codegraph | 5.4 s (5.7 s) | 431 ms (451 ms) | 1.5 s (1.7 s) | 51 ms (92 ms) | – | – | – | – | 656 MB |
| hono | codebase-memory | 3.2 s (3.4 s) | 678 ms (686 ms) | 3.7 s (3.7 s) | 18 ms (23 ms) | – | – | – | – | 194 MB |
| flask | Plexer | 1.3 s (1.4 s) | 137 ms (151 ms) | 710 ms (786 ms) | 16 ms (25 ms) | 97 ms (114 ms) | 66 ms (79 ms) | 111 ms (138 ms) | 113 ms (157 ms) | 321 MB |
| flask | Plexer 0e05d44 | 1.5 s (1.5 s) | 229 ms (260 ms) | 797 ms (895 ms) | 22 ms (35 ms) | 111 ms (158 ms) | 103 ms (120 ms) | 139 ms (153 ms) | 139 ms (181 ms) | 436 MB |
| flask | codegraph | 2.0 s (2.0 s) | 446 ms (499 ms) | 1.3 s (1.4 s) | 60 ms (246 ms) | – | – | – | – | 340 MB |
| flask | codebase-memory | 2.2 s (2.4 s) | 690 ms (779 ms) | 2.7 s (2.9 s) | 21 ms (29 ms) | – | – | – | – | 175 MB |
| chi | Plexer | 1.0 s (1.0 s) | 122 ms (138 ms) | 463 ms (528 ms) | 13 ms (18 ms) | 58 ms (84 ms) | 46 ms (55 ms) | 53 ms (74 ms) | 68 ms (98 ms) | 275 MB |
| chi | Plexer 0e05d44 | 1.1 s (1.1 s) | 201 ms (242 ms) | 532 ms (560 ms) | 21 ms (36 ms) | 53 ms (86 ms) | 44 ms (49 ms) | 46 ms (63 ms) | 64 ms (72 ms) | 268 MB |
| chi | codegraph | 1.4 s (1.4 s) | 438 ms (483 ms) | 1.1 s (1.1 s) | 44 ms (230 ms) | – | – | – | – | 328 MB |
| chi | codebase-memory | 1.9 s (2.2 s) | 693 ms (702 ms) | 2.5 s (2.5 s) | 15 ms (27 ms) | – | – | – | – | 155 MB |
| ripgrep | Plexer | 3.1 s (3.4 s) | 158 ms (175 ms) | 966 ms (1.0 s) | 19 ms (32 ms) | 78 ms (97 ms) | 44 ms (102 ms) | 63 ms (74 ms) | 269 ms (359 ms) | 485 MB |
| ripgrep | Plexer 0e05d44 | 4.4 s (4.8 s) | 283 ms (346 ms) | 541 ms (573 ms) | 27 ms (42 ms) | 53 ms (79 ms) | 46 ms (115 ms) | 45 ms (51 ms) | 214 ms (250 ms) | 476 MB |
| ripgrep | codegraph | 3.6 s (3.8 s) | 508 ms (598 ms) | 930 ms (986 ms) | 118 ms (210 ms) | – | – | – | – | 496 MB |
| ripgrep | codebase-memory | 3.7 s (4.5 s) | 679 ms (691 ms) | 3.4 s (3.4 s) | 36 ms (67 ms) | – | – | – | – | 201 MB |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 hooks of each kind. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** Plexer runs `explore`; its older version has only `ask` there, a shorter answer. codegraph runs `codegraph_explore` and codebase-memory `search_graph`.

## Live: whole tasks with Claude Code

36 tasks from zod, click, cobra and clap, each done once without a tool, with Plexer and with codegraph 1.6.7. 108 sessions on 2026-12-27, one exact Opus version at high effort. The rules were fixed before the first session: [README.md](README.md#the-live-suite). Every session: [live/runs.jsonl](live/runs.jsonl).

- **Plexer is not shown to be cheaper.** Its sessions cost 7% less in total, but the 95% interval goes from 13% less to 1% more.
- **codegraph costs more**, 10% in total (4% to 17%).
- **All three solve 26 of 36 tasks.** That does not rule out small differences.
- **Drift was almost always blind here.** Plexer reads from a shell command which files it changes, and does not see that in a Python script. Claude edited that way in 35 of the 36 tasks. Plexer spoke after an edit in 2 sessions, both times about a linked page of the docs.

| Setup | Solved | Against none | Cost | Against none | Typical task |
| --: | --: | --: | --: | --: | --: |
| none | 26/36 | – | $31.79 | – | – |
| plexer | 26/36 | 0 (-3 to +3) | $29.70 | -7% (-13% to +1%) | -2% (-8% to +4%) |
| codegraph | 26/36 | 0 (-3 to +3) | $35.01 | +10% (+4% to +17%) | +16% (+10% to +23%) |

| Setup | Turns | Calls | Seconds | From cache | New input | Output | Called the tool | Got its notes | Setup, s |
| --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| none | 12.3 | 12.5 | 254 | 607.4k | 63.0k | 12.9k | – | – | – |
| plexer | 11.9 | 10.9 | 242 | 482.0k | 59.4k | 12.7k | 3/36 | 36/36 | 4.5 |
| codegraph | 11.8 | 12.1 | 264 | 693.9k | 70.9k | 13.3k | 26/36 | 36/36 | 5.0 |

| Project | none | plexer | codegraph |
| --: | --: | --: | --: |
| zod | 6/9, $18.55 | 5/9, $16.31 | 5/9, $19.83 |
| click | 3/9, $5.57 | 3/9, $5.60 | 3/9, $6.32 |
| cobra | 9/9, $3.41 | 9/9, $3.36 | 9/9, $4.00 |
| clap | 8/9, $4.26 | 9/9, $4.44 | 9/9, $4.87 |

Incomplete tasks: none. Technical errors: 0. Stopped by the time limit: 2.

Costs are list prices. Brackets are 95% intervals. "Typical task" is the geometric mean of the cost ratios, so expensive tasks count no more than others.

**Limits**

- One session per task and setup. So the result of a single task says little.
- Two sessions hit the 20 minutes, both on zod 4c2fdb5d: none and codegraph. Their cost is estimated from tokens; on other long sessions this estimate is 0% to 5% too low. Without that task Plexer costs 5% less than no tool and codegraph 10% more.
- 11 zod sessions ran `npx`, which could download something. Their commands name only tools that zod itself uses, such as vitest and biome. A search for other commands that fetch something found none, but it cannot see every way to do so.
- "Called the tool" leaves out the notes that both tools add to the prompt by themselves. Every session got one.

**Where Plexer cost more than no tool** (14 of 36 tasks, mostly cheap ones)

- Its skill, settings and note add about 1,600 tokens to the first request, one to two cents per session. On a task of 20 cents that is most of a 10% increase. codegraph adds about 4,400.
- The rest is extra steps. The largest case, zod 43f0ef43, took 23 calls instead of 15 and failed, while the session without a tool solved it. codegraph failed it too. With one session each, that can be chance.
- Looking at the results afterwards: on tasks that change one file Plexer cost 6% more, on tasks across files 11% less. This split was not planned, so it is a guess to test, not a result.
