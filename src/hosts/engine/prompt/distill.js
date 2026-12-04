import { basename } from 'node:path';
import { stemToken, tokenize } from '../../../ask/tokenize.js';
import { loadGraphCached } from '../../../context/graph-store.js';
import { isFileLikeNode } from '../../../util/fs.js';
import { contextDirFor } from '../../../util/paths.js';
import { escapeRegExp } from '../../../util/span.js';
import { cleanPromptBoilerplate } from './intent.js';
import {
    PROMPT_BOILERPLATE_NOISE, PROMPT_FILE_PATH_RE, buildCorpusVocab, extractBacktickPhrases,
    extractCamelAndCompoundPhrases, selectTopCompounds,
} from './vocab.js';

const TMP_PREFIX_RE = /^\/(?:tmp|var\/tmp)\/[A-Za-z0-9._-]+\//;

function scoreToken(t, tokCounts, vocab, backticked, camelOrCode) {
    const { dfMap, stemDf, nameTokens, nameStems, pathTokens, nDocs } = vocab;
    const s = stemToken(t);
    const df = dfMap.get(t) ?? stemDf.get(s) ?? 0;
    if (df === 0 && !backticked.has(t) && !camelOrCode.has(t)) return null;
    const inSymExact = nameTokens.has(t), inSymStem = nameStems.has(s), inPath = pathTokens.has(t);
    const idf = (inSymExact || inSymStem)
        ? Math.log(1 + nDocs / Math.max(2, nameStems.get(s) ?? df))
        : Math.min(3.5, df > 0 ? Math.log(1 + nDocs / Math.max(3, df)) : 0.5);
    const fieldMult = inSymExact && inPath ? 5.2
        : inSymExact ? 4.0
        : inSymStem && inPath ? 4.2
        : inSymStem ? 3.2
        : inPath ? 2.2
        : (df >= 1 && df <= Math.max(10, Math.floor(nDocs * 0.015))) ? 2.4 : 1.0;
    const codeMult = backticked.has(t) ? 3.0 : camelOrCode.has(t) ? 2.5 : 1.0;
    const tfMult = 1 + 0.35 * Math.min(2, (tokCounts.get(t) ?? 1) - 1);
    return { t, score: idf * fieldMult * codeMult * tfMult };
}

function distillSegment(vocab, text, maxWords = 10, maxCompounds = 4) {
    const cleaned = cleanPromptBoilerplate(text);
    if (!vocab) return cleaned;
    const { backtickPhrases, backticked, cliExampleArgs } = extractBacktickPhrases(cleaned);
    const { camelOrCodePhrases, camelOrCode } = extractCamelAndCompoundPhrases(cleaned, vocab.compoundSymbols, cliExampleArgs);
    const { compounds, exactSingleCompounds } = selectTopCompounds(vocab, [...new Set([...backtickPhrases, ...camelOrCodePhrases])], maxCompounds);
    const rawToks = tokenize(cleaned);
    const tokCounts = new Map();
    for (const t of rawToks) tokCounts.set(t, (tokCounts.get(t) ?? 0) + 1);
    const scored = [];
    for (const t of new Set(rawToks)) {
        if (PROMPT_BOILERPLATE_NOISE.has(t) || t.length < 3 || exactSingleCompounds.has(t)) continue;
        const s = scoreToken(t, tokCounts, vocab, backticked, camelOrCode);
        if (s) scored.push(s);
    }
    if (!scored.length && !compounds.length) return cleaned;
    scored.sort((a, b) => b.score - a.score);
    return [...compounds, ...scored.slice(0, maxWords).map((x) => x.t)].join(' ');
}

function collectFileSymTokens(graph, fRel, base) {
    const symToks = new Set();
    const lists = graph?._nodesByPath
        ? [...graph._nodesByPath].filter(([p]) => p === fRel || p.endsWith(`/${base}`)).map(([, nodes]) => nodes)
        : [(graph?.nodes ?? []).filter((n) => n.path && (n.path === fRel || n.path.endsWith(`/${base}`)))];
    for (const nodes of lists) {
        for (const n of nodes) {
            if (isFileLikeNode(n)) continue;
            for (const t of tokenize(n.name ?? '')) {
                if (t.length >= 3 && !PROMPT_BOILERPLATE_NOISE.has(t)) { symToks.add(t); symToks.add(stemToken(t)); }
            }
        }
    }
    return symToks;
}

function scoreClauseForFile(c, base, stem, symToks) {
    let score = c.includes(base) ? 16 : 0;
    const cToks = [...new Set(tokenize(c))].filter((t) => !PROMPT_BOILERPLATE_NOISE.has(t));
    for (let i = 0; i < cToks.length - 1; i++) {
        if (`${cToks[i]}${cToks[i + 1]}` === stem) score += 12;
    }
    for (const t of cToks) {
        if (t.length < 3) continue;
        if (symToks.has(t) || symToks.has(stemToken(t))) score += 3;
        else if (t.length >= 4 && [...symToks].some((s) => s.length >= 6 && (s.startsWith(t) || s.endsWith(t)))) score += 2;
    }
    return score;
}

function assignBestClausesToFiles(graph, targetFiles, clauses) {
    const pairs = [];
    for (const fRel of targetFiles) {
        const base = basename(fRel), stem = base.replace(/\.[a-z0-9]+$/i, '').toLowerCase();
        const symToks = collectFileSymTokens(graph, fRel, base);
        clauses.forEach((c, idx) => {
            if (targetFiles.some((of) => of !== fRel && c.includes(basename(of)))) return;
            const score = scoreClauseForFile(c, base, stem, symToks);
            if (score > 0) pairs.push({ fRel, idx, c, score });
        });
    }
    pairs.sort((a, b) => b.score - a.score);
    const assigned = new Map(), usedIdx = new Set();
    for (const p of pairs) {
        if (!assigned.has(p.fRel) && !usedIdx.has(p.idx)) {
            assigned.set(p.fRel, p.c);
            usedIdx.add(p.idx);
        }
    }
    return assigned;
}

function distillMultiFileQueries(vocab, outDir, cleaned, uniqueFiles) {
    const graph = loadGraphCached(outDir);
    const targetFiles = uniqueFiles.slice(0, 4).map((p) => p.replace(TMP_PREFIX_RE, ''));
    const clauses = cleaned.split(/\n+/).map((s) => s.trim()).filter((s) => s.length > 15 && s.length < 220 && !/^[#<]/.test(s));
    const assigned = assignBestClausesToFiles(graph, targetFiles, clauses);
    const sharedHint = (cleaned.slice(0, 320).match(/`([A-Za-z_][A-Za-z0-9_]{2,18})`/g) ?? [])
        .map((x) => x.slice(1, -1)).filter((x) => !x.includes('/') && !x.includes('.')).slice(0, 2).join(' ');
    return [...new Set(targetFiles.map((fRel) => distillSegment(vocab, `\`${fRel}\` ${assigned.get(fRel) ?? ''} ${sharedHint}`, 6, 2)).filter(Boolean))].slice(0, 4);
}

function stripUsedCompounds(text, used) {
    if (!used.size) return text;
    let out = text.replace(/`([^`\n]+)`/g, (m, inner) => {
        const base = inner.replace(/\(\)$/, '');
        return [...used].some((c) => base === c || base.startsWith(`${c}.`) || c.startsWith(`${base}.`)) ? '' : m;
    });
    for (const c of used) {
        const toks = tokenize(c).filter((t) => !/^(?:get|set|is|on|handle)$/.test(t));
        if (toks.length === 2) {
            const [a, b] = toks.map(escapeRegExp);
            out = out
                .replace(new RegExp(`(?<![A-Za-z0-9_$])${a}\\s+${b}(?![A-Za-z0-9_$])`, 'gi'), '')
                .replace(new RegExp(`(?<![A-Za-z0-9_$])${b}\\s+${a}(?![A-Za-z0-9_$])`, 'gi'), '');
        }
    }
    return out;
}

function compactMarkdownFences(cleaned) {
    return cleaned.replace(/```[^\n]*\n([\s\S]*?)```/g, (_m, body) => {
        const idents = [...new Set([...String(body).matchAll(/\b([a-z]+[A-Z][A-Za-z0-9_]*|[A-Za-z0-9_]+(?:_[A-Za-z0-9_]+)+)\b/g)].map((x) => x[1]))].slice(0, 8);
        return idents.length ? `\n${idents.map((id) => `\`${id}\``).join(' ')}\n` : '\n';
    });
}

function parseMarkdownHeadingSections(compactMd) {
    let preamble = '';
    const sections = [];
    for (const part of compactMd.split(/(?:^|\n)(?=#{2,4}\s+)/)) {
        const t = part.trim();
        if (!t) continue;
        const m = /^(#{2,4}\s+[^\n]+)(?:\n([\s\S]*))?$/.exec(t);
        if (m) sections.push({ heading: m[1].replace(/^#{2,4}\s+/, '').trim(), body: (m[2] ?? '').trim() });
        else preamble = preamble ? `${preamble}\n${t}` : t;
    }
    return { preamble, sections };
}

function distillBulletGroupQueries(vocab, bullets, preamble, sections, compactMd) {
    const head = preamble || (sections[0] ? `${sections[0].heading}\n${sections[0].body}` : compactMd);
    const extra = sections.filter((s) => !/^\s*[-*]\s+/m.test(s.body)).map((s) => `${s.heading}\n${s.body}`).join('\n').slice(0, 480);
    const used = new Set(), queries = [];
    const groups = bullets.length >= 3 ? 3 : 2;
    const step = Math.ceil(bullets.length / groups);
    for (let i = 0; i < groups; i++) {
        const slice = bullets.slice(i * step, (i + 1) * step);
        if (!slice.length) continue;
        const segText = i === 0 ? `${head.slice(0, 350)}\n${extra}\n${slice.join('\n')}` : stripUsedCompounds(slice.join('\n'), used);
        const q = distillSegment(vocab, segText, 8, 4);
        if (q && !queries.includes(q)) {
            queries.push(q);
            for (const w of q.split(/\s+/).slice(0, 3)) if (w) used.add(w.replace(/\(\)$/, ''));
        }
    }
    return queries.slice(0, 3);
}

function distillMarkdownSectionQueries(vocab, outDir, cleaned) {
    const compactMd = compactMarkdownFences(cleaned);
    const uniqueFiles = [...new Set([...compactMd.matchAll(PROMPT_FILE_PATH_RE)].map((m) => m[1]))];
    if (uniqueFiles.length >= 2) return distillMultiFileQueries(vocab, outDir, compactMd, uniqueFiles);
    const { preamble, sections } = parseMarkdownHeadingSections(compactMd);
    const bullets = sections.flatMap((s) => s.body.split(/\n(?=\s*[-*]\s+)/).map((b) => b.trim())).filter((b) => /^\s*[-*]\s+/.test(b));
    if (bullets.length >= 2) return distillBulletGroupQueries(vocab, bullets, preamble, sections, compactMd);
    if (sections.length >= 2) {
        const qs = [...new Set(sections.slice(0, 3).map((s) => distillSegment(vocab, `${s.heading}\n${s.body}`, 8, 4)).filter(Boolean))];
        if (qs.length) return qs;
    }
    const q1 = distillSegment(vocab, compactMd, 10, 5);
    return q1 ? [q1] : [];
}

export function distillPromptQueries(root, contextDir, prompt) {
    const cleaned = cleanPromptBoilerplate(prompt);
    if (tokenize(cleaned).length <= 16) return [cleaned || prompt];
    const outDir = contextDir ?? contextDirFor(root);
    const vocab = buildCorpusVocab(outDir);
    if (!vocab) return [cleaned];
    if (/(?:^|\n)#{2,4}\s+\S/.test(cleaned)) return distillMarkdownSectionQueries(vocab, outDir, cleaned);
    const parts = cleaned.split(/\n(?=\s*\d+\.\s+)/).map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 2) {
        const hasNum = /^\d+\.\s/.test(parts[0]);
        const leadWords = hasNum ? '' : distillSegment(vocab, parts[0] ?? '', 2, 1);
        const items = hasNum ? parts : parts.slice(1);
        return items.slice(0, items.length >= 4 ? 4 : 3).map((item, idx) => {
            const sub = distillSegment(vocab, item, 7, 3);
            if (!leadWords || (idx > 0 && /`[A-Za-z0-9_]+\/[A-Za-z0-9_/-]*`/.test(item))) return sub;
            const subToks = new Set(sub.split(/\s+/).filter(Boolean));
            const hasSubComp = /[a-z][A-Z]|[A-Za-z0-9]_[A-Za-z0-9]/.test(sub);
            const extra = leadWords.split(/\s+/).filter((w) => w && !subToks.has(w) && !(hasSubComp && /[a-z][A-Z]|[A-Za-z0-9]_[A-Za-z0-9]/.test(w))).join(' ');
            return extra ? `${sub} ${extra}`.trim() : sub;
        });
    }
    return [distillSegment(vocab, cleaned, 12, 5)];
}
