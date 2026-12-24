---
name: plexer
description: >-
  `plexer` CLI code-graph workflow for symbol search, exact span reads, caller
  tracing, post-edit blast radius, and safe refactors. Activate for `/plexer`
  or cross-file tracing when `[plexer]` Turn-0 context is absent. Skip for
  simple local edits, docs/config tweaks, or `plexer-health`.
---

# Plexer (`/plexer`)

If hooks fail, use the CLI or MCP, warn once and list unverified checks before finishing. Inspect local wiring with `plexer setup --check`.

- **Locate & Inspect:** `plexer ask "<q>"`, `plexer grep "<pat>" [--in <dirs...>] [-C <n>]`, `plexer skeleton <files...>` (symbol outline), `plexer read <file:sym|Lx-Ly ...> [--fold|--skeleton|--full]`, `plexer pack <file:sym | --for-bug <symptom> | --for-edit <target> | --query <q>> [--budget <bytes>]` (one-shot body+contracts+callers+tests+history bundle), `plexer map [dir]` (aliases: `tree`, `ls`, `files`), `plexer status`.
- **Trace, Verify & Diagnostics:** `plexer callers <sym> [--links] [--lsp] [--limit <n>]`, `plexer trace <sym|file> [--up|--down] [--depth <n>]` (bidirectional entrypoints -> target -> sinks/artifacts), `plexer blast [--diff [base] | --file <path>] [--lsp]` (with `WILL BREAK`/`LIKELY`/`MAY` tiers), `plexer diff`, `plexer test [targets...]`, `plexer diag [file]` (warm LSP / incremental type-checker diagnostics).
- **Batch & Refactor:** `plexer batch "<cmd1> ;; <cmd2>"` (also accepts bare `file:Lx-Ly` / `file:sym`, `cmd:arg` shorthands, `--files`, stdin/heredoc, or declarative JSON DAG steps with `id`/`after`/`on`/`$id.top`), `plexer edit <file:sym|Lx-Ly> [--insert-before|--insert-after|--delete|--lsp|--strict-lsp|--test|--rollback-on-fail]` (alias: `patch`), `plexer rename <file:sym> <new> [--lsp] [--test] [--rollback-on-fail] [--dry-run]`, `plexer move <src> <dst> [--test] [--dry-run]`, `plexer refactor <change-signature|extract|prune-dead|split-file> ... [--apply --test --rollback-on-fail]`.
- Output is already bounded (skip `| head`/`| tail`). `view`, `callees`, and `impact` remain accepted aliases.
