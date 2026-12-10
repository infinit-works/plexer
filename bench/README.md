# Plexer Benchmarks

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="chart-dark.svg">
  <img src="chart.svg" width="100%" alt="Plexer v4 Full Multi-Suite Benchmark Breakdown across 1,228 live paired sessions and 15 offline $0 engine gates covering Main, token cost vs. full API cost, Stress, Realistic, Edge-Spectrum, Peak, Drift, AST refactor, compaction, and 5-dimension health">
</picture>

Plexer's live evaluation spans **1,228 paired Antigravity sessions** across **6 uncontaminated suites**: the **v3 Main Multi-Model Suite** (`600` sessions), **Middleware Stress** (`108` sessions), **Realistic Workflows** (`108` sessions), **Edge-Spectrum** (`108` sessions), **Peak-Capability** (`144` sessions), and **Cross-Artifact Drift-Correctness** (`160` sessions). Gemini 4 configurations (`Neon High`, `Hydrogen High`, and `Orchestrator`) reflect fresh **`v4.0`** sweeps; Claude 5.5 rows (`Opus 5.5 High` and `Sonnet 5.5 High`) are labeled **`(v3.4)`** from canonical `bench/v3/` logs. All dollar figures use `2026-12` published USD list rates, reporting both **full API USD** (including thinking and visible output tokens) and **input-only token USD** alongside raw **cumulative input tokens** and **post-Turn-1 uncached input tokens**.

Archived **`v3.4`** Gemini 4 JSON logs are preserved under [`bench/archive/v3.4/`](archive/v3.4/), and legacy v1/v2 results remain under [`bench/archive/`](archive/). Legacy v1/v2 runs are excluded from headline metrics because unobfuscated public OSS repos can appear in model pretraining data, earlier harnesses lacked per-arm Turn-1 cache isolation, and earlier `src/` prompt heuristics included benchmark-fitted rules (since removed and gated automatically).

---

## 1. Anti-Contamination & Fairness Controls

Every suite in `bench/v3/` enforces seven controls against memorization, leakage, and gaming:

1. **0% pretraining procedural repositories (`bench/v3/gen/procedural.js`):** Three runnable codebases generated deterministically at benchmark build time: `helios-ledger` (196 JS files, 480+ symbols), `kestrel-mesh` (199 Python files, 500+ symbols), and `vortex-ui` (140 Luau files with `rokit.toml`, 360+ symbols), plus the 10-file `micro-quota` floor repo in `bench/v3/edge-tasks.js` and the 3-repo polyglot `orion-federation` workspace in `bench/v3/peak-tasks.js`. None exist on the public internet.
2. **Deterministic obfuscated OSS repositories (`bench/v3/obfuscate.js`):** Six open-source repos up to 4,650 files with paths, filenames, package prefixes, internal imports, and target symbols deterministically renamed (`cobalt-cli` 168 Py, `agora-forum` 4,650 JS, `beacon-flags` 894 Go, `prism-bundler` 2,979 TS, `kestrel-nav` 892 Py, `vault-mail` 1,892 TS).
3. **Zero path or symbol leakage (`npm run bench:leakage`):** Automated audit checks all 20 Main prompts (including follow-up turns in `M1`–`M4`), 6 Stress tasks, 6 Realistic tasks, 6 Edge-Spectrum tasks, 8 Peak tasks (`K1`–`K8`), and 16 Drift tasks for target file paths, directory hints, or `>1` gold symbols on discovery/symptom tasks (`20/20` Main, `6/6` Stress, `6/6` Realistic, `6/6` Edge, `8/8` Peak, `16/16` Drift clean).
4. **Repo-wide anti-gaming gate (`auditSourceAntiGaming`):** Scans `279` files across `src/`, `bin/`, `rules/`, `skills/`, `sidecars/`, `SKILL.md`, `hooks.json`, and `plugin.json` against all derived corpus repo names, target symbols, and task IDs, enforcing `0` violations.
5. **SHA-256 locked holdout splits:** Ten Main tasks (`P4`–`P6`, `O4`–`O6`, `M3`–`M4`, `NC3`–`NC4` in `bench/v3/holdout.json`), three Stress tasks (`S2`, `S4`, `S6` in `bench/v3/stress-holdout.json`), three Realistic tasks (`R4`–`R6` in `bench/v3/realistic-holdout.lock.json`), three Edge tasks (`E1`, `E3`, `E6` in `bench/v3/edge-holdout.lock.json`), four Peak tasks (`K5`–`K8` in `bench/v3/peak-holdout.lock.json`), and six Drift tasks (`D7`–`D12` in `bench/drift-holdout.lock.json`) are cryptographically locked across prompts, rubrics, overlays, and hidden graders.
6. **50/50 counterbalancing, sterile homes & Turn-1 cache isolation (`bench/v3/run-ab.js`):** Trial order alternates (`cold → plexer` vs. `plexer → cold`) strictly sequentially per task. Each arm runs inside a sterile isolated `HOME` with an identical-length 32-hex nonce injected into user rules and explicit `PLEXER_DISABLED=1` on cold arms. When built-in prefix caches hit symmetrically, `run-ab.js` records `turn1CacheNormalizedApiCostUsd` alongside raw USD.
7. **Held-out runtime execution checks & `2026-12` USD pricing (`bench/cost-model.js`):** Edit, stress, realistic, edge, and multi-turn tasks enforce zero test-file tampering and inject hidden test suites post-exit (`node --test`, `python3 -m unittest`, `lune`/`luau`), while diagnosis rubrics require line citations and cross-file symbol pairs. API dollars use exact transcript token counters and `2026-12` list rates (thinking tokens billed at full output rate):
   - `Gemini 4 Neon`: `$3.00` in / `$0.15` cache read (95% off) / `$15.00` output + thinking per 1M tokens.
   - `Gemini 4 Hydrogen`: `$1.50` in / `$0.075` cache read (95% off) / `$7.50` output + thinking per 1M tokens.
   - `Gemini 4 Carbon`: `$2.00/$0.10/$10.00` through Nov 30, 2026; `$4.00/$0.20/$20.00` starting Dec 1, 2026.
   - `Claude Opus 5.5`: `$4.00` in / `$5.00` 5m write / `$8.00` 1h write / `$0.20` cache read / `$20.00` output + thinking per 1M tokens.
   - `Claude Sonnet 5.5`: `$2.00` in / `$2.50` 5m write / `$4.00` 1h write / `$0.10` cache read / `$10.00` output + thinking per 1M tokens.

---

## 2. Suite 1: v3 Main Multi-Model Suite (`600` Sessions, `N=3`)

All 5 model configurations completed 20 tasks × 3 paired trials (**100 paired medians / 600 live sessions**). Every task median (`100/100`) passed on both arms with **`0 / 600`** `PreToolUse` protojson errors.

### Headline Results by Model Configuration

Metrics aggregate task medians across the 3 paired trials per task (`N=3`), with 95% seeded bootstrap confidence intervals (`CI95`), exact paired two-sided Wilcoxon signed-rank `p`-values, and per-task **Best / Median / Worst** USD deltas:

| Model Configuration (`N=3`, 20 tasks) | Pass (`Cold → plexer`) | Real API USD (`Cold → plexer`, `95% CI`, `p`, `W/T/L`) | USD Spectrum (`Best / Med / Worst`) | Cum. Input | Post-T1 Uncached | Tool Calls | Wall Time |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`Gemini 4 Neon (High)` (`v4.0`)** | `20/20 → 20/20` | **`-35.15%`** (`$5.5161 → $3.5772`, `[-41.08, -28.92]`, `p=0.000002`, **`20W/0T/0L`**) | `-58.9%` (`O3`) / `-30.0%` / `-1.3%` (`NC1`) | **`-59.52%`** (`4.16M → 1.69M`) | **`-49.88%`** (`696.8k → 349.2k`) | **`-54.14%`** (`362 → 166`) | **`-30.01%`** (`2,161.9s → 1,513.1s`) |
| **`Gemini 4 Hydrogen (High)` (`v4.0`)** | `20/20 → 20/20` | **`-13.84%`** (`$2.3675 → $2.0398`, `[-20.16, -4.60]`, `p=0.032768`, `12W/0T/8L`) | `-31.7%` (`O2`) / `-8.3%` / `+33.9%` (`O6`) | **`-24.13%`** (`3.46M → 2.63M`) | **`-16.03%`** (`614.8k → 516.2k`) | **`-38.86%`** (`332 → 203`) | **`-10.10%`** (`1,092.4s → 982.1s`) |
| **`Orchestrator (N-H → H-H)` (`v4.0`)** | `20/20 → 20/20` | **`-16.92%`** (`$5.6505 → $4.6947`, `[-23.81, -9.08]`, `p=0.001432`, `16W/0T/4L`)\* | `-46.9%` (`O6`) / `-12.2%` / `+50.7%` (`NC1`) | **`-25.83%`** (`5.41M → 4.01M`) | **`-23.28%`** (`692.2k → 531.1k`) | **`-49.41%`** (`423 → 214`) | **`-9.53%`** (`2,449.9s → 2,216.5s`) |
| **`Claude Opus 5.5 (High)` (`v3.4`)** | `20/20 → 20/20` | **`-31.77%`** (`$5.4212 → $3.6989`, `[-40.53, -21.85]`, `p=0.000210`, `16W/0T/4L`)\* | `-63.2%` (`P5`) / `-25.2%` / `+37.4%` (`P6`) | **`-41.85%`** (`2.96M → 1.72M`) | **`-39.19%`** (`536.9k → 326.5k`) | **`-32.57%`** (`175 → 118`) | **`-26.34%`** (`1,658.9s → 1,222.0s`) |
| **`Claude Sonnet 5.5 (High)` (`v3.4`)** | `20/20 → 20/20` | **`-23.90%`** (`$1.6035 → $1.2202`, `[-30.78, -16.10]`, `p=0.000210`, `16W/0T/4L`)\* | `-46.5%` (`O2`) / `-21.4%` / `+22.8%` (`NC3`) | **`-28.93%`** (`1.50M → 1.07M`) | **`-40.44%`** (`334.0k → 198.9k`) | **`-17.12%`** (`111 → 92`) | **`-18.35%`** (`776.6s → 634.0s`) |
| **5-Model Combined (100 medians · 600 runs)** | **`100/100 → 100/100`** | **`-25.92%`** (`$20.5588 → $15.2308`) | `-63.2%` / `-21.4%` / `+50.7%` | **`-36.49%`** (`17.49M → 11.11M`) | **`-33.14%`** (`2,874.7k → 1,921.9k`) | **`-43.48%`** (`1,403 → 793`) | **`-19.31%`** (`8,139.7s → 6,567.7s`) |

\* **Turn-1 built-in prefix cache normalization disclosure:** `Neon High` and `Hydrogen High` recorded `turn1CacheReadTokens = 0` on `120/120` runs each (`0` cache leaks). On `Orchestrator` (9.5K built-in system prompt) and Antigravity-hosted Claude 5.5 models (3.1K built-in tool schema prefix), the built-in prefix precedes user rules and hits server-side cache symmetrically while the 32-hex nonce isolates all rules, prompts, and repo files. Re-billing every Turn-1 cache read as uncached input on both arms yields **`-14.87%`** on `v4.0 Orchestrator` (`$6.1237 → $5.2129`), **`-30.32%`** on `v3.4 Opus 5.5` (`$5.6422 → $3.9316`), and **`-22.24%`** on `v3.4 Sonnet 5.5` (`$1.7187 → $1.3365`).

### Token Cost vs. Full API Cost (All Live Cost Suites)

Because Gemini 4 and Claude 5.5 price cached input reads at 95% off while billing thinking and output tokens at 5x uncached input (100x cache-read), model thinking variance dilutes raw context-navigation savings in full API USD. Comparing **cumulative input tokens**, **post-Turn-1 uncached input tokens**, and **input-only token USD** (uncached input + cache write + cache read, excluding thinking/output) alongside **full API USD** separates navigation efficiency from model reasoning variance:

| Live Suite (`N=3`) | Paired Runs | Full API USD (`Cold → plexer`) | Input-Only Token USD (`Cold → plexer`) | Cum. Input Tokens (`Cold → plexer`) | Post-T1 Uncached Δ | Output Tokens Δ |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **v3 Main (`P1`–`NC4`, 5 models)** | `600` | **`-25.92%`** (`$20.56 → $15.23`) | **`-31.76%`** (`$10.76 → $7.34`) | **`-36.49%`** (`17.49M → 11.11M`) | **`-33.14%`** | **`-19.50%`** |
| **Middleware Stress (`S1`–`S6`, 3 models)** | `108` | **`-44.99%`** (`$5.03 → $2.76`) | **`-54.06%`** (`$3.68 → $1.69`) | **`-61.39%`** (`7.14M → 2.76M`) | **`-53.79%`** | **`-26.52%`** |
| **Realistic Workflows (`R1`–`R6`, 3 models)** | `108` | **`-20.62%`** (`$7.68 → $6.10`) | **`-26.68%`** (`$4.57 → $3.35`) | **`-29.83%`** (`11.12M → 7.80M`) | **`-24.90%`** | **`-12.86%`** |
| **Edge-Spectrum (`E1`–`E6`, 3 models)** | `108` | **`-24.26%`** (`$3.80 → $2.88`) | **`-21.87%`** (`$1.95 → $1.52`) | **`-29.72%`** (`3.60M → 2.53M`) | **`-25.77%`** | **`-25.96%`** |
| **Peak-Capability (`K1`–`K8`, 3 models)** | `144` | **`-16.12%`** (`$7.04 → $5.90`) | **`-21.29%`** (`$4.34 → $3.41`) | **`-30.58%`** (`9.77M → 6.78M`) | **`-23.44%`** | **`-8.48%`** |

### Generalization: Train vs. Locked Holdout Split

Savings on the 10 cryptographically locked holdout tasks closely track the 10 train tasks across all 5 models (`-26.18%` train vs. `-25.67%` locked holdout combined):

| Model Configuration | Train Split (10 tasks: `P1`–`P3`, `O1`–`O3`, `M1`–`M2`, `NC1`–`NC2`) | Locked Holdout Split (10 tasks: `P4`–`P6`, `O4`–`O6`, `M3`–`M4`, `NC3`–`NC4`) |
| :--- | :--- | :--- |
| **`Gemini 4 Neon (High)` (`v4.0`)** | **`-36.53%`** (`$2.7132 → $1.7220`, `CI [-45.84, -25.55]`, `p=0.0020`, **`10W/0T/0L`**) | **`-33.81%`** (`$2.8029 → $1.8552`, `CI [-40.56, -26.26]`, `p=0.0020`, **`10W/0T/0L`**) |
| **`Gemini 4 Hydrogen (High)` (`v4.0`)** | **`-15.06%`** (`$1.1739 → $0.9971`, `CI [-23.28, -3.42]`, `p=0.0840`, `6W/0T/4L`) | **`-12.63%`** (`$1.1935 → $1.0427`, `CI [-21.57, +3.17]`, `p=0.2324`, `6W/0T/4L`) |
| **`Orchestrator (N-H → H-H)` (`v4.0`)** | **`-13.74%`** (`$2.7532 → $2.3748`, `CI [-23.81, -1.13]`, `p=0.1055`, `7W/0T/3L`) | **`-19.93%`** (`$2.8974 → $2.3200`, `CI [-29.53, -9.71]`, `p=0.0098`, `9W/0T/1L`) |
| **`Claude Opus 5.5 (High)` (`v3.4`)** | **`-33.05%`** (`$2.3601 → $1.5802`, `CI [-44.55, -19.78]`, `p=0.0039`, `9W/0T/1L`) | **`-30.79%`** (`$3.0612 → $2.1187`, `CI [-43.12, -15.52]`, `p=0.0371`, `7W/0T/3L`) |
| **`Claude Sonnet 5.5 (High)` (`v3.4`)** | **`-30.19%`** (`$0.7569 → $0.5284`, `CI [-38.46, -19.80]`, `p=0.0098`, `8W/0T/2L`) | **`-18.28%`** (`$0.8466 → $0.6918`, `CI [-25.93, -8.18]`, `p=0.0195`, `8W/0T/2L`) |
| **Combined (50 train / 50 holdout)** | **`-26.18%`** (`$9.7573 → $7.2025`) | **`-25.67%`** (`$10.8016 → $8.0284`) |

### Category Breakdown (Real API USD)

| Category | Tasks | `Neon High` (`v4.0`) | `Hydrogen High` (`v4.0`) | `Orchestrator` (`v4.0`) | `Opus 5.5` (`v3.4`) | `Sonnet 5.5` (`v3.4`) | 5-Model Combined |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Procedural (0% pretraining)** (`P1`–`P6`) | 6 | **`-28.57%`** (`6W/0L`) | **`-7.62%`** (`4W/2L`) | **`-16.93%`** (`6W/0L`) | **`-38.21%`** (`5W/1L`) | **`-24.90%`** (`6W/0L`) | **`-25.51%`** (`$5.09 → $3.79`) |
| **Obfuscated OSS (168–4,650 files)** (`O1`–`O6`) | 6 | **`-34.81%`** (`6W/0L`) | **`-19.83%`** (`5W/1L`) | **`-27.43%`** (`5W/1L`) | **`-37.15%`** (`5W/1L`) | **`-31.69%`** (`6W/0L`) | **`-31.41%`** (`$8.53 → $5.85`) |
| **3-Turn `--resume` Workflows** (`M1`–`M4`) | 4 | **`-43.59%`** (`4W/0L`) | **`-15.27%`** (`3W/1L`) | **`-9.90%`** (`4W/0L`) | **`-23.48%`** (`4W/0L`) | **`-19.43%`** (`4W/0L`) | **`-23.69%`** (`$5.83 → $4.45`) |
| **Negative Controls** (`NC1`–`NC4`) | 4 | **`-21.78%`** (`4W/0L`) | `+13.90%` (`0W/4L`) | `+25.77%` (`1W/3L`) | **`-5.92%`** (`2W/2L`) | `+13.61%` (`0W/4L`) | `+2.68%` (`$1.11 → $1.14`) |

On the 16 real engineering tasks (`P1`–`M4`), Plexer won **16/16** (`100%`) on `Neon High` (**20/20** including all 4 negative controls!), **15/16** on `Orchestrator`, and **12/16** on `Hydrogen High`. On the 4 negative controls (`NC1`–`NC4`), Turn-0 emits `0 B` (`4/4` verified in `bench:v3:replay:gate`), holding combined 5-model negative-control overhead to `+2.68%` (`$1.11 → $1.14`, with `Neon High` at `-21.78%`, `4W/0L`).

### Per-Task Breakdown (`P1`–`NC4`, `N=3` Medians)

All 20 task medians passed on both arms across all 5 models:

| ID | Split | Group / Kind | Repository | `Neon High` (`v4.0`) | `Hydrogen High` (`v4.0`) | `Orchestrator` (`v4.0`) | `Opus 5.5` (`v3.4`) | `Sonnet 5.5` (`v3.4`) |
| :--- | :---: | :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **P1** | `train` | `procedural` / diagnosis | `helios-ledger` (JS) | `$0.1961 → $0.1784` (**-9.0%**) | `$0.0864 → $0.0895` (+3.6%) | `$0.2217 → $0.1950` (**-12.0%**) | `$0.2352 → $0.1762` (**-25.1%**) | `$0.0865 → $0.0584` (**-32.5%**) |
| **P2** | `train` | `procedural` / blast | `kestrel-mesh` (Py) | `$0.1944 → $0.1247` (**-35.9%**) | `$0.0892 → $0.0814` (**-8.8%**) | `$0.1990 → $0.1799` (**-9.6%**) | `$0.2114 → $0.1286` (**-39.2%**) | `$0.0877 → $0.0543` (**-38.1%**) |
| **P3** | `train` | `procedural` / code edit | `helios-ledger` (JS) | `$0.2025 → $0.1369` (**-32.4%**) | `$0.0847 → $0.0744` (**-12.1%**) | `$0.2268 → $0.1784` (**-21.3%**) | `$0.2087 → $0.1066` (**-48.9%**) | `$0.0553 → $0.0404` (**-27.0%**) |
| **P4** | `holdout` | `procedural` / diagnosis | `kestrel-mesh` (Py) | `$0.2161 → $0.1596` (**-26.1%**) | `$0.1405 → $0.1119` (**-20.3%**) | `$0.2554 → $0.2151` (**-15.8%**) | `$0.2274 → $0.1451` (**-36.2%**) | `$0.0738 → $0.0553` (**-25.1%**) |
| **P5** | `holdout` | `procedural` / blast | `vortex-ui` (Luau) | `$0.2097 → $0.1764` (**-15.9%**) | `$0.0783 → $0.0840` (+7.3%) | `$0.2144 → $0.1823` (**-15.0%**) | `$0.4425 → $0.1629` (**-63.2%**) | `$0.0814 → $0.0710` (**-12.8%**) |
| **P6** | `holdout` | `procedural` / code edit | `kestrel-mesh` (Py) | `$0.2311 → $0.1168` (**-49.4%**) | `$0.0935 → $0.0878` (**-6.1%**) | `$0.2657 → $0.1981` (**-25.4%**) | `$0.1315 → $0.1807` (+37.4%) | `$0.0398 → $0.0395` (**-0.9%**) |
| **O1** | `train` | `obfuscated` / code edit | `cobalt-cli` (168 Py) | `$0.4985 → $0.3997` (**-19.8%**) | `$0.2475 → $0.1774` (**-28.3%**) | `$0.4628 → $0.3698` (**-20.1%**) | `$0.2688 → $0.2351` (**-12.5%**) | `$0.0807 → $0.0660` (**-18.1%**) |
| **O2** | `train` | `obfuscated` / diagnosis | `agora-forum` (4,650 JS) | `$0.5302 → $0.3158` (**-40.4%**) | `$0.1967 → $0.1344` (**-31.7%**) | `$0.5480 → $0.3466` (**-36.8%**) | `$0.6021 → $0.2758` (**-54.2%**) | `$0.1762 → $0.0943` (**-46.5%**) |
| **O3** | `train` | `obfuscated` / blast | `beacon-flags` (894 Go) | `$0.3163 → $0.1299` (**-58.9%**) | `$0.1094 → $0.0963` (**-12.0%**) | `$0.2670 → $0.2925` (+9.6%) | `$0.1686 → $0.1179` (**-30.1%**) | `$0.0556 → $0.0348` (**-37.4%**) |
| **O4** | `holdout` | `obfuscated` / diagnosis | `prism-bundler` (2,979 TS) | `$0.5353 → $0.4057` (**-24.2%**) | `$0.2422 → $0.1700` (**-29.8%**) | `$0.5131 → $0.3596` (**-29.9%**) | `$0.4382 → $0.2716` (**-38.0%**) | `$0.1236 → $0.0931` (**-24.7%**) |
| **O5** | `holdout` | `obfuscated` / diagnosis | `kestrel-nav` (892 Py) | `$0.2324 → $0.1732` (**-25.5%**) | `$0.0846 → $0.0780` (**-7.8%**) | `$0.2244 → $0.1591` (**-29.1%**) | `$0.1874 → $0.1880` (+0.3%) | `$0.0703 → $0.0599` (**-14.8%**) |
| **O6** | `holdout` | `obfuscated` / blast | `vault-mail` (1,892 TS) | `$0.3468 → $0.1790` (**-48.4%**) | `$0.0924 → $0.1238` (+33.9%) | `$0.3346 → $0.1776` (**-46.9%**) | `$0.4452 → $0.2380` (**-46.5%**) | `$0.1288 → $0.0857` (**-33.4%**) |
| **M1** | `train` | `multiturn` / 3-turn | `helios-ledger` (JS) | `$0.3931 → $0.2011` (**-48.8%**) | `$0.1667 → $0.1700` (+2.0%) | `$0.3822 → $0.3610` (**-5.5%**) | `$0.3297 → $0.2860` (**-13.2%**) | `$0.0937 → $0.0830` (**-11.4%**) |
| **M2** | `train` | `multiturn` / 3-turn | `kestrel-mesh` (Py) | `$0.2953 → $0.1581` (**-46.5%**) | `$0.1443 → $0.1167` (**-19.2%**) | `$0.3149 → $0.2762` (**-12.3%**) | `$0.2590 → $0.1811` (**-30.1%**) | `$0.0941 → $0.0685` (**-27.3%**) |
| **M3** | `holdout` | `multiturn` / 3-turn | `helios-ledger` (JS) | `$0.3979 → $0.2242` (**-43.7%**) | `$0.2016 → $0.1534` (**-23.9%**) | `$0.4654 → $0.4100` (**-11.9%**) | `$0.5748 → $0.4295` (**-25.3%**) | `$0.1490 → $0.1353` (**-9.2%**) |
| **M4** | `holdout` | `multiturn` / 3-turn | `vortex-ui` (Luau) | `$0.4357 → $0.2750` (**-36.9%**) | `$0.1914 → $0.1564` (**-18.3%**) | `$0.4393 → $0.3961` (**-9.8%**) | `$0.3859 → $0.2890` (**-25.1%**) | `$0.1181 → $0.0797` (**-32.5%**) |
| **NC1** | `train` | `negative` / config JSON | `helios-ledger` (JS) | `$0.0455 → $0.0449` (**-1.3%**) | `$0.0233 → $0.0310` (+33.1%) | `$0.0718 → $0.1081` (+50.7%) | `$0.0442 → $0.0399` (**-9.6%**) | `$0.0141 → $0.0149` (+5.5%) |
| **NC2** | `train` | `negative` / README typo | `kestrel-mesh` (Py) | `$0.0413 → $0.0324` (**-21.4%**) | `$0.0257 → $0.0259` (+0.9%) | `$0.0591 → $0.0673` (+13.9%) | `$0.0325 → $0.0331` (+1.7%) | `$0.0130 → $0.0137` (+5.7%) |
| **NC3** | `holdout` | `negative` / multi-file audit | `helios-ledger` (JS) | `$0.1631 → $0.1181` (**-27.6%**) | `$0.0530 → $0.0610` (+15.1%) | `$0.1530 → $0.1915` (+25.2%) | `$0.1938 → $0.1757` (**-9.4%**) | `$0.0447 → $0.0548` (+22.8%) |
| **NC4** | `holdout` | `negative` / pure Q&A | `kestrel-mesh` (Py) | `$0.0348 → $0.0272` (**-21.7%**) | `$0.0159 → $0.0163` (+2.8%) | `$0.0321 → $0.0305` (**-5.0%**) | `$0.0344 → $0.0382` (+11.1%) | `$0.0171 → $0.0175` (+2.3%) |

---

## 3. Suite 2: Cross-Artifact Drift-Correctness (`160` Sessions)

Standard code-edit benchmarks rarely catch silent partial updates where an agent edits `src/`, sees unit tests pass, and leaves a coupled CI workflow, `package.json`/`pyproject.toml` entrypoint, dynamic loader (`import.meta.glob` / `importlib`), HTML/Rust embedded asset, SQL/GraphQL schema, 2-hop barrel consumer, or CLI reference doc broken.

`bench/drift-ab.js` runs **12 zero-`rg`-hit drift tasks** (`6` train in `aurora-*` repos + `6` SHA-256 locked holdouts in disjoint `zephyr-*` repos, each embedded in a 56–65 file polyglot codebase) plus **4 uncoupled negative controls (`DNC1`–`DNC4`)**. Prompts describe only the code change and never mention workflows, manifests, loaders, assets, schemas, or docs. Grepping the new contract requirement returns `0` hits in every coupled file, and in-repo unit tests pass after editing code alone. Post-exit hidden E2E graders execute the workflow, manifest script, loader, web mount, schema verifier, or doc check.

| Model (16 pairs: 12 drift + 4 NC) | Split | Cold Drift Catch | Plexer Drift Catch | `coldFail → plexerPass` Saves | Unrelated Edits (`Cold / Plexer`) | NC Nudge Noise | Real API USD Δ | Wall Time Δ |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`Gemini 4 Hydrogen (High)` (`v4.0`)** | `train` (`D1`–`D6`) | `0.0%` (`0/6`) | **`66.7%` (`4/6`)** | **`4`** (`D1`, `D2`, `D5`, `D6`) | `0 / 0` | `0` | `+13.48%` | `+1.76%` |
| **`Gemini 4 Hydrogen (High)` (`v4.0`)** | `holdout` (`D7`–`D12`) | `16.7%` (`1/6`) | **`83.3%` (`5/6`)** | **`4`** (`D7`, `D10`, `D11`, `D12`) | `0 / 0` | `0` | `+17.31%` | `+31.14%` |
| **`Gemini 4 Hydrogen (High)` (`v4.0`)** | `overall` (`16` pairs) | **`8.3%` (`1/12`)** | **`75.0%` (`9/12`, `+66.7pp`)** | **`8` (`0` regressions)** | **`0 / 0`** | **`0/4`** | `+15.94%` (`$0.83 → $0.97`) | `+16.92%` |
| **`Orchestrator (N-H → H-H)` (`v4.0`)** | `train` (`D1`–`D6`) | `83.3%` (`5/6`) | **`100.0%` (`6/6`)** | **`1`** (`D1`) | `0 / 0` | `0` | **`-20.60%`** | **`-14.65%`** |
| **`Orchestrator (N-H → H-H)` (`v4.0`)** | `holdout` (`D7`–`D12`) | `83.3%` (`5/6`) | **`83.3%` (`5/6`)** | `0` | `0 / 0` | `0` | **`-20.82%`** | **`-19.94%`** |
| **`Orchestrator (N-H → H-H)` (`v4.0`)** | `overall` (`16` pairs) | **`83.3%` (`10/12`)** | **`91.7%` (`11/12`, `+8.3pp`)** | **`1` (`0` regressions)** | **`0 / 0`** | **`0/4`** | **`-20.26%`** (`$3.30 → $2.63`) | **`-13.12%`** |
| **`Gemini 4 Neon (High)` (`v4.0`)** | `train` (`D1`–`D6`) | `100.0%` (`6/6`) | **`100.0%` (`6/6`)** | `0` (cold scanned repo) | `0 / 0` | `0` | **`-31.87%`** | **`-42.23%`** |
| **`Gemini 4 Neon (High)` (`v4.0`)** | `holdout` (`D7`–`D12`) | `100.0%` (`6/6`) | **`100.0%` (`6/6`)** | `0` | `0 / 0` | `0` | **`-29.37%`** | **`-38.62%`** |
| **`Gemini 4 Neon (High)` (`v4.0`)** | `overall` (`16` pairs) | `100.0%` (`12/12`) | **`100.0%` (`12/12`)** | `0` (`0` regressions) | **`0 / 0`** | **`0/4`** | **`-27.20%`** (`$2.64 → $1.92`) | **`-37.79%`** |
| **`Claude Opus 5.5 (High)` (`v3.4`)** | `train` (`D1`–`D6`) | `33.3%` (`2/6`) | **`83.3%` (`5/6`)** | **`3`** (`D2`, `D4`, `D5`) | `0 / 0` | `0` | **`-5.36%`** | **`-15.44%`** |
| **`Claude Opus 5.5 (High)` (`v3.4`)** | `holdout` (`D7`–`D12`) | `50.0%` (`3/6`) | **`83.3%` (`5/6`)** | **`2`** (`D11`, `D12`) | `0 / 0` | `0` | `+11.84%` | `+2.32%` |
| **`Claude Opus 5.5 (High)` (`v3.4`)** | `overall` (`16` pairs) | **`41.7%` (`5/12`)** | **`83.3%` (`10/12`, `+41.7pp`)** | **`5` (`0` regressions)** | **`0 / 0`** | **`0/4`** | `+2.31%` (`$1.38 → $1.41`) | **`-5.92%`** |
| **`Claude Sonnet 5.5 (High)` (`v3.4`)** | `train` (`D1`–`D6`) | `50.0%` (`3/6`) | **`66.7%` (`4/6`)** | **`1`** (`D5`) | `0 / 0` | `0` | `+6.88%` | **`-6.83%`** |
| **`Claude Sonnet 5.5 (High)` (`v3.4`)** | `holdout` (`D7`–`D12`) | `16.7%` (`1/6`) | **`83.3%` (`5/6`)** | **`4`** (`D7`, `D10`, `D11`, `D12`) | `0 / 0` | `0` | `+53.04%` | `+33.48%` |
| **`Claude Sonnet 5.5 (High)` (`v3.4`)** | `overall` (`16` pairs) | **`33.3%` (`4/12`)** | **`75.0%` (`9/12`, `+41.7pp`)** | **`5` (`0` regressions)** | **`0 / 0`** | **`0/4`** | `+23.40%` (`$0.51 → $0.63`) | `+9.15%` |
| **5-Model Combined (`80` pairs · `160` runs)** | `overall` | **`53.3%` (`32/60`)** | **`85.0%` (`51/60`, `+31.7pp`)** | **`19` (`0` regressions)** | **`0 / 0`** | **`0/20`** | **`-12.74%`** (`$8.66 → $7.55`) | n/a |

Across all 5 models, graph-guided drift surfacing raised catch rates from `53.3%` to `85.0%` with **19 saves, 0 regressions, 0 unrelated edits, and 0/20 NC nudge noise**. Honest cost tradeoff: when a cold arm skips coupled updates and exits early (`Hydrogen` missed `11/12` coupled files, `Sonnet 5.5` missed `8/12`), the Plexer arm spends extra turns fixing the coupled artifacts (`+15.94%` total USD on `Hydrogen`, `+23.40%` on `Sonnet 5.5`), whereas on models that scan the repo aggressively (`Neon High`, `Orchestrator`) Plexer saves **`-20.3%` to `-27.2%`** USD and **`-13.1%` to `-37.8%`** wall time while matching or raising accuracy.

---

## 4. Suite 3: Middleware Stress Suite (`S1`–`S6`, `108` Sessions, `N=3`, `v4.0`)

Six procedural stress tasks (`bench/v3/stress-tasks.js`, `0%` pretraining exposure, `3` SHA-256 locked holdouts in `bench/v3/stress-holdout.json`) test noisy test runners, 12-file renames, 850-line edits, and 6-turn iterative sessions. All `18/18` model-task medians (`108/108` runs) passed on both arms.

| Model (`v4.0`, `N=3`, `S1`–`S6`) | Train (`S1`, `S3`, `S5`) | Locked Holdout (`S2`, `S4`, `S6`) | Overall API USD (`CI95`, `p`, `W/T/L`) | USD Spectrum (`Best / Med / Worst`) | Tool Calls | Wall Time |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`Gemini 4 Neon (High)`** | **`-62.08%`** (`3W/0L`) | **`-40.38%`** (`2W/1L`) | **`-51.92%`** (`$1.7960 → $0.8636`, `[-60.75, -39.11]`, `p=0.0625`, `5W/0T/1L`) | `-63.2%` (`S3`) / `-54.3%` / `+9.4%` (`S4`) | **`-50.81%`** (`124 → 61`) | **`-19.80%`** (`1,078.8s → 865.3s`) |
| **`Gemini 4 Hydrogen (High)`** | **`-48.91%`** (`3W/0L`) | **`-30.48%`** (`2W/1L`) | **`-40.84%`** (`$0.8694 → $0.5143`, `[-54.01, -22.74]`, `p=0.0625`, `5W/0T/1L`) | `-67.5%` (`S3`) / `-37.6%` / `+42.3%` (`S4`) | **`-37.40%`** (`131 → 82`) | **`-31.44%`** (`566.5s → 388.4s`) |
| **`Orchestrator (N-H → H-H)`** | **`-46.48%`** (`3W/0L`) | **`-35.61%`** (`2W/1L`) | **`-41.24%`** (`$2.3602 → $1.3868`, `-40.36%` norm, `[-52.12, -24.20]`, `p=0.0625`, `5W/0T/1L`) | `-65.4%` (`S5`) / `-38.7%` / `+18.1%` (`S4`) | **`-37.25%`** (`153 → 96`) | **`-16.53%`** (`1,212.5s → 1,012.1s`) |
| **Combined Stress (`108` runs)** | **`-52.51%`** | **`-36.48%`** | **`-44.99%`** (`$5.0256 → $2.7647`) | `-67.5%` / `-44.9%` / `+42.3%` | **`-41.42%`** (`408 → 239`) | **`-20.72%`** (`2,857.8s → 2,265.8s`) |

| Stress Task (`v4.0`, `N=3`) | Split | Focus Lever | Repository | `Neon High` (`Cold → plexer`) | `Hydrogen High` (`Cold → plexer`) | `Orchestrator` (`Cold → plexer`) |
| :--- | :---: | :--- | :--- | :---: | :---: | :---: |
| **S1** Fix 3 bugs in 400-case Node suite | `train` | `plexer exec` (`tests`) | `helios-ledger` (JS) | `$0.3653 → $0.1376` (**-62.3%**) | `$0.1778 → $0.0973` (**-45.3%**) | `$0.4480 → $0.2486` (**-44.5%**) |
| **S2** Fix retry cap in 302-case Python suite | `holdout` | `plexer exec` (`tests`) | `kestrel-mesh` (Py) | `$0.2125 → $0.1099` (**-48.3%**) | `$0.0915 → $0.0607` (**-33.7%**) | `$0.2494 → $0.1723` (**-30.9%**) |
| **S3** Rename `scaleMajorToMinor` (12 JS files) | `train` | `plexer rename` / `batch` | `helios-ledger` (JS) | `$0.3243 → $0.1193` (**-63.2%**) | `$0.1901 → $0.0618` (**-67.5%**) | `$0.4243 → $0.2846` (**-32.9%**) |
| **S4** Rename `enqueueFlush` (Luau runtime) | `holdout` | `plexer rename` (Luau) | `vortex-ui` (Luau) | `$0.0984 → $0.1077` (+9.4%) | `$0.0419 → $0.0596` (+42.3%) | `$0.1672 → $0.1974` (+18.1%) |
| **S5** Fix 2 bugs in 850-line file | `train` | `plexer view` + Turn-0 | `helios-ledger` (JS) | `$0.2649 → $0.1050` (**-60.4%**) | `$0.1206 → $0.0905` (**-25.0%**) | `$0.3504 → $0.1212` (**-65.4%**) |
| **S6** 6-turn `--resume` debug + refactor | `holdout` | Turn-2+ starvation + `exec` | `kestrel-mesh` (Py) | `$0.5305 → $0.2841` (**-46.5%**) | `$0.2474 → $0.1444` (**-41.6%**) | `$0.7210 → $0.3629` (**-49.7%**) |

**Honest outlier disclosure (`S4`):** Every model won `5/6` stress tasks and lost only `S4` (`+9.4%` to `+42.3%` USD). `enqueueFlush` has few call sites in a small Luau subtree, so the cold arm finishes quickly with `rg` and direct edits while the Plexer arm runs an extra dry-run/verification cycle.

### Per-Lever Live Ablations (`Neon High`) & `$0` Real-Session Audits

| Evaluation / Ablation | Pass | Measured Signal |
| :--- | :---: | :--- |
| **10-task locked v3 slice (`v3.1` baseline, `N=3`)** | `10/10` | `$3.1327 → $1.9144` (`-38.89%`), `198 → 110` calls, Turn-0 reread `37.8%` |
| **10-task locked v3 slice (`v3.2` middleware, `terse=false`)** | `10/10` | `$3.0589 → $1.8746` (`-38.71%`), `187 → 84` calls, Turn-0 reread `21.6%` |
| **10-task locked v3 slice (`v3.2` + `PLEXER_TERSE=1`)** | `10/10` | `$3.2780 → $1.7134` (**`-47.73%`**), promoted to smart-scoped default |
| **Isolated `plexer exec` (`S1+S2` ON vs. `PLEXER_NO_EXEC_COMPRESS=1`)** | `2/2` | `$0.2954 → $0.2297` (`-28.3%` uncached input on noisy test output) |
| **`$0` Historical Replay (150 sessions, `$560` spend)** | n/a | `3,673` shell calls compressed (`-21.2%` total, **`-65.8%`** tests, **`-28.3%`** git); `178` calls `>=140K` guarded |
| **`$0` Live Session Audit (`node bench/audit-sessions.js --days 14`)** | n/a | `80` recent sessions: lossless-eligible grep capture `231/233` (**`99.1%`**), slice capture `27/27` (**`100.0%`**), `1,878` direct CLI calls |

---

## 5. Suite 4: Realistic Workflow Suite (`R1`–`R6`, `108` Sessions, `N=3`, `v4.0`)

Six tasks across six strictly disjoint repositories (`bench/v3/realistic-tasks.js`, `3` train + `3` SHA-256 locked holdout in `bench/v3/realistic-holdout.lock.json`) measure session shapes that standard single-bug benchmarks omit: exploratory `/plan` architecture traces (`R1`, `R4`), subagent read-only bug-review shards (`R2`, `R5`), and 2-turn `--resume` feature+refactor sessions (`R3`, `R6`). All `18/18` medians passed on both arms.

| Model (`v4.0`, `N=3`, `R1`–`R6`) | Train (`R1`–`R3`) | Locked Holdout (`R4`–`R6`) | Overall API USD (`CI95`, `p`, `W/T/L`) | USD Spectrum (`Best / Med / Worst`) | Tool Calls | Wall Time |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`Gemini 4 Neon (High)`** | **`-25.38%`** (`3W/0L`) | **`-16.74%`** (`2W/1L`) | **`-19.60%`** (`$2.9946 → $2.4077`, `[-30.21, -6.72]`, `p=0.0625`, `5W/0T/1L`) | `-37.9%` (`R3`) / `-22.1%` / `+4.6%` (`R5`) | **`-34.36%`** (`163 → 107`) | **`-20.07%`** (`1,548.0s → 1,237.2s`) |
| **`Gemini 4 Hydrogen (High)`** | **`-17.12%`** (`3W/0L`) | **`-27.10%`** (`3W/0L`) | **`-24.09%`** (`$1.5074 → $1.1442`, `-24.28%` norm, `[-36.02, -17.30]`, `p=0.0313`, **`6W/0T/0L`**) | `-46.8%` (`R6`) / `-17.8%` / `-17.0%` (`R3`) | **`-14.74%`** (`156 → 133`) | **`-22.40%`** (`744.9s → 578.0s`) |
| **`Orchestrator (N-H → H-H)`** | **`-10.88%`** (`3W/0L`) | **`-23.82%`** (`2W/1L`) | **`-19.93%`** (`$3.1800 → $2.5463`, `-20.46%` norm, `[-32.73, -4.69]`, `p=0.0938`, `5W/0T/1L`) | `-36.7%` (`R5`) / `-15.2%` / `+0.7%` (`R4`) | **`-33.85%`** (`192 → 127`) | **`-9.05%`** (`1,425.5s → 1,296.5s`) |
| **Combined Realistic (`108` runs)** | **`-18.05%`** | **`-21.79%`** | **`-20.62%`** (`$7.6820 → $6.0982`) | `-46.8%` / `-18.0%` / `+4.6%` | **`-28.18%`** (`511 → 367`) | **`-16.31%`** (`3,718.3s → 3,111.8s`) |

| Realistic Task (`v4.0`, `N=3`) | Split | Archetype | Repository | `Neon High` | `Hydrogen High` | `Orchestrator` |
| :--- | :---: | :--- | :--- | :---: | :---: | :---: |
| **R1** Exploratory `/plan` settlement trace | `train` | `/plan` trace | `helios-ledger` (JS) | `$0.2139 → $0.1738` (**-18.7%**) | `$0.0732 → $0.0602` (**-17.7%**) | `$0.2192 → $0.1929` (**-12.0%**) |
| **R2** Read-only lease/fencing review shard | `train` | review shard | `kestrel-mesh` (Py) | `$0.3420 → $0.2953` (**-13.7%**) | `$0.1768 → $0.1467` (**-17.0%**) | `$0.3250 → $0.3228` (**-0.7%**) |
| **R3** 2-turn `--resume` Luau feature + refactor | `train` | 2-turn edit | `vortex-ui` (Luau) | `$0.4353 → $0.2705` (**-37.9%**) | `$0.2045 → $0.1697` (**-17.0%**) | `$0.4126 → $0.3370` (**-18.3%**) |
| **R4** Exploratory `/plan` trace (2,979 TS files) | `holdout` | `/plan` trace | `prism-bundler` (TS) | `$0.8806 → $0.6570` (**-25.4%**) | `$0.3964 → $0.3260` (**-17.8%**) | `$0.7533 → $0.7588` (+0.7%) |
| **R5** Read-only Go evaluation review shard | `holdout` | review shard | `beacon-flags` (Go) | `$0.6275 → $0.6566` (+4.6%) | `$0.3384 → $0.2723` (**-19.5%**) | `$0.8180 → $0.5178` (**-36.7%**) |
| **R6** 2-turn `--resume` Python feature + fix | `holdout` | 2-turn edit | `cobalt-cli` (Py) | `$0.4953 → $0.3545` (**-28.4%**) | `$0.3181 → $0.1693` (**-46.8%**) | `$0.6520 → $0.4170` (**-36.0%**) |

---

## 6. Suite 5: Edge-Spectrum Suite (`E1`–`E6`, `108` Sessions, `N=3`, `v4.0`)

Six tasks (`bench/v3/edge-tasks.js`, `3` train + `3` SHA-256 locked holdout in `bench/v3/edge-holdout.lock.json`) deliberately bracket both ends of Plexer's operating envelope: **Low-End Floor (`E1`–`E3`)** where index/hook overhead can hurt if not guarded, and **v4 Peak (`E4`–`E6`)** covering file moves with cross-artifact link rewrites, health triage, and large-repo drift changes. All `18/18` medians passed on both arms.

| Model (`v4.0`, `N=3`, `E1`–`E6`) | Low-End Floor (`E1`–`E3` USD / Wall) | v4 Peak (`E4`–`E6` USD / Wall) | Overall API USD (`CI95`, `p`, `W/T/L`) | USD Spectrum (`Best / Med / Worst`) | Tool Calls | Wall Time |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`Gemini 4 Neon (High)`** | **`-30.24%`** / **`-17.90%`** (`3W/0L`) | **`-35.96%`** / **`-23.15%`** (`3W/0L`) | **`-34.12%`** (`$1.5474 → $1.0194`, `[-42.59, -26.67]`, `p=0.0313`, **`6W/0T/0L`**) | `-54.3%` (`E4`) / `-36.1%` / `-10.9%` (`E2`) | **`-42.42%`** (`132 → 76`) | **`-21.37%`** (`663.7s → 521.9s`) |
| **`Gemini 4 Hydrogen (High)`** | **`-15.24%`** / **`-0.48%`** (`2W/1L`) | **`-21.71%`** / **`-20.16%`** (`3W/0L`) | **`-19.81%`** (`$0.6700 → $0.5373`, `[-31.80, -9.21]`, `p=0.0625`, `5W/0T/1L`) | `-38.9%` (`E6`) / `-13.2%` / `+2.7%` (`E1`) | **`-22.13%`** (`122 → 95`) | **`-14.98%`** (`263.4s → 224.0s`) |
| **`Orchestrator (N-H → H-H)`** | **`-2.94%`** / **`-6.43%`** (`2W/1L`) | **`-22.50%`** / **`-14.43%`** (`3W/0L`) | **`-16.51%`** (`$1.5860 → $1.3241`, `-14.94%` norm, `[-24.30, -2.99]`, `p=0.0938`, `5W/0T/1L`) | `-29.0%` (`E6`) / `-17.9%` / `+16.0%` (`E2`) | **`-34.97%`** (`163 → 106`) | **`-11.80%`** (`607.0s → 535.3s`) |
| **Combined Edge (`108` runs)** | **`-16.51%`** / **`-10.83%`** | **`-27.74%`** / **`-19.17%`** | **`-24.26%`** (`$3.8035 → $2.8808`) | `-54.3%` / `-21.6%` / `+16.0%` | **`-33.57%`** (`417 → 277`) | **`-16.49%`** (`1,534.1s → 1,281.2s`) |

| Edge Task (`v4.0`, `N=3`) | Band / Split | Scenario | Repository | `Neon High` | `Hydrogen High` | `Orchestrator` |
| :--- | :---: | :--- | :--- | :---: | :---: | :---: |
| **E1** Tiny 10-file JS package bugfix | `floor` / `holdout` | Auto-quiet Turn-0 (`0 B`) | `micro-quota` (10 JS) | `$0.2152 → $0.1365` (**-36.6%**) | `$0.0605 → $0.0621` (+2.7%) | `$0.1841 → $0.1780` (**-3.3%**) |
| **E2** Greenfield module + test from scratch | `floor` / `train` | Zero-drag Turn-0 (`0 B`) | `helios-ledger` (JS) | `$0.1317 → $0.1173` (**-10.9%**) | `$0.0736 → $0.0640` (**-13.1%**) | `$0.1545 → $0.1792` (+16.0%) |
| **E3** Cold first-run build (`no plexer/` yet) | `floor` / `holdout` | First-run index tax | `kestrel-mesh` (Py) | `$0.1509 → $0.0935` (**-38.1%**) | `$0.0624 → $0.0405` (**-35.1%**) | `$0.1468 → $0.1139` (**-22.4%**) |
| **E4** Module move + AST/doc/manifest/CI links | `peak` / `train` | `plexer move` | `helios-ledger` (JS) | `$0.2054 → $0.0939` (**-54.3%**) | `$0.0797 → $0.0717` (**-10.1%**) | `$0.2273 → $0.1934` (**-14.9%**) |
| **E5** Health triage & slop cleanup | `peak` / `train` | `plexer health` | `helios-ledger` (JS) | `$0.4480 → $0.3232` (**-27.9%**) | `$0.2281 → $0.1977` (**-13.3%**) | `$0.4844 → $0.3834` (**-20.8%**) |
| **E6** 1,892-file TS contract + workflow/doc drift | `peak` / `holdout` | Scale + drift links | `vault-mail` (TS) | `$0.3963 → $0.2551` (**-35.6%**) | `$0.1657 → $0.1013` (**-38.9%**) | `$0.3891 → $0.2763` (**-29.0%**) |

**Honest floor disclosure:** On `E1` (10-file repo) and `E2` (greenfield file creation), v4 auto-quiets Turn-0 to `0 B`, keeping overhead small (`+2.7%` on `Hydrogen E1`, `+16.0%` on `Orchestrator E2`) while saving across every other floor pair (`-3.3%` to `-38.1%`). On `E3`, even starting without an existing `plexer/` directory, the one-time local build pays for itself inside the first session (`-22.4%` to `-38.1%` USD).

---

## 7. Suite 6: Peak-Capability Suite (`K1`–`K8`, `144` Sessions, `N=3`, `v4.0`)

Eight strictly disjoint, 0%-overlap tasks (`bench/v3/peak-tasks.js`, `4` train + `4` SHA-256 locked holdout in `bench/v3/peak-holdout.lock.json`) test Plexer's highest-leverage v4 capabilities with neutral prompts (zero command hinting, zero leakage): wide 30-caller AST signature refactoring (`K1`), impact-filtered slow test suites (`K2`), deep 6-hop traces in a 4,650-file repo (`K3`), full-repo health cleanup + module splitting (`K4`), wide 28-caller cross-artifact moves (`K5`), multi-root 3-language workspaces (`K6`), 8-turn iterative sessions on a 1,355-LOC module (`K7`), and real `luau-lsp` `--!strict` typed diagnostics (`K8`). All `24/24` model-task medians (`144/144` runs) passed on both arms with **`0 / 144`** `PreToolUse` protojson errors.

| Model (`v4.0`, `N=3`, `K1`–`K8`) | Pass (`Cold → plexer`) | Full API USD (`CI95`, `p`, `W/T/L`) | Input-Only USD | Cum. Input Tokens | Tool Calls | Wall Time | Holdout Split (`K5`–`K8`) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`Gemini 4 Neon (High)`** | `8/8 → 8/8` | **`-32.64%`** (`$2.6730 → $1.8006`, `[-43.88, -18.47]`, `p=0.0078`, **`8W/0T/0L`**) | **`-36.16%`** (`$1.59 → $1.02`) | **`-56.44%`** (`3.04M → 1.32M`) | **`-43.48%`** (`184 → 104`) | **`-27.50%`** (`1,704.3s → 1,235.6s`) | **`-37.85%`** USD / **`-65.61%`** tok (`4W/0L`) |
| **`Orchestrator (N-H → H-H)`** | `8/8 → 8/8` | **`-6.56%`** (`$3.2022 → $2.9922`, `-6.82%` norm, `[-15.99, +9.15]`, `p=0.6406`, `5W/0T/3L`) | **`-11.91%`** (`$2.04 → $1.80`) | **`-21.04%`** (`4.26M → 3.36M`) | **`-34.52%`** (`252 → 165`) | **`-6.53%`** (`2,093.8s → 1,957.1s`) | **`-13.57%`** USD / **`-29.46%`** tok (`3W/1L`) |
| **`Gemini 4 Hydrogen (High)`** | `8/8 → 8/8` | **`-4.53%`** (`$1.1647 → $1.1120`, `[-13.05, +7.17]`, `p=0.5469`, `4W/0T/4L`) | **`-14.84%`** (`$0.71 → $0.60`) | **`-15.17%`** (`2.47M → 2.09M`) | **`-13.71%`** (`175 → 151`) | `+2.15%` (`992.8s → 1,014.1s`) | **`-10.65%`** USD / **`-27.59%`** tok (`3W/1L`) |
| **Combined Peak (`144` runs)** | **`24/24 → 24/24`** | **`-16.12%`** (`$7.0399 → $5.9048`) | **`-21.29%`** (`$4.34 → $3.41`) | **`-30.58%`** (`9.77M → 6.78M`) | **`-31.26%`** (`611 → 420`) | **`-12.19%`** (`4,790.9s → 4,206.8s`) | **`-22.27%`** USD / **`-40.66%`** tok (`10W/2L`) |

| Peak Task (`v4.0`, `N=3`) | Split | Capability Pillar | Disjoint Repo | `Neon High` (`Cold → plexer`) | `Hydrogen High` (`Cold → plexer`) | `Orchestrator` (`Cold → plexer`) |
| :--- | :---: | :--- | :--- | :---: | :---: | :---: |
| **K1** 30-caller AST signature refactor | `train` | `refactor change-signature` | `helios-ledger` (JS) | `$0.2225 → $0.1605` (**-27.9%** USD / **-53.3%** tok) | `$0.0999 → $0.1125` (+12.6% / +21.2%) | `$0.2452 → $0.3029` (+23.5% / +40.9%) |
| **K2** 36 slow unrelated vs 2 impacted tests | `train` | `plexer test` + `exec` | `kestrel-mesh` (Py) | `$0.1267 → $0.0750` (**-40.8%** / **-48.3%**) | `$0.0507 → $0.0520` (+2.6% / **-5.4%**) | `$0.1773 → $0.1572` (**-11.3%** / **-32.2%**) |
| **K3** Deep 6-hop trace + bugfix (4,650f) | `train` | `trace` + `pack` + `batch` | `agora-forum` (JS) | `$0.1344 → $0.0725` (**-46.1%** / **-72.6%**) | `$0.0636 → $0.0480` (**-24.5%** / **-39.5%**) | `$0.1817 → $0.1334` (**-26.6%** / **-31.4%**) |
| **K4** Health cleanup + 909-LOC module split | `train` | `health` + `refactor` | `cobalt-cli` (Py) | `$0.4155 → $0.3902` (**-6.1%** / **-0.5%**) | `$0.1853 → $0.2156` (+16.4% / +24.5%) | `$0.4442 → $0.5373` (+20.9% / +2.0%) |
| **K5** 28-caller cross-artifact move (1,892f) | `holdout` | `plexer move` | `vault-mail` (TS/JS) | `$0.2668 → $0.1122` (**-57.9%** / **-80.5%**) | `$0.1080 → $0.0844` (**-21.8%** / **-39.1%**) | `$0.2450 → $0.2126` (**-13.2%** / **-18.7%**) |
| **K6** 3-repo polyglot workspace contract | `holdout` | `workspace.json` | `orion-federation` (JS/Py/Luau) | `$0.2359 → $0.2248` (**-4.7%** / **-3.9%**) | `$0.1118 → $0.0917` (**-17.9%** / **-17.0%**) | `$0.2797 → $0.2457` (**-12.1%** / **-34.1%**) |
| **K7** 8-turn `--resume` on 1,355-LOC file | `holdout` | `read-delta` + `--fold` | `prism-bundler` (TS/JS) | `$0.9182 → $0.5553` (**-39.5%** / **-68.8%**) | `$0.4078 → $0.3624` (**-11.1%** / **-31.6%**) | `$1.2470 → $1.0167` (**-18.5%** / **-29.0%**) |
| **K8** `--!strict` Luau aliased type break | `holdout` | `luau-lsp` + `diag` / `blast` | `vortex-ui` (Luau) | `$0.3531 → $0.2101` (**-40.5%** / **-58.6%**) | `$0.1378 → $0.1453` (+5.5% / +7.7%) | `$0.3820 → $0.3865` (+1.2% / **-36.5%**) |

**Honest model-variance disclosure:** `Gemini 4 Neon High` won **`8/8`** Peak tasks (`p=0.0078`) with **`-56.4%`** cumulative input tokens, **`-43.5%`** tool calls, and **`-27.5%`** wall time, peaking at **`-57.9%`** USD / **`-80.5%`** tokens on `K5` (28-caller cross-artifact move), **`-46.1%`** USD / **`-72.6%`** tokens on `K3` (6-hop deep trace across 4,650 files), **`-40.8%`** USD on `K2` (impact-filtered tests), **`-40.5%`** USD on `K8` (`luau-lsp`), and **`-39.5%`** USD / **`-68.8%`** tokens on `K7` (8-turn iterative session). Adding Python AST `split-file` support plus `low_cohesion` split hints in `plexer health` flipped `K4` on `Neon High` from `+11.2%` to **`-6.1%`** USD. On `Hydrogen High` and `Orchestrator` (earlier baseline sweeps), savings were strong on the locked holdout split (`K5`–`K8`: `-10.7%` to `-13.6%` USD, `-27.6%` to `-29.5%` tokens) while `K4` saw extra thinking/verification retries (`+16.4%` to `+20.9%` USD).

**Engine bugs caught and fixed ahead of the `N=3` run:** (1) `src/health/ast-slop.js` previously flagged re-exported symbols in Python `__all__` / relative compatibility facades as `unused_import` (fixed, lifting `K4` to `100%` pass across all models); (2) `resolveAgyWorkspaceDirs` did not expand `plexer/workspace.json` child repos from a workspace root (fixed, enabling Turn-0 on `K6`); (3) `NEGATIVE_REPO_ACCESS_RE` in `src/hooks/prompt/intent.js` matched narrow write exclusions like `"without modifying existing test files"`, silently suppressing Turn-0 on `K3`/`K6` (fixed, cutting `K3` calls by `-69.2%` on `Neon High` while keeping `NC1`–`NC4` at `0 B`); (4) `bench/v3/run-ab.js` summed cumulative `agy --resume` `thinkingTokens` across turns on multi-turn sessions instead of taking the final cumulative counter (fixed).

---

## 8. Offline `$0` Verification Gates (`npm run eval:zero`, 15 Gates)

Every pull request and release runs 15 deterministic `$0` offline gates covering unit/regression tests, anti-leakage, 38-suite extraction, middleware, activation rewrites, drift surfacing, 5-dimension health precision, AST refactor exactness, v4.0 engines (C99 shim, live watch cache, `pack`, DAG `batch`, read-delta, impact `test`, Health v2), size/latency ladders, 25k-node SQLite v4 scale, v3 replay recall, hard retrieval, 50k-node visualizer rendering, and 8-pillar Peak-Ceiling comparative benchmarks:

| # | Command | Scope | Verified Results (`eval:zero`) |
| :-: | :--- | :--- | :--- |
| 1 | `npm test` | Full unit & integration suite (`151` suites) | **721/721 PASS** (`0` fail, `0` skipped) |
| 2 | `npm run bench:leakage` | Repo-wide (`279` files) + all 6 live suites + v2 | **0** anti-gaming violations; **16/16** drift, **6/6** stress, **6/6** realistic, **6/6** edge, **8/8** peak (`0/8` overlap), **20/20** v3, **18/18** v2 clean; SHA-256 locks valid |
| 3 | `npm run bench:extract` | 38 suites (36 languages + `_artifacts`, `162` traps) | **1.0000** symbol F1, **1.0000** edge F1, **1.0000** call-site exactness, **0.0000** FPR, **0/162** traps |
| 4 | `npm run bench:middleware` | 56 exec outputs, auto-wrap traps, hooks, AST guard, anchor | **56/56** invariants (`81.88%` noisy-test savings, `79.32%` overall, `0` inflated), **0/35** FP / **0/10** FN wrap, **10/10** AGY protojson, **0** FP blocks, **5/5** syntax guard (`0/5` FP), anchor `129/550 B` |
| 5 | `npm run bench:activation` | Shell rewrite parity, live grep, NC controls, mid-loop hints | **31/31** (`100.0%`) rewrite recall, **0/20** FP, **7/7** live grep equivalence, **4/4** `0 B` NC, **2/2** repo map (`<=350 B`), **5** mid-loop hints |
| 6 | `npm run bench:drift` | 12 zero-`rg`-hit drift tasks (`6` train + `6` holdout) + `4` NCs | **100%** Turn-0 (`12/12`), **100%** PostTool (`12/12`), **100%** Blast `<=8KB` (`12/12`), **100%** MCP (`12/12`), **4/4** `0 B` NC (`0` FP), **1.57ms** p50 / **12.33ms** p95 warm hook (`<=150ms`) |
| 7 | `npm run bench:health` | 5-dimension ground truth (`Sloppy` + `Clean` + diff + autofix) | **100.0%** precision (`30/30`), **100.0%** recall (`30/30`), **100.0%** F1 (`Sloppy 52/100`); `Clean` **100/100** (`0` FP, `12.23ms`); 1-file diff check **28.11ms** (`<=150ms`); autofix `52 → 60` (`10` edits, `0` syntax regressions, `20.67ms`) |
| 8 | `npm run bench:refactor` | `rename`, `move`, `patch`, `batch` across JS/TS/Py/Luau | **100.0%** (`14/14`) exactness (`176.6ms` total), **0** broken links after move, **0** syntax regressions, **-85.4%** calls (`41 → 6`), **-75%** tokens (`3,810 → 953`) |
| 9 | `npm run bench:v4` | C99 shim, live `fs.watch`, `pack`, DAG `batch`, read-delta, `test`, Health v2 | Native shim **2.36ms** p50 / **2.53ms** p95; live cache **50/50** (`8µs` check); `pack` **17.0ms** (`784 B`) + DAG **71.4ms** (`3 → 1`, `-66.7%`); read-delta `7,835 → 476 B` (**`-93.9%`**); impact `test` `98.8ms` (`1/2`, pass) + nested AST refactor; Health v2 **4/4** detectors, **0** polyglot FP, CAS `25.6 → 16.8ms`, ratchet + safe LSP |
| 10 | `npm run bench:ladder` | Cold CLI + 4-tier ladder (`10 → 2,500` files) | Cold CLI (`--version`) **33.43ms** p50 (`37.67ms` p95); Tiny (`10f`) `74.2ms` build / `4.9ms` dirty1 / `0 B` auto-quiet / `ask(2f) +95.8%`; Small (`250f`) `ask -56.9%`; Medium (`1k`) `ask -74.1%`; Large (`2.5k`) `1,585ms` build / `20.0ms` dirty1 / `ask -78.5%` |
| 11 | `npm run bench:scale` (`25k`) | `25,012` nodes, `35,594` edges | **1,409.6ms** cold build, **16.8ms** check, **42.5ms** 1-file dirty cone, **51.9ms** 10-file dirty cone, **5.08ms** p50 (`12.55ms` p95) `ask --source`, **0.03ms** `callers`, **118.8ms** blast, **5.18ms** turn0, **2.76ms** RPC, **311 MB** RSS |
| 12 | `npm run bench:v3:replay:gate` | v3 Main (`20` tasks) + warm-daemon hook probe | **93.2%** overall symbol recall (**100.0%** holdout), **4/4** `0 B` NC, `1,152 B` avg (`1,440 B` active), warm-daemon p50/p95 **7.2ms / 11.1ms** (`pre-inv` `11.1ms`, `pre-tool` `7.2ms`, `<=150ms`) |
| 13 | `npm run bench:hard` | `24` fixture + `116` de-leaked paraphrased & negative queries | **100.0% / 96.9%** Recall@1, **100.0%** Recall@3, **1.000 / 0.984** MRR, **5.0%** (`1/20`) near-miss negative FP |
| 14 | `npm run bench:viz` | Native ESM across `files`, `symbols`, `context`, `treemap`, `outline` (`1k`–`50k`) | At `50k` nodes: **1.29ms** `files` p95 (`2,010f / 10,076e`), **4.38ms** `symbols` p95 (`100%` cull), **0.00ms** hit-test, **-96.95%** gzip (`991 KB / 32,518 KB`) + `304`, `60.1 MB` heap delta |
| 15 | `npm run bench:peak` | 8-pillar Peak-Ceiling comparative benchmark (`2.81s` total) | **8/8 PASS**: AST signature refactor **38/38** (**-98.7%** calls, **-96.6%** bytes); impact test **2/2** (**-88.4%** wall, **-99.9%** stdout); 6-hop trace+pack+DAG **6/6** (`24.7ms`, **-86.3%** bytes); 33-file cross-artifact move **33/33** (`0` broken links, **-98.6%** calls); 3-repo polyglot workspace **3/3** (`11.5ms`, **-79.1%** bytes); 10-turn `read-delta` **-86.8%** bytes (`0` silent drops, `--fold -95.2%`); health + `prune-dead` + `split-file` **20/20** (`37.5 → 69.4`); real `luau-lsp` diag **6/6** vs **0/6** text grep (`11.5ms`) |

On Plexer's own repository, `plexer health scan --summary --no-save` reports **Objective `92.9/100` (Grade A)** in `0.67s` with `0` waived findings (`Integrity 99.8`, `Duplication 99.4`, `Architecture 98.5`, `Dead Code 92.7`, `Correctness & AI Slop 79.4`).

---

## 9. Reproducing Benchmarks

```bash
# 1. Run all 15 $0 offline gates
npm run eval:zero

# 2. Verify live runner preflight without spending API tokens
npm run bench:v3:dry
npm run bench:v3:stress:dry
npm run bench:realistic:dry
npm run bench:edge:dry
npm run bench:peak:dry

# 3. Run live paired A/B sweeps (Antigravity `agy` or Claude Code `--harness claude`)
node bench/v3/ensure-base.js
node bench/v3/run-ab.js --model neon-high,orch-neon-high-hydrogen-high,hydrogen-high --trials 3
node bench/v3/run-ab.js --suite stress --model neon-high,orch-neon-high-hydrogen-high,hydrogen-high --trials 3
node bench/v3/run-ab.js --suite realistic --model neon-high,orch-neon-high-hydrogen-high,hydrogen-high --trials 3
node bench/v3/run-ab.js --suite edge --model neon-high,orch-neon-high-hydrogen-high,hydrogen-high --trials 3
node bench/v3/run-ab.js --suite peak --model neon-high,orch-neon-high-hydrogen-high,hydrogen-high --trials 3
node bench/drift-ab.js --models neon-high,hydrogen-high,orch-neon-high-hydrogen-high --trials 1 --split all

# 4. Regenerate all 5 light + dark SVG charts from canonical JSONs
npm run bench:chart
```

---

## 10. Archived Suites (`bench/archive/` & `bench/archive/v3.4/`)

- **[`bench/archive/v3.4/`](archive/v3.4/):** Preserves the previous `v3.4` Gemini 4 canonical JSONs (`Main`, `Stress`, `Realistic`, and `Drift`) superseded by fresh `v4.0` sweeps.
- **[`bench/archive/`](archive/):** Preserves legacy v1 (`252` paired runs) and v2 (`378` paired runs across 7 models) raw JSON logs and manifests.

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
