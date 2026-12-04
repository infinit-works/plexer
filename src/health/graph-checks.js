/**
 * Thin facade orchestrating structural, coupling, dead-code, wrapper, cohesion,
 * and test-topology detectors (`graph-topology`, `graph-dead`, `graph-coupling`, `graph-cohesion`).
 */
import { parseLayerRuleEntry } from "../blast/layer-rules.js";
import { globToRegExp } from "../util/paths.js";
import {
    checkDeceptiveQueryIssues,
    checkHotspotIssues,
    scanMonsterAndClassCohesionIssues,
    checkSignatureVarianceIssues,
    checkTestHealthIssues,
    computeCognitiveComplexity,
    detectUntestedHubs,
} from "./graph-cohesion.js";
import {
    detectCircularDeps,
    detectDirectoryCycles,
    detectLayerViolations,
    detectTemporalCoupling,
    runCouplingAndLayerGraphChecks,
} from "./graph-coupling.js";
import { checkDeadAndWrapperIssues } from "./graph-dead.js";
import {
    buildGraphCheckTopology,
    buildUndirectedFileAdjacency,
    collectDynamicLoaderDirs,
    isDynamicLoaderChild,
    isEntrypointPath,
    isSymbolReferencedAcrossRepo,
    normalizeGraphShape,
} from "./graph-topology.js";
import { runRepoIntegrityChecks } from "./repo-integrity.js";

export {
    globToRegExp,
    parseLayerRuleEntry,
    isEntrypointPath,
    collectDynamicLoaderDirs,
    isDynamicLoaderChild,
    buildUndirectedFileAdjacency,
    isSymbolReferencedAcrossRepo,
    detectCircularDeps,
    detectDirectoryCycles,
    computeCognitiveComplexity,
    detectUntestedHubs,
    detectLayerViolations,
    detectTemporalCoupling,
    runRepoIntegrityChecks,
};

const COHESION_SCAN_DETECTORS = [
    "low_cohesion_files",
    "god_classes",
    "delegation_heavy_classes",
    "monster_functions",
    "hotspots",
];

function createEmptyGraphPotentials() {
    return {
        dead_symbols: 0,
        unreferenced_exports: 0,
        orphaned_files: 0,
        single_importer_files: 0,
        passthrough_wrappers: 0,
        facade_modules: 0,
        delegation_heavy_classes: 0,
        file_cycles: 0,
        directory_cycles: 0,
        layer_violation: 0,
        temporal_coupling: 0,
        import_affinity_outliers: 0,
        private_imports: 0,
        flat_dirs: 0,
        package_census: 0,
        naming_inconsistencies: 0,
        signature_variance: 0,
        low_cohesion_files: 0,
        monster_functions: 0,
        god_classes: 0,
        hotspots: 0,
        deceptive_queries: 0,
        untested_hubs: 0,
        hollow_tests: 0,
        doc_drift: 0,
        manifest_drift: 0,
        dependency_health: 0,
        orphan_scripts: 0,
    };
}

function runCohesionSubChecks(normGraph, ctx, readLines, zoneMap, ignoreRules, config, opts, wantsDet, potentials, issues) {
    if (COHESION_SCAN_DETECTORS.some((det) => wantsDet(det, "cohesion"))) {
        scanMonsterAndClassCohesionIssues(ctx, readLines, zoneMap, ignoreRules, potentials, issues, opts);
    }
    if (wantsDet("signature_variance", "cohesion")) {
        checkSignatureVarianceIssues(ctx, readLines, zoneMap, ignoreRules, potentials, issues);
    }
    if (wantsDet("hotspots", "cohesion")) {
        checkHotspotIssues(normGraph, ctx, readLines, zoneMap, ignoreRules, config, opts, potentials, issues);
    }
}

/**
 * Run all graph & topology checks (`dead`, `coupling`, `cohesion`, `tests`, `traps`, `integrity`).
 */
export function runGraphChecks(
    graph,
    readLines,
    zoneMap,
    ignoreRules,
    enabledCategories,
    config = null,
    opts = {},
) {
    const issues = [];
    const potentials = createEmptyGraphPotentials();
    const normGraph = normalizeGraphShape(graph);
    const ctx = buildGraphCheckTopology(normGraph);
    const repoState = opts.repoState || { strippedByFile: new Map() };
    if (opts.scanCache && !repoState.scanCache) repoState.scanCache = opts.scanCache;
    if (opts.rootDir && !repoState.rootDir) repoState.rootDir = opts.rootDir;
    if (normGraph.fileHashes && !repoState.fileHashes) repoState.fileHashes = normGraph.fileHashes;

    const detFilter = opts.detectorFilter || null;
    const wantsDet = (name, cat) => !detFilter || detFilter.size === 0 || detFilter.has(name) || detFilter.has(cat);

    if (enabledCategories.has("dead")) {
        checkDeadAndWrapperIssues(ctx, readLines, zoneMap, ignoreRules, potentials, issues, opts.rootDir || null, repoState);
    }
    if (enabledCategories.has("coupling") || enabledCategories.has("security")) {
        runCouplingAndLayerGraphChecks(normGraph, ctx, readLines, zoneMap, ignoreRules, enabledCategories.has("coupling"), config, opts, potentials, issues);
    }
    if (enabledCategories.has("cohesion")) {
        runCohesionSubChecks(normGraph, ctx, readLines, zoneMap, ignoreRules, config, opts, wantsDet, potentials, issues);
    }
    if (enabledCategories.has("traps") && wantsDet("deceptive_queries", "traps")) {
        checkDeceptiveQueryIssues(ctx, readLines, zoneMap, ignoreRules, potentials, issues);
    }
    if (enabledCategories.has("tests") && (wantsDet("untested_hubs", "tests") || wantsDet("hollow_tests", "tests"))) {
        checkTestHealthIssues(normGraph, ctx, readLines, zoneMap, ignoreRules, config, potentials, issues, repoState);
    }
    if (enabledCategories.has("integrity")) {
        const integrityRes = runRepoIntegrityChecks(ctx, readLines, zoneMap, ignoreRules, { ...opts, repoState });
        issues.push(...integrityRes.issues);
        for (const [k, v] of Object.entries(integrityRes.potentials)) potentials[k] = (potentials[k] || 0) + v;
    }

    return { issues, potentials };
}
