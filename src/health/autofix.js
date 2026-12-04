/**
 * Safe mechanical auto-fixers (`plexer health autofix`) and import-rewriting file/directory move
 * (`plexer health move <src> <dst> [--dry-run]`) with JS/TS, Python, and Luau/Roblox support.
 */
import { execFileSync } from "node:child_process";
import {
    copyFileSync,
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { invalidateGraphCaches } from "../context/graph-store.js";
import { contextDirFor } from "../context/node-file.js";
import { buildGraph } from "../graph/build.js";
import { inspectSyntaxErrorsSync, warmAstGuardGrammars } from "../util/ast-guard.js";
import { isFileLikeNode, tryRealpath, tryUnlinkSync } from "../util/fs.js";
import { toPosixPath as toPosix } from "../util/paths.js";
import { resolveSafeRepoFile, spanRange } from "../util/span.js";
import {
    collectDynamicLoaderDirs,
    isDynamicLoaderChild,
    isEntrypointPath,
    isSymbolReferencedAcrossRepo,
} from "./graph-checks.js";
import { ISSUE_STATUS } from "./constants.js";
import { ARTIFACT_EDGE_RELATIONS } from "./graph-topology.js";
import { remapMovedIssuePaths } from "./queue.js";
import { buildStrippedTokenLineIndex, findUnusedImportEditOnLine } from "./source-imports.js";
import { collectShadowedLuauSchedulerNames } from "./source-traps.js";
import { detectGitContext, remapPlanIdsInPlace } from "./state.js";
import {
    createCodeStripState,
    hasInlineSuppression,
    hasWordToken,
    loadPackageEntrypoints,
    SCORED_ZONES,
    stepLuauBlockDepth,
    stripCodeLines,
    stripCodeLineWithState,
    stripCodeStringsAndComments,
} from "./zones.js";

export const AVAILABLE_FIXERS = [
    "luau-task-scheduler",
    "luau-strict-header",
    "luau-instance-new-parent",
    "luau-hoist-getservice",
    "unused-imports",
    "debug-logs",
    "unreferenced-exports",
];

const OPT_IN_ONLY_FIXERS = [
    "unused-imports",
    "unreferenced-exports",
    "luau-strict-header",
    "luau-hoist-getservice",
];

/**
 * Warm Tree-sitter WASM grammars for autofix and move syntax validation across `filePaths`.
 */
export async function warmAutofixGrammars(filePaths = []) {
    return warmAstGuardGrammars(filePaths);
}

/**
 * Parse `sourceText` in memory via shared Tree-sitter AST guard and return total `ERROR`/`MISSING`
 * node count, or `null` if no warmed grammar covers `relPath`.
 */
function countSyntaxErrorsWithTreeSitter(relPath, sourceText) {
    const res = inspectSyntaxErrorsSync(relPath, sourceText);
    return res ? res.errorCount : null;
}

function recordTopLevelLuauLine(trimmedScan, codeOnly, existingTopServices, topLevelLocals) {
    if (/\bfunction\b/.test(codeOnly)) {
        const fnM = /^local\s+function\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(codeOnly);
        if (fnM) topLevelLocals.add(fnM[1]);
        return;
    }
    const svcMatch = /^local\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*game:GetService\(\s*["']([A-Za-z0-9_]+)["']\s*\)/.exec(trimmedScan);
    if (svcMatch) {
        existingTopServices.add(svcMatch[2]);
        topLevelLocals.add(svcMatch[1]);
        return;
    }
    const locMatch = /^local\s+([A-Za-z0-9_,\s]+)/.exec(codeOnly);
    if (!locMatch) return;
    for (const part of locMatch[1].split(",")) {
        const ident = part.split(/[:=]/)[0].trim();
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(ident)) topLevelLocals.add(ident);
    }
}

function scanExistingTopLuauServices(lines) {
    const existingTopServices = new Set();
    const topLevelLocals = new Set();
    const strippedLines = stripCodeLines(lines, { isLuau: true });
    let scanDepth = 0;
    for (let i = 0; i < lines.length; i++) {
        const codeOnly = (strippedLines[i] || "").trim();
        if (!codeOnly) continue;
        if (scanDepth === 0) recordTopLevelLuauLine((lines[i] || "").trim(), codeOnly, existingTopServices, topLevelLocals);
        scanDepth = stepLuauBlockDepth(scanDepth, codeOnly);
    }
    return { existingTopServices, topLevelLocals };
}

function stepLuauBlockStack(state, cleanedCode) {
    const stack = state.luauBlockStack;
    const cleaned = (cleanedCode || "").trim();
    if (!cleaned) return;
    const withoutInlineIf = cleaned.replace(
        /([=(,{[\-+*/%^<>~]|==|~=|<=|>=|\.\.|\b(?:return|and|or|not)\b)\s*if\b(?:(?!\b(?:end|return|local)\b).)*?\bthen\b(?:(?!\b(?:end|return|local)\b).)*?\belse\b/g,
        "$1 ",
    );
    const tokenRe = /\b(?:xpcall|pcall)\s*\(\s*function\b|\b(?:function|if|for|while|do|repeat|end|until)\b/g;
    let m;
    while ((m = tokenRe.exec(withoutInlineIf)) !== null) {
        const tok = m[0];
        if (tok.startsWith("pcall") || tok.startsWith("xpcall")) {
            stack.push({ kind: "pcall", hasGuard: false });
            state.pendingLoopDo = false;
        } else if (tok === "function") {
            stack.push({ kind: "function", hasGuard: false });
            state.pendingLoopDo = false;
        } else if (tok === "for" || tok === "while") {
            stack.push({ kind: "conditional", hasGuard: false });
            state.pendingLoopDo = true;
        } else if (tok === "do") {
            if (state.pendingLoopDo) {
                state.pendingLoopDo = false;
            } else {
                stack.push({ kind: "conditional", hasGuard: false });
            }
        } else if (tok === "if" || tok === "repeat") {
            stack.push({ kind: "conditional", hasGuard: false });
            state.pendingLoopDo = false;
        } else if (tok === "end" || tok === "until") {
            if (stack.length > 0) stack.pop();
            state.pendingLoopDo = false;
        }
    }
}

function hasMultiDeclaratorExport(rawLine) {
    const cleaned = stripCodeStringsAndComments(rawLine, false, false).trim();
    if (!/^export\s+(?:const|let|var)\b/.test(cleaned)) return false;
    let depth = 0;
    for (let i = 0; i < cleaned.length; i++) {
        const ch = cleaned[i];
        if (ch === "(" || ch === "[" || ch === "{") depth++;
        else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
        else if (ch === "," && depth === 0) return true;
    }
    return false;
}

function createLineArrayReader(rootDir) {
    const absRoot = rootDir ? resolve(rootDir) : null;
    const realRoot = absRoot ? tryRealpath(absRoot) || absRoot : null;
    const cache = new Map();
    return (relPath) => {
        if (!absRoot || !realRoot) return [];
        if (cache.has(relPath)) return cache.get(relPath);
        const safe = resolveSafeRepoFile(absRoot, realRoot, relPath, { noSymlinks: true });
        const lines = safe ? readFileSync(safe.realFile, "utf8").split(/\r?\n/) : [];
        cache.set(relPath, lines);
        return lines;
    };
}

function buildExportScanMaps(graph) {
    const fileNodes = graph.nodes.filter((n) => n.kind === "file");
    const symbolsByFile = new Map();
    for (const n of graph.nodes) {
        if (isFileLikeNode(n) || !n.path) continue;
        let list = symbolsByFile.get(n.path);
        if (!list) {
            list = [];
            symbolsByFile.set(n.path, list);
        }
        list.push(n);
    }
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    const incomingCrossFile = new Map();
    const importersByPath = new Map();
    for (const edge of graph.edges || []) {
        if (ARTIFACT_EDGE_RELATIONS.has(edge.relation)) continue;
        const src = nodeById.get(edge.source);
        const tgt = nodeById.get(edge.target);
        if (!src || !tgt || src.path === tgt.path) continue;
        incomingCrossFile.set(tgt.id, (incomingCrossFile.get(tgt.id) || 0) + 1);
        if (String(edge.relation || "").toUpperCase() === "IMPORTS" && src.path && tgt.path) {
            let set = importersByPath.get(tgt.path);
            if (!set) {
                set = new Set();
                importersByPath.set(tgt.path, set);
            }
            set.add(src.path);
        }
    }
    return { fileNodes, symbolsByFile, incomingCrossFile, importersByPath };
}

function shortExportSymbolName(name) {
    if (name.includes(".")) return name.split(".").pop();
    if (name.includes(":")) return name.split(":").pop();
    return name;
}

function collectUnreferencedExportLinesByFile(graph, rootDir = null) {
    const packageEntrypoints = rootDir ? loadPackageEntrypoints(rootDir) : new Set();
    const readLines = createLineArrayReader(rootDir);
    const { fileNodes, symbolsByFile, incomingCrossFile, importersByPath } = buildExportScanMaps(graph);
    const dynamicLoaderInfo = collectDynamicLoaderDirs(fileNodes, readLines);
    const repoState = { allFileNodes: fileNodes, readLines, tokenIndex: null };
    const linesByFile = new Map();
    const referencedFileLines = new Set();

    for (const n of graph.nodes) {
        if (isFileLikeNode(n) || !n.exported || !n.path) continue;
        const fileSymbols = symbolsByFile.get(n.path) || [];
        if (isEntrypointPath(n.path, fileSymbols, packageEntrypoints) || isDynamicLoaderChild(n.path, dynamicLoaderInfo)) {
            continue;
        }
        const range = spanRange(n.span);
        if (!range) continue;
        if ((incomingCrossFile.get(n.id) || 0) > 0 ||
            (rootDir && isSymbolReferencedAcrossRepo(shortExportSymbolName(n.name), importersByPath.get(n.path), repoState, n.path))) {
            referencedFileLines.add(`${n.path}::${range.start}`);
            continue;
        }
        let set = linesByFile.get(n.path);
        if (!set) {
            set = new Set();
            linesByFile.set(n.path, set);
        }
        set.add(range.start);
    }

    for (const key of referencedFileLines) {
        const sep = key.lastIndexOf("::");
        linesByFile.get(key.slice(0, sep))?.delete(Number(key.slice(sep + 2)));
    }
    return linesByFile;
}

function applyUnusedImportFixOnLine(line, trimmed, lines, lineIdx, lineNum, fileEdits, isPy = false, isLuau = false, tokenLines = null) {
    if (hasInlineSuppression(lines, lineNum, "unused_imports")) return null;
    const res = findUnusedImportEditOnLine(line, trimmed, lines, lineIdx, isPy, isLuau, tokenLines);
    if (!res) return null;
    fileEdits.push({ line: lineNum, fixer: "unused-imports", before: trimmed, after: res.after });
    return { action: res.action, line: res.line };
}

function hasLuauParentReadInBlock(lines, startIdx, varName) {
    const readParentRe = new RegExp(`\\b${varName}\\s*\\.\\s*Parent\\b(?!\\s*=[^=])`);
    const redeclRe = new RegExp(`^\\s*local\\s+(?:function\\s+)?[A-Za-z0-9_,\\s]*\\b${varName}\\b`);
    let depth = 0;
    for (let k = startIdx + 1; k < lines.length; k++) {
        const raw = lines[k] || "";
        const code = stripCodeStringsAndComments(raw, true, false).trim();
        if (!code) continue;
        if (readParentRe.test(code)) return true;
        if (redeclRe.test(code)) break;
        const nextDepth = stepLuauBlockDepth(depth, code);
        if (nextDepth < 0) break;
        if (/^(?:end|until)\b/.test(code) && depth === 0) break;
        depth = nextDepth;
    }
    return false;
}

function hasPrecedingEarlyReturnOrEnvGuard(lines, lineIdx, luauState) {
    // Check from enclosing function start (or scan back within enclosing block) for IsServer/IsClient/IsStudio/return guards
    const fnStart = luauState.lastFnStartLineIdx ?? 0;
    const windowStart = Math.max(0, fnStart);
    for (let k = windowStart; k < lineIdx; k++) {
        const code = stripCodeStringsAndComments(lines[k] || "", true, false).trim();
        if (!code) continue;
        if (/\b(?:IsServer|IsClient|IsStudio|IsRunMode)\s*\(|\breturn\b/.test(code)) {
            return true;
        }
    }
    return false;
}

function fixLuauSchedulerOnLine(line, trimmed, lines, lineNum, shadowedSchedulerNames, fileEdits) {
    if (hasInlineSuppression(lines, lineNum, "luau_quality")) return line;
    const replaced = line.replace(
        /--\[(=*)\[[\s\S]*?\]\1\]|\[(=*)\[[\s\S]*?\]\2\]|(["'`])(?:\\.|(?!\3)[^\\])*\3|--.*$|(^|[^.\w:"'])(?<!\bfunction\s+)\b(wait|spawn|delay)(\s*\()/g,
        (match, _cEq, _sEq, _quote, pre, fn, paren) => {
            if (!fn || shadowedSchedulerNames?.has(fn)) return match;
            const replacement = fn === "spawn" ? "task.defer" : fn === "delay" ? "task.delay" : "task.wait";
            return `${pre}${replacement}${paren}`;
        },
    );
    if (replaced !== line) {
        fileEdits.push({ line: lineNum, fixer: "luau-task-scheduler", before: trimmed, after: replaced.trim() });
    }
    return replaced;
}

function trySplitLuauInstanceNewParent(line, trimmed, lines, lineIdx, lineNum, fileEdits) {
    if (hasInlineSuppression(lines, lineNum, "luau_quality")) return null;
    const instMatch = /^(\s*)(local\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*Instance\.new\(\s*["'][A-Za-z0-9_]+["'])\s*,\s*([^)]+)\)\s*$/.exec(line);
    if (!instMatch) return null;
    const [, indent, prefix, varName, parentExpr] = instMatch;
    const trimmedParent = parentExpr.trim();
    if (hasWordToken(trimmedParent, varName) || hasLuauParentReadInBlock(lines, lineIdx, varName)) return null;
    const line1 = `${indent}${prefix})`;
    const line2 = `${indent}${varName}.Parent = ${trimmedParent}`;
    fileEdits.push({ line: lineNum, fixer: "luau-instance-new-parent", before: trimmed, after: `${line1.trim()}; ${line2.trim()}` });
    return { action: "split", lines: [line1, line2], varName };
}

function tryHoistLuauGetServiceLine(line, trimmed, lines, lineIdx, lineNum, hoistedServices, existingTopServices, topLevelLocals, luauState, fileEdits) {
    if (hasInlineSuppression(lines, lineNum, "luau_quality")) return false;
    const svcMatch = /^(\s*)local\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*game:GetService\(\s*["']([A-Za-z0-9_]+)["']\s*\)\s*$/.exec(line);
    if (!svcMatch || svcMatch[2] !== svcMatch[3]) return false;
    const svcName = svcMatch[3];
    const isShadowedTop = topLevelLocals?.has(svcName) && !existingTopServices?.has(svcName);
    if (isShadowedTop || hasPrecedingEarlyReturnOrEnvGuard(lines, lineIdx, luauState)) return false;
    hoistedServices.add(svcName);
    fileEdits.push({ line: lineNum, fixer: "luau-hoist-getservice", before: trimmed, after: `<hoisted local ${svcName} = game:GetService("${svcName}") to top>` });
    return true;
}

function applyLuauLineFixers(
    line,
    trimmed,
    lines,
    lineIdx,
    lineNum,
    flags,
    canHoistHere,
    hoistedServices,
    existingTopServices,
    topLevelLocals,
    luauState,
    fileEdits,
    shadowedSchedulerNames = null,
) {
    if (trimmed.startsWith("--")) return { action: "keep", line };
    if (flags.wantScheduler) {
        line = fixLuauSchedulerOnLine(line, trimmed, lines, lineNum, shadowedSchedulerNames, fileEdits);
    }
    if (flags.wantInstanceNewParent) {
        const splitRes = trySplitLuauInstanceNewParent(line, trimmed, lines, lineIdx, lineNum, fileEdits);
        if (splitRes) return splitRes;
    }
    if (
        flags.wantHoistGetService &&
        canHoistHere &&
        tryHoistLuauGetServiceLine(line, trimmed, lines, lineIdx, lineNum, hoistedServices, existingTopServices, topLevelLocals, luauState, fileEdits)
    ) {
        return { action: "remove", line };
    }
    return { action: "keep", line };
}

function insertHoistedLuauServices(mappedLines, hoistedServices, existingTopServices) {
    if (hoistedServices.size === 0) return mappedLines;
    const toInsert = [...hoistedServices]
        .filter((s) => !existingTopServices.has(s))
        .map((s) => ({ text: `local ${s} = game:GetService("${s}")`, origLine: null }));
    if (toInsert.length === 0) return mappedLines;
    let insertIdx = 0;
    let longClose = null;
    for (let k = 0; k < mappedLines.length; k++) {
        const t = mappedLines[k].text.trim();
        if (longClose) {
            insertIdx = k + 1;
            if (t.includes(longClose)) longClose = null;
            continue;
        }
        if (!t) {
            insertIdx = k + 1;
            continue;
        }
        if (t.startsWith("--")) {
            insertIdx = k + 1;
            const m = /^--\[(=*)\[/.exec(t);
            if (m && !t.slice(m[0].length).includes(`]${m[1]}]`)) {
                longClose = `]${m[1]}]`;
            }
            continue;
        }
        break;
    }
    return [...mappedLines.slice(0, insertIdx), ...toInsert, ...mappedLines.slice(insertIdx)];
}

function buildLineRemapper(mappedLines, origLineCount) {
    const origToNew = new Map();
    for (let idx = 0; idx < mappedLines.length; idx++) {
        const ol = mappedLines[idx].origLine;
        if (ol !== null && ol !== undefined && !origToNew.has(ol)) {
            origToNew.set(ol, idx + 1);
        }
    }
    const maxOut = Math.max(1, mappedLines.length);
    return (origLine, isEnd = false) => {
        if (!Number.isFinite(origLine) || origLine < 1) return 1;
        if (origToNew.has(origLine)) return origToNew.get(origLine);
        for (let k = origLine + 1; k <= origLineCount; k++) {
            if (origToNew.has(k)) {
                return isEnd ? Math.max(1, origToNew.get(k) - 1) : Math.min(maxOut, origToNew.get(k));
            }
        }
        return maxOut;
    };
}

function flushPendingParentsInto(mappedLines, pendingParents, currentLine = null) {
    if (pendingParents.length === 0) return;
    const kept = [];
    for (const p of pendingParents) {
        const matchesPropAssign =
            currentLine !== null &&
            new RegExp(`^\\s*${p.varName}\\.(?!Parent\\b)[A-Za-z_][A-Za-z0-9_]*\\s*=`).test(currentLine);
        if (matchesPropAssign) {
            kept.push(p);
        } else {
            mappedLines.push({ text: p.parentLine, origLine: null });
        }
    }
    pendingParents.length = 0;
    pendingParents.push(...kept);
}

function debugLogCallHasSideEffects(trimmed, isLuau, isPy) {
    const openIdx = trimmed.indexOf("(");
    const closeIdx = trimmed.lastIndexOf(")");
    if (openIdx < 0 || closeIdx <= openIdx) return true;
    const argsText = trimmed.slice(openIdx + 1, closeIdx);
    const strippedArgs = stripCodeStringsAndComments(argsText, isLuau, isPy);
    return strippedArgs.includes("(");
}

function isSolePythonBlockBody(lines, i) {
    let prevIdx = -1;
    for (let k = i - 1; k >= 0; k--) {
        const t = (lines[k] || "").trim();
        if (!t || t.startsWith("#")) continue;
        prevIdx = k;
        break;
    }
    if (prevIdx < 0) return false;
    const prevRaw = lines[prevIdx];
    const prevTrim = prevRaw.trim();
    if (!/^(?:if|elif|else|for|while|try|except|finally|with)\b.*:\s*(?:#.*)?$/.test(prevTrim)) {
        return false;
    }
    const prevIndent = prevRaw.match(/^\s*/)[0].length;
    const curIndent = (lines[i] || "").match(/^\s*/)[0].length;
    if (curIndent <= prevIndent) return false;

    for (let k = i + 1; k < lines.length; k++) {
        const t = (lines[k] || "").trim();
        if (!t || t.startsWith("#")) continue;
        const nextIndent = lines[k].match(/^\s*/)[0].length;
        return nextIndent <= prevIndent;
    }
    return true;
}

function stepLuauFixLineState(isLuau, line, trimmed, lineIdx, state) {
    if (!isLuau) {
        return { wasInLongBracket: false, canHoistHere: false };
    }
    const wasInLongBracket = Boolean(state.stripState.blockCommentClose || state.stripState.longStringClose);
    const cleaned = stripCodeLineWithState(line, state.stripState, { isLuau: true }).trim();
    const depthBefore = state.inLuauFunctionDepth;
    const hasGuardBlockBeforeLine = state.luauBlockStack.some((b) => b.kind === "conditional" || b.kind === "pcall");
    if (!wasInLongBracket && cleaned) {
        if (depthBefore === 0 && /^return\s+function\b/.test(trimmed)) {
            state.chunkFactoryDepth = 1;
        }
        if (/\bfunction\b/.test(cleaned)) {
            state.lastFnStartLineIdx = lineIdx;
        }
        state.inLuauFunctionDepth = stepLuauBlockDepth(state.inLuauFunctionDepth, cleaned);
        stepLuauBlockStack(state, cleaned);
        if (state.inLuauFunctionDepth === 0) state.chunkFactoryDepth = 0;
    }
    const effectiveDepth = Math.max(0, depthBefore - state.chunkFactoryDepth);
    return {
        wasInLongBracket,
        canHoistHere: effectiveDepth > 0 && !hasGuardBlockBeforeLine && !wasInLongBracket,
    };
}

function isRemovableDebugLogLine(trimmed, lines, i, isLuau, isPy) {
    return (
        /^(?:console\.(?:log|debug|warn)|print)\s*\(\s*["'`](?:DEBUG|TEMP|FIXME|HERE\b).*\)\s*;?\s*$/i.test(trimmed) &&
        !/\)\s*;\s*\S/.test(trimmed) &&
        !debugLogCallHasSideEffects(trimmed, isLuau, isPy) &&
        !(isPy && isSolePythonBlockBody(lines, i))
    );
}

function applyGeneralLineFixers(line, trimmed, lines, i, lineNum, isLuau, wasInLongBracket, flags, unrefExportLines, fileEdits, tokenLines = null) {
    let modified = false;
    if (flags.wantUnusedImports && !wasInLongBracket && !trimmed.startsWith("//") && !trimmed.startsWith("--") && !(flags.isPy && trimmed.startsWith("#"))) {
        const impRes = applyUnusedImportFixOnLine(line, trimmed, lines, i, lineNum, fileEdits, Boolean(flags.isPy), isLuau, tokenLines);
        if (impRes) {
            modified = true;
            if (impRes.action === "remove") return { remove: true, line, modified };
            line = impRes.line;
        }
    }
    if (
        flags.wantUnreferencedExports &&
        unrefExportLines.has(lineNum) &&
        !hasMultiDeclaratorExport(line) &&
        !hasInlineSuppression(lines, lineNum, "unreferenced_exports")
    ) {
        const stripped = line.replace(/^(\s*)export\s+((?:async\s+)?function\b|const\b|let\b|var\b|class\b)/, "$1$2");
        if (stripped !== line) {
            modified = true;
            fileEdits.push({ line: lineNum, fixer: "unreferenced-exports", before: trimmed, after: stripped.trim() });
            line = stripped;
        }
    }
    return { remove: false, line, modified };
}

function processSingleFixLine(
    rawLine,
    trimmed,
    lines,
    i,
    lineNum,
    isLuau,
    wasInLongBracket,
    canHoistHere,
    flags,
    hoistedServices,
    existingTopServices,
    topLevelLocals,
    luauState,
    shadowedSchedulerNames,
    unrefExportLines,
    pendingParents,
    mappedLines,
    fileEdits,
    tokenLines = null,
) {
    if (
        flags.wantDebugLogs &&
        !wasInLongBracket &&
        isRemovableDebugLogLine(trimmed, lines, i, isLuau, Boolean(flags.isPy)) &&
        !hasInlineSuppression(lines, lineNum, "debug_logs")
    ) {
        fileEdits.push({ line: lineNum, fixer: "debug-logs", before: trimmed, after: "<removed>" });
        return { modified: true };
    }

    const genRes = applyGeneralLineFixers(
        rawLine, trimmed, lines, i, lineNum, isLuau, wasInLongBracket, flags, unrefExportLines, fileEdits, tokenLines,
    );
    if (genRes.remove) return { modified: true };

    let line = genRes.line;
    let modified = genRes.modified;

    if (isLuau && !wasInLongBracket) {
        const prevLen = fileEdits.length;
        const luauRes = applyLuauLineFixers(
            line, trimmed, lines, i, lineNum, flags, canHoistHere, hoistedServices,
            existingTopServices, topLevelLocals, luauState, fileEdits, shadowedSchedulerNames,
        );
        if (fileEdits.length > prevLen) modified = true;
        if (luauRes.action === "remove") return { modified };
        if (luauRes.action === "split") {
            mappedLines.push({ text: luauRes.lines[0], origLine: lineNum });
            pendingParents.push({ varName: luauRes.varName, parentLine: luauRes.lines[1] });
            return { modified };
        }
        line = luauRes.line;
    }

    mappedLines.push({ text: line, origLine: lineNum });
    return { modified };
}

function autofixSingleFileLines(lines, isLuau, flags, existingTopServices, topLevelLocals, unrefExportLines = new Set()) {
    let modified = false;
    const fileEdits = [];
    let mappedLines = [];
    const hoistedServices = new Set();
    const shadowedSchedulerNames = isLuau && flags.wantScheduler ? collectShadowedLuauSchedulerNames(lines) : new Set();
    // Pre-tokenize stripped lines once per file to avoid O(N^2) re-stripping in `unused-imports`.
    const tokenLines = flags.wantUnusedImports
        ? buildStrippedTokenLineIndex(stripCodeLines(lines, { isPy: Boolean(flags.isPy), isLuau }))
        : null;

    if (isLuau && flags.wantStrictHeader && !hasInlineSuppression(lines, 1, "type_bypasses")) {
        const firstNonEmpty = lines.find((l) => l.trim().length > 0) || "";
        if (!/^--!(?:strict|nonstrict|nocheck)\b/.test(firstNonEmpty.trim())) {
            mappedLines.push({ text: "--!strict", origLine: null });
            modified = true;
            fileEdits.push({ line: 1, fixer: "luau-strict-header", before: firstNonEmpty, after: "--!strict" });
        }
    }

    const luauState = {
        inLuauFunctionDepth: 0,
        chunkFactoryDepth: 0,
        luauBlockStack: [],
        pendingLoopDo: false,
        lastFnStartLineIdx: 0,
        stripState: createCodeStripState(),
    };
    const pendingParents = [];

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        const lineNum = i + 1;
        const { wasInLongBracket, canHoistHere } = stepLuauFixLineState(isLuau, line, trimmed, i, luauState);
        flushPendingParentsInto(mappedLines, pendingParents, line);

        const stepRes = processSingleFixLine(
            line,
            trimmed,
            lines,
            i,
            lineNum,
            isLuau,
            wasInLongBracket,
            canHoistHere,
            flags,
            hoistedServices,
            existingTopServices,
            topLevelLocals,
            luauState,
            shadowedSchedulerNames,
            unrefExportLines,
            pendingParents,
            mappedLines,
            fileEdits,
            tokenLines,
        );
        if (stepRes.modified) modified = true;
    }

    flushPendingParentsInto(mappedLines, pendingParents, null);
    mappedLines = insertHoistedLuauServices(mappedLines, hoistedServices, existingTopServices);
    const nextLines = mappedLines.map((m) => m.text);
    const lineMapper = modified ? buildLineRemapper(mappedLines, lines.length) : null;
    return { modified, nextLines, fileEdits, lineMapper };
}

function remapShiftedIssueKey(state, id, iss, oldStart) {
    const lineSuffixRe = new RegExp(`((?:^|_|::)L)${oldStart}$`);
    if (!lineSuffixRe.test(id)) return null;
    const nextId = id.replace(lineSuffixRe, `$1${iss.line}`);
    if (nextId === id || state.issues[nextId]) return null;
    iss.id = nextId;
    return nextId;
}

function shiftRemainingOpenIssuesInFile(state, relPath, lineMapper, justFixedIds, plan = null) {
    if (!lineMapper || !state?.issues) return;
    const idRenames = new Map();
    for (const [id, iss] of Object.entries(state.issues)) {
        if (justFixedIds.has(id) || iss.file !== relPath) continue;
        if ((iss.status !== ISSUE_STATUS.OPEN && iss.status !== ISSUE_STATUS.DEFERRED) || !Number.isFinite(iss.line) || iss.line < 1) continue;
        const oldStart = iss.line;
        const oldEnd = Number.isFinite(iss.end_line) && iss.end_line >= oldStart ? iss.end_line : oldStart;
        const newStart = lineMapper(oldStart, false);
        const newEnd = Math.max(newStart, lineMapper(oldEnd, true));
        if (newStart === oldStart && newEnd === oldEnd) continue;
        iss.line = newStart;
        iss.end_line = newEnd;
        iss.span = `L${newStart}-L${newEnd}`;
        const nextId = remapShiftedIssueKey(state, id, iss, oldStart);
        if (nextId) idRenames.set(id, nextId);
    }
    for (const [oldId, newId] of idRenames.entries()) {
        state.issues[newId] = state.issues[oldId];
        delete state.issues[oldId];
    }
    remapPlanIdsInPlace(plan, idRenames);
}

function issueMatchesAutofixEdit(iss, relPath, edit) {
    if (iss.status !== ISSUE_STATUS.OPEN || iss.file !== relPath) return false;
    switch (edit.fixer) {
        case "debug-logs":
            return iss.detector === "debug_logs" && iss.line === edit.line;
        case "unused-imports":
            return iss.detector === "unused_imports" && iss.line === edit.line;
        case "unreferenced-exports":
            return iss.detector === "unreferenced_exports" && iss.line === edit.line;
        case "luau-task-scheduler":
            return (
                iss.detector === "luau_quality" &&
                iss.line === edit.line &&
                (iss.fixer === "luau-task-scheduler" || /^(?:wait|spawn|delay)_L\d+/.test(iss.identifier || ""))
            );
        case "luau-instance-new-parent":
            return (
                iss.detector === "luau_quality" &&
                iss.line === edit.line &&
                /Instance\.new/i.test(iss.identifier || iss.summary || "")
            );
        case "luau-hoist-getservice":
            return (
                iss.detector === "luau_quality" &&
                iss.line === edit.line &&
                /GetService/i.test(iss.identifier || iss.summary || "")
            );
        case "luau-strict-header":
            return (
                iss.detector === "type_bypasses" &&
                iss.line === 1 &&
                /--!(?:nocheck|strict)/i.test(iss.summary || "")
            );
        default:
            return false;
    }
}

function markAutofixIssueFixed(iss, id, fixer, nowIso, resolvedIds, justFixedSet, plan) {
    iss.status = "fixed";
    iss.verified = false;
    iss.resolved_at = nowIso;
    iss.resolved_by = `autofix:${fixer}`;
    iss.note = `Auto-fixed by ${fixer}`;
    resolvedIds.push(id);
    justFixedSet.add(id);
    if (!plan) return;
    if (!Array.isArray(plan.uncommitted_resolved)) plan.uncommitted_resolved = [];
    if (!plan.uncommitted_resolved.includes(id)) plan.uncommitted_resolved.push(id);
}

function reconcileAutofixWithState(changes, state, plan) {
    if (!state || !state.issues) return [];
    const resolvedIds = [];
    const justFixedSet = new Set();
    const nowIso = new Date().toISOString();

    for (const fileChange of changes) {
        const relPath = fileChange.file;
        for (const edit of fileChange.edits) {
            for (const [id, iss] of Object.entries(state.issues)) {
                if (issueMatchesAutofixEdit(iss, relPath, edit)) {
                    markAutofixIssueFixed(iss, id, edit.fixer, nowIso, resolvedIds, justFixedSet, plan);
                }
            }
        }
        shiftRemainingOpenIssuesInFile(state, relPath, fileChange.lineMapper, justFixedSet, plan);
    }
    return resolvedIds;
}

function buildAutofixFlags(fixerName) {
    return {
        wantScheduler: fixerName === "all" || fixerName === "luau-task-scheduler" || fixerName === "luau",
        wantStrictHeader: fixerName === "luau-strict-header",
        wantInstanceNewParent: fixerName === "all" || fixerName === "luau-instance-new-parent" || fixerName === "luau",
        wantHoistGetService: fixerName === "luau-hoist-getservice",
        wantUnusedImports: fixerName === "unused-imports",
        wantDebugLogs: fixerName === "all" || fixerName === "debug-logs",
        wantUnreferencedExports: fixerName === "unreferenced-exports",
    };
}

const CONFLICT_MARKER_RE = /^(?:<{7}(?:\s|$)|={7}$|>{7}(?:\s|$))/m;

function hasMergeConflictMarkers(text) {
    return CONFLICT_MARKER_RE.test(text);
}

function validateCandidateDelimBalance(relPath, beforeText, afterText) {
    const ext = extname(relPath).toLowerCase();
    if (![".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".py", ".go", ".rs"].includes(ext)) return true;
    const countBrackets = (src) => {
        const s = src.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""');
        let paren = 0;
        let brace = 0;
        let bracket = 0;
        for (let i = 0; i < s.length; i++) {
            const c = s[i];
            if (c === "(") paren += 1;
            else if (c === ")") paren -= 1;
            else if (c === "{") brace += 1;
            else if (c === "}") brace -= 1;
            else if (c === "[") bracket += 1;
            else if (c === "]") bracket -= 1;
        }
        return Math.abs(paren) + Math.abs(brace) + Math.abs(bracket);
    };
    return countBrackets(afterText) <= countBrackets(beforeText);
}

function filterFlagsForCategoryIgnore(relPath, flags, ignoreRules) {
    if (!ignoreRules || typeof ignoreRules.isIgnored !== "function") return flags;
    const isIgnoredFor = (det, cat) => ignoreRules.isIgnored(relPath, det) || ignoreRules.isIgnored(relPath, cat);
    return {
        ...flags,
        wantScheduler: flags.wantScheduler && !isIgnoredFor("luau_quality", "traps"),
        wantStrictHeader: flags.wantStrictHeader && !isIgnoredFor("type_bypasses", "types"),
        wantInstanceNewParent: flags.wantInstanceNewParent && !isIgnoredFor("luau_quality", "traps"),
        wantHoistGetService: flags.wantHoistGetService && !isIgnoredFor("luau_quality", "traps"),
        wantUnusedImports: flags.wantUnusedImports && !isIgnoredFor("unused_imports", "dead"),
        wantDebugLogs: flags.wantDebugLogs && !isIgnoredFor("debug_logs", "slop"),
        wantUnreferencedExports: flags.wantUnreferencedExports && !isIgnoredFor("unreferenced_exports", "dead"),
    };
}

function preflightAutofixFileNode(relPath, absPath, flags, ignoreRules, unrefByFile, abortedFiles, plannedWrites) {
    const fileFlags = filterFlagsForCategoryIgnore(relPath, flags, ignoreRules);
    if (
        !fileFlags.wantScheduler &&
        !fileFlags.wantStrictHeader &&
        !fileFlags.wantInstanceNewParent &&
        !fileFlags.wantHoistGetService &&
        !fileFlags.wantUnusedImports &&
        !fileFlags.wantDebugLogs &&
        !fileFlags.wantUnreferencedExports
    ) {
        return;
    }
    const rawContent = readFileSync(absPath, "utf8");
    if (hasMergeConflictMarkers(rawContent)) {
        abortedFiles.push({ file: relPath, reason: "merge_conflict_markers" });
        return;
    }
    const eol = rawContent.includes("\r\n") ? "\r\n" : "\n";
    const lines = rawContent.split(/\r?\n/);
    const ext = extname(relPath).toLowerCase();
    const isLuau = ext === ".luau" || ext === ".lua";
    const { existingTopServices, topLevelLocals } = isLuau
        ? scanExistingTopLuauServices(lines)
        : { existingTopServices: new Set(), topLevelLocals: new Set() };
    const unrefLines = unrefByFile.get(relPath) || new Set();

    const { modified, nextLines, fileEdits, lineMapper } = autofixSingleFileLines(
        lines,
        isLuau,
        { ...fileFlags, isPy: ext === ".py" },
        existingTopServices,
        topLevelLocals,
        unrefLines,
    );
    if (!modified) return;

    const candidateText = nextLines.join(eol);
    const beforeErrors = countSyntaxErrorsWithTreeSitter(relPath, rawContent);
    const afterErrors = countSyntaxErrorsWithTreeSitter(relPath, candidateText);
    if (beforeErrors !== null && afterErrors !== null && afterErrors > beforeErrors) {
        abortedFiles.push({ file: relPath, reason: "syntax_error_increase", before_errors: beforeErrors, after_errors: afterErrors });
        return;
    }
    if (!validateCandidateDelimBalance(relPath, rawContent, candidateText)) {
        abortedFiles.push({ file: relPath, reason: "delimiter_imbalance" });
        return;
    }

    plannedWrites.push({ relPath, absPath, rawContent, candidateText, fileEdits, lineMapper });
}

function tryRestoreBackupFile(absPath, origContent, rollbackErrors) {
    try {
        writeFileSync(absPath, origContent, "utf8");
    } catch (rollbackErr) {
        rollbackErrors.push(rollbackErr);
    }
}

function commitAutofixWritesTransactionally(plannedWrites) {
    const writtenBackups = [];
    let activeTmpPath = null;
    try {
        for (const item of plannedWrites) {
            writtenBackups.push({ absPath: item.absPath, origContent: item.rawContent });
            activeTmpPath = `${item.absPath}.plexer-fix-${process.pid}-${Date.now()}.tmp`;
            writeFileSync(activeTmpPath, item.candidateText, "utf8");
            renameSync(activeTmpPath, item.absPath);
            activeTmpPath = null;
        }
    } catch (err) {
        if (activeTmpPath) tryUnlinkSync(activeTmpPath);
        const rollbackErrors = [];
        for (let k = writtenBackups.length - 1; k >= 0; k--) {
            const { absPath, origContent } = writtenBackups[k];
            tryRestoreBackupFile(absPath, origContent, rollbackErrors);
        }
        if (rollbackErrors.length > 0 && err && typeof err === "object") err.rollbackErrors = rollbackErrors;
        throw err;
    }
}

/**
 * Run a mechanical auto-fixer (`--dry-run` previews changes without writing).
 */
export function runAutofix(rootDir, graph, zoneMap, ignoreRules, fixerName = "all", opts = {}) {
    if (fixerName !== "all" && fixerName !== "luau" && !AVAILABLE_FIXERS.includes(fixerName)) {
        throw new Error(`Unknown autofix fixer "${fixerName}". Available: all, luau, ${AVAILABLE_FIXERS.join(", ")}`);
    }
    const dryRun = Boolean(opts.dryRun);
    const gitCtx = detectGitContext(rootDir);
    const changes = [];
    const abortedFiles = [];
    const plannedWrites = [];
    const flags = buildAutofixFlags(fixerName);

    const absRoot = resolve(rootDir);
    const realRoot = tryRealpath(absRoot) || absRoot;
    const unrefByFile = flags.wantUnreferencedExports ? collectUnreferencedExportLinesByFile(graph, rootDir) : new Map();

    for (const fNode of graph.nodes) {
        if (fNode.kind !== "file") continue;
        const zone = zoneMap.get(fNode.path) || "production";
        if (!SCORED_ZONES.has(zone) || ignoreRules.isIgnored(fNode.path)) continue;
        const safeFile = resolveSafeRepoFile(absRoot, realRoot, fNode.path, { noSymlinks: true });
        if (safeFile) preflightAutofixFileNode(fNode.path, safeFile.realFile, flags, ignoreRules, unrefByFile, abortedFiles, plannedWrites);
    }

    if (!dryRun && plannedWrites.length > 0) {
        commitAutofixWritesTransactionally(plannedWrites);
    }

    for (const item of plannedWrites) {
        const changeEntry = { file: item.relPath, edits: item.fileEdits };
        Object.defineProperty(changeEntry, "lineMapper", { value: item.lineMapper, enumerable: false });
        changes.push(changeEntry);
    }

    const reconciledIds = !dryRun ? reconcileAutofixWithState(changes, opts.state, opts.plan) : [];
    const skippedOptIn = fixerName === "all" ? [...OPT_IN_ONLY_FIXERS] : [];
    return {
        fixer: fixerName,
        dry_run: dryRun,
        git_dirty_warning: gitCtx.has_uncommitted ? "Working tree has uncommitted changes before autofix." : null,
        preflight: { verified_files: plannedWrites.length, aborted_files: abortedFiles.length },
        files_changed: changes.length,
        total_edits: changes.reduce((acc, c) => acc + c.edits.length, 0),
        reconciled_issue_ids: reconciledIds,
        aborted_files: abortedFiles,
        skipped_opt_in_fixers: skippedOptIn,
        changes,
    };
}

function computeRelativeSpecifier(fromFileRel, toFileRel, keepExt = true) {
    const fromDir = posix.dirname(toPosix(fromFileRel));
    const target = toPosix(toFileRel);
    let rel = posix.relative(fromDir, target);
    if (!rel.startsWith(".")) rel = `./${rel}`;
    if (!keepExt) {
        rel = rel.replace(/\.(?:mts|cts|mjs|cjs|tsx?|jsx?|luau|lua|py)$/i, "");
    }
    return rel;
}

/**
 * Compute a Roblox `script.Parent...` expression from `fromFileRel` to `toFileRel`.
 */
function computeRobloxScriptRequire(fromFileRel, toFileRel) {
    const fromParts = toPosix(fromFileRel).split("/");
    const toParts = toPosix(toFileRel).split("/");
    toParts[toParts.length - 1] = toParts[toParts.length - 1].replace(/\.(?:luau|lua)$/i, "");
    const isFromInit = /^init\.(?:luau|lua)$/i.test(fromParts[fromParts.length - 1]);
    if (toParts[toParts.length - 1] === "init" && toParts.length > 1) {
        toParts.pop();
    }

    const fromDirParts = fromParts.slice(0, -1);
    let common = 0;
    while (
        common < fromDirParts.length &&
        common < toParts.length &&
        fromDirParts[common] === toParts[common]
    ) {
        common++;
    }

    const upSteps = fromDirParts.length - common + (isFromInit ? 0 : 1);
    let expr = "script";
    for (let i = 0; i < upSteps; i++) {
        expr += ".Parent";
    }
    for (let i = common; i < toParts.length; i++) {
        const seg = toParts[i];
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(seg)) {
            expr += `.${seg}`;
        } else {
            expr += `["${seg}"]`;
        }
    }
    return expr;
}

function toBarrelDirSpec(spec) {
    const clean = spec.replace(/\/index(?:\.[a-z0-9]+)?$/i, "");
    return clean === "" ? "." : clean;
}

function registerRelativeSpecifierPairs(specMap, fromOld, toOld, fromNew, toNew) {
    const oldSpecWithExt = computeRelativeSpecifier(fromOld, toOld, true);
    const oldSpecNoExt = computeRelativeSpecifier(fromOld, toOld, false);
    const newSpecWithExt = computeRelativeSpecifier(fromNew, toNew, true);
    const newSpecNoExt = computeRelativeSpecifier(fromNew, toNew, false);
    const pairs = [
        [oldSpecWithExt, newSpecWithExt],
        [oldSpecNoExt, newSpecNoExt],
    ];
    if (/\.(?:ts|tsx|mts|cts)$/i.test(toOld) && /\.(?:ts|tsx|mts|cts)$/i.test(toNew)) {
        pairs.push([
            oldSpecWithExt.replace(/\.([mc])?ts(x)?$/i, ".$1js$2"),
            newSpecWithExt.replace(/\.([mc])?ts(x)?$/i, ".$1js$2"),
        ]);
    }
    if (/\/index\.(?:mts|cts|mjs|cjs|tsx?|jsx?)$/i.test(toOld)) {
        const oldBarrel = toBarrelDirSpec(oldSpecNoExt);
        const newBarrel = /\/index\.(?:mts|cts|mjs|cjs|tsx?|jsx?)$/i.test(toNew)
            ? toBarrelDirSpec(newSpecNoExt)
            : newSpecNoExt;
        pairs.push([oldBarrel, newBarrel]);
        if (oldBarrel === ".") {
            pairs.push(["./", newBarrel]);
        } else if (!oldBarrel.endsWith("/")) {
            pairs.push([`${oldBarrel}/`, newBarrel]);
        }
    }
    for (const [oSpec, nSpec] of pairs) {
        if (oSpec && nSpec && oSpec !== nSpec && !specMap.has(oSpec)) {
            specMap.set(oSpec, nSpec);
        }
    }
}

function computePythonRelativeModuleSpec(fromFileRel, toFileRel) {
    const fromParts = toPosix(fromFileRel).split("/");
    const toParts = toPosix(toFileRel).split("/");
    const toLast = toParts[toParts.length - 1].replace(/\.pyi?$/i, "");
    if (toLast === "__init__" && toParts.length > 1) {
        toParts.pop();
    } else {
        toParts[toParts.length - 1] = toLast;
    }
    const fromDirParts = fromParts.slice(0, -1);
    let common = 0;
    while (common < fromDirParts.length && common < toParts.length && fromDirParts[common] === toParts[common]) {
        common += 1;
    }
    const upLevels = fromDirParts.length - common + 1;
    const dots = ".".repeat(upLevels);
    const rem = toParts.slice(common).join(".");
    return `${dots}${rem}`;
}

function registerSelfRelocatedImportMaps(fileRel, effectiveFileRel, ext, allFiles, movedOldSet, specMap, rbxMap, pyModMap) {
    if (fileRel === effectiveFileRel) return;
    for (const otherRel of allFiles) {
        if (movedOldSet.has(otherRel)) continue;
        registerRelativeSpecifierPairs(specMap, fileRel, otherRel, effectiveFileRel, otherRel);
        if (ext === ".luau" || ext === ".lua") {
            const oldRbx = computeRobloxScriptRequire(fileRel, otherRel);
            const newRbx = computeRobloxScriptRequire(effectiveFileRel, otherRel);
            if (oldRbx !== newRbx && !rbxMap.has(oldRbx)) rbxMap.set(oldRbx, newRbx);
        }
        if (ext === ".py" && otherRel.endsWith(".py")) {
            const oldRelMod = computePythonRelativeModuleSpec(fileRel, otherRel);
            const newRelMod = computePythonRelativeModuleSpec(effectiveFileRel, otherRel);
            if (oldRelMod !== newRelMod && !pyModMap.has(oldRelMod)) pyModMap.set(oldRelMod, newRelMod);
        }
    }
}

function registerPartnerMovedImportMaps(fileRel, effectiveFileRel, ext, movePairs, specMap, rbxMap, pyModMap) {
    for (const { oldPath, newPath } of movePairs) {
        if (fileRel === oldPath && effectiveFileRel === newPath) continue;
        registerRelativeSpecifierPairs(specMap, fileRel, oldPath, effectiveFileRel, newPath);
        if (ext === ".py" && oldPath.endsWith(".py")) {
            const stripPy = (p) =>
                p
                    .replace(/\/__init__\.py$/i, "")
                    .replace(/\.py$/i, "")
                    .replace(/\//g, ".");
            const oldMod = stripPy(oldPath);
            const newMod = stripPy(newPath);
            if (oldMod !== newMod && !pyModMap.has(oldMod)) pyModMap.set(oldMod, newMod);
            const oldRelMod = computePythonRelativeModuleSpec(fileRel, oldPath);
            const newRelMod = computePythonRelativeModuleSpec(effectiveFileRel, newPath);
            if (oldRelMod !== newRelMod && !pyModMap.has(oldRelMod)) pyModMap.set(oldRelMod, newRelMod);
        }
        if ((ext === ".luau" || ext === ".lua") && /\.(?:luau|lua)$/i.test(oldPath)) {
            const oldRbx = computeRobloxScriptRequire(fileRel, oldPath);
            const newRbx = computeRobloxScriptRequire(effectiveFileRel, newPath);
            if (oldRbx !== newRbx && !rbxMap.has(oldRbx)) rbxMap.set(oldRbx, newRbx);
        }
    }
}

function splitCodeAndTrailingComment(line, isLuau, isPy) {
    let inQuote = null;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inQuote) {
            if (ch === "\\") { i += 1; continue; }
            if (ch === inQuote) inQuote = null;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
            inQuote = ch;
            continue;
        }
        if (isLuau && ch === "-" && line[i + 1] === "-") return [line.slice(0, i), line.slice(i)];
        if (isPy && ch === "#") return [line.slice(0, i), line.slice(i)];
        if (!isLuau && !isPy && ch === "/" && line[i + 1] === "/") return [line.slice(0, i), line.slice(i)];
    }
    return [line, ""];
}

function isOffsetInsideQuotedString(codeLine, targetOffset) {
    let inQuote = null;
    for (let i = 0; i < targetOffset && i < codeLine.length; i++) {
        const ch = codeLine[i];
        if (inQuote) {
            if (ch === "\\") { i += 1; continue; }
            if (ch === inQuote) inQuote = null;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") inQuote = ch;
    }
    return Boolean(inQuote);
}

function applyMovedImportMapRewrites(raw, fileRel, specMap, rbxMap, pyModMap) {
    if (specMap.size === 0 && rbxMap.size === 0 && pyModMap.size === 0) return raw;
    const ext = extname(fileRel).toLowerCase();
    const isLuau = ext === ".luau" || ext === ".lua";
    const isPy = ext === ".py";
    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    const lines = raw.split(/\r?\n/);
    const stripState = createCodeStripState();

    const specRe =
        specMap.size > 0
            ? /(\b(?:import|export)\s+(?:type\s+)?(?!function\b|async\b|class\b|const\b|let\b|var\b|default\b|interface\b|enum\b)[^;()="'`]*?\bfrom\s+|\bimport\s+|\b(?:import|require)\s*\(\s*)(["'])([^"'\r\n]+)\2/g
            : null;
    const rbxRe =
        rbxMap.size > 0
            ? /\brequire\((script(?:\.[A-Za-z_][A-Za-z0-9_]*|\["[^"]+"\])*)\)/g
            : null;
    let pyRe = null;
    if (pyModMap.size > 0) {
        const escapedKeys = [...pyModMap.keys()]
            .sort((a, b) => b.length - a.length)
            .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        pyRe = new RegExp(`(\\b(?:from|import)\\s+)(${escapedKeys.join("|")})(?=$|[\\s,;:#])`, "g");
    }

    const outLines = lines.map((line) => {
        const wasInMulti = Boolean(
            stripState.blockCommentClose ||
                stripState.longStringClose ||
                stripState.pyTripleQuote ||
                stripState.inJsTemplateText ||
                stripState.luauBacktick,
        );
        stripCodeLineWithState(line, stripState, { relPath: fileRel });
        if (wasInMulti) return line;

        const [codePart, commentPart] = splitCodeAndTrailingComment(line, isLuau, isPy);
        if (!codePart.trim()) return line;
        let nextCode = codePart;

        if (specRe) {
            specRe.lastIndex = 0;
            nextCode = nextCode.replace(specRe, (m, pre, q, spec, offset) =>
                !isOffsetInsideQuotedString(nextCode, offset) && specMap.has(spec)
                    ? `${pre}${q}${specMap.get(spec)}${q}`
                    : m,
            );
        }
        if (rbxRe) {
            rbxRe.lastIndex = 0;
            nextCode = nextCode.replace(rbxRe, (m, expr, offset) =>
                !isOffsetInsideQuotedString(nextCode, offset) && rbxMap.has(expr)
                    ? `require(${rbxMap.get(expr)})`
                    : m,
            );
        }
        if (pyRe) {
            pyRe.lastIndex = 0;
            nextCode = nextCode.replace(pyRe, (m, kw, mod, offset) =>
                !isOffsetInsideQuotedString(nextCode, offset) && pyModMap.has(mod)
                    ? `${kw}${pyModMap.get(mod)}`
                    : m,
            );
        }
        return `${nextCode}${commentPart}`;
    });

    return outLines.join(eol);
}

function rewriteMovedFileImports(raw, fileRel, effectiveFileRel, ext, movePairs, allFiles, movedOldSet) {
    const specMap = new Map();
    const rbxMap = new Map();
    const pyModMap = new Map();
    registerSelfRelocatedImportMaps(fileRel, effectiveFileRel, ext, allFiles, movedOldSet, specMap, rbxMap, pyModMap);
    registerPartnerMovedImportMaps(fileRel, effectiveFileRel, ext, movePairs, specMap, rbxMap, pyModMap);
    return applyMovedImportMapRewrites(raw, fileRel, specMap, rbxMap, pyModMap);
}

function assertRealPathInsideRoot(realRoot, targetReal) {
    const rel = toPosix(relative(realRoot, targetReal));
    if (rel.startsWith("..") || isAbsolute(rel)) {
        throw new Error("moveFileOrDir paths must stay within repository root");
    }
}

function validateAndResolveMovePaths(rootDir, srcArg, dstArg) {
    const absSrc = resolve(rootDir, srcArg);
    let absDst = resolve(rootDir, dstArg);

    if (!existsSync(absSrc)) {
        throw new Error(`Source path does not exist: ${srcArg}`);
    }

    const srcStat = statSync(absSrc);
    if (existsSync(absDst) && statSync(absDst).isDirectory() && absDst !== absSrc) {
        absDst = join(absDst, basename(absSrc));
    }
    if (existsSync(absDst) && absDst !== absSrc) {
        throw new Error(`Destination path already exists: ${toPosix(relative(rootDir, absDst))}`);
    }

    const relSrc = toPosix(relative(rootDir, absSrc));
    const relDst = toPosix(relative(rootDir, absDst));
    if (
        !relSrc ||
        relSrc === "." ||
        relSrc.startsWith("..") ||
        isAbsolute(relSrc) ||
        !relDst ||
        relDst === "." ||
        relDst.startsWith("..") ||
        isAbsolute(relDst)
    ) {
        throw new Error("moveFileOrDir paths must stay within repository root");
    }

    const realRoot = realpathSync(rootDir);
    if (lstatSync(absSrc).isSymbolicLink()) {
        throw new Error("moveFileOrDir refuses to move symlinks");
    }
    assertRealPathInsideRoot(realRoot, realpathSync(dirname(absSrc)));
    assertRealPathInsideRoot(realRoot, realpathSync(absSrc));
    let dstAncestor = existsSync(absDst) ? absDst : dirname(absDst);
    while (!existsSync(dstAncestor)) {
        const parent = dirname(dstAncestor);
        if (parent === dstAncestor) break;
        dstAncestor = parent;
    }
    assertRealPathInsideRoot(realRoot, realpathSync(dstAncestor));
    return { absSrc, absDst, srcStat, relSrc, relDst };
}

function isInsideGitWorktree(absRoot) {
    try {
        const out = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
            cwd: absRoot,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        return out === "true";
    } catch {
        return false;
    }
}

function copyDirRecursive(srcDir, dstDir) {
    mkdirSync(dstDir, { recursive: true });
    for (const ent of readdirSync(srcDir, { withFileTypes: true })) {
        const s = join(srcDir, ent.name);
        const d = join(dstDir, ent.name);
        const st = lstatSync(s);
        if (st.isSymbolicLink()) {
            symlinkSync(readlinkSync(s), d);
        } else if (st.isDirectory()) {
            copyDirRecursive(s, d);
        } else {
            copyFileSync(s, d);
        }
    }
}

function moveFilesystemPath(absSrc, absDst, relSrc, relDst, absRoot, inGitWorktree) {
    mkdirSync(dirname(absDst), { recursive: true });
    if (inGitWorktree) {
        try {
            execFileSync("git", ["mv", relSrc, relDst], {
                cwd: absRoot,
                stdio: ["ignore", "pipe", "pipe"],
            });
            return "git_mv";
        } catch (gitErr) {
            if (!gitErr || typeof gitErr !== "object" || (!("status" in gitErr) && !("code" in gitErr))) {
                throw gitErr;
            }
        }
    }
    try {
        renameSync(absSrc, absDst);
        return "rename";
    } catch (err) {
        if (!err || err.code !== "EXDEV") throw err;
        if (lstatSync(absSrc).isDirectory()) {
            copyDirRecursive(absSrc, absDst);
            rmSync(absSrc, { recursive: true, force: true });
        } else {
            copyFileSync(absSrc, absDst);
            unlinkSync(absSrc);
        }
        return "copy_unlink";
    }
}

function collectCandidateFilesForMoveRewrite(graph, allFiles, movedOldSet) {
    const edges = graph?.edges || [];
    if (edges.length === 0) return allFiles;
    const nodeById = new Map((graph.nodes || []).map((n) => [n.id, n]));
    const candidates = new Set(movedOldSet);
    const movedBarrelDirs = new Set();
    for (const p of movedOldSet) {
        if (/(?:^|\/)(?:index\.[cm]?[jt]sx?|init\.luau?|__init__\.py)$/i.test(p)) {
            movedBarrelDirs.add(posix.dirname(toPosix(p)));
        }
    }
    if (movedBarrelDirs.size > 0) {
        for (const f of allFiles) {
            const fDir = posix.dirname(toPosix(f));
            if (movedBarrelDirs.has(fDir) || movedBarrelDirs.has(posix.dirname(fDir))) {
                candidates.add(f);
            }
        }
    }
    for (const edge of edges) {
        const srcNode = nodeById.get(edge.source);
        const tgtNode = nodeById.get(edge.target);
        const srcPath = srcNode?.path;
        const tgtPath = tgtNode?.path;
        if (!srcPath || !tgtPath) continue;
        if (movedOldSet.has(tgtPath) || movedOldSet.has(srcPath)) {
            candidates.add(srcPath);
        }
    }
    return [...candidates];
}

function writeMovedUpdatesTransactionally(absSrc, absDst, relSrc, relDst, absRoot, inGit, importerUpdates) {
    const moveMethod = moveFilesystemPath(absSrc, absDst, relSrc, relDst, absRoot, inGit);
    const writtenBackups = [];
    let activeTmpPath = null;
    try {
        for (const u of importerUpdates) {
            const targetAbs = join(absRoot, u.effective_file);
            writtenBackups.push({ targetAbs, origContent: u.orig_content });
            activeTmpPath = `${targetAbs}.plexer-mv-${process.pid}-${Date.now()}.tmp`;
            mkdirSync(dirname(targetAbs), { recursive: true });
            writeFileSync(activeTmpPath, u.content, "utf8");
            renameSync(activeTmpPath, targetAbs);
            activeTmpPath = null;
        }
        return moveMethod;
    } catch (err) {
        if (activeTmpPath) tryUnlinkSync(activeTmpPath);
        const rollbackErrors = [];
        // Roll back any rewritten dependent files first, then restore moved source path
        for (let k = writtenBackups.length - 1; k >= 0; k--) {
            const { targetAbs, origContent } = writtenBackups[k];
            tryRestoreBackupFile(targetAbs, origContent, rollbackErrors);
        }
        if (existsSync(absDst) && !existsSync(absSrc)) {
            try {
                moveFilesystemPath(absDst, absSrc, relDst, relSrc, absRoot, moveMethod === "git_mv");
            } catch (rollbackErr) {
                rollbackErrors.push(rollbackErr);
            }
        }
        if (rollbackErrors.length > 0 && err && typeof err === "object") err.rollbackErrors = rollbackErrors;
        throw err;
    }
}

function preflightMoveFileOrDir(absRoot, movePairs, importerUpdates) {
    for (const pair of movePairs || []) {
        if (!pair.oldPath || !pair.newPath || pair.oldPath === pair.newPath) {
            throw new Error(`Move preflight failed: invalid move pair ${pair.oldPath} -> ${pair.newPath}`);
        }
        const dstAbs = join(absRoot, pair.newPath);
        if (existsSync(dstAbs)) {
            throw new Error(`Move preflight failed: destination already exists: ${pair.newPath}`);
        }
    }
    for (const u of importerUpdates) {
        if (hasMergeConflictMarkers(u.orig_content)) {
            throw new Error(`Move preflight failed: unresolved merge conflict markers in ${u.file}`);
        }
        if (/\b(?:from|require)\s*(?:\(\s*)?["']\s*["']/.test(u.content) && !/\b(?:from|require)\s*(?:\(\s*)?["']\s*["']/.test(u.orig_content)) {
            throw new Error(`Move preflight failed: empty import specifier generated in ${u.file}`);
        }
        const beforeErrors = countSyntaxErrorsWithTreeSitter(u.effective_file || u.file, u.orig_content);
        const afterErrors = countSyntaxErrorsWithTreeSitter(u.effective_file || u.file, u.content);
        if (beforeErrors !== null && afterErrors !== null && afterErrors > beforeErrors) {
            throw new Error(
                `Move preflight failed: rewriting imports introduced syntax errors in ${u.file} (${beforeErrors} -> ${afterErrors})`,
            );
        }
    }
}

function collectMovePairsForTarget(graph, relSrc, relDst, isDir) {
    if (!isDir) return [{ oldPath: relSrc, newPath: relDst }];
    const movePairs = [];
    for (const n of graph.nodes) {
        if (n.kind === "file" && (n.path === relSrc || n.path.startsWith(`${relSrc}/`))) {
            movePairs.push({ oldPath: n.path, newPath: `${relDst}${n.path.slice(relSrc.length)}` });
        }
    }
    return movePairs;
}

function collectMovedImporterUpdates(absRoot, candidateFiles, moveMap, movePairs, allFiles, movedOldSet) {
    const realRoot = tryRealpath(absRoot) || absRoot;
    const importerUpdates = [];
    for (const fileRel of candidateFiles) {
        const safeFile = resolveSafeRepoFile(absRoot, realRoot, fileRel, { noSymlinks: true });
        if (!safeFile) continue;
        const effectiveFileRel = moveMap.get(fileRel) || fileRel;
        const raw = readFileSync(safeFile.realFile, "utf8");
        const updated = rewriteMovedFileImports(raw, fileRel, effectiveFileRel, extname(fileRel).toLowerCase(), movePairs, allFiles, movedOldSet);
        if (updated !== raw) {
            importerUpdates.push({ file: fileRel, effective_file: effectiveFileRel, orig_content: raw, content: updated });
        }
    }
    return importerUpdates;
}

/**
 * Move a file or directory (`srcRel` → `dstRel`) and update all import/require statements
 * across the repository (JS/TS, Python, and Luau/Roblox).
 */
export function moveFileOrDir(rootDir, graph, srcArg, dstArg, opts = {}) {
    const dryRun = Boolean(opts.dryRun);
    const { absSrc, absDst, srcStat, relSrc, relDst } = validateAndResolveMovePaths(rootDir, srcArg, dstArg);
    const movePairs = collectMovePairsForTarget(graph, relSrc, relDst, srcStat.isDirectory());
    const moveMap = new Map(movePairs.map((p) => [p.oldPath, p.newPath]));
    const movedOldSet = new Set(moveMap.keys());
    const allFiles = graph.nodes.filter((n) => n.kind === "file").map((n) => n.path);
    const candidateFiles = collectCandidateFilesForMoveRewrite(graph, allFiles, movedOldSet);
    const absRoot = resolve(rootDir);
    const importerUpdates = collectMovedImporterUpdates(absRoot, candidateFiles, moveMap, movePairs, allFiles, movedOldSet);

    preflightMoveFileOrDir(absRoot, movePairs, importerUpdates);

    let remappedIssues = 0;
    let rebuildPromise = null;
    let moveMethod = dryRun ? "dry_run" : null;
    if (!dryRun) {
        moveMethod = writeMovedUpdatesTransactionally(absSrc, absDst, relSrc, relDst, absRoot, isInsideGitWorktree(absRoot), importerUpdates);
        if (opts.state || opts.plan) remappedIssues = remapMovedIssuePaths(opts.state, opts.plan, moveMap).remapped_count;
        const ctxDir = opts.contextDir || contextDirFor(absRoot);
        invalidateGraphCaches(ctxDir);
        if (opts.rebuildGraph !== false) rebuildPromise = buildGraph(absRoot, { contextDir: ctxDir }).catch(() => null);
    }

    const result = {
        dry_run: dryRun, from: relSrc, to: relDst, move_method: moveMethod,
        preflight: { candidates_checked: candidateFiles.length, verified_rewrites: importerUpdates.length },
        files_moved: movePairs.length,
        updated_importers: importerUpdates.map((u) => u.effective_file || u.file),
        remapped_issues: remappedIssues,
    };
    if (rebuildPromise) Object.defineProperty(result, "_rebuildPromise", { value: rebuildPromise, enumerable: false });
    return result;
}
