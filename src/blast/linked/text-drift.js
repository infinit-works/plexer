/**
 * High-precision text/config/CLI/env/manifest contract drift detection across code, docs (`.rst`/`.md`),
 * and sibling manifests. Strictly enforces definition-vs-usage / producer-vs-consumer symmetry and strips
 * comments/docstrings before diffing so harmless edits, external tool flags, and doc-only edits produce
 * zero false alarms.
 */
import { readdirSync } from "node:fs";
import { basename, extname, join, posix } from "node:path";
import { readImportedFiles } from "../../graph/contract-facts.js";
import { readKnownFiles } from "../../graph/extract-cache.js";
import { openSqliteStore, prepareStmt } from "../../storage/sqlite-store.js";
import { langForFile, stripCommentsPreserveLines } from "../../util/code-text.js";
import { contextDirFor, isTestPath } from "../../util/paths.js";
import { escapeRegExp } from "../../util/spans.js";
import { readOracleFile } from "./recheck.js";

const DOC_EXT_RE = /\.(?:rst|mdx?|adoc)$/i;
const TEST_OR_FIXTURE_RE =
    /(?:^|\/)(?:tests?|__tests__|spec|testsuite|fixtures|__fixtures__|testdata|bench|benchmarks?)\//i;
const HISTORICAL_DOC_RE =
    /(?:^|\/)(?:CHANGES|CHANGELOG|HISTORY|NEWS|MIGRAT(?:ING|ION)[^/]*|UPGRAD(?:ING|E)[^/]*|RELEASE[-_]?NOTES|CODE_OF_CONDUCT|SECURITY|AUTHORS|CONTRIBUTORS|LICENSE)(?:\.[^/]*)?$/i;
const NON_CONTRACT_DOC_DIR_RE = /(?:^|\/)docs\/(?:changes|blog|news|changelog|releases?)\//i;

const KEY_RE = /^[A-Z][A-Z0-9_]{3,}$/;
const wordRe = (token) => new RegExp(`(?<![A-Za-z0-9_$-])${escapeRegExp(token)}(?![A-Za-z0-9_$-])`);

function isTestLikeFile(path) {
    return isTestPath(path) || TEST_OR_FIXTURE_RE.test(path);
}

function isContractDoc(path) {
    if (!DOC_EXT_RE.test(path)) return false;
    if (HISTORICAL_DOC_RE.test(path) || NON_CONTRACT_DOC_DIR_RE.test(path)) return false;
    if (TEST_OR_FIXTURE_RE.test(path)) return false;
    return true;
}

/** Strips comments AND Python triple-quoted docstrings while preserving line count. */
function stripCommentsAndDocstrings(path, text) {
    const lang = langForFile(path);
    let cleaned = lang ? stripCommentsPreserveLines(text, lang) : text;
    if (lang === "python") {
        // Blank triple-quoted docstrings/multiline strings that appear as standalone statements (docstrings).
        cleaned = cleaned.replace(
            /(^[ \t]*)(?:[rRuUfFbB]{0,2})("""[\s\S]*?"""|'''[\s\S]*?''')/gm,
            (m, indent, body) => {
                return indent + body.replace(/[^\n]/g, " ");
            },
        );
    }
    return cleaned;
}

/** Checks sibling `jsr.json` / `deno.json` when `package.json` removes an `"exports"` subpath. */
function extractDefinedConfigKeys(codeText) {
    const dictKeys = new Set();
    const attrKeys = new Set();
    const lines = codeText.split(/\r?\n/);
    for (const line of lines) {
        // Skip test-style inline dict overrides (e.g. `environ_overrides={'HTTP_HOST': ...}`).
        if (/\benviron_overrides\b/.test(line)) continue;
        // Dict entry on its own line: `"MY_SETTING": None,` or `'LOG_POLICY': 'always',`
        const dictM = /^\s*["']([A-Z][A-Z0-9_]{3,})["']\s*:\s*\S/.exec(line);
        if (dictM && dictM[1].includes("_")) dictKeys.add(dictM[1]);
        // Explicit descriptor: `ConfigAttribute('MY_NAME')`
        for (const m of line.matchAll(/\bConfigAttribute\s*\(\s*["']([A-Z][A-Z0-9_]{3,})["']/g)) {
            if (m[1].includes("_")) attrKeys.add(m[1]);
        }
    }
    return { dictKeys, attrKeys, all: new Set([...dictKeys, ...attrKeys]) };
}

/** Extracts ALL_CAPS config keys read via `config["KEY"]` / `config.get("KEY")` (ignoring deprecated blocks). */
function extractConsumedConfigKeys(codeText) {
    const keys = new Set();
    const lines = codeText.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        for (const m of line.matchAll(/\bconfig(?:\s*\[\s*|\s*\.\s*get\s*\(\s*)["']([A-Z][A-Z0-9_]{3,})["']/g)) {
            if (!m[1].includes("_")) continue;
            // Ignore assignments in tests/setup (`app.config["X"] = ...`) when looking for readers.
            const tail = line.slice(m.index + m[0].length);
            if (/^\s*\]\s*=(?!=)/.test(tail)) continue;
            keys.add(m[1]);
        }
    }
    return keys;
}

/** Extracts ALL_CAPS env vars written (`os.environ["K"] = ...`, `process.env.K = ...`, `os.Setenv`, `env::set_var`). */
function extractWrittenEnvKeys(codeText) {
    const keys = new Set();
    for (const m of codeText.matchAll(
        /\b(?:os\.environ|process\.env)\s*\[\s*["']([A-Z][A-Z0-9_]{3,})["']\s*\]\s*=(?!=)|\bprocess\.env\.([A-Z][A-Z0-9_]{3,})\s*=(?!=)|\b(?:os\.Setenv|env::set_var)\s*\(\s*["']([A-Z][A-Z0-9_]{3,})["']/g,
    )) {
        const key = m[1] || m[2] || m[3];
        if (key?.includes("_")) keys.add(key);
    }
    return keys;
}

/**
 * Extracts ALL_CAPS env vars actively read (`os.environ.get("K")`, `os.environ["K"]`, `process.env.K`, etc.),
 * excluding deletions (`del`, `.pop`, `delenv`), writes (`= ...`), and deprecation-only warning checks.
 */
function extractReadEnvKeys(codeText, { excludeDeprecated = false } = {}) {
    const keys = new Set();
    const lines = codeText.split(/\r?\n/);
    const readRe =
        /\b(?:os\.environ\s*\.\s*get\s*\(|os\.getenv\s*\(|os\.Getenv\s*\(|os\.LookupEnv\s*\(|env::var(?:_os)?\s*\(|(?:os\.environ|process\.env)\s*\[)\s*["']([A-Z][A-Z0-9_]{3,})["']|\bprocess\.env\.([A-Z][A-Z0-9_]{3,})\b|\b["']([A-Z][A-Z0-9_]{3,})["']\s+in\s+os\.environ\b/g;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/\b(?:del\s+os\.environ|delenv|\.pop\s*\()/.test(line)) continue;
        for (const m of line.matchAll(readRe)) {
            const key = m[1] || m[2] || m[3];
            if (!key?.includes("_")) continue;
            // Exclude write assignments like `os.environ["K"] = ...` or `process.env.K = ...`.
            const after = line.slice(m.index + m[0].length);
            if (/^\s*\]?\s*=(?!=)/.test(after)) continue;
            if (excludeDeprecated) {
                const nearby = lines.slice(Math.max(0, i - 1), Math.min(lines.length, i + 7)).join("\n");
                if (/DeprecationWarning|is deprecated/i.test(nearby)) continue;
            }
            keys.add(key);
        }
    }
    return keys;
}

/** Extracts CLI `envvar="KEY"` declarations (e.g. `@cli.option(..., envvar="APP_ENV")`). */
function extractCliEnvVarDecls(codeText) {
    const keys = new Set();
    for (const m of codeText.matchAll(/\benvvar\s*=\s*["']([A-Z][A-Z0-9_]{3,})["']/g)) {
        if (m[1].includes("_")) keys.add(m[1]);
    }
    return keys;
}

/**
 * Extracts CLI flags (`--foo-bar`) declared in actual CLI option definitions (`@cli.option`/`Option`,
 * `add_argument`, `.option`/`.requiredOption`, `.long`, `flag.*`),
 * NOT flags passed to subprocesses in CI workflows/Makefiles or mentioned in doc comments.
 */
function extractDeclaredCliFlags(codeText) {
    const flags = new Set();
    const callRe =
        /(?:@[\w.]*option|\b(?:[A-Za-z_]\w*\.)?Option|\badd_argument|\.(?:option|requiredOption)|\.long)\s*\(([^)]{1,600})\)/g;
    for (const m of codeText.matchAll(callRe)) {
        const body = m[1];
        for (const q of body.matchAll(/["']([^"'\n]{3,80})["']/g)) {
            for (const f of q[1].matchAll(/(?<![A-Za-z0-9_-])--([a-z][a-z0-9-]{2,32})(?![A-Za-z0-9_-])/g)) {
                flags.add(`--${f[1]}`);
            }
        }
    }
    return flags;
}

/** Finds line number of a doc reference to `token` (RST directive, RST/MD inline code, or role). */
function findDocTokenLine(docText, token) {
    const lines = docText.split(/\r?\n/);
    const esc = escapeRegExp(token);
    const re = new RegExp(
        `^\\s*\\.\\.\\s+(?:py:)?(?:data|envvar|option|attribute|setting)::\\s+${esc}(?![A-Za-z0-9_-])` +
            `|:(?:data|envvar|option|attr|const|setting):\`[^\`]*?(?<![A-Za-z0-9_-])${esc}(?![A-Za-z0-9_-])[^\`]*?\`` +
            `|\`\`[^\`]*?(?<![A-Za-z0-9_-])${esc}(?![A-Za-z0-9_-])[^\`]*?\`\`` +
            `|\`[^\`]*?(?<![A-Za-z0-9_-])${esc}(?![A-Za-z0-9_-])[^\`]*?\``,
    );
    for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes(token) && re.test(lines[i])) return i + 1;
    }
    return null;
}

/** Finds line number of a config key usage (`config["KEY"]`, `config.get("KEY")`, `"KEY": ...`, `ConfigAttribute("KEY")`). */
function findCodeConfigKeyLine(codeText, key, { defsOnly = false } = {}) {
    const lines = codeText.split(/\r?\n/);
    const esc = escapeRegExp(key);
    const defRe = new RegExp(`^\\s*["']${esc}["']\\s*:\\s*\\S|\\bConfigAttribute\\s*\\(\\s*["']${esc}["']`);
    const useRe = new RegExp(`\\bconfig(?:\\s*\\[\\s*|\\s*\\.\\s*get\\s*\\(\\s*)["']${esc}["']`);
    for (let i = 0; i < lines.length; i++) {
        if (!lines[i].includes(key)) continue;
        if (defRe.test(lines[i])) return i + 1;
        if (!defsOnly && useRe.test(lines[i])) {
            const nearby = lines.slice(Math.max(0, i - 1), Math.min(lines.length, i + 5)).join("\n");
            if (!/DeprecationWarning|is deprecated/i.test(nearby)) return i + 1;
        }
    }
    return null;
}

/** Finds line number of an env var read or write in a code file. */
function findCodeEnvKeyLine(codeText, key, mode) {
    const lines = codeText.split(/\r?\n/);
    const esc = escapeRegExp(key);
    const writeRe = new RegExp(
        `\\b(?:os\\.environ|process\\.env)\\s*\\[\\s*["']${esc}["']\\s*\\]\\s*=(?!=)|\\bprocess\\.env\\.${esc}\\s*=(?!=)|\\b(?:os\\.Setenv|env::set_var)\\s*\\(\\s*["']${esc}["']`,
    );
    const readRe = new RegExp(
        `\\b(?:os\\.environ\\s*\\.\\s*get\\s*\\(|os\\.getenv\\s*\\(|os\\.Getenv\\s*\\(|os\\.LookupEnv\\s*\\(|env::var(?:_os)?\\s*\\(|(?:os\\.environ|process\\.env)\\s*\\[)\\s*["']${esc}["']|\\bprocess\\.env\\.${esc}\\b|\\b["']${esc}["']\\s+in\\s+os\\.environ\\b`,
    );
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.includes(key)) continue;
        if (mode === "write") {
            if (writeRe.test(line)) return i + 1;
        } else {
            if (/\b(?:del\s+os\.environ|delenv|\.pop\s*\()/.test(line)) continue;
            const m = readRe.exec(line);
            if (!m) continue;
            const after = line.slice(m.index + m[0].length);
            if (/^\s*\]?\s*=(?!=)/.test(after)) continue;
            const nearby = lines.slice(Math.max(0, i - 1), Math.min(lines.length, i + 7)).join("\n");
            if (/DeprecationWarning|is deprecated/i.test(nearby)) continue;
            return i + 1;
        }
    }
    return null;
}

/** Checks sibling `jsr.json` / `deno.json` when `package.json` removes an `"exports"` subpath. */
function checkRemovedPackageExports(rootDir, file, beforeText, afterText) {
    if (basename(file) !== "package.json") return [];
    let beforePkg, afterPkg;
    try {
        beforePkg = JSON.parse(beforeText);
        afterPkg = JSON.parse(afterText);
    } catch {
        return [];
    }
    const oldExports = beforePkg?.exports,
        newExports = afterPkg?.exports;
    if (!oldExports || typeof oldExports !== "object" || !newExports || typeof newExports !== "object") return [];
    const newKeys = Object.keys(newExports);
    const removed = Object.keys(oldExports).filter((key) => {
        if (!key.startsWith("./") || key.includes("*") || Object.hasOwn(newExports, key)) return false;
        // Skip if a wildcard export in `afterPkg.exports` still covers it.
        return !newKeys.some(
            (k) => k.includes("*") && new RegExp(`^${escapeRegExp(k).replace(/\\\*/g, ".*")}$`).test(key),
        );
    });
    if (!removed.length) return [];
    const dir = posix.dirname(file);
    const findings = [];
    for (const sibling of ["jsr.json", "deno.json"]) {
        const rel = dir === "." ? sibling : posix.join(dir, sibling);
        const raw = readOracleFile(rootDir, rel);
        if (!raw) continue;
        let sibPkg;
        try {
            sibPkg = JSON.parse(raw);
        } catch {
            continue;
        }
        if (!sibPkg?.exports || typeof sibPkg.exports !== "object") continue;
        const lines = raw.split(/\r?\n/);
        for (const sub of removed) {
            if (!Object.hasOwn(sibPkg.exports, sub)) continue;
            const line = lines.findIndex((l) => l.includes(`"${sub}"`)) + 1 || 1;
            findings.push({ path: rel, line, ref: sub, text: `still uses ${sub}`, relation: "manifest_link" });
        }
    }
    return findings;
}

const SKIP_DOC_DIRS = new Set([
    ".git",
    "node_modules",
    "plexer",
    "dist",
    "build",
    "target",
    "vendor",
    ".venv",
    "venv",
    "__pycache__",
    ".tox",
    "htmlcov",
]);

/** Walks top-level and `docs/` directories up to depth 4 to find `.rst`/`.md`/`.mdx`/`.adoc` contract docs. */
function discoverDocFiles(rootDir, into, limit = 250) {
    const walk = (relDir, depth) => {
        if (into.size >= limit || depth > 4) return;
        const absDir = relDir ? join(rootDir, relDir) : rootDir;
        let entries;
        try {
            entries = readdirSync(absDir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const ent of entries) {
            if (into.size >= limit) return;
            const name = ent.name;
            if (name.startsWith(".") && name !== ".") continue;
            const rel = relDir ? `${relDir}/${name}` : name;
            if (ent.isDirectory()) {
                if (SKIP_DOC_DIRS.has(name)) continue;
                // From root, only descend into doc-bearing directories to keep scanning instant on huge repos.
                if (depth === 0 && !/^(?:docs?|documentation|guides?|man|manual)$/i.test(name)) continue;
                walk(rel, depth + 1);
            } else if (ent.isFile() && isContractDoc(rel)) {
                into.add(rel);
            }
        }
    };
    walk("", 0);
}

/** Returns known repo code & doc files from the SQLite index plus fast doc discovery. */
function repoFilesFor(rootDir, links) {
    const files = new Set((links ?? []).map((l) => l.path).filter(Boolean));
    try {
        const store = openSqliteStore(contextDirFor(rootDir), { create: false, readOnly: true });
        if (store) {
            const known = readKnownFiles(store);
            if (known) for (const p of known.keys()) files.add(p);
            const docRows = prepareStmt(store, "SELECT DISTINCT path FROM graph_nodes WHERE kind = 'doc'").all();
            for (const row of docRows) if (row?.path) files.add(row.path);
        }
    } catch {
        /* ignore */
    }
    const docs = new Set();
    discoverDocFiles(rootDir, docs);
    for (const d of docs) files.add(d);
    return [...files];
}

/** Extracts removed config keys, CLI flags, and env vars from stripped before/after code. */
function extractContractRemovals(beforeCode, afterCode) {
    const oldDefs = extractDefinedConfigKeys(beforeCode);
    const afterDefs = extractDefinedConfigKeys(afterCode);
    // Only flag removed config-dict keys when the dict itself still has entries in `afterCode` and only a targeted
    // subset of keys was removed (not when an entire config dict is moved or abstracted to `default_config: dict`).
    const removedDictKeys =
        afterDefs.dictKeys.size > 0 ? [...oldDefs.dictKeys].filter((k) => !wordRe(k).test(afterCode)) : [];
    const removedAttrKeys = [...oldDefs.attrKeys].filter((k) => !wordRe(k).test(afterCode));
    const removedDefConfigKeys = [
        ...new Set([...(removedDictKeys.length <= 4 ? removedDictKeys : []), ...removedAttrKeys]),
    ];
    const oldConsKeys = extractConsumedConfigKeys(beforeCode);
    const removedConsConfigKeys = [...oldConsKeys].filter((k) => !oldDefs.all.has(k) && !wordRe(k).test(afterCode));

    const oldFlags = extractDeclaredCliFlags(beforeCode);
    const removedCliFlags = [...oldFlags].filter((flag) => !wordRe(flag).test(afterCode));

    const oldWrittenEnv = extractWrittenEnvKeys(beforeCode);
    const oldCliEnv = extractCliEnvVarDecls(beforeCode);
    const removedEnvProducers = [...new Set([...oldWrittenEnv, ...oldCliEnv])].filter(
        (k) => KEY_RE.test(k) && !wordRe(k).test(afterCode),
    );
    const oldReadEnv = extractReadEnvKeys(beforeCode);
    const removedEnvConsumers = [...oldReadEnv].filter(
        (k) => !oldWrittenEnv.has(k) && !oldCliEnv.has(k) && KEY_RE.test(k) && !wordRe(k).test(afterCode),
    );

    const hasAny =
        removedDefConfigKeys.length > 0 ||
        removedConsConfigKeys.length > 0 ||
        removedCliFlags.length > 0 ||
        removedEnvProducers.length > 0 ||
        removedEnvConsumers.length > 0;
    if (!hasAny) return null;

    return {
        removedDefConfigKeys,
        removedConsConfigKeys,
        removedCliFlags,
        removedEnvProducers,
        removedEnvConsumers,
        oldWrittenEnv,
        oldCliEnv,
    };
}

/** Reports stale doc/code references for removed config definitions and sole config consumers. */
function collectConfigKeyDrift(ctx, { removedDefConfigKeys, removedConsConfigKeys }, push) {
    const { docFiles, sameLangProd, readText, readCode, hasMissingRelativeImport } = ctx;
    for (const key of removedDefConfigKeys.slice(0, 8)) {
        if (sameLangProd.some((p) => readCode(p).includes(key) && extractDefinedConfigKeys(readCode(p)).all.has(key)))
            continue;
        for (const doc of docFiles) {
            const raw = readText(doc);
            if (raw.includes(key)) push(doc, findDocTokenLine(raw, key), key, `still uses ${key}`, "doc_link");
        }
        for (const peer of sameLangProd) {
            const code = readCode(peer);
            if (code.includes(key)) push(peer, findCodeConfigKeyLine(code, key), key, `still uses ${key}`, "code_link");
        }
    }
    if (hasMissingRelativeImport) return;
    for (const key of removedConsConfigKeys.slice(0, 8)) {
        const definers = sameLangProd.filter(
            (p) => readCode(p).includes(key) && extractDefinedConfigKeys(readCode(p)).all.has(key),
        );
        if (!definers.length) continue;
        const otherConsumers = sameLangProd.filter(
            (p) => readCode(p).includes(key) && extractConsumedConfigKeys(readCode(p)).has(key),
        );
        if (otherConsumers.length) continue;
        for (const defFile of definers) {
            push(
                defFile,
                findCodeConfigKeyLine(readCode(defFile), key, { defsOnly: true }),
                key,
                `still uses ${key}`,
                "code_link",
            );
        }
        for (const doc of docFiles) {
            const raw = readText(doc);
            if (raw.includes(key)) push(doc, findDocTokenLine(raw, key), key, `still uses ${key}`, "doc_link");
        }
    }
}

/** Reports stale doc references for removed declared CLI option flags. */
function collectCliFlagDrift({ docFiles, sameLangProd, readText, readCode }, removedCliFlags, push) {
    for (const flag of removedCliFlags.slice(0, 8)) {
        if (sameLangProd.some((p) => readCode(p).includes(flag) && extractDeclaredCliFlags(readCode(p)).has(flag)))
            continue;
        for (const doc of docFiles) {
            const raw = readText(doc);
            if (raw.includes(flag)) push(doc, findDocTokenLine(raw, flag), flag, `still uses ${flag}`, "doc_link");
        }
    }
}

/** Reports stale code/doc references for removed env-var producers and sole consumers. */
function collectEnvVarDrift(ctx, { removedEnvProducers, removedEnvConsumers, oldWrittenEnv, oldCliEnv }, push) {
    const { docFiles, sameLangProd, readText, readCode, hasMissingRelativeImport } = ctx;
    for (const key of removedEnvProducers.slice(0, 8)) {
        const stillProduced = sameLangProd.some((p) => {
            const c = readCode(p);
            return c.includes(key) && (extractWrittenEnvKeys(c).has(key) || extractCliEnvVarDecls(c).has(key));
        });
        if (stillProduced) continue;
        const activeReaders = sameLangProd.filter((p) => {
            const code = readCode(p);
            return code.includes(key) && extractReadEnvKeys(code, { excludeDeprecated: true }).has(key);
        });
        const docHits = [];
        for (const doc of docFiles) {
            const raw = readText(doc);
            if (!raw.includes(key)) continue;
            const line = findDocTokenLine(raw, key);
            if (line) docHits.push([doc, line]);
        }
        // Only flag code readers when the env var is internal (not a user-facing documented/CLI env var).
        if (oldWrittenEnv.has(key) && !oldCliEnv.has(key) && !docHits.length) {
            for (const reader of activeReaders) {
                push(reader, findCodeEnvKeyLine(readCode(reader), key, "read"), key, `still uses ${key}`, "code_link");
            }
        }
        // Flag docs when no non-deprecated prod consumer remains OR it was a CLI envvar / documented env var.
        if (!activeReaders.length || oldCliEnv.has(key) || oldWrittenEnv.has(key)) {
            for (const [doc, line] of docHits) {
                push(doc, line, key, `still uses ${key}`, "doc_link");
            }
        }
    }
    if (hasMissingRelativeImport) return;
    for (const key of removedEnvConsumers.slice(0, 8)) {
        const producers = sameLangProd.filter(
            (p) => readCode(p).includes(key) && extractWrittenEnvKeys(readCode(p)).has(key),
        );
        if (!producers.length) continue;
        const otherReaders = sameLangProd.filter(
            (p) => readCode(p).includes(key) && extractReadEnvKeys(readCode(p), { excludeDeprecated: true }).has(key),
        );
        if (otherReaders.length) continue;
        for (const prod of producers) {
            push(prod, findCodeEnvKeyLine(readCode(prod), key, "write"), key, `still uses ${key}`, "code_link");
        }
    }
}

/** True when a large file split/extraction deleted a major chunk of code, making sole-consumer removal unsound. */
function isMajorFileSplit(beforeCode, afterCode) {
    const beforeLines = beforeCode.split(/\r?\n/).filter((l) => l.trim()).length;
    const afterLines = afterCode.split(/\r?\n/).filter((l) => l.trim()).length;
    return beforeLines - afterLines >= 150 && afterLines < beforeLines * 0.65;
}

/**
 * Finds stale doc/code/manifest references caused by high-precision contract removals:
 * 1. Removed ALL_CAPS config key definition -> docs & code consumers (and sole-consumer removal -> dead definition/docs)
 * 2. Removed declared CLI option flag -> docs
 * 3. Removed env-var producer -> active code consumers & docs (and sole-consumer removal -> dead producer)
 * 4. Removed `package.json` export subpath -> sibling `jsr.json` / `deno.json`
 */
export function findTextContractDrift(rootDir, { file, beforeText, afterText, links = [], editedFiles = [] }) {
    if (!rootDir || !file || !beforeText || !afterText || beforeText === afterText) return [];
    if (basename(file) === "package.json") {
        return checkRemovedPackageExports(rootDir, file, beforeText, afterText);
    }
    const lang = langForFile(file);
    if (!lang || isTestLikeFile(file)) return [];

    const beforeCode = stripCommentsAndDocstrings(file, beforeText);
    const afterCode = stripCommentsAndDocstrings(file, afterText);
    if (beforeCode === afterCode) return [];

    const removals = extractContractRemovals(beforeCode, afterCode);
    if (!removals) return [];

    const allFiles = repoFilesFor(rootDir, links);
    const ext = extname(file);
    const skipSet = new Set([file, ...editedFiles]);
    const textCache = new Map();
    const readText = (p) => {
        if (!textCache.has(p)) textCache.set(p, readOracleFile(rootDir, p) ?? "");
        return textCache.get(p);
    };
    const codeCache = new Map();
    const readCode = (p) => {
        if (!codeCache.has(p)) codeCache.set(p, stripCommentsAndDocstrings(p, readText(p)));
        return codeCache.get(p);
    };
    const skipSoleConsumer =
        (removals.removedConsConfigKeys.length > 0 || removals.removedEnvConsumers.length > 0) &&
        (isMajorFileSplit(beforeCode, afterCode) ||
            (!readImportedFiles(rootDir, file, beforeText).missing &&
                readImportedFiles(rootDir, file, afterText).missing));
    const ctx = {
        docFiles: allFiles.filter((p) => !skipSet.has(p) && isContractDoc(p)),
        sameLangProd: allFiles.filter((p) => !skipSet.has(p) && extname(p) === ext && !isTestLikeFile(p)),
        hasMissingRelativeImport: skipSoleConsumer,
        readText,
        readCode,
    };

    const findings = [];
    const seen = new Set();
    const push = (path, line, ref, text, relation) => {
        if (!line) return;
        const k = `${path}:${line}:${ref}`;
        if (seen.has(k)) return;
        seen.add(k);
        findings.push({ path, line, ref, text, relation });
    };

    collectConfigKeyDrift(ctx, removals, push);
    collectCliFlagDrift(ctx, removals.removedCliFlags, push);
    collectEnvVarDrift(ctx, removals, push);
    return findings;
}
