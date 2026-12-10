import { join } from 'node:path';
import { hooksShim } from '../claude/shim-template.js';
import { claudeDistDir, packageRootDir } from '../util/claude-paths.js';
import { buildPortableRunnerProbe, formatPlexerHookCommand, isPlexerEntry, updateJsonConfig, writeOwned } from '../util/config-write.js';
import { dirExists } from '../util/fs.js';

export { buildPortableRunnerProbe };

const HOOK_RUNNER = join(packageRootDir(), 'bin', 'plexer-hook-run.sh');
const GEMINI_PROJECT_EXPR = '${GEMINI_PROJECT_DIR:-.}';
const CURSOR_PROJECT_EXPR = '${CURSOR_PROJECT_DIR:-.}';

const shellQuote = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;

export function formatFastHostHookCommand(shimPath, sub, opts = {}) {
    const { portable = false, projectDirExpr = '.' } = opts;
    if (portable) {
        const fallback = formatPlexerHookCommand(shimPath, sub);
        if (process.platform === 'win32') return fallback;
        const argSuffix = sub ? ` ${shellQuote(sub)}` : '';
        return `${buildPortableRunnerProbe(projectDirExpr)}; if [ -n "$_r" ]; then exec sh "$_r" "${shimPath}"${argSuffix}; fi; ${fallback}`;
    }
    if (process.platform === 'win32') return `node "${String(shimPath).replace(/"/g, '\\"')}"${sub ? ` ${sub}` : ''}`;
    const qShim = shellQuote(shimPath);
    const qArg = sub ? ` ${shellQuote(sub)}` : '';
    const qRunner = shellQuote(HOOK_RUNNER);
    const fallback = `_n="\${AGENT_HOOK_NODE:-node}"; "$_n" ${qShim}${qArg}; _rc=$?; if [ "$_rc" -eq 126 ] || [ "$_rc" -eq 127 ]; then echo "[plexer-hook] warning: node failed to launch (exit $_rc); failing open" >&2; printf '%s\\n' '{}'; exit 0; fi; exit "$_rc"`;
    return `if [ -f ${qRunner} ]; then exec sh ${qRunner} ${qShim}${qArg}; fi; ${fallback}`;
}

function upsertGroupedHookEvents(id, path, entries, buildEntry, initRoot) {
    return updateJsonConfig(id, path, (root) => {
        if (initRoot) initRoot(root);
        const hooks = (root.hooks ??= {});
        if (typeof hooks !== 'object' || hooks === null || Array.isArray(hooks)) return 'unparseable';
        const byEvent = new Map();
        for (const d of entries) {
            if (!byEvent.has(d.event)) byEvent.set(d.event, []);
            byEvent.get(d.event).push(d);
        }
        for (const [event, group] of byEvent) {
            if (hooks[event] !== undefined && !Array.isArray(hooks[event])) return 'unparseable';
            const prior = Array.isArray(hooks[event]) ? hooks[event] : [];
            hooks[event] = [...prior.filter((e) => !isPlexerEntry(e)), ...group.map(buildEntry)];
        }
    });
}

const GEMINI_HOOK_DEFS = [
    { event: 'BeforeAgent', matcher: '*', name: 'plexer-before-agent', sub: 'gemini-before-agent', timeout: 15000 },
    { event: 'BeforeTool', matcher: 'read_file|run_shell_command|grep_search|glob', name: 'plexer-before-tool', sub: 'gemini-before-tool', timeout: 8000 },
    { event: 'AfterTool', matcher: 'read_file|write_file|replace|run_shell_command|ExitPlanMode', name: 'plexer-after-tool', sub: 'gemini-after-tool', timeout: 8000 },
];

const CURSOR_HOOK_DEFS = [
    { event: 'beforeSubmitPrompt', sub: 'cursor-before-submit', timeout: 15 },
    { event: 'afterFileEdit', sub: 'cursor-after-file-edit', timeout: 10 },
];

const CODEX_HOOK_DEFS = [
    { event: 'SessionStart', matcher: 'startup|resume|compact', sub: 'session-start', timeout: 10 },
    { event: 'UserPromptSubmit', sub: 'prompt', timeout: 15 },
    { event: 'PreToolUse', matcher: 'Read|Bash|Grep|Glob|shell', sub: 'pre-tool-use', timeout: 8 },
    { event: 'PostToolUse', matcher: 'apply_patch|Write|Edit|MultiEdit', sub: 'post-edit', timeout: 10 },
    { event: 'PostToolUse', matcher: 'Read|ExitPlanMode|Bash|shell', sub: 'post-tool-use', timeout: 8 },
    { event: 'PreCompact', sub: 'pre-compact', timeout: 5 },
    { event: 'Stop', sub: 'stop', timeout: 10 },
];

const hookTarget = (hostId, scope, id, path, what) => ({ hostId, scope, kind: 'hook', id, path, what });

export function hookTargets(home) {
    const base = join(home, '.codex');
    if (!dirExists(base)) return [];
    return [
        hookTarget('agents', 'global', 'codex-hook-shim', join(base, 'hooks', 'plexer', 'plexer-hooks.cjs'), 'post-edit hook shim'),
        hookTarget('agents', 'global', 'codex-hooks', join(base, 'hooks.json'), 'SessionStart / UserPromptSubmit / PostToolUse / Stop'),
    ];
}

export function installCodexHooks(home) {
    const targets = hookTargets(home);
    if (targets.length === 0) return [];
    const shimPath = targets[0].path;
    return [
        writeOwned('codex-hook-shim', shimPath, hooksShim(claudeDistDir()), 0o755),
        upsertGroupedHookEvents('codex-hooks', targets[1].path, CODEX_HOOK_DEFS, (d) => {
            const handler = { type: 'command', command: formatFastHostHookCommand(shimPath, d.sub), timeout: d.timeout };
            return d.matcher ? { matcher: d.matcher, hooks: [handler] } : { hooks: [handler] };
        }),
    ];
}

export function geminiHookTargets({ home, repo } = {}) {
    return [
        ...(home ? [
            hookTarget('gemini', 'global', 'gemini-hook-shim-global', join(home, '.gemini', 'hooks', 'plexer', 'plexer-hooks.cjs'), 'global Gemini hook shim'),
            hookTarget('gemini', 'global', 'gemini-hooks-global', join(home, '.gemini', 'settings.json'), 'global Gemini CLI hook entries'),
        ] : []),
        ...(repo ? [
            hookTarget('gemini', 'repo', 'gemini-hook-shim', join(repo, '.gemini', 'helpers', 'plexer-hooks.cjs'), 'repo Gemini hook shim'),
            hookTarget('gemini', 'repo', 'gemini-hooks', join(repo, '.gemini', 'settings.json'), 'repo Gemini CLI hook entries'),
        ] : []),
    ];
}

export function installGeminiHooks({ home, repo } = {}) {
    const shimBody = hooksShim(claudeDistDir());
    const pairs = [
        home && { shim: join(home, '.gemini', 'hooks', 'plexer', 'plexer-hooks.cjs'), cfg: join(home, '.gemini', 'settings.json'), sfx: '-global', portable: false },
        repo && { shim: join(repo, '.gemini', 'helpers', 'plexer-hooks.cjs'), shimExpr: `${GEMINI_PROJECT_EXPR}/.gemini/helpers/plexer-hooks.cjs`, cfg: join(repo, '.gemini', 'settings.json'), sfx: '', portable: true, projectDirExpr: GEMINI_PROJECT_EXPR },
    ].filter(Boolean);
    return pairs.flatMap((pair) => [
        writeOwned(`gemini-hook-shim${pair.sfx}`, pair.shim, shimBody, 0o755),
        upsertGroupedHookEvents(`gemini-hooks${pair.sfx}`, pair.cfg, GEMINI_HOOK_DEFS, (d) => ({
            matcher: d.matcher,
            hooks: [{
                name: d.name,
                type: 'command',
                command: pair.portable
                    ? formatFastHostHookCommand(pair.shimExpr, d.sub, { portable: true, projectDirExpr: pair.projectDirExpr })
                    : formatFastHostHookCommand(pair.shim, d.sub),
                timeout: d.timeout,
            }],
        })),
    ]);
}

export function cursorHookTargets(repo) {
    if (!repo) return [];
    return [
        hookTarget('cursor', 'repo', 'cursor-hook-shim', join(repo, '.cursor', 'helpers', 'plexer-hooks.cjs'), 'Cursor hook shim'),
        hookTarget('cursor', 'repo', 'cursor-hooks', join(repo, '.cursor', 'hooks.json'), 'Cursor hook entries'),
    ];
}

export function installCursorHooks(repo) {
    if (!repo) return [];
    const shimPath = join(repo, '.cursor', 'helpers', 'plexer-hooks.cjs');
    const shimExpr = `${CURSOR_PROJECT_EXPR}/.cursor/helpers/plexer-hooks.cjs`;
    return [
        writeOwned('cursor-hook-shim', shimPath, hooksShim(claudeDistDir()), 0o755),
        upsertGroupedHookEvents('cursor-hooks', join(repo, '.cursor', 'hooks.json'), CURSOR_HOOK_DEFS,
            (d) => ({ command: formatFastHostHookCommand(shimExpr, d.sub, { portable: true, projectDirExpr: CURSOR_PROJECT_EXPR }), timeout: d.timeout }),
            (root) => { if (root.version === undefined) root.version = 1; }),
    ];
}
