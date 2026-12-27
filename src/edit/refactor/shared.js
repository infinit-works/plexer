/**
 * Shared language masking, balanced scanning, diffing, and atomic commit helpers (`src/edit/refactor/shared.js`).
 */
import { existsSync, mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { dirname, isAbsolute, posix, relative, resolve } from "node:path";
import { invalidateGraphCaches, loadGraphCached } from "../../context/graph-store.js";
import { checkSyntaxDeltaSync } from "../../graph/ast-guard.js";
import { warmGrammars } from "../../graph/grammars.js";
import { ensureFreshGraph } from "../../graph/refresh.js";
import { formatImpactTestResult, runImpactTests } from "../../test-runner/impact-test.js";
import { tryLstatSync, tryRealpath, tryUnlinkSync, writeFileAtomic } from "../../util/fs.js";
import { lineDiff } from "../../util/line-diff.js";
import { toPosixPath } from "../../util/paths.js";
import {
    computeLineStarts,
    isHiddenDotPath,
    isOutsideRelativePath,
    isSensitivePath,
    offsetToLine,
} from "../../util/spans.js";

export { computeLineStarts as computeLineOffsets, offsetToLine };

export const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
export const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|pyi?|luau?)$/i;
export const JS_TS_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const PY_EXT_RE = /\.pyi?$/i;
const LUAU_EXT_RE = /\.luau?$/i;
const RS_EXT_RE = /\.rs$/i;
const GO_EXT_RE = /\.go$/i;
const SQL_EXT_RE = /\.(?:sql|hs|elm|ada)$/i;
const HASH_EXT_RE = /\.(?:sh|bash|zsh|rb|ya?ml|toml|r|exs?|nim|gd|prisma|gql|graphql)$/i;
const JS_LIKE_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;
export const BARREL_EXT_RE = /\/index\.(?:mts|cts|mjs|cjs|tsx?|jsx?)$/i;
export const CALL_RELATIONS = new Set([
    "calls",
    "references",
    "imports",
    "reexports",
    "instantiates",
    "extends",
    "implements",
]);
export const ENTRYPOINT_NAMES = new Set([
    "main",
    "init",
    "setup",
    "teardown",
    "default",
    "handler",
    "register",
    "bootstrap",
]);
export const ENTRYPOINT_PATH_RE = /(?:^|\/)(?:bin|cli|scripts)\//i;

const JS_REGEX_PRECEDING_KEYWORDS = new Set([
    "return",
    "case",
    "throw",
    "typeof",
    "in",
    "of",
    "void",
    "delete",
    "new",
    "yield",
    "await",
    "else",
    "do",
    "export",
    "default",
]);
const JS_CONTROL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);

const JS_KEYWORDS = new Set([
    "await",
    "break",
    "case",
    "catch",
    "class",
    "const",
    "continue",
    "debugger",
    "default",
    "delete",
    "do",
    "else",
    "enum",
    "export",
    "extends",
    "false",
    "finally",
    "for",
    "from",
    "function",
    "if",
    "implements",
    "import",
    "in",
    "instanceof",
    "interface",
    "let",
    "new",
    "null",
    "of",
    "package",
    "private",
    "protected",
    "public",
    "return",
    "static",
    "super",
    "switch",
    "this",
    "throw",
    "true",
    "try",
    "type",
    "typeof",
    "undefined",
    "var",
    "void",
    "while",
    "with",
    "yield",
    "as",
    "async",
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
    "Promise",
    "Symbol",
    "BigInt",
    "Error",
    "TypeError",
    "RangeError",
    "SyntaxError",
    "console",
    "process",
    "Buffer",
    "globalThis",
    "window",
    "document",
    "URL",
    "Intl",
    "Reflect",
    "Proxy",
    "Uint8Array",
    "Int32Array",
    "Float64Array",
    "ArrayBuffer",
    "DataView",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
    "queueMicrotask",
    "fetch",
    "parseInt",
    "parseFloat",
    "isNaN",
    "isFinite",
    "encodeURIComponent",
    "decodeURIComponent",
    "require",
    "module",
    "exports",
    "arguments",
    "NaN",
    "Infinity",
]);

const PY_KEYWORDS = new Set([
    "False",
    "None",
    "True",
    "and",
    "as",
    "assert",
    "async",
    "await",
    "break",
    "class",
    "continue",
    "def",
    "del",
    "elif",
    "else",
    "except",
    "finally",
    "for",
    "from",
    "global",
    "if",
    "import",
    "in",
    "is",
    "lambda",
    "nonlocal",
    "not",
    "or",
    "pass",
    "raise",
    "return",
    "try",
    "while",
    "with",
    "yield",
    "print",
    "len",
    "range",
    "int",
    "str",
    "float",
    "bool",
    "list",
    "dict",
    "set",
    "tuple",
    "min",
    "max",
    "sum",
    "abs",
    "sorted",
    "enumerate",
    "zip",
    "map",
    "filter",
    "any",
    "all",
    "isinstance",
    "type",
    "open",
    "Exception",
    "ValueError",
    "TypeError",
    "KeyError",
    "RuntimeError",
    "self",
    "cls",
    "super",
]);

const LUAU_KEYWORDS = new Set([
    "and",
    "break",
    "do",
    "else",
    "elseif",
    "end",
    "false",
    "for",
    "function",
    "if",
    "in",
    "local",
    "nil",
    "not",
    "or",
    "repeat",
    "return",
    "then",
    "true",
    "until",
    "while",
    "continue",
    "type",
    "export",
    "print",
    "pairs",
    "ipairs",
    "next",
    "tostring",
    "tonumber",
    "typeof",
    "pcall",
    "xpcall",
    "error",
    "assert",
    "select",
    "unpack",
    "math",
    "string",
    "table",
    "os",
    "coroutine",
    "utf8",
    "bit32",
    "task",
    "script",
    "game",
    "workspace",
    "require",
    "self",
]);

export const PURE_INIT_NODE_TYPES = new Set([
    "arrow_function",
    "function_expression",
    "function",
    "generator_function",
    "number",
    "string",
    "template_string",
    "true",
    "false",
    "null",
    "undefined",
    "regex",
    "identifier",
    "array",
    "object",
    "unary_expression",
    "binary_expression",
    "parenthesized_expression",
    "ternary_expression",
    "conditional_expression",
    "member_expression",
    "subscript_expression",
    "pair",
    "spread_element",
    "computed_property_name",
]);

export const OP_ALIASES = new Map([
    ["change-signature", "change-signature"],
    ["changesignature", "change-signature"],
    ["change_signature", "change-signature"],
    ["extract", "extract"],
    ["extract-function", "extract"],
    ["prune-dead", "prune-dead"],
    ["prunedead", "prune-dead"],
    ["prune_dead", "prune-dead"],
    ["split-file", "split-file"],
    ["splitfile", "split-file"],
    ["split_file", "split-file"],
]);

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export function decodeStrictUtf8(buf, label = "file") {
    try {
        return { text: UTF8_DECODER.decode(buf), error: null };
    } catch {
        return { text: null, error: `Refusing to edit non-UTF-8 or binary file: ${label}` };
    }
}

export function normalizeRel(p) {
    return String(p || "")
        .replace(/\\/g, "/")
        .replace(/^\.\//, "")
        .replace(/^\/+/, "");
}

export function langOfFile(rel) {
    if (PY_EXT_RE.test(rel)) return "py";
    if (LUAU_EXT_RE.test(rel)) return "luau";
    return "js";
}

export function keywordsForLang(lang) {
    if (lang === "py") return PY_KEYWORDS;
    if (lang === "luau") return LUAU_KEYWORDS;
    return JS_KEYWORDS;
}

export function defaultOmittedExpr(lang) {
    if (lang === "py") return "None";
    if (lang === "luau") return "nil";
    return "undefined";
}

export function computeRelSpecifier(fromFileRel, toFileRel, keepExt = true) {
    let rel = posix.relative(posix.dirname(toPosixPath(fromFileRel)), toPosixPath(toFileRel));
    if (!rel.startsWith(".")) rel = `./${rel}`;
    return keepExt ? rel : rel.replace(/\.(?:mts|cts|mjs|cjs|tsx?|jsx?|luau|lua|py)$/i, "");
}

export function buildSpecifierVariants(fromFileRel, toFileRel) {
    const withExt = computeRelSpecifier(fromFileRel, toFileRel, true);
    const noExt = computeRelSpecifier(fromFileRel, toFileRel, false);
    const set = new Set([withExt, noExt]);
    if (/\.(?:ts|tsx|mts|cts)$/i.test(toFileRel)) {
        set.add(withExt.replace(/\.([mc])?ts(x)?$/i, ".$1js$2"));
    }
    if (BARREL_EXT_RE.test(toFileRel)) {
        const dirSpec = noExt.replace(/\/index$/i, "") || ".";
        set.add(dirSpec);
        set.add(dirSpec === "." ? "./" : `${dirSpec}/`);
    }
    return set;
}

/**
 * Extract trailing ES import attributes clause (e.g. ` with { type: "json" }`)
 * from a Tree-sitter `import_statement` node, preserving exact source text.
 */
export function collectImportAttributesClause(node, content) {
    if (!node) return "";
    const srcNode = node.childForFieldName?.("source");
    if (!srcNode) return "";
    const tail = content.slice(srcNode.endIndex, node.endIndex).replace(/;\s*$/, "").trimEnd();
    return tail && /^\s*(?:with|assert)\s*\{/.test(tail) ? tail : "";
}

/**
 * BFS backwards through `reexports` edges to find all barrel files and their ids
 * that re-export any of `defIds` / `defFiles`.
 */
export function collectBarrelReexportChain(graph, defIds, defFiles, { excludeInterfaceDispatch = true } = {}) {
    const nodeById = new Map((graph?.nodes ?? []).map((n) => [n.id, n]));
    const barrelIds = new Set();
    const barrelFiles = new Set(defFiles);
    const reexportByDstId = new Map();
    const reexportByDstFile = new Map();
    for (const e of graph?.edges ?? []) {
        if (e.relation !== "reexports") continue;
        if (excludeInterfaceDispatch && e.confidence === "interface_dispatch") continue;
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
    const queue = [...[...defIds].map((id) => ({ id, file: "" })), ...[...defFiles].map((file) => ({ id: "", file }))];
    for (let qi = 0; qi < queue.length; qi++) {
        const cur = queue[qi];
        const edges = [
            ...(cur.id ? (reexportByDstId.get(cur.id) ?? []) : []),
            ...(cur.file ? (reexportByDstFile.get(cur.file) ?? []) : []),
        ];
        for (const e of edges) {
            const srcId = e.source ?? e.from;
            const fromRel = normalizeRel(nodeById.get(srcId)?.path || nodeById.get(srcId)?.file);
            if (srcId) barrelIds.add(srcId);
            if (fromRel) barrelFiles.add(fromRel);
            const nextId = srcId && !visitedIds.has(srcId) ? srcId : "";
            const nextFile = fromRel && !visitedFiles.has(fromRel) ? fromRel : "";
            if (nextId) visitedIds.add(nextId);
            if (nextFile) visitedFiles.add(nextFile);
            if (nextId || nextFile) queue.push({ id: nextId, file: nextFile });
        }
    }
    return { nodeById, barrelIds, barrelFiles };
}

export function scanBalancedBrace(text, startIdx, dir) {
    const end = dir < 0 ? Math.max(0, startIdx - 800) : Math.min(text.length, startIdx + 4096);
    const open = dir < 0 ? "}" : "{";
    const close = dir < 0 ? "{" : "}";
    const pOpen = dir < 0 ? ")" : "(";
    const pClose = dir < 0 ? "(" : ")";
    const bOpen = dir < 0 ? "]" : "[";
    const bClose = dir < 0 ? "[" : "]";
    let brace = 0,
        paren = 0,
        bracket = 0;
    for (let i = startIdx; dir < 0 ? i >= end : i < end; i += dir) {
        const c = text[i];
        if (c === open) brace++;
        else if (c === pOpen) paren++;
        else if (c === bOpen) bracket++;
        else if (c === pClose) {
            if (paren === 0 && dir < 0) return -1;
            if (paren > 0) paren--;
        } else if (c === bClose) {
            if (bracket === 0 && dir < 0) return -1;
            if (bracket > 0) bracket--;
        } else if (c === close) {
            if (brace === 0 && paren === 0 && bracket === 0) return i;
            if (brace > 0) brace--;
        }
    }
    return -1;
}

export function checkCasUnchanged(absPath, originalBytes, rel) {
    try {
        const current = readFileSync(absPath);
        if (!current.equals(originalBytes)) {
            return `CAS conflict: ${rel} changed on disk since edit was planned; re-read before retrying.`;
        }
        return null;
    } catch (err) {
        return `CAS check failed on ${rel}: ${err instanceof Error ? err.message : String(err)}`;
    }
}

export function applyByteEdits(content, edits) {
    if (!edits || edits.length === 0) return content;
    const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
    let out = content;
    let lastStart = Infinity;
    for (const e of sorted) {
        if (e.start < 0 || e.end < e.start || e.end > content.length) {
            throw new Error(`Invalid edit span [${e.start}, ${e.end}] (length ${content.length}).`);
        }
        if (e.end > lastStart) {
            throw new Error(
                `Overlapping edits detected: [${e.start}, ${e.end}] overlaps edit starting at ${lastStart}.`,
            );
        }
        out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
        lastStart = e.start;
    }
    return out;
}

export function expandLeadingDocComment(content, startIndex) {
    let pos = startIndex;
    while (pos > 0 && (content[pos - 1] === " " || content[pos - 1] === "\t")) pos--;
    if (pos === 0 || content[pos - 1] !== "\n") return startIndex;
    let lineEnd = pos - 1;
    if (lineEnd > 0 && content[lineEnd - 1] === "\r") lineEnd--;
    let cursor = lineEnd;
    while (cursor > 0 && (content[cursor - 1] === " " || content[cursor - 1] === "\t")) cursor--;
    if (cursor >= 2 && content[cursor - 2] === "*" && content[cursor - 1] === "/") {
        const openIdx = content.lastIndexOf("/**", cursor - 2);
        if (openIdx >= 0 && content.slice(openIdx, cursor).indexOf("*/") === cursor - openIdx - 2) {
            // Confirm only whitespace precedes `/**` on its line and it isn't a file-level doc comment
            const lineStart = content.lastIndexOf("\n", openIdx - 1) + 1;
            const before = content.slice(lineStart, openIdx);
            const docText = content.slice(openIdx, cursor);
            if (/^[ \t]*$/.test(before) && !/@(?:fileoverview|module)\b/.test(docText)) {
                return lineStart;
            }
        }
    }
    return startIndex;
}

function blankRangePreservingNewlines(text, out, start, end) {
    for (let k = start; k < end; k++) {
        if (text[k] !== "\n" && text[k] !== "\r") out[k] = " ";
    }
}

function blankQuotedSpan(text, out, start, allowNewline, doubledQuoteEscape = false, keep = false) {
    const n = text.length;
    const q = text[start];
    if (!keep && q !== "\n" && q !== "\r") out[start] = " ";
    let i = start + 1;
    while (i < n && (allowNewline || text[i] !== "\n")) {
        if (doubledQuoteEscape && text[i] === q && text[i + 1] === q) {
            if (!keep) blankRangePreservingNewlines(text, out, i, i + 2);
            i += 2;
            continue;
        }
        if (!doubledQuoteEscape && text[i] === "\\" && i + 1 < n) {
            if (!keep) blankRangePreservingNewlines(text, out, i, i + 2);
            i += 2;
            continue;
        }
        const done = text[i] === q;
        if (!keep && text[i] !== "\n" && text[i] !== "\r") out[i] = " ";
        i++;
        if (done) break;
    }
    return i;
}

function blankPyStringSpan(text, out, start, { triple, isRaw, isFString }) {
    const n = text.length;
    const q = text[start];
    const openLen = triple ? 3 : 1;
    blankRangePreservingNewlines(text, out, start, Math.min(n, start + openLen));
    let i = start + openLen;
    while (i < n && (triple || text[i] !== "\n")) {
        if (!isRaw && text[i] === "\\" && i + 1 < n) {
            blankRangePreservingNewlines(text, out, i, i + 2);
            i += 2;
            continue;
        }
        if (triple && text[i] === q && text[i + 1] === q && text[i + 2] === q) {
            blankRangePreservingNewlines(text, out, i, i + 3);
            return i + 3;
        }
        if (!triple && text[i] === q) {
            out[i] = " ";
            return i + 1;
        }
        if (isFString && text[i] === "{") {
            if (text[i + 1] === "{") {
                out[i] = " ";
                out[i + 1] = " ";
                i += 2;
                continue;
            }
            out[i] = " ";
            i = maskPythonSegment(text, out, i + 1, /*stopOnCloseBrace=*/ true);
            if (i < n && text[i] === "}") {
                out[i] = " ";
                i++;
            }
            continue;
        }
        if (isFString && text[i] === "}" && text[i + 1] === "}") {
            out[i] = " ";
            out[i + 1] = " ";
            i += 2;
            continue;
        }
        if (text[i] !== "\n" && text[i] !== "\r") out[i] = " ";
        i++;
    }
    return i;
}

function readPyStringPrefix(text, quoteIdx) {
    let p = quoteIdx;
    while (p > 0 && /[rRuUbBfF]/.test(text[p - 1])) p--;
    if (p > 0 && /[A-Za-z0-9_]/.test(text[p - 1])) return { isRaw: false, isFString: false, start: quoteIdx };
    const pref = text.slice(p, quoteIdx).toLowerCase();
    if (!/^(?:r|b|u|f|rb|br|rf|fr)$/.test(pref)) return { isRaw: false, isFString: false, start: quoteIdx };
    return { isRaw: pref.includes("r"), isFString: pref.includes("f"), start: p };
}

function maskPythonSegment(text, out, start, stopOnCloseBrace = false) {
    const n = text.length;
    let i = start;
    let braceDepth = 0;
    while (i < n) {
        const ch = text[i];
        if (stopOnCloseBrace) {
            if (ch === "{") {
                braceDepth++;
                i++;
                continue;
            }
            if (ch === "}") {
                if (braceDepth === 0) return i;
                braceDepth--;
                i++;
                continue;
            }
        }
        if (ch === "#") {
            const nl = text.indexOf("\n", i);
            const end = nl < 0 ? n : nl;
            blankRangePreservingNewlines(text, out, i, end);
            i = end;
            continue;
        }
        if (ch === '"' || ch === "'") {
            const triple = text[i + 1] === ch && text[i + 2] === ch;
            const pref = readPyStringPrefix(text, i);
            i = blankPyStringSpan(text, out, i, { triple, isRaw: pref.isRaw, isFString: pref.isFString });
            continue;
        }
        i++;
    }
    return i;
}

function matchLuauLongBracketOpen(text, i) {
    if (text[i] !== "[") return -1;
    let eq = 0;
    while (i + 1 + eq < text.length && text[i + 1 + eq] === "=") eq++;
    return text[i + 1 + eq] === "[" ? eq : -1;
}

function blankLuauLongBracket(text, out, start, eq) {
    const n = text.length;
    const closeSeq = `]${"=".repeat(eq)}]`;
    const openEnd = Math.min(n, start + 2 + eq);
    blankRangePreservingNewlines(text, out, start, openEnd);
    const close = text.indexOf(closeSeq, openEnd);
    const end = close < 0 ? n : close + closeSeq.length;
    blankRangePreservingNewlines(text, out, openEnd, end);
    return end;
}

function blankLuauInterpolatedString(text, out, start) {
    const n = text.length;
    out[start] = " ";
    let i = start + 1;
    while (i < n) {
        const ch = text[i];
        if (ch === "\\" && i + 1 < n) {
            blankRangePreservingNewlines(text, out, i, i + 2);
            i += 2;
            continue;
        }
        if (ch === "`") {
            out[i] = " ";
            return i + 1;
        }
        if (ch === "{") {
            out[i] = " ";
            i = maskLuauSegment(text, out, i + 1, /*stopOnCloseBrace=*/ true);
            if (i < n && text[i] === "}") {
                out[i] = " ";
                i++;
            }
            continue;
        }
        if (ch !== "\n" && ch !== "\r") out[i] = " ";
        i++;
    }
    return i;
}

function maskLuauSegment(text, out, start, stopOnCloseBrace = false) {
    const n = text.length;
    let i = start;
    let braceDepth = 0;
    while (i < n) {
        const ch = text[i];
        if (stopOnCloseBrace) {
            if (ch === "{") {
                braceDepth++;
                i++;
                continue;
            }
            if (ch === "}") {
                if (braceDepth === 0) return i;
                braceDepth--;
                i++;
                continue;
            }
        }
        if (ch === "-" && text[i + 1] === "-") {
            const eq = matchLuauLongBracketOpen(text, i + 2);
            if (eq >= 0) {
                blankRangePreservingNewlines(text, out, i, i + 2);
                i = blankLuauLongBracket(text, out, i + 2, eq);
                continue;
            }
            const nl = text.indexOf("\n", i);
            const end = nl < 0 ? n : nl;
            blankRangePreservingNewlines(text, out, i, end);
            i = end;
            continue;
        }
        if (ch === "[") {
            const eq = matchLuauLongBracketOpen(text, i);
            if (eq >= 0) {
                i = blankLuauLongBracket(text, out, i, eq);
                continue;
            }
        }
        if (ch === '"' || ch === "'") {
            i = blankQuotedSpan(text, out, i, false);
            continue;
        }
        if (ch === "`") {
            i = blankLuauInterpolatedString(text, out, i);
            continue;
        }
        i++;
    }
    return i;
}

function tryScanJsRegexLiteral(text, start) {
    const n = text.length;
    let i = start + 1;
    let inClass = false;
    while (i < n) {
        const ch = text[i];
        if (ch === "\n" || ch === "\r") return -1;
        if (ch === "\\") {
            if (i + 1 >= n || text[i + 1] === "\n" || text[i + 1] === "\r") return -1;
            i += 2;
            continue;
        }
        if (ch === "[") inClass = true;
        else if (ch === "]") inClass = false;
        else if (ch === "/" && !inClass) {
            let end = i + 1;
            while (end < n && /[dgimsuvy]/.test(text[end])) end++;
            return end;
        }
        i++;
    }
    return -1;
}

function blankJsTemplateLiteral(text, out, start, opts) {
    const n = text.length;
    out[start] = " ";
    let i = start + 1;
    while (i < n) {
        const ch = text[i];
        if (ch === "\\" && i + 1 < n) {
            blankRangePreservingNewlines(text, out, i, i + 2);
            i += 2;
            continue;
        }
        if (ch === "`") {
            out[i] = " ";
            return i + 1;
        }
        if (ch === "$" && text[i + 1] === "{") {
            out[i] = " ";
            out[i + 1] = " ";
            i = maskJsSegment(text, out, i + 2, /*stopOnCloseBrace=*/ true, opts);
            if (i < n && text[i] === "}") {
                out[i] = " ";
                i++;
            }
            continue;
        }
        if (ch !== "\n" && ch !== "\r") out[i] = " ";
        i++;
    }
    return i;
}

function tryBlankRustRawString(text, out, start) {
    const n = text.length;
    let p = start;
    if (text[p] === "b") p++;
    if (text[p] !== "r") return -1;
    p++;
    let hashes = 0;
    while (p < n && text[p] === "#") {
        hashes++;
        p++;
    }
    if (text[p] !== '"') return -1;
    const closeSeq = `"${"#".repeat(hashes)}`;
    blankRangePreservingNewlines(text, out, start, p + 1);
    const close = text.indexOf(closeSeq, p + 1);
    const end = close < 0 ? n : close + closeSeq.length;
    blankRangePreservingNewlines(text, out, p + 1, end);
    return end;
}

function isRustLifetimeAt(text, i) {
    const next = text[i + 1];
    if (!next || !/[A-Za-z_]/.test(next)) return false;
    let j = i + 2;
    if (text[j] === "'") return false; // char literal like `'a'`
    while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) j++;
    return text[j] !== "'";
}

function isJsRegexContext(st, isJsLike, parenStack) {
    if (!isJsLike) return false;
    if (!st.prevSig) return true;
    if (st.prevSig === ")" && parenStack.length > 0 && parenStack[parenStack.length - 1] === "ctrl") return true;
    if ("([{:;,=!?&|^~+*%<>\n-/".includes(st.prevSig)) return true;
    return !st.prevWordAfterDot && JS_REGEX_PRECEDING_KEYWORDS.has(st.prevWord);
}

function resetMaskWordState(st, prevSig) {
    st.prevSig = prevSig;
    st.prevWord = "";
    st.prevWordAfterDot = false;
}

function tryMaskJsPrefixToken(text, out, i, st, opts, parenStack) {
    const ch = text[i];
    const next = text[i + 1];
    const n = text.length;
    if (ch === "/" && next === "/") {
        const nl = text.indexOf("\n", i);
        const end = nl < 0 ? n : nl;
        blankRangePreservingNewlines(text, out, i, end);
        return end;
    }
    if (ch === "/" && next === "*") {
        const close = text.indexOf("*/", i + 2);
        const end = close < 0 ? n : close + 2;
        blankRangePreservingNewlines(text, out, i, end);
        return end;
    }
    if (opts.isRust && (ch === "r" || (ch === "b" && next === "r"))) {
        const prevCh = i > 0 ? text[i - 1] : "";
        if (!/[A-Za-z0-9_]/.test(prevCh)) {
            const rawEnd = tryBlankRustRawString(text, out, i);
            if (rawEnd > i) {
                resetMaskWordState(st, '"');
                return rawEnd;
            }
        }
    }
    if (ch === "/" && isJsRegexContext(st, opts.isJsLike, parenStack)) {
        const end = tryScanJsRegexLiteral(text, i);
        if (end > i) {
            blankRangePreservingNewlines(text, out, i, end);
            resetMaskWordState(st, "/");
            return end;
        }
    }
    return -1;
}

function tryMaskJsQuotedOrTemplate(text, out, i, st, opts) {
    const ch = text[i];
    if (ch === '"') {
        resetMaskWordState(st, '"');
        return blankQuotedSpan(text, out, i, false, false, Boolean(opts.keepQuotedStrings));
    }
    if (ch === "'") {
        resetMaskWordState(st, "'");
        if (opts.isRust && isRustLifetimeAt(text, i)) return i + 1;
        return blankQuotedSpan(text, out, i, false, false, Boolean(opts.keepQuotedStrings));
    }
    if (ch === "`") {
        resetMaskWordState(st, "`");
        if (!opts.isGo) return blankJsTemplateLiteral(text, out, i, opts);
        // Go raw strings have no escapes and no interpolation.
        out[i] = " ";
        const close = text.indexOf("`", i + 1);
        const end = close < 0 ? text.length : close + 1;
        blankRangePreservingNewlines(text, out, i + 1, end);
        return end;
    }
    return -1;
}

function advanceJsMaskState(ch, st, parenStack) {
    if (ch === "(") {
        parenStack.push(!st.prevWordAfterDot && JS_CONTROL_PAREN_KEYWORDS.has(st.prevWord) ? "ctrl" : "expr");
        resetMaskWordState(st, "(");
        return;
    }
    if (ch === ")") {
        const popped = parenStack.pop();
        resetMaskWordState(st, ")");
        if (popped === "ctrl") parenStack.push("ctrl-done");
        return;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
        if (st.prevWord && /[A-Za-z0-9_$]/.test(st.prevSig)) st.prevWord += ch;
        else {
            st.prevWordAfterDot = st.prevSig === ".";
            st.prevWord = ch;
        }
        st.prevSig = ch;
    } else if (ch === "\n") {
        if (st.prevSig && !")]}`'\"".includes(st.prevSig) && !/[A-Za-z0-9_$]/.test(st.prevSig))
            resetMaskWordState(st, "\n");
    } else if (!/\s/.test(ch)) {
        if (parenStack.length > 0 && parenStack[parenStack.length - 1] === "ctrl-done" && ch !== "/") parenStack.pop();
        st.prevSig = ch;
        st.prevWord = "";
        if (ch !== ".") st.prevWordAfterDot = false;
    }
}

function maskJsSegment(text, out, start, stopOnCloseBrace, opts) {
    const n = text.length;
    let i = start;
    let braceDepth = 0;
    const st = { prevSig: "", prevWord: "", prevWordAfterDot: false };
    const parenStack = []; // tracks whether `(` belonged to control keyword (if/while/for/with)

    while (i < n) {
        const ch = text[i];
        if (stopOnCloseBrace && (ch === "{" || ch === "}")) {
            if (ch === "{") braceDepth++;
            else if (braceDepth === 0) return i;
            else braceDepth--;
            resetMaskWordState(st, ch);
            i++;
            continue;
        }
        const prefixEnd = tryMaskJsPrefixToken(text, out, i, st, opts, parenStack);
        if (prefixEnd >= 0) {
            i = prefixEnd;
            continue;
        }
        const litEnd = tryMaskJsQuotedOrTemplate(text, out, i, st, opts);
        if (litEnd >= 0) {
            i = litEnd;
            continue;
        }
        advanceJsMaskState(ch, st, parenStack);
        i++;
    }
    return i;
}

function maskHashCommentLang(text, out) {
    const n = text.length;
    let i = 0;
    while (i < n) {
        const ch = text[i];
        if (ch === "#") {
            const nl = text.indexOf("\n", i);
            const end = nl < 0 ? n : nl;
            blankRangePreservingNewlines(text, out, i, end);
            i = end;
            continue;
        }
        if (ch === '"' || ch === "'") {
            i = blankQuotedSpan(text, out, i, false);
            continue;
        }
        i++;
    }
}

function maskSqlPreservingLayout(text, out) {
    const n = text.length;
    let i = 0;
    while (i < n) {
        const ch = text[i];
        const next = text[i + 1];
        if (ch === "-" && next === "-") {
            const nl = text.indexOf("\n", i);
            const end = nl < 0 ? n : nl;
            blankRangePreservingNewlines(text, out, i, end);
            i = end;
            continue;
        }
        if (ch === "/" && next === "*") {
            const close = text.indexOf("*/", i + 2);
            const end = close < 0 ? n : close + 2;
            blankRangePreservingNewlines(text, out, i, end);
            i = end;
            continue;
        }
        if (ch === "'") {
            i = blankQuotedSpan(text, out, i, true, /*doubledQuoteEscape=*/ true);
            continue;
        }
        if (ch === '"') {
            i = blankQuotedSpan(text, out, i, false, /*doubledQuoteEscape=*/ true);
            continue;
        }
        i++;
    }
}

/**
 * Multi-language comment/string/regex masker preserving exact character offsets & newlines.
 * Accepts `"js" | "py" | "luau" | "sql" | "hash"` OR a file path / extension.
 */
export function maskCodePreservingLayout(text, langOrFile = "js", maskOpts = {}) {
    const out = text.split("");
    const spec = String(langOrFile || "js");
    if (spec === "py" || PY_EXT_RE.test(spec)) {
        maskPythonSegment(text, out, 0, false);
    } else if (spec === "luau" || spec === "lua" || LUAU_EXT_RE.test(spec)) {
        maskLuauSegment(text, out, 0, false);
    } else if (spec === "sql" || SQL_EXT_RE.test(spec)) {
        maskSqlPreservingLayout(text, out);
    } else if (spec === "hash" || HASH_EXT_RE.test(spec)) {
        maskHashCommentLang(text, out);
    } else {
        const isJsLike = spec === "js" || spec === "ts" || JS_LIKE_EXT_RE.test(spec) || !spec.includes(".");
        const isRust = RS_EXT_RE.test(spec);
        const isGo = GO_EXT_RE.test(spec);
        maskJsSegment(text, out, 0, false, {
            isJsLike,
            isRust,
            isGo,
            keepQuotedStrings: Boolean(maskOpts.keepQuotedStrings),
        });
    }
    return out.join("");
}

export function collectIdentifiersInCode(code, lang) {
    const masked = maskCodePreservingLayout(code, lang);
    const kw = keywordsForLang(lang);
    const ordered = [];
    const seen = new Set();
    const re = /(?<![A-Za-z0-9_$])([A-Za-z_$][A-Za-z0-9_$]*)(?![A-Za-z0-9_$])/g;
    let m;
    while ((m = re.exec(masked)) !== null) {
        const name = m[1];
        if (kw.has(name)) continue;
        let prev = m.index - 1;
        while (prev >= 0 && (masked[prev] === " " || masked[prev] === "\t")) prev--;
        if (prev >= 0 && masked[prev] === ".") continue;
        let next = m.index + name.length;
        while (next < masked.length && (masked[next] === " " || masked[next] === "\t")) next++;
        if (
            masked[next] === ":" &&
            masked[next + 1] !== ":" &&
            (prev < 0 || masked[prev] === "{" || masked[prev] === "," || masked[prev] === "\n")
        ) {
            continue;
        }
        if (!seen.has(name)) {
            seen.add(name);
            ordered.push(name);
        }
    }
    return ordered;
}

/**
 * Balanced delimiter scanner from `openIdx` (must point to `openChar`).
 * Respects nested `()`, `[]`, `{}`, strings, template literals, regex literals, and comments.
 */
export function findBalancedClose(text, openIdx, openChar = "(", closeChar = ")", lang = "js", preMasked = null) {
    if (openIdx < 0 || text[openIdx] !== openChar) return -1;
    const masked = preMasked ?? maskCodePreservingLayout(text, lang);
    let paren = 0,
        bracket = 0,
        brace = 0,
        target = 0;
    for (let i = openIdx; i < masked.length; i++) {
        const ch = masked[i];
        if (ch === openChar && openChar === "<") {
            target++;
            continue;
        }
        if (ch === closeChar && closeChar === ">") {
            if (i > 0 && masked[i - 1] === "=") continue; // skip =>
            target--;
            if (target === 0 && paren === 0 && bracket === 0 && brace === 0) return i;
            continue;
        }
        if (ch === "(") paren++;
        else if (ch === ")") {
            paren--;
            if (openChar === "(" && paren === 0 && bracket === 0 && brace === 0) return i;
            if (paren < 0) return -1;
        } else if (ch === "[") bracket++;
        else if (ch === "]") {
            bracket--;
            if (openChar === "[" && bracket === 0 && paren === 0 && brace === 0) return i;
            if (bracket < 0) return -1;
        } else if (ch === "{") brace++;
        else if (ch === "}") {
            brace--;
            if (openChar === "{" && brace === 0 && paren === 0 && bracket === 0) return i;
            if (brace < 0) return -1;
        }
    }
    return -1;
}

/**
 * Splits a parameter list or argument list at top-level commas, respecting nested
 * `()[]{}`, TS generics `<...>`, strings, regex literals, and comments.
 */
export function splitTopLevelDelimited(innerText, { isParamList = false, lang = "js", preMasked = null } = {}) {
    if (!innerText || !innerText.trim()) return [];
    const masked = preMasked ?? maskCodePreservingLayout(innerText, lang);
    const items = [];
    let paren = 0,
        bracket = 0,
        brace = 0,
        angle = 0;
    let inTypeAnn = false;
    let start = 0;

    for (let i = 0; i < masked.length; i++) {
        const ch = masked[i];
        if (ch === "(") paren++;
        else if (ch === ")") {
            if (paren > 0) paren--;
        } else if (ch === "[") bracket++;
        else if (ch === "]") {
            if (bracket > 0) bracket--;
        } else if (ch === "{") brace++;
        else if (ch === "}") {
            if (brace > 0) brace--;
        } else if (isParamList && ch === ":" && paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
            inTypeAnn = true;
        } else if (
            isParamList &&
            ch === "=" &&
            masked[i + 1] !== ">" &&
            paren === 0 &&
            bracket === 0 &&
            brace === 0 &&
            angle === 0
        ) {
            inTypeAnn = false;
        } else if (
            ch === "<" &&
            lang === "js" &&
            (isParamList ? inTypeAnn : /[A-Za-z0-9_$]/.test(masked[i - 1] || ""))
        ) {
            if (masked[i + 1] !== "=" && masked[i + 1] !== "<") {
                const closeA = findBalancedClose(innerText, i, "<", ">", lang, masked);
                if (closeA > i && !/[;&|]/.test(masked.slice(i + 1, closeA))) {
                    angle++;
                }
            }
        } else if (ch === ">" && angle > 0 && masked[i - 1] !== "=") {
            angle--;
        } else if (ch === "," && paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
            const raw = innerText.slice(start, i).trim();
            if (raw.length > 0) items.push({ raw, start, end: i });
            start = i + 1;
            inTypeAnn = false;
        }
    }
    const tail = innerText.slice(start).trim();
    if (tail.length > 0) items.push({ raw: tail, start, end: innerText.length });
    return items;
}

function findTopLevelChar(text, targetChar, { lang = "js", skipArrow = true, preMasked = null } = {}) {
    const masked = preMasked ?? maskCodePreservingLayout(text, lang);
    let paren = 0,
        bracket = 0,
        brace = 0,
        angle = 0;
    for (let i = 0; i < masked.length; i++) {
        const ch = masked[i];
        if (ch === "(") paren++;
        else if (ch === ")") {
            if (paren > 0) paren--;
        } else if (ch === "[") bracket++;
        else if (ch === "]") {
            if (bracket > 0) bracket--;
        } else if (ch === "{") brace++;
        else if (ch === "}") {
            if (brace > 0) brace--;
        } else if (ch === "<") angle++;
        else if (ch === ">" && masked[i - 1] !== "=") {
            if (angle > 0) angle--;
        } else if (ch === targetChar && paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
            if (
                targetChar === "=" &&
                skipArrow &&
                (masked[i + 1] === ">" ||
                    masked[i + 1] === "=" ||
                    masked[i - 1] === "=" ||
                    masked[i - 1] === "!" ||
                    masked[i - 1] === "<" ||
                    masked[i - 1] === ">")
            ) {
                continue;
            }
            return i;
        }
    }
    return -1;
}

export function extractParamMeta(rawParam, origIndex, lang = "js") {
    const raw = String(rawParam || "").trim();
    const isRest = raw.startsWith("...") || (lang === "py" && /^\*{1,2}/.test(raw));
    const masked = maskCodePreservingLayout(raw, lang);
    const eqIdx = findTopLevelChar(raw, "=", { lang, preMasked: masked });
    const hasDefault = eqIdx >= 0;
    const beforeDefault = (hasDefault ? raw.slice(0, eqIdx) : raw).trim();
    const beforeDefMasked = hasDefault ? masked.slice(0, eqIdx).trim() : masked.trim();
    const colonIdx = findTopLevelChar(beforeDefault, ":", { lang, preMasked: beforeDefMasked });
    const beforeType = (colonIdx >= 0 ? beforeDefault.slice(0, colonIdx) : beforeDefault).trim();
    const stripped = beforeType
        .replace(/^(?:(?:public|private|protected|readonly|override)\s+)+/, "")
        .replace(/^\.{3}/, "")
        .replace(/^\*{1,2}/, "")
        .replace(/\?$/, "")
        .trim();
    const name = VALID_IDENT_RE.test(stripped) ? stripped : beforeType;
    return {
        kind: "orig",
        origIndex,
        raw,
        name,
        hasDefault,
        defaultVal: hasDefault ? raw.slice(eqIdx + 1).trim() : null,
        isRest,
    };
}

export function computeDiffSummary(rel, before, after, isNewFile = false) {
    const oldLines = before ? before.split(/\r?\n/) : [];
    const newLines = after ? after.split(/\r?\n/) : [];
    if (isNewFile) return `new file (${newLines.length} lines)`;
    const ops = lineDiff(oldLines, newLines, 1000);
    if (!ops) return "over 1000 lines";
    const count = (type) => ops.filter((op) => op.type === type).length;
    const first = ops.find((op) => op.type !== "equal")?.newLine ?? 1;
    return `+${count("insert")}L / -${count("delete")}L (${count("equal") ? `from L${first}` : "whole file"})`;
}

export function resolveNewRepoFile(absRoot, realRoot, relOrAbs) {
    const absTarget = isAbsolute(relOrAbs) ? resolve(relOrAbs) : resolve(absRoot, relOrAbs);
    const relTarget = relative(absRoot, absTarget);
    if (isOutsideRelativePath(relTarget)) return { error: `Destination path escapes repository root: ${relOrAbs}` };
    if (isSensitivePath(relTarget) || isHiddenDotPath(relTarget))
        return { error: `Refusing sensitive or hidden destination path: ${relOrAbs}` };
    const targetLst = tryLstatSync(absTarget);
    if (targetLst) {
        if (targetLst.isSymbolicLink()) return { error: `Refusing symlink destination path: ${relOrAbs}` };
        if (!targetLst.isFile()) return { error: `Refusing non-regular file destination path: ${relOrAbs}` };
    }
    let anc = dirname(absTarget);
    while (!existsSync(anc) && dirname(anc) !== anc) {
        const ancLst = tryLstatSync(anc);
        if (ancLst?.isSymbolicLink()) return { error: `Refusing symlink ancestor in destination path: ${relOrAbs}` };
        anc = dirname(anc);
    }
    const realAnc = tryRealpath(anc);
    if (realAnc) {
        const ancRel = relative(realRoot, realAnc);
        if (ancRel === ".." || ancRel.startsWith("../") || ancRel.startsWith("..\\") || isAbsolute(ancRel)) {
            return { error: `Destination escapes real repository root: ${relOrAbs}` };
        }
        if (ancRel !== "" && (isSensitivePath(ancRel) || isHiddenDotPath(ancRel))) {
            return { error: `Refusing sensitive or hidden ancestor directory: ${relOrAbs}` };
        }
    }
    return { rel: normalizeRel(relTarget), abs: absTarget };
}

export async function loadOrBuildGraph(absRoot, ctxDir, opts = {}, warnings = null) {
    if (opts.graph?.nodes?.length) return opts.graph;
    let graph = loadGraphCached(ctxDir);
    if (graph?.nodes?.length) return graph;
    try {
        await ensureFreshGraph(absRoot, { contextDir: ctxDir });
        graph = loadGraphCached(ctxDir);
    } catch (err) {
        const msg = `Failed to build/refresh graph: ${err instanceof Error ? err.message : String(err)}`;
        if (Array.isArray(warnings)) warnings.push(msg);
        else if (typeof opts.onWarning === "function") opts.onWarning(msg);
        else if (process.env.PLEXER_DEBUG) process.emitWarning(msg);
    }
    return graph ?? null;
}

export function splitLinesPreservingEols(text, { dropEmpty = false } = {}) {
    const lines = [];
    const eols = [];
    let start = 0;
    for (let i = 0; i < text.length; i++) {
        if (text[i] === "\n") {
            const hasCr = i > start && text[i - 1] === "\r";
            lines.push(text.slice(start, hasCr ? i - 1 : i));
            eols.push(hasCr ? "\r\n" : "\n");
            start = i + 1;
        }
    }
    const hadTrailingNewline = text.endsWith("\n");
    if ((!hadTrailingNewline || start < text.length) && (!dropEmpty || text.length > 0)) {
        lines.push(text.slice(start));
        eols.push("");
    }
    return { lines, eols, hadTrailingNewline };
}

export function collectMissingParentDirs(targetAbs) {
    const missing = [];
    let cur = dirname(targetAbs);
    while (!existsSync(cur) && dirname(cur) !== cur) {
        missing.push(cur);
        cur = dirname(cur);
    }
    return missing;
}

export function pruneEmptyDirs(dirs) {
    for (let i = dirs.length - 1; i >= 0; i--) {
        try {
            rmdirSync(dirs[i]);
        } catch {
            /* non-empty or already gone */
        }
    }
}

function restoreStagedSnapshots(staged, createdDirs = [], absRoot = null, lspPool = null) {
    const errors = [];
    for (let i = staged.length - 1; i >= 0; i--) {
        const entry = staged[i];
        try {
            const expectedAfter = Buffer.isBuffer(entry.afterBytes)
                ? entry.afterBytes
                : Buffer.from(entry.after, "utf8");
            const lst = tryLstatSync(entry.abs);
            if (!lst) {
                if (entry.isNewFile) continue;
                errors.push(`${entry.file}: missing on disk during rollback`);
                continue;
            }
            const currentBytes = readFileSync(entry.abs);
            if (!currentBytes.equals(expectedAfter)) {
                errors.push(`${entry.file}: modified concurrently after write; skipped rollback`);
                continue;
            }
            if (entry.isNewFile) {
                const unlinked = tryUnlinkSync(entry.abs);
                if (!unlinked && tryLstatSync(entry.abs)) {
                    errors.push(`${entry.file}: failed to unlink newly created file during rollback`);
                }
            } else {
                writeFileAtomic(
                    entry.abs,
                    entry.originalBytes,
                    entry.originalMode !== undefined ? { mode: entry.originalMode } : undefined,
                );
                if (lspPool && absRoot && typeof lspPool.notifyFileChanged === "function") {
                    try {
                        lspPool.notifyFileChanged(absRoot, entry.file, entry.before, { save: true });
                    } catch {
                        /* best effort */
                    }
                }
            }
        } catch (err) {
            errors.push(`${entry.file}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    if (createdDirs.length > 0) pruneEmptyDirs(createdDirs);
    return errors;
}

/**
 * Shared impact-test runner and honest rollback coordinator across
 * `patch.js`, `rename.js`, `move.js`, and `refactor/**` (RA-070 / Q9).
 * Requires explicit `opts.test === true`.
 */
export async function runTestsAndMaybeRollback({ absRoot, ctxDir, targets, opts = {}, rollbackFn, label = "edit" }) {
    if (opts.test !== true) {
        return {
            testResult: null,
            testsFailed: false,
            rolledBack: false,
            rollbackErrors: [],
            refreshWarning: null,
            error: null,
        };
    }
    const testResult = await runImpactTests(absRoot, {
        contextDir: ctxDir,
        targets,
        ...(opts.testAll ? { all: true } : {}),
        ...(opts.strict ? { strict: true } : {}),
        ...(opts.timeoutMs !== undefined && opts.timeoutMs !== null ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.maxBytes !== undefined && opts.maxBytes !== null ? { maxBytes: opts.maxBytes } : {}),
    });
    const testsFailed = Boolean(testResult && !testResult.ok && (opts.strict || !testResult.skipped));
    if (!testsFailed) {
        return {
            testResult,
            testsFailed: false,
            rolledBack: false,
            rollbackErrors: [],
            refreshWarning: null,
            error: null,
        };
    }
    if (opts.rollbackOnFail !== true) {
        return {
            testResult,
            testsFailed: true,
            rolledBack: false,
            rollbackErrors: [],
            refreshWarning: null,
            error: `Tests failed after ${label} (exit ${testResult.exitCode}); edits preserved on disk (pass rollbackOnFail: true to revert).`,
        };
    }
    const rb = rollbackFn ? await rollbackFn() : { restoreErrors: [] };
    const restoreErrors = Array.isArray(rb) ? rb : (rb?.restoreErrors ?? []);
    let refreshWarning = null;
    if (!opts.noRefresh && existsSync(ctxDir)) {
        try {
            invalidateGraphCaches(ctxDir);
            await ensureFreshGraph(absRoot, { contextDir: ctxDir });
        } catch (err) {
            refreshWarning = err instanceof Error ? err.message : String(err);
        }
    }
    const rolledBack = restoreErrors.length === 0;
    const restoredCount = Math.max(0, targets.length - restoreErrors.length);
    return {
        testResult,
        testsFailed: true,
        rolledBack,
        rollbackErrors: restoreErrors,
        refreshWarning,
        error: `Tests failed after ${label} (exit ${testResult.exitCode}); rolled back ${restoredCount}/${targets.length} file(s).${restoreErrors.length ? ` Restore errors: ${restoreErrors.join("; ")}` : ""}`,
    };
}

/**
 * Universal Safety Contract:
 * 1. Tree-sitter syntax guard on every modified/new file (aborts with 0 writes on ANY new error)
 * 2. Dry-run by default (`opts.apply !== true`)
 * 3. Buffer CAS snapshots + atomic multi-file write + honest rollback + graph refresh + optional `--test --rollback-on-fail`
 */
export async function finalizeRefactorPlan(absRoot, ctxDir, op, rawEdits, warnings, summary, extra, opts = {}) {
    const apply = opts.apply === true;
    const edits = rawEdits.filter((e) => e.isNewFile || e.after !== e.before);

    if (edits.length === 0) {
        return {
            ok: true,
            op,
            applied: false,
            dryRun: !apply,
            rolledBack: false,
            plannedEdits: [],
            warnings,
            summary: summary || `No changes required for ${op}.`,
            ...extra,
        };
    }

    // 1. Tree-sitter post-parse syntax guard on EVERY planned edit
    let syntaxChecked = !opts.skipSyntaxGuard;
    if (!opts.skipSyntaxGuard) {
        await warmGrammars(edits.map((e) => e.abs));
        const syntaxFailures = [];
        for (const e of edits) {
            const beforeText = e.isNewFile ? "" : e.before;
            const guard = checkSyntaxDeltaSync(e.abs, beforeText, e.after);
            if (!guard) {
                syntaxChecked = false;
                warnings.push(`Syntax guard skipped for ${e.file}: grammar unavailable.`);
                continue;
            }
            if (!guard.ok) {
                syntaxFailures.push({
                    file: e.file,
                    delta: guard.delta,
                    firstErrorLine: guard.firstErrorLine,
                    firstErrorSnippet: guard.firstErrorSnippet ?? "",
                    syntaxGuard: guard,
                });
            }
        }
        if (syntaxFailures.length > 0) {
            const detail = syntaxFailures
                .map(
                    (s) =>
                        `${s.file}:L${s.firstErrorLine ?? 1}${s.firstErrorSnippet ? ` ("${s.firstErrorSnippet}")` : ""}`,
                )
                .join(", ");
            return {
                ok: false,
                op,
                applied: false,
                dryRun: !apply,
                rolledBack: false,
                syntaxChecked,
                syntaxFailures,
                plannedEdits: [],
                warnings,
                error: `syntax guard aborted ${op}: introduced syntax error(s) in ${detail}. Zero files were written.`,
            };
        }
    }

    const plannedEdits = edits.map((e) => ({
        file: e.file,
        before: e.before,
        after: e.after,
        diffSummary: e.diffSummary ?? computeDiffSummary(e.file, e.before, e.after, e.isNewFile),
        ...(e.isNewFile ? { isNewFile: true } : {}),
    }));

    // 2. Dry-run by default
    if (!apply) {
        return {
            ok: true,
            op,
            applied: false,
            dryRun: true,
            rolledBack: false,
            syntaxChecked,
            plannedEdits,
            warnings,
            summary,
            ...extra,
        };
    }

    // 3. Thread initial Buffer snapshots & run pre-write CAS verification
    const staged = [];
    for (const e of edits) {
        let originalBytes = null;
        let originalMode;
        if (!e.isNewFile) {
            originalBytes = Buffer.isBuffer(e.originalBytes) ? e.originalBytes : readFileSync(e.abs);
            const lst = tryLstatSync(e.abs);
            if (lst?.isFile()) originalMode = lst.mode & 0o777;
            const casErr = checkCasUnchanged(e.abs, originalBytes, e.file);
            if (casErr) {
                return {
                    ok: false,
                    op,
                    applied: false,
                    dryRun: false,
                    rolledBack: false,
                    conflict: true,
                    syntaxChecked,
                    plannedEdits,
                    warnings,
                    error: casErr,
                };
            }
        } else {
            const dstLst = tryLstatSync(e.abs);
            if (dstLst) {
                return {
                    ok: false,
                    op,
                    applied: false,
                    dryRun: false,
                    rolledBack: false,
                    conflict: true,
                    syntaxChecked,
                    plannedEdits,
                    warnings,
                    error: `Destination appeared concurrently before write: ${e.file}`,
                };
            }
        }
        staged.push({
            file: e.file,
            abs: e.abs,
            isNewFile: Boolean(e.isNewFile),
            originalBytes,
            originalMode,
            before: e.before,
            after: e.after,
            afterBytes: Buffer.from(e.after, "utf8"),
        });
    }

    const written = [];
    const createdDirs = [];
    const createdDirSet = new Set();
    for (const s of staged) {
        try {
            if (!s.isNewFile) {
                const casErr = checkCasUnchanged(s.abs, s.originalBytes, s.file);
                if (casErr) throw new Error(casErr);
            } else {
                const missing = collectMissingParentDirs(s.abs);
                mkdirSync(dirname(s.abs), { recursive: true });
                for (const d of missing) {
                    if (!createdDirSet.has(d)) {
                        createdDirSet.add(d);
                        createdDirs.push(d);
                    }
                }
            }
            writeFileAtomic(s.abs, s.afterBytes, s.originalMode !== undefined ? { mode: s.originalMode } : undefined);
            written.push(s);
            if (opts.lspPool && typeof opts.lspPool.notifyFileChanged === "function") {
                try {
                    opts.lspPool.notifyFileChanged(absRoot, s.file, s.after, { save: true });
                } catch {
                    /* best effort */
                }
            }
        } catch (err) {
            const restoreErrors = restoreStagedSnapshots(written, createdDirs, absRoot, opts.lspPool);
            const rolledBack = restoreErrors.length === 0;
            return {
                ok: false,
                op,
                applied: false,
                dryRun: false,
                rolledBack,
                ...(restoreErrors.length ? { rollbackErrors: restoreErrors } : {}),
                syntaxChecked,
                plannedEdits,
                warnings,
                error: `Atomic write failed on ${s.file} (${err instanceof Error ? err.message : String(err)}); rolled back ${Math.max(0, written.length - restoreErrors.length)}/${written.length} file(s).${restoreErrors.length ? ` Restore errors: ${restoreErrors.join("; ")}` : ""}`,
            };
        }
    }

    let refreshWarning = null;
    if (!opts.noRefresh && existsSync(ctxDir)) {
        try {
            invalidateGraphCaches(ctxDir);
            await ensureFreshGraph(absRoot, { contextDir: ctxDir });
        } catch (err) {
            refreshWarning = err instanceof Error ? err.message : String(err);
        }
    }

    const testOutcome = await runTestsAndMaybeRollback({
        absRoot,
        ctxDir,
        targets: staged.map((s) => s.file),
        opts,
        label: op,
        rollbackFn: () => restoreStagedSnapshots(staged, createdDirs, absRoot, opts.lspPool),
    });
    if (testOutcome.testsFailed) {
        const finalRefreshWarn = testOutcome.refreshWarning ?? refreshWarning;
        return {
            ok: false,
            op,
            applied: opts.rollbackOnFail !== true,
            dryRun: false,
            rolledBack: testOutcome.rolledBack,
            ...(testOutcome.rollbackErrors.length ? { rollbackErrors: testOutcome.rollbackErrors } : {}),
            testsFailed: true,
            testResult: testOutcome.testResult,
            testSummary: formatImpactTestResult(testOutcome.testResult),
            ...(finalRefreshWarn ? { refreshWarning: finalRefreshWarn } : {}),
            syntaxChecked,
            plannedEdits,
            warnings,
            summary,
            error: testOutcome.error,
            ...extra,
        };
    }

    return {
        ok: true,
        op,
        applied: true,
        dryRun: false,
        rolledBack: false,
        syntaxChecked,
        plannedEdits,
        warnings,
        summary,
        ...(testOutcome.testResult
            ? { testResult: testOutcome.testResult, testSummary: formatImpactTestResult(testOutcome.testResult) }
            : {}),
        ...(refreshWarning ? { refreshWarning } : {}),
        ...extra,
    };
}
