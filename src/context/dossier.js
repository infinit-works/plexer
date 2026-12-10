import { existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { loadGraphCached } from './graph-store.js';
import { isFileLikeNode, tryReadFileSync, tryStatSync } from '../util/fs.js';
import { cacheDir, readJson, writeJsonAtomic } from '../util/state.js';
import { contextDirFor } from '../util/paths.js';

const MANIFEST_FILES = ['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'rokit.toml', 'default.project.json', 'Makefile'];

function computeManifestStamp(absRoot, ctxDir) {
    const parts = [];
    for (const f of MANIFEST_FILES) {
        const st = tryStatSync(join(absRoot, f));
        if (st) parts.push(`${f}:${st.size}:${Math.floor(st.mtimeMs)}`);
    }
    const dbSt = tryStatSync(join(ctxDir, '.cache', 'index.sqlite'));
    if (dbSt) parts.push(`db:${Math.floor(dbSt.mtimeMs)}`);
    return parts.join('|');
}

function extractManifestCommands(absRoot) {
    const cmds = {};
    const langs = new Set();
    const pkg = readJson(join(absRoot, 'package.json'));
    if (pkg && typeof pkg === 'object') {
        langs.add(pkg.type === 'module' ? 'js/esm' : 'js/ts');
        const s = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
        if (s.test) cmds.test = `npm test (${String(s.test).slice(0, 60)})`;
        for (const key of ['build', 'lint', 'typecheck', 'check']) if (s[key]) cmds[key] = `npm run ${key}`;
    }
    const pyTxt = existsSync(join(absRoot, 'pyproject.toml')) ? tryReadFileSync(join(absRoot, 'pyproject.toml'), 'utf8') : null;
    if (pyTxt !== null) {
        langs.add('python');
        if (!cmds.test && /pytest/i.test(pyTxt)) cmds.test = 'pytest';
        if (!cmds.lint && /ruff/i.test(pyTxt)) cmds.lint = 'ruff check';
        if (!cmds.typecheck && /mypy/i.test(pyTxt)) cmds.typecheck = 'mypy';
    }
    if (existsSync(join(absRoot, 'go.mod'))) { langs.add('go'); cmds.test ??= 'go test ./...'; cmds.build ??= 'go build ./...'; }
    if (existsSync(join(absRoot, 'Cargo.toml'))) { langs.add('rust'); cmds.test ??= 'cargo test'; cmds.build ??= 'cargo check'; }
    if (existsSync(join(absRoot, 'rokit.toml')) || existsSync(join(absRoot, 'default.project.json'))) langs.add('luau');
    return { commands: cmds, ecosystems: [...langs] };
}

function extractGraphHighlights(graph) {
    if (!graph?.nodes?.length) return { files: 0, symbols: 0, topDirs: [], entrypoints: [] };
    const fileSet = new Set(), dirCounts = new Map(), inDeg = new Map(), nodeById = new Map();
    let symbols = 0;
    for (const n of graph.nodes) {
        nodeById.set(n.id, n);
        if (!isFileLikeNode(n)) symbols++;
        const rel = String(n.path || n.file || '').replace(/\\/g, '/');
        if (!rel) continue;
        fileSet.add(rel);
        if (n.kind === 'file') {
            const top = rel.includes('/') ? rel.split('/')[0] : '(root)';
            dirCounts.set(top, (dirCounts.get(top) ?? 0) + 1);
        }
    }
    for (const e of graph.edges ?? []) {
        if (e.relation === 'contains') continue;
        const to = nodeById.get(e.target ?? e.to);
        const rel = String(to?.path || to?.file || '').replace(/\\/g, '/');
        if (rel) inDeg.set(rel, (inDeg.get(rel) ?? 0) + 1);
    }
    return {
        files: fileSet.size,
        symbols,
        topDirs: [...dirCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([d, c]) => `${d}(${c})`),
        entrypoints: [...inDeg.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([f]) => f),
    };
}

const dossierPath = (repoRoot, overrideDir) => join(cacheDir(repoRoot, overrideDir), 'dossier.json');

export function getOrBuildRepoDossier(repoRoot, opts = {}) {
    const absRoot = resolve(repoRoot);
    const ctxDir = opts.contextDir ? resolve(opts.contextDir) : contextDirFor(absRoot);
    const dPath = dossierPath(absRoot, opts.contextDir);
    const stamp = computeManifestStamp(absRoot, ctxDir);
    if (!opts.force) {
        const cached = readJson(dPath);
        if (cached && cached.stamp === stamp && cached.version === 1) return cached;
    }
    const graph = opts.graph ?? (existsSync(ctxDir) ? loadGraphCached(ctxDir) : null);
    const dossier = { version: 1, name: basename(absRoot), stamp, ...extractManifestCommands(absRoot), ...extractGraphHighlights(graph), updatedAt: Date.now() };
    try { if (existsSync(ctxDir)) writeJsonAtomic(dPath, dossier); } catch { /* non-fatal */ }
    return dossier;
}

export function formatRepoDossier(dossier) {
    if (!dossier) return '';
    const eco = dossier.ecosystems?.length ? ` [${dossier.ecosystems.join(', ')}]` : '';
    const lines = [`[plexer dossier] ${dossier.name}${eco}: ${dossier.files || 0} files, ${dossier.symbols || 0} symbols`];
    const cmdParts = Object.entries(dossier.commands ?? {}).map(([k, v]) => `${k}=\`${v}\``);
    if (cmdParts.length) lines.push(`  cmds: ${cmdParts.join(' · ')}`);
    if (dossier.topDirs?.length) lines.push(`  dirs: ${dossier.topDirs.join(', ')}`);
    if (dossier.entrypoints?.length) lines.push(`  hubs: ${dossier.entrypoints.join(', ')}`);
    const text = lines.join('\n');
    return text.length > 450 ? `${text.slice(0, 447)}…` : text;
}
