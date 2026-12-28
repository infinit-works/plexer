---
description: How to use Plexer, a map of this code
---
# Plexer

- **Find:** Lines `[plexer]` already showed are current; do not read them again. For more, run `plexer explore "<question or symbols>"`. Skip it for one known file, docs and settings.
- **Batch:** Combine reads/searches in one call: `plexer batch "read a.js:run" "grep pat"`.
- **Shared code:** `plexer callers <symbol>` lists uses.
- **Multi-file:** `plexer rename`, `plexer move` (`--dry-run` previews), or `plexer refactor change-signature … --apply`.
- **Verify:** Fix any broken use `[plexer]` flags, then run `plexer test` or project tests once.
- On failure, use normal tools and note what is unchecked.
