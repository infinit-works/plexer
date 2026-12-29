---
description: How to use Plexer, a map of this code
---
# Plexer

- **Find:** Lines `[plexer]` already showed are current; do not read them again. Else run `plexer explore "<question or symbols>"`. Skip it for one known file, docs and settings.
- **Batch:** Replace serial reads & `git grep`/`rg` (`plexer grep`) in one call: `plexer batch "read a --fold --focus sym" "read b --skeleton" "callers fn" "grep pat"`.
- **Edit:** `plexer callers <symbol>`; `plexer rename|move|patch` (`--dry-run`); `plexer refactor change-signature --apply`.
- **Verify:** Fix `[plexer]` breaks; run `plexer test [files] [-- <flags>]` or `plexer exec -- <cmd>` (compact).
- Skip `SKILL.md` unless refactoring; on error use normal tools.
