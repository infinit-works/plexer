export function canonicalCoreRules({ hooks = false } = {}) {
    if (hooks) {
        return [
            'Use Turn-0 `[plexer]` context first (skip `plexer/SKILL.md`; `plexer-health` only for `plexer health`).',
            '',
            '- **0-tool & Edit-first:** Cite Turn-0 spans/`call sites` with 0 calls if answered; trust `(complete)` spans, skip `[seen:]` re-reads.',
            '- **Find & Read:** Use `plexer grep`/`skeleton` -> one `plexer batch` or `read <file:sym|Lx-Ly>`; `plexer pack <sym>` or `plexer pack --for-bug "<symptom>"`.',
            '- **Trace & After Edits:** Check `[plexer]` impact/drift first; run `plexer blast --diff`, `plexer test`, `diag`, or `health` only when needed.',
            '- **Refactors:** Use `plexer rename`/`move`/`refactor ... --apply` for `>=3` files; edit 1-2 directly.',
        ].join('\n');
    }
    return [
        '- **Find & Read:** On indexed code, use `plexer grep`/`skeleton` -> one `plexer batch` (JSON DAGs ok) or `read <file:sym|Lx-Ly>` over raw `grep`/`rg`/`sed` or full `read_file`; use `plexer pack <sym>` or `plexer pack --for-bug "<symptom>"` for symbol+caller+test context (raw `grep` for unindexed docs/configs/logs).',
        '- **Trace & After Edits:** Run `plexer blast --diff` / `callers <sym>` / `trace <sym> [--depth <n>]`; run `plexer test`, `plexer diag [file]` (warm LSP), and `plexer health check` on non-trivial diffs.',
        '- **Refactors:** Use `plexer rename`/`move`/`refactor <change-signature|extract|prune-dead|split-file>` for `>=3` files; edit directly for 1-2.',
    ].join('\n');
}

export const instructionBody = (opts = {}) => [
    '## Plexer Code Graph Rules',
    '',
    canonicalCoreRules(opts),
    '- **CLI / MCP:** `plexer pack|read|ask|grep|callers|trace|blast|diff|test|diag|batch|edit|patch|rename|move|refactor|map|status|health` (MCP: `plexer_batch`, `plexer_edit`).',
].join('\n');

export const antigravityPluginRules = () => [
    '---',
    'description: Plexer code-graph rules',
    '---',
    '# Plexer Code Graph Rules',
    '',
    canonicalCoreRules({ hooks: true }),
    '- **Plan mode:** Never `write_file`; cite `file:Lx-Ly` in `exit_plan_mode`.',
].join('\n');

export const cursorRule = () => `---\ndescription: Use the Plexer context graph in plexer/ before exploring source\nalwaysApply: true\n---\n${instructionBody()}\n`;
export const kiroSteering = () => `---\ninclusion: always\n---\n${instructionBody({ hooks: false })}\n`;
export const windsurfRule = () => `${instructionBody({ hooks: false })}\n`;
