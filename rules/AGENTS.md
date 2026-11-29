# Plexer Code Graph Rules

Use Turn-0 `[plexer]` context first instead of shell searches or paging. Skip `plexer/SKILL.md` daily; load `plexer-health` only for `plexer health`.

- **0-tool answers:** Cite Turn-0 `<n>:` spans and `call sites` (`file:Lx-Ly`) with 0 calls when sufficient.
- **Edit-first:** Edit localized `(named in prompt)` and `<n>:` spans directly without re-reading; skip `[seen: ...]`. Run 1 narrow check and stop.
- **Batch:** Check `likely co-edits / tests` and `// other symbols`. Parallelize reads (`plexer read` for compact spans/symbols) and edits.
- **Orchestrator / plan:** Answer Q&A in 0 calls; in plan mode never call `write_file`—localize once, keep `exit_plan_mode` concise (`file:Lx-Ly` + edit bullets), then batch edits in 1 parallel turn.
- **CLI:** `plexer read <file:sym|Lx-Ly ...>`, `ask "<q>" [--in dir]`, `callers|callees <syms...> [-d 2|all]`, `impact <syms...>`, `blast [--base ref]`, `skeleton <files...>`, `grep "<pat>" [--in dir] [-F] [-i]`, `map`.
