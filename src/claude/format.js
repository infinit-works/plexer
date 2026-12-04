import { basename, relative, resolve } from 'node:path';
import { isRedundantSnippet } from '../ask/text-helpers.js';
import { HIGH_FLOOR, STRONG_FLOOR } from '../ask/fuse.js';
import { formatCoupledFooter } from '../hosts/engine/prompt/drift-links.js';
import { classifyTurn0EmissionMode } from '../hosts/engine/prompt/intent.js';
import { GENERIC_MEMBER_NAMES } from '../util/id.js';
const C = {
    indigo: (s) => `\x1b[38;2;84;111;255m${s}\x1b[0m`,
    amber: (s) => `\x1b[38;2;224;165;68m${s}\x1b[0m`,
    muted: (s) => `\x1b[38;5;244m${s}\x1b[0m`,
    text: (s) => `\x1b[38;5;251m${s}\x1b[0m`,
};
const SEP = C.muted(' · ');
function freshnessSegment(s) {
    if (s.syncing)
        return C.amber('syncing…');
    if (s.dirty && s.staleCount > 0)
        return C.amber(`⚠ ${s.staleCount} stale`);
    if (s.dirty)
        return C.amber('⚠ stale');
    return C.indigo('✓ synced');
}
export function renderStatusline(stats, ctx = {}) {
    if (!stats) {
        return [C.muted('◤ plexer · not built · run ') + C.text('plexer build')];
    }
    const top = [C.muted('◤ ') + C.indigo('plexer'), C.text(`${stats.nodeCount} nodes / ${stats.edgeCount} edges`), freshnessSegment(stats)];
    const bottom = [];
    const usedPct = ctx.usedPct ?? ctx.ctxPct;
    if (typeof usedPct === 'number') {
        const compactTag = typeof ctx.ctxTokens === 'number' && ctx.ctxTokens >= 140_000 ? ' !compact' : '';
        bottom.push(C.text(`ctx ${usedPct}%${compactTag}`));
    }
    else if (typeof ctx.ctxTokens === 'number' && ctx.ctxTokens > 0) {
        const k = Math.round(ctx.ctxTokens / 1000);
        bottom.push(C.text(ctx.ctxTokens >= 140_000 ? `ctx ${k}K !compact` : `ctx ${k}K`));
    }
    if (stats.lastFile)
        bottom.push(C.muted('last: ') + C.text(basename(stats.lastFile)));
    const lines = [top.join(SEP)];
    if (bottom.length)
        lines.push(C.muted('▸ ') + bottom.join(SEP));
    return lines;
}
function nodeIdsInFile(w, filePath, dir) {
    const nodes = w.nodes ?? [];
    let norm = String(filePath ?? '').replace(/\\/g, '/');
    if (dir) {
        const normDir = String(dir).replace(/\\/g, '/').replace(/\/+$/, '');
        if (norm.startsWith(`${normDir}/`)) {
            norm = norm.slice(normDir.length + 1);
        }
    }
    if (w._nodesByPath) {
        const exactNodes = w._nodesByPath.get(norm);
        if (exactNodes && exactNodes.length > 0)
            return new Set(exactNodes.map((n) => n.id));
        let bestLen = 0;
        let bestNodes = null;
        for (const [p, list] of w._nodesByPath) {
            if (norm.endsWith(`/${p}`) && p.length > bestLen) {
                bestLen = p.length;
                bestNodes = list;
            }
        }
        return bestNodes ? new Set(bestNodes.map((n) => n.id)) : new Set();
    }
    const exact = nodes.filter((n) => n.path && n.path === norm);
    if (exact.length > 0)
        return new Set(exact.map((n) => n.id));
    let bestLen = 0;
    let bestPath = null;
    for (const n of nodes) {
        if (!n.path)
            continue;
        if (norm.endsWith(`/${n.path}`) && n.path.length > bestLen) {
            bestLen = n.path.length;
            bestPath = n.path;
        }
    }
    if (!bestPath)
        return new Set();
    return new Set(nodes.filter((n) => n.path === bestPath).map((n) => n.id));
}
export function incomingEdges(w, filePath, dir) {
    const ids = nodeIdsInFile(w, filePath, dir);
    if (!ids.size)
        return [];
    const byId = w._byId ?? new Map((w.nodes ?? []).map((n) => [n.id, n]));
    const isTestTarget = /(?:^|\/)(?:tests?|specs?|__tests__|fixtures?)\b|(?:\.|_)(?:test|spec)\.[a-z0-9]+$/i.test(filePath);
    const candidateEdges = [];
    if (w._inEdges) {
        for (const id of ids) {
            const list = w._inEdges.get(id);
            if (list)
                candidateEdges.push(...list);
        }
    }
    else {
        candidateEdges.push(...(w.edges ?? []));
    }
    return candidateEdges.filter((e) => {
        if (!ids.has(e.target) || ids.has(e.source))
            return false;
        if (!isTestTarget) {
            const sn = byId.get(e.source);
            const sp = sn?.path ?? '';
            if (/(?:^|\/)(?:tests?|specs?|__tests__|fixtures?|archives?|testdata|__snapshots__|snapshots|reports|coverage|logs)\b|(?:\.|_)(?:test|spec)\.[a-z0-9]+$|(?:^|\/)results[-_.][^/]*\.json$/i.test(sp))
                return false;
        }
        return true;
    });
}
function getGraphBasenameCounts(w) {
    const nodes = w?.nodes ?? [];
    if (w?._basenameCounts && w._basenameCountsLen === nodes.length)
        return w._basenameCounts;
    const baseCounts = new Map();
    for (const n of nodes) {
        if (n.kind === 'file' && n.path) {
            const b = basename(n.path);
            baseCounts.set(b, (baseCounts.get(b) || 0) + 1);
        }
    }
    if (w && typeof w === 'object') {
        Object.defineProperty(w, '_basenameCounts', { value: baseCounts, enumerable: false, configurable: true, writable: true });
        Object.defineProperty(w, '_basenameCountsLen', { value: nodes.length, enumerable: false, configurable: true, writable: true });
    }
    return baseCounts;
}
export function formatBlastRadius(w, filePath, cap = 8, dir, opts = {}) {
    const rawEdges = incomingEdges(w, filePath, dir);
    if (!rawEdges.length)
        return null;
    const byId = w._byId ?? new Map((w.nodes ?? []).map((n) => [n.id, n]));
    const isPathSeen = typeof opts?.isPathSeen === 'function' ? opts.isPathSeen : null;
    const edges = isPathSeen
        ? rawEdges.filter((e) => {
            const p = byId.get(e.source)?.path;
            return !p || !isPathSeen(p);
        })
        : rawEdges;
    if (!edges.length)
        return null;
    const baseCounts = getGraphBasenameCounts(w);
    const displayFile = (p) => {
        const b = basename(p);
        if ((baseCounts.get(b) || 0) <= 1)
            return b;
        if (dir) {
            const rel = relative(resolve(dir), resolve(dir, p)).replace(/\\/g, '/');
            if (rel && !rel.startsWith('..'))
                return rel;
        }
        return p.replace(/\\/g, '/');
    };
    const allItems = [...new Set(edges.map((e) => {
        const n = byId.get(e.source);
        const label = n ? `${n.name} (${displayFile(n.path)})` : e.source;
        return ` • ${e.relation} ← ${label}`;
    }))];
    const items = allItems.slice(0, cap);
    const more = allItems.length > cap ? `\n • +${allItems.length - cap} more` : '';
    const headerTarget = dir && (baseCounts.get(basename(filePath)) || 0) > 1
        ? (relative(resolve(dir), resolve(filePath)).replace(/\\/g, '/') || basename(filePath))
        : basename(filePath);
    const header = `[plexer] blast radius for ${headerTarget}, who depends on it:`;
    const maxBytes = typeof opts?.maxBytes === 'number' && Number.isFinite(opts.maxBytes) ? opts.maxBytes : Infinity;
    if (!Number.isFinite(maxBytes))
        return `${header}\n${items.join('\n')}${more}`;
    const kept = [];
    for (const item of items) {
        const candidate = `${header}\n${[...kept, item].join('\n')}`;
        if (Buffer.byteLength(candidate, 'utf8') > maxBytes)
            break;
        kept.push(item);
    }
    if (kept.length === 0)
        return null;
    const rem = allItems.length - kept.length;
    const remNote = rem > 0 ? `\n • +${rem} more` : '';
    const withRem = `${header}\n${kept.join('\n')}${remNote}`;
    return Buffer.byteLength(withRem, 'utf8') <= maxBytes ? withRem : `${header}\n${kept.join('\n')}`;
}
function selectDiverseCallSites(callSites, maxCs) {
    if (callSites.length <= maxCs)
        return callSites;
    const byFile = new Map();
    for (const cs of callSites) {
        const m = /\(([^():]+):L\d+/.exec(cs);
        const file = m ? m[1] : cs;
        const caller = (m ? cs.slice(0, m.index) : cs).trim();
        let entry = byFile.get(file);
        if (!entry) {
            entry = { seenCallers: new Set(), primary: [], repeats: [] };
            byFile.set(file, entry);
        }
        if (caller && !entry.seenCallers.has(caller)) {
            entry.seenCallers.add(caller);
            entry.primary.push(cs);
        }
        else {
            entry.repeats.push(cs);
        }
    }
    const queues = [...byFile.values()].map((e) => [...e.primary, ...e.repeats]);
    const selected = [];
    while (selected.length < maxCs) {
        let progressed = false;
        for (const q of queues) {
            if (!q.length)
                continue;
            selected.push(q.shift());
            progressed = true;
            if (selected.length >= maxCs)
                break;
        }
        if (!progressed)
            break;
    }
    return selected;
}
const HIGH_CONFIDENCE_SOURCE_CAP_BYTES = 3800;
const EXPLORATORY_MAP_CAP_BYTES = 1300;
const MAX_TURN0_INLINED_SPANS = 3;
const TRUNCATED_SNIPPET_RE = /… \(\+\d+ more lines|… \(excerpt|… \(\d+ lines omitted\)|… \(continued at /;

function countNumberedCodeLines(code) {
    let count = 0;
    for (const line of String(code ?? '').split('\n')) {
        if (/^L?\d+:/.test(line)) count++;
    }
    return count;
}

function hasExplicitPathHitMatch(ask) {
    const q = String(ask.query ?? '').toLowerCase();
    if (!q)
        return false;
    const refs = q.match(/[a-z0-9_.-]+\/[a-z0-9_./-]+|[a-z0-9_-]+\.(?:bb|c|cc|cjs|clj|cljc|cljs|cpp|cs|cts|cxx|dart|ex|exs|go|h|hh|hpp|java|js|jsx|kt|kts|lua|luau|mjs|ml|mli|mts|nix|php|py|pyi|r|rb|rs|sc|scala|sol|swift|ts|tsx|vue|zig|svelte|astro|md|sh|json|toml|yaml|yml)\b/g);
    if (!refs)
        return false;
    const hitFiles = (ask.hits ?? []).map((h) => String(h.pointer ?? '').split(':')[0].replace(/\\/g, '/').toLowerCase()).filter(Boolean);
    return refs.some((ref) => hitFiles.some((f) => f === ref || f.endsWith(`/${ref}`) || f.includes(ref)));
}

function compactPointerMapEdgeSummary(h) {
    const hasCounts = typeof h.callerCount === 'number' || typeof h.calleeCount === 'number';
    if (hasCounts && ((h.callerCount ?? 0) > 0 || (h.calleeCount ?? 0) > 0)) {
        const callers = (h.related ?? []).filter((r) => r.startsWith('←')).map((r) => r.slice(2).split(' (')[0].trim());
        const callees = (h.related ?? []).filter((r) => r.startsWith('→')).map((r) => r.slice(2).split(' (')[0].trim());
        const inPart = callers[0] ? `←${callers[0]}` : ((h.callerCount ?? 0) > 0 ? `${h.callerCount}←` : '');
        const outPart = callees[0] ? `→${callees[0]}` : ((h.calleeCount ?? 0) > 0 ? `${h.calleeCount}→` : '');
        const combined = [inPart, outPart].filter(Boolean).join(' ');
        if (combined.length <= 36)
            return combined;
        return (inPart && inPart.length <= 36) ? inPart : combined.slice(0, 36);
    }
    if (Array.isArray(h.related) && h.related.length > 0) {
        return h.related
            .slice(0, 2)
            .map((r) => r.replace(/\s*\([^)]*\)/g, '').replace(/\s+/g, ''))
            .join(' ')
            .slice(0, 36);
    }
    return '';
}

function formatExploratoryPointerMap(candidates, isEditPrompt = false, coEditPointers = undefined, coupledArtifacts = undefined) {
    const list = (candidates ?? []).slice(0, 8);
    if (!list.length)
        return null;
    const coupledLine = formatCoupledFooter(coupledArtifacts);
    const renderWithSigCap = (maxCands, sigCap) => {
        const sub = list.slice(0, maxCands);
        const lines = sub.map((h, i) => {
            const ptr = String(h.pointer ?? '').split(',')[0].trim();
            const spanM = /:((?:L?\d+)(?:-L?\d+)?)$/.exec(ptr);
            const file = spanM ? ptr.slice(0, spanM.index) : ptr;
            const span = spanM ? (spanM[1].startsWith('L') ? spanM[1] : `L${spanM[1].replace('-', '-L')}`) : '';
            const sym = String(h.title ?? '').split(' · ')[0].replace(/\s*\(named in prompt\)\s*$/, '').trim();
            const isFileHit = sym === file || sym === basename(file) || String(h.title ?? '').endsWith(' · file');
            const target = isFileHit ? (span ? `${file} (${span})` : file) : `${file}:${sym}${span ? ` (${span})` : ''}`;
            const rawSig = String(h.snippet ?? '').replace(/\s+/g, ' ').trim();
            const sig = rawSig ? (rawSig.length > sigCap ? `${rawSig.slice(0, sigCap - 1)}…` : rawSig) : '';
            const edgeNote = compactPointerMapEdgeSummary(h);
            return ` ${i + 1}. ${target}${sig ? ` — ${sig}` : ''}${edgeNote ? ` · ${edgeNote}` : ''}`;
        });
        const topSpans = sub
            .slice(0, 3)
            .map((h) => String(h.pointer ?? '').split(',')[0].trim())
            .filter(Boolean);
        const header = '[plexer] candidate map:';
        const coEdit = isEditPrompt && Array.isArray(coEditPointers) && coEditPointers.length > 0
            ? `\nlikely co-edits / tests: ${coEditPointers.slice(0, 3).join(', ')}`
            : '';
        const coupled = coupledLine ? `\n${coupledLine}` : '';
        const hint = topSpans.length > 0 ? `\nhint: plexer read ${topSpans.join(' ')}` : '';
        return `${header}\n${lines.join('\n')}${coEdit}${coupled}${hint}`;
    };
    for (const [maxCands, sigCap] of [[8, 52], [8, 34], [8, 18], [6, 24], [5, 16]]) {
        const rendered = renderWithSigCap(maxCands, sigCap);
        if (Buffer.byteLength(rendered, 'utf8') <= EXPLORATORY_MAP_CAP_BYTES)
            return rendered;
    }
    return renderWithSigCap(4, 16);
}

function stripDuplicateOtherSymbols(code, fileKey, seenSymbolFiles) {
    if (!code.includes('// other symbols in ')) return code;
    if (fileKey && seenSymbolFiles.has(fileKey)) {
        return code.replace(/\n*\/\/ other symbols in [^\n]+/g, '');
    }
    if (fileKey) seenSymbolFiles.add(fileKey);
    return code;
}

function truncatePrimaryCodeToBytes(code, pointer, sourceCapBytes) {
    const lines = code.split('\n');
    const ptr = String(pointer ?? '').split(',')[0].trim();
    const suffix = ptr ? `… (continued at ${ptr})` : '… (truncated)';
    const innerCap = Math.max(400, sourceCapBytes - Buffer.byteLength(suffix, 'utf8') - 8);
    const kept = [];
    let bytes = 0;
    for (const line of lines) {
        const lb = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? 1 : 0);
        if (bytes + lb > innerCap && kept.length > 0)
            break;
        kept.push(line);
        bytes += lb;
    }
    if (kept.length < lines.length)
        kept.push(suffix);
    return kept.join('\n');
}

function commitFittedCode(code, budgetState) {
    budgetState.inlinedCodeBytes += Buffer.byteLength(code, 'utf8');
    budgetState.inlinedCount += 1;
    budgetState.hasAnyCode = true;
    return code;
}

function fitHitCodeToBudget(h, n, fileKey, seenSymbolFiles, sourceCapBytes, budgetState) {
    const maxSpans = budgetState.maxInlinedSpans ?? MAX_TURN0_INLINED_SPANS;
    if (h.alreadySeen || budgetState.inlinedCount >= maxSpans)
        return undefined;
    if (!h.code)
        return h.code;
    let code = stripDuplicateOtherSymbols(h.code, fileKey, seenSymbolFiles);
    if (!Number.isFinite(sourceCapBytes))
        return commitFittedCode(code, budgetState);
    while ((n > 0 || code.includes('\n\n// ')) && budgetState.inlinedCodeBytes + Buffer.byteLength(code, 'utf8') > sourceCapBytes && code.includes('\n\n// ')) {
        code = code.slice(0, code.lastIndexOf('\n\n// '));
    }
    const cBytes = Buffer.byteLength(code, 'utf8');
    if (n > 0 && budgetState.inlinedCodeBytes + cBytes > sourceCapBytes)
        return undefined;
    if (budgetState.inlinedCount > 0 && TRUNCATED_SNIPPET_RE.test(code) && countNumberedCodeLines(code) < 35)
        return undefined;
    if (n === 0 && cBytes > sourceCapBytes)
        code = truncatePrimaryCodeToBytes(code, h.pointer, sourceCapBytes);
    return commitFittedCode(code, budgetState);
}

function packCompactGroupedCallSites(callSites, maxEntries = 26, maxLineChars = 220, maxLines = Infinity) {
    const byFile = new Map();
    const list = callSites.slice(0, maxEntries);
    for (const cs of list) {
        const m = /^([^(\n]+?)\s*\(([^():]+):(L\d+(?:-L\d+)?)\)(.*)$/.exec(cs);
        if (!m) {
            (byFile.get('_other') ?? byFile.set('_other', []).get('_other')).push(cs);
            continue;
        }
        const [, caller, file, , rest] = m;
        const lineM = /→\s*(L\d+):\s*(.+)$/.exec(rest);
        const entry = lineM ? `${caller.trim()}@${lineM[1]}: ${lineM[2].trim().slice(0, 56)}` : caller.trim();
        (byFile.get(file) ?? byFile.set(file, []).get(file)).push(entry);
    }
    const out = [];
    let shownEntries = 0;
    for (const [file, items] of byFile) {
        if (out.length >= maxLines) break;
        const raw = file === '_other' ? items.join(' | ') : `${file}: ${items.join('; ')}`;
        out.push(raw.length > maxLineChars ? `${raw.slice(0, maxLineChars - 1)}…` : raw);
        shownEntries += items.length;
    }
    return { lines: out, shownCount: shownEntries };
}

function formatBlockRelatedLines(h, codeToRender, i, opts) {
    if (!h.related?.length || (!codeToRender && i >= 2))
        return '';
    const hitPtrs = opts?._hitPtrs;
    const relItems = hitPtrs
        ? h.related.filter((r) => {
            const rm = /\(([^():]+:L?\d+(?:-L?\d+)?)\)/.exec(String(r));
            return !rm?.[1] || !hitPtrs.has(rm[1]);
        })
        : h.related;
    const shownRel = (relItems.length > 0 ? relItems : h.related)
        .slice(0, 4)
        .map((r) => String(r).replace(/\s+\(/g, '('));
    return `\n  rel: ${shownRel.join(', ')}`;
}

function formatBlockCallSiteLines(h, geminiProfile) {
    let out = `\n  call sites (${h.callSites.length}):`;
    let shownCount = 0;
    if (h.wantsCallSites && h.callSites.length > 12) {
        const packed = geminiProfile
            ? packCompactGroupedCallSites(h.callSites, 34, 240, Infinity)
            : packCompactGroupedCallSites(h.callSites, 12, 160, 4);
        shownCount = packed.shownCount;
        for (const line of packed.lines)
            out += `\n    ← ${line}`;
    } else {
        const selected = selectDiverseCallSites(h.callSites, geminiProfile ? (h.wantsCallSites ? 24 : 6) : (h.wantsCallSites ? 12 : 4));
        shownCount = selected.length;
        for (const cs of selected)
            out += `\n    ← ${cs}`;
    }
    if (h.callSites.length > shownCount) {
        const symName = String(h.title ?? '').split(' · ')[0].replace(/\s*\(named in prompt\)\s*$/, '').trim() || '<sym>';
        out += `\n    … +${h.callSites.length - shownCount} more (\`plexer callers ${symName}\`)`;
    }
    return out;
}

function formatSingleRetrievalBlock(h, num, i, ptr, fileKey, codeToRender, isEditPrompt, seenSymbolFiles, opts = {}) {
    if (h.alreadySeen) {
        const seenTag = /^\/\/\s*(\[(?:seen:|already in session context:)[^\]]+\])/.exec(String(h.code ?? '').trim())?.[1]
            || '[seen]';
        return `${num}. ${h.title}: ${ptr} — ${seenTag}`;
    }
    // Hits #4+ degrade to ultra-compact 1-line pointers (~35-45B each).
    if (num >= 4 && !codeToRender) {
        const sym = String(h.title ?? '').split(' · ')[0].replace(/\s*\(named in prompt\)\s*$/, '').trim();
        return sym && !ptr.startsWith(sym) ? `${num}. ${sym}: ${ptr}` : `${num}. ${ptr}`;
    }
    const snip = (h.snippet ?? '').replace(/\s+/g, ' ').trim().slice(0, 110);
    const redundant = isRedundantSnippet(snip, codeToRender);
    const geminiProfile = Boolean(opts?.geminiProfile);
    const completeTag = geminiProfile && codeToRender && h.completeSpan && !codeToRender.includes('… (+') && !codeToRender.includes('… (')
        ? (h.fileLines ? ` (complete · ${h.fileLines}L file)` : ' (complete)')
        : '';
    let b = `${num}. ${h.title}: ${ptr}${completeTag}`;
    if (snip && !redundant && (!isEditPrompt || !codeToRender))
        b += `\n  ${snip}`;
    b += formatBlockRelatedLines(h, codeToRender, i, opts);
    const showCallSites = codeToRender && h.callSites?.length && (
        h.wantsCallSites ||
        (isEditPrompt && (geminiProfile ? (i < 2 && h.callSites.length <= 6) : (i === 0 && h.callSites.length <= 4)))
    );
    if (showCallSites)
        b += formatBlockCallSiteLines(h, geminiProfile);
    if (h.otherSymbols && !codeToRender && i < 3 && (!fileKey || !seenSymbolFiles.has(fileKey))) {
        if (fileKey) seenSymbolFiles.add(fileKey);
        b += `\n  syms: ${h.otherSymbols.split(', ').slice(0, 5).join(', ')}`;
    }
    if (codeToRender)
        b += `\n\`\`\`\n${codeToRender}\n\`\`\``;
    return b;
}

function collectAllowedCallerFiles(hits, opts, isEditPrompt) {
    const callerHit0 = opts?.geminiProfile && !isEditPrompt && hits[0]?.wantsCallSites && (hits[0]?.callSites?.length ?? 0) >= 6
        ? hits[0]
        : null;
    if (!callerHit0) return null;
    const allowed = new Set();
    const primaryFile = String(callerHit0.pointer ?? '').split(':')[0];
    if (primaryFile) allowed.add(primaryFile);
    for (const cs of callerHit0.callSites ?? []) {
        const m = /\(([^():]+):L?\d+/.exec(String(cs)) ?? /(?:^|\s)([^\s():]+):L?\d+/.exec(String(cs));
        if (m?.[1]) allowed.add(m[1]);
    }
    return allowed;
}

function retrievalBody(hits, isEditPrompt = false, coEditPointers = undefined, sourceCapBytes = Infinity, opts = {}, coupledArtifacts = undefined) {
    if (!hits.length || hits.every((h) => h.alreadySeen))
        return null;
    let ranked = 0;
    const budgetState = {
        inlinedCodeBytes: 0,
        inlinedCount: 0,
        hasAnyCode: false,
        maxInlinedSpans: opts?.maxInlinedSpans ?? MAX_TURN0_INLINED_SPANS,
    };
    const seenSymbolFiles = new Set();
    const allowedCallerFiles = collectAllowedCallerFiles(hits, opts, isEditPrompt);
    const promptText = String(opts?.prompt ?? '');
    const hitPtrs = new Set(hits.map((h) => String(h.pointer ?? '').split(',')[0].trim()).filter(Boolean));
    const renderOpts = opts && typeof opts === 'object' ? { ...opts, _hitPtrs: hitPtrs } : { _hitPtrs: hitPtrs };
    const blocks = hits.map((h, n) => {
        // Pinned hits are numbered but don't consume the ranked hits' "top result" slots
        // (which earn the related / call-site lines below).
        const i = h.pinned ? Infinity : ranked++;
        const ptr = (h.pointer ?? '').split(',')[0].trim();
        const fileKey = ptr.split(':')[0];
        const isPromptNamed = Boolean(
            h.pinned
            || String(h.title ?? '').includes('(named in prompt)')
            || (promptText && fileKey && (promptText.includes(fileKey) || promptText.includes(basename(fileKey)))),
        );
        const effectiveHit = (allowedCallerFiles && n >= 1 && h.code && (!fileKey || (!allowedCallerFiles.has(fileKey) && !isPromptNamed)))
            ? { ...h, code: undefined }
            : h;
        const codeToRender = fitHitCodeToBudget(effectiveHit, n, fileKey, seenSymbolFiles, sourceCapBytes, budgetState);
        return formatSingleRetrievalBlock(effectiveHit, n + 1, i, ptr, fileKey, codeToRender, isEditPrompt, seenSymbolFiles, renderOpts);
    });
    const header = budgetState.hasAnyCode
        ? (opts?.planMode && isEditPrompt
            ? '[plexer] plan targets (read-only — cite file:Lx-Ly in exit_plan_mode, no code reprints):'
            : (opts?.suppressNudge
                ? (isEditPrompt
                    ? '[plexer] targets (use spans directly):'
                    : '[plexer] context (use spans directly):')
                : (opts?.geminiProfile
                    ? (isEditPrompt
                        ? '[plexer] targets (edit spans directly):'
                        : '[plexer] context (cite `file:Lx-Ly`, 0 calls if answered):')
                    : (isEditPrompt
                        ? '[plexer] targets:'
                        : '[plexer] context:'))))
        : '[plexer] pointers:';
    const coEditFooter = isEditPrompt && Array.isArray(coEditPointers) && coEditPointers.length > 0
        ? `\nlikely co-edits / tests: ${coEditPointers.join(', ')}`
        : '';
    const coupledLine = formatCoupledFooter(coupledArtifacts);
    const coupledFooter = coupledLine ? `\n${coupledLine}` : '';
    return `${header}\n${blocks.join('\n')}${coEditFooter}${coupledFooter}`;
}
function allowsExploratoryCode(ask) {
    const cov = ask.coverage ?? 0;
    const strong = ask.coverageStrong ?? 0;
    if (cov >= 0.60 && strong >= 0.24)
        return true;
    const isEdit = Boolean(ask.isEditPrompt || ask.editEnvelope);
    return isEdit && cov >= 0.38 && strong >= 0.20;
}

function parsePointerRange(pointer) {
    const m = /^([^:,]+):L?(\d+)(?:-L?(\d+))?/.exec(String(pointer ?? '').trim());
    if (!m) return null;
    const start = Number(m[2]);
    const end = m[3] ? Number(m[3]) : start;
    return Number.isFinite(start) && Number.isFinite(end) && end >= start
        ? { file: m[1], start, end }
        : null;
}

function dropSubsumedHits(allHits) {
    if (!Array.isArray(allHits) || allHits.length <= 1) return allHits;
    const coveredByFile = new Map();
    const out = [];
    for (const h of allHits) {
        const range = parsePointerRange(h?.pointer);
        if (!h?.pinned && !h?.code && range) {
            const spans = coveredByFile.get(range.file);
            if (spans && spans.some(([s, e]) => range.start >= s && range.end <= e)) {
                continue;
            }
        }
        out.push(h);
        if (h?.code && range && !h.alreadySeen) {
            const list = coveredByFile.get(range.file) ?? [];
            list.push([range.start, range.end]);
            coveredByFile.set(range.file, list);
        }
    }
    return out;
}

export function formatRetrieval(ask, cap = 5, opts = {}) {
    const rawHits = ask.hits ?? [];
    const allHits = dropSubsumedHits(rawHits);
    const hasPinned = allHits.some((h) => h.pinned);
    const isEdit = Boolean(ask.isEditPrompt || ask.editEnvelope);
    if (ask.confidenceTier === 'exploratory' && !hasPinned && !allowsExploratoryCode(ask)) {
        const candidates = (ask.candidateMap?.length ? ask.candidateMap : allHits).slice(0, 8);
        return formatExploratoryPointerMap(candidates, isEdit, ask.coEditPointers, ask.coupledArtifacts);
    }
    // Pinned (named-in-prompt) definitions ride on top of the ranked cap.
    const pinned = allHits.filter((h) => h.pinned).length;
    const hits = allHits.slice(0, cap + pinned);
    if (!hits.length)
        return null;
    const highCap = opts?.geminiProfile
        ? (opts?.narrowPrompt ? 2800 : (opts?.fastProfile ? 3400 : (opts?.xhighProfile ? 4400 : 4200)))
        : HIGH_CONFIDENCE_SOURCE_CAP_BYTES;
    const pinnedCap = Math.round(highCap * 1.6);
    const sourceCapBytes = hasPinned ? pinnedCap : highCap;
    const maxInlinedSpans = ask.multiQuery && (ask.queryCount ?? 0) >= 2
        ? Math.max(MAX_TURN0_INLINED_SPANS, Math.min(ask.queryCount, 4))
        : MAX_TURN0_INLINED_SPANS;
    return retrievalBody(hits, isEdit, ask.coEditPointers, sourceCapBytes, { ...opts, maxInlinedSpans }, ask.coupledArtifacts);
}
/** How many recently-injected pointers the novelty gate remembers per session. */
const INJECTED_POINTERS_CAP = 40;
function trimFollowUpHitCode(h, idx, maxBytes = 1500) {
    if (!h.code)
        return h;
    if (idx > 0)
        return { ...h, code: undefined };
    if (Buffer.byteLength(h.code, 'utf8') <= maxBytes)
        return h;
    const lines = h.code.split('\n');
    const acc = [];
    let bytes = 0;
    const innerCap = Math.max(400, maxBytes - 60);
    for (const line of lines) {
        const lb = Buffer.byteLength(line, 'utf8') + 1;
        if (bytes + lb > innerCap && acc.length > 0)
            break;
        acc.push(line);
        bytes += lb;
    }
    if (acc.length < lines.length && h.pointer)
        acc.push(`… (continued at ${String(h.pointer).split(',')[0].trim()})`);
    return { ...h, code: acc.join('\n') };
}

function recordFreshRetrieval(ask, s, fresh, cap, exploratory = false, opts = {}) {
    if (!fresh.length)
        return null;
    const payload = exploratory ? { ...ask, hits: fresh, candidateMap: fresh } : { ...ask, hits: fresh };
    const txt = formatRetrieval(payload, cap, opts);
    if (!txt)
        return null;
    const recordCap = exploratory ? cap : cap + fresh.filter((h) => h.pinned).length;
    s.injectedPointers = [...(s.injectedPointers ?? []), ...fresh.slice(0, recordCap).map((h) => h.pointer)]
        .slice(-INJECTED_POINTERS_CAP);
    return txt;
}

function formatCompactPointerOnlyBlock(hits, maxBytes = 800) {
    const header = '[plexer] pointers:';
    const lines = [];
    for (const h of (hits ?? []).slice(0, 5)) {
        const ptr = String(h?.pointer ?? '').split(',')[0].trim();
        if (!ptr) continue;
        const snip = String(h?.snippet ?? '').replace(/\s+/g, ' ').trim().slice(0, 64);
        const line = ` ${lines.length + 1}. ${h.title}: ${ptr}${snip ? ` — ${snip}` : ''}`;
        const next = `${header}\n${[...lines, line].join('\n')}`;
        if (lines.length > 0 && Buffer.byteLength(next, 'utf8') > maxBytes) break;
        if (Buffer.byteLength(next, 'utf8') > maxBytes) {
            const shortLine = ` ${lines.length + 1}. ${h.title}: ${ptr}`;
            if (Buffer.byteLength(`${header}\n${shortLine}`, 'utf8') <= maxBytes) lines.push(shortLine);
            break;
        }
        lines.push(line);
    }
    return lines.length > 0 ? `${header}\n${lines.join('\n')}` : null;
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
    const topRawSym = String(topHit?.title ?? '').split(' · ')[0] ?? '';
    const topBareSym = (topRawSym.split(/[.:#]/).pop() ?? topRawSym).toLowerCase();
    const isEdit = Boolean(ask.isEditPrompt || ask.editEnvelope);
    if (isEdit && broad >= 0.10 && (topHit?.callSites?.length ?? 0) > 0 && isBacktickedInPrompt(rawPrompt, topBareSym)) {
        return true;
    }
    if (ask.confidenceTier === 'high' && (topHit?.score ?? 0) >= 0.6) {
        const top3 = (ask.hits ?? []).slice(0, 3);
        const hasBacktickedHit = top3.some((h) => {
            const rawSym = String(h?.title ?? '').split(' · ')[0] ?? '';
            const bare = (rawSym.split(/[.:#]/).pop() ?? rawSym).toLowerCase();
            return bare.length >= 3 && isBacktickedInPrompt(rawPrompt, bare);
        });
        if (hasBacktickedHit) return true;
    }
    const rejectGenericCollision = Boolean(topBareSym && GENERIC_MEMBER_NAMES.has(topBareSym))
        && !explicitPathMatch && strong < 0.25 && broad < 0.35;
    if (rejectGenericCollision)
        return false;
    return strong >= 0.15
        || (strong >= STRONG_FLOOR && broad >= 0.22)
        || explicitPathMatch
        || (strong >= 0.08 && broad >= HIGH_FLOOR);
}

function selectFollowUpRetrievalHits(orderedHits, seen, lexical, coverageStrong, warmSession = false) {
    const freshPins = orderedHits.filter((h) => h.pinned && !seen.has(h.pointer));
    const topRanked = orderedHits.find((h) => !h.pinned);
    const freshTopRanked = topRanked && !seen.has(topRanked.pointer) && (!lexical || coverageStrong >= 0.20)
        ? [topRanked]
        : [];
    const maxBytes = warmSession ? 1200 : 1500;
    return [...freshPins, ...freshTopRanked].slice(0, 2).map((h, idx) => trimFollowUpHitCode(h, idx, maxBytes));
}

export function relevantRetrieval(ask, s, cap = 4, opts = {}) {
    if (!(ask.hits ?? []).length)
        return null;
    const isFollowUp = Boolean(opts.followUp ?? ((s?.injectedPointers?.length ?? 0) > 0 && opts.followUp !== false));
    const lexical = typeof ask.coverage === 'number' || typeof ask.coverageStrong === 'number';
    const hasPinned = ask.hits.some((h) => h.pinned);
    const explicitPathMatch = hasExplicitPathHitMatch(ask);
    const rawPrompt = opts?.prompt ?? ask._rawPrompt ?? '';
    const emissionMode = classifyTurn0EmissionMode(rawPrompt, ask, {
        hasPinned,
        hasExplicitPathMatch: explicitPathMatch,
        repoFileCount: ask?.repoFileCount ?? 0,
    });
    if (emissionMode === 'suppress')
        return null;
    if (lexical && !hasPinned && !hasSubstantialLexicalRetrieval(ask, explicitPathMatch, rawPrompt))
        return null;

    const nonDeclHits = ask.hits.filter((h) => !/\.d\.[cm]?ts(?::|$)/i.test(String(h?.pointer ?? '')));
    const orderedHits = nonDeclHits.length > 0 && nonDeclHits.length < ask.hits.length
        ? [...nonDeclHits, ...ask.hits.filter((h) => /\.d\.[cm]?ts(?::|$)/i.test(String(h?.pointer ?? '')))]
        : ask.hits;
    const seen = new Set(s.injectedPointers ?? []);
    if (isFollowUp) {
        const warmSession = (s.injectedPointers?.length ?? 0) >= 6;
        const followUpHits = selectFollowUpRetrievalHits(orderedHits, seen, lexical, ask.coverageStrong ?? 0, warmSession);
        return recordFreshRetrieval(ask, s, followUpHits, 2, false, opts);
    }
    if (emissionMode === 'pointer_only') {
        const fresh = orderedHits.filter((h) => !seen.has(h.pointer));
        const txt = formatCompactPointerOnlyBlock(fresh, 800);
        if (!txt) return null;
        s.injectedPointers = [...(s.injectedPointers ?? []), ...fresh.slice(0, 5).map((h) => h.pointer)].slice(-INJECTED_POINTERS_CAP);
        const coupledLine = formatCoupledFooter(ask.coupledArtifacts);
        return coupledLine ? `${txt}\n${coupledLine}` : txt;
    }
    if (ask.confidenceTier === 'exploratory' && !hasPinned && !allowsExploratoryCode(ask)) {
        const pool = ask.candidateMap?.length ? ask.candidateMap : orderedHits;
        return recordFreshRetrieval(ask, s, pool.filter((h) => !seen.has(h.pointer)), 8, true, opts);
    }
    const isEdit = Boolean(ask.isEditPrompt || ask.editEnvelope);
    const effectiveCap = (opts?.geminiProfile && isEdit) ? Math.min(cap, opts?.narrowPrompt ? 3 : 4) : cap;
    return recordFreshRetrieval(ask, s, orderedHits.filter((h) => !seen.has(h.pointer)), effectiveCap, false, opts);
}
export function formatOrientation(indexMd, budgetBytes = 0, staleNote) {
    const banner = staleNote ? `${staleNote}\n\n` : "";
    if (budgetBytes <= 0) {
        return `${banner}[plexer] This repo is indexed by plexer.`;
    }
    return `${banner}[plexer] This repo is indexed by plexer. Commands: \`plexer ask\`, \`callers\`, \`read <file:Lx-Ly|sym>\`, \`skeleton\`, \`grep\` for exact <n>: spans.`;
}
export function renderSubagent(agentName, session) {
    const q = session?.perAgentQuery?.[agentName];
    const tail = q ? SEP + C.muted('plexer: ') + C.text(q) : '';
    return C.muted('◤ ') + C.indigo(agentName) + tail;
}
