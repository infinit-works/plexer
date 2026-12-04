/**
 * Dead-code, unreferenced-export, passthrough-wrapper, facade-module, and orphan detectors.
 * Respects dynamic exports, CLI entrypoints, and test hooks to minimize false positives.
 */
import { basename, extname } from "node:path";
import { spanRange } from "../util/span.js";
import { getCachedFileEntry, setCachedFileEntry, statRepoFileFast } from "./incremental.js";
import {
    collectDynamicLoaderDirs,
    escapeRegExp,
    extractBalancedSignatureParams,
    getStrippedLinesForFile,
    isArtifactNode,
    isDynamicLoaderChild,
    isEntrypointPath,
    isSymbolReferencedAcrossRepo,
    LIFECYCLE_METHOD_NAMES,
    TEST_HOOK_NAMES,
} from "./graph-topology.js";
import { mintIssueId } from "./state.js";
import {
    hasInlineSuppression,
    hasWordToken,
    loadPackageEntrypoints,
    SCORED_ZONES,
} from "./zones.js";

function isAnonymousSymbolName(name) {
    return !name || /^<?anonymous>?$/i.test(name) || /^\(/.test(name);
}

function isTableOrAssignedPropertyFunction(sym, lines) {
    if (sym.exported) return false;
    const name = String(sym.name || "");
    if (sym.owner || name.includes(".") || name.includes(":")) return true;
    const range = spanRange(sym.span);
    if (!range || range.start < 1 || range.start > lines.length) return false;
    const defLine = lines[range.start - 1] || "";
    if (/^\s*(?:local|var|let|const|export|def|async\s+def|fn|pub\s+fn)\b/.test(defLine)) {
        return false;
    }
    const shortName = name.includes(".") ? name.split(".").pop() : name.includes(":") ? name.split(":").pop() : name;
    const esc = escapeRegExp(shortName);
    if (
        new RegExp(`[{,;]\\s*${esc}\\s*(?::\\s*[^=]+)?=\\s*(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*=>)`).test(defLine) ||
        new RegExp(`[{,]\\s*${esc}\\s*:\\s*(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*=>)`).test(defLine) ||
        new RegExp(`[A-Za-z0-9_\\]]\\s*[.:]\\s*${esc}\\s*=`).test(defLine)
    ) {
        return true;
    }
    if (new RegExp(`^\\s*${esc}\\s*(?::\\s*[^=]+)?=\\s*(?:async\\s+)?function\\b`).test(defLine)) {
        const lookbackStart = Math.max(0, range.start - 9);
        for (let k = lookbackStart; k < range.start - 1; k++) {
            if (/[{(]/.test(lines[k] || "")) return true;
        }
    }
    return false;
}

function countWordOccurrencesInLines(strippedLines, ident) {
    if (!ident) return 0;
    const esc = escapeRegExp(ident);
    const re = new RegExp(`(?<![A-Za-z0-9_$])${esc}(?![A-Za-z0-9_$])`, "g");
    let count = 0;
    for (let i = 0; i < strippedLines.length && count <= 2; i++) {
        const line = strippedLines[i];
        if (!line || !line.includes(ident)) continue;
        const matches = line.match(re);
        if (matches) count += matches.length;
    }
    return count;
}

function detectFileContextTraits(relPath, lines, strippedLines) {
    const joinedStripped = strippedLines.join("\n");
    const joinedRaw = lines.join("\n");
    const hasShebang = Boolean(lines[0] && lines[0].startsWith("#!"));
    const hasCliDispatch =
        hasShebang ||
        /\.(?:command|action)\s*\(/.test(joinedStripped) ||
        /\b(?:argparse|ArgumentParser|click\.command|typer\.command|cobra\.Command|yargs|commander)\b/.test(joinedStripped) ||
        /if\s+__name__\s*==\s*["']__main__["']/.test(joinedRaw);

    const hasDynamicExports =
        /\b(?:module\.exports|exports)\s*(?:\[|=|\.)/.test(joinedStripped) ||
        /\bObject\.(?:assign|defineProperty|defineProperties)\s*\(\s*(?:module\.)?exports\b/.test(joinedStripped) ||
        /\b__all__\s*=/.test(joinedStripped) ||
        /\bexport\s+\*\s+from\b/.test(joinedStripped);

    const isTestSupportPath = /(?:^|\/)(?:tests?|specs?|__tests__|fixtures?|mocks?|helpers?|conftest)\b/i.test(relPath);

    return { hasCliDispatch, hasDynamicExports, isTestSupportPath, joinedRaw };
}

function hasDecoratorOrAnnotationMarker(lines, startLine, re) {
    const from = Math.max(0, startLine - 5);
    const to = Math.max(0, startLine);
    for (let k = from; k < to; k++) {
        if (re.test(lines[k] || "")) return true;
    }
    return false;
}

const TEST_DECORATOR_RE =
    /^\s*(?:@(?:pytest\.(?:fixture|mark\.\w+)|unittest\.\w+|Before(?:Each|All)?|After(?:Each|All)?|Test|ParameterizedTest|RepeatedTest|Given|When|Then)\b|#\[\s*(?:test|bench|cfg\s*\(\s*test\s*\))\s*\])/;
const PUBLIC_EXPORT_MARKER_RE =
    /(?:@(?:public|api|export|preserve|used|keep)\b|#\[\s*(?:no_mangle|wasm_bindgen|export_name)\b)/;

function isTestHookSymbol(sym, lines, range, traits) {
    const lower = String(sym.name || "").toLowerCase();
    if (LIFECYCLE_METHOD_NAMES.has(lower) || TEST_HOOK_NAMES.has(lower) || lower.startsWith("test")) {
        return true;
    }
    if (hasDecoratorOrAnnotationMarker(lines, range.start, TEST_DECORATOR_RE)) {
        return true;
    }
    if (traits.isTestSupportPath && /^(?:setup|teardown|before|after|mock|stub|fixture|make|create)/i.test(lower)) {
        return true;
    }
    return false;
}

function isDynamicallyExportedOrCliWired(shortName, lines, strippedLines, range, traits) {
    if (hasDecoratorOrAnnotationMarker(lines, range.start, PUBLIC_EXPORT_MARKER_RE)) {
        return true;
    }
    const esc = escapeRegExp(shortName);
    if (traits.hasDynamicExports) {
        const dynRefRe = new RegExp(`["']${esc}["']|\\b${esc}\\b`);
        for (let i = 0; i < lines.length; i++) {
            const raw = lines[i] || "";
            if (
                /(?:module\.exports|exports|__all__|export\s*\{|Object\.assign\s*\(\s*(?:module\.)?exports|return\s*\{)/.test(raw) &&
                dynRefRe.test(raw)
            ) {
                return true;
            }
        }
    }
    if (traits.hasCliDispatch) {
        const joinedRaw = traits.joinedRaw ?? (traits.joinedRaw = lines.join("\n"));
        const quotedOrHandlerRe = new RegExp(`["']${esc}["']|\\.action\\([^)]*\\b${esc}\\b|\\bhandlers?\\[[^\\]]+\\]\\s*=\\s*${esc}\\b`);
        if (quotedOrHandlerRe.test(joinedRaw)) return true;
    }
    // Check string-keyed dispatch tables (`["fnName"]` or `: fnName`)
    const dispatchRe = new RegExp(`["']${esc}["']`);
    for (let i = 0; i < lines.length; i++) {
        if (i !== range.start - 1 && dispatchRe.test(lines[i] || "")) {
            if (/(?:handlers?|commands?|routes?|actions?|registry|dispatch|callbacks?|hooks?)\b/i.test(lines[i] || "")) {
                return true;
            }
        }
    }
    return false;
}

function splitTopLevelArgs(raw) {
    const out = [];
    let cur = "";
    let depth = 0;
    let quote = null;
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (quote) {
            cur += ch;
            if (ch === "\\" && i + 1 < raw.length) {
                cur += raw[++i];
            } else if (ch === quote) {
                quote = null;
            }
            continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
            quote = ch;
            cur += ch;
            continue;
        }
        if (ch === "(" || ch === "[" || ch === "{") depth += 1;
        else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
        else if (ch === "," && depth === 0) {
            out.push(cur.trim());
            cur = "";
            continue;
        }
        cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
}

function stepDefaultParamBracketDepth(ch, state) {
    if (ch === "<") state.angle += 1;
    else if (ch === ">" && state.angle > 0) state.angle -= 1;
    else if (ch === "(") state.paren += 1;
    else if (ch === ")" && state.paren > 0) state.paren -= 1;
    else if (ch === "[") state.bracket += 1;
    else if (ch === "]" && state.bracket > 0) state.bracket -= 1;
    else if (ch === "{") state.brace += 1;
    else if (ch === "}" && state.brace > 0) state.brace -= 1;
}

function hasDefaultParamAssignment(paramStr) {
    const state = { angle: 0, paren: 0, bracket: 0, brace: 0 };
    let quote = null;
    for (let i = 0; i < paramStr.length; i++) {
        const ch = paramStr[i];
        if (quote) {
            if (ch === "\\") i += 1;
            else if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
            quote = ch;
            continue;
        }
        if (
            ch === "=" &&
            state.angle === 0 && state.paren === 0 && state.bracket === 0 && state.brace === 0 &&
            paramStr[i + 1] !== ">"
        ) {
            return true;
        }
        stepDefaultParamBracketDepth(ch, state);
    }
    return false;
}

function extractSimpleWrapperParams(lines, startLine, signature) {
    const rawParams = extractBalancedSignatureParams(lines, startLine, signature);
    if (rawParams === null) return null;
    const trimmed = rawParams.trim();
    if (!trimmed) return [];
    const params = [];
    for (const part of splitTopLevelArgs(trimmed)) {
        if (!part || part.startsWith("{") || part.startsWith("[") || hasDefaultParamAssignment(part)) return null;
        const clean = part.replace(/^\.\.\./, "").replace(/\s*:\s*.*$/, "").replace(/\?$/, "").trim();
        if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(clean)) return null;
        if (clean === "self") continue;
        params.push(clean);
    }
    return params;
}

function argsStrictlyForwardParams(params, rawArgsText) {
    if (!params) return false;
    const argsText = String(rawArgsText || "").trim();
    const args = argsText ? splitTopLevelArgs(argsText) : [];
    if (args.length !== params.length) return false;
    for (let i = 0; i < args.length; i++) {
        const argClean = args[i].replace(/^\.\.\./, "").trim();
        if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(argClean)) return false;
        if (argClean !== params[i]) return false;
    }
    return true;
}

function checkPassthroughWrapperInFile(fNode, lines, sym, range, externalCallers, potentials, issues) {
    potentials.passthrough_wrappers += 1;
    const loc = range.end - range.start + 1;
    if (loc < 2 || loc > 5 || externalCallers.length > 1 || sym.exported) return;
    if (hasInlineSuppression(lines, range.start, "passthrough_wrappers")) return;
    const bodySlice = lines.slice(range.start - 1, range.end).map((l) => l.trim()).filter(Boolean);
    const inner = bodySlice.slice(1, -1).join(" ").trim() || bodySlice[bodySlice.length - 1] || "";
    const retMatch = /^return\s+(?:await\s+)?[A-Za-z0-9_.:]+\(([^()]*)\)\s*;?$/.exec(inner);
    if (!retMatch) return;

    const params = extractSimpleWrapperParams(lines, range.start, sym.signature || "");
    if (!argsStrictlyForwardParams(params, retMatch[1])) return;

    issues.push({
        id: mintIssueId("passthrough_wrappers", fNode.path, sym.name),
        detector: "passthrough_wrappers",
        category: "dead",
        dimension: "code_quality",
        tier: "T2",
        confidence: "medium",
        severity: "low",
        file: fNode.path,
        line: range.start,
        end_line: range.end,
        span: sym.span,
        identifier: sym.name,
        summary: `Single-use pass-through wrapper \`${sym.name}\` (${loc} LOC) forwards directly to another function without transformation.`,
        suggestion: `Inline \`${sym.name}\` at its call site and call the target function directly.`,
    });
}

function checkInternalDeadSymbol(fNode, lines, getStripped, sym, range, shortName, externalCallers, traits, isEntry, potentials, issues, deadLocalCache) {
    if (isTableOrAssignedPropertyFunction(sym, lines)) return;
    potentials.dead_symbols += 1;
    if (externalCallers.length !== 0) return;
    if (isDynamicallyExportedOrCliWired(shortName, lines, null, range, traits)) return;
    if (isEntry && traits.hasCliDispatch) return;

    let nameOccurrences;
    if (deadLocalCache && Object.hasOwn(deadLocalCache.counts, shortName)) {
        nameOccurrences = deadLocalCache.counts[shortName];
    } else {
        nameOccurrences = countWordOccurrencesInLines(getStripped(), shortName);
        if (deadLocalCache) {
            deadLocalCache.counts[shortName] = nameOccurrences;
            deadLocalCache.dirty = true;
        }
    }
    if (nameOccurrences > 1) return;

    issues.push({
        id: mintIssueId("dead_symbols", fNode.path, sym.name),
        detector: "dead_symbols",
        category: "dead",
        dimension: "code_quality",
        tier: "T2",
        confidence: "high",
        severity: "medium",
        file: fNode.path,
        line: range.start,
        end_line: range.end,
        span: sym.span,
        identifier: sym.name,
        summary: `Unreferenced internal ${sym.kind} \`${sym.name}\` has 0 callers in the graph or enclosing file.`,
        suggestion: `Delete dead ${sym.kind} \`${sym.name}\` at ${fNode.path}:${sym.span}.`,
    });
}

function checkUnreferencedExportInFile(
    fNode,
    lines,
    strippedLinesOrGetter,
    sym,
    range,
    shortName,
    externalCallers,
    importers,
    repoState,
    potentials,
    issues,
) {
    potentials.unreferenced_exports += 1;
    const ext = extname(fNode.path || "").toLowerCase();
    const isLuau = ext === ".luau" || ext === ".lua";
    // When a file has 0 importers across the repo, do not let global bare-token scans (`format`, `parse`, `run`)
    // hide dead exports. Keep Luau global fallback only for distinctive names (>= 10 chars) to respect Rojo/vendor dynamic refs.
    const skipGlobalFallback = importers.size === 0 && (!isLuau || shortName.length < 10);
    if (
        externalCallers.length !== 0 ||
        hasInlineSuppression(lines, range.start, "unreferenced_exports") ||
        hasDecoratorOrAnnotationMarker(lines, range.start, PUBLIC_EXPORT_MARKER_RE) ||
        isSymbolReferencedAcrossRepo(shortName, importers, repoState, fNode.path, { skipGlobalFallback })
    ) {
        return;
    }

    const strippedLines = typeof strippedLinesOrGetter === "function" ? strippedLinesOrGetter() : strippedLinesOrGetter;
    let internalUses = 0;
    for (let i = 0; i < strippedLines.length; i++) {
        if (hasWordToken(strippedLines[i], shortName)) internalUses += 1;
    }
    const exportKind = internalUses <= 1 ? "dead_export" : "over_exported";
    const summary =
        exportKind === "dead_export"
            ? `Exported ${sym.kind} \`${sym.name}\` is unused everywhere (0 callers or references inside ${fNode.path} or across the repository).`
            : `Exported ${sym.kind} \`${sym.name}\` is only referenced inside ${fNode.path} (over-exported: 0 cross-file references).`;
    const suggestion =
        exportKind === "dead_export"
            ? `Delete dead export \`${sym.name}\` at ${fNode.path}:${sym.span} if it is not part of a public SDK.`
            : `Remove the \`export\` modifier from \`${sym.name}\` so it stays module-private, or run \`plexer health autofix unreferenced-exports\`.`;

    issues.push({
        id: mintIssueId("unreferenced_exports", fNode.path, sym.name),
        detector: "unreferenced_exports",
        kind: exportKind,
        category: "dead",
        dimension: "code_quality",
        tier: "T2",
        confidence: exportKind === "dead_export" ? "high" : "medium",
        severity: "low",
        file: fNode.path,
        line: range.start,
        end_line: range.end,
        span: sym.span,
        identifier: sym.name,
        detail: { kind: exportKind, internal_uses: Math.max(0, internalUses - 1) },
        summary,
        suggestion,
    });
}

const EXPORT_ONLY_KINDS = new Set(["class", "const", "variable", "type", "interface"]);

function isSafeNonFunctionExportCandidate(sym, fNode) {
    if (!sym.exported || sym.aliasOf) return false;
    if (!EXPORT_ONLY_KINDS.has(sym.kind)) return false;
    const norm = String(fNode.path || "").replace(/\\/g, "/").toLowerCase();
    // Skip ambient declaration files and dedicated type-definition modules for `type`/`interface`
    if (/\.d\.(?:ts|luau|lua)$/.test(norm)) return false;
    if ((sym.kind === "type" || sym.kind === "interface") && /(?:^|\/)types?\.[a-z0-9]+$/.test(norm)) return false;
    // Skip Luau `export type function ...` metaprogramming declarations
    if (/^export\s+type\s+function\b/i.test(String(sym.signature || ""))) return false;
    return true;
}

function getCachedFileContextTraits(fNode, lines, repoState, getStripped) {
    const scanCache = repoState?.scanCache || null;
    const rootDir = repoState?.rootDir || null;
    const useCache = Boolean(scanCache && rootDir);
    const fileHash = useCache ? fNode.body_hash || repoState?.fileHashes?.get(fNode.path) || null : null;
    const fileStat = useCache ? statRepoFileFast(rootDir, fNode.path) : null;
    if (useCache && (fileHash || fileStat)) {
        const cached = getCachedFileEntry(scanCache, fNode.path, "traits", fileHash, fileStat);
        if (cached && typeof cached === "object" && "hasCliDispatch" in cached) {
            return { ...cached, joinedRaw: null };
        }
    }
    const traits = detectFileContextTraits(fNode.path, lines, getStripped());
    if (useCache && (fileHash || fileStat)) {
        setCachedFileEntry(scanCache, fNode.path, "traits", fileHash, fileStat, {
            hasCliDispatch: traits.hasCliDispatch,
            hasDynamicExports: traits.hasDynamicExports,
            isTestSupportPath: traits.isTestSupportPath,
        });
    }
    return traits;
}

function openDeadLocalFileCache(fNode, repoState) {
    const scanCache = repoState?.scanCache || null;
    const rootDir = repoState?.rootDir || null;
    if (!scanCache || !rootDir)
        return { scanCache: null, fileHash: null, fileStat: null, deadLocalCache: null };
    const fileHash = fNode.body_hash || repoState?.fileHashes?.get(fNode.path) || null;
    const fileStat = statRepoFileFast(rootDir, fNode.path);
    if (!fileHash && !fileStat)
        return { scanCache, fileHash: null, fileStat: null, deadLocalCache: null };
    const cachedDeadLocal = getCachedFileEntry(scanCache, fNode.path, "dead_local", fileHash, fileStat);
    const counts = cachedDeadLocal?.counts && typeof cachedDeadLocal.counts === "object" ? { ...cachedDeadLocal.counts } : {};
    return { scanCache, fileHash, fileStat, deadLocalCache: { counts, dirty: false } };
}

function shortSymbolDisplayName(name) {
    if (name.includes(".")) return name.split(".").pop();
    if (name.includes(":")) return name.split(":").pop();
    return name;
}

function checkDeadSingleSymbolInFile(sym, ctx) {
    const { fNode, lines, getStripped, incomingByTarget, importers, repoState, traits, isEntry, skipExports, potentials, issues, deadLocalCache } = ctx;
    const isFnOrMethod = sym.kind === "function" || sym.kind === "method";
    if (!isFnOrMethod && !isSafeNonFunctionExportCandidate(sym, fNode)) return;
    if (isAnonymousSymbolName(sym.name)) return;

    const range = spanRange(sym.span) || { start: 1, end: 1 };
    if (isFnOrMethod && isTestHookSymbol(sym, lines, range, traits)) return;
    if (hasInlineSuppression(lines, range.start, "dead_symbols")) return;

    const callers = incomingByTarget.get(sym.id) || new Set();
    const externalCallers = [...callers].filter((cid) => cid !== sym.id);
    const shortName = shortSymbolDisplayName(sym.name);

    if (isFnOrMethod && !sym.exported && sym.kind === "function") {
        if (externalCallers.length === 0) {
            checkInternalDeadSymbol(fNode, lines, getStripped, sym, range, shortName, externalCallers, traits, isEntry, potentials, issues, deadLocalCache);
        } else {
            potentials.dead_symbols += 1;
        }
    } else if (sym.exported && !skipExports) {
        const defLine = lines[range.start - 1] || "";
        if (sym.aliasOf || /^\s*export\s+type\s+function\b/.test(defLine)) return;
        if (externalCallers.length === 0) {
            checkUnreferencedExportInFile(fNode, lines, getStripped, sym, range, shortName, externalCallers, importers, repoState, potentials, issues);
        } else {
            potentials.unreferenced_exports += 1;
        }
    }

    if (isFnOrMethod) {
        checkPassthroughWrapperInFile(fNode, lines, sym, range, externalCallers, potentials, issues);
    }
}

function checkDeadSymbolsAndWrappersInFile(
    fNode,
    lines,
    fileSymbols,
    importers,
    incomingByTarget,
    repoState,
    potentials,
    issues,
    packageEntrypoints = null,
    dynamicLoaderInfo = null,
    isArtifactTarget = false,
) {
    let cachedStripped = null;
    const getStripped = () => {
        if (!cachedStripped) cachedStripped = getStrippedLinesForFile(fNode.path, repoState.readLines, repoState);
        return cachedStripped;
    };
    const isEntry = isEntrypointPath(fNode.path, fileSymbols, packageEntrypoints);
    const skipExports = isEntry || isArtifactTarget || isDynamicLoaderChild(fNode.path, dynamicLoaderInfo);
    const traits = getCachedFileContextTraits(fNode, lines, repoState, getStripped);
    const { scanCache, fileHash, fileStat, deadLocalCache } = openDeadLocalFileCache(fNode, repoState);

    const ctx = {
        fNode, lines, getStripped, incomingByTarget, importers, repoState,
        traits, isEntry, skipExports, potentials, issues, deadLocalCache,
    };
    for (const sym of fileSymbols) {
        checkDeadSingleSymbolInFile(sym, ctx);
    }
    if (deadLocalCache?.dirty) {
        setCachedFileEntry(scanCache, fNode.path, "dead_local", fileHash, fileStat, { counts: deadLocalCache.counts });
    }
}

const FACADE_LOGIC_KINDS = new Set(["function", "class"]);
const SINGLE_IMPORTER_CALLABLE_KINDS = new Set(["function", "method"]);

function joinMultilineReexportStatements(rawNonEmpty) {
    const nonEmpty = [];
    for (let i = 0; i < rawNonEmpty.length; i++) {
        let cur = rawNonEmpty[i];
        if (/^export\s+(?:type\s+)?\{[^}]*$/.test(cur)) {
            while (i + 1 < rawNonEmpty.length && !cur.includes("}")) {
                i += 1;
                cur += ` ${rawNonEmpty[i]}`;
            }
            if (!/\bfrom\s+["']/.test(cur) && i + 1 < rawNonEmpty.length && /^from\s+["']/.test(rawNonEmpty[i + 1])) {
                i += 1;
                cur += ` ${rawNonEmpty[i]}`;
            }
        }
        nonEmpty.push(cur);
    }
    return nonEmpty;
}

function isFacadeReexportLine(line, isPyFile, hasPyAll) {
    if (/^(?:export\s+\*|export\s+(?:type\s+)?\{.*\}\s+from)/.test(line)) return true;
    if (!isPyFile) return false;
    if (/^__all__\s*=/.test(line) || /^from\s+\S+\s+import\s+\*/.test(line) || /^from\s+\S+\s+import\s+.*\bas\b/.test(line)) {
        return true;
    }
    return hasPyAll && /^from\s+\./.test(line);
}

function checkFacadeModuleInFile(fNode, lines, fileSymbols, issues, packageEntrypoints = null) {
    if (isEntrypointPath(fNode.path, fileSymbols, packageEntrypoints)) return;
    const rawNonEmpty = lines
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("//") && !l.startsWith("#") && !l.startsWith("--"));
    if (rawNonEmpty.length < 2) return;

    const nonEmpty = joinMultilineReexportStatements(rawNonEmpty);
    const isPyFile = /\.pyi?$/i.test(fNode.path || "");
    const hasPyAll = isPyFile && nonEmpty.some((l) => /^__all__\s*=/.test(l));
    const reexportCount = nonEmpty.filter((l) => isFacadeReexportLine(l, isPyFile, hasPyAll)).length;
    const hasLogicSym = fileSymbols.some((s) => FACADE_LOGIC_KINDS.has(s.kind));

    if (nonEmpty.length >= 1 && reexportCount / nonEmpty.length >= 0.7 && !hasLogicSym) {
        issues.push({
            id: mintIssueId("facade_modules", fNode.path, "facade"),
            detector: "facade_modules",
            category: "dead",
            dimension: "code_quality",
            tier: "T3",
            confidence: "medium",
            severity: "low",
            file: fNode.path,
            line: 1,
            end_line: lines.length,
            span: `L1-L${lines.length}`,
            identifier: basename(fNode.path),
            summary: `Pure re-export facade (${Math.round((reexportCount / nonEmpty.length) * 100)}% re-export lines) adds indirection without domain logic.`,
            suggestion: `Import symbols directly from their defining module and remove the ${fNode.path} facade.`,
        });
    }
}

function collectFileImportersSet(fNode, fileSymbols, fileImportIn, incomingByTarget, nodeById) {
    const importers = new Set(fileImportIn.get(fNode.path) || []);
    for (const sym of fileSymbols) {
        for (const callerId of incomingByTarget.get(sym.id) || []) {
            const callerNode = nodeById.get(callerId);
            if (callerNode && callerNode.path !== fNode.path) importers.add(callerNode.path);
        }
    }
    return importers;
}

function checkOrphanOrSingleImporterFile(fNode, lines, fileSymbols, importers, isEntry, isDynChild, issues) {
    const fileLoc = lines.length;
    if (importers.size === 0 && !isEntry && !isDynChild && fileSymbols.length > 0) {
        if (hasInlineSuppression(lines, 1, "orphaned_files")) return;
        issues.push({
            id: mintIssueId("orphaned_files", fNode.path, "orphan"),
            detector: "orphaned_files",
            category: "dead",
            dimension: "code_quality",
            tier: "T2",
            confidence: "high",
            severity: "medium",
            file: fNode.path,
            line: 1,
            end_line: Math.max(1, fileLoc),
            span: `L1-L${Math.max(1, fileLoc)}`,
            identifier: basename(fNode.path),
            summary: `Orphaned module (${fileLoc} LOC, ${fileSymbols.length} symbols) has 0 incoming imports or cross-file callers.`,
            suggestion: `Delete ${fNode.path} if obsolete, or wire it into its intended caller.`,
        });
        return;
    }
    const qualifiesSingleImporter =
        importers.size === 1 &&
        fileLoc > 0 &&
        fileLoc < 90 &&
        fileSymbols.length > 0 &&
        fileSymbols.length <= 2 &&
        !isEntry &&
        !isDynChild &&
        fileSymbols.some((s) => SINGLE_IMPORTER_CALLABLE_KINDS.has(s.kind));
    if (!qualifiesSingleImporter || hasInlineSuppression(lines, 1, "single_importer_files")) return;
    const soleImporter = [...importers][0];
    issues.push({
        id: mintIssueId("single_importer_files", fNode.path, "single_importer"),
        detector: "single_importer_files",
        category: "dead",
        dimension: "code_quality",
        tier: "T3",
        confidence: "low",
        severity: "low",
        file: fNode.path,
        line: 1,
        end_line: fileLoc,
        span: `L1-L${fileLoc}`,
        identifier: basename(fNode.path),
        summary: `Micro-module (${fileLoc} LOC, ${fileSymbols.length} symbol(s)) is only imported by ${soleImporter}.`,
        suggestion: `Consider inlining ${fNode.path} into ${soleImporter} if it does not represent an independent domain boundary.`,
    });
}

export function checkDeadAndWrapperIssues(ctx, readLines, zoneMap, ignoreRules, potentials, issues, rootDir = null, sharedRepoState = null) {
    const { nodeById, symbolsByFile, fileNodes, incomingByTarget, fileImportIn, artifactLiveTargets } = ctx;
    const repoState = sharedRepoState
        ? { ...sharedRepoState, allFileNodes: fileNodes, readLines }
        : { allFileNodes: fileNodes, readLines, tokenIndex: null, strippedByFile: new Map() };
    const packageEntrypoints = rootDir ? loadPackageEntrypoints(rootDir) : null;
    const dynamicLoaderInfo = collectDynamicLoaderDirs(fileNodes, readLines, repoState);
    for (const fNode of fileNodes) {
        if (isArtifactNode(fNode)) continue;
        const zone = zoneMap.get(fNode.path) || "production";
        if (!SCORED_ZONES.has(zone) || ignoreRules.isIgnored(fNode.path, "dead")) continue;
        const normPath = String(fNode.path || "").replace(/\\/g, "/").replace(/^\.\//, "");
        const lines = readLines(fNode.path) || [];
        const fileSymbols = symbolsByFile.get(fNode.path) || [];
        const importers = collectFileImportersSet(fNode, fileSymbols, fileImportIn, incomingByTarget, nodeById);
        const isArtifactTarget = Boolean(artifactLiveTargets && artifactLiveTargets.has(normPath));
        potentials.orphaned_files += 1;
        potentials.single_importer_files += 1;
        potentials.facade_modules += 1;
        const isEntry = isEntrypointPath(fNode.path, fileSymbols, packageEntrypoints) || isArtifactTarget;
        const isDynChild = isDynamicLoaderChild(fNode.path, dynamicLoaderInfo);
        checkOrphanOrSingleImporterFile(fNode, lines, fileSymbols, importers, isEntry, isDynChild, issues);
        checkFacadeModuleInFile(fNode, lines, fileSymbols, issues, packageEntrypoints);
        checkDeadSymbolsAndWrappersInFile(
            fNode,
            lines,
            fileSymbols,
            importers,
            incomingByTarget,
            repoState,
            potentials,
            issues,
            packageEntrypoints,
            dynamicLoaderInfo,
            isArtifactTarget,
        );
    }
}
