/**
 * Multi-workspace resolution, target routing, and RRF federated Turn-0 retrieval.
 */
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fuseScopes, HIGH_FLOOR, STRONG_FLOOR } from '../../ask/fuse.js';
import { queryPromptContext } from '../prompt/pin.js';
import { hasAncestorRepoOrIndex, hasPlexerIndex, isAutoBuildableRepo, isBoundaryDir } from '../../graph/root.js';
import { readWorkspaceMeta } from '../../context/workspace-path.js';
import { tryRealpath } from '../../util/fs.js';
import { contextDirFor, fileUriToPath } from '../../util/paths.js';
import { escapeRegExp } from '../../util/spans.js';

const tryRealpathNorm = (p) => {
    const c = typeof p === 'string' && p.trim() ? fileUriToPath(p.trim()) : '';
    return c ? tryRealpath(c).replace(/\\/g, '/') : '';
};

function walkAncestorsForRepo(startDir, checkIndex) {
    let cur = startDir;
    for (let i = 0; i < 25 && !isBoundaryDir(cur); i++) {
        if (checkIndex) {
            if ((hasPlexerIndex(cur) || existsSync(join(cur, 'plexer', 'INDEX.md'))) && (existsSync(join(cur, '.git')) || !hasAncestorRepoOrIndex(cur))) return cur;
        } else if (isAutoBuildableRepo(cur)) return cur;
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
    }
    return null;
}

export function findNearestRepoAncestor(rawPath, { fallbackToStartDir = false } = {}) {
    const candidate = typeof rawPath === 'string' && rawPath.trim() ? fileUriToPath(rawPath.trim()) : '';
    if (!candidate) return null;
    const resolved = resolve(candidate);
    let startDir = dirname(resolved);
    try { if (statSync(resolved).isDirectory()) startDir = resolved; } catch { /* file or missing */ }
    return walkAncestorsForRepo(startDir, true) ?? walkAncestorsForRepo(startDir, false)
        ?? (fallbackToStartDir && !isBoundaryDir(startDir) ? startDir : null);
}

function expandWorkspaceMetaChildren(dir) {
    if (!dir) return [];
    const meta = readWorkspaceMeta(dir);
    if (!meta || !Array.isArray(meta.children) || meta.children.length === 0) return [];
    const expanded = [];
    for (const child of meta.children) {
        const abs = resolve(dir, child);
        if (existsSync(abs)) expanded.push(abs);
    }
    return expanded;
}

export function resolveAgyWorkspaceDirs(input, _sessionState = null, opts = {}) {
    const out = [], seen = new Set();
    const pushDir = (candidate) => {
        const key = candidate ? tryRealpathNorm(candidate) : '';
        if (key && !seen.has(key)) { seen.add(key); out.push(candidate); }
    };
    const pushWithWorkspace = (dir) => {
        const children = expandWorkspaceMetaChildren(dir);
        if (children.length > 0) {
            for (const c of children) pushDir(c);
            return;
        }
        pushDir(dir);
    };
    for (const raw of Array.isArray(input?.workspacePaths) ? input.workspacePaths : []) {
        if (typeof raw !== 'string' || !raw.trim()) continue;
        const resolvedRaw = resolve(fileUriToPath(raw.trim()));
        if (expandWorkspaceMetaChildren(resolvedRaw).length > 0) {
            pushWithWorkspace(resolvedRaw);
            continue;
        }
        const repoDir = findNearestRepoAncestor(raw, { fallbackToStartDir: true });
        if (repoDir) pushWithWorkspace(repoDir);
    }
    if (!out.length && opts.fallbackDir) pushWithWorkspace(resolve(opts.fallbackDir));
    return out;
}

export function pickRepoForTargetPath(targetPath, workspaceDirs = [], fallbackDir = null) {
    if (typeof targetPath !== 'string' || !targetPath) return fallbackDir;
    const candidates = [tryRealpathNorm(targetPath), resolve(targetPath).replace(/\\/g, '/')];
    let bestDir = null, bestLen = -1;
    for (const dir of Array.isArray(workspaceDirs) ? workspaceDirs : []) {
        if (!dir) continue;
        for (const base of [tryRealpathNorm(dir).replace(/\/+$/, ''), resolve(dir).replace(/\\/g, '/').replace(/\/+$/, '')]) {
            if (!base) continue;
            for (const c of candidates) if ((c === base || c.startsWith(`${base}/`)) && base.length > bestLen) { bestLen = base.length; bestDir = dir; }
        }
    }
    if (bestDir) return bestDir;
    if (isAbsolute(targetPath)) {
        const nearest = findNearestRepoAncestor(targetPath, { fallbackToStartDir: true });
        if (nearest && hasPlexerIndex(nearest)) return nearest;
    }
    return fallbackDir;
}

export function buildUniqueRepoLabels(dirs) {
    const counts = new Map();
    for (const d of dirs) { const b = basename(d) || 'repo'; counts.set(b, (counts.get(b) || 0) + 1); }
    return dirs.map((d) => {
        const b = basename(d) || 'repo';
        if ((counts.get(b) || 0) <= 1) return b;
        const parent = basename(dirname(d));
        return parent ? `${parent}/${b}` : b;
    });
}

function findScopedWorkspaceIndex(dirs, labels, prompt) {
    const text = String(prompt ?? '');
    if (!text) return -1;
    const pathHits = new Array(dirs.length).fill(0);
    for (const m of text.matchAll(/(?:^|[\s`("',])([A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})\b/g)) {
        const rel = m[1].replace(/^\.\//, '');
        if (!rel || rel.includes('..')) continue;
        for (let i = 0; i < dirs.length; i++) if (existsSync(join(dirs[i], rel))) pathHits[i]++;
    }
    const maxPath = Math.max(0, ...pathHits);
    if (maxPath > 0) {
        const winners = pathHits.map((c, i) => (c === maxPath ? i : -1)).filter((i) => i >= 0);
        if (winners.length === 1) return winners[0];
    }
    const matches = labels.map((l, i) => (new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeRegExp(basename(l))}(?:/|\\b)`, 'i').test(text) ? i : -1)).filter((i) => i >= 0);
    return matches.length === 1 ? matches[0] : -1;
}

const prefixPointer = (label, pointer) => {
    const raw = String(pointer ?? '').trim();
    return !raw || raw.startsWith(`${label}/`) ? raw : `${label}/${raw}`;
};

export function queryMultiWorkspaceContext(workspaceDirs, distilledPrompt, queryOpts = {}) {
    const dirs = (Array.isArray(workspaceDirs) ? workspaceDirs : []).filter((d) => d && existsSync(contextDirFor(d)));
    if (!dirs.length) return null;
    if (dirs.length === 1) return queryPromptContext(dirs[0], distilledPrompt, queryOpts);

    const cappedDirs = dirs.slice(0, 6), labels = buildUniqueRepoLabels(cappedDirs);
    const prefixSingleRepoResult = (res, dir, label) => ({
        ...res,
        hits: (res.hits ?? []).map((h) => ({ ...h, pointer: prefixPointer(label, h.pointer), repoLabel: label, repoDir: dir })),
        coEditPointers: (res.coEditPointers ?? []).map((p) => prefixPointer(label, p)),
        repoDir: dir,
        repoLabel: label,
        multiRoot: false,
    });
    const scopedIdx = findScopedWorkspaceIndex(cappedDirs, labels, distilledPrompt);
    if (scopedIdx !== -1) {
        const res = queryPromptContext(cappedDirs[scopedIdx], distilledPrompt, queryOpts);
        if (res?.hits?.length && ((res.coverageStrong ?? 0) >= 0.1 || res.hits.some((h) => h.pinned))) {
            return prefixSingleRepoResult(res, cappedDirs[scopedIdx], labels[scopedIdx]);
        }
    }

    const perRepo = [];
    let bestWeak = null;
    for (let i = 0; i < cappedDirs.length; i++) {
        const res = queryPromptContext(cappedDirs[i], distilledPrompt, queryOpts);
        if (!res) continue;
        if (!bestWeak || (res.coverageStrong ?? 0) > (bestWeak.coverageStrong ?? 0)) bestWeak = res;
        if (res.hits?.length && (res.hits.some((h) => h.pinned) || (res.coverageStrong ?? 0) >= STRONG_FLOOR || (res.coverage ?? 0) >= HIGH_FLOOR)) {
            perRepo.push({ dir: cappedDirs[i], label: labels[i], res });
        }
    }
    if (!perRepo.length) return bestWeak;
    if (perRepo.length === 1) return prefixSingleRepoResult(perRepo[0].res, perRepo[0].dir, perRepo[0].label);

    const hitById = new Map(), docs = [], pinnedOut = [], seenPins = new Set(), coEdits = [], seenCo = new Set();
    const coupledOut = [], seenCoupled = new Set();
    let maxStrong = 0, maxBroad = 0, anyEdit = false;
    for (const { dir, label, res } of perRepo) {
        maxStrong = Math.max(maxStrong, res.coverageStrong ?? 0);
        maxBroad = Math.max(maxBroad, res.coverage ?? 0);
        if (res.isEditPrompt || res.editEnvelope) anyEdit = true;
        for (const ptr of res.coEditPointers ?? []) { const p = prefixPointer(label, ptr); if (!seenCo.has(p)) { seenCo.add(p); coEdits.push(p); } }
        for (const ca of res.coupledArtifacts ?? []) {
            if (!ca?.path) continue;
            const cp = prefixPointer(label, ca.path);
            if (!seenCoupled.has(cp)) { seenCoupled.add(cp); coupledOut.push({ ...ca, path: cp }); }
        }
        (res.hits ?? []).forEach((h, idx) => {
            const ptr = prefixPointer(label, h.pointer);
            const hit = { ...h, pointer: ptr, title: h.title ? `${h.title}` : ptr, repoLabel: label, repoDir: dir };
            if (h.pinned) { if (!seenPins.has(ptr)) { seenPins.add(ptr); pinnedOut.push(hit); } return; }
            const docId = `${label}::${idx}::${ptr}`;
            hitById.set(docId, hit);
            docs.push({ id: docId, scope: label, score: typeof h.score === 'number' && Number.isFinite(h.score) && h.score > 0 ? h.score : 1 / (idx + 1) });
        });
    }
    const rankedHits = fuseScopes(docs).ranked.map((r) => hitById.get(r.id)).filter(Boolean);
    return {
        query: distilledPrompt, hits: [...pinnedOut, ...rankedHits], coEditPointers: coEdits.slice(0, 6),
        ...(coupledOut.length ? { coupledArtifacts: coupledOut.slice(0, 4) } : {}),
        coverageStrong: maxStrong, coverage: maxBroad, isEditPrompt: anyEdit, editEnvelope: anyEdit,
        multiRoot: true, federatedRepos: perRepo.map((p) => p.label),
    };
}
