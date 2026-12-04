/**
 * Deterministic source, AST, type, catch, slop, security, and first-class Luau/Roblox
 * detectors for `plexer health`.
 */
import { SCORED_ZONES, stripCodeLines } from "./zones.js";
import { getCachedFileEntry, setCachedFileEntry, statRepoFileFast } from "./incremental.js";
import {
    buildSourceCheckFlags,
    buildSourceCheckGraphIndices,
    checkSilentCatchesOnLine,
    checkSlopAndTypeBypassesOnLine,
    checkStaleDeprecationsInFile,
    fillZeroSourcePotentials,
    isLuauFile,
    makeSourceTracker,
    matchesSourceFileFilter,
    recordSourceCheckPotentials,
} from "./source-helpers.js";
import {
    checkFunctionScopedTrapsAndDictKeys,
    checkLanguageTrapsOnLine,
    checkLuauAndPySymbolTraps,
    checkLuauSecurityAndTrapsOnLine,
    checkUniversalSecurityRulesOnLine,
    collectShadowedLuauSchedulerNames,
    stepLuauFnBlockStack,
    stripLuauLongBracketsOnLine,
} from "./source-traps.js";
import {
    buildConsolidatedEnumBypassIssues,
    checkReactiveSmellsInFile,
    checkUnusedImportsInFile,
    collectEnumBypassHitsInFile,
    countIdentifierUsesOutsideLine,
    findUnusedImportEditOnLine,
    recordEnumBypassHit,
} from "./source-imports.js";

export { countIdentifierUsesOutsideLine, findUnusedImportEditOnLine };

function createZeroSourcePotentials() {
    return {
        unused_imports: 0,
        silent_catches: 0,
        type_bypasses: 0,
        enum_bypasses: 0,
        dict_keys: 0,
        stale_deprecations: 0,
        ai_slop: 0,
        debug_logs: 0,
        language_traps: 0,
        reactive_smells: 0,
        luau_quality: 0,
        security_traps: 0,
        roblox_security: 0,
    };
}

function addSourcePotentials(target, delta) {
    for (const key of Object.keys(delta)) {
        if (delta[key]) target[key] = (target[key] || 0) + delta[key];
    }
}

function computeFileSourceDepSig(fileSymbols, incomingByTarget) {
    if (!fileSymbols || fileSymbols.length === 0) return "0";
    let callerSum = 0;
    for (const sym of fileSymbols) {
        const callers = incomingByTarget.get(sym.id);
        if (callers) callerSum += callers.size;
    }
    return `${fileSymbols.length}:${callerSum}`;
}

function scanSingleFileSourceChecks(relPath, lines, fileSymbols, incomingByTarget, ignoreRules, enabled, potentials, issues, repoState = null) {
    const flags = buildSourceCheckFlags(relPath, ignoreRules, enabled);
    const strippedLines = repoState?.strippedByFile?.has(relPath)
        ? repoState.strippedByFile.get(relPath)
        : stripCodeLines(lines, { relPath });
    if (repoState && !repoState.strippedByFile?.has(relPath)) {
        if (!repoState.strippedByFile) repoState.strippedByFile = new Map();
        repoState.strippedByFile.set(relPath, strippedLines);
    }
    const stateTracker = makeSourceTracker(relPath, fileSymbols, lines, strippedLines);
    if (flags.isLuau) {
        stateTracker.shadowedLuauSchedulers = collectShadowedLuauSchedulerNames(lines);
    }

    if (flags.allowDead && !ignoreRules.isIgnored(relPath, "unused_imports")) {
        checkUnusedImportsInFile(relPath, lines, flags, potentials, stateTracker, issues);
    }
    if (flags.allowSlop && !ignoreRules.isIgnored(relPath, "stale_deprecations")) {
        checkStaleDeprecationsInFile(relPath, lines, fileSymbols, incomingByTarget, potentials, issues);
    }
    recordSourceCheckPotentials(relPath, flags, ignoreRules, potentials);

    const allowUniversalSecurity = flags.allowSecurity && !ignoreRules.isIgnored(relPath, "security_traps");
    for (let i = 0; i < lines.length; i++) {
        const lineNum = i + 1;
        const raw = lines[i];
        const trimmed = raw.trim();
        if (!trimmed) continue;
        if (flags.isLuau) {
            stateTracker.luauLineCode = stripLuauLongBracketsOnLine(raw, stateTracker.luauLongState);
            stateTracker.luauFnDepthBeforeLine = stateTracker.luauBlockStack.filter((b) => b === "fn").length;
            stepLuauFnBlockStack(stateTracker.luauBlockStack, stateTracker.luauLineCode);
        }
        checkSlopAndTypeBypassesOnLine(relPath, lines, lineNum, trimmed, flags, stateTracker, issues);
        checkSilentCatchesOnLine(relPath, lines, i, lineNum, raw, trimmed, flags, stateTracker, issues);
        checkLuauSecurityAndTrapsOnLine(relPath, lines, i, lineNum, trimmed, flags, stateTracker, issues);
        if (flags.allowTraps) {
            checkLanguageTrapsOnLine(relPath, lines, i, lineNum, trimmed, flags, stateTracker, issues);
        }
        if (allowUniversalSecurity) {
            checkUniversalSecurityRulesOnLine(relPath, lines, i, lineNum, trimmed, flags, stateTracker, issues);
        }
    }
    checkLuauAndPySymbolTraps(relPath, lines, fileSymbols, flags, stateTracker, issues);
    checkFunctionScopedTrapsAndDictKeys(relPath, lines, fileSymbols, flags, potentials, stateTracker, issues);
    checkReactiveSmellsInFile(relPath, lines, flags, potentials, stateTracker, issues);
}

function recordEnumBypassHitsIfAllowed(relPath, enumHits, wantEnumBypasses, ignoreRules, varLiteralMap) {
    if (
        !wantEnumBypasses ||
        !Array.isArray(enumHits) ||
        ignoreRules.isIgnored(relPath, "types") ||
        ignoreRules.isIgnored(relPath, "enum_bypasses")
    ) {
        return;
    }
    for (const [propName, lit, lineNum] of enumHits) {
        recordEnumBypassHit(varLiteralMap, propName, lit, relPath, lineNum);
    }
}

function tryConsumeCachedSourceFile(relPath, fileHash, fileStat, depSig, runCtx) {
    const cached = getCachedFileEntry(runCtx.scanCache, relPath, "source", fileHash, fileStat);
    if (!cached || cached.depSig !== depSig) return { matched: false, isLuau: false };
    if (!cached.hasLines) return { matched: true, isLuau: false };
    runCtx.scoredFiles.push(relPath);
    addSourcePotentials(runCtx.potentials, cached.potentialsDelta);
    for (const iss of cached.issues) runCtx.issues.push(iss);
    recordEnumBypassHitsIfAllowed(relPath, cached.enumHits, runCtx.wantEnumBypasses, runCtx.ignoreRules, runCtx.varLiteralMap);
    // Replay cached suppression ledger entries for files with inline `plexer-ignore` directives
    const ledger = runCtx.ignoreRules?.ledger;
    if (ledger && Array.isArray(cached.ledgerEntries)) {
        for (const le of cached.ledgerEntries) {
            ledger.record(le.detector, le.file, le.line, le.kind, le.isFile);
        }
    }
    return { matched: true, isLuau: Boolean(cached.isLuau) };
}

function scanAndCacheSourceFile(relPath, lines, fileSyms, fileHash, fileStat, depSig, runCtx) {
    runCtx.scoredFiles.push(relPath);
    const isLuau = isLuauFile(relPath);
    const ledger = runCtx.useCache ? runCtx.ignoreRules?.ledger : null;
    const prevRecord = ledger?.record;
    const capturedLedgerEntries = [];
    if (ledger && prevRecord) {
        ledger.record = (detector, file = null, line = null, kind = "inline", isFile = false) => {
            capturedLedgerEntries.push({ detector, file, line, kind, isFile });
            return prevRecord.call(ledger, detector, file, line, kind, isFile);
        };
    }

    const filePotentials = createZeroSourcePotentials();
    const fileIssues = [];
    try {
        scanSingleFileSourceChecks(
            relPath, lines, fileSyms, runCtx.incomingByTarget,
            runCtx.ignoreRules, runCtx.enabled, filePotentials, fileIssues, runCtx.repoState,
        );
    } finally {
        if (ledger && prevRecord) ledger.record = prevRecord;
    }
    addSourcePotentials(runCtx.potentials, filePotentials);
    for (const iss of fileIssues) runCtx.issues.push(iss);

    const canEnum = runCtx.wantEnumBypasses && !runCtx.ignoreRules.isIgnored(relPath, "types") && !runCtx.ignoreRules.isIgnored(relPath, "enum_bypasses");
    const enumHits = canEnum ? collectEnumBypassHitsInFile(relPath, lines, runCtx.repoState) : [];
    if (enumHits.length > 0) recordEnumBypassHitsIfAllowed(relPath, enumHits, true, runCtx.ignoreRules, runCtx.varLiteralMap);

    if (runCtx.useCache && (fileHash || fileStat)) {
        setCachedFileEntry(runCtx.scanCache, relPath, "source", fileHash, fileStat, {
            depSig,
            hasLines: true,
            isLuau,
            potentialsDelta: filePotentials,
            issues: fileIssues,
            enumHits,
            ledgerEntries: capturedLedgerEntries,
        });
    }
    return isLuau;
}

function processSourceCheckFileNode(fNode, graph, readLines, zoneMap, fileFilter, symbolsByFile, opts, runCtx) {
    if (fNode.kind !== "file") return false;
    const relPath = fNode.path;
    if (!SCORED_ZONES.has(zoneMap.get(relPath) || "production") || !matchesSourceFileFilter(fileFilter, relPath)) {
        return false;
    }
    const fileSyms = symbolsByFile.get(relPath) || [];
    const fileHash = runCtx.useCache ? fNode.body_hash || graph?.fileHashes?.get(relPath) || null : null;
    const fileStat = runCtx.useCache ? statRepoFileFast(opts.rootDir, relPath) : null;
    const depSig = runCtx.useCache ? computeFileSourceDepSig(fileSyms, runCtx.incomingByTarget) : "";

    if (runCtx.useCache && (fileHash || fileStat)) {
        const cacheRes = tryConsumeCachedSourceFile(relPath, fileHash, fileStat, depSig, runCtx);
        if (cacheRes.matched) return cacheRes.isLuau;
    }
    const lines = readLines(relPath);
    if (!lines || lines.length === 0) {
        if (runCtx.useCache && (fileHash || fileStat)) {
            setCachedFileEntry(opts.scanCache, relPath, "source", fileHash, fileStat, { depSig, hasLines: false });
        }
        return false;
    }
    return scanAndCacheSourceFile(relPath, lines, fileSyms, fileHash, fileStat, depSig, runCtx);
}

/**
 * Run all source & AST checks (`catches`, `types`, `traps`, `slop`, `security`).
 */
export function runSourceChecks(
    graph,
    readLines,
    zoneMap,
    ignoreRules,
    enabledCategories,
    fileFilter = null,
    detectorFilter = null,
    opts = {},
) {
    const enabled = {
        wantDead: enabledCategories.has("dead"),
        wantCatches: enabledCategories.has("catches"),
        wantTypes: enabledCategories.has("types"),
        wantTraps: enabledCategories.has("traps"),
        wantSlop: enabledCategories.has("slop"),
        wantSecurity: enabledCategories.has("security"),
    };
    const potentials = createZeroSourcePotentials();
    if (!Object.values(enabled).some(Boolean)) return { issues: [], potentials };

    const { symbolsByFile, incomingByTarget } = buildSourceCheckGraphIndices(graph);
    const wantEnumBypasses = enabled.wantTypes && (!detectorFilter || detectorFilter.has("enum_bypasses") || detectorFilter.has("types"));
    const allSourceCats = Object.values(enabled).every(Boolean);
    const useCache = Boolean(opts.scanCache && opts.rootDir && !detectorFilter && allSourceCats);
    const runCtx = {
        enabled, wantEnumBypasses, useCache, scanCache: opts.scanCache,
        incomingByTarget, ignoreRules, potentials, issues: [],
        varLiteralMap: new Map(), scoredFiles: [],
        repoState: opts.repoState || { strippedByFile: new Map() },
    };
    let luauFileCount = 0;

    for (const fNode of graph.nodes) {
        if (processSourceCheckFileNode(fNode, graph, readLines, zoneMap, fileFilter, symbolsByFile, opts, runCtx)) {
            luauFileCount += 1;
        }
    }

    if (wantEnumBypasses && runCtx.scoredFiles.length > 0) {
        potentials.enum_bypasses = Math.max(1, runCtx.scoredFiles.length);
        for (const [propName, entry] of runCtx.varLiteralMap.entries()) {
            const enumIssues = buildConsolidatedEnumBypassIssues(propName, entry, readLines);
            if (enumIssues.length > 0) runCtx.issues.push(...enumIssues);
        }
    }
    fillZeroSourcePotentials(potentials, enabledCategories, Math.max(1, runCtx.scoredFiles.length), luauFileCount);
    return { issues: runCtx.issues, potentials };
}
