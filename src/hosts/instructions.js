/**
 * Canonical Plexer instruction blocks rendered into each host's native format.
 * Update shared behavioral rules in `canonicalCoreRules()` so every host stays
 * synchronized without leaking host-specific tool names.
 */
export function canonicalCoreRules() {
    return [
        'Use Turn-0 `[plexer]` first (skip `plexer/SKILL.md`; `plexer-health` only for `plexer health`).',
        '',
        '- **0-tool answers:** Cite `<n>:` spans & `call sites` (`file:Lx-Ly`) when sufficient.',
        '- **Edit-first (no re-reads):** Trust `(complete)`/`(named in prompt)` spans; skip `[seen: ...]`. 1 narrow check.',
        '- **Batch & Edit:** Check `likely co-edits` / `coupled` & `// other symbols`; `plexer batch` (ask|read|view|callers|callees|grep|skeleton|map|patch|rename).',
    ].join('\n');
}

export function instructionBody() {
    return [
        '## Plexer Code Graph Rules',
        '',
        canonicalCoreRules(),
        '- **CLI / MCP:** `plexer view`, `plexer read|batch|patch|rename|ask|callers|callees|impact|blast|skeleton|grep|map|dossier` (MCP: `plexer_batch`, `plexer_edit`).',
    ].join('\n');
}

export function antigravityPluginRules() {
    return [
        '# Plexer Code Graph Rules',
        '',
        canonicalCoreRules(),
        '- **Plan mode:** Never `write_file`; cite `file:Lx-Ly` in `exit_plan_mode`, then batch edits.',
    ].join('\n');
}

export function cursorRule() {
    return `---
description: Use the Plexer context graph in plexer/ before exploring source
alwaysApply: true
---
${instructionBody()}
`;
}
export function kiroSteering() {
    return `---
inclusion: always
---
${instructionBody()}
`;
}
export function windsurfRule() {
    return `${instructionBody()}
`;
}
