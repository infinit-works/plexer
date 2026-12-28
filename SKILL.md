---
name: plexer
description: >-
  Maps this repository with `plexer explore` (source, callers, call paths, and
  impact in one call). Load first, before grepping or reading files, when a task
  does not name the target file, for how/where/caller/impact questions, /plexer,
  or multi-file renames, moves, and signature changes. Skip for one known file,
  docs, config, git, commands, and health audits (`plexer-health`).
---

# Plexer (`/plexer`)

Start with one call:

```bash
plexer explore "how does an upload get retried when storage fails"   # flow + source
plexer explore "handleUpload writeBlob"                              # call path between symbols
plexer explore "src/upload/store.js:storeWithRetry"                  # symbol body, callers, tests, impact
```

Printed line-numbered source is current; treat those lines as read and edit from them. Use `plexer read` for listed further places, or refine the query with a shown symbol name.

## Commands

- **Search text:** `plexer grep "<pattern>" --in src` groups hits by enclosing symbol (use `rg` for docs/logs/config).
- **Read spans:** `plexer read a.js:parseRow b.js:L10-L40` reads multiple symbols or ranges at once.
- **Check callers:** `plexer callers <symbol>` before changing shared code.
- **Multi-file edits:** `plexer rename <file:symbol> <new>`, `plexer move <src> <dst>` (write immediately; `--dry-run` previews), or `plexer refactor change-signature` (preview only until `--apply`). Add `--test` to run reached tests.
- **After editing:** `plexer blast --diff` reports breaks, callers, and linked docs/config. `plexer test` runs reached tests.
- **Combine lookups:** `plexer batch "read a.js:L1-L40" "callers parseRow"`. Run `plexer <cmd> --help` for options.

## Limits & fallback

Static graph only: reflection, macros, and string lookups may be missing, so grep before breaking changes. If a command fails or `plexer/` is missing, fall back to normal tools and say so once (`plexer build` indexes; `plexer setup --check` diagnoses setup).
