/**
 * What an agent is told. With hooks, Plexer speaks first, so there is less to say. Every host's file is built from
 * this.
 */
export function canonicalCoreRules({ hooks = false } = {}) {
    const start = hooks
        ? "- **Find code:** Lines that `[plexer]` already showed are current, so do not read them again. For more, run"
        : "- **Find code:** Run";
    const afterEdit = hooks
        ? "- **After editing:** When `[plexer]` names a broken use, fix it. Then run `plexer test`, or the project's own tests, once."
        : "- **After editing:** `plexer blast --diff` shows what broke and who uses it. Then run `plexer test`, or the project's own tests, once.";
    return [
        `${start} \`plexer explore "<question or symbols>"\`. Skip it for one known file, docs and settings.`,
        '- **Read:** Put several reads and searches in one call: `plexer batch "read a.js:run" "grep pattern"`.',
        "- **Before changing shared code:** `plexer callers <symbol>` lists its uses.",
        "- **Change many files:** `plexer rename`, `plexer move`, or `plexer refactor change-signature … --apply`. Without `--apply`, refactor only shows the change; for the others, `--dry-run` does.",
        afterEdit,
        "- If a command fails, use your normal tools and say what is unchecked.",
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
