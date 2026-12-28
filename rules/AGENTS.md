---
description: How to use Plexer, a map of this code
---
# Plexer

- **Find:** Lines `[plexer]` already showed are current; do not read them again. For more/source, run `plexer explore "<question or symbols>"`. Skip it for one known file, docs and settings.
- **Batch:** Combine in one call: `plexer batch "read a.js --fold --focus sym" "read b.js --skeleton" "grep pat"`.
- **Edits:** `plexer callers <symbol>`; `plexer rename|move|patch` (`--dry-run`); `plexer refactor change-signature ... --apply`.
- **Verify:** Fix `[plexer]` breaks; run `plexer test [files] [-- <flags>]` (coupled) or `plexer exec -- <cmd>` (compact output).
- Skip `SKILL.md` for routine work; on failure use normal tools.
