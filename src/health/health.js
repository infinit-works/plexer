/**
 * Core orchestrator and programmatic SDK for `plexer health`.
 */
import { resolve } from "node:path";
import { changedFiles } from "../blast/diff.js";
import { analyzeGitHistory } from "../blast/history.js";
import { contextDirFor } from "../context/node-file.js";
import { fileReader, fmtLine } from "../util/span.js";
import { moveFileOrDir, runAutofix, warmAutofixGrammars } from "./autofix.js";
import { generateConcerns } from "./concerns.js";
import {
    ALL_CATEGORIES,
    AVAILABLE_DIRECTIVE_PHASES,
    DETECTOR_CATEGORY,
    ISSUE_STATUS,
    MECHANICAL_DIMENSIONS,
    SUBJECTIVE_DIMENSIONS,
    buildAgentLoopPrompt,
    normalizeDimensionKey,
} from "./constants.js";
import { detectDuplicates } from "./duplicates.js";
import { buildUndirectedFileAdjacency, runGraphChecks } from "./graph-checks.js";
import {
    computeHealthConfigSignature,
    loadHealthGraph,
    loadHealthScanCache,
    readSqliteFileHashes,
    saveHealthScanCache,
} from "./incremental.js";
import {
    computeFixerLeverage,
    computeHeadline,
    computeReminders,
    computeWorkLanes,
} from "./narrative.js";
import {
    annotatePlanIssues,
    buildExecutionQueue,
    buildTriageStagePrompt,
     compareIssuesByPriority,
    demotePlanItemsToBacklog,
    managePlanCluster,
    managePlanPolicy,
    manageScanGate,
    matchIssueIds,
    promotePlanItems,
    pruneExcludedIssues,
    reopenIssues,
    reorderPlanQueue,
    repairStateFromPlan,
    resetLivingPlan,
    resolveIssues,
    skipIssues,
    suppressIssues,
    unskipIssues,
    updateTriageStage,
} from "./queue.js";
import {
    detectReviewCoverage,
    importReview,
    mergeReviewBatches,
    prepareReview,
    runReviewBatches,
    runTriageStages,
} from "./review.js";
import { computeScoreSnapshot, emitScorecardBadge } from "./scoring.js";
import { runSourceChecks } from "./source-checks.js";
import {
    appendScoreHistory,
    computeIssueFingerprints,
    detectGitContext,
    emptyHealthConfig,
    generateCommitLogPrBody,
    healthDir,
    loadHealthConfig,
    loadHealthState,
    loadLivingPlan,
    mergeScanIntoState,
    recordCommitLog,
    saveHealthConfig,
    saveHealthState,
    saveLivingPlan,
} from "./state.js";
import { generateHealthTreemapHtml, generateHealthTreeText } from "./viz.js";
import {
    SCORED_ZONES,
    VALID_ZONES,
    classifyZone,
    createSuppressionLedger,
    createZoneClassifier,
    loadIgnoreRules,
} from "./zones.js";

function createTrackedLineReader(rootDir, suppressionLedger = null) {
    const rawReader = fileReader(rootDir);
    if (!suppressionLedger) return rawReader;
    return (relPath) => {
        const lines = rawReader(relPath);
        if (lines && Array.isArray(lines) && !lines._suppressionLedger) {
            Object.defineProperties(lines, {
                _suppressionLedger: {
                    value: suppressionLedger,
                    enumerable: false,
                    configurable: true,
                },
                _relPath: {
                    value: relPath,
                    enumerable: false,
                    configurable: true,
                },
            });
        }
        return lines;
    };
}

function parseCategorySet(onlyOpt, skipOpt) {
    let set = new Set(ALL_CATEGORIES);
    if (onlyOpt) {
        const list = (Array.isArray(onlyOpt) ? onlyOpt : String(onlyOpt).split(","))
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean);
        if (list.length > 0) set = new Set(list);
    }
    if (skipOpt) {
        const list = (Array.isArray(skipOpt) ? skipOpt : String(skipOpt).split(","))
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean);
        for (const s of list) set.delete(s);
    }
    return set;
}

export function buildZoneMap(graph, config, rootDir = null) {
    const map = new Map();
    const zoneOverrides = config?.zones || {};
    const classify = createZoneClassifier(zoneOverrides, rootDir);
    for (const node of graph.nodes) {
        if (node.kind === "file") {
            let zone = classify(node.path);
            if (zone === "production" && node.dependency === true) {
                const norm = String(node.path || "").replace(/\\/g, "/").replace(/^\.\//, "");
                const hasExplicitOverride = Boolean(
                    zoneOverrides[norm] ||
                    Object.keys(zoneOverrides).some((p) => {
                        const clean = p.replace(/\\/g, "/").replace(/\/+$/, "");
                        return norm === clean || norm.startsWith(`${clean}/`);
                    }),
                );
                if (!hasExplicitOverride)
                    zone = "vendor";
            }
            map.set(node.path, zone);
        }
    }
    return map;
}

function countScoredFiles(graph, zoneMap) {
    let count = 0;
    for (const n of graph.nodes) {
        if (n.kind === "file" && SCORED_ZONES.has(zoneMap.get(n.path) || "production")) {
            count += 1;
        }
    }
    return count;
}

function scaleScopedPotentials(graph, zoneMap, fileFilter, potentials) {
    let totalScoredCount = 0;
    let scopedScoredCount = 0;
    for (const n of graph.nodes) {
        if (n.kind === "file" && SCORED_ZONES.has(zoneMap.get(n.path) || "production")) {
            totalScoredCount += 1;
            if (fileFilter(n.path)) scopedScoredCount += 1;
        }
    }
    if (totalScoredCount > 0) {
        const ratio = scopedScoredCount / totalScoredCount;
        for (const k of Object.keys(potentials)) {
            if (potentials[k] > 0) potentials[k] = Math.max(1, Math.round(potentials[k] * ratio));
        }
    }
}

/**
 * Run all enabled mechanical detectors over `graph` and `rootDir`.
 */
function buildMechanicalScopeFilter(rootDir, opts) {
    const rawIn = opts.in || (opts.scanPath && opts.scanPath !== "." ? opts.scanPath : null);
    const inPrefixes = rawIn
        ? (Array.isArray(rawIn) ? rawIn : [rawIn]).map((p) =>
              String(p).replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, ""),
          )
        : null;

    let diffFileSet = null;
    if (opts.diff) {
        const base = typeof opts.diff === "string" ? opts.diff : opts.base;
        const diffRes = changedFiles(rootDir, base);
        if (diffRes && Array.isArray(diffRes.files)) {
            diffFileSet = new Set(diffRes.files.map((d) => d.path));
        }
    }

    const detectorFilter = opts.detector
        ? new Set(
              (Array.isArray(opts.detector) ? opts.detector : String(opts.detector).split(","))
                  .map((s) => s.trim().toLowerCase())
                  .filter(Boolean),
          )
        : null;

    const fileFilter =
        inPrefixes?.length || diffFileSet
            ? (rel) => {
                  const f = (rel || "").replace(/\\/g, "/");
                  if (inPrefixes?.length && !inPrefixes.some((p) => f === p || f.startsWith(`${p}/`))) return false;
                  if (diffFileSet && !diffFileSet.has(rel)) return false;
                  return true;
              }
            : null;

    return { inPrefixes, diffFileSet, detectorFilter, fileFilter };
}

function issueMatchesMechanicalScope(iss, { detectorFilter, inPrefixes, diffFileSet }) {
    if (detectorFilter?.size > 0) {
        if (!detectorFilter.has(iss.detector.toLowerCase()) && !detectorFilter.has((iss.category || "").toLowerCase())) {
            return false;
        }
    }
    if (inPrefixes?.length > 0) {
        const f = (iss.file || "").replace(/\\/g, "/");
        if (!inPrefixes.some((p) => f === p || f.startsWith(`${p}/`))) return false;
    }
    if (diffFileSet && !diffFileSet.has(iss.file) && !(iss.partner_file && diffFileSet.has(iss.partner_file))) {
        return false;
    }
    return true;
}

const GIT_HISTORY_DETECTORS = new Set(["duplicates", "temporal_coupling", "hotspots"]);

function narrowCategoriesForDetectorFilter(enabledCategories, detectorFilter, hasExplicitOnly) {
    if (hasExplicitOnly || !detectorFilter || detectorFilter.size === 0) return enabledCategories;
    const narrowed = new Set();
    for (const raw of detectorFilter) {
        const norm = raw.replace(/-/g, "_");
        if (DETECTOR_CATEGORY[norm]) narrowed.add(DETECTOR_CATEGORY[norm]);
        else if (enabledCategories.has(norm)) narrowed.add(norm);
    }
    if (narrowed.size === 0) return enabledCategories;
    for (const cat of [...enabledCategories]) {
        if (!narrowed.has(cat)) enabledCategories.delete(cat);
    }
    return enabledCategories;
}

function shouldComputeGitHistory(enabledCategories, detectorFilter) {
    if (detectorFilter && detectorFilter.size > 0) {
        for (const raw of detectorFilter) {
            const norm = raw.replace(/-/g, "_");
            if (GIT_HISTORY_DETECTORS.has(norm) || norm === "coupling" || norm === "cohesion" || norm === "duplicates") {
                return true;
            }
        }
        return false;
    }
    return (
        enabledCategories.has("duplicates") ||
        enabledCategories.has("coupling") ||
        enabledCategories.has("cohesion")
    );
}

function prepareIncrementalScanCache(graph, rootDir, config, zoneMap, ignoreRules, scope, opts) {
    if (!rootDir || !opts.contextDir) return { scanCache: null, canWriteCache: false };
    const canReadCache = Boolean(!opts.only && !opts.skip && !scope.detectorFilter);
    if (!canReadCache) return { scanCache: null, canWriteCache: false };
    // Allow read-only `scan-cache.json` lookups on `--stateless`, `--diff`, and `--in`,
    // while only writing back on full stateful scans.
    const canWriteCache = Boolean(!opts.stateless && !opts.readOnly && !scope.fileFilter);

    const sqliteMeta = readSqliteFileHashes(opts.contextDir);
    if (sqliteMeta && sqliteMeta.fileHashes.size > 0) {
        if (!graph.fileHashes) {
            Object.defineProperty(graph, "fileHashes", { value: sqliteMeta.fileHashes, configurable: true });
        }
        for (const n of graph.nodes || []) {
            if (n.kind === "file" && !n.body_hash) {
                const bh = sqliteMeta.fileHashes.get(n.path);
                if (bh) n.body_hash = bh;
            }
        }
    }
    const scanCache = loadHealthScanCache(opts.contextDir, computeHealthConfigSignature(config, zoneMap, ignoreRules));
    if (scanCache && sqliteMeta) scanCache.graphVersion = sqliteMeta.graphVersion;
    return { scanCache, canWriteCache };
}

export function runMechanicalDetectors(graph, rootDir, config, opts = {}) {
    const scope = buildMechanicalScopeFilter(rootDir, opts);
    const enabledCategories = narrowCategoriesForDetectorFilter(parseCategorySet(opts.only, opts.skip), scope.detectorFilter, Boolean(opts.only));
    const zoneMap = opts.zoneMap || buildZoneMap(graph, config, rootDir);
    const suppressionLedger = opts.suppressionLedger || createSuppressionLedger();
    const ignoreRules = loadIgnoreRules(rootDir, config?.excludes || [], suppressionLedger);
    const readLines = createTrackedLineReader(rootDir, suppressionLedger);
    const repoState = { strippedByFile: new Map() };

    const baseOut = {
        zoneMap, ignoreRules, readLines, suppressionLedger,
        scannedCategories: enabledCategories, scannedDetectors: scope.detectorFilter, fileFilter: scope.fileFilter,
    };
    if (scope.diffFileSet && scope.diffFileSet.size === 0) return { issues: [], potentials: {}, ...baseOut };

    const gitHistory = opts.gitHistory ||
        (rootDir && shouldComputeGitHistory(enabledCategories, scope.detectorFilter) ? analyzeGitHistory(rootDir, opts.contextDir || null) : null);
    const allIssues = [];
    const potentials = {};

    const { scanCache, canWriteCache } = prepareIncrementalScanCache(graph, rootDir, config, zoneMap, ignoreRules, scope, opts);

    if (enabledCategories.has("duplicates") && (!scope.detectorFilter || scope.detectorFilter.has("duplicates"))) {
        const dupRes = detectDuplicates(graph, readLines, zoneMap, ignoreRules, gitHistory, scope.fileFilter, {
            scanCache,
            rootDir,
            repoState,
        });
        allIssues.push(...dupRes.issues);
        potentials.duplicates = dupRes.potential;
    }

    const graphRes = runGraphChecks(graph, readLines, zoneMap, ignoreRules, enabledCategories, config, {
        rootDir, contextDir: opts.contextDir || null, plan: opts.plan || null,
        fileFilter: scope.fileFilter, inScoped: Boolean(scope.inPrefixes?.length),
        detectorFilter: scope.detectorFilter, gitHistory, scanCache, repoState,
    });
    allIssues.push(...graphRes.issues);
    Object.assign(potentials, graphRes.potentials);

    if (scope.fileFilter) scaleScopedPotentials(graph, zoneMap, scope.fileFilter, potentials);

    const srcRes = runSourceChecks(graph, readLines, zoneMap, ignoreRules, enabledCategories, scope.fileFilter, scope.detectorFilter, {
        scanCache,
        rootDir,
        repoState,
    });
    allIssues.push(...srcRes.issues);
    Object.assign(potentials, srcRes.potentials);
    if (scanCache && canWriteCache) saveHealthScanCache(opts.contextDir, scanCache);

    return { issues: allIssues.filter((iss) => issueMatchesMechanicalScope(iss, scope)), potentials, ...baseOut };
}

/**
 * Main programmatic entry point (`plexer.health(dir, opts)`).
 * Supports both stateful loop actions (`action`: `"scan"`, `"next"`, `"backlog"`, `"status"`,
 * `"show"`, `"resolve"`, `"suppress"`, `"plan"`, `"review"`, `"autofix"`, `"move"`, `"tree"`,
 * `"viz"`, `"detect"`, `"zone"`, `"exclude"`, `"directives"`, `"config"`, `"prompt"`) and
 * one-shot queries (`opts.diff`, `opts.in`, `opts.only`).
 */
function parseHealthConfigValue(key, rawValue) {
    if (key === "layers" && typeof rawValue === "string") {
        return rawValue.split(",").map((s) => s.trim()).filter(Boolean);
    }
    if (rawValue === "true") return true;
    if (rawValue === "false") return false;
    if (typeof rawValue === "string" && rawValue.trim() !== "" && !Number.isNaN(Number(rawValue))) {
        return Number(rawValue);
    }
    return rawValue;
}

function handleConfigSubAction(contextDir, config, opts) {
    const sub = (opts.subAction || "show").toLowerCase();
    if (sub === "set" && opts.key) {
        config[opts.key] = parseHealthConfigValue(opts.key, opts.value);
        saveHealthConfig(contextDir, config);
    } else if (sub === "unset" && opts.key) {
        const defaults = emptyHealthConfig();
        if (Object.prototype.hasOwnProperty.call(defaults, opts.key)) config[opts.key] = defaults[opts.key];
        else delete config[opts.key];
        saveHealthConfig(contextDir, config);
    }
    return { action: "config", sub_action: sub, key: opts.key || null, config };
}

function handleExcludeSubAction(contextDir, config, state, plan, opts) {
    const target = String(opts.target || "").trim();
    let pruneRes = { removed_ids: [], purged_plan_count: 0 };
    if (target) {
        if (!config.excludes.includes(target)) config.excludes.push(target);
        config.needs_rescan = true;
        saveHealthConfig(contextDir, config);
        pruneRes = pruneExcludedIssues(state, plan, target);
        if (pruneRes.removed_ids.length > 0) {
            saveHealthState(contextDir, state);
            saveLivingPlan(contextDir, plan);
        }
    }
    return {
        action: "exclude",
        excluded: target,
        excludes: config.excludes,
        removed_count: pruneRes.removed_ids.length,
        removed_ids: pruneRes.removed_ids,
        purged_plan_count: pruneRes.purged_plan_count,
    };
}

function handleDirectivesSubAction(contextDir, config, opts) {
    const sub = (opts.subAction || "show").toLowerCase();
    if (sub === "set" && opts.phase && opts.message) {
        config.directives[opts.phase] = opts.message;
        saveHealthConfig(contextDir, config);
    } else if (sub === "unset" && opts.phase) {
        delete config.directives[opts.phase];
        saveHealthConfig(contextDir, config);
    }
    return { action: "directives", available_phases: AVAILABLE_DIRECTIVE_PHASES, directives: config.directives };
}

function handleHealthConfigAction(action, contextDir, config, state, plan, opts) {
    if (action === "config") return handleConfigSubAction(contextDir, config, opts);
    if (action === "exclude") return handleExcludeSubAction(contextDir, config, state, plan, opts);
    if (action === "directives") return handleDirectivesSubAction(contextDir, config, opts);
    return null;
}

function restampZoneOnStateIssues(state, cleanTarget, resolveNextZone) {
    let restampedCount = 0;
    for (const iss of Object.values(state.issues || {})) {
        if (iss.file && (iss.file === cleanTarget || iss.file.startsWith(`${cleanTarget}/`))) {
            iss.zone = resolveNextZone(iss.file);
            restampedCount += 1;
        }
    }
    return restampedCount;
}

function handleHealthZoneAction(contextDir, rootDir, graph, config, state, opts) {
    const sub = (opts.subAction || "show").toLowerCase();
    let restampedCount = 0;

    if (sub === "set" && opts.target && opts.zone) {
        if (!VALID_ZONES.has(opts.zone)) {
            throw new Error(`Invalid zone "${opts.zone}" — must be one of: ${[...VALID_ZONES].join(", ")}`);
        }
        const cleanTarget = opts.target.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
        config.zones[cleanTarget] = opts.zone;
        saveHealthConfig(contextDir, config);
        restampedCount = restampZoneOnStateIssues(state, cleanTarget, () => opts.zone);
        if (restampedCount > 0) saveHealthState(contextDir, state);
    } else if (sub === "clear" && opts.target) {
        const normTarget = opts.target.replace(/\\/g, "/").replace(/^\.\//, "");
        const cleanTarget = normTarget.replace(/\/+$/, "");
        delete config.zones[normTarget];
        delete config.zones[cleanTarget];
        saveHealthConfig(contextDir, config);
        restampedCount = restampZoneOnStateIssues(state, cleanTarget, (f) => classifyZone(f, config.zones, rootDir));
        if (restampedCount > 0) saveHealthState(contextDir, state);
    }

    const updatedZoneMap = buildZoneMap(graph, config, rootDir);
    const counts = {};
    const filesByZone = {};
    for (const [f, z] of updatedZoneMap.entries()) {
        counts[z] = (counts[z] || 0) + 1;
        if (!filesByZone[z]) filesByZone[z] = [];
        filesByZone[z].push(f);
    }
    return { action: "zone", sub_action: sub, restamped_issues: restampedCount, counts, overrides: config.zones, files_by_zone: filesByZone };
}

function handlePlanCommitLogSubAction(root, contextDir, state, plan, config, opts) {
    const cSub = (opts.commitAction || "status").toLowerCase();
    const scores = computeScoreSnapshot(state);
    if (cSub === "record") {
        const entry = recordCommitLog(root, plan, opts, state, config, scores);
        saveLivingPlan(contextDir, plan);
        return {
            action: "plan_commit_log",
            sub_action: "record",
            recorded: entry,
            uncommitted_resolved: plan.uncommitted_resolved,
        };
    }
    if (cSub === "history") {
        const top = Number(opts.max || opts.count) || 10;
        const logList = Array.isArray(plan.commit_log) ? plan.commit_log : [];
        return {
            action: "plan_commit_log",
            sub_action: "history",
            total_commits: logList.length,
            records: logList.slice(-top).reverse(),
        };
    }
    if (cSub === "pr") {
        return {
            action: "plan_commit_log",
            sub_action: "pr",
            pr_markdown: generateCommitLogPrBody(plan, state, scores),
        };
    }
    const git = detectGitContext(root);
    const committedCount = (plan.commit_log || []).reduce((acc, r) => acc + (r.issue_ids?.length || 0), 0);
    return {
        action: "plan_commit_log",
        sub_action: "status",
        git,
        commit_pr: config.commit_pr || null,
        uncommitted_count: (plan.uncommitted_resolved || []).length,
        committed_count: committedCount,
        uncommitted_resolved: plan.uncommitted_resolved,
        commit_log: plan.commit_log,
    };
}

const PLAN_QUEUE_MUTATION_HANDLERS = {
    reset: (contextDir, state, plan) => {
        const res = resetLivingPlan(state, plan);
        saveLivingPlan(contextDir, plan);
        return { action: "plan_reset", ...res };
    },
    resolve: (contextDir, state, plan, opts) => {
        const res = resolveIssues(state, plan, opts.patterns || [], opts);
        const scores = computeScoreSnapshot(state);
        if (res.status === "resolved") {
            appendScoreHistory(state, scores, "resolve");
            saveHealthState(contextDir, state);
            saveLivingPlan(contextDir, plan);
        }
        return { action: "plan_resolve", ...res, scores };
    },
    skip: (contextDir, state, plan, opts) => {
        const res = skipIssues(state, plan, opts.patterns || [], opts);
        const scores = computeScoreSnapshot(state);
        if (res.skipped_ids && res.skipped_ids.length > 0) {
            appendScoreHistory(state, scores, "skip");
            saveHealthState(contextDir, state);
            saveLivingPlan(contextDir, plan);
        }
        return { action: "plan_skip", ...res, scores };
    },
    reopen: (contextDir, state, plan, opts) => {
        const res = reopenIssues(state, plan, opts.patterns || []);
        const scores = computeScoreSnapshot(state);
        saveHealthState(contextDir, state);
        saveLivingPlan(contextDir, plan);
        return { action: "plan_reopen", ...res, scores };
    },
    unskip: (contextDir, state, plan, opts) => {
        const res = unskipIssues(state, plan, opts.patterns || []);
        const scores = computeScoreSnapshot(state);
        saveHealthState(contextDir, state);
        saveLivingPlan(contextDir, plan);
        return { action: "plan_unskip", ...res, scores };
    },
    promote: (contextDir, state, plan, opts) => {
        const res = promotePlanItems(state, plan, opts.patterns || [], opts.position || "top", opts.target || null);
        saveLivingPlan(contextDir, plan);
        return { action: "plan_promote", ...res };
    },
    backlog: (contextDir, state, plan, opts) => {
        const res = demotePlanItemsToBacklog(state, plan, opts.patterns || []);
        saveLivingPlan(contextDir, plan);
        return { action: "plan_backlog", ...res };
    },
    reorder: (contextDir, state, plan, opts) => {
        const res = reorderPlanQueue(state, plan, opts.patterns || [], opts.position || "top", opts.target, opts);
        saveLivingPlan(contextDir, plan);
        return { action: "plan_reorder", ...res };
    },
};

function handlePlanQueueMutationSubAction(sub, contextDir, state, plan, opts) {
    if (sub === "describe" || sub === "note") {
        const payload = sub === "describe"
            ? { description: opts.description ?? opts.text ?? opts.note ?? "" }
            : { note: opts.note ?? opts.text ?? opts.description ?? "" };
        const res = annotatePlanIssues(state, plan, opts.patterns || [], payload);
        saveHealthState(contextDir, state);
        saveLivingPlan(contextDir, plan);
        return { action: `plan_${sub}`, ...res };
    }
    const handler = PLAN_QUEUE_MUTATION_HANDLERS[sub];
    return handler ? handler(contextDir, state, plan, opts) : null;
}

function handleHealthPlanAction(root, contextDir, state, plan, config, totalProdFiles, opts) {
    const sub = (opts.subAction || "show").toLowerCase();
    const queueMutation = handlePlanQueueMutationSubAction(sub, contextDir, state, plan, opts);
    if (queueMutation) return queueMutation;

    if (sub === "policy") {
        const pSub = opts.policyAction || opts.clusterAction || "list";
        const ruleOrIdx =
            opts.rule ??
            opts.target ??
            (Array.isArray(opts.patterns) && opts.patterns.length > 0
                ? opts.patterns.join(" ")
                : null);
        const res = managePlanPolicy(plan, pSub, ruleOrIdx, config);
        saveLivingPlan(contextDir, plan);
        saveHealthConfig(contextDir, config);
        return { action: "plan_policy", ...res };
    }
    if (sub === "scan-gate") {
        const res = manageScanGate(state, plan, opts);
        if (res.ok) saveLivingPlan(contextDir, plan);
        return { action: "plan_scan_gate", ...res };
    }
    if (sub === "repair-state") {
        const res = repairStateFromPlan(state, plan);
        saveHealthState(contextDir, state);
        return { action: "plan_repair_state", ...res };
    }
    if (sub === "cluster") {
        const cRes = managePlanCluster(
            state,
            plan,
            opts.clusterAction || "list",
            opts.clusterName,
            opts.patterns || [],
            { ...opts, rootDir: root },
        );
        saveLivingPlan(contextDir, plan);
        return { action: "plan_cluster", ...cRes };
    }
    if (sub === "focus") {
        plan.focus_cluster = !opts.clusterName || opts.clusterName === "clear" ? null : opts.clusterName;
        saveLivingPlan(contextDir, plan);
        return { action: "plan_focus", focus_cluster: plan.focus_cluster };
    }
    if (sub === "triage") {
        if (opts.stagePrompt) {
            const prompt = buildTriageStagePrompt(opts.stagePrompt, state, plan);
            return {
                action: "plan_triage",
                stage: String(opts.stagePrompt).toLowerCase(),
                stage_prompt: prompt,
                prompt,
                triage: plan.triage,
            };
        }
        if (opts.runStages) {
            return runTriageStages(root, contextDir, state, plan, opts).then((res) => {
                saveLivingPlan(contextDir, plan);
                return res;
            });
        }
        const res = updateTriageStage(plan, opts, state);
        saveLivingPlan(contextDir, plan);
        return { action: "plan_triage", ...res };
    }
    if (sub === "commit-log") {
        return handlePlanCommitLogSubAction(root, contextDir, state, plan, config, opts);
    }
    const scores = computeScoreSnapshot(state);
    const queue = buildExecutionQueue(state, plan, { count: opts.count || 15, totalProdFiles, scores });
    return { action: "plan", plan, queue, scores };
}

function buildShowDimensionResponse(state, firstPat, lowerPat, opts) {
    const normDimKey = firstPat ? normalizeDimensionKey(firstPat) : "";
    const isMechDim = Boolean(firstPat && MECHANICAL_DIMENSIONS[lowerPat]);
    const isSubjDim = Boolean(normDimKey && SUBJECTIVE_DIMENSIONS[normDimKey]);
    if (!isMechDim && !isSubjDim) return null;
    const scores = computeScoreSnapshot(state);
    const dimId = isMechDim ? lowerPat : normDimKey;
    const dimScoreObj = isMechDim ? scores.mechanical_dimensions[dimId] : scores.subjective_dimensions[dimId];
    const detSet = isMechDim ? new Set(MECHANICAL_DIMENSIONS[dimId].detectors) : new Set(["review"]);
    const dimIssues = Object.values(state.issues || {}).filter((iss) => {
        if (opts.status && iss.status !== opts.status.toLowerCase()) return false;
        if (isMechDim) return iss.detector !== "review" && (iss.dimension ? iss.dimension === dimId : detSet.has(iss.detector));
        return iss.detector === "review" && normalizeDimensionKey(iss.dimension) === dimId;
    });
    return {
        action: "show",
        view: "dimension",
        dimension: dimScoreObj,
        context: state.dimension_contexts?.[dimId] || null,
        count: dimIssues.length,
        items: dimIssues,
    };
}

function filterChronicShowItems(state, items) {
    const hasAnyReopenCount = Object.values(state.issues || {}).some((i) => (i.reopen_count || 0) > 0);
    return items.filter((iss) =>
        hasAnyReopenCount
            ? (iss.reopen_count || 0) >= 2
            : (iss.reopen_count || 0) >= 2 ||
              Number(iss.last_seen_scan || 1) - Number(iss.first_seen_scan || 1) >= 1,
    );
}

function applyShowNoiseBudget(items, config, opts) {
    if (opts.noBudget) return items;
    const perDetBudget = Number(config?.issue_noise_budget ?? 10);
    const globalBudget = Number(config?.issue_noise_global_budget ?? 0);
    let budgeted = items;
    if (perDetBudget > 0) {
        const detCounts = new Map();
        budgeted = budgeted.filter((iss) => {
            const c = detCounts.get(iss.detector) || 0;
            if (c >= perDetBudget) return false;
            detCounts.set(iss.detector, c + 1);
            return true;
        });
    }
    return globalBudget > 0 && budgeted.length > globalBudget ? budgeted.slice(0, globalBudget) : budgeted;
}

function enrichShowItemsWithCode(items, readLines) {
    return items.map((iss) => {
        const fLines = iss.file ? readLines(iss.file) : null;
        if (!fLines || fLines.length === 0) return iss;
        const sLine = Math.max(1, (iss.line || 1) - 1);
        const eLine = Math.min(fLines.length, (iss.end_line || iss.line || 1) + 2);
        const excerpt = [];
        for (let ln = sLine; ln <= eLine; ln++) excerpt.push(fmtLine(ln, fLines[ln - 1]));
        return { ...iss, code_excerpt: excerpt.join("\n") };
    });
}

function summarizeShowItemsByDetector(items) {
    const groups = new Map();
    for (const iss of items) {
        const det = iss.detector || "unknown";
        let g = groups.get(det);
        if (!g) {
            g = {
                detector: det,
                category: iss.category || DETECTOR_CATEGORY[det] || "other",
                dimension: iss.dimension || "code_quality",
                tier: iss.tier || "T3",
                count: 0,
                high_count: 0,
                suspect_held: 0,
                files: new Set(),
            };
            groups.set(det, g);
        }
        g.count += 1;
        if (iss.severity === "high" || iss.severity === "critical") g.high_count += 1;
        if (iss.suspect_hold) g.suspect_held += 1;
        if (iss.file) g.files.add(iss.file);
    }
    return [...groups.values()]
        .map((g) => ({
            detector: g.detector,
            category: g.category,
            dimension: g.dimension,
            tier: g.tier,
            count: g.count,
            high_count: g.high_count,
            suspect_held: g.suspect_held,
            file_count: g.files.size,
        }))
        .sort((a, b) => b.count - a.count || a.detector.localeCompare(b.detector));
}

function handleHealthShowAction(graph, state, config, zoneMap, readLines, opts) {
    const firstPat = opts.patterns && opts.patterns.length === 1 ? String(opts.patterns[0]).trim() : "";
    const lowerPat = firstPat.toLowerCase();

    if (lowerPat === "concerns") {
        const concerns = generateConcerns(state, graph, zoneMap);
        return {
            action: "show",
            view: "concerns",
            count: concerns.length,
            concerns,
            dismissed_count: Object.keys(state.concern_dismissals || {}).length,
        };
    }

    const dimResp = buildShowDimensionResponse(state, firstPat, lowerPat, opts);
    if (dimResp) return dimResp;

    const statusFilter = opts.status ? new Set([opts.status.toLowerCase()]) : null;
    const patterns = lowerPat === "by-detector" ? [] : opts.patterns || [];
    const ids =
        patterns.length > 0
            ? matchIssueIds(state, patterns, statusFilter)
            : Object.keys(state.issues || {}).filter((id) => !statusFilter || statusFilter.has(state.issues[id].status));
    let items = ids.map((id) => state.issues[id]).filter(Boolean);
    if (opts.chronic) items = filterChronicShowItems(state, items);

    items.sort((a, b) => compareIssuesByPriority(a, b));
    const totalBeforeBudget = items.length;
    const byDetector = summarizeShowItemsByDetector(items);

    if (opts.byDetector || opts.by_detector || opts.group === "detector" || lowerPat === "by-detector") {
        return {
            action: "show",
            view: "by_detector",
            status_filter: opts.status || "all",
            total_matching: totalBeforeBudget,
            detector_count: byDetector.length,
            by_detector: byDetector,
            count: totalBeforeBudget,
            items: opts.max === "all" ? items : items.slice(0, Number(opts.max) || 0),
        };
    }

    items = applyShowNoiseBudget(items, config, opts);
    const sliced = opts.max && opts.max !== "all" ? items.slice(0, Number(opts.max)) : items;
    const enriched = opts.code ? enrichShowItemsWithCode(sliced, readLines) : sliced;

    return {
        action: "show",
        view: "issues",
        chronic: Boolean(opts.chronic),
        no_budget: Boolean(opts.noBudget),
        total_matching: totalBeforeBudget,
        hidden_by_budget: Math.max(0, totalBeforeBudget - items.length),
        by_detector: byDetector,
        count: enriched.length,
        items: enriched,
    };
}

function handleHealthReviewAction(root, contextDir, graph, state, config, plan, zoneMap, readLines, totalProdFiles, opts) {
    if (opts.runBatches) {
        return runReviewBatches(
            root,
            contextDir,
            graph,
            state,
            config,
            zoneMap,
            readLines,
            totalProdFiles,
            { ...opts, plan },
        ).then((res) => {
            const scores = computeScoreSnapshot(state);
            if (res.status === "imported" || res.status === "target_anchored_reset") {
                appendScoreHistory(state, scores, "review_import");
                saveHealthState(contextDir, state);
                if (!opts.noBadge) emitScorecardBadge(contextDir, scores, state);
            }
            return {
                ...res,
                scores,
                review_coverage: detectReviewCoverage(state, totalProdFiles),
            };
        });
    }
    if (opts.prepare) {
        const prep = prepareReview(contextDir, graph, state, zoneMap, readLines, { ...opts, rootDir: root, plan });
        saveHealthState(contextDir, state);
        return { action: "review_prepare", ...prep };
    }
    if (opts.merge) {
        const merged = mergeReviewBatches(opts.mergeDir || healthDir(contextDir), {
            similarity: opts.similarity,
        });
        return { action: "review_merge", merged };
    }
    if (opts.importFile || opts.importPayload) {
        const imp = importReview(state, config, opts.importPayload || resolve(root, opts.importFile), {
            contextDir,
            allowPartial: opts.allowPartial,
            manualOverride: opts.manualOverride,
            attestedExternal: opts.attestedExternal,
            strictGuard: opts.strictGuard,
            attest: opts.attest,
            totalProdFiles,
        });
        const scores = computeScoreSnapshot(state);
        if (imp.status === "imported" || imp.status === "target_anchored_reset") {
            appendScoreHistory(state, scores, "review_import");
            saveHealthState(contextDir, state);
            if (!opts.noBadge) emitScorecardBadge(contextDir, scores, state);
        }
        return {
            action: "review_import",
            ...imp,
            scores,
            review_coverage: detectReviewCoverage(state, totalProdFiles),
        };
    }
    const prep = prepareReview(contextDir, graph, state, zoneMap, readLines, { ...opts, rootDir: root, plan });
    saveHealthState(contextDir, state);
    return { action: "review_prepare", ...prep };
}

function buildGraphPresenceMaps(graph) {
    const graphFilePaths = new Set();
    const graphSymbolsByFile = new Map();
    for (const n of graph?.nodes || []) {
        const normPath = String(n.path || "").replace(/\\/g, "/").replace(/^\.\//, "");
        if (!normPath) continue;
        if (n.kind === "file") {
            graphFilePaths.add(normPath);
        } else if (n.name) {
            let set = graphSymbolsByFile.get(normPath);
            if (!set) {
                set = new Set();
                graphSymbolsByFile.set(normPath, set);
            }
            set.add(n.name);
            if (n.name.includes(".")) set.add(n.name.split(".").pop());
            if (n.name.includes(":")) set.add(n.name.split(":").pop());
        }
    }
    return { graphFilePaths, graphSymbolsByFile };
}

function ensureInitialHealthScan(graph, root, contextDir, config, state, plan, opts, persist = false) {
    if ((state.scan_count || 0) === 0) {
        const det = runMechanicalDetectors(graph, root, config, { ...opts, contextDir, plan });
        const gitCtx = detectGitContext(root);
        const merged = mergeScanIntoState(state, det.issues, det.potentials, plan, {
            ...opts,
            scannedCategories: det.scannedCategories,
            scannedDetectors: det.scannedDetectors,
            fileFilter: det.fileFilter,
            suppressions: config.suppressions,
            suppressionLedger: det.suppressionLedger,
            gitHead: gitCtx.head_sha,
            dirty: gitCtx.has_uncommitted,
        });
        Object.assign(state, merged.state);
        if (persist) {
            const scores = computeScoreSnapshot(state);
            appendScoreHistory(state, scores, "scan");
            saveHealthState(contextDir, state);
            saveLivingPlan(contextDir, plan);
        }
    }
}

function filterIssueToScanScope(iss, det) {
    if (!iss) return false;
    if (det.scannedDetectors && det.scannedDetectors.size > 0) {
        if (
            !det.scannedDetectors.has((iss.detector || "").toLowerCase()) &&
            !det.scannedDetectors.has((iss.category || "").toLowerCase())
        ) {
            return false;
        }
    }
    if (det.scannedCategories && det.scannedCategories.size < ALL_CATEGORIES.length) {
        if (iss.category && !det.scannedCategories.has(iss.category.toLowerCase())) {
            return false;
        }
    }
    if (det.fileFilter) {
        if (!det.fileFilter(iss.file) && !(iss.partner_file && det.fileFilter(iss.partner_file))) {
            return false;
        }
    }
    return true;
}

function executeScanReconcile(state, det, plan, config, contextDir, root, graph, gitCtx, isEphemeralQuery, isPartialScope, opts) {
    const { graphFilePaths, graphSymbolsByFile } = buildGraphPresenceMaps(graph);
    if (isEphemeralQuery) {
        const ephemeral = mergeScanIntoState(
            { ...state, issues: { ...(state.issues || {}) } },
            det.issues,
            det.potentials,
            null,
            {
                ...opts,
                rootDir: root,
                graphFilePaths,
                graphSymbolsByFile,
                isEphemeral: true,
                isScopedScan: true,
                forceResolve: true,
                scannedCategories: det.scannedCategories,
                scannedDetectors: det.scannedDetectors,
                fileFilter: det.fileFilter,
                suppressions: config.suppressions,
                suppressionLedger: det.suppressionLedger,
                gitHead: gitCtx.head_sha,
                dirty: gitCtx.has_uncommitted,
            },
        );
        const scopedIssues = {};
        for (const [id, iss] of Object.entries(ephemeral.state.issues || {})) {
            if (filterIssueToScanScope(iss, det)) scopedIssues[id] = iss;
        }
        return {
            activeState: { ...ephemeral.state, issues: scopedIssues },
            diff: {
                ...ephemeral.diff,
                open_count: Object.values(scopedIssues).filter((i) => i.status === ISSUE_STATUS.OPEN && !i.suppressed).length,
            },
        };
    }

    const merged = mergeScanIntoState(state, det.issues, det.potentials, plan, {
        rootDir: root,
        graphFilePaths,
        graphSymbolsByFile,
        scanPath: opts.scanPath || ".",
        resetSubjective: opts.resetSubjective,
        forceResolve: opts.forceResolve,
        isScopedScan: isPartialScope,
        scannedCategories: det.scannedCategories,
        scannedDetectors: det.scannedDetectors,
        fileFilter: det.fileFilter,
        suppressions: config.suppressions,
        suppressionLedger: det.suppressionLedger,
        gitHead: gitCtx.head_sha,
        dirty: gitCtx.has_uncommitted,
    });
    if (!isPartialScope && config.needs_rescan) {
        config.needs_rescan = false;
        saveHealthConfig(contextDir, config);
    }
    return { activeState: merged.state, diff: merged.diff };
}

function runHealthScanAction(root, contextDir, graph, config, state, plan, totalProdFiles, opts) {
    const det = runMechanicalDetectors(graph, root, config, { ...opts, contextDir, plan });
    const hasDirScope = Boolean(opts.in || (opts.scanPath && opts.scanPath !== "."));
    const isEphemeralQuery = Boolean(opts.diff || opts.stateless || opts.readOnly || hasDirScope);
    const isPartialScope = Boolean(hasDirScope || opts.only || opts.skip || opts.detector);
    const isScopedQuery = isEphemeralQuery || isPartialScope;
    const gitCtx = detectGitContext(root);

    const { activeState, diff } = executeScanReconcile(
        state,
        det,
        plan,
        config,
        contextDir,
        root,
        graph,
        gitCtx,
        isEphemeralQuery,
        isPartialScope,
        opts,
    );

    const scores = computeScoreSnapshot(activeState);
    if (!isEphemeralQuery && !diff?.noop) {
        appendScoreHistory(activeState, scores, "scan");
    }

    const maxItems = opts.max === "all" ? 9999 : Number(opts.max) || 10;
    const queue = buildExecutionQueue(activeState, plan, {
        count: maxItems,
        group: opts.group,
        explain: opts.explain,
        includeSkipped: opts.includeSkipped,
        totalProdFiles,
        scores,
    });
    const headline = computeHeadline(activeState, scores, plan, config);
    const reminders = computeReminders(activeState, scores, plan, config, "scan", totalProdFiles, {
        persistReminders: !isEphemeralQuery && !opts.readOnly,
    });

    if (!isEphemeralQuery) {
        saveHealthState(contextDir, activeState);
        saveLivingPlan(contextDir, plan);
        if (!opts.noBadge) emitScorecardBadge(contextDir, scores, activeState);
    }

    const scanResult = {
        action: "scan",
        scoped: isScopedQuery,
        verbose: Boolean(opts.verbose),
        scores,
        diff,
        headline,
        queue,
        reminders,
        review_coverage: detectReviewCoverage(activeState, totalProdFiles),
        showWorkflowGuide: !isScopedQuery && opts.profile !== "ci" && (activeState.scan_count || 1) <= 1,
    };
    Object.defineProperty(scanResult, "findings", {
        value: queue.all_items.slice(0, maxItems),
        enumerable: false,
        configurable: true,
        writable: true,
    });
    return scanResult;
}

function attachQueueWorkLanes(action, graph, root, config, state, queue, opts, zoneMap) {
    const items = queue.all_items || [];
    const needReminderLanes =
        action === "next" &&
        items.length >= 2 &&
        Number(state.reminder_history?.parallel_lanes_available || 0) < 3;
    if (!opts.lanes && !needReminderLanes) {
        queue.fixer_leverage = computeFixerLeverage(items);
        return null;
    }
    const resolvedZoneMap = zoneMap || buildZoneMap(graph, config, root);
    const fileAdj = buildUndirectedFileAdjacency(graph, resolvedZoneMap);
    const lanes = computeWorkLanes(items, fileAdj, opts);
    queue.fixer_leverage = lanes.fixer_leverage || computeFixerLeverage(items);
    if (opts.lanes) queue.lanes = lanes;
    return lanes;
}

function syncActionReminders(action, contextDir, state, scores, plan, config, totalProdFiles, lanes, readOnly) {
    const shouldPersist = action === "next" && !readOnly;
    const prevSig = shouldPersist ? JSON.stringify(state.reminder_history || {}) : "";
    const reminders = computeReminders(state, scores, plan, config, action, totalProdFiles, {
        laneCount: lanes ? lanes.lane_count : 0,
        persistReminders: shouldPersist,
    });
    if (shouldPersist && JSON.stringify(state.reminder_history || {}) !== prevSig) {
        saveHealthState(contextDir, state);
    }
    return reminders;
}

function handleHealthQueueOrStatusAction(action, graph, root, contextDir, config, state, plan, totalProdFiles, opts, zoneMap = null) {
    ensureInitialHealthScan(graph, root, contextDir, config, state, plan, opts, !opts.readOnly);
    const isBacklog = action === "backlog";
    const scores = computeScoreSnapshot(state);
    const queue = buildExecutionQueue(state, plan, {
        backlog: isBacklog,
        count: opts.count || (isBacklog ? 20 : 5),
        cluster: opts.cluster,
        group: opts.group,
        explain: opts.explain,
        includeSkipped: opts.includeSkipped,
        totalProdFiles,
        scores,
    });
    const lanes = attachQueueWorkLanes(action, graph, root, config, state, queue, opts, zoneMap);
    const reminders = syncActionReminders(
        action, contextDir, state, scores, plan, config, totalProdFiles, lanes, Boolean(opts.readOnly),
    );
    const base = {
        action,
        verbose: Boolean(opts.verbose),
        scores,
        headline: computeHeadline(state, scores, plan, config),
        queue,
        ...(opts.lanes && lanes ? { work_lanes: lanes } : {}),
        reminders,
    };
    if (action === "status") {
        base.review_coverage = detectReviewCoverage(state, totalProdFiles);
        base.scan_count = state.scan_count;
        base.last_scan_at = state.last_scan_at;
        base.ignore_integrity = scores.ignore_integrity;
        base.history = state.history || [];
    }
    return base;
}

function enrichSuppressionFingerprints(state, config, res) {
    if (res.status !== "suppressed") return;
    const fpSet = new Set(res.fingerprints || []);
    for (const id of res.suppressed_ids || []) {
        const iss = state.issues?.[id];
        if (iss) {
            for (const fp of computeIssueFingerprints(iss.detector, iss.identifier, iss.summary)) fpSet.add(fp);
        }
    }
    const allFps = [...fpSet];
    res.fingerprints = allFps;
    if (config.suppressions?.[res.pattern]) config.suppressions[res.pattern].fingerprints = allFps;
}

function runSuppressOrResolveAction(action, contextDir, config, state, plan, totalProdFiles, opts) {
    if (action === "suppress") {
        const pattern = opts.pattern || (opts.patterns && opts.patterns[0]) || "";
        const res = suppressIssues(state, config, plan, pattern, opts);
        enrichSuppressionFingerprints(state, config, res);
        const scores = computeScoreSnapshot(state);
        const reminders = computeReminders(state, scores, plan, config, "suppress", totalProdFiles);
        if (res.status === "suppressed") {
            appendScoreHistory(state, scores, "suppress");
            saveHealthConfig(contextDir, config);
            saveHealthState(contextDir, state);
            saveLivingPlan(contextDir, plan);
        }
        return { action: "suppress", ...res, scores, reminders };
    }
    const res = resolveIssues(state, plan, opts.patterns || [], opts);
    const scores = computeScoreSnapshot(state);
    const reminders = computeReminders(state, scores, plan, config, "resolve", totalProdFiles);
    if (res.status === "resolved") {
        appendScoreHistory(state, scores, "resolve");
        saveHealthState(contextDir, state);
        saveLivingPlan(contextDir, plan);
    }
    return { action: "resolve", ...res, scores, reminders };
}

function runHealthAutofixTool(root, contextDir, graph, config, state, plan, zoneMap, opts) {
    const ignoreRules = loadIgnoreRules(root, config.excludes);
    const afRes = runAutofix(root, graph, zoneMap, ignoreRules, opts.fixer || "all", {
        dryRun: opts.dryRun, state, plan,
    });
    const scores = computeScoreSnapshot(state);
    if (!opts.dryRun && (afRes.reconciled_issue_ids?.length > 0 || afRes.files_changed > 0)) {
        if (afRes.reconciled_issue_ids?.length > 0) appendScoreHistory(state, scores, "autofix");
        saveHealthState(contextDir, state);
        saveLivingPlan(contextDir, plan);
        if (afRes.reconciled_issue_ids?.length > 0 && !opts.noBadge) emitScorecardBadge(contextDir, scores, state);
    }
    return { action: "autofix", ...afRes, scores };
}

function runHealthMoveTool(root, contextDir, graph, state, plan, opts) {
    const mvRes = moveFileOrDir(root, graph, opts.src, opts.dst, {
        dryRun: opts.dryRun, contextDir, rebuildGraph: opts.rebuildGraph, state, plan,
    });
    if (!opts.dryRun && mvRes.remapped_issues > 0) {
        saveHealthState(contextDir, state);
        saveLivingPlan(contextDir, plan);
    }
    const out = { action: "move", ...mvRes };
    if (mvRes._rebuildPromise) {
        Object.defineProperty(out, "_rebuildPromise", { value: mvRes._rebuildPromise, enumerable: false });
    }
    return out;
}

function handleHealthToolAction(action, root, contextDir, graph, config, state, plan, zoneMap, readLines, totalProdFiles, opts) {
    if (action === "autofix") return runHealthAutofixTool(root, contextDir, graph, config, state, plan, zoneMap, opts);
    if (action === "move") return runHealthMoveTool(root, contextDir, graph, state, plan, opts);
    if (action === "detect") {
        const detName = opts.detector || (opts.patterns && opts.patterns[0]) || "all";
        const detRes = runMechanicalDetectors(graph, root, config, {
            ...opts, contextDir, plan, zoneMap, detector: detName === "all" ? null : detName,
        });
        return { action: "detect", detector: detName, count: detRes.issues.length, potentials: detRes.potentials, items: detRes.issues };
    }
    if (action === "tree") {
        ensureInitialHealthScan(graph, root, contextDir, config, state, plan, { ...opts, zoneMap }, false);
        return { action: "tree", tree_text: generateHealthTreeText(graph, state, zoneMap, readLines, opts) };
    }
    if (action === "viz") {
        ensureInitialHealthScan(graph, root, contextDir, config, state, plan, { ...opts, zoneMap }, false);
        return { action: "viz", ...generateHealthTreemapHtml(contextDir, graph, state, zoneMap, readLines, { ...opts, rootDir: root }) };
    }
    if (action === "suppress" || action === "resolve") {
        return runSuppressOrResolveAction(action, contextDir, config, state, plan, totalProdFiles, opts);
    }
    return null;
}

export function health(dir, opts = {}) {
    const root = resolve(dir || ".");
    const contextDir = contextDirFor(root, opts.contextDir);
    const action = (opts.action || "scan").toLowerCase();

    if (action === "prompt") {
        return { action: "prompt", prompt: buildAgentLoopPrompt(opts.scanPath || ".") };
    }

    const config = loadHealthConfig(contextDir);
    const state = loadHealthState(contextDir);
    const plan = loadLivingPlan(contextDir);

    const cfgRes = handleHealthConfigAction(action, contextDir, config, state, plan, opts);
    if (cfgRes) return cfgRes;

    const graph = loadHealthGraph(contextDir);
    if (!graph) {
        throw new Error(`no graph found at ${contextDir} — run \`plexer build\` first`);
    }

    const zoneMap = buildZoneMap(graph, config, root);
    const totalProdFiles = countScoredFiles(graph, zoneMap);
    const readLines = fileReader(root);

    if (action === "zone") return handleHealthZoneAction(contextDir, root, graph, config, state, opts);
    const toolRes = handleHealthToolAction(
        action,
        root,
        contextDir,
        graph,
        config,
        state,
        plan,
        zoneMap,
        readLines,
        totalProdFiles,
        opts,
    );
    if (toolRes) return toolRes;
    if (action === "review") {
        return handleHealthReviewAction(
            root,
            contextDir,
            graph,
            state,
            config,
            plan,
            zoneMap,
            readLines,
            totalProdFiles,
            opts,
        );
    }
    if (action === "plan") return handleHealthPlanAction(root, contextDir, state, plan, config, totalProdFiles, opts);
    if (action === "show") return handleHealthShowAction(graph, state, config, zoneMap, readLines, opts);
    if (action === "next" || action === "backlog" || action === "status") {
        return handleHealthQueueOrStatusAction(action, graph, root, contextDir, config, state, plan, totalProdFiles, opts, zoneMap);
    }

    return runHealthScanAction(root, contextDir, graph, config, state, plan, totalProdFiles, { ...opts, zoneMap });
}

export async function healthAsync(dir, opts = {}) {
    const action = String(opts.action || "scan").toLowerCase();
    if (action === "autofix" || action === "move") {
        const root = resolve(dir || ".");
        const ctxDir = contextDirFor(root, opts.contextDir);
        const g = loadHealthGraph(ctxDir);
        if (g?.nodes) {
            await warmAutofixGrammars(g.nodes.filter((n) => n.kind === "file" && n.path).map((n) => n.path));
        }
    }
    const res = await health(dir, opts);
    if (res?._rebuildPromise) {
        await res._rebuildPromise;
    }
    return res;
}
