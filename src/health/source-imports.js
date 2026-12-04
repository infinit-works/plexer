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

export function buildStrippedTokenLineIndex(strippedLines) {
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

function matchBalancedLuauRequire(trimmed) {
    const m = /^local\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*require\s*\(/.exec(trimmed);
    if (!m) return null;
    const openIdx = trimmed.indexOf("(", m.index + m[0].length - 1);
    if (openIdx < 0) return null;
    let depth = 0;
    let quote = null;
    let closeIdx = -1;
    for (let k = openIdx; k < trimmed.length; k++) {
        const ch = trimmed[k];
        if (quote) {
            if (ch === "\\") k += 1;
            else if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
            quote = ch;
            continue;
        }
        if (ch === "(") depth += 1;
        else if (ch === ")") {
            depth -= 1;
            if (depth === 0) {
                closeIdx = k;
                break;
            }
        }
    }
    if (closeIdx < 0) return null;
    const tail = trimmed.slice(closeIdx + 1).trim();
    if (tail && tail !== ";") return null;
    return m[1];
}

function parseNamedImportLine(line) {
    // Supports `import { a, b } from "..."`, `import type { A, B } from "..."`, and `import Def, { a, b } from "..."`
    const mixedMatch =
        /^(\s*import\s+(?:type\s+)?)([A-Za-z_$][A-Za-z0-9_$]*)\s*,\s*\{([^}]+)\}(\s*from\s*["'][^"']+["']\s*;?\s*)$/.exec(line);
    if (mixedMatch) {
        return { prefix: mixedMatch[1], defaultIdent: mixedMatch[2], rawSpecs: mixedMatch[3], suffix: mixedMatch[4] };
    }
    const namedMatch = /^(\s*import\s+(?:type\s+)?)\{([^}]+)\}(\s*from\s*["'][^"']+["']\s*;?\s*)$/.exec(line);
    if (!namedMatch) return null;
    return { prefix: namedMatch[1], defaultIdent: null, rawSpecs: namedMatch[2], suffix: namedMatch[3] };
}

function hasClassicJsxUsageOutsideLine(lines, lineIdx) {
    return lines.some(
        (l, idx) =>
            idx !== lineIdx &&
            /(?:^|[=(?:\s,])<(?:[A-Za-z][A-Za-z0-9_.]*(?:>|\s*\/>|\s+[A-Za-z_][^>\n]*>)|>)/.test(
                stripCodeStringsAndComments(l, false, false),
            ),
    );
}

function rebuildPrunedImportLine(prefix, defaultIdent, keepDefault, kept, suffix) {
    if (keepDefault && kept.length === 0) return `${prefix}${defaultIdent}${suffix}`;
    if (keepDefault) return `${prefix}${defaultIdent}, { ${kept.join(", ")} }${suffix}`;
    return `${prefix}{ ${kept.join(", ")} }${suffix}`;
}

function pruneNamedImportSpecifiers(line, trimmed, lines, lineIdx, isPy = false, isLuau = false, tokenLines = null) {
    if (/;.*\S/.test(trimmed)) return null;
    const parsed = parseNamedImportLine(line);
    if (!parsed) return null;
    const { prefix, defaultIdent, rawSpecs, suffix } = parsed;
    const specs = rawSpecs.split(",").map((s) => s.trim()).filter(Boolean);
    if (specs.length === 0) return null;

    const kept = [];
    const removedNames = [];
    let keepDefault = Boolean(defaultIdent);
    const keepReactJsx = defaultIdent === "React" && hasClassicJsxUsageOutsideLine(lines, lineIdx);
    if (defaultIdent && !keepReactJsx && countIdentifierUsesOutsideLine(lines, lineIdx, defaultIdent, isPy, isLuau, tokenLines) === 0) {
        keepDefault = false;
        removedNames.push(defaultIdent);
    }

    for (const spec of specs) {
        const aliasMatch = /^(?:type\s+)?([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/.exec(spec);
        const localIdent = aliasMatch ? (aliasMatch[2] || aliasMatch[1]) : null;
        if (localIdent && countIdentifierUsesOutsideLine(lines, lineIdx, localIdent, isPy, isLuau, tokenLines) === 0) {
            removedNames.push(localIdent);
        } else {
            kept.push(spec);
        }
    }

    if (removedNames.length === 0) return null;
    if (!keepDefault && kept.length === 0) {
        return { action: "remove", after: "<removed>", removedNames, identifier: removedNames[0] };
    }
    const rebuilt = rebuildPrunedImportLine(prefix, defaultIdent, keepDefault, kept, suffix);
    return { action: "replace", line: rebuilt, after: rebuilt.trim(), removedNames, identifier: removedNames.join(",") };
}

/**
 * Determine whether `line` at `lineIdx` imports unused identifiers.
 * Returns a shared edit descriptor consumed by both `unused_imports` scanning and `autofix`.
 */
export function findUnusedImportEditOnLine(line, trimmed, lines, lineIdx, isPy = false, isLuau = false, tokenLines = null) {
    if (/;.*\S/.test(trimmed)) return null;
    const luauIdent = matchBalancedLuauRequire(trimmed);
    const jsImp = /^import\s+(?:type\s+)?(?:\*\s+as\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+["'][^"']+["'];?\s*$/.exec(trimmed);
    const pyFromImp =
        !/^from\s+__future__\s+import\b/.test(trimmed)
            ? /^from\s+[A-Za-z0-9_.]+\s+import\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?\s*$/.exec(trimmed)
            : null;
    const pyPlainImp = isPy
        ? /^import\s+([A-Za-z_][A-Za-z0-9_.]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?\s*$/.exec(trimmed)
        : null;
    const pyIdent = pyFromImp ? (pyFromImp[2] || pyFromImp[1]) : pyPlainImp ? (pyPlainImp[2] || pyPlainImp[1].split(".")[0]) : null;
    const ident = luauIdent || jsImp?.[1] || pyIdent;
    const effectiveIsPy = isPy || Boolean(pyFromImp || pyPlainImp);
    const effectiveIsLuau = isLuau || Boolean(luauIdent);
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
        const cleanSpec = isJsTs ? spec.replace(/^type\s+/, "") : spec;
        const m = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/.exec(cleanSpec);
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
    const m = /^import\s+(?:type\s+)?(?:([A-Za-z_$][A-Za-z0-9_$]*)\s*,\s*)?\{([^}]+)\}\s*from\s+["'][^"']+["']/.exec(joined.trim());
    if (m) {
        const defIdent = m[1] || null;
        const { removedNames, action } = collectUnusedFromSpecList(m[2], tokenLines, i, endIdx, true);
        let defUnused = false;
        if (defIdent && !isIdentUsedOutsideSpan(tokenLines, defIdent, i, endIdx)) {
            removedNames.unshift(defIdent);
            defUnused = true;
        }
        if (removedNames.length > 0) {
            const finalAction = defIdent ? (defUnused && action === "remove" ? "remove" : "replace") : action;
            return { startIdx: i, endIdx, removedNames, identifier: removedNames[0], action: finalAction };
        }
    }
    return { startIdx: i, endIdx, removedNames: [] };
}

function findPyMultilineUnusedImport(lines, strippedLines, tokenLines, i, trimmed) {
    if (/^from\s+__future__\s+import\b/.test(trimmed)) return null;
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

function deriveGoImportIdent(importPath, alias = null) {
    if (alias === "_" || alias === ".") return null;
    if (alias) return alias;
    const parts = String(importPath || "").split("/").filter(Boolean);
    if (parts.length === 0) return null;
    let last = parts[parts.length - 1];
    // Handle Go semantic import versioning suffixes (`.../foo/v2`, `.../bar/v12`)
    if (/^v\d+$/.test(last) && parts.length >= 2) {
        last = parts[parts.length - 2];
    }
    // Strip gopkg.in `.v3` version suffixes (`gopkg.in/yaml.v3` -> `yaml`)
    last = last.replace(/\.v\d+$/, "");
    // Hyphenated repo slugs (e.g. `go-redis`) often declare a different package identifier unless aliased
    if (last.includes("-")) return null;
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(last) ? last : null;
}

function findGoUnusedImport(lines, tokenLines, i, trimmed) {
    const singleGo = /^import\s+(?:([A-Za-z_][A-Za-z0-9_]*|\.|_)\s+)?["']([^"']+)["']/.exec(lines[i].trim());
    if (singleGo) {
        const ident = deriveGoImportIdent(singleGo[2], singleGo[1]);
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
        if (gm) {
            const ident = deriveGoImportIdent(gm[2], gm[1]);
            if (ident) items.push({ lineIdx: k, ident });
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

const RUST_COMMON_TRAITS = new Set([
    "Read", "Write", "BufRead", "Seek", "Display", "Debug", "Clone", "Copy", "Default",
    "PartialEq", "Eq", "PartialOrd", "Ord", "Hash", "Hasher", "Iterator", "IntoIterator",
    "FromIterator", "DoubleEndedIterator", "ExactSizeIterator", "From", "Into", "TryFrom",
    "TryInto", "AsRef", "AsMut", "Deref", "DerefMut", "Drop", "Future", "IntoFuture",
    "Stream", "Sink", "Serialize", "Deserialize", "Error", "FromStr", "ToString", "ToOwned",
    "Borrow", "BorrowMut", "Index", "IndexMut", "Add", "Sub", "Mul", "Div", "Rem", "Neg",
    "BitAnd", "BitOr", "BitXor", "Shl", "Shr", "Send", "Sync", "Unpin", "Fn", "FnMut", "FnOnce",
]);

function isLikelyRustTraitImport(pathPrefix, ident) {
    if (RUST_COMMON_TRAITS.has(ident)) return true;
    if (/(?:Ext|Trait|Readable|Writable|Encoder|Decoder|Serializer|Deserializer)$/.test(ident)) return true;
    if (/::(?:prelude|ops|iter|convert|cmp|borrow|io|fmt)\b/.test(pathPrefix) && /^[A-Z]/.test(ident)) return true;
    return false;
}

function collectUnusedRustSpecs(rawList, pathPrefix, tokenLines, i, endIdx) {
    const specs = rawList.split(",").map((s) => s.trim()).filter((s) => s && s !== "*" && s !== "self");
    const removedNames = [];
    let keptCount = 0;
    for (const spec of specs) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*|_))?$/.exec(spec);
        if (!m || m[2] === "_") {
            keptCount += 1;
            continue;
        }
        const origIdent = m[1];
        const localIdent = m[2] || m[1];
        if (isLikelyRustTraitImport(pathPrefix, origIdent)) {
            keptCount += 1;
            continue;
        }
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
    if (/^pub\s+use\b/.test(joined)) return endIdx > i ? { startIdx: i, endIdx, removedNames: [] } : null;
    const useMatch =
        /^use\s+([^;]*)::(?:\{([^}]+)\}|([A-Za-z_][A-Za-z0-9_]*(?:\s+as\s+(?:[A-Za-z_][A-Za-z0-9_]*|_))?))\s*;/.exec(joined);
    if (useMatch) {
        const { removedNames, keptCount } = collectUnusedRustSpecs(useMatch[2] || useMatch[3], useMatch[1] || "", tokenLines, i, endIdx);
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
    if (flags.isJsTs && /^import\s+(?:type\s+)?(?:[A-Za-z_$][A-Za-z0-9_$]*\s*,\s*)?\{[^}]*$/.test(trimmed)) {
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

const CLI_OR_LEXER_DISPATCH_NAMES = new Set([
    "argv", "args", "arg", "cliargs", "positional", "rawarg", "rawargs",
    "cmd", "command", "sub", "subcommand", "subcmd", "action", "format",
    "tok", "token", "toktype", "tokenkind", "tokentype", "lexer", "op", "opcode", "ch", "char",
]);

const GENERIC_BARE_ENUM_PROPS = new Set(["type", "kind", "name", "value", "key"]);
const AST_NODE_RECEIVERS = new Set(["node", "n", "c", "cur", "child", "parent", "expr", "stmt", "decl", "ast", "tree", "sym", "tsnode", "obj", "lhs", "rhs", "arg"]);
const TREE_SITTER_AST_LIT_RE =
    /(?:_declaration|_definition|_expression|_statement|_specifier|_identifier|_clause|_literal|_pattern|_block|_list|_type|_call|_parameter|_field|_argument|_item)$|^identifier$/;

function normalizeEnumReceiverKey(rawLhs) {
    const clean = String(rawLhs || "").replace(/^(?:this|self)\./, "");
    const parts = clean.split(".");
    if (parts.length <= 2) return clean;
    // Keep immediate receiver + property (`obj.kind`) so `node.kind` != `edge.kind`
    return `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
}

function isAstOrCliReceiverDispatch(rawLhs, receiverKey, lowerProp, lit, relPath) {
    const hasReceiver = receiverKey.includes(".");
    const lowerRecv = hasReceiver ? receiverKey.split(".")[0].toLowerCase() : "";
    if (!hasReceiver && GENERIC_BARE_ENUM_PROPS.has(lowerProp)) return true;
    if (CLI_OR_LEXER_DISPATCH_NAMES.has(lowerProp) || CLI_OR_LEXER_DISPATCH_NAMES.has(lowerRecv)) return true;
    if (/(?:^|\.)(?:argv|args|flags?|options?)\[/.test(rawLhs)) return true;
    if (
        lowerProp === "type" &&
        (TREE_SITTER_AST_LIT_RE.test(lit) ||
            (AST_NODE_RECEIVERS.has(lowerRecv) && /(?:^|\/)(?:ast|parser|lexer|extract|breadth|grammar|syntax)\b/i.test(relPath)))
    ) {
        return true;
    }
    return /(?:^|\/)(?:cli|commands?|lexer|tokenizer|parser)\b|-cli\./i.test(relPath) &&
        /^(?:kind|type|tag|mode|cmd|action|op)$/.test(lowerProp);
}

function isInsideArgvOrSwitchWindow(lines, lineIdx, propName) {
    const windowText = lines.slice(Math.max(0, lineIdx - 4), Math.min(lines.length, lineIdx + 3)).join("\n");
    if (/\b(?:process\.argv|Deno\.args|sys\.argv|parseArgs|commander)\b/.test(windowText)) return true;
    if (/\.startsWith\(\s*["']-/.test(windowText)) return true;
    const switchStart = Math.max(0, lineIdx - 12);
    const escapedProp = propName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const switchRe = new RegExp(`\\bswitch\\s*\\([^)]*\\b${escapedProp}\\b`);
    for (let k = lineIdx - 1; k >= switchStart; k--) {
        if (switchRe.test(lines[k])) return true;
    }
    return false;
}

function isArgvOrSwitchDispatch(lines, lineIdx, rawLhs, receiverKey, propName, lit, relPath, isTs, tsDiscriminatedLits) {
    if (!propName || propName.length < 3) return true;
    if (lit.startsWith("-") || /^E[A-Z0-9]{3,14}$/.test(lit)) return true;
    if (ENUM_BYPASS_EXCLUDED_LITERALS.has(lit) || ENUM_BYPASS_EXCLUDED_LITERALS.has(lit.toLowerCase())) return true;
    if (isAstOrCliReceiverDispatch(rawLhs, receiverKey, propName.toLowerCase(), lit, relPath)) return true;
    if (isTs && tsDiscriminatedLits?.has(lit)) return true;
    return isInsideArgvOrSwitchWindow(lines, lineIdx, propName);
}

function collectTsDiscriminatedUnionLiterals(lines) {
    const lits = new Set();
    const joined = lines.join("\n");
    // Match `type Foo = "a" | "b"` or `kind: "a" | "b"` or `readonly type: "foo"` inside union type definitions
    const unionRe = /(?:\b(?:type|interface)\b[^;{}]*|\b(?:kind|type|tag|status|state)\s*:\s*)["']([A-Za-z][A-Za-z0-9_-]{2,28})["']\s*\|/g;
    let m;
    while ((m = unionRe.exec(joined)) !== null) lits.add(m[1]);
    const rhsRe = /\|\s*["']([A-Za-z][A-Za-z0-9_-]{2,28})["']/g;
    while ((m = rhsRe.exec(joined)) !== null) lits.add(m[1]);
    // Also detect `interface Foo { type: "bar"; ... }` single-member discriminated union branches
    if (/\btype\s+[A-Z][A-Za-z0-9_]*\s*=\s*[A-Z][A-Za-z0-9_]*\s*\|/.test(joined)) {
        const discRe = /\b(?:kind|type|tag)\s*:\s*["']([A-Za-z][A-Za-z0-9_-]{2,28})["']/g;
        while ((m = discRe.exec(joined)) !== null) lits.add(m[1]);
    }
    return lits;
}

export function recordEnumBypassHit(varLiteralMap, receiverKey, lit, relPath, lineNum) {
    let entry = varLiteralMap.get(receiverKey);
    if (!entry) {
        entry = {
            files: new Set(),
            literals: new Set(),
            literalFiles: new Map(),
            fileLiterals: new Map(),
            fileSites: new Map(),
            sites: [],
        };
        varLiteralMap.set(receiverKey, entry);
    }
    entry.files.add(relPath);
    entry.literals.add(lit);
    let lf = entry.literalFiles.get(lit);
    if (!lf) {
        lf = new Set();
        entry.literalFiles.set(lit, lf);
    }
    lf.add(relPath);
    let fl = entry.fileLiterals.get(relPath);
    if (!fl) {
        fl = new Set();
        entry.fileLiterals.set(relPath, fl);
    }
    fl.add(lit);
    if (!entry.fileSites.has(relPath)) {
        entry.fileSites.set(relPath, { file: relPath, line: lineNum, literal: lit });
    }
    if (entry.sites.length < 8) entry.sites.push({ file: relPath, line: lineNum, literal: lit });
}

export function collectEnumBypassHitsInFile(relPath, lines, repoState = null) {
    const ext = extname(relPath).toLowerCase();
    const isTs = ext === ".ts" || ext === ".tsx";
    const commentStrippedLines = stripCodeLines(lines, { relPath, preserveStrings: true });
    const strippedCodeLines = repoState?.strippedByFile?.has(relPath)
        ? repoState.strippedByFile.get(relPath)
        : stripCodeLines(lines, { relPath });
    const tsDiscriminatedLits = isTs ? collectTsDiscriminatedUnionLiterals(commentStrippedLines) : null;
    const cmpRe = /\b([A-Za-z_][A-Za-z0-9_.]*)\s*(?:===|!==|==|~=|!=)\s*["']([A-Za-z][A-Za-z0-9_-]{2,28})["']/g;
    const hits = [];
    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        const uncommented = (commentStrippedLines[i] || "").trim();
        if (!uncommented) continue;
        if (/^(?:type|export\s+type|interface|enum)\b/.test(uncommented) || /\b(?:typeof|type)\s*\(/.test(uncommented)) continue;
        if (hasInlineSuppression(lines, i + 1, "enum_bypasses")) continue;
        const codeOnly = strippedCodeLines[i] || "";
        if (!/(?:===|!==|==|~=|!=)\s*(?:""|'')/.test(codeOnly)) continue;
        cmpRe.lastIndex = 0;
        let m;
        while ((m = cmpRe.exec(uncommented)) !== null) {
            const receiverKey = normalizeEnumReceiverKey(m[1]);
            const propName = receiverKey.includes(".") ? receiverKey.split(".").pop() : receiverKey;
            if (
                isArgvOrSwitchDispatch(lines, i, m[1], receiverKey, propName, m[2], relPath, isTs, tsDiscriminatedLits) ||
                !hasWordToken(codeOnly, propName)
            ) {
                continue;
            }
            hits.push([receiverKey, m[2], i + 1]);
        }
    }
    return hits;
}

function resolveFileLiteralsMap(entry) {
    if (entry.fileLiterals instanceof Map && entry.fileLiterals.size > 0) {
        return entry.fileLiterals;
    }
    const map = new Map();
    for (const [lit, files] of entry.literalFiles.entries()) {
        for (const f of files) {
            let set = map.get(f);
            if (!set) {
                set = new Set();
                map.set(f, set);
            }
            set.add(lit);
        }
    }
    return map;
}

function countSharedSetItems(setA, setB) {
    const [smaller, larger] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
    let shared = 0;
    for (const item of smaller) {
        if (larger.has(item)) shared += 1;
    }
    return shared;
}

function clusterEnumFilesByLiteralOverlap(fileLiterals, minPairOverlap) {
    const files = [...fileLiterals.keys()];
    const adj = new Map(files.map((f) => [f, []]));
    for (let i = 0; i < files.length; i++) {
        const litsA = fileLiterals.get(files[i]);
        if (litsA.size < minPairOverlap) continue;
        for (let j = i + 1; j < files.length; j++) {
            const litsB = fileLiterals.get(files[j]);
            if (litsB.size < minPairOverlap) continue;
            if (countSharedSetItems(litsA, litsB) >= minPairOverlap) {
                adj.get(files[i]).push(files[j]);
                adj.get(files[j]).push(files[i]);
            }
        }
    }
    const visited = new Set();
    const components = [];
    for (const f of files) {
        if (visited.has(f)) continue;
        visited.add(f);
        const comp = [];
        const queue = [f];
        while (queue.length > 0) {
            const cur = queue.shift();
            comp.push(cur);
            for (const nxt of adj.get(cur) || []) {
                if (!visited.has(nxt)) {
                    visited.add(nxt);
                    queue.push(nxt);
                }
            }
        }
        components.push(comp);
    }
    return components;
}

function buildEnumBypassIssueForCluster(propName, compFiles, fileLiterals, entry, readLines) {
    if (compFiles.length < 3) return null;
    const compSet = new Set(compFiles);
    const compLiterals = new Set();
    const litFileCounts = new Map();
    for (const f of compFiles) {
        for (const lit of fileLiterals.get(f) || []) {
            compLiterals.add(lit);
            litFileCounts.set(lit, (litFileCounts.get(lit) || 0) + 1);
        }
    }
    if (compLiterals.size < 2) return null;
    let sharedLiteralCount = 0;
    for (const cnt of litFileCounts.values()) {
        if (cnt >= 2) sharedLiteralCount += 1;
    }
    if (sharedLiteralCount < 2) return null;
    const primary =
        entry.sites?.find((s) => compSet.has(s.file)) ||
        entry.fileSites?.get(compFiles[0]) ||
        { file: compFiles[0], line: 1, literal: [...compLiterals][0] };
    if (hasInlineSuppression(readLines(primary.file) || [], primary.line, "enum_bypasses")) return null;
    const litPreview = [...compLiterals].slice(0, 5).map((l) => `"${l}"`).join(", ");
    const filePreview = compFiles.slice(0, 4).join(", ");
    return {
        id: mintIssueId("enum_bypasses", primary.file, `${propName}_string_enum`),
        detector: "enum_bypasses",
        category: "types",
        dimension: "code_quality",
        tier: "T3",
        confidence: "medium",
        severity: compFiles.length >= 5 ? "medium" : "low",
        file: primary.file,
        line: primary.line,
        end_line: primary.line,
        span: `L${primary.line}-L${primary.line}`,
        identifier: propName,
        detail: { discriminator: propName, literals: [...compLiterals], files: compFiles },
        summary: `Unconsolidated string-enum comparisons on \`${propName}\` (${litPreview}) scattered across ${compFiles.length} files (${filePreview}).`,
        suggestion: `Define a shared constant/enum object or narrow helper for \`${propName}\` values (${litPreview}) instead of repeating raw string literals across files.`,
    };
}

export function buildConsolidatedEnumBypassIssues(propName, entry, readLines) {
    if (entry.files.size < 3 || entry.literals.size < 2) return [];
    const fileLiterals = resolveFileLiteralsMap(entry);
    // Bare local variable names (`sub`, `mode`, `kind`) collide across unrelated domains, so
    // require >=2 shared string literals per file pair; dotted receivers (`order.stage`) cluster on >=1.
    const minPairOverlap = propName.includes(".") ? 1 : 2;
    const components = clusterEnumFilesByLiteralOverlap(fileLiterals, minPairOverlap);
    const out = [];
    for (const compFiles of components) {
        const issue = buildEnumBypassIssueForCluster(propName, compFiles, fileLiterals, entry, readLines);
        if (issue) out.push(issue);
    }
    return out;
}
