/**
 * High-precision, zero-false-positive graph-powered health detectors (`src/health/detectors.js`).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { lruMapSet } from "../util/fs.js";
import { parseNodeSpan } from "../util/spans.js";
import { readHealthCasEntry, writeHealthCasEntry } from "./health-cas.js";
import { classifyZone, dedupeAndSortFindings, normPath } from "./store.js";

const JS_TS_EXT_RE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i;
const PY_EXT_RE = /\.pyi?$/i;
const LUAU_EXT_RE = /\.luau?$/i;
const FLOATING_PROMISE_EXT_RE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx|py)$/i;
const TYPE_DECL_EXT_RE = /\.d\.(?:ts|mts|cts|luau)$/i;
const PROD_CODE_EXT_RE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx|py|rb|php|go|rs|java|kt|cs|swift|luau|lua)$/i;
const DOC_PATH_RE = /(?:^|\/)docs\/|\.(?:md|mdx|txt|rst|adoc|svg|lock|map)$/i;

const ENV_TEMPLATE_NAMES = Object.freeze([".env.example", ".env.template", ".env.sample"]);
const AMBIGUOUS_ASYNC_NAMES = new Set([
    "run",
    "get",
    "set",
    "main",
    "init",
    "start",
    "close",
    "stop",
    "end",
    "on",
    "off",
    "emit",
]);
const CALL_KEYWORDS = new Set([
    "if",
    "for",
    "while",
    "switch",
    "catch",
    "with",
    "return",
    "await",
    "yield",
    "void",
    "typeof",
    "delete",
    "throw",
    "new",
    "function",
    "async",
    "class",
    "import",
    "export",
    "def",
    "elif",
    "assert",
    "print",
    "super",
    "require",
    "Promise",
    "setTimeout",
    "setImmediate",
    "queueMicrotask",
    "setInterval",
    "clearTimeout",
    "clearInterval",
]);
const BUILTIN_SYNC_OBJECTS = new Set([
    "Math",
    "JSON",
    "Object",
    "Array",
    "Number",
    "String",
    "Boolean",
    "Date",
    "RegExp",
    "Map",
    "Set",
    "WeakMap",
    "WeakSet",
    "console",
    "process",
    "Buffer",
    "path",
    "posix",
    "assert",
    "fs",
    "os",
    "Reflect",
    "Symbol",
    "Error",
    "Promise",
    "Intl",
    "URL",
    "crypto",
    "util",
    "performance",
    "document",
    "window",
    "globalThis",
    "localStorage",
    "sessionStorage",
    "history",
    "location",
    "re",
    "sys",
    "json",
    "math",
    "time",
    "logging",
    "itertools",
    "collections",
    "functools",
    "typing",
    "pytest",
]);
const COMMON_SYNC_METHODS = new Set([
    "then",
    "catch",
    "finally",
    "on",
    "once",
    "off",
    "emit",
    "addEventListener",
    "removeEventListener",
    "push",
    "pop",
    "shift",
    "unshift",
    "map",
    "filter",
    "forEach",
    "reduce",
    "some",
    "every",
    "find",
    "findIndex",
    "sort",
    "slice",
    "splice",
    "join",
    "split",
    "replace",
    "replaceAll",
    "test",
    "exec",
    "match",
    "matchAll",
    "add",
    "delete",
    "has",
    "clear",
    "keys",
    "values",
    "entries",
    "log",
    "warn",
    "error",
    "info",
    "debug",
    "trace",
    "trim",
    "toLowerCase",
    "toUpperCase",
    "startsWith",
    "endsWith",
    "includes",
    "indexOf",
    "append",
    "extend",
]);
const STANDARD_ENV_VARS = new Set([
    "NODE_ENV",
    "PATH",
    "HOME",
    "USER",
    "SHELL",
    "PWD",
    "TERM",
    "TZ",
    "LANG",
    "LC_ALL",
    "CI",
    "PORT",
    "HOST",
    "DEBUG",
    "TMPDIR",
    "TEMP",
    "TMP",
    "XDG_CACHE_HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "NO_COLOR",
    "FORCE_COLOR",
    "GITHUB_ACTIONS",
    "GITHUB_SHA",
    "GITHUB_REF",
    "NODE_OPTIONS",
    "NODE_TEST_CONTEXT",
]);
const REGEX_PRECEDING_KEYWORDS = new Set([
    "return",
    "case",
    "throw",
    "typeof",
    "void",
    "delete",
    "in",
    "of",
    "instanceof",
    "new",
    "yield",
    "await",
    "else",
    "do",
]);

const SECRET_IGNORE_LINE_RE = /example|dummy|placeholder|fake|sample|test_key|xxxx|redact/i;
const SECRET_PATTERNS = Object.freeze([
    { label: "GitHub classic token", prefix: "ghp_...", re: /(?<![A-Za-z0-9_])ghp_[A-Za-z0-9]{30,}(?![A-Za-z0-9_])/ },
    {
        label: "GitHub fine-grained token",
        prefix: "github_pat_...",
        re: /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{30,}(?![A-Za-z0-9_])/,
    },
    {
        label: "API secret key",
        prefix: "sk-...",
        re: /(?<![A-Za-z0-9_-])sk-(?:live|proj|ant)-[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-])/,
    },
    { label: "AWS access key ID", prefix: "AKIA...", re: /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/ },
    { label: "private key header", prefix: "PRIVATE KEY", re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
]);

const TEST_ONLY_RE = /(?<![.\w$])((?:describe|it|test|suite|context)\.only)\s*\(/;
const TEST_SKIP_RE = /\b((?:describe|it|test|suite)\.skip)\s*\(|\b(x(?:it|describe|test))\s*\(|(@pytest\.mark\.skip)\b/;
const TEST_SETTIMEOUT_RE = /\bsetTimeout\s*\(([^,]+),\s*(\d+)\s*\)/g;
const TEST_PY_SLEEP_RE = /\btime\.sleep\s*\(\s*(\d+(?:\.\d+)?)\s*\)/g;
const TEST_LUAU_WAIT_RE = /\btask\.wait\s*\(\s*(\d+(?:\.\d+)?)\s*\)/g;
const TAUTOLOGICAL_ASSERT_OK_RE = /\bassert\.ok\s*\(\s*true\s*(?:,|\))/;
const TAUTOLOGICAL_EXPECT_RE = /\bexpect\s*\(\s*true\s*\)\.toBe\s*\(\s*true\s*\)/;
const TAUTOLOGICAL_PY_ASSERT_RE = /^\s*assert\s+True(?:\s*$|\s*,)/;
const ASSERT_EQ_START_RE = /\bassert\.(?:strictEqual|equal|deepEqual|deepStrictEqual)\s*\(/g;
const ASSERT_EQ_SAME_RE =
    /^assert\.(?:strictEqual|equal|deepEqual|deepStrictEqual)\s*\(\s*([A-Za-z0-9_'"`]+)\s*,\s*\1\s*(?:,|\))/;

const SHELL_EXEC_START_RE =
    /(?:(?<![.\w$])exec(?:Sync)?|\b(?:child_process|childProcess|cp|shell)\s*\.\s*exec(?:Sync)?|\b[A-Za-z_$][\w$]*\.execSync)\s*\(/g;
const SQL_CALL_START_RE = /\.(?:query|exec|execute|prepare)\s*\(/g;
const SQL_VERB_RE = /\b(?:SELECT|INSERT|UPDATE|DELETE|DROP|ALTER)\b/i;
const PY_SHELL_SINK_RE = /\b(?:os\.system|subprocess\.(?:run|Popen|call|check_output|check_call))\s*\(/g;
const CONCAT_SHELL_ARG_RE = /^\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')\s*\+/;
const CONCAT_SQL_ARG_RE = /^\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')\s*\+/;

const ENV_REF_TRIGGER_RE = /\b(?:process\.env(?:\.|\[)|os\.(?:environ\.get|getenv)\s*\(|os\.environ\s*\[)/g;
const ENV_EXTRACTORS = Object.freeze([
    /^process\.env\.([A-Z][A-Z0-9_]{2,})\b/,
    /^process\.env\[\s*['"]([A-Z][A-Z0-9_]{2,})['"]\s*\]/,
    /^os\.(?:environ\.get|getenv)\s*\(\s*['"]([A-Z][A-Z0-9_]{2,})['"]/,
    /^os\.environ\s*\[\s*['"]([A-Z][A-Z0-9_]{2,})['"]\s*\]/,
]);

const ASYNC_DECL_LINE_RES = Object.freeze([
    /^\s*(?:export\s+(?:default\s+)?)?async\s+function\b/,
    /^\s*async\s+def\b/,
    /^\s*(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*async\b/,
    /^\s*(?:(?:public|private|protected|static|readonly|override)\s+)*async\s+[A-Za-z_$][\w$]*\s*(?:<[^>]*>)?\s*\(/,
    /\basync\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
]);

const makeFinding = (rule, category, severity, file, line, symbol, message, endLine = line) => ({
    rule,
    category,
    severity,
    file,
    line,
    endLine,
    symbol,
    message,
});

const detectLang = (relPath) =>
    JS_TS_EXT_RE.test(relPath) ? "js" : PY_EXT_RE.test(relPath) ? "py" : LUAU_EXT_RE.test(relPath) ? "luau" : "other";

function normalizeFileContentsMap(fileContents) {
    const out = new Map();
    if (!fileContents) return out;
    const entries = fileContents instanceof Map ? fileContents.entries() : Object.entries(fileContents);
    for (const [k, v] of entries) if (typeof v === "string") out.set(normPath(k), v);
    return out;
}

function normalizeTouchedLines(touchedLines) {
    if (!touchedLines) return null;
    if (touchedLines instanceof Set) return touchedLines.size > 0 ? touchedLines : null;
    if (!Array.isArray(touchedLines)) return null;
    const s = new Set(touchedLines.map(Number).filter((n) => Number.isFinite(n) && n >= 1));
    return s.size > 0 ? s : null;
}

function resolveTouchedScope(touchedLinesByFile, relPath) {
    if (!touchedLinesByFile) return { skip: false, touchedLines: null };
    const isMap = touchedLinesByFile instanceof Map;
    if ((isMap ? touchedLinesByFile.size : Object.keys(touchedLinesByFile).length) === 0)
        return { skip: true, touchedLines: null };
    const p = normPath(relPath);
    if (!(isMap ? touchedLinesByFile.has(p) : Object.hasOwn(touchedLinesByFile, p)))
        return { skip: true, touchedLines: null };
    const raw = isMap ? touchedLinesByFile.get(p) : touchedLinesByFile[p];
    if (raw == null) return { skip: false, touchedLines: null };
    const set = normalizeTouchedLines(raw);
    return set ? { skip: false, touchedLines: set } : { skip: true, touchedLines: null };
}

/**
 * Single-pass O(N) source masker preserving exact line and column offsets.
 * `noComments` masks comments only; `codeOnly` also masks string/template/regex interiors.
 */
const CODE_MASK_CACHE = new Map();
const CODE_MASK_CACHE_MAX = 512;

function isIdentContCode(c) {
    return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36;
}

function applyRangesToText(content, ranges) {
    if (ranges.length === 0) return content;
    const len = content.length;
    const parts = [];
    let pos = 0;
    for (let r = 0; r < ranges.length; r += 2) {
        const s = ranges[r],
            e = ranges[r + 1];
        if (s > pos) parts.push(content.slice(pos, s));
        let segStart = s;
        for (let i = s; i < e; i++) {
            const c = content.charCodeAt(i);
            if (c === 10 || c === 13) {
                if (i > segStart) parts.push(" ".repeat(i - segStart));
                parts.push(content[i]);
                segStart = i + 1;
            }
        }
        if (e > segStart) parts.push(" ".repeat(e - segStart));
        pos = e;
    }
    if (pos < len) parts.push(content.slice(pos));
    return parts.join("");
}

function scanPyMask(content, pushBoth, pushCode) {
    const len = content.length;
    let i = 0;
    while (i < len) {
        const c = content.charCodeAt(i);
        if (c === 35) {
            const s = i;
            while (i < len && content.charCodeAt(i) !== 10) i++;
            pushBoth(s, i);
            continue;
        }
        if (c === 39 || c === 34) {
            if (content.charCodeAt(i + 1) === c && content.charCodeAt(i + 2) === c) {
                i += 3;
                const s = i;
                while (i < len) {
                    const cc = content.charCodeAt(i);
                    if (cc === 92 && i + 1 < len) {
                        i += 2;
                        continue;
                    }
                    if (cc === c && content.charCodeAt(i + 1) === c && content.charCodeAt(i + 2) === c) {
                        pushCode(s, i);
                        i += 3;
                        break;
                    }
                    i++;
                }
                if (i >= len) pushCode(s, len);
            } else {
                const s = i + 1;
                i++;
                while (i < len) {
                    const cc = content.charCodeAt(i);
                    if (cc === 92 && i + 1 < len) {
                        i += 2;
                        continue;
                    }
                    if (cc === c) {
                        pushCode(s, i);
                        i++;
                        break;
                    }
                    if (cc === 10) {
                        pushCode(s, i);
                        break;
                    }
                    i++;
                }
                if (i >= len) pushCode(s, len);
            }
            continue;
        }
        i++;
    }
}

function matchLuauLongOpen(content, idx) {
    if (content.charCodeAt(idx) !== 91) return null;
    let k = idx + 1;
    while (k < content.length && content.charCodeAt(k) === 61) k++;
    if (content.charCodeAt(k) !== 91) return null;
    return { contentStart: k + 1, closer: `]${"=".repeat(k - (idx + 1))}]` };
}

function scanLuauBacktickTail(content, st) {
    const len = content.length;
    const s = st.i;
    while (st.i < len) {
        const cc = content.charCodeAt(st.i);
        if (cc === 92 && st.i + 1 < len) {
            st.i += 2;
            continue;
        }
        if (cc === 96) {
            if (st.i > s) st.pushCode(s, st.i);
            st.i++;
            return;
        }
        if (cc === 123) {
            if (st.i > s) st.pushCode(s, st.i);
            st.i++;
            st.interpBraceStack.push(0);
            return;
        }
        st.i++;
    }
    if (len > s) st.pushCode(s, len);
}

function scanLuauMask(content, pushBoth, pushCode) {
    const len = content.length;
    const st = { i: 0, interpBraceStack: [], pushCode };
    while (st.i < len) {
        const c = content.charCodeAt(st.i);
        if (c === 45 && content.charCodeAt(st.i + 1) === 45) {
            const s = st.i;
            const longOpen = matchLuauLongOpen(content, st.i + 2);
            if (longOpen) {
                const endIdx = content.indexOf(longOpen.closer, longOpen.contentStart);
                const stop = endIdx >= 0 ? endIdx + longOpen.closer.length : len;
                pushBoth(s, stop);
                st.i = stop;
                continue;
            }
            while (st.i < len && content.charCodeAt(st.i) !== 10) st.i++;
            pushBoth(s, st.i);
            continue;
        }
        if (c === 91) {
            const longOpen = matchLuauLongOpen(content, st.i);
            if (longOpen) {
                const endIdx = content.indexOf(longOpen.closer, longOpen.contentStart);
                const innerEnd = endIdx >= 0 ? endIdx : len;
                if (innerEnd > longOpen.contentStart) pushCode(longOpen.contentStart, innerEnd);
                st.i = endIdx >= 0 ? endIdx + longOpen.closer.length : len;
                continue;
            }
        }
        if (c === 123 && st.interpBraceStack.length > 0) {
            st.interpBraceStack[st.interpBraceStack.length - 1]++;
            st.i++;
            continue;
        }
        if (c === 125 && st.interpBraceStack.length > 0) {
            if (st.interpBraceStack[st.interpBraceStack.length - 1] === 0) {
                st.interpBraceStack.pop();
                st.i++;
                scanLuauBacktickTail(content, st);
                continue;
            }
            st.interpBraceStack[st.interpBraceStack.length - 1]--;
            st.i++;
            continue;
        }
        if (c === 96) {
            st.i++;
            scanLuauBacktickTail(content, st);
            continue;
        }
        if (c === 39 || c === 34) {
            const s = st.i + 1;
            st.i++;
            while (st.i < len) {
                const cc = content.charCodeAt(st.i);
                if (cc === 92 && st.i + 1 < len) {
                    st.i += 2;
                    continue;
                }
                if (cc === c) {
                    pushCode(s, st.i);
                    st.i++;
                    break;
                }
                if (cc === 10) {
                    pushCode(s, st.i);
                    break;
                }
                st.i++;
            }
            if (st.i >= len) pushCode(s, len);
            continue;
        }
        st.i++;
    }
}

export function buildLuauCodeMask(content) {
    return buildCodeMask(String(content ?? ""), "luau");
}

function scanJsTemplateTail(content, st) {
    const len = content.length;
    const s = st.i;
    while (st.i < len) {
        const c = content.charCodeAt(st.i);
        if (c === 92 && st.i + 1 < len) {
            st.i += 2;
            continue;
        }
        if (c === 96) {
            if (st.i > s) st.codeRanges.push(s, st.i);
            st.i++;
            st.canStartRegex = false;
            return;
        }
        if (c === 36 && content.charCodeAt(st.i + 1) === 123) {
            if (st.i > s) st.codeRanges.push(s, st.i);
            st.i += 2;
            st.templateBraceStack.push(0);
            st.canStartRegex = true;
            return;
        }
        st.i++;
    }
    if (len > s) st.codeRanges.push(s, len);
}

function scanJsQuotedString(content, quoteCode, st) {
    const len = content.length;
    const s = st.i + 1;
    st.i++;
    while (st.i < len) {
        const cc = content.charCodeAt(st.i);
        if (cc === 92 && st.i + 1 < len) {
            st.i += 2;
            continue;
        }
        if (cc === quoteCode) {
            if (st.i > s) st.codeRanges.push(s, st.i);
            st.i++;
            st.canStartRegex = false;
            return;
        }
        if (cc === 10) {
            if (st.i > s) st.codeRanges.push(s, st.i);
            st.canStartRegex = false;
            return;
        }
        st.i++;
    }
    if (len > s) st.codeRanges.push(s, len);
    st.canStartRegex = false;
}

function scanJsRegex(content, st) {
    const len = content.length;
    let j = st.i + 1,
        inClass = false,
        closed = false;
    while (j < len) {
        const cj = content.charCodeAt(j);
        if (cj === 10 || cj === 13) break;
        if (cj === 92 && j + 1 < len && content.charCodeAt(j + 1) !== 10) {
            j += 2;
            continue;
        }
        if (cj === 91) inClass = true;
        else if (cj === 93 && inClass) inClass = false;
        else if (cj === 47 && !inClass) {
            closed = true;
            break;
        }
        j++;
    }
    if (!closed || j <= st.i + 1) return false;
    st.codeRanges.push(st.i + 1, j);
    let endFlags = j + 1;
    while (endFlags < len) {
        const cf = content.charCodeAt(endFlags);
        if ((cf >= 65 && cf <= 90) || (cf >= 97 && cf <= 122)) endFlags++;
        else break;
    }
    st.regexRanges.push([st.i, endFlags]);
    st.i = endFlags;
    st.canStartRegex = false;
    return true;
}

function scanJsSlash(content, lang, st) {
    const next = content.charCodeAt(st.i + 1);
    if (next === 47) {
        const s = st.i;
        while (st.i < content.length && content.charCodeAt(st.i) !== 10) st.i++;
        if (st.i > s) {
            st.bothRanges.push(s, st.i);
            st.codeRanges.push(s, st.i);
        }
        return true;
    }
    if (next === 42) {
        const s = st.i;
        const endIdx = content.indexOf("*/", st.i + 2);
        st.i = endIdx >= 0 ? endIdx + 2 : content.length;
        if (st.i > s) {
            st.bothRanges.push(s, st.i);
            st.codeRanges.push(s, st.i);
        }
        return true;
    }
    return lang === "js" && st.canStartRegex && scanJsRegex(content, st);
}

function scanJsBrace(content, c, st) {
    const stack = st.templateBraceStack;
    if (c === 123) {
        if (stack.length > 0) stack[stack.length - 1]++;
        st.canStartRegex = true;
        st.i++;
        return;
    }
    if (stack.length > 0) {
        if (stack[stack.length - 1] === 0) {
            stack.pop();
            st.i++;
            scanJsTemplateTail(content, st);
            return;
        }
        stack[stack.length - 1]--;
    }
    st.canStartRegex = true;
    st.i++;
}

function scanJsWordOrNumber(content, c, st) {
    const len = content.length;
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36) {
        const start = st.i;
        st.i++;
        while (st.i < len && isIdentContCode(content.charCodeAt(st.i))) st.i++;
        st.canStartRegex = REGEX_PRECEDING_KEYWORDS.has(content.slice(start, st.i));
        return true;
    }
    if (c < 48 || c > 57) return false;
    st.i++;
    while (st.i < len) {
        const cn = content.charCodeAt(st.i);
        if (isIdentContCode(cn) || cn === 46) st.i++;
        else break;
    }
    st.canStartRegex = false;
    return true;
}

function scanJsLikeMask(content, lang, st) {
    const len = content.length;
    while (st.i < len) {
        const c = content.charCodeAt(st.i);
        if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11) {
            st.i++;
            continue;
        }
        if (c === 47 && scanJsSlash(content, lang, st)) continue;
        if (c === 39 || c === 34) {
            scanJsQuotedString(content, c, st);
            continue;
        }
        if (c === 96) {
            st.i++;
            scanJsTemplateTail(content, st);
            continue;
        }
        if (c === 123 || c === 125) {
            scanJsBrace(content, c, st);
            continue;
        }
        if (scanJsWordOrNumber(content, c, st)) continue;
        if ((c === 43 || c === 45) && content.charCodeAt(st.i + 1) === c) {
            st.i += 2;
            continue;
        }
        st.canStartRegex = c !== 41 && c !== 93;
        st.i++;
    }
}

function buildCodeMaskUncached(content, lang) {
    const bothRanges = [];
    const codeRanges = [];
    const regexRanges = [];
    const pushBoth = (s, e) => {
        if (e > s) {
            bothRanges.push(s, e);
            codeRanges.push(s, e);
        }
    };
    const pushCode = (s, e) => {
        if (e > s) codeRanges.push(s, e);
    };

    if (lang === "py") scanPyMask(content, pushBoth, pushCode);
    else if (lang === "luau") scanLuauMask(content, pushBoth, pushCode);
    else
        scanJsLikeMask(content, lang, {
            i: 0,
            canStartRegex: true,
            templateBraceStack: [],
            bothRanges,
            codeRanges,
            regexRanges,
        });

    return {
        noComments: applyRangesToText(content, bothRanges),
        codeOnly: applyRangesToText(content, codeRanges),
        regexRanges,
    };
}

function buildCodeMask(content, lang) {
    if (content.length > 512 * 1024) return buildCodeMaskUncached(content, lang);
    const key = `${lang}\0${content.length}\0${createHash("sha1").update(content).digest("base64url").slice(0, 16)}`;
    const hit = CODE_MASK_CACHE.get(key);
    if (hit) return hit;
    const built = buildCodeMaskUncached(content, lang);
    if (CODE_MASK_CACHE.size >= CODE_MASK_CACHE_MAX) {
        const oldest = CODE_MASK_CACHE.keys().next().value;
        if (oldest !== undefined) CODE_MASK_CACHE.delete(oldest);
    }
    CODE_MASK_CACHE.set(key, built);
    return built;
}

function computeLineStarts(text) {
    const starts = [0];
    for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
    return starts;
}

function isInsideRegexRange(regexRanges, start, end) {
    for (const [rs, re] of regexRanges) {
        if (start >= rs && end <= re) return true;
        if (rs > end) break;
    }
    return false;
}

function resolveRelativeImport(fromFile, spec, knownFiles) {
    if (!spec || typeof spec !== "string" || !spec.startsWith(".")) return null;
    const base = normPath(posix.normalize(posix.join(posix.dirname(fromFile), spec)));
    const candidates = [base];
    const noJs = base.replace(/\.[cm]?js$/i, "");
    if (noJs !== base) candidates.push(`${noJs}.ts`, `${noJs}.tsx`, `${noJs}.mts`, `${noJs}.cts`, `${noJs}.jsx`);
    for (const ext of [".js", ".ts", ".mjs", ".cjs", ".jsx", ".tsx", ".py"]) candidates.push(`${base}${ext}`);
    for (const idx of ["/index.js", "/index.ts", "/index.mjs", "/index.tsx", "/__init__.py"])
        candidates.push(`${base}${idx}`);
    return candidates.find((c) => knownFiles.has(c)) ?? null;
}

function resolvePythonImport(fromFile, modSpec, knownFiles) {
    if (!modSpec) return null;
    const dots = /^\.+/.exec(modSpec)?.[0]?.length ?? 0;
    const tail = modSpec.slice(dots).replace(/\./g, "/");
    const candidates = [];
    if (dots > 0) {
        let dir = posix.dirname(fromFile);
        for (let d = 1; d < dots; d++) dir = posix.dirname(dir);
        const rel = tail ? normPath(posix.join(dir, tail)) : normPath(dir);
        candidates.push(`${rel}.py`, `${rel}/__init__.py`);
    } else if (tail) {
        candidates.push(`${tail}.py`, `${tail}/__init__.py`);
        const dir = posix.dirname(fromFile);
        if (dir && dir !== ".") {
            const rel = normPath(posix.join(dir, tail));
            candidates.push(`${rel}.py`, `${rel}/__init__.py`);
        }
    }
    return candidates.find((c) => knownFiles.has(c)) ?? null;
}

function extractFileImportsAndLocalBindings(relPath, noComments, lang, knownFiles, asyncFuncsByFile) {
    const directAsyncFuncs = new Set();
    const directAsyncNamespaces = new Map();
    const localNonAsyncBindings = new Set();
    const recordNamed = (localName, exportedName, targetFile) => {
        if (!localName) return;
        if (targetFile && asyncFuncsByFile.get(targetFile)?.has(exportedName)) directAsyncFuncs.add(localName);
        else localNonAsyncBindings.add(localName);
    };

    if (lang === "js") {
        let m;
        const esImportRe = /\bimport\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g;
        while ((m = esImportRe.exec(noComments)) !== null) {
            const clause = m[1].trim();
            if (!clause || clause.startsWith("type ")) continue;
            const targetFile = resolveRelativeImport(relPath, m[2], knownFiles);
            const targetAsync = targetFile ? asyncFuncsByFile.get(targetFile) : null;
            const nsM = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(clause);
            if (nsM && targetAsync?.size > 0) directAsyncNamespaces.set(nsM[1], targetAsync);
            const braceM = /\{([\s\S]*?)\}/.exec(clause);
            if (braceM) {
                for (const part of braceM[1].split(",")) {
                    const cleaned = part.replace(/^\s*type\s+/, "").trim();
                    const asM = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(cleaned);
                    if (asM) recordNamed(asM[2], asM[1], targetFile);
                    else if (/^[A-Za-z_$][\w$]*$/.test(cleaned)) recordNamed(cleaned, cleaned, targetFile);
                }
            }
            const defName = clause
                .replace(/\{[\s\S]*?\}/, "")
                .replace(/\*\s+as\s+[A-Za-z_$][\w$]*/, "")
                .replace(/,/g, "")
                .trim();
            if (/^[A-Za-z_$][\w$]*$/.test(defName)) {
                if (targetAsync && (targetAsync.has("default") || targetAsync.has(defName)))
                    directAsyncFuncs.add(defName);
                else if (targetAsync?.size > 0) directAsyncNamespaces.set(defName, targetAsync);
                else localNonAsyncBindings.add(defName);
            }
        }
        const cjsDestrRe = /\b(?:const|let|var)\s*\{([\s\S]*?)\}\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
        while ((m = cjsDestrRe.exec(noComments)) !== null) {
            const targetFile = resolveRelativeImport(relPath, m[2], knownFiles);
            for (const part of m[1].split(",")) {
                const cleaned = part.trim();
                const colM = /^([A-Za-z_$][\w$]*)\s*:\s*([A-Za-z_$][\w$]*)$/.exec(cleaned);
                if (colM) recordNamed(colM[2], colM[1], targetFile);
                else if (/^[A-Za-z_$][\w$]*$/.test(cleaned)) recordNamed(cleaned, cleaned, targetFile);
            }
        }
        const cjsNsRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
        while ((m = cjsNsRe.exec(noComments)) !== null) {
            const targetAsync = asyncFuncsByFile.get(resolveRelativeImport(relPath, m[2], knownFiles));
            if (targetAsync?.size > 0) directAsyncNamespaces.set(m[1], targetAsync);
        }
        const syncFnRe = /(?:^|[\n;{])\s*(?:export\s+(?:default\s+)?)?function\s*\*?\s+([A-Za-z_$][\w$]*)\s*\(/g;
        while ((m = syncFnRe.exec(noComments)) !== null) {
            const lineStart = noComments.lastIndexOf("\n", m.index) + 1;
            if (!/\basync\s+function\b/.test(noComments.slice(lineStart, m.index + m[0].length)))
                localNonAsyncBindings.add(m[1]);
        }
    } else if (lang === "py") {
        let m;
        const pyFromRe = /^\s*from\s+(\.*[A-Za-z_][\w.]*|\.+)\s+import\s+([^\n]+)/gm;
        while ((m = pyFromRe.exec(noComments)) !== null) {
            const targetFile = resolvePythonImport(relPath, m[1], knownFiles);
            for (const item of m[2].replace(/[()]/g, "").split(",")) {
                const cleaned = item.trim();
                if (!cleaned || cleaned === "*") continue;
                const asM = /^([A-Za-z_]\w*)\s+as\s+([A-Za-z_]\w*)$/.exec(cleaned);
                if (asM) recordNamed(asM[2], asM[1], targetFile);
                else if (/^[A-Za-z_]\w*$/.test(cleaned)) recordNamed(cleaned, cleaned, targetFile);
            }
        }
        const pySyncDefRe = /^\s*def\s+([A-Za-z_]\w*)\s*\(/gm;
        while ((m = pySyncDefRe.exec(noComments)) !== null) localNonAsyncBindings.add(m[1]);
    }
    return { directAsyncFuncs, directAsyncNamespaces, localNonAsyncBindings };
}

function isAsyncDeclarationInFile(node, linesByFile) {
    const lines = linesByFile.get(normPath(node.path || ""));
    if (!lines) return false;
    const startLine = parseNodeSpan(node)?.start ?? (Number(node.line) || 0);
    if (startLine < 1 || startLine > lines.length) return false;
    const maxCheck = Math.min(lines.length, startLine + 3);
    for (let ln = startLine; ln <= maxCheck; ln++) {
        if (ASYNC_DECL_LINE_RES.some((re) => re.test(lines[ln - 1]))) return true;
        if (ln === startLine && !/^\s*@/.test(lines[ln - 1])) break;
    }
    return false;
}

function buildAsyncCallableIndex(graph, fileMap) {
    const linesByFile = new Map([...fileMap.entries()].map(([p, c]) => [p, c.split(/\r?\n/)]));
    const asyncFuncsGlobal = new Set(),
        asyncMethodsGlobal = new Set(),
        syncNamesGlobal = new Set();
    const asyncFuncsByFile = new Map(),
        asyncMethodsByFile = new Map(),
        syncNamesByFile = new Map(),
        declLinesByFile = new Map();
    const knownFiles = new Set(fileMap.keys());
    const addSet = (map, k, v) => {
        let s = map.get(k);
        if (!s) map.set(k, (s = new Set()));
        s.add(v);
    };

    for (const n of graph?.nodes ?? []) {
        if (!n) continue;
        const relPath = normPath(n.path || "");
        if (relPath) knownFiles.add(relPath);
        if (n.kind !== "function" && n.kind !== "method") continue;
        const rawName = String(n.name || "").trim();
        if (!rawName) continue;
        const startLine = parseNodeSpan(n)?.start ?? (Number(n.line) || 0);
        if (relPath && startLine >= 1) addSet(declLinesByFile, relPath, startLine);

        const dotIdx = rawName.lastIndexOf(".");
        const shortName = dotIdx >= 0 ? rawName.slice(dotIdx + 1) : rawName;
        if (!shortName) continue;
        const isMethod = n.kind === "method" || Boolean(n.owner) || dotIdx >= 0;
        const isAsync =
            /\basync\b/.test(String(n.sig ?? n.signature ?? "")) || isAsyncDeclarationInFile(n, linesByFile);
        if (isAsync) {
            (isMethod ? asyncMethodsGlobal : asyncFuncsGlobal).add(shortName);
            if (relPath) addSet(isMethod ? asyncMethodsByFile : asyncFuncsByFile, relPath, shortName);
        } else {
            syncNamesGlobal.add(shortName);
            if (relPath) addSet(syncNamesByFile, relPath, shortName);
        }
    }
    return {
        asyncFuncsGlobal,
        asyncMethodsGlobal,
        syncNamesGlobal,
        asyncFuncsByFile,
        asyncMethodsByFile,
        syncNamesByFile,
        declLinesByFile,
        knownFiles,
    };
}

function findMatchingParenAcrossLines(codeLines, startLineIdx, openCol) {
    let depth = 0;
    for (let li = startLineIdx; li < codeLines.length; li++) {
        const line = codeLines[li];
        for (let ci = li === startLineIdx ? openCol : 0; ci < line.length; ci++) {
            if (line[ci] === "(") depth++;
            else if (line[ci] === ")" && --depth === 0) return { lineIdx: li, col: ci };
        }
    }
    return null;
}

function prevLineContinuesExpression(prevTrimmed, lang) {
    if (!prevTrimmed) return false;
    if (lang === "py")
        return /(?:\\|[=(\[,])\s*$/.test(prevTrimmed) || /\b(?:await|return|yield)\s*$/.test(prevTrimmed);
    if (/^\s*(?:case\b[^:]*|default)\s*:$/.test(prevTrimmed)) return false;
    if (/(?:=>|[=(\[,:?&|+*%/.-])\s*$/.test(prevTrimmed) && !/(?:\+\+|--)\s*$/.test(prevTrimmed)) return true;
    return /\b(?:await|return|yield|void|throw|new|typeof|delete)\s*$/.test(prevTrimmed);
}

function isVerifiedAsyncCallTarget(bareFn, objExpr, methodName, ctx) {
    if (bareFn) {
        if (CALL_KEYWORDS.has(bareFn) || ctx.localNonAsyncBindings.has(bareFn)) return false;
        if (ctx.sameFileAsyncFuncs.has(bareFn) && !ctx.sameFileSyncNames.has(bareFn)) return true;
        if (ctx.directAsyncFuncs.has(bareFn)) return true;
        return (
            bareFn.length > 2 &&
            !AMBIGUOUS_ASYNC_NAMES.has(bareFn) &&
            ctx.idx.asyncFuncsGlobal.has(bareFn) &&
            !ctx.idx.syncNamesGlobal.has(bareFn)
        );
    }
    if (!objExpr || !methodName) return false;
    if (BUILTIN_SYNC_OBJECTS.has(objExpr.split(".")[0]) || COMMON_SYNC_METHODS.has(methodName)) return false;
    if (ctx.directAsyncNamespaces.get(objExpr)?.has(methodName)) return true;
    if (
        (objExpr === "this" || objExpr === "self") &&
        ctx.sameFileAsyncMethods.has(methodName) &&
        !ctx.sameFileSyncNames.has(methodName)
    )
        return true;
    return (
        methodName.length > 2 &&
        !AMBIGUOUS_ASYNC_NAMES.has(methodName) &&
        ((ctx.sameFileAsyncMethods.has(methodName) && !ctx.sameFileSyncNames.has(methodName)) ||
            (ctx.idx.asyncMethodsGlobal.has(methodName) && !ctx.idx.syncNamesGlobal.has(methodName)))
    );
}

const FLOATING_CALL_RE =
    /^(?:([A-Za-z_$][\w$]*)|([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.([A-Za-z_$][\w$]*))\s*(?:<[^>()=;{]+>)?\s*\(/;
const DECL_OR_EXPR_AFTER_RE = /^(?:\{|=>|:|,|=|&&|\|\||\?\?|\?|==|!=|<|>|\+|-|\*|\/)/;
const PROMISE_CHAIN_RE = /\.(?:then|catch|finally)\s*\(/;
const LEADING_PROMISE_CHAIN_RE = /^\.(?:then|catch|finally)\s*\(/;

function isFloatingCallHandledOrExpr(codeLines, closing) {
    const after = codeLines[closing.lineIdx].slice(closing.col + 1).trim();
    if (DECL_OR_EXPR_AFTER_RE.test(after) || PROMISE_CHAIN_RE.test(after)) return true;
    for (let ni = closing.lineIdx + 1; ni < codeLines.length; ni++) {
        const nt = codeLines[ni].trim();
        if (nt) return LEADING_PROMISE_CHAIN_RE.test(nt);
    }
    return false;
}

function detectFloatingPromiseOnLine(relPath, codeLines, i, ctx) {
    const line = codeLines[i];
    // A failure in a script's own last call ends the program with an error, as it should.
    if (/^\w/.test(line) && detectLang(relPath) !== "py") return null;
    const callM = FLOATING_CALL_RE.exec(line.trim());
    if (!callM || !isVerifiedAsyncCallTarget(callM[1], callM[2], callM[3], ctx)) return null;
    const openCol = line.length - line.trimStart().length + callM[0].length - 1;
    const closing = findMatchingParenAcrossLines(codeLines, i, openCol);
    if (!closing || isFloatingCallHandledOrExpr(codeLines, closing)) return null;
    const target = callM[1] ?? `${callM[2]}.${callM[3]}`;
    return makeFinding(
        "floating_promise",
        "slop_correctness",
        "high",
        relPath,
        i + 1,
        target,
        `\`${target}(...)\` is async, but nothing awaits, returns or catches it.`,
        closing.lineIdx + 1,
    );
}

function updateLineContainerDepth(line, depth) {
    for (let k = 0; k < line.length; k++) {
        const c = line.charCodeAt(k);
        if (c === 40) depth.paren++;
        else if (c === 41) depth.paren = Math.max(0, depth.paren - 1);
        else if (c === 91) depth.bracket++;
        else if (c === 93) depth.bracket = Math.max(0, depth.bracket - 1);
    }
}

function scanFileFloatingPromises(relPath, content, { idx, touchedLines, findings }) {
    const lang = detectLang(relPath);
    const { codeOnly, noComments } = buildCodeMask(content, lang);
    const codeLines = codeOnly.split(/\r?\n/);
    const bindings = extractFileImportsAndLocalBindings(
        relPath,
        noComments,
        lang,
        idx.knownFiles,
        idx.asyncFuncsByFile,
    );
    const ctx = {
        ...bindings,
        idx,
        sameFileAsyncFuncs: idx.asyncFuncsByFile.get(relPath) ?? new Set(),
        sameFileAsyncMethods: idx.asyncMethodsByFile.get(relPath) ?? new Set(),
        sameFileSyncNames: idx.syncNamesByFile.get(relPath) ?? new Set(),
    };
    const declLines = idx.declLinesByFile.get(relPath) ?? new Set();
    const depth = { paren: 0, bracket: 0 };
    let prevNonEmpty = "";
    for (let i = 0; i < codeLines.length; i++) {
        const line = codeLines[i],
            trimmed = line.trim(),
            lineNum = i + 1;
        const canCheck =
            trimmed &&
            depth.paren === 0 &&
            depth.bracket === 0 &&
            !declLines.has(lineNum) &&
            (!touchedLines || touchedLines.has(lineNum)) &&
            !prevLineContinuesExpression(prevNonEmpty, lang);
        if (canCheck) {
            const finding = detectFloatingPromiseOnLine(relPath, codeLines, i, ctx);
            if (finding) findings.push(finding);
        }
        updateLineContainerDepth(line, depth);
        if (trimmed) prevNonEmpty = trimmed;
    }
}

/**
 * Detector 1: Graph-backed floating promise detector.
 */
export function detectFloatingPromises(graph, fileContents, { fileFilter = null, touchedLinesByFile = null } = {}) {
    if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length === 0) return [];
    const fileMap = normalizeFileContentsMap(fileContents);
    const idx = buildAsyncCallableIndex(graph, fileMap);
    if (fileMap.size === 0 || (idx.asyncFuncsGlobal.size === 0 && idx.asyncMethodsGlobal.size === 0)) return [];

    const findings = [];
    for (const relPath of [...fileMap.keys()].sort()) {
        if (!FLOATING_PROMISE_EXT_RE.test(relPath) || TYPE_DECL_EXT_RE.test(relPath)) continue;
        const zone = classifyZone(relPath);
        if (zone === "vendor" || zone === "generated" || (fileFilter && !fileFilter(relPath))) continue;
        const { skip, touchedLines } = resolveTouchedScope(touchedLinesByFile, relPath);
        if (skip) continue;
        scanFileFloatingPromises(relPath, fileMap.get(relPath), { idx, touchedLines, findings });
    }
    return findings;
}

function isInsidePureSleepNewPromise(codeLines, lineIdx, matchCol) {
    const checkOpen = (startLine, startCol) => {
        let depth = 0,
            sawParen = false,
            chunk = "";
        for (let li = startLine; li <= lineIdx; li++) {
            const ln = codeLines[li];
            const from = li === startLine ? startCol : 0;
            const to = li === lineIdx ? matchCol : ln.length;
            chunk += `${ln.slice(from, to)}\n`;
            for (let ci = from; ci < to; ci++) {
                if (ln[ci] === "(") {
                    depth++;
                    sawParen = true;
                } else if (ln[ci] === ")" && --depth <= 0 && sawParen) return false;
            }
        }
        return sawParen && depth > 0 && !/\.(?:once|on|addEventListener)\s*\(|\bclearTimeout\s*\(/.test(chunk);
    };
    const re = /\bnew\s+Promise\s*\(/g;
    for (let li = lineIdx; li >= Math.max(0, lineIdx - 3); li--) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(codeLines[li])) !== null) {
            if (li === lineIdx && m.index >= matchCol) break;
            if (checkOpen(li, m.index + m[0].length - 1)) return true;
        }
    }
    return false;
}

/**
 * Detector 2: High-precision test-suite trap detector (`.only`, diff-only `.skip`, hardcoded sleeps, tautological asserts).
 */
export function detectTestTrapsInFile(relPath, content, { touchedLines = null, diffMode = false, zone = null } = {}) {
    const normFile = normPath(relPath);
    if ((zone ?? classifyZone(normFile)) !== "test" || typeof content !== "string") return [];

    const touchedSet = normalizeTouchedLines(touchedLines);
    const lang = detectLang(normFile);
    const { codeOnly, noComments } = buildCodeMask(content, lang);
    const codeLines = codeOnly.split(/\r?\n/);
    const rawLines = noComments.split(/\r?\n/);
    const findings = [];

    for (let i = 0; i < codeLines.length; i++) {
        const lineNum = i + 1;
        if (touchedSet && !touchedSet.has(lineNum)) continue;
        const codeLine = codeLines[i];
        if (!codeLine.trim()) continue;

        const onlyM = TEST_ONLY_RE.exec(codeLine);
        if (onlyM) {
            findings.push(
                makeFinding(
                    "test_only",
                    "integrity_tests",
                    "critical",
                    normFile,
                    lineNum,
                    onlyM[1],
                    `Focused test trap \`${onlyM[1]}(...)\` silently skips the rest of the test suite.`,
                ),
            );
        }

        const skipM = TEST_SKIP_RE.exec(codeLine);
        if (skipM) {
            const sym = skipM[1] || skipM[2] || skipM[3];
            const msg = diffMode ? `This diff skips a test with \`${sym}\`.` : `Skipped test \`${sym}\`.`;
            findings.push(makeFinding("test_skip", "integrity_tests", "medium", normFile, lineNum, sym, msg));
        }

        let m;
        TEST_SETTIMEOUT_RE.lastIndex = 0;
        while ((m = TEST_SETTIMEOUT_RE.exec(codeLine)) !== null) {
            const delayMs = Number(m[2]);
            if (
                delayMs < 1000 ||
                /=\s*$/.test(codeLine.slice(0, m.index)) ||
                /\b(?:reject\w*|abort\w*|throw|Error)\b|\.kill\s*\(/.test(m[1])
            )
                continue;
            if (isInsidePureSleepNewPromise(codeLines, i, m.index)) {
                findings.push(
                    makeFinding(
                        "test_sleep",
                        "integrity_tests",
                        "medium",
                        normFile,
                        lineNum,
                        "setTimeout",
                        `Hardcoded ${delayMs}ms sleep inside \`new Promise\` slows tests and causes timing flakiness.`,
                    ),
                );
                break;
            }
        }

        if (lang === "py" || lang === "luau") {
            const re = lang === "py" ? TEST_PY_SLEEP_RE : TEST_LUAU_WAIT_RE;
            const sym = lang === "py" ? "time.sleep" : "task.wait";
            re.lastIndex = 0;
            while ((m = re.exec(codeLine)) !== null) {
                if (Number(m[1]) >= 1) {
                    findings.push(
                        makeFinding(
                            "test_sleep",
                            "integrity_tests",
                            "medium",
                            normFile,
                            lineNum,
                            sym,
                            `Hardcoded ${Number(m[1])}s \`${sym}(${m[1]})\` in test slows CI and risks flakiness.`,
                        ),
                    );
                    break;
                }
            }
        }

        let tautSym = null;
        if (TAUTOLOGICAL_ASSERT_OK_RE.test(codeLine)) tautSym = "assert.ok(true)";
        else if (TAUTOLOGICAL_EXPECT_RE.test(codeLine)) tautSym = "expect(true).toBe(true)";
        else if (lang === "py" && TAUTOLOGICAL_PY_ASSERT_RE.test(codeLine)) tautSym = "assert True";
        else {
            ASSERT_EQ_START_RE.lastIndex = 0;
            while ((m = ASSERT_EQ_START_RE.exec(codeLine)) !== null) {
                const sameM = ASSERT_EQ_SAME_RE.exec(rawLines[i].slice(m.index));
                if (sameM) {
                    tautSym = `${m[0].replace(/\s*\($/, "")}(${sameM[1]}, ${sameM[1]})`;
                    break;
                }
            }
        }
        if (tautSym) {
            findings.push(
                makeFinding(
                    "tautological_assert",
                    "integrity_tests",
                    "high",
                    normFile,
                    lineNum,
                    tautSym,
                    `Tautological assertion \`${tautSym}\` always passes and verifies no real behavior.`,
                ),
            );
        }
    }
    return findings;
}

function readTemplateLiteralAt(text, startIdx) {
    let i = startIdx;
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text[i] !== "`") return null;
    const openIdx = i++;
    const expressions = [];
    let braceDepth = 0,
        exprStart = -1;
    while (i < text.length) {
        const ch = text[i];
        if (ch === "\\" && i + 1 < text.length) {
            i += 2;
            continue;
        }
        if (braceDepth === 0) {
            if (ch === "`")
                return { raw: text.slice(openIdx, i + 1), hasInterpolation: expressions.length > 0, expressions };
            if (ch === "$" && text[i + 1] === "{") {
                braceDepth = 1;
                exprStart = i + 2;
                i += 2;
                continue;
            }
        } else if (ch === "{") braceDepth++;
        else if (ch === "}" && --braceDepth === 0) expressions.push(text.slice(exprStart, i).trim());
        i++;
    }
    return null;
}

const SQL_PLACEHOLDER_BUILDER_RES = Object.freeze([
    /\.map\s*\(\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*(?:["']\?["']|`\$\$\{[^}`]+\}`|["']\$["']\s*\+\s*\(?[A-Za-z_$][\w$]*(?:\s*\+\s*\d+)?\)?)\s*\)\s*\.join\s*\(\s*["']\s*,\s*["']\s*\)/,
    /\.fill\s*\(\s*["']\?["']\s*\)\s*\.join\s*\(\s*["']\s*,\s*["']\s*\)/,
    /\bArray\.from\s*\([^,]+,\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*(?:["']\?["']|`\$\$\{[^}`]+\}`|["']\$["']\s*\+\s*\(?[A-Za-z_$][\w$]*(?:\s*\+\s*\d+)?\)?)\s*\)\s*\.join\s*\(\s*["']\s*,\s*["']\s*\)/,
    /["']\?\s*,\s*["']\s*\.repeat\s*\([^)]+\)\s*\.slice\s*\(\s*0\s*,\s*-\s*\d+\s*\)/,
]);
const STATIC_QUOTED_STR_RE = /^(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')$/;
const STATIC_TERNARY_STR_RE =
    /^[^?:;]+\?\s*(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')\s*:\s*(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')$/;
const STATIC_ARRAY_JOIN_RE =
    /^\[\s*(?:(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')\s*(?:,\s*(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')\s*)*)?\]\s*\.join\s*\(\s*(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')\s*\)$/;
const STATIC_IDENT_LITERAL_RE = /^(?:"[A-Za-z_][A-Za-z0-9_]*"|'[A-Za-z_][A-Za-z0-9_]*')$/;
const SIMPLE_IDENT_RE = /^[A-Za-z_$][\w$]*$/;
const PRAGMA_TABLE_INTERP_RE =
    /\bpragma_(?:table_info|table_xinfo|index_list|foreign_key_list)\s*\(\s*['"]\$\{\s*([A-Za-z_$][\w$]*)\s*\}['"]\s*\)/gi;

function isDirectSafeSqlExpr(expr) {
    const trimmed = String(expr || "").trim();
    if (!trimmed) return true;
    if (/^[A-Z][A-Z0-9_]*_(?:SQL|DDL|COLS)$/.test(trimmed)) return true;
    if (SQL_PLACEHOLDER_BUILDER_RES.some((re) => re.test(trimmed))) return true;
    return (
        STATIC_QUOTED_STR_RE.test(trimmed) || STATIC_TERNARY_STR_RE.test(trimmed) || STATIC_ARRAY_JOIN_RE.test(trimmed)
    );
}

function splitTopLevelArgs(argsText) {
    const args = [];
    let depth = 0,
        start = 0;
    for (let i = 0; i < argsText.length; i++) {
        const ch = argsText[i];
        if (ch === "'" || ch === '"' || ch === "`") {
            const q = ch;
            i++;
            while (i < argsText.length) {
                if (argsText[i] === "\\" && i + 1 < argsText.length) {
                    i += 2;
                    continue;
                }
                if (argsText[i] === q) break;
                i++;
            }
            continue;
        }
        if (ch === "(" || ch === "[" || ch === "{") depth++;
        else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
        else if (ch === "," && depth === 0) {
            args.push(argsText.slice(start, i).trim());
            start = i + 1;
        }
    }
    const tail = argsText.slice(start).trim();
    if (tail) args.push(tail);
    return args;
}

function buildLocalSqlSafetyContext(noComments) {
    const safeBindings = new Set();
    const safeStaticIdentBindings = new Set();
    const bindingRe = /\b(const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]+)/g;
    let m;
    while ((m = bindingRe.exec(noComments)) !== null) {
        const kind = m[1],
            name = m[2],
            rhs = m[3].trim();
        if (!isDirectSafeSqlExpr(rhs)) continue;
        if (kind === "let") {
            const assignRe = new RegExp(`(?<![.\\w$])${name}\\s*(?:[+\\-*/%&|^]|\\?\\?|\\|\\||&&)?=(?!=)`, "g");
            const matches = noComments.match(assignRe);
            if (!matches || matches.length !== 1) continue;
        }
        safeBindings.add(name);
        if (STATIC_IDENT_LITERAL_RE.test(rhs)) safeStaticIdentBindings.add(name);
    }

    const forOfRe = /\bfor\s*\(\s*(?:const|let)\s+([A-Za-z_$][\w$]*)\s+of\s+\[([^\]]+)\]\s*\)/g;
    while ((m = forOfRe.exec(noComments)) !== null) {
        const items = splitTopLevelArgs(m[2]);
        if (items.length > 0 && items.every((item) => STATIC_IDENT_LITERAL_RE.test(item))) {
            safeStaticIdentBindings.add(m[1]);
        }
    }

    const helperPlaceholderArgIdx = new Map();
    const helperDeclRe = /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*\{/g;
    while ((m = helperDeclRe.exec(noComments)) !== null) {
        const helperName = m[1];
        const params = splitTopLevelArgs(m[2]);
        const cbParam = params[params.length - 1];
        if (!cbParam || !SIMPLE_IDENT_RE.test(cbParam)) continue;
        const bodyStart = m.index + m[0].length;
        const bodySlice = noComments.slice(bodyStart, Math.min(noComments.length, bodyStart + 600));
        const cbCallRe = new RegExp(`(?<![.\\w$])${cbParam}\\s*\\(`, "g");
        const cm = cbCallRe.exec(bodySlice);
        if (!cm) continue;
        const cbArgsRaw = extractParenBody(bodySlice, cm.index + cm[0].length - 1);
        if (!cbArgsRaw) continue;
        const cbArgs = splitTopLevelArgs(cbArgsRaw);
        const phIndices = [];
        for (let idx = 0; idx < cbArgs.length; idx++) {
            if (SQL_PLACEHOLDER_BUILDER_RES.some((re) => re.test(cbArgs[idx]))) phIndices.push(idx);
        }
        if (phIndices.length > 0) helperPlaceholderArgIdx.set(helperName, phIndices);
    }

    for (const [helperName, phIndices] of helperPlaceholderArgIdx) {
        const callRe = new RegExp(`(?<![.\\w$])${helperName}\\s*\\(`, "g");
        while ((m = callRe.exec(noComments)) !== null) {
            const callArgsRaw = extractParenBody(noComments, m.index + m[0].length - 1);
            if (!callArgsRaw) continue;
            const callArgs = splitTopLevelArgs(callArgsRaw);
            const lastArg = callArgs[callArgs.length - 1] ?? "";
            const arrowM = /^\(([^)]*)\)\s*=>/.exec(lastArg) || /^function\s*\(([^)]*)\)/.exec(lastArg);
            if (!arrowM) continue;
            const cbParams = splitTopLevelArgs(arrowM[1]);
            for (const idx of phIndices) {
                const pName = cbParams[idx];
                if (pName && SIMPLE_IDENT_RE.test(pName)) safeBindings.add(pName);
            }
        }
    }

    return { safeBindings, safeStaticIdentBindings };
}

function findEnclosingScopeStart(noComments, callOffset) {
    let depth = 0;
    for (let i = Math.min(callOffset - 1, noComments.length - 1); i >= 0; i--) {
        const ch = noComments[i];
        if (ch === "}") depth++;
        else if (ch === "{") {
            if (depth === 0) {
                const lineStart = noComments.lastIndexOf("\n", Math.max(0, i - 1)) + 1;
                const head = noComments.slice(lineStart, i);
                if (
                    /\bfunction\b|=>\s*$|\)\s*$/.test(head) &&
                    !/\b(?:if|for|while|switch|catch|try|else)\b/.test(head)
                ) {
                    return Math.max(0, lineStart - 1);
                }
            } else {
                depth--;
            }
        }
    }
    return 0;
}

function isSafePragmaTableIdent(ident, callOffset, noComments, sqlCtx) {
    if (!SIMPLE_IDENT_RE.test(ident)) return false;
    if (sqlCtx.safeBindings.has(ident) || sqlCtx.safeStaticIdentBindings.has(ident)) return true;

    const scopeStart = findEnclosingScopeStart(noComments, callOffset);
    const scopePrefix = noComments.slice(scopeStart, callOffset);
    const validatedRe = new RegExp(
        `(?:\\^\\[A-Za-z_\\]\\[A-Za-z0-9_\\]\\*\\$\\/[a-z]*\\.test\\s*\\(\\s*${ident}\\s*\\)|\\b[A-Z][A-Z0-9_]*\\s*\\.(?:has|includes)\\s*\\(\\s*${ident}\\s*\\))`,
    );
    if (validatedRe.test(scopePrefix)) return true;

    const windowStart = Math.max(0, Math.max(scopeStart, callOffset - 4000));
    const prefix = noComments.slice(windowStart, callOffset);

    let helperName = null;
    let paramList = null;
    let bestIdx = -1;
    const arrowRe =
        /(?:^|[\n;{])\s*(export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?\(([^)]*)\)\s*=>/g;
    let am;
    while ((am = arrowRe.exec(prefix)) !== null) {
        if (am.index > bestIdx) {
            bestIdx = am.index;
            helperName = am[1] ? null : am[2];
            paramList = am[1] ? null : am[3];
        }
    }
    const fnRe =
        /(?:^|[\n;{])\s*(export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*\{/g;
    let fm;
    while ((fm = fnRe.exec(prefix)) !== null) {
        if (fm.index > bestIdx) {
            bestIdx = fm.index;
            helperName = fm[1] ? null : fm[2];
            paramList = fm[1] ? null : fm[3];
        }
    }
    if (!helperName || paramList === null) return false;
    const params = splitTopLevelArgs(paramList).map((p) => p.split("=")[0].trim());
    const paramIdx = params.indexOf(ident);
    if (paramIdx < 0) return false;

    const callRe = new RegExp(`(?<![.\\w$])${helperName}\\s*\\(`, "g");
    let callCount = 0;
    let cm;
    while ((cm = callRe.exec(noComments)) !== null) {
        const before = noComments.slice(Math.max(0, cm.index - 20), cm.index);
        if (/\bfunction\s+$/.test(before)) continue;
        const body = extractParenBody(noComments, cm.index + cm[0].length - 1);
        if (body === null) return false;
        const args = splitTopLevelArgs(body);
        const argVal = args[paramIdx];
        if (!argVal || !STATIC_IDENT_LITERAL_RE.test(argVal)) return false;
        callCount++;
    }
    return callCount > 0;
}

function isSafeSqlInterpolationExpr(expr, tplRaw, callOffset, noComments, sqlCtx) {
    if (isDirectSafeSqlExpr(expr)) return true;
    const trimmed = String(expr || "").trim();
    if (SIMPLE_IDENT_RE.test(trimmed)) {
        if (sqlCtx?.safeBindings.has(trimmed)) return true;
        if (tplRaw && noComments) {
            PRAGMA_TABLE_INTERP_RE.lastIndex = 0;
            let pm;
            while ((pm = PRAGMA_TABLE_INTERP_RE.exec(tplRaw)) !== null) {
                if (pm[1] === trimmed && isSafePragmaTableIdent(trimmed, callOffset, noComments, sqlCtx)) return true;
            }
        }
    }
    return false;
}

function extractParenBody(text, openParenIdx) {
    let i = openParenIdx + 1,
        depth = 1;
    while (i < text.length) {
        const ch = text[i];
        if (ch !== "'" && ch !== '"' && ch !== "`") {
            if (ch === "(") depth++;
            else if (ch === ")" && --depth === 0) return text.slice(openParenIdx + 1, i);
            i++;
            continue;
        }
        const q = ch;
        i++;
        let tplDepth = 0;
        while (i < text.length) {
            const c = text[i];
            if (c === "\\" && i + 1 < text.length) {
                i += 2;
                continue;
            }
            if (q === "`" && tplDepth === 0 && c === "$" && text[i + 1] === "{") {
                tplDepth = 1;
                i += 2;
                continue;
            }
            if (tplDepth > 0) {
                if (c === "{") tplDepth++;
                else if (c === "}") tplDepth--;
                i++;
                continue;
            }
            if (c === q) {
                i++;
                break;
            }
            i++;
        }
    }
    return null;
}

function isPureStaticStringArgList(argsText) {
    const trimmed = argsText.trim();
    if (!trimmed) return true;
    let i = 0;
    while (i < trimmed.length) {
        while (i < trimmed.length && /\s/.test(trimmed[i])) i++;
        if (i >= trimmed.length) break;
        const q = trimmed[i];
        if (q !== "'" && q !== '"' && q !== "`") return false;
        i++;
        let closed = false;
        while (i < trimmed.length) {
            if (trimmed[i] === "\\" && i + 1 < trimmed.length) {
                i += 2;
                continue;
            }
            if (q === "`" && trimmed[i] === "$" && trimmed[i + 1] === "{") return false;
            if (trimmed[i] === q) {
                i++;
                closed = true;
                break;
            }
            i++;
        }
        if (!closed) return false;
        while (i < trimmed.length && /\s/.test(trimmed[i])) i++;
        if (i < trimmed.length) {
            if (trimmed[i] !== ",") return false;
            i++;
        }
    }
    return true;
}

/**
 * Detector 3: High-precision production unsafe sink & live hardcoded secret detector.
 */
const DYNAMIC_EVAL_START_RE = /(?:(?<![.\w$])eval|\bnew\s+Function)\s*\(/g;

export function detectUnsafeSinksInFile(relPath, content, { touchedLines = null, zone = null } = {}) {
    const normFile = normPath(relPath);
    const effZone = zone ?? classifyZone(normFile);
    if ((effZone !== "production" && effZone !== "script") || typeof content !== "string") return [];
    if (DOC_PATH_RE.test(normFile) || TYPE_DECL_EXT_RE.test(normFile) || !PROD_CODE_EXT_RE.test(normFile)) return [];

    const touchedSet = normalizeTouchedLines(touchedLines);
    const lang = detectLang(normFile);
    const { codeOnly, noComments, regexRanges } = buildCodeMask(content, lang);
    const codeLines = codeOnly.split(/\r?\n/);
    const rawLines = noComments.split(/\r?\n/);
    const lineStarts = computeLineStarts(noComments);
    const findings = [];
    let sqlCtx = null;

    for (let i = 0; i < codeLines.length; i++) {
        const lineNum = i + 1;
        if (touchedSet && !touchedSet.has(lineNum)) continue;
        const codeLine = codeLines[i],
            rawLine = rawLines[i];
        if (!rawLine.trim()) continue;
        const lineOffset = lineStarts[i];

        if (lang === "js") {
            const flaggedOffsets = new Set();
            let m;
            SHELL_EXEC_START_RE.lastIndex = 0;
            while ((m = SHELL_EXEC_START_RE.exec(codeLine)) !== null) {
                const openAbs = lineOffset + m.index + m[0].length - 1;
                const argsBody = extractParenBody(noComments, openAbs);
                const firstArg = argsBody ? (splitTopLevelArgs(argsBody)[0] ?? "") : "";
                const hasInterp = Boolean(readTemplateLiteralAt(noComments, openAbs + 1)?.hasInterpolation);
                const hasConcat = CONCAT_SHELL_ARG_RE.test(firstArg);
                if (!hasInterp && !hasConcat) continue;
                flaggedOffsets.add(openAbs);
                const callee = m[0].replace(/\s*\($/, "").trim();
                findings.push(
                    makeFinding(
                        "unsafe_sink",
                        "slop_correctness",
                        "high",
                        normFile,
                        lineNum,
                        callee,
                        `Unsafe shell sink: \`${callee}(...)\` ${hasConcat ? "concatenates a command string" : "interpolates a template literal directly"}; use \`execFile\` / \`spawn\` with an argument array.`,
                    ),
                );
            }
            SQL_CALL_START_RE.lastIndex = 0;
            while ((m = SQL_CALL_START_RE.exec(codeLine)) !== null) {
                const openAbs = lineOffset + m.index + m[0].length - 1;
                if (flaggedOffsets.has(openAbs)) continue;
                const tpl = readTemplateLiteralAt(noComments, openAbs + 1);
                let isUnsafeSql = false;
                if (tpl?.hasInterpolation && SQL_VERB_RE.test(tpl.raw)) {
                    sqlCtx ??= buildLocalSqlSafetyContext(noComments);
                    isUnsafeSql = tpl.expressions.some(
                        (e) => !isSafeSqlInterpolationExpr(e, tpl.raw, openAbs, noComments, sqlCtx),
                    );
                } else {
                    const argsBody = extractParenBody(noComments, openAbs);
                    const firstArg = argsBody ? (splitTopLevelArgs(argsBody)[0] ?? "") : "";
                    const cm = CONCAT_SQL_ARG_RE.exec(firstArg);
                    if (cm && SQL_VERB_RE.test(cm[1] || cm[2] || "")) isUnsafeSql = true;
                }
                if (!isUnsafeSql) continue;
                flaggedOffsets.add(openAbs);
                const callee = m[0].replace(/\s*\($/, "").trim();
                findings.push(
                    makeFinding(
                        "unsafe_sink",
                        "slop_correctness",
                        "high",
                        normFile,
                        lineNum,
                        callee,
                        `Unsafe SQL sink: \`${callee}(...)\` interpolates or concatenates values into a SQL query; use parameterized placeholders.`,
                    ),
                );
            }
        }
        if (lang === "py") {
            PY_SHELL_SINK_RE.lastIndex = 0;
            let m;
            while ((m = PY_SHELL_SINK_RE.exec(codeLine)) !== null) {
                const openAbs = lineOffset + m.index + m[0].length - 1;
                const argsBody = extractParenBody(noComments, openAbs);
                if (!argsBody) continue;
                const args = splitTopLevelArgs(argsBody);
                const firstArg = args[0] ?? "";
                const callee = m[0].replace(/\s*\($/, "").trim();
                if (callee === "os.system") {
                    if (firstArg && !STATIC_QUOTED_STR_RE.test(firstArg)) {
                        findings.push(
                            makeFinding(
                                "unsafe_sink",
                                "slop_correctness",
                                "high",
                                normFile,
                                lineNum,
                                callee,
                                `Unsafe Python shell sink: \`${callee}(...)\` passes a dynamic command string; use \`subprocess.run([...])\` with \`shell=False\`.`,
                            ),
                        );
                    }
                } else if (
                    args.some((a) => /\bshell\s*=\s*True\b/.test(a)) &&
                    firstArg &&
                    !STATIC_QUOTED_STR_RE.test(firstArg)
                ) {
                    findings.push(
                        makeFinding(
                            "unsafe_sink",
                            "slop_correctness",
                            "high",
                            normFile,
                            lineNum,
                            callee,
                            `Unsafe Python shell sink: \`${callee}(..., shell=True)\` passes a dynamic command string; pass an argument list with \`shell=False\`.`,
                        ),
                    );
                }
            }
        }
        if (lang === "js" || lang === "py") {
            DYNAMIC_EVAL_START_RE.lastIndex = 0;
            let m;
            while ((m = DYNAMIC_EVAL_START_RE.exec(codeLine)) !== null) {
                const argsBody = extractParenBody(noComments, lineOffset + m.index + m[0].length - 1);
                if (argsBody === null || isPureStaticStringArgList(argsBody)) continue;
                const callee = m[0].replace(/\s*\($/, "").trim();
                findings.push(
                    makeFinding(
                        "unsafe_sink",
                        "slop_correctness",
                        "high",
                        normFile,
                        lineNum,
                        callee,
                        `Unsafe dynamic code execution via \`${callee}(...)\` with non-static input.`,
                    ),
                );
            }
        }

        for (const spec of SECRET_PATTERNS) {
            const sm = spec.re.exec(rawLine);
            if (!sm || SECRET_IGNORE_LINE_RE.test(sm[0])) continue;
            if (isInsideRegexRange(regexRanges, lineOffset + sm.index, lineOffset + sm.index + sm[0].length)) continue;
            findings.push(
                makeFinding(
                    "hardcoded_secret",
                    "slop_correctness",
                    "critical",
                    normFile,
                    lineNum,
                    spec.prefix,
                    `Hardcoded ${spec.label} (\`${spec.prefix}\`) detected in production source; move credentials to environment variables.`,
                ),
            );
            break;
        }
    }
    return findings;
}

/**
 * Detector 4: Environment variable drift against repo-root `.env.example` / `.env.template` / `.env.sample`.
 */
export function detectEnvVarDrift(repoRoot, fileContents, { fileFilter = null, touchedLinesByFile = null } = {}) {
    if (!repoRoot) return [];
    const absRoot = resolve(repoRoot);
    const existingTemplates = [],
        declaredKeys = new Set();
    for (const name of ENV_TEMPLATE_NAMES) {
        const full = join(absRoot, name);
        if (!existsSync(full)) continue;
        try {
            existingTemplates.push(name);
            for (const rawLine of readFileSync(full, "utf8").split(/\r?\n/)) {
                const trimmed = rawLine.trim();
                if (!trimmed || trimmed.startsWith("#")) continue;
                const km = /^(?:export\s+)?([A-Z][A-Z0-9_]{1,})\s*=/.exec(trimmed);
                if (km) declaredKeys.add(km[1]);
            }
        } catch {
            /* unreadable template */
        }
    }
    if (existingTemplates.length === 0) return [];

    const templateLabel = existingTemplates[0];
    const fileMap = normalizeFileContentsMap(fileContents);
    const reported = new Set(),
        findings = [];

    for (const relPath of [...fileMap.keys()].sort()) {
        if (
            classifyZone(relPath) !== "production" ||
            DOC_PATH_RE.test(relPath) ||
            TYPE_DECL_EXT_RE.test(relPath) ||
            !PROD_CODE_EXT_RE.test(relPath)
        )
            continue;
        if (fileFilter && !fileFilter(relPath)) continue;
        const { skip, touchedLines } = resolveTouchedScope(touchedLinesByFile, relPath);
        if (skip) continue;
        const lang = detectLang(relPath);
        if (lang !== "js" && lang !== "py") continue;

        const { codeOnly, noComments } = buildCodeMask(fileMap.get(relPath), lang);
        const codeLines = codeOnly.split(/\r?\n/),
            rawLines = noComments.split(/\r?\n/);
        for (let i = 0; i < codeLines.length; i++) {
            const lineNum = i + 1;
            if ((touchedLines && !touchedLines.has(lineNum)) || !codeLines[i].includes("env")) continue;
            ENV_REF_TRIGGER_RE.lastIndex = 0;
            let tm;
            while ((tm = ENV_REF_TRIGGER_RE.exec(codeLines[i])) !== null) {
                const slice = rawLines[i].slice(tm.index);
                let varName = null;
                for (const re of ENV_EXTRACTORS) {
                    const vm = re.exec(slice);
                    if (vm) {
                        varName = vm[1];
                        break;
                    }
                }
                if (
                    !varName ||
                    declaredKeys.has(varName) ||
                    STANDARD_ENV_VARS.has(varName) ||
                    varName.startsWith("NPM_CONFIG_") ||
                    reported.has(varName)
                )
                    continue;
                reported.add(varName);
                findings.push(
                    makeFinding(
                        "env_var_drift",
                        "integrity_tests",
                        "low",
                        relPath,
                        lineNum,
                        varName,
                        `Undocumented environment variable \`${varName}\` referenced in production code but missing from \`${templateLabel}\`.`,
                    ),
                );
            }
        }
    }
    return findings;
}

const DETECTOR_CAS_VERSION = "detectors-v1";
const MAX_DETECTOR_LRU = 4000;
const detectorLru = new Map();

const putDetectorLru = (key, findings) => lruMapSet(detectorLru, key, findings, MAX_DETECTOR_LRU);

function materializeDetectorFindings(findings, normFile, touchedSet) {
    const out = [];
    for (const f of findings) {
        if (touchedSet) {
            const start = Math.max(1, Number(f.line) || 1);
            const end = Math.max(start, Number(f.endLine ?? start) || start);
            let hit = false;
            for (let ln = start; ln <= end; ln++)
                if (touchedSet.has(ln)) {
                    hit = true;
                    break;
                }
            if (!hit) continue;
        }
        out.push({ ...f, file: normFile });
    }
    return out;
}

/**
 * Per-file cached health detector entry point (`detectTestTrapsInFile` + `detectUnsafeSinksInFile`).
 * Caches full-file findings by `(contentHash, lang, zone, diffMode)` in an in-memory LRU + Health CAS,
 * then applies `touchedLines` filtering on return so repeated checks skip regex scans completely.
 */
export function runFileHealthDetectorsCached(
    relPath,
    content,
    { zone = null, diffMode = false, touchedLines = null, noCache = false, contentHash = null } = {},
) {
    const normFile = normPath(relPath);
    if (typeof content !== "string") return [];
    const resolvedZone = zone ?? classifyZone(normFile);
    if (resolvedZone !== "test" && resolvedZone !== "production" && resolvedZone !== "script") return [];
    if (
        (resolvedZone === "production" || resolvedZone === "script") &&
        (DOC_PATH_RE.test(normFile) || TYPE_DECL_EXT_RE.test(normFile) || !PROD_CODE_EXT_RE.test(normFile))
    ) {
        return [];
    }

    const isDiff = Boolean(diffMode);
    const touchedSet = normalizeTouchedLines(touchedLines);
    const lang = detectLang(normFile);
    const modeFlag = resolvedZone === "test" ? (isDiff ? "d" : "f") : resolvedZone === "script" ? "s" : "p";
    const ch =
        typeof contentHash === "string" && contentHash
            ? contentHash
            : createHash("sha1").update(content).digest("base64url").slice(0, 16);
    const lruKey = `${ch}\0${lang}\0${resolvedZone}\0${modeFlag}`;

    if (!noCache) {
        const memHit = detectorLru.get(lruKey);
        if (memHit !== undefined) {
            detectorLru.delete(lruKey);
            detectorLru.set(lruKey, memHit);
            return materializeDetectorFindings(memHit, normFile, touchedSet);
        }
        const casHit = readHealthCasEntry({
            version: DETECTOR_CAS_VERSION,
            relPath: normFile,
            relExt: lang,
            zone: `${resolvedZone}:${modeFlag}`,
            robloxActive: false,
            contentHash: ch,
        });
        if (casHit && Array.isArray(casHit.findings)) {
            putDetectorLru(lruKey, casHit.findings);
            return materializeDetectorFindings(casHit.findings, normFile, touchedSet);
        }
    }

    const fullFindings =
        resolvedZone === "test"
            ? detectTestTrapsInFile(normFile, content, { touchedLines: null, diffMode: isDiff, zone: resolvedZone })
            : detectUnsafeSinksInFile(normFile, content, { touchedLines: null, zone: resolvedZone });

    if (!noCache) {
        putDetectorLru(lruKey, fullFindings);
        writeHealthCasEntry({
            version: DETECTOR_CAS_VERSION,
            relPath: normFile,
            relExt: lang,
            zone: `${resolvedZone}:${modeFlag}`,
            robloxActive: false,
            contentHash: ch,
            findings: fullFindings,
            imports: null,
            subblocks: [],
        });
    }
    return materializeDetectorFindings(fullFindings, normFile, touchedSet);
}

/**
 * Unified entrypoint running all 4 high-precision graph health detectors and returning normalized findings.
 */
export function runGraphHealthDetectors(
    repoRoot,
    graph,
    fileContents,
    { fileFilter = null, touchedLinesByFile = null, diffMode = false, noCache = false } = {},
) {
    const fileMap = normalizeFileContentsMap(fileContents);
    const rawFindings = [...detectFloatingPromises(graph, fileMap, { fileFilter, touchedLinesByFile })];

    for (const relPath of [...fileMap.keys()].sort()) {
        if (fileFilter && !fileFilter(relPath)) continue;
        const { skip, touchedLines } = resolveTouchedScope(touchedLinesByFile, relPath);
        if (skip) continue;
        const zone = classifyZone(relPath);
        if (zone === "test" || zone === "production" || zone === "script") {
            rawFindings.push(
                ...runFileHealthDetectorsCached(relPath, fileMap.get(relPath), {
                    zone,
                    diffMode,
                    touchedLines,
                    noCache,
                }),
            );
        }
    }

    rawFindings.push(...detectEnvVarDrift(repoRoot, fileMap, { fileFilter, touchedLinesByFile }));
    return dedupeAndSortFindings(rawFindings);
}
