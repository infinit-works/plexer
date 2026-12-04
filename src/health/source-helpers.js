/**
 * Shared helpers, file-flag computation, slop/type-bypass checks, silent-catch checks,
 * and stale-deprecation checks for `src/health/source-checks.js`.
 */
import { extname } from "node:path";
import { WALK_RELATIONS } from "../context/symbol-query.js";
import { spanRange } from "../util/span.js";
import { DETECTOR_CATEGORY } from "./constants.js";
import { matchesFileFilter } from "./graph-topology.js";
import { mintIssueId } from "./state.js";
import { hasInlineSuppression, stripCodeStringsAndComments } from "./zones.js";

export function fnv1aHex8(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
        h = Math.imul(h ^ str.charCodeAt(i), 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, "0");
}

export function createEnclosingSymbolFinder(fileSymbols) {
    const spans = [];
    for (const sym of fileSymbols || []) {
        if (sym.aliasOf) continue;
        if (sym.kind !== "function" && sym.kind !== "method" && sym.kind !== "class") continue;
        const r = spanRange(sym.span);
        if (!r) continue;
        spans.push({ name: sym.name || "module", start: r.start, end: r.end, len: r.end - r.start });
    }
    spans.sort((a, b) => a.start - b.start || a.len - b.len);
    return (lineNum) => {
        let best = null;
        for (const s of spans) {
            if (s.start > lineNum) break;
            if (lineNum <= s.end && (!best || s.len < best.len)) {
                best = s;
            }
        }
        return best ? best.name : "module";
    };
}

export function mintAnchoredSourceId(detector, relPath, enclosingSymbol, contentKey, tracker) {
    const symPart =
        String(enclosingSymbol || "module")
            .replace(/\s+/g, "_")
            .replace(/[^a-zA-Z0-9_.-]/g, "")
            .slice(0, 24) || "module";
    const keyPart = String(contentKey || "").trim();
    let suffix;
    if (/^[a-zA-Z0-9_.-]{1,48}$/.test(keyPart)) {
        suffix = keyPart;
    } else {
        const tagMatch = /^([a-z][a-z0-9_]{1,22})_/.exec(keyPart);
        const tag = tagMatch ? `${tagMatch[1]}_` : "";
        suffix = `${tag}${fnv1aHex8(keyPart || `${detector}:${symPart}`)}`;
    }
    const baseKey = `${detector}::${relPath}::${symPart}::${suffix}`;
    const count = (tracker.idCounts.get(baseKey) || 0) + 1;
    tracker.idCounts.set(baseKey, count);
    const uniqueSuffix = count > 1 ? `${suffix}_${count}` : suffix;
    return mintIssueId(detector, relPath, `${symPart}::${uniqueSuffix}`);
}

export function makeSourceTracker(relPath, fileSymbols, _lines, strippedLines) {
    return {
        relPath,
        enclosingOf: createEnclosingSymbolFinder(fileSymbols),
        idCounts: new Map(),
        strippedLines,
        booleanStateCount: 0,
        firstBooleanStateLine: 1,
        shadowedLuauSchedulers: new Set(),
        luauBlockStack: [],
        luauLongState: { longClose: null },
        luauFnDepthBeforeLine: 0,
        luauLineCode: "",
        goStack: [],
    };
}

const AI_PROSE_RE =
    /^\s*(?:\/\/|#|--)\s*(?:Here we|This function simply|Now we will|Note that we|As requested|TODO:\s*implement later|Step \d+:\s+(?:Initialize|Return|Check|Validate)|Helper function to|Function that)\b/i;

export function isLuauFile(relPath) {
    const ext = extname(relPath).toLowerCase();
    return ext === ".luau" || ext === ".lua";
}

export function isClientRobloxPath(relPath) {
    const norm = relPath.replace(/\\/g, "/");
    return (
        /(?:^|\/)(?:Client|StarterPlayer|StarterPlayerScripts|StarterCharacterScripts|StarterGui|ReplicatedFirst)\//i.test(
            norm,
        ) || /\.client\.(?:luau|lua)$/i.test(norm)
    );
}

export function levenshtein(a, b) {
    if (a === b) return 0;
    if (Math.abs(a.length - b.length) > 2) return 3;
    const m = a.length;
    const n = b.length;
    const dp = Array.from({ length: m + 1 }, (_, idx) => idx);
    for (let j = 1; j <= n; j++) {
        let prev = dp[0];
        dp[0] = j;
        for (let i = 1; i <= m; i++) {
            const temp = dp[i];
            if (a[i - 1] === b[j - 1]) {
                dp[i] = prev;
            } else {
                dp[i] = 1 + Math.min(prev, dp[i], dp[i - 1]);
            }
            prev = temp;
        }
    }
    return dp[m];
}

export function checkStaleDeprecationsInFile(relPath, lines, fileSymbols, incomingByTarget, potentials, issues) {
    for (const sym of fileSymbols) {
        potentials.stale_deprecations += 1;
        const range = spanRange(sym.span);
        if (!range) continue;
        const lookbackStart = Math.max(0, range.start - 5);
        const headerWindow = lines.slice(lookbackStart, range.start + 1).join("\n");
        if (/@deprecated\b|#\[deprecated/i.test(headerWindow)) {
            const callers = [...(incomingByTarget.get(sym.id) || [])].filter((cid) => cid !== sym.id);
            if (callers.length > 0 && !hasInlineSuppression(lines, range.start, "stale_deprecations")) {
                issues.push({
                    id: mintIssueId("stale_deprecations", relPath, sym.name),
                    detector: "stale_deprecations",
                    category: DETECTOR_CATEGORY.stale_deprecations || "slop",
                    dimension: "code_quality",
                    tier: "T3",
                    confidence: "high",
                    severity: "medium",
                    file: relPath,
                    line: range.start,
                    end_line: range.end,
                    span: sym.span,
                    identifier: sym.name,
                    summary: `Deprecated ${sym.kind} \`${sym.name}\` still has ${callers.length} active caller(s) in the graph.`,
                    suggestion: `Migrate the ${callers.length} caller(s) of \`${sym.name}\` (check with \`plexer callers ${sym.name}\`) and remove the deprecated shim.`,
                });
            }
        }
    }
}

export function checkSlopAndTypeBypassesOnLine(relPath, lines, lineNum, trimmed, flags, tracker, issues) {
    const symName = tracker.enclosingOf(lineNum);
    if (flags.allowSlop) {
        if (AI_PROSE_RE.test(trimmed) && !hasInlineSuppression(lines, lineNum, "ai_slop")) {
            issues.push({
                id: mintAnchoredSourceId("ai_slop", relPath, symName, trimmed, tracker),
                detector: "ai_slop",
                category: "slop",
                dimension: "code_quality",
                tier: "T1",
                confidence: "medium",
                severity: "low",
                file: relPath,
                symbol: symName,
                line: lineNum,
                end_line: lineNum,
                span: `L${lineNum}-L${lineNum}`,
                identifier: `L${lineNum}`,
                summary: `AI filler / restatement comment on L${lineNum}: \`${trimmed.slice(0, 70)}\``,
                suggestion: `Delete the restatement comment on L${lineNum} unless it documents a non-obvious invariant.`,
            });
        }
        if (
            /\b(?:console\.log|print)\s*\(\s*["'`](?:DEBUG|TEMP|FIXME|HERE\b|TODO)/i.test(trimmed) &&
            !hasInlineSuppression(lines, lineNum, "debug_logs")
        ) {
            issues.push({
                id: mintAnchoredSourceId("debug_logs", relPath, symName, trimmed, tracker),
                detector: "debug_logs",
                category: "slop",
                dimension: "code_quality",
                tier: "T1",
                confidence: "high",
                severity: "low",
                file: relPath,
                symbol: symName,
                line: lineNum,
                end_line: lineNum,
                span: `L${lineNum}-L${lineNum}`,
                identifier: `L${lineNum}`,
                fixer: "debug-logs",
                summary: `Stray debug log statement on L${lineNum}: \`${trimmed.slice(0, 70)}\``,
                suggestion: `Remove the debug print on L${lineNum} (or run \`plexer health autofix debug-logs\`).`,
            });
        }
    }

    if (flags.allowTypes && (flags.isTs || flags.isLuau || flags.isPy)) {
        const codeOnly =
            tracker.strippedLines[lineNum - 1] ??
            stripCodeStringsAndComments(lines[lineNum - 1] || trimmed, flags.isLuau, flags.isPy, relPath);
        const isTsBypass = flags.isTs && (/\bas\s+any\b|:\s*any\b/.test(codeOnly) || /@ts-ignore\b/.test(trimmed));
        const isLuauBypass = flags.isLuau && (/::\s*any\b/.test(codeOnly) || /^--!nocheck\b/.test(trimmed));
        const isPyBypass = flags.isPy && /#\s*type:\s*ignore\s*$/.test(trimmed);
        if ((isTsBypass || isLuauBypass || isPyBypass) && !hasInlineSuppression(lines, lineNum, "type_bypasses")) {
            issues.push({
                id: mintAnchoredSourceId("type_bypasses", relPath, symName, trimmed, tracker),
                detector: "type_bypasses",
                category: "types",
                dimension: "code_quality",
                tier: "T2",
                confidence: "high",
                severity: "low",
                file: relPath,
                symbol: symName,
                line: lineNum,
                end_line: lineNum,
                span: `L${lineNum}-L${lineNum}`,
                identifier: `L${lineNum}`,
                summary: `Unsound type bypass on L${lineNum}: \`${trimmed.slice(0, 70)}\``,
                suggestion: `Replace the \`any\` / unguarded type suppression with a concrete type or narrowed union.`,
            });
        }
    }
}

export function isLuauContinuationLine(lines, idx) {
    for (let k = idx - 1; k >= 0 && k >= idx - 4; k--) {
        const prevCode = stripCodeStringsAndComments(lines[k] || "", true, false).trim();
        if (!prevCode) continue;
        return /(?:[=,{(\[+\-*/%^#]|(?:\.\.)|\b(?:return|and|or|not|in)\b)\s*$/.test(prevCode);
    }
    return false;
}

function extractJsTsCatchBlockBody(lines, strippedLines, i, lineNum, afterOpen) {
    const sameLineCloseIdx = afterOpen.indexOf("}");
    const blockLines = [];
    if (sameLineCloseIdx >= 0) {
        const inner = afterOpen.slice(0, sameLineCloseIdx).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/, "").trim();
        if (inner) blockLines.push(inner);
        return { blockLines, endLine: lineNum, isInlineEmpty: !inner, foundClose: true, sameLineCloseIdx };
    }
    let endLine = lineNum + 2;
    let foundClose = false;
    for (let k = i + 1; k < Math.min(lines.length, i + 14); k++) {
        const stripped = (strippedLines?.[k] ?? lines[k] ?? "").trim();
        const rawTrim = (lines[k] || "").trim();
        if (stripped.startsWith("}") || rawTrim.startsWith("}")) {
            endLine = k + 1;
            foundClose = true;
            break;
        }
        if (stripped && !stripped.startsWith("//") && !stripped.startsWith("/*") && !stripped.startsWith("*")) {
            blockLines.push(rawTrim);
        }
    }
    return { blockLines, endLine, isInlineEmpty: false, foundClose, sameLineCloseIdx };
}

function buildJsTsSilentCatchIssue(relPath, symName, lineNum, endLine, anchorKey, identifier, summary, suggestion, tracker) {
    return {
        id: mintAnchoredSourceId("silent_catches", relPath, symName, anchorKey, tracker),
        detector: "silent_catches",
        category: "catches",
        dimension: "code_quality",
        tier: "T3",
        confidence: "medium",
        severity: "medium",
        file: relPath,
        symbol: symName,
        line: lineNum,
        end_line: endLine,
        span: `L${lineNum}-L${endLine}`,
        identifier,
        summary,
        suggestion,
    };
}

function checkJsTsPromiseSilentCatchOnLine(relPath, lines, i, lineNum, tracker, issues) {
    const codeLine = tracker.strippedLines[i] ?? lines[i] ?? "";
    if (
        !/\.catch\s*\(\s*(?:\(\s*[A-Za-z_$]?[A-Za-z0-9_$]*\s*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>\s*(?:\{\s*\}|undefined\b)\s*\)/.test(codeLine) &&
        !/\.catch\s*\(\s*function\s*\([^)]*\)\s*\{\s*\}\s*\)/.test(codeLine)
    ) {
        return;
    }
    if (hasInlineSuppression(lines, lineNum, "silent_catches")) return;
    const symName = tracker.enclosingOf(lineNum);
    issues.push(buildJsTsSilentCatchIssue(
        relPath, symName, lineNum, lineNum, `promise_empty_catch_${codeLine.trim()}`,
        `promise_catch_L${lineNum}`,
        `Silent promise \`.catch(() => {})\` handler at L${lineNum} swallows asynchronous rejections.`,
        `Log, handle, or propagate the rejected error inside \`.catch(...)\`.`,
        tracker,
    ));
}

const VACUOUS_CATCH_COMMENT_RE =
    /^(?:ignore|ignored|ignoring|noop|no-op|empty|todo|fixme|hack|xxx|swallow|swallowed|silent|pass|ok|suppress|suppressed|unused|skip|skipped|nothing|none)\b[\s.!?:;-]*$/i;

function extractRawJsCatchBlockText(lines, i, emptyEnd, rawLine) {
    const rawCatch = /\bcatch\s*(?:\([^)]*\))?\s*\{/.exec(rawLine);
    if (!rawCatch) return "";
    const startSlice = rawLine.slice(rawCatch.index + rawCatch[0].length);
    if (emptyEnd <= i + 1) {
        const closeIdx = startSlice.indexOf("}");
        return closeIdx >= 0 ? startSlice.slice(0, closeIdx) : startSlice;
    }
    const mid = lines.slice(i + 1, Math.max(i + 1, emptyEnd - 1)).join("\n");
    const last = lines[emptyEnd - 1] || "";
    const lastClose = last.indexOf("}");
    return `${startSlice}\n${mid}\n${lastClose >= 0 ? last.slice(0, lastClose) : last}`;
}

function hasSubstantiveCatchComment(rawInner) {
    if (!rawInner) return false;
    const comments = [];
    for (const m of rawInner.matchAll(/\/\*([\s\S]*?)\*\/|\/\/([^\n]*)/g)) {
        const cleaned = String(m[1] ?? m[2] ?? "")
            .replace(/^\s*\*+/gm, "")
            .replace(/\s+/g, " ")
            .trim();
        if (cleaned) comments.push(cleaned);
    }
    if (comments.length === 0) return false;
    const joined = comments.join(" ").trim();
    if (VACUOUS_CATCH_COMMENT_RE.test(joined)) return false;
    return /[A-Za-z]{3,}/.test(joined) && (joined.includes(" ") || joined.includes("-") || joined.length >= 10);
}

function checkJsTsSilentCatchOnLine(relPath, lines, i, lineNum, tracker, issues) {
    const rawLine = lines[i] || "";
    const codeLine = tracker.strippedLines[i] ?? rawLine;
    const catchMatch = /\bcatch\s*(?:\([^)]*\))?\s*\{/.exec(codeLine);
    if (!catchMatch || hasInlineSuppression(lines, lineNum, "silent_catches")) return;

    const afterOpen = codeLine.slice(catchMatch.index + catchMatch[0].length);
    const { blockLines, endLine, isInlineEmpty, foundClose, sameLineCloseIdx } = extractJsTsCatchBlockBody(
        lines,
        tracker.strippedLines,
        i,
        lineNum,
        afterOpen,
    );
    const symName = tracker.enclosingOf(lineNum);

    if (isInlineEmpty || (foundClose && blockLines.length === 0)) {
        const emptyEnd = sameLineCloseIdx >= 0 ? lineNum : endLine;
        const rawInner = extractRawJsCatchBlockText(lines, i, emptyEnd, rawLine);
        if (hasSubstantiveCatchComment(rawInner)) return;
        const hasCommentInside = /\/\*|\/\//.test(rawInner);
        issues.push(buildJsTsSilentCatchIssue(
            relPath, symName, lineNum, emptyEnd, `empty_catch_${rawLine.trim()}`,
            `empty_catch_L${lineNum}`,
            hasCommentInside
                ? `Comment-only \`catch\` block at L${lineNum} silently swallows exceptions.`
                : `Empty \`catch\` block at L${lineNum} silently swallows exceptions.`,
            `Handle, log with context, or document why ignoring the caught error is safe.`,
            tracker,
        ));
        return;
    }

    if (blockLines.length !== 1) return;
    const onlyLine = blockLines[0];
    if (/^console\.(?:error|warn|log)\(/.test(onlyLine)) {
        issues.push(buildJsTsSilentCatchIssue(
            relPath, symName, lineNum, endLine, `log_only_${onlyLine}`,
            `log_only_catch_L${lineNum}`,
            `Log-only \`catch\` block at L${lineNum} logs the error and continues execution without rethrowing or returning a fallback.`,
            `Propagate the error, return an explicit error result, or document why continuing after failure is safe.`,
            tracker,
        ));
    } else if (/^return\s+undefined\s*;?$/.test(onlyLine)) {
        issues.push(buildJsTsSilentCatchIssue(
            relPath, symName, lineNum, endLine, `empty_return_${onlyLine}`,
            `catch_return_empty_L${lineNum}`,
            `Broad \`catch\` block at L${lineNum} masks exceptions as \`${onlyLine}\`.`,
            `Narrow the caught error type or surface the failure explicitly to callers.`,
            tracker,
        ));
    }
}

function checkPySilentExceptOnLine(relPath, lines, i, lineNum, trimmed, tracker, issues) {
    const exceptIndent = (lines[i].match(/^\s*/) || [""])[0].length;
    let firstCodeIdx = -1;
    let secondCodeIdx = -1;
    for (let k = i + 1; k < Math.min(lines.length, i + 12); k++) {
        const rawL = lines[k] || "";
        const t = rawL.trim();
        if (!t || t.startsWith("#")) continue;
        const ind = (rawL.match(/^\s*/) || [""])[0].length;
        if (ind <= exceptIndent) break;
        if (firstCodeIdx === -1) firstCodeIdx = k;
        else {
            secondCodeIdx = k;
            break;
        }
    }
    if (firstCodeIdx === -1) return;
    const nextLine = (lines[firstCodeIdx] || "").replace(/#.*$/, "").trim();
    const afterNext = secondCodeIdx !== -1 ? (lines[secondCodeIdx] || "").replace(/#.*$/, "").trim() : "";
    const isSwallowedNext =
        nextLine === "pass" ||
        nextLine === "..." ||
        /^return\s+(?:\[\]|\{\}|None)$/.test(nextLine) ||
        /^(?:logger|logging|print)\b/.test(nextLine);
    if (!isSwallowedNext || /^(?:raise|return)\b/.test(afterNext) || hasInlineSuppression(lines, lineNum, "silent_catches")) {
        return;
    }
    const symName = tracker.enclosingOf(lineNum);
    issues.push({
        id: mintAnchoredSourceId("silent_catches", relPath, symName, `py_except_${trimmed}_${nextLine}`, tracker),
        detector: "silent_catches",
        category: "catches",
        dimension: "code_quality",
        tier: "T3",
        confidence: "high",
        severity: "medium",
        file: relPath,
        symbol: symName,
        line: lineNum,
        end_line: firstCodeIdx + 1,
        span: `L${lineNum}-L${firstCodeIdx + 1}`,
        identifier: `except_L${lineNum}`,
        summary: `Broad \`${trimmed}\` block at L${lineNum} swallows or masks errors via \`${nextLine}\`.`,
        suggestion: `Catch only specific expected exception types or re-raise unexpected errors.`,
    });
}

const GO_FALLIBLE_CALL_RE =
    /\b(?:Close|Write|WriteString|WriteFile|Flush|Sync|Remove|RemoveAll|Mkdir|MkdirAll|Rename|Copy|Exec|Query|QueryRow|Send|Recv|Decode|Encode|Unmarshal|Marshal|Parse|Save|Open|Connect|Dial|Do|Run|Start|Stop|Shutdown|SetDeadline|SetReadDeadline|SetWriteDeadline)\s*\(/;

function checkGoSilentErrorOnLine(relPath, lines, i, lineNum, tracker, issues) {
    const codeLine = (tracker.strippedLines[i] || "").trim();
    if (!codeLine || hasInlineSuppression(lines, lineNum, "silent_catches")) return;
    const symName = tracker.enclosingOf(lineNum);

    if (/^_\s*=\s*.+\(/.test(codeLine) && GO_FALLIBLE_CALL_RE.test(codeLine)) {
        issues.push(buildJsTsSilentCatchIssue(
            relPath, symName, lineNum, lineNum, `go_discard_err_${codeLine}`,
            `go_discard_err_L${lineNum}`,
            `Go statement at L${lineNum} discards returned error via \`_ = ...\` on a fallible call.`,
            `Capture and handle or propagate the error instead of assigning it to \`_\`.`,
            tracker,
        ));
        return;
    }

    const ifErrMatch = /\bif\s+(?:[^;]+;\s*)?err\s*!=\s*nil\s*\{/.exec(codeLine);
    if (!ifErrMatch) return;
    const afterOpen = codeLine.slice(ifErrMatch.index + ifErrMatch[0].length);
    const { blockLines, endLine, isInlineEmpty, foundClose, sameLineCloseIdx } = extractJsTsCatchBlockBody(
        lines,
        tracker.strippedLines,
        i,
        lineNum,
        afterOpen,
    );
    if (isInlineEmpty || (foundClose && blockLines.length === 0)) {
        const emptyEnd = sameLineCloseIdx >= 0 ? lineNum : endLine;
        issues.push(buildJsTsSilentCatchIssue(
            relPath, symName, lineNum, emptyEnd, `go_empty_if_err_${codeLine}`,
            `go_empty_if_err_L${lineNum}`,
            `Empty \`if err != nil {}\` block at L${lineNum} silently ignores an error.`,
            `Handle, wrap, or return \`err\` instead of leaving \`if err != nil\` empty.`,
            tracker,
        ));
    }
}

const RUST_FALLIBLE_CALL_RE =
    /(?:\.\s*(?:write|write_all|write_fmt|flush|sync_all|sync_data|send|try_send|recv|parse|save|close|shutdown|connect|bind|listen|execute|query|commit|rollback|remove|rename|copy|create|open|await)\b|\b(?:fs|io|std::fs|std::io)::[a-z_]+\s*\()/;

function checkRustSilentErrorOnLine(relPath, lines, i, lineNum, tracker, issues) {
    const codeLine = (tracker.strippedLines[i] || "").trim();
    if (!codeLine || hasInlineSuppression(lines, lineNum, "silent_catches")) return;
    const symName = tracker.enclosingOf(lineNum);

    if (/^let\s+_\s*=/.test(codeLine) && RUST_FALLIBLE_CALL_RE.test(codeLine)) {
        issues.push(buildJsTsSilentCatchIssue(
            relPath, symName, lineNum, lineNum, `rust_discard_result_${codeLine}`,
            `rust_discard_result_L${lineNum}`,
            `Rust \`let _ = ...\` at L${lineNum} silently discards a fallible \`Result\` return value.`,
            `Propagate the error with \`?\`, handle \`Err(e)\`, or log the failure explicitly.`,
            tracker,
        ));
        return;
    }

    const errArmMatch = /\bErr\s*\(\s*_[A-Za-z0-9_]*\s*\)\s*=>\s*\{/.exec(codeLine);
    if (errArmMatch) {
        const afterOpen = codeLine.slice(errArmMatch.index + errArmMatch[0].length);
        const { blockLines, endLine, isInlineEmpty, foundClose, sameLineCloseIdx } = extractJsTsCatchBlockBody(
            lines,
            tracker.strippedLines,
            i,
            lineNum,
            afterOpen,
        );
        if (isInlineEmpty || (foundClose && blockLines.length === 0)) {
            const emptyEnd = sameLineCloseIdx >= 0 ? lineNum : endLine;
            issues.push(buildJsTsSilentCatchIssue(
                relPath, symName, lineNum, emptyEnd, `rust_empty_err_arm_${codeLine}`,
                `rust_empty_err_arm_L${lineNum}`,
                `Empty \`Err(_) => {}\` match arm at L${lineNum} silently swallows an error.`,
                `Log, handle, or propagate the \`Err\` variant instead of ignoring it.`,
                tracker,
            ));
        }
    } else if (/\bErr\s*\(\s*_[A-Za-z0-9_]*\s*\)\s*=>\s*\(\s*\)\s*,?/.test(codeLine)) {
        issues.push(buildJsTsSilentCatchIssue(
            relPath, symName, lineNum, lineNum, `rust_unit_err_arm_${codeLine}`,
            `rust_empty_err_arm_L${lineNum}`,
            `No-op \`Err(_) => ()\` match arm at L${lineNum} silently swallows an error.`,
            `Log, handle, or propagate the \`Err\` variant instead of returning unit \`()\`.`,
            tracker,
        ));
    }
}

function extractPcallWindowText(lines, startIdx) {
    let pcallDepth = 0;
    let sawPcallOpen = false;
    const callLines = [];
    for (let k = startIdx; k < Math.min(lines.length, startIdx + 8); k++) {
        const cLine = stripCodeStringsAndComments(lines[k] || "", true, false);
        callLines.push(cLine);
        for (let p = 0; p < cLine.length; p++) {
            if (cLine[p] === "(") {
                pcallDepth += 1;
                sawPcallOpen = true;
            } else if (cLine[p] === ")") {
                pcallDepth = Math.max(0, pcallDepth - 1);
            }
        }
        if (sawPcallOpen && pcallDepth === 0) break;
    }
    return callLines.join("\n");
}

function checkLuauSilentPcallOnLine(relPath, lines, i, lineNum, raw, tracker, issues) {
    if (!/^\s*(?:local\s+_(?:\s*,\s*_)*\s*=\s*)?pcall\s*\(/.test(raw) || isLuauContinuationLine(lines, i)) {
        return;
    }
    if (hasInlineSuppression(lines, lineNum, "silent_catches")) return;
    const pcallWindow = extractPcallWindowText(lines, i);
    const isBestEffortCleanup =
        /(?::|\.)(?:Destroy|Disconnect|ClearAllChildren|SetCore|SetCoreGuiEnabled)\b|\btask\.cancel\b|\bcancel\s*\(/.test(
            pcallWindow,
        );
    if (isBestEffortCleanup) return;
    const symName = tracker.enclosingOf(lineNum);
    issues.push({
        id: mintAnchoredSourceId("silent_catches", relPath, symName, `luau_pcall_${raw.trim()}`, tracker),
        detector: "silent_catches",
        category: "catches",
        dimension: "code_quality",
        tier: "T2",
        confidence: "high",
        severity: "medium",
        file: relPath,
        symbol: symName,
        line: lineNum,
        end_line: lineNum,
        span: `L${lineNum}-L${lineNum}`,
        identifier: `pcall_L${lineNum}`,
        summary: `Unchecked \`pcall(...)\` at L${lineNum} discards \`(ok, err)\` and silently ignores runtime failures.`,
        suggestion: `Capture \`local ok, err = pcall(...)\` and handle or warn on \`not ok\`.`,
    });
}

export function checkSilentCatchesOnLine(relPath, lines, i, lineNum, raw, trimmed, flags, tracker, issues) {
    if (!flags.allowCatches) return;
    if (flags.isJsTs) {
        if (/\bcatch\s*(?:\([^)]*\))?\s*\{/.test(tracker.strippedLines[i] ?? trimmed)) {
            checkJsTsSilentCatchOnLine(relPath, lines, i, lineNum, tracker, issues);
        }
        if (/\.catch\s*\(/.test(tracker.strippedLines[i] ?? trimmed)) {
            checkJsTsPromiseSilentCatchOnLine(relPath, lines, i, lineNum, tracker, issues);
        }
    } else if (flags.isPy && /^except(?:\s+Exception|\s*:)/.test(trimmed)) {
        checkPySilentExceptOnLine(relPath, lines, i, lineNum, trimmed, tracker, issues);
    } else if (flags.isLuau) {
        checkLuauSilentPcallOnLine(relPath, lines, i, lineNum, raw, tracker, issues);
    } else if (flags.isGo) {
        checkGoSilentErrorOnLine(relPath, lines, i, lineNum, tracker, issues);
    } else if (flags.isRust) {
        checkRustSilentErrorOnLine(relPath, lines, i, lineNum, tracker, issues);
    }
}

const JSTS_SOURCE_EXTS = new Set([".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs"]);
const TS_SOURCE_EXTS = new Set([".ts", ".tsx"]);
const REACT_SOURCE_EXTS = new Set([".jsx", ".tsx"]);

export function buildSourceCheckFlags(relPath, ignoreRules, enabled) {
    const ext = extname(relPath).toLowerCase();
    return {
        isLuau: isLuauFile(relPath),
        isPy: ext === ".py",
        isJsTs: JSTS_SOURCE_EXTS.has(ext),
        isTs: TS_SOURCE_EXTS.has(ext),
        isReact: REACT_SOURCE_EXTS.has(ext),
        isRust: ext === ".rs",
        isGo: ext === ".go",
        wantTraps: enabled.wantTraps,
        wantSecurity: enabled.wantSecurity,
        allowDead: enabled.wantDead && !ignoreRules.isIgnored(relPath, "dead"),
        allowSlop: enabled.wantSlop && !ignoreRules.isIgnored(relPath, "slop"),
        allowTypes: enabled.wantTypes && !ignoreRules.isIgnored(relPath, "types"),
        allowCatches: enabled.wantCatches && !ignoreRules.isIgnored(relPath, "catches"),
        allowTraps: enabled.wantTraps && !ignoreRules.isIgnored(relPath, "traps"),
        allowSecurity: enabled.wantSecurity && !ignoreRules.isIgnored(relPath, "security"),
    };
}

export function recordSourceCheckPotentials(relPath, flags, ignoreRules, potentials) {
    if (flags.allowTypes && (flags.isTs || flags.isLuau || flags.isPy)) potentials.type_bypasses += 1;
    if (flags.allowSlop) {
        potentials.ai_slop += 1;
        potentials.debug_logs += 1;
    }
    if (flags.allowCatches) potentials.silent_catches += 1;
    if (flags.isLuau) {
        if (flags.allowSecurity) potentials.roblox_security += 1;
        if (flags.allowTraps) potentials.luau_quality += 1;
    }
    if (flags.allowTraps) potentials.language_traps += 1;
    if (flags.allowSecurity && !ignoreRules.isIgnored(relPath, "security_traps")) {
        potentials.security_traps += 1;
    }
}

export function matchesSourceFileFilter(fileFilter, relPath) {
    return matchesFileFilter(fileFilter, relPath);
}

export function buildSourceCheckGraphIndices(graph) {
    const symbolsByFile = new Map();
    const incomingByTarget = new Map();
    for (const node of graph.nodes) {
        if (node.kind === "file") continue;
        if (!symbolsByFile.has(node.path)) symbolsByFile.set(node.path, []);
        symbolsByFile.get(node.path).push(node);
    }
    for (const edge of graph.edges) {
        if (!WALK_RELATIONS.has(edge.relation)) continue;
        if (!incomingByTarget.has(edge.target)) incomingByTarget.set(edge.target, new Set());
        incomingByTarget.get(edge.target).add(edge.source);
    }
    return { symbolsByFile, incomingByTarget };
}

export function fillZeroSourcePotentials(potentials, enabledCategories, scoredFileCount, luauFileCount) {
    for (const k of Object.keys(potentials)) {
        const cat = DETECTOR_CATEGORY[k];
        if (cat && !enabledCategories.has(cat)) continue;
        if (k === "luau_quality" || k === "roblox_security") {
            if (potentials[k] === 0 && luauFileCount > 0) potentials[k] = luauFileCount;
            continue;
        }
        if (potentials[k] === 0) potentials[k] = scoredFileCount;
    }
}
