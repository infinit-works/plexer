/**
 * Graph-guided, AST-validated multi-file symbol rename (`src/edit/rename.js`, Serena-style).
 *
 * Renames a symbol across its definition file and all graph-connected reference files
 * in a single call, using Tree-sitter WASM identifier nodes (skipping comments/strings),
 * validating every touched file's syntax before committing atomically.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadGraphCached } from '../context/graph-store.js';
import { ensureFreshGraph } from '../graph/refresh.js';
import { checkSyntaxDelta, findAstIdentifierRanges } from '../util/ast-guard.js';
import { isFileLikeNode, NON_CODE_FILE_NODE_KINDS, tryRealpath, writeFileAtomic } from '../util/fs.js';
import { contextDirFor } from '../util/paths.js';
import { resolveSafeRepoFile } from '../util/span.js';

const IDENT_VALID_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const CODE_RENAME_EXT_RE = /\.(?:[cm]?[jt]sx?|pyi?|luau?|go|rs|java|kt|kts|swift|c|cc|cpp|cxx|h|hh|hpp|hxx|rb|php|cs|dart|gd|ex|exs|erl|hrl|gleam|scala|zig|nim|ml|mli|hs|clj|cljs|cljc|sh|bash|zsh|sql|prisma|proto|gql|graphql|vue|svelte|astro)$/i;
const RENAME_CODE_RELATIONS = new Set([
    'calls',
    'imports',
    'reexports',
    'implements',
    'extends',
    'references',
    'overrides',
    'instantiates',
    'decorates',
    'schema_link',
]);
const MEMBER_NODE_KINDS = new Set(['method', 'property', 'field', 'member', 'getter', 'setter']);

function normalizeRel(p) {
    return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function isCodeRenamePath(rel) {
    return typeof rel === 'string' && CODE_RENAME_EXT_RE.test(rel);
}

function isNonCodeNode(node) {
    return Boolean(node && (NON_CODE_FILE_NODE_KINDS.has(node.kind) || node.artifact === true));
}

function findWordBoundaryRanges(text, targetName) {
    const escaped = targetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`, 'g');
    const ranges = [];
    let m;
    while ((m = re.exec(text)) !== null) {
        ranges.push({ startIndex: m.index, endIndex: m.index + targetName.length });
    }
    return ranges;
}

function findEnclosingOpenBrace(text, fromIdx) {
    const minIdx = Math.max(0, fromIdx - 800);
    let braceDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    for (let i = fromIdx; i >= minIdx; i--) {
        const c = text[i];
        if (c === '}') braceDepth++;
        else if (c === ')') parenDepth++;
        else if (c === ']') bracketDepth++;
        else if (c === '(') {
            if (parenDepth === 0) return -1;
            parenDepth--;
        } else if (c === '[') {
            if (bracketDepth === 0) return -1;
            bracketDepth--;
        } else if (c === '{') {
            if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) return i;
            if (braceDepth > 0) braceDepth--;
        }
    }
    return -1;
}

function isImportOrExportBrace(beforeBrace) {
    return /(?:^|[;\n])\s*(?:import|export)\b(?:\s+type\b)?(?:\s+[A-Za-z_$][A-Za-z0-9_$]*\s*,)?\s*$/.test(beforeBrace);
}

function isObjectOrDestructureContext(beforeBrace) {
    return /\b(?:const|let|var|return|yield|await)\s*$/.test(beforeBrace)
        || /(?:=>|[=(,:?[&|!+\-*/])\s*$/.test(beforeBrace);
}

function isGuardedPropertyOccurrence(sourceText, startIndex, endIndex, isDefFile, namespaceAliases) {
    const beforeSlice = sourceText.slice(Math.max(0, startIndex - 80), startIndex);
    if (/(?:\?\.|\.|->)\s*$/.test(beforeSlice)) {
        const owner = /([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:\?\.|\.)\s*$/.exec(beforeSlice)?.[1];
        if (isDefFile && owner === 'exports') return false;
        if (owner && namespaceAliases.has(owner)) return false;
        return true;
    }

    let prevIdx = startIndex - 1;
    while (prevIdx >= 0 && /\s/.test(sourceText[prevIdx])) prevIdx--;
    let nextIdx = endIndex;
    while (nextIdx < sourceText.length && /\s/.test(sourceText[nextIdx])) nextIdx++;
    const prevCh = prevIdx >= 0 ? sourceText[prevIdx] : '';
    const nextCh = nextIdx < sourceText.length ? sourceText[nextIdx] : '';
    if (prevCh !== '{' && prevCh !== ',') return false;

    const isExplicitKey = nextCh === ':' && sourceText[nextIdx + 1] !== ':';
    const isShorthandKey = nextCh === '}' || nextCh === ',' || (nextCh === '=' && sourceText[nextIdx + 1] !== '=');
    if (!isExplicitKey && !isShorthandKey) return false;

    const braceIdx = findEnclosingOpenBrace(sourceText, prevIdx);
    if (braceIdx < 0) return false;
    const beforeBrace = sourceText.slice(Math.max(0, braceIdx - 60), braceIdx).trimEnd();
    if (isImportOrExportBrace(beforeBrace)) return false;
    return isExplicitKey || isObjectOrDestructureContext(beforeBrace);
}

function filterPropertyRanges(sourceText, ranges, isMemberRename, isDefFile) {
    if (isMemberRename || ranges.length === 0) return ranges;
    const namespaceAliases = new Set();
    for (const m of sourceText.matchAll(/\bimport\s+\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
        namespaceAliases.add(m[1]);
    }
    return ranges.filter((r) => !isGuardedPropertyOccurrence(sourceText, r.startIndex, r.endIndex, isDefFile, namespaceAliases));
}

function applyRanges(sourceText, ranges, newName) {
    if (!ranges.length) return sourceText;
    let out = sourceText;
    for (let i = ranges.length - 1; i >= 0; i--) {
        const r = ranges[i];
        out = out.slice(0, r.startIndex) + newName + out.slice(r.endIndex);
    }
    return out;
}

function buildScopeMatcher(inOpt) {
    const prefixes = (Array.isArray(inOpt) ? inOpt : (inOpt ? [inOpt] : []))
        .map((p) => normalizeRel(p).replace(/\/$/, ''))
        .filter(Boolean);
    return (rel) => !prefixes.length || prefixes.some((p) => rel === p || rel.startsWith(`${p}/`));
}

function addGraphEdgeCandidates(graph, defIds, defFiles, inScope, candidateFiles) {
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    for (const e of graph.edges ?? []) {
        if (!RENAME_CODE_RELATIONS.has(e.relation)) continue;
        const srcId = e.source ?? e.from;
        const dstId = e.target ?? e.to;
        const fromNode = nodeById.get(srcId);
        const toNode = nodeById.get(dstId);
        if (!fromNode || isNonCodeNode(fromNode)) continue;
        const fromRel = normalizeRel(fromNode.path || fromNode.file);
        if (!fromRel || !isCodeRenamePath(fromRel) || !inScope(fromRel)) continue;
        const toRel = toNode ? normalizeRel(toNode.path || toNode.file) : '';
        if (defIds.has(dstId) || defFiles.has(toRel)) {
            candidateFiles.add(fromRel);
        }
    }
}

function addTestCandidateFiles(graph, inScope, candidateFiles) {
    const testPathRe = /(?:^|\/)(?:test|tests|__tests__|spec)\b|\.(?:test|spec)\./i;
    for (const n of graph.nodes) {
        if (!isFileLikeNode(n) || isNonCodeNode(n)) continue;
        const rel = normalizeRel(n.path || n.file);
        if (!isCodeRenamePath(rel) || !inScope(rel) || candidateFiles.has(rel)) continue;
        if (testPathRe.test(rel)) {
            candidateFiles.add(rel);
        }
    }
}

function isMemberDefinitionNode(n) {
    if (MEMBER_NODE_KINDS.has(String(n.kind || '').toLowerCase())) return true;
    const rawQual = String(n.qualified || n.id || '');
    const symPart = rawQual.includes('#') ? rawQual.slice(rawQual.indexOf('#') + 1) : rawQual;
    return symPart.includes('.') || symPart.includes(':');
}

function collectRenameCandidates(graph, oldSym, inScope) {
    const defNodes = graph.nodes.filter((n) => {
        if (isFileLikeNode(n) || isNonCodeNode(n)) return false;
        const rel = normalizeRel(n.path || n.file);
        if (!isCodeRenamePath(rel) || !inScope(rel)) return false;
        return n.name === oldSym || String(n.qualified || '').endsWith(`.${oldSym}`);
    });
    if (defNodes.length === 0) return null;

    const defIds = new Set(defNodes.map((n) => n.id));
    const defFiles = new Set(defNodes.map((n) => normalizeRel(n.path || n.file)));
    const candidateFiles = new Set(defFiles);
    addGraphEdgeCandidates(graph, defIds, defFiles, inScope, candidateFiles);
    addTestCandidateFiles(graph, inScope, candidateFiles);
    const isMemberRename = defNodes.some(isMemberDefinitionNode);
    return { candidateFiles, defFiles, isMemberRename };
}

async function planSingleFileRename(absRoot, realRoot, rel, oldSym, newSym, renameCtx) {
    if (!isCodeRenamePath(rel)) return { skipped: true };
    const safe = resolveSafeRepoFile(absRoot, realRoot, rel);
    if (!safe) return { skipped: true };
    const abs = safe.realFile;
    const beforeText = readFileSync(abs, 'utf8');
    if (!beforeText.includes(oldSym)) return { skipped: true };

    let ranges = await findAstIdentifierRanges(abs, beforeText, oldSym);
    const astScoped = ranges !== null;
    if (ranges === null) {
        ranges = findWordBoundaryRanges(beforeText, oldSym);
    }
    ranges = filterPropertyRanges(beforeText, ranges, renameCtx.isMemberRename, renameCtx.defFiles.has(rel));
    if (ranges.length === 0) return { skipped: true };

    const afterText = applyRanges(beforeText, ranges, newSym);
    if (afterText === beforeText) return { skipped: true };

    const guard = await checkSyntaxDelta(abs, beforeText, afterText);
    if (!guard.ok) {
        return {
            aborted: {
                ok: false,
                error: `AST syntax guard aborted rename in ${rel} (introduced ${guard.delta} error(s) near L${guard.firstErrorLine ?? '?'}). Zero files were written.`,
                file: rel,
                syntaxGuard: guard,
            },
        };
    }
    return { plan: { rel, abs, beforeText, afterText, count: ranges.length, astScoped } };
}

async function planAllFileRenames(absRoot, realRoot, renameCtx, oldSym, newSym) {
    const planned = [];
    for (const rel of [...renameCtx.candidateFiles].sort()) {
        const res = await planSingleFileRename(absRoot, realRoot, rel, oldSym, newSym, renameCtx);
        if (res.aborted) return { aborted: res.aborted };
        if (res.plan) planned.push(res.plan);
    }
    return { planned };
}

async function commitPlannedRenames(planned, absRoot, ctxDir, opts) {
    const written = [];
    try {
        for (const p of planned) {
            writeFileAtomic(p.abs, p.afterText);
            written.push(p);
        }
    } catch (err) {
        const rollbackErrors = [];
        for (const w of written) {
            try {
                writeFileAtomic(w.abs, w.beforeText);
            } catch (rbErr) {
                rollbackErrors.push(`${w.rel}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
            }
        }
        const suffix = rollbackErrors.length ? `; rollback failures: ${rollbackErrors.join(', ')}` : '';
        return { ok: false, error: `Rename failed during write (${err.message}); rolled back ${written.length} file(s)${suffix}.` };
    }
    if (!opts.noRefresh && existsSync(ctxDir)) {
        try {
            await ensureFreshGraph(absRoot, { contextDir: opts.contextDir });
        } catch (err) {
            return { ok: true, refreshWarning: err instanceof Error ? err.message : String(err) };
        }
    }
    return { ok: true };
}

/**
 * Rename `oldName` -> `newName` across graph-resolved definition + caller/importer files.
 */
export async function applyPlexerRename(rootDir, oldName, newName, opts = {}) {
    const oldSym = String(oldName || '').trim();
    const newSym = String(newName || '').trim();
    if (!IDENT_VALID_RE.test(oldSym) || !IDENT_VALID_RE.test(newSym)) {
        return { ok: false, error: `Invalid identifier(s): "${oldSym}" -> "${newSym}".` };
    }
    if (oldSym === newSym) {
        return { ok: false, error: `Old and new symbol names are identical ("${oldSym}").` };
    }

    const absRoot = resolve(rootDir);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const ctxDir = opts.contextDir ? resolve(opts.contextDir) : contextDirFor(absRoot);
    const graph = opts.graph ?? loadGraphCached(ctxDir);
    if (!graph?.nodes?.length) {
        return { ok: false, error: 'No plexer graph found. Run `plexer build` first.' };
    }

    const inScope = buildScopeMatcher(opts.in);
    const renameCtx = collectRenameCandidates(graph, oldSym, inScope);
    if (!renameCtx) {
        return { ok: false, error: `No indexed definition found for symbol "${oldSym}".` };
    }

    const { aborted, planned } = await planAllFileRenames(absRoot, realRoot, renameCtx, oldSym, newSym);
    if (aborted) return aborted;
    if (planned.length === 0) {
        return { ok: false, error: `Found definition for "${oldSym}" but 0 replaceable AST identifier occurrences.` };
    }

    let refreshWarning = null;
    if (!opts.dryRun) {
        const writeRes = await commitPlannedRenames(planned, absRoot, ctxDir, opts);
        if (!writeRes.ok) return writeRes;
        refreshWarning = writeRes.refreshWarning ?? null;
    }

    const totalSites = planned.reduce((a, p) => a + p.count, 0);
    return {
        ok: true,
        dryRun: Boolean(opts.dryRun),
        oldName: oldSym,
        newName: newSym,
        filesChanged: planned.length,
        totalSites,
        files: planned.map((p) => ({ file: p.rel, sites: p.count, astScoped: p.astScoped })),
        summary: `${opts.dryRun ? '[dry-run] ' : ''}renamed ${oldSym} -> ${newSym} across ${planned.length} file(s) (${totalSites} site(s)):\n`
            + planned.map((p) => `  ${p.rel} (${p.count})`).join('\n'),
        ...(refreshWarning ? { refreshWarning } : {}),
    };
}
