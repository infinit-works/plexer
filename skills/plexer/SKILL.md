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

Start with one call when Turn-0 did not print source:

```bash
plexer explore "how does an upload get retried when storage fails"  # flow + source
plexer explore "handleUpload writeBlob"                             # call path
plexer explore "src/upload/store.js:storeWithRetry"                 # symbol + callers + tests
```

Printed lines are current; treat them as read. Repeated session `plexer read` calls emit a 1-line seen stub when unchanged or a delta after edits (`--full` prints verbatim).

## Commands

- **Batch:** `plexer batch "read a.js --fold --focus sym" "read b.js --skeleton" "grep pat"` combines folded reads, skeletons, searches, and callers in one call.
- **Read:** `plexer read a.js:run b.js:L10-L40` (`--fold --focus <sym>` folds siblings; `--skeleton <file|dir>` prints signatures).
- **Search:** `plexer grep "<pattern>" --in src` groups hits by symbol (`rg` for docs/logs/config).
- **Callers:** `plexer callers <symbol>` before changing shared code.
- **Edits:** `plexer patch <target> --body ...` (`--batch <json>`), `plexer rename <file:sym> <new>`, `plexer move <src> <dst>` (`--dry-run`), `plexer refactor change-signature` (`--apply`). Add `--test` for coupled tests.
- **Verify:** `plexer test [files] [-- <flags>]` (coupled tests, 1-line pass), `plexer exec -- <cmd>` (compresses test/git/build output, spills full log on failure), `plexer blast --diff`, `plexer diff`, `plexer diag`.

## Limits & fallback

Static graph only: grep before breaking changes. On failure or missing `plexer/`, use normal tools and say so once (`plexer build` indexes; `plexer setup --check` diagnoses setup).
