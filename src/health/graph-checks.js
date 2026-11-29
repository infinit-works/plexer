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
};

/**
 * Run all graph & topology checks (`dead`, `coupling`, `cohesion`, `tests`, `traps`).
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
    const potentials = {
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
    };

    const normGraph = normalizeGraphShape(graph);
    const ctx = buildGraphCheckTopology(normGraph);
    const wantDead = enabledCategories.has("dead");
    const wantCoupling = enabledCategories.has("coupling");
    const wantCohesion = enabledCategories.has("cohesion");
    const wantTests = enabledCategories.has("tests");
    const wantSecurity = enabledCategories.has("security");
    const wantTraps = enabledCategories.has("traps");
    const detFilter = opts.detectorFilter || null;
    const wantsDet = (name, cat) => !detFilter || detFilter.size === 0 || detFilter.has(name) || detFilter.has(cat);

    if (wantDead) {
        checkDeadAndWrapperIssues(ctx, readLines, zoneMap, ignoreRules, potentials, issues, opts.rootDir || null);
    }

    if (wantCoupling || wantSecurity) {
        runCouplingAndLayerGraphChecks(normGraph, ctx, readLines, zoneMap, ignoreRules, wantCoupling, config, opts, potentials, issues);
    }

    if (wantCohesion) {
        if (
            wantsDet("low_cohesion_files", "cohesion") ||
            wantsDet("god_classes", "cohesion") ||
            wantsDet("delegation_heavy_classes", "cohesion") ||
            wantsDet("monster_functions", "cohesion") ||
            wantsDet("hotspots", "cohesion")
        ) {
            scanMonsterAndClassCohesionIssues(ctx, readLines, zoneMap, ignoreRules, potentials, issues, opts);
        }
        if (wantsDet("signature_variance", "cohesion")) {
            checkSignatureVarianceIssues(ctx, readLines, zoneMap, ignoreRules, potentials, issues);
        }
        if (wantsDet("hotspots", "cohesion")) {
            checkHotspotIssues(normGraph, ctx, readLines, zoneMap, ignoreRules, config, opts, potentials, issues);
        }
    }

    if (wantTraps && wantsDet("deceptive_queries", "traps")) {
        checkDeceptiveQueryIssues(ctx, readLines, zoneMap, ignoreRules, potentials, issues);
    }

    if (wantTests && (wantsDet("untested_hubs", "tests") || wantsDet("hollow_tests", "tests"))) {
        checkTestHealthIssues(normGraph, ctx, readLines, zoneMap, ignoreRules, config, potentials, issues);
    }

    return { issues, potentials };
}
