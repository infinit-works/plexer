import { posix } from "node:path";
import { NON_SCHEMA_ARTIFACT_LINK_RELATIONS, isInterfaceDispatchEdge } from "../util/graph-types.js";
import { isArtifactNode } from "./symbol-query.js";
import { isTestPath, pushMap, toPosixPath } from "../util/paths.js";

const NON_CODE_TEST_EXT_RE =
    /\.(?:json|jsonc|json5|ya?ml|toml|md|mdx|rst|adoc|asciidoc|txt|csv|tsv|xml|html?|css|scss|sass|less|svg|png|jpe?g|gif|webp|avif|ico|wasm|pdf|lock|log|snap|golden)$/i;
const ARCHIVE_OR_FIXTURE_SEG_RE = /(?:^|\/)(?:archive|archives|fixtures?|testdata|__snapshots__|snapshots?)\//i;
const BARREL_FILE_RE = /(?:^|\/)(?:index|init|__init__|mod)(?:\.[a-z0-9]+)*$/i;
const TIER_RANK = { symbol_call: 3, module_import: 2, stem_companion: 1 };

const isCodeTestPath = (p) =>
    Boolean(p && isTestPath(p) && !NON_CODE_TEST_EXT_RE.test(p) && !ARCHIVE_OR_FIXTURE_SEG_RE.test(p));

export function canonicalFileStem(filePath) {
    const norm = toPosixPath(filePath);
    const dir = posix.dirname(norm);
    const stem = posix
        .basename(norm)
        .replace(/\.(?:d\.ts|d\.luau|[A-Za-z0-9]+)$/i, "")
        .replace(/\.(?:client|server)$/i, "")
        .replace(/\.(?:test|spec|bench|mock|e2e|integration)$/i, "")
        .replace(/\.(?:client|server)$/i, "")
        .replace(/^(?:test_|spec_|mock_)/i, "")
        .replace(/(?:_test|_spec|_bench|_mock)$/i, "");
    return (stem === "index" || stem === "init" || stem === "__init__" || stem === "mod") && dir && dir !== "."
        ? posix.basename(dir).toLowerCase()
        : stem.toLowerCase();
}

function directorySimilarity(srcPath, testPath) {
    const srcSegs = toPosixPath(posix.dirname(srcPath))
        .split("/")
        .filter((s) => s && !/^(?:\.|src|lib|app|pkg)$/.test(s));
    const testSegs = toPosixPath(posix.dirname(testPath))
        .split("/")
        .filter((s) => s && s !== "." && !/^(?:__tests__|tests?|specs?|bench|benchmarks?)$/i.test(s));
    let shared = 0;
    for (let i = 0; i < Math.min(srcSegs.length, testSegs.length); i++) {
        if (srcSegs[srcSegs.length - 1 - i] === testSegs[testSegs.length - 1 - i]) shared++;
        else break;
    }
    return shared;
}

function formatTestEntries(map, prodPath = null) {
    if (!map || map.size === 0) return [];
    const prodStem = prodPath ? canonicalFileStem(prodPath) : "";
    const score = (tf, kind) =>
        TIER_RANK[kind] + (prodStem.length >= 2 && canonicalFileStem(tf) === prodStem ? 0.5 : 0);
    return [...map.entries()]
        .map(([testFile, kind]) => ({ testFile, kind }))
        .sort(
            (a, b) =>
                score(b.testFile, b.kind) - score(a.testFile, a.kind) ||
                (a.testFile < b.testFile ? -1 : a.testFile > b.testFile ? 1 : 0),
        );
}

function upsertTestTier(outerMap, key, testPath, kind) {
    let m = outerMap.get(key);
    if (!m) {
        m = new Map();
        outerMap.set(key, m);
    }
    const prev = m.get(testPath);
    if (!prev || TIER_RANK[kind] > TIER_RANK[prev]) m.set(testPath, kind);
}

function graphTestLinksStamp(graph) {
    const nodes = graph.nodes ?? [];
    const edges = graph.edges ?? [];
    return `${nodes.length}\0${edges.length}\0${nodes[0]?.id ?? ""}\0${nodes[nodes.length - 1]?.id ?? ""}\0${edges[0]?.source ?? ""}\0${edges[edges.length - 1]?.target ?? ""}`;
}

export function linkTestsForGraph(graph) {
    const stamp = graphTestLinksStamp(graph);
    if (graph._testLinks && graph._testLinksStamp === stamp) {
        return graph._testLinks;
    }
    const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    const testFiles = [];
    const prodFilesByStem = new Map();
    for (const n of graph.nodes) {
        if (n.kind !== "file") continue;
        if (isCodeTestPath(n.path)) testFiles.push(n.path);
        else if (!isTestPath(n.path)) {
            const stem = canonicalFileStem(n.path);
            if (stem.length >= 2) pushMap(prodFilesByStem, stem, n.path);
        }
    }

    const fileImportsOut = new Map();
    for (const e of graph.edges) {
        if (e.relation !== "imports") continue;
        const s = byId.get(e.source),
            t = byId.get(e.target);
        if (s?.kind === "file" && t?.kind === "file" && !isTestPath(s.path) && !isTestPath(t.path))
            pushMap(fileImportsOut, s.path, t.path);
    }

    const symbolTests = new Map(),
        fileTests = new Map();
    const recordFile = (prod, test, kind) => {
        if (prod && test && !isTestPath(prod)) upsertTestTier(fileTests, prod, test, kind);
    };

    for (const e of graph.edges) {
        if (
            e.relation === "contains" ||
            NON_SCHEMA_ARTIFACT_LINK_RELATIONS.has(e.relation) ||
            isInterfaceDispatchEdge(e)
        )
            continue;
        const src = byId.get(e.source),
            tgt = byId.get(e.target);
        if (
            !src ||
            !tgt ||
            isArtifactNode(src) ||
            isArtifactNode(tgt) ||
            !isCodeTestPath(src.path) ||
            isTestPath(tgt.path)
        )
            continue;
        if (e.relation === "imports" || tgt.kind === "file") {
            recordFile(tgt.path, src.path, "module_import");
            const barrels = fileImportsOut.get(tgt.path) ?? [];
            const testStem = canonicalFileStem(src.path);
            const isBarrel = BARREL_FILE_RE.test(tgt.path);
            for (const bt of barrels)
                if (canonicalFileStem(bt) === testStem || (isBarrel && barrels.length <= 4))
                    recordFile(bt, src.path, "module_import");
        } else {
            upsertTestTier(symbolTests, tgt.id, src.path, "symbol_call");
            recordFile(tgt.path, src.path, "symbol_call");
        }
    }

    for (const tPath of testFiles) {
        const candidates = prodFilesByStem.get(canonicalFileStem(tPath));
        if (!candidates?.length) continue;
        let picked = candidates;
        if (candidates.length > 1) {
            let bestSim = -1,
                best = [];
            for (const c of candidates) {
                const sim = directorySimilarity(c, tPath);
                if (sim > bestSim) {
                    bestSim = sim;
                    best = [c];
                } else if (sim === bestSim) best.push(c);
            }
            picked = best.length === 1 || bestSim >= 1 ? best : [];
        }
        for (const c of picked) recordFile(c, tPath, "stem_companion");
    }

    const result = {
        symbolTests,
        fileTests,
        testsForSymbol(symbolId, filePath = null, includeFileLevel = true) {
            const merged = new Map(symbolTests.get(symbolId) ?? []);
            const resolvedPath = filePath ?? byId.get(symbolId)?.path ?? null;
            if (includeFileLevel && resolvedPath) {
                for (const [tf, kind] of fileTests.get(resolvedPath) ?? []) {
                    const prev = merged.get(tf);
                    if (!prev || TIER_RANK[kind] > TIER_RANK[prev]) merged.set(tf, kind);
                }
            }
            return formatTestEntries(merged, resolvedPath);
        },
        testsForFile: (filePath) => formatTestEntries(fileTests.get(filePath), filePath),
    };
    graph._testLinks = result;
    graph._testLinksStamp = stamp;
    return result;
}
