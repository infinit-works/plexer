/**
 * What an agent is told. With hooks, Plexer speaks first, so there is less to say. Every host's file is built from
 * this.
 */
export function canonicalCoreRules({ hooks = false } = {}) {
    const start = hooks
        ? "- **Find:** Lines `[plexer]` already showed are current; do not read them again. Else"
        : "- **Find:** Run";
    const verify = hooks
        ? "- **Verify:** Fix `[plexer]` breaks; `plexer test [file]`; `plexer exec -- <cmd>` for `git log|show|diff`, `cargo clippy|check`, `tsc`."
        : "- **Verify:** Run `plexer blast --diff`, `plexer test [file]`, or `plexer exec -- <cmd>` for `git log|show|diff`, `cargo clippy|check`, `tsc`.";
    return [
        `${start} \`plexer explore "<question or symbols>"\`. Skip it for one known file, docs and settings.`,
        '- **Batch:** Replace serial reads & `rg`/`git grep` in one call: `plexer batch "read a --fold" "read b --skeleton" "callers fn" "grep pat"`.',
        "- **Edit:** `plexer callers <symbol>`; `plexer rename|move|patch` (`--dry-run`); `plexer refactor change-signature --apply`.",
        verify,
        "- Skip `SKILL.md` unless refactoring; on error use normal tools.",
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
