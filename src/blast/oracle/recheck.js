/**
 * On-disk contract & runtime-artifact drift recheck and formatting (`src/blast/oracle/recheck.js`).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { isWithinRoot, tryRealpath } from '../../util/fs.js';
import { escapeRegExp, resolveSafeRepoFile } from '../../util/spans.js';
import { extractCodeContractSnapshot, extractGatewayRoutes, normalizeRoutePath } from '../../graph/contract-facts.js';
import {
    MAX_ORACLE_FILE_BYTES, extractExportedSymbols, findBalancedClose, langForFile,
    maskLineStringsAndComments, splitTopLevel, stripCommentsPreserveLines,
} from './exports.js';
import { inspectArityCallOnLine, parseImportBindings } from './callers.js';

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
        : ns ? /^\s*import\s+\*\s+as\s+/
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

function mayForwardExport(source, file, symbol) {
    const lang = langForFile(file);
    const text = stripCommentsPreserveLines(source, lang);
    // A missed declaration, barrel or dynamic export is insufficient evidence
    // that an existing import broke.
    if (new RegExp(`(?<![\\w$])${escapeRegExp(symbol)}(?![\\w$])`).test(text)) return true;
    if (lang === 'js') return /\bexport\s*\*|\bmodule\.exports\s*=|\bObject\.(?:assign|definePropert(?:y|ies))\s*\(\s*exports\b/.test(text);
    if (lang === 'python') return /\bimport\s*\*|\bdef\s+__getattr__\b/.test(text);
    if (lang === 'rust') return /\bpub\s+use\b/.test(text);
    if (lang === 'go') return false;
    if (lang === 'luau') return /\breturn\s+require\s*\(|\bsetmetatable\s*\(/.test(text);
    return true;
}

const RECHECK_SUPPORTED_LANGS = new Set(['js', 'python', 'go', 'rust', 'luau']);

function recheckRemovedCaller(caller, lang, symbol, bindings, masked, markIncomplete) {
    const binding = bindings.namedBindings.get(symbol);
    if (binding) return { file: caller, line: binding.line };
    if (lang === 'go' && bindings.samePkg) {
        const ln = masked.findIndex((l) => new RegExp(`(?<![\\w.])${escapeRegExp(symbol)}\\s*\\(`).test(l));
        if (ln >= 0) return { file: caller, line: ln + 1 };
    }
    if (!bindings.namespaceAliases.length) return null;
    if (lang !== 'go' && lang !== 'luau') { markIncomplete(); return null; }
    const sep = lang === 'luau' ? '[.:]' : '\\.';
    for (const alias of bindings.namespaceAliases) {
        if (!unambiguousBinding(masked, alias, lang)) { markIncomplete(); continue; }
        const re = new RegExp(`\\b${escapeRegExp(alias.ns)}\\s*${sep}\\s*${escapeRegExp(symbol)}\\b`);
        const hitLn = masked.findIndex((l) => re.test(l));
        if (hitLn >= 0) return { file: caller, line: hitLn + 1 };
    }
    return null;
}

function recheckArityCaller(caller, lang, symbol, info, bindings, lines, masked, markIncomplete) {
    const names = [];
    const binding = bindings.namedBindings.get(symbol);
    if (binding) {
        if (unambiguousBinding(masked, binding, lang)) names.push(binding.localName);
        else markIncomplete();
    }
    if (lang === 'go' && bindings.samePkg) names.push(symbol);
    for (const alias of bindings.namespaceAliases) {
        if (!unambiguousBinding(masked, alias, lang)) { markIncomplete(); continue; }
        names.push(`${alias.ns}.${symbol}`);
        if (lang === 'luau') names.push(`${alias.ns}:${symbol}`);
    }
    if (!names.length) return null;
    for (let i = 0; i < lines.length; i++) {
        if (!names.some((name) => lines[i].includes(name))) continue;
        const hit = inspectArityCallOnLine(lines[i], names, [], {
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
    const info = extractExportedSymbols(source, file).get(symbol);
    if (!info && mayForwardExport(source, file, symbol)) return null;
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
        const lines = stripCommentsPreserveLines(raw, lang).split(/\r?\n/);
        // The line matcher cannot distinguish a call inside a multiline literal.
        const masked = lines.map((line) => /['"`]/.test(line) ? maskLineStringsAndComments(line, lang) : line);
        if (masked.includes(null)) { incomplete = true; continue; }
        const bindings = parseImportBindings(lines, lang, file, null, caller);
        const hit = !info
            ? recheckRemovedCaller(caller, lang, symbol, bindings, masked, markIncomplete)
            : recheckArityCaller(caller, lang, symbol, info, bindings, lines, masked, markIncomplete);
        if (hit) confirmed.push(hit);
    }
    return incomplete && !confirmed.length ? null : confirmed;
}

const CLI_FLAG_TOKEN_RE = /(?<![A-Za-z0-9_-])--([a-z][a-z0-9-]{2,32})(?![A-Za-z0-9_-])/g;

export function extractRemovedCliFlags(beforeText, afterText) {
    if (!beforeText || !afterText || beforeText === afterText) return [];
    const before = new Set([...beforeText.matchAll(CLI_FLAG_TOKEN_RE)].map((m) => `--${m[1]}`));
    if (!before.size) return [];
    const after = new Set([...afterText.matchAll(CLI_FLAG_TOKEN_RE)].map((m) => `--${m[1]}`));
    return [...before].filter((flag) => !after.has(flag));
}

function findDynamicDefaultCallNames(artLines) {
    const names = new Set();
    for (const line of artLines) {
        const d1 = /\b(?:const|let|var)\s+([A-Za-z_$]\w*)\s*=\s*(?:await\s+)?(?:\(\s*await\s+import\s*\([^)]*\)\s*\)|require\s*\([^)]*\))(?:\s*\.\s*default)?\b/.exec(line);
        if (d1 && (line.includes('.default') || line.includes('require('))) names.add(d1[1]);
        const d2 = /\b(?:const|let|var)\s*\{\s*default\s*:\s*([A-Za-z_$]\w*)\s*\}\s*=\s*(?:await\s+)?import\s*\(/.exec(line);
        if (d2) names.add(d2[1]);
        const d3 = /\b(?:const|let|var)\s+([A-Za-z_$]\w*)\s*=[^;\n]*\.\s*default\b/.exec(line);
        if (d3) names.add(d3[1]);
    }
    return [...names];
}


function readOracleFile(rootDir, rel) {
    const absRoot = resolve(rootDir);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const safe = resolveSafeRepoFile(absRoot, realRoot, rel, { maxBytes: MAX_ORACLE_FILE_BYTES });
    if (!safe) return null;
    try { return readFileSync(safe.realFile, 'utf8'); } catch { return null; }
}

function collectStaleTokenDrift(tokens, codeText, artText, afterSnap = null) {
    const stale = [];
    for (const tok of tokens) {
        if (!tok) continue;
        if (afterSnap?.envKeys?.has(tok)) continue;
        const re = tok.startsWith('--')
            ? new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(tok)}(?![A-Za-z0-9_-])`)
            : new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(tok)}(?![A-Za-z0-9_$])`);
        if (!re.test(codeText) && re.test(artText)) stale.push(tok);
    }
    return stale;
}

function findFirstStaleArityHit(lines, callNames, { lang, isClass, requiredArgs }) {
    for (let i = 0; i < lines.length; i++) {
        if (!callNames.some((n) => lines[i].includes(n))) continue;
        const hit = inspectArityCallOnLine(lines[i], callNames, [], {
            allowDotCall: true, isClass, lang, lines, index: i, requiredArgs,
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
            const m = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(name)}\\s*\\(`).exec(line);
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

function collectSignatureDrift(signatureChanges, { file, codeText, artText, codeLang, artLang }) {
    const afterMap = extractExportedSymbols(codeText, file);
    const codeLines = RECHECK_SUPPORTED_LANGS.has(codeLang) ? stripCommentsPreserveLines(codeText, codeLang).split(/\r?\n/) : [];
    const artLines = RECHECK_SUPPORTED_LANGS.has(artLang) ? stripCommentsPreserveLines(artText, artLang).split(/\r?\n/) : [];
    const defaultAliases = artLines.length ? findDynamicDefaultCallNames(artLines) : [];
    const reported = new Set();
    const out = [];
    for (const sc of signatureChanges) {
        const sym = sc?.symbol;
        const cur = sym ? afterMap.get(sym) : null;
        if (!cur?.callable) continue;
        const reqGrew = Number.isInteger(sc.beforeMinArgs) && cur.minRequiredArgs > sc.beforeMinArgs;
        const newReqKeys = (cur.requiredObjectKeys ?? []).filter((k) => !(sc.beforeRequiredObjectKeys ?? []).includes(k));
        if (!reqGrew && !newReqKeys.length) continue;
        const isClass = cur.kind === 'class' || Boolean(sc.isClass);
        if (reqGrew && sym !== 'default' && codeLines.length) {
            const selfHit = findFirstStaleArityHit(codeLines, [sym], { lang: codeLang, isClass, requiredArgs: cur.minRequiredArgs });
            if (selfHit && !reported.has(`self:${selfHit.line}`)) {
                reported.add(`self:${selfHit.line}`);
                out.push(`${file}:${sym}@L${selfHit.line}(passes ${selfHit.observedArgs}, requires ${cur.minRequiredArgs})`);
            }
        }
        if (!artLines.length) continue;
        const callNames = sym === 'default' ? ['default', ...defaultAliases] : [sym];
        if (reqGrew) {
            const targetArgs = cur.minRequiredArgs;
            const artHit = findFirstStaleArityHit(artLines, callNames, { lang: artLang, isClass, requiredArgs: targetArgs });
            if (artHit && !reported.has(`art:${artHit.line}`)) {
                reported.add(`art:${artHit.line}`);
                out.push(`${sym}@L${artHit.line}(passes ${artHit.observedArgs}, requires ${targetArgs})`);
                continue;
            }
        }
        if (newReqKeys.length) {
            const keyHit = findMissingRequiredKeyInLiteralCall(artLines, callNames, newReqKeys, artLang);
            if (keyHit && !reported.has(`key:${keyHit.line}:${keyHit.key}`)) {
                reported.add(`key:${keyHit.line}:${keyHit.key}`);
                out.push(`${sym}@L${keyHit.line}(missing key: ${keyHit.key})`);
            }
        }
    }
    return out;
}

const CMD_ARTIFACT_PATH_RE = /(?:^|\/)(?:Dockerfile(?:\.[^/]+)?|\.github\/workflows\/[^/]+\.ya?ml|package\.json|Makefile|Justfile)$|(?:^|\/)(?:k8s|deploy|infra|helm|charts|docker|manifests|cron|jobs)\/.*\.ya?ml$|\.sh$/i;
const PURE_RUNNER_ARTIFACT_PATH_RE = /(?:^|\/)(?:\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.ya?ml|Dockerfile(?:\.[^/]+)?|Makefile|Justfile|package(?:-lock)?\.json)$|\.sh$/i;
const SCHEMA_ARTIFACT_PATH_RE = /\.(?:sql|prisma|graphql|gql|proto)$/i;
const CONTRACT_FIELD_ARTIFACT_RE = /\.(?:ya?ml|json|proto|graphql|gql|sql|prisma)$/i;
const LOCALE_ARTIFACT_PATH_RE = /(?:^|\/)(?:locales?|i18n|translations?|messages|lang)\/.*\.json$/i;
const MIGRATION_SQL_PATH_RE = /(?:^|\/)migrations\/[^/]+\.sql$/i;
const ENV_KEY_TOKEN_RE = /^[A-Z][A-Z0-9_]{2,}$/;
const SCHEMA_BEARING_YAML_RE = /\b(?:openapi|swagger|asyncapi|properties|schemas|components)\s*:/;
const RUNNER_DIRECTIVE_YAML_RE = /\b(?:command|args|containers|image)\s*:/;
const CONFIG_VALUES_YAML_RE = /(?:^|\/)(?:values(?:[-_.][^/]*)?|config(?:map)?(?:[-_.][^/]*)?)\.ya?ml$/i;

function stripHashCommentsPreserveQuotes(text) {
    return String(text || '').split(/\r?\n/).map((line) => {
        let quote = '';
        for (let i = 0; i < line.length; i++) {
            const ch = line[i];
            if (quote) {
                if (ch === '\\' && quote === '"') { i++; continue; }
                if (ch === quote) quote = '';
                continue;
            }
            if (ch === '"' || ch === "'") { quote = ch; continue; }
            if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
        }
        return line;
    }).join('\n');
}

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

function collectMissingRequiredAdditions(requiredAdditions, codeText, artText, artifactPath, afterSnap = null) {
    if (!Array.isArray(requiredAdditions) || !requiredAdditions.length) return [];
    const missing = [];
    const isCmdArtifact = CMD_ARTIFACT_PATH_RE.test(artifactPath);
    const isPureRunnerArtifact = PURE_RUNNER_ARTIFACT_PATH_RE.test(artifactPath);
    const isRunnerOnlyDeployYaml = isCmdArtifact && !isPureRunnerArtifact && /\.ya?ml$/i.test(artifactPath)
        && !CONFIG_VALUES_YAML_RE.test(artifactPath)
        && RUNNER_DIRECTIVE_YAML_RE.test(artText) && !SCHEMA_BEARING_YAML_RE.test(artText);
    const isLocaleJson = LOCALE_ARTIFACT_PATH_RE.test(artifactPath);
    const isContractFieldArtifact = CONTRACT_FIELD_ARTIFACT_RE.test(artifactPath) && !isPureRunnerArtifact && !isRunnerOnlyDeployYaml;
    const hasI18nInCode = /\b(?:i18n\.t|\$?t|translate|formatMessage)\s*\(/.test(codeText);
    let artNoComments = null;
    for (const req of requiredAdditions) {
        if (!req || !codeText.includes(req)) continue;
        if (req.startsWith('--')) {
            if (afterSnap && !afterSnap.requiredCliFlags?.has(req)) continue;
            if (!isCmdArtifact || !/(?:\b(?:CMD|ENTRYPOINT|command|args)\b|\brun\s*:)/i.test(artText)) continue;
            if (artNoComments === null) artNoComments = stripHashCommentsPreserveQuotes(artText);
            const flagRe = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(req)}(?![A-Za-z0-9_-])`);
            if (!flagRe.test(artNoComments)) missing.push(`missing:${req}`);
            continue;
        }
        if (ENV_KEY_TOKEN_RE.test(req) && isCmdArtifact && (req.includes('_') || codeReferencesEnvKey(codeText, req))) {
            if (!/\b(?:env|environment|ENV|ARG)\b/.test(artText)) continue;
            const envRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(req)}(?![A-Za-z0-9_$])`);
            if (!envRe.test(artText)) missing.push(`missing:${req}`);
            continue;
        }
        if (isLocaleJson) {
            if (!hasI18nInCode) continue;
            if (!artText.includes(`{${req}}`) && !artText.includes(`{{${req}}}`) && !artText.includes(`%{${req}}`)) {
                missing.push(`missing:${req}`);
            }
            continue;
        }
        if (!isContractFieldArtifact) continue;
        const tokRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(req)}(?![A-Za-z0-9_$])`);
        if (!tokRe.test(artText)) missing.push(`missing:${req}`);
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
        missing.push(`missing_col:${col}`);
    }
    return missing;
}

function collectStaleRemovedRoutes(removedRoutes, afterSnap, artText, artifactPath) {
    if (!Array.isArray(removedRoutes) || !removedRoutes.length) return [];
    const stale = [];
    const isConf = /\.conf$/i.test(artifactPath);
    const gwRoutes = isConf ? new Set(extractGatewayRoutes(artText).map((r) => r.norm)) : null;
    for (const rawRoute of removedRoutes) {
        const norm = normalizeRoutePath(rawRoute);
        if (!norm || afterSnap?.httpPaths?.has(norm)) continue;
        if (isConf) {
            if (gwRoutes.has(norm)) stale.push(`stale_route:${norm}`);
            continue;
        }
        const rawRe = new RegExp(`(?<![A-Za-z0-9_/-])${escapeRegExp(norm.replace(/:param/g, ''))}(?![A-Za-z0-9_-])`);
        if (norm.includes(':param')) {
            const pat = norm.split('/').map((seg) => (seg === ':param' ? '[^/\\s"\'`]+' : escapeRegExp(seg))).join('/');
            if (new RegExp(`["'\`\\s]${pat}(?:["'\`\\s:?]|$)`).test(artText)) stale.push(`stale_route:${norm}`);
        } else if (rawRe.test(artText)) {
            stale.push(`stale_route:${norm}`);
        }
    }
    return stale;
}

/** Deterministically verifies whether a removed flag/export, signature growth, or semantic contract delta is still stale in a runtime artifact on disk. */
export function recheckRuntimeArtifactDrift(rootDir, check) {
    const { file, artifactPath, tokens, signatureChanges, requiredAdditions, requiredSchemaCols, removedRoutes } = check ?? {};
    const hasTokens = Array.isArray(tokens) && tokens.length > 0;
    const hasSigChanges = Array.isArray(signatureChanges) && signatureChanges.length > 0;
    const hasReqAdd = Array.isArray(requiredAdditions) && requiredAdditions.length > 0;
    const hasSchemaCols = Array.isArray(requiredSchemaCols) && requiredSchemaCols.length > 0;
    const hasRemovedRoutes = Array.isArray(removedRoutes) && removedRoutes.length > 0;
    if (!file || !artifactPath || (!hasTokens && !hasSigChanges && !hasReqAdd && !hasSchemaCols && !hasRemovedRoutes)) return [];
    const codeText = readOracleFile(rootDir, file);
    const artText = readOracleFile(rootDir, artifactPath);
    if (codeText === null || artText === null) return null;
    const needsSnap = hasRemovedRoutes
        || (hasTokens && tokens.some((t) => typeof t === 'string' && /^[A-Z][A-Z0-9_]{2,}$/.test(t)))
        || (hasReqAdd && requiredAdditions.some((r) => typeof r === 'string' && r.startsWith('--')));
    const afterSnap = needsSnap ? extractCodeContractSnapshot(codeText, file, { rootDir }) : null;
    const stillBroken = hasTokens ? collectStaleTokenDrift(tokens, codeText, artText, afterSnap) : [];
    if (hasSigChanges) {
        stillBroken.push(...collectSignatureDrift(signatureChanges, {
            file, codeText, artText, codeLang: langForFile(file), artLang: langForFile(artifactPath),
        }));
    }
    if (hasReqAdd) {
        stillBroken.push(...collectMissingRequiredAdditions(requiredAdditions, codeText, artText, artifactPath, afterSnap));
    }
    if (hasSchemaCols) {
        stillBroken.push(...collectMissingSchemaCols(requiredSchemaCols, rootDir, codeText, artText, artifactPath, new Map()));
    }
    if (hasRemovedRoutes) {
        stillBroken.push(...collectStaleRemovedRoutes(removedRoutes, afterSnap, artText, artifactPath));
    }
    return stillBroken;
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
