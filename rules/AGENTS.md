# Plexer Code Graph Rules

Use Turn-0 `[plexer]` first (skip `plexer/SKILL.md`; `plexer-health` only for `plexer health`).

- **0-tool answers:** Cite `<n>:` spans & `call sites` (`file:Lx-Ly`) when sufficient.
- **Edit-first (no re-reads):** Trust `(complete)`/`(named in prompt)` spans; skip `[seen: ...]`. 1 narrow check.
- **Batch & Edit:** Check `likely co-edits` / `coupled` & `// other symbols`; `plexer batch` (ask|read|view|callers|callees|grep|skeleton|map|patch|rename).
- **Plan mode:** Never `write_file`; cite `file:Lx-Ly` in `exit_plan_mode`, then batch edits.
