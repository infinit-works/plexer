/**
 * What an agent is told. With hooks, Plexer speaks first, so there is less to say. Every host's file is built from
 * this.
 */
export function canonicalCoreRules({ hooks = false } = {}) {
    const start = hooks
        ? "- **Find:** Lines `[plexer]` already showed are current; do not read them again. For more, run"
        : "- **Find:** Run";
    const afterEdit = hooks
        ? "- **Verify:** Fix any broken use `[plexer]` flags, then run `plexer test` or project tests once."
        : "- **Verify:** Run `plexer blast --diff` for impact, then `plexer test` or project tests once.";
    return [
        `${start} \`plexer explore "<question or symbols>"\`. Skip it for one known file, docs and settings.`,
        '- **Batch:** Combine reads/searches in one call: `plexer batch "read a.js:run" "grep pat"`.',
        "- **Shared code:** `plexer callers <symbol>` lists uses.",
        "- **Multi-file:** `plexer rename`, `plexer move` (`--dry-run` previews), or `plexer refactor change-signature … --apply`.",
        afterEdit,
        "- On failure, use normal tools and note what is unchecked.",
    ].join("\n");
}

export const instructionBody = (opts = {}) =>
    [
        "## Plexer",
        "",
        canonicalCoreRules(opts),
        "- Over MCP, `plexer_batch` reads and `plexer_edit` patches, renames or moves.",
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
