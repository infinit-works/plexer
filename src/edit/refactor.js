/**
 * Deterministic Zero-Token AST Structural Refactoring Engine (`src/edit/refactor.js`).
 *
 * Operations:
 *   - `change-signature <file:sym>`: add/remove/reorder/rename parameters & rewrite repo-wide call sites
 *   - `extract <file:Lx-Ly> <newName>`: extract lines into a helper function with dataflow params & return
 *   - `prune-dead`: iterative fixed-point removal of unreferenced private symbols & orphaned imports
 *   - `split-file <file>`: move selected/clustered symbols to a new module & rewrite repo-wide imports
 *
 * Universal Safety Contract:
 *   1. Dry-run by default (`apply: false`)
 *   2. Tree-sitter post-parse syntax guard on every modified/created file before any write
 *   3. Atomic multi-file write + optional `--test --rollback-on-fail`
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, posix, relative, resolve } from "node:path";
import { invalidateGraphCaches, loadGraphCached } from "../context/graph-store.js";
import { checkSyntaxDeltaSync, warmAstGuardGrammars } from "../graph/ast-guard.js";
import { ensureFreshGraph } from "../graph/refresh.js";
import { parseAstSync, warmHealthGrammars } from "../health/ast-slop.js";
import { classifyZone } from "../health/store.js";
import { resolvePatchTargetFile } from "./patch.js";
import { scanBalancedBrace } from "./rename.js";
import { expandLineRemoval } from "../health/autofix.js";
import { formatImpactTestResult, runImpactTests } from "../test-runner/impact-test.js";
import { isFileLikeNode, NON_CODE_FILE_NODE_KINDS, tryRealpath, tryUnlinkSync, writeFileAtomic } from "../util/fs.js";
import { qualifiedName } from "../util/graph-types.js";
import { contextDirFor, isTestPath, toPosixPath } from "../util/paths.js";
import { escapeRegExp, isHiddenDotPath, isOutsideRelativePath, isSensitivePath, parseNodeSpan, resolveSafeRepoFile } from "../util/spans.js";

const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|pyi?|luau?)$/i;
const JS_TS_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const PY_EXT_RE = /\.pyi?$/i;
const LUAU_EXT_RE = /\.luau?$/i;
const BARREL_EXT_RE = /\/index\.(?:mts|cts|mjs|cjs|tsx?|jsx?)$/i;
const CALL_RELATIONS = new Set(["calls", "references", "imports", "reexports", "instantiates", "extends", "implements"]);
const ENTRYPOINT_NAMES = new Set(["main", "init", "setup", "teardown", "default", "handler", "register", "bootstrap"]);
const ENTRYPOINT_PATH_RE = /(?:^|\/)(?:bin|cli|scripts)\//i;

const JS_KEYWORDS = new Set([
    "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete",
    "do", "else", "enum", "export", "extends", "false", "finally", "for", "from", "function", "if",
    "implements", "import", "in", "instanceof", "interface", "let", "new", "null", "of", "package",
    "private", "protected", "public", "return", "static", "super", "switch", "this", "throw", "true",
    "try", "type", "typeof", "undefined", "var", "void", "while", "with", "yield", "as", "async",
    "Math", "JSON", "Object", "Array", "Number", "String", "Boolean", "Date", "RegExp", "Map", "Set",
    "WeakMap", "WeakSet", "Promise", "Symbol", "BigInt", "Error", "TypeError", "RangeError", "SyntaxError",
    "console", "process", "Buffer", "globalThis", "window", "document", "URL", "Intl", "Reflect", "Proxy",
    "Uint8Array", "Int32Array", "Float64Array", "ArrayBuffer", "DataView", "setTimeout", "clearTimeout",
    "setInterval", "clearInterval", "queueMicrotask", "fetch", "parseInt", "parseFloat", "isNaN", "isFinite",
    "encodeURIComponent", "decodeURIComponent", "require", "module", "exports", "arguments", "NaN", "Infinity",
]);

const PY_KEYWORDS = new Set([
    "False", "None", "True", "and", "as", "assert", "async", "await", "break", "class", "continue",
    "def", "del", "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in",
    "is", "lambda", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while", "with", "yield",
    "print", "len", "range", "int", "str", "float", "bool", "list", "dict", "set", "tuple", "min", "max",
    "sum", "abs", "sorted", "enumerate", "zip", "map", "filter", "any", "all", "isinstance", "type", "open",
    "Exception", "ValueError", "TypeError", "KeyError", "RuntimeError", "self", "cls", "super",
]);

const LUAU_KEYWORDS = new Set([
    "and", "break", "do", "else", "elseif", "end", "false", "for", "function", "if", "in", "local",
    "nil", "not", "or", "repeat", "return", "then", "true", "until", "while", "continue", "type", "export",
    "print", "pairs", "ipairs", "next", "tostring", "tonumber", "typeof", "pcall", "xpcall", "error",
    "assert", "select", "unpack", "math", "string", "table", "os", "coroutine", "utf8", "bit32", "task",
    "script", "game", "workspace", "require", "self",
]);

const PURE_INIT_NODE_TYPES = new Set([
    "arrow_function", "function_expression", "function", "generator_function",
    "number", "string", "template_string", "true", "false", "null", "undefined",
    "regex", "identifier", "array", "object", "unary_expression", "binary_expression",
    "parenthesized_expression",
]);

const OP_ALIASES = new Map([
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

let rollbackSeq = 0;

function normalizeRel(p) {
    return String(p || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function langOfFile(rel) {
    if (PY_EXT_RE.test(rel)) return "py";
    if (LUAU_EXT_RE.test(rel)) return "luau";
    return "js";
}

function keywordsForLang(lang) {
    if (lang === "py") return PY_KEYWORDS;
    if (lang === "luau") return LUAU_KEYWORDS;
    return JS_KEYWORDS;
}

function defaultOmittedExpr(lang) {
    if (lang === "py") return "None";
    if (lang === "luau") return "nil";
    return "undefined";
}

function writeBytesAtomic(absPath, content) {
    const tmp = `${absPath}.plexer-ref-rb-${process.pid}-${Date.now()}-${++rollbackSeq}`;
    try {
        writeFileSync(tmp, content);
        renameSync(tmp, absPath);
    } catch (err) {
        tryUnlinkSync(tmp);
        throw err;
    }
}

function computeLineOffsets(content) {
    const offsets = [0];
    for (let i = 0; i < content.length; i++) {
        if (content[i] === "\n") offsets.push(i + 1);
    }
    offsets.push(content.length);
    return offsets;
}

function offsetToLine(offsets, idx) {
    let lo = 0, hi = offsets.length - 2;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (idx < offsets[mid]) hi = mid - 1;
        else if (idx >= offsets[mid + 1]) lo = mid + 1;
        else return mid + 1;
    }
    return Math.max(1, lo + 1);
}

function applyByteEdits(content, edits) {
    if (!edits || edits.length === 0) return content;
    const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
    let out = content;
    let lastStart = Infinity;
    for (const e of sorted) {
        if (e.end > lastStart) continue;
        out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
        lastStart = e.start;
    }
    return out;
}

function blankRangePreservingNewlines(text, out, start, end) {
    for (let k = start; k < end; k++) {
        if (text[k] !== "\n" && text[k] !== "\r") out[k] = " ";
    }
}

function blankQuotedSpan(text, out, start, allowNewline) {
    const n = text.length;
    const q = text[start];
    if (q !== "\n" && q !== "\r") out[start] = " ";
    let i = start + 1;
    while (i < n && (allowNewline || text[i] !== "\n")) {
        if (text[i] === "\\" && i + 1 < n) {
            blankRangePreservingNewlines(text, out, i, i + 2);
            i += 2;
            continue;
        }
        const done = text[i] === q;
        if (text[i] !== "\n" && text[i] !== "\r") out[i] = " ";
        i++;
        if (done) break;
    }
    return i;
}

function blankPyTripleQuote(text, out, start) {
    const n = text.length;
    const q = text[start];
    blankRangePreservingNewlines(text, out, start, Math.min(n, start + 3));
    let i = start + 3;
    while (i < n) {
        if (text[i] === "\\" && i + 1 < n) {
            blankRangePreservingNewlines(text, out, i, i + 2);
            i += 2;
            continue;
        }
        if (text[i] === q && text[i + 1] === q && text[i + 2] === q) {
            blankRangePreservingNewlines(text, out, i, i + 3);
            return i + 3;
        }
        if (text[i] !== "\n" && text[i] !== "\r") out[i] = " ";
        i++;
    }
    return i;
}

function blankJsTemplateLiteral(text, out, start) {
    const n = text.length;
    out[start] = " ";
    let i = start + 1;
    let tplBrace = 0;
    while (i < n) {
        if (text[i] === "\\" && i + 1 < n) {
            blankRangePreservingNewlines(text, out, i, i + 2);
            i += 2;
            continue;
        }
        if (tplBrace === 0 && text[i] === "`") { out[i++] = " "; break; }
        if (tplBrace === 0 && text[i] === "$" && text[i + 1] === "{") {
            out[i++] = " "; out[i++] = " "; tplBrace = 1; continue;
        }
        if (tplBrace > 0) {
            if (text[i] === "{") tplBrace++;
            else if (text[i] === "}") { tplBrace--; if (tplBrace === 0) out[i] = " "; }
            i++;
            continue;
        }
        if (text[i] !== "\n" && text[i] !== "\r") out[i] = " ";
        i++;
    }
    return i;
}

function maskPythonPreservingLayout(text, out) {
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
        if ((ch === '"' || ch === "'") && text[i + 1] === ch && text[i + 2] === ch) {
            i = blankPyTripleQuote(text, out, i);
            continue;
        }
        if (ch === '"' || ch === "'") {
            i = blankQuotedSpan(text, out, i, false);
            continue;
        }
        i++;
    }
}

function maskLuauPreservingLayout(text, out) {
    const n = text.length;
    let i = 0;
    while (i < n) {
        const ch = text[i];
        if (ch === "-" && text[i + 1] === "-") {
            if (text[i + 2] === "[" && text[i + 3] === "[") {
                const close = text.indexOf("]]", i + 4);
                const end = close < 0 ? n : close + 2;
                blankRangePreservingNewlines(text, out, i, end);
                i = end;
                continue;
            }
            const nl = text.indexOf("\n", i);
            const end = nl < 0 ? n : nl;
            blankRangePreservingNewlines(text, out, i, end);
            i = end;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
            i = blankQuotedSpan(text, out, i, ch === "`");
            continue;
        }
        i++;
    }
}

function maskJsPreservingLayout(text, out) {
    const n = text.length;
    let i = 0;
    while (i < n) {
        const ch = text[i];
        const next = text[i + 1];
        if (ch === "/" && next === "/") {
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
        if (ch === '"' || ch === "'") {
            i = blankQuotedSpan(text, out, i, false);
            continue;
        }
        if (ch === "`") {
            i = blankJsTemplateLiteral(text, out, i);
            continue;
        }
        i++;
    }
}

function maskCodePreservingLayout(text, lang = "js") {
    const out = text.split("");
    if (lang === "py") maskPythonPreservingLayout(text, out);
    else if (lang === "luau") maskLuauPreservingLayout(text, out);
    else maskJsPreservingLayout(text, out);
    return out.join("");
}

/**
 * Balanced delimiter scanner from `openIdx` (must point to `openChar`).
 * Respects nested `()`, `[]`, `{}`, strings, template literals, and comments.
 */
function findBalancedClose(text, openIdx, openChar = "(", closeChar = ")", lang = "js") {
    if (openIdx < 0 || text[openIdx] !== openChar) return -1;
    const masked = maskCodePreservingLayout(text, lang);
    let paren = 0, bracket = 0, brace = 0, target = 0;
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
 * `()[]{}`, TS generics `<...>` (in parameter lists), strings, and comments.
 */
function splitTopLevelDelimited(innerText, { isParamList = false, lang = "js" } = {}) {
    if (!innerText || !innerText.trim()) return [];
    const masked = maskCodePreservingLayout(innerText, lang);
    const items = [];
    let paren = 0, bracket = 0, brace = 0, angle = 0;
    let inTypeAnn = false;
    let start = 0;

    for (let i = 0; i < masked.length; i++) {
        const ch = masked[i];
        if (ch === "(") paren++;
        else if (ch === ")") { if (paren > 0) paren--; }
        else if (ch === "[") bracket++;
        else if (ch === "]") { if (bracket > 0) bracket--; }
        else if (ch === "{") brace++;
        else if (ch === "}") { if (brace > 0) brace--; }
        else if (isParamList && ch === ":" && paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
            inTypeAnn = true;
        } else if (isParamList && ch === "=" && masked[i + 1] !== ">" && paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
            inTypeAnn = false;
        } else if (isParamList && inTypeAnn && ch === "<") {
            angle++;
        } else if (isParamList && inTypeAnn && ch === ">" && masked[i - 1] !== "=") {
            if (angle > 0) angle--;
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

function findTopLevelChar(text, targetChar, { lang = "js", skipArrow = true } = {}) {
    const masked = maskCodePreservingLayout(text, lang);
    let paren = 0, bracket = 0, brace = 0, angle = 0;
    for (let i = 0; i < masked.length; i++) {
        const ch = masked[i];
        if (ch === "(") paren++;
        else if (ch === ")") { if (paren > 0) paren--; }
        else if (ch === "[") bracket++;
        else if (ch === "]") { if (bracket > 0) bracket--; }
        else if (ch === "{") brace++;
        else if (ch === "}") { if (brace > 0) brace--; }
        else if (ch === "<") angle++;
        else if (ch === ">" && masked[i - 1] !== "=") { if (angle > 0) angle--; }
        else if (ch === targetChar && paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
            if (targetChar === "=" && skipArrow && (masked[i + 1] === ">" || masked[i + 1] === "=" || masked[i - 1] === "=" || masked[i - 1] === "!" || masked[i - 1] === "<" || masked[i - 1] === ">")) {
                continue;
            }
            return i;
        }
    }
    return -1;
}

function extractParamMeta(rawParam, origIndex, lang = "js") {
    const raw = String(rawParam || "").trim();
    const isRest = raw.startsWith("...") || (lang === "py" && /^\*{1,2}/.test(raw));
    const eqIdx = findTopLevelChar(raw, "=", { lang });
    const hasDefault = eqIdx >= 0;
    const beforeDefault = (hasDefault ? raw.slice(0, eqIdx) : raw).trim();
    const colonIdx = findTopLevelChar(beforeDefault, ":", { lang });
    const beforeType = (colonIdx >= 0 ? beforeDefault.slice(0, colonIdx) : beforeDefault).trim();
    let stripped = beforeType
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

function computeDiffSummary(rel, before, after, isNewFile = false) {
    const oldLines = before ? before.split(/\r?\n/) : [];
    const newLines = after ? after.split(/\r?\n/) : [];
    if (isNewFile) return `new file (${newLines.length} lines)`;
    let prefix = 0;
    while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
    let suffix = 0;
    while (
        suffix < oldLines.length - prefix
        && suffix < newLines.length - prefix
        && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
    ) suffix++;
    const removed = oldLines.length - prefix - suffix;
    const added = newLines.length - prefix - suffix;
    return `+${added}L / -${removed}L (near L${prefix + 1})`;
}

function resolveNewRepoFile(absRoot, realRoot, relOrAbs) {
    const absTarget = isAbsolute(relOrAbs) ? resolve(relOrAbs) : resolve(absRoot, relOrAbs);
    const relTarget = relative(absRoot, absTarget);
    if (isOutsideRelativePath(relTarget)) return { error: `Destination path escapes repository root: ${relOrAbs}` };
    if (isSensitivePath(relTarget) || isHiddenDotPath(relTarget)) return { error: `Refusing sensitive or hidden destination path: ${relOrAbs}` };
    let anc = dirname(absTarget);
    while (!existsSync(anc) && dirname(anc) !== anc) anc = dirname(anc);
    const realAnc = tryRealpath(anc);
    if (realAnc) {
        const ancRel = relative(realRoot, realAnc);
        if (ancRel === ".." || ancRel.startsWith("../") || ancRel.startsWith("..\\") || isAbsolute(ancRel)) {
            return { error: `Destination escapes real repository root: ${relOrAbs}` };
        }
    }
    return { rel: normalizeRel(relTarget), abs: absTarget };
}

async function loadOrBuildGraph(absRoot, ctxDir, opts = {}) {
    if (opts.graph?.nodes?.length) return opts.graph;
    let graph = loadGraphCached(ctxDir);
    if (graph?.nodes?.length) return graph;
    try {
        await ensureFreshGraph(absRoot, { contextDir: opts.contextDir });
        graph = loadGraphCached(ctxDir);
    } catch { /* fallback */ }
    return graph ?? null;
}

function restoreStagedSnapshots(staged) {
    const errors = [];
    for (let i = staged.length - 1; i >= 0; i--) {
        const entry = staged[i];
        try {
            if (entry.isNewFile) {
                tryUnlinkSync(entry.abs);
            } else {
                writeBytesAtomic(entry.abs, entry.originalBytes);
            }
        } catch (err) {
            errors.push(`${entry.file}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    return errors;
}

/**
 * Universal Safety Contract:
 * 1. Tree-sitter syntax guard on every modified/new file (aborts with 0 writes on ANY new error)
 * 2. Dry-run by default (`opts.apply !== true`)
 * 3. Atomic multi-file write + graph refresh + optional `--test --rollback-on-fail`
 */
async function finalizeRefactorPlan(absRoot, ctxDir, op, rawEdits, warnings, summary, extra, opts = {}) {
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
    if (!opts.skipSyntaxGuard) {
        await warmAstGuardGrammars(edits.map((e) => e.abs));
        const syntaxFailures = [];
        for (const e of edits) {
            const beforeText = e.isNewFile ? "" : e.before;
            const guard = checkSyntaxDeltaSync(e.abs, beforeText, e.after);
            if (guard && !guard.ok) {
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
                .map((s) => `${s.file}:L${s.firstErrorLine ?? 1}${s.firstErrorSnippet ? ` ("${s.firstErrorSnippet}")` : ""}`)
                .join(", ");
            return {
                ok: false,
                op,
                applied: false,
                dryRun: !apply,
                rolledBack: false,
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
            plannedEdits,
            warnings,
            summary,
            ...extra,
        };
    }

    // 3. Capture exact original bytes and write atomically
    const staged = edits.map((e) => ({
        file: e.file,
        abs: e.abs,
        isNewFile: Boolean(e.isNewFile),
        originalBytes: e.isNewFile ? null : readFileSync(e.abs),
        after: e.after,
    }));

    const written = [];
    for (const s of staged) {
        try {
            if (s.isNewFile) mkdirSync(dirname(s.abs), { recursive: true });
            writeFileAtomic(s.abs, s.after);
            written.push(s);
        } catch (err) {
            const restoreErrors = restoreStagedSnapshots(written);
            return {
                ok: false,
                op,
                applied: false,
                dryRun: false,
                rolledBack: true,
                plannedEdits,
                warnings,
                error: `Atomic write failed on ${s.file} (${err instanceof Error ? err.message : String(err)}); rolled back ${written.length} file(s).${restoreErrors.length ? ` Restore errors: ${restoreErrors.join("; ")}` : ""}`,
            };
        }
    }

    let refreshWarning = null;
    if (!opts.noRefresh && existsSync(ctxDir)) {
        try {
            invalidateGraphCaches(ctxDir);
            await ensureFreshGraph(absRoot, { contextDir: opts.contextDir });
        } catch (err) {
            refreshWarning = err instanceof Error ? err.message : String(err);
        }
    }

    let testResult = null;
    if (opts.test) {
        testResult = await runImpactTests(absRoot, {
            contextDir: opts.contextDir,
            targets: staged.map((s) => s.file),
            ...(opts.testAll ? { all: true } : {}),
            ...(opts.strict ? { strict: true } : {}),
            ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
            ...(opts.maxBytes ? { maxBytes: opts.maxBytes } : {}),
        });
        const testsFailed = Boolean(testResult && !testResult.ok && (opts.strict || !testResult.skipped));
        if (testsFailed) {
            if (opts.rollbackOnFail === true) {
                const restoreErrors = restoreStagedSnapshots(staged);
                if (!opts.noRefresh && existsSync(ctxDir)) {
                    try {
                        invalidateGraphCaches(ctxDir);
                        await ensureFreshGraph(absRoot, { contextDir: opts.contextDir });
                    } catch { /* best-effort */ }
                }
                return {
                    ok: false,
                    op,
                    applied: false,
                    dryRun: false,
                    rolledBack: true,
                    testsFailed: true,
                    testResult,
                    testSummary: formatImpactTestResult(testResult),
                    plannedEdits,
                    warnings,
                    summary,
                    error: `Tests failed after ${op} (exit ${testResult.exitCode}); rolled back ${staged.length} file(s).${restoreErrors.length ? ` Restore errors: ${restoreErrors.join("; ")}` : ""}`,
                    ...extra,
                };
            }
            return {
                ok: false,
                op,
                applied: true,
                dryRun: false,
                rolledBack: false,
                testsFailed: true,
                testResult,
                testSummary: formatImpactTestResult(testResult),
                plannedEdits,
                warnings,
                summary,
                error: `Tests failed after ${op} (exit ${testResult.exitCode}); edits preserved on disk (pass rollbackOnFail: true to revert).`,
                ...extra,
            };
        }
    }

    return {
        ok: true,
        op,
        applied: true,
        dryRun: false,
        rolledBack: false,
        plannedEdits,
        warnings,
        summary,
        ...(testResult ? { testResult, testSummary: formatImpactTestResult(testResult) } : {}),
        ...(refreshWarning ? { refreshWarning } : {}),
        ...extra,
    };
}

// ============================================================================
// OP 1: change-signature <file:sym>
// ============================================================================

function findParamOpenIdx(content, masked, searchStart, slice, bareName, lang) {
    const nameRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(bareName)}(?![A-Za-z0-9_$])`, "g");
    for (let m = nameRe.exec(slice); m !== null; m = nameRe.exec(slice)) {
        let p = searchStart + m.index + bareName.length;
        while (p < content.length && /\s/.test(masked[p])) p++;
        if (masked[p] === "=") {
            p++;
            while (p < content.length && /\s/.test(masked[p])) p++;
            const fnLead = /^(?:async\s+)?(?:function\s*\*?\s*(?:[A-Za-z_$][\w$]*\s*)?)?/.exec(masked.slice(p));
            if (fnLead) p += fnLead[0].length;
        }
        if (masked[p] === "<") {
            const closeAngle = findBalancedClose(content, p, "<", ">", lang);
            if (closeAngle > p) {
                p = closeAngle + 1;
                while (p < content.length && /\s/.test(masked[p])) p++;
            }
        }
        if (masked[p] === "(") return p;
    }
    const fallback = slice.indexOf("(");
    return fallback >= 0 ? searchStart + fallback : -1;
}

function trySkipInlineObjectType(content, masked, bracePos, bodyEnd, lang) {
    const closeB = findBalancedClose(content, bracePos, "{", "}", lang);
    if (closeB <= bracePos) return -1;
    let after = closeB + 1;
    while (after < bodyEnd && /\s/.test(masked[after])) after++;
    const next = masked[after];
    const isReturnContinuation = next === "{" || (next === "=" && masked[after + 1] === ">")
        || next === "|" || next === "&" || next === "[";
    return isReturnContinuation ? closeB + 1 : -1;
}

function skipTsReturnTypeAnnotation(content, masked, startPos, bodyEnd, lang) {
    let p = startPos;
    while (p < bodyEnd && /\s/.test(masked[p])) p++;
    if (masked[p] !== ":") return p;
    p++;
    let angle = 0, paren = 0, bracket = 0;
    while (p < bodyEnd) {
        const ch = masked[p];
        if (ch === "<") angle++;
        else if (ch === ">" && angle > 0) angle--;
        else if (ch === "(") paren++;
        else if (ch === ")" && paren > 0) paren--;
        else if (ch === "[") bracket++;
        else if (ch === "]" && bracket > 0) bracket--;
        else if (angle === 0 && paren === 0 && bracket === 0) {
            if (ch === "=" && masked[p + 1] === ">") break;
            if (ch === "{") {
                const nextPos = trySkipInlineObjectType(content, masked, p, bodyEnd, lang);
                if (nextPos > p) { p = nextPos; continue; }
                break;
            }
        }
        p++;
    }
    return p;
}

function resolveJsBodySpan(content, masked, closeIdx, defaultEnd, lang) {
    const p = skipTsReturnTypeAnnotation(content, masked, closeIdx + 1, defaultEnd, lang);
    const rest = masked.slice(p, Math.min(masked.length, defaultEnd));
    const braceRel = rest.indexOf("{");
    const arrowRel = rest.indexOf("=>");
    if (braceRel < 0) return { bodyStart: arrowRel >= 0 ? p + arrowRel + 2 : closeIdx + 1, bodyEnd: defaultEnd };
    if (arrowRel >= 0 && arrowRel < braceRel && !rest.slice(arrowRel + 2).trimStart().startsWith("{")) {
        return { bodyStart: p + arrowRel + 2, bodyEnd: defaultEnd };
    }
    const braceAbs = p + braceRel;
    const closeBrace = findBalancedClose(content, braceAbs, "{", "}", lang);
    return closeBrace > braceAbs
        ? { bodyStart: braceAbs + 1, bodyEnd: closeBrace }
        : { bodyStart: closeIdx + 1, bodyEnd: defaultEnd };
}

function findFunctionParamSpan(content, startLine, endLine, symName, lang) {
    const offsets = computeLineOffsets(content);
    const searchStart = offsets[Math.max(0, startLine - 1)] ?? 0;
    const searchEnd = offsets[Math.min(offsets.length - 1, Math.min(endLine, startLine + 6))] ?? content.length;
    const masked = maskCodePreservingLayout(content, lang);
    const slice = masked.slice(searchStart, searchEnd);
    const bareName = symName.split(/[.#]/).pop() || symName;

    const openIdx = findParamOpenIdx(content, masked, searchStart, slice, bareName, lang);
    if (openIdx < 0) return null;
    const closeIdx = findBalancedClose(content, openIdx, "(", ")", lang);
    if (closeIdx < 0) return null;

    const defaultEnd = offsets[Math.min(offsets.length - 1, endLine)] ?? content.length;
    const { bodyStart, bodyEnd } = lang === "js"
        ? resolveJsBodySpan(content, masked, closeIdx, defaultEnd, lang)
        : { bodyStart: closeIdx + 1, bodyEnd: defaultEnd };
    return { openIdx, closeIdx, bodyStart, bodyEnd };
}

function collectJsCallerForms(content, bareName, defRel, callerRel, targetFiles) {
    const forms = [];
    const masked = maskCodePreservingLayout(content, "js");
    const escaped = escapeRegExp(bareName);
    const allowedSpecs = new Set();
    for (const tf of targetFiles && targetFiles.size > 0 ? targetFiles : [defRel]) {
        for (const variant of buildSpecifierVariants(callerRel, tf)) allowedSpecs.add(variant);
    }
    const specResolvesToTarget = (spec) => allowedSpecs.has(String(spec || "").trim());
    const namedRe = new RegExp(`^\\s*${escaped}(?:\\s+as\\s+([A-Za-z_$][\\w$]*))?\\s*$`);
    const cjsNamedRe = new RegExp(`^\\s*${escaped}(?:\\s*:\\s*([A-Za-z_$][\\w$]*))?\\s*$`);

    for (const m of content.matchAll(/\bimport\s+(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
        if (m[2].startsWith(".") && !specResolvesToTarget(m[2])) continue;
        for (const s of m[1].split(",")) {
            const sm = namedRe.exec(s);
            if (sm) forms.push({ kind: "direct", ident: sm[1] || bareName });
        }
    }
    for (const m of content.matchAll(/\bimport\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*["']([^"']+)["']/g)) {
        if (specResolvesToTarget(m[2])) forms.push({ kind: "member", owner: m[1], ident: bareName });
    }
    for (const m of content.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\s*\(\s*["']([^"']+)["']\s*\)/g)) {
        if (m[2].startsWith(".") && !specResolvesToTarget(m[2])) continue;
        for (const s of m[1].split(",")) {
            const sm = cjsNamedRe.exec(s);
            if (sm) forms.push({ kind: "direct", ident: sm[1] || bareName });
        }
    }
    for (const m of content.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*["']([^"']+)["']\s*\)/g)) {
        if (specResolvesToTarget(m[2])) forms.push({ kind: "member", owner: m[1], ident: bareName });
    }
    if (forms.length === 0 && new RegExp(`(?<![A-Za-z0-9_$])${escaped}\\s*\\(`).test(masked)) {
        forms.push({ kind: "direct", ident: bareName });
    }
    return forms;
}

function collectPyCallerForms(content, bareName, symName, hasPyImplicitReceiver) {
    const forms = [];
    const escaped = escapeRegExp(bareName);
    const partRe = new RegExp(`^\\s*${escaped}(?:\\s+as\\s+([A-Za-z_][\\w]*))?\\s*$`);
    for (const m of content.matchAll(/\bfrom\s+[\w.]+\s+import\s+([^\n]+)/g)) {
        for (const part of m[1].split(",")) {
            const sm = partRe.exec(part);
            if (sm) forms.push({ kind: "direct", ident: sm[1] || bareName });
        }
    }
    if (hasPyImplicitReceiver || symName.includes(".")) forms.push({ kind: "anyMember", ident: bareName });
    if (forms.length === 0) forms.push({ kind: "direct", ident: bareName });
    return forms;
}

function collectCallerLocalForms(content, symName, defRel, callerRel, lang, { targetFiles = null, hasPyImplicitReceiver = false } = {}) {
    const bareName = symName.split(/[.#]/).pop() || symName;
    if (callerRel === defRel) {
        const selfForms = [{ kind: "direct", ident: bareName }];
        if (symName.includes(".")) selfForms.push({ kind: "member", owner: "this", ident: bareName });
        if ((lang === "py" && (hasPyImplicitReceiver || symName.includes("."))) || lang === "luau") {
            selfForms.push({ kind: "anyMember", ident: bareName });
        }
        return selfForms;
    }
    const forms = lang === "js"
        ? collectJsCallerForms(content, bareName, defRel, callerRel, targetFiles)
        : lang === "py"
            ? collectPyCallerForms(content, bareName, symName, hasPyImplicitReceiver)
            : [{ kind: "direct", ident: bareName }, { kind: "anyMember", ident: bareName }];

    const seen = new Set();
    return forms.filter((f) => {
        const k = `${f.kind}:${f.owner || ""}:${f.ident}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
    });
}

function transformCallArgList(rawArgs, slots, lang, siteLabel, warnings, { skipImplicitSelf = false } = {}) {
    for (const arg of rawArgs) {
        const t = arg.raw.trim();
        if (t.startsWith("...") || (lang === "py" && /^\*{1,2}/.test(t))) {
            warnings.push(`Skipped call site ${siteLabel} containing spread argument (${t.slice(0, 24)}).`);
            return null;
        }
    }
    const OMITTED = Symbol("omitted");
    const mapped = [];
    for (const slot of slots) {
        if (slot.kind === "orig") {
            if (skipImplicitSelf && slot.origIndex === 0) continue;
            const argIdx = skipImplicitSelf ? slot.origIndex - 1 : slot.origIndex;
            mapped.push(argIdx >= 0 && argIdx < rawArgs.length ? rawArgs[argIdx].raw : OMITTED);
        } else if (slot.kind === "added") {
            if (slot.passArg !== undefined && slot.passArg !== null) {
                mapped.push(String(slot.passArg));
            } else if (!slot.hasDefault) {
                mapped.push(defaultOmittedExpr(lang));
            } else {
                mapped.push(OMITTED);
            }
        }
    }
    while (mapped.length > 0 && mapped[mapped.length - 1] === OMITTED) mapped.pop();
    const fallback = defaultOmittedExpr(lang);
    return mapped.map((v) => (v === OMITTED ? fallback : v)).join(", ");
}

function isTsMethodOrInterfaceReturnTypeDecl(masked, matchStart, closeIdx) {
    // Check prefix back to the nearest statement/block boundary (`\n`, `;`, `{`).
    let stmtStart = matchStart - 1;
    while (stmtStart >= 0 && masked[stmtStart] !== "\n" && masked[stmtStart] !== ";" && masked[stmtStart] !== "{") {
        stmtStart--;
    }
    const prefix = masked.slice(stmtStart + 1, matchStart).trim();
    if (!/^(?:(?:export|declare|abstract|public|private|protected|static|readonly|override|async|get|set)\s+)*$/.test(prefix)) {
        return false;
    }
    // Scan return type after `:` respecting nested `<...>`, `(...)`, `{...}`, `[...]`
    let i = closeIdx + 1;
    while (i < masked.length && /\s/.test(masked[i])) i++;
    if (masked[i] !== ":") return false;
    i++;
    let angle = 0, paren = 0, brace = 0, bracket = 0;
    const limit = Math.min(masked.length, i + 400);
    for (; i < limit; i++) {
        const ch = masked[i];
        if (ch === "<") angle++;
        else if (ch === ">" && angle > 0) angle--;
        else if (ch === "(") paren++;
        else if (ch === ")" && paren > 0) paren--;
        else if (ch === "[") bracket++;
        else if (ch === "]" && bracket > 0) bracket--;
        else if (ch === "{") {
            if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
                // Distinguish method body `{` vs inline object return type `{ a: number };`
                let depth = 1;
                let j = i + 1;
                while (j < limit && depth > 0) {
                    if (masked[j] === "{") depth++;
                    else if (masked[j] === "}") depth--;
                    j++;
                }
                while (j < limit && (masked[j] === " " || masked[j] === "\t")) j++;
                if (masked[j] === ";" || masked[j] === "\n" || masked[j] === "\r" || masked[j] === "}" || j >= masked.length) {
                    return true;
                }
                return true;
            }
            brace++;
        } else if (ch === "}" && brace > 0) {
            brace--;
        } else if ((ch === ";" || ch === "\n") && angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
            if (ch === ";") return true;
            // Newline after return type in declaration position (e.g. interface without semicolon or brace on next line)
            let k = i + 1;
            while (k < limit && /\s/.test(masked[k])) k++;
            if (masked[k] === "{" || masked[k] === "}" || /^[A-Za-z_$]/.test(masked[k] || "")) return true;
        }
    }
    return false;
}

function findAndRewriteCallSitesInFile(content, rel, defRel, defParamOpenIdx, symName, slots, lang, warnings, callOpts = {}) {
    const { targetFiles = null, hasPyImplicitReceiver = false } = callOpts;
    const forms = collectCallerLocalForms(content, symName, defRel, rel, lang, { targetFiles, hasPyImplicitReceiver });
    if (forms.length === 0) return [];
    const masked = maskCodePreservingLayout(content, lang);
    const offsets = computeLineOffsets(content);
    const edits = [];
    const seenOpens = new Set();
    const memberSep = lang === "luau" ? "[.:]" : "\\.";

    for (const form of forms) {
        let re;
        if (form.kind === "direct") {
            re = new RegExp(`(?<![A-Za-z0-9_$.])${escapeRegExp(form.ident)}(?![A-Za-z0-9_$])`, "g");
        } else if (form.kind === "member") {
            re = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(form.owner)}\\s*${memberSep}\\s*${escapeRegExp(form.ident)}(?![A-Za-z0-9_$])`, "g");
        } else {
            re = new RegExp(`${memberSep}\\s*${escapeRegExp(form.ident)}(?![A-Za-z0-9_$])`, "g");
        }
        let m;
        while ((m = re.exec(masked)) !== null) {
            const matchStart = m.index;
            const matchEnd = matchStart + m[0].length;
            // Skip declaration headers: `function foo(`, `def foo(`, `local function foo(`, `function Obj:foo(`
            const beforeSlice = masked.slice(Math.max(0, matchStart - 40), matchStart);
            if (/\b(?:function\*?|def|class)\s+$/.test(beforeSlice)) continue;
            if (lang === "luau" && /\bfunction\s+[A-Za-z_][A-Za-z0-9_.]*\s*$/.test(beforeSlice)) continue;
            if (form.kind === "direct" && (lang === "luau" ? /(?:\?\.|\.|->|:)\s*$/ : /(?:\?\.|\.|->)\s*$/).test(beforeSlice)) continue;

            let p = matchEnd;
            while (p < masked.length && /\s/.test(masked[p])) p++;
            // Skip optional TS generic type args in call: foo<string>(...)
            if (lang === "js" && masked[p] === "<") {
                const closeAngle = findBalancedClose(content, p, "<", ">", lang);
                if (closeAngle > p) {
                    let q = closeAngle + 1;
                    while (q < masked.length && /\s/.test(masked[q])) q++;
                    if (masked[q] === "(") p = q;
                }
            }
            if (masked[p] !== "(") continue;
            if (rel === defRel && p === defParamOpenIdx) continue;
            if (seenOpens.has(p)) continue;

            const closeIdx = findBalancedClose(content, p, "(", ")", lang);
            if (closeIdx < 0) continue;

            // Skip method definitions like `foo(a, b) {`, arrow functions `(a, b) =>`, or TS declarations `foo(a: number): Ret {` / `;`
            const afterClose = masked.slice(closeIdx + 1, Math.min(masked.length, closeIdx + 48)).trimStart();
            if (afterClose.startsWith("{") || afterClose.startsWith("=>")) continue;
            if (lang === "js" && afterClose.startsWith(":") && isTsMethodOrInterfaceReturnTypeDecl(masked, matchStart, closeIdx)) continue;

            seenOpens.add(p);
            edits.push({
                start: p + 1,
                end: closeIdx,
                lineNum: offsetToLine(offsets, p),
            });
        }
    }
    if (edits.length === 0) return [];

    // Build nesting tree so nested calls like f(f(1, 2), 3) rewrite bottom-up without overlapping spans
    const childrenByIdx = edits.map(() => []);
    const isChild = new Array(edits.length).fill(false);
    for (let i = 0; i < edits.length; i++) {
        let bestParent = -1;
        let bestSpan = Infinity;
        for (let j = 0; j < edits.length; j++) {
            if (i === j) continue;
            if (edits[j].start <= edits[i].start && edits[i].end <= edits[j].end) {
                const span = edits[j].end - edits[j].start;
                if (span < bestSpan || (span === bestSpan && j < bestParent)) {
                    bestSpan = span;
                    bestParent = j;
                }
            }
        }
        if (bestParent >= 0) {
            childrenByIdx[bestParent].push(i);
            isChild[i] = true;
        }
    }

    const resolveNode = (idx) => {
        const node = edits[idx];
        const childEdits = [];
        for (const childIdx of childrenByIdx[idx]) {
            const c = resolveNode(childIdx);
            if (c) childEdits.push(c);
        }
        let inner = content.slice(node.start, node.end);
        if (childEdits.length > 0) {
            const relEdits = childEdits.map((c) => ({
                start: c.start - node.start,
                end: c.end - node.start,
                replacement: c.replacement,
            }));
            inner = applyByteEdits(inner, relEdits);
        }
        const rawArgs = splitTopLevelDelimited(inner, { isParamList: false, lang });
        const rewritten = transformCallArgList(rawArgs, slots, lang, `${rel}:L${node.lineNum}`, warnings, {
            skipImplicitSelf: hasPyImplicitReceiver,
        });
        if (rewritten !== null && rewritten !== inner.trim()) {
            return { start: node.start, end: node.end, replacement: rewritten };
        }
        if (childEdits.length > 0) {
            return { start: node.start, end: node.end, replacement: inner };
        }
        return null;
    };

    const topEdits = [];
    for (let i = 0; i < edits.length; i++) {
        if (isChild[i]) continue;
        const resolved = resolveNode(i);
        if (resolved) topEdits.push(resolved);
    }
    return topEdits;
}

function applyParamRenames(slots, renameSpecs, label) {
    const bodyRenames = [];
    for (const rSpec of renameSpecs) {
        const parts = String(rSpec).split(":");
        if (parts.length !== 2 || !VALID_IDENT_RE.test(parts[0].trim()) || !VALID_IDENT_RE.test(parts[1].trim())) {
            return { error: `Invalid renameParam "${rSpec}". Expected "old:new".` };
        }
        const [oldP, newP] = [parts[0].trim(), parts[1].trim()];
        const slot = slots.find((s) => s.name === oldP);
        if (!slot) {
            return { error: `Parameter "${oldP}" not found in ${label}.` };
        }
        slot.raw = slot.raw.replace(new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(oldP)}(?![A-Za-z0-9_$])`), newP);
        slot.name = newP;
        bodyRenames.push({ oldP, newP });
    }
    return { bodyRenames };
}

function applyRemoveAndReorderSlots(slots, rawRemoves, rawReorder, label) {
    let cur = slots;
    const applyRemove = () => {
        for (const rem of rawRemoves) {
            const remStr = String(rem).trim();
            let idx = cur.findIndex((s) => s.name === remStr);
            if (idx < 0 && /^\d+$/.test(remStr)) {
                const num = Number(remStr);
                if (num >= 0 && num < cur.length) idx = num;
            }
            if (idx < 0) return `Parameter "${remStr}" not found in ${label}.`;
            cur.splice(idx, 1);
        }
        return null;
    };
    const applyReorder = () => {
        if (!rawReorder || rawReorder.length === 0) return null;
        const used = new Set();
        const next = [];
        for (const item of rawReorder) {
            let idx = cur.findIndex((s, i) => !used.has(i) && s.name === item);
            if (idx < 0 && /^\d+$/.test(item)) {
                const num = Number(item);
                if (num >= 0 && num < cur.length && !used.has(num)) idx = num;
            }
            if (idx < 0) {
                return `Reorder parameter "${item}" not found in ${label} (${cur.map((s) => s.name).join(", ")}).`;
            }
            used.add(idx);
            next.push(cur[idx]);
        }
        for (let i = 0; i < cur.length; i++) {
            if (!used.has(i)) next.push(cur[i]);
        }
        cur = next;
        return null;
    };

    const removeSet = new Set(rawRemoves.map((r) => String(r).trim()));
    const reorderFirst = Boolean(rawReorder && rawReorder.some((r) => removeSet.has(r)));
    const firstErr = reorderFirst ? applyReorder() : applyRemove();
    if (firstErr) return { error: firstErr };
    const secondErr = reorderFirst ? applyRemove() : applyReorder();
    if (secondErr) return { error: secondErr };
    return { slots: cur };
}

function applyParamAdditions(slots, addSpecs, opts, { lang, warnings }) {
    let addedNeedsCallUpdate = false;
    const isArrPass = Array.isArray(opts.passArg);
    const passList = isArrPass
        ? opts.passArg
        : (opts.passArg !== undefined && opts.passArg !== null ? [opts.passArg] : []);
    let addIdx = 0;
    for (const addRaw of addSpecs) {
        const trimmed = String(addRaw).trim();
        if (!trimmed) continue;
        const meta = extractParamMeta(trimmed, -1, lang);
        const slotPassArg = isArrPass
            ? (addIdx < passList.length ? passList[addIdx] : undefined)
            : (passList.length === 1 && !meta.hasDefault ? passList[0] : (addIdx === 0 ? passList[0] : undefined));
        addIdx++;
        const slot = {
            kind: "added",
            raw: trimmed,
            name: meta.name,
            hasDefault: meta.hasDefault,
            isRest: meta.isRest,
            passArg: slotPassArg,
        };
        if (slotPassArg !== undefined && slotPassArg !== null) {
            addedNeedsCallUpdate = true;
        } else if (!meta.hasDefault) {
            addedNeedsCallUpdate = true;
            warnings.push(`Added parameter "${trimmed}" has no default value and no passArg; call sites will pass ${defaultOmittedExpr(lang)}.`);
        }
        const restIdx = slots.findIndex((s) => s.isRest);
        if (restIdx >= 0 && !slot.isRest) slots.splice(restIdx, 0, slot);
        else slots.push(slot);
    }
    return addedNeedsCallUpdate;
}

function classifyJsObjectShorthand(bodyMasked, startIdx, endIdx) {
    let prevIdx = startIdx - 1;
    while (prevIdx >= 0 && /\s/.test(bodyMasked[prevIdx])) prevIdx--;
    let nextIdx = endIdx;
    while (nextIdx < bodyMasked.length && /\s/.test(bodyMasked[nextIdx])) nextIdx++;
    const prevCh = prevIdx >= 0 ? bodyMasked[prevIdx] : "";
    const nextCh = nextIdx < bodyMasked.length ? bodyMasked[nextIdx] : "";
    if (nextCh === ":" && bodyMasked[nextIdx + 1] !== ":" && (prevIdx < 0 || prevCh === "{" || prevCh === ",")) {
        return "skip";
    }
    if ((prevCh !== "{" && prevCh !== ",") || (nextCh !== "}" && nextCh !== ",")) {
        return "rename";
    }
    const braceIdx = scanBalancedBrace(bodyMasked, prevIdx, -1);
    if (braceIdx < 0) return "rename";
    const beforeBrace = bodyMasked.slice(Math.max(0, braceIdx - 60), braceIdx).trimEnd();
    const closeIdx = scanBalancedBrace(bodyMasked, braceIdx + 1, 1);
    const afterClose = closeIdx >= 0 ? bodyMasked.slice(closeIdx + 1, Math.min(bodyMasked.length, closeIdx + 48)) : "";
    if (/\b(?:const|let|var)\s*$/.test(beforeBrace) || /^\s*=(?!=|>)/.test(afterClose)) {
        return "skip";
    }
    if (/\b(?:return|yield|await|default)\s*$/.test(beforeBrace) || /(?:=>|[=(,:?[&|!+\-*/])\s*$/.test(beforeBrace)) {
        return "shorthand";
    }
    return "rename";
}

function buildSignatureBodyRenameEdits(defBefore, paramSpan, bodyRenames, lang) {
    const edits = [];
    if (bodyRenames.length === 0 || paramSpan.bodyEnd <= paramSpan.bodyStart) return edits;
    const bodyRaw = defBefore.slice(paramSpan.bodyStart, paramSpan.bodyEnd);
    const bodyMasked = maskCodePreservingLayout(bodyRaw, lang);
    for (const { oldP, newP } of bodyRenames) {
        const re = new RegExp(`(?<![A-Za-z0-9_$.])${escapeRegExp(oldP)}(?![A-Za-z0-9_$])`, "g");
        let m;
        while ((m = re.exec(bodyMasked)) !== null) {
            const absStart = paramSpan.bodyStart + m.index;
            const absEnd = absStart + oldP.length;
            if (lang === "js") {
                const action = classifyJsObjectShorthand(bodyMasked, m.index, m.index + oldP.length);
                if (action === "skip") continue;
                if (action === "shorthand") {
                    edits.push({ start: absStart, end: absEnd, replacement: `${oldP}: ${newP}` });
                    continue;
                }
            } else {
                let p = m.index - 1;
                while (p >= 0 && (bodyMasked[p] === " " || bodyMasked[p] === "\t")) p--;
                let q = m.index + oldP.length;
                while (q < bodyMasked.length && (bodyMasked[q] === " " || bodyMasked[q] === "\t")) q++;
                if (bodyMasked[q] === ":" && bodyMasked[q + 1] !== ":" && (p < 0 || bodyMasked[p] === "{" || bodyMasked[p] === "," || bodyMasked[p] === "\n")) {
                    continue;
                }
            }
            edits.push({ start: absStart, end: absEnd, replacement: newP });
        }
    }
    return edits;
}

function collectSignatureCandidateFiles(graph, defRel, defNodes) {
    const candidateFiles = new Set([defRel]);
    const barrelFiles = new Set([defRel]);
    if (!graph?.edges?.length) return { candidateFiles, barrelFiles };
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    const defIds = new Set(defNodes.map((n) => n.id));
    const barrelIds = new Set();
    const reexportByDstId = new Map();
    const reexportByDstFile = new Map();
    for (const e of graph.edges) {
        if (e.relation !== "reexports") continue;
        const dstId = e.target;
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
    const visitedFiles = new Set([defRel]);
    const queue = [
        ...[...defIds].map((id) => ({ id, file: "" })),
        { id: "", file: defRel },
    ];
    for (let qi = 0; qi < queue.length; qi++) {
        const cur = queue[qi];
        const edges = [
            ...(cur.id ? (reexportByDstId.get(cur.id) ?? []) : []),
            ...(cur.file ? (reexportByDstFile.get(cur.file) ?? []) : []),
        ];
        for (const e of edges) {
            const srcId = e.source;
            const fromRel = normalizeRel(nodeById.get(srcId)?.path || nodeById.get(srcId)?.file);
            if (srcId) barrelIds.add(srcId);
            if (fromRel) {
                barrelFiles.add(fromRel);
                candidateFiles.add(fromRel);
            }
            const nextId = srcId && !visitedIds.has(srcId) ? srcId : "";
            const nextFile = fromRel && !visitedFiles.has(fromRel) ? fromRel : "";
            if (nextId) visitedIds.add(nextId);
            if (nextFile) visitedFiles.add(nextFile);
            if (nextId || nextFile) queue.push({ id: nextId, file: nextFile });
        }
    }
    for (const e of graph.edges) {
        if (!CALL_RELATIONS.has(e.relation)) continue;
        const fromNode = nodeById.get(e.source);
        if (!fromNode || NON_CODE_FILE_NODE_KINDS.has(fromNode.kind)) continue;
        const fromRel = normalizeRel(fromNode.path || fromNode.file);
        if (!fromRel || !CODE_EXT_RE.test(fromRel)) continue;
        const toRel = normalizeRel(nodeById.get(e.target)?.path || nodeById.get(e.target)?.file);
        if (defIds.has(e.target) || barrelIds.has(e.target) || barrelFiles.has(toRel)) {
            candidateFiles.add(fromRel);
        }
    }
    return { candidateFiles, barrelFiles };
}

async function runChangeSignature(absRoot, realRoot, ctxDir, posArgs, opts) {
    const spec = String(posArgs[0] || opts.target || "").trim();
    if (!spec) {
        return { ok: false, op: "change-signature", error: "Missing target. Expected <file:symbol> or unambiguous <symbol>." };
    }
    const colon = spec.lastIndexOf(":");
    if (colon === 0) {
        return { ok: false, op: "change-signature", error: `Invalid target "${spec}". Expected <file:symbol> or unambiguous <symbol>.` };
    }

    const graph = await loadOrBuildGraph(absRoot, ctxDir, opts);
    const matchNodeName = (n, qLower) => {
        const nm = String(n.name || "").toLowerCase();
        const qual = String(qualifiedName(n) || n.name || "").toLowerCase();
        const ownerQual = n.owner ? `${n.owner}.${n.name}`.toLowerCase() : "";
        return nm === qLower || qual === qLower || ownerQual === qLower || qual.endsWith(`.${qLower}`);
    };

    let symSpec = "";
    let defRel = "";
    let defAbs = "";
    let defNodes = [];

    if (colon > 0) {
        const filePart = spec.slice(0, colon).trim();
        symSpec = spec.slice(colon + 1).trim();
        if (!symSpec) {
            return { ok: false, op: "change-signature", error: `Missing symbol name in "${spec}".` };
        }
        const fileRes = resolvePatchTargetFile(absRoot, realRoot, graph, filePart);
        if (fileRes.error) return { ok: false, op: "change-signature", error: fileRes.error };
        defRel = fileRes.rel;
        defAbs = fileRes.abs;
        const qLower = symSpec.toLowerCase();
        defNodes = (graph?.nodes ?? []).filter((n) => normalizeRel(n.path || n.file) === defRel && !isFileLikeNode(n) && matchNodeName(n, qLower));
        if (defNodes.length === 0) {
            return { ok: false, op: "change-signature", error: `Symbol "${symSpec}" not found in ${defRel}.` };
        }
        if (defNodes.length > 1) {
            return {
                ok: false,
                op: "change-signature",
                error: `Symbol "${symSpec}" is ambiguous in ${defRel}: ${defNodes.map((n) => `${n.name} (${n.span})`).join(", ")}.`,
            };
        }
    } else {
        symSpec = spec;
        const qLower = symSpec.toLowerCase();
        const callableKinds = new Set(["function", "method", "constructor", "arrow_function"]);
        const allMatches = (graph?.nodes ?? []).filter((n) => {
            if (isFileLikeNode(n)) return false;
            const rel = normalizeRel(n.path || n.file);
            return Boolean(rel && CODE_EXT_RE.test(rel) && matchNodeName(n, qLower));
        });
        const preferred = allMatches.filter((n) => callableKinds.has(String(n.kind || "").toLowerCase()));
        defNodes = preferred.length > 0 ? preferred : allMatches;
        if (defNodes.length === 0) {
            return { ok: false, op: "change-signature", error: `Symbol "${symSpec}" not found in graph. Expected <file:symbol> or unambiguous <symbol>.` };
        }
        if (defNodes.length > 1) {
            const choices = defNodes.slice(0, 8).map((n) => `${normalizeRel(n.path || n.file)}:${n.name}${n.span ? ` (${n.span})` : ""}`).join(", ");
            return {
                ok: false,
                op: "change-signature",
                error: `Symbol "${symSpec}" is ambiguous (${defNodes.length} matches). Specify <file:symbol>: ${choices}.`,
            };
        }
        const fileRes = resolvePatchTargetFile(absRoot, realRoot, graph, normalizeRel(defNodes[0].path || defNodes[0].file));
        if (fileRes.error) return { ok: false, op: "change-signature", error: fileRes.error };
        defRel = fileRes.rel;
        defAbs = fileRes.abs;
    }

    const lang = langOfFile(defRel);
    const defBefore = readFileSync(defAbs, "utf8");

    const defNode = defNodes[0];
    const span = parseNodeSpan(defNode);
    if (!span) return { ok: false, op: "change-signature", error: `Symbol "${symSpec}" in ${defRel} has no line span.` };

    const paramSpan = findFunctionParamSpan(defBefore, span.start, span.end, defNode.name, lang);
    if (!paramSpan) {
        return { ok: false, op: "change-signature", error: `Could not locate parameter list for ${defRel}:${defNode.name}.` };
    }

    const origInner = defBefore.slice(paramSpan.openIdx + 1, paramSpan.closeIdx);
    const origItems = splitTopLevelDelimited(origInner, { isParamList: true, lang });
    let slots = origItems.map((it, idx) => extractParamMeta(it.raw, idx, lang));
    const hasPyImplicitReceiver = lang === "py" && slots.length > 0 && (slots[0].name === "self" || slots[0].name === "cls");
    const warnings = [];
    const label = `${defRel}:${defNode.name}`;

    const renameSpecs = opts.renameParam ? (Array.isArray(opts.renameParam) ? opts.renameParam : [opts.renameParam]) : [];
    const renameRes = applyParamRenames(slots, renameSpecs, label);
    if (renameRes.error) return { ok: false, op: "change-signature", error: renameRes.error };

    const rawRemoves = opts.removeParam !== undefined && opts.removeParam !== null
        ? (Array.isArray(opts.removeParam) ? opts.removeParam : [opts.removeParam])
        : [];
    const rawReorder = opts.reorder
        ? (Array.isArray(opts.reorder) ? opts.reorder : String(opts.reorder).split(",").map((s) => s.trim()).filter(Boolean))
        : null;
    const slotRes = applyRemoveAndReorderSlots(slots, rawRemoves, rawReorder, label);
    if (slotRes.error) return { ok: false, op: "change-signature", error: slotRes.error };
    slots = slotRes.slots;

    const addSpecs = opts.addParam ? (Array.isArray(opts.addParam) ? opts.addParam : [opts.addParam]) : [];
    const addedNeedsCallUpdate = applyParamAdditions(slots, addSpecs, opts, { lang, warnings });

    const newParamInner = slots.map((s) => s.raw).join(", ");
    const orderOrCountChanged = rawRemoves.length > 0 || Boolean(rawReorder?.length) || addedNeedsCallUpdate;

    const defEdits = [];
    if (newParamInner !== origInner) {
        defEdits.push({ start: paramSpan.openIdx + 1, end: paramSpan.closeIdx, replacement: newParamInner });
    }
    defEdits.push(...buildSignatureBodyRenameEdits(defBefore, paramSpan, renameRes.bodyRenames, lang));

    const sigCandidates = orderOrCountChanged
        ? collectSignatureCandidateFiles(graph, defRel, defNodes)
        : { candidateFiles: new Set([defRel]), barrelFiles: new Set([defRel]) };
    const { candidateFiles, barrelFiles } = sigCandidates;

    const plannedRaw = [];
    let callSitesUpdated = 0;

    for (const rel of [...candidateFiles].sort()) {
        const safe = resolveSafeRepoFile(absRoot, realRoot, rel);
        if (!safe) continue;
        const before = rel === defRel ? defBefore : readFileSync(safe.realFile, "utf8");
        let after = rel === defRel && defEdits.length > 0 ? applyByteEdits(before, defEdits) : before;
        if (orderOrCountChanged) {
            const callEdits = findAndRewriteCallSitesInFile(
                after, rel, defRel, paramSpan.openIdx, defNode.name, slots, langOfFile(rel), warnings,
                { targetFiles: barrelFiles, hasPyImplicitReceiver },
            );
            callSitesUpdated += callEdits.length;
            if (callEdits.length > 0) after = applyByteEdits(after, callEdits);
        }
        if (after !== before) {
            plannedRaw.push({
                file: rel,
                abs: safe.realFile,
                before,
                after,
                diffSummary: computeDiffSummary(rel, before, after),
            });
        }
    }

    const summary = `change-signature ${defRel}:${defNode.name}(${origInner.trim()}) -> (${newParamInner}) across ${plannedRaw.length} file(s), ${callSitesUpdated} call site(s) updated`;
    return finalizeRefactorPlan(
        absRoot, ctxDir, "change-signature", plannedRaw, warnings, summary,
        { symbol: `${defRel}:${defNode.name}`, callSitesUpdated, newSignature: `${defNode.name}(${newParamInner})` },
        opts,
    );
}

// ============================================================================
// OP 2: extract <file:Lx-Ly> <newName>
// ============================================================================

const ENCLOSING_FN_TYPES = new Set([
    "function_declaration", "generator_function_declaration", "function_expression",
    "arrow_function", "method_definition", "function_definition",
]);

function detectIndentUnit(lines) {
    for (const l of lines) {
        const m = /^(\t| {2,4})\S/.exec(l);
        if (m) return m[1];
    }
    return "    ";
}

function collectIdentifiersInCode(code, lang) {
    const masked = maskCodePreservingLayout(code, lang);
    const kw = keywordsForLang(lang);
    const ordered = [];
    const seen = new Set();
    const re = /(?<![A-Za-z0-9_$])([A-Za-z_$][A-Za-z0-9_$]*)(?![A-Za-z0-9_$])/g;
    let m;
    while ((m = re.exec(masked)) !== null) {
        const name = m[1];
        if (kw.has(name)) continue;
        // Skip member property access `.foo`
        let prev = m.index - 1;
        while (prev >= 0 && (masked[prev] === " " || masked[prev] === "\t")) prev--;
        if (prev >= 0 && masked[prev] === ".") continue;
        // Skip object property key `{ foo: bar }` (not ternary)
        let next = m.index + name.length;
        while (next < masked.length && (masked[next] === " " || masked[next] === "\t")) next++;
        if (masked[next] === ":" && masked[next + 1] !== ":" && (prev < 0 || masked[prev] === "{" || masked[prev] === "," || masked[prev] === "\n")) {
            continue;
        }
        if (!seen.has(name)) {
            seen.add(name);
            ordered.push(name);
        }
    }
    return ordered;
}

function collectDeclaredAndMutatedVars(code, lang) {
    const masked = maskCodePreservingLayout(code, lang);
    const kw = keywordsForLang(lang);
    const declared = [];
    const declSet = new Set();
    const mutated = [];
    const mutSet = new Set();
    const addDecl = (name, mutable = false) => {
        if (!name || kw.has(name) || !VALID_IDENT_RE.test(name) || declSet.has(name)) return;
        declSet.add(name);
        declared.push({ name, mutable });
    };
    const addMut = (name) => {
        if (!name || kw.has(name) || !VALID_IDENT_RE.test(name) || mutSet.has(name)) return;
        mutSet.add(name);
        mutated.push(name);
    };

    if (lang === "js") {
        const simpleDeclRe = /\b(const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
        for (const m of masked.matchAll(simpleDeclRe)) addDecl(m[2], m[1] !== "const");
        const destrObjRe = /\b(const|let|var)\s*\{([^}]+)\}\s*=/g;
        for (const m of masked.matchAll(destrObjRe)) {
            for (const part of m[2].split(",")) {
                const cleaned = part.split("=")[0].trim();
                const aliasM = /:\s*([A-Za-z_$][\w$]*)$/.exec(cleaned);
                addDecl(aliasM ? aliasM[1] : cleaned.replace(/^\.{3}/, "").trim(), m[1] !== "const");
            }
        }
        const destrArrRe = /\b(const|let|var)\s*\[([^\]]+)\]\s*=/g;
        for (const m of masked.matchAll(destrArrRe)) {
            for (const part of m[2].split(",")) {
                const cleaned = part.split("=")[0].replace(/^\.{3}/, "").trim();
                addDecl(cleaned, m[1] !== "const");
            }
        }
        const fnDeclRe = /\bfunction\*?\s+([A-Za-z_$][\w$]*)\s*\(/g;
        for (const m of masked.matchAll(fnDeclRe)) addDecl(m[1], false);
        // Assignments & mutations: `x = ...`, `x += ...`, `x++`, `++x`
        const assignRe = /(?<![A-Za-z0-9_$.])([A-Za-z_$][\w$]*)\s*(?:\+=|-=|\*=|\/=|%=|\|\|=|&&=|\?\?=|=(?!=|>))/g;
        for (const m of masked.matchAll(assignRe)) {
            const before = masked.slice(Math.max(0, m.index - 12), m.index);
            if (/\b(?:const|let|var)\s+$/.test(before)) continue;
            addMut(m[1]);
        }
        const incRe = /(?:\+\+|--)\s*([A-Za-z_$][\w$]*)|(?<![A-Za-z0-9_$.])([A-Za-z_$][\w$]*)\s*(?:\+\+|--)/g;
        for (const m of masked.matchAll(incRe)) addMut(m[1] || m[2]);
    } else if (lang === "py") {
        const pyAssignRe = /(?:^|\n)[ \t]*([A-Za-z_][\w]*)(?:\s*:\s*[^=\n]+)?\s*(?:\+=|-=|\*=|\/=|=(?!=))/g;
        for (const m of masked.matchAll(pyAssignRe)) {
            const isAug = /[+\-*/]=/.test(m[0]);
            if (isAug) addMut(m[1]);
            else { addDecl(m[1], true); addMut(m[1]); }
        }
    } else if (lang === "luau") {
        const localRe = /\blocal\s+(?:function\s+)?([A-Za-z_][\w]*(?:\s*,\s*[A-Za-z_][\w]*)*)/g;
        for (const m of masked.matchAll(localRe)) {
            for (const nm of m[1].split(",")) addDecl(nm.trim(), true);
        }
        const assignRe = /(?<![A-Za-z0-9_$.])([A-Za-z_][\w]*)\s*(?:\+=|-=|\*=|\/=|\.\.=|=(?!=))/g;
        for (const m of masked.matchAll(assignRe)) {
            const before = masked.slice(Math.max(0, m.index - 10), m.index);
            if (/\blocal\s+$/.test(before)) continue;
            addMut(m[1]);
        }
    }
    return { declared, declSet, mutated, mutSet };
}

function findEnclosingFunctionInAst(root, content, startLine, endLine, lang) {
    let best = null;
    const stack = [root];
    while (stack.length > 0) {
        const node = stack.pop();
        if (!node) continue;
        const s = (node.startPosition?.row ?? 0) + 1;
        const e = (node.endPosition?.row ?? s - 1) + 1;
        if (s > startLine || e < endLine) continue;
        for (let i = (node.namedChildCount || 0) - 1; i >= 0; i--) stack.push(node.namedChild(i));
        const isFn = ENCLOSING_FN_TYPES.has(node.type)
            || (lang === "luau" && /function/.test(node.type) && !/call/.test(node.type));
        const endOk = lang === "py" ? e >= endLine : e > endLine;
        if (!isFn || s >= startLine || !endOk) continue;
        if (best && (e - s) >= (best.endLine - best.startLine)) continue;
        let topNode = node;
        while (topNode.parent && topNode.parent.type !== "program" && topNode.parent.type !== "module" && topNode.parent.type !== "chunk") {
            if (topNode.parent.type === "class_body") break;
            topNode = topNode.parent;
        }
        const fnText = content.slice(node.startIndex, Math.min(node.endIndex, node.startIndex + 160));
        const paramNode = node.childForFieldName?.("parameters") ?? node.childForFieldName?.("parameter");
        best = {
            startLine: s,
            endLine: e,
            insertBeforeIndex: topNode.startIndex,
            insertBeforeLine: (topNode.startPosition?.row ?? 0) + 1,
            isMethod: node.type === "method_definition",
            isAsync: /\basync\b/.test(fnText.split("{")[0].split("=>")[0]),
            paramText: paramNode ? content.slice(paramNode.startIndex, paramNode.endIndex) : "",
        };
    }
    return best;
}

function findEnclosingFunctionInfo(root, content, startLine, endLine, lang, graph, rel) {
    if (root) {
        const best = findEnclosingFunctionInAst(root, content, startLine, endLine, lang);
        if (best) return best;
    }

    // 2. Fallback to Plexer graph nodes
    if (graph?.nodes?.length) {
        let best = null;
        for (const n of graph.nodes) {
            if (normalizeRel(n.path || n.file) !== rel || isFileLikeNode(n)) continue;
            if (!["function", "method"].includes(String(n.kind || "").toLowerCase())) continue;
            const sp = parseNodeSpan(n);
            const spEndOk = sp && (lang === "py" ? sp.end >= endLine : sp.end > endLine);
            if (!sp || sp.start >= startLine || !spEndOk) continue;
            if (!best || (sp.end - sp.start) < (best.endLine - best.startLine)) {
                const offsets = computeLineOffsets(content);
                const headerLine = content.slice(offsets[sp.start - 1], offsets[sp.start]);
                best = {
                    startLine: sp.start,
                    endLine: sp.end,
                    insertBeforeIndex: offsets[sp.start - 1],
                    insertBeforeLine: sp.start,
                    isMethod: n.kind === "method",
                    isAsync: /\basync\b/.test(headerLine),
                    paramText: headerLine,
                };
            }
        }
        if (best) return best;
    }
    return null;
}

function extractParamNamesFromHeader(headerText, lang) {
    const open = headerText.indexOf("(");
    if (open < 0) {
        const arrow = /^([A-Za-z_$][\w$]*)\s*=>/.exec(headerText.trim());
        return arrow ? [arrow[1]] : [];
    }
    const close = findBalancedClose(headerText, open, "(", ")", lang);
    if (close < 0) return [];
    const inner = headerText.slice(open + 1, close);
    const items = splitTopLevelDelimited(inner, { isParamList: true, lang });
    const names = [];
    for (let i = 0; i < items.length; i++) {
        const meta = extractParamMeta(items[i].raw, i, lang);
        if (VALID_IDENT_RE.test(meta.name)) {
            if (!(lang === "py" && (meta.name === "self" || meta.name === "cls"))) names.push(meta.name);
        } else {
            // Destructured param `{ a, b }`
            for (const id of collectIdentifiersInCode(meta.name, lang)) names.push(id);
        }
    }
    return names;
}

function analyzeExtractScope({ fnLines, relStart, relEnd, enclosing, lang, warnings }) {
    const beforeCode = fnLines.slice(0, relStart).join("\n");
    const selectedLines = fnLines.slice(relStart, relEnd + 1);
    const selectedCode = selectedLines.join("\n");
    const afterCode = fnLines.slice(relEnd + 1).join("\n");

    const fnParams = extractParamNamesFromHeader(enclosing.paramText || fnLines[0], lang);
    const beforeVarsInfo = collectDeclaredAndMutatedVars(beforeCode, lang);
    const enclosingVars = [];
    const enclosingVarSet = new Set();
    for (const p of fnParams) {
        if (!enclosingVarSet.has(p)) { enclosingVarSet.add(p); enclosingVars.push(p); }
    }
    for (const d of beforeVarsInfo.declared) {
        if (!enclosingVarSet.has(d.name)) { enclosingVarSet.add(d.name); enclosingVars.push(d.name); }
    }

    const selectedRefs = new Set(collectIdentifiersInCode(selectedCode, lang));
    const selectedInfo = collectDeclaredAndMutatedVars(selectedCode, lang);
    const afterRefs = new Set(collectIdentifiersInCode(afterCode, lang));
    const afterInfo = collectDeclaredAndMutatedVars(afterCode, lang);
    const maskedSelected = maskCodePreservingLayout(selectedCode, lang);

    const params = [];
    for (const v of enclosingVars) {
        if (!selectedRefs.has(v) && !selectedInfo.mutSet.has(v)) continue;
        if (selectedInfo.declSet.has(v)) {
            const firstIdx = maskedSelected.search(new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(v)}(?![A-Za-z0-9_$])`));
            const declPrefix = selectedCode.slice(Math.max(0, firstIdx - 12), Math.max(0, firstIdx));
            if (/\b(?:const|let|var|local)\s+$/.test(declPrefix)) continue;
        }
        params.push(v);
    }

    const outputs = [];
    const outputOrigin = new Map();
    for (const d of selectedInfo.declared) {
        if (afterRefs.has(d.name) && !outputOrigin.has(d.name)) {
            outputs.push(d.name);
            outputOrigin.set(d.name, "new");
        }
    }
    for (const mName of selectedInfo.mutated) {
        if (enclosingVarSet.has(mName) && afterRefs.has(mName) && !outputOrigin.has(mName)) {
            outputs.push(mName);
            outputOrigin.set(mName, "existing");
        }
    }

    const needsAsync = enclosing.isAsync && /\bawait\b/.test(maskedSelected);
    const usesThis = lang === "js" && /\bthis\b/.test(maskedSelected);
    const nonEmptySel = selectedLines.map((l) => l.trim()).filter(Boolean);
    const hasTailReturn = outputs.length === 0 && nonEmptySel.length > 0 && /^return\b/.test(nonEmptySel[nonEmptySel.length - 1]);
    if (!hasTailReturn && /\breturn\b/.test(maskedSelected)) {
        warnings.push("Extracted region contains a return statement; verify control flow after extraction.");
    }

    return { selectedLines, params, outputs, outputOrigin, afterInfo, needsAsync, usesThis, hasTailReturn };
}

function formatExtractedHelperLines({ newName, lang, selectedLines, paramList, outputs, needsAsync, insertAsMethod, helperBaseIndent, indentUnit }) {
    let minIndent = Infinity;
    for (const l of selectedLines) {
        if (!l.trim()) continue;
        const m = /^([ \t]*)/.exec(l);
        if (m) minIndent = Math.min(minIndent, m[1].length);
    }
    if (!Number.isFinite(minIndent)) minIndent = 0;

    const bodyIndent = helperBaseIndent + indentUnit;
    const bodyLines = selectedLines.map((l) => (l.trim() ? bodyIndent + l.slice(minIndent) : ""));
    if (outputs.length === 1) {
        bodyLines.push(`${bodyIndent}return ${outputs[0]}${lang === "js" ? ";" : ""}`);
    } else if (outputs.length > 1) {
        if (lang === "js") bodyLines.push(`${bodyIndent}return { ${outputs.join(", ")} };`);
        else if (lang === "py") bodyLines.push(`${bodyIndent}return (${outputs.join(", ")})`);
        else bodyLines.push(`${bodyIndent}return ${outputs.join(", ")}`);
    }

    if (lang === "py") {
        const asyncKw = needsAsync ? "async " : "";
        return [`${helperBaseIndent}${asyncKw}def ${newName}(${paramList}):`, ...bodyLines, ""];
    }
    if (lang === "luau") {
        return [`${helperBaseIndent}local function ${newName}(${paramList})`, ...bodyLines, `${helperBaseIndent}end`, ""];
    }
    const asyncKw = needsAsync ? "async " : "";
    const header = insertAsMethod
        ? `${helperBaseIndent}${asyncKw}${newName}(${paramList}) {`
        : `${helperBaseIndent}${asyncKw}function ${newName}(${paramList}) {`;
    return [header, ...bodyLines, `${helperBaseIndent}}`, ""];
}

function formatExtractedCallLines({ callExpr, callIndent, lang, hasTailReturn, outputs, outputOrigin, afterMutSet }) {
    const semi = lang === "js" ? ";" : "";
    if (hasTailReturn) return [`${callIndent}return ${callExpr}${semi}`];
    if (outputs.length === 0) return [`${callIndent}${callExpr}${semi}`];
    if (outputs.length === 1) {
        const v = outputs[0];
        if (outputOrigin.get(v) !== "new") return [`${callIndent}${v} = ${callExpr}${semi}`];
        if (lang === "js") return [`${callIndent}${afterMutSet.has(v) ? "let" : "const"} ${v} = ${callExpr};`];
        if (lang === "py") return [`${callIndent}${v} = ${callExpr}`];
        return [`${callIndent}local ${v} = ${callExpr}`];
    }
    const newOuts = outputs.filter((v) => outputOrigin.get(v) === "new");
    const existingOuts = outputs.filter((v) => outputOrigin.get(v) === "existing");
    if (lang === "py") return [`${callIndent}${outputs.join(", ")} = ${callExpr}`];
    if (lang === "js") {
        if (existingOuts.length === 0) {
            const anyMut = outputs.some((v) => afterMutSet.has(v));
            return [`${callIndent}${anyMut ? "let" : "const"} { ${outputs.join(", ")} } = ${callExpr};`];
        }
        if (newOuts.length === 0) return [`${callIndent}({ ${outputs.join(", ")} } = ${callExpr});`];
        return [`${callIndent}let ${newOuts.join(", ")};`, `${callIndent}({ ${outputs.join(", ")} } = ${callExpr});`];
    }
    if (existingOuts.length === 0) return [`${callIndent}local ${outputs.join(", ")} = ${callExpr}`];
    if (newOuts.length === 0) return [`${callIndent}${outputs.join(", ")} = ${callExpr}`];
    return [`${callIndent}local ${newOuts.join(", ")}`, `${callIndent}${outputs.join(", ")} = ${callExpr}`];
}

async function runExtract(absRoot, realRoot, ctxDir, posArgs, opts) {
    const targetSpec = String(posArgs[0] || opts.target || "").trim();
    const newName = String(posArgs[1] || opts.name || opts.newName || "").trim();
    if (!VALID_IDENT_RE.test(newName)) {
        return { ok: false, op: "extract", error: `Invalid helper function name "${newName}".` };
    }
    const colon = targetSpec.lastIndexOf(":");
    if (colon <= 0) {
        return { ok: false, op: "extract", error: `Invalid extract target "${targetSpec}". Expected <file:Lx-Ly>.` };
    }
    const filePart = targetSpec.slice(0, colon).trim();
    const rangePart = targetSpec.slice(colon + 1).trim();
    const rangeM = /^L?(\d+)(?:-L?(\d+))?$/i.exec(rangePart);
    if (!rangeM) {
        return { ok: false, op: "extract", error: `Invalid line range "${rangePart}" in "${targetSpec}". Expected Lx-Ly.` };
    }
    const startLine = Number(rangeM[1]);
    const endLine = rangeM[2] ? Number(rangeM[2]) : startLine;
    if (startLine < 1 || endLine < startLine) {
        return { ok: false, op: "extract", error: `Invalid line range L${startLine}-L${endLine}.` };
    }

    const graph = await loadOrBuildGraph(absRoot, ctxDir, opts);
    const fileRes = resolvePatchTargetFile(absRoot, realRoot, graph, filePart);
    if (fileRes.error) return { ok: false, op: "extract", error: fileRes.error };

    const rel = fileRes.rel;
    const abs = fileRes.abs;
    const lang = langOfFile(rel);
    const before = readFileSync(abs, "utf8");
    const eol = before.includes("\r\n") ? "\r\n" : "\n";
    const lines = before.split(/\r?\n/);
    const hadTrailingNewline = before.endsWith("\n");
    const effectiveLineCount = hadTrailingNewline ? lines.length - 1 : lines.length;
    if (endLine > effectiveLineCount) {
        return { ok: false, op: "extract", error: `Range L${startLine}-L${endLine} out of bounds for ${rel} (${effectiveLineCount} lines).` };
    }

    const maskedAll = maskCodePreservingLayout(before, lang);
    if (new RegExp(`(?<![A-Za-z0-9_$])(?:function\\*?|def|local\\s+function)\\s+${escapeRegExp(newName)}\\b`).test(maskedAll)) {
        return { ok: false, op: "extract", error: `Symbol "${newName}" already exists in ${rel}.` };
    }

    await warmHealthGrammars([abs]);
    const parsed = parseAstSync(rel, before);
    let enclosing = null;
    try {
        enclosing = findEnclosingFunctionInfo(parsed?.root ?? null, before, startLine, endLine, lang, graph, rel);
    } finally {
        parsed?.root?._tree?.delete?.();
    }
    if (!enclosing) {
        return { ok: false, op: "extract", error: `Lines L${startLine}-L${endLine} in ${rel} are not inside an enclosing function.` };
    }

    const warnings = [];
    const fnLines = lines.slice(enclosing.startLine - 1, enclosing.endLine);
    const scope = analyzeExtractScope({
        fnLines,
        relStart: startLine - enclosing.startLine,
        relEnd: endLine - enclosing.startLine,
        enclosing,
        lang,
        warnings,
    });

    const indentUnit = detectIndentUnit(lines);
    const callIndent = /^([ \t]*)/.exec(scope.selectedLines.find((l) => l.trim()) ?? "")?.[1] ?? indentUnit;
    const insertAsMethod = enclosing.isMethod && scope.usesThis && lang === "js";
    const helperBaseIndent = insertAsMethod
        ? (/^([ \t]*)/.exec(lines[enclosing.insertBeforeLine - 1] ?? "")?.[1] ?? indentUnit)
        : "";
    const paramList = scope.params.join(", ");

    const helperLines = formatExtractedHelperLines({
        newName,
        lang,
        selectedLines: scope.selectedLines,
        paramList,
        outputs: scope.outputs,
        needsAsync: scope.needsAsync,
        insertAsMethod,
        helperBaseIndent,
        indentUnit,
    });
    const callee = insertAsMethod ? `this.${newName}` : newName;
    const callExpr = `${scope.needsAsync ? "await " : ""}${callee}(${paramList})`;
    const callLines = formatExtractedCallLines({
        callExpr,
        callIndent,
        lang,
        hasTailReturn: scope.hasTailReturn,
        outputs: scope.outputs,
        outputOrigin: scope.outputOrigin,
        afterMutSet: scope.afterInfo.mutSet,
    });

    const nextLines = hadTrailingNewline ? lines.slice(0, -1) : [...lines];
    nextLines.splice(startLine - 1, endLine - startLine + 1, ...callLines);
    const insertIdx = Math.max(0, enclosing.insertBeforeLine - 1);
    nextLines.splice(insertIdx, 0, ...helperLines);
    const after = nextLines.join(eol) + (hadTrailingNewline || nextLines.length > 0 ? eol : "");

    const plannedRaw = [{
        file: rel,
        abs,
        before,
        after,
        diffSummary: computeDiffSummary(rel, before, after),
    }];
    const summary = `extract ${rel}:L${startLine}-L${endLine} -> ${newName}(${paramList})${scope.outputs.length ? ` returning ${scope.outputs.join(", ")}` : ""}`;
    return finalizeRefactorPlan(
        absRoot, ctxDir, "extract", plannedRaw, warnings, summary,
        { file: rel, newName, params: scope.params, outputs: scope.outputs },
        opts,
    );
}

// ============================================================================
// OP 3: prune-dead
// ============================================================================

function isPureInitializer(node) {
    if (!node) return true;
    if (PURE_INIT_NODE_TYPES.has(node.type)) {
        if (node.type === "array" || node.type === "object" || node.type === "binary_expression"
            || node.type === "unary_expression" || node.type === "parenthesized_expression") {
            // Ensure no call_expression / new_expression / await_expression inside
            const stack = [node];
            while (stack.length > 0) {
                const cur = stack.pop();
                if (!cur) continue;
                if (cur.type === "call_expression" || cur.type === "new_expression" || cur.type === "await_expression") {
                    return false;
                }
                for (let i = (cur.namedChildCount || 0) - 1; i >= 0; i--) stack.push(cur.namedChild(i));
            }
        }
        return true;
    }
    return false;
}

function collectExportedNamesInContent(root, content) {
    const exported = new Set();
    if (root) {
        for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
            const node = root.namedChild(i);
            if (!node) continue;
            if (node.type === "export_statement") {
                const text = content.slice(node.startIndex, node.endIndex);
                for (const m of text.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) exported.add(m[1]);
            }
        }
    }
    // Also detect CJS `module.exports = ...` and `exports.foo = ...`
    for (const m of content.matchAll(/\b(?:module\.exports|exports)\b[^\n;]{0,200}/g)) {
        for (const id of m[0].matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) exported.add(id[1]);
    }
    return exported;
}

function collectTopLevelPrivateDeclsForPrune(root, content, lang) {
    const decls = [];
    if (!root) return decls;
    if (lang === "js") {
        for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
            const node = root.namedChild(i);
            if (!node) continue;
            if (node.type === "function_declaration" || node.type === "generator_function_declaration") {
                const nameNode = node.childForFieldName?.("name");
                if (nameNode?.type === "identifier" && nameNode.text) {
                    decls.push({ name: nameNode.text, kind: "function", startIndex: node.startIndex, endIndex: node.endIndex });
                }
            } else if ((node.type === "lexical_declaration" || node.type === "variable_declaration")
                && node.namedChildCount === 1 && node.namedChild(0)?.type === "variable_declarator") {
                const declarator = node.namedChild(0);
                const nameNode = declarator.childForFieldName?.("name");
                const valueNode = declarator.childForFieldName?.("value");
                if (nameNode?.type === "identifier" && nameNode.text && isPureInitializer(valueNode)) {
                    decls.push({ name: nameNode.text, kind: "variable", startIndex: node.startIndex, endIndex: node.endIndex });
                }
            }
        }
    } else if (lang === "py") {
        for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
            const node = root.namedChild(i);
            if (node?.type === "function_definition") {
                const nameNode = node.childForFieldName?.("name");
                if (nameNode?.text && nameNode.text.startsWith("_") && !nameNode.text.startsWith("__")) {
                    decls.push({ name: nameNode.text, kind: "function", startIndex: node.startIndex, endIndex: node.endIndex });
                }
            }
        }
    }
    return decls;
}

function collectUnusedImportEditsForPrune(root, content, rel) {
    if (!root || !JS_TS_EXT_RE.test(rel)) return { edits: [], removedNames: [] };
    const importNodes = [];
    for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
        const node = root.namedChild(i);
        if (node?.type === "import_statement") importNodes.push(node);
    }
    if (importNodes.length === 0) return { edits: [], removedNames: [] };

    // Mask out all import statements + comments/strings so we only see actual code references
    const chars = maskCodePreservingLayout(content, "js").split("");
    for (const imp of importNodes) {
        for (let k = imp.startIndex; k < imp.endIndex; k++) {
            if (chars[k] !== "\n" && chars[k] !== "\r") chars[k] = " ";
        }
    }
    const nonImportCode = chars.join("");
    const isJsx = /\.[jt]sx$/i.test(rel);
    const isUsed = (name) => {
        if (!name) return true;
        if (isJsx && name === "React") return true;
        return new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(name)}(?![A-Za-z0-9_$])`).test(nonImportCode);
    };

    const edits = [];
    const removedNames = [];
    for (const node of importNodes) {
        let clause = null;
        for (let j = 0, m = node.namedChildCount || 0; j < m; j++) {
            if (node.namedChild(j)?.type === "import_clause") { clause = node.namedChild(j); break; }
        }
        if (!clause) continue; // side-effect import `import "./setup.js"`

        const namedSpecs = [];
        let defaultId = null;
        let namespaceNode = null;
        const walk = (x) => {
            if (!x) return;
            if (x.type === "identifier" && x.parent === clause) defaultId = x;
            else if (x.type === "namespace_import") namespaceNode = x;
            else if (x.type === "import_specifier") {
                const local = (x.childForFieldName?.("alias") ?? x.childForFieldName?.("name") ?? x.namedChild(0))?.text ?? "";
                namedSpecs.push({ node: x, local });
            } else {
                for (let k = 0, c = x.namedChildCount || 0; k < c; k++) walk(x.namedChild(k));
            }
        };
        walk(clause);

        const defUnused = defaultId ? !isUsed(defaultId.text) : true;
        const nsName = namespaceNode ? namespaceNode.namedChild(namespaceNode.namedChildCount - 1)?.text : null;
        const nsUnused = namespaceNode ? !isUsed(nsName) : true;
        const keptSpecs = namedSpecs.filter((s) => isUsed(s.local));
        const droppedSpecs = namedSpecs.filter((s) => !isUsed(s.local));

        const anyRemoved = (defaultId && defUnused) || (namespaceNode && nsUnused) || droppedSpecs.length > 0;
        if (!anyRemoved) continue;

        if (defaultId && defUnused) removedNames.push(defaultId.text);
        if (namespaceNode && nsUnused && nsName) removedNames.push(nsName);
        for (const s of droppedSpecs) removedNames.push(s.local);

        if (defUnused && nsUnused && keptSpecs.length === 0) {
            edits.push({ ...expandLineRemoval(content, node.startIndex, node.endIndex), replacement: "" });
            continue;
        }
        const srcNode = node.childForFieldName?.("source");
        if (!srcNode) continue;
        const parts = [];
        if (defaultId && !defUnused) parts.push(defaultId.text);
        if (namespaceNode && !nsUnused) parts.push(namespaceNode.text);
        if (keptSpecs.length > 0) parts.push(`{ ${keptSpecs.map((s) => s.node.text).join(", ")} }`);
        const prefix = /^import\s+type\b/.test(node.text || "") ? "import type " : "import ";
        const semi = (node.text || "").trimEnd().endsWith(";") ? ";" : "";
        edits.push({ start: node.startIndex, end: node.endIndex, replacement: `${prefix}${parts.join(", ")} from ${srcNode.text}${semi}` });
    }
    return { edits, removedNames };
}

function buildPruneDeadGraphIndex(graph) {
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    const symbolNodesByFileAndName = new Map();
    const externalIncomingByNodeId = new Map();

    for (const n of graph.nodes) {
        if (isFileLikeNode(n) || NON_CODE_FILE_NODE_KINDS.has(n.kind)) continue;
        const rel = normalizeRel(n.path || n.file);
        if (!rel || !n.name) continue;
        const key = `${rel}::${n.name}`;
        let list = symbolNodesByFileAndName.get(key);
        if (!list) symbolNodesByFileAndName.set(key, (list = []));
        list.push(n);
    }

    for (const e of graph.edges ?? []) {
        if (e.relation === "contains") continue;
        const src = nodeById.get(e.source);
        const tgt = nodeById.get(e.target);
        if (!src || !tgt) continue;
        const srcRel = normalizeRel(src.path || src.file);
        const tgtRel = normalizeRel(tgt.path || tgt.file);
        if (srcRel && tgtRel && srcRel !== tgtRel) {
            let set = externalIncomingByNodeId.get(e.target);
            if (!set) externalIncomingByNodeId.set(e.target, (set = new Set()));
            set.add(e.source);
        }
    }
    return { symbolNodesByFileAndName, externalIncomingByNodeId };
}

function collectPruneCandidateFiles(graph, absRoot, realRoot, prefixes) {
    const inScope = (rel) => prefixes.length === 0 || prefixes.some((p) => rel === p || rel.startsWith(`${p}/`));
    const candidateFiles = [];
    for (const n of graph.nodes) {
        if (n.kind !== "file") continue;
        const rel = normalizeRel(n.path || n.file);
        if (!rel || !CODE_EXT_RE.test(rel) || !inScope(rel)) continue;
        if (isTestPath(rel) || classifyZone(rel) === "test") continue;
        const safe = resolveSafeRepoFile(absRoot, realRoot, rel);
        if (safe) candidateFiles.push({ rel, abs: safe.realFile });
    }
    candidateFiles.sort((a, b) => a.rel.localeCompare(b.rel));
    return candidateFiles;
}

function pruneDeadInSingleFile({ rel, current, iter, graphIndex, prunedSymbols, prunedImports, warnings }) {
    const lang = langOfFile(rel);
    if (/\b(?:eval|new\s+Function)\s*\(/.test(maskCodePreservingLayout(current, lang))) {
        if (iter === 1) warnings.push(`Skipped ${rel}: contains dynamic eval/Function call.`);
        return { nextContent: current, changes: 0 };
    }

    let next = current;
    let changes = 0;

    const parsed1 = parseAstSync(rel, next);
    const symEdits = [];
    try {
        if (parsed1?.root) {
            const exportedNames = collectExportedNamesInContent(parsed1.root, next);
            const privDecls = collectTopLevelPrivateDeclsForPrune(parsed1.root, next, lang);
            const maskedFull = maskCodePreservingLayout(next, lang);

            for (const d of privDecls) {
                if (exportedNames.has(d.name)) continue;
                if (ENTRYPOINT_NAMES.has(d.name) && (d.name === "main" || ENTRYPOINT_PATH_RE.test(rel))) continue;

                const graphNodes = graphIndex.symbolNodesByFileAndName.get(`${rel}::${d.name}`) ?? [];
                if (graphNodes.some((gn) => gn.exported || (graphIndex.externalIncomingByNodeId.get(gn.id)?.size ?? 0) > 0)) {
                    continue;
                }
                if (new RegExp(`["'\`]${escapeRegExp(d.name)}["'\`]`).test(next)) continue;

                const outsideMasked = maskedFull.slice(0, d.startIndex) + "\n" + maskedFull.slice(d.endIndex);
                if (new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(d.name)}(?![A-Za-z0-9_$])`).test(outsideMasked)) continue;

                symEdits.push({ ...expandLineRemoval(next, d.startIndex, d.endIndex), replacement: "" });
                prunedSymbols.push({ file: rel, symbol: d.name, kind: d.kind, iteration: iter });
            }
        }
    } finally {
        parsed1?.root?._tree?.delete?.();
    }

    if (symEdits.length > 0) {
        next = applyByteEdits(next, symEdits);
        changes += symEdits.length;
    }

    const parsed2 = parseAstSync(rel, next);
    let impRes = { edits: [], removedNames: [] };
    try {
        if (parsed2?.root) {
            impRes = collectUnusedImportEditsForPrune(parsed2.root, next, rel);
        }
    } finally {
        parsed2?.root?._tree?.delete?.();
    }

    if (impRes.edits.length > 0) {
        next = applyByteEdits(next, impRes.edits);
        changes += impRes.edits.length;
        prunedImports.push({ file: rel, symbols: impRes.removedNames, iteration: iter });
    }

    return { nextContent: next, changes };
}

async function runPruneDead(absRoot, realRoot, ctxDir, opts) {
    const graph = await loadOrBuildGraph(absRoot, ctxDir, opts);
    if (!graph?.nodes?.length) {
        return { ok: false, op: "prune-dead", error: "No plexer graph found. Run `plexer build` first." };
    }

    const maxIterations = Math.max(1, Math.min(20, Number(opts.maxIterations ?? 5) || 5));
    const prefixes = (Array.isArray(opts.in) ? opts.in : (opts.in ? [opts.in] : []))
        .map((p) => normalizeRel(p).replace(/\/+$/, ""))
        .filter(Boolean);

    const graphIndex = buildPruneDeadGraphIndex(graph);
    const candidateFiles = collectPruneCandidateFiles(graph, absRoot, realRoot, prefixes);

    await Promise.all([
        warmHealthGrammars(candidateFiles.map((f) => f.abs)),
        warmAstGuardGrammars(candidateFiles.map((f) => f.abs)),
    ]);

    const originalContents = new Map();
    const virtualContents = new Map();
    for (const f of candidateFiles) {
        const text = readFileSync(f.abs, "utf8");
        originalContents.set(f.rel, text);
        virtualContents.set(f.rel, text);
    }

    const prunedSymbols = [];
    const prunedImports = [];
    const warnings = [];
    let productiveIterations = 0;

    for (let iter = 1; iter <= maxIterations; iter++) {
        let iterChanges = 0;
        for (const f of candidateFiles) {
            const { nextContent, changes } = pruneDeadInSingleFile({
                rel: f.rel,
                current: virtualContents.get(f.rel),
                iter,
                graphIndex,
                prunedSymbols,
                prunedImports,
                warnings,
            });
            iterChanges += changes;
            virtualContents.set(f.rel, nextContent);
        }
        if (iterChanges === 0) break;
        productiveIterations = iter;
    }

    const plannedRaw = [];
    for (const f of candidateFiles) {
        const before = originalContents.get(f.rel);
        const after = virtualContents.get(f.rel);
        if (after !== before) {
            plannedRaw.push({
                file: f.rel,
                abs: f.abs,
                before,
                after,
                diffSummary: computeDiffSummary(f.rel, before, after),
            });
        }
    }

    const totalImpRemoved = prunedImports.reduce((acc, x) => acc + x.symbols.length, 0);
    const summary = `prune-dead removed ${prunedSymbols.length} dead symbol(s) and ${totalImpRemoved} orphaned import(s) across ${plannedRaw.length} file(s) in ${productiveIterations} iteration(s)`;
    return finalizeRefactorPlan(
        absRoot, ctxDir, "prune-dead", plannedRaw, warnings, summary,
        { iterations: productiveIterations, prunedSymbols, prunedImports },
        opts,
    );
}

// ============================================================================
// OP 4: split-file <file>
// ============================================================================

function computeRelSpecifier(fromFileRel, toFileRel, keepExt = true) {
    let rel = posix.relative(posix.dirname(toPosixPath(fromFileRel)), toPosixPath(toFileRel));
    if (!rel.startsWith(".")) rel = `./${rel}`;
    return keepExt ? rel : rel.replace(/\.(?:mts|cts|mjs|cjs|tsx?|jsx?|luau|lua|py)$/i, "");
}

function buildSpecifierVariants(fromFileRel, toFileRel) {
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

function resolveRelativeImportTarget(fromFileRel, spec) {
    if (!spec || !spec.startsWith(".")) return null;
    const baseDir = posix.dirname(toPosixPath(fromFileRel));
    return posix.normalize(baseDir === "." ? spec : posix.join(baseDir, spec));
}

function rewriteRelativeSpecForNewDir(fromOldRel, fromNewRel, spec) {
    if (!spec || !spec.startsWith(".")) return spec;
    const target = resolveRelativeImportTarget(fromOldRel, spec);
    if (!target) return spec;
    const keepExt = /\.[a-z0-9]+$/i.test(spec);
    return computeRelSpecifier(fromNewRel, target, keepExt);
}

function extractTopLevelDeclInfo(node, content) {
    const isExport = node.type === "export_statement";
    const inner = isExport ? node.childForFieldName?.("declaration") : node;
    if (!inner) return null;

    const names = [];
    if (inner.type === "function_declaration" || inner.type === "generator_function_declaration"
        || inner.type === "class_declaration" || inner.type === "type_alias_declaration"
        || inner.type === "interface_declaration" || inner.type === "enum_declaration") {
        const nm = inner.childForFieldName?.("name")?.text;
        if (nm) names.push(nm);
    } else if (inner.type === "lexical_declaration" || inner.type === "variable_declaration") {
        for (let i = 0, n = inner.namedChildCount || 0; i < n; i++) {
            const d = inner.namedChild(i);
            if (d?.type !== "variable_declarator") continue;
            const nmNode = d.childForFieldName?.("name");
            if (nmNode?.type === "identifier" && nmNode.text) names.push(nmNode.text);
        }
    }
    if (names.length === 0) return null;

    const rawText = content.slice(node.startIndex, node.endIndex);
    const refs = new Set(collectIdentifiersInCode(rawText, "js"));
    for (const nm of names) refs.delete(nm);

    return {
        node,
        inner,
        names,
        exported: isExport,
        startIndex: node.startIndex,
        endIndex: node.endIndex,
        text: rawText,
        refs,
    };
}

function parseImportStatementInfo(node, content) {
    const raw = content.slice(node.startIndex, node.endIndex);
    const srcNode = node.childForFieldName?.("source");
    const srcRaw = srcNode ? content.slice(srcNode.startIndex, srcNode.endIndex) : "";
    const quote = srcRaw[0] === "'" ? "'" : '"';
    const spec = srcRaw.replace(/^["']|["']$/g, "");
    const isTypeOnly = /^import\s+type\b/.test(raw);
    const semi = raw.trimEnd().endsWith(";") ? ";" : "";

    let clause = null;
    for (let i = 0, n = node.namedChildCount || 0; i < n; i++) {
        if (node.namedChild(i)?.type === "import_clause") { clause = node.namedChild(i); break; }
    }
    if (!clause) {
        return { node, startIndex: node.startIndex, endIndex: node.endIndex, raw, spec, quote, isTypeOnly, semi, sideEffect: true, defaultName: null, namespaceName: null, named: [] };
    }

    let defaultName = null;
    let namespaceName = null;
    const named = [];
    const walk = (x) => {
        if (!x) return;
        if (x.type === "identifier" && x.parent === clause) defaultName = x.text;
        else if (x.type === "namespace_import") namespaceName = x.namedChild(x.namedChildCount - 1)?.text ?? null;
        else if (x.type === "import_specifier") {
            const orig = (x.childForFieldName?.("name") ?? x.namedChild(0))?.text ?? "";
            const alias = x.childForFieldName?.("alias")?.text ?? null;
            named.push({ orig, local: alias || orig, text: x.text });
        } else {
            for (let k = 0, c = x.namedChildCount || 0; k < c; k++) walk(x.namedChild(k));
        }
    };
    walk(clause);
    return { node, startIndex: node.startIndex, endIndex: node.endIndex, raw, spec, quote, isTypeOnly, semi, sideEffect: false, defaultName, namespaceName, named };
}

function buildImportStatementForUsed(imp, usedSet, fromOldRel, targetFileRel) {
    if (imp.sideEffect) return null;
    const parts = [];
    if (imp.defaultName && usedSet.has(imp.defaultName)) parts.push(imp.defaultName);
    if (imp.namespaceName && usedSet.has(imp.namespaceName)) parts.push(`* as ${imp.namespaceName}`);
    const keptNamed = imp.named.filter((n) => usedSet.has(n.local));
    if (keptNamed.length > 0) parts.push(`{ ${keptNamed.map((n) => n.text).join(", ")} }`);
    if (parts.length === 0) return null;
    const nextSpec = targetFileRel === fromOldRel
        ? imp.spec
        : rewriteRelativeSpecForNewDir(fromOldRel, targetFileRel, imp.spec);
    return `${imp.isTypeOnly ? "import type " : "import "}${parts.join(", ")} from ${imp.quote}${nextSpec}${imp.quote}${imp.semi}`;
}

function pickClusterDeclarations(decls) {
    if (decls.length < 2) return [];
    const nameToIdx = new Map();
    for (let i = 0; i < decls.length; i++) {
        for (const nm of decls[i].names) nameToIdx.set(nm, i);
    }
    const adj = Array.from({ length: decls.length }, () => new Set());
    for (let i = 0; i < decls.length; i++) {
        for (const ref of decls[i].refs) {
            const j = nameToIdx.get(ref);
            if (j !== undefined && j !== i) {
                adj[i].add(j);
                adj[j].add(i);
            }
        }
    }
    const visited = new Set();
    const components = [];
    for (let i = 0; i < decls.length; i++) {
        if (visited.has(i)) continue;
        const comp = [];
        const queue = [i];
        visited.add(i);
        while (queue.length > 0) {
            const u = queue.shift();
            comp.push(u);
            for (const v of adj[u]) {
                if (!visited.has(v)) { visited.add(v); queue.push(v); }
            }
        }
        comp.sort((a, b) => a - b);
        components.push(comp);
    }

    if (components.length >= 2) {
        // Keep the first/largest component in source file; pick the best cohesive secondary component
        const ranked = [...components].sort((a, b) => b.length - a.length || a[0] - b[0]);
        // Pick the largest component that isn't ranked[0] (prefer one with >= 1 exported symbol)
        const secondary = ranked.slice(1).sort((a, b) => {
            const aExp = a.some((idx) => decls[idx].exported) ? 1 : 0;
            const bExp = b.some((idx) => decls[idx].exported) ? 1 : 0;
            return bExp - aExp || b.length - a.length || a[0] - b[0];
        });
        return secondary[0];
    }

    // Single connected component: pick second half of declarations if file has >= 4 decls
    if (decls.length >= 4) {
        const start = Math.ceil(decls.length / 2);
        return Array.from({ length: decls.length - start }, (_, k) => start + k);
    }
    return [];
}

function rewriteImporterForSplit(content, callerRel, srcRel, dstRel, movedExportedSet, warnings) {
    const matchSpecs = buildSpecifierVariants(callerRel, srcRel);
    const edits = [];

    const specFor = (origSpec) => {
        const keepExt = /\.[a-z0-9]+$/i.test(origSpec);
        let next = computeRelSpecifier(callerRel, dstRel, keepExt);
        if (/\.(?:ts|tsx|mts|cts)$/i.test(dstRel) && /\.[mc]?jsx?$/i.test(origSpec)) {
            next = computeRelSpecifier(callerRel, dstRel, true).replace(/\.([mc])?ts(x)?$/i, ".$1js$2");
        }
        return next;
    };

    const esmRe = /(?:^|\n)([ \t]*)(import|export)(\s+type)?(\s+)((?:[A-Za-z_$][\w$]*\s*,\s*)?\{[^}]*\}|\*\s+as\s+[A-Za-z_$][\w$]*)(\s+from\s+)(["'])([^"'\r\n]+)\7([ \t]*;?)/g;
    for (const m of content.matchAll(esmRe)) {
        const full = m[0];
        const leadingNl = full.startsWith("\n") ? 1 : 0;
        const start = (m.index ?? 0) + leadingNl;
        const end = (m.index ?? 0) + full.length;
        const indent = m[1];
        const keyword = m[2];
        const typeMod = m[3] || "";
        const clause = m[5].trim();
        const quote = m[7];
        const origSpec = m[8];
        const semi = m[9] || "";

        if (!matchSpecs.has(origSpec)) continue;

        if (clause.startsWith("*")) {
            warnings.push(`Namespace ${keyword} in ${callerRel} from "${origSpec}" cannot be automatically split; verify references to moved symbols.`);
            continue;
        }

        const braceStart = clause.indexOf("{");
        const braceEnd = clause.lastIndexOf("}");
        if (braceStart < 0 || braceEnd < braceStart) continue;

        const defaultPart = clause.slice(0, braceStart).replace(/,\s*$/, "").trim();
        const innerSpecs = clause.slice(braceStart + 1, braceEnd)
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);

        const movedSpecs = [];
        const staySpecs = [];
        for (const s of innerSpecs) {
            const origName = s.replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
            if (movedExportedSet.has(origName)) movedSpecs.push(s);
            else staySpecs.push(s);
        }
        if (movedSpecs.length === 0) continue;

        const dstSpec = specFor(origSpec);
        const linesOut = [];
        if (defaultPart || staySpecs.length > 0) {
            const stayParts = [];
            if (defaultPart) stayParts.push(defaultPart);
            if (staySpecs.length > 0) stayParts.push(`{ ${staySpecs.join(", ")} }`);
            linesOut.push(`${indent}${keyword}${typeMod} ${stayParts.join(", ")} from ${quote}${origSpec}${quote}${semi}`);
        }
        linesOut.push(`${indent}${keyword}${typeMod} { ${movedSpecs.join(", ")} } from ${quote}${dstSpec}${quote}${semi}`);
        edits.push({ start, end, replacement: linesOut.join("\n") });
    }

    // 2. CJS destructured require: const { a, b } = require('./old.js');
    const cjsRe = /(?:^|\n)([ \t]*)(const|let|var)\s*\{([^}]*)\}\s*=\s*require\s*\(\s*(["'])([^"'\r\n]+)\4\s*\)([ \t]*;?)/g;
    for (const m of content.matchAll(cjsRe)) {
        const full = m[0];
        const leadingNl = full.startsWith("\n") ? 1 : 0;
        const start = (m.index ?? 0) + leadingNl;
        const end = (m.index ?? 0) + full.length;
        const indent = m[1];
        const declKw = m[2];
        const inner = m[3];
        const quote = m[4];
        const origSpec = m[5];
        const semi = m[6] || "";

        if (!matchSpecs.has(origSpec)) continue;

        const specs = inner.split(",").map((s) => s.trim()).filter(Boolean);
        const movedSpecs = [];
        const staySpecs = [];
        for (const s of specs) {
            const origName = s.split(/[:=]/)[0].trim();
            if (movedExportedSet.has(origName)) movedSpecs.push(s);
            else staySpecs.push(s);
        }
        if (movedSpecs.length === 0) continue;

        const dstSpec = specFor(origSpec);
        const linesOut = [];
        if (staySpecs.length > 0) {
            linesOut.push(`${indent}${declKw} { ${staySpecs.join(", ")} } = require(${quote}${origSpec}${quote})${semi}`);
        }
        linesOut.push(`${indent}${declKw} { ${movedSpecs.join(", ")} } = require(${quote}${dstSpec}${quote})${semi}`);
        edits.push({ start, end, replacement: linesOut.join("\n") });
    }

    if (edits.length === 0) return content;
    return applyByteEdits(content, edits);
}

function parseSplitFileTopLevel(srcRel, srcBefore) {
    const parsed = parseAstSync(srcRel, srcBefore);
    if (!parsed?.root) return null;
    const imports = [];
    const decls = [];
    const otherTopNodes = [];
    try {
        const root = parsed.root;
        for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
            const node = root.namedChild(i);
            if (!node) continue;
            if (node.type === "import_statement") {
                imports.push(parseImportStatementInfo(node, srcBefore));
                continue;
            }
            if (node.type === "comment") continue;
            const info = extractTopLevelDeclInfo(node, srcBefore);
            if (info) decls.push(info);
            else otherTopNodes.push(node);
        }
    } finally {
        parsed.root._tree?.delete?.();
    }
    return { imports, decls, otherTopNodes };
}

function selectSplitDeclarations(decls, opts, srcRel) {
    const rawSymbols = opts.symbols
        ? (Array.isArray(opts.symbols) ? opts.symbols : String(opts.symbols).split(",").map((s) => s.trim()).filter(Boolean))
        : null;

    let movedIdxSet;
    if (rawSymbols && rawSymbols.length > 0) {
        movedIdxSet = new Set();
        const foundNames = new Set();
        for (let i = 0; i < decls.length; i++) {
            if (decls[i].names.some((nm) => rawSymbols.includes(nm))) {
                movedIdxSet.add(i);
                for (const nm of decls[i].names) foundNames.add(nm);
            }
        }
        const missing = rawSymbols.filter((s) => !foundNames.has(s));
        if (missing.length > 0) {
            return { error: `Symbol(s) not found in ${srcRel}: ${missing.join(", ")}.` };
        }
    } else if (opts.byCluster) {
        const cluster = pickClusterDeclarations(decls);
        if (cluster.length === 0) {
            return { error: `Could not identify a separable symbol cluster in ${srcRel}.` };
        }
        movedIdxSet = new Set(cluster);
    } else {
        return { error: "split-file requires `symbols` (comma-separated) or `byCluster: true`." };
    }

    if (movedIdxSet.size === 0 || movedIdxSet.size >= decls.length) {
        return { error: `split-file must leave at least 1 declaration in ${srcRel} and move at least 1 declaration.` };
    }
    return { movedIdxSet, rawSymbols };
}

function buildSplitFileOutputs({ srcRel, dstRel, srcBefore, eol, imports, decls, otherTopNodes, movedIdxSet, rawSymbols, warnings }) {
    const movedDecls = decls.filter((_, i) => movedIdxSet.has(i));
    const stayDecls = decls.filter((_, i) => !movedIdxSet.has(i));

    const movedNameSet = new Set(movedDecls.flatMap((d) => d.names));
    const stayNameSet = new Set(stayDecls.flatMap((d) => d.names));

    const movedRefsAll = new Set();
    for (const d of movedDecls) for (const r of d.refs) movedRefsAll.add(r);
    const stayRefsAll = new Set();
    for (const d of stayDecls) for (const r of d.refs) stayRefsAll.add(r);
    for (const node of otherTopNodes) {
        for (const r of collectIdentifiersInCode(srcBefore.slice(node.startIndex, node.endIndex), "js")) {
            stayRefsAll.add(r);
        }
    }

    const movedNeedsStay = [...stayNameSet].filter((nm) => movedRefsAll.has(nm)).sort();
    const stayNeedsMoved = [...movedNameSet].filter((nm) => stayRefsAll.has(nm)).sort();
    const stayNeedsMovedSet = new Set(stayNeedsMoved);
    const movedNeedsStaySet = new Set(movedNeedsStay);

    if (movedNeedsStay.length > 0 && stayNeedsMoved.length > 0) {
        warnings.push(`Bidirectional dependency between ${srcRel} (${movedNeedsStay.join(", ")}) and ${dstRel} (${stayNeedsMoved.join(", ")}) creates a circular import.`);
    }

    const dstImportLines = [];
    for (const imp of imports) {
        const line = buildImportStatementForUsed(imp, movedRefsAll, srcRel, dstRel);
        if (line) dstImportLines.push(line);
    }
    if (movedNeedsStay.length > 0) {
        const srcSpecFromDst = computeRelSpecifier(dstRel, srcRel, true);
        dstImportLines.push(`import { ${movedNeedsStay.join(", ")} } from "${srcSpecFromDst}";`);
    }

    const movedExportedSet = new Set();
    const dstDeclBlocks = [];
    for (const d of movedDecls) {
        const shouldExport = d.exported || d.names.some((nm) => stayNeedsMovedSet.has(nm) || (rawSymbols && rawSymbols.includes(nm)));
        if (shouldExport) {
            for (const nm of d.names) movedExportedSet.add(nm);
            dstDeclBlocks.push(d.exported ? d.text : `export ${d.text}`);
        } else {
            dstDeclBlocks.push(d.text);
        }
    }

    const dstSections = [];
    if (dstImportLines.length > 0) dstSections.push(dstImportLines.join(eol));
    dstSections.push(dstDeclBlocks.join(`${eol}${eol}`));
    const dstContent = dstSections.join(`${eol}${eol}`) + eol;

    const srcEdits = [];
    for (const d of movedDecls) {
        srcEdits.push({ ...expandLineRemoval(srcBefore, d.startIndex, d.endIndex), replacement: "" });
    }
    for (const d of stayDecls) {
        if (!d.exported && d.names.some((nm) => movedNeedsStaySet.has(nm))) {
            srcEdits.push({ start: d.startIndex, end: d.startIndex, replacement: "export " });
        }
    }
    for (const imp of imports) {
        if (imp.sideEffect) continue;
        const rebuilt = buildImportStatementForUsed(imp, stayRefsAll, srcRel, srcRel);
        if (!rebuilt) {
            srcEdits.push({ ...expandLineRemoval(srcBefore, imp.startIndex, imp.endIndex), replacement: "" });
        } else if (rebuilt !== imp.raw) {
            srcEdits.push({ start: imp.startIndex, end: imp.endIndex, replacement: rebuilt });
        }
    }

    let srcAfter = applyByteEdits(srcBefore, srcEdits);
    if (stayNeedsMoved.length > 0) {
        const dstSpecFromSrc = computeRelSpecifier(srcRel, dstRel, true);
        const importLine = `import { ${stayNeedsMoved.join(", ")} } from "${dstSpecFromSrc}";${eol}`;
        const shebangMatch = /^#![^\r\n]*(?:\r?\n|$)/.exec(srcAfter);
        if (shebangMatch) {
            const sbEnd = shebangMatch[0].length;
            const sbLine = shebangMatch[0].endsWith("\n") ? shebangMatch[0] : `${shebangMatch[0]}${eol}`;
            srcAfter = sbLine + importLine + srcAfter.slice(sbEnd);
        } else {
            srcAfter = importLine + srcAfter;
        }
    }
    srcAfter = srcAfter.replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "");

    return { srcAfter, dstContent, movedNameSet, movedExportedSet };
}

function rewriteSplitCallers({ graph, absRoot, realRoot, srcRel, dstRel, movedExportedSet, warnings }) {
    const callerPlans = [];
    if (movedExportedSet.size === 0 || !graph?.nodes?.length) return { callerPlans, callersUpdated: 0 };

    const callerCandidates = new Set();
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    for (const e of graph.edges ?? []) {
        const tgtRel = normalizeRel(nodeById.get(e.target)?.path || nodeById.get(e.target)?.file);
        if (tgtRel !== srcRel) continue;
        const fromRel = normalizeRel(nodeById.get(e.source)?.path || nodeById.get(e.source)?.file);
        if (fromRel && fromRel !== srcRel && fromRel !== dstRel && JS_TS_EXT_RE.test(fromRel)) {
            callerCandidates.add(fromRel);
        }
    }

    for (const callerRel of [...callerCandidates].sort()) {
        const safe = resolveSafeRepoFile(absRoot, realRoot, callerRel);
        if (!safe) continue;
        const before = readFileSync(safe.realFile, "utf8");
        const after = rewriteImporterForSplit(before, callerRel, srcRel, dstRel, movedExportedSet, warnings);
        if (after !== before) {
            callerPlans.push({
                file: callerRel,
                abs: safe.realFile,
                before,
                after,
                diffSummary: computeDiffSummary(callerRel, before, after),
            });
        }
    }
    return { callerPlans, callersUpdated: callerPlans.length };
}

const PY_SPLIT_EXT_RE = /\.pyi?$/i;

function extractPyImportBoundNames(node, content) {
    const names = [];
    const walk = (x) => {
        if (!x) return;
        if (x.type === "aliased_import") {
            const alias = x.childForFieldName?.("alias")?.text;
            const name = x.childForFieldName?.("name")?.text;
            const bound = (alias || name || "").split(".")[0].trim();
            if (bound) names.push(bound);
            return;
        }
        if (x.type === "dotted_name") {
            const first = x.text.split(".")[0].trim();
            if (first) names.push(first);
            return;
        }
        if (x.type === "identifier" && x.text) { names.push(x.text); return; }
        for (let i = 0, n = x.namedChildCount || 0; i < n; i++) walk(x.namedChild(i));
    };
    if (node.type === "import_from_statement") {
        const modNode = node.childForFieldName?.("module_name");
        for (let i = 0, n = node.namedChildCount || 0; i < n; i++) {
            const c = node.namedChild(i);
            if (!c || c === modNode || c.type === "relative_import") continue;
            if (c.type === "wildcard_import") return { names: [], isWildcard: true };
            walk(c);
        }
        return { names, isWildcard: false };
    }
    for (let i = 0, n = node.namedChildCount || 0; i < n; i++) walk(node.namedChild(i));
    return { names, isWildcard: false };
}

function parsePyImportInfo(node, content) {
    const raw = content.slice(node.startIndex, node.endIndex);
    const isFuture = node.type === "future_import_statement" || /^from\s+__future__\s+import\b/.test(raw);
    const { names, isWildcard } = isFuture ? { names: [], isWildcard: false } : extractPyImportBoundNames(node, content);
    return {
        node,
        startIndex: node.startIndex,
        endIndex: node.endIndex,
        raw,
        isFuture,
        isWildcard,
        boundNames: names,
    };
}

function extractPyTopLevelDeclInfo(node, content) {
    const inner = node.type === "decorated_definition"
        ? (node.childForFieldName?.("definition") ?? node.namedChild(node.namedChildCount - 1))
        : node;
    if (!inner) return null;
    const names = [];
    if (inner.type === "function_definition" || inner.type === "class_definition") {
        const nm = inner.childForFieldName?.("name")?.text;
        if (nm) names.push(nm);
    } else if (inner.type === "expression_statement") {
        const assign = inner.namedChild(0);
        if (assign?.type === "assignment") {
            const left = assign.childForFieldName?.("left");
            if (left?.type === "identifier" && left.text && left.text !== "__all__") names.push(left.text);
        }
    }
    if (names.length === 0) return null;
    const rawText = content.slice(node.startIndex, node.endIndex);
    const refs = new Set(collectIdentifiersInCode(rawText, "py"));
    for (const nm of names) refs.delete(nm);
    return {
        node,
        inner,
        names,
        exported: !names[0].startsWith("_"),
        startIndex: node.startIndex,
        endIndex: node.endIndex,
        text: rawText,
        refs,
    };
}

function parsePySplitFileTopLevel(srcRel, srcBefore) {
    const parsed = parseAstSync(srcRel, srcBefore);
    if (!parsed?.root) return null;
    const imports = [];
    const decls = [];
    const otherTopNodes = [];
    try {
        const root = parsed.root;
        for (let i = 0, n = root.namedChildCount || 0; i < n; i++) {
            const node = root.namedChild(i);
            if (!node || node.type === "comment") continue;
            if (node.type === "import_statement" || node.type === "import_from_statement" || node.type === "future_import_statement") {
                imports.push(parsePyImportInfo(node, srcBefore));
                continue;
            }
            const info = extractPyTopLevelDeclInfo(node, srcBefore);
            if (info) decls.push(info);
            else otherTopNodes.push(node);
        }
    } finally {
        parsed.root._tree?.delete?.();
    }
    return { imports, decls, otherTopNodes };
}

function computePyImportModule(fromRel, targetRel) {
    const fromDir = posix.dirname(toPosixPath(fromRel));
    const targetDir = posix.dirname(toPosixPath(targetRel));
    const targetStem = basename(targetRel, extname(targetRel));
    if (fromDir === targetDir) return fromDir === "." ? targetStem : `.${targetStem}`;
    if (fromDir !== "." && targetDir !== ".") {
        const rel = posix.relative(fromDir, targetDir);
        const parts = rel.split("/").filter((p) => p && p !== ".");
        let upCount = 0;
        while (upCount < parts.length && parts[upCount] === "..") upCount++;
        const fromParts = fromDir.split("/");
        const rootOffset = /^(?:src|lib)$/i.test(fromParts[0]) ? 1 : 0;
        if (upCount < fromParts.length - rootOffset) {
            const downParts = parts.slice(upCount);
            const suffix = targetStem === "__init__" ? downParts : [...downParts, targetStem];
            return `${".".repeat(upCount + 1)}${suffix.join(".")}`;
        }
    }
    return toPosixPath(targetRel)
        .replace(/^(?:src|lib)\//i, "")
        .replace(/\.pyi?$/i, "")
        .replace(/\/__init__$/, "")
        .replace(/\//g, ".");
}

function rebasePyRelativeImport(raw, srcRel, dstRel) {
    const srcDir = posix.dirname(toPosixPath(srcRel));
    const dstDir = posix.dirname(toPosixPath(dstRel));
    if (srcDir === dstDir) return raw;
    const m = /^(\s*from\s+)(\.+)([A-Za-z0-9_.]*)(\s+import\b[\s\S]*)$/.exec(raw);
    if (!m) return raw;
    const [, prefix, dots, modTail, rest] = m;
    let baseDir = srcDir;
    for (let k = 1; k < dots.length; k++) baseDir = posix.dirname(baseDir);
    const tailRel = modTail ? modTail.replace(/\./g, "/") : "__init__";
    const resolvedTarget = baseDir === "." ? `${tailRel}.py` : `${baseDir}/${tailRel}.py`;
    return `${prefix}${computePyImportModule(dstRel, resolvedTarget)}${rest}`;
}

function insertPyImportLine(content, importLine, eol) {
    const lines = content.split(/\r?\n/);
    let i = 0;
    if (lines[i]?.startsWith("#!")) i++;
    if (lines[i] && /^#.*coding[:=]/.test(lines[i])) i++;
    while (i < lines.length && (!lines[i].trim() || lines[i].trim().startsWith("#"))) i++;
    // Skip leading module docstring
    const docMatch = /^("""|''')/.exec(lines[i]?.trim() || "");
    if (docMatch) {
        const q = docMatch[1];
        const firstRest = lines[i].trim().slice(3);
        i++;
        if (!firstRest.includes(q)) {
            while (i < lines.length && !lines[i].includes(q)) i++;
            if (i < lines.length) i++;
        }
    }
    let insertAt = i;
    let parenDepth = 0;
    let contLine = false;
    while (i < lines.length) {
        const rawLine = lines[i];
        const t = rawLine.trim();
        if (parenDepth > 0 || contLine) {
            parenDepth += (rawLine.match(/\(/g) || []).length - (rawLine.match(/\)/g) || []).length;
            contLine = t.endsWith("\\");
            i++;
            insertAt = i;
            continue;
        }
        if (!t || t.startsWith("#")) { i++; continue; }
        if (/^(?:from\s+\S+\s+import|import\s+)/.test(t)) {
            parenDepth += (rawLine.match(/\(/g) || []).length - (rawLine.match(/\)/g) || []).length;
            contLine = t.endsWith("\\");
            i++;
            insertAt = i;
            continue;
        }
        break;
    }
    lines.splice(insertAt, 0, importLine);
    return lines.join(eol).replace(/\n{3,}/g, "\n\n");
}

function buildPySplitFileOutputs({ srcRel, dstRel, srcBefore, eol, imports, decls, otherTopNodes, movedIdxSet, warnings }) {
    const movedDecls = decls.filter((_, i) => movedIdxSet.has(i));
    const stayDecls = decls.filter((_, i) => !movedIdxSet.has(i));

    const movedNameSet = new Set(movedDecls.flatMap((d) => d.names));
    const stayNameSet = new Set(stayDecls.flatMap((d) => d.names));

    const movedRefsAll = new Set();
    for (const d of movedDecls) for (const r of d.refs) movedRefsAll.add(r);
    const stayRefsAll = new Set();
    for (const d of stayDecls) for (const r of d.refs) stayRefsAll.add(r);
    for (const node of otherTopNodes) {
        for (const r of collectIdentifiersInCode(srcBefore.slice(node.startIndex, node.endIndex), "py")) {
            stayRefsAll.add(r);
        }
    }

    const movedNeedsStay = [...stayNameSet].filter((nm) => movedRefsAll.has(nm)).sort();
    const stayNeedsMoved = [...movedNameSet].filter((nm) => stayRefsAll.has(nm)).sort();
    const movedExportedSet = new Set(movedDecls.filter((d) => d.exported).flatMap((d) => d.names));
    const reexportNames = [...new Set([...movedExportedSet, ...stayNeedsMoved])].sort();

    if (movedNeedsStay.length > 0 && stayNeedsMoved.length > 0) {
        warnings.push(`Bidirectional dependency between ${srcRel} (${movedNeedsStay.join(", ")}) and ${dstRel} (${stayNeedsMoved.join(", ")}) creates a circular import.`);
    }

    const dstImportLines = [];
    for (const imp of imports) {
        if (imp.isFuture || imp.isWildcard || imp.boundNames.some((nm) => movedRefsAll.has(nm))) {
            dstImportLines.push(imp.isFuture ? imp.raw : rebasePyRelativeImport(imp.raw, srcRel, dstRel));
        }
    }
    if (movedNeedsStay.length > 0) {
        dstImportLines.push(`from ${computePyImportModule(dstRel, srcRel)} import ${movedNeedsStay.join(", ")}`);
    }

    const dstSections = [];
    if (dstImportLines.length > 0) dstSections.push(dstImportLines.join(eol));
    dstSections.push(movedDecls.map((d) => d.text).join(`${eol}${eol}`));
    const dstContent = dstSections.join(`${eol}${eol}`) + eol;

    const srcEdits = [];
    for (const d of movedDecls) {
        srcEdits.push({ ...expandLineRemoval(srcBefore, d.startIndex, d.endIndex), replacement: "" });
    }
    for (const imp of imports) {
        if (imp.isFuture || imp.isWildcard || imp.boundNames.length === 0) continue;
        if (!imp.boundNames.some((nm) => stayRefsAll.has(nm))) {
            srcEdits.push({ ...expandLineRemoval(srcBefore, imp.startIndex, imp.endIndex), replacement: "" });
        }
    }

    let srcAfter = applyByteEdits(srcBefore, srcEdits).replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "");
    if (reexportNames.length > 0) {
        const reexportLine = `from ${computePyImportModule(srcRel, dstRel)} import ${reexportNames.join(", ")}`;
        srcAfter = insertPyImportLine(srcAfter, reexportLine, eol);
    }
    if (srcAfter && !srcAfter.endsWith(eol)) srcAfter += eol;

    return { srcAfter, dstContent, movedNameSet, movedExportedSet };
}

async function runSplitFile(absRoot, realRoot, ctxDir, posArgs, opts) {
    const filePart = String(posArgs[0] || opts.file || "").trim();
    if (!filePart) {
        return { ok: false, op: "split-file", error: "split-file requires a source <file> argument." };
    }

    const graph = await loadOrBuildGraph(absRoot, ctxDir, opts);
    const srcRes = resolvePatchTargetFile(absRoot, realRoot, graph, filePart);
    if (srcRes.error) return { ok: false, op: "split-file", error: srcRes.error };

    const srcRel = srcRes.rel;
    const srcAbs = srcRes.abs;
    const isPy = PY_SPLIT_EXT_RE.test(srcRel);
    if (!JS_TS_EXT_RE.test(srcRel) && !isPy) {
        return { ok: false, op: "split-file", error: `split-file currently supports JS/TS and Python modules (got ${srcRel}).` };
    }

    const ext = extname(srcRel);
    const stem = basename(srcRel, ext);
    const srcDir = posix.dirname(toPosixPath(srcRel));
    const defaultDst = srcDir === "."
        ? `${stem}${isPy ? "_extracted" : "-extracted"}${ext}`
        : `${srcDir}/${stem}${isPy ? "_extracted" : "-extracted"}${ext}`;
    const toArg = String(opts.to || posArgs[1] || "").trim();
    const dstRes = resolveNewRepoFile(absRoot, realRoot, toArg || defaultDst);
    if (dstRes.error) return { ok: false, op: "split-file", error: dstRes.error };
    const dstRel = dstRes.rel;
    const dstAbs = dstRes.abs;

    if (dstRel === srcRel) {
        return { ok: false, op: "split-file", error: "Destination file cannot be the same as source file." };
    }
    if (existsSync(dstAbs) && !opts.overwrite) {
        return { ok: false, op: "split-file", error: `Destination file already exists: ${dstRel}` };
    }

    const srcBefore = readFileSync(srcAbs, "utf8");
    const eol = srcBefore.includes("\r\n") ? "\r\n" : "\n";

    await Promise.all([warmHealthGrammars([srcAbs]), warmAstGuardGrammars([srcAbs])]);
    const topLevel = isPy ? parsePySplitFileTopLevel(srcRel, srcBefore) : parseSplitFileTopLevel(srcRel, srcBefore);
    if (!topLevel) {
        return { ok: false, op: "split-file", error: `Failed to parse AST for ${srcRel}.` };
    }
    if (topLevel.decls.length < 2) {
        return { ok: false, op: "split-file", error: `File ${srcRel} has fewer than 2 top-level declarations; nothing meaningful to split.` };
    }

    const sel = selectSplitDeclarations(topLevel.decls, opts, srcRel);
    if (sel.error) return { ok: false, op: "split-file", error: sel.error };

    const warnings = [];
    const { srcAfter, dstContent, movedNameSet, movedExportedSet } = isPy
        ? buildPySplitFileOutputs({
            srcRel, dstRel, srcBefore, eol,
            imports: topLevel.imports, decls: topLevel.decls, otherTopNodes: topLevel.otherTopNodes,
            movedIdxSet: sel.movedIdxSet, warnings,
        })
        : buildSplitFileOutputs({
            srcRel, dstRel, srcBefore, eol,
            imports: topLevel.imports, decls: topLevel.decls, otherTopNodes: topLevel.otherTopNodes,
            movedIdxSet: sel.movedIdxSet, rawSymbols: sel.rawSymbols, warnings,
        });

    const { callerPlans, callersUpdated } = isPy
        ? { callerPlans: [], callersUpdated: 0 }
        : rewriteSplitCallers({
            graph, absRoot, realRoot, srcRel, dstRel, movedExportedSet, warnings,
        });

    const plannedRaw = [
        {
            file: srcRel,
            abs: srcAbs,
            before: srcBefore,
            after: srcAfter,
            diffSummary: computeDiffSummary(srcRel, srcBefore, srcAfter),
        },
        {
            file: dstRel,
            abs: dstAbs,
            before: "",
            after: dstContent,
            isNewFile: true,
            diffSummary: computeDiffSummary(dstRel, "", dstContent, true),
        },
        ...callerPlans,
    ];

    const movedList = [...movedNameSet];
    const summary = isPy
        ? `split-file ${srcRel} -> ${dstRel}: moved [${movedList.join(", ")}], re-exported in ${srcRel}`
        : `split-file ${srcRel} -> ${dstRel}: moved [${movedList.join(", ")}], rewrote ${callersUpdated} importer(s)`;
    return finalizeRefactorPlan(
        absRoot, ctxDir, "split-file", plannedRaw, warnings, summary,
        { sourceFile: srcRel, destinationFile: dstRel, movedSymbols: movedList, callersUpdated },
        opts,
    );
}

// ============================================================================
// Public Entrypoints
// ============================================================================

/**
 * Executes one of 4 deterministic structural refactorings (`change-signature`,
 * `extract`, `prune-dead`, `split-file`). Dry-run by default unless `opts.apply === true`.
 */
export async function runStructuralRefactor(rootDir, op, args = [], opts = {}) {
    const absRoot = resolve(rootDir || ".");
    const realRoot = tryRealpath(absRoot) ?? absRoot;

    // Allow `(rootDir, op, opts)` shorthand when no positional args are needed
    let posArgs = [];
    let mergedOpts = opts && typeof opts === "object" ? opts : {};
    if (Array.isArray(args)) {
        posArgs = args;
    } else if (typeof args === "string") {
        posArgs = [args];
    } else if (args && typeof args === "object") {
        mergedOpts = { ...args, ...mergedOpts };
    }

    const canonicalOp = OP_ALIASES.get(String(op || "").trim().toLowerCase()) ?? null;
    if (!canonicalOp) {
        return {
            ok: false,
            op: String(op || ""),
            applied: false,
            dryRun: !mergedOpts.apply,
            plannedEdits: [],
            warnings: [],
            error: `Unknown refactor operation "${op}". Expected one of: change-signature, extract, prune-dead, split-file.`,
        };
    }

    const ctxDir = mergedOpts.contextDir ? resolve(mergedOpts.contextDir) : contextDirFor(absRoot);

    if (canonicalOp === "change-signature") {
        return runChangeSignature(absRoot, realRoot, ctxDir, posArgs, mergedOpts);
    }
    if (canonicalOp === "extract") {
        return runExtract(absRoot, realRoot, ctxDir, posArgs, mergedOpts);
    }
    if (canonicalOp === "prune-dead") {
        return runPruneDead(absRoot, realRoot, ctxDir, mergedOpts);
    }
    return runSplitFile(absRoot, realRoot, ctxDir, posArgs, mergedOpts);
}

/**
 * Compact human & agent CLI formatter for `runStructuralRefactor` results.
 */
export function formatRefactorResult(res) {
    if (!res || typeof res !== "object") return "refactor: no result";
    const lines = [];
    const tag = res.dryRun ? "[dry-run] " : (res.applied ? "[applied] " : "");
    if (!res.ok) {
        lines.push(`${tag}refactor ${res.op || ""}: FAILED — ${res.error || "unknown error"}`.trim());
        if (Array.isArray(res.syntaxFailures) && res.syntaxFailures.length > 0) {
            for (const sf of res.syntaxFailures) {
                lines.push(`  syntax error: ${sf.file}:L${sf.firstErrorLine ?? 1}${sf.firstErrorSnippet ? ` ("${sf.firstErrorSnippet}")` : ""}`);
            }
        }
    } else {
        lines.push(`${tag}${res.summary || `refactor ${res.op} succeeded`}`);
        const edits = Array.isArray(res.plannedEdits) ? res.plannedEdits : [];
        const showPreview = Boolean(res.dryRun) && edits.length > 0 && edits.length <= 8;
        for (const e of edits.slice(0, 20)) {
            lines.push(`  ${e.isNewFile ? "+" : "~"} ${e.file} (${e.diffSummary})`);
            if (showPreview && typeof e.before === "string" && typeof e.after === "string" && !e.isNewFile) {
                const bLines = e.before.split(/\r?\n/);
                const aLines = e.after.split(/\r?\n/);
                const maxLen = Math.max(bLines.length, aLines.length);
                let firstDiff = -1;
                for (let idx = 0; idx < maxLen; idx++) {
                    if (bLines[idx] !== aLines[idx]) { firstDiff = idx; break; }
                }
                if (firstDiff >= 0 && aLines[firstDiff] !== undefined) {
                    const snippet = aLines[firstDiff].trim().slice(0, 96);
                    if (snippet) lines.push(`    L${firstDiff + 1}: ${snippet}`);
                }
            }
        }
        if (edits.length > 20) {
            lines.push(`  ... (+${edits.length - 20} more file(s))`);
        }
    }
    if (Array.isArray(res.warnings) && res.warnings.length > 0) {
        lines.push("warnings:");
        for (const w of res.warnings.slice(0, 10)) lines.push(`  - ${w}`);
        if (res.warnings.length > 10) lines.push(`  - ... (+${res.warnings.length - 10} more)`);
    }
    if (res.testSummary) {
        lines.push(`tests: ${res.testSummary}`);
    }
    return lines.join("\n");
}
