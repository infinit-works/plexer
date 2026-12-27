---
name: plexer-health
description: >-
  Finds dead code, copied code, tangled folders, hard-to-follow functions and
  broken links between code, docs and settings with `plexer health`, and removes
  the safe cases itself. Load it for /plexer-health, and when asked to clean up a
  codebase, audit its quality, find dead or duplicated code, or check a change
  before review. Not for HTTP `/health` endpoints or small edits.
---

# Plexer Health (`/plexer-health`)

It reads the code and the graph only: no model and no network, so the same code gives the same findings.

## Check a change

```bash
plexer health check                                  # findings the working tree adds
plexer health check main                             # findings the branch adds since main
plexer health check --new-only --fail-on medium      # for CI: fail on new findings of this severity
plexer health check --ratchet                        # for CI: fail on any new finding or a lower score
plexer health check --include-preexisting            # also list what was there before
```

## Look at a repository

```bash
plexer health                                        # score and findings, worst first
plexer health --summary                              # score only
plexer health --in src/graph --only dead --top 20    # one folder, one kind
plexer health --rule dep_cycle,ast_clone             # single rules
plexer health next --limit 5                         # what to fix first
plexer health tree src --depth 3                     # findings by folder
plexer health --format sarif                         # for code scanning; also json and compact
plexer health --save                                 # remember the score, and compare with
plexer health trend
```

## Fix

```bash
plexer health fix                                    # show what it would change
plexer health fix dead-exports --apply --test --rollback-on-fail
```

It can fix `debug-logs`, `unused-imports`, `dead-exports`, `commented-code`, `unreachable-code`, `identical-branch`, `dead-private-symbol` and `test-only`. Do the rest by hand, starting with `next`.

A finding is a hint, not a verdict. Read the code before you change it, and do not split or merge code only to raise the score. Before you remove "dead" code, grep for its name: calls through reflection or strings are not in the graph.

When the code is right as it is, say why with `// plexer-ignore[rule]: <reason>` or in `.plexerignore`. The report still counts it, and the score does not go up.

## Review with your own judgment

```bash
plexer health review --prepare --diff main           # what to read, as five questions
plexer health review --import findings.json          # checks that your findings point at real code
```

The questions cover `architecture`, `abstractions`, `contracts`, `security` and `testing`. These findings stand beside the score and never change it.
