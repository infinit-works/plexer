---
description: Plexer code-graph rules
---
# Plexer Code Graph Rules

Use Turn-0 `[plexer]` context first; never reread unchanged spans already shown.

- **Find & Read** Read trivial single-file, doc, or config edits directly (skip plexer). To learn how code works or connects, run `plexer explore "<question or symbols>"` once. Group known reads/greps into ONE `plexer batch "read f:L1-L40" "grep pat"`, and use `plexer grep` or `plexer pack --for-bug "<symptom>"` instead of serial calls.
- **Trace & After Edits** Batch edits in one turn; act on `[plexer]` post-edit notices (`plexer blast --diff` only for gaps), run targeted tests (`plexer test` or repo test cmd) once, then stop.
- **Refactors & Health** Apply `plexer rename`/`move` (`--test` to verify; `--dry-run` only if ambiguous) or `patch --batch` directly for 4+ file updates. Use `plexer health` (`fix --apply`, `check`) for audits. If CLI fails, use MCP/local tools and report unchecked work.
