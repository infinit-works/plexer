/**
 * Named-definition pinning for the prompt hook (`src/hooks/prompt/claude-pin.js`).
 */
import { basename, join, resolve } from 'node:path';
import { isWithinRoot, tryReadFileSync, tryRealpath, tryStatSync } from '../../util/fs.js';
import { isContextEdge } from '../../util/graph-types.js';
import { isGeneratedPath, isTestPath } from '../../util/paths.js';
import { GENERIC_MEMBER_NAMES } from '../../util/id.js';
import { escapeRegExp, fmtLine, hasInlinedLine, LINE_PREFIX_RE, resolveSafeRepoFile, spanRange } from '../../util/spans.js';

const DEF_KINDS = new Set(['function', 'method', 'class', 'type', 'interface', 'struct', 'enum', 'trait', 'impl', 'variable', 'const', 'constant', 'field', 'doc']);
const VALUE_KINDS = new Set(['variable', 'const', 'constant', 'field']);
const STOP = new Set('true false nil null none undefined self this super return function local string number boolean table object array thread any void never unknown error print require import export async await const type new init main index value values data name args opts options config result callback tuple struct union enum class interface trait impl field method file files path plexer repr'.split(' '));
const LITERAL_STOP = new Set(['true', 'false', 'nil', 'null', 'none', 'undefined', 'self', 'this', 'super']);
const MAX_PIN_LINES = 85;
const COMPOUND_ID_RE = /[a-z][A-Z]|[A-Z][a-z0-9]+[A-Z]|[A-Za-z0-9]_[A-Za-z0-9]/;
const FILE_EXT_SPAN_RE = /^[\w.-]+\.(?:[jt]sx?|mjs|cjs|mts|cts|py[iw]?|go|rs|java|kt[sm]?|swift|php|rb|lua[uc]?|c|h|cc|hh|cpp|hpp|cs|r|rmd|sql|sh|bash|zsh|ps1|jsonc?|ya?ml|toml|xml|html?|css|scss|less|md|mdx|txt|csv|tsv|svg|png|jpe?g|gif|webp|ico|lock|cfg|ini|env|conf|log|sqlite|db|wasm|map|sum|mod)$/i;
const PIN_CONTRACT_OUT_RELS = new Set(['implements', 'extends', 'types']);
const PIN_CALL_OUT_RELS = new Set(['calls', 'interface_dispatch', 'references']);
const PIN_IN_RELS = new Set(['calls', 'interface_dispatch', 'imports', 'implements', 'extends', 'types', 'references']);
const PIN_CTOR_KINDS = new Set(['struct', 'type', 'class', 'interface', 'trait']);

export function namedIdentifiers(prompt) {
    const text = String(prompt ?? '').replace(/^Working directory:.*$/gm, '');
    const found = new Map();
    const record = (name, strength, owner = null, qual = null) => {
        if (!name || (name.length < (qual ? 3 : 4) && !owner) || LITERAL_STOP.has(name.toLowerCase()) || (!qual && STOP.has(name.toLowerCase())) || /^\d/.test(name)) return;
        const key = owner ? `${owner}#${name}` : qual ? `${qual}.${name}` : name;
        const e = found.get(key) ?? { name, owner, ...(qual ? { qual } : {}), strength: 0, order: found.size };
        e.strength += strength;
        found.set(key, e);
    };
    for (const m of text.matchAll(/`([A-Za-z_][A-Za-z0-9_]*)`\s+in\s+`([A-Za-z_][A-Za-z0-9_]*)`/g)) record(m[1], 3, m[2]);
    for (const m of text.matchAll(/`([^`\n]{1,160})`/g)) {
        const span = m[1].trim();
        if (span.includes('/') || span.includes('@') || FILE_EXT_SPAN_RE.test(span) || /^--?[\w-]+$/.test(span) || /^plexer\s+/i.test(span)) continue;
        for (const id of span.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
            const idx = id.index ?? 0;
            const after = span.slice(idx + id[0].length);
            if (/^[.:][A-Za-z_]/.test(after) && !/^[A-Z]/.test(id[0])) continue;
            const qual = /([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)[.:]$/.exec(span.slice(0, idx))?.[1] ?? null;
            record(id[0], /^\s*\(/.test(after) ? 2 : 1, null, qual);
        }
    }
    for (const m of text.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+)\b/g)) {
        if (FILE_EXT_SPAN_RE.test(m[1]) || !/[A-Z]/.test(m[1])) continue;
        const dot = m[1].lastIndexOf('.');
        record(m[1].slice(dot + 1), 1, null, m[1].slice(0, dot));
    }
    for (const m of text.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\(/g)) {
        const idx = m.index ?? 0;
        if (idx > 0 && /[/:]/.test(text[idx - 1])) continue;
        record(m[1], /^\([^)\n]{0,80}\)/.test(text.slice(idx + m[0].length - 1)) ? 1 : 0);
    }
    for (const m of text.matchAll(/\b([A-Z][A-Z0-9]*_[A-Z0-9_]+)\b/g)) if (m[1].length >= 4) record(m[1], 1);
    return [...found.values()].filter((x) => x.strength > 0);
}

function isEligiblePinBareNode(n, bareExact) {
    if (!n?.path || !DEF_KINDS.has(n.kind) || isTestPath(n.path) || isGeneratedPath(n.path)) return false;
    const sp = spanRange(n.span);
    if (!sp || (VALUE_KINDS.has(n.kind) && sp.end - sp.start < 2 && !(n.kind === 'field' && n.owner))) return false;
    return String(n.name ?? '').split(/[.:#]/).pop() === bareExact;
}

function getByBareNameIndex(graph) {
    if (graph?._byBareName) return graph._byBareName;
    if (graph?.byBareName) {
        return {
            has: (name) => Boolean(name && graph.byBareName.get(String(name).toLowerCase())?.some((n) => isEligiblePinBareNode(n, name))),
            get: (name) => (name ? (graph.byBareName.get(String(name).toLowerCase()) ?? []).filter((n) => isEligiblePinBareNode(n, name)) : []),
        };
    }
    const m = new Map();
    for (const n of graph.nodes) {
        const bare = String(n.name ?? '').split(/[.:#]/).pop();
        if (bare && isEligiblePinBareNode(n, bare)) (m.get(bare) ?? m.set(bare, []).get(bare)).push(n);
    }
    graph._byBareName = m;
    return m;
}

export function uniqueDefinitionLocation(root, graph, name) {
    const nodes = graph?.byBareName?.get(name.toLowerCase());
    if (nodes?.length !== 1) return null;
    const node = nodes[0];
    if (node.name !== name || node.kind === 'doc' || !isEligiblePinBareNode(node, name)) return null;
    const path = join(root, node.path);
    const stat = tryStatSync(path);
    if (!stat?.isFile() || stat.size > 1024 * 1024 || !isWithinRoot(path, root)) return null;
    const span = spanRange(node.span);
    const lines = tryReadFileSync(path)?.split(/\r?\n/, span.start);
    if (!lines?.[span.start - 1]?.match(new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`))) return null;
    return { file: node.path, pointer: `${node.path}:L${span.start}-L${span.end}`, name, kind: node.kind };
}

export function mentionsRepoPath(text, path) {
    if (!path?.includes('/') || !text.includes(path)) return false;
    return new RegExp(`(?:^|[\\s\x60'"(\\[=:])(?:\\./)?${escapeRegExp(path)}(?=$|[\\s\x60'")\\]:,;!?]|\\.(?=\\s|$))`).test(text);
}

function disambiguateOverloadedDefs(graph, defs, fileNamedInPrompt, topHints, hints, compound) {
    const explicit = defs.filter((n) => fileNamedInPrompt(n.path, true));
    if (explicit.length) return explicit;
    let strong = defs.filter((n) => fileNamedInPrompt(n.path) || topHints.has(n.path));
    if (strong.length > 1) {
        const exp = strong.filter((n) => n.exported || fileNamedInPrompt(n.path));
        if (exp.length > 0 && exp.length < strong.length) strong = exp;
    }
    if (strong.length > 0) return strong;
    if (defs.length <= 2) return compound ? defs.filter((n) => hints.has(n.path)) : [];
    if (!compound) return [];
    const scored = defs.map((n) => {
        const sp = spanRange(n.span);
        const inList = graph?._inEdges ? (graph._inEdges.get(n.id) ?? []) : (graph?.edges ?? []).filter((e) => e.target === n.id);
        const incoming = inList.filter((e) => e.relation === 'calls' || e.relation === 'interface_dispatch' || e.relation === 'references' || e.relation === 'implements').length;
        const nonTest = !isTestPath(n.path);
        const score = (nonTest ? 2 : -10) + (n.exported ? 4 : 0) + Math.min(12, incoming) + ((sp && sp.end - sp.start >= 2) ? 2 : 0) + (hints.has(n.path) ? 2 : 0);
        return { n, nonTest, incoming, score };
    }).sort((a, b) => b.score - a.score || Number(Boolean(a.n.dependency)) - Number(Boolean(b.n.dependency)) || b.incoming - a.incoming);
    if (scored[0] && scored[1] && scored[0].nonTest && scored[0].n.exported && scored[0].score >= scored[1].score + 3) return [scored[0].n];
    const hinted = defs.filter((n) => hints.has(n.path));
    return hinted.length === 1 ? hinted : [];
}

function narrowPinDefsForId(id, byBare, graph, fileNamedInPrompt, topHints, hints, hasHintFiles) {
    let defs = byBare.get(id.name) ?? [];
    if (defs.length > 1) {
        const code = defs.filter((n) => n.kind !== 'doc');
        const step1 = code.length ? code : defs;
        const impl = step1.filter((n) => !/\.d\.[cm]?ts$/i.test(String(n.path ?? '')));
        defs = impl.length ? impl : step1;
    }
    if (id.owner) defs = defs.filter((n) => n.owner === id.owner || (!n.owner && typeof n.id === 'string' && n.id.endsWith(`#${id.owner}.${id.name}`)));
    if (!defs.length) return [];

    let qualMatched = false;
    if (id.qual) {
        const qLow = id.qual.toLowerCase();
        const idTail = `${id.qual}.${id.name}`.toLowerCase();
        const ownerDefs = defs.filter((n) =>
            (n.owner && (n.owner.toLowerCase() === qLow || (!qLow.includes('.') && n.owner.toLowerCase().endsWith(`.${qLow}`))))
            || n.id.toLowerCase().endsWith(`#${idTail}`)
            || (n.signature && (n.signature.includes(`${id.qual}.${id.name}`) || n.signature.includes(`${id.qual}:${id.name}`))),
        );
        const qualDefs = ownerDefs.length ? ownerDefs : (!qLow.includes('.') ? defs.filter((n) => basename(n.path).replace(/\.[a-z0-9]+$/i, '').toLowerCase() === qLow) : []);
        qualMatched = qualDefs.length > 0;
        if (defs.length > 1 && !qualMatched && (!COMPOUND_ID_RE.test(id.name) || GENERIC_MEMBER_NAMES.has(id.name.toLowerCase()))) return [];
        if (defs.length > 1 && qualMatched) defs = qualDefs;
    }
    if (!qualMatched && !id.owner) defs = defs.filter((n) => !VALUE_KINDS.has(n.kind) || ((spanRange(n.span)?.end ?? 0) - (spanRange(n.span)?.start ?? 0) >= 2));
    if (!defs.length) return [];

    const compound = COMPOUND_ID_RE.test(id.name) || Boolean(id.owner || qualMatched || (defs.length === 1 && id.qual));
    if (defs.length > 1) {
        defs = disambiguateOverloadedDefs(graph, defs, fileNamedInPrompt, topHints, hints, compound);
        return defs.length > 0 && defs.length <= 2 ? defs : [];
    }
    if (hasHintFiles && !fileNamedInPrompt(defs[0].path) && !(compound ? hints : topHints).has(defs[0].path)) return [];
    return defs;
}

export function resolveNamedDefinitions(graph, prompt, { maxPins = 3, hintFiles = [] } = {}) {
    if (!graph?.nodes?.length) return [];
    const ids = namedIdentifiers(prompt);
    if (!ids.length) return [];
    const byBare = getByBareNameIndex(graph);
    const promptText = String(prompt).replaceAll('\\', '/');
    const hints = new Set(hintFiles);
    const topHints = new Set(hintFiles.slice(0, 2));
    const fileNamedInPrompt = (p, exactPath = false) => {
        if (exactPath) return mentionsRepoPath(promptText, p);
        const base = basename(p);
        const stem = base.replace(/\.[a-z0-9]+$/i, '');
        return promptText.includes(base) || (stem.length >= 8 && COMPOUND_ID_RE.test(stem) && promptText.includes(stem));
    };
    const out = [];
    const seenSpan = new Set();
    for (const id of ids) {
        for (const node of narrowPinDefsForId(id, byBare, graph, fileNamedInPrompt, topHints, hints, hintFiles.length > 0)) {
            const sp = spanRange(node.span);
            if (!sp || sp.end - sp.start > ((node.kind === 'function' || node.kind === 'method') ? 260 : MAX_PIN_LINES)) continue;
            const key = `${node.path}:${sp.start}`;
            if (seenSpan.has(key)) continue;
            seenSpan.add(key);
            out.push({ node, name: id.name, owner: id.owner, qual: id.qual, strength: id.strength, order: id.order, a: sp.start, b: sp.end });
        }
    }
    const droppedOwners = new Set();
    for (const p of out) {
        const ownerName = p.owner ?? p.qual;
        const container = ownerName && out.find((q) => q !== p && q.node.path === p.node.path && q.node.name === ownerName && (q.node.kind === 'struct' || q.node.kind === 'class'));
        if (!container || (p.a >= container.a && p.b <= container.b && p.b <= container.a + 43)) continue;
        droppedOwners.add(container);
        if (p.a > container.b && p.a - container.b <= 30) {
            if (p.b - p.a <= 12) p.a = Math.max(1, container.b - 1);
            else if (container.b - container.a <= 25) p.a = container.a;
        }
    }
    const kept = out
        .filter((p) => !droppedOwners.has(p) && !out.some((q) => q !== p && !droppedOwners.has(q) && q.node.path === p.node.path && q.a <= p.a && p.b <= q.b && q.b - q.a <= MAX_PIN_LINES))
        .sort((x, y) => y.strength - x.strength || (hints.has(y.node.path) ? 1 : 0) - (hints.has(x.node.path) ? 1 : 0) || x.order - y.order);
    const ordered = [];
    const deferred = [];
    const seenFiles = new Set();
    for (const p of kept) {
        if (!seenFiles.has(p.node.path) || p.strength >= 2) { seenFiles.add(p.node.path); ordered.push(p); }
        else deferred.push(p);
    }
    return [...ordered, ...deferred].slice(0, maxPins);
}

function readCachedLines(root, relPath, cache) {
    if (cache.has(relPath)) return cache.get(relPath);
    let absRoot = cache._absRoot;
    let realRoot = cache._realRoot;
    if (absRoot === undefined) {
        absRoot = root ? resolve(root) : null;
        realRoot = absRoot ? tryRealpath(absRoot) : null;
        cache._absRoot = absRoot;
        cache._realRoot = realRoot;
    }
    const safe = absRoot && realRoot ? resolveSafeRepoFile(absRoot, realRoot, relPath) : null;
    const raw = safe?.stat?.isFile() && safe.stat.size <= 512_000 ? tryReadFileSync(safe.realFile) : null;
    const lines = raw !== null ? raw.split('\n') : null;
    cache.set(relPath, lines);
    return lines;
}

const formatRange = (lines, start, end) => lines.slice(start - 1, end).map((l, i) => fmtLine(start + i, l)).join('\n');

function appendDelegatorSnippet(ctx, sn) {
    const { root, p, fileCache, seenDelegators, state, budgetBytes } = ctx;
    if (sn.name !== p.node.name || sn.path === p.node.path || seenDelegators.has(sn.path) || state.code.includes(`// delegator in ${sn.path}:`)) return;
    const dsp = spanRange(sn.span);
    const dLines = dsp && dsp.end - dsp.start <= 10 ? readCachedLines(root, sn.path, fileCache) : null;
    if (!dLines) return;
    const dS = Math.max(1, dsp.start - 3);
    const dE = Math.min(dLines.length, dsp.end + 4);
    const blk = `\n\n// delegator in ${sn.path}:L${dS}-L${dE}\n${formatRange(dLines, dS, dE)}`;
    const b = Buffer.byteLength(blk, 'utf8');
    if (state.used + b <= budgetBytes) {
        seenDelegators.add(sn.path);
        state.code += blk;
        state.used += b;
    }
}

function collectPinRelationsAndDelegators(ctx, outList, inList, addRel) {
    const { p, byId } = ctx;
    for (const e of [...outList.filter((x) => PIN_CONTRACT_OUT_RELS.has(x.relation)), ...outList.filter((x) => PIN_CALL_OUT_RELS.has(x.relation))]) {
        const tn = byId.get(e.target);
        if (tn?.path && tn?.span && tn.kind !== 'file') addRel(`→ ${tn.name} (${tn.path}:${tn.span})`);
    }
    const crossFileCallers = [];
    for (const e of inList) {
        if (!PIN_IN_RELS.has(e.relation)) continue;
        const sn = byId.get(e.source);
        if (!sn?.path) continue;
        if (sn.kind === 'file') { addRel(`← ${sn.path}`); continue; }
        if (!sn.span) continue;
        addRel(`← ${sn.name} (${sn.path}:${sn.span})`);
        if ((e.relation === 'calls' || e.relation === 'interface_dispatch' || (e.relation === 'references' && p.node.kind === 'field')) && sn.path !== p.node.path && !isTestPath(sn.path)) {
            crossFileCallers.push(sn);
        }
        appendDelegatorSnippet(ctx, sn);
    }
    return crossFileCallers;
}

function findCallerSnippetLine(dLines, dsp, callRe) {
    for (let ln = dsp.start; ln <= Math.min(dsp.end, dLines.length); ln++) {
        const txt = (dLines[ln - 1] ?? '').trim();
        if (!txt.startsWith('//') && !txt.startsWith('#') && !txt.startsWith('--') && callRe.test(txt)) {
            return ln;
        }
    }
    return dsp.start;
}

function appendCrossFileCallerSnippets(ctx, crossFileCallers) {
    const { root, p, fileCache, seenDelegators, pinnedFileSet, state, budgetBytes, budgetTier, narrowPrompt } = ctx;
    const richContext = budgetTier !== 'compact';
    if ((richContext && narrowPrompt) || crossFileCallers.length < 1 || (!richContext && crossFileCallers.length > 3)) return;
    if (!(p.node.name?.length >= 3) || (richContext && crossFileCallers.length > 3 && GENERIC_MEMBER_NAMES.has(p.node.name.toLowerCase()))) return;
    const maxCallerB = richContext ? 750 : Infinity;
    const callRe = new RegExp(`\\b${escapeRegExp(p.node.name)}\\b`);
    let addedB = 0, addedN = 0;
    for (const sn of crossFileCallers) {
        if ((richContext && addedN >= 2) || pinnedFileSet.has(sn.path) || seenDelegators.has(sn.path)) continue;
        const dsp = spanRange(sn.span);
        const dLines = dsp ? readCachedLines(root, sn.path, fileCache) : null;
        if (!dLines) continue;
        const callLine = findCallerSnippetLine(dLines, dsp, callRe);
        const isShort = dsp.end - dsp.start <= 12;
        const cS = isShort ? dsp.start : Math.max(dsp.start, callLine - 4);
        const cE = isShort ? Math.min(dLines.length, dsp.end) : Math.min(dLines.length, dsp.end, callLine + 4);
        const blk = `\n\n// caller in ${sn.path}:L${cS}-L${cE}\n${formatRange(dLines, cS, cE)}`;
        const b = Buffer.byteLength(blk, 'utf8');
        if (state.used + b <= budgetBytes && addedB + b <= maxCallerB) {
            seenDelegators.add(sn.path);
            state.code += blk;
            state.used += b;
            addedB += b;
            addedN++;
        }
    }
}

function appendCompactCalleeSnippet(ctx, outList) {
    const { root, p, byId, fileCache, seenDelegators, pinnedFileSet, state, budgetBytes, budgetTier, narrowPrompt } = ctx;
    if (budgetTier !== 'high' || narrowPrompt) return;
    const seenIds = new Set();
    for (const e of outList) {
        if (e.relation !== 'calls' && e.relation !== 'interface_dispatch') continue;
        const tn = byId.get(e.target);
        if (!tn?.path || !tn?.span || tn.kind === 'file' || seenIds.has(tn.id) || isTestPath(tn.path)) continue;
        seenIds.add(tn.id);
        const sp = spanRange(tn.span);
        if (!sp || sp.end - sp.start + 1 <= 3) continue;
        const sameFile = tn.path === p.node.path;
        const ok = sameFile
            ? (!(sp.start <= p.b && p.a <= sp.end) && sp.end - sp.start + 1 <= 35 && !hasInlinedLine(state.code, sp.start))
            : (!pinnedFileSet.has(tn.path) && !seenDelegators.has(tn.path) && sp.end - sp.start + 1 <= 36 && !(state.code.includes('// cross-file callee:') && state.code.includes(`(${tn.path}:L${sp.start}`)));
        if (!ok) continue;
        const cLines = readCachedLines(root, tn.path, fileCache);
        const cEnd = cLines ? Math.min(cLines.length, sp.end) : 0;
        if (!cLines || sp.start > cEnd) continue;
        const blk = `\n\n// ${sameFile ? 'same-file helper' : 'cross-file callee'}: ${tn.name} (${tn.path}:L${sp.start}-L${cEnd})\n${formatRange(cLines, sp.start, cEnd)}`;
        const b = Buffer.byteLength(blk, 'utf8');
        if (b <= 650 && state.used + b <= budgetBytes) {
            state.code += blk;
            state.used += b;
            if (!sameFile) seenDelegators.add(tn.path);
            break;
        }
    }
}

function computeCtorSnippetRange(lines, idx, raw) {
    const lineNo = idx + 1;
    let sStart = lineNo;
    for (let b = idx - 1; b >= Math.max(0, idx - 4); b--) {
        if (/^\s*(?:export\s+|local\s+|pub\s+)?(?:async\s+)?(?:func|def|function|fn)\b/.test(lines[b] ?? '')) {
            sStart = b + 1;
            break;
        }
    }
    const unclosedBrace = raw.includes('{') && !raw.includes('}');
    const unclosedParen = !unclosedBrace && raw.includes('(') && !raw.includes(')');
    let sEnd = Math.min(lines.length, lineNo + (unclosedBrace || unclosedParen ? 5 : 2));
    if (unclosedBrace || unclosedParen) {
        const closeRe = unclosedBrace ? /^\s*\}/ : /\)|^\s*end\b/;
        for (let f = idx + 1; f < Math.min(lines.length, idx + 10); f++) {
            if (closeRe.test(lines[f] ?? '')) {
                sEnd = f + (f + 1 < lines.length && /^\s*(?:\}|end)\s*$/.test(lines[f + 1] ?? '') ? 2 : 1);
                break;
            }
        }
    }
    return { sStart, sEnd };
}

function appendCtorSiteSnippets(ctx) {
    const { p, lines, state, budgetBytes } = ctx;
    const maxKindLines = p.node.kind === 'class' || p.node.kind === 'interface' ? 25 : 15;
    if (!PIN_CTOR_KINDS.has(p.node.kind) || p.b - p.a + 1 > maxKindLines || !(p.node.name?.length >= 3)) return;
    const esc = escapeRegExp(p.node.name);
    const litRe = new RegExp(`\\b${esc}\\s*\\{|\\bnew\\s+${esc}\\s*\\(|\\b${esc}\\.new\\s*\\(`);
    const declRe = /^\s*(?:export\s+|pub\s+|abstract\s+)?(?:class|interface|struct|type|enum|trait)\s+/;
    let lastEnd = 0, count = 0;
    for (let idx = 0; idx < lines.length && count < 6; idx++) {
        const lineNo = idx + 1;
        const raw = lines[idx] ?? '';
        if ((lineNo >= p.a && lineNo <= p.b) || lineNo <= lastEnd || declRe.test(raw) || !litRe.test(raw)) continue;
        const { sStart, sEnd } = computeCtorSnippetRange(lines, idx, raw);
        lastEnd = sEnd;
        count++;
        const blk = `\n\n// constructor in ${p.node.path}:L${sStart}-L${sEnd}\n${formatRange(lines, sStart, sEnd)}`;
        const b = Buffer.byteLength(blk, 'utf8');
        if (state.used + b > budgetBytes) break;
        state.code += blk;
        state.used += b;
    }
}

function enrichPinCode(ctx) {
    const { p, graph } = ctx;
    const related = [];
    const seenRel = new Set();
    const addRel = (lbl) => {
        if (related.length < 6 && !seenRel.has(lbl)) {
            seenRel.add(lbl);
            related.push(lbl);
        }
    };
    const outList = graph?._outEdges
        ? (graph._outEdges.get(p.node.id) ?? []).filter(isContextEdge)
        : (graph?.edges ?? []).filter((e) => e.source === p.node.id && isContextEdge(e));
    const inList = graph?._inEdges
        ? (graph._inEdges.get(p.node.id) ?? []).filter(isContextEdge)
        : (graph?.edges ?? []).filter((e) => e.target === p.node.id && isContextEdge(e));
    const crossFileCallers = collectPinRelationsAndDelegators(ctx, outList, inList, addRel);
    appendCrossFileCallerSnippets(ctx, crossFileCallers);
    appendCompactCalleeSnippet(ctx, outList);
    appendCtorSiteSnippets(ctx);
    return related;
}

function buildPinnedBody(p, lines, graph, promptIds, start, end, maxLinesPerPin, contiguous) {
    const body = [];
    if (start > 1) {
        const promptSet = new Set(promptIds);
        const bodyText = lines.slice(start - 1, Math.min(end, lines.length)).join('\n');
        const byBare = getByBareNameIndex(graph);
        const direct = [], refd = [];
        for (let ln = 1; ln < start; ln++) {
            const raw = lines[ln - 1] ?? '';
            const constName = /^\s*(?:export\s+)?(?:local\s+|pub(?:\([^)]*\))?\s+)?(?:const|let|var|static|final)\s+([a-z][A-Za-z0-9_]*[A-Z][A-Za-z0-9_]*|[A-Z][A-Z0-9_]{2,})\b[^=]*=/.exec(raw)?.[1]
                ?? /^\s*([A-Z][A-Z0-9_]{2,})\s*(?::\s*[^=]+)?=[^=]/.exec(raw)?.[1];
            if (!constName || byBare.has(constName)) continue;
            if (promptSet.has(constName)) direct.push(fmtLine(ln, raw));
            else if (/^[A-Z][A-Z0-9_]{2,}$/.test(constName) && bodyText.includes(constName)) refd.push(fmtLine(ln, raw));
        }
        const consts = [...direct, ...refd].slice(0, 3);
        if (consts.length) body.push(`// constants in ${p.node.path}:`, ...consts);
    }
    const spanLines = p.b - p.a + 1;
    let tailed = false;
    if (!(contiguous && spanLines <= 85) && end < p.b && spanLines >= 55 && spanLines <= 260 && promptIds.length) {
        const matchLines = [];
        for (let ln = end + 1; ln <= Math.min(p.b, lines.length); ln++) {
            if (promptIds.some((id) => id !== p.name && (lines[ln - 1] ?? '').includes(id))) matchLines.push(ln);
        }
        if (matchLines.length) {
            const tStart = Math.max(start + 12, matchLines[0] - 6);
            const tEnd = Math.min(p.b, lines.length, Math.max(matchLines[matchLines.length - 1] + 8, tStart + 20), tStart + 25);
            const hEnd = Math.max(start + 11, Math.min(tStart - 1, start + maxLinesPerPin - (tEnd - tStart + 1) - 1));
            if (hEnd < tStart) {
                for (let ln = start; ln <= hEnd; ln++) body.push(fmtLine(ln, lines[ln - 1]));
                if (tStart > hEnd + 1) body.push(`  … (lines L${hEnd + 1}-L${tStart - 1} omitted)`);
                for (let ln = tStart; ln <= tEnd; ln++) body.push(fmtLine(ln, lines[ln - 1]));
                if (tEnd < p.b) body.push(`… (+${p.b - tEnd} more lines; open ${p.node.path}:L${tEnd + 1}-L${p.b})`);
                tailed = true;
            }
        }
    }
    if (!tailed) {
        for (let ln = start; ln <= end; ln++) body.push(fmtLine(ln, lines[ln - 1]));
        if (end < p.b) body.push(`… (+${p.b - end} more lines; open ${p.node.path}:L${end + 1}-L${p.b})`);
    }
    return body;
}

export function pinnedHits(root, graph, prompt, { budgetBytes = 4000, maxPins = 3, hintFiles = [], budgetTier = 'default', narrowPrompt = false, contiguous = false } = {}) {
    const pins = resolveNamedDefinitions(graph, prompt, { maxPins, hintFiles });
    if (!pins.length) return [];
    const promptIds = [...new Set([...namedIdentifiers(prompt).map((x) => x.name).filter((n) => n.length >= 4), ...[...String(prompt ?? '').matchAll(/\b[A-Z][A-Z0-9_]{2,}\b/g)].map((m) => m[0])])];
    const fileCache = new Map();
    const seenDelegators = new Set();
    const pinnedFileSet = new Set(pins.map((p) => p.node.path));
    const byId = graph?._byId ?? new Map((graph?.nodes ?? []).map((n) => [n.id, n]));

    const staged = [];
    const inlinedPinFiles = new Set();
    let used = 0;
    for (let idx = 0; idx < pins.length; idx++) {
        const p = pins[idx];
        const lines = readCachedLines(root, p.node.path, fileCache);
        if (!lines) continue;
        const spanLines = p.b - p.a + 1;
        const wholeShort = p.a > 1 && p.a <= 25 && lines.length <= 66 && p.b >= lines.length - 2;
        const maxLines = wholeShort ? 66 : spanLines > MAX_PIN_LINES ? 35 : (spanLines > 60 ? 44 : (pins.length >= 2 ? 54 : MAX_PIN_LINES));
        const prevSame = pins.find((q) => q !== p && q.node.path === p.node.path && q.b < p.a && p.a - q.b <= 6);
        const start = prevSame ? prevSame.b + 1
            : ((wholeShort || (p.a > 1 && p.a <= 25 && p.b <= 54)) && lines.slice(0, p.a - 1).some((l) => /^\s*(?:import|from|package|use|const\s+.*=\s*require|#include)\b/.test(l)) ? 1 : p.a);
        let end = Math.min(p.b, start + maxLines - 1, lines.length);
        if (p.b - end <= 8) end = Math.min(p.b, lines.length);
        const body = buildPinnedBody(p, lines, graph, promptIds, start, end, maxLines, contiguous);
        const remDistinct = new Set(pins.slice(idx).map((q) => q.node.path).filter((f) => !inlinedPinFiles.has(f))).size;
        const divisor = Math.max(remDistinct, pins.length - idx > 1 ? Math.min(pins.length - idx, 2) : 1);
        const pinCap = divisor > 1 ? Math.min(budgetBytes - used, Math.max(850, Math.floor((budgetBytes - used) / divisor))) : budgetBytes - used;
        let code = body.join('\n');
        let bytes = Buffer.byteLength(code, 'utf8');
        let skipCode = false;
        if (bytes > pinCap) {
            if (pinCap < 280) { code = undefined; bytes = 0; skipCode = true; }
            else {
                const keep = [];
                let b = 0;
                for (const l of body) { const lb = Buffer.byteLength(l, 'utf8') + 1; if (b + lb > pinCap - 80) break; keep.push(l); b += lb; }
                if (keep.length < Math.min(4, body.length) || (body.length > 35 && keep.length < Math.min(10, Math.ceil(body.length * 0.20)))) {
                    code = undefined; bytes = 0; skipCode = true;
                } else {
                    const lastMatch = keep.findLast((l) => LINE_PREFIX_RE.test(l));
                    const lastLine = lastMatch ? Number(LINE_PREFIX_RE.exec(lastMatch)[1]) : start + keep.length - 1;
                    if (lastLine < p.b) keep.push(`… (+${p.b - lastLine} more lines; open ${p.node.path}:L${lastLine + 1}-L${p.b})`);
                    code = keep.join('\n');
                    bytes = Buffer.byteLength(code, 'utf8');
                }
            }
        }
        used += bytes;
        inlinedPinFiles.add(p.node.path);
        staged.push({ p, lines, code, skipCode });
    }

    const hits = [];
    for (const { p, lines, code: initCode, skipCode } of staged) {
        const state = { code: initCode, used };
        const related = !skipCode && state.code
            ? enrichPinCode({
                root, p, lines, graph, byId, fileCache, seenDelegators, pinnedFileSet, state, budgetBytes,
                budgetTier, narrowPrompt,
            })
            : [];
        used = state.used;
        const isComplete = Boolean(state.code && !state.code.includes('… (+') && !state.code.includes('… (') && !/^…$/m.test(state.code));
        hits.push({
            kind: 'symbol', title: `${p.node.name} · ${p.node.kind} (named in prompt)`,
            pointer: `${p.node.path}:L${p.a}-L${p.b}`, snippet: p.node.signature ?? '', score: 1,
            ...(state.code ? { code: state.code, fileLines: lines.length, completeSpan: isComplete } : {}),
            pinned: true, related: related.length ? related : undefined, a: p.a, b: p.b,
        });
    }
    return hits;
}

const parsePtr = (p) => {
    const m = /^(.*):L(\d+)(?:-L(\d+))?/.exec(p ?? '');
    return m ? [m[1], Number(m[2]), Number(m[3] ?? m[2])] : null;
};

export function pointerCovers(p, q) {
    const a = parsePtr(p), b = parsePtr(q);
    return Boolean(a && b && a[0] === b[0] && a[1] <= b[1] && b[2] <= a[2]);
}

export function pointersOverlap(p, q) {
    const a = parsePtr(p), b = parsePtr(q);
    return Boolean(a && b && a[0] === b[0] && a[1] <= b[2] && b[1] <= a[2]);
}
