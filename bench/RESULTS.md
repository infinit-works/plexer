Tuning projects. 2817 s (all processes together: drift 4088 s, retrieval 2889 s, plain 685 s, graph 54 s, speed 884 s).

How this is measured, and its limits: [README.md](README.md). A graph score combines how many of the listed uses are **right** and how many of the real ones were **found** (F1). Brackets and ± give the range that chance alone explains, 95% of the time. **Shown in 8 KB** is the share of the functions to change that appear in the first 8 KB of the answer, by name or line range, so a line in a list is enough: an answer can name dozens of places. **Source printed** is the share of their lines that can be read there; a list of places scores zero. A dash means there was nothing to score.

Measured on 2026-12-28, AMD Ryzen 7 5800X 8-Core Processor, 4 cores, with plexer 4.0.0, Plexer 0e05d44 (before this benchmark), codegraph 1.6.7, codebase-memory 0.13.0.

### Where Plexer loses, and where it wins

|  | Plexer | best other |
| :-- | --: | --: |
| Code to change named or printed in 4 KB, request does not name it | 62% | 62%, no graph `word ranking` |
| Code to change named or printed in 4 KB, request names it | 91% | 91%, no graph `word ranking` |
| Code-ready (>=50% source) in 2 KB, request does not name it | 20% | 19%, no graph `word ranking, with source` |
| Code to change named or printed in 8 KB, request names it | 98% | 96%, no graph `word ranking` |
| Generated breaking edits that get a warning | 87% | 85%, search for names on changed declarations |
| Real breaking edits that get a warning | 71% | 66%, search for names on changed declarations |
| Code to change named or printed in 8 KB, request does not name it | 77% | 70%, no graph `word ranking` |
| Code to change named or printed in 2 KB, request does not name it | 59% | 52%, no graph `word ranking` |
| Source of the code to change printed in 8 KB, request does not name it | 46% | 40%, no graph `word ranking, with source` |
| Code to change named or printed in 2 KB, request names it | 89% | 81%, no graph `word ranking` |
| Code-ready (>=50% source) in 8 KB, request does not name it | 49% | 39%, no graph `word ranking, with source` |
| Code-ready (>=50% source) in 4 KB, request does not name it | 41% | 29%, no graph `word ranking, with source` |
| Module-level values (file-level F1) | 100% | 85%, codebase-memory |
| Files that use a definition | 100% | 85%, codegraph |
| All definitions including module-level values (file-level F1) | 100% | 81%, codegraph |
| Files that use a definition, Luau | 99% | 77%, codebase-memory |
| Everyday questions with a right place named or printed in 4 KB | 63% | 42%, no graph `word ranking` |
| Everyday questions with a right place printed in 8 KB | 45% | 18%, codegraph `explore` |
| Everyday questions with a right place named or printed in 2 KB | 63% | 30%, no graph `word ranking` |
| Everyday questions with a right place named or printed in 8 KB | 83% | 50%, no graph `word ranking` |
| Unrelated requests that named no code | 97% | 50%, codegraph `prompt hook` |
| Files named for generated edits that really broke | 100% | 11%, search for names on changed declarations |
| Files named for real edits that really broke | 100% | 4%, search for names on changed declarations |

### Graph: which files use a definition?

| project | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :-- | --: | --: | --: | --: | --: |
| hono (typescript) | 99% (100% right, 99% found) ±0 | 76% (98% right, 62% found) ±4 | 77% (99% right, 62% found) ±5 | 69% (81% right, 60% found) ±6 | 48% (31% right, 100% found) ±6 |
| flask (python) | 100% (100% right, 100% found) ±0 | 89% (97% right, 83% found) ±4 | 83% (99% right, 71% found) ±5 | 75% (84% right, 69% found) ±6 | 12% (7% right, 100% found) ±3 |
| chi (go) | 100% (100% right, 100% found) ±0 | 69% (79% right, 61% found) ±13 | 97% (100% right, 94% found) ±3 | 70% (66% right, 74% found) ±12 | 53% (36% right, 100% found) ±11 |
| ripgrep (rust) | 100% (100% right, 100% found) ±0 | 60% (95% right, 43% found) ±4 | 82% (95% right, 73% found) ±3 | 67% (65% right, 70% found) ±4 | 13% (7% right, 100% found) ±1 |
| ion (luau) | 99% (98% right, 100% found) ±1 | 93% (88% right, 99% found) ±3 | 62% (99% right, 45% found) ±11 | 77% (76% right, 79% found) ±8 | 37% (23% right, 100% found) ±7 |
| **mean without Luau** | **100%** (100–100) | **73%** (70–77) | **85%** (83–86) | **70%** (66–74) | **32%** (29–35) |

### Graph: which functions use it?

| project | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :-- | --: | --: | --: | --: | --: |
| hono (typescript) | 99% (100% right, 98% found) | 71% (94% right, 57% found) | 79% (99% right, 66% found) | 65% (71% right, 60% found) | 58% (41% right, 98% found) |
| flask (python) | 99% (100% right, 99% found) | 84% (97% right, 73% found) | 85% (100% right, 74% found) | 70% (73% right, 67% found) | 8% (4% right, 100% found) |
| chi (go) | 100% (100% right, 100% found) | 67% (86% right, 55% found) | 91% (100% right, 84% found) | 76% (72% right, 80% found) | 66% (49% right, 100% found) |
| ripgrep (rust) | 100% (100% right, 100% found) | 59% (98% right, 42% found) | 72% (96% right, 57% found) | 57% (66% right, 50% found) | 10% (5% right, 100% found) |
| ion (luau) | 93% (91% right, 96% found) | 92% (89% right, 95% found) | 81% (99% right, 68% found) | 69% (77% right, 63% found) | 52% (35% right, 100% found) |
| **mean without Luau** | **99%** (99–100) | **70%** (66–74) | **82%** (79–84) | **67%** (63–71) | **36%** (33–38) |

### Graph: module-level values (file-level F1)

| project | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :-- | --: | --: | --: | --: | --: |
| hono (typescript) | 100% (100% right, 100% found) | 95% (100% right, 90% found) | 31% (100% right, 18% found) | 87% (91% right, 83% found) | 41% (26% right, 99% found) |
| flask (python) | 100% (100% right, 100% found) | 0% (– right, 0% found) | 0% (– right, 0% found) | 95% (93% right, 97% found) | 38% (23% right, 100% found) |
| chi (go) | 100% (100% right, 100% found) | 0% (– right, 0% found) | 4% (100% right, 2% found) | 71% (100% right, 55% found) | 90% (81% right, 100% found) |
| ripgrep (rust) | 100% (100% right, 100% found) | 17% (100% right, 10% found) | 0% (– right, 0% found) | 88% (78% right, 100% found) | 23% (13% right, 100% found) |
| ion (luau) | 53% (45% right, 65% found) | 0% (– right, 0% found) | 0% (– right, 0% found) | 0% (– right, 0% found) | 2% (1% right, 98% found) |
| **mean without Luau** | **100%** (100–100) | **28%** (23–38) | **9%** (5–13) | **85%** (79–91) | **48%** (41–56) |

### Graph: all definitions including module-level values (file-level F1)

| project | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :-- | --: | --: | --: | --: | --: |
| hono (typescript) | 99% (100% right, 99% found) | 77% (98% right, 64% found) | 74% (99% right, 59% found) | 70% (81% right, 61% found) | 47% (31% right, 100% found) |
| flask (python) | 100% (100% right, 100% found) | 83% (97% right, 72% found) | 76% (99% right, 62% found) | 78% (85% right, 72% found) | 13% (7% right, 100% found) |
| chi (go) | 100% (100% right, 100% found) | 63% (79% right, 53% found) | 90% (100% right, 82% found) | 70% (68% right, 71% found) | 56% (39% right, 100% found) |
| ripgrep (rust) | 100% (100% right, 100% found) | 59% (95% right, 43% found) | 82% (95% right, 72% found) | 68% (65% right, 70% found) | 13% (7% right, 100% found) |
| ion (luau) | 91% (87% right, 95% found) | 86% (88% right, 84% found) | 55% (99% right, 38% found) | 71% (76% right, 67% found) | 11% (6% right, 100% found) |
| **mean without Luau** | **100%** (100–100) | **71%** (67–74) | **81%** (78–83) | **71%** (68–75) | **32%** (30–36) |

### Graph: share of files found, by kind of use, without Luau

|  | Plexer | Plexer 0e05d44 | codegraph | codebase-memory | no graph |
| :-- | --: | --: | --: | --: | --: |
| calls | 100% | 71% | 80% | 64% | 100% |
| uses of types | 99% | 39% | 64% | 74% | 100% |
| names defined more than once | 99% | 54% | 71% | 51% | 100% |
| uses of module-level values | 100% | 49% | 10% | 83% | 99% |

### Retrieval: 124 requests that do not name the code (main score)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | hono, 8 KB | flask, 8 KB | chi, 8 KB | ripgrep, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 59% (51–67) | 62% (54–70) | 77% (70–83) | 20% / 41% / 49% | 80% | 71% | 76% | 79% | 46% | 77% | 7.3 KB |
| Plexer `prompt hook` (alternative) | 59% (52–68) | 63% (55–70) | 63% (55–70) | 3% / 3% / 3% | 64% | 58% | 63% | 64% | 3% | 63% | 1.3 KB |
| Plexer 0e05d44 `explore` | 27% (20–35) | 28% (22–36) | 35% (27–43) | 5% / 13% / 16% | 34% | 30% | 42% | 34% | 18% | 35% | 6.2 KB |
| Plexer 0e05d44 `prompt hook` (alternative) | 14% (9–20) | 14% (9–20) | 14% (9–20) | 0% / 0% / 0% | 12% | 16% | 13% | 16% | 0% | 14% | 0.5 KB |
| codegraph `explore` | 16% (10–22) | 20% (14–26) | 26% (19–33) | 1% / 7% / 15% | 22% | 32% | 42% | 13% | 15% | 37% | 15.1 KB |
| codegraph `prompt hook` (alternative) | 5% (2–9) | 6% (2–10) | 9% (5–14) | 0% / 1% / 4% | 6% | 10% | 12% | 9% | 3% | 9% | 2.9 KB |
| codegraph `query` (alternative) | 18% (12–24) | 31% (23–38) | 31% (23–38) | 0% / 0% / 0% | 23% | 36% | 37% | 29% | 1% | 31% | 4.2 KB |
| codegraph `context` (alternative) | 19% (13–26) | 19% (13–26) | 20% (13–26) | 10% / 14% / 14% | 21% | 20% | 26% | 14% | 14% | 20% | 3.7 KB |
| codebase-memory `search_graph` | 24% (17–32) | 32% (24–40) | 36% (28–44) | 0% / 0% / 0% | 23% | 26% | 60% | 37% | 0% | 36% | 4.4 KB |
| codebase-memory `search_graph, more rows` (alternative) | 24% (17–32) | 32% (24–40) | 40% (32–48) | 0% / 0% / 0% | 24% | 36% | 67% | 38% | 0% | 48% | 14.9 KB |
| no graph `word ranking` | 52% (44–60) | 62% (54–69) | 70% (63–77) | 0% / 0% / 0% | 72% | 78% | 83% | 55% | 0% | 80% | 14.7 KB |
| no graph `word ranking, with source` (alternative) | 24% (17–31) | 32% (24–40) | 41% (33–48) | 19% / 29% / 39% | 39% | 51% | 52% | 26% | 40% | 52% | 23.3 KB |

### Retrieval: 36 requests that name the code (easy)

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | hono, 8 KB | flask, 8 KB | chi, 8 KB | ripgrep, 8 KB | source printed, 8 KB | whole answer | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 89% (79–97) | 91% (81–99) | 98% (94–100) | 54% / 70% / 77% | 100% | 96% | 100% | 89% | 77% | 98% | 7.7 KB |
| Plexer `prompt hook` (alternative) | 86% (76–94) | 89% (79–97) | 89% (79–97) | 41% / 47% / 47% | 75% | 84% | 100% | 89% | 49% | 89% | 2.9 KB |
| Plexer 0e05d44 `explore` | 82% (71–94) | 82% (71–94) | 87% (76–96) | 34% / 56% / 62% | 63% | 91% | 99% | 82% | 61% | 87% | 6.0 KB |
| Plexer 0e05d44 `prompt hook` (alternative) | 73% (62–85) | 74% (63–86) | 74% (63–86) | 15% / 15% / 15% | 63% | 64% | 90% | 63% | 16% | 74% | 1.3 KB |
| codegraph `explore` | 68% (53–82) | 70% (57–83) | 81% (69–92) | 8% / 28% / 65% | 56% | 82% | 99% | 63% | 61% | 86% | 14.6 KB |
| codegraph `prompt hook` (alternative) | 53% (38–68) | 57% (43–72) | 67% (52–81) | 7% / 23% / 50% | 31% | 72% | 85% | 63% | 51% | 70% | 7.3 KB |
| codegraph `query` (alternative) | 74% (60–86) | 81% (70–90) | 81% (70–90) | 0% / 0% / 0% | 94% | 73% | 85% | 57% | 1% | 81% | 4.1 KB |
| codegraph `context` (alternative) | 55% (39–70) | 55% (40–70) | 55% (40–70) | 33% / 42% / 44% | 38% | 75% | 60% | 25% | 45% | 55% | 3.6 KB |
| codebase-memory `search_graph` | 76% (64–86) | 85% (76–94) | 85% (77–94) | 0% / 0% / 0% | 75% | 92% | 94% | 60% | 0% | 85% | 4.0 KB |
| codebase-memory `search_graph, more rows` (alternative) | 76% (64–86) | 85% (76–94) | 88% (79–96) | 0% / 0% / 0% | 81% | 92% | 96% | 60% | 0% | 94% | 14.0 KB |
| no graph `word ranking` | 81% (70–91) | 91% (82–98) | 96% (92–99) | 0% / 0% / 0% | 100% | 96% | 100% | 77% | 0% | 98% | 16.0 KB |
| no graph `word ranking, with source` (alternative) | 37% (23–50) | 48% (34–63) | 58% (44–73) | 30% / 44% / 58% | 38% | 65% | 75% | 22% | 58% | 83% | 27.6 KB |

### Retrieval: 60 everyday questions, one right place is enough

| tool | in 2 KB | in 4 KB | in 8 KB | code-ready (2/4/8 KB) | hono, 8 KB | flask, 8 KB | chi, 8 KB | ripgrep, 8 KB | bug, 8 KB | change, 8 KB | how, 8 KB | where, 8 KB | type, 8 KB | top-level, 8 KB | declaration printed, 8 KB | answer size |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer `explore` | 63% (52–75) | 63% (52–75) | 83% (73–92) | 22% / 42% / 45% | 73% | 87% | 87% | 87% | 81% | 83% | 92% | 75% | 88% | 75% | 45% | 7.0 KB |
| Plexer `prompt hook` | 68% (57–80) | 70% (58–82) | 70% (58–82) | 0% / 0% / 0% | 60% | 80% | 80% | 60% | 81% | 75% | 67% | 50% | 63% | 75% | 0% | 1.1 KB |
| Plexer 0e05d44 `explore` | 37% (25–48) | 37% (25–48) | 47% (33–60) | 10% / 18% / 32% | 47% | 47% | 47% | 47% | 44% | 50% | 67% | 50% | 38% | 0% | 32% | 6.8 KB |
| Plexer 0e05d44 `prompt hook` | 18% (10–28) | 18% (10–28) | 20% (12–32) | 2% / 2% / 2% | 20% | 53% | 7% | 0% | 13% | 25% | 33% | 13% | 13% | 25% | 2% | 0.7 KB |
| codegraph `explore` | 13% (5–23) | 15% (7–25) | 23% (13–35) | 2% / 5% / 18% | 13% | 27% | 27% | 27% | 13% | 50% | 17% | 38% | 13% | 0% | 18% | 15.6 KB |
| codegraph `prompt hook` | 12% (5–20) | 12% (5–20) | 13% (5–23) | 2% / 2% / 8% | 0% | 27% | 13% | 13% | 6% | 25% | 8% | 38% | 0% | 0% | 8% | 4.1 KB |
| codegraph `query` | 23% (13–35) | 35% (23–47) | 42% (30–53) | 0% / 0% / 0% | 7% | 47% | 73% | 40% | 50% | 42% | 42% | 38% | 50% | 0% | 0% | 5.0 KB |
| codegraph `context` | 13% (7–22) | 13% (7–22) | 13% (7–22) | 7% / 7% / 7% | 13% | 13% | 13% | 13% | 13% | 33% | 8% | 13% | 0% | 0% | 7% | 3.9 KB |
| codebase-memory `search_graph` | 22% (12–32) | 32% (20–43) | 37% (25–48) | 0% / 0% / 0% | 7% | 47% | 53% | 40% | 38% | 33% | 67% | 38% | 13% | 0% | 0% | 4.5 KB |
| codebase-memory `search_graph, more rows` | 22% (12–32) | 32% (20–43) | 47% (33–58) | 0% / 0% / 0% | 13% | 60% | 67% | 47% | 44% | 50% | 67% | 63% | 25% | 0% | 0% | 17.8 KB |
| no graph `word ranking` | 30% (20–40) | 42% (30–55) | 50% (37–63) | 0% / 0% / 0% | 47% | 60% | 53% | 40% | 63% | 42% | 83% | 38% | 25% | 0% | 0% | 18.2 KB |
| no graph `word ranking, with source` | 8% (2–15) | 10% (3–18) | 12% (3–20) | 7% / 10% / 12% | 20% | 13% | 7% | 7% | 6% | 17% | 8% | 38% | 0% | 0% | 12% | 32.2 KB |

### Retrieval: requests that have nothing to do with the project

Primary score: **named no code** (a short answer that still names unrelated code files fails).

| tool | named no code | code files named | answer size | under 1 KB (secondary) |
| :-- | --: | --: | --: | --: |
| Plexer `explore` | 31 of 32 | 0.6 | 0.4 KB | 31 of 32 |
| Plexer `prompt hook` | 32 of 32 | 0.0 | 0.0 KB | 32 of 32 |
| Plexer 0e05d44 `explore` | 1 of 32 | 8.2 | 5.6 KB | 1 of 32 |
| Plexer 0e05d44 `prompt hook` | 23 of 32 | 1.0 | 0.2 KB | 29 of 32 |
| codegraph `explore` | 0 of 32 | 11.9 | 15.7 KB | 0 of 32 |
| codegraph `prompt hook` | 16 of 32 | 1.7 | 1.4 KB | 28 of 32 |
| codegraph `query` | 0 of 32 | 21.2 | 5.1 KB | 0 of 32 |
| codegraph `context` | 0 of 32 | 4.1 | 4.0 KB | 0 of 32 |
| codebase-memory `search_graph` | 0 of 32 | 20.8 | 4.7 KB | 0 of 32 |
| codebase-memory `search_graph, more rows` | 0 of 32 | 50.6 | 17.9 KB | 0 of 32 |
| no graph `word ranking` | 0 of 32 | 54.1 | 16.7 KB | 0 of 32 |
| no graph `word ranking, with source` | 0 of 32 | 11.3 | 29.4 KB | 0 of 32 |

### Drift: 290 real edits from project history

Each changed file of a commit is applied alone to the code before it. "Broke" therefore means that other files now have to change too, which the author usually did in the same commit. Breaking edits are rare: hono 40 of 523 (19 commits could not be checked), flask 33 of 462 (488 commits could not be checked), chi 6 of 123 (178 commits could not be checked), ripgrep 40 of 469 (9 commits could not be checked), ion 0 of 11 edits searched. The search stops at 40 breaking edits per project, and keeps up to 40 others. Plexer wrote something on 475 of all 701 edits below. Half of those notes are under 582 bytes and 95% under 1934. Of the real edits that broke nothing, 33 of 137 got a note. 119 edits count neither as breaking nor as harmless, because the checker could not tell. In 224 edits the edited file has errors of its own, which can keep a checker from reading others. There, 22 files that Plexer named and the checker did not count neither as right nor as wrong. 49 warnings named files that no checker covers.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, hono | caught, flask | caught, chi | caught, ripgrep | caught, ion |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 84 of 119 (63–78%) | 100% (100–100%) | 49% | 0 of 137 | 18/40 | 26/33 | 6/6 | 34/40 | – |
| Plexer, any file it lists | 99 of 119 (76–90%) | 37% (30–44%) | 62% | 22 of 137 | 29/40 | 28/33 | 6/6 | 36/40 | – |
| search for names no longer declared | 48 of 119 (32–49%) | 4% (2–8%) | 32% | 5 of 137 | 12/40 | 16/33 | 3/6 | 17/40 | – |
| search for names on changed declarations | 78 of 119 (57–74%) | 4% (2–6%) | 72% | 19 of 137 | 27/40 | 21/33 | 3/6 | 27/40 | – |
| Plexer 0e05d44, explicit warnings | 9 of 119 (3–12%) | 100% (100–100%) | 4% | 0 of 137 | 7/40 | 1/33 | 0/6 | 1/40 | – |

### Drift: 342 generated edits

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, hono | caught, flask | caught, chi | caught, ripgrep | caught, ion |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 176 of 202 (82–91%) | 100% (100–100%) | 68% | 0 of 66 | 44/50 | 18/27 | 45/45 | 41/45 | 28/35 |
| Plexer, any file it lists | 186 of 202 (88–96%) | 48% (41–56%) | 77% | 30 of 66 | 46/50 | 22/27 | 45/45 | 42/45 | 31/35 |
| search for names no longer declared | 55 of 202 (21–34%) | 24% (14–53%) | 25% | 0 of 66 | 10/50 | 12/27 | 15/45 | 6/45 | 12/35 |
| search for names on changed declarations | 171 of 202 (80–89%) | 11% (8–16%) | 77% | 34 of 66 | 40/50 | 23/27 | 42/45 | 35/45 | 31/35 |
| Plexer 0e05d44, explicit warnings | 39 of 202 (14–25%) | 100% (100–100%) | 15% | 0 of 66 | 20/50 | 8/27 | 5/45 | 1/45 | 5/35 |

### Drift: by edit method and host (Claude vs Antigravity)

Plexer's explicit final-state warnings. "And tests" means that the command ran on until Plexer had read the new code. Antigravity replays `agy-pre-invocation` -> `agy-pre-tool` -> `agy-post-tool` -> `agy-pre-invocation` -> `agy-stop` without `originalFile`.

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, hono | caught, flask | caught, chi | caught, ripgrep | caught, ion |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| real, by the edit tool (Claude) | 84 of 119 (63–78%) | 100% (100–100%) | 49% | 0 of 137 | 18/40 | 26/33 | 6/6 | 34/40 | – |
| real, by a script (Claude) | 84 of 119 (63–78%) | 100% (100–100%) | 49% | 0 of 137 | 18/40 | 26/33 | 6/6 | 34/40 | – |
| real, by a script and tests (Claude) | 84 of 119 (63–78%) | 100% (100–100%) | 49% | 0 of 137 | 18/40 | 26/33 | 6/6 | 34/40 | – |
| real, by Antigravity edit tool | 84 of 119 (63–78%) | 100% (100–100%) | 49% | 0 of 137 | 18/40 | 26/33 | 6/6 | 34/40 | – |
| real, by Antigravity shell script | 84 of 119 (63–78%) | 100% (100–100%) | 49% | 0 of 137 | 18/40 | 26/33 | 6/6 | 34/40 | – |
| generated, by the edit tool (Claude) | 176 of 202 (82–91%) | 100% (100–100%) | 68% | 0 of 66 | 44/50 | 18/27 | 45/45 | 41/45 | 28/35 |
| generated, by a script (Claude) | 176 of 202 (82–91%) | 100% (100–100%) | 68% | 0 of 66 | 44/50 | 18/27 | 45/45 | 41/45 | 28/35 |
| generated, by a script and tests (Claude) | 176 of 202 (82–91%) | 100% (100–100%) | 68% | 0 of 66 | 44/50 | 18/27 | 45/45 | 41/45 | 28/35 |
| generated, by Antigravity edit tool | 176 of 202 (82–91%) | 100% (100–100%) | 68% | 0 of 66 | 44/50 | 18/27 | 45/45 | 41/45 | 28/35 |
| generated, by Antigravity shell script | 176 of 202 (82–91%) | 100% (100–100%) | 68% | 0 of 66 | 44/50 | 18/27 | 45/45 | 41/45 | 28/35 |

### Drift: 69 real edits to settings, flags, routes and names used in text

|  | breaking edits caught | named files that broke | broken files named | alarms on edits that broke nothing | caught, hono | caught, flask | caught, chi | caught, ripgrep | caught, ion |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Plexer's explicit warnings | 11 of 19 (35–82%) | 100% (100–100%) | 46% | 0 of 39 | 1/4 | 10/15 | – | – | – |
| Plexer, any file it lists | 11 of 19 (35–82%) | 43% (24–63%) | 46% | 12 of 39 | 1/4 | 10/15 | – | – | – |
| search for names no longer declared | 2 of 19 (0–25%) | 12% (0–26%) | 8% | 5 of 39 | 1/4 | 1/15 | – | – | – |
| search for names on changed declarations | 4 of 19 (0–41%) | 13% (0–25%) | 14% | 10 of 39 | 1/4 | 3/15 | – | – | – |
| Plexer 0e05d44, explicit warnings | 0 of 19 (0–0%) | – | 0% | 0 of 39 | 0/4 | 0/15 | – | – | – |

### Drift: explicit warnings by kind of edit

| edit | hono | flask | chi | ripgrep | ion |
| :-- | --: | --: | --: | --: | --: |
| rename | 6/6 | 5/6 | 6/6 | 6/6 | 5/6 |
| remove | 6/6 | 6/6 | 6/6 | 5/5 | 6/6 |
| hide | 6/6 | – | – | 6/6 | 6/6 |
| add a parameter | 6/6 | 3/3 | 6/6 | 4/4 | 3/3 |
| drop a parameter | 5/5 | 2/5 | 6/6 | 2/2 | broke nothing |
| reorder parameters | 4/6 | 1/5 | 5/5 | 6/6 | 2/3 |
| retype a parameter | 5/6 | broke nothing | 6/6 | 3/5 | 2/3 |
| retype the result | 4/4 | 0/1 | 6/6 | 4/5 | 2/4 |
| make it async | 1/2 | 1/1 | – | 5/5 | – |
| rename a field | 1/3 | – | 4/4 | 0/1 | 2/4 |

### Speed: typical time (slowest run)

| project | tool | first index | one question, from the shell | answer correct after an edit | question to a running server* | peak memory while indexing |
| :-- | --: | --: | --: | --: | --: | --: |
| hono | Plexer | 2.3 s (2.7 s) | 164 ms (300 ms) | 441 ms (483 ms) | 20 ms (23 ms, 7.8 KB) | 672 MB |
| hono | Plexer 0e05d44 | 2.5 s (2.7 s) | 214 ms (412 ms) | 1.1 s (1.1 s) | 26 ms (35 ms, 4.9 KB) | 1119 MB |
| hono | codegraph | 3.8 s (8.1 s) | 318 ms (797 ms) | 1.3 s (1.3 s) | 37 ms (64 ms, 19.3 KB) | 714 MB |
| hono | codebase-memory | 3.0 s (5.6 s) | 481 ms (772 ms) | 2.7 s (3.0 s) | 15 ms (19 ms, 4.4 KB) | 205 MB |
| flask | Plexer | 1.3 s (1.4 s) | 116 ms (151 ms) | 473 ms (696 ms) | 24 ms (45 ms, 7.8 KB) | 348 MB |
| flask | Plexer 0e05d44 | 1.2 s (1.3 s) | 175 ms (199 ms) | 813 ms (1.7 s) | 21 ms (36 ms, 4.7 KB) | 487 MB |
| flask | codegraph | 1.7 s (1.7 s) | 314 ms (346 ms) | 1.2 s (1.7 s) | 35 ms (60 ms, 15.2 KB) | 379 MB |
| flask | codebase-memory | 2.5 s (2.8 s) | 471 ms (516 ms) | 2.7 s (3.4 s) | 18 ms (25 ms, 4.7 KB) | 147 MB |
| chi | Plexer | 993 ms (1.1 s) | 110 ms (156 ms) | 320 ms (324 ms) | 10 ms (17 ms, 7.8 KB) | 289 MB |
| chi | Plexer 0e05d44 | 923 ms (971 ms) | 171 ms (291 ms) | 455 ms (478 ms) | 23 ms (48 ms, 4.3 KB) | 320 MB |
| chi | codegraph | 1.2 s (1.3 s) | 304 ms (481 ms) | 899 ms (987 ms) | 27 ms (43 ms, 14.6 KB) | 353 MB |
| chi | codebase-memory | 2.5 s (2.7 s) | 485 ms (601 ms) | 2.2 s (2.5 s) | 14 ms (22 ms, 3.7 KB) | 220 MB |
| ripgrep | Plexer | 2.5 s (2.6 s) | 164 ms (183 ms) | 487 ms (562 ms) | 23 ms (35 ms, 7.8 KB) | 501 MB |
| ripgrep | Plexer 0e05d44 | 2.9 s (3.4 s) | 267 ms (321 ms) | 540 ms (603 ms) | 32 ms (48 ms, 5.4 KB) | 597 MB |
| ripgrep | codegraph | 2.6 s (2.8 s) | 418 ms (464 ms) | 991 ms (1.3 s) | 84 ms (152 ms, 14.9 KB) | 537 MB |
| ripgrep | codebase-memory | 3.0 s (3.0 s) | 501 ms (558 ms) | 2.7 s (3.6 s) | 96 ms (283 ms, 5.6 KB) | 295 MB |

### Speed: hook timings, typical time (slowest run)

| project | tool | Claude prompt | Claude edit (add) | Claude edit (inside) | Claude edit (rename) | Claude edit (largest file) | Claude stop | Antigravity pre-invocation | Antigravity post-tool | Antigravity stop |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| hono | Plexer | 23 ms (28 ms) | 32 ms (74 ms) | 25 ms (56 ms) | 25 ms (34 ms) | 185 ms (264 ms) | 22 ms (30 ms) | 27 ms (287 ms) | 27 ms (31 ms) | 19 ms (26 ms) |
| hono | Plexer 0e05d44 | 48 ms (121 ms) | 78 ms (250 ms) | 79 ms (110 ms) | 72 ms (96 ms) | 260 ms (390 ms) | 16 ms (60 ms) | 70 ms (315 ms) | 77 ms (95 ms) | 15 ms (40 ms) |
| flask | Plexer | 28 ms (49 ms) | 112 ms (167 ms) | 83 ms (109 ms) | 252 ms (319 ms) | 71 ms (80 ms) | 20 ms (152 ms) | 31 ms (219 ms) | 61 ms (208 ms) | 20 ms (102 ms) |
| flask | Plexer 0e05d44 | 50 ms (96 ms) | 108 ms (286 ms) | 106 ms (196 ms) | 148 ms (175 ms) | 127 ms (162 ms) | 18 ms (63 ms) | 82 ms (320 ms) | 115 ms (143 ms) | 16 ms (20 ms) |
| chi | Plexer | 21 ms (34 ms) | 25 ms (32 ms) | 22 ms (32 ms) | 25 ms (30 ms) | 40 ms (49 ms) | 22 ms (152 ms) | 20 ms (157 ms) | 24 ms (40 ms) | 17 ms (18 ms) |
| chi | Plexer 0e05d44 | 44 ms (88 ms) | 71 ms (117 ms) | 69 ms (80 ms) | 65 ms (94 ms) | 78 ms (89 ms) | 19 ms (63 ms) | 75 ms (433 ms) | 69 ms (75 ms) | 17 ms (20 ms) |
| ripgrep | Plexer | 29 ms (51 ms) | 29 ms (58 ms) | 23 ms (45 ms) | 22 ms (28 ms) | 7.5 s (7.5 s) | 22 ms (56 ms) | 26 ms (66 ms) | 24 ms (29 ms) | 19 ms (24 ms) |
| ripgrep | Plexer 0e05d44 | 74 ms (174 ms) | 89 ms (149 ms) | 68 ms (90 ms) | 67 ms (73 ms) | 7.5 s (7.6 s) | 43 ms (207 ms) | 86 ms (118 ms) | 87 ms (219 ms) | 16 ms (23 ms) |

Runs per cell: 5 first indexes, 10 questions, 5 edits, 20 post-edit hooks, 10 prompt/stop hooks. The slowest run varies a lot, even between two copies of the same Plexer.

- **From the shell**, Plexer and codegraph start without their background service. codebase-memory's is running, and its client takes about half a second per command whatever the project.
- **After an edit**, Plexer runs `callers`, which refreshes the index. codegraph runs `sync` and `callers`; codebase-memory `index_repository` and `trace_path`. In a session their servers can also watch the files themselves.
- **\* Running server:** median output size in KB is shown alongside latency because each server returns a different payload size (Plexer `explore`, codegraph `codegraph_explore`, codebase-memory `search_graph`).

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
