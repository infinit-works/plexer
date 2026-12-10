import { buildPortableRunnerProbe, formatPlexerHookCommand, isPlexerEntry } from '../util/config-write.js';

const SL_CMD = formatPlexerHookCommand('${CLAUDE_PROJECT_DIR:-.}/.claude/helpers/plexer-statusline.cjs', '', { fallbackJson: '' });
const FOOTER = 'plexer/[\\w./-]+\\.md';
const ALLOW_ENTRIES = ['Bash(plexer:*)', 'Bash(npx plexer:*)', 'Bash(npx @plexer/cli:*)'];
const REPO_HELPERS = '${CLAUDE_PROJECT_DIR:-.}/.claude/helpers';
const RUNNER_PROBE = buildPortableRunnerProbe('${CLAUDE_PROJECT_DIR:-.}');

function hookCmd(arg, helpers = REPO_HELPERS) {
    const shimExpr = `${helpers}/plexer-hooks.cjs`;
    const fallback = formatPlexerHookCommand(shimExpr, arg);
    if (process.platform === 'win32') return fallback;
    return `${RUNNER_PROBE}; if [ -n "$_r" ]; then exec sh "$_r" "${shimExpr}"${arg ? ` ${arg}` : ''}; fi; ${fallback}`;
}

const HOOK_SPECS = [
    ['PreToolUse', 'Read|Bash|Grep|Glob', 'pre-tool-use', 8],
    ['PostToolUse', 'Write|Edit|MultiEdit', 'post-edit', 10],
    ['PostToolUse', 'Read|ExitPlanMode|Bash', 'post-tool-use', 8],
    ['UserPromptSubmit', null, 'prompt', 15],
    ['SessionStart', 'startup|resume|compact', 'session-start', 8],
    ['PreCompact', null, 'pre-compact', 5],
    ['Stop', null, 'stop', 8],
];

function plexerBlocks(helpers) {
    const out = {};
    for (const [event, matcher, arg, timeout] of HOOK_SPECS) {
        const block = { hooks: [{ type: 'command', command: hookCmd(arg, helpers), timeout }] };
        if (matcher) block.matcher = matcher;
        (out[event] ??= []).push(block);
    }
    return out;
}

export const isPlexerAllowEntry = (entry) => /^Bash\((?:plexer|npx (?:plexer|@plexer\/cli))(?::|\))/.test(String(entry));
export const isPlexerFooterRegex = (re) => String(re).includes('plexer/');
export const isPlexerStatusline = (value) => Boolean(value && typeof value === 'object' && typeof value.command === 'string' && value.command.includes('plexer-statusline.cjs'));

export function statuslineWanted(opts = {}) {
    const v = process.env.PLEXER_NO_STATUSLINE;
    const envOff = v !== undefined && v !== '' && v !== '0' && v !== 'false';
    return opts.statusline !== false && !envOff;
}

function applyStatusline(merged, key, warnings, wanted, foreignWarning) {
    const current = merged[key];
    const ours = isPlexerStatusline(current);
    if (!current || ours) {
        if (wanted) merged[key] = { type: 'command', command: SL_CMD };
        else delete merged[key];
    } else {
        warnings.push(foreignWarning);
    }
}

export function mergePlexerSettings(existing, opts = {}) {
    const { merged } = opts.hooks === false ? { merged: { ...(existing ?? {}) } } : mergePlexerHooks(existing);
    const warnings = [];
    const wanted = statuslineWanted(opts);
    applyStatusline(merged, 'statusLine', warnings, wanted, 'Existing statusLine left untouched (a session allows only one). To use Plexer, point it at .claude/helpers/plexer-statusline.cjs.');
    applyStatusline(merged, 'subagentStatusLine', warnings, wanted, 'Existing subagentStatusLine left untouched.');
    const priorFooter = Array.isArray(merged.footerLinksRegexes) ? merged.footerLinksRegexes : [];
    merged.footerLinksRegexes = [...priorFooter.filter((r) => !isPlexerFooterRegex(r)), FOOTER];
    merged.permissions = { ...(merged.permissions ?? {}) };
    const priorAllow = Array.isArray(merged.permissions.allow) ? merged.permissions.allow : [];
    merged.permissions.allow = [...priorAllow.filter((e) => !isPlexerAllowEntry(e)), ...ALLOW_ENTRIES];
    return { merged, warnings };
}

export function mergePlexerHooks(existing, helpers) {
    const merged = { ...(existing ?? {}), hooks: { ...(existing?.hooks ?? {}) } };
    for (const [event, blocks] of Object.entries(plexerBlocks(helpers))) {
        const prior = Array.isArray(merged.hooks[event]) ? merged.hooks[event] : [];
        merged.hooks[event] = [...prior.filter((e) => !isPlexerEntry(e)), ...blocks];
    }
    return { merged };
}
