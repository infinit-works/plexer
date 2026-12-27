/**
 * Unified `plexer health` orchestrator (`src/health/index.js`).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import { changedFiles, readPreImageFilesBatch, resolveBaseRef } from "../blast/diff.js";
import { loadGraphCached } from "../context/graph-store.js";
import { contextDirFor } from "../context/node-file.js";
import { inspectArtifactLinks } from "../graph/artifact-links.js";
import { openSqliteStore } from "../storage/sqlite-store.js";
import { lruMapSet, tryStatSync } from "../util/fs.js";
import { analyzeGitHistory } from "../storage/git-history.js";
import { readCheckoutHeadSha } from "../util/git.js";
import { normalizePathPrefix, pathUnderPrefix } from "../util/paths.js";
import { readSourceFileCached } from "../util/read-cache.js";
import { fileReader } from "../util/spans.js";
import { checkLuauRobloxFile, isRobloxAdapterActive } from "./adapters/luau-roblox.js";
import {
    barePackageName,
    checkFileAstSlop,
    checkSyntaxErrors,
    collectDeclaredNpmDeps,
    extractJsTsImportSpecifiers,
    isCliOutputPath,
    isSidecarPath,
    isVirtualOrHostDep,
    parseAstSync,
} from "./ast-slop.js";
import { warmGrammars } from "../graph/grammars.js";
import { applyHealthFixes } from "./autofix.js";
import { detectAstClones, extractSubBlockShingles, findFastHelperReinvention } from "./clones.js";
import {
    detectEnvVarDrift,
    detectFloatingPromises,
    runFileHealthDetectorsCached,
    runGraphHealthDetectors,
} from "./detectors.js";
import { buildTreemapData } from "./format.js";
import { isStrictExtractedEdge, runGraphMetrics } from "./graph-metrics.js";
import { readHealthCasEntry, writeHealthCasEntry } from "./health-cas.js";
import {
    checkHollowTestsInFile,
    checkMonolithAccretion,
    makeBrokenArtifactFinding,
    runIntegrityChecks,
} from "./integrity.js";
import { classifyDiffRegressions, evaluateRatchet } from "./regression.js";
import { getLatestHealthReview, importHealthReview, prepareHealthReview } from "./review.js";
import { computeHealthScore, dimensionForFinding, evaluateFailThreshold, extractDimScoresMap } from "./scoring.js";
import {
    applyWaivers,
    classifyZone,
    currentGitSha,
    dedupeAndSortFindings,
    HEALTH_AST_CACHE_VERSION,
    loadHealthAstCache,
    loadHealthTrend,
    loadLatestHealthRun,
    normPath,
    rankFindingsByRisk,
    saveHealthAstCacheDelta,
    saveHealthRun,
    SEVERITY_ORDER,
} from "./store.js";

const MAX_AST_FILE_BYTES = 512 * 1024;
const WORKER_FILE_URL = new URL("./ast-worker.js", import.meta.url);
const CATEGORY_ALIASES = Object.freeze({
    arch: "architecture",
    coupling: "architecture",
    dead: "dead_code",
    bloat: "dead_code",
    dup: "duplication",
    clones: "duplication",
    slop: "slop_correctness",
    correctness: "slop_correctness",
    integrity: "integrity_tests",
    tests: "integrity_tests",
});
const ARTIFACT_RELS = new Set([
    "doc_link",
    "manifest_link",
    "workflow_link",
    "asset_link",
    "code_io_link",
    "web_link",
    "schema_link",
    "dynamic_load",
]);
const memAstEntryCache = new Map();

export { runFileHealthDetectorsCached };

function buildPathFilter(inPaths) {
    if (!inPaths || (Array.isArray(inPaths) && inPaths.length === 0)) return null;
    const prefixes = (Array.isArray(inPaths) ? inPaths : [inPaths])
        .map((p) => normalizePathPrefix(p))
        .flat()
        .filter(Boolean);
    return prefixes.length > 0 ? (fp) => pathUnderPrefix(normPath(fp), prefixes) : null;
}

function buildCategoryFilter(only) {
    if (!only) return null;
    const set = new Set(
        (Array.isArray(only) ? only : String(only).split(","))
            .map((e) =>
                String(e || "")
                    .trim()
                    .toLowerCase(),
            )
            .filter(Boolean)
            .map((k) => CATEGORY_ALIASES[k] ?? k),
    );
    return set.size > 0 ? (f) => set.has(dimensionForFinding(f)) || set.has(String(f.rule || "").toLowerCase()) : null;
}

function resolveGraphOrThrow(repoRoot, contextDirOverride) {
    const absRoot = resolve(repoRoot);
    const contextDir = contextDirFor(absRoot, contextDirOverride);
    const graph = loadGraphCached(contextDir);
    if (!graph) {
        const err = new Error("No plexer index found — run `plexer build` first.");
        err.code = "NO_GRAPH";
        throw err;
    }
    return { absRoot, contextDir, graph };
}

function readCodeFileTextBounded(absFile) {
    try {
        const cached = readSourceFileCached(absFile);
        if (typeof cached === "string") {
            return Buffer.byteLength(cached, "utf8") <= MAX_AST_FILE_BYTES ? cached : null;
        }
        const buf = readFileSync(absFile);
        return buf.byteLength <= MAX_AST_FILE_BYTES ? buf.toString("utf8") : null;
    } catch {
        return null;
    }
}

function readIndexedCodeFiles(absRoot, graph, fileFilter) {
    const fileContents = new Map();
    for (const n of graph.nodes ?? []) {
        if (n.kind !== "file" || !n.path) continue;
        const p = normPath(n.path),
            z = classifyZone(p);
        if (z === "vendor" || z === "generated" || (z === "archive" && !fileFilter) || (fileFilter && !fileFilter(p)))
            continue;
        const abs = join(absRoot, p);
        if (!existsSync(abs)) continue;
        const text = readCodeFileTextBounded(abs);
        if (text === null) continue;
        fileContents.set(p, text);
    }
    return fileContents;
}

function computeFileFanMaps(graph) {
    const byId = new Map((graph?.nodes ?? []).map((n) => [n.id, n]));
    const fanIn = new Map(),
        fanOut = new Map();
    for (const e of graph?.edges ?? []) {
        if (!isStrictExtractedEdge(e) || (e.relation !== "imports" && e.relation !== "reexports")) continue;
        const s = byId.get(e.source),
            t = byId.get(e.target);
        if (s?.kind === "file" && t?.kind === "file") {
            const sp = normPath(s.path),
                tp = normPath(t.path);
            if (sp !== tp) {
                fanOut.set(sp, (fanOut.get(sp) || 0) + 1);
                fanIn.set(tp, (fanIn.get(tp) || 0) + 1);
            }
        }
    }
    return { fanIn, fanOut };
}

function putMemAstEntry(key, entry) {
    if (memAstEntryCache.size >= 4000) memAstEntryCache.delete(memAstEntryCache.keys().next().value);
    memAstEntryCache.set(key, entry);
}

const toAstEntry = (disk, sbTyped = null) => ({ f: disk.f, im: disk.im, sb: disk.sb, sbTyped, disk });

/** Finds the analysis of a file in memory, in the store or in the cache that checkouts share. */
function findCachedAst({ relPath, h, z, memKey }, { prevAstCache, deltaUpserts, robloxActive }) {
    const memHit = memAstEntryCache.get(memKey);
    if (memHit) return memHit;
    let disk = prevAstCache[relPath];
    if (disk?.h !== h) {
        const casHit = readHealthCasEntry({
            version: HEALTH_AST_CACHE_VERSION,
            relPath,
            zone: z,
            robloxActive,
            contentHash: h,
        });
        if (!casHit) return null;
        disk = { h, f: casHit.findings, im: casHit.imports, sb: casHit.subblocks };
        deltaUpserts[relPath] = disk;
    }
    const entry = toAstEntry(disk);
    putMemAstEntry(memKey, entry);
    return entry;
}

function cacheAstEntry({ relPath, h, z, memKey }, entry, robloxActive) {
    putMemAstEntry(memKey, entry);
    writeHealthCasEntry({
        version: HEALTH_AST_CACHE_VERSION,
        relPath,
        zone: z,
        robloxActive,
        contentHash: h,
        findings: entry.f,
        imports: entry.im,
        subblocks: entry.sb,
    });
}

/** Adds the file's analysis to what the scan has found so far. */
function addAstEntry(state, relPath, entry) {
    if (Array.isArray(entry.f)) state.rawFindings.push(...entry.f);
    if (Array.isArray(entry.im)) state.precomputedImports.set(relPath, entry.im);
    if (!Array.isArray(entry.sbTyped) && Array.isArray(entry.sb))
        entry.sbTyped = entry.sb.map((s) => ({ ...s, hashes: Uint32Array.from(s.hashes) }));
    if (Array.isArray(entry.sbTyped)) state.precomputedSubblocks.push(...entry.sbTyped);
}

const DEFAULT_AST_WORKER_TIMEOUT_MS = 30_000;

async function analyzeUncachedFilesInWorkers(
    uncached,
    { repoRoot, robloxActive, timeoutMs = DEFAULT_AST_WORKER_TIMEOUT_MS },
) {
    const workerCount = Math.min(
        8,
        Math.max(2, Math.max(1, availableParallelism?.() ?? 2) - 1),
        Math.ceil(uncached.length / 10),
    );
    const buckets = Array.from({ length: workerCount }, () => []);
    [...uncached]
        .sort((a, b) => b.content.length - a.content.length)
        .forEach((item, i) => buckets[i % workerCount].push(item));
    const activeWorkers = [];
    const terminateAll = () => {
        for (const w of activeWorkers) w.terminate().catch(() => {});
    };
    try {
        const chunks = await Promise.all(
            buckets
                .filter((b) => b.length > 0)
                .map(
                    (items) =>
                        new Promise((resolveJob, rejectJob) => {
                            const w = new Worker(WORKER_FILE_URL, { workerData: { items, repoRoot, robloxActive } });
                            activeWorkers.push(w);
                            let settled = false;
                            const timer =
                                timeoutMs > 0
                                    ? setTimeout(() => {
                                          w.terminate().catch(() => {});
                                          finish(new Error(`Health AST worker timed out after ${timeoutMs}ms`));
                                      }, timeoutMs)
                                    : null;
                            timer?.unref?.();
                            const finish = (err, val) => {
                                if (settled) return;
                                settled = true;
                                if (timer) clearTimeout(timer);
                                if (err) {
                                    terminateAll();
                                    rejectJob(err);
                                } else {
                                    resolveJob(val);
                                }
                            };
                            w.on("message", (msg) => {
                                w.terminate().catch(() => {});
                                msg?.error ? finish(new Error(msg.error)) : finish(null, Array.isArray(msg) ? msg : []);
                            });
                            w.on("error", (err) => finish(err));
                            w.on("exit", (code) => finish(new Error(`Health AST worker exited with code ${code}`)));
                        }),
                ),
        );
        return chunks.flat();
    } catch (err) {
        terminateAll();
        throw err;
    }
}

/** Starts workers if there are enough files to be worth it. Resolves to null if they fail. */
const startAstWorkers = (uncached, robloxActive) =>
    uncached.length >= 24 && process.env.PLEXER_NO_WORKERS !== "1"
        ? analyzeUncachedFilesInWorkers(uncached, { repoRoot: null, robloxActive }).catch(() => null)
        : null;

function analyzeFileInProcess(absRoot, { relPath, content, h, z }, robloxActive) {
    const root = parseAstSync(relPath, content)?.root ?? null;
    const f = [],
        sb = [],
        sbTyped = [];
    let im = null;
    try {
        if (root && /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i.test(relPath)) im = extractJsTsImportSpecifiers(root, content);
        f.push(
            ...checkFileAstSlop(relPath, content, {
                root,
                graph: null,
                repoRoot: absRoot,
                skipPhantomDeps: true,
                fastGuard: false,
            }),
        );
        if (root && z === "production") {
            for (const b of extractSubBlockShingles(relPath, root, undefined, undefined, content)) {
                sbTyped.push(b);
                sb.push({ ...b, hashes: Array.from(b.hashes) });
            }
        }
        if (root && z === "test") f.push(...checkHollowTestsInFile(relPath, content, { root }));
        if (robloxActive) f.push(...checkLuauRobloxFile(relPath, content));
    } finally {
        root?._tree?.delete?.();
    }
    return toAstEntry({ h, f, im, sb }, sbTyped);
}

/** Yields `[item, entry]` for each file, from the workers if they ran, else analyzed here one by one. */
async function analyzeUncachedFiles(absRoot, uncached, robloxActive, workerPromise) {
    const workerResults = await workerPromise;
    if (workerResults) {
        const byPath = new Map(uncached.map((item) => [item.relPath, item]));
        return workerResults.map(({ relPath, h, f, im, sb }) => [byPath.get(relPath), toAstEntry({ h, f, im, sb })]);
    }
    if (uncached.length > 0) await warmGrammars(uncached.map((item) => item.relPath));
    return uncached.values().map((item) => [item, analyzeFileInProcess(absRoot, item, robloxActive)]);
}

const scanResultLru = new Map();
const scanStatResultLru = new Map();
const savedRunIdsByScope = new Map();
const SCAN_RESULT_LRU_MAX = 16;
const HEALTH_CONFIG_FILES = [
    ".plexerignore",
    ".plexer.json",
    ".plexerrc.json",
    "plexer.json",
    "package.json",
    ".env.example",
    ".env.template",
    ".env.sample",
];

function statFpToken(absPath) {
    try {
        const st = statSync(absPath, { bigint: true });
        return `${st.ino}:${st.size}:${st.mtimeNs}`;
    } catch {
        const st = tryStatSync(absPath);
        return st ? `${st.ino}:${st.size}:${st.mtimeMs}` : null;
    }
}

function startScanFingerprint({ absRoot, contextDir, scopeLabel, robloxActive, noGit, graph }) {
    const graphId = `${graph.nodes?.length ?? 0}|${graph.edges?.length ?? 0}|${graph.generated_at ?? ""}`;
    const h = createHash("sha1").update(
        `${HEALTH_AST_CACHE_VERSION}|${absRoot}|${contextDir}|${scopeLabel}|${robloxActive}|${noGit}|${graphId}`,
    );
    if (!noGit) h.update("\0git\0").update(readCheckoutHeadSha(absRoot) ?? "");
    return h;
}

function computeScanStatFingerprint(target) {
    const { absRoot, graph, fileFilter } = target;
    const h = startScanFingerprint(target);
    for (const cfgName of HEALTH_CONFIG_FILES) {
        const cfgPath = join(absRoot, cfgName);
        if (!existsSync(cfgPath)) {
            h.update(`\0${cfgName}\0-`);
            continue;
        }
        const tok = statFpToken(cfgPath);
        if (!tok) return null;
        h.update(`\0${cfgName}\0${tok}`);
    }
    const paths = new Set();
    for (const n of graph.nodes ?? []) {
        if (!n?.path) continue;
        const p = normPath(n.path);
        if (n.kind === "file") {
            const z = classifyZone(p);
            if (
                z === "vendor" ||
                z === "generated" ||
                (z === "archive" && !fileFilter) ||
                (fileFilter && !fileFilter(p))
            )
                continue;
            paths.add(p);
        } else if (n.kind === "artifact" || n.kind === "doc" || p.endsWith("/package.json")) {
            paths.add(p);
        }
    }
    for (const p of [...paths].sort()) {
        const tok = statFpToken(join(absRoot, p));
        h.update(tok ? `\0${p}\0${tok}` : `\0${p}\0-`);
    }
    return h.digest("base64url");
}

function computeScanContentFingerprint(target, fileContents) {
    const h = startScanFingerprint(target);
    for (const cfgName of HEALTH_CONFIG_FILES) {
        const cfgPath = join(target.absRoot, cfgName);
        if (existsSync(cfgPath)) {
            try {
                h.update("\0").update(cfgName).update("\0").update(readFileSync(cfgPath, "utf8"));
            } catch {
                /* ignore unreadable config */
            }
        }
    }
    for (const rel of [...fileContents.keys()].sort()) {
        const txt = fileContents.get(rel) ?? "";
        h.update("\0").update(rel).update("\0").update(txt);
    }
    return h.digest("base64url");
}

const putScanResultLru = (key, entry) => lruMapSet(scanResultLru, key, entry, SCAN_RESULT_LRU_MAX);
const putScanStatResultLru = (key, entry) => lruMapSet(scanStatResultLru, key, entry, SCAN_RESULT_LRU_MAX);
const putSavedRunId = (key, runId) => lruMapSet(savedRunIdsByScope, key, runId, SCAN_RESULT_LRU_MAX * 2);

function buildPreviousScoreDelta(contextDir, scopeLabel, score) {
    const prev = loadLatestHealthRun(contextDir, scopeLabel);
    if (!prev || typeof prev.objectiveScore !== "number") return null;
    const prevMs = prev.createdAt ? Date.parse(prev.createdAt) : NaN;
    if (Number.isFinite(prevMs) && Math.abs(Date.now() - prevMs) > 30 * 60_000) return null;
    const prevActive = Array.isArray(prev.findings) ? prev.findings.filter((f) => !f.waived).length : null;
    if (prev.objectiveScore === score.objective && (prevActive === null || prevActive === score.activeCount))
        return null;
    return {
        objective: prev.objectiveScore,
        deltaScore: (score.objective ?? 100) - prev.objectiveScore,
        ...(prevActive !== null ? { activeCount: prevActive, deltaActive: (score.activeCount ?? 0) - prevActive } : {}),
    };
}

const saveScanRun = ({ absRoot, contextDir, scopeLabel }, { allFindings, score }) =>
    saveHealthRun(contextDir, {
        gitSha: currentGitSha(absRoot),
        scope: scopeLabel,
        objectiveScore: score.objective,
        dimScores: extractDimScoresMap(score),
        findings: allFindings,
        waivedCount: score.waivedCount,
    }).runId;

/** What the parsed files say. Also fills `deltaUpserts` with the analyses that the store does not have yet. */
async function analyzeScanFiles(target, fileContents, { prevAstCache, noCache, deltaUpserts }) {
    const { absRoot, contextDir, graph, fileFilter, robloxActive, noGit } = target;
    const gitHistory = noGit ? null : analyzeGitHistory(absRoot, contextDir);
    const state = { rawFindings: [], precomputedImports: new Map(), precomputedSubblocks: [] };
    const uncached = [];
    for (const [relPath, content] of fileContents) {
        const item = toAstItem(absRoot, relPath, content, classifyZone(relPath), robloxActive);
        const cached = noCache ? null : findCachedAst(item, { prevAstCache, deltaUpserts, robloxActive });
        if (cached) addAstEntry(state, relPath, cached);
        else uncached.push(item);
    }
    // Started before the graph metrics so that both run at the same time.
    const workerPromise = startAstWorkers(uncached, robloxActive);
    const { findings, prodFileCount } = runGraphMetrics(graph, {
        repoRoot: absRoot,
        gitHistory,
        fileFilter,
        fileContents,
    });
    state.rawFindings.push(...findings);
    for (const [item, entry] of await analyzeUncachedFiles(absRoot, uncached, robloxActive, workerPromise)) {
        addAstEntry(state, item.relPath, entry);
        deltaUpserts[item.relPath] = entry.disk;
        if (!noCache) cacheAstEntry(item, entry, robloxActive);
    }
    return { ...state, prodFileCount };
}

async function scanTarget(target, fileContents, astCache) {
    const { absRoot, contextDir, graph, fileFilter } = target;
    const { rawFindings, precomputedImports, precomputedSubblocks, prodFileCount } = await analyzeScanFiles(
        target,
        fileContents,
        astCache,
    );
    // Declared packages are read now and never cached, so a change to a manifest counts at once.
    for (const [relPath, im] of precomputedImports) {
        const declaredDeps = collectDeclaredNpmDeps(absRoot, relPath);
        if (declaredDeps) rawFindings.push(...collectLivePhantomDepsForFile(relPath, im, declaredDeps));
    }
    const store = openSqliteStore(contextDir, { create: false, readOnly: true });
    rawFindings.push(
        ...detectAstClones({ store, read: fileReader(absRoot), precomputedSubblocks, fileFilter }),
        ...runIntegrityChecks(absRoot, graph, {
            fileContents,
            precomputedImports,
            skipHollowTests: true,
            skipPhantomDeps: true,
            fileFilter,
        }),
        ...runGraphHealthDetectors(absRoot, graph, fileContents, {
            fileFilter,
            diffMode: false,
            noCache: astCache.noCache,
        }),
    );
    await warmGrammars(rawFindings.filter((f) => f.rule === "syntax_error").map((f) => f.file));
    const kept = target.noGit ? rawFindings : dropSyntaxErrorsOfLastCommit(absRoot, rawFindings, fileContents);
    const allFindings = applyWaivers(dedupeAndSortFindings(kept), { repoRoot: absRoot, fileContents });
    const score = computeHealthScore(allFindings, { prodFileCount: Math.max(1, prodFileCount || fileContents.size) });
    return { allFindings, score };
}

export async function runHealthScan(repoRoot, opts = {}) {
    const t0 = performance.now();
    if (opts.diff)
        return runHealthCheck(repoRoot, { ...opts, base: typeof opts.diff === "string" ? opts.diff : opts.base });
    const { absRoot, contextDir, graph } = resolveGraphOrThrow(repoRoot, opts.contextDir);
    const inScope = opts.in ?? (opts.path ? [opts.path] : null);
    const scopeLabel = inScope ? (Array.isArray(inScope) ? inScope.join(",") : String(inScope)) : "repo";
    const catFilter = buildCategoryFilter(opts.only);
    const shouldSave = !opts.stateless && opts.save !== false && (Boolean(opts.save) || (!inScope && !catFilter));
    const noCache = Boolean(opts.noCache);
    const target = {
        absRoot,
        contextDir,
        graph,
        scopeLabel,
        fileFilter: buildPathFilter(inScope),
        robloxActive: isRobloxAdapterActive(absRoot),
        noGit: Boolean(opts.noGit),
    };
    const savedRunKey = (contentFp) => `${contextDir}\0${scopeLabel}\0${contentFp}`;
    const toResult = ({ allFindings, score }, runId) => {
        const findings = catFilter ? allFindings.filter(catFilter) : allFindings;
        return {
            mode: "scan",
            scope: scopeLabel,
            runId,
            durationMs: Math.round(performance.now() - t0),
            score,
            findings,
            review: getLatestHealthReview(contextDir),
            failCheck: evaluateFailThreshold(findings, opts.failOn),
        };
    };
    const reuseScan = (scan) => {
        const key = savedRunKey(scan.contentFp);
        let runId = savedRunIdsByScope.get(key) ?? null;
        if (shouldSave && (runId === null || opts.save === true)) {
            runId = saveScanRun(target, scan);
            if (runId !== null) putSavedRunId(key, runId);
        }
        return toResult(scan, shouldSave ? runId : null);
    };

    const statFp = noCache ? null : computeScanStatFingerprint(target);
    const sameStats = statFp && scanStatResultLru.get(statFp);
    if (sameStats) return reuseScan(sameStats);
    const fileContents = readIndexedCodeFiles(absRoot, graph, target.fileFilter);
    const contentFp = noCache ? null : computeScanContentFingerprint(target, fileContents);
    const sameContent = contentFp && scanResultLru.get(contentFp);
    if (sameContent) {
        if (statFp) putScanStatResultLru(statFp, sameContent);
        return reuseScan(sameContent);
    }

    const prevAstCache = noCache ? {} : (loadHealthAstCache(contextDir) ?? {});
    const deltaUpserts = {};
    const scan = { ...(await scanTarget(target, fileContents, { prevAstCache, noCache, deltaUpserts })), contentFp };
    const previousScore = buildPreviousScoreDelta(contextDir, scopeLabel, scan.score);
    let runId = null;
    if (shouldSave) {
        const deletedPaths = Object.keys(prevAstCache).filter((p) => !fileContents.has(p));
        if (!inScope && (Object.keys(deltaUpserts).length > 0 || deletedPaths.length > 0))
            saveHealthAstCacheDelta(contextDir, deltaUpserts, deletedPaths);
        runId = saveScanRun(target, scan);
    }
    if (contentFp) {
        if (runId !== null) putSavedRunId(savedRunKey(contentFp), runId);
        putScanResultLru(contentFp, scan);
    }
    if (statFp) putScanStatResultLru(statFp, scan);
    return { ...toResult(scan, runId), ...(previousScore ? { previousScore } : {}) };
}

/** Text that the last commit has too and that our grammar cannot read is a limit of the grammar, not a mistake in the file. */
function dropSyntaxErrorsOfLastCommit(absRoot, findings, fileContents) {
    const isSyntax = (f) => f.rule === "syntax_error";
    const files = [...new Set(findings.filter(isSyntax).map((f) => f.file))];
    if (files.length === 0) return findings;
    const committed = readPreImageFilesBatch(absRoot, "HEAD", files);
    const knownLines = new Map();
    for (const [file, text] of committed) {
        const root = parseAstSync(file, text)?.root,
            found = [],
            lines = text.split("\n");
        try {
            checkSyntaxErrors(file, root, null, found);
        } finally {
            root?._tree?.delete?.();
        }
        knownLines.set(file, new Set(found.map((f) => lines[f.line - 1])));
    }
    return findings.filter(
        (f) => !isSyntax(f) || !knownLines.get(f.file)?.has(fileContents.get(f.file)?.split("\n")[f.line - 1]),
    );
}

function checkChangedArtifactLinks(absRoot, graph, changedSet, rawFindings) {
    const hasSource = (graph?.edges ?? []).some(
        (e) => e && (e.broken || ARTIFACT_RELS.has(e.relation)) && changedSet.has(normPath(e.source)),
    );
    if (!hasSource) return;
    for (const e of inspectArtifactLinks(absRoot, graph).broken) {
        const src = normPath(e.source);
        if (changedSet.has(src)) rawFindings.push(makeBrokenArtifactFinding(e, src));
    }
}

function findingTouchesLineScope(f, lineScope) {
    if (!lineScope) return true;
    const start = Math.max(1, Number(f?.line ?? f?.startLine ?? 1) || 1);
    const end = Math.max(start, Number(f?.endLine ?? start) || start);
    for (const ln of lineScope) if (ln >= start && ln <= end) return true;
    return false;
}

function hashFileHealthKey(content, zone, robloxActive, relPath = "") {
    const cliFlag = isCliOutputPath(relPath) ? "1" : "0";
    const sidecarFlag = isSidecarPath(relPath) ? "1" : "0";
    return createHash("sha1")
        .update(`${robloxActive ? "1" : "0"}:${zone}:${cliFlag}:${sidecarFlag}`)
        .update("\0")
        .update(content)
        .digest("base64url")
        .slice(0, 16);
}

function toAstItem(absRoot, relPath, content, z, robloxActive) {
    const h = hashFileHealthKey(content, z, robloxActive, relPath);
    return { relPath, content, z, h, memKey: `${absRoot}\0${relPath}\0${h}` };
}

function collectLivePhantomDepsForFile(relPath, imports, declaredDeps) {
    if (!declaredDeps || !Array.isArray(imports) || imports.length === 0) return [];
    const zone = classifyZone(relPath);
    if (zone === "vendor" || zone === "generated") return [];
    const out = [];
    for (const item of imports) {
        const spec = typeof item === "string" ? item : item?.spec;
        if (!spec) continue;
        const pkg = barePackageName(spec);
        if (
            !pkg ||
            isVirtualOrHostDep(spec, pkg, relPath) ||
            declaredDeps.has(pkg) ||
            declaredDeps.has(`@types/${pkg}`)
        )
            continue;
        const line = Math.max(1, Number(typeof item === "object" ? item?.line : 1) || 1);
        out.push({
            rule: "phantom_dep",
            category: "integrity_tests",
            severity: "high",
            file: relPath,
            line,
            endLine: line,
            symbol: pkg,
            message: `Import \`${spec}\` references package \`${pkg}\` not declared in package.json.`,
        });
    }
    return out;
}

function appendLivePhantomDepsCheck(absRoot, items, importsByRel, byRel) {
    for (const item of items) {
        const im = importsByRel.get(item.relPath);
        if (!Array.isArray(im) || im.length === 0) continue;
        const declaredDeps = collectDeclaredNpmDeps(absRoot, item.relPath);
        if (!declaredDeps) continue;
        const phantomFindings = collectLivePhantomDepsForFile(item.relPath, im, declaredDeps);
        if (phantomFindings.length > 0) {
            const base = byRel.get(item.relPath) ?? [];
            byRel.set(item.relPath, [...base, ...phantomFindings]);
        }
    }
}

async function analyzeCheckFileSet(absRoot, items, { robloxActive, noCache, prevAstCache, deltaUpserts }) {
    const byRel = new Map();
    const importsByRel = new Map();
    const addEntry = (relPath, entry) => {
        byRel.set(relPath, entry.f);
        if (Array.isArray(entry.im)) importsByRel.set(relPath, entry.im);
    };
    const uncached = [];
    for (const { relPath, content, z } of items) {
        const item = toAstItem(absRoot, relPath, content, z, robloxActive);
        const cached = noCache ? null : findCachedAst(item, { prevAstCache, deltaUpserts, robloxActive });
        if (cached) addEntry(relPath, cached);
        else uncached.push(item);
    }
    const workerPromise = startAstWorkers(uncached, robloxActive);
    for (const [item, entry] of await analyzeUncachedFiles(absRoot, uncached, robloxActive, workerPromise)) {
        if (!noCache) {
            cacheAstEntry(item, entry, robloxActive);
            deltaUpserts[item.relPath] = entry.disk;
        }
        addEntry(item.relPath, entry);
    }
    appendLivePhantomDepsCheck(absRoot, items, importsByRel, byRel);
    return byRel;
}

function filterCheckTouchedFiles(diffFiles, inFilter) {
    return diffFiles.filter((f) => {
        if (!f || f.status === "deleted") return false;
        const p = normPath(f.path),
            z = classifyZone(p);
        return (
            z !== "vendor" && z !== "generated" && (z !== "archive" || Boolean(inFilter)) && (!inFilter || inFilter(p))
        );
    });
}

function buildEmptyCheckResult({ repoRoot, absRoot, contextDir, diff, opts, t0 }) {
    if (!openSqliteStore(contextDir, { create: false, readOnly: true })) resolveGraphOrThrow(repoRoot, opts.contextDir);
    const emptyRatchet = evaluateRatchet({ findings: [], score: { objective: 100 } }, null, {
        ratchet: Boolean(opts.ratchet),
        newOnly: Boolean(opts.newOnly),
    });
    const emptyResult = {
        mode: "check",
        scope: "diff",
        basis: diff.basis,
        changedFilesCount: 0,
        changedFiles: [],
        durationMs: Math.round(performance.now() - t0),
        score: computeHealthScore([], { prodFileCount: 1 }),
        findings: [],
        introducedFindings: [],
        introducedCount: 0,
        preExistingCount: 0,
        ratchet: emptyRatchet,
        failCheck: evaluateFailThreshold([], opts.failOn),
    };
    return emptyResult;
}

function extractDiffTouchedLines(ranges) {
    const touchedLines = new Set();
    let hasPureDeletion = false;
    for (const r of ranges ?? []) {
        if (r.pureDeletion) hasPureDeletion = true;
        else for (let ln = r.start; ln <= r.end; ln++) touchedLines.add(ln);
    }
    return { touchedLines, hasPureDeletion };
}

async function checkPureDeletionSyntax(relPath, content, rawFindings) {
    await warmGrammars([relPath]);
    const root = parseAstSync(relPath, content)?.root ?? null;
    try {
        if (root) checkSyntaxErrors(relPath, root, null, rawFindings);
    } finally {
        root?._tree?.delete?.();
    }
}

async function collectCheckTouchedItems(absRoot, touchedFiles, rawFindings) {
    const fileContents = new Map(),
        touchedLinesByFile = new Map();
    const activeItems = [],
        modifiedPaths = [];
    for (const df of touchedFiles) {
        const relPath = normPath(df.path),
            absFile = join(absRoot, relPath);
        if (!existsSync(absFile)) continue;
        const content = readCodeFileTextBounded(absFile);
        if (content === null) continue;
        fileContents.set(relPath, content);
        const { touchedLines, hasPureDeletion } = extractDiffTouchedLines(df.ranges);
        const isAdded = df.status === "added";
        if (!isAdded && touchedLines.size === 0) {
            if (hasPureDeletion) await checkPureDeletionSyntax(relPath, content, rawFindings);
            continue;
        }
        const lineScope = isAdded ? null : touchedLines;
        if (lineScope) touchedLinesByFile.set(relPath, lineScope);
        activeItems.push({ relPath, content, z: classifyZone(relPath), lineScope, isAdded });
        if (!isAdded) modifiedPaths.push(relPath);
    }
    return { fileContents, touchedLinesByFile, activeItems, modifiedPaths };
}

function collectAnalyzedCheckFindings(activeItems, analyzedPost, rawFindings) {
    const reinventionItems = [];
    for (const item of activeItems) {
        for (const f of analyzedPost.get(item.relPath) ?? []) {
            if (findingTouchesLineScope(f, item.lineScope)) rawFindings.push(f);
        }
        if (item.z === "production") reinventionItems.push(item);
    }
    return reinventionItems;
}

async function runCheckReinventionPass(absRoot, contextDir, reinventionItems, rawFindings) {
    if (reinventionItems.length === 0 || reinventionItems.length > 32) return;
    await warmGrammars(reinventionItems.map((it) => it.relPath));
    const store = openSqliteStore(contextDir, { create: false, readOnly: true });
    if (!store) return;
    const read = fileReader(absRoot);
    for (const item of reinventionItems) {
        const root = parseAstSync(item.relPath, item.content)?.root ?? null;
        try {
            if (root)
                rawFindings.push(
                    ...findFastHelperReinvention(item.relPath, root, {
                        store,
                        read,
                        touchedLines: item.lineScope,
                        threshold: 0.85,
                    }),
                );
        } finally {
            root?._tree?.delete?.();
        }
    }
}

async function collectCheckPreImageFindings(absRoot, modifiedPaths, rawFindings, { base, graph = null, robloxActive }) {
    const out = [];
    const filesWithRawFindings = new Set(rawFindings.map((f) => normPath(f.file)).filter(Boolean));
    const preCandidates = modifiedPaths.filter((p) => filesWithRawFindings.has(p));
    if (preCandidates.length === 0) return out;
    try {
        const baseRef = resolveBaseRef(absRoot, base) || "HEAD";
        const preImages = readPreImageFilesBatch(absRoot, baseRef, preCandidates);
        const preItems = [];
        const preFileContents = new Map();
        for (const relPath of preCandidates) {
            const preText = preImages?.get(relPath);
            if (typeof preText === "string" && Buffer.byteLength(preText, "utf8") <= MAX_AST_FILE_BYTES) {
                preItems.push({ relPath, content: preText, z: classifyZone(relPath) });
                preFileContents.set(relPath, preText);
            }
        }
        if (preItems.length > 0) {
            const analyzedPre = await analyzeCheckFileSet(absRoot, preItems, { robloxActive, noCache: true });
            for (const list of analyzedPre.values()) out.push(...list);
            for (const item of preItems) {
                if (item.z === "test" || item.z === "production") {
                    out.push(
                        ...runFileHealthDetectorsCached(item.relPath, item.content, {
                            zone: item.z,
                            diffMode: true,
                            touchedLines: null,
                            noCache: true,
                        }),
                    );
                }
            }
            if (graph) out.push(...detectFloatingPromises(graph, preFileContents));
            out.push(...detectEnvVarDrift(absRoot, preFileContents));
        }
    } catch {
        /* pre-image lookup is best-effort */
    }
    return out;
}

export async function runHealthCheck(repoRoot, opts = {}) {
    const t0 = performance.now();
    const absRoot = resolve(repoRoot),
        contextDir = contextDirFor(absRoot, opts.contextDir);

    const catFilter = buildCategoryFilter(opts.only),
        inFilter = buildPathFilter(opts.in);
    const diff = changedFiles(absRoot, opts.base);
    if (!diff) {
        const err = new Error(
            opts.base ? `Could not resolve git base ref "${opts.base}".` : "Could not inspect git diff.",
        );
        err.code = "GIT_DIFF_FAILED";
        throw err;
    }

    const touchedFiles = filterCheckTouchedFiles(diff.files, inFilter);
    if (touchedFiles.length === 0) return buildEmptyCheckResult({ repoRoot, absRoot, contextDir, diff, opts, t0 });

    const { graph } = resolveGraphOrThrow(repoRoot, opts.contextDir);
    const changedPaths = touchedFiles.map((f) => normPath(f.path));
    const robloxActive = isRobloxAdapterActive(absRoot);
    const prevAstCache = opts.noCache ? {} : (loadHealthAstCache(contextDir) ?? {});
    const deltaUpserts = {};
    const rawFindings = [];

    const { fileContents, touchedLinesByFile, activeItems, modifiedPaths } = await collectCheckTouchedItems(
        absRoot,
        touchedFiles,
        rawFindings,
    );
    const analyzedPost = await analyzeCheckFileSet(absRoot, activeItems, {
        robloxActive,
        noCache: Boolean(opts.noCache),
        prevAstCache,
        deltaUpserts,
    });
    const reinventionItems = collectAnalyzedCheckFindings(activeItems, analyzedPost, rawFindings);
    await runCheckReinventionPass(absRoot, contextDir, reinventionItems, rawFindings);

    rawFindings.push(
        ...runGraphHealthDetectors(absRoot, graph, fileContents, {
            touchedLinesByFile,
            diffMode: true,
            noCache: Boolean(opts.noCache),
        }),
    );
    rawFindings.push(...checkMonolithAccretion(touchedFiles, absRoot));
    checkChangedArtifactLinks(absRoot, graph, new Set(changedPaths), rawFindings);

    const preImageFindings = await collectCheckPreImageFindings(absRoot, modifiedPaths, rawFindings, {
        base: opts.base,
        graph,
        robloxActive,
    });
    if (!opts.stateless && Object.keys(deltaUpserts).length > 0) saveHealthAstCacheDelta(contextDir, deltaUpserts, []);

    const deduped = applyWaivers(dedupeAndSortFindings(rawFindings), { repoRoot: absRoot, fileContents });
    const reg = classifyDiffRegressions(deduped, preImageFindings);
    const { fanIn } = computeFileFanMaps(graph);
    const gitHistory = opts.noGit ? null : analyzeGitHistory(absRoot, contextDir);
    const rankedAll = rankFindingsByRisk(reg.findings, { churnByFile: gitHistory?.files ?? null, fanInByFile: fanIn });
    const score = computeHealthScore(rankedAll, { prodFileCount: Math.max(1, changedPaths.length) });
    const findings = catFilter ? rankedAll.filter(catFilter) : rankedAll;
    const introducedFindings = findings.filter((f) => f.introduced && !f.waived);
    const preExistingCount = findings.filter((f) => !f.introduced && !f.waived).length;
    const ratchet = evaluateRatchet({ scope: "diff", findings, score, failOn: opts.failOn }, null, {
        ratchet: Boolean(opts.ratchet),
        newOnly: Boolean(opts.newOnly),
    });
    if (opts.ratchet)
        ratchet.scopeNote =
            "Diff check evaluates newly introduced findings only; run a full scan to compare repo objective score.";
    const failTarget = opts.newOnly ? introducedFindings : findings;
    const failCheck = evaluateFailThreshold(failTarget, opts.failOn);
    const result = {
        mode: "check",
        scope: "diff",
        basis: diff.basis,
        changedFilesCount: changedPaths.length,
        changedFiles: changedPaths,
        durationMs: Math.round(performance.now() - t0),
        score,
        findings,
        introducedFindings,
        introducedCount: introducedFindings.length,
        preExistingCount,
        ratchet,
        failCheck,
    };
    return result;
}

function hydratePersistedRunScore(latest, prodCount) {
    const score = computeHealthScore(latest?.findings ?? [], { prodFileCount: Math.max(1, prodCount) });
    const obj = latest?.run?.objectiveScore;
    if (typeof obj === "number" && Number.isFinite(obj)) {
        score.objective = Math.round(obj * 10) / 10;
        score.grade =
            score.objective >= 90
                ? "A"
                : score.objective >= 80
                  ? "B"
                  : score.objective >= 70
                    ? "C"
                    : score.objective >= 55
                      ? "D"
                      : "F";
    }
    for (const [dimId, val] of Object.entries(latest?.run?.dimScores ?? {})) {
        if (score.dimensions?.[dimId] && typeof val === "number" && Number.isFinite(val))
            score.dimensions[dimId].score = Math.round(val * 10) / 10;
    }
    return score;
}

export async function runHealthTree(repoRoot, opts = {}) {
    const { absRoot, contextDir, graph } = resolveGraphOrThrow(repoRoot, opts.contextDir);
    const scopeDir = normalizePathPrefix(opts.dir || "");
    const latest = !opts.fresh ? loadLatestHealthRun(contextDir, "repo") : null;
    let findings, score;
    if (latest) {
        findings = latest.findings;
        const prodCount = (graph.nodes ?? []).filter(
            (n) => n.kind === "file" && classifyZone(n.path) === "production",
        ).length;
        score = hydratePersistedRunScore(latest, prodCount);
    } else {
        const scanRes = await runHealthScan(absRoot, { contextDir, stateless: Boolean(opts.stateless) });
        findings = scanRes.findings;
        score = scanRes.score;
    }
    const { fanIn, fanOut } = computeFileFanMaps(graph);
    const gitHistory = opts.noGit ? null : analyzeGitHistory(absRoot, contextDir);
    return {
        mode: "tree",
        ...buildTreemapData(graph, findings, score, {
            fanInByFile: fanIn,
            fanOutByFile: fanOut,
            gitHistory,
            scopeDir: typeof scopeDir === "string" ? scopeDir : "",
            scanned: true,
        }),
    };
}

export function buildHealthTreemapFromSqlite(repoRoot, contextDir, graph) {
    if (!repoRoot || !contextDir || !graph) return null;
    const latest = loadLatestHealthRun(contextDir, "repo");
    const findings = latest?.findings ?? [];
    const prodCount = (graph.nodes ?? []).filter(
        (n) => n.kind === "file" && classifyZone(n.path) === "production",
    ).length;
    const score = latest
        ? hydratePersistedRunScore(latest, prodCount)
        : computeHealthScore(findings, { prodFileCount: Math.max(1, prodCount) });
    const { fanIn, fanOut } = computeFileFanMaps(graph);
    return buildTreemapData(graph, findings, score, {
        fanInByFile: fanIn,
        fanOutByFile: fanOut,
        gitHistory: analyzeGitHistory(resolve(repoRoot), contextDir),
        scanned: Boolean(latest),
    });
}

export function buildHealthSummaryFromSqlite(contextDir) {
    if (!contextDir) return null;
    const latest = loadLatestHealthRun(contextDir, "repo");
    if (!latest) return { scanned: false, open_count: 0, waived_count: 0, by_file: {}, scores: null };
    const byFile = Object.create(null);
    let activeCount = 0,
        waivedCount = 0;
    for (const f of latest.findings) {
        if (f.waived) {
            waivedCount++;
            continue;
        }
        activeCount++;
        const p = normPath(f.file);
        if (!p) continue;
        const sev = f.severity || "low";
        const entry = (byFile[p] ??= {
            count: 0,
            total_issues: 0,
            max_severity: sev,
            zone: classifyZone(p),
            issues: [],
        });
        if ((SEVERITY_ORDER[sev] ?? 0) > (SEVERITY_ORDER[entry.max_severity] ?? 0)) entry.max_severity = sev;
        entry.total_issues = ++entry.count;
        entry.issues.push({
            rule: f.rule,
            detector: f.rule,
            category: f.category,
            severity: sev,
            line: f.line,
            endLine: f.endLine,
            span: f.endLine > f.line ? `L${f.line}-L${f.endLine}` : `L${f.line}`,
            summary: f.message,
            message: f.message,
        });
    }
    for (const entry of Object.values(byFile)) {
        entry.issues.sort(
            (a, b) =>
                (SEVERITY_ORDER[b.severity] ?? 0) - (SEVERITY_ORDER[a.severity] ?? 0) || (a.line ?? 0) - (b.line ?? 0),
        );
        if (entry.issues.length > 50) entry.issues = entry.issues.slice(0, 50);
    }
    return {
        scanned: true,
        run_id: latest.run.id,
        open_count: activeCount,
        waived_count: waivedCount,
        by_file: byFile,
        scores: {
            objective: latest.run.objectiveScore,
            dimensions: latest.run.dimScores,
            waived_count: waivedCount,
            active_count: activeCount,
        },
    };
}

const NEXT_SEVERITY_WEIGHT = Object.freeze({ critical: 10, high: 5, medium: 2.2, low: 0.7, info: 0.2 });
const NEXT_AUTOFIX_RULES = new Set([
    "debug_log",
    "unused_import",
    "over_exported",
    "commented_code",
    "unreachable_code",
    "identical_branch",
    "identical_branches",
    "dead_private_symbol",
    "test_only",
    "luau_deprecated_wait",
]);

export async function runHealthNext(repoRoot, opts = {}) {
    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? Math.min(opts.limit, 25) : 5;
    const scanRes = await runHealthScan(repoRoot, {
        contextDir: opts.contextDir,
        in: opts.in,
        only: opts.only,
        stateless: true,
    });
    const active = (scanRes.findings ?? []).filter((f) => !f.waived);
    const nonNoise = active.filter(
        (f) => !(f.rule === "cognitive_complexity" && (f.severity === "low" || f.severity === "info")),
    );
    const pool = nonNoise.length > 0 ? nonNoise : active;

    const byFile = new Map();
    for (const f of pool) {
        const file = normPath(f.file) || "<repo>";
        let g = byFile.get(file);
        if (!g)
            byFile.set(
                file,
                (g = {
                    file,
                    findings: [],
                    roi: 0,
                    maxSeverity: "info",
                    autofixable: false,
                    autofixRule: null,
                    autofixSeverity: -1,
                    topRule: f.rule,
                }),
            );
        g.findings.push(f);
        const sev = f.severity || "low";
        const sevRank = SEVERITY_ORDER[sev] ?? 0;
        if (sevRank > (SEVERITY_ORDER[g.maxSeverity] ?? 0)) {
            g.maxSeverity = sev;
            g.topRule = f.rule;
        }
        const isFix = Boolean(f.autofixable || NEXT_AUTOFIX_RULES.has(f.rule));
        if (isFix) {
            g.autofixable = true;
            if (sevRank > g.autofixSeverity) {
                g.autofixSeverity = sevRank;
                g.autofixRule = f.rule;
            }
        }
        const blast = Math.max(0, Number(f.blastRadius ?? f.meta?.blastRadius ?? 0));
        const itemRoi = (NEXT_SEVERITY_WEIGHT[sev] ?? 1) * (1 + Math.log2(1 + blast) * 0.4) * (isFix ? 1.4 : 1.0);
        g.roi += itemRoi;
    }

    const items = [...byFile.values()]
        .map((g) => {
            g.findings.sort(
                (a, b) =>
                    (SEVERITY_ORDER[b.severity] ?? 0) - (SEVERITY_ORDER[a.severity] ?? 0) ||
                    (a.line ?? 0) - (b.line ?? 0),
            );
            const first = g.findings[0];
            const s = Number(first?.line || 1),
                e = Number(first?.endLine || s);
            return {
                file: g.file,
                span: e > s ? `L${s}-L${e}` : `L${s}`,
                maxSeverity: g.maxSeverity,
                topRule: g.topRule,
                autofixable: g.autofixable,
                ...(g.autofixRule ? { autofixRule: g.autofixRule } : {}),
                count: g.findings.length,
                roi: Math.round(g.roi * 10) / 10,
                findings: g.findings.slice(0, 8),
            };
        })
        .sort((a, b) => b.roi - a.roi || a.file.localeCompare(b.file))
        .slice(0, limit);

    return {
        mode: "next",
        score: scanRes.score,
        totalActive: active.length,
        items,
    };
}

export async function runHealthFix(repoRoot, opts = {}) {
    const scanRes = await runHealthScan(repoRoot, {
        contextDir: opts.contextDir,
        in: opts.in,
        only: opts.only,
        stateless: true,
        noGit: true,
    });
    const minSevRank = opts.severity ? SEVERITY_ORDER[String(opts.severity).toLowerCase()] : undefined;
    const findings =
        minSevRank !== undefined
            ? (scanRes.findings ?? []).filter(
                  (f) => (SEVERITY_ORDER[String(f.severity || "low").toLowerCase()] ?? 0) >= minSevRank,
              )
            : scanRes.findings;
    return {
        mode: "fix",
        ...(await applyHealthFixes(repoRoot, findings, {
            rule: opts.rule ?? null,
            rules: opts.rules ?? null,
            apply: Boolean(opts.apply),
            test: Boolean(opts.test),
            rollbackOnFail: Boolean(opts.rollbackOnFail),
            contextDir: opts.contextDir ?? null,
        })),
    };
}

export function runHealthTrend(repoRoot, opts = {}) {
    const absRoot = resolve(repoRoot);
    const contextDir = contextDirFor(absRoot, opts.contextDir);
    const scope = opts.scope ?? "repo";
    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 10;
    return { mode: "trend", ...loadHealthTrend(contextDir, { scope, limit }) };
}

export async function runHealthReview(repoRoot, opts = {}) {
    const { absRoot, contextDir, graph } = resolveGraphOrThrow(repoRoot, opts.contextDir);
    if (opts.importFile != null) {
        return importHealthReview(absRoot, contextDir, graph, opts.importFile, {
            fromStdin: Boolean(opts.importFromStdin),
            isPayload: Boolean(opts.importIsPayload),
        });
    }
    if (opts.prepare) {
        const diffFiles = opts.diff
            ? (changedFiles(absRoot, typeof opts.diff === "string" ? opts.diff : opts.base)?.files ?? [])
            : null;
        return prepareHealthReview(absRoot, graph, {
            diffFiles,
            maxFiles: opts.top ?? 20,
            lenses: opts.lenses ?? null,
        });
    }
    return getLatestHealthReview(contextDir);
}
