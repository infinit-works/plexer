Tuning projects. 1534 s (all processes together: drift 1544 s, retrieval 2768 s, offtopic 115 s, graph 78 s, speed 407 s).

### Graph: which files use a definition?

| project | plexer | baseline | codegraph | codebase-memory | text |
| :-- | --: | --: | --: | --: | --: |
| hono (typescript) | 76% (98% right, 62% found) ±4 | 76% (98% right, 62% found) ±4 | 84% (99% right, 72% found) ±5 | 69% (81% right, 60% found) ±6 | 48% (31% right, 100% found) ±6 |
| flask (python) | 89% (97% right, 83% found) ±4 | 89% (97% right, 83% found) ±4 | 88% (99% right, 79% found) ±4 | 84% (86% right, 82% found) ±5 | 12% (7% right, 100% found) ±3 |
| chi (go) | 69% (79% right, 61% found) ±13 | 69% (79% right, 61% found) ±13 | 97% (100% right, 94% found) ±3 | 70% (66% right, 74% found) ±12 | 53% (36% right, 100% found) ±11 |
| ripgrep (rust) | 60% (95% right, 43% found) ±4 | 60% (95% right, 43% found) ±4 | 87% (95% right, 80% found) ±2 | 69% (66% right, 73% found) ±4 | 13% (7% right, 100% found) ±1 |
| ion (luau) | 93% (88% right, 99% found) ±3 | 93% (88% right, 99% found) ±3 | 62% (99% right, 45% found) ±11 | 77% (76% right, 79% found) ±8 | 37% (23% right, 100% found) ±7 |
| **mean without Luau** | **73%** (64–84) | **73%** (64–84) | **89%** (85–95) | **73%** (69–80) | **32%** (13–52) |

### Graph: which functions use it?

| project | plexer | baseline | codegraph | codebase-memory | text |
| :-- | --: | --: | --: | --: | --: |
| hono (typescript) | 71% (94% right, 57% found) | 71% (94% right, 57% found) | 79% (99% right, 66% found) | 65% (71% right, 60% found) | 58% (41% right, 98% found) |
| flask (python) | 84% (97% right, 73% found) | 84% (97% right, 73% found) | 85% (100% right, 74% found) | 72% (75% right, 69% found) | 8% (4% right, 100% found) |
| chi (go) | 67% (86% right, 55% found) | 67% (86% right, 55% found) | 91% (100% right, 84% found) | 76% (72% right, 80% found) | 66% (49% right, 100% found) |
| ripgrep (rust) | 59% (98% right, 42% found) | 59% (98% right, 42% found) | 72% (96% right, 57% found) | 57% (66% right, 50% found) | 10% (5% right, 100% found) |
| ion (luau) | 92% (89% right, 95% found) | 92% (89% right, 95% found) | 81% (99% right, 68% found) | 69% (77% right, 63% found) | 52% (35% right, 100% found) |
| **mean without Luau** | **70%** (62–79) | **70%** (62–79) | **82%** (75–90) | **67%** (61–75) | **36%** (9–64) |

### Retrieval: 125 requests that do not name the code (main score)

| tool | in 2 KB | in 4 KB | in 8 KB | hono, 8 KB | flask, 8 KB | chi, 8 KB | ripgrep, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| plexer `explore` | 28% (21–35) | 30% (22–37) | 36% (29–44) | 34% | 30% | 43% | 39% | 36% | 6.1 KB |
| plexer `ask` (alternative) | 21% (14–28) | 32% (25–40) | 35% (27–43) | 29% | 35% | 51% | 29% | 35% | 4.6 KB |
| baseline `explore` | 28% (21–35) | 30% (22–37) | 36% (29–44) | 34% | 30% | 43% | 39% | 36% | 6.1 KB |
| baseline `ask` (alternative) | 21% (14–28) | 32% (25–40) | 35% (27–43) | 29% | 35% | 51% | 29% | 35% | 4.6 KB |
| codegraph `explore` | 17% (11–23) | 19% (13–26) | 28% (21–35) | 22% | 36% | 42% | 17% | 41% | 15.2 KB |
| codegraph `query` (alternative) | 14% (9–21) | 28% (21–36) | 28% (21–36) | 18% | 27% | 37% | 32% | 28% | 4.3 KB |
| codegraph `context` (alternative) | 20% (14–27) | 21% (14–28) | 21% (15–28) | 21% | 26% | 26% | 14% | 21% | 3.6 KB |
| codebase-memory `search_graph` | 28% (21–36) | 35% (28–43) | 39% (31–47) | 23% | 36% | 60% | 40% | 39% | 4.4 KB |
| codebase-memory `search_graph, more rows` (alternative) | 28% (21–36) | 35% (28–43) | 43% (35–51) | 24% | 44% | 67% | 41% | 51% | 15.1 KB |
| text `word ranking` | 52% (45–60) | 63% (56–71) | 70% (63–77) | 72% | 79% | 83% | 52% | 81% | 14.6 KB |

### Retrieval: 35 requests that name the code (easy)

| tool | in 2 KB | in 4 KB | in 8 KB | hono, 8 KB | flask, 8 KB | chi, 8 KB | ripgrep, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| plexer `explore` | 82% (71–94) | 82% (71–94) | 87% (76–97) | 63% | 92% | 99% | 82% | 87% | 5.9 KB |
| plexer `ask` (alternative) | 75% (62–86) | 83% (74–92) | 85% (75–93) | 63% | 91% | 96% | 76% | 85% | 4.6 KB |
| baseline `explore` | 82% (71–94) | 82% (71–94) | 87% (76–97) | 63% | 92% | 99% | 82% | 87% | 5.9 KB |
| baseline `ask` (alternative) | 75% (62–86) | 83% (74–92) | 85% (75–93) | 63% | 91% | 96% | 76% | 85% | 4.6 KB |
| codegraph `explore` | 67% (53–80) | 70% (56–83) | 81% (69–93) | 56% | 82% | 100% | 63% | 86% | 14.5 KB |
| codegraph `query` (alternative) | 76% (64–88) | 84% (74–93) | 84% (74–93) | 94% | 84% | 85% | 57% | 84% | 4.1 KB |
| codegraph `context` (alternative) | 54% (39–70) | 55% (39–71) | 55% (39–71) | 38% | 75% | 60% | 25% | 55% | 3.5 KB |
| codebase-memory `search_graph` | 78% (67–89) | 85% (76–94) | 85% (76–94) | 75% | 92% | 94% | 60% | 85% | 4.0 KB |
| codebase-memory `search_graph, more rows` (alternative) | 78% (67–89) | 85% (76–94) | 88% (78–96) | 81% | 92% | 96% | 60% | 94% | 13.9 KB |
| text `word ranking` | 81% (70–92) | 90% (82–97) | 96% (91–99) | 100% | 95% | 100% | 73% | 98% | 15.7 KB |

### Retrieval: requests that have nothing to do with the project

| tool | named no code | code files named | answer size |
| :-- | --: | --: | --: |
| plexer | 1 of 24 | 7.2 | 5.1 KB |
| baseline | 1 of 24 | 7.2 | 5.1 KB |
| codegraph | 0 of 24 | 12.8 | 15.8 KB |
| codebase-memory | 0 of 24 | 18.7 | 4.6 KB |
| text | 0 of 24 | 51.1 | 16.1 KB |

### Drift: 290 real edits from project history

Real edits that break another file are rare, so every one found was kept, but only 40 per project of the others: hono 40 of 523 (19 commits could not be checked), flask 33 of 462 (488 commits could not be checked), chi 6 of 123 (178 commits could not be checked), ripgrep 40 of 469 (9 commits could not be checked), ion 0 of 11. Half of Plexer's notes are under 103 bytes and 95% under 950. It wrote something on 93 of 242 edits that broke nothing. 6 warnings named files that no checker covers.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, hono | caught, flask | caught, chi | caught, ripgrep | caught, ion |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 23 of 119 (13–27) | 94% (81–100) | 13% | 0 of 137 | 10/40 | 10/33 | 1/6 | 2/40 | – |
| Plexer, any file it lists | 52 of 119 (34–54) | 30% (22–39) | 34% | 30 of 137 | 18/40 | 21/33 | 1/6 | 12/40 | – |
| search for names no longer declared | 47 of 119 (31–49) | 6% (4–11) | 31% | 5 of 137 | 9/40 | 17/33 | 3/6 | 18/40 | – |
| older Plexer's explicit warnings | 23 of 119 (13–27) | 94% (81–100) | 13% | 0 of 137 | 10/40 | 10/33 | 1/6 | 2/40 | – |

### Drift: 342 generated edits

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, hono | caught, flask | caught, chi | caught, ripgrep | caught, ion |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 39 of 202 (14–25) | 100% (100–100) | 15% | 0 of 66 | 20/50 | 8/27 | 5/45 | 1/45 | 5/35 |
| Plexer, any file it lists | 101 of 202 (43–57) | 54% (46–61) | 43% | 17 of 66 | 33/50 | 20/27 | 9/45 | 21/45 | 18/35 |
| search for names no longer declared | 53 of 202 (20–32) | 29% (18–58) | 24% | 1 of 66 | 8/50 | 12/27 | 15/45 | 6/45 | 12/35 |
| older Plexer's explicit warnings | 39 of 202 (14–25) | 100% (100–100) | 15% | 0 of 66 | 20/50 | 8/27 | 5/45 | 1/45 | 5/35 |

### Drift: 69 real edits to settings, flags, routes and names used in text

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, hono | caught, flask | caught, chi | caught, ripgrep | caught, ion |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 0 of 19 (0–0) | 0% (0–0) | 0% | 1 of 39 | 0/4 | 0/15 | – | – | – |
| Plexer, any file it lists | 4 of 19 (4–43) | 30% (5–54) | 19% | 10 of 39 | 1/4 | 3/15 | – | – | – |
| search for names no longer declared | 1 of 19 (0–18) | 4% (0–16) | 3% | 6 of 39 | 0/4 | 1/15 | – | – | – |
| older Plexer's explicit warnings | 0 of 19 (0–0) | 0% (0–0) | 0% | 1 of 39 | 0/4 | 0/15 | – | – | – |

### Drift: explicit warnings by kind of edit

| edit | hono | flask | chi | ripgrep | ion |
| :-- | --: | --: | --: | --: | --: |
| rename | 6/6 | 3/6 | 3/6 | 0/6 | 1/6 |
| remove | 4/6 | 4/6 | 1/6 | 0/5 | 0/6 |
| hide | 6/6 | – | – | 0/6 | 4/6 |
| add a parameter | 4/6 | 1/3 | 1/6 | 1/4 | 0/3 |
| drop a parameter | 0/5 | 0/5 | 0/6 | 0/2 | broke nothing |
| reorder parameters | 0/6 | 0/5 | 0/5 | 0/6 | 0/3 |
| retype a parameter | 0/6 | broke nothing | 0/6 | 0/5 | 0/3 |
| retype the result | 0/4 | 0/1 | 0/6 | 0/5 | 0/4 |
| make it async | 0/2 | 0/1 | – | 0/5 | – |
| rename a field | 0/3 | – | 0/4 | 0/1 | 0/4 |

### Speed: typical time (slowest 5%)

| project | tool | first index | one question | answer correct after an edit | question to a running server* | post-edit hook | peak memory |
| :-- | --: | --: | --: | --: | --: | --: | --: |
| hono | plexer | 3.2 s (3.4 s) | 212 ms (218 ms) | 1.0 s (1.1 s) | 19 ms (25 ms) | 52 ms (76 ms) | 588 MB |
| hono | baseline | 3.2 s (3.3 s) | 215 ms (226 ms) | 1.0 s (1.0 s) | 18 ms (31 ms) | 50 ms (72 ms) | 583 MB |
| hono | codegraph | 4.3 s (4.4 s) | 338 ms (359 ms) | 1.2 s (1.2 s) | 38 ms (60 ms) | – | 666 MB |
| hono | codebase-memory | 2.5 s (2.5 s) | 509 ms (511 ms) | 2.8 s (2.8 s) | 16 ms (20 ms) | – | 202 MB |
| flask | plexer | 1.2 s (1.2 s) | 169 ms (183 ms) | 642 ms (813 ms) | 16 ms (25 ms) | 91 ms (110 ms) | 519 MB |
| flask | baseline | 1.2 s (1.2 s) | 168 ms (182 ms) | 643 ms (644 ms) | 16 ms (26 ms) | 85 ms (97 ms) | 527 MB |
| flask | codegraph | 1.5 s (1.7 s) | 304 ms (346 ms) | 968 ms (1.1 s) | 42 ms (125 ms) | – | 354 MB |
| flask | codebase-memory | 1.8 s (1.8 s) | 503 ms (516 ms) | 2.1 s (2.1 s) | 17 ms (23 ms) | – | 170 MB |
| chi | plexer | 820 ms (844 ms) | 145 ms (166 ms) | 377 ms (390 ms) | 16 ms (25 ms) | 39 ms (49 ms) | 557 MB |
| chi | baseline | 874 ms (877 ms) | 143 ms (163 ms) | 380 ms (390 ms) | 16 ms (24 ms) | 41 ms (54 ms) | 554 MB |
| chi | codegraph | 1.0 s (1.0 s) | 287 ms (324 ms) | 763 ms (776 ms) | 28 ms (106 ms) | – | 324 MB |
| chi | codebase-memory | 1.5 s (1.5 s) | 504 ms (512 ms) | 1.8 s (1.8 s) | 14 ms (22 ms) | – | 153 MB |
| ripgrep | plexer | 2.9 s (3.0 s) | 235 ms (254 ms) | 468 ms (500 ms) | 21 ms (29 ms) | 45 ms (67 ms) | 754 MB |
| ripgrep | baseline | 2.9 s (3.0 s) | 233 ms (254 ms) | 460 ms (483 ms) | 21 ms (31 ms) | 43 ms (62 ms) | 762 MB |
| ripgrep | codegraph | 2.5 s (2.5 s) | 391 ms (427 ms) | 740 ms (749 ms) | 89 ms (210 ms) | – | 500 MB |
| ripgrep | codebase-memory | 2.3 s (2.5 s) | 504 ms (507 ms) | 2.6 s (2.8 s) | 31 ms (49 ms) | – | 204 MB |

\* Plexer's server has no explore, so this is ask, a shorter answer. codegraph runs codegraph_explore and codebase-memory search_graph.
