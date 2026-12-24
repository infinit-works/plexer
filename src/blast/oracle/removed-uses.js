/**
 * Finds where a linked file still uses a flag, env var, name, or route that an edit removed.
 * Reports a use only when it clearly refers to the edited program, because these words are often shared.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, posix, join } from 'node:path';
import { collectHttpRoutes } from '../../graph/artifact-code-links.js';
import { buildConstantIndex, extractGatewayRoutes, normalizeRoutePath } from '../../graph/contract-facts.js';
import { escapeRegExp } from '../../util/spans.js';
import { langForFile } from './exports.js';

const DOC_RE = /\.(?:mdx?|rst|txt|adoc)$/i;
const DATA_SCHEMA_RE = /\.(?:sql|prisma|graphql|gql|proto)$/i;
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]{2,}$/;
const CODE_GLOBS = ['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'py', 'go', 'rs', 'rb', 'java', 'kt', 'php', 'luau', 'lua', 'sh'].map((ext) => `*.${ext}`);
const OPENAPI_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);
/** How far from a flag a code file may name the program it starts. */
const SPAWN_WINDOW_LINES = 3;

const isCode = (path) => ['js', 'python', 'go', 'rust', 'luau'].includes(langForFile(path));
const wordRe = (word, flags = '') => new RegExp(`(?<![A-Za-z0-9_$-])${escapeRegExp(word)}(?![A-Za-z0-9_$-])`, flags);

function readManifest(rootDir, file, name) {
    for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
        try { return { dir, text: readFileSync(join(rootDir, dir, name), 'utf8') }; } catch { /* try the parent */ }
        if (dir === '.' || dir === '/') return null;
    }
}

/** Command names that run `file`: its package bins, npm scripts, and Python entry points. */
function commandNames(rootDir, file) {
    const names = [];
    const npm = readManifest(rootDir, file, 'package.json');
    if (npm) {
        let pkg = {};
        try { pkg = JSON.parse(npm.text) ?? {}; } catch { /* unreadable manifest names nothing */ }
        const bins = typeof pkg.bin === 'string' ? { [basename(String(pkg.name ?? ''))]: pkg.bin } : pkg.bin ?? {};
        for (const [name, target] of Object.entries(bins)) if (name && posix.join(npm.dir, String(target)) === file) names.push(name);
        for (const [name, command] of Object.entries(pkg.scripts ?? {})) {
            if (namesFile(String(command), file)) names.push(...['npm run', 'pnpm run', 'yarn run', 'bun run', 'pnpm', 'yarn', 'npm'].map((runner) => `${runner} ${name}`));
        }
    }
    if (/\.py$/.test(file)) {
        const modulePath = file.replace(/(?:\/__(?:main|init)__)?\.py$/, '').replace(/^src\//, '').replace(/\//g, '.');
        names.push(modulePath);
        const entry = new RegExp(`^\\s*["']?([\\w.-]+)["']?\\s*=\\s*["']${escapeRegExp(modulePath)}:`, 'gm');
        for (const m of (readManifest(rootDir, file, 'pyproject.toml')?.text ?? '').matchAll(entry)) names.push(m[1]);
    }
    return names;
}

function namesFile(text, file) {
    return text.split(/[\s"'`()[\],;=]+/).some((word) => {
        const path = word.replace(/^(?:\.\.?\/)+/, '');
        return path && basename(path) === basename(file) && (file === path || file.endsWith(`/${path}`) || path.endsWith(`/${file}`));
    });
}

/** Shell-style commands with the line each one's pieces came from. */
function* commandsOf(lines) {
    for (let i = 0; i < lines.length; i++) {
        const from = i;
        let text = lines[i];
        while (/\\\s*$/.test(text) && i + 1 < lines.length) text = `${text.replace(/\\\s*$/, ' ')}${lines[++i]}`;
        for (const command of text.split(/&&|\|\||[;|]/)) yield { command, from, to: i };
    }
}

function findFlagUse({ rootDir, file, via, artifactPath }, lines, flag) {
    const flagRe = wordRe(flag);
    const lineIn = (from, to) => { for (let i = from; i <= to; i++) if (flagRe.test(lines[i])) return i + 1; return from + 1; };
    if (!lines.some((line) => flagRe.test(line))) return null;
    const owners = [file, via].filter(Boolean);
    const commands = owners.flatMap((path) => commandNames(rootDir, path)).map((name) => wordRe(name));
    const namesOwner = (text) => owners.some((path) => namesFile(text, path)) || commands.some((re) => re.test(text));
    if (isCode(artifactPath)) {
        const at = lines.findIndex((line, i) => flagRe.test(line)
            && namesOwner(lines.slice(Math.max(0, i - SPAWN_WINDOW_LINES), i + SPAWN_WINDOW_LINES + 1).join('\n')));
        return at < 0 ? null : at + 1;
    }
    for (const { command, from, to } of commandsOf(lines)) {
        if (!flagRe.test(command)) continue;
        // In prose, a code span with its own program name says whose flag it is.
        const span = DOC_RE.test(artifactPath) ? [...command.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim()).find((code) => flagRe.test(code)) : null;
        if (namesOwner(span && !span.startsWith('-') ? span : command)) return lineIn(from, to);
    }
    if (DOC_RE.test(artifactPath) || basename(artifactPath) === 'package.json') return null;
    // Argument lists put each flag in its own quoted or dashed item, away from the program name.
    const item = new RegExp(`^\\s*-\\s*["']?${escapeRegExp(flag)}(?:["'=\\s]|$)|["']${escapeRegExp(flag)}(?:=[^"']*)?["']`);
    const at = lines.findIndex((line) => item.test(line));
    return at < 0 ? null : at + 1;
}

function envReadElsewhere(rootDir, key, except) {
    try {
        execFileSync('git', ['grep', '-q', '-w', '-F', '--untracked', '-e', key, '--', ...CODE_GLOBS, ...except.map((path) => `:(exclude,literal)${path}`)], {
            cwd: rootDir, timeout: 1500, stdio: 'ignore',
        });
        return true;
    } catch { return false; }
}

function findNameUse(artifactPath, lines, name) {
    const n = escapeRegExp(name);
    let re = new RegExp(`[:.#]${n}(?![\\w$-])`);
    if (DATA_SCHEMA_RE.test(artifactPath)) re = wordRe(name);
    else if (isCode(artifactPath)) {
        if (lines.some((line) => new RegExp(`\\b(?:function|class|const|let|var|def|fn|func|local)\\s+${n}(?![\\w$])`).test(line))) return null;
        re = new RegExp(`(?:\\.\\s*|["'\`]|[{,]\\s*)${n}(?![\\w$-])`);
    }
    const at = lines.findIndex((line) => re.test(line));
    return at < 0 ? null : at + 1;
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

/** HTTP calls to a route whose method is written out, so it is certain. */
function certainCalls(artifactPath, lines, route) {
    const text = lines.join('\n'), calls = new Map();
    const consts = buildConstantIndex([{ relPath: artifactPath, content: text }]).constsByFile.get(artifactPath);
    collectHttpRoutes(new Map(), calls, artifactPath, text, { consts });
    return (calls.get(route) ?? []).filter(({ method, line }) => {
        const source = lines[line - 1];
        // A fetch with an options argument may set its method from a variable.
        return method && !(/\bfetch(?:er)?\s*\(/.test(source) && method === 'GET' && !/\bfetch(?:er)?\s*\(\s*(?:["'`][^"'`]*["'`]|\w+)\s*\)/.test(source) && !/method\s*:\s*["'`]GET/i.test(source));
    });
}

function findRouteUse(artifactPath, lines, route, method = null) {
    if (/\.conf$/i.test(artifactPath)) return method ? null : extractGatewayRoutes(lines.join('\n')).find((r) => r.norm === route)?.line ?? null;
    if (method) {
        if (isCode(artifactPath)) return certainCalls(artifactPath, lines, route).find((call) => call.method === method)?.line ?? null;
        if (!DOC_RE.test(artifactPath)) return openApiOperations(lines, route).find((op) => op.method === method)?.line ?? null;
    }
    const path = route.split('/').map((seg) => (seg === ':param' ? '[^/\\s"\'`]+' : escapeRegExp(seg))).join('/');
    const re = new RegExp(`${method ? `\\b${method}\\s+[\`"']?` : '(?<![A-Za-z0-9_/-])'}${path}(?![A-Za-z0-9_/-])`);
    const at = lines.findIndex((line) => re.test(line));
    return at < 0 ? null : at + 1;
}

export function findRemovedUses(check) {
    const { rootDir, file, artifactPath, codeText, artText, tokens, removedRoutes, removedMethods, providers } = check;
    const lines = artText.split(/\r?\n/);
    // A comment does not run anything.
    if (!DOC_RE.test(artifactPath) && !isCode(artifactPath)) for (let i = 0; i < lines.length; i++) if (/^\s*#/.test(lines[i])) lines[i] = '';
    const provided = (set, ...values) => providers.some((snap) => values.some((value) => snap[set].has(value)));
    const found = [];
    const add = (ref, line, text) => { if (line) found.push({ ref, line, text }); };

    for (const token of tokens) {
        if (!token || wordRe(token).test(codeText)) continue;
        if (token.startsWith('--')) {
            if (!provided('cliFlags', token)) add(token, findFlagUse(check, lines, token), `still uses ${token}`);
        } else if (DOC_RE.test(artifactPath)) continue;
        else if (ENV_KEY_RE.test(token)) {
            const at = provided('envKeys', token) ? -1 : lines.findIndex((line) => wordRe(token).test(line));
            if (at >= 0 && !envReadElsewhere(rootDir, token, [file, artifactPath])) add(token, at + 1, `still sets ${token}`);
        } else add(token, findNameUse(artifactPath, lines, token), `still uses ${token}`);
    }
    for (const raw of removedRoutes) {
        const route = normalizeRoutePath(raw);
        if (route && !provided('httpPaths', route)) add(route, findRouteUse(artifactPath, lines, route), `still uses ${route}`);
    }
    for (const operation of removedMethods) {
        const [method, route] = operation.split(' ');
        if (provided('httpMethods', operation, `ANY ${route}`, `ALL ${route}`) || !provided('httpPaths', route)) continue;
        add(operation, findRouteUse(artifactPath, lines, route, method), `still uses ${operation}`);
    }
    return found;
}
