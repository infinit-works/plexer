/**
 * Unused-import pruning, reactive smell checks, and consolidated enum-bypass
 * detection for `src/health/source-checks.js`.
 */
import { extname } from "node:path";
import { mintIssueId } from "./state.js";
import {
    createCodeStripState,
    hasInlineSuppression,
    hasWordToken,
    stepLuauBlockDepth,
    stripCodeLineWithState,
    stripCodeLines,
    stripCodeStringsAndComments,
} from "./zones.js";
import { mintAnchoredSourceId } from "./source-helpers.js";

function checkLuauReactiveSmells(relPath, lines, tracker, issues) {
    let inComputedStart = 0;
    let depth = 0;
    for (let i = 0; i < lines.length; i++) {
        const lineNum = i + 1;
        const trimmed = lines[i].trim();
        if (!trimmed || trimmed.startsWith("--")) continue;
        if (inComputedStart === 0 && /\b(?:Flux\.)?computed\s*\(\s*function\b/.test(trimmed)) {
            inComputedStart = lineNum;
            depth = stepLuauBlockDepth(0, trimmed) || 1;
            continue;
        }
        if (inComputedStart === 0) continue;
        depth = stepLuauBlockDepth(depth, trimmed);
        if (/\b(?::set\s*\(|Instance\.new\s*\(|:Connect\s*\()/.test(trimmed) && !hasInlineSuppression(lines, lineNum, "reactive_smells")) {
            const symName = tracker.enclosingOf(lineNum);
            issues.push({
                id: mintAnchoredSourceId("reactive_smells", relPath, symName, `computed_side_effect_${trimmed}`, tracker),
                detector: "reactive_smells",
                category: "traps",
                dimension: "code_quality",
                tier: "T3",
                confidence: "high",
                severity: "high",
                file: relPath,
                symbol: symName,
                line: lineNum,
                end_line: lineNum,
                span: `L${lineNum}-L${lineNum}`,
                identifier: `computed_side_effect_L${lineNum}`,
                summary: `Reactive side effect inside \`computed\` callback on L${lineNum} (\`${trimmed.slice(0, 60)}\`).`,
                suggestion: `Keep \`computed\` callbacks pure; move signal writes (\`:set()\`), \`Instance.new\`, or event connections into \`effect\` / \`scope\`.`,
            });
        }
        if (depth <= 0) {
            inComputedStart = 0;
            depth = 0;
        }
    }
}

function checkReactHookSmells(relPath, lines, tracker, issues) {
    for (let i = 0; i < lines.length; i++) {
        const lineNum = i + 1;
        const trimmed = lines[i].trim();
        if (!trimmed || trimmed.startsWith("//")) continue;
        if (
            /^(?:if|for|while)\s*\([^)]*\)\s*\{?[^\n]*\buse(?:State|Effect|Memo|Callback|Ref|Context)\s*\(/.test(trimmed) &&
            !hasInlineSuppression(lines, lineNum, "reactive_smells")
        ) {
            const symName = tracker.enclosingOf(lineNum);
            issues.push({
                id: mintAnchoredSourceId("reactive_smells", relPath, symName, `conditional_hook_${trimmed}`, tracker),
                detector: "reactive_smells",
                category: "traps",
                dimension: "code_quality",
                tier: "T3",
                confidence: "high",
                severity: "high",
                file: relPath,
                symbol: symName,
                line: lineNum,
                end_line: lineNum,
                span: `L${lineNum}-L${lineNum}`,
                identifier: `conditional_hook_L${lineNum}`,
                summary: `React hook invoked conditionally or inside a loop on L${lineNum}.`,
                suggestion: `Call React hooks unconditionally at the top level of your component or custom hook.`,
            });
        }
    }
}

export function checkReactiveSmellsInFile(relPath, lines, flags, potentials, tracker, issues) {
    if (!flags.allowTraps || (!flags.isLuau && !flags.isJsTs)) return;
    potentials.reactive_smells += 1;
    if (flags.isLuau) checkLuauReactiveSmells(relPath, lines, tracker, issues);
    if (flags.isJsTs) checkReactHookSmells(relPath, lines, tracker, issues);
}

function buildStrippedTokenLineIndex(strippedLines) {
    const tokenLines = new Map();
    const re = /[A-Za-z_$][A-Za-z0-9_$]*/g;
    for (let i = 0; i < strippedLines.length; i++) {
        const s = strippedLines[i];
        if (!s) continue;
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(s)) !== null) {
            const tok = m[0];
            let lineSet = tokenLines.get(tok);
            if (!lineSet) {
                lineSet = new Set();
                tokenLines.set(tok, lineSet);
            }
            lineSet.add(i);
        }
    }
    return tokenLines;
}

function isIdentUsedOutsideSpan(tokenLines, ident, startIdx, endIdx) {
    const set = tokenLines.get(ident);
    if (!set) return false;
    for (const lnIdx of set) {
        if (lnIdx < startIdx || lnIdx > endIdx) return true;
    }
    return false;
}

/**
 * Count non-comment token references to `ident` in `lines` excluding `lineIdx`.
 * Shared between `unused_imports` detection and `autofix unused-imports`.
 */
export function countIdentifierUsesOutsideLine(lines, lineIdx, ident, isPy = false, isLuau = false, tokenLines = null) {
    if (tokenLines) {
        return isIdentUsedOutsideSpan(tokenLines, ident, lineIdx, lineIdx) ? 1 : 0;
    }
    const stripped = stripCodeLines(lines, { isPy, isLuau });
    const idxMap = buildStrippedTokenLineIndex(stripped);
    return isIdentUsedOutsideSpan(idxMap, ident, lineIdx, lineIdx) ? 1 : 0;
}

function pruneNamedImportSpecifiers(line, trimmed, lines, lineIdx, isPy = false, isLuau = false, tokenLines = null) {
    if (/;.*\S/.test(trimmed)) return null;
    const namedMatch = /^(\s*import\s*)\{([^}]+)\}(\s*from\s*["'][^"']+["']\s*;?\s*)$/.exec(line);
    if (!namedMatch) return null;
    const [, prefix, rawSpecs, suffix] = namedMatch;
    const specs = rawSpecs.split(",").map((s) => s.trim()).filter(Boolean);
    if (specs.length === 0) return null;

    const kept = [];
    const removedNames = [];
    for (const spec of specs) {
        if (/^type\s+/.test(spec)) {
            kept.push(spec);
            continue;
        }
        const aliasMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/.exec(spec);
        if (!aliasMatch) {
            kept.push(spec);
            continue;
        }
        const localIdent = aliasMatch[2] || aliasMatch[1];
        if (countIdentifierUsesOutsideLine(lines, lineIdx, localIdent, isPy, isLuau, tokenLines) === 0) {
            removedNames.push(localIdent);
        } else {
            kept.push(spec);
        }
    }

    if (removedNames.length === 0) return null;
    if (kept.length === 0) {
        return {
            action: "remove",
            after: "<removed>",
            removedNames,
            identifier: removedNames[0],
        };
    }
    const rebuilt = `${prefix}{ ${kept.join(", ")} }${suffix}`;
    return {
        action: "replace",
        line: rebuilt,
        after: rebuilt.trim(),
        removedNames,
        identifier: removedNames.join(","),
    };
}

/**
 * Determine whether `line` at `lineIdx` imports unused identifiers.
 * Returns a shared edit descriptor consumed by both `unused_imports` scanning and `autofix`.
 */
export function findUnusedImportEditOnLine(line, trimmed, lines, lineIdx, isPy = false, isLuau = false, tokenLines = null) {
    if (/;.*\S/.test(trimmed)) return null;
    const luauReq = /^local\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*require\([^)]+\)\s*$/.exec(trimmed);
    const jsImp = /^import\s+(?:\*\s+as\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+["'][^"']+["'];?\s*$/.exec(trimmed);
    const pyImp = /^from\s+[A-Za-z0-9_.]+\s+import\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(trimmed);
    const ident = luauReq?.[1] || jsImp?.[1] || pyImp?.[1];
    const effectiveIsPy = isPy || Boolean(pyImp);
    const effectiveIsLuau = isLuau || Boolean(luauReq);
    const usesClassicJsxReact =
        ident === "React" &&
        lines.some(
            (l, idx) =>
                idx !== lineIdx &&
                /(?:^|[=(?:\s,])<(?:[A-Za-z][A-Za-z0-9_.]*(?:>|\s*\/>|\s+[A-Za-z_][^>\n]*>)|>)/.test(
                    stripCodeStringsAndComments(l, false, false),
                ),
        );
    if (
        ident &&
        !usesClassicJsxReact &&
        countIdentifierUsesOutsideLine(lines, lineIdx, ident, effectiveIsPy, effectiveIsLuau, tokenLines) === 0
    ) {
        return {
            action: "remove",
            line,
            after: "<removed>",
            removedNames: [ident],
            identifier: ident,
        };
    }
    return pruneNamedImportSpecifiers(line, trimmed, lines, lineIdx, effectiveIsPy, effectiveIsLuau, tokenLines);
}

function collectUnusedFromSpecList(rawSpecText, tokenLines, startIdx, endIdx, isJsTs) {
    const specs = rawSpecText.split(",").map((s) => s.trim()).filter(Boolean);
    const removedNames = [];
    let keptCount = 0;
    for (const spec of specs) {
        if (isJsTs && /^type\s+/.test(spec)) {
            keptCount += 1;
            continue;
        }
        const m = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/.exec(spec);
        if (!m) {
            keptCount += 1;
            continue;
        }
        const localIdent = m[2] || m[1];
        if (!isIdentUsedOutsideSpan(tokenLines, localIdent, startIdx, endIdx)) {
            removedNames.push(localIdent);
        } else {
            keptCount += 1;
        }
    }
    return { removedNames, action: keptCount === 0 ? "remove" : "replace" };
}

function findJsTsMultilineUnusedImport(lines, strippedLines, tokenLines, i) {
    let endIdx = -1;
    const limit = Math.min(lines.length, i + 40);
    for (let k = i + 1; k < limit; k++) {
        if (/\}\s*from\s+["'][^"']+["']/.test(lines[k])) {
            endIdx = k;
            break;
        }
        if (/;/.test(strippedLines[k] || "")) break;
    }
    if (endIdx <= i) return null;
    const joined = lines.slice(i, endIdx + 1).join(" ");
    const m = /^import\s*\{([^}]+)\}\s*from\s+["'][^"']+["']/.exec(joined.trim());
    if (m) {
        const { removedNames, action } = collectUnusedFromSpecList(m[1], tokenLines, i, endIdx, true);
        if (removedNames.length > 0) {
            return { startIdx: i, endIdx, removedNames, identifier: removedNames[0], action };
        }
    }
    return { startIdx: i, endIdx, removedNames: [] };
}

function findPyMultilineUnusedImport(lines, strippedLines, tokenLines, i, trimmed) {
    let endIdx = i;
    if (trimmed.includes("(") && !trimmed.includes(")")) {
        const limit = Math.min(lines.length, i + 40);
        for (let k = i + 1; k < limit; k++) {
            endIdx = k;
            if ((strippedLines[k] || "").includes(")")) break;
        }
    }
    const joined = strippedLines.slice(i, endIdx + 1).join(" ").replace(/#.*$/, "");
    const m = /^from\s+[A-Za-z0-9_.]+\s+import\s+\(?([^)]+)\)?/.exec(joined.trim());
    if (!m || (endIdx <= i && !m[1].includes(","))) return null;
    const { removedNames, action } = collectUnusedFromSpecList(m[1], tokenLines, i, endIdx, false);
    if (removedNames.length > 0) {
        return { startIdx: i, endIdx, removedNames, identifier: removedNames[0], action };
    }
    return { startIdx: i, endIdx, removedNames: [] };
}

function findGoUnusedImport(lines, tokenLines, i, trimmed) {
    const singleGo = /^import\s+(?:([A-Za-z_][A-Za-z0-9_]*|\.|_)\s+)?["']([^"']+)["']/.exec(lines[i].trim());
    if (singleGo) {
        const alias = singleGo[1];
        if (alias === "_" || alias === ".") return null;
        const ident = alias || singleGo[2].split("/").pop();
        if (ident && !isIdentUsedOutsideSpan(tokenLines, ident, i, i)) {
            return { startIdx: i, endIdx: i, removedNames: [ident], identifier: ident, action: "remove" };
        }
        return null;
    }
    if (!/^import\s*\(\s*$/.test(trimmed)) return null;
    let endIdx = i;
    const limit = Math.min(lines.length, i + 80);
    const items = [];
    for (let k = i + 1; k < limit; k++) {
        const gl = lines[k].trim();
        endIdx = k;
        if (gl === ")") break;
        const gm = /^(?:([A-Za-z_][A-Za-z0-9_]*|\.|_)\s+)?["']([^"']+)["']/.exec(gl);
        if (gm && gm[1] !== "_" && gm[1] !== ".") {
            items.push({ lineIdx: k, ident: gm[1] || gm[2].split("/").pop() });
        }
    }
    const unusedItems = items.filter((it) => it.ident && !isIdentUsedOutsideSpan(tokenLines, it.ident, i, endIdx));
    if (unusedItems.length > 0) {
        return {
            startIdx: unusedItems[0].lineIdx,
            endIdx: unusedItems[0].lineIdx,
            jumpToIdx: endIdx,
            multiItems: unusedItems,
        };
    }
    return { startIdx: i, endIdx, removedNames: [] };
}

function collectUnusedRustSpecs(rawList, tokenLines, i, endIdx) {
    const specs = rawList.split(",").map((s) => s.trim()).filter((s) => s && s !== "*" && s !== "self");
    const removedNames = [];
    let keptCount = 0;
    for (const spec of specs) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/.exec(spec);
        if (!m) {
            keptCount += 1;
            continue;
        }
        const localIdent = m[2] || m[1];
        if (!isIdentUsedOutsideSpan(tokenLines, localIdent, i, endIdx)) removedNames.push(localIdent);
        else keptCount += 1;
    }
    return { removedNames, keptCount };
}

function findRustMultilineUnusedUse(lines, strippedLines, tokenLines, i) {
    let endIdx = i;
    while (endIdx + 1 < lines.length && !(strippedLines[endIdx] || "").includes(";") && endIdx - i < 20) {
        endIdx += 1;
    }
    const joined = lines.slice(i, endIdx + 1).join(" ").trim();
    const useMatch =
        /^use\s+[^;]*::(?:\{([^}]+)\}|([A-Za-z_][A-Za-z0-9_]*(?:\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?))\s*;/.exec(joined);
    if (useMatch) {
        const { removedNames, keptCount } = collectUnusedRustSpecs(useMatch[1] || useMatch[2], tokenLines, i, endIdx);
        if (removedNames.length > 0) {
            return {
                startIdx: i,
                endIdx,
                removedNames,
                identifier: removedNames[0],
                action: keptCount === 0 ? "remove" : "replace",
            };
        }
    }
    return endIdx > i ? { startIdx: i, endIdx, removedNames: [] } : null;
}

function findMultilineOrLangUnusedImport(lines, strippedLines, tokenLines, i, flags) {
    const trimmed = strippedLines[i]?.trim() || "";
    if (!trimmed) return null;
    if (flags.isJsTs && /^import\s*\{[^}]*$/.test(trimmed)) {
        return findJsTsMultilineUnusedImport(lines, strippedLines, tokenLines, i);
    }
    if (flags.isPy && /^from\s+[A-Za-z0-9_.]+\s+import\s+/.test(trimmed)) {
        return findPyMultilineUnusedImport(lines, strippedLines, tokenLines, i, trimmed);
    }
    if (flags.isGo) return findGoUnusedImport(lines, tokenLines, i, trimmed);
    if (flags.isRust && /^use\s+/.test(trimmed)) {
        return findRustMultilineUnusedUse(lines, strippedLines, tokenLines, i);
    }
    return null;
}

function pushUnusedImportIssue(relPath, lines, startLine, endLine, removedNames, identifier, action, tracker, issues) {
    if (hasInlineSuppression(lines, startLine, "unused_imports")) return;
    const label = removedNames.join(", ");
    const plural = removedNames.length > 1 ? "s" : "";
    issues.push({
        id: mintAnchoredSourceId("unused_imports", relPath, "module", `import_${identifier}`, tracker),
        detector: "unused_imports",
        category: "dead",
        dimension: "code_quality",
        tier: "T3",
        confidence: "high",
        severity: "low",
        file: relPath,
        symbol: "module",
        line: startLine,
        end_line: endLine,
        span: `L${startLine}-L${endLine}`,
        identifier,
        detail: { removed_names: removedNames, action },
        summary: `Unused import binding${plural} \`${label}\` at ${relPath}:L${startLine}.`,
        suggestion: `Remove unused import${plural} \`${label}\` or run \`plexer health autofix unused-imports\`.`,
    });
}

function pushMultiUnusedImportIssues(relPath, lines, multi, tracker, issues) {
    if (multi.multiItems) {
        for (const it of multi.multiItems) {
            pushUnusedImportIssue(relPath, lines, it.lineIdx + 1, it.lineIdx + 1, [it.ident], it.ident, "remove", tracker, issues);
        }
        return multi.jumpToIdx;
    }
    if (multi.removedNames.length > 0) {
        pushUnusedImportIssue(
            relPath, lines, multi.startIdx + 1, multi.endIdx + 1,
            multi.removedNames, multi.identifier, multi.action, tracker, issues,
        );
    }
    return multi.endIdx;
}

export function checkUnusedImportsInFile(relPath, lines, flags, potentials, tracker, issues) {
    potentials.unused_imports += 1;
    const strippedLines = tracker.strippedLines;
    const tokenLines = buildStrippedTokenLineIndex(strippedLines);
    const luauState = createCodeStripState();

    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        const trimmed = raw.trim();
        const lineNum = i + 1;
        const wasInLuauLong = Boolean(luauState.longStringClose || luauState.blockCommentClose);
        if (flags.isLuau) stripCodeLineWithState(raw, luauState, { relPath, isLuau: true });
        if (wasInLuauLong || !trimmed) continue;
        if (trimmed.startsWith("//") || trimmed.startsWith("--") || (flags.isPy && trimmed.startsWith("#"))) continue;

        const multi = findMultilineOrLangUnusedImport(lines, strippedLines, tokenLines, i, flags);
        if (multi) {
            i = pushMultiUnusedImportIssues(relPath, lines, multi, tracker, issues);
            continue;
        }
        const res = findUnusedImportEditOnLine(raw, trimmed, lines, i, flags.isPy, flags.isLuau, tokenLines);
        if (res) {
            pushUnusedImportIssue(relPath, lines, lineNum, lineNum, res.removedNames, res.identifier, res.action, tracker, issues);
        }
    }
}

const ENUM_BYPASS_EXCLUDED_LITERALS = new Set([
    "string", "number", "boolean", "object", "function", "undefined", "symbol", "bigint",
    "table", "thread", "userdata", "nil", "none", "null", "true", "false", "nan", "infinity",
    "get", "post", "put", "patch", "delete", "head", "options",
]);

function isArgvOrSwitchDispatch(lines, lineIdx, rawLhs, propName, lit) {
    if (!propName || propName.length < 3) return true;
    if (lit.startsWith("-") || /^E[A-Z0-9]{3,14}$/.test(lit)) return true;
    if (ENUM_BYPASS_EXCLUDED_LITERALS.has(lit) || ENUM_BYPASS_EXCLUDED_LITERALS.has(lit.toLowerCase())) {
        return true;
    }
    if (/^(?:argv|args|arg|cliArgs|positional|rawArgs?)$/i.test(propName)) return true;
    if (/(?:^|\.)(?:argv|args|flags?|options?)\[/.test(rawLhs)) return true;

    const winStart = Math.max(0, lineIdx - 4);
    const winEnd = Math.min(lines.length, lineIdx + 3);
    const windowText = lines.slice(winStart, winEnd).join("\n");
    if (/\b(?:process\.argv|Deno\.args|sys\.argv|parseArgs)\b/.test(windowText)) return true;
    if (/\.startsWith\(\s*["']-/.test(windowText)) return true;

    const switchStart = Math.max(0, lineIdx - 12);
    const escapedProp = propName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const switchRe = new RegExp(`\\bswitch\\s*\\([^)]*\\b${escapedProp}\\b`);
    for (let k = lineIdx - 1; k >= switchStart; k--) {
        if (switchRe.test(lines[k])) return true;
    }
    return false;
}

export function recordEnumBypassHit(varLiteralMap, propName, lit, relPath, lineNum) {
    let entry = varLiteralMap.get(propName);
    if (!entry) {
        entry = { files: new Set(), literals: new Set(), literalFiles: new Map(), sites: [] };
        varLiteralMap.set(propName, entry);
    }
    entry.files.add(relPath);
    entry.literals.add(lit);
    let lf = entry.literalFiles.get(lit);
    if (!lf) {
        lf = new Set();
        entry.literalFiles.set(lit, lf);
    }
    lf.add(relPath);
    if (entry.sites.length < 8) entry.sites.push({ file: relPath, line: lineNum, literal: lit });
}

export function collectEnumBypassHitsInFile(relPath, lines) {
    const ext = extname(relPath).toLowerCase();
    const isLuau = ext === ".luau" || ext === ".lua";
    const isPy = ext === ".py";
    const cmpRe = /\b([A-Za-z_][A-Za-z0-9_.]*)\s*(?:===|!==|==|~=|!=)\s*["']([A-Za-z][A-Za-z0-9_-]{2,28})["']/g;
    const hits = [];
    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        const trimmed = raw.trim();
        if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("--")) continue;
        if (/^(?:type|export\s+type|interface|enum)\b/.test(trimmed) || /\b(?:typeof|type)\s*\(/.test(trimmed)) continue;
        if (hasInlineSuppression(lines, i + 1, "enum_bypasses")) continue;
        const uncommented = isLuau
            ? trimmed.replace(/--.*$/, "")
            : isPy
              ? trimmed.replace(/#.*$/, "")
              : trimmed.replace(/\/\/.*$/, "");
        const codeOnly = stripCodeStringsAndComments(raw, isLuau, isPy);
        if (!/(?:===|!==|==|~=|!=)\s*(?:""|'')/.test(codeOnly)) continue;
        cmpRe.lastIndex = 0;
        let m;
        while ((m = cmpRe.exec(uncommented)) !== null) {
            const propName = m[1].includes(".") ? m[1].split(".").pop() : m[1];
            if (isArgvOrSwitchDispatch(lines, i, m[1], propName, m[2]) || !hasWordToken(codeOnly, propName)) continue;
            hits.push([propName, m[2], i + 1]);
        }
    }
    return hits;
}

export function buildConsolidatedEnumBypassIssue(propName, entry, readLines) {
    if (entry.files.size < 3 || entry.literals.size < 2) return null;
    let sharedLiteralCount = 0;
    for (const lf of entry.literalFiles.values()) {
        if (lf.size >= 2) sharedLiteralCount += 1;
    }
    if (sharedLiteralCount < 2) return null;
    const primary = entry.sites[0];
    if (hasInlineSuppression(readLines(primary.file) || [], primary.line, "enum_bypasses")) return null;
    const litPreview = [...entry.literals].slice(0, 5).map((l) => `"${l}"`).join(", ");
    const filePreview = [...entry.files].slice(0, 4).join(", ");
    return {
        id: mintIssueId("enum_bypasses", primary.file, `${propName}_string_enum`),
        detector: "enum_bypasses",
        category: "types",
        dimension: "code_quality",
        tier: "T3",
        confidence: "medium",
        severity: entry.files.size >= 5 ? "medium" : "low",
        file: primary.file,
        line: primary.line,
        end_line: primary.line,
        span: `L${primary.line}-L${primary.line}`,
        identifier: propName,
        detail: { discriminator: propName, literals: [...entry.literals], files: [...entry.files] },
        summary: `Unconsolidated string-enum comparisons on \`${propName}\` (${litPreview}) scattered across ${entry.files.size} files (${filePreview}).`,
        suggestion: `Define a shared constant/enum object or narrow helper for \`${propName}\` values (${litPreview}) instead of repeating raw string literals across files.`,
    };
}
