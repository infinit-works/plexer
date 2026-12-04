/**
 * MCP `plexer_health` dispatch and formatting (`src/mcp/health-tool.js`).
 */
import { truncateFenceSafeBytes } from '../util/truncate.js';
import { loadGraphCached } from '../context/graph-store.js';
import { contextDirFor } from '../context/node-file.js';

let healthModPromise;
const getHealthMods = () => (healthModPromise ??= Promise.all([
    import('../health/health.js'),
    import('../health/render.js'),
]));

const ALLOWED_MCP_HEALTH_ACTIONS = new Set([
    'status',
    'scan',
    'next',
    'backlog',
    'show',
    'tree',
    'detect',
    'prompt',
    'resolve',
    'suppress',
    'skip',
    'wontfix',
    'reopen',
    'autofix',
    'move',
    'review',
    'plan',
]);

const HEALTH_SUBACTION_MAP = {
    skip: { engineAction: 'plan', subAction: 'skip' },
    wontfix: { engineAction: 'plan', subAction: 'skip', permanent: true },
    reopen: { engineAction: 'plan', subAction: 'reopen' },
};

const HEALTH_MUTATING_ACTIONS = new Set([
    'resolve',
    'suppress',
    'skip',
    'wontfix',
    'reopen',
    'autofix',
    'move',
    'plan',
]);

const HEALTH_MUTATION_FORMAT_ACTIONS = new Set([
    'resolve',
    'skip',
    'wontfix',
    'reopen',
    'suppress',
]);

const HEALTH_JSON_TOOL_ACTIONS = new Set(['autofix', 'move', 'review', 'plan']);

const HEALTH_FAILED_STATUSES = new Set([
    'scan_gate_blocked',
    'attestation_invalid',
    'not_found',
    'confirm_required',
]);

const optStr = (v) => (typeof v === 'string' ? v : undefined);
const optNonEmptyStr = (v) => (typeof v === 'string' && v ? v : undefined);
const optNum = (v) => (typeof v === 'number' ? v : undefined);
const optBoolPair = (a, b) => a === true || b === true;

function capHealthText(text) {
    return truncateFenceSafeBytes(text, 16000, '\n… (truncated to MCP 8.8 KB cap)\n');
}

function formatShowHealthText(res) {
    if (res.view === 'concerns') {
        const lines = [`concerns (${res.count ?? 0}):`];
        for (const c of res.concerns ?? []) {
            lines.push(`- [${c.type ?? 'concern'}] ${c.file ?? ''} — ${c.summary ?? ''}`);
        }
        return `${lines.join('\n')}\n`;
    }
    if (res.view === 'dimension') {
        const d = res.dimension ?? {};
        const scoreStr = d.score !== null && d.score !== undefined ? `${d.score}%` : 'unassessed';
        const lines = [`plexer health show ${d.id ?? d.name ?? ''} (${scoreStr}, ${res.count ?? 0} issues):`];
        for (const iss of res.items ?? []) {
            lines.push(`- [${iss.tier}/${iss.severity}] ${iss.id} — ${iss.summary}`);
        }
        return `${lines.join('\n')}\n`;
    }
    const lines = [`plexer health show — ${res.count ?? 0} of ${res.total_matching ?? res.count ?? 0} issues:`];
    for (const iss of res.items ?? []) {
        lines.push(`- [${iss.tier}/${iss.severity}] ${iss.id} — ${iss.summary}`);
        if (iss.code_excerpt) {
            for (const line of String(iss.code_excerpt).split('\n')) {
                lines.push(`    ${line}`);
            }
        }
    }
    return `${lines.join('\n')}\n`;
}

function formatDetectHealthText(res) {
    const lines = [`plexer health detect (${res.detector ?? 'all'}) — ${res.count ?? 0} finding(s):`];
    for (const it of res.items ?? []) {
        lines.push(`- [${it.tier}/${it.severity}/${it.detector}] ${it.file}:${it.span} — ${it.summary}`);
    }
    return `${lines.join('\n')}\n`;
}

function formatMcpHealthMutationResult(rawAction, res, fmt) {
    if (HEALTH_FAILED_STATUSES.has(res.status)) {
        return { text: res.message || res.error || JSON.stringify(res), isError: true };
    }
    if (fmt === 'json') {
        return { text: JSON.stringify(res, null, 2), isError: false };
    }
    if (rawAction === 'resolve') {
        const ids = res.resolved_ids || [];
        return {
            text: `✓ Resolved ${ids.length} finding(s): ${ids.join(', ')} (Strict: ${res.scores?.strict}%)\n`,
            isError: false,
        };
    }
    if (rawAction === 'reopen') {
        const ids = res.reopened_ids || [];
        return {
            text: `✓ Reopened ${ids.length} finding(s): ${ids.join(', ')} (Strict: ${res.scores?.strict}%)\n`,
            isError: false,
        };
    }
    const ids = res.skipped_ids || [];
    return {
        text: `✓ Marked ${ids.length} finding(s) as ${res.status}: ${ids.join(', ')} (Strict: ${res.scores?.strict}%)\n`,
        isError: false,
    };
}

function parseHealthTargetPatterns(args) {
    if (args.pattern) return [String(args.pattern)];
    if (Array.isArray(args.patterns)) return args.patterns.map(String);
    if (typeof args.patterns === 'string') return [args.patterns];
    return typeof args.target === 'string' && args.target.trim() ? [args.target.trim()] : undefined;
}

function buildMcpHealthOptions(rawAction, args, mapped, dirOverride) {
    return {
        contextDir: dirOverride,
        action: mapped?.engineAction ?? rawAction,
        subAction: mapped?.subAction ?? optStr(args.subAction),
        patterns: parseHealthTargetPatterns(args),
        count: optNum(args.count),
        cluster: optStr(args.cluster),
        group: optStr(args.group),
        explain: args.explain === true,
        lanes: args.lanes === true,
        status: optStr(args.status),
        chronic: args.chronic === true,
        code: args.code === true,
        byDetector: optBoolPair(args.by_detector, args.byDetector),
        readOnly: optBoolPair(args.read_only, args.readOnly),
        stateless: args.stateless === true,
        dryRun: optBoolPair(args.dry_run, args.dryRun),
        note: optStr(args.note),
        reason: optStr(args.reason),
        attest: optStr(args.attest),
        confirm: args.confirm === true,
        permanent: mapped?.permanent ?? Boolean(args.permanent),
        falsePositive: Boolean(args.false_positive ?? args.falsePositive),
        detector: optStr(args.detector) ?? (rawAction === 'detect' ? optStr(args.target) : undefined),
        diff: args.diff === true ? (optStr(args.base) ?? true) : undefined,
        base: optStr(args.base),
        in: optNonEmptyStr(args.in),
        only: optStr(args.only),
        skip: optStr(args.skip),
        max: optNum(args.max) ?? optNum(args.limit) ?? 10,
        from: optStr(args.from),
        to: optStr(args.to),
        prepare: args.prepare === true,
        importFile: optStr(args.importFile),
        fixer: optStr(args.fixer) ?? (rawAction === 'autofix' ? optStr(args.target) : undefined),
    };
}

function formatMcpHealthOutput(rawAction, res, fmt, formatHealthMarkdown, formatHealthText) {
    if (rawAction === 'prompt') return { text: capHealthText(res.prompt), isError: false };
    if (rawAction === 'tree') return { text: capHealthText(res.tree_text), isError: false };
    if (rawAction === 'detect') {
        const text = fmt === 'json' ? JSON.stringify(res, null, 2) : capHealthText(formatDetectHealthText(res));
        return { text, isError: false };
    }
    if (HEALTH_MUTATION_FORMAT_ACTIONS.has(rawAction)) {
        return formatMcpHealthMutationResult(rawAction, res, fmt);
    }
    if (HEALTH_JSON_TOOL_ACTIONS.has(rawAction)) {
        const failed = res?.ok === false || Boolean(res?.error);
        return { text: capHealthText(JSON.stringify(res, null, 2)), isError: failed };
    }
    if (rawAction === 'show' && fmt !== 'json') return { text: capHealthText(formatShowHealthText(res)), isError: false };
    if (fmt === 'json') return { text: JSON.stringify(res, null, 2), isError: false };
    const text = fmt === 'markdown' ? formatHealthMarkdown(res) : formatHealthText(res);
    return { text: capHealthText(text), isError: false };
}

export async function runSingleHealthTool(root, rawArgs, dirOverride, { noGraphMessage, onMutate } = {}) {
    const baseOpts = rawArgs?.options && typeof rawArgs.options === 'object' ? rawArgs.options : {};
    const args = { ...baseOpts, ...(rawArgs ?? {}) };
    const rawAction = typeof args.action === 'string' ? args.action.toLowerCase() : 'status';
    if (!ALLOWED_MCP_HEALTH_ACTIONS.has(rawAction)) {
        return {
            text: `invalid health action "${rawAction}" — allowed: ${[...ALLOWED_MCP_HEALTH_ACTIONS].join(', ')}`,
            isError: true,
        };
    }
    if (!loadGraphCached(contextDirFor(root, dirOverride))) {
        return { text: noGraphMessage || 'no graph found — run `plexer build` first', isError: true };
    }

    const mapped = HEALTH_SUBACTION_MAP[rawAction];
    const [{ health, healthAsync }, { formatHealthMarkdown, formatHealthText }] = await getHealthMods();
    const healthOpts = buildMcpHealthOptions(rawAction, args, mapped, dirOverride);
    const useAsync = (rawAction === 'autofix' || rawAction === 'move') && typeof healthAsync === 'function';
    const res = useAsync ? await healthAsync(root, healthOpts) : health(root, healthOpts);
    if ((HEALTH_MUTATING_ACTIONS.has(rawAction) || rawAction === 'scan') && !healthOpts.dryRun && !healthOpts.stateless) {
        onMutate?.(root);
    }
    const fmt = args.format === 'json' ? 'json' : args.format === 'markdown' ? 'markdown' : 'text';
    return formatMcpHealthOutput(rawAction, res, fmt, formatHealthMarkdown, formatHealthText);
}
