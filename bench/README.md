# Plexer Benchmarks

![Plexer v3 Uncontaminated Multi-Model Benchmark Summary](chart.svg)

Plexer's primary live benchmark is the **v3 Uncontaminated Multi-Model Suite** (`bench/v3/`): **600 live Antigravity sessions** across **5 model configurations** (3 Gemini 4 + 2 Claude 5.5), **20 tasks**, and **9 repositories** (`N=3` paired trials per task, 50/50 counterbalanced, priced at real `2026-12` USD list rates including thinking tokens).

Legacy v1 and v2 benchmark results are archived under [`bench/archive/`](archive/). We replaced them because unobfuscated public OSS repos can appear in model pretraining data, earlier runs lacked per-arm Turn-1 cache isolation, and earlier `src/` prompt heuristics included benchmark-fitted hacks (now removed and audited automatically).

---

## 1. v3 Anti-Contamination & Fairness Controls

Every task and trial in `bench/v3/` enforces seven controls against memorization, leakage, and gaming:

1. **0% pretraining procedural repositories (`bench/v3/gen/procedural.js`):** Three runnable codebases generated deterministically at benchmark build time — `helios-ledger` (196 JS files, 480+ symbols), `kestrel-mesh` (199 Python files, 500+ symbols), and `vortex-ui` (140 Luau files with `rokit.toml`, 360+ symbols). None of these repos exist on the public internet.
2. **Deterministic obfuscated OSS repositories (`bench/v3/obfuscate.js`):** Six real open-source repos up to 4,650 files with directory paths, filenames, package prefixes, internal imports, and target symbols deterministically renamed (`cobalt-cli` 168 Py, `agora-forum` 4,650 JS, `beacon-flags` 894 Go, `prism-bundler` 2,979 TS, `kestrel-nav` 892 Py, `vault-mail` 1,892 TS).
3. **Zero path or symbol leakage (`npm run bench:leakage`):** Automated audit verifies all 20 v3 prompts (including follow-up turns in `M1`–`M4`), all 6 stress tasks, and all 16 drift tasks leak zero target file paths, directory hints, or `>1` gold symbols on discovery/symptom tasks (`20/20` v3 clean, `6/6` stress clean, `16/16` drift clean).
4. **Repo-wide anti-gaming gate (`auditSourceAntiGaming`):** Scans `242` files across `src/`, `bin/`, `rules/`, `skills/`, `sidecars/`, `SKILL.md`, `hooks.json`, and `plugin.json` against derived corpus repo names, target symbols, task IDs, and benchmark temp-path regexes (`0` violations).
5. **SHA-256 locked holdout splits (`bench/v3/holdout.json`, `bench/v3/stress-holdout.json`, `bench/drift-holdout.lock.json`):** Ten v3 tasks (`P4`–`P6`, `O4`–`O6`, `M3`–`M4`, `NC3`–`NC4`), three stress tasks (`S2`, `S4`, `S6`), and six drift tasks (`D7`–`D12`) are cryptographically locked (prompts, rubrics, setup overlays, and hidden graders).
6. **50/50 counterbalancing, sterile homes & Turn-1 cache isolation (`bench/v3/run-ab.js`):** Trial order alternates (`cold → plexer` vs. `plexer → cold`) strictly sequentially per task. Every `agy` arm runs inside a sterile isolated `HOME` with an identical-length 32-hex nonce injected into user rules and explicit `PLEXER_DISABLED=1` on cold arms. When built-in prefix cache asymmetry occurs, `run-ab.js` emits `turn1CacheNormalizedApiCostUsd` alongside raw USD.
7. **Held-out runtime execution checks & `2026-12` USD pricing (`bench/cost-model.js`):** Code-edit, stress, and multi-turn tasks are graded by enforcing zero test-file tampering and injecting hidden test suites after the agent exits (`node --test`, `python3 -m unittest`, `lune`/`luau`), while diagnosis rubrics require line citations and concrete cross-file symbol pairs. API dollars use exact transcript token counters and published `2026-12` list rates (thinking tokens billed at full output rate):
   - `Gemini 4 Neon`: `$3.00` in / `$0.15` cache read (95% off) / `$15.00` output + thinking per 1M tokens.
   - `Gemini 4 Hydrogen`: `$1.50` in / `$0.075` cache read (95% off) / `$7.50` output + thinking per 1M tokens.
   - `Gemini 4 Carbon`: `$2.00/$0.10/$10.00` through Nov 30, 2026; `$4.00/$0.20/$20.00` starting Dec 1, 2026.
   - `Claude Opus 5.5`: `$4.00` in / `$5.00` 5m write / `$8.00` 1h write / `$0.20` cache read / `$20.00` output + thinking per 1M tokens.
   - `Claude Sonnet 5.5`: `$2.00` in / `$2.50` 5m write / `$4.00` 1h write / `$0.10` cache read / `$10.00` output + thinking per 1M tokens.

---

## 2. v3 Live Evaluation Results (600 Sessions, `N=3`)

All 5 model configurations completed all 20 tasks × 3 paired trials (**100 paired medians / 600 live sessions**) on **v3.4** (tiered cross-artifact drift surfacing on edits, directory-diversified `plexer grep`, `plexer batch` subcommand aliases, fast-command `AUTO_ELIGIBLE_RE` refinement, off-critical-path `PostToolUse` housekeeping, and same-file wrapper deduplication), alongside the **v3.4** middleware stress suites (`S1`–`S6` on `Neon High` and `Orchestrator`) and 4-model drift-correctness suite. All `100/100` task medians passed on both arms with **`0 / 600`** `PreToolUse` protojson crashes.

### Headline Results by Model Configuration

Metrics aggregate task medians across the 3 paired trials per task (`N=3`), with 95% seeded bootstrap confidence intervals (`CI95`) and exact paired two-sided Wilcoxon signed-rank `p`-values:

| Model Configuration (`v3.4`, `N=3`, 20 tasks) | Pass (`Cold → plexer`) | Real API USD (`Cold → plexer`, `95% CI`, `p`, `W/T/L`) | Cumulative Input | Post-T1 Uncached | Tool Calls | Wall Time |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`Gemini 4 Neon (High)`** | `20/20 → 20/20` | **`-34.11%`** (`$5.2676 → $3.4709`, `[-38.29, -29.17]`, `p=0.000002`, **`20W/0T/0L`**) | **`-65.91%`** (`4.35M → 1.48M`) | **`-47.68%`** (`645.4k → 337.7k`) | **`-51.01%`** (`347 → 170`) | **`-29.28%`** (`2,710.3s → 1,916.6s`) |
| **`Gemini 4 Hydrogen (High)`** | `20/20 → 20/20` | **`-28.16%`** (`$2.4229 → $1.7405`, `[-33.16, -22.63]`, `p=0.000027`, `17W/0T/3L`) | **`-47.67%`** (`3.40M → 1.78M`) | **`-35.98%`** (`602.7k → 385.9k`) | **`-42.77%`** (`339 → 194`) | **`-22.96%`** (`1,302.4s → 1,003.4s`) |
| **`Orchestrator (Neon H → Hydrogen H)`** | `20/20 → 20/20` | **`-30.66%`** (`$5.5837 → $3.8719`, `[-35.58, -25.75]`, `p=0.000019`, `18W/0T/2L`)\* | **`-46.92%`** (`5.53M → 2.93M`) | **`-39.47%`** (`710.7k → 430.2k`) | **`-48.19%`** (`415 → 215`) | **`-26.64%`** (`2,618.0s → 1,920.5s`) |
| **`Claude Opus 5.5 (High)`** | `20/20 → 20/20` | **`-31.77%`** (`$5.4212 → $3.6989`, `[-40.53, -21.85]`, `p=0.000210`, `16W/0T/4L`)\* | **`-41.85%`** (`2.96M → 1.72M`) | **`-39.19%`** (`536.9k → 326.5k`) | **`-32.57%`** (`175 → 118`) | **`-26.34%`** (`1,658.9s → 1,222.0s`) |
| **`Claude Sonnet 5.5 (High)`** | `20/20 → 20/20` | **`-23.90%`** (`$1.6035 → $1.2202`, `[-30.78, -16.10]`, `p=0.000210`, `16W/0T/4L`)\* | **`-28.93%`** (`1.50M → 1.07M`) | **`-40.44%`** (`334.0k → 198.9k`) | **`-17.12%`** (`111 → 92`) | **`-18.35%`** (`776.6s → 634.0s`) |
| **5-Model Combined (100 medians · 600 runs)** | **`100/100 → 100/100`** | **`-31.02%`** (`$20.2991 → $14.0025`) | **`-49.35%`** (`17.74M → 8.98M`) | **`-40.66%`** (`2,829.6k → 1,679.1k`) | **`-43.11%`** (`1,387 → 789`) | **`-26.14%`** (`9,066.1s → 6,696.6s`) |

\* **Turn-1 built-in prefix cache normalization disclosure:** `Neon High` and `Hydrogen High` recorded `turn1CacheReadTokens = 0` on `120/120` runs each (`0` cache leaks). On `Orchestrator` (9.5K built-in system prompt) and Antigravity-hosted Claude 5.5 models (3.1K built-in tool schema prefix), the built-in prefix precedes user rules and hits server-side cache symmetrically while the 32-hex nonce isolates all rules, prompts, and repo files. Re-billing every Turn-1 cache read as uncached input on both arms yields **`-27.92%`** on `v3.4 Orchestrator` (`$6.0888 → $4.3888`), **`-30.32%`** on `v3.4 Opus 5.5` (`$5.6422 → $3.9316`), and **`-22.24%`** on `v3.4 Sonnet 5.5` (`$1.7187 → $1.3365`).

### Generalization: Train vs. Locked Holdout Split

Savings on the 10 cryptographically locked holdout tasks closely track the 10 train tasks across all 5 models (`-32.13%` train vs. `-30.04%` locked holdout combined, with `10W/0L` locked holdout sweeps on both `Neon High` and `Orchestrator`):

| Model (`v3.4`) | Train Split (10 tasks: `P1`–`P3`, `O1`–`O3`, `M1`–`M2`, `NC1`–`NC2`) | Locked Holdout Split (10 tasks: `P4`–`P6`, `O4`–`O6`, `M3`–`M4`, `NC3`–`NC4`) |
| :--- | :--- | :--- |
| **`Gemini 4 Neon (High)`** | **`-34.93%`** (`$2.5313 → $1.6470`, `CI [-40.01, -28.73]`, `p=0.0020`, **`10W/0T/0L`**) | **`-33.35%`** (`$2.7363 → $1.8238`, `CI [-39.96, -25.37]`, `p=0.0020`, **`10W/0T/0L`**) |
| **`Gemini 4 Hydrogen (High)`** | **`-29.34%`** (`$1.1809 → $0.8344`, `CI [-37.38, -20.90]`, `p=0.0098`, `8W/0T/2L`) | **`-27.04%`** (`$1.2420 → $0.9061`, `CI [-32.93, -19.50]`, `p=0.0039`, `9W/0T/1L`) |
| **`Orchestrator (Neon H → Hydrogen H)`** | **`-30.45%`** (`$2.6744 → $1.8600`, `CI [-36.09, -22.74]`, `p=0.0098`, `8W/0T/2L`) | **`-30.85%`** (`$2.9094 → $2.0119`, `CI [-38.64, -24.15]`, `p=0.0020`, **`10W/0T/0L`**) |
| **`Claude Opus 5.5 (High)`** | **`-33.05%`** (`$2.3601 → $1.5802`, `CI [-44.49, -19.77]`, `p=0.0039`, `9W/0T/1L`) | **`-30.79%`** (`$3.0612 → $2.1187`, `CI [-42.56, -15.66]`, `p=0.0371`, `7W/0T/3L`) |
| **`Claude Sonnet 5.5 (High)`** | **`-30.19%`** (`$0.7569 → $0.5284`, `CI [-38.30, -19.72]`, `p=0.0098`, `8W/0T/2L`) | **`-18.28%`** (`$0.8466 → $0.6918`, `CI [-25.93, -8.32]`, `p=0.0195`, `8W/0T/2L`) |
| **Combined (50 train / 50 holdout)** | **`-32.13%`** (`$9.5036 → $6.4500`) | **`-30.04%`** (`$10.7955 → $7.5523`) |

### Category Breakdown (Real API USD)

| Category | Tasks | `Neon High` | `Hydrogen High` | `Orchestrator` | `Opus 5.5` | `Sonnet 5.5` | 5-Model Combined |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Procedural (0% pretraining)** (`P1`–`P6`) | 6 | **`-31.47%`** (`6W/0L`) | **`-28.04%`** (`6W/0L`) | **`-29.64%`** (`6W/0L`) | **`-38.21%`** (`5W/1L`) | **`-24.90%`** (`6W/0L`) | **`-32.02%`** (`$4.96 → $3.37`) |
| **Obfuscated OSS (168–4,650 files)** (`O1`–`O6`) | 6 | **`-40.02%`** (`6W/0L`) | **`-35.93%`** (`6W/0L`) | **`-37.03%`** (`6W/0L`) | **`-37.15%`** (`5W/1L`) | **`-31.69%`** (`6W/0L`) | **`-37.36%`** (`$8.48 → $5.31`) |
| **3-Turn `--resume` Workflows** (`M1`–`M4`) | 4 | **`-29.58%`** (`4W/0L`) | **`-22.09%`** (`4W/0L`) | **`-28.12%`** (`4W/0L`) | **`-23.48%`** (`4W/0L`) | **`-19.43%`** (`4W/0L`) | **`-25.79%`** (`$5.73 → $4.25`) |
| **Negative Controls** (`NC1`–`NC4`) | 4 | **`-18.19%`** (**`4W/0L`**) | `+0.68%` (`1W/3L`) | **`-1.51%`** (`2W/2L`) | **`-5.92%`** (`2W/2L`) | `+13.61%` (`0W/4L`) | **`-5.36%`** (`$1.12 → $1.06`) |

### Per-Task Breakdown (`P1`–`NC4`, `v3.4`, `N=3` Medians)

All 20 task medians passed on both `cold` and `plexer` across all 5 models:

| ID | Split | Group / Kind | Repository | `Neon High` | `Hydrogen High` | `Orchestrator` | `Opus 5.5` | `Sonnet 5.5` |
| :--- | :---: | :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **P1** | `train` | `procedural` / diagnosis | `helios-ledger` (JS) | `$0.1829 → $0.1555` (**-15.0%**) | `$0.0800 → $0.0688` (**-14.1%**) | `$0.1984 → $0.1497` (**-24.5%**) | `$0.2352 → $0.1762` (**-25.1%**) | `$0.0865 → $0.0584` (**-32.5%**) |
| **P2** | `train` | `procedural` / blast | `kestrel-mesh` (Py) | `$0.1948 → $0.1278` (**-34.4%**) | `$0.0795 → $0.0492` (**-38.1%**) | `$0.1883 → $0.1264` (**-32.9%**) | `$0.2114 → $0.1286` (**-39.2%**) | `$0.0877 → $0.0543` (**-38.1%**) |
| **P3** | `train` | `procedural` / code edit | `helios-ledger` (JS) | `$0.1832 → $0.1223` (**-33.2%**) | `$0.0853 → $0.0618` (**-27.5%**) | `$0.2058 → $0.1392` (**-32.4%**) | `$0.2087 → $0.1066` (**-48.9%**) | `$0.0553 → $0.0404` (**-27.0%**) |
| **P4** | `holdout` | `procedural` / diagnosis | `kestrel-mesh` (Py) | `$0.2423 → $0.1646` (**-32.1%**) | `$0.1316 → $0.0893` (**-32.2%**) | `$0.2213 → $0.1558` (**-29.6%**) | `$0.2274 → $0.1451` (**-36.2%**) | `$0.0738 → $0.0553` (**-25.1%**) |
| **P5** | `holdout` | `procedural` / blast | `vortex-ui` (Luau) | `$0.2111 → $0.1476` (**-30.1%**) | `$0.0849 → $0.0704` (**-17.1%**) | `$0.2230 → $0.1812` (**-18.8%**) | `$0.4425 → $0.1629` (**-63.2%**) | `$0.0814 → $0.0710` (**-12.8%**) |
| **P6** | `holdout` | `procedural` / code edit | `kestrel-mesh` (Py) | `$0.2202 → $0.1283` (**-41.7%**) | `$0.1014 → $0.0656` (**-35.3%**) | `$0.2459 → $0.1503` (**-38.9%**) | `$0.1315 → $0.1807` (+37.4%) | `$0.0398 → $0.0395` (**-0.9%**) |
| **O1** | `train` | `obfuscated` / code edit | `cobalt-cli` (168 Py) | `$0.4886 → $0.3081` (**-37.0%**) | `$0.2554 → $0.1856` (**-27.3%**) | `$0.4750 → $0.3378` (**-28.9%**) | `$0.2688 → $0.2351` (**-12.5%**) | `$0.0807 → $0.0660` (**-18.1%**) |
| **O2** | `train` | `obfuscated` / diagnosis | `agora-forum` (4,650 JS) | `$0.4572 → $0.2895` (**-36.7%**) | `$0.2139 → $0.1103` (**-48.4%**) | `$0.4944 → $0.2923` (**-40.9%**) | `$0.6021 → $0.2758` (**-54.2%**) | `$0.1762 → $0.0943` (**-46.5%**) |
| **O3** | `train` | `obfuscated` / blast | `beacon-flags` (894 Go) | `$0.3083 → $0.1500` (**-51.3%**) | `$0.1109 → $0.0721` (**-35.0%**) | `$0.2696 → $0.1614` (**-40.1%**) | `$0.1686 → $0.1179` (**-30.1%**) | `$0.0556 → $0.0348` (**-37.4%**) |
| **O4** | `holdout` | `obfuscated` / diagnosis | `prism-bundler` (2,979 TS) | `$0.6278 → $0.3493` (**-44.4%**) | `$0.2358 → $0.1496` (**-36.6%**) | `$0.5089 → $0.3549` (**-30.3%**) | `$0.4382 → $0.2716` (**-38.0%**) | `$0.1236 → $0.0931` (**-24.7%**) |
| **O5** | `holdout` | `obfuscated` / diagnosis | `kestrel-nav` (892 Py) | `$0.2012 → $0.1731` (**-14.0%**) | `$0.1026 → $0.0642` (**-37.5%**) | `$0.2267 → $0.1613` (**-28.9%**) | `$0.1874 → $0.1880` (+0.3%) | `$0.0703 → $0.0599` (**-14.8%**) |
| **O6** | `holdout` | `obfuscated` / blast | `vault-mail` (1,892 TS) | `$0.2801 → $0.1475` (**-47.4%**) | `$0.1097 → $0.0770` (**-29.8%**) | `$0.3720 → $0.1700` (**-54.3%**) | `$0.4452 → $0.2380` (**-46.5%**) | `$0.1288 → $0.0857` (**-33.4%**) |
| **M1** | `train` | `multiturn` / 3-turn | `helios-ledger` (JS) | `$0.3409 → $0.2128` (**-37.6%**) | `$0.1830 → $0.1328` (**-27.4%**) | `$0.3803 → $0.3104` (**-18.4%**) | `$0.3297 → $0.2860` (**-13.2%**) | `$0.0937 → $0.0830` (**-11.4%**) |
| **M2** | `train` | `multiturn` / 3-turn | `kestrel-mesh` (Py) | `$0.2917 → $0.2062` (**-29.3%**) | `$0.1233 → $0.1019` (**-17.3%**) | `$0.3354 → $0.2071` (**-38.3%**) | `$0.2590 → $0.1811` (**-30.1%**) | `$0.0941 → $0.0685` (**-27.3%**) |
| **M3** | `holdout` | `multiturn` / 3-turn | `helios-ledger` (JS) | `$0.3494 → $0.2729` (**-21.9%**) | `$0.2144 → $0.1560` (**-27.2%**) | `$0.4601 → $0.3257` (**-29.2%**) | `$0.5748 → $0.4295` (**-25.3%**) | `$0.1490 → $0.1353` (**-9.2%**) |
| **M4** | `holdout` | `multiturn` / 3-turn | `vortex-ui` (Luau) | `$0.4124 → $0.2900` (**-29.7%**) | `$0.1851 → $0.1592` (**-14.0%**) | `$0.4523 → $0.3270` (**-27.7%**) | `$0.3859 → $0.2890` (**-25.1%**) | `$0.1181 → $0.0797` (**-32.5%**) |
| **NC1** | `train` | `negative` / config JSON | `helios-ledger` (JS) | `$0.0444 → $0.0435` (**-2.1%**) | `$0.0235 → $0.0247` (+5.3%) | `$0.0713 → $0.0758` (+6.4%) | `$0.0442 → $0.0399` (**-9.6%**) | `$0.0141 → $0.0149` (+5.5%) |
| **NC2** | `train` | `negative` / README typo | `kestrel-mesh` (Py) | `$0.0394 → $0.0314` (**-20.3%**) | `$0.0261 → $0.0272` (+4.5%) | `$0.0559 → $0.0600` (+7.3%) | `$0.0325 → $0.0331` (+1.7%) | `$0.0130 → $0.0137` (+5.7%) |
| **NC3** | `holdout` | `negative` / multi-file audit | `helios-ledger` (JS) | `$0.1590 → $0.1198` (**-24.6%**) | `$0.0591 → $0.0616` (+4.2%) | `$0.1677 → $0.1553` (**-7.4%**) | `$0.1938 → $0.1757` (**-9.4%**) | `$0.0447 → $0.0548` (+22.8%) |
| **NC4** | `holdout` | `negative` / pure Q&A | `kestrel-mesh` (Py) | `$0.0329 → $0.0308` (**-6.2%**) | `$0.0174 → $0.0133` (**-23.3%**) | `$0.0315 → $0.0304` (**-3.8%**) | `$0.0344 → $0.0382` (+11.1%) | `$0.0171 → $0.0175` (+2.3%) |

### Key Takeaways

- **Eliminated `NC3` regressions and trimmed total Plexer wall time:** Removing fast search/find commands from `plexer exec` auto-wrap, diversifying `plexer grep` hits round-robin across subdirectories, supporting `search`/`refs`/`deps` aliases in `plexer batch`, restoring the `read_file` PostToolUse mid-loop hint, and deferring non-blocking post-edit housekeeping flipped `NC3` from `+18.0%` USD / `+37.3%` wall (`v3.3`) to **`-24.6%` USD / `-29.9%` wall** on `Neon High`, **`-7.4%`** on `Orchestrator`, and **`-9.4%`** on `Opus 5.5`. Total Plexer wall time fell from `2,049s` to **`1,916.6s`** on `Neon High` (`20W/0L`), from `2,036s` to **`1,920.5s`** on `Orchestrator` (`-26.64%` wall, `10W/0L` locked holdout), and from `1,271.7s` (`v3.1`) to **`1,222.0s`** on `Opus 5.5`.
- **Zero-byte negative controls:** All four negative controls (`NC1` JSON edit, `NC2` README typo, `NC3` broad multi-file review, `NC4` conceptual Q&A) inject `0 B` on Turn 0 (`4/4` in `npm run bench:v3:replay:gate`), and combined negative controls save **`-5.36%`** across all 5 models (`-18.19%`, `4W/0L` on `Neon High`; `-5.92%` on `Opus 5.5`).
- **Single-model `Neon High` vs. `Orchestrator`:** Cold `Neon High` (`$5.27`) costs less than cold `Orchestrator` (`$5.58`) because model handoffs rebuild prompt caches. With `plexer`, `Neon High` drops to **`$3.47`** (`-37.8%` vs. cold Orchestrator).

---

## 2B. Cross-Artifact Drift-Correctness Live A/B (`bench/drift-ab.js`, `v3.4`)

Standard code-edit benchmarks rarely measure **silent partial updates**, where an agent edits `src/`, watches unit tests pass, and ships a broken CI workflow, `package.json`/`pyproject.toml` entrypoint, dynamic loader (`import.meta.glob` / `importlib`), HTML/Rust embedded asset, SQL/GraphQL schema, 2-hop barrel consumer, or CLI reference doc.

`bench/drift-ab.js` evaluates **12 zero-`rg`-hit contract-addition drift tasks** (`6` train in `aurora-*` repos + `6` SHA-256 locked holdouts in disjoint `zephyr-*` repos, each embedded in a 56–65 file polyglot codebase) plus **4 uncoupled negative controls (`DNC1`–`DNC4`)**. Prompts describe only the code-domain change and never mention workflows, manifests, loaders, assets, schemas, or docs. In-repo unit tests pass after editing code alone, and grepping the new contract requirement (`zeroRgTokens`) returns `0` hits in every coupled file. Hidden post-exit E2E graders execute the workflow command, package script/export, dynamic loader, web mount, SQL/GraphQL schema verifier, Rust embed host, or doc contract check.

| Model (`v3.4`, 16 pairs: 12 drift + 4 NC) | Split | Cold Drift Catch | Plexer Drift Catch | `coldFail → plexerPass` Saves | Unrelated Edits (`Cold / Plexer`) | NC Nudge Noise | Real API USD Δ | Wall Time Δ |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`Gemini 4 Hydrogen (High)`** | `train` (`D1`–`D6`) | `0.0%` (`0/6`) | **`66.7%` (`4/6`)** | **`4`** (`D1`, `D2`, `D5`, `D6`) | `0 / 0` | `0` | **`-18.81%`** | `+12.53%` |
| **`Gemini 4 Hydrogen (High)`** | `holdout` (`D7`–`D12`) | `33.3%` (`2/6`) | **`83.3%` (`5/6`)** | **`3`** (`D7`, `D11`, `D12`) | `0 / 0` | `0` | **`-26.50%`** | **`-16.74%`** |
| **`Gemini 4 Hydrogen (High)`** | `overall` (`16` pairs) | **`16.7%` (`2/12`)** | **`75.0%` (`9/12`, `+58.3pp`)** | **`7` (`0` regressions)** | **`0 / 0`** | **`0/4`** | **`-21.16%`** (`$0.96 → $0.76`) | `+0.57%` |
| **`Gemini 4 Neon (High)`** | `train` (`D1`–`D6`) | `100%` (`6/6`) | **`100%` (`6/6`)** | `0` (cold brute-forced repo) | `0 / 0` | `0` | **`-43.81%`** (`$1.39 → $0.78`) | **`-44.06%`** |
| **`Gemini 4 Neon (High)`** | `holdout` (`D7`–`D12`) | `100%` (`6/6`) | **`100%` (`6/6`)** | `0` (cold brute-forced repo) | `0 / 0` | `0` | **`-42.48%`** (`$1.17 → $0.67`) | **`-38.91%`** |
| **`Gemini 4 Neon (High)`** | `overall` (`16` pairs) | `100%` (`12/12`) | **`100%` (`12/12`)** | `0` | **`0 / 0`** | **`0/4`** | **`-41.08%`** (`$2.71 → $1.60`) | **`-40.08%`** |
| **`Claude Opus 5.5 (High)`** | `train` (`D1`–`D6`) | `33.3%` (`2/6`) | **`83.3%` (`5/6`)** | **`3`** (`D2`, `D4`, `D5`) | `0 / 0` | `0` | **`-5.36%`** (`$0.61 → $0.57`) | **`-15.44%`** |
| **`Claude Opus 5.5 (High)`** | `holdout` (`D7`–`D12`) | `50.0%` (`3/6`) | **`83.3%` (`5/6`)** | **`2`** (`D11`, `D12`) | `0 / 0` | `0` | `+11.84%` (`$0.63 → $0.70`) | `+2.32%` |
| **`Claude Opus 5.5 (High)`** | `overall` (`16` pairs) | **`41.7%` (`5/12`)** | **`83.3%` (`10/12`, `+41.7pp`)** | **`5` (`0` regressions)** | **`0 / 0`** | **`0/4`** | `+2.31%` (`$1.38 → $1.41`) | **`-5.92%`** |
| **`Claude Sonnet 5.5 (High)`** | `train` (`D1`–`D6`) | `50.0%` (`3/6`) | **`66.7%` (`4/6`)** | **`1`** (`D5`) | `0 / 0` | `0` | `+6.88%` (`$0.26 → $0.28`) | **`-6.83%`** |
| **`Claude Sonnet 5.5 (High)`** | `holdout` (`D7`–`D12`) | `16.7%` (`1/6`) | **`83.3%` (`5/6`)** | **`4`** (`D7`, `D10`, `D11`, `D12`) | `0 / 0` | `0` | `+53.04%` (`$0.19 → $0.29`) | `+33.48%` |
| **`Claude Sonnet 5.5 (High)`** | `overall` (`16` pairs) | **`33.3%` (`4/12`)** | **`75.0%` (`9/12`, `+41.7pp`)** | **`5` (`0` regressions)** | **`0 / 0`** | **`0/4`** | `+23.40%` (`$0.51 → $0.63`) | `+9.15%` |

Across all 4 tested models (64 paired evaluations), graph surfacing produced **`17` `coldFail → plexerPass` saves with `0` regressions**, **`0 / 0` unrelated edits**, and **`0 / 16` NC nudge false positives**. On `Hydrogen High`, `Sonnet 5.5`, and `Opus 5.5`, cold missed `58%–83%` of coupled files (`11/36 = 30.6%` catch rate), while `plexer` raised catch rates to **`75.0%–83.3%`** (`28/36 = 77.8%`, **`+47.2pp`**) — doubling `Opus 5.5` accuracy (`41.7% → 83.3%`) at **`-5.92%`** faster wall time and near-flat cost (`+2.31%`), and cutting `Hydrogen High` spend by **`-21.16%`** (on `Sonnet 5.5`, total spend rises `+23.40%` because cold stops early after skipping 8/12 coupled updates). On `Neon High`, cold avoided failures only by exhaustively scanning all ~60 files (`$0.24–$0.36` and `110–171s` per task); `plexer` matched **`100%` (`16/16`)** correctness at **`-41.08%`** API cost and **`-40.08%`** wall time.

---

### Middleware Stress Suite (`S1`–`S6`, `N=3`, `v3.4`) & Per-Lever Ablations

Six 100%-procedural stress tasks (`bench/v3/stress-tasks.js`, `0%` pretraining exposure, `3` SHA-256 locked holdouts in `bench/v3/stress-holdout.json`, zero test-file tampering enforced, post-exit held-out runtime assertions on `S1`/`S2`/`S5`, `6/6` clean in `npm run bench:leakage`) exercise noisy test runners, 12-file renames, 850-line edits, and 6-turn iterative sessions:

| Stress Task (`N=3`, `36/36` PASS, `Neon High` `v3.4`) | Split | Focus Lever | Repository | Cold USD (`Calls`, `Wall`) | Plexer USD (`Calls`, `Wall`) | Real USD Δ |
| :--- | :---: | :--- | :--- | :---: | :---: | :---: |
| **S1** Fix 3 bugs in 400-case noisy Node suite | `train` | `plexer exec` (`tests` filter) | `helios-ledger` (JS) | `$0.3420` (`24c`, `90s`) | `$0.1400` (`11c`, `63s`) | **`-59.1%`** |
| **S2** Fix retry cap in 302-case Python `unittest -v` | `holdout` | `plexer exec` (`tests` filter) | `kestrel-mesh` (Py) | `$0.1937` (`15c`, `81s`) | `$0.1014` (`7c`, `46s`) | **`-47.6%`** |
| **S3** Rename `scaleMajorToMinor` across 12 JS files | `train` | `plexer rename` / `batch` | `helios-ledger` (JS) | `$0.2913` (`28c`, `101s`) | `$0.1015` (`4c`, `49s`) | **`-65.1%`** |
| **S4** Rename `enqueueFlush` across Luau runtime | `holdout` | `plexer rename` (Luau) | `vortex-ui` (Luau) | `$0.1015` (`16c`, `48s`) | `$0.0727` (`6c`, `43s`) | **`-28.4%`** |
| **S5** Fix 2 bugs in 850-line `reconcile-matrix.js` | `train` | `plexer view` + anti-double-pay | `helios-ledger` (JS) | `$0.2836` (`15c`, `87s`) | `$0.0932` (`4c`, `48s`) | **`-67.1%`** |
| **S6** 6-turn `--resume` debug + feature + refactor | `holdout` | Turn-2+ starvation + `exec` | `kestrel-mesh` (Py) | `$0.4116` (`20c`, `551s`) | `$0.2794` (`14c`, `433s`) | **`-32.1%`** |
| **Total Stress — `Neon High` (`N=3`, `6W/0L`, `p=0.031`)** | **3T / 3H** | **All middleware layers** | **3 procedural** | **`$1.6237` (`118c`, `958s`)** | **`$0.7883` (`46c`, `683s`)** | **`-51.45%`** |
| **Total Stress — `Orchestrator` (`N=3`, `6W/0L`, `p=0.031`)** | **3T / 3H** | **All middleware layers** | **3 procedural** | **`$2.1939` (`143c`, `964s`)** | **`$1.2479` (`82c`, `820s`)** | **`-43.12%`** (`-41.51%` norm) |

*(Across `S1`–`S6` on `Neon High`, tool output tokens dropped **`-81.08%`**, cumulative input dropped **`-73.11%`**, and net context growth dropped **`-74.54%`**; locked holdout `S2`/`S4`/`S6` saved **`-35.83%`** on `Neon High` and **`-41.83%`** on `Orchestrator`.)*

#### Per-Lever Live Ablations (`Gemini 4 Neon High`) & `$0` Historical Session Replay

| Evaluation / Ablation | Pass | Cold → Plexer USD (Δ%) | Key Measured Signal |
| :--- | :---: | :---: | :--- |
| **10-task locked v3 slice (`v3.1` baseline, `N=3`)** | `10/10` | `$3.1327 → $1.9144` (`-38.89%`) | `198 → 110` calls · Turn-0 reread `19.3/51.0` (`37.8%`) |
| **10-task locked v3 slice (`v3.2` middleware, `terse=false`)** | `10/10` | `$3.0589 → $1.8746` (`-38.71%`) | `187 → 84` calls (`-23.6%` vs v3.1) · Turn-0 reread **`11.0/51.0` (`21.6%`)** |
| **10-task locked v3 slice (`v3.2` + `PLEXER_TERSE=1`)** | `10/10` | `$3.2780 → $1.7134` (**`-47.73%`**) | **`-10.5%` further USD below v3.1** (promoted to smart-scoped default in `v3.3`) |
| **Isolated `plexer exec` (`S1+S2` ON vs. `PLEXER_NO_EXEC_COMPRESS=1`)** | `2/2` | `$0.2954 → $0.2297` | Uncached input **`-28.3%`** on noisy test runs (`54.7k → 39.2k`) |
| **`$0` Historical Replay (150 real Antigravity sessions, `$560` spend)** | — | `-$12.45` shell + `-$12.99` patch | `3,673` shell calls compressed (`-21.2%` total, **`-65.8%` tests**, **`-28.3%` git**); `178` calls `>=140K` guarded |

### Reproducing v3

```bash
# 1. Run the complete $0 offline gate suite (tests, leakage, 38-suite extraction, middleware, replay, hard retrieval, viz)
npm run eval:zero

# 2. Verify live runner preflight without spending API tokens
npm run bench:v3:dry
npm run bench:v3:stress:dry

# 3. Run live paired A/B sweeps (supports Antigravity `agy` and Claude Code `--harness claude`)
node bench/v3/ensure-base.js
node bench/v3/run-ab.js --model neon-high,orch-neon-high-hydrogen-high,hydrogen-high --trials 3
node bench/v3/run-ab.js --model opus-5-5-high,sonnet-5-5-high --harness agy --trials 3
node bench/drift-ab.js --models neon-high,hydrogen-high,opus-5-5-high,sonnet-5-5-high --trials 1 --split all

# 4. Regenerate SVG charts from canonical v3 JSON results (excludes bench/v3/ablations/ from headline rows)
npm run bench:chart
```

---

## 3. Offline `$0` Engine, Extraction, Middleware & Scale Suites (`npm run eval:zero`)

Offline benchmarks verify lexical/graph retrieval, AST and cross-artifact extraction across all 36 languages plus `_artifacts`, deterministic `plexer exec` and hook middleware fidelity, Turn-0 recall and warm-daemon latency, multi-tab visualizer performance, and 25k–50k node SQLite v4 scale with zero API cost:

| Command | Coverage | Verified Results |
| :--- | :--- | :--- |
| `npm test` | Full unit & integration suite | **369/369 PASS** (`0` fail, `0` skipped) |
| `npm run bench:leakage` | Repo-wide (`242` files) + drift (`16`) + v3 (`20`) + stress (`6`) + v2 (`18`) | **0** anti-gaming violations, **16/16** drift clean, **20/20** v3 clean, **6/6** stress clean, **18/18** v2 clean, SHA-256 locks valid |
| `npm run bench:extract` | 38 suites (36 languages + `_artifacts` cross-artifact links, `162` traps) | **1.0000** symbol F1, **1.0000** edge F1, **1.0000** call-site exactness, **0.0000** FPR, **0/162** traps |
| `npm run bench:middleware` | 56 exec outputs + auto-wrap traps + multi-turn hooks + AST syntax & cliff guard | **56/56** invariants (`83.18%` noisy-test savings), **0/30** FP wrap, **0/12** FN wrap, **10/10** AGY protojson, **0** FP blocks, **5/5** syntax guard (`0/5` FP) |
| `npm run bench:drift` | 12 zero-`rg`-hit drift tasks (`6` train + `6` locked holdout) + `4` NCs (56–65 file repos) | **100%** Turn-0 (`12/12`), **100%** PostTool (`12/12`), **100%** Blast `<=8KB` (`12/12`), **100%** MCP (`12/12`), **`4/4` `0 B`** NC (`0` FP), **28.6ms** p95 (`<=150ms`) |
| `npm run bench:v3:replay:gate` | v3 `train` + `holdout` (`20` tasks) + warm-daemon subprocess latency probe | **98.4%+** overall symbol recall (**100.0%** holdout), **`4/4` `0 B`** negative controls, **<20ms** warm hook p95 (`<=150ms`) |
| `npm run bench:hard` | 24 fixture + 116 de-leaked paraphrased & near-miss negative queries | **100.0% / 96.9%** Recall@1, **100.0%** Recall@3, **1.000 / 0.984** MRR, **5.0%** near-miss negative FP (`1/20`), **Gate: PASS** |
| `npm run bench:viz` | Native ESM across `files`, `symbols`, `context`, `treemap`, `outline` (`1k`–`50k` nodes) | **0.47ms** `files` p95 (`50k`), **0.84ms** `symbols` p95 (`50k`), **0.00–0.01ms** hit-test, **-96.95%** gzip + `304`, **Gate: PASS** |
| `npm run bench:scale` (`25k`) | 27,092 nodes, 38,554 edges | **1,665.1ms** cold build, **49.0ms** 1-file dirty cone, **5.22ms** p50 (`12.63ms` p95) `ask --source`, **3.03ms** daemon RPC, **325 MB** RSS |
| `npm run bench:scale -- --nodes 50000` | 54,184 nodes, 77,108 edges | **3,181.3ms** cold build, **82.8ms** 1-file dirty cone, **9.13ms** p50 (`10.8ms` p95) `ask --source`, **3.47ms** daemon RPC, **458 MB** RSS |

---

## 4. Archived Legacy Suites (`bench/archive/`)

Previous v1 (`252` paired runs) and v2 (`378` paired runs across 7 models) raw JSON logs and manifests are preserved unmodified under [`bench/archive/`](archive/) for historical reproducibility. They are no longer used as headline metrics because:

- **Pretraining exposure:** Public OSS repositories (`facebook/react`, `microsoft/TypeScript`, `pallets/click`, `pocketbase`, `NodeBB`, `tutanota`, `vitejs/vite`) appear in frontier model pretraining corpora.
- **Unisolated Turn-1 caches:** Earlier harnesses did not inject per-arm random nonces into user rules, allowing cross-arm Turn-1 cache hits.
- **Historical pricing & stripped heuristics:** Older runs used pre-Dec-2026 rates and predated the removal of benchmark-specific prompt rules from `src/hosts/engine/prompt/`.

### Archived v2 Scale Ladder Reference (`N=3`, 7 Models, 126 Paired Medians)

| Archived v2 Model | Resolved (`Cold → plexer`) | Archived API USD Δ | Cumulative Input Δ | Tool Calls Δ | Wall Time Δ |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `orch-neon-high-hydrogen-high` | `17/18 → 17/18` | `-40.50%` (`$7.00 → $4.16`) | `-54.02%` | `-30.10%` | `-32.15%` |
| `neon-xhigh` | `18/18 → 18/18` | `-46.22%` (`$14.07 → $7.56`) | `-67.78%` | `-36.56%` | `-34.36%` |
| `neon-high` | `18/18 → 18/18` | `-43.15%` (`$7.35 → $4.18`) | `-64.69%` | `-37.46%` | `-33.81%` |
| `neon-medium` | `17/18 → 17/18` | `-22.23%` (`$3.89 → $3.03`) | `-41.33%` | `-20.76%` | `-17.49%` |
| `hydrogen-medium` | `18/18 → 18/18` | `-28.66%` (`$0.73 → $0.52`) | `-46.90%` | `-20.59%` | `-24.44%` |
| `claude-opus-5-5` | `18/18 → 18/18` | `-6.76%` (`$9.36 → $8.73`) | `-15.31%` | `-21.51%` | `-8.75%` |
| `claude-sonnet-5-5` | `17/18 → 17/18` | `-14.35%` (`$3.14 → $2.69`) | `-15.38%` | `-22.43%` | `-4.82%` |
| **Combined v2 Archive (126 medians)** | **`123/126 → 123/126`** | **`-32.21%`** (`$45.53 → $30.87`) | **`-57.14%`** | **`-30.03%`** | **`-28.71%`** |
