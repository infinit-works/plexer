/**
 * Finds where a linked file still uses a flag, env var, name, or route that an edit removed.
 * Reports a use only when it clearly refers to the edited program and nothing shows that it still works.
 */
import { basename, extname, posix } from 'node:path';
import { collectHttpRoutes, ROUTE_CALL_RE } from '../../graph/artifact-code-links.js';
import {
    buildConstantIndex, extractGatewayRoutes, matchRouteDefsOnLine, normalizeRouteParams, normalizeRoutePath,
} from '../../graph/contract-facts.js';
import { escapeRegExp } from '../../util/spans.js';
import { isCode, isDoc, linesWithoutComments, passesFlag, programRuns } from './commands.js';
import { findBalancedClose, splitTopLevel } from './exports.js';

const OPENAPI_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);
/** Stands for `${...}` in a written path. */
const HOLE = '\0';
const LOCAL_ORIGIN = 'https?://(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0)(?::\\d+)?';

const wordRe = (word) => new RegExp(`(?<![A-Za-z0-9_$-])${escapeRegExp(word)}(?![A-Za-z0-9_$-])`);
const lineOf = (lines, re) => lines.findIndex((line) => re.test(line)) + 1 || null;

/** Where a parser declares a flag without dashes, as `dry-run`, `dry_run`, or `dryRun`. A plain variable of that name declares nothing. */
function bareFlagRe(flag) {
    const words = flag.slice(2).split('-');
    const camel = words.map((word, i) => (i ? word.charAt(0).toUpperCase() + word.slice(1) : word)).join('');
    const name = `(?:${words.join('[-_]')}|${camel})`;
    const quoted = `["'\`]${name}["'\`=]`, member = `\\.${name}(?![\\w$-])`, typed = `(?<![\\w$-])${name}\\s*:[ \\t]*[^\\s=]`;
    const defaulted = `[(,]\\s*${name}\\s*=(?!=)`, destructured = `\\{[^{}]*(?<![\\w$-])${name}(?![\\w$-])[^{}]*\\}\\s*=(?!=)`;
    return new RegExp([quoted, member, typed, defaulted, destructured].join('|'));
}

const BINDING = '\\{[^{}]*\\}|\\[[^\\[\\]=;]*\\]|[\\w$]+';
/** What the value after it is assigned to: a pattern, whether that is a function returning the value, and the values before it in a list. */
const ASSIGNED_RE = new RegExp(`(${BINDING})(?:\\s*:[^=;\\n]+)?\\s*(?:\\?\\?|\\|\\|)?=\\s*((?:async\\s*)?\\(\\)\\s*=>\\s*)?\\(?\\s*(?:await\\s+)?(?:Promise\\s*\\.\\s*all\\s*\\(\\s*\\[([^;]*)|\\w+\\s*\\.\\s*)?$`);
const THEN_RE = new RegExp(`^\\s*\\.\\s*then\\s*\\(\\s*(?:async\\s*)?\\(?\\s*(${BINDING})`);

/** Where code reads `name` from a module it loads with `import()` or `require()`. */
function findLoadedNameUse(text, file, name) {
    const n = escapeRegExp(name), nameRe = new RegExp(`(?<![\\w$]|:\\s*)${n}(?![\\w$])`);
    // A computed path may load any file, and the graph already linked this one.
    const loadsFile = new RegExp(`\\$\\{|(?:^|[/."'\`])${escapeRegExp(basename(file, extname(file)))}(?:\\.\\w+)?["'\`]`);
    const lineAt = (index) => text.slice(0, index).split('\n').length;
    const loads = [];
    for (const { 0: call, index } of text.matchAll(/\b(?:import|require|import_module)\s*(?=\()/g)) {
        const open = index + call.length, close = findBalancedClose(text, open);
        if (close >= 0 && loadsFile.test(text.slice(open, close))) loads.push([index, close + 1]);
    }
    for (const [start, end] of loads) {
        const from = Math.max(0, start - 400), after = text.slice(end);
        const member = /^\s*\)?\s*\??\.\s*([\w$]+)/.exec(after);
        if (member?.[1] === name) return lineAt(end + member[0].length);
        const callback = THEN_RE.exec(after), assigned = member ? null : ASSIGNED_RE.exec(text.slice(from, start));
        let [, target, isLoader, listed] = callback ?? assigned ?? [];
        if (listed !== undefined) target = splitTopLevel(target.slice(1, -1))[splitTopLevel(listed).length];
        if (!target) continue;
        if (target.startsWith('{')) {
            if (nameRe.test(target)) return lineAt(text.indexOf(target, callback ? end : from + assigned.index) + target.search(nameRe));
            continue;
        }
        const alias = `(?<![\\w$.])${escapeRegExp(target)}`;
        if (isLoader) {
            for (const call of text.matchAll(new RegExp(`${alias}\\s*\\(\\)`, 'g'))) loads.push([call.index, call.index + call[0].length]);
            continue;
        }
        // The alias means this module until it is assigned again.
        const [scope] = after.split(new RegExp(`${alias}\\s*=(?![=>])`));
        const use = new RegExp(`${alias}\\s*(?:\\??\\.\\s*|\\[["'])${n}(?![\\w$])|\\bgetattr\\(\\s*${escapeRegExp(target)}\\s*,\\s*["']${n}["']`).exec(scope);
        if (use) return lineAt(end + use.index);
    }
    return null;
}

/** Whether `ref`, the part of `ref:name` or `ref.name` before the name, is the path or module name of `file`. */
function refersToFile(ref, file, artifactPath) {
    const ext = extname(file), target = file.slice(0, -ext.length || undefined);
    const bare = ref.replace(/^(?:\.\.?\/)+/, '').replace(new RegExp(`${escapeRegExp(ext)}$`), '');
    const path = bare.includes('/') ? bare : bare.replaceAll('.', '/');
    return path === target || posix.join(posix.dirname(artifactPath), path) === target || (path.includes('/') && target.endsWith(`/${path}`));
}

function findNameUse({ file, artifactPath }, lines, name) {
    if (isCode(artifactPath)) return findLoadedNameUse(lines.join('\n'), file, name);
    const re = new RegExp(`([\\w./-]+)[:.#]${escapeRegExp(name)}(?![\\w$-])`, 'g');
    const at = lines.findIndex((line) => line.includes(name) && [...line.matchAll(re)].some((m) => refersToFile(m[1], file, artifactPath)));
    return at + 1 || null;
}

/** Methods an OpenAPI file declares for a path, each with its line. */
function openApiOperations(lines, wanted) {
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        const path = /^(\s*)["']?(\/[^"'\s]*?)["']?\s*:/.exec(lines[i]);
        if (!path || normalizeRoutePath(path[2]) !== wanted) continue;
        let childIndent = null;
        for (let j = i + 1; j < lines.length; j++) {
            const child = /^(\s*)["']?([\w$-]+)["']?\s*:/.exec(lines[j]);
            if (!child) continue;
            if (child[1].length <= path[1].length) break;
            childIndent ??= child[1].length;
            if (child[1].length === childIndent && OPENAPI_METHODS.has(child[2].toLowerCase())) out.push({ method: child[2].toUpperCase(), line: j + 1 });
        }
    }
    return out;
}

/** HTTP calls to a route on this project's own server, whose method is written out, so it is certain. */
function certainCalls(artifactPath, lines, route) {
    const text = lines.join('\n'), calls = new Map(), local = new RegExp(`^${LOCAL_ORIGIN}$`);
    const consts = buildConstantIndex([{ relPath: artifactPath, content: text }]).constsByFile.get(artifactPath);
    collectHttpRoutes(new Map(), calls, artifactPath, text, { consts });
    return (calls.get(route) ?? []).filter(({ method, line, origin }) => {
        if (!method || (origin && !local.test(origin))) return false;
        const source = lines[line - 1];
        // A fetch with an options argument may set its method from a variable.
        return !(/\bfetch(?:er)?\s*\(/.test(source) && method === 'GET' && !/\bfetch(?:er)?\s*\(\s*(?:["'`][^"'`]*["'`]|\w+)\s*\)/.test(source) && !/method\s*:\s*["'`]GET/i.test(source));
    });
}

function findRouteUse(artifactPath, lines, route, method = null) {
    if (/\.conf$/i.test(artifactPath)) return method ? null : extractGatewayRoutes(lines.join('\n')).find((r) => r.norm === route)?.line ?? null;
    if (method) {
        if (isCode(artifactPath)) return certainCalls(artifactPath, lines, route).find((call) => call.method === method)?.line ?? null;
        if (!isDoc(artifactPath)) return openApiOperations(lines, route).find((op) => op.method === method)?.line ?? null;
    }
    const path = route.split('/').map((seg) => (seg === ':param' ? '[^/\\s"\'`]+' : escapeRegExp(seg))).join('/');
    // A path after other text can be a module or part of a URL on another server.
    const start = method ? `\\b${method}\\s+[\`"']?` : `(?:(?<![\\w/.@~-])|${LOCAL_ORIGIN})`;
    return lineOf(lines, new RegExp(`${start}${path}(?![A-Za-z0-9_/-])`));
}

const segmentsOf = (path) => normalizeRouteParams(path.split(/[?#]/)[0]).split('/').filter(Boolean);

/** The paths written in server code, as segments. With a method, leaves out routes that only answer other methods. */
function writtenPaths(text, method) {
    const paths = [];
    for (const line of text.replace(ROUTE_CALL_RE, '').split('\n')) {
        if (!line.includes('/')) continue;
        const others = method ? matchRouteDefsOnLine(line).filter(({ methods }) => methods.length && !methods.includes(method) && !methods.includes('ALL')) : [];
        for (const m of line.matchAll(/(?<=["'`}])\/[^"'`\n]*(?=["'`])/g)) {
            if (others.some(({ index, endIndex }) => m.index >= index && m.index < endIndex)) continue;
            // A wildcard is often middleware or a "not found" page, so it does not show that a route is served.
            if (m[0].includes('*')) continue;
            const path = segmentsOf(m[0].replace(/\$\{[^}]*\}/g, HOLE));
            if (path.some((segment) => segment !== HOLE)) paths.push(path);
        }
    }
    return paths;
}

/** Whether a route can be put together from written paths, such as a prefix and the rest. */
function composes(route, paths) {
    return !route.length || paths.some((path) => path.length <= route.length
        && path.every((segment, i) => segment === route[i] || segment.includes(HOLE)) && composes(route.slice(path.length), paths));
}

/**
 * `sources` holds the texts, without comments, of the edited file, its imports, and the other files edited in this turn.
 * What was removed from one place may live on in any of them.
 */
export function findRemovedUses(check) {
    const { file, artifactPath, artText, sources, tokens, renamedEnvKeys, removedRoutes, removedMethods, mountPrefixes } = check;
    const lines = linesWithoutComments(artifactPath, artText);
    const written = (re) => sources.some((text) => re.test(text));
    const found = [];
    const add = (ref, line, text) => { if (line) found.push({ ref, line, text }); };

    let runs = null;
    for (const token of tokens) {
        if (!token || !lines.some((line) => line.includes(token)) || written(wordRe(token))) continue;
        if (token.startsWith('--')) {
            if (written(bareFlagRe(token))) continue;
            runs ??= programRuns(check, lines);
            add(token, runs.map((args) => passesFlag(args, token)).find(Boolean)?.line, `still uses ${token}`);
        } else if (!isDoc(artifactPath)) add(token, findNameUse(check, lines, token), `still uses ${token}`);
    }

    for (const rename of isDoc(artifactPath) ? [] : renamedEnvKeys) {
        const [key, newKey] = rename.split(' ');
        // An image such as postgres reads variables that start with its own name.
        const image = new RegExp(`\\bimage:\\s*["']?(?:\\S*/)?${key.split('_')[0]}`, 'i');
        if (written(wordRe(key)) || wordRe(newKey).test(artText) || image.test(artText)) continue;
        add(key, lineOf(lines, wordRe(key)), `sets ${key}, not ${newKey}`);
    }

    const serves = (route, method) => composes(segmentsOf(route), [...mountPrefixes.map(segmentsOf).filter((path) => path.length), ...sources.flatMap((text) => writtenPaths(text, method))]);
    for (const route of removedRoutes) {
        if (!serves(route)) add(route, findRouteUse(artifactPath, lines, route), `still uses ${route}`);
    }
    for (const operation of removedMethods) {
        const [method, route] = operation.split(' ');
        if (serves(route) && !serves(route, method)) add(operation, findRouteUse(artifactPath, lines, route, method), `still uses ${operation}`);
    }
    return found;
}
