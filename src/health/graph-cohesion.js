/**
 * Cohesion, cognitive complexity, calibrated monster_functions, signature variance,
 * evolutionary hotspots, Command-Query Separation (`deceptive_queries`), and test topology detectors.
 */
import { basename, extname } from "node:path";
import { analyzeGitHistory } from "../blast/history.js";
import { linkTestsForGraph } from "../graph/test-links.js";
import { spanRange } from "../util/span.js";
import {
    buildGraphCheckTopology,
    extLangFamily,
    extractBalancedSignatureParams,
    getStrippedLinesForFile,
    isLikelyTestSpecFile,
    LIFECYCLE_METHOD_NAMES,
    matchesFileFilter,
    normalizeGraphShape,
    resolveZone,
} from "./graph-topology.js";
import { getCachedFileEntry, setCachedFileEntry, statRepoFileFast } from "./incremental.js";
import { mintIssueId } from "./state.js";
import {
    hasInlineSuppression,
    hasWordToken,
    isSupportOrBenchFile,
    SCORED_ZONES,
    stripCodeStringsAndComments,
} from "./zones.js";

function countDisconnectedFuncComponents(funcIds, outgoingBySource) {
    const adj = new Map();
    for (const id of funcIds) adj.set(id, new Set());
    for (const id of funcIds) {
        for (const tgt of outgoingBySource.get(id) || []) {
            if (funcIds.has(tgt) && tgt !== id) {
                adj.get(id).add(tgt);
                adj.get(tgt).add(id);
            }
        }
    }
    const visited = new Set();
    let components = 0;
    for (const id of funcIds) {
        if (visited.has(id)) continue;
        components += 1;
        const queue = [id];
        visited.add(id);
        while (queue.length > 0) {
            const cur = queue.pop();
            for (const nb of adj.get(cur) || []) {
                if (!visited.has(nb)) {
                    visited.add(nb);
                    queue.push(nb);
                }
            }
        }
    }
    return components;
}

function checkLowCohesionInFile(fNode, fileLoc, funcs, classes, outgoingBySource, potentials, issues) {
    potentials.low_cohesion_files += 1;
    if (fileLoc <= 250 || funcs.length < 6 || classes.length > 0) return;

    const funcIds = new Set(funcs.map((f) => f.id));
    const components = countDisconnectedFuncComponents(funcIds, outgoingBySource);
    if (components >= 4 && components / funcs.length >= 0.65) {
        issues.push({
            id: mintIssueId("low_cohesion_files", fNode.path, "cohesion"),
            detector: "low_cohesion_files",
            category: "cohesion",
            dimension: "file_health",
            tier: "T4",
            confidence: "medium",
            severity: "low",
            file: fNode.path,
            line: 1,
            end_line: fileLoc,
            span: `L1-L${fileLoc}`,
            identifier: basename(fNode.path),
            summary: `Low intra-file cohesion: \`${fNode.path}\` (${fileLoc} LOC, ${funcs.length} functions) splits into ${components} disconnected call-graph components.`,
            suggestion: `Split unrelated function groups in \`${fNode.path}\` into focused domain modules.`,
        });
    }
}

function inspectClassGodObject(fNode, cls, methods, range, lines, issues) {
    const clsLoc = range.end - range.start + 1;
    if ((methods.length <= 15 && clsLoc <= 500) || hasInlineSuppression(lines, range.start, "god_classes")) return;
    issues.push({
        id: mintIssueId("god_classes", fNode.path, cls.name),
        detector: "god_classes",
        category: "cohesion",
        dimension: "file_health",
        tier: "T4",
        confidence: "high",
        severity: "medium",
        file: fNode.path,
        line: range.start,
        end_line: range.end,
        span: cls.span,
        identifier: cls.name,
        summary: `God ${cls.kind} \`${cls.name}\` spans ${clsLoc} LOC with ${methods.length} methods.`,
        suggestion: `Split \`${cls.name}\` along distinct state and responsibility seams.`,
    });
}

function inspectClassDelegationRatio(fNode, cls, methods, range, lines, issues) {
    if (methods.length < 4) return;
    let delegatingCount = 0;
    for (const m of methods) {
        const r = spanRange(m.span);
        if (!r || r.end - r.start + 1 > 6) continue;
        const bodyText = lines.slice(r.start - 1, r.end).join(" ");
        if (/\b(?:return\s+)?(?:this|self)\.[A-Za-z0-9_]+[.:][A-Za-z0-9_]+\(/.test(bodyText)) delegatingCount += 1;
    }
    const ratio = delegatingCount / methods.length;
    if (ratio > 0.5 && delegatingCount >= 3) {
        issues.push({
            id: mintIssueId("delegation_heavy_classes", fNode.path, cls.name),
            detector: "delegation_heavy_classes",
            category: "cohesion",
            dimension: "code_quality",
            tier: "T3",
            confidence: "medium",
            severity: "medium",
            file: fNode.path,
            line: range.start,
            end_line: range.end,
            span: cls.span,
            identifier: cls.name,
            summary: `Middle-man class \`${cls.name}\` forwards ${delegatingCount}/${methods.length} (${Math.round(ratio * 100)}%) of its methods directly to an inner delegate.`,
            suggestion: `Expose the underlying component directly or collapse the forwarding wrapper methods on \`${cls.name}\`.`,
        });
    }
}

function checkClassCohesionInFile(fNode, lines, funcs, classes, potentials, issues) {
    for (const cls of classes) {
        potentials.god_classes += 1;
        potentials.delegation_heavy_classes += 1;
        const range = spanRange(cls.span);
        if (!range) continue;
        const methods = funcs.filter((fn) => {
            const r = spanRange(fn.span);
            return r && r.start >= range.start && r.end <= range.end;
        });
        inspectClassGodObject(fNode, cls, methods, range, lines, issues);
        inspectClassDelegationRatio(fNode, cls, methods, range, lines, issues);
    }
}

function stepPyCognitiveNesting(raw, trimmed, idx, _isContinuationBranch, state) {
    if (!/:\s*$/.test(trimmed) || !/^(?:if|elif|else|for|while|try|except|finally|with|match|case|def|async\s+def)\b/.test(trimmed)) return;
    if (idx > 0) {
        // Push continuation branches (`elif:`, `else:`, `except:`, `finally:`) as well because
        // `scoreCognitiveLine` already popped the preceding `if:`/`try:` at the same indentation.
        const indent = (raw.match(/^\s*/) || [""])[0].length;
        state.pyIndentStack.push(indent);
        if (state.pyIndentStack.length > state.maxNesting) state.maxNesting = state.pyIndentStack.length;
    }
}

const LUAU_INLINE_IF_EXPR_RE =
    /(?:[=(,{[\-+*/%^<>~]|==|~=|<=|>=|\.\.|\b(?:return|and|or|not)\b)\s*if\b(?:(?!\bend\b).)*?\bthen\b(?:(?!\bend\b).)*?\belse\b/g;
const LUAU_MULTILINE_IF_EXPR_OPEN_RE =
    /(?:[=(,{[\-+*/%^<>~]|==|~=|<=|>=|\.\.|\b(?:return|and|or|not)\b)\s*if\b(?:(?!\bend\b).)*?\bthen\b(?!.*\belse\b)/;

function stepLuauCognitiveNesting(trimmed, idx, state) {
    let work = trimmed.replace(LUAU_INLINE_IF_EXPR_RE, " ");
    let exprThenSkipped = 0;
    if (LUAU_MULTILINE_IF_EXPR_OPEN_RE.test(work)) {
        state.luauExprIfDepth = (state.luauExprIfDepth || 0) + 1;
        exprThenSkipped = 1;
    } else if ((state.luauExprIfDepth || 0) > 0 && /^\s*else\b(?!\s*if\b)/.test(work)) {
        state.luauExprIfDepth = Math.max(0, state.luauExprIfDepth - 1);
    }
    const opens =
        Math.max(0, (work.match(/\b(?:then|do|repeat)\b/g) || []).length - exprThenSkipped) +
        (idx > 0 ? (work.match(/\bfunction\b/g) || []).length : 0) -
        (work.match(/\belseif\b/g) || []).length;
    const closes = (work.match(/\b(?:end|until)\b/g) || []).length;
    state.nesting = Math.max(0, state.nesting + opens - closes);
    if (state.nesting > state.maxNesting) state.maxNesting = state.nesting;
}

function popBraceStackControl(state, count) {
    for (let k = 0; k < count; k++) {
        if (state.braceStack.pop() === "control") state.nesting = Math.max(0, state.nesting - 1);
    }
}

function pushBraceStackControl(state, count, isControlLine, isContinuationBranch) {
    const tag = isControlLine || isContinuationBranch ? "control" : "data";
    for (let k = 0; k < count; k++) {
        state.braceStack.push(tag);
        if (tag === "control") {
            state.nesting += 1;
            if (state.nesting > state.maxNesting) state.maxNesting = state.nesting;
        }
    }
}

function stepCognitiveNesting(raw, trimmed, idx, isPy, isLuau, hasControlKeyword, isContinuationBranch, state) {
    if (isPy) { stepPyCognitiveNesting(raw, trimmed, idx, isContinuationBranch, state); return; }
    if (isLuau) { stepLuauCognitiveNesting(trimmed, idx, state); return; }
    const isControlHeader = idx > 0 && (hasControlKeyword || /\bdo\b/.test(trimmed));
    const opens = (trimmed.match(/\{/g) || []).length;
    let closes = (trimmed.match(/\}/g) || []).length;
    if (idx === 0) {
        if (opens > closes) state.braceStack.push("root");
        return;
    }
    if (isControlHeader && opens === 0 && !/;\s*$/.test(trimmed)) state.pendingControl = true;
    if (trimmed.startsWith("}") && closes > 0) {
        popBraceStackControl(state, 1);
        closes -= 1;
    }
    const netDelta = opens - closes;
    if (netDelta > 0) {
        const isControlLine = isControlHeader || (state.pendingControl && /\)\s*\{/.test(trimmed));
        state.pendingControl = false;
        pushBraceStackControl(state, netDelta, isControlLine, isContinuationBranch);
    } else if (netDelta < 0) {
        state.pendingControl = false;
        popBraceStackControl(state, -netDelta);
    } else if (/;\s*$/.test(trimmed)) {
        state.pendingControl = false;
    }
}

function buildRecursiveCallRegex(fnName) {
    const safeName = typeof fnName === "string" ? fnName : "";
    const shortName = safeName.includes(".") ? safeName.split(".").pop() : safeName;
    if (!shortName || shortName.length < 2) return { shortName, callRe: null };
    return {
        shortName,
        callRe: new RegExp(`(?<![A-Za-z0-9_$])${shortName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\(`),
    };
}

function countBooleanOperatorTransitions(trimmed, isLuau, isPy) {
    const boolOps = isLuau || isPy ? trimmed.match(/\b(?:and|or)\b/g) || [] : trimmed.match(/&&|\|\|/g) || [];
    let delta = 0;
    let prevOp = null;
    for (const op of boolOps) {
        if (op !== prevOp) {
            delta += 1;
            prevOp = op;
        }
    }
    return delta;
}

function scoreCognitiveLine(raw, idx, isPy, isLuau, shortName, callRe, state) {
    const trimmed = stripCodeStringsAndComments(raw, isLuau, isPy).trim();
    if (!trimmed) return 0;
    if (isPy) {
        const indent = (raw.match(/^\s*/) || [""])[0].length;
        while (state.pyIndentStack.length > 0 && indent <= state.pyIndentStack[state.pyIndentStack.length - 1]) {
            state.pyIndentStack.pop();
        }
        state.nesting = state.pyIndentStack.length;
    }
    let delta = 0;
    const isContinuationBranch = /^(?:\}?\s*else\s+if\b|elseif\b|elif\b|\}?\s*else\b)/.test(trimmed);
    const hasControlKeyword = !isContinuationBranch && /\b(?:if|for|while|switch|match|catch|except)\b/.test(trimmed) && !(idx === 0 && /\bfunction\b|\bdef\b/.test(trimmed));
    if (isContinuationBranch) delta += 1;
    else if (hasControlKeyword) delta += 1 + state.nesting;
    if (/\?[^?.:]/.test(trimmed) && trimmed.includes(":")) delta += 1 + state.nesting;
    delta += countBooleanOperatorTransitions(trimmed, isLuau, isPy);
    if (/\b(?:break|continue)\s+[A-Za-z_][A-Za-z0-9_]*\b/.test(trimmed)) delta += 1;
    if (idx > 0 && callRe && hasWordToken(trimmed, shortName) && callRe.test(trimmed)) delta += 1;
    stepCognitiveNesting(raw, trimmed, idx, isPy, isLuau, hasControlKeyword, isContinuationBranch, state);
    return delta;
}

/**
 * Sonar-style Cognitive Complexity estimator over a function's source lines.
 */
export function computeCognitiveComplexity(fnLines, ext = ".js", fnName = "", returnDetail = false) {
    const isLuau = ext === ".luau" || ext === ".lua";
    const isPy = ext === ".py";
    const { shortName, callRe } = buildRecursiveCallRegex(fnName);
    let score = 0;
    const state = { nesting: 0, maxNesting: 0, pyIndentStack: [], braceStack: [], luauExprIfDepth: 0 };
    for (let idx = 0; idx < fnLines.length; idx++) {
        score += scoreCognitiveLine(fnLines[idx] || "", idx, isPy, isLuau, shortName, callRe, state);
    }
    return returnDetail ? { score, maxNesting: state.maxNesting } : score;
}

function countEffectiveCodeLoc(fnLines, isLuau, isPy) {
    let codeLoc = 0;
    for (let i = 0; i < fnLines.length; i++) {
        const cleaned = stripCodeStringsAndComments(fnLines[i] || "", isLuau, isPy).trim();
        if (cleaned) codeLoc += 1;
    }
    return codeLoc;
}

function analyzeFunctionMonsterHealth(fn, fNode, lines, ext, potentials, issues, excludedLines = null) {
    if (fn.aliasOf) return null;
    const range = spanRange(fn.span);
    if (!range) return null;
    const isLuau = ext === ".luau" || ext === ".lua";
    const isPy = ext === ".py";
    const fnLines = excludedLines
        ? collectNonNestedFunctionLines(lines, range, excludedLines)
        : lines.slice(range.start - 1, range.end);
    const loc = fnLines.length;
    const codeLoc = countEffectiveCodeLoc(fnLines, isLuau, isPy);
    // Count non-trivial functions (>= 15 LOC) in the denominator.
    if (loc >= 15) potentials.monster_functions += 1;

    const { score: cognitive, maxNesting } = computeCognitiveComplexity(fnLines, ext, fn.name, true);
    const hasLoop = /\b(?:for|while)\b/.test(fnLines.join("\n"));

    // Calibrated thresholds: measure effective code lines (`codeLoc`) so JSDoc/blank spacing
    // doesn't penalize readable functions, and allow flat low-complexity dispatch/option tables
    // up to 185 code lines when cognitive <= 12 and nesting <= 2.
    const isLowComplexityDispatcher = cognitive <= 12 && maxNesting <= 2;
    const exceedsLoc = isLowComplexityDispatcher ? codeLoc > 185 : (codeLoc > 140 || (loc > 150 && codeLoc > 115));
    const isMonster = exceedsLoc || cognitive >= 25 || (cognitive >= 22 && maxNesting >= 6 && hasLoop);

    if (isMonster && !hasInlineSuppression(lines, range.start, "monster_functions")) {
        issues.push({
            id: mintIssueId("monster_functions", fNode.path, fn.name),
            detector: "monster_functions",
            category: "cohesion",
            dimension: "file_health",
            tier: "T3",
            confidence: "high",
            severity: codeLoc > 180 || cognitive >= 40 ? "high" : "medium",
            file: fNode.path,
            line: range.start,
            end_line: range.end,
            span: fn.span,
            identifier: fn.name,
            loc,
            code_loc: codeLoc,
            cognitive_complexity: cognitive,
            detail: { loc, code_loc: codeLoc, cognitive_complexity: cognitive, max_nesting: maxNesting },
            summary: `Monster ${fn.kind} \`${fn.name}\` spans ${loc} LOC (${codeLoc} code LOC) with cognitive complexity ${cognitive} (${fNode.path}:${fn.span}).`,
            suggestion: `Decompose \`${fn.name}\` into smaller single-responsibility helpers with early guard clauses to reduce nesting and branching.`,
        });
    }
    return { loc, codeLoc, cognitive, maxNesting };
}

function collectNonNestedFunctionLines(lines, range, excludedLines) {
    const out = [];
    for (let ln = range.start; ln <= range.end; ln++) {
        if (!excludedLines.has(ln)) out.push(lines[ln - 1] ?? "");
    }
    return out;
}

function buildNestedLineSetForFunc(targetEntry, allEntries) {
    let excluded = null;
    const { start, end } = targetEntry.range;
    for (const other of allEntries) {
        if (other === targetEntry) continue;
        const oStart = other.range.start;
        const oEnd = other.range.end;
        if (oStart >= start && oEnd <= end && (oStart > start || oEnd < end)) {
            if (!excluded) excluded = new Set();
            const fromLine = Math.max(start + 1, oStart);
            for (let ln = fromLine; ln <= oEnd; ln++) excluded.add(ln);
        }
    }
    return excluded;
}

function summarizeFileFunctionComplexity(fNode, lines, ext, funcs, potentials, issues) {
    const entries = [];
    for (const fn of funcs) {
        if (fn.aliasOf) continue;
        const range = spanRange(fn.span);
        if (range) entries.push({ fn, range });
    }
    let max = 0;
    let sum = 0;
    let maxNesting = 0;
    let maxFnLoc = 0;
    for (const entry of entries) {
        const excludedLines = entries.length > 1 ? buildNestedLineSetForFunc(entry, entries) : null;
        const res = analyzeFunctionMonsterHealth(entry.fn, fNode, lines, ext, potentials, issues, excludedLines);
        if (!res) continue;
        if (res.loc > maxFnLoc) maxFnLoc = res.loc;
        if (res.cognitive > max) max = res.cognitive;
        if (res.maxNesting > maxNesting) maxNesting = res.maxNesting;
        sum += res.cognitive;
    }
    return { max, sum, maxNesting, maxFnLoc, loc: lines.length };
}

function applyCachedCohesionEntry(fNode, cached, ctx, potentials, issues) {
    if (ctx.fileComplexity && cached.summary) {
        ctx.fileComplexity.set(fNode.path, cached.summary);
    }
    for (const [k, v] of Object.entries(cached.potentials || {})) {
        potentials[k] = (potentials[k] || 0) + v;
    }
    issues.push(...(cached.issues || []));
    const fileLoc = Number(cached.summary?.loc ?? fNode.lineCount ?? 0);
    const fileSymbols = ctx.symbolsByFile.get(fNode.path) || [];
    const funcs = fileSymbols.filter((s) => s.kind === "function" || s.kind === "method");
    const classes = fileSymbols.filter((s) => s.kind === "class" || s.kind === "struct");
    checkLowCohesionInFile(fNode, fileLoc, funcs, classes, ctx.outgoingBySource, potentials, issues);
}

function scanUncachedCohesionFile(fNode, readLines, ctx, scanCache, fileStat, canCacheCohesion, potentials, issues) {
    const lines = readLines(fNode.path) || [];
    const ext = extname(fNode.path).toLowerCase();
    const fileSymbols = ctx.symbolsByFile.get(fNode.path) || [];
    const funcs = fileSymbols.filter((s) => s.kind === "function" || s.kind === "method");
    const classes = fileSymbols.filter((s) => s.kind === "class" || s.kind === "struct");

    const localIssues = [];
    const localPots = { monster_functions: 0, god_classes: 0, delegation_heavy_classes: 0 };
    const summary = summarizeFileFunctionComplexity(fNode, lines, ext, funcs, localPots, localIssues);
    if (ctx.fileComplexity) ctx.fileComplexity.set(fNode.path, summary);
    checkClassCohesionInFile(fNode, lines, funcs, classes, localPots, localIssues);

    for (const [k, v] of Object.entries(localPots)) potentials[k] = (potentials[k] || 0) + v;
    issues.push(...localIssues);
    if (canCacheCohesion) {
        setCachedFileEntry(scanCache, fNode.path, "cohesion", fNode.body_hash, fileStat, {
            summary, potentials: localPots, issues: localIssues,
        });
    }
    checkLowCohesionInFile(fNode, lines.length, funcs, classes, ctx.outgoingBySource, potentials, issues);
}

export function scanMonsterAndClassCohesionIssues(ctx, readLines, zoneMap, ignoreRules, potentials, issues, opts = {}) {
    const scanCache = opts.scanCache || null;
    const rootDir = opts.rootDir || null;
    const canCacheCohesion = Boolean(scanCache && !opts.detectorFilter);

    for (const fNode of ctx.fileNodes) {
        const zone = zoneMap.get(fNode.path) || "production";
        if (!SCORED_ZONES.has(zone) || ignoreRules.isIgnored(fNode.path, "cohesion")) continue;

        const fileStat = canCacheCohesion ? statRepoFileFast(rootDir, fNode.path) : null;
        const cached = canCacheCohesion ? getCachedFileEntry(scanCache, fNode.path, "cohesion", fNode.body_hash, fileStat) : null;
        if (cached) {
            applyCachedCohesionEntry(fNode, cached, ctx, potentials, issues);
        } else {
            scanUncachedCohesionFile(fNode, readLines, ctx, scanCache, fileStat, canCacheCohesion, potentials, issues);
        }
    }
}

function splitParamsTopLevel(paramStr) {
    const out = [];
    let cur = "";
    let depth = 0;
    for (let i = 0; i < paramStr.length; i++) {
        const ch = paramStr[i];
        if (ch === "(" || ch === "<" || ch === "[" || ch === "{") depth += 1;
        else if (ch === ")" || ch === ">" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
        else if (ch === "," && depth === 0) {
            out.push(cur);
            cur = "";
            continue;
        }
        cur += ch;
    }
    if (cur.trim()) out.push(cur);
    return out;
}

function normalizeParamName(rawParam) {
    let p = rawParam.trim();
    if (!p) return "";
    let depth = 0;
    let cutIdx = -1;
    for (let i = 0; i < p.length; i++) {
        const ch = p[i];
        if (ch === "(" || ch === "<" || ch === "[" || ch === "{") depth += 1;
        else if (ch === ")" || ch === ">" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
        else if ((ch === ":" || ch === "=") && depth === 0) { cutIdx = i; break; }
    }
    if (cutIdx !== -1) p = p.slice(0, cutIdx).trim();
    return p.replace(/^\.\.\./, "").replace(/\?$/, "").trim();
}

const COMMON_LOCAL_HELPER_NAMES = new Set([
    "get", "post", "put", "delete", "patch", "handle", "run", "configure", "new",
    "helper", "parse", "format", "render", "validate", "norm", "normalize",
    "visit", "walk", "check", "cmp", "compare", "sort", "filter", "map",
    "reduce", "clone", "merge", "toPosix", "resolveZone",
]);

function recordExportedFnSignature(sym, fNode, lines, fnsByName) {
    if (sym.aliasOf || sym.kind !== "function" || !sym.exported) return false;
    const name = sym.name;
    if (!name || name.startsWith("_") || name.toLowerCase().startsWith("test")) return false;
    if (LIFECYCLE_METHOD_NAMES.has(name.toLowerCase())) return false;
    if (COMMON_LOCAL_HELPER_NAMES.has(name) || COMMON_LOCAL_HELPER_NAMES.has(name.toLowerCase())) return false;
    const range = spanRange(sym.span);
    const rawInner = extractBalancedSignatureParams(lines, range ? range.start : 0, sym.signature || "");
    if (rawInner === null) return false;
    const rawParams = splitParamsTopLevel(rawInner)
        .map(normalizeParamName)
        .filter((p) => p && p !== "self" && p !== "cls" && p !== "this");
    const langKey = `${extLangFamily(fNode.path)}::${name}`;
    let group = fnsByName.get(langKey);
    if (!group) {
        group = [];
        fnsByName.set(langKey, group);
    }
    group.push({
        file: fNode.path,
        line: range ? range.start : 1,
        span: sym.span || "L1-L1",
        exported: Boolean(sym.exported),
        params: rawParams,
        sigKey: `${rawParams.length}:${rawParams.join(",")}`,
    });
    return true;
}

export function checkSignatureVarianceIssues(ctx, readLines, zoneMap, ignoreRules, potentials, issues) {
    const { symbolsByFile, fileNodes } = ctx;
    const fnsByName = new Map();
    let totalFnsChecked = 0;
    for (const fNode of fileNodes) {
        const zone = zoneMap.get(fNode.path) || "production";
        if (!SCORED_ZONES.has(zone) || ignoreRules.isIgnored(fNode.path, "cohesion")) continue;
        const lines = readLines(fNode.path) || [];
        for (const sym of symbolsByFile.get(fNode.path) || []) {
            if (recordExportedFnSignature(sym, fNode, lines, fnsByName)) totalFnsChecked += 1;
        }
    }
    potentials.signature_variance = Math.max(1, totalFnsChecked);

    for (const [groupKey, entries] of fnsByName.entries()) {
        const sepIdx = groupKey.indexOf("::");
        const fnName = sepIdx !== -1 ? groupKey.slice(sepIdx + 2) : groupKey;
        const distinctFiles = new Set(entries.map((e) => e.file));
        const distinctSigs = new Set(entries.map((e) => e.sigKey));
        if (distinctFiles.size < 3 || distinctSigs.size < 2) continue;
        const primary = entries[0];
        const variantDesc = entries.slice(0, 4).map((e) => `${e.file}:L${e.line}(${e.params.join(", ")})`).join("; ");
        issues.push({
            id: mintIssueId("signature_variance", primary.file, fnName),
            detector: "signature_variance",
            category: "cohesion",
            dimension: "code_quality",
            tier: "T3",
            confidence: "medium",
            severity: "low",
            file: primary.file,
            line: primary.line,
            end_line: primary.line,
            span: primary.span,
            identifier: fnName,
            variants: entries,
            summary: `Function \`${fnName}\` is defined across ${distinctFiles.size} files with ${distinctSigs.size} different parameter signatures (${variantDesc}).`,
            suggestion: `Unify \`${fnName}\` onto a consistent parameter contract or rename divergent helpers to reflect their distinct roles.`,
        });
    }
}

function buildHotspotIssueForFile(fNode, fileStats, totalRepoCommits, ctx, readLines) {
    const st = fileStats[fNode.path];
    if (!st) return null;
    const commits = Number(st.commits || 0);
    const churnScore = Number(st.churnScore || 0);
    const commitShare = commits / totalRepoCommits;
    if (commits < 4 || churnScore < 2.0 || (commits < 12 && commitShare < 0.25)) return null;
    const lines = readLines(fNode.path) || [];
    const comp = ctx.fileComplexity.get(fNode.path) || { max: 0, sum: 0, maxNesting: 0, maxFnLoc: 0, loc: lines.length };
    if (comp.max < 25 || (comp.maxNesting < 6 && comp.maxFnLoc <= 100)) return null;
    const inDegree = (ctx.fileImportIn.get(fNode.path) || new Set()).size;
    const riskScore = churnScore * Math.log2(1 + comp.max + comp.sum * 0.25) * Math.log2(2 + inDegree);
    if (riskScore < 16 || hasInlineSuppression(lines, 1, "hotspots")) return null;
    return {
        id: mintIssueId("hotspots", fNode.path, "churn_complexity_hotspot"),
        detector: "hotspots",
        category: "cohesion",
        dimension: "file_health",
        tier: "T2",
        confidence: "high",
        severity: riskScore >= 32 || comp.max >= 35 ? "high" : "medium",
        file: fNode.path,
        line: 1,
        end_line: Math.max(1, lines.length),
        span: `L1-L${Math.max(1, lines.length)}`,
        identifier: basename(fNode.path),
        detail: {
            commits,
            churn_score: churnScore,
            max_cognitive_complexity: comp.max,
            total_cognitive_complexity: comp.sum,
            in_degree: inDegree,
            risk_score: Number(riskScore.toFixed(1)),
        },
        summary: `Evolutionary hotspot: \`${fNode.path}\` combines high git churn (${commits} commits, churn=${churnScore.toFixed(1)}) with cognitive complexity (max=${comp.max}, total=${comp.sum}) and fan-in (${inDegree} dependents; risk=${riskScore.toFixed(1)}).`,
        suggestion: `Decompose complex functions in \`${fNode.path}\` and isolate volatile logic from high-fan-in contracts.`,
    };
}

export function checkHotspotIssues(graph, ctx, readLines, zoneMap, ignoreRules, config, opts, potentials, issues) {
    const history =
        opts?.gitHistory ||
        config?.gitHistory ||
        (opts?.rootDir ? analyzeGitHistory(opts.rootDir, opts.contextDir || null) : null);
    const fileStats = history?.files;
    if (!fileStats || typeof fileStats !== "object") return;
    const totalRepoCommits = Math.max(1, Number(history.totalCommits ?? history.commitsScanned ?? 1));
    for (const fNode of ctx.fileNodes) {
        const zone = zoneMap.get(fNode.path) || "production";
        if (!SCORED_ZONES.has(zone)) continue;
        if (ignoreRules.isIgnored(fNode.path, "cohesion") || ignoreRules.isIgnored(fNode.path, "hotspots")) continue;
        potentials.hotspots += 1;
        const issue = buildHotspotIssueForFile(fNode, fileStats, totalRepoCommits, ctx, readLines);
        if (issue) issues.push(issue);
    }
}

const QUERY_FN_PREFIX_RE = /^(?:get|is|has|can|should|check|validate|find|compute)[A-Z_]/;
const LAZY_INIT_QUERY_RE = /^getOr(?:Create|Init|Make|Load|Add|Fetch|Build|Register)(?=[A-Z_]|$)/;
const MUTATION_CALLEE_RE =
    /^(?:set|save|write|delete|remove|destroy|insert|update|drop|exec|execute|mutate|clear|reset|emit|publish|dispatch|send|post|put|patch|unlink|mkdir|rmdir|rename)(?:[A-Z]|_)|^(?:writeFileSync|unlinkSync|rmSync|mkdirSync|renameSync|appendFileSync)$/;
const PURE_TRANSFORM_CALLEE_RE =
    /^(?:remove(?:Prefix|Suffix|Quotes|Duplicates|Whitespace|Comments|Leading|Trailing)|setDefault|resetCursor|setCached[A-Z]|cache[A-Z])/i;
const DIRECT_MUTATION_BODY_RE =
    /\b(?:writeFileSync|unlinkSync|rmSync|renameSync|appendFileSync)\s*\(|:(?:SetAsync|UpdateAsync|RemoveAsync|IncrementAsync|FireServer|FireClient|FireAllClients|Destroy)\s*\(|\b(?:axios|http)\.(?:post|put|delete|patch)\s*\(/;

const AMBIGUOUS_LOCAL_ACCUMULATOR_RE = /^(?:set|update|clear|reset|remove|mutate)(?:[A-Z]|_)/;
const EXTERNAL_SIDE_EFFECT_HINT_RE =
    /\b(?:writeFileSync|unlinkSync|rmSync|mkdirSync|renameSync|appendFileSync|localStorage|sessionStorage|document\.|window\.|process\.env|fetch\s*\(|axios|http\.|fs\.|db\.|sql|query\s*\(|exec(?:Sync)?\s*\(|spawn(?:Sync)?\s*\()|:(?:SetAsync|UpdateAsync|RemoveAsync|IncrementAsync|FireServer|FireClient|FireAllClients|Destroy)\s*\(/;

function isPureLocalAccumulatorHelper(sym, tgt, lines, isLuau, isPy) {
    if (!tgt || tgt.exported || tgt.path !== sym.path) return false;
    const tgtShort = (tgt.name || "").includes(".") ? tgt.name.split(".").pop() : tgt.name || "";
    if (!AMBIGUOUS_LOCAL_ACCUMULATOR_RE.test(tgtShort)) return false;
    const tgtRange = spanRange(tgt.span);
    if (!tgtRange || !lines || tgtRange.end - tgtRange.start > 40) return false;
    const body = lines
        .slice(tgtRange.start - 1, tgtRange.end)
        .map((l) => stripCodeStringsAndComments(l, isLuau, isPy))
        .join("\n");
    return !EXTERNAL_SIDE_EFFECT_HINT_RE.test(body);
}

function collectSymMutatingCallees(sym, outgoingBySource, nodeById, lines, isLuau, isPy) {
    const mutatingCallees = [];
    for (const targetId of outgoingBySource.get(sym.id) || []) {
        if (targetId === sym.id) continue;
        const tgt = nodeById.get(targetId);
        if (!tgt) continue;
        const tgtShort = (tgt.name || "").includes(".") ? tgt.name.split(".").pop() : tgt.name || "";
        if (!MUTATION_CALLEE_RE.test(tgtShort) || PURE_TRANSFORM_CALLEE_RE.test(tgtShort)) continue;
        if (isPureLocalAccumulatorHelper(sym, tgt, lines, isLuau, isPy)) continue;
        mutatingCallees.push(tgt.name);
    }
    return mutatingCallees;
}

function scanDirectBodyMutationEffect(lines, range, isLuau, isPy) {
    const localBindings = new Set();
    const bodySlice = lines.slice(range.start - 1, range.end);
    for (const rawLine of bodySlice) {
        let code = stripCodeStringsAndComments(rawLine, isLuau, isPy);
        const declRe = /\b(?:local|const|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=/g;
        let dm;
        while ((dm = declRe.exec(code)) !== null) localBindings.add(dm[1]);
        if (localBindings.size > 0) {
            code = code.replace(/\b([A-Za-z_][A-Za-z0-9_]*)\s*:\s*Destroy\s*\(/g, (full, recv) =>
                localBindings.has(recv) ? "" : full,
            );
        }
        const m = DIRECT_MUTATION_BODY_RE.exec(code);
        if (m) return m[0].replace(/\s*\($/, "");
    }
    return null;
}

function checkDeceptiveQueriesInFile(fNode, lines, fileSymbols, outgoingBySource, nodeById, potentials, issues) {
    const ext = extname(fNode.path).toLowerCase();
    const isLuau = ext === ".luau" || ext === ".lua";
    const isPy = ext === ".py";
    for (const sym of fileSymbols) {
        if (sym.kind !== "function" && sym.kind !== "method") continue;
        const shortName = sym.name.includes(".") ? sym.name.split(".").pop() : sym.name;
        if (!QUERY_FN_PREFIX_RE.test(shortName) || LAZY_INIT_QUERY_RE.test(shortName)) continue;
        const range = spanRange(sym.span);
        if (!range || hasInlineSuppression(lines, range.start, "deceptive_queries")) continue;
        potentials.deceptive_queries += 1;
        const mutatingCallees = collectSymMutatingCallees(sym, outgoingBySource, nodeById, lines, isLuau, isPy);
        const directSideEffect = mutatingCallees.length === 0 ? scanDirectBodyMutationEffect(lines, range, isLuau, isPy) : null;
        if (mutatingCallees.length === 0 && !directSideEffect) continue;
        const evidenceDesc = mutatingCallees.length > 0
            ? `calls mutating symbol(s) \`${mutatingCallees.slice(0, 3).join("`, `")}\``
            : `performs side-effecting call \`${directSideEffect}\``;
        issues.push({
            id: mintIssueId("deceptive_queries", fNode.path, sym.name),
            detector: "deceptive_queries",
            category: "traps",
            dimension: "code_quality",
            tier: "T3",
            confidence: "high",
            severity: "medium",
            file: fNode.path,
            line: range.start,
            end_line: range.end,
            span: sym.span,
            identifier: sym.name,
            detail: { mutating_callees: mutatingCallees, direct_side_effect: directSideEffect },
            summary: `Command-Query Separation violation: query-named ${sym.kind} \`${sym.name}\` ${evidenceDesc}.`,
            suggestion: `Rename \`${sym.name}\` to reflect its side effect or separate the state mutation/IO from the read query.`,
        });
    }
}

export function checkDeceptiveQueryIssues(ctx, readLines, zoneMap, ignoreRules, potentials, issues) {
    const { nodeById, symbolsByFile, outgoingBySource } = ctx;
    for (const fNode of ctx.fileNodes) {
        const zone = zoneMap.get(fNode.path) || "production";
        if (!SCORED_ZONES.has(zone)) continue;
        if (ignoreRules.isIgnored(fNode.path, "traps") || ignoreRules.isIgnored(fNode.path, "deceptive_queries")) continue;
        const lines = readLines(fNode.path) || [];
        checkDeceptiveQueriesInFile(fNode, lines, symbolsByFile.get(fNode.path) || [], outgoingBySource, nodeById, potentials, issues);
    }
}

function collectUniqueFileImporters(fNode, symbolsByFile, fileImportIn, incomingByTarget, nodeById) {
    const importers = new Set(fileImportIn.get(fNode.path) || []);
    for (const sym of symbolsByFile.get(fNode.path) || []) {
        for (const callerId of incomingByTarget.get(sym.id) || []) {
            const callerNode = nodeById.get(callerId);
            if (callerNode && callerNode.path !== fNode.path) importers.add(callerNode.path);
        }
    }
    return [...importers];
}

/**
 * Detect high-fan-in production hubs that lack covering tests.
 */
export function detectUntestedHubs(rawGraph, zoneMap = null, config = null, fileFilter = null, ctx = null, ignoreRules = null, potentials = null) {
    const graph = normalizeGraphShape(rawGraph);
    const topo = ctx || buildGraphCheckTopology(graph);
    const { nodeById, symbolsByFile, fileNodes, incomingByTarget, fileImportIn } = topo;
    const testLinks = linkTestsForGraph(graph);
    const minProdImporters = Number(config?.untested_hub_threshold ?? config?.min_hub_importers ?? 6);
    const found = [];

    for (const fNode of fileNodes) {
        if (resolveZone(zoneMap, fNode.path) !== "production") continue;
        if (ignoreRules && ignoreRules.isIgnored(fNode.path, "tests")) continue;
        if (!matchesFileFilter(fileFilter, fNode.path)) continue;

        if (potentials) potentials.untested_hubs += 1;
        const uniqueImporters = collectUniqueFileImporters(fNode, symbolsByFile, fileImportIn, incomingByTarget, nodeById);
        const prodImporters = uniqueImporters.filter((p) => resolveZone(zoneMap, p) === "production");
        const testImporters = uniqueImporters.filter((p) => resolveZone(zoneMap, p) === "test");
        const linkedTests = testLinks.testsForFile(fNode.path);

        if (prodImporters.length >= minProdImporters && testImporters.length === 0 && linkedTests.length === 0) {
            found.push({
                id: mintIssueId("untested_hubs", fNode.path, "untested_hub"),
                detector: "untested_hubs",
                category: "tests",
                dimension: "test_health",
                tier: "T3",
                confidence: "medium",
                severity: prodImporters.length >= 10 ? "high" : "medium",
                file: fNode.path,
                line: 1,
                end_line: 1,
                span: "L1-L1",
                identifier: basename(fNode.path),
                summary: `High-fan-in production hub \`${fNode.path}\` (${prodImporters.length} production dependents) has 0 direct test callers, module imports, or companion test files.`,
                suggestion: `Add unit tests covering the core contracts and edge cases of \`${fNode.path}\`.`,
            });
        }
    }
    return found;
}

const TEST_IMPORT_LINE_RE =
    /^\s*(?:import\b|from\s+\S+\s+import\b|local\s+[A-Za-z_][A-Za-z0-9_]*\s*=\s*require\s*\(|const\s+[^=]+=\s*require\s*\(|use\s+[A-Za-z0-9_:]+)/;

export function checkTestHealthIssues(graph, ctx, readLines, zoneMap, ignoreRules, config, potentials, issues, repoState = null) {
    const { fileNodes } = ctx;
    const testFiles = fileNodes.filter((f) => resolveZone(zoneMap, f.path) === "test" && !isSupportOrBenchFile(f.path));
    if (testFiles.length > 0) {
        issues.push(...detectUntestedHubs(graph, zoneMap, config, null, ctx, ignoreRules, potentials));
    }

    const ASSERT_RE =
        /\b(assert|expect|should|check|verify|require\.|assert\.|assertEqual|assertNotEqual|assert_eq|assert_ne|assertThrows|toBe|toEqual|toThrow|toMatch|rejects|resolves|ok\s*\(|equal\s*\(|deepEqual\s*\(|throws\s*\(|t\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow))\b/i;
    for (const tNode of testFiles) {
        if (ignoreRules.isIgnored(tNode.path, "tests")) continue;
        if (!isLikelyTestSpecFile(tNode.path)) continue;
        potentials.hollow_tests += 1;
        const lines = readLines(tNode.path) || [];
        if (lines.length < 5) continue;
        const strippedLines = getStrippedLinesForFile(tNode.path, readLines, repoState);
        const hasAssertion = strippedLines.some((codeLine) => {
            const trimmed = (codeLine || "").trim();
            if (!trimmed || TEST_IMPORT_LINE_RE.test(trimmed)) return false;
            return ASSERT_RE.test(trimmed);
        });
        if (!hasAssertion && !hasInlineSuppression(lines, 1, "hollow_tests")) {
            issues.push({
                id: mintIssueId("hollow_tests", tNode.path, "hollow_test"),
                detector: "hollow_tests",
                category: "tests",
                dimension: "test_health",
                tier: "T2",
                confidence: "high",
                severity: "medium",
                file: tNode.path,
                line: 1,
                end_line: lines.length,
                span: `L1-L${lines.length}`,
                identifier: basename(tNode.path),
                summary: `Test file \`${tNode.path}\` (${lines.length} LOC) contains 0 assertions (\`assert\`, \`expect\`, \`toBe\`, etc.).`,
                suggestion: `Add behavioral assertions to \`${tNode.path}\` or move it to a fixtures/helpers directory if it is not a test spec.`,
            });
        }
    }
}
