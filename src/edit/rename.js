import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadGraphCached } from '../context/graph-store.js';
import { ensureFreshGraph } from '../graph/refresh.js';
import { checkSyntaxDelta, findAstIdentifierRanges } from '../graph/ast-guard.js';
import { fuseLspReferencesForSymbol } from '../lsp/fuse.js';
import { isFileLikeNode, NON_CODE_FILE_NODE_KINDS, tryRealpath, writeFileAtomic } from '../util/fs.js';
import { qualifiedName } from '../util/graph-types.js';
import { contextDirFor } from '../util/paths.js';
import { escapeRegExp, resolveSafeRepoFile } from '../util/spans.js';

const IDENT_VALID_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const CODE_RENAME_EXT_RE = /\.(?:[cm]?[jt]sx?|pyi?|luau?|go|rs|java|kt|kts|swift|c|cc|cpp|cxx|h|hh|hpp|hxx|rb|php|cs|dart|gd|ex|exs|erl|hrl|gleam|scala|zig|nim|ml|mli|hs|clj|cljs|cljc|sh|bash|zsh|sql|prisma|proto|gql|graphql|vue|svelte|astro)$/i;
const RENAME_CODE_RELATIONS = new Set(['calls', 'imports', 'reexports', 'implements', 'extends', 'references', 'overrides', 'instantiates', 'decorates', 'schema_link']);
const MEMBER_NODE_KINDS = new Set(['method', 'property', 'field', 'member', 'getter', 'setter']);

const normalizeRel = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
const isCodeRenamePath = (rel) => typeof rel === 'string' && CODE_RENAME_EXT_RE.test(rel);
const isNonCodeNode = (node) => Boolean(node && (NON_CODE_FILE_NODE_KINDS.has(node.kind) || node.artifact === true));

function blankUntilNewline(text, out, i) {
    while (i < text.length && text[i] !== '\n') out[i++] = ' ';
    return i;
}

function blankLuauDashComment(text, out, i, isLuau, filePath) {
    const n = text.length;
    if (text[i + 2] === '[') {
        let eq = 0;
        while (i + 3 + eq < n && text[i + 3 + eq] === '=') eq++;
        if (text[i + 3 + eq] === '[') {
            const closeSeq = `]${'='.repeat(eq)}]`;
            const openEnd = Math.min(n, i + 4 + eq);
            while (i < openEnd) out[i++] = ' ';
            while (i < n && !text.startsWith(closeSeq, i)) {
                if (text[i] !== '\n') out[i] = ' ';
                i++;
            }
            const closeEnd = Math.min(n, i + closeSeq.length);
            while (i < closeEnd) out[i++] = ' ';
            return i;
        }
    }
    const looksLikeStandalone = !filePath
        && (i === 0 || /[\s;)]/.test(text[i - 1]))
        && (i + 2 >= n || /[\s-]/.test(text[i + 2]));
    return (isLuau || looksLikeStandalone) ? blankUntilNewline(text, out, i) : i + 1;
}

function blankBlockComment(text, out, i) {
    const n = text.length;
    out[i++] = ' '; out[i++] = ' ';
    while (i < n && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] !== '\n') out[i] = ' ';
        i++;
    }
    if (i + 1 < n) { out[i++] = ' '; out[i++] = ' '; }
    return i;
}

function blankTripleQuote(text, out, i, q) {
    const n = text.length;
    const endOpen = Math.min(n, i + 3);
    while (i < endOpen) out[i++] = ' ';
    while (i < n && !(text[i] === q && text[i + 1] === q && text[i + 2] === q)) {
        if (text[i] === '\\' && i + 1 < n) {
            out[i++] = ' ';
            if (text[i] !== '\n') out[i] = ' ';
            i++;
            continue;
        }
        if (text[i] !== '\n') out[i] = ' ';
        i++;
    }
    const endClose = Math.min(n, i + 3);
    while (i < endClose) out[i++] = ' ';
    return i;
}

function blankSingleQuote(text, out, i, q) {
    const n = text.length;
    out[i++] = ' ';
    while (i < n && text[i] !== q) {
        if (text[i] === '\\' && i + 1 < n) {
            out[i++] = ' ';
            if (text[i] !== '\n') out[i] = ' ';
            i++;
            continue;
        }
        if (text[i] !== '\n') out[i] = ' ';
        i++;
    }
    if (i < n) out[i++] = ' ';
    return i;
}

function maskCommentsAndStrings(text, filePath = '') {
    const out = text.split('');
    const n = text.length;
    const isLuau = /\.luau?$/i.test(filePath);
    for (let i = 0; i < n; ) {
        const ch = text[i];
        const next = text[i + 1];
        if ((ch === '/' && next === '/') || (ch === '#' && (i === 0 || text[i - 1] === '\n' || /\s/.test(text[i - 1])))) {
            i = blankUntilNewline(text, out, i);
        } else if (ch === '-' && next === '-') {
            i = blankLuauDashComment(text, out, i, isLuau, filePath);
        } else if (ch === '/' && next === '*') {
            i = blankBlockComment(text, out, i);
        } else if ((ch === '"' || ch === "'") && next === ch && text[i + 2] === ch) {
            i = blankTripleQuote(text, out, i, ch);
        } else if (ch === '"' || ch === "'" || ch === '`') {
            i = blankSingleQuote(text, out, i, ch);
        } else {
            i++;
        }
    }
    return out.join('');
}

function findWordBoundaryRanges(text, targetName, filePath = '') {
    const masked = maskCommentsAndStrings(text, filePath);
    const re = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(targetName)}(?![A-Za-z0-9_$])`, 'g');
    const ranges = [];
    let m;
    while ((m = re.exec(masked)) !== null) ranges.push({ startIndex: m.index, endIndex: m.index + targetName.length });
    return ranges;
}

export function scanBalancedBrace(text, startIdx, dir) {
    const end = dir < 0 ? Math.max(0, startIdx - 800) : Math.min(text.length, startIdx + 4096);
    const open = dir < 0 ? '}' : '{';
    const close = dir < 0 ? '{' : '}';
    const pOpen = dir < 0 ? ')' : '(';
    const pClose = dir < 0 ? '(' : ')';
    const bOpen = dir < 0 ? ']' : '[';
    const bClose = dir < 0 ? '[' : ']';
    let brace = 0, paren = 0, bracket = 0;
    for (let i = startIdx; dir < 0 ? i >= end : i < end; i += dir) {
        const c = text[i];
        if (c === open) brace++;
        else if (c === pOpen) paren++;
        else if (c === bOpen) bracket++;
        else if (c === pClose) { if (paren === 0 && dir < 0) return -1; if (paren > 0) paren--; }
        else if (c === bClose) { if (bracket === 0 && dir < 0) return -1; if (bracket > 0) bracket--; }
        else if (c === close) {
            if (brace === 0 && paren === 0 && bracket === 0) return i;
            if (brace > 0) brace--;
        }
    }
    return -1;
}

function goPackageAliasFromSpec(explicitAlias, pkgPath) {
    if (explicitAlias) return explicitAlias === '_' || explicitAlias === '.' ? null : explicitAlias;
    const parts = String(pkgPath || '').replace(/\/+$/, '').split('/').filter(Boolean);
    if (parts.length === 0) return null;
    let candidate = parts[parts.length - 1];
    if (/^v\d+$/.test(candidate) && parts.length >= 2) candidate = parts[parts.length - 2];
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(candidate) ? candidate : null;
}

function collectNamespaceAliases(sourceText) {
    const aliases = new Set();
    for (const re of [
        /\bimport\s+\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g,
        /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*require\s*\(/g,
        /\blocal\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*require\s*\(/g,
    ]) {
        for (const m of sourceText.matchAll(re)) aliases.add(m[1]);
    }
    // Python: `import mod`, `import pkg.mod as alias`, `import a, b as c`
    for (const m of sourceText.matchAll(/^[ \t]*import\s+([^\n#;]+)/gm)) {
        const rest = m[1].trim();
        if (!rest || /^["'`{*(]/.test(rest) || /\bfrom\b/.test(rest)) continue;
        for (const part of rest.split(',')) {
            const pm = /^\s*([A-Za-z_][A-Za-z0-9_.]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?\s*$/.exec(part);
            if (!pm) continue;
            const alias = pm[2] || pm[1].split('.').pop();
            if (alias) aliases.add(alias);
        }
    }
    // Go: `import "path/pkg"`, `import alias "path/pkg"`, and `import ( ... )` blocks
    for (const m of sourceText.matchAll(/^[ \t]*import\s+(?:([A-Za-z_.][A-Za-z0-9_]*)\s+)?["`]([^"`\n]+)["`]/gm)) {
        const alias = goPackageAliasFromSpec(m[1], m[2]);
        if (alias) aliases.add(alias);
    }
    for (const blk of sourceText.matchAll(/\bimport\s*\(([\s\S]*?)\)/g)) {
        for (const m of blk[1].matchAll(/^[ \t]*(?:([A-Za-z_.][A-Za-z0-9_]*)\s+)?["`]([^"`\n]+)["`]/gm)) {
            const alias = goPackageAliasFromSpec(m[1], m[2]);
            if (alias) aliases.add(alias);
        }
    }
    return aliases;
}

function classifyPropertyOccurrence(sourceText, startIndex, endIndex, isDefFile, namespaceAliases) {
    const beforeSlice = sourceText.slice(Math.max(0, startIndex - 80), startIndex);
    if (/(?:\?\.|\.|->)\s*$/.test(beforeSlice)) {
        const owner = /([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:\?\.|\.)\s*$/.exec(beforeSlice)?.[1];
        return (isDefFile && owner === 'exports') || (owner && namespaceAliases.has(owner)) ? 'rename' : 'skip';
    }
    let prevIdx = startIndex - 1;
    while (prevIdx >= 0 && /\s/.test(sourceText[prevIdx])) prevIdx--;
    let nextIdx = endIndex;
    while (nextIdx < sourceText.length && /\s/.test(sourceText[nextIdx])) nextIdx++;
    const prevCh = prevIdx >= 0 ? sourceText[prevIdx] : '';
    const nextCh = nextIdx < sourceText.length ? sourceText[nextIdx] : '';
    if (prevCh !== '{' && prevCh !== ',') return 'rename';

    const isExplicitKey = nextCh === ':' && sourceText[nextIdx + 1] !== ':';
    const isShorthandDefault = nextCh === '=' && sourceText[nextIdx + 1] !== '=';
    const isShorthandKey = nextCh === '}' || nextCh === ',';
    if (!isExplicitKey && !isShorthandKey && !isShorthandDefault) return 'rename';

    const braceIdx = scanBalancedBrace(sourceText, prevIdx, -1);
    if (braceIdx < 0) return 'rename';
    const beforeBrace = sourceText.slice(Math.max(0, braceIdx - 60), braceIdx).trimEnd();
    if (/(?:^|[;\n])\s*(?:import|export)\b(?:\s+type\b)?(?:\s+[A-Za-z_$][A-Za-z0-9_$]*\s*,)?\s*$/.test(beforeBrace)
        || /\bmodule\.exports\s*=\s*$/.test(beforeBrace)) return 'rename';

    const closeIdx = scanBalancedBrace(sourceText, braceIdx + 1, 1);
    const afterClose = closeIdx >= 0 ? sourceText.slice(closeIdx + 1, Math.min(sourceText.length, closeIdx + 120)) : '';
    const isDecl = /\b(?:const|let|var)\s*$/.test(beforeBrace);
    if (isDecl && /^\s*=\s*require\s*\(/.test(afterClose)) return 'rename';
    if (isExplicitKey || isShorthandDefault) return 'skip';
    if (isDecl || /^\s*=(?!=|>)/.test(afterClose) || /^\s*(?::[^),=]*)?(?:=[^,)]*)?\s*\)\s*(?::[^{=]*?)?(?:=>|\{)/.test(afterClose)) return 'skip';
    if (/\b(?:return|yield|await|default)\s*$/.test(beforeBrace) || /(?:=>|[=(,:?[&|!+\-*/])\s*$/.test(beforeBrace)) return 'shorthand';
    return 'rename';
}

function filterPropertyRanges(sourceText, ranges, isMemberRename, isDefFile, oldSym = '', newSym = '') {
    if (isMemberRename || ranges.length === 0) return ranges;
    const aliases = collectNamespaceAliases(sourceText);
    const out = [];
    for (const r of ranges) {
        const action = classifyPropertyOccurrence(sourceText, r.startIndex, r.endIndex, isDefFile, aliases);
        if (action === 'skip') continue;
        out.push(action === 'shorthand' && oldSym && newSym ? { ...r, replacement: `${oldSym}: ${newSym}` } : r);
    }
    return out;
}

function applyRanges(sourceText, ranges, newName) {
    let out = sourceText;
    for (let i = ranges.length - 1; i >= 0; i--) {
        const r = ranges[i];
        out = out.slice(0, r.startIndex) + (r.replacement ?? newName) + out.slice(r.endIndex);
    }
    return out;
}

function fileImportsOrAccessesSymbol(sourceText, oldSym) {
    const escaped = escapeRegExp(oldSym);
    const symWordRe = new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`);
    const stmtRes = [
        /(?:^|[;\n])\s*(?:import|from|use|require)\b[^\n;]*(?:\{[^}]*\}[^\n;]*)?|(?:^|[;\n])\s*export\b[^\n;]*(?:\{[^}]*\}[^\n;]*)?\bfrom\b[^\n;]*/gm,
        /(?:const|let|var)\s*\{[^}]*\}\s*=\s*require\s*\(/g,
    ];
    for (const re of stmtRes) for (const m of sourceText.matchAll(re)) if (symWordRe.test(m[0])) return true;
    for (const alias of collectNamespaceAliases(sourceText)) {
        const escAlias = escapeRegExp(alias);
        if (new RegExp(`(?<![A-Za-z0-9_$])${escAlias}\\s*\\.\\s*${escaped}(?![A-Za-z0-9_$])`).test(sourceText)) return true;
        if (new RegExp(`(?<![A-Za-z0-9_$])${escAlias}\\s*:\\s*${escaped}\\s*\\(`).test(sourceText)) return true;
    }
    return false;
}

function addGraphEdgeCandidates(graph, defIds, defFiles, inScope, candidateFiles, directSymbolFiles) {
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    const barrelFileIds = new Set();
    const barrelFiles = new Set(defFiles);
    const reexportByDstId = new Map();
    const reexportByDstFile = new Map();
    for (const e of graph.edges ?? []) {
        if (e.relation !== 'reexports' || e.confidence === 'interface_dispatch') continue;
        const dstId = e.target ?? e.to;
        const toRel = normalizeRel(nodeById.get(dstId)?.path || nodeById.get(dstId)?.file);
        if (dstId) {
            if (!reexportByDstId.has(dstId)) reexportByDstId.set(dstId, []);
            reexportByDstId.get(dstId).push(e);
        }
        if (toRel) {
            if (!reexportByDstFile.has(toRel)) reexportByDstFile.set(toRel, []);
            reexportByDstFile.get(toRel).push(e);
        }
    }
    const visitedIds = new Set(defIds);
    const visitedFiles = new Set(defFiles);
    const queue = [
        ...[...defIds].map((id) => ({ id, file: '' })),
        ...[...defFiles].map((file) => ({ id: '', file })),
    ];
    for (let qi = 0; qi < queue.length; qi++) {
        const cur = queue[qi];
        const edges = [
            ...(cur.id ? (reexportByDstId.get(cur.id) ?? []) : []),
            ...(cur.file ? (reexportByDstFile.get(cur.file) ?? []) : []),
        ];
        for (const e of edges) {
            const srcId = e.source ?? e.from;
            const fromRel = normalizeRel(nodeById.get(srcId)?.path || nodeById.get(srcId)?.file);
            if (srcId) barrelFileIds.add(srcId);
            if (fromRel) {
                barrelFiles.add(fromRel);
                if (isCodeRenamePath(fromRel) && inScope(fromRel)) candidateFiles.add(fromRel);
            }
            const nextId = srcId && !visitedIds.has(srcId) ? srcId : '';
            const nextFile = fromRel && !visitedFiles.has(fromRel) ? fromRel : '';
            if (nextId) visitedIds.add(nextId);
            if (nextFile) visitedFiles.add(nextFile);
            if (nextId || nextFile) queue.push({ id: nextId, file: nextFile });
        }
    }
    for (const e of graph.edges ?? []) {
        if (!RENAME_CODE_RELATIONS.has(e.relation) || e.confidence === 'interface_dispatch' || e.relation === 'interface_dispatch') continue;
        const fromNode = nodeById.get(e.source ?? e.from);
        if (!fromNode || isNonCodeNode(fromNode)) continue;
        const fromRel = normalizeRel(fromNode.path || fromNode.file);
        if (!fromRel || !isCodeRenamePath(fromRel) || !inScope(fromRel)) continue;
        const dstId = e.target ?? e.to;
        const toRel = normalizeRel(nodeById.get(dstId)?.path || nodeById.get(dstId)?.file);
        if (defIds.has(dstId)) { candidateFiles.add(fromRel); directSymbolFiles.add(fromRel); }
        else if (barrelFileIds.has(dstId) || barrelFiles.has(toRel)) candidateFiles.add(fromRel);
    }
}

function isMemberDefinitionNode(n) {
    if (MEMBER_NODE_KINDS.has(String(n.kind || '').toLowerCase())) return true;
    const rawQual = String(qualifiedName(n) || n.id || '');
    const symPart = rawQual.includes('#') ? rawQual.slice(rawQual.indexOf('#') + 1) : rawQual;
    return symPart.includes('.') || symPart.includes(':');
}

function parseRenameTargetSpec(rawOldName) {
    const raw = String(rawOldName || '').trim();
    const colonIdx = raw.lastIndexOf(':');
    const fileSpec = colonIdx > 0 ? normalizeRel(raw.slice(0, colonIdx)) : null;
    const symSpec = colonIdx > 0 ? raw.slice(colonIdx + 1).trim() : raw;
    return { raw, fileSpec, symSpec, oldSym: symSpec.split(/[.#]/).pop() || symSpec };
}

function nodeMatchesRenameSpec(n, symSpec, oldSym) {
    if (n.name === symSpec) return true;
    const qual = qualifiedName(n);
    if (qual && (qual === symSpec || qual.endsWith(`.${symSpec}`) || qual.endsWith(`#${symSpec}`))) return true;
    if (n.owner && `${n.owner}.${n.name}` === symSpec) return true;
    return !/[.#]/.test(symSpec) && (n.name === oldSym || qual.endsWith(`.${oldSym}`));
}

function collectRenameCandidates(graph, targetSpec, inScope) {
    const { fileSpec, symSpec, oldSym } = targetSpec;
    const allCodeDefs = graph.nodes.filter((n) => {
        if (isFileLikeNode(n) || isNonCodeNode(n)) return false;
        const rel = normalizeRel(n.path || n.file);
        return isCodeRenamePath(rel) && inScope(rel) && nodeMatchesRenameSpec(n, symSpec, oldSym);
    });
    const defNodes = fileSpec
        ? allCodeDefs.filter((n) => { const rel = normalizeRel(n.path || n.file); return rel === fileSpec || rel.endsWith(`/${fileSpec}`); })
        : allCodeDefs;
    if (defNodes.length === 0) {
        return { errorRes: { ok: false, error: fileSpec ? `No indexed definition found for "${fileSpec}:${symSpec}".` : `No indexed definition found for symbol "${symSpec}".` } };
    }
    if (defNodes.length > 1) {
        const distinct = new Set(defNodes.map((n) => `${normalizeRel(n.path || n.file)}::${qualifiedName(n) || n.name}`));
        if (!fileSpec || distinct.size > 1) {
            const candidates = defNodes.map((n) => ({ file: normalizeRel(n.path || n.file), name: qualifiedName(n) || n.name, kind: n.kind, span: n.span || null }));
            const list = candidates.slice(0, 12).map((c) => `  - ${c.file}:${c.name} (${c.kind}${c.span ? ` ${c.span}` : ''})`).join('\n');
            const tail = candidates.length > 12 ? `\n  ... (+${candidates.length - 12} more)` : '';
            return { errorRes: { ok: false, ambiguous: true, candidates, error: `Ambiguous symbol "${fileSpec ? `${fileSpec}:${symSpec}` : symSpec}" matches ${defNodes.length} definitions; qualify with <file:symbol>:\n${list}${tail}` } };
        }
    }
    const defIds = new Set(defNodes.map((n) => n.id));
    const defFiles = new Set(defNodes.map((n) => normalizeRel(n.path || n.file)));
    const candidateFiles = new Set(defFiles);
    const directSymbolFiles = new Set(defFiles);
    addGraphEdgeCandidates(graph, defIds, defFiles, inScope, candidateFiles, directSymbolFiles);
    return { defNodes, candidateFiles, defFiles, directSymbolFiles, isMemberRename: defNodes.some(isMemberDefinitionNode) };
}

function hasTopLevelDeclOf(sourceText, symName, filePath = '') {
    const masked = maskCommentsAndStrings(sourceText, filePath);
    const esc = escapeRegExp(symName);
    const declRe = new RegExp(`^(?:export\\s+(?:default\\s+)?)?(?:declare\\s+)?(?:async\\s+)?(?:function\\*?|class|const|let|var|type|interface|enum|def|fn|func|local\\s+function|local)\\s+${esc}(?![A-Za-z0-9_$])`);
    const importRe = new RegExp(`^import\\s+(?:type\\s+)?(?:${esc}(?![A-Za-z0-9_$])|\\*\\s+as\\s+${esc}(?![A-Za-z0-9_$])|\\{[^}]*(?<![A-Za-z0-9_$])${esc}(?![A-Za-z0-9_$])[^}]*\\})`);
    let depth = 0;
    for (const line of masked.split('\n')) {
        const trimmed = line.trim();
        if (depth === 0 && (declRe.test(trimmed) || importRe.test(trimmed))) return true;
        for (let i = 0; i < line.length; i++) {
            if (line[i] === '{') depth++;
            else if (line[i] === '}' && depth > 0) depth--;
        }
    }
    return false;
}

function findSameScopeCollision(graph, renameCtx, planned, newSym) {
    const defIds = new Set(renameCtx.defNodes.map((n) => n.id));
    const defOwnersByFile = new Map();
    for (const n of renameCtx.defNodes) {
        const rel = normalizeRel(n.path || n.file);
        if (!defOwnersByFile.has(rel)) defOwnersByFile.set(rel, new Set());
        defOwnersByFile.get(rel).add(n.owner || '');
    }
    const plannedFiles = new Set(planned.map((p) => p.rel));
    for (const n of graph.nodes) {
        if (defIds.has(n.id) || isFileLikeNode(n) || isNonCodeNode(n) || n.name !== newSym) continue;
        const rel = normalizeRel(n.path || n.file);
        const owner = n.owner || '';
        if (defOwnersByFile.has(rel) && defOwnersByFile.get(rel).has(owner)) return rel;
        if (!renameCtx.isMemberRename && plannedFiles.has(rel) && !owner) return rel;
    }
    if (!renameCtx.isMemberRename) {
        for (const p of planned) {
            if (hasTopLevelDeclOf(p.beforeText, newSym, p.rel)) return p.rel;
        }
    }
    return null;
}

function keepLspVerifiedRanges(beforeText, allRanges, keptRanges, lspLines) {
    if (!lspLines?.size) return keptRanges;
    const keptStarts = new Set(keptRanges.map((r) => r.startIndex));
    const lineStarts = [0];
    for (let i = 0; i < beforeText.length; i++) {
        if (beforeText.charCodeAt(i) === 10) lineStarts.push(i + 1);
    }
    const lineOfIndex = (idx) => {
        let lo = 0;
        let hi = lineStarts.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (lineStarts[mid] <= idx) lo = mid;
            else hi = mid - 1;
        }
        return lo + 1;
    };
    const merged = [...keptRanges];
    for (const r of allRanges) {
        if (keptStarts.has(r.startIndex)) continue;
        if (lspLines.has(lineOfIndex(r.startIndex))) {
            keptStarts.add(r.startIndex);
            merged.push(r);
        }
    }
    return merged.sort((a, b) => a.startIndex - b.startIndex);
}

async function planSingleFileRename(absRoot, realRoot, rel, oldSym, newSym, renameCtx) {
    if (!isCodeRenamePath(rel)) return { skipped: true };
    const safe = resolveSafeRepoFile(absRoot, realRoot, rel);
    if (!safe) return { skipped: true };
    const beforeText = readFileSync(safe.realFile, 'utf8');
    if (!beforeText.includes(oldSym)) return { skipped: true };
    if (!renameCtx.defFiles.has(rel) && !renameCtx.directSymbolFiles?.has(rel) && !fileImportsOrAccessesSymbol(beforeText, oldSym)) {
        return { skipped: true };
    }
    let ranges = await findAstIdentifierRanges(safe.realFile, beforeText, oldSym);
    const astScoped = ranges !== null;
    if (ranges === null) ranges = findWordBoundaryRanges(beforeText, oldSym, rel);
    const rawRanges = ranges;
    ranges = filterPropertyRanges(beforeText, rawRanges, renameCtx.isMemberRename, renameCtx.defFiles.has(rel), oldSym, newSym);
    ranges = keepLspVerifiedRanges(beforeText, rawRanges, ranges, renameCtx.lspVerifiedLines?.get(rel));
    if (ranges.length === 0) return { skipped: true };
    const afterText = applyRanges(beforeText, ranges, newSym);
    if (afterText === beforeText) return { skipped: true };
    const guard = await checkSyntaxDelta(safe.realFile, beforeText, afterText);
    if (!guard.ok) {
        return { aborted: { ok: false, error: `AST syntax guard aborted rename in ${rel} (introduced ${guard.delta} error(s) near L${guard.firstErrorLine ?? '?'}). Zero files were written.`, file: rel, syntaxGuard: guard } };
    }
    return { plan: { rel, abs: safe.realFile, beforeText, afterText, count: ranges.length, astScoped } };
}

async function commitPlannedRenames(planned, absRoot, ctxDir, opts) {
    const written = [];
    try {
        for (const p of planned) { writeFileAtomic(p.abs, p.afterText); written.push(p); }
    } catch (err) {
        const rollbackErrors = [];
        for (const w of written) {
            try { writeFileAtomic(w.abs, w.beforeText); }
            catch (rbErr) { rollbackErrors.push(`${w.rel}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`); }
        }
        return { ok: false, error: `Rename failed during write (${err.message}); rolled back ${written.length} file(s)${rollbackErrors.length ? `; rollback failures: ${rollbackErrors.join(', ')}` : ''}.` };
    }
    if (!opts.noRefresh && existsSync(ctxDir)) {
        try { await ensureFreshGraph(absRoot, { contextDir: opts.contextDir }); }
        catch (err) { return { ok: true, refreshWarning: err instanceof Error ? err.message : String(err) }; }
    }
    return { ok: true };
}

async function augmentRenameCandidatesWithLsp(absRoot, graph, renameCtx, inScope, opts) {
    if (opts.lsp === false) return { lspUsed: false, lspAddedFiles: [] };
    if (!opts.lspPool && opts.lsp !== true) return { lspUsed: false, lspAddedFiles: [] };
    let tempPool = null;
    const lspPool = opts.lspPool ?? (tempPool = (await import('../lsp/pool.js')).createLspPool());
    const forceWarm = Boolean(opts.lsp);
    const timeoutMs = opts.lsp ? 5000 : 400;
    let lspUsed = false;
    const added = new Set();
    try {
        const cap = Math.min(4, renameCtx.defNodes.length);
        for (let i = 0; i < cap; i++) {
            const lspRes = await fuseLspReferencesForSymbol({
                lspPool, repoRoot: absRoot, graph, symbol: renameCtx.defNodes[i], forceWarm, timeoutMs,
            });
            if (!lspRes?.used) continue;
            lspUsed = true;
            for (const loc of [...(lspRes.references ?? []), ...(lspRes.implementations ?? [])]) {
                const rel = normalizeRel(loc?.file);
                if (!rel || !inScope(rel) || !isCodeRenamePath(rel)) continue;
                if (!renameCtx.candidateFiles.has(rel)) added.add(rel);
                renameCtx.candidateFiles.add(rel);
                renameCtx.directSymbolFiles.add(rel);
                const lineNum = Number(loc?.line) || 0;
                if (lineNum > 0) {
                    if (!renameCtx.lspVerifiedLines) renameCtx.lspVerifiedLines = new Map();
                    if (!renameCtx.lspVerifiedLines.has(rel)) renameCtx.lspVerifiedLines.set(rel, new Set());
                    renameCtx.lspVerifiedLines.get(rel).add(lineNum);
                }
            }
        }
    } finally {
        if (tempPool) await tempPool.shutdownAll();
    }
    return { lspUsed, lspAddedFiles: [...added].sort() };
}

export async function applyPlexerRename(rootDir, oldName, newName, opts = {}) {
    const targetSpec = parseRenameTargetSpec(oldName);
    const oldSym = targetSpec.oldSym;
    const newSym = String(newName || '').trim();
    if (!IDENT_VALID_RE.test(oldSym) || !IDENT_VALID_RE.test(newSym)) {
        return { ok: false, error: `Invalid identifier(s): "${targetSpec.raw}" -> "${newSym}".` };
    }
    if (oldSym === newSym) return { ok: false, error: `Old and new symbol names are identical ("${oldSym}").` };

    const absRoot = resolve(rootDir);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const ctxDir = opts.contextDir ? resolve(opts.contextDir) : contextDirFor(absRoot);
    const graph = opts.graph ?? loadGraphCached(ctxDir);
    if (!graph?.nodes?.length) return { ok: false, error: 'No plexer graph found. Run `plexer build` first.' };

    const prefixes = (Array.isArray(opts.in) ? opts.in : (opts.in ? [opts.in] : [])).map((p) => normalizeRel(p).replace(/\/$/, '')).filter(Boolean);
    const inScope = (rel) => !prefixes.length || prefixes.some((p) => rel === p || rel.startsWith(`${p}/`));
    const renameCtx = collectRenameCandidates(graph, targetSpec, inScope);
    if (renameCtx.errorRes) return renameCtx.errorRes;

    const { lspUsed, lspAddedFiles } = await augmentRenameCandidatesWithLsp(absRoot, graph, renameCtx, inScope, opts);

    const planned = [];
    for (const rel of [...renameCtx.candidateFiles].sort()) {
        const res = await planSingleFileRename(absRoot, realRoot, rel, oldSym, newSym, renameCtx);
        if (res.aborted) return res.aborted;
        if (res.plan) planned.push(res.plan);
    }
    if (planned.length === 0) return { ok: false, error: `Found definition for "${oldSym}" but 0 replaceable AST identifier occurrences.` };

    const collisionFile = findSameScopeCollision(graph, renameCtx, planned, newSym);
    if (collisionFile) {
        return { ok: false, collision: true, file: collisionFile, error: `Rename collision: symbol "${newSym}" already exists in ${collisionFile} (same scope). Zero files were written.` };
    }

    let refreshWarning = null;
    if (!opts.dryRun) {
        const writeRes = await commitPlannedRenames(planned, absRoot, ctxDir, opts);
        if (!writeRes.ok) return writeRes;
        refreshWarning = writeRes.refreshWarning ?? null;
    }
    const totalSites = planned.reduce((a, p) => a + p.count, 0);
    return {
        ok: true, dryRun: Boolean(opts.dryRun), oldName: oldSym, newName: newSym,
        filesChanged: planned.length, totalSites,
        files: planned.map((p) => ({ file: p.rel, sites: p.count, astScoped: p.astScoped })),
        summary: `${opts.dryRun ? '[dry-run] ' : ''}renamed ${oldSym} -> ${newSym} across ${planned.length} file(s) (${totalSites} site(s)):\n${planned.map((p) => `  ${p.rel} (${p.count})`).join('\n')}`,
        ...(lspUsed ? { lspUsed: true } : {}),
        ...(lspAddedFiles.length > 0 ? { lspAddedFiles } : {}),
        ...(refreshWarning ? { refreshWarning } : {}),
    };
}
