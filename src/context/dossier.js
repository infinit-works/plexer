import { existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { loadGraphCached } from './graph-store.js';
import { resolveBinary } from '../util/binary.js';
import { isFileLikeNode, tryReadFileSync, tryStatSync } from '../util/fs.js';
import { WALK_RELATIONS, isInterfaceDispatchEdge } from '../util/graph-types.js';
import { readJson, writeJsonAtomic } from '../util/state.js';
import { contextDirFor } from '../util/paths.js';

const MANIFEST_FILES = ['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'rokit.toml', 'default.project.json', 'Makefile'];

function detectPyBins(absRoot) {
    const cache = new Map();
    return ['pytest', 'ruff', 'mypy'].reduce((acc, b) => {
        const local = resolveBinary(b, { absRoot, checkVenvBin: true, cache });
        acc[b] = local;
        return acc;
    }, {});
}

function hasTomlToolConfig(pyTxt, toolName) {
    if (!pyTxt) return false;
    if (new RegExp(`^\\s*\\[tool\\.${toolName}(?:[.\\s\\]])`, 'm').test(pyTxt)) return true;
    const depSectionRe = /^\s*\[(?:project\.optional-dependencies|dependency-groups|tool\.poetry\.(?:group\.[^.\]]+\.)?(?:dev-)?dependencies)\][\s\S]*?(?=^\s*\[|(?![\s\S]))/gm;
    let m;
    while ((m = depSectionRe.exec(pyTxt)) !== null) {
        if (new RegExp(`(?:^|["',\\s])${toolName}(?:["'\\s>=<~!,;\\[]|$)`, 'im').test(m[0])) return true;
    }
    return false;
}

function computeManifestStamp(absRoot, ctxDir, pyBins = null) {
    const parts = [];
    for (const f of MANIFEST_FILES) {
        const st = tryStatSync(join(absRoot, f));
        if (st) parts.push(`${f}:${st.size}:${Math.floor(st.mtimeMs)}:${Math.floor(st.ctimeMs)}`);
    }
    const dbSt = tryStatSync(join(ctxDir, '.cache', 'index.sqlite'));
    if (dbSt) parts.push(`db:${dbSt.size}:${Math.floor(dbSt.mtimeMs)}:${Math.floor(dbSt.ctimeMs)}`);
    if (existsSync(join(absRoot, 'pyproject.toml'))) {
        const bins = pyBins ?? detectPyBins(absRoot);
        parts.push(`py:${['pytest', 'ruff', 'mypy'].map((b) => (bins[b] ? '1' : '0')).join('')}`);
    }
    return parts.join('|');
}

function extractManifestCommands(absRoot, pyBins = null) {
    const cmds = {};
    const langs = new Set();
    const pkg = readJson(join(absRoot, 'package.json'));
    if (pkg && typeof pkg === 'object') {
        langs.add(pkg.type === 'module' ? 'js/esm' : 'js/ts');
        const s = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
        if (s.test && !/Error:\s*no test specified|^\s*echo\b/i.test(String(s.test))) {
            const cleaned = String(s.test).replace(/\s+/g, ' ').trim();
            cmds.test = cleaned.length <= 60 ? `npm test (${cleaned})` : 'npm test';
        }
        for (const key of ['build', 'lint', 'typecheck', 'check']) if (s[key]) cmds[key] = `npm run ${key}`;
    }
    const pyTxt = existsSync(join(absRoot, 'pyproject.toml')) ? tryReadFileSync(join(absRoot, 'pyproject.toml'), 'utf8') : null;
    if (pyTxt !== null) {
        langs.add('python');
        const bins = pyBins ?? detectPyBins(absRoot);
        if (!cmds.test && hasTomlToolConfig(pyTxt, 'pytest')) {
            if (bins.pytest) {
                const isLocal = bins.pytest.startsWith(absRoot);
                cmds.test = isLocal ? bins.pytest : 'pytest';
            } else {
                const pyBin = process.platform === 'win32' ? 'python' : 'python3';
                const envPrefix = process.platform !== 'win32' && existsSync(join(absRoot, 'src')) ? 'PYTHONPATH=src ' : '';
                cmds.test = `${envPrefix}${pyBin} -m unittest (pytest unavailable)`;
            }
        }
        if (!cmds.lint && hasTomlToolConfig(pyTxt, 'ruff') && bins.ruff) cmds.lint = 'ruff check';
        if (!cmds.typecheck && hasTomlToolConfig(pyTxt, 'mypy') && bins.mypy) cmds.typecheck = 'mypy';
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
        if (!e || !WALK_RELATIONS.has(e.relation) || isInterfaceDispatchEdge(e)) continue;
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

const dossierPath = (absRoot, ctxDir) => join(ctxDir, '.cache', 'dossier.json');

export function getOrBuildRepoDossier(repoRoot, opts = {}) {
    const absRoot = resolve(repoRoot);
    const ctxDir = contextDirFor(absRoot, opts.contextDir);
    const dPath = dossierPath(absRoot, ctxDir);
    const pyBins = existsSync(join(absRoot, 'pyproject.toml')) ? detectPyBins(absRoot) : null;
    const stamp = computeManifestStamp(absRoot, ctxDir, pyBins);
    if (!opts.force) {
        const cached = readJson(dPath);
        if (cached && cached.stamp === stamp && cached.version === 1) return cached;
    }
    const graph = opts.graph ?? (existsSync(ctxDir) ? loadGraphCached(ctxDir, { repoRoot: absRoot }) : null);
    const dossier = { version: 1, name: basename(absRoot), stamp, ...extractManifestCommands(absRoot, pyBins), ...extractGraphHighlights(graph), updatedAt: Date.now() };
    try { if (existsSync(ctxDir)) writeJsonAtomic(dPath, dossier); } catch (err) { if (!(err && typeof err === 'object' && 'code' in err)) throw err; }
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
    if (text.length <= 450) return text;
    let end = 447;
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
    return `${text.slice(0, end)}…`;
}
