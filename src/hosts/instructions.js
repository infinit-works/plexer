export function canonicalCoreRules({ hooks = false } = {}) {
    if (hooks) {
        return [
            "Use Turn-0 `[plexer]` context first; never reread unchanged spans already shown.",
            "",
            '- **Find & Read** Read trivial single-file, doc, or config edits directly (skip plexer). To learn how code works or connects, run `plexer explore "<question or symbols>"` once. Group known reads/greps into ONE `plexer batch "read f:L1-L40" "grep pat"`, and use `plexer grep` instead of serial greps.',
            "- **Trace & After Edits** Batch edits in one turn; act on `[plexer]` post-edit notices (`plexer blast --diff` only for gaps), run targeted tests (`plexer test` or repo test cmd) once, then stop.",
            "- **Refactors & Health** Apply `plexer rename`/`move` (`--test` to verify; `--dry-run` only if ambiguous) or `patch --batch` directly for 4+ file updates. Use `plexer health` (`fix --apply`, `check`) for audits. If CLI fails, use MCP/local tools and report unchecked work.",
        ].join("\n");
    }
    return [
        '- **Find & Read:** Read trivial single-file, doc, or config edits directly (skip plexer). To learn how code works or connects, run `plexer explore "<question or symbols>"` once. Combine known reads/greps into ONE `plexer batch` (JSON DAGs supported), and use `plexer grep` instead of serial greps.',
        "- **Trace & After Edits** For contract changes, check affected callers and linked files with `plexer blast --diff` or `plexer callers <symbol>`. Run the relevant check once with `plexer test` or `plexer diag [file]`.",
        "- **Refactors** Preview multi-file changes with `plexer rename`, `move` or `refactor <change-signature|extract|prune-dead|split-file>` and `--dry-run`.",
    ].join("\n");
}

export const instructionBody = (opts = {}) =>
    [
        "## Plexer Code Graph Rules",
        "",
        canonicalCoreRules(opts),
        "- In MCP, use `plexer_batch` for reads and `plexer_edit` to patch, rename or move.",
        ...(!opts.hooks
            ? [
                  "- If automatic checks fail to run, use the CLI or MCP, warn once and list unverified checks before finishing.",
              ]
            : []),
    ].join("\n");

/** What `rules/AGENTS.md` has to say. Tests compare the two. */
export const antigravityPluginRules = () =>
    [
        "---",
        "description: Plexer code-graph rules",
        "---",
        "# Plexer Code Graph Rules",
        "",
        canonicalCoreRules({ hooks: true }),
    ].join("\n");

export const cursorRule = () =>
    `---\ndescription: Use the Plexer context graph in plexer/ before exploring source\nalwaysApply: true\n---\n${instructionBody()}\n`;
export const kiroSteering = () => `---\ninclusion: always\n---\n${instructionBody({ hooks: false })}\n`;
export const windsurfRule = () => `${instructionBody({ hooks: false })}\n`;
