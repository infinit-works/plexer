---
description: How to use Plexer, a map of this code
---
# Plexer

- **Find:** Lines `[plexer]` already showed are current; do not read them again. Else `plexer explore "<question or symbols>"`. Skip it for one known file, docs and settings.
- **Batch:** Replace serial reads & `rg`/`git grep` in one call: `plexer batch "read a --fold" "read b --skeleton" "callers fn" "grep pat"`.
- **Edit:** `plexer callers <symbol>`; `plexer rename|move|patch` (`--dry-run`); `plexer refactor change-signature --apply`.
- **Verify:** Fix `[plexer]` breaks; `plexer test [file]`; `plexer exec -- <cmd>` for `git log|show|diff`, `cargo clippy|check`, `tsc`.
- Skip `SKILL.md` unless refactoring; on error use normal tools.
