/**
 * Caller import binding resolution and breaking-contract detection (`src/blast/oracle/callers.js`).
 */
import { readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { isFileLikeNode, tryRealpath } from '../../util/fs.js';
import { escapeRegExp, normalizeRelFile, resolveSafeRepoFile, spanRange } from '../../util/spans.js';
import {
    CALLER_RELATIONS, DIRECT_CALL_RELATIONS, MAX_ORACLE_FILE_BYTES,
    extractExportedSymbols, findBalancedClose, langForFile, maskLineStringsAndComments,
    splitTopLevel, stripCommentsPreserveLines,
} from './exports.js';

function parseJsImportBindings({ lines, matchesTarget, siteSet, findLineIn, namedBindings, namespaceAliases }) {
    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i].trim();
        if (!/^(?:import|export)\b/.test(raw) && !/\brequire\s*\(/.test(raw)) continue;
        let stmt = lines[i], endIdx = i;
        if (/^(?:import|export)\b/.test(raw) && !/\bfrom\s+['"]/.test(stmt)) {
            while (endIdx + 1 < lines.length && endIdx - i < 30) {
                stmt += `\n${lines[++endIdx]}`;
                if (/\bfrom\s+['"]/.test(lines[endIdx]) || lines[endIdx].includes(';')) break;
            }
        }
        const fromM = /\bfrom\s+['"]([^'"]+)['"]/.exec(stmt) || /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/.exec(stmt);
        const atSite = siteSet ? [...siteSet].some((s) => s >= i + 1 && s <= endIdx + 1) : false;
        if ((!fromM && !atSite) || (fromM && !matchesTarget(fromM[1]) && !atSite)) { i = endIdx; continue; }
        const nsM = /\*\s+as\s+([A-Za-z_$]\w*)/.exec(stmt);
        if (nsM) namespaceAliases.push({ ns: nsM[1], line: i + 1 });
        const open = stmt.indexOf('{'), close = open >= 0 ? findBalancedClose(stmt, open, '{', '}') : -1;
        if (close > open) {
            const isReq = /\brequire\s*\(/.test(stmt);
            const bindingRe = isReq ? /^([A-Za-z_$]\w*)(?:\s*:\s*([A-Za-z_$]\w*))?$/ : /^([A-Za-z_$]\w*)(?:\s+as\s+([A-Za-z_$]\w*))?$/;
            for (const part of stmt.slice(open + 1, close).split(',')) {
                const clean = part.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim().replace(/^type\s+/, '');
                const bm = bindingRe.exec(clean);
                if (bm && !namedBindings.has(bm[1])) namedBindings.set(bm[1], { localName: bm[2] || bm[1], line: findLineIn(bm[1], i, endIdx) });
            }
        }
        i = endIdx;
    }
}

function parsePythonImportBindings({ lines, matchesTarget, siteSet, findLineIn, namedBindings }) {
    for (let i = 0; i < lines.length; i++) {
        const m = /^\s*from\s+([A-Za-z0-9_.]+)\s+import\s+(.+)$/.exec(lines[i]);
        if (!m || (!matchesTarget(m[1]) && !siteSet?.has(i + 1))) continue;
        let rhs = m[2], endIdx = i;
        if (rhs.includes('(') && !rhs.includes(')')) {
            while (endIdx + 1 < lines.length && endIdx - i < 12) {
                rhs += `\n${lines[++endIdx]}`;
                if (lines[endIdx].includes(')')) break;
            }
        }
        for (const part of rhs.replace(/[()]/g, '').split(',')) {
            const pm = /^\s*([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(part);
            if (pm && !namedBindings.has(pm[1])) namedBindings.set(pm[1], { localName: pm[2] || pm[1], line: findLineIn(pm[1], i, endIdx) });
        }
        i = endIdx;
    }
}

function parseRustImportBindings({ lines, stem, siteSet, namedBindings }) {
    for (let i = 0; i < lines.length; i++) {
        const m = /^\s*(?:pub\s+)?use\s+([^;]+);/.exec(lines[i]);
        if (!m || (!m[1].includes(stem) && !siteSet?.has(i + 1))) continue;
        const open = m[1].indexOf('{'), close = open >= 0 ? m[1].indexOf('}', open) : -1;
        const parts = close > open ? m[1].slice(open + 1, close).split(',') : [m[1].split('::').pop() ?? ''];
        for (const part of parts) {
            const pm = /^\s*([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(part);
            if (pm && !namedBindings.has(pm[1])) namedBindings.set(pm[1], { localName: pm[2] || pm[1], line: i + 1 });
        }
    }
}

function parseGoImportBindings({ lines, targetRel, directCaller, namespaceAliases }) {
    const targetDir = posix.dirname(targetRel);
    const pkgName = targetDir && targetDir !== '.' ? targetDir.split('/').pop() : '';
    const samePkg = Boolean(directCaller && posix.dirname(directCaller) === targetDir);
    if (samePkg) return { samePkg: true };
    let inImportBlock = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (/^import\s*\($/.test(line)) { inImportBlock = true; continue; }
        if (inImportBlock && line === ')') { inImportBlock = false; continue; }
        const m = inImportBlock
            ? /^(?:([A-Za-z_]\w*)\s+)?"([^"]+)"/.exec(line)
            : /^import\s+(?:([A-Za-z_]\w*)\s+)?"([^"]+)"/.exec(line);
        if (!m) continue;
        const spec = m[2];
        if (!pkgName || (spec !== pkgName && !spec.endsWith(`/${pkgName}`) && !spec.endsWith(`/${targetDir}`))) continue;
        const ns = m[1] || pkgName;
        if (ns && ns !== '_' && ns !== '.') namespaceAliases.push({ ns, line: i + 1 });
    }
    return { samePkg: false };
}

function parseLuauImportBindings({ lines, stem, namespaceAliases }) {
    if (!stem) return;
    const escStem = escapeRegExp(stem);
    const reqRe = new RegExp(`^\\s*local\\s+([A-Za-z_]\\w*)\\s*=\\s*require\\s*\\([^)]*\\b${escStem}\\b`);
    for (let i = 0; i < lines.length; i++) {
        const m = reqRe.exec(lines[i]);
        if (m) namespaceAliases.push({ ns: m[1], line: i + 1 });
    }
}

const JS_TS_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const stripExtSafe = (p) => { const ext = posix.extname(p); return ext ? p.slice(0, -ext.length) : p; };
const stripJsTsExt = (p) => p.replace(JS_TS_EXT_RE, '');

function jsImportSpecMatchesTarget(directCaller, normSpec, normTarget) {
    const cleanTarget = normTarget.replace(/^\.\//, '');
    const targetNoExt = stripExtSafe(cleanTarget);
    const targetStemNoIndex = targetNoExt.replace(/\/index$/, '');
    if (/^\.{1,2}(?:\/|$)/.test(normSpec)) {
        const joined = posix.normalize(posix.join(posix.dirname(directCaller), normSpec)).replace(/^\.\//, '');
        if (joined === cleanTarget || joined === targetNoExt || joined === targetStemNoIndex) return true;
        const specNoExt = stripJsTsExt(joined);
        if (JS_TS_EXT_RE.test(joined) && JS_TS_EXT_RE.test(cleanTarget) && specNoExt === targetNoExt) return true;
        if (specNoExt === targetStemNoIndex) return true;
        return false;
    }
    return false;
}

function pythonImportSpecMatchesTarget(directCaller, normSpec, normTarget) {
    const cleanTarget = normTarget.replace(/^\.\//, '');
    const modPath = cleanTarget.replace(/\.pyi?$/i, '').replace(/\/__init__$/, '');
    const modDotted = modPath.replaceAll('/', '.');
    const modNoSrc = modPath.startsWith('src/') ? modPath.slice(4).replaceAll('/', '.') : null;
    if (normSpec.startsWith('.')) {
        const dm = /^(\.+)(.*)$/.exec(normSpec);
        if (!dm) return false;
        let baseDir = posix.dirname(directCaller);
        for (let up = 1; up < dm[1].length; up++) baseDir = posix.dirname(baseDir);
        const rest = dm[2].replaceAll('.', '/');
        const resolved = posix.normalize(rest ? posix.join(baseDir, rest) : baseDir).replace(/^\.\//, '');
        return resolved === cleanTarget || resolved === modPath;
    }
    return normSpec === modDotted || (modNoSrc !== null && normSpec === modNoSrc);
}

export function parseImportBindings(lines, lang, targetRel, siteLines = null, directCaller = null) {
    const namedBindings = new Map(), namespaceAliases = [];
    const normTarget = normalizeRelFile(targetRel);
    const stem = stripExtSafe(normTarget).split('/').pop() ?? '', base = normTarget.split('/').pop() ?? '';
    const matchesTarget = (spec) => {
        if (!spec || !stem) return false;
        const norm = String(spec).replace(/\\/g, '/');
        if (directCaller && lang === 'js') {
            return jsImportSpecMatchesTarget(normalizeRelFile(directCaller), norm, normTarget);
        }
        if (directCaller && lang === 'python') {
            return pythonImportSpecMatchesTarget(normalizeRelFile(directCaller), norm, normTarget);
        }
        return norm === base || norm === stem || norm.endsWith(`/${base}`) || norm.endsWith(`/${stem}`)
            || norm.endsWith(`/${stem}.js`) || norm.endsWith(`/${stem}.ts`) || norm.endsWith(`/${stem}.mjs`) || norm.endsWith(`.${stem}`);
    };
    const siteSet = siteLines?.length ? new Set(siteLines) : null;
    const findLineIn = (orig, from, to) => {
        const re = new RegExp(`\\b${escapeRegExp(orig)}\\b`);
        for (let idx = from; idx <= to; idx++) if (re.test(lines[idx])) return idx + 1;
        return from + 1;
    };
    const ctx = { lines, stem, targetRel, directCaller, matchesTarget, siteSet, findLineIn, namedBindings, namespaceAliases };
    let samePkg = false;

    if (lang === 'js' || lang === 'generic') parseJsImportBindings(ctx);
    else if (lang === 'python') parsePythonImportBindings(ctx);
    else if (lang === 'rust') parseRustImportBindings(ctx);
    else if (lang === 'go') samePkg = parseGoImportBindings(ctx).samePkg;
    else if (lang === 'luau') parseLuauImportBindings(ctx);
    return { namedBindings, namespaceAliases, samePkg };
}

function isSpreadArg(arg, lang) {
    const t = arg.trim();
    if (!t) return false;
    return lang === 'python' ? t.startsWith('*') : lang === 'go' ? t.endsWith('...') : lang === 'luau' ? t === '...' : t.startsWith('...');
}

// Extend only an unfinished JS argument list, with bounded lookahead.
function jsArgumentWindow(masked, open, lines, index) {
    let close = findBalancedClose(masked, open);
    let next = index + 1;
    while (close < 0 && next < lines.length && next <= index + 16) {
        if (masked.length + lines[next].length > 4096) return null;
        const part = maskLineStringsAndComments(lines[next++], 'js');
        if (part === null || part.includes('/')) return null;
        masked += '\n' + part;
        close = findBalancedClose(masked, open);
    }
    if (close < 0) return null;
    // A declaration can put its opening brace or return type on the next line.
    const tail = masked.slice(close + 1).trimStart();
    if (!tail) {
        while (next < lines.length && !lines[next].trim()) next++;
    }
    if (/^\s*[{:]/.test(tail || lines[next] || '')) return null;
    return { masked, close };
}

// Resolve the assertion receiver once per caller snapshot. A shadowed or
// reassigned helper is not evidence that an argument was omitted on purpose.
const nodeAssertionReceivers = new WeakMap();
function isNodeAssertion(lines, name) {
    let cache = nodeAssertionReceivers.get(lines);
    if (!cache) nodeAssertionReceivers.set(lines, cache = new Map());
    if (cache.has(name)) return cache.get(name);
    const id = escapeRegExp(name);
    const module = "['\"](?:node:)?assert(?:/strict)?['\"]";
    const esm = new RegExp("^\\s*import\\s+(?:\\*\\s+as\\s+)?" + id + "\\s+from\\s*" + module + "\\s*;?\\s*$");
    const cjs = new RegExp("^\\s*const\\s+" + id + "\\s*=\\s*require\\s*\\(\\s*" + module + "\\s*\\)\\s*;?\\s*$");
    const otherUse = new RegExp("(?<![\\w$])" + id + "(?![\\w$]|\\s*\\.\\s*[\\w$]+\\s*\\()");
    let bound = false;
    for (const line of lines) {
        if (!line.includes(name)) continue;
        if (!bound && (esm.test(line) || (cjs.test(line) && !lines.some(s => /\brequire\b(?!\s*\()/.test(s))))) {
            bound = true;
            continue;
        }
        if (otherUse.test(maskLineStringsAndComments(line, 'js') ?? line)) { bound = false; break; }
    }
    cache.set(name, bound);
    return bound;
}

function expectedThrow(lines, index, before, tail) {
    if (before && !/(?:=>|\{|\breturn)$/.test(before)) return false;
    let prefix = before;
    for (let i = index - 1; i >= 0 && i >= index - 3 && prefix.length < 1024; i--) {
        prefix = lines[i].slice(-1024) + '\n' + prefix;
    }
    const match = /(?:^|[;{}])\s*([A-Za-z_$][\w$]*)\s*\.\s*throws\s*\(\s*\(\s*\)\s*=>\s*(\{\s*(?:return\s*)?)?$/.exec(prefix);
    if (!match) return false;
    const suffix = tail + '\n' + (lines[index + 1] ?? '');
    if (!(match[2] ? /^\s*;?\s*\}\s*[,)]/ : /^\s*[,)]/).test(suffix)) return false;
    return isNodeAssertion(lines, match[1]);
}

function inspectArguments(masked, open, before, { lang, requiredArgs, lines, index, uncertain }) {
    let close;
    if (lang === 'js' && lines) {
        const call = jsArgumentWindow(masked, open, lines, index);
        if (!call) return uncertain?.();
        ({ masked, close } = call);
    } else close = findBalancedClose(masked, open);
    if (close < 0) return null;
    const raw = masked.slice(open + 1, close).trim();
    const args = raw ? splitTopLevel(raw) : [];
    if (args.some((a) => isSpreadArg(a, lang))) return uncertain?.();
    if (args.length >= requiredArgs) return null;
    if (lang === 'js' && lines && expectedThrow(lines, index, before, masked.slice(close + 1))) return null;
    return { observedArgs: args.length, requiredArgs };
}

export function inspectArityCallOnLine(rawLine, callNames, namespaceAliases, opts) {
    const { allowDotCall = false, isClass = false, lang = 'js' } = opts;
    const masked = maskLineStringsAndComments(rawLine, lang);
    if (!masked) return null;
    const trimmed = masked.trim();
    if (!trimmed) return null;
    const nsSet = new Set((namespaceAliases ?? []).map((a) => a.ns));

    for (const callName of callNames) {
        if (!callName) continue;
        const callRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(callName)}\\s*${lang === 'js' ? '(?:<[^<>\\n]{1,80}>\\s*)?(?:\\?\\.\\s*)?' : ''}\\(`, 'g');
        for (let m; (m = callRe.exec(masked)) !== null;) {
            const nameStart = m.index, openParen = m.index + m[0].length - 1;
            if (new RegExp(`^\\s*\\.\\s*(?:apply|call|bind)\\s*\\(`).test(masked.slice(nameStart + callName.length))) continue;
            const before = masked.slice(0, nameStart).trimEnd();
            if (isClass) { if (!/\bnew$/.test(before)) continue; }
            else {
                if (/(?:\bfunction|\bdef|\bfn|\bfunc|\bclass)$/.test(before)) continue;
                if (before.endsWith('.') || (lang !== 'js' && before.endsWith(':'))) {
                    const obj = /([A-Za-z_$]\w*)\s*[.:]$/.exec(before)?.[1] ?? '';
                    if (!allowDotCall && !(obj && nsSet.has(obj))) continue;
                }
            }
            const hit = inspectArguments(masked, openParen, before, opts);
            if (hit) return hit;
        }
    }
    return null;
}

function parseBarrelForwardedName(barrelLines, normRel, symName) {
    if (!barrelLines?.length || !symName) return null;
    const stem = normRel.split('/').pop()?.replace(/\.[^.]+$/, '') ?? '';
    const escStem = stem ? escapeRegExp(stem) : '';
    const specRe = escStem ? new RegExp(`from\\s+['"][^'"]*\\b${escStem}(?:\\.[^'"]+)?['"]`) : null;
    for (const raw of barrelLines) {
        if (!raw.includes('export') || !raw.includes('from')) continue;
        if (specRe && !specRe.test(raw)) continue;
        if (/^\s*export\s+\*\s+from\s+['"]/.test(raw)) return symName;
        const m = /^\s*export\s*\{([^}]+)\}\s*from\s+['"]/.exec(raw);
        if (!m) continue;
        for (const part of m[1].split(',')) {
            const pm = /^\s*(?:type\s+)?([A-Za-z_$]\w*)(?:\s+as\s+([A-Za-z_$]\w*))?\s*$/.exec(part);
            if (pm && pm[1] === symName) return pm[2] || pm[1];
        }
    }
    return null;
}

function buildContractOracleContext(rootDir, normRel, graph) {
    const nodes = graph.nodes ?? [], edges = graph.edges ?? [];
    const byId = graph._byId ?? new Map(nodes.map((n) => [n.id, n]));
    const fileNodes = graph._nodesByPath?.get(normRel) ?? nodes.filter((n) => normalizeRelFile(n.path) === normRel);
    const inEdgesOf = (id) => (graph._inEdges ? (graph._inEdges.get(id) ?? []) : edges.filter((e) => e.target === id));
    const resolveSrc = (e) => {
        const srcNode = byId.get(e.source);
        const srcFile = normalizeRelFile(srcNode?.path || (typeof e.source === 'string' ? e.source.split('#')[0].split('::')[0] : ''));
        return { srcNode, srcFile };
    };
    const fileNodeIds = new Set([normRel, ...fileNodes.filter(isFileLikeNode).map((n) => n.id)]);
    const directInEdges = [...fileNodeIds].flatMap(inEdgesOf).filter((e) => e && e.confidence !== 'interface_dispatch' && (e.relation === 'imports' || e.relation === 'reexports'));
    const seenEdgeKey = new Set(directInEdges.map((e) => `${e.source}->${e.target}:${e.relation}`));
    const fileInEdges = directInEdges.map((e) => ({ ...e, _targetFile: normRel, _barrelFile: null }));
    for (const e of directInEdges) {
        if (e.relation !== 'reexports') continue;
        const { srcNode, srcFile } = resolveSrc(e);
        if (!srcFile || srcFile === normRel) continue;
        const barrelIds = new Set([srcFile, ...(srcNode?.id ? [srcNode.id] : [])]);
        for (const be of [...barrelIds].flatMap(inEdgesOf)) {
            if (!be || be.confidence === 'interface_dispatch' || be.relation !== 'imports') continue;
            const bSrc = resolveSrc(be).srcFile;
            if (!bSrc || bSrc === normRel || bSrc === srcFile) continue;
            const ek = `${be.source}->${be.target}:${be.relation}`;
            if (seenEdgeKey.has(ek)) continue;
            seenEdgeKey.add(ek);
            fileInEdges.push({ ...be, _targetFile: srcFile, _barrelFile: srcFile });
        }
    }

    const absRoot = resolve(rootDir);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const diskCache = new Map(), bindCache = new Map();
    const readCaller = (srcFile) => {
        if (!srcFile || srcFile === normRel) return null;
        if (diskCache.has(srcFile)) return diskCache.get(srcFile);
        let lines = null;
        const safe = resolveSafeRepoFile(absRoot, realRoot, srcFile, { maxBytes: MAX_ORACLE_FILE_BYTES });
        if (safe) {
            try { lines = readFileSync(safe.realFile, 'utf8').split(/\r?\n/); }
            catch { lines = null; }
        }
        diskCache.set(srcFile, lines);
        return lines;
    };
    const getBindings = (srcFile, siteLines = null, targetSpec = normRel) => {
        const k = `${srcFile}::${targetSpec}::${siteLines?.join(',') ?? ''}`;
        if (bindCache.has(k)) return bindCache.get(k);
        const lines = readCaller(srcFile);
        const res = lines ? parseImportBindings(lines, langForFile(srcFile), targetSpec, siteLines, srcFile) : { namedBindings: new Map(), namespaceAliases: [] };
        bindCache.set(k, res);
        return res;
    };
    const resolveEdgeExportedName = (e, symName) => {
        if (!e?._barrelFile) return symName;
        return parseBarrelForwardedName(readCaller(e._barrelFile), normRel, symName);
    };
    const symEdgesFor = (symName, relSet) => {
        const ids = new Set([`${normRel}#${symName}`, `${normRel}::${symName}`]);
        for (const n of fileNodes) {
            if (isFileLikeNode(n)) continue;
            if (n.id === `${normRel}#${symName}` || n.id === `${normRel}::${symName}` || n.name === symName) ids.add(n.id);
        }
        return [...ids].flatMap(inEdgesOf).filter((e) => e && e.confidence !== 'interface_dispatch' && relSet.has(e.relation));
    };
    const candidateLinesFor = (e, srcNode, total) => {
        if (Array.isArray(e.sites) && e.sites.length) return e.sites.map(Number).filter((ln) => ln >= 1 && ln <= total);
        const r = srcNode?.span ? spanRange(srcNode.span) : null;
        const start = r ? Math.max(1, r.start) : 1, end = r ? Math.min(total, r.end) : total;
        return Array.from({ length: Math.max(0, end - start + 1) }, (_, idx) => start + idx);
    };
    return { normRel, fileInEdges, resolveSrc, readCaller, getBindings, resolveEdgeExportedName, symEdgesFor, candidateLinesFor };
}

const NO_BINDINGS = { namedBindings: new Map(), namespaceAliases: [] };

function findRemovedExportCallers(ctx, { symName, bareName, beforeInfo, maxCallersPerFinding }) {
    const callers = [], seen = new Set(), seenFiles = new Set();
    const add = (file, line, relation) => {
        if (callers.length >= maxCallersPerFinding || seen.has(`${file}:${line}`)) return;
        seen.add(`${file}:${line}`); seenFiles.add(file); callers.push({ file, line, relation });
    };
    for (const e of ctx.symEdgesFor(symName, CALLER_RELATIONS)) {
        if (callers.length >= maxCallersPerFinding) break;
        const { srcNode, srcFile } = ctx.resolveSrc(e), lines = ctx.readCaller(srcFile);
        if (!lines) continue;
        const cLang = langForFile(srcFile);
        const { namedBindings, namespaceAliases } = beforeInfo.isMethod ? NO_BINDINGS : ctx.getBindings(srcFile, e.sites, e._targetFile ?? ctx.normRel);
        const alias = namedBindings.get(symName)?.localName;
        // In JavaScript, `x.name` uses this export only when x is an import of the file.
        const names = cLang === 'js' && !beforeInfo.isMethod ? '(?<![\\w$])(?<!(?<!\\.\\.)\\.\\s*)' : '\\b';
        const nameRes = [bareName, ...(alias && alias !== bareName ? [alias] : [])].map((n) => new RegExp(`${names}${escapeRegExp(n)}\\b`))
            .concat(namespaceAliases.map(({ ns }) => new RegExp(`\\b${escapeRegExp(ns)}\\s*\\.\\s*${escapeRegExp(bareName)}\\b`)));
        const hitLn = ctx.candidateLinesFor(e, srcNode, lines.length).find((ln) => {
            const m = maskLineStringsAndComments(lines[ln - 1], cLang);
            return Boolean(m && nameRes.some((re) => re.test(m)));
        });
        if (hitLn) add(srcFile, hitLn, e.relation);
    }
    if (beforeInfo.isMethod || callers.length >= maxCallersPerFinding) return callers;
    for (const e of ctx.fileInEdges) {
        if (callers.length >= maxCallersPerFinding) break;
        const exportedName = ctx.resolveEdgeExportedName(e, symName);
        if (!exportedName) continue;
        const { srcFile } = ctx.resolveSrc(e);
        if (seenFiles.has(srcFile)) continue;
        const lines = ctx.readCaller(srcFile);
        if (!lines) continue;
        const { namedBindings, namespaceAliases } = ctx.getBindings(srcFile, e.sites, e._targetFile);
        const named = namedBindings.get(exportedName);
        if (named) { add(srcFile, named.line, e.relation); continue; }
        if (!namespaceAliases.length) continue;
        const cLang = langForFile(srcFile);
        const nsRes = namespaceAliases.map((a) => new RegExp(`\\b${escapeRegExp(a.ns)}\\s*\\.\\s*${escapeRegExp(exportedName)}\\b`));
        for (let ln = 1; ln <= lines.length; ln++) {
            const m = maskLineStringsAndComments(lines[ln - 1], cLang);
            if (m && nsRes.some((re) => re.test(m))) { add(srcFile, ln, 'references'); break; }
        }
    }
    return callers;
}

function findArityBreakCallers(ctx, { symName, bareName, afterInfo, maxCallersPerFinding }) {
    const callers = [], seen = new Set();
    const add = (file, line, observedArgs) => {
        if (callers.length >= maxCallersPerFinding || seen.has(`${file}:${line}`)) return;
        seen.add(`${file}:${line}`); callers.push({ file, line, observedArgs, requiredArgs: afterInfo.minRequiredArgs });
    };
    for (const e of ctx.symEdgesFor(symName, DIRECT_CALL_RELATIONS)) {
        if (callers.length >= maxCallersPerFinding) break;
        const { srcNode, srcFile } = ctx.resolveSrc(e), lines = ctx.readCaller(srcFile);
        if (!lines) continue;
        const cLang = langForFile(srcFile);
        const bindings = !afterInfo.isMethod ? ctx.getBindings(srcFile, e.sites, e._targetFile ?? ctx.normRel) : NO_BINDINGS;
        const alias = bindings.namedBindings.get(symName)?.localName;
        const callNames = [bareName, ...(alias && alias !== bareName ? [alias] : [])];
        for (const ln of ctx.candidateLinesFor(e, srcNode, lines.length)) {
            if (callers.length >= maxCallersPerFinding) break;
            const hit = inspectArityCallOnLine(lines[ln - 1], callNames, bindings.namespaceAliases, { allowDotCall: afterInfo.isMethod || cLang !== 'js', isClass: afterInfo.kind === 'class', lang: cLang, lines, index: ln - 1, requiredArgs: afterInfo.minRequiredArgs });
            if (hit) add(srcFile, ln, hit.observedArgs);
        }
    }
    if (afterInfo.isMethod || callers.length >= maxCallersPerFinding) return callers;
    for (const e of ctx.fileInEdges) {
        if (callers.length >= maxCallersPerFinding) break;
        const exportedName = ctx.resolveEdgeExportedName(e, symName);
        if (!exportedName) continue;
        const { srcFile } = ctx.resolveSrc(e), lines = ctx.readCaller(srcFile);
        if (!lines) continue;
        const cLang = langForFile(srcFile), bindings = ctx.getBindings(srcFile, e.sites, e._targetFile), named = bindings.namedBindings.get(exportedName);
        if (!named && !bindings.namespaceAliases.length) continue;
        const callNames = bindings.namespaceAliases.map(({ ns }) => `${ns}.${exportedName}`);
        if (named) callNames.push(named.localName);
        for (let ln = 1; ln <= lines.length && callers.length < maxCallersPerFinding; ln++) {
            const hit = inspectArityCallOnLine(lines[ln - 1], callNames, [], { isClass: afterInfo.kind === 'class', lang: cLang, lines, index: ln - 1, requiredArgs: afterInfo.minRequiredArgs });
            if (hit) add(srcFile, ln, hit.observedArgs);
        }
    }
    return callers;
}

export function detectBreakingContracts(rootDir, relFile, beforeText, afterText, graph, { maxFindings = 4, maxCallersPerFinding = 3 } = {}) {
    if (!rootDir || !relFile || !beforeText || !afterText || !graph || beforeText === afterText) return [];
    if (Buffer.byteLength(beforeText, 'utf8') > MAX_ORACLE_FILE_BYTES || Buffer.byteLength(afterText, 'utf8') > MAX_ORACLE_FILE_BYTES) return [];

    const normRel = normalizeRelFile(relFile), lang = langForFile(normRel);
    if (stripCommentsPreserveLines(beforeText, lang).replace(/\s+/g, '') === stripCommentsPreserveLines(afterText, lang).replace(/\s+/g, '')) return [];

    const beforeExports = extractExportedSymbols(beforeText, normRel);
    if (!beforeExports.size) return [];
    const afterExports = extractExportedSymbols(afterText, normRel);
    const ctx = buildContractOracleContext(rootDir, normRel, graph);

    const findings = [];
    for (const [symName, beforeInfo] of beforeExports) {
        if (findings.length >= maxFindings) break;
        const afterInfo = afterExports.get(symName), bareName = beforeInfo.bareName || symName;

        if (!afterInfo) {
            const callers = findRemovedExportCallers(ctx, { symName, bareName, beforeInfo, maxCallersPerFinding });
            if (callers.length) findings.push({ kind: 'removed_export', symbol: symName, file: normRel, reason: 'removed export', callers });
            continue;
        }
        if (!beforeInfo.callable || !afterInfo.callable || !(afterInfo.minRequiredArgs > beforeInfo.minRequiredArgs)) continue;
        const callers = findArityBreakCallers(ctx, { symName, bareName, afterInfo, maxCallersPerFinding });
        if (callers.length) {
            findings.push({
                kind: 'arity_break', symbol: symName, file: normRel,
                beforeMinArgs: beforeInfo.minRequiredArgs, afterMinArgs: afterInfo.minRequiredArgs,
                reason: `requires ${afterInfo.minRequiredArgs} args, was ${beforeInfo.minRequiredArgs}`, callers,
            });
        }
    }
    return findings;
}
