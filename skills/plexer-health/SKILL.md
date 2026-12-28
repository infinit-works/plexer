---
name: plexer-health
description: >-
  Audits code quality with `plexer health` (dead or duplicated code, tangled
  modules, broken doc/config links) and safely auto-fixes clean cases. Load for
  /plexer-health, codebase cleanup, audits, or pre-review checks. Skip for HTTP
  `/health` endpoints or small edits.
---

# Plexer Health (`/plexer-health`)

Deterministic static analysis over code and graph only (no model or network).

## Check a change

```bash
plexer health check                                # new findings in working tree
plexer health check main                           # findings added since main
plexer health check --new-only --fail-on medium    # CI: fail on new findings at severity
plexer health check --ratchet                      # CI: fail on any new finding or score drop
plexer health check --include-preexisting          # include preexisting findings
```

## Scan a repository

```bash
plexer health                                      # score and findings, worst first
plexer health --summary                            # score only
plexer health --in src/graph --only dead --top 20  # scope to folder and kind
plexer health --rule dep_cycle,ast_clone           # specific rules
plexer health next --limit 5                       # top priorities to fix
plexer health tree src --depth 3                   # findings by folder
plexer health --format sarif                       # sarif, json, or compact
plexer health --save && plexer health trend        # save and compare score trend
```

## Fix & review

```bash
plexer health fix                                  # dry-run preview
plexer health fix dead-exports --apply --test --rollback-on-fail
```

Auto-fixable: `debug-logs`, `unused-imports`, `dead-exports`, `commented-code`, `unreachable-code`, `identical-branch`, `dead-private-symbol`, `test-only`. Fix other findings manually starting with `next`.

Treat findings as hints: read the code first, grep before removing "dead" code (reflection/string calls are outside the static graph), and suppress valid exceptions via `// plexer-ignore[rule]: <reason>` or `.plexerignore`.

For structured review across `architecture`, `abstractions`, `contracts`, `security`, and `testing`:

```bash
plexer health review --prepare --diff main         # five review prompts
plexer health review --import findings.json        # verify findings against code
```
