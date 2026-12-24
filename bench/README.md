# Plexer v4.0.0 Benchmarks

> **Being replaced.** These suites use tasks and answers written by Plexer's author. Every non-drift live pair passed with and without Plexer, so they cannot show a quality loss, and each ran once. The Plexer arm also received working instructions the baseline did not. The results predate `plexer explore` and were recorded on Antigravity, not Claude Code. Do not cite them.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="chart-dark.svg">
  <img src="chart.svg" width="100%" alt="Plexer v4.0.0 Benchmark Breakdown across 456 paired live sessions">
</picture>

All 18 live result files in `bench/v3/` and `bench/v3/ablations/` (`456` paired sessions across 6 suites and 3 anonymized high-tier models at `N=1`) were recorded on clean commit `688f7aa` (`gitDirty: false`) and pass `node bench/chart.js --strict` with zero warnings.

## 1. Live Paired A/B Results (`v4.0.0`, Commit `688f7aa`)

### v3 Main Suite (`bench/v3/results-v3-*.json`, 120 runs)

| Model Configuration (20 tasks, `N=1`) | Pass (`Cold -> plexer`) | Full API USD (`Cold -> plexer`) | Input-Only USD Δ | Cum. Input Δ | Tool Calls Δ | Wall Time Δ |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`Frontier-A High`** | `20/20 -> 20/20` | **`-33.7%`** (`$5.79 -> $3.83`) | `-45.6%` | `-60.7%` | `-60.9%` | `-32.0%` |
| **`Frontier-C High`** | `20/20 -> 20/20` | **`-19.8%`** (`$2.18 -> $1.75`) | `-28.6%` | `-36.8%` | `-48.8%` | `-13.6%` |
| **`Orchestrator (A->C)`** | `20/20 -> 20/20` | **`-16.7%`** (`$6.10 -> $5.08`) | `-20.0%` | `-33.1%` | `-55.0%` | `-20.0%` |
| **Combined Main (120 runs)** | **`60/60 -> 60/60`** | **`-24.2%`** (`$14.06 -> $10.66`) | **`-31.9%`** | **`-44.2%`** | **`-55.3%`** | **`-23.9%`** |

Locked holdout (`10` SHA-256 locked tasks, 60 runs): **`-19.0%`** full API USD (`$7.14 -> $5.78`), **`-29.5%`** input-only USD, **`-40.6%`** cumulative input tokens. Negative controls (`NC1`-`NC4`, 24 runs): **`-4.4%`** API USD (`$0.92 -> $0.88`, `0 B` Turn-0).

### Cross-Artifact Drift (`bench/v3/results-drift-*.json`, 180 runs)

Each model ran all 30 tasks (`12` Classic + `12` Hard zero-`rg`-hit drift tasks + `6` negative controls). Catch rate counts strict `coupledUpdated && e2ePassed`.

| Model Configuration (30 pairs, `N=1`) | Cold Catch | Plexer Catch | Saves / Regressions | Extra Edits (`Cold -> plexer`) | Full API USD (`Cold -> plexer`) | Wall Time Δ |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`Frontier-A High`** | `87.5%` (`21/24`) | `95.8%` (`23/24`) | `+2` / `0` | `7 -> 7` | **`-36.3%`** (`$6.50 -> $4.14`) | `-34.7%` |
| **`Frontier-C High`** | `54.2%` (`13/24`) | `87.5%` (`21/24`) | `+8` / `0` | `8 -> 7` | **`-20.3%`** (`$2.59 -> $2.06`) | `-15.0%` |
| **`Orchestrator (A->C)`** | `91.7%` (`22/24`) | `95.8%` (`23/24`) | `+1` / `0` | `9 -> 7` | **`-21.3%`** (`$8.39 -> $6.61`) | `-21.2%` |
| **Combined Drift (180 runs)** | **`77.8%`** (`56/72`) | **`93.1%`** (`67/72`) | **`+11` / `0`** | **`24 -> 21`** | **`-26.7%`** (`$17.48 -> $12.81`) | **`-25.4%`** |

### Workload Sub-Suites (`bench/v3/ablations/`, 156 runs)

| Suite (3 models, `N=1`) | Runs | Pass (`Cold -> plexer`) | Full API USD (`Cold -> plexer`) | Input-Only USD Δ | Cum. Input Δ | Tool Calls Δ | Wall Time Δ |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Stress (`S1`-`S6`)** | `36` | `18/18 -> 18/18` | **`-45.3%`** (`$4.73 -> $2.58`) | `-50.4%` | `-62.6%` | `-61.2%` | `-30.5%` |
| **Realistic (`R1`-`R6`)** | `36` | `18/18 -> 18/18` | **`-38.2%`** (`$7.60 -> $4.69`) | `-45.4%` | `-56.8%` | `-56.4%` | `-33.8%` |
| **Peak (`K1`-`K8`)** | `48` | `24/24 -> 24/24` | **`-26.2%`** (`$7.25 -> $5.35`) | `-30.3%` | `-49.4%` | `-42.9%` | `-17.6%` |
| **Edge (`E1`-`E6`)** | `36` | `18/18 -> 18/18` | **`-12.0%`** (`$3.89 -> $3.43`) | `-19.6%` | `-22.1%` | `-46.2%` | `-5.1%` |

Honest limitations and edge cases:

- **Unreplicated `N=1` live runs:** This release cohort ran `N=1` paired trial per task across all 6 suites (`456` sessions total), so charts show per-suite `min..max` task ranges instead of bootstrap 95% confidence intervals (which require `N >= 2`).
- **Low-end floor & Edge Peak variance:** On tiny 10-file repos (`E1`), greenfield files (`E2`), and small edits, Turn-0 emits `0 B` to avoid overhead. On `Edge` overall, `Orchestrator (A->C)` saved `-1.0%` USD (`Edge Peak +1.1%` USD, overall wall `+11.6%`) due to handoff overhead on short tasks.
- **Small-repo `ask --source` expansion:** On small fixture repos, bounded context wrappers can exceed raw file tokens (`bench:ladder` tiny 10-file `ask(2f)` expands `+51.2%` [166 -> 251 tok]; `bench:hard` has `5.0%` [1/20] negative false positives).

---

## 2. Anti-Contamination & Fairness Controls

Every suite in `bench/v3/` enforces seven controls against memorization, leakage, and gaming:

1. **Procedural repositories (`bench/v3/gen/procedural.js`):** Generated deterministically at benchmark build time: `helios-ledger` (196 JS files), `kestrel-mesh` (199 Python files), `vortex-ui` (140 Luau files with `rokit.toml`), `micro-quota` (10-file floor repo), and `orion-federation` (3-repo polyglot workspace).
2. **Deterministic obfuscated OSS repositories (`bench/v3/obfuscate.js`):** Six open-source repos up to 4,650 files with paths, filenames, package prefixes, internal imports, and target symbols renamed (`cobalt-cli` 168 Py, `agora-forum` 4,650 JS, `beacon-flags` 894 Go, `prism-bundler` 2,979 TS, `kestrel-nav` 892 Py, `vault-mail` 1,892 TS).
3. **Zero path or symbol leakage (`npm run bench:leakage`):** Automated audit checks all 20 Main prompts (including `M1`-`M4` follow-ups), 6 Stress, 6 Realistic, 6 Edge, 8 Peak, 12 Pillars, and 30 Drift tasks for target paths, directory hints, or `>1` gold symbols on discovery tasks.
4. **Repo-wide anti-gaming gate (`auditSourceAntiGaming`):** Scans `340` files across `src/`, `bin/`, `rules/`, `skills/`, `sidecars/`, `SKILL.md`, `hooks.json`, and `plugin.json` (including `.c`, `.scm`, `.yaml`, and `.yml`) against derived corpus repo names, target symbols, task IDs, and benchmark temp-path sniffing (`0` violations).
5. **SHA-256 locked holdout splits:** Locked manifests cover Main (`bench/v3/holdout.json`), Stress (`bench/v3/stress-holdout.json`), Realistic (`bench/v3/realistic-holdout.lock.json`), Edge (`bench/v3/edge-holdout.lock.json`), Peak (`bench/v3/peak-holdout.lock.json`), Drift (`bench/drift-holdout.lock.json`, `bench/drift-hard-holdout.lock.json`), and Pillars (`bench/pillars-holdout.lock.json`).
6. **Cache isolation and counterbalancing:** Runners alternate which arm starts each pair, run `cold` and `plexer` strictly sequentially per task, inject a fresh 32-character nonce into both arms, and verify `T1_cr = 0` via `checkCrossArmCacheIsolation`. Baseline runs set `PLEXER_DISABLED=1`.
7. **Held-out execution checks & `2026-12` USD pricing (`bench/cost-model.js`):** Edit and multi-turn tasks reject test-file tampering and run hidden test suites post-exit. List rates per 1M tokens (thinking billed at output rate):
   - `Frontier-A`: `$3.00` in / `$0.15` cache read (95% off) / `$15.00` output + thinking
   - `Frontier-C`: `$1.50` in / `$0.075` cache read (95% off) / `$7.50` output + thinking
   - `Orchestrator (A->C)`: per-step split billed at `Frontier-A` for planner turns and `Frontier-C` for executor turns

---

## 3. Offline `$0` Verification Gates (`npm run eval:zero`, 18 Gates)

The Linux CI job in `.github/workflows/release.yml` runs `npm run eval:zero` (test suite + 17 offline benchmarks) plus `npm run health:gate`. Measured results on `v4.0.0` (gates 1 to 17 + `health:gate` pass in ~49s):

| # | Command | Scope | Measured Result (`v4.0.0`) |
| :-: | :--- | :--- | :--- |
| 1 | `npm test` | Full unit and integration suite (`108` domain `*.test.js` files, `267` suites) | **PASS** (`1,132/1,132`, `0` fail, `0` skip, `0` todo; verified under normal, long `TMPDIR > 108B`, and isolated `HOME`) |
| 2 | `npm run bench:leakage` | Repo-wide (`340` files incl. `.c`/`.scm`/`.yaml`/`.yml`) + all suites | **PASS** (`0` violations across Pillars, Drift, Stress, Realistic, Edge, Peak, v3, v2) |
| 3 | `npm run bench:extract` | `38` suites (`36` languages + `_artifacts` + `tsx`, `162` traps) | **PASS** (`symbolF1=1.0000`, `edgeF1=1.0000`, `callSiteExactRate=1.0000`, `FPR=0.0000`, `0/162` traps) |
| 4 | `npm run bench:middleware` | `56` exec outputs, auto-wrap traps, hooks, AST guard, anchor | **PASS** (`56/56`, `noisyTestSaved=80.36%`, `overall=80.57%`, `0` inflated, `0/35` FP / `0/10` FN wrap, `10/10` AGY protojson, `5/5` AST guard, anchor `129/550 B`) |
| 5 | `npm run bench:activation` | Shell rewrite parity, live grep, NC controls, zero-drag silence | **PASS** (`31/31` recall, `0/20` FP, `7/7` live grep, `4/4` `0 B` NC, `5` mid-loop hints, raw-grep zero-drag silent PASS, PreToolUse PASS) |
| 6 | `npm run bench:drift` | `12` zero-`rg`-hit drift tasks (`6` train + `6` holdout) + `4` NCs | **PASS** (`100%` Turn-0, PostTool, Blast `<=8KB`, MCP; `4/4` `0 B` NC, `0` FP; warm hook `4.89ms` p50 / `10.66ms` p95) |
| 7 | `npm run bench:pillars` | `12` Value Pillars tasks (`6` train + `6` holdout across 6 pillars) | **PASS** (`12/12`, `6/6` SHA-256 locks, `14/14` `wide_blast`, `5/5` `full_antidrift`, `1/1` `noisy_exec`, `2/2` `0 B` NC, `1.53s`) |
| 8 | `npm run bench:health` | 5-dimension ground truth (`Sloppy` + `Clean` + diff + autofix) | **PASS** (`Sloppy 54.6/100`, `100.0%` P/R/F1 `30/30`; `Clean 100/100`, `0` FP, `13.6ms`; diff `27ms`; autofix `54.6 -> 62.7`, `10` edits, `0` regressions) |
| 9 | `npm run bench:refactor` | `rename`, `move`, `patch`, `batch` across JS/TS/Py/Luau | **PASS** (`14/14` exact, `153.7ms`, `0` broken links, `0` regressions, calls `41 -> 6` `-85.4%`, tokens `3,810 -> 953` `-75%`) |
| 10 | `npm run bench:v4` | C99 shim, live `fs.watch`, `pack`, DAG `batch`, read-delta, `test`, Health v2 | **PASS** (`6/6`: C99 shim `2.61ms` p50 / `2.72ms` p95, watcher `50/50` `10us`, `pack 16.6ms`/`889B`, DAG `3->1`, delta `7835->476B` `-93.9%`, impact test `1/2`, Health v2 `4/4`, `0` FP, CAS `19.9->0.3ms`) |
| 11 | `npm run bench:ladder` | Cold CLI + 4-tier ladder (`10 -> 2,500` files) | **PASS** (`3,618.2ms < 8,000ms`): Cold `--version` `33.2ms` p50; Tiny (`10f`) `ask(2f) +51.2%`, `0B` auto-quiet; Small (`250f`) `-60.3%`; Medium (`1k`) `-76.2%`; Large (`2.5k`) `-80.2%` |
| 12 | `npm run bench:scale` (`25k`) | `25,974` nodes, `36,556` edges | **PASS**: `coldBuild=1,424.2ms`, `check=16.3ms`, `dirty1=33.4ms`, `ask p50=3.64ms` (`p95=5.73ms`), `callers=0.04ms`, `blast=113.7ms`, `turn0=3.3ms`, `daemonRpc=2.24ms`, `RSS=318MB` |
| 13 | `npm run bench:v3:replay:gate` | v3 Main (`20` tasks) + warm-daemon hook probe | **PASS** (`avgBytes=2,890B`, `symR=1.000`, `4/4` `0 B` NC; warm hook `3.7ms` p50 / `9.1ms` p95) |
| 14 | `npm run bench:hard` | `24` fixture + `116` de-leaked paraphrased and negative queries | **PASS** (`100.0% / 96.9%` Recall@1, `100.0%` Recall@3, `1.000 / 0.984` MRR, `5.0%` `1/20` negative FP) |
| 15 | `npm run bench:viz` | Native ESM across `files`, `symbols`, `context`, `treemap`, `outline` (`1k`-`50k`) | **PASS**: at `50k`, `gzip -96.95%` (`991KB / 32,518KB`) + `304`, `files p95=1.68ms`, `symbols p95=9.21ms`, `hitTest=0ms` |
| 16 | `npm run bench:peak` | 8-pillar Peak-Ceiling comparative benchmark (`2.82s`) | **PASS** (`8/8`: signature refactor `38/38` `-98.7%` calls, impact test `2/2` `-91.9%` wall / `-99.9%` stdout, 6-hop trace `6/6` `-86%` bytes, move `33/33` `0` broken links, 3-repo workspace `3/3`, 10-turn read-delta `-86.8%`, health cleanup `20/20` `37.5->68`, `luau-lsp` `6/6` vs `0/6` grep) |
| 17 | `npm run bench:balanced` | Lookup, small edit, and multi-file rename | **PASS** (`lookup 69ms/90B`, `small edit 132ms/169B`, `multi-file 145ms/103B`, equal-weight mean `115ms/121B`) |
| 18 | `npm run bench:explore` | `plexer explore` against `ask`: hand-traced call paths for 18 questions, 4 symbol pairs, and 2 single symbols (`14` train + `10` holdout), plus 7 off-topic questions the prompt hook must ignore | **PASS** (added after `v4.0.0`): holdout recall `87.2%` against `51.3%` for `ask`, train `75.9%` against `50.0%`, every answer `<=8 KB`, hook answers `17/18` questions and `0/7` off-topic. `ask` still wins `E10` (`3/3` against `1/3`) |

Self-health check (`node bin/plexer.js health --no-daemon --no-refresh --no-save --summary --json`): **Objective `88.2/100` (Grade B)** (`0.80s`, `0` active critical, `0` active high, `1` waived synthetic fixture; `Dead Code 92.8`, `Duplication 98.9`, `Architecture 96.2`, `AI Slop 64.3`, `Integrity 97.9`). `npm run health:gate` passes.

### Host Verification

Run both commands from the repository root with dependencies cached in npm. Each packs the checkout, installs offline, and exercises temporary host profiles without submitting prompts to a model.

| Command | What a pass establishes |
| :--- | :--- |
| `npm run test:packed` | CLI and MCP smoke tests, hook routing, installation lifecycle, and restricted launch environments. No host CLI is required. |
| `npm run test:discovery` | Installed CLIs list the local MCP server. Antigravity also lists the packed plugin, both skills, rules, and hooks. |

To verify or repair host wiring in a repository, run `plexer setup --check --agents codex,antigravity --mcp --json` (exits nonzero if components are missing or stale) or `plexer setup --agents codex,antigravity --mcp`. Set `CODEX_HOME` for custom Codex profiles and `PLEXER_DIR` if `<repo>/plexer/` is already occupied. On Windows PowerShell with restricted execution policies, invoke `plexer.cmd`.

### Claude Code Checks

Two more scripts check behavior on Claude Code. Neither is part of `eval:zero`, because one needs your own session history and the other costs money.

`npm run bench:claude` replays your past Claude Code prompts and tool calls through the current hooks and reports how many of the files they suggest Claude went on to open. Run it with `--extract` first to freeze a dataset, then compare two checkouts on the same input with `--src <checkout>`. The dataset holds your prompts, so it stays in `~/.local/share/plexer-bench` and reports print totals only. Opening a file is a lower bound on usefulness, because context can also answer a prompt outright.

`npm run bench:trigger -- --live --max-usd <amount>` compares skill descriptions. Each run is one real Claude Code turn on a prompt that should load the skill or one that should not.

---

## 4. Reproducing Benchmarks

Live runs require `--live --max-usd <amount>`. Set `PLEXER_BENCH_MODEL_MAP` as a JSON env var if mapping anonymized aliases (`frontier-a-high`, `frontier-c-high`, `orchestrator-frontier-a`) to local provider CLI model names at runtime; runners automatically reverse-map transcript model IDs back to anonymized keys before writing output JSONs.

```bash
# 1. Run all 18 offline gates + self-health gate
npm run eval:zero
npm run health:gate

# 2. Verify live runner preflight without spending API tokens
npm run bench:v3:dry
npm run bench:v3:stress:dry
npm run bench:realistic:dry
npm run bench:edge:dry
npm run bench:peak:dry
node bench/drift-ab.js --tier all --models frontier-a-high,frontier-c-high,orch-frontier-a-c-high --trials 1 --split all --dry-run

# 3. Run live suites (replace --dry-run with --live --max-usd <amount>; use --out outside the repo to keep gitDirty=false)
node bench/v3/run-ab.js --model frontier-a-high,frontier-c-high,orch-frontier-a-c-high --trials 1 --dry-run
node bench/v3/run-ab.js --suite stress --model frontier-a-high,frontier-c-high,orch-frontier-a-c-high --trials 1 --dry-run
node bench/v3/run-ab.js --suite realistic --model frontier-a-high,frontier-c-high,orch-frontier-a-c-high --trials 1 --dry-run
node bench/v3/run-ab.js --suite edge --model frontier-a-high,frontier-c-high,orch-frontier-a-c-high --trials 1 --dry-run
node bench/v3/run-ab.js --suite peak --model frontier-a-high,frontier-c-high,orch-frontier-a-c-high --trials 1 --dry-run

# 4. Regenerate chart SVGs and verify strict provenance (0 warnings, 0 errors)
npm run bench:chart
node bench/chart.js --strict
```
