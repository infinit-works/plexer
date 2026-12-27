---
description: How to use Plexer, a map of this code
---
# Plexer

- **Find code:** Lines that `[plexer]` already showed are current, so do not read them again. For more, run `plexer explore "<question or symbols>"`. Skip it for one known file, docs and settings.
- **Read:** Put several reads and searches in one call: `plexer batch "read a.js:run" "grep pattern"`.
- **Before changing shared code:** `plexer callers <symbol>` lists its uses.
- **Change many files:** `plexer rename`, `plexer move`, or `plexer refactor change-signature … --apply`. Without `--apply`, refactor only shows the change; for the others, `--dry-run` does.
- **After editing:** When `[plexer]` names a broken use, fix it. Then run `plexer test`, or the project's own tests, once.
- If a command fails, use your normal tools and say what is unchecked.
