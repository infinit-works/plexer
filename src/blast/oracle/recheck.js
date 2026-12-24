/**
 * On-disk contract & runtime-artifact drift recheck and formatting (`src/blast/oracle/recheck.js`).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { isWithinRoot, tryRealpath } from '../../util/fs.js';
import { escapeRegExp, resolveSafeRepoFile } from '../../util/spans.js';
import { extractCodeContractSnapshot, readImportedFiles } from '../../graph/contract-facts.js';
import { isTestPath } from '../../util/paths.js';
import { lacksFlag, linesWithoutComments, programRuns } from './commands.js';
import { findRemovedUses } from './removed-uses.js';
import {
    MAX_ORACLE_FILE_BYTES, extractExportedSymbols, findBalancedClose, langForFile,
    maskLineStringsAndComments, splitTopLevel, stripCommentsPreserveLines, withNeededArgs,
} from './exports.js';
import { LOADED, callableNames, findUseInRunText, inspectArityCallOnLine, isStillProvided, localNames, neededNames, parseImportBindings, usePattern } from './callers.js';

function ambiguousJsUse(lines, text, i, name) {
    const at = text.indexOf(name);
    if (/\)\s*\{/.test(text.slice(at))) return true;
    // A single slash following a closing parenthesis can be division.
    // Otherwise the name might occur inside a regex literal.
    if (text.includes('/') && !/^[^/]+\)\s*\/[^/]*$/.test(text)) return true;
    if (text.slice(0, at).trim()) return false;
    // A property access can break across lines just before the name.
    let prev = i - 1;
    while (prev >= 0 && !lines[prev].trim()) prev--;
    return /\.\s*$/.test(lines[prev] ?? '');
}

function unambiguousBinding(lines, { ns, localName, line }, lang) {
    const name = ns || localName;
    const declaration = lines[line - 1] ?? '';
    const direct = lang === 'python' ? /^from\s+\S+\s+import\s+/
        : lang === 'rust' ? /^\s*(?:pub\s+)?use\s+/
        : lang === 'go' ? /^\s*(?:import\s+)?(?:[A-Za-z_]\w*\s+)?"[^"]+"/
        : lang === 'luau' ? /^\s*local\s+[A-Za-z_]\w*\s*=\s*require\s*\(/
        : ns ? /^\s*(?:import\s+\*\s+as\s|const\s+[\w$]+\s*=\s*require\s*\()/
        : /^\s*(?:import\s*\{[^}]+\}\s*from\s*['"]|const\s*\{[^}]+\}\s*=\s*require\s*\()/;
    if (!direct.test(declaration)) return false;
    // A paid continuation requires an unambiguous binding. A parameter, assignment
    // or other bare use may shadow the import, even when it precedes the call.
    const escaped = escapeRegExp(name);
    const memberSep = lang === 'luau' ? '[.:]' : '\\.';
    const bare = new RegExp(`(?<![\\w$])${escaped}(?![\\w$]|\\s*${ns ? memberSep : lang === 'js' ? '(?:\\?\\.\\s*)?\\(' : '\\('})`);
    const definition = new RegExp(`\\b(?:(?:function|def|class|fn|func)\\s+|function\\s*\\*\\s*)${escaped}\\s*\\(`);
    return !lines.some((text, i) => {
        if (i === line - 1) {
            const end = text.indexOf(';');
            if (end < 0) return false;
            text = text.slice(end + 1);
        }
        if (!text.includes(name)) return false;
        if (bare.test(text) || definition.test(text)) return true;
        return lang === 'js' && ambiguousJsUse(lines, text, i, name);
    });
}

const RECHECK_SUPPORTED_LANGS = new Set(['js', 'python', 'go', 'rust', 'luau']);

/** The first use in a caller that the finding breaks, through a binding that nothing can shadow. */
function recheckCaller(caller, symbol, info, bindings, lines, masked, markIncomplete) {
    const { lang } = bindings, binding = bindings.named.get(symbol), names = [];
    if (!info && binding) return { file: caller, line: binding.line };
    for (const { name, via } of (info ? localNames : neededNames)(bindings, symbol)) {
        if (!masked.some((line) => usePattern([name], lang).test(line))) continue;
        if (via ? via.ns === LOADED || unambiguousBinding(masked, via, lang) : lang === 'go') names.push(name);
        else markIncomplete();
    }
    if (!names.length) return null;
    if (!info) {
        const at = masked.findIndex((line) => usePattern(names, lang).test(line));
        return at < 0 ? null : { file: caller, line: at + 1 };
    }
    for (let i = 0; i < lines.length; i++) {
        const hit = inspectArityCallOnLine(lines[i], names, {
            lang, lines, index: i, uncertain: markIncomplete,
            isClass: info.kind === 'class', requiredArgs: info.minRequiredArgs,
        });
        if (hit) return { file: caller, line: i + 1, ...hit };
    }
    return null;
}

/** Rechecks direct imports on disk. A null result means the files could not be verified. */
export function recheckContractCallers(rootDir, finding) {
    const { file, symbol, callers } = finding;
    const source = readOracleFile(rootDir, file);
    if (source === null) return null;
    const info = withNeededArgs(extractExportedSymbols(source, file).get(symbol), finding.beforeMinArgs);
    if (!info && isStillProvided(rootDir, file, source, symbol)) return null;
    if (info && Number.isInteger(finding.beforeMinArgs) && !info.callable) return null;
    if (info && !(info.minRequiredArgs > finding.beforeMinArgs)) return [];
    const confirmed = [];
    let incomplete = false;
    const markIncomplete = () => { incomplete = true; };
    for (const caller of new Set(callers.map((c) => c.file))) {
        const lang = langForFile(caller);
        if (!RECHECK_SUPPORTED_LANGS.has(lang)) continue;
        const raw = readOracleFile(rootDir, caller);
        if (raw === null) { incomplete = true; continue; }
        const bindings = parseImportBindings(stripCommentsPreserveLines(raw, lang), caller, file, rootDir);
        const ranAt = info ? null : findUseInRunText(bindings.text, caller, file, symbol, rootDir);
        if (ranAt) { confirmed.push({ file: caller, line: ranAt, text: `still uses ${symbol}` }); continue; }
        const lines = bindings.text.split(/\r?\n/);
        // The line matcher cannot distinguish a call inside a multiline literal.
        const masked = lines.map((line) => /['"`]/.test(line) ? maskLineStringsAndComments(line, lang) : line);
        if (masked.includes(null)) { incomplete = true; continue; }
        const hit = recheckCaller(caller, symbol, info, bindings, lines, masked, markIncomplete);
        if (hit) confirmed.push({ ...hit, text: info ? arityText(symbol, hit.observedArgs, info.minRequiredArgs) : `still uses ${symbol}` });
    }
    return incomplete && !confirmed.length ? null : confirmed;
}

const CLI_FLAG_TOKEN_RE = /(?<![A-Za-z0-9_-])--([a-z][a-z0-9-]{2,32})(?![A-Za-z0-9_-])/g;
/** A flag that yargs declares without dashes. */
const DECLARED_FLAG_RE = /\.\s*(?:option|boolean|string|number|count|array)\s*\(\s*["'`]([a-z][\w-]{2,32})["'`]/g;
/** An object that declares flags by its keys, for `parseArgs` or yargs. */
const FLAG_OBJECT_RE = /\bparseArgs\s*\(\s*\{(?:[^{}]|\{\s*\})*?\b(options)\b\s*(:?)|\byargs\b[^;]*?\.\s*options\s*\(/g;

/** The flags a parser declares without dashes. Null when some of them are declared where this file does not show. */
function declaredFlags(text) {
    if (!/\b(?:parseArgs|yargs)\b/.test(text)) return [...text.matchAll(/\.\s*option\s*\(\s*["'`]([a-z][\w-]{2,32})["'`]/g)].map((m) => m[1]);
    const code = stripCommentsPreserveLines(text, 'js'), flags = [...code.matchAll(DECLARED_FLAG_RE)].map((m) => m[1]);
    for (const m of code.matchAll(FLAG_OBJECT_RE)) {
        const rest = code.slice(m.index + m[0].length).trimStart(), name = m[1] && !m[2] ? 'options' : /^([\w$]+)\s*[,})]/.exec(rest)?.[1];
        const start = name ? new RegExp(`\\b(?:const|let|var)\\s+${escapeRegExp(name)}\\s*=\\s*(?=\\{)`).exec(code) : null;
        const object = start ? code.slice(start.index + start[0].length) : rest, close = findBalancedClose(object, 0, '{', '}');
        if (close < 0) return null;
        for (const entry of splitTopLevel(object.slice(1, close))) {
            const key = /^["']?([a-z][\w-]{2,32})["']?\s*(?::|$)/.exec(entry)?.[1];
            if (key) flags.push(key);
            else if (entry.startsWith('...')) return null;
        }
    }
    return flags;
}

const dashed = (flag) => flag.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

export function extractRemovedCliFlags(beforeText, afterText) {
    if (!beforeText || !afterText || beforeText === afterText) return [];
    const written = (text) => [...text.matchAll(CLI_FLAG_TOKEN_RE)].map((m) => m[1]), declared = declaredFlags(afterText);
    const after = new Set([...written(afterText), ...(declared ?? [])].map(dashed));
    // yargs takes `dryRun` as `--dry-run` too.
    const before = new Set([...written(beforeText), ...(declared && declaredFlags(beforeText) || []).flatMap((flag) => [flag, dashed(flag)])]);
    return [...before].filter((flag) => !after.has(dashed(flag))).map((flag) => `--${flag}`);
}

function readOracleFile(rootDir, rel) {
    const absRoot = resolve(rootDir);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const safe = resolveSafeRepoFile(absRoot, realRoot, rel, { maxBytes: MAX_ORACLE_FILE_BYTES });
    if (!safe) return null;
    try { return readFileSync(safe.realFile, 'utf8'); } catch { return null; }
}

function findFirstStaleArityHit(lines, callNames, { lang, isClass, requiredArgs }) {
    for (let i = 0; i < lines.length; i++) {
        const hit = inspectArityCallOnLine(lines[i], callNames, {
            isClass, lang, lines, index: i, requiredArgs,
        });
        if (hit && hit.observedArgs < requiredArgs) return { line: i + 1, observedArgs: hit.observedArgs };
    }
    return null;
}

function extractObjectLiteralKeys(objExpr) {
    const trimmed = String(objExpr ?? '').trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
    const inner = trimmed.slice(1, -1);
    const props = splitTopLevel(inner);
    const keys = new Set();
    for (const prop of props) {
        const p = prop.trim();
        if (!p) continue;
        if (p.startsWith('...')) return null;
        const m = /^(?:["']([A-Za-z_$]\w*)["']|([A-Za-z_$]\w*))\s*(?::|$)/.exec(p);
        if (m) keys.add(m[1] || m[2]);
    }
    return keys;
}

function findMissingRequiredKeyInLiteralCall(artLines, callNames, requiredKeys, lang = 'js') {
    if (!artLines.length || !callNames.length || !requiredKeys?.length) return null;
    const joined = artLines.join('\n');
    for (let i = 0; i < artLines.length; i++) {
        const line = artLines[i];
        for (const name of callNames) {
            if (!line.includes(name)) continue;
            const m = new RegExp(`${usePattern([name]).source}\\s*\\(`).exec(line);
            if (!m) continue;
            let lineOffset = 0;
            for (let k = 0; k < i; k++) lineOffset += artLines[k].length + 1;
            const openIdx = lineOffset + m.index + m[0].length - 1;
            const closeIdx = findBalancedClose(joined, openIdx);
            if (closeIdx <= openIdx) continue;
            const args = splitTopLevel(joined.slice(openIdx + 1, closeIdx));
            if (lang === 'python') {
                if (args.some((a) => a.trim().startsWith('**'))) continue;
                const kwNames = new Set();
                for (const a of args) {
                    const km = /^([A-Za-z_]\w*)\s*=/.exec(a.trim());
                    if (km) kwNames.add(km[1]);
                }
                const miss = requiredKeys.find((k) => !kwNames.has(k));
                if (miss) return { line: i + 1, key: miss };
                continue;
            }
            const lastObj = [...args].reverse().find((a) => a.trim().startsWith('{') && a.trim().endsWith('}'));
            if (!lastObj) continue;
            const presentKeys = extractObjectLiteralKeys(lastObj);
            if (!presentKeys) continue;
            const miss = requiredKeys.find((k) => !presentKeys.has(k));
            if (miss) return { line: i + 1, key: miss };
        }
    }
    return null;
}

const arityText = (symbol, got, needs) => `calls ${symbol} with ${got} of ${needs} required args`;

function collectSignatureDrift(signatureChanges, { rootDir, file, artifactPath, codeText, artText }) {
    const codeLang = langForFile(file), artLang = langForFile(artifactPath);
    const afterMap = extractExportedSymbols(codeText, file);
    const codeLines = RECHECK_SUPPORTED_LANGS.has(codeLang) ? stripCommentsPreserveLines(codeText, codeLang).split(/\r?\n/) : [];
    const bindings = RECHECK_SUPPORTED_LANGS.has(artLang) ? parseImportBindings(stripCommentsPreserveLines(artText, artLang), artifactPath, file, rootDir) : null;
    const artLines = bindings?.text.split(/\r?\n/) ?? [];
    const reported = new Set();
    const out = [];
    for (const sc of signatureChanges) {
        const sym = sc?.symbol;
        const cur = sym ? withNeededArgs(afterMap.get(sym), sc.beforeMinArgs) : null;
        if (!cur?.callable) continue;
        const reqGrew = Number.isInteger(sc.beforeMinArgs) && cur.minRequiredArgs > sc.beforeMinArgs;
        const newReqKeys = (cur.requiredObjectKeys ?? []).filter((k) => !(sc.beforeRequiredObjectKeys ?? []).includes(k));
        if (!reqGrew && !newReqKeys.length) continue;
        const isClass = cur.kind === 'class' || Boolean(sc.isClass);
        if (reqGrew && sym !== 'default' && codeLines.length) {
            const selfHit = findFirstStaleArityHit(codeLines, [sym], { lang: codeLang, isClass, requiredArgs: cur.minRequiredArgs });
            if (selfHit && !reported.has(`self:${selfHit.line}`)) {
                reported.add(`self:${selfHit.line}`);
                out.push({ ref: sym, path: file, line: selfHit.line, text: arityText(sym, selfHit.observedArgs, cur.minRequiredArgs) });
            }
        }
        const callNames = bindings ? callableNames(bindings, sym) : [];
        if (!callNames.length) continue;
        if (reqGrew) {
            const targetArgs = cur.minRequiredArgs;
            const artHit = findFirstStaleArityHit(artLines, callNames, { lang: artLang, isClass, requiredArgs: targetArgs });
            if (artHit && !reported.has(`art:${artHit.line}`)) {
                reported.add(`art:${artHit.line}`);
                out.push({ ref: sym, line: artHit.line, text: arityText(sym, artHit.observedArgs, targetArgs) });
                continue;
            }
        }
        if (newReqKeys.length) {
            const keyHit = findMissingRequiredKeyInLiteralCall(artLines, callNames, newReqKeys, artLang);
            if (keyHit && !reported.has(`key:${keyHit.line}:${keyHit.key}`)) {
                reported.add(`key:${keyHit.line}:${keyHit.key}`);
                out.push({ ref: sym, line: keyHit.line, text: `calls ${sym} without ${keyHit.key}` });
            }
        }
    }
    return out;
}

const CMD_ARTIFACT_PATH_RE = /(?:^|\/)(?:Dockerfile(?:\.[^/]+)?|\.github\/workflows\/[^/]+\.ya?ml|package\.json|Makefile|Justfile|(?:docker-)?compose(?:\.[^/]+)?\.ya?ml)$|(?:^|\/)(?:k8s|deploy|infra|helm|charts|docker|manifests|cron|jobs)\/.*\.ya?ml$|\.sh$/i;
const PURE_RUNNER_ARTIFACT_PATH_RE = /(?:^|\/)(?:\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.ya?ml|Dockerfile(?:\.[^/]+)?|Makefile|Justfile|package(?:-lock)?\.json)$|\.sh$/i;
const SCHEMA_ARTIFACT_PATH_RE = /\.(?:sql|prisma|graphql|gql|proto)$/i;
const CONTRACT_FIELD_ARTIFACT_RE = /\.(?:ya?ml|json|proto|graphql|gql|sql|prisma)$/i;
const LOCALE_ARTIFACT_PATH_RE = /(?:^|\/)(?:locales?|i18n|translations?|messages|lang)\/.*\.json$/i;
const MIGRATION_SQL_PATH_RE = /(?:^|\/)migrations\/[^/]+\.sql$/i;
const ENV_KEY_TOKEN_RE = /^[A-Z][A-Z0-9_]{2,}$/;
const SCHEMA_BEARING_YAML_RE = /\b(?:openapi|swagger|asyncapi|properties|schemas|components)\s*:/;
const CONFIG_VALUES_YAML_RE = /(?:^|\/)(?:values(?:[-_.][^/]*)?|config(?:map)?(?:[-_.][^/]*)?)\.ya?ml$/i;

function codeReferencesEnvKey(codeText, key) {
    const esc = escapeRegExp(key);
    return new RegExp(`\\b(?:process\\.env\\.|import\\.meta\\.env\\.|env\\?\\.)${esc}\\b|\\b(?:process\\.env|os\\.environ(?:\\.get)?|os\\.getenv|os\\.Getenv|env::var)\\s*[\\[(]\\s*["']${esc}["']`).test(codeText);
}

function migrationDirHasColumn(rootDir, artifactPath, col, sqlCache = null) {
    if (!MIGRATION_SQL_PATH_RE.test(artifactPath)) return false;
    const relDir = posix.dirname(artifactPath.replace(/\\/g, '/'));
    const absDir = resolve(rootDir, relDir);
    if (!isWithinRoot(absDir, rootDir)) return false;
    const colRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(col)}(?![A-Za-z0-9_$])`);
    try {
        const entries = sqlCache?.get(relDir)?.entries ?? readdirSync(absDir).filter((f) => /\.sql$/i.test(f)).sort();
        const texts = sqlCache?.get(relDir)?.texts ?? new Map();
        if (sqlCache && !sqlCache.has(relDir)) sqlCache.set(relDir, { entries, texts });
        for (const f of entries) {
            let text = texts.get(f);
            if (text === undefined) { text = readOracleFile(rootDir, posix.join(relDir, f)); texts.set(f, text); }
            if (text && colRe.test(text)) return true;
        }
    } catch { /* non-fatal */ }
    return false;
}

const definesSubcommands = (text) => /\badd_subparsers\s*\(|@\w+\.group\b/.test(text) || text.match(/\.command\s*\(/g)?.length > 1;

function collectMissingRequiredAdditions(check, codeText, artText, afterSnap) {
    const { requiredAdditions, artifactPath } = check;
    const missing = [];
    const isCmdArtifact = CMD_ARTIFACT_PATH_RE.test(artifactPath);
    const isPureRunnerArtifact = PURE_RUNNER_ARTIFACT_PATH_RE.test(artifactPath);
    // Other YAML says how to run things, not which fields a request has.
    const isFieldlessYaml = /\.ya?ml$/i.test(artifactPath) && !CONFIG_VALUES_YAML_RE.test(artifactPath) && !SCHEMA_BEARING_YAML_RE.test(artText);
    const isLocaleJson = LOCALE_ARTIFACT_PATH_RE.test(artifactPath);
    const isContractFieldArtifact = CONTRACT_FIELD_ARTIFACT_RE.test(artifactPath) && !isPureRunnerArtifact && !isFieldlessYaml;
    const hasI18nInCode = /\b(?:i18n\.t|\$?t|translate|formatMessage)\s*\(/.test(codeText);
    let runs = null;
    for (const req of requiredAdditions) {
        if (!req || !codeText.includes(req)) continue;
        if (req.startsWith('--')) {
            if (!afterSnap.requiredCliFlags.has(req)) continue;
            // The flag may belong to a subcommand that the artifact does not run.
            if (!isCmdArtifact || definesSubcommands(codeText)) continue;
            runs ??= programRuns(check, linesWithoutComments(artifactPath, artText));
            if (runs.some((args) => lacksFlag(args, req))) missing.push({ ref: req, text: `lacks ${req}` });
            continue;
        }
        if (ENV_KEY_TOKEN_RE.test(req) && isCmdArtifact && (req.includes('_') || codeReferencesEnvKey(codeText, req))) {
            if (!/\b(?:env|environment|ENV|ARG)\b/.test(artText)) continue;
            const envRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(req)}(?![A-Za-z0-9_$])`);
            if (!envRe.test(artText)) missing.push({ ref: req, text: `lacks ${req}` });
            continue;
        }
        if (isLocaleJson) {
            if (!hasI18nInCode) continue;
            if (!artText.includes(`{${req}}`) && !artText.includes(`{{${req}}}`) && !artText.includes(`%{${req}}`)) {
                missing.push({ ref: req, text: `lacks ${req}` });
            }
            continue;
        }
        if (!isContractFieldArtifact) continue;
        const tokRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(req)}(?![A-Za-z0-9_$])`);
        if (!tokRe.test(artText)) missing.push({ ref: req, text: `lacks ${req}` });
    }
    return missing;
}

function collectMissingSchemaCols(requiredSchemaCols, rootDir, codeText, artText, artifactPath, sqlCache = null) {
    if (!Array.isArray(requiredSchemaCols) || !requiredSchemaCols.length || !SCHEMA_ARTIFACT_PATH_RE.test(artifactPath)) return [];
    const missing = [];
    for (const col of requiredSchemaCols) {
        if (!col || !codeText.includes(col)) continue;
        const colRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(col)}(?![A-Za-z0-9_$])`);
        if (colRe.test(artText)) continue;
        if (migrationDirHasColumn(rootDir, artifactPath, col, sqlCache)) continue;
        missing.push({ ref: col, text: `lacks ${col}` });
    }
    return missing;
}

/** Checks a linked file on disk against what an edit removed or newly requires. Null means it could not be verified. */
export function recheckRuntimeArtifactDrift(rootDir, check) {
    const {
        file, artifactPath, tokens = [], signatureChanges = [], requiredAdditions = [], requiredSchemaCols = [],
        removedRoutes = [], removedMethods = [], renamedEnvKeys = [], mountPrefixes = [], via = null, editedFiles = [],
    } = check ?? {};
    const checksUse = tokens.length || renamedEnvKeys.length || removedRoutes.length || removedMethods.length;
    if (!file || !artifactPath || !(checksUse || signatureChanges.length || requiredAdditions.length || requiredSchemaCols.length)) return [];
    const codeText = readOracleFile(rootDir, file);
    const artText = readOracleFile(rootDir, artifactPath);
    if (codeText === null || artText === null) return null;
    const stale = [];
    if (checksUse) {
        const imported = readImportedFiles(rootDir, file, codeText);
        const edited = editedFiles.filter((f) => f !== file && f !== artifactPath && !isTestPath(f) && RECHECK_SUPPORTED_LANGS.has(langForFile(f)));
        const uses = findRemovedUses({
            rootDir, file, via, artifactPath, artText, tokens, renamedEnvKeys, removedRoutes, removedMethods, mountPrefixes,
            sources: [codeText, ...imported.texts.map((f) => f.content), ...edited.map((f) => readOracleFile(rootDir, f) ?? '')]
                .map((text) => linesWithoutComments(file, text).join('\n')),
        });
        // The file may be mid-split. Wait until everything it imports exists.
        if (uses.length && imported.missing) return null;
        stale.push(...uses);
    }
    if (signatureChanges.length) {
        stale.push(...collectSignatureDrift(signatureChanges, {
            rootDir, file, artifactPath, codeText, artText,
        }));
    }
    if (requiredAdditions.length) {
        const afterSnap = extractCodeContractSnapshot(codeText, file, { rootDir });
        stale.push(...collectMissingRequiredAdditions({ rootDir, file, via, artifactPath, requiredAdditions }, codeText, artText, afterSnap));
    }
    stale.push(...collectMissingSchemaCols(requiredSchemaCols, rootDir, codeText, artText, artifactPath, new Map()));
    return stale;
}

export function formatContractBreaks(findings, { maxBytes = 420 } = {}) {
    if (!Array.isArray(findings) || !findings.length) return null;
    const cap = Math.max(48, Number.isFinite(maxBytes) ? maxBytes : 420);
    const lines = [];
    let used = 0;

    for (const f of findings) {
        if (lines.length >= 2) break;
        const callers = Array.isArray(f?.callers) ? f.callers : [];
        if (!callers.length) continue;
        let reason = f.reason || 'removed export', callerStrs = callers.map((c) => `${c.file}:L${c.line}`);
        if (f.kind === 'arity_break') {
            const obs = new Set(callers.map((c) => c.observedArgs));
            if (obs.size === 1) reason = `needs ${f.afterMinArgs} args, got ${callers[0].observedArgs}`;
            else { reason = `needs ${f.afterMinArgs} args`; callerStrs = callers.map((c) => `${c.file}:L${c.line} (got ${c.observedArgs})`); }
        }
        const prefix = `⚠ contract break: ${f.symbol} (${reason}) -> `, kept = [];
        for (const cs of callerStrs) {
            const cand = `${prefix}${[...kept, cs].join(', ')}`;
            if (used + (lines.length ? 1 : 0) + Buffer.byteLength(cand, 'utf8') > cap) break;
            kept.push(cs);
        }
        if (!kept.length) {
            if (!lines.length) {
                let t = `${prefix}${callerStrs[0]}`;
                while (t.length > 1 && Buffer.byteLength(`${t}…`, 'utf8') > cap) {
                    const last = t.charCodeAt(t.length - 1);
                    t = t.slice(0, last >= 0xdc00 && last <= 0xdfff && t.length >= 2 ? -2 : -1);
                }
                lines.push(`${t}…`);
            }
            break;
        }
        const line = `${prefix}${kept.join(', ')}`;
        used += (lines.length ? 1 : 0) + Buffer.byteLength(line, 'utf8');
        lines.push(line);
    }
    return lines.length ? lines.join('\n') : null;
}
