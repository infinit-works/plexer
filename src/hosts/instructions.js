/**
 * What an agent is told. With hooks, Plexer speaks first, so there is less to say. Every host's file is built from
 * this.
 */
export function canonicalCoreRules({ hooks = false } = {}) {
    const start = hooks
        ? "- **Find:** Lines `[plexer]` already showed are current; do not read them again. For more/source, run"
        : "- **Find:** Run";
    const verify = hooks
        ? "- **Verify:** Fix `[plexer]` breaks; run `plexer test [files] [-- <flags>]` (coupled) or `plexer exec -- <cmd>` (compact output)."
        : "- **Verify:** Run `plexer blast --diff`, `plexer test [files] [-- <flags>]` (coupled), or `plexer exec -- <cmd>` (compact output).";
    return [
        `${start} \`plexer explore "<question or symbols>"\`. Skip it for one known file, docs and settings.`,
        '- **Batch:** Combine in one call: `plexer batch "read a.js --fold --focus sym" "read b.js --skeleton" "grep pat"`.',
        "- **Edits:** `plexer callers <symbol>`; `plexer rename|move|patch` (`--dry-run`); `plexer refactor change-signature ... --apply`.",
        verify,
        "- Skip `SKILL.md` for routine work; on failure use normal tools.",
    ].join("\n");
}

export const instructionBody = (opts = {}) =>
    [
        "## Plexer",
        "",
        canonicalCoreRules(opts),
        "- Over MCP, `plexer_batch` reads/runs and `plexer_edit` patches, renames, moves, or refactors.",
    ].join("\n");

/** What `rules/AGENTS.md` has to say. Tests compare the two. */
export const antigravityPluginRules = () =>
    [
        "---",
        "description: How to use Plexer, a map of this code",
        "---",
        "# Plexer",
        "",
        canonicalCoreRules({ hooks: true }),
    ].join("\n");

export const cursorRule = () =>
    `---\ndescription: How to use Plexer, a map of this code\nalwaysApply: true\n---\n${instructionBody()}\n`;
export const kiroSteering = () => `---\ninclusion: always\n---\n${instructionBody({ hooks: false })}\n`;
export const windsurfRule = () => `${instructionBody({ hooks: false })}\n`;
