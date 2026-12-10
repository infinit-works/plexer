---
description: Plexer code-graph rules
---
# Plexer Code Graph Rules

Use Turn-0 `[plexer]` context first (skip `plexer/SKILL.md`; `plexer-health` only for `plexer health`).

- **0-tool & Edit-first:** Cite Turn-0 spans/`call sites` with 0 calls if answered; trust `(complete)` spans, skip `[seen:]` re-reads.
- **Find & Read:** Use `plexer grep`/`skeleton` -> one `plexer batch` or `read <file:sym|Lx-Ly>`; `plexer pack <sym>` or `plexer pack --for-bug "<symptom>"`.
- **Trace & After Edits:** Check `[plexer]` impact/drift first; run `plexer blast --diff`, `plexer test`, `diag`, or `health` only when needed.
- **Refactors:** Use `plexer rename`/`move`/`refactor ... --apply` for `>=3` files; edit 1-2 directly.
- **Plan mode:** Never `write_file`; cite `file:Lx-Ly` in `exit_plan_mode`.
