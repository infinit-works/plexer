/**
 * Caller import binding resolution and breaking-contract detection (`src/blast/oracle/callers.js`).
 */
import { readdirSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { readImportedFiles } from '../../graph/contract-facts.js';
import { readConfigsAbove } from '../../graph/resolve/configs.js';
import { resolveJsOrPyImport } from '../../graph/resolve/imports.js';
import { isFileLikeNode, tryReadFileSync, tryRealpath, tryStatSync } from '../../util/fs.js';
import { escapeRegExp, normalizeRelFile, resolveSafeRepoFile, spanRange } from '../../util/spans.js';
import {
    CALLER_RELATIONS, DIRECT_CALL_RELATIONS, MAX_ORACLE_FILE_BYTES,
    extractExportedSymbols, findBalancedClose, langForFile, maskLineStringsAndComments,
    mayStillExport, splitTopLevel, stripCommentsPreserveLines, withNeededArgs,
} from './exports.js';
import { hideRebound, lineAt, literalsIn, outerLiterals, valueTracer } from './variables.js';

const IMPORT_RELATIONS = new Set(['imports', 'reexports']);
/** A file that code reads or loads by a path, or only the folder of it. */
const PATH_RELATIONS = new Set(['asset_link', 'dynamic_load']);

const isPathSuffix = (path, end) => path === end || path.endsWith(`/${end}`);
/** The folder names an `index.js`, `__init__.py`, `mod.rs` or `init.luau` file. */
const moduleName = (file) => {
    const path = file.replace(/\.[^./]+$/, '').replace(/\/(?:index|__init__|mod|init)$/, '');
    return posix.basename(path);
};

const PACKAGE_NAMES = {
    go: ['go.mod', /^module\s+(\S+)/m],
    rust: ['Cargo.toml', /^name\s*=\s*"([^"]+)"/m],
};

/** The name other packages import `file` by, from the nearest manifest. */
function packageName(rootDir, file) {
    const [manifest, nameRe] = PACKAGE_NAMES[langForFile(file)];
    for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
        const text = tryReadFileSync(resolve(rootDir, dir, manifest));
        if (text !== null || dir === '.' || dir === '/') return nameRe.exec(text ?? '')?.[1];
    }
}

/** Folders that a value names, whole or in parts as in `join(ROOT, "src", "app")`, seen from the caller or from the root. */
function writtenFolders(value, caller) {
    const joined = [...value.matchAll(/(["'`])[\w@.-]+\1(?:\s*,\s*(["'`])[\w@.-]+\2){1,8}(?=\s*\))/g)].map((m) => literalsIn(m[0]).join('/'));
    const paths = ['.', ...literalsIn(value), ...joined].filter((path) => /^[\w@./-]+$/.test(path));
    return [...new Set([posix.dirname(caller), ...paths.flatMap((path) => [posix.join(posix.dirname(caller), path), posix.join(path)])].map((dir) => dir.replace(/\/$/, '')))];
}

/** Whether a file name that is written in a value, next to its folder, can only be the target. */
function leadsToTarget(value, caller, target, rootDir, names) {
    const wanted = names.filter((name) => target === posix.normalize(name) || target.endsWith(`/${posix.basename(name)}`));
    if (!wanted.length) return false;
    const folders = writtenFolders(value, caller);
    // The disk is read only once the target itself fits. A name may be in any of the folders, so all of them must agree.
    return wanted.some((name) => {
        const paths = [...new Set(folders.map((dir) => posix.join(dir, name)))];
        return paths.includes(target) && paths.every((path) => path === target || path.startsWith('..') || !tryStatSync(resolve(rootDir, path))?.isFile());
    });
}

/** Names that only put a path together. Any other name the caller does not define may stand for any folder. */
const PATH_WORDS = new Set(['join', 'resolve', 'path', 'posix', 'nodePath', 'URL', 'url', 'import', 'pathToFileURL', 'fileURLToPath', 'dirname', '__dirname', '__filename', 'String', 'require']);

/** Decides whether the argument of a load, or the source of an import, is the target file, by the rules and settings the graph uses. */
function jsSpecMatcher(text, caller, target, rootDir, configCache) {
    const files = { has: (path) => path === target }, trace = valueTracer(text), computed = new Map();
    let configs;
    const matchesSpec = (spec) => {
        // A computed path such as `./plugins/${name}` can load any file under its fixed part.
        if (spec.startsWith('.') && spec.includes('${')) return target.startsWith(posix.join(posix.dirname(caller), spec.slice(0, spec.indexOf('${'))));
        if (!spec.startsWith('.')) configs ??= readConfigsAbove(rootDir, [caller, target], configCache);
        return resolveJsOrPyImport(spec, caller, files, configs) === target;
    };
    const matchesValue = (arg, spec, at) => {
        const { text: value, unknown } = trace(arg.replace(/process\s*\.\s*cwd\(\)/g, '""'), at);
        return ![...unknown].some((name) => !PATH_WORDS.has(name) && !(name === 'process' && !/process\s*\.\s*(?!cwd\b)/.test(value))) && leadsToTarget(value, caller, target, rootDir, [spec]);
    };
    return (arg, at = 0) => {
        const [spec] = literalsIn(arg);
        if (!spec) return false;
        if (matchesSpec(spec)) return true;
        if (/^\s*(["'`]).*\1\s*$/.test(arg) || !target.endsWith(posix.basename(spec))) return false;
        if (!computed.has(arg)) computed.set(arg, matchesValue(arg, spec, at));
        return computed.get(arg);
    };
}

function pythonSpecMatches(spec, caller, target) {
    const module = target.replace(/\.pyi?$/i, '').replace(/\/__init__$/, ''), [, dots, rest] = /^(\.*)(.*)$/.exec(spec);
    const path = dots ? posix.join(posix.dirname(caller), '../'.repeat(dots.length - 1), rest.replaceAll('.', '/')).replace(/\/$/, '') : rest.replaceAll('.', '/');
    if (!path.includes('{')) return dots ? path === module : isPathSuffix(module, path);
    // `plugins.{name}` can load any module of its package.
    return new RegExp(`${dots ? '^' : '(?:^|/)'}${path.split(/\{[^}]*\}/).map(escapeRegExp).join('[^/]+')}$`).test(module);
}

/** Whether the argument of `import_module` is the target. `package=` says where a relative name starts. */
const pythonLoadMatcher = (matches) => (arg) => {
    const [name, base] = literalsIn(arg);
    return name?.startsWith('.') && base ? !name.startsWith('..') && matches(base + name) : literalsIn(arg).some(matches);
};

function rustPathMatches(path, caller, target, rootDir) {
    const module = (file) => (/(?:^|\/)src\/(?:lib|main)\.rs$/.test(file) ? 'crate' : moduleName(file));
    const parent = posix.basename(posix.dirname(caller));
    const owner = path.at(-1) === 'super' ? (parent === 'src' ? 'crate' : parent) : path.at(-1);
    return owner === module(target) || (module(target) === 'crate' && path.length === 1 && owner === packageName(rootDir, target)?.replaceAll('-', '_'));
}

/** Binds each `a`, `a as b`, `a: b` or `a = 1` of a list. */
function bindList(named, text, list, from) {
    const end = lineAt(text, from + list.length);
    let at = from;
    for (const part of list.split(',')) {
        const m = /^\s*(?:type\s+)?([\w$]+)(?:\s*(?::|\bas\b)\s*([\w$]+))?/.exec(part);
        if (m && !named.has(m[1])) {
            named.set(m[1], { localName: m[2] ?? m[1], line: lineAt(text, at + part.search(/\S/)), end });
        }
        at += part.length + 1;
    }
}

/** Before a source: `x = `, `{ a } = `, `const x: Type = `. */
const TARGET_RE = /(?:^|[^\w$.])(\{[^{}]*\}|[\w$]+)(?:(?<=\b(?:const|let|var)\s+\1)\s*:[^=;\n]+)?\s*(?:\?\?|\|\|)?=\s*\(?\s*(?:await\s+)?$/d;
/** After a source that is assigned whole, or whose member `.a` is. A call or an operator there makes another value. */
const WHOLE_RE = /^\s*\)?(?:\s*\.\s*([\w$]+))?(?:\s*(?:$|[;,:)}\]]|as\b)|[^\S\n]*\n\s*[\w$@{"'])/;
/** After a promise: `.then(({ a }) =>` or `.then((a) =>`. */
const THEN_RE = /^\s*\.\s*then\s*\(\s*(?:async\s*)?\(?\s*(\{[^{}]*\}|[\w$]+)\s*\)?\s*=>/d;

/** Before a load in the list of a `Promise.all`: the list it is assigned to, and the loads before it. */
const LISTED_RE = /\[([^[\]=;]*)\]\s*=\s*\(?\s*await\s+Promise\s*\.\s*all\s*\(\s*\[([^;]*)$/d;

/** What the item of a `Promise.all` list is assigned to, with its offset. */
function listedTarget(text, start) {
    const from = Math.max(0, start - 1600), listed = LISTED_RE.exec(text.slice(from, start));
    if (!listed) return null;
    let at = from + listed.indices[1][0];
    const before = splitTopLevel(listed[2]).length, items = listed[1].split(/,(?![^{]*\})/);
    for (const item of items.slice(0, before)) at += item.length + 1;
    const item = items[before] ?? '';
    return { target: item.trim(), at: at + item.search(/\S|$/) };
}

/** Binds the names that the code around a module value takes from it. False when the value is used some other way. */
function bindValue({ named, namespaces, own }, text, start, end) {
    const after = text.slice(end, end + 400), from = Math.max(0, start - 400);
    const then = THEN_RE.exec(after), [whole, member] = WHOLE_RE.exec(after) ?? [], listed = then ? null : listedTarget(text, start);
    if (listed && (!listed.target || !/^\s*[,\]]/.test(after))) return false;
    const assigned = then || listed ? null : TARGET_RE.exec(text.slice(from, start));
    const { target, at } = listed ?? (then ? { target: then[1], at: end + then.indices[1][0] } : { target: assigned?.[1], at: from + (assigned?.indices[1][0] ?? 0) });
    if (!target || (assigned && (whole === undefined || (member && target.startsWith('{'))))) return false;
    const line = lineAt(text, start);
    if (target.startsWith('{')) bindList(named, text, target.slice(1, -1), at + 1);
    else if (assigned && member) {
        if (!named.has(member)) named.set(member, { localName: target, line, end: line });
    } else {
        if (!own.has(target)) {
            own.set(target, new Set());
            namespaces.push({ ns: target, line });
        }
        own.get(target).add(at);
    }
    return true;
}

const ARGS = '\\(((?:[^()]|\\([^()]*\\))*)\\)';
/** `require(...)`, `import(...)` or `(await import(...))`. */
const LOAD_RE = new RegExp(`(?<![\\w$)\\]])\\(\\s*await\\s+import\\s*${ARGS}\\s*\\)|\\b(?:require|(?:importlib\\s*\\.\\s*)?import(?:_module)?)\\s*${ARGS}`, 'g');
/** Stands in the text for a load that is used on the spot, as in `require("./price").cost(2)`. */
export const LOADED = '__loaded__';

/** Binds the results of loads, of functions such as `const load = () => import("./a.js")`, and the names taken from them one step later. */
function bindLoads(bindings, matches) {
    const { lang, namespaces, own } = bindings, onTheSpot = [];
    let { text } = bindings;
    const bind = (start, end) => { if (!bindValue(bindings, text, start, end)) onTheSpot.push([start, end]); };
    for (const { 0: load, 1: awaited, 2: plain, index } of text.matchAll(LOAD_RE)) {
        if (!matches(awaited ?? plain, index)) continue;
        const end = index + load.length, isReturned = /^\s*(?:[;,)]|$)|^[^\S\n]*\n\s*[^\s.?]/.test(text.slice(end, end + 80));
        const loader = isReturned && /([\w$]+)\s*=\s*(?:async\s*)?\(\)\s*=>\s*(?:await\s+)?$/.exec(text.slice(Math.max(0, index - 200), index))?.[1];
        if (!loader) { bind(index, end); continue; }
        const id = `(?<![\\w$.])${escapeRegExp(loader)}\\s*\\(\\)`;
        for (const call of text.matchAll(new RegExp(`(?<![\\w$)\\]])\\(\\s*await\\s+${id}\\s*\\)|${id}`, 'g'))) bind(call.index, call.index + call[0].length);
    }
    for (const { ns } of [...namespaces]) {
        if (own.has(ns)) text = hideRebound(text, ns, own.get(ns), lang);
        for (const m of text.matchAll(new RegExp(`=\\s*\\(?\\s*(?:await\\s+)?${escapeRegExp(ns)}(?![\\w$])`, 'g'))) {
            const end = m.index + m[0].length;
            bindValue(bindings, text, end - ns.length, end);
        }
    }
    for (const [start, end] of onTheSpot.reverse()) text = text.slice(0, start) + LOADED + text.slice(start, end).replace(/[^\n]+/g, '') + text.slice(end);
    if (onTheSpot.length) namespaces.push({ ns: LOADED });
    bindings.text = text;
}

function parseJsImports(bindings, text, matches) {
    for (const m of text.matchAll(/(?:^|;)[ \t]*(import|export)\s+(?:type\s+)?([^'"`;()=]*?)\s*\bfrom\s*['"]([^'"\n]+)['"]/gm)) {
        const [statement, kind, clause, spec] = m;
        if (!matches(`"${spec}"`)) continue;
        const line = lineAt(text, m.index + statement.indexOf(kind)), end = lineAt(text, m.index + statement.length);
        const ns = /\*\s*as\s+([\w$]+)/.exec(clause), byDefault = /^([\w$]+)\s*(?:,|$)/.exec(clause), list = /\{([^}]*)\}/.exec(clause);
        if (ns) bindings.namespaces.push({ ns: ns[1], line });
        else if (clause === '*') bindings.star = true;
        if (byDefault) bindings.named.set('default', { localName: byDefault[1], line, end });
        if (list) bindList(bindings.named, text, list[1], m.index + statement.indexOf('{') + 1);
    }
    bindLoads(bindings, matches);
}

function parsePythonImports(bindings, text, matches) {
    for (const m of text.matchAll(/^[ \t]*from\s+([.\w]+)\s+import\s+(\([^)]*\)|(?:.*\\\r?\n)*.*)/gm)) {
        const [statement, spec, names] = m, list = names.replace(/[()\\]/g, ' ');
        if (matches(spec)) {
            if (list.trim() === '*') bindings.star = true;
            else bindList(bindings.named, text, list, m.index + statement.length - names.length);
            continue;
        }
        for (const [, name, alias] of list.matchAll(/(\w+)(?:\s+as\s+(\w+))?/g)) {
            if (matches(`${spec}${spec.endsWith('.') ? '' : '.'}${name}`)) bindings.namespaces.push({ ns: alias ?? name, line: lineAt(text, m.index) });
        }
    }
    for (const m of text.matchAll(/^[ \t]*import\s+(.+)/gm)) {
        for (const [, spec, alias] of m[1].matchAll(/([.\w]+)(?:\s+as\s+(\w+))?/g)) {
            if (matches(spec)) bindings.namespaces.push({ ns: alias ?? spec, line: lineAt(text, m.index) });
        }
    }
    bindLoads(bindings, pythonLoadMatcher(matches));
}

function parseRustImports(bindings, text, matches, target) {
    for (const m of text.matchAll(/^[ \t]*(?:pub(?:\([^)]*\))?\s+)?use\s+([^;{]*)(?:\{([^;]*)\})?\s*;/gm)) {
        const line = lineAt(text, m.index), end = lineAt(text, m.index + m[0].length);
        for (const part of m[2] === undefined ? [''] : splitTopLevel(m[2])) {
            const [path, alias] = `${m[1]}${part}`.trim().split(/\s+as\s+/), segments = path.split('::'), name = segments.pop();
            if (matches(segments)) {
                if (name === '*') bindings.star = true;
                else bindings.named.set(name, { localName: alias ?? name, line, end });
            } else if (alias && matches([...segments, name])) bindings.namespaces.push({ ns: alias, line });
        }
    }
    const module = moduleName(target);
    if (/^(?:lib|main)$/.test(module)) bindings.namespaces.push({ ns: 'crate' });
    else for (const root of ['', 'crate::', 'self::', 'super::']) bindings.namespaces.push({ ns: `${root}${module}` });
}

function parseGoImports(bindings, text, target, caller, rootDir) {
    const dir = posix.dirname(target);
    if (posix.dirname(caller) === dir) { bindings.star = true; return; }
    const wanted = dir === '.' ? packageName(rootDir, target) : dir.split('/').pop();
    if (!wanted) return;
    for (const m of text.matchAll(/^[ \t]*(?:import[ \t]+)?(?:([\w.]+)[ \t]+)?"([^"\n]+)"[ \t]*$/gm)) {
        if (!isPathSuffix(m[2], wanted)) continue;
        if (m[1] === '.') bindings.star = true;
        else bindings.namespaces.push({ ns: m[1] ?? wanted.replace(/\/v\d+$/, '').split('/').pop(), line: lineAt(text, m.index) });
    }
}

/** What a caller's current text binds from the target file. Decided by the import path, not by the graph. */
export function parseImportBindings(text, caller, targetRel, rootDir, configCache) {
    const lang = langForFile(caller), target = normalizeRelFile(targetRel);
    const bindings = { lang, text, named: new Map(), namespaces: [], own: new Map(), star: false };
    if (lang === 'python') parsePythonImports(bindings, text, (spec) => pythonSpecMatches(spec, caller, target));
    else if (lang === 'rust') parseRustImports(bindings, text, (path) => rustPathMatches(path, caller, target, rootDir), target);
    else if (lang === 'go') parseGoImports(bindings, text, target, caller, rootDir);
    else if (lang === 'luau') bindLoads(bindings, (arg) => /(\w+)\W*$/.exec(arg)?.[1] === moduleName(target));
    else parseJsImports(bindings, text, jsSpecMatcher(text, caller, target, rootDir, configCache));
    return bindings;
}

const RUN_RE = /(?:([\w$]+)\s*\.\s*)?\b(runIn(?:This|New)?Context|new\s+(?:vm\s*\.\s*)?(?:Script|Function)|eval)\s*(?=\()/g;
const READ_RE = /\breadFile(?:Sync)?\s*\(/;

/** Calls that run text as code: the code, the context or parameters it can see, and where the code starts. */
function codeRuns(text) {
    return [...text.matchAll(RUN_RE)].flatMap((m) => {
        const open = m.index + m[0].length, close = findBalancedClose(text, open);
        if (close < 0) return [];
        const args = splitTopLevel(text.slice(open + 1, close)), isFunction = m[2].endsWith('Function');
        // `script.runInContext(context)` runs the text the script was made from.
        if (/^run/.test(m[2]) && m[1] && m[1] !== 'vm') return [{ code: m[1], at: m.index, sees: args.slice(0, 1) }];
        const code = isFunction ? args.at(-1) : args[0];
        if (!code) return [];
        return [{ code, at: isFunction ? text.lastIndexOf(code, close) : text.indexOf(code, open), sees: isFunction ? args.slice(0, -1) : /^runIn(?:New)?Context$/.test(m[2]) ? args.slice(1, 2) : [] }];
    });
}

/** Where run code uses `id`, as an offset in the caller. Strings in the code and a check with `typeof` are no use. */
function findIdInCode({ pieces }, id) {
    const use = new RegExp(`(?<!\\btypeof\\s*)${id}(?!\\s*:)`), [first, second] = pieces;
    for (const piece of second && /^[\w$]+$/.test(first.text) ? [second] : [first]) {
        for (const literal of outerLiterals(piece.text)) {
            if (/^[\w@./-]+\.\w+$/.test(literal.text)) continue;
            let at = piece.at + literal.at;
            for (const line of literal.text.replace(/\\[nrt]/g, '  ').split('\n')) {
                const found = (maskLineStringsAndComments(line, 'js') ?? '').search(use);
                if (found >= 0) return at + found;
                at += line.length + 1;
            }
        }
    }
    return -1;
}

/**
 * The line where a caller that reads the target and runs it as text uses `name`, or null.
 * Such a caller often strips `export`, so the name must be gone from every file it reads, not only unexported.
 */
export function findUseInRunText(text, caller, target, name, rootDir) {
    if (langForFile(caller) !== 'js' || !READ_RE.test(text) || !text.includes(posix.basename(target))) return null;
    const trace = valueTracer(text), runs = codeRuns(text).map((run) => ({ ...run, value: trace(run.code, run.at) }));
    const loaded = new Set(), id = `(?<![\\w$.])${escapeRegExp(name)}(?![\\w$])`, word = new RegExp(id);
    const holdsTarget = ({ value }) => {
        const names = literalsIn(value.text).filter((path) => /\.[mc]?[jt]sx?$/.test(path));
        if (!READ_RE.test(value.text) || !leadsToTarget(value.text, caller, target, rootDir, names)) return false;
        for (const dir of writtenFolders(value.text, caller)) for (const file of names) loaded.add(posix.join(dir, file));
        return true;
    };
    const holders = runs.filter(holdsTarget);
    if (!holders.length) return null;
    const stillHas = (file) => {
        const source = file.startsWith('..') ? '' : tryReadFileSync(resolve(rootDir, file)) ?? '';
        return word.test(source) && word.test(stripCommentsPreserveLines(source, 'js'));
    };
    if ([...loaded].some(stillHas)) return null;

    // The code shares its names with everything else that runs in the same context.
    const contexts = new Set(holders.flatMap(({ sees }) => sees).filter((seen) => /^[\w$]+$/.test(seen)));
    for (const context of [...contexts]) {
        const from = new RegExp(`(?<![\\w$.])${escapeRegExp(context)}\\s*=\\s*(?:vm\\s*\\.\\s*)?createContext\\s*\\(\\s*([\\w$]+)\\s*\\)`).exec(text);
        if (from) contexts.add(from[1]);
    }
    const together = runs.filter((run) => holders.includes(run) || run.sees.some((seen) => contexts.has(seen)));
    const member = `(?<![\\w$.])(?:${[...contexts, 'globalThis'].map(escapeRegExp).join('|')})\\s*\\.\\s*${escapeRegExp(name)}`;
    const declares = new RegExp(`(?:function\\s*\\*?|class|const|let|var)\\s+${id}|${member}\\s*=(?!=)`);
    const isProvided = new RegExp(`${member}\\s*=(?!=)`).test(text) || together.some(({ value, sees, at }) => outerLiterals(value.text).some((literal) => declares.test(literal.text.replace(/\\[nrt]/g, '  ')))
        || sees.some((seen) => word.test(trace(seen, at).text)));
    if (isProvided) return null;

    for (const { value } of together) {
        const at = findIdInCode(value, id);
        if (at >= 0) return lineAt(text, at);
    }
    // A declaration in the text becomes a member of the context it runs in.
    const owners = [...contexts].map(escapeRegExp).join('|');
    const at = owners ? text.search(new RegExp(`(?<![\\w$.])(?:${owners})\\s*\\.\\s*${escapeRegExp(name)}\\s*\\(|\\{[^{}=]*${id}[^{}=]*\\}\\s*=\\s*(?:${owners})\\s*(?:;|$)`, 'm')) : -1;
    return at < 0 ? null : lineAt(text, at);
}

const memberSeparators = (lang) => (lang === 'rust' ? ['::'] : lang === 'luau' ? ['.', ':'] : ['.']);

/** Every way the caller can write the export `name`, each with the binding it goes `via`. Empty when nothing binds it. */
export function localNames({ lang, text, named, namespaces, star }, name) {
    const via = named.get(name);
    const rebound = () => new RegExp(`^[ \\t]*(?:(?:pub|async|local)\\s+)*(?:def|class|fn|func|let|const|var|use|import|from)\\b[^=(]*\\b${escapeRegExp(name)}\\b`, 'm').test(text);
    return [
        ...(via ? [{ name: via.localName, via }] : star && !rebound() ? [{ name }] : []),
        ...namespaces.flatMap((ns) => memberSeparators(lang).map((sep) => ({ name: `${ns.ns}${sep}${name}`, via: ns }))),
    ];
}

/** The ways that break when the export is gone. Code that first checks a module for the name works without it. */
export function neededNames(bindings, name) {
    const { text, lang } = bindings;
    // A test that asserts the name fails without it.
    const asserted = '(?<!\\b(?:assert[\\w$.]*|expect)\\s*\\(?\\s*)';
    const isChecked = ({ ns }) => {
        const owner = `(?<![\\w$.])${escapeRegExp(ns)}`, use = `${owner}\\s*(?:\\?\\.|\\.)\\s*${escapeRegExp(name)}(?![\\w$])`, key = `["'\`]${escapeRegExp(name)}["'\`]`;
        return new RegExp([
            `${asserted}\\btypeof\\s+${use}`, `${use}\\s*(?:\\?\\.|\\?(?![.?])|\\?\\?|&&|\\|\\|)`, `(?:\\b(?:if|elif|while)\\b|&&|\\|\\||!|\\bnot\\b)\\s*\\(?\\s*!*${use}\\s*(?:\\)|&&|\\|\\||then\\b|:)`,
            `${asserted}${key}\\s+in\\s+${owner}(?![\\w$])`, `${asserted}\\bhasattr\\(\\s*${owner}\\s*,\\s*${key}`, `\\bgetattr\\(\\s*${owner}\\s*,\\s*${key}\\s*,`,
        ].join('|')).test(text);
    };
    return localNames(bindings, name).filter(({ via }) => !via?.ns || !text.includes(name) || lang === 'go' || lang === 'rust' || !isChecked(via));
}

/** The same for a call. `require()` of a file that exports one function returns that function. */
export const callableNames = (bindings, name) => [
    ...localNames(bindings, name).map((use) => use.name),
    ...(name === 'default' ? bindings.namespaces.map(({ ns }) => ns) : []),
];

const namePattern = (name) => escapeRegExp(name).replaceAll('\\.', '\\s*(?:\\?\\.|\\.)\\s*');

/** After a bare Go name: what makes it a struct key, or a field that is declared with a type. */
const GO_FIELD = '(?!\\s*:|[ \\t]+(?:\\w|\\[|\\*\\w))';

/** Matches a use of any of the names. `x.name` is a use of `name` only when it is listed that way. */
export const usePattern = (names, lang) => {
    const uses = names.map((name) => namePattern(name) + (lang === 'go' && !name.includes('.') ? GO_FIELD : ''));
    return new RegExp(`(?<![\\w$]|::)(?<!(?<!\\.\\.)\\.\\s*|\\bfunc\\s*\\([^)]*\\)\\s*)(?:${uses.join('|') || '(?!)'})(?![\\w$])`);
};

/** The first line after the import that uses the export `name`, or the import itself. Null when nothing binds it. */
export function findFirstUse(bindings, name) {
    const { lang, text, named } = bindings, lines = text.split(/\r?\n/), binding = named.get(name), needed = neededNames(bindings, name);
    if (!needed.length) return null;
    const owners = [...new Set(needed.flatMap(({ via }) => via?.ns ?? []))].map(escapeRegExp).join('|');
    const used = usePattern(needed.map((use) => use.name), lang), owner = `(?<![\\w$.])(?:${owners || '(?!)'})`;
    const byKey = new RegExp(`(?:\\bgetattr\\(\\s*${owner}\\s*,|${owner}\\s*(?:\\?\\.)?\\[)\\s*["'\`]${escapeRegExp(name)}["'\`]`);
    const isUse = (_, i) => {
        const line = lineWithReceiver(lines, i);
        return byKey.test(line) || (used.test(line) && used.test(maskLineStringsAndComments(line, lang) ?? ''));
    };
    return (lines.findIndex((line, i) => i >= (binding?.end ?? 0) && isUse(line, i)) + 1 || binding?.line) ?? null;
}

/** A line that continues a member call, joined to the receiver on the line before it. */
function lineWithReceiver(lines, index) {
    if (!/^\s*(?:\?\.|\.(?!\.))/.test(lines[index])) return lines[index];
    let prev = index - 1;
    while (prev > 0 && !lines[prev].trim()) prev--;
    return (/[\w$.]+\s*$/.exec(lines[prev] ?? '')?.[0] ?? '') + lines[index];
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

export function inspectArityCallOnLine(rawLine, callNames, opts) {
    const { allowDotCall = false, isClass = false, lang = 'js' } = opts;
    if (!callNames.some((name) => name && rawLine.includes(/[\w$]*$/.exec(name)[0]))) return null;
    const masked = maskLineStringsAndComments(rawLine, lang);
    if (!masked) return null;
    const trimmed = masked.trim();
    if (!trimmed) return null;

    for (const callName of callNames) {
        if (!callName) continue;
        const callRe = new RegExp(`(?<![A-Za-z0-9_$])${namePattern(callName)}\\s*${lang === 'js' ? '(?:<[^<>\\n]{1,80}>\\s*)?(?:\\?\\.\\s*)?' : ''}\\(`, 'g');
        for (let m; (m = callRe.exec(masked)) !== null;) {
            const nameStart = m.index, openParen = m.index + m[0].length - 1;
            const before = masked.slice(0, nameStart).trimEnd();
            if (isClass) { if (!/\bnew$/.test(before)) continue; }
            else {
                if (/(?:\bfunction|\bdef|\bfn|\bfunc(?:\s*\([^)]*\))?|\bclass)$/.test(before)) continue;
                if (!allowDotCall && (before.endsWith('.') || (lang !== 'js' && before.endsWith(':')))) continue;
            }
            const hit = inspectArguments(masked, openParen, before, opts);
            if (hit) return hit;
        }
    }
    return null;
}

/** Text of the other files in a Go package. Together they declare what the package exports. */
function readGoSiblings(rootDir, file) {
    const dir = resolve(rootDir, posix.dirname(file));
    let names = [];
    try { names = readdirSync(dir); } catch { /* the folder is gone */ }
    return names.filter((name) => name.endsWith('.go') && !name.endsWith('_test.go') && name !== posix.basename(file)).map((name) => tryReadFileSync(resolve(dir, name)) ?? '');
}

/** Whether callers may still get `name` from the file, its `export *` sources, or in Go its package. */
export function isStillProvided(rootDir, file, text, name, known = {}, seen = new Set([file])) {
    if (mayStillExport(text, file, name, known)) return true;
    if (langForFile(file) === 'go') return readGoSiblings(rootDir, file).some((sibling) => mayStillExport(sibling, file, name));
    const stars = [...text.matchAll(/^[ \t]*export\s*\*\s*from\s*['"]([^'"\n]+)['"]/gm)];
    if (!stars.length || name === 'default') return false;
    if (stars.some(([, spec]) => !spec.startsWith('.'))) return true;
    const { texts, missing } = readImportedFiles(rootDir, file, stars.map(([statement]) => statement).join('\n'));
    return missing || texts.some(({ relPath, content }) => !seen.has(relPath) && isStillProvided(rootDir, relPath, content, name, {}, seen.add(relPath)));
}

function buildContractOracleContext(rootDir, normRel, graph) {
    const nodes = graph.nodes ?? [], edges = graph.edges ?? [];
    const byId = graph._byId ?? new Map(nodes.map((n) => [n.id, n]));
    const nodesOf = (file) => graph._nodesByPath?.get(file) ?? nodes.filter((n) => normalizeRelFile(n.path) === file);
    const linksTo = (ids, relations) => [...new Set(ids)]
        .flatMap((id) => (graph._inEdges ? (graph._inEdges.get(id) ?? []) : edges.filter((e) => e.target === id)))
        .filter((e) => e && e.confidence !== 'interface_dispatch' && relations.has(e.relation))
        .map((e) => {
            const srcNode = byId.get(e.source);
            return { ...e, srcNode, srcFile: normalizeRelFile(srcNode?.path || String(e.source ?? '').split('#')[0].split('::')[0]) };
        });
    const fileLinks = (file) => linksTo([file, ...nodesOf(file).filter(isFileLikeNode).map((n) => n.id)], IMPORT_RELATIONS);
    const symbolLinks = (name, relations) => linksTo([
        `${normRel}#${name}`, `${normRel}::${name}`,
        ...nodesOf(normRel).filter((n) => !isFileLikeNode(n) && n.name === name).map((n) => n.id),
    ], relations);

    const pathLinks = () => linksTo([normRel, posix.dirname(normRel), `${posix.dirname(normRel)}/`], PATH_RELATIONS);

    const absRoot = resolve(rootDir);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const rawTexts = new Map(), callers = new Map(), bindingsByPair = new Map(), configCache = new Map();
    const cached = (map, key, make) => { if (!map.has(key)) map.set(key, make()); return map.get(key); };
    /** The caller's current code without comments. Null when it does not mention `name`. */
    const readCaller = (file, name) => {
        const raw = cached(rawTexts, file, () => {
            // Only TypeScript reads a declaration file.
            if (/\.d\.[mc]?ts$/.test(normRel) && !/\.[mc]?tsx?$/.test(file)) return null;
            const safe = file && file !== normRel ? resolveSafeRepoFile(absRoot, realRoot, file, { maxBytes: MAX_ORACLE_FILE_BYTES }) : null;
            return safe ? tryReadFileSync(safe.realFile) : null;
        });
        if (!raw?.includes(name)) return null;
        return cached(callers, file, () => {
            const text = stripCommentsPreserveLines(raw, langForFile(file));
            return { file, text, lang: langForFile(file), lines: text.split(/\r?\n/) };
        });
    };
    const bindingsOf = (caller, target) => cached(bindingsByPair, `${caller.file}\0${target}`, () => parseImportBindings(caller.text, caller.file, target, rootDir, configCache));
    return { rootDir, normRel, fileLinks, pathLinks, symbolLinks, readCaller, bindingsOf };
}

/** The name a file that imports `name` passes it on by, or null. */
function forwardedName(caller, bindings, name) {
    const local = bindings.named.get(name)?.localName;
    if (local && caller.lang === 'js') return extractExportedSymbols(caller.text, caller.file).has(local) ? local : null;
    return local ?? (bindings.star && name !== 'default' ? name : null);
}

/** The edited file and every barrel that forwards the export, each with the name it uses. */
function findProviders(ctx, symName) {
    const providers = [{ file: ctx.normRel, name: symName }];
    for (const { file, name } of providers) {
        for (const { relation, srcFile } of ctx.fileLinks(file)) {
            if ((relation !== 'reexports' && !srcFile.endsWith('.rs')) || providers.some((p) => p.file === srcFile)) continue;
            const caller = ctx.readCaller(srcFile, '');
            const forwarded = caller && forwardedName(caller, ctx.bindingsOf(caller, file), name);
            if (forwarded) providers.push({ file: srcFile, name: forwarded });
        }
    }
    return providers;
}

/** Files whose current text still binds the export, with the names they use for it. */
function* findBoundCallers(ctx, symName, { viaDefault = false, isCall = false }) {
    const providers = findProviders(ctx, symName), seen = new Set();
    const links = [...ctx.symbolLinks(symName, CALLER_RELATIONS), ...providers.flatMap(({ file }) => ctx.fileLinks(file)), ...ctx.pathLinks()];
    for (const { srcFile, relation } of links) {
        if (seen.has(srcFile)) continue;
        seen.add(srcFile);
        for (const { file, name } of providers) {
            const caller = ctx.readCaller(srcFile, name === 'default' ? '' : name);
            if (!caller) continue;
            const bindings = ctx.bindingsOf(caller, file), names = isCall ? callableNames(bindings, name) : neededNames(bindings, name).map((use) => use.name);
            const byDefault = bindings.named.get('default');
            if (viaDefault && byDefault) names.push(`${byDefault.localName}.${name}`);
            const binding = bindings.named.get(name);
            if (names.length) yield { ...caller, lines: bindings.text.split(/\r?\n/), relation, names, binding };
            else if (!isCall) {
                const line = findUseInRunText(caller.text, srcFile, file, name, ctx.rootDir);
                if (line) yield { ...caller, relation, line };
            }
        }
    }
}

/** Calls to a class method. The graph resolved the receiver, so only its recorded lines count. */
function* findMethodCallers(ctx, symName, bareName, relations) {
    for (const { srcFile, srcNode, sites, relation } of ctx.symbolLinks(symName, relations)) {
        const caller = ctx.readCaller(srcFile, bareName);
        if (!caller) continue;
        const span = srcNode?.span ? spanRange(srcNode.span) : { start: 1, end: caller.lines.length };
        const at = sites?.length ? sites.map(Number) : Array.from({ length: span.end - span.start + 1 }, (_, i) => span.start + i);
        yield { ...caller, relation, names: [bareName], at: at.filter((line) => line >= 1 && line <= caller.lines.length) };
    }
}

function findRemovedExportCallers(ctx, symName, info, viaDefault, limit) {
    const found = new Map();
    const callers = info.isMethod ? findMethodCallers(ctx, symName, info.bareName, CALLER_RELATIONS) : findBoundCallers(ctx, symName, { viaDefault });
    for (const { file, lang, lines, relation, names, binding, at, line: known } of callers) {
        if (known) found.set(`${file}:${known}`, { file, line: known, relation });
        if (found.size >= limit) break;
        if (known) continue;
        const used = info.isMethod ? new RegExp(`\\b${escapeRegExp(info.bareName)}\\b`) : usePattern(names, lang);
        const isUse = (line) => {
            const text = lineWithReceiver(lines, line - 1);
            return used.test(text) && used.test(maskLineStringsAndComments(text, lang) ?? '');
        };
        const line = at ? at.find(isUse) : lines.findIndex((_, i) => i >= (binding?.end ?? 0) && isUse(i + 1)) + 1 || binding?.line;
        if (line) found.set(`${file}:${line}`, { file, line, relation });
        if (found.size >= limit) break;
    }
    return [...found.values()];
}

function findArityBreakCallers(ctx, symName, info, viaDefault, limit) {
    const found = new Map(), requiredArgs = info.minRequiredArgs;
    const callers = info.isMethod ? findMethodCallers(ctx, symName, info.bareName, DIRECT_CALL_RELATIONS) : findBoundCallers(ctx, symName, { viaDefault, isCall: true });
    for (const { file, lang, lines, names, at } of callers) {
        for (const line of at ?? lines.map((_, i) => i + 1)) {
            const hit = inspectArityCallOnLine(lineWithReceiver(lines, line - 1), names, {
                allowDotCall: info.isMethod, isClass: info.kind === 'class', lang, lines, index: line - 1, requiredArgs,
            });
            if (hit) found.set(`${file}:${line}`, { file, line, observedArgs: hit.observedArgs, requiredArgs });
            if (found.size >= limit) return [...found.values()];
        }
    }
    return [...found.values()];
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
    // Members of a default export are only known while it is a plain object.
    const defaultIsPlain = !afterExports.has('default') || afterExports.get('default').kind === 'object';

    const findings = [];
    for (const [symbol, before] of beforeExports) {
        if (findings.length >= maxFindings) break;
        const after = withNeededArgs(afterExports.get(symbol), before.minRequiredArgs), viaDefault = Boolean(before.onDefault) && defaultIsPlain;
        if (!after) {
            if (isStillProvided(rootDir, normRel, afterText, symbol, { afterExports, beforeExports })) continue;
            const callers = findRemovedExportCallers(ctx, symbol, before, viaDefault, maxCallersPerFinding);
            if (callers.length) findings.push({ kind: 'removed_export', symbol, file: normRel, beforeMinArgs: before.minRequiredArgs, reason: 'removed export', callers });
            continue;
        }
        if (!before.callable || !after.callable || !(after.minRequiredArgs > before.minRequiredArgs)) continue;
        const callers = findArityBreakCallers(ctx, symbol, after, viaDefault, maxCallersPerFinding);
        if (callers.length) {
            findings.push({
                kind: 'arity_break', symbol, file: normRel,
                beforeMinArgs: before.minRequiredArgs, afterMinArgs: after.minRequiredArgs,
                reason: `requires ${after.minRequiredArgs} args, was ${before.minRequiredArgs}`, callers,
            });
        }
    }
    return findings;
}
