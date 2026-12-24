/**
 * Focused Turn-0 noise pruning and coupled-artifact / compact-test inlining
 * for edit prompts (`src/hooks/prompt/coupled-inline.js`).
 */
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { STRONG_FLOOR } from '../../ask/fuse.js';
import { tryRealpath } from '../../util/fs.js';
import { resolveSafeRepoFile } from '../../util/spans.js';
import { isExplicitlyNamedHit } from '../format.js';

const byteLen = (s) => (s ? Buffer.byteLength(s, 'utf8') : 0);

const BROAD_EDIT_PROSE_RE = /\b(?:across|all|every|both|compare|trace|audit|diagnose|investigate|references?|callers?|dependencies|downstream|upstream)\b/i;
const INTERNAL_ONLY_REFACTOR_RE = /\b(?:internal(?:ly|\s+only)|internal\s+(?:refactor|cleanup|helper|implementation)|without\s+changing\s+(?:any\s+|the\s+)?(?:public\s+|external\s+)?(?:behavior|signature|api|contract|interface|schema|files?)|preserve\s+(?:existing\s+)?(?:public\s+|external\s+)?(?:behavior|signature|api|contract)|keep(?:ing)?\s+(?:the\s+)?(?:same|identical|existing)\s+(?:behavior|signature|api|output|return)|no\s+(?:behavior|api|contract|public)\s+change|pure\s+refactor)\b/i;
const DO_NOT_EDIT_TESTS_RE = /\b(?:do\s+not|don't|never)\s+(?:modify|edit|change|touch|update)\s+(?:existing\s+)?tests?\b/i;
const MENTIONS_TESTS_RE = /\btests?\b/i;
const MENTIONS_MANIFEST_OR_CLI_RE = /\b(?:cli|flag|option|script|command|bin|entrypoint|package\.json|manifest|dependency|dependencies|cargo|pyproject)\b/i;
const NON_CODE_SPEC_EXT_RE = /\.(?:ya?ml|json|proto|sql|graphql|gql|md|toml|prisma|xml|html|css|txt|conf)$/i;
const TEST_FILE_PATH_RE = /(?:(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[A-Za-z0-9]+$|(?:^|\/)test_[^/]+\.py$|_test\.(?:go|rs)$)/i;

const RUNTIME_COUPLED_PRIORITY = Object.freeze({
    dynamic_load: 1,
    mount_link: 2,
    schema_link: 3,
    workflow_link: 4,
    asset_link: 5,
    manifest_link: 6,
    doc_link: 20,
});

const MAX_ARTIFACT_FILE_BYTES = 24_000;
const MAX_FULL_ARTIFACT_LINES = 32;
const WINDOW_RADIUS_LINES = 10;
const MAX_COUPLED_BLOCK_BYTES = 950;
const TINY_COUPLED_BLOCK_BYTES = 350;
const MAX_TEST_FILE_LINES = 48;
const MAX_TEST_BLOCK_BYTES = 1500;
const MAX_INLINE_LINE_CHARS = 180;

function formatBoundedLines(lines, start, end) {
    let clipped = false;
    const body = [];
    for (let i = start - 1; i < end; i++) {
        const raw = lines[i] ?? '';
        const text = raw.length > MAX_INLINE_LINE_CHARS ? (clipped = true, `${raw.slice(0, MAX_INLINE_LINE_CHARS - 1)}…`) : raw;
        body.push(`${i + 1}: ${text}`);
    }
    return { body, clipped };
}

function collectLinkedFilesForPins(graph, pinFiles, linkedFilesFn) {
    if (!graph || !pinFiles.length || typeof linkedFilesFn !== 'function') return null;
    const union = new Set();
    for (const file of pinFiles) {
        const linked = linkedFilesFn(graph, file);
        if (!linked) return null;
        for (const f of linked) union.add(f);
    }
    return union;
}

/**
 * When an edit prompt explicitly pins >=1 target, prune graph-disconnected
 * lexical filler hits so they neither waste Turn-0 inline bytes nor pollute
 * `likely co-edits / tests` and `coupled:` links.
 */
export function pruneDisconnectedUnpinnedHits(hits, graph, prompt, opts, linkedFilesFn) {
    if (!Array.isArray(hits) || hits.length < 2 || !graph || opts?.planMode || opts?.forceReadOnly) return hits;
    const pinned = hits.filter((h) => h?.pinned && h.pointer);
    if (!pinned.length) return hits;
    const prose = String(prompt ?? '').replace(/`[^`\n]+`/g, ' ');
    if (BROAD_EDIT_PROSE_RE.test(prose)) return hits;

    const pinFiles = [...new Set(pinned.map((h) => String(h.pointer).split(':')[0]).filter(Boolean))];
    const linked = collectLinkedFilesForPins(graph, pinFiles, linkedFilesFn);
    if (!linked) return hits;

    const out = [];
    for (const h of hits) {
        if (!h) continue;
        const file = String(h.pointer ?? '').split(':')[0];
        if (h.pinned || !file || linked.has(file) || isExplicitlyNamedHit(h, prompt, true)) {
            out.push(h);
            continue;
        }
        // Preserve legitimate multi-query secondary top hits while dropping weak lexical filler.
        if (h.subQueryTopHit && Number(h.score ?? 0) >= STRONG_FLOOR) {
            out.push(h);
            continue;
        }
        if (Number(h.score ?? 0) < 0.72) continue;
        if (h.code) {
            const stripped = { ...h };
            delete stripped.code;
            out.push(stripped);
        } else {
            out.push(h);
        }
    }
    return out.length ? out : hits;
}

function readSafeRepoLines(absRoot, realRoot, relPath) {
    if (!absRoot || !realRoot || !relPath) return null;
    const safe = resolveSafeRepoFile(absRoot, realRoot, relPath);
    if (!safe?.stat?.isFile() || safe.stat.size === 0 || safe.stat.size > MAX_ARTIFACT_FILE_BYTES) return null;
    try {
        const raw = readFileSync(safe.realFile, 'utf8');
        if (!raw || raw.includes('\0')) return null;
        const lines = raw.split(/\r?\n/);
        if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
        return lines;
    } catch (err) {
        if (err && typeof err === 'object' && 'code' in err && /^(?:ENOENT|EISDIR|ENOTDIR|EACCES|EPERM|EINVAL|ELOOP|ENAMETOOLONG)$/.test(String(err.code))) {
            return null;
        }
        throw err;
    }
}

function buildCompactArtifactHit(absRoot, realRoot, artifact, prompt) {
    const relPath = String(artifact?.path ?? '').trim();
    if (!relPath) return null;
    if (artifact.relation === 'manifest_link' && !MENTIONS_MANIFEST_OR_CLI_RE.test(String(prompt ?? ''))) return null;
    const lines = readSafeRepoLines(absRoot, realRoot, relPath);
    if (!lines || !lines.length) return null;

    const isDoc = artifact.relation === 'doc_link' || artifact.label === 'doc';
    if (isDoc && lines.length > 18) return null;

    let start = 1;
    let end = lines.length;
    let completeSpan = true;
    if (lines.length > MAX_FULL_ARTIFACT_LINES) {
        const anchor = Number(artifact.siteLine ?? artifact.line);
        if (!Number.isFinite(anchor) || anchor < 1) return null;
        start = Math.max(1, anchor - WINDOW_RADIUS_LINES);
        end = Math.min(lines.length, anchor + WINDOW_RADIUS_LINES);
        completeSpan = start === 1 && end === lines.length;
    }
    const { body, clipped } = formatBoundedLines(lines, start, end);
    if (clipped) completeSpan = false;
    if (!completeSpan && end < lines.length) {
        body.push(`… (+${lines.length - end} more lines; open ${relPath}:L${end + 1}-L${lines.length})`);
    }
    const code = body.join('\n');
    const bytes = byteLen(code);
    if (bytes === 0 || bytes > MAX_COUPLED_BLOCK_BYTES) return null;
    const kindLabel = artifact.label ? `coupled ${artifact.label}` : 'coupled artifact';
    return {
        kind: 'artifact',
        title: `${basename(relPath)} · ${kindLabel} (update only if contract changed)`,
        pointer: `${relPath}:L${start}-L${end}`,
        snippet: '',
        score: 0.9,
        code,
        fileLines: lines.length,
        completeSpan,
        coupledInline: true,
    };
}

function upsertInlineHit(hits, hit) {
    const rel = String(hit.pointer ?? '').split(':')[0];
    const existingIdx = hits.findIndex((h) => !h?.code && String(h?.pointer ?? '').split(':')[0] === rel);
    if (existingIdx >= 0) {
        hits[existingIdx] = { ...hits[existingIdx], ...hit };
    } else {
        hits.push(hit);
    }
}

function isCodeTestPath(relPath) {
    return Boolean(relPath && !NON_CODE_SPEC_EXT_RE.test(relPath) && TEST_FILE_PATH_RE.test(relPath));
}

function buildCompactTestHit(absRoot, realRoot, hits, coEditPointers, inlinedFiles, prompt) {
    const text = String(prompt ?? '');
    if (!MENTIONS_TESTS_RE.test(text) || DO_NOT_EDIT_TESTS_RE.test(text)) return null;
    const candidates = [];
    // Prefer graph-derived [test] co-edits before un-inlined lexical hits.
    for (const ptr of coEditPointers ?? []) {
        const raw = String(ptr ?? '').trim();
        if (!raw.endsWith('[test]')) continue;
        const rel = raw.replace(/\s+\[test\]$/, '').split(':')[0].trim();
        if (isCodeTestPath(rel)) candidates.push(rel);
    }
    for (const h of hits ?? []) {
        const rel = String(h?.pointer ?? '').split(':')[0].trim();
        if (rel && !h.code && isCodeTestPath(rel)) candidates.push(rel);
    }
    for (const relPath of new Set(candidates)) {
        if (inlinedFiles.has(relPath)) continue;
        const lines = readSafeRepoLines(absRoot, realRoot, relPath);
        if (!lines || !lines.length || lines.length > MAX_TEST_FILE_LINES) continue;
        const { body, clipped } = formatBoundedLines(lines, 1, lines.length);
        const code = body.join('\n');
        const bytes = byteLen(code);
        if (bytes === 0 || bytes > MAX_TEST_BLOCK_BYTES) continue;
        return {
            kind: 'file',
            title: `${basename(relPath)} · test`,
            pointer: `${relPath}:L1-L${lines.length}`,
            snippet: '',
            score: 0.88,
            code,
            fileLines: lines.length,
            completeSpan: !clipped,
            coupledInline: true,
        };
    }
    return null;
}

/**
 * Append 1-3 compact coupled runtime artifacts and/or 1 compact direct test file
 * directly into Turn-0 hits when spare budget exists on edit prompts.
 */
export function inlineCoupledEditContext(root, hits, { coEditPointers, coupledArtifacts, prompt, maxTotalBytes, opts }) {
    if (!root || !Array.isArray(hits) || !hits.length || opts?.planMode || opts?.forceReadOnly || opts?.inlineCoupled === false) return;
    if (!Number.isFinite(maxTotalBytes) || maxTotalBytes <= 0) return;

    const absRoot = resolve(root);
    const realRoot = tryRealpath(absRoot);
    if (!realRoot) return;

    let maxSpans = 4;
    let totalBytes = hits.reduce((sum, h) => sum + byteLen(h?.code), 0);
    let inlinedCount = hits.filter((h) => h?.code).length;
    const inlinedFiles = new Set(hits.filter((h) => h?.code).map((h) => String(h.pointer ?? '').split(':')[0]).filter(Boolean));
    if (inlinedCount >= maxSpans || totalBytes >= maxTotalBytes) return;

    const text = String(prompt ?? '');
    const allowCoupled = !INTERNAL_ONLY_REFACTOR_RE.test(text);
    if (allowCoupled && Array.isArray(coupledArtifacts) && coupledArtifacts.length) {
        const ranked = [...coupledArtifacts].sort((a, b) =>
            (RUNTIME_COUPLED_PRIORITY[a?.relation] ?? 15) - (RUNTIME_COUPLED_PRIORITY[b?.relation] ?? 15)
            || Number(a?.hop ?? a?.hops ?? 1) - Number(b?.hop ?? b?.hops ?? 1),
        );
        let addedCoupled = 0;
        let tinyCoupled = 0;
        for (const art of ranked) {
            const rel = String(art?.path ?? '').trim();
            if (!rel || inlinedFiles.has(rel)) continue;
            const hit = buildCompactArtifactHit(absRoot, realRoot, art, text);
            if (!hit) continue;
            const b = byteLen(hit.code);
            const isTiny = b <= TINY_COUPLED_BLOCK_BYTES;
            const coupledCap = (isTiny && tinyCoupled >= 1) ? 3 : 2;
            const spanCap = (isTiny && tinyCoupled >= 1) ? 5 : maxSpans;
            if (addedCoupled >= coupledCap || inlinedCount >= spanCap) continue;
            if (totalBytes + b > maxTotalBytes) continue;
            upsertInlineHit(hits, hit);
            inlinedFiles.add(rel);
            totalBytes += b;
            inlinedCount++;
            addedCoupled++;
            if (isTiny) { tinyCoupled++; maxSpans = Math.max(maxSpans, spanCap); }
        }
    }

    if (inlinedCount < maxSpans) {
        const testHit = buildCompactTestHit(absRoot, realRoot, hits, coEditPointers, inlinedFiles, text);
        const testRel = testHit ? String(testHit.pointer).split(':')[0] : '';
        if (testHit && testRel && !inlinedFiles.has(testRel)) {
            const b = byteLen(testHit.code);
            if (totalBytes + b <= maxTotalBytes) {
                upsertInlineHit(hits, testHit);
                inlinedFiles.add(testRel);
            }
        }
    }
}
