/**
 * Consolidated hook output formatters (`src/hooks/format.js`).
 */
import { basename, relative, resolve } from 'node:path';
import { isRedundantSnippet } from '../ask/text-helpers.js';
import { HIGH_FLOOR, STRONG_FLOOR } from '../ask/fuse.js';
import { GENERIC_MEMBER_NAMES } from '../util/id.js';
import { escapeRegExp, isOutsideRelativePath } from '../util/spans.js';
import { classifyTurn0EmissionMode } from './prompt/intent.js';
import { COUPLED_RELATION_META, formatCoupledFooter } from './engine/drift-links.js';
import { formatAstGuardAdvisory } from './engine/ast-guard.js';

const C = {
    indigo: (s) => `\x1b[38;2;84;111;255m${s}\x1b[0m`,
    amber: (s) => `\x1b[38;2;224;165;68m${s}\x1b[0m`,
    muted: (s) => `\x1b[38;5;244m${s}\x1b[0m`,
    text: (s) => `\x1b[38;5;251m${s}\x1b[0m`,
};
const SEP = C.muted(' · ');

const TRUNCATED_SNIPPET_RE = /… \(\+\d+ more lines|… \(excerpt|… \(\d+ lines omitted\)|… \(continued at /;
const EXAMPLE_OR_DEMO_PATH_RE = /(?:^|\/)(?:examples?|demos?|samples?)\//i;
const TEST_OR_DATA_PATH_RE = /(?:^|\/)(?:tests?|specs?|__tests__|fixtures?|archives?|testdata|__snapshots__|snapshots|reports|coverage|logs)\b|(?:\.|_)(?:test|spec)\.[a-z0-9]+$|(?:^|\/)results[-_.][^/]*\.json$/i;
const EXPLICIT_PATH_REF_RE = /[a-z0-9_.-]+\/[a-z0-9_./-]+|[a-z0-9_-]+\.(?:bb|c|cc|cjs|clj|cljc|cljs|cpp|cs|cts|cxx|dart|ex|exs|go|h|hh|hpp|java|js|jsx|kt|kts|lua|luau|mjs|ml|mli|mts|nix|php|py|pyi|r|rb|rs|sc|scala|sol|swift|ts|tsx|vue|zig|svelte|astro|md|sh|json|toml|yaml|yml)\b/g;

export function renderStatusline(stats, ctx = {}) {
    if (!stats) return [C.muted('◤ plexer · not built · run ') + C.text('plexer build')];
    const fresh = stats.syncing ? C.amber('syncing…') : stats.dirty ? C.amber(stats.staleCount > 0 ? `⚠ ${stats.staleCount} stale` : '⚠ stale') : C.indigo('✓ synced');
    const top = [C.muted('◤ ') + C.indigo('plexer'), C.text(`${stats.nodeCount} nodes / ${stats.edgeCount} edges`), fresh];
    const bottom = [];
    const usedPct = ctx.usedPct ?? ctx.ctxPct;
    const tokLabel = typeof ctx.ctxTokens === 'number' && ctx.ctxTokens > 0 ? `${Math.round(ctx.ctxTokens / 1000)}K` : '';
    if (typeof usedPct === 'number') bottom.push(C.text(`ctx ${usedPct}%${tokLabel ? ` (${tokLabel})` : ''}`));
    else if (tokLabel) bottom.push(C.text(`ctx ${tokLabel}`));
    if (stats.lastFile) bottom.push(C.muted('last: ') + C.text(basename(stats.lastFile)));
    return bottom.length ? [top.join(SEP), C.muted('▸ ') + bottom.join(SEP)] : [top.join(SEP)];
}

function nodeIdsInFile(w, filePath, dir) {
    let norm = String(filePath ?? '').replace(/\\/g, '/');
    if (dir) {
        const normDir = String(dir).replace(/\\/g, '/').replace(/\/+$/, '');
        if (norm.startsWith(`${normDir}/`)) norm = norm.slice(normDir.length + 1);
    }
    const entries = w._nodesByPath
        ? [...w._nodesByPath.entries()]
        : [...(w.nodes ?? []).reduce((m, n) => { if (n.path) (m.get(n.path) ?? m.set(n.path, []).get(n.path)).push(n); return m; }, new Map()).entries()];
    const exact = w._nodesByPath ? w._nodesByPath.get(norm) : entries.find(([p]) => p === norm)?.[1];
    if (exact?.length) return new Set(exact.map((n) => n.id));
    let bestLen = 0;
    let bestNodes = null;
    for (const [p, list] of entries) {
        if (norm.endsWith(`/${p}`) && p.length > bestLen) { bestLen = p.length; bestNodes = list; }
    }
    return bestNodes ? new Set(bestNodes.map((n) => n.id)) : new Set();
}

export function incomingEdges(w, filePath, dir) {
    const ids = nodeIdsInFile(w, filePath, dir);
    if (!ids.size) return [];
    const byId = w._byId ?? new Map((w.nodes ?? []).map((n) => [n.id, n]));
    const isTestTarget = /(?:^|\/)(?:tests?|specs?|__tests__|fixtures?)\b|(?:\.|_)(?:test|spec)\.[a-z0-9]+$/i.test(filePath);
    const candidates = w._inEdges ? [...ids].flatMap((id) => w._inEdges.get(id) ?? []) : (w.edges ?? []);
    return candidates.filter((e) =>
        e.confidence !== 'interface_dispatch' && ids.has(e.target) && !ids.has(e.source)
        && (isTestTarget || !TEST_OR_DATA_PATH_RE.test(byId.get(e.source)?.path ?? '')),
    );
}

function getGraphBasenameCounts(w) {
    const nodes = w?.nodes ?? [];
    if (w?._basenameCounts && w._basenameCountsLen === nodes.length) return w._basenameCounts;
    const baseCounts = new Map();
    for (const n of nodes) if (n.kind === 'file' && n.path) { const b = basename(n.path); baseCounts.set(b, (baseCounts.get(b) || 0) + 1); }
    if (w && typeof w === 'object') {
        Object.defineProperty(w, '_basenameCounts', { value: baseCounts, enumerable: false, configurable: true, writable: true });
        Object.defineProperty(w, '_basenameCountsLen', { value: nodes.length, enumerable: false, configurable: true, writable: true });
    }
    return baseCounts;
}

export function formatBlastRadius(w, filePath, cap = 8, dir, opts = {}) {
    const rawEdges = incomingEdges(w, filePath, dir);
    if (!rawEdges.length) return null;
    const byId = w._byId ?? new Map((w.nodes ?? []).map((n) => [n.id, n]));
    const edges = typeof opts?.isPathSeen === 'function' ? rawEdges.filter((e) => { const p = byId.get(e.source)?.path; return !p || !opts.isPathSeen(p); }) : rawEdges;
    if (!edges.length) return null;
    const baseCounts = getGraphBasenameCounts(w);
    const displayFile = (p) => {
        const b = basename(p);
        if ((baseCounts.get(b) || 0) <= 1) return b;
        if (dir) { const rel = relative(resolve(dir), resolve(dir, p)).replace(/\\/g, '/'); if (!isOutsideRelativePath(rel)) return rel; }
        return p.replace(/\\/g, '/');
    };
    const allItems = [...new Set(edges.map((e) => { const n = byId.get(e.source); return ` • ${e.relation} ← ${n ? `${n.name} (${displayFile(n.path)})` : e.source}`; }))];
    const items = allItems.slice(0, cap);
    const headerTarget = dir && (baseCounts.get(basename(filePath)) || 0) > 1
        ? (relative(resolve(dir), resolve(filePath)).replace(/\\/g, '/') || basename(filePath))
        : basename(filePath);
    const header = `[plexer] blast radius for ${headerTarget}, who depends on it:`;
    const maxBytes = typeof opts?.maxBytes === 'number' && Number.isFinite(opts.maxBytes) ? opts.maxBytes : Infinity;
    if (!Number.isFinite(maxBytes)) return `${header}\n${items.join('\n')}${allItems.length > cap ? `\n • +${allItems.length - cap} more` : ''}`;
    const kept = [];
    for (const item of items) {
        if (Buffer.byteLength(`${header}\n${[...kept, item].join('\n')}`, 'utf8') > maxBytes) break;
        kept.push(item);
    }
    if (!kept.length) return null;
    const rem = allItems.length - kept.length;
    const withRem = `${header}\n${kept.join('\n')}${rem > 0 ? `\n • +${rem} more` : ''}`;
    return Buffer.byteLength(withRem, 'utf8') <= maxBytes ? withRem : `${header}\n${kept.join('\n')}`;
}

export function formatPostEditImpactAdvisory(relFile, impact = null, astFindings = [], opts = {}) {
    const maxBytes = Number.isFinite(opts.maxBytes) ? opts.maxBytes : 780;
    const lines = [];
    const symNames = (impact?.symbols ?? []).map((s) => (typeof s === 'string' ? s : s?.name)).filter(Boolean);
    const callers = (impact?.callers ?? []).slice(0, 5);
    const tests = [...new Set((impact?.tests ?? []).filter(Boolean))].slice(0, 3);
    const driftLinks = Array.isArray(impact?.driftLinks) ? impact.driftLinks : [];
    const astLine = formatAstGuardAdvisory(relFile, astFindings);

    if (callers.length || tests.length || driftLinks.length) {
        lines.push(`[plexer] post-edit impact for ${relFile}${symNames.length ? `:${symNames.slice(0, 2).join(',')}` : ''}:`);
        for (const c of callers) {
            const loc = c.line ? `${c.file}:L${c.line}` : c.file;
            const snip = c.snippet ? ` — ${String(c.snippet).replace(/\s+/g, ' ').trim().slice(0, 72)}` : '';
            lines.push(` • ${c.relation || 'calls'} ← ${c.symbol ? `${c.symbol} (${loc})` : loc}${snip}`);
        }
        if (tests.length) lines.push(` • tests: ${tests.join(', ')}`);
        if (driftLinks.length) {
            const seen = new Set();
            const fmtDrift = [];
            for (const d of driftLinks) {
                const target = d.target || d.path;
                if (!target || seen.has(target)) continue;
                seen.add(target);
                fmtDrift.push(`${target} (${COUPLED_RELATION_META[d.relation]?.label || d.label || d.kind || d.relation || 'coupled'})`);
                if (fmtDrift.length >= 3) break;
            }
            if (fmtDrift.length) lines.push(` • coupled: ${fmtDrift.join(', ')}`);
        }
    }
    if (astLine) lines.push(astLine);
    if (!lines.length) return null;
    const out = lines.join('\n');
    if (Buffer.byteLength(out, 'utf8') <= maxBytes) return out;
    const bodyLines = astLine ? lines.slice(0, -1) : lines;
    const reserved = astLine ? Buffer.byteLength(astLine, 'utf8') + 1 : 0;
    const kept = [];
    let used = 0;
    for (const ln of bodyLines) {
        const b = Buffer.byteLength(ln, 'utf8') + 1;
        if (kept.length > 0 && used + b + reserved > maxBytes) break;
        kept.push(ln);
        used += b;
    }
    return [...kept, ...(astLine ? [astLine] : [])].join('\n') || null;
}

const cleanSymTitle = (title) => String(title ?? '').split(' · ')[0].replace(/\s*\(named in prompt\)\s*$/, '').trim();

function parsePointerRange(pointer) {
    const m = /^([^:,]+):L?(\d+)(?:-L?(\d+))?/.exec(String(pointer ?? '').trim());
    if (!m) return null;
    const start = Number(m[2]);
    const end = m[3] ? Number(m[3]) : start;
    return Number.isFinite(start) && Number.isFinite(end) && end >= start ? { file: m[1], start, end } : null;
}

function truncateCodeByBytes(code, pointer, maxBytes, suffixPad = 8) {
    const lines = code.split('\n');
    const ptr = String(pointer ?? '').split(',')[0].trim();
    const suffix = ptr ? `… (continued at ${ptr})` : '… (truncated)';
    const innerCap = Math.max(400, maxBytes - Buffer.byteLength(suffix, 'utf8') - suffixPad);
    const kept = [];
    let bytes = 0;
    for (const line of lines) {
        const lb = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? 1 : 0);
        if (bytes + lb > innerCap && kept.length > 0) break;
        kept.push(line);
        bytes += lb;
    }
    if (kept.length < lines.length) kept.push(suffix);
    return kept.join('\n');
}

function selectDiverseCallSites(callSites, maxCs) {
    if (callSites.length <= maxCs) return callSites;
    const byFile = new Map();
    for (const cs of callSites) {
        const m = /\(([^():]+):L\d+/.exec(cs);
        const file = m ? m[1] : cs;
        const caller = (m ? cs.slice(0, m.index) : cs).trim();
        const entry = byFile.get(file) ?? byFile.set(file, { seen: new Set(), primary: [], repeats: [] }).get(file);
        if (caller && !entry.seen.has(caller)) { entry.seen.add(caller); entry.primary.push(cs); }
        else entry.repeats.push(cs);
    }
    const queues = [...byFile.values()].map((e) => [...e.primary, ...e.repeats]);
    const selected = [];
    while (selected.length < maxCs) {
        let progressed = false;
        for (const q of queues) {
            if (!q.length) continue;
            selected.push(q.shift());
            progressed = true;
            if (selected.length >= maxCs) break;
        }
        if (!progressed) break;
    }
    return selected;
}

function packCompactGroupedCallSites(callSites, maxEntries = 26, maxLineChars = 220, maxLines = Infinity) {
    const byFile = new Map();
    for (const cs of callSites.slice(0, maxEntries)) {
        const m = /^([^(\n]+?)\s*\(([^():]+):(L\d+(?:-L\d+)?)\)(.*)$/.exec(cs);
        if (!m) { (byFile.get('_other') ?? byFile.set('_other', []).get('_other')).push(cs); continue; }
        const lineM = /→\s*(L\d+):\s*(.+)$/.exec(m[4]);
        const entry = lineM ? `${m[1].trim()}@${lineM[1]}: ${lineM[2].trim().slice(0, 56)}` : m[1].trim();
        (byFile.get(m[2]) ?? byFile.set(m[2], []).get(m[2])).push(entry);
    }
    const lines = [];
    let shownCount = 0;
    for (const [file, items] of byFile) {
        if (lines.length >= maxLines) break;
        const raw = file === '_other' ? items.join(' | ') : `${file}: ${items.join('; ')}`;
        lines.push(raw.length > maxLineChars ? `${raw.slice(0, maxLineChars - 1)}…` : raw);
        shownCount += items.length;
    }
    return { lines, shownCount };
}

function formatCallSitesBlock(h, { packedMode = false, maxEntries = 10, maxLineChars = 160, maxLines = 4, diverseCap = 6 } = {}) {
    if (!h?.callSites?.length) return '';
    const lines = [`  call sites (${h.callSites.length}):`];
    let shownCount = 0;
    if (packedMode) {
        const packed = packCompactGroupedCallSites(h.callSites, maxEntries, maxLineChars, maxLines);
        if (!packed.lines.length) return '';
        shownCount = packed.shownCount;
        for (const ln of packed.lines) lines.push(`    ← ${ln}`);
    } else {
        const selected = selectDiverseCallSites(h.callSites, diverseCap);
        shownCount = selected.length;
        for (const cs of selected) lines.push(`    ← ${cs}`);
    }
    if (h.callSites.length > shownCount) {
        lines.push(`    … +${h.callSites.length - shownCount} more (\`plexer callers ${cleanSymTitle(h.title) || '<sym>'}\`)`);
    }
    return lines.join('\n');
}

function isExplicitlyNamedHit(h, rawPrompt = '') {
    if (!h) return false;
    if (h.pinned || String(h.title ?? '').includes('(named in prompt)')) return true;
    const prompt = String(rawPrompt ?? '');
    if (!prompt) return false;
    const file = String(h.pointer ?? '').split(',')[0].trim().split(':')[0];
    if (file) {
        const base = basename(file);
        if (prompt.includes(file)) return true;
        if (base.includes('.') && new RegExp(`(?:^|[\\s\`'"(\\[/])${escapeRegExp(base)}(?:$|[\\s\`'")\\]:,;.?!])`).test(prompt)) return true;
    }
    const bareSym = (cleanSymTitle(h.title).split(/[.:#]/).pop() ?? '').trim();
    return Boolean(bareSym.length >= 3 && !GENERIC_MEMBER_NAMES.has(bareSym.toLowerCase())
        && new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(bareSym)}(?![A-Za-z0-9_$])`).test(prompt));
}

function isCompleteShortBody(h, maxLines = 60) {
    if (!h?.code || typeof h.code !== 'string' || h.completeSpan === false || TRUNCATED_SNIPPET_RE.test(h.code)) return false;
    const primary = h.code.includes('\n\n// ') ? h.code.slice(0, h.code.indexOf('\n\n// ')) : h.code;
    if (TRUNCATED_SNIPPET_RE.test(primary)) return false;
    const numbered = primary.split('\n').filter((l) => /^L?\d+:/.test(l)).length;
    const lineCount = numbered || primary.split('\n').length;
    const range = parsePointerRange(h.pointer);
    return lineCount > 0 && lineCount <= maxLines && (!range || (range.end - range.start + 1) <= maxLines);
}

function formatCompactRelWithPaths(h, maxItems = 3, { dropExamples = false, ownFile = '', callSites = null } = {}) {
    const rel = Array.isArray(h?.related) ? h.related : [];
    if (!rel.length) return '';
    const seen = new Set();
    const prioritized = [];
    const secondary = [];
    for (const r of rel) {
        const s = String(r ?? '').trim();
        if (!s || seen.has(s) || (dropExamples && EXAMPLE_OR_DEMO_PATH_RE.test(s))) continue;
        const isIncoming = s.startsWith('←');
        const lp = s.lastIndexOf('(');
        const rp = s.lastIndexOf(')');
        const ptr = lp >= 0 && rp > lp ? s.slice(lp + 1, rp) : '';
        const relFile = ptr ? ptr.split(':')[0] : '';
        if (isIncoming && ptr && Array.isArray(callSites) && callSites.some((cs) => cs.includes(relFile))) continue;
        seen.add(s);
        const compact = s.replace(/\s+\(/g, '(');
        if (isIncoming || (ownFile && relFile === ownFile)) prioritized.push(compact);
        else secondary.push(compact);
    }
    const parts = [...prioritized, ...secondary].slice(0, maxItems);
    return parts.length ? `  rel: ${parts.join(', ')}` : '';
}

function compactPointerMapEdgeSummary(h) {
    if ((typeof h.callerCount === 'number' || typeof h.calleeCount === 'number') && ((h.callerCount ?? 0) > 0 || (h.calleeCount ?? 0) > 0)) {
        const pick = (pfx) => (h.related ?? []).filter((r) => r.startsWith(pfx)).map((r) => r.slice(2).split(' (')[0].trim())[0];
        const inPart = pick('←') ? `←${pick('←')}` : ((h.callerCount ?? 0) > 0 ? `${h.callerCount}←` : '');
        const outPart = pick('→') ? `→${pick('→')}` : ((h.calleeCount ?? 0) > 0 ? `${h.calleeCount}→` : '');
        const combined = [inPart, outPart].filter(Boolean).join(' ');
        return combined.length <= 36 ? combined : (inPart && inPart.length <= 36 ? inPart : combined.slice(0, 36));
    }
    return h.related?.length ? h.related.slice(0, 2).map((r) => r.replace(/\s*\([^)]*\)/g, '').replace(/\s+/g, '')).join(' ').slice(0, 36) : '';
}

function dropSubsumedHits(allHits) {
    if (!Array.isArray(allHits) || allHits.length <= 1) return allHits;
    const coveredByFile = new Map();
    const out = [];
    for (const h of allHits) {
        const range = parsePointerRange(h?.pointer);
        if (!h?.pinned && !h?.code && range) {
            const parent = coveredByFile.get(range.file)?.find((e) => range.start >= e.start && range.end <= e.end)?.hit;
            if (parent) {
                if (h.related?.length) parent.related = [...new Set([...(parent.related ?? []), ...h.related])];
                if (h.callSites?.length) parent.callSites = [...new Set([...(parent.callSites ?? []), ...h.callSites])];
                continue;
            }
        }
        const copy = h && typeof h === 'object' ? { ...h } : h;
        out.push(copy);
        if (copy?.code && range && !copy.alreadySeen) {
            (coveredByFile.get(range.file) ?? coveredByFile.set(range.file, []).get(range.file)).push({ start: range.start, end: range.end, hit: copy });
        }
    }
    return out;
}

export function formatLeanTurn0(ask, opts = {}) {
    const rawHits = dropSubsumedHits(ask?.hits ?? []);
    if (!rawHits.length || rawHits.every((h) => h.alreadySeen)) return null;
    const prompt = String(opts.prompt ?? ask?._rawPrompt ?? '');
    const maxInlineLines = opts.maxInlineLines ?? 60;
    const maxPointerBytes = opts.maxPointerBytes ?? 780;
    const maxInlineTotalBytes = opts.maxInlineTotalBytes ?? 3200;
    const orientPrefix = opts.orientLine ? `${opts.orientLine}\n` : '';
    const coupledLine = formatCoupledFooter(ask?.coupledArtifacts, 200);
    const hasNonExampleHit = rawHits.some((h) => !EXAMPLE_OR_DEMO_PATH_RE.test(String(h?.pointer ?? '')));
    const filteredCoEdits = (ask?.coEditPointers ?? []).filter((p) => !hasNonExampleHit || !EXAMPLE_OR_DEMO_PATH_RE.test(String(p ?? '')));
    const isEditPrompt = Boolean(ask?.isEditPrompt || ask?.editEnvelope);
    const coEditLine = isEditPrompt && filteredCoEdits.length ? `co-edits: ${filteredCoEdits.slice(0, 2).join(', ')}` : '';
    const wantsCallSites = Boolean(ask?.wantsCallSites);

    const distinctRepoLabels = new Set(rawHits.map((h) => h?.repoLabel).filter(Boolean));
    const maxInlineBlocks = (ask?.multiRoot || distinctRepoLabels.size >= 2) ? 3 : 2;
    const inlinedBlocks = [];
    const pointerEntries = [];
    let inlinedBytes = 0;
    let hasAnyCallSites = wantsCallSites;

    for (let hitIdx = 0; hitIdx < Math.min(6, rawHits.length); hitIdx++) {
        const h = rawHits[hitIdx];
        if (!h || h.alreadySeen) continue;
        const ptr = String(h.pointer ?? '').split(',')[0].trim();
        if (!ptr) continue;
        const file = ptr.split(':')[0];
        const symTitle = String(h.title ?? '').replace(/\s*\(named in prompt\)\s*$/, '').trim();
        const explicit = isExplicitlyNamedHit(h, prompt);
        const showCs = Boolean(h.callSites?.length && (wantsCallSites || !isEditPrompt));
        if (showCs) hasAnyCallSites = true;
        const csBlock = showCs ? formatCallSitesBlock(h, {
            packedMode: true,
            maxEntries: wantsCallSites ? 24 : 6,
            maxLineChars: wantsCallSites ? 200 : 160,
            maxLines: wantsCallSites ? 8 : 4,
        }) : '';

        if (explicit && isCompleteShortBody(h, maxInlineLines) && inlinedBlocks.length < maxInlineBlocks) {
            const primaryCode = h.code.includes('\n\n// ') ? h.code.slice(0, h.code.indexOf('\n\n// ')) : h.code;
            const relCap = hitIdx === 0 ? (isEditPrompt && !wantsCallSites ? 2 : 3) : 1;
            const relLine = formatCompactRelWithPaths(h, relCap, { dropExamples: hasNonExampleHit, ownFile: file, callSites: showCs ? h.callSites : null });
            const extraMeta = [relLine, csBlock].filter(Boolean).join('\n');
            const block = `${inlinedBlocks.length + 1}. ${symTitle}: ${ptr} (complete)${extraMeta ? `\n${extraMeta}` : ''}\n\`\`\`\n${primaryCode}\n\`\`\``;
            const bb = Buffer.byteLength(block, 'utf8');
            if (inlinedBytes + bb <= maxInlineTotalBytes) {
                inlinedBlocks.push(block);
                inlinedBytes += bb;
                continue;
            }
        }

        const snip = String(h.snippet ?? '').replace(/\s+/g, ' ').trim().slice(0, 56);
        const relLine = formatCompactRelWithPaths(h, pointerEntries.length === 0 ? 3 : 2, { dropExamples: hasNonExampleHit, ownFile: file, callSites: showCs ? h.callSites : null });
        const edgeNote = relLine ? '' : compactPointerMapEdgeSummary(h);
        const sibLine = h.fileSiblings?.length ? `  members/siblings: ${h.fileSiblings.slice(0, 5).join(', ')}` : '';
        const idxNum = inlinedBlocks.length + pointerEntries.length + 1;
        const baseLine = ` ${idxNum}. ${symTitle ? `${symTitle}: ${ptr}` : ptr}${snip ? ` — ${snip}` : ''}${edgeNote ? ` · ${edgeNote}` : ''}`;
        pointerEntries.push({ explicit, isExample: EXAMPLE_OR_DEMO_PATH_RE.test(file), baseLine, relLine, sibLine, csBlock });
    }
    if (!inlinedBlocks.length && !pointerEntries.length) return null;

    const footerLines = [coEditLine, coupledLine].filter(Boolean);
    const footer = footerLines.length ? `\n${footerLines.join('\n')}` : '';
    if (inlinedBlocks.length) {
        const titleHdr = opts.planMode ? '[plexer] plan targets (read-only — cite file:Lx-Ly in exit_plan_mode, no code reprints):' : '[plexer] targets:';
        const keptPointers = [];
        for (const pe of pointerEntries) {
            if (keptPointers.length >= 3) break;
            if (hasNonExampleHit && pe.isExample && !pe.explicit) continue;
            keptPointers.push([pe.baseLine, pe.relLine, pe.sibLine, pe.csBlock].filter(Boolean).join('\n'));
        }
        return `${orientPrefix}${titleHdr}\n${[...inlinedBlocks, ...keptPointers].join('\n')}${footer}`;
    }

    const effectiveBudget = hasAnyCallSites ? Math.max(maxPointerBytes, opts.maxCallSiteBytes ?? 2000) : maxPointerBytes;
    const header = `${orientPrefix}[plexer] pointers:`;
    const kept = [];
    let used = Buffer.byteLength(header, 'utf8') + Buffer.byteLength(footer, 'utf8');
    for (const pe of pointerEntries.slice(0, 5)) {
        const full = [pe.baseLine, pe.sibLine, pe.relLine, pe.csBlock].filter(Boolean).join('\n');
        const med = [pe.baseLine, pe.sibLine, pe.relLine].filter(Boolean).join('\n');
        const chosen = Buffer.byteLength(full, 'utf8') + 1 + used <= effectiveBudget ? full
            : (Buffer.byteLength(med, 'utf8') + 1 + used <= effectiveBudget ? med : null);
        if (chosen) {
            kept.push(chosen);
            used += Buffer.byteLength(chosen, 'utf8') + 1;
            continue;
        }
        const lb = Buffer.byteLength(pe.baseLine, 'utf8') + 1;
        if (kept.length > 0 && used + lb > effectiveBudget) break;
        if (used + lb > effectiveBudget) {
            kept.push(`${pe.baseLine.slice(0, Math.max(24, effectiveBudget - used - 4))}…`);
            break;
        }
        kept.push(pe.baseLine);
        used += lb;
    }
    if (!kept.length) return null;
    const base = `${header}\n${kept.join('\n')}`;
    if (Buffer.byteLength(`${base}${footer}`, 'utf8') <= effectiveBudget) return `${base}${footer}`;
    const slim = coupledLine ? `${base}\n${coupledLine}` : base;
    return Buffer.byteLength(slim, 'utf8') <= effectiveBudget ? slim : base;
}

function formatExploratoryPointerMap(candidates, isEditPrompt = false, coEditPointers = undefined, coupledArtifacts = undefined) {
    const list = (candidates ?? []).slice(0, 8);
    if (!list.length) return null;
    const coupledLine = formatCoupledFooter(coupledArtifacts);
    const render = (maxCands, sigCap) => {
        const sub = list.slice(0, maxCands);
        const lines = sub.map((h, i) => {
            const ptr = String(h.pointer ?? '').split(',')[0].trim();
            const spanM = /:((?:L?\d+)(?:-L?\d+)?)$/.exec(ptr);
            const file = spanM ? ptr.slice(0, spanM.index) : ptr;
            const span = spanM ? (spanM[1].startsWith('L') ? spanM[1] : `L${spanM[1].replace('-', '-L')}`) : '';
            const sym = cleanSymTitle(h.title);
            const isFileHit = sym === file || sym === basename(file) || String(h.title ?? '').endsWith(' · file');
            const target = isFileHit ? (span ? `${file} (${span})` : file) : `${file}:${sym}${span ? ` (${span})` : ''}`;
            const rawSig = String(h.snippet ?? '').replace(/\s+/g, ' ').trim();
            const sig = rawSig ? (rawSig.length > sigCap ? `${rawSig.slice(0, sigCap - 1)}…` : rawSig) : '';
            const edgeNote = compactPointerMapEdgeSummary(h);
            return ` ${i + 1}. ${target}${sig ? ` — ${sig}` : ''}${edgeNote ? ` · ${edgeNote}` : ''}`;
        });
        const topSpans = sub.slice(0, 3).map((h) => String(h.pointer ?? '').split(',')[0].trim()).filter(Boolean);
        const coEdit = isEditPrompt && coEditPointers?.length ? `\nlikely co-edits / tests: ${coEditPointers.slice(0, 3).join(', ')}` : '';
        return `[plexer] candidate map:\n${lines.join('\n')}${coEdit}${coupledLine ? `\n${coupledLine}` : ''}${topSpans.length ? `\nhint: plexer read ${topSpans.join(' ')}` : ''}`;
    };
    for (const [n, cap] of [[8, 52], [8, 34], [8, 18], [6, 24], [5, 16]]) {
        const rendered = render(n, cap);
        if (Buffer.byteLength(rendered, 'utf8') <= 1300) return rendered;
    }
    return render(4, 16);
}

function selectHitCodeForBudget(eff, fileKey, n, budget, sourceCapBytes, seenSymbolFiles, isNeon) {
    if (eff.alreadySeen || budget.count >= budget.maxSpans || !eff.code) return undefined;
    let code = eff.code;
    if (code.includes('// other symbols in ')) {
        if (fileKey && seenSymbolFiles.has(fileKey)) code = code.replace(/\n*\/\/ other symbols in [^\n]+/g, '');
        else if (fileKey) seenSymbolFiles.add(fileKey);
    }
    if (!Number.isFinite(sourceCapBytes)) {
        budget.bytes += Buffer.byteLength(code, 'utf8');
        budget.count += 1;
        budget.hasCode = true;
        return code;
    }
    while ((n > 0 || code.includes('\n\n// ')) && budget.bytes + Buffer.byteLength(code, 'utf8') > sourceCapBytes && code.includes('\n\n// ')) {
        code = code.slice(0, code.lastIndexOf('\n\n// '));
    }
    const cBytes = Buffer.byteLength(code, 'utf8');
    const numbered = code.split('\n').filter((l) => /^L?\d+:/.test(l)).length;
    const isTruncated = TRUNCATED_SNIPPET_RE.test(code) || eff.completeSpan === false;
    const isHeavyTopOmission = isNeon && n === 0 && !eff.pinned && isTruncated
        && /… \(\+(?:[5-9]\d|\d{3,}) more lines|… \(excerpt of (?:[1-9]\d{2,})L/.test(code);
    const dropNeonSecondaryTrunc = isNeon && n > 0 && isTruncated && !eff.pinned;
    const effCap = isNeon && n === 0 && !isTruncated ? Math.round(sourceCapBytes * 1.15) : sourceCapBytes;
    if (isHeavyTopOmission || dropNeonSecondaryTrunc) return undefined;
    if (n !== 0 && budget.bytes + cBytes > sourceCapBytes) return undefined;
    if (budget.count > 0 && TRUNCATED_SNIPPET_RE.test(code) && numbered < 35) return undefined;
    if (n === 0 && cBytes > effCap) code = truncateCodeByBytes(code, eff.pointer, effCap);
    budget.bytes += Buffer.byteLength(code, 'utf8');
    budget.count += 1;
    budget.hasCode = true;
    return code;
}

function retrievalBody(hits, isEditPrompt = false, coEditPointers = undefined, sourceCapBytes = Infinity, opts = {}, coupledArtifacts = undefined) {
    if (!hits.length || hits.every((h) => h.alreadySeen)) return null;
    let ranked = 0;
    const budget = { bytes: 0, count: 0, hasCode: false, maxSpans: opts?.maxInlinedSpans ?? 3 };
    const seenSymbolFiles = new Set();
    let allowedCallerFiles = null;
    if (opts?.geminiProfile && !isEditPrompt && hits[0]?.wantsCallSites && (hits[0]?.callSites?.length ?? 0) >= 6) {
        allowedCallerFiles = new Set([String(hits[0].pointer ?? '').split(':')[0]].filter(Boolean));
        for (const cs of hits[0].callSites) {
            const m = /\(([^():]+):L?\d+/.exec(String(cs)) ?? /(?:^|\s)([^\s():]+):L?\d+/.exec(String(cs));
            if (m?.[1]) allowedCallerFiles.add(m[1]);
        }
    }
    const promptText = String(opts?.prompt ?? '');
    const hitPtrs = new Set(hits.map((h) => String(h.pointer ?? '').split(',')[0].trim()).filter(Boolean));

    const blocks = hits.map((h, n) => {
        const i = h.pinned ? Infinity : ranked++;
        const ptr = (h.pointer ?? '').split(',')[0].trim();
        const fileKey = ptr.split(':')[0];
        const eff = (allowedCallerFiles && n >= 1 && h.code && (!fileKey || (!allowedCallerFiles.has(fileKey) && !isExplicitlyNamedHit(h, promptText))))
            ? { ...h, code: undefined } : h;
        const codeToRender = selectHitCodeForBudget(eff, fileKey, n, budget, sourceCapBytes, seenSymbolFiles, Boolean(opts?.neonHighProfile));
        const num = n + 1;
        if (eff.alreadySeen) {
            const seenTag = /^\/\/\s*(\[(?:seen:|already in session context:)[^\]]+\])/.exec(String(eff.code ?? '').trim())?.[1] || '[seen]';
            return `${num}. ${eff.title}: ${ptr} — ${seenTag}`;
        }
        if (num >= 4 && !codeToRender) {
            const sym = cleanSymTitle(eff.title);
            return sym && !ptr.startsWith(sym) ? `${num}. ${sym}: ${ptr}` : `${num}. ${ptr}`;
        }
        const snip = (eff.snippet ?? '').replace(/\s+/g, ' ').trim().slice(0, 110);
        const gem = Boolean(opts?.geminiProfile);
        const completeTag = codeToRender && eff.completeSpan && !codeToRender.includes('… (+') && !codeToRender.includes('… (')
            ? (gem && eff.fileLines ? ` (complete) [${eff.fileLines}L]` : ' (complete)') : '';
        let b = `${num}. ${eff.title}: ${ptr}${completeTag}`;
        if (snip && !isRedundantSnippet(snip, codeToRender) && (!isEditPrompt || !codeToRender)) b += `\n  ${snip}`;
        if (eff.related?.length && (codeToRender || i < 2)) {
            const filtered = eff.related.filter((r) => {
                const rm = /\(([^():]+:L?\d+(?:-L?\d+)?)\)/.exec(String(r));
                return !rm?.[1] || !hitPtrs.has(rm[1]);
            });
            b += `\n  rel: ${(filtered.length ? filtered : eff.related).slice(0, 4).map((r) => String(r).replace(/\s+\(/g, '(')).join(', ')}`;
        }
        const showCs = codeToRender && eff.callSites?.length && (eff.wantsCallSites || (isEditPrompt && (gem ? (i < 2 && eff.callSites.length <= 6) : (i === 0 && eff.callSites.length <= 4))));
        if (showCs) {
            const packedMode = Boolean(eff.wantsCallSites && eff.callSites.length > 12);
            b += `\n${formatCallSitesBlock(eff, packedMode
                ? (gem ? { packedMode: true, maxEntries: 34, maxLineChars: 240, maxLines: Infinity } : { packedMode: true, maxEntries: 12, maxLineChars: 160, maxLines: 4 })
                : { packedMode: false, diverseCap: gem ? (eff.wantsCallSites ? 24 : 6) : (eff.wantsCallSites ? 12 : 4) })}`;
        }
        if (eff.otherSymbols && !codeToRender && i < 3 && (!fileKey || !seenSymbolFiles.has(fileKey))) {
            if (fileKey) seenSymbolFiles.add(fileKey);
            b += `\n  syms: ${eff.otherSymbols.split(', ').slice(0, 5).join(', ')}`;
        }
        if (codeToRender) b += `\n\`\`\`\n${codeToRender}\n\`\`\``;
        return b;
    });

    const header = !budget.hasCode ? '[plexer] pointers:'
        : (opts?.planMode && isEditPrompt ? '[plexer] plan targets (read-only — cite file:Lx-Ly in exit_plan_mode, no code reprints):'
            : (opts?.suppressNudge ? (isEditPrompt ? '[plexer] targets (use spans directly):' : '[plexer] context (use spans directly):')
                : (opts?.neonHighProfile ? (isEditPrompt ? '[plexer] targets (edit inlined spans directly; skip re-reads & redundant checks):' : '[plexer] context (cite `file:Lx-Ly`, 0 tool calls if spans answer):')
                    : (opts?.geminiProfile ? (isEditPrompt ? '[plexer] targets (edit spans directly):' : '[plexer] context (cite `file:Lx-Ly`, 0 calls if answered):')
                        : (isEditPrompt ? '[plexer] targets:' : '[plexer] context:')))));
    const coEditFooter = isEditPrompt && coEditPointers?.length ? `\nlikely co-edits / tests: ${coEditPointers.join(', ')}` : '';
    const coupledLine = formatCoupledFooter(coupledArtifacts);
    return `${header}\n${blocks.join('\n')}${coEditFooter}${coupledLine ? `\n${coupledLine}` : ''}`;
}

const allowsExploratoryCode = (ask) => ((ask.coverage ?? 0) >= 0.60 && (ask.coverageStrong ?? 0) >= 0.24)
    || (Boolean(ask.isEditPrompt || ask.editEnvelope) && (ask.coverage ?? 0) >= 0.38 && (ask.coverageStrong ?? 0) >= 0.20);

export function formatRetrieval(ask, cap = 5, opts = {}) {
    if (opts?.leanTurn0 === true) return formatLeanTurn0(ask, opts);
    const allHits = dropSubsumedHits(ask.hits ?? []);
    const hasPinned = allHits.some((h) => h.pinned);
    const isEdit = Boolean(ask.isEditPrompt || ask.editEnvelope);
    if (ask.confidenceTier === 'exploratory' && !hasPinned && !allowsExploratoryCode(ask)) {
        return formatExploratoryPointerMap((ask.candidateMap?.length ? ask.candidateMap : allHits).slice(0, 8), isEdit, ask.coEditPointers, ask.coupledArtifacts);
    }
    const hits = allHits.slice(0, cap + allHits.filter((h) => h.pinned).length);
    if (!hits.length) return null;
    const baseHighCap = opts?.neonHighProfile
        ? (opts?.narrowPrompt ? 3800 : 4600)
        : (opts?.geminiProfile ? (opts?.narrowPrompt ? 2800 : (opts?.fastProfile ? 3400 : (opts?.xhighProfile ? 4400 : 4200))) : 3800);
    const highCap = ask.multiRoot ? Math.round(baseHighCap * 1.35) : baseHighCap;
    const maxInlinedSpans = ask.multiRoot
        ? 4
        : (ask.multiQuery && (ask.queryCount ?? 0) >= 2 ? Math.max(3, Math.min(ask.queryCount, 4)) : 3);
    const pinMult = opts?.neonHighProfile ? 1.25 : 1.6;
    return retrievalBody(hits, isEdit, ask.coEditPointers, hasPinned ? Math.round(highCap * pinMult) : highCap, { ...opts, maxInlinedSpans }, ask.coupledArtifacts);
}

function isBacktickedInPrompt(promptText, symLower) {
    if (!promptText || !symLower) return false;
    for (const m of String(promptText).matchAll(/`([^`\n]{2,80})`/g)) {
        const span = m[1].trim().replace(/\(\s*\)$/, '').toLowerCase();
        if (span === symLower || span.split(/[.:#]/).pop() === symLower) return true;
    }
    return false;
}

function hasSubstantialLexicalRetrieval(ask, explicitPathMatch, rawPrompt = '') {
    const strong = ask.coverageStrong ?? 0;
    const broad = ask.coverage ?? 0;
    const topHit = ask.hits?.[0];
    const topBare = (String(topHit?.title ?? '').split(' · ')[0].split(/[.:#]/).pop() ?? '').toLowerCase();
    if (Boolean(ask.isEditPrompt || ask.editEnvelope) && broad >= 0.10 && (topHit?.callSites?.length ?? 0) > 0 && isBacktickedInPrompt(rawPrompt, topBare)) return true;
    if (ask.confidenceTier === 'high' && (topHit?.score ?? 0) >= 0.6) {
        const hasBacktickedHit = (ask.hits ?? []).slice(0, 5).some((h) => {
            if ((h?.score ?? 0) < 0.45) return false;
            const bare = (String(h?.title ?? '').split(' · ')[0].split(/[.:#]/).pop() ?? '').toLowerCase();
            return bare.length >= 3 && isBacktickedInPrompt(rawPrompt, bare);
        });
        if (hasBacktickedHit) return true;
    }
    if (topBare && GENERIC_MEMBER_NAMES.has(topBare) && !explicitPathMatch && strong < 0.25 && broad < 0.35) return false;
    if (ask.confidenceTier === 'high' && broad >= 0.55 && (topHit?.score ?? 0) >= 0.6 && (ask.hits?.length ?? 0) >= 2) return true;
    if (ask.confidenceTier === 'high' && strong >= 0.10 && broad >= 0.14 && (topHit?.score ?? 0) >= 0.85 && (ask.hits?.length ?? 0) >= 2 && (ask.hits[1]?.score ?? 0) >= 0.5) {
        const dirOf = (p) => { const f = String(p ?? '').split(':')[0].replace(/\\/g, '/'); const idx = f.lastIndexOf('/'); return idx > 0 ? f.slice(0, idx) : ''; };
        const d0 = dirOf(topHit?.pointer);
        if (d0 && ask.hits.slice(1, 4).some((h) => (h?.score ?? 0) >= 0.5 && dirOf(h?.pointer) === d0)) return true;
    }
    return strong >= 0.15 || (strong >= STRONG_FLOOR && broad >= 0.22) || explicitPathMatch || (strong >= 0.08 && broad >= HIGH_FLOOR);
}

export function relevantRetrieval(ask, s, cap = 4, opts = {}) {
    if (!(ask.hits ?? []).length) return null;
    const isFollowUp = Boolean(opts.followUp ?? ((s?.injectedPointers?.length ?? 0) > 0 && opts.followUp !== false));
    const lexical = typeof ask.coverage === 'number' || typeof ask.coverageStrong === 'number';
    const hasPinned = ask.hits.some((h) => h.pinned);
    const q = String(ask.query ?? '').toLowerCase();
    const refs = q.match(EXPLICIT_PATH_REF_RE);
    const hitFiles = ask.hits.map((h) => String(h.pointer ?? '').split(':')[0].replace(/\\/g, '/').toLowerCase()).filter(Boolean);
    const explicitPathMatch = Boolean(refs?.some((ref) => hitFiles.some((f) => f === ref || f.endsWith(`/${ref}`) || f.includes(ref))));
    const rawPrompt = opts?.prompt ?? ask._rawPrompt ?? '';
    const emissionMode = classifyTurn0EmissionMode(rawPrompt, ask, {
        hasPinned, hasExplicitPathMatch: explicitPathMatch,
        hasExplicitNamedHit: ask.hits.slice(0, 4).some((h) => isExplicitlyNamedHit(h, rawPrompt)),
        repoFileCount: ask?.repoFileCount ?? 0, repoCodeFileCount: ask?.repoCodeFileCount ?? 0,
    });
    if (emissionMode === 'suppress') return null;
    if (lexical && !hasPinned && !hasSubstantialLexicalRetrieval(ask, explicitPathMatch, rawPrompt)) return null;

    const nonDecl = ask.hits.filter((h) => !/\.d\.[cm]?ts(?::|$)/i.test(String(h?.pointer ?? '')));
    const orderedHits = nonDecl.length > 0 && nonDecl.length < ask.hits.length
        ? [...nonDecl, ...ask.hits.filter((h) => /\.d\.[cm]?ts(?::|$)/i.test(String(h?.pointer ?? '')))]
        : ask.hits;
    const seen = new Set(s.injectedPointers ?? []);
    const record = (fresh, limit, payload = { ...ask, hits: fresh }, fmtOpts = opts) => {
        if (!fresh.length) return null;
        const txt = formatRetrieval(payload, limit, fmtOpts);
        if (!txt) return null;
        const recCap = payload.candidateMap === fresh ? limit : limit + fresh.filter((h) => h.pinned).length;
        s.injectedPointers = [...(s.injectedPointers ?? []), ...fresh.slice(0, recCap).map((h) => h.pointer)].slice(-40);
        return txt;
    };

    if (opts?.leanTurn0 === true) {
        const fresh = orderedHits.filter((h) => !seen.has(h.pointer));
        const txt = fresh.length ? formatLeanTurn0({ ...ask, hits: fresh }, { ...opts, prompt: rawPrompt }) : null;
        if (!txt) return null;
        s.injectedPointers = [...(s.injectedPointers ?? []), ...fresh.slice(0, 5).map((h) => h.pointer)].slice(-40);
        return txt;
    }
    if (isFollowUp) {
        const isNeon = Boolean(opts?.neonHighProfile);
        const maxB = isNeon
            ? ((s.injectedPointers?.length ?? 0) >= 6 ? 1800 : 2600)
            : ((s.injectedPointers?.length ?? 0) >= 6 ? 1200 : 1500);
        const topRanked = orderedHits.find((h) => !h.pinned);
        const picked = [
            ...orderedHits.filter((h) => h.pinned && !seen.has(h.pointer)),
            ...(topRanked && !seen.has(topRanked.pointer) && (!lexical || (ask.coverageStrong ?? 0) >= 0.20) ? [topRanked] : []),
        ].slice(0, 2).map((h, idx) => {
            if (!h.code) return h;
            if (idx > 0 && !isNeon) return { ...h, code: undefined };
            const lim = idx > 0 ? 1100 : maxB;
            return Buffer.byteLength(h.code, 'utf8') <= lim ? h : { ...h, code: truncateCodeByBytes(h.code, h.pointer, lim, 40) };
        });
        return record(picked, 2);
    }
    if (emissionMode === 'pointer_only' && !(opts?.neonHighProfile && ask.confidenceTier === 'high' && Number(ask.coverageStrong ?? 0) >= 0.25 && Number(orderedHits[0]?.score ?? 0) >= 0.7)) {
        const fresh = orderedHits.filter((h) => !seen.has(h.pointer));
        const lines = [];
        for (const h of fresh.slice(0, 5)) {
            const ptr = String(h?.pointer ?? '').split(',')[0].trim();
            if (!ptr) continue;
            const snip = String(h?.snippet ?? '').replace(/\s+/g, ' ').trim().slice(0, 64);
            const line = ` ${lines.length + 1}. ${h.title}: ${ptr}${snip ? ` — ${snip}` : ''}`;
            if (Buffer.byteLength(`[plexer] pointers:\n${[...lines, line].join('\n')}`, 'utf8') > 800) {
                if (!lines.length && Buffer.byteLength(`[plexer] pointers:\n 1. ${h.title}: ${ptr}`, 'utf8') <= 800) lines.push(` 1. ${h.title}: ${ptr}`);
                break;
            }
            lines.push(line);
        }
        if (!lines.length) return null;
        s.injectedPointers = [...(s.injectedPointers ?? []), ...fresh.slice(0, 5).map((h) => h.pointer)].slice(-40);
        const coupledLine = formatCoupledFooter(ask.coupledArtifacts);
        return `[plexer] pointers:\n${lines.join('\n')}${coupledLine ? `\n${coupledLine}` : ''}`;
    }
    if (ask.confidenceTier === 'exploratory' && !hasPinned && !allowsExploratoryCode(ask)) {
        const fresh = (ask.candidateMap?.length ? ask.candidateMap : orderedHits).filter((h) => !seen.has(h.pointer));
        return record(fresh, 8, { ...ask, hits: fresh, candidateMap: fresh });
    }
    const effCap = ask.multiRoot
        ? Math.max(cap, 6)
        : ((opts?.geminiProfile && Boolean(ask.isEditPrompt || ask.editEnvelope)) ? Math.min(cap, opts?.narrowPrompt ? 3 : 4) : cap);
    return record(orderedHits.filter((h) => !seen.has(h.pointer)), effCap);
}

export function formatOrientation(_indexMd, budgetBytes = 0, staleNote) {
    const banner = staleNote ? `${staleNote}\n\n` : '';
    return budgetBytes <= 0
        ? `${banner}[plexer] This repo is indexed by plexer.`
        : `${banner}[plexer] This repo is indexed by plexer. Commands: \`plexer ask\`, \`callers\`, \`read <file:Lx-Ly|sym>\`, \`skeleton\`, \`grep\`, \`batch\`, \`pack\`, \`trace\`, \`test\`, \`diag\` for exact <n>: spans.`;
}

export function renderSubagent(agentName, session) {
    const q = session?.perAgentQuery?.[agentName];
    return C.muted('◤ ') + C.indigo(agentName) + (q ? SEP + C.muted('plexer: ') + C.text(q) : '');
}
