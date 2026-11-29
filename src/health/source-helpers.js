/**
 * Shared helpers, file-flag computation, slop/type-bypass checks, silent-catch checks,
 * and stale-deprecation checks for `src/health/source-checks.js`.
 */
import { extname } from "node:path";
import { WALK_RELATIONS } from "../context/symbol-query.js";
import { spanRange } from "../util/span.js";
import { DETECTOR_CATEGORY } from "./constants.js";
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

export function makeSourceTracker(relPath, fileSymbols, lines, strippedLines) {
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
        goAtLine: new Array(lines.length).fill(false),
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

function extractJsTsCatchBlockBody(lines, i, lineNum, afterOpen) {
    const sameLineCloseIdx = afterOpen.indexOf("}");
    const blockLines = [];
    if (sameLineCloseIdx >= 0) {
        const inner = afterOpen.slice(0, sameLineCloseIdx).trim();
        if (inner) blockLines.push(inner);
        return { blockLines, endLine: lineNum, isInlineEmpty: !inner, sameLineCloseIdx };
    }
    let endLine = lineNum + 2;
    for (let k = i + 1; k < Math.min(lines.length, i + 6); k++) {
        const bl = lines[k].trim();
        if (bl.startsWith("}")) {
            endLine = k + 1;
            break;
        }
        if (bl && !bl.startsWith("//") && !bl.startsWith("/*") && !bl.startsWith("*")) {
            blockLines.push(bl);
        }
    }
    return { blockLines, endLine, isInlineEmpty: false, sameLineCloseIdx };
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

function checkJsTsSilentCatchOnLine(relPath, lines, i, lineNum, tracker, issues) {
    const rawLine = lines[i] || "";
    const catchMatch = /\bcatch\s*(?:\([^)]*\))?\s*\{/.exec(rawLine);
    if (!catchMatch || hasInlineSuppression(lines, lineNum, "silent_catches")) return;

    const afterOpen = rawLine.slice(catchMatch.index + catchMatch[0].length);
    const { blockLines, endLine, isInlineEmpty, sameLineCloseIdx } = extractJsTsCatchBlockBody(lines, i, lineNum, afterOpen);
    const symName = tracker.enclosingOf(lineNum);

    if (isInlineEmpty || blockLines.length === 0) {
        if (isInlineEmpty || (sameLineCloseIdx < 0 && i + 1 < lines.length && lines[i + 1].trim().startsWith("}"))) {
            const emptyEnd = sameLineCloseIdx >= 0 ? lineNum : lineNum + 1;
            issues.push(buildJsTsSilentCatchIssue(
                relPath, symName, lineNum, emptyEnd, `empty_catch_${rawLine.trim()}`,
                `empty_catch_L${lineNum}`,
                `Empty \`catch\` block at L${lineNum} silently swallows exceptions.`,
                `Handle, log with context, or rethrow the caught error instead of leaving \`catch\` empty.`,
                tracker,
            ));
        }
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
    const nextLine = (lines[i + 1] || "").trim();
    const afterNext = (lines[i + 2] || "").trim();
    const isSwallowedNext =
        nextLine === "pass" ||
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
        end_line: lineNum + 1,
        span: `L${lineNum}-L${lineNum + 1}`,
        identifier: `except_L${lineNum}`,
        summary: `Broad \`${trimmed}\` block at L${lineNum} swallows or masks errors via \`${nextLine}\`.`,
        suggestion: `Catch only specific expected exception types or re-raise unexpected errors.`,
    });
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
    if (flags.isJsTs && /\bcatch\s*(?:\([^)]*\))?\s*\{/.test(trimmed)) {
        checkJsTsSilentCatchOnLine(relPath, lines, i, lineNum, tracker, issues);
    } else if (flags.isPy && /^except(?:\s+Exception|\s*:)/.test(trimmed)) {
        checkPySilentExceptOnLine(relPath, lines, i, lineNum, trimmed, tracker, issues);
    } else if (flags.isLuau) {
        checkLuauSilentPcallOnLine(relPath, lines, i, lineNum, raw, tracker, issues);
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
    if (!fileFilter) return true;
    if (typeof fileFilter === "function") return Boolean(fileFilter(relPath));
    if (fileFilter instanceof Set) return fileFilter.has(relPath);
    if (Array.isArray(fileFilter)) return fileFilter.includes(relPath);
    return true;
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
