---
name: plexer-health
description: >-
  Deterministic offline codebase health scanner (5 graph+AST objective
  dimensions, anti-AI-slop checks, cross-artifact integrity, safe AST autofix,
  treemap hotspots, and decoupled 5-lens qualitative review via `plexer health`).
  Activate on /plexer-health or requests to audit dead code, clones, coupling,
  doc/config drift, or AI slop. Do not activate for HTTP `/health` endpoints or
  routine single-line edits.
---

# Plexer Health (`/plexer-health`)

Deterministic, graph- and tree-sitter-backed codebase health and anti-AI-slop audits (`$0`, offline).

## 1. Fast Diff Gate (PR / Post-Edit)

```bash
plexer health check [base|paths...]                  # <150ms diff-only anti-slop & bug gate
plexer health check --fail-on high                   # non-zero exit on high-severity findings
plexer health check --new-only --fail-on medium      # gate strictly on diff-introduced findings
plexer health check --ratchet                        # fail on any newly introduced regression
plexer health check --include-preexisting            # include collapsed pre-existing findings
plexer health check --format sarif                   # emit SARIF 2.1.0 for code scanning
```

## 2. Scoped, Full Repository Scans & Trends

```bash
plexer health                                        # full objective scan (0-100 across 5 dims)
plexer health scan --summary [--json]                # compact score + byRule/topFiles breakdown
plexer health --in src/graph src/cli                 # scoped scan (or pass paths positionally)
plexer health --only slop,dead --top 20              # filter by category & limit
plexer health --severity high --group-by rule        # built-in triage grouping (rule|file|category)
plexer health --rule dep_cycle,ast_clone             # filter by exact rule name(s)
plexer health --format compact                       # dense one-line-per-finding output
plexer health --format sarif                         # SARIF 2.1.0 report for CI upload
plexer health next [--limit 10]                      # highest-ROI remediation queue
plexer health --save                                 # persist snapshot to SQLite history
plexer health trend [--top 10] [--json]              # score & debt velocity across saved runs
plexer health tree [dir] [--depth 3]                 # compact hotspot tree
```

## 3. Safe AST Autofix

```bash
plexer health fix [rule]                             # dry-run preview by default
plexer health fix [rule] --apply                     # apply syntax-verified AST fixes
plexer health fix [rule] --apply --test              # run impacted `plexer test` after applying
plexer health fix [rule] --apply --test --rollback-on-fail  # revert files automatically if tests fail
```

Built-in fixers (8): `debug-logs`, `unused-imports`, `dead-exports`, `commented-code`, `unreachable-code`, `identical-branch`, `dead-private-symbol`, `test-only` (plus framework adapter fixers when detected).

## 4. Waiver Discipline (Zero Score Gaming)

Fix genuine issues first. Reviewed exceptions belong strictly in git-tracked `.plexerignore` or inline `// plexer-ignore[rule]: <specific reason>`. Waivers silence CI exit-code noise, are always reported (`waived: N`), and **never inflate the Objective Score**.

## 5. Decoupled Qualitative Review (5 Orthogonal Lenses)

```bash
plexer health review --prepare [--diff [base]]
plexer health review --import <findings.json>
```

Lenses: `architecture`, `abstractions`, `contracts`, `security`, `testing`. Imported findings are verified against live `graph_nodes` file/symbol spans and reported alongside (never blended into) the deterministic Objective Score.
