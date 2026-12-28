---
description: How to use Plexer, a map of this code
---
# Plexer

- **Find:** Lines `[plexer]` already showed are current; do not read them again. For more/flow, run `plexer explore "<question or symbols>"`. Skip it for one known file, docs and settings.
- **Batch:** Replace serial reads in one call: `plexer batch "read a.js --fold --focus sym" "read b.js --skeleton" "callers fn" "grep pat"`.
- **Edit:** `plexer callers <symbol>`; `plexer rename|move|patch` (`--dry-run`); `plexer refactor change-signature ... --apply`.
- **Verify:** Fix `[plexer]` breaks; run `plexer test [files] [-- <flags>]` or `plexer exec -- <cmd>` (compact).
- Skip `SKILL.md` unless refactoring; on failure use normal tools.
