/** Checks a file right after an edit: does it still parse, and did the edit add a likely bug? */
import { extname, isAbsolute, relative, resolve } from "node:path";
import { checkSyntaxDeltaSync } from "../../graph/ast-guard.js";
import { grammarNameOf, grammarOf, warmGrammars } from "../../graph/grammars.js";
import { plural } from "../../util/spans.js";

const MAX_GUARD_FILE_BYTES = 2 * 1024 * 1024;
const MAX_ADVISORY_FINDINGS = 4;
const MAX_FALLBACK_FULL_WRITE_LINES = 2000;
const JS_TS_LANGS = new Set(["javascript", "typescript", "jsx", "tsx"]);
const SEV_RANK = { critical: 0, high: 1, medium: 2, low: 3 };
const EXT_TO_LANG = Object.freeze({
    ".js": "javascript",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".jsx": "jsx",
    ".ts": "typescript",
    ".mts": "typescript",
    ".cts": "typescript",
    ".tsx": "tsx",
    ".py": "python",
    ".go": "go",
    ".rs": "rust",
    ".java": "java",
    ".kt": "kotlin",
    ".rb": "ruby",
    ".php": "php",
    ".cs": "c_sharp",
    ".swift": "swift",
    ".luau": "luau",
    ".lua": "lua",
    ".c": "c",
    ".cc": "cpp",
    ".cpp": "cpp",
    ".h": "c",
    ".hpp": "cpp",
});

let healthAstSlopFn = null;
let healthAstSlopPromise = null;

export function warmAstSlopModule() {
    if (healthAstSlopPromise) return healthAstSlopPromise;
    healthAstSlopPromise = import("../../health/ast-slop.js")
        .then((mod) => {
            if (typeof mod?.checkFileAstSlop === "function") healthAstSlopFn = mod.checkFileAstSlop;
            return healthAstSlopFn;
        })
        .catch(() => healthAstSlopFn);
    return healthAstSlopPromise;
}

function inferGuardLang(filePath) {
    return EXT_TO_LANG[extname(String(filePath ?? "")).toLowerCase()] ?? null;
}

function normalizeTouchedLineSet(touchedLines) {
    if (!touchedLines) return null;
    if (touchedLines instanceof Set) return touchedLines.size > 0 ? touchedLines : null;
    if (!Array.isArray(touchedLines)) return null;
    const s = new Set();
    for (const item of touchedLines) {
        if (typeof item === "number" && Number.isFinite(item) && item >= 1) s.add(Math.floor(item));
        else if (Array.isArray(item) && item.length >= 2) {
            const a = Math.max(1, Math.floor(Number(item[0])));
            for (let ln = a, b = Math.max(a, Math.floor(Number(item[1]))); ln <= b; ln++) s.add(ln);
        } else if (item && typeof item === "object" && Number.isFinite(item.start)) {
            const a = Math.max(1, Math.floor(item.start));
            for (let ln = a, b = Math.max(a, Math.floor(item.end ?? item.start)); ln <= b; ln++) s.add(ln);
        }
    }
    return s.size > 0 ? s : null;
}

function checkFallbackJsTsLine(lines, ln, raw, trimmed, isTestFile, push) {
    const win = lines.slice(ln - 1, Math.min(lines.length, ln + 2)).join(" ");
    if (!isTestFile && /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(win)) {
        push("empty_catch", "high", ln, ln, "Empty catch block swallows errors silently");
        return true;
    }
    if (
        !isTestFile &&
        /\bcatch\s*(?:\([^)]*\))?\s*\{\s*return\s+(?:null|undefined|false|\[\]|\{\})\s*;?\s*\}/.test(win)
    ) {
        push("fallback_masking_catch", "medium", ln, ln, "Catch block masks errors with broad fallback return");
        return true;
    }
    if (!isTestFile && /\b(?:console\.log|debugger)\b/.test(trimmed) && !/\/\/\s*plexer-ignore/.test(raw)) {
        push("stray_debug_log", "low", ln, ln, "Stray debug statement in touched code");
        return true;
    }
    return false;
}

function checkFallbackUnreachable({ lines, ln, raw, trimmed, isPy, touchedSet, push }) {
    if (!/^(?:return\b|throw\b)/.test(trimmed) || !(trimmed.endsWith(";") || isPy)) return;
    if (ln >= lines.length || !touchedSet?.has(ln + 1)) return;
    const nextRaw = lines[ln];
    const nextTrim = nextRaw.trim();
    const curIndent = raw.match(/^\s*/)?.[0].length ?? 0;
    const nextIndent = nextRaw.match(/^\s*/)?.[0].length ?? 0;
    if (
        nextTrim &&
        nextIndent === curIndent &&
        !/^(?:\/\/|#|\/\*|\*|[}\])]|\b(?:case|default|catch|finally|else|elif|except)\b)/.test(nextTrim)
    ) {
        push("unreachable_statement", "high", ln + 1, ln + 1, "Unreachable statement after return/throw");
    }
}

function runLightweightFallbackSlop(filePath, content, touchedSet, lang, { scanAll = false } = {}) {
    const lines = String(content ?? "").split(/\r?\n/);
    const lineNumbers = touchedSet?.size
        ? [...touchedSet].sort((a, b) => a - b)
        : scanAll
          ? Array.from({ length: Math.min(lines.length, MAX_FALLBACK_FULL_WRITE_LINES) }, (_, i) => i + 1)
          : [];
    if (!lineNumbers.length) return [];
    const findings = [];
    const isJsTs = JS_TS_LANGS.has(lang);
    const isPy = lang === "python";
    const isTestFile =
        /(?:^|\/)(?:tests?|__tests__|spec|benchmarks?)\/|(?:^|\/)test_[^/]+\.[^/]+$|[_.-](?:test|spec)\.[^/]+$/i.test(
            filePath,
        );
    const push = (rule, severity, line, endLine, message) => findings.push({ rule, severity, line, endLine, message });

    for (const ln of lineNumbers) {
        if (ln < 1 || ln > lines.length) continue;
        const raw = lines[ln - 1];
        const trimmed = raw.trim();
        if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*")) continue;
        if (isJsTs && checkFallbackJsTsLine(lines, ln, raw, trimmed, isTestFile, push)) continue;
        if (
            !isTestFile &&
            isPy &&
            /^except(?:\s+Exception)?\s*:\s*$/.test(trimmed) &&
            (lines[ln] ?? "").trim() === "pass"
        ) {
            push("empty_catch", "high", ln, ln + 1, "Bare/broad except: pass swallows errors silently");
            continue;
        }
        checkFallbackUnreachable({ lines, ln, raw, trimmed, isPy, touchedSet, push });
    }
    return findings;
}

export function filterFindingsToTouchedNewDebt(findings, touchedSet, beforeFindings = null) {
    const preKeys = new Set((beforeFindings ?? []).filter(Boolean).map((bf) => `${bf.rule}::${bf.message}`));
    const out = [];
    const seen = new Set();
    for (const raw of findings ?? []) {
        if (!raw || typeof raw !== "object") continue;
        const line = Number.isFinite(Number(raw.line)) ? Math.max(1, Math.floor(Number(raw.line))) : 1;
        const endLine = Number.isFinite(Number(raw.endLine)) ? Math.max(line, Math.floor(Number(raw.endLine))) : line;
        const f = {
            rule: String(raw.rule || "ast_guard"),
            severity: String(raw.severity || "medium"),
            line,
            endLine,
            message: String(raw.message || raw.rule || "AST guard finding"),
        };
        if (f.rule !== "syntax_error" && touchedSet?.size) {
            let overlaps = false;
            for (let ln = f.line; ln <= f.endLine; ln++)
                if (touchedSet.has(ln)) {
                    overlaps = true;
                    break;
                }
            if (!overlaps) continue;
        }
        const dedupeKey = `${f.rule}:${f.line}`;
        if (preKeys.has(`${f.rule}::${f.message}`) || seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        out.push(f);
    }
    return out;
}

export function runPostEditAstGuard(filePath, content, opts = {}) {
    const text = String(content ?? "");
    if (!filePath || !text || Buffer.byteLength(text, "utf8") > MAX_GUARD_FILE_BYTES) return [];
    const lang = opts.lang ?? inferGuardLang(filePath);
    const touchedSet = normalizeTouchedLineSet(opts.touchedLines);
    const findings = [];
    const beforeText = typeof opts.beforeText === "string" ? opts.beforeText : null;
    const warmGrammarsBg = () => {
        if (opts.warmGrammars === false) return;
        setImmediate(() => {
            void warmGrammars([filePath]);
        });
    };

    let hasNewSyntaxError = false;
    if (beforeText !== text) {
        try {
            const afterCheck = checkSyntaxDeltaSync(filePath, null, text);
            if (afterCheck === null) warmGrammarsBg();
            else if (!afterCheck.ok && afterCheck.afterErrors > 0) {
                const beforeErrors =
                    beforeText !== null ? (checkSyntaxDeltaSync(filePath, null, beforeText)?.afterErrors ?? 0) : 0;
                if (afterCheck.afterErrors > beforeErrors) {
                    hasNewSyntaxError = true;
                    const ln = afterCheck.firstErrorLine ?? 1;
                    const snip = afterCheck.firstErrorSnippet ? ` ("${afterCheck.firstErrorSnippet}")` : "";
                    findings.push({
                        rule: "syntax_error",
                        severity: "critical",
                        line: ln,
                        endLine: ln,
                        message: `${plural(afterCheck.afterErrors, "parse error")}${snip} — fix syntax before running tests`,
                    });
                }
            }
        } catch {
            /* non-fatal */
        }
    }

    const checker = typeof opts.checkFileAstSlop === "function" ? opts.checkFileAstSlop : healthAstSlopFn;
    const isCustom = typeof opts.checkFileAstSlop === "function";
    const grammarReady = Boolean(isCustom || grammarOf(grammarNameOf(filePath)));
    const touchedArr = touchedSet ? [...touchedSet].sort((a, b) => a - b) : undefined;
    const checkerPath =
        opts.repoRoot && isAbsolute(filePath)
            ? relative(resolve(opts.repoRoot), resolve(filePath)).replace(/\\/g, "/")
            : filePath;
    let slopRaw = [];
    let beforeSlop = null;

    if (!hasNewSyntaxError) {
        if (checker && grammarReady) {
            const cOpts = {
                lang,
                touchedLines: touchedArr,
                db: opts.db ?? null,
                graph: opts.graph ?? null,
                repoRoot: opts.repoRoot ?? null,
                fastGuard: true,
                skipReinvention: Boolean(opts.skipReinvention),
            };
            try {
                slopRaw = checker(checkerPath, text, cOpts) ?? [];
                if (beforeText && slopRaw.length > 0) beforeSlop = checker(checkerPath, beforeText, cOpts) ?? [];
            } catch {
                slopRaw = runLightweightFallbackSlop(checkerPath, text, touchedSet, lang, {
                    scanAll: beforeText === null,
                });
            }
        } else {
            if (!checker && !healthAstSlopPromise && opts.warmGrammars !== false)
                setImmediate(() => {
                    void warmAstSlopModule();
                });
            if (checker && !grammarReady) warmGrammarsBg();
            slopRaw = runLightweightFallbackSlop(filePath, text, touchedSet, lang, { scanAll: beforeText === null });
            if (beforeText && slopRaw.length > 0)
                beforeSlop = runLightweightFallbackSlop(filePath, beforeText, touchedSet, lang);
        }
    }

    for (const f of filterFindingsToTouchedNewDebt(slopRaw, touchedSet, beforeSlop)) {
        if (f.rule === "syntax_error" && findings.some((x) => x.rule === "syntax_error")) continue;
        findings.push(f);
    }
    findings.sort((a, b) => (SEV_RANK[a.severity] ?? 9) - (SEV_RANK[b.severity] ?? 9) || a.line - b.line);
    return findings.slice(0, MAX_ADVISORY_FINDINGS);
}

export function formatAstGuardAdvisory(relFile, findings) {
    if (!Array.isArray(findings) || !findings.length) return null;
    const syntax = findings.find((f) => f.rule === "syntax_error");
    const others = findings.filter((f) => f.rule !== "syntax_error");
    const parts = [];
    if (syntax) parts.push(`syntax guard: ${relFile}:L${syntax.line} ${syntax.message}`);
    if (others.length)
        parts.push(
            `ast guard (${relFile}): ${others
                .slice(0, 3)
                .map((f) => `${f.rule}@L${f.line} (${f.message})`)
                .join("; ")}`,
        );
    return parts.length ? `[plexer] ${parts.join(" | ")}` : null;
}
