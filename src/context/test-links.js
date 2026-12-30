import { posix } from "node:path";
import { isArtifactNode, NON_SCHEMA_ARTIFACT_LINK_RELATIONS, isInterfaceDispatchEdge } from "../util/graph-types.js";
import { isTestPath, pushMap, toPosixPath } from "../util/paths.js";

const NON_CODE_TEST_EXT_RE =
    /\.(?:json|jsonc|json5|ya?ml|toml|md|mdx|rst|adoc|asciidoc|txt|csv|tsv|xml|html?|css|scss|sass|less|svg|png|jpe?g|gif|webp|avif|ico|wasm|pdf|lock|log|snap|golden)$/i;
const ARCHIVE_OR_FIXTURE_SEG_RE = /(?:^|\/)(?:archive|archives|fixtures?|testdata|__snapshots__|snapshots?)\//i;
const BARREL_FILE_RE = /(?:^|\/)(?:index|init|__init__|mod)(?:\.[a-z0-9]+)*$/i;
const TIER_RANK = { symbol_call: 3, inline_rust_test: 2.5, module_import: 2, stem_companion: 1 };
const RUST_INLINE_TEST_MOD_RE = /^(?:tests?|.*_tests?)$/i;
const RUST_INLINE_TEST_ATTR_RE = /#\[(?:cfg\(test\)|(?:[A-Za-z0-9_:]+::)?(?:test|rstest)\b)/;
const RUST_TEST_SYMBOL_NAME_RE = /^(?:test_|Test[A-Z]|bench_|Benchmark[A-Z])/;
const RUST_INTEG_HELPER_BASES = new Set(["common", "util", "utils", "helper", "helpers", "support", "macros", "hay"]);

function isInlineRustTestNode(node) {
    if (!node || node.kind === "file") return false;
    if (node.isTest === true) return true;
    const sig = String(node.signature ?? "");
    if (RUST_INLINE_TEST_ATTR_RE.test(sig)) return true;
    if (node.kind === "module" && RUST_INLINE_TEST_MOD_RE.test(node.name ?? "") && !sig.trim().endsWith(";")) {
        return true;
    }
    if (node.owner && RUST_INLINE_TEST_MOD_RE.test(node.owner)) return true;
    if (node.kind === "function" && RUST_TEST_SYMBOL_NAME_RE.test(node.name ?? "")) return true;
    return false;
}

function parseRustCratePath(filePath) {
    const norm = toPosixPath(filePath).replace(/^\.\//, "");
    if (!norm.endsWith(".rs")) return null;
    const srcMatch = /^(?:(.*)\/)?src\/(.+)$/.exec(norm);
    if (srcMatch) return { crateDir: srcMatch[1] ?? "", area: "src", inner: srcMatch[2] };
    const testMatch = /^(?:(.*)\/)?tests\/(.+)$/.exec(norm);
    if (testMatch) return { crateDir: testMatch[1] ?? "", area: "tests", inner: testMatch[2] };
    return null;
}

function isRunnableRustCrateIntegTest(inner) {
    const parts = inner.split("/").filter(Boolean);
    if (parts.length === 1) {
        const stem = posix.basename(parts[0], ".rs").toLowerCase();
        return !RUST_INTEG_HELPER_BASES.has(stem);
    }
    return parts.length === 2 && parts[1] === "main.rs";
}

function linkInlineRustFiles(graph, prodRsFiles, recordFile) {
    if (graph._nodesByPath) {
        for (const rsPath of prodRsFiles) {
            if ((graph._nodesByPath.get(rsPath) ?? []).some(isInlineRustTestNode)) {
                recordFile(rsPath, rsPath, "inline_rust_test");
            }
        }
        return;
    }
    const grouped = new Map();
    for (const n of graph.nodes) {
        if (n.kind !== "file" && n.path?.endsWith(".rs") && !isTestPath(n.path)) pushMap(grouped, n.path, n);
    }
    for (const [rsPath, nodes] of grouped) {
        if (nodes.some(isInlineRustTestNode)) recordFile(rsPath, rsPath, "inline_rust_test");
    }
}

function linkSingleCrateIntegTest(testPath, crateProd, crateName, integCount, recordFile, fileTests) {
    const testStem = canonicalFileStem(testPath);
    const testBase = posix.basename(testPath, ".rs").toLowerCase().replace(/-/g, "_");
    let matchedStem = false;
    for (const prodPath of crateProd) {
        const prodStem = canonicalFileStem(prodPath);
        const isStemHit =
            prodStem.length >= 2 &&
            (testStem === prodStem || testBase.startsWith(`${prodStem}_`) || testBase.endsWith(`_${prodStem}`));
        if (!isStemHit) continue;
        recordFile(prodPath, testPath, "stem_companion");
        matchedStem = true;
    }
    if (matchedStem) return;
    const matchesCrate =
        Boolean(crateName) &&
        (testStem === crateName || testBase === `test_${crateName}` || testBase === `${crateName}_tests`);
    if (integCount > 2 && testBase !== "tests" && testBase !== "integration" && !matchesCrate) return;
    for (const prodPath of crateProd) {
        if (!fileTests.get(prodPath)?.size) recordFile(prodPath, testPath, "stem_companion");
    }
}

function linkRustInlineAndCrateTests(graph, prodRsFiles, testRsFiles, recordFile, fileTests) {
    linkInlineRustFiles(graph, prodRsFiles, recordFile);
    const prodByCrate = new Map();
    for (const p of prodRsFiles) {
        const parsed = parseRustCratePath(p);
        if (parsed?.area === "src") pushMap(prodByCrate, parsed.crateDir, p);
    }
    const integByCrate = new Map();
    for (const t of testRsFiles) {
        const parsed = parseRustCratePath(t);
        if (parsed?.area === "tests" && isRunnableRustCrateIntegTest(parsed.inner)) {
            pushMap(integByCrate, parsed.crateDir, t);
        }
    }
    for (const [crateDir, integTests] of integByCrate) {
        const crateProd = prodByCrate.get(crateDir) ?? [];
        if (!crateProd.length) continue;
        const crateName = crateDir ? posix.basename(crateDir).toLowerCase().replace(/-/g, "_") : "";
        for (const testPath of integTests) {
            linkSingleCrateIntegTest(testPath, crateProd, crateName, integTests.length, recordFile, fileTests);
        }
    }
}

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

function keepBestTier(tiers, testPath, kind) {
    const prev = tiers.get(testPath);
    if (!prev || TIER_RANK[kind] > TIER_RANK[prev]) tiers.set(testPath, kind);
}

function upsertTestTier(outerMap, key, testPath, kind) {
    if (!outerMap.has(key)) outerMap.set(key, new Map());
    keepBestTier(outerMap.get(key), testPath, kind);
}

/** Tells whether a graph is still the one that something was worked out for. */
export function graphStamp(graph) {
    const nodes = graph.nodes ?? [],
        edges = graph.edges ?? [];
    const ends = [nodes[0]?.id, nodes.at(-1)?.id, edges[0]?.source, edges.at(-1)?.target];
    return [nodes.length, edges.length, ...ends].join("\0");
}

/** Of files with the name that a test is for, those in the most similar folder, unless no folder is similar at all. */
export function closestToTest(candidates, testPath) {
    if (candidates.length < 2) return candidates;
    const similarities = candidates.map((c) => directorySimilarity(c, testPath));
    const highest = Math.max(...similarities);
    const best = candidates.filter((_, i) => similarities[i] === highest);
    return best.length === 1 || highest >= 1 ? best : [];
}

function collectTestAndProdFiles(nodes) {
    const testFiles = [];
    const prodFilesByStem = new Map();
    const prodRsFiles = [];
    const testRsFiles = [];
    for (const n of nodes) {
        if (n.kind !== "file") continue;
        if (isCodeTestPath(n.path)) {
            testFiles.push(n.path);
            if (n.path.endsWith(".rs")) testRsFiles.push(n.path);
            continue;
        }
        if (isTestPath(n.path)) continue;
        if (n.path.endsWith(".rs")) prodRsFiles.push(n.path);
        const stem = canonicalFileStem(n.path);
        if (stem.length >= 2) pushMap(prodFilesByStem, stem, n.path);
    }
    return { testFiles, prodFilesByStem, prodRsFiles, testRsFiles };
}

function collectProdFileImports(edges, byId) {
    const fileImportsOut = new Map();
    for (const e of edges) {
        if (e.relation !== "imports") continue;
        const s = byId.get(e.source);
        const t = byId.get(e.target);
        if (s?.kind === "file" && t?.kind === "file" && !isTestPath(s.path) && !isTestPath(t.path)) {
            pushMap(fileImportsOut, s.path, t.path);
        }
    }
    return fileImportsOut;
}

function linkGraphTestEdges(edges, byId, fileImportsOut, symbolTests, recordFile) {
    for (const e of edges) {
        if (
            e.relation === "contains" ||
            NON_SCHEMA_ARTIFACT_LINK_RELATIONS.has(e.relation) ||
            isInterfaceDispatchEdge(e)
        )
            continue;
        const src = byId.get(e.source);
        const tgt = byId.get(e.target);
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
            for (const bt of barrels) {
                if (canonicalFileStem(bt) === testStem || (isBarrel && barrels.length <= 4)) {
                    recordFile(bt, src.path, "module_import");
                }
            }
            continue;
        }
        upsertTestTier(symbolTests, tgt.id, src.path, "symbol_call");
        recordFile(tgt.path, src.path, "symbol_call");
    }
}

export function linkTestsForGraph(graph) {
    const stamp = graphStamp(graph);
    if (graph._testLinks && graph._testLinksStamp === stamp) {
        return graph._testLinks;
    }
    const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    const { testFiles, prodFilesByStem, prodRsFiles, testRsFiles } = collectTestAndProdFiles(graph.nodes);
    const fileImportsOut = collectProdFileImports(graph.edges, byId);
    const symbolTests = new Map();
    const fileTests = new Map();
    const recordFile = (prod, test, kind) => {
        if (prod) upsertTestTier(fileTests, prod, test, kind);
    };

    linkGraphTestEdges(graph.edges, byId, fileImportsOut, symbolTests, recordFile);

    for (const testPath of testFiles) {
        const candidates = prodFilesByStem.get(canonicalFileStem(testPath)) ?? [];
        for (const prod of closestToTest(candidates, testPath)) recordFile(prod, testPath, "stem_companion");
    }

    if (prodRsFiles.length > 0) {
        linkRustInlineAndCrateTests(graph, prodRsFiles, testRsFiles, recordFile, fileTests);
    }

    const result = {
        symbolTests,
        fileTests,
        testsForSymbol(symbolId, filePath = null, includeFileLevel = true) {
            const merged = new Map(symbolTests.get(symbolId) ?? []);
            const resolvedPath = filePath ?? byId.get(symbolId)?.path ?? null;
            if (includeFileLevel && resolvedPath) {
                for (const [tf, kind] of fileTests.get(resolvedPath) ?? []) keepBestTier(merged, tf, kind);
            }
            return formatTestEntries(merged, resolvedPath);
        },
        testsForFile: (filePath) => formatTestEntries(fileTests.get(filePath), filePath),
    };
    graph._testLinks = result;
    graph._testLinksStamp = stamp;
    return result;
}

const JS_TEST_DECL_RE = /^\s*(?:export\s+)?(?:it|test)(?:\.(?:only|skip))?\s*\(\s*["'`]([^"'`\n]{2,90})["'`]/;
const PY_TEST_DECL_RE = /^\s*(?:async\s+)?def\s+(test_[A-Za-z0-9_]+)\s*\(/;
const GO_TEST_DECL_RE = /^\s*func\s+(Test[A-Za-z0-9_]+)\s*\(/;
const RUST_TEST_ATTR_RE = /^\s*#\[(?:[A-Za-z0-9_:]+::)?(?:test|rstest)\b/;
const RUST_FN_DECL_RE = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z0-9_]+)\s*\(/;
const ASSERTION_LINE_RE =
    /(?:^\s*assert\b|\b(?:expect|assert)(?:\.[A-Za-z_]\w*)*\s*\(|\bassert(?:_eq|_ne|_matches)?!\s*\(|\bpytest\.raises\s*\(|\bself\.assert[A-Z]\w*\s*\(|\bt\.(?:Fatal|Fatalf|Error|Errorf|FailNow)\s*\(|\brequire\.[A-Z]\w*\s*\()/;
const MAX_TEST_SCAN_LINES = 1500;
const MAX_TEST_BODY_LINES = 45;

function matchTestDeclAt(lines, idx) {
    const line = lines[idx];
    const m = JS_TEST_DECL_RE.exec(line) || PY_TEST_DECL_RE.exec(line) || GO_TEST_DECL_RE.exec(line);
    if (m) return { name: m[1].trim(), startIdx: idx };
    if (RUST_TEST_ATTR_RE.test(line)) {
        const cap = Math.min(lines.length, idx + 5);
        for (let j = idx + 1; j < cap; j++) {
            const fm = RUST_FN_DECL_RE.exec(lines[j]);
            if (fm) return { name: fm[1].trim(), startIdx: j };
            if (/^\s*$/.test(lines[j]) || /^\s*(?:#\[|\/\/)/.test(lines[j])) continue;
            break;
        }
    }
    return null;
}

const testBlocksCache = new WeakMap();

function scanTestBlocks(lines) {
    if (!Array.isArray(lines) || !lines.length) return [];
    const cached = testBlocksCache.get(lines);
    if (cached) return cached;
    const limit = Math.min(lines.length, MAX_TEST_SCAN_LINES);
    const decls = [];
    const seenStart = new Set();
    for (let i = 0; i < limit; i++) {
        const hit = matchTestDeclAt(lines, i);
        if (!hit || seenStart.has(hit.startIdx)) continue;
        seenStart.add(hit.startIdx);
        decls.push(hit);
    }
    const blocks = decls.map((d, idx) => {
        const nextStart = idx + 1 < decls.length ? decls[idx + 1].startIdx : limit;
        const endIdx = Math.min(nextStart, d.startIdx + MAX_TEST_BODY_LINES, limit);
        const bodyText = lines.slice(d.startIdx, endIdx).join("\n");
        return {
            name: d.name,
            nameLower: d.name.toLowerCase(),
            nameToks: tokenizeLower(d.name),
            line: d.startIdx + 1,
            startIdx: d.startIdx,
            endIdx,
            bodyText,
            bodyLower: bodyText.toLowerCase(),
        };
    });
    testBlocksCache.set(lines, blocks);
    return blocks;
}

function tokenizeLower(text) {
    const out = new Set();
    for (const raw of String(text ?? "").match(/[A-Za-z_][A-Za-z0-9_]{1,}/g) ?? []) {
        out.add(raw.toLowerCase());
        for (const part of raw
            .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
            .toLowerCase()
            .split("_")) {
            if (part.length >= 2) out.add(part);
        }
    }
    return out;
}

function compileTermIdentMatcher(term) {
    const esc = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`[A-Za-z_][A-Za-z0-9_]*${esc}[A-Za-z0-9_]*|${esc}[A-Za-z0-9_]*`, "gi");
    return (info) => {
        if (!info.bodyLower.includes(term)) return false;
        re.lastIndex = 0;
        for (let m = re.exec(info.bodyText); m; m = re.exec(info.bodyText)) {
            const raw = m[0];
            if (raw.length < 2 || !/^[A-Za-z_]/.test(raw)) continue;
            if (raw.toLowerCase() === term) return true;
            for (const part of raw
                .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
                .toLowerCase()
                .split("_")) {
                if (part === term) return true;
            }
        }
        return false;
    };
}

function extractCompactAssertions(lines, startIdx, endIdx, maxAssertions, maxLineLen) {
    const out = [];
    const seen = new Set();
    for (let i = startIdx; i < endIdx && out.length < maxAssertions; i++) {
        const raw = lines[i] ?? "";
        if (!ASSERTION_LINE_RE.test(raw)) continue;
        const clean = raw.trim().replace(/\s+/g, " ");
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        out.push(clean.length > maxLineLen ? `${clean.slice(0, maxLineLen - 1)}…` : clean);
    }
    return out;
}

/**
 * Extracts the top 1-2 BM25-matching test functions and their compact assertion lines from a test file.
 */
export function extractTopTestContracts(
    lines,
    { queryTerms = [], symbolNames = [], maxTests = 2, maxAssertionsPerTest = 2, maxLineLen = 96 } = {},
) {
    const blockInfo = scanTestBlocks(lines);
    if (!blockInfo.length) return [];
    const terms = [...new Set(queryTerms.map((t) => String(t).toLowerCase()).filter((t) => t.length >= 2))];
    const symLower = [
        ...new Set(
            symbolNames
                .map((s) =>
                    String(s ?? "")
                        .split(/[.#]|::/)
                        .pop()
                        ?.toLowerCase(),
                )
                .filter((s) => s && s.length >= 2),
        ),
    ];
    const termMatchers = terms.map((t) => ({ term: t, inBody: compileTermIdentMatcher(t) }));
    const bodyHitsByTerm = new Map();
    const df = new Map();
    for (const { term, inBody } of termMatchers) {
        let count = 0;
        const bodyHits = new Set();
        for (const info of blockInfo) {
            if (info.nameToks.has(term)) {
                count++;
            } else if (inBody(info)) {
                count++;
                bodyHits.add(info);
            }
        }
        if (count > 0) {
            df.set(term, count);
            bodyHitsByTerm.set(term, bodyHits);
        }
    }
    const nDocs = blockInfo.length;
    const scored = blockInfo.map((info) => {
        let score = 0;
        for (const s of symLower) {
            if (info.nameToks.has(s) || info.nameLower.includes(s)) score += 4.0;
            else if (info.bodyLower.includes(s)) score += 2.5;
        }
        for (const t of terms) {
            const docFreq = df.get(t);
            if (!docFreq) continue;
            const idf = Math.log(1 + (nDocs - docFreq + 0.5) / (docFreq + 0.5));
            if (info.nameToks.has(t)) score += idf * 2.2;
            else if (bodyHitsByTerm.get(t)?.has(info)) score += idf;
        }
        return { ...info, score };
    });
    scored.sort((a, b) => b.score - a.score || a.line - b.line);
    const chosen = scored[0].score > 0 ? scored.filter((s) => s.score > 0).slice(0, maxTests) : scored.slice(0, 1);
    return chosen.map((item) => ({
        name: item.name,
        line: item.line,
        score: item.score,
        assertions: extractCompactAssertions(lines, item.startIdx, item.endIdx, maxAssertionsPerTest, maxLineLen),
    }));
}

const REGEX_FILTER_RUNNERS = new Set(["vitest", "jest", "bun", "node-test", "go-test"]);

function extractSafeFilterToken(testName, isRegexRunner) {
    const splitter = isRegexRunner ? /[\r\n"'`$\\;|&<>()[\]{}+*?^.]+/ : /[^A-Za-z0-9_.:/-]+/;
    const minLen = isRegexRunner ? 3 : 2;
    let best = "";
    for (const part of String(testName ?? "").split(splitter)) {
        const cleaned = part.replace(/\s+/g, " ").trim();
        if (cleaned.length > best.length) best = cleaned;
    }
    const clipped = best.slice(0, 48).trim();
    return clipped.length >= minLen ? clipped : "";
}

function resolveFilterKind(runnerKind, cleanTarget) {
    if (runnerKind === "pytest" || runnerKind === "unittest") return "pytest";
    if (runnerKind === "vitest" || runnerKind === "jest" || runnerKind === "bun") return "js-t";
    if (runnerKind === "go-test") return "go-test";
    if (runnerKind === "cargo-test") return "cargo-test";
    if (runnerKind === "node-test") return "node-test";
    if (cleanTarget.endsWith(".py")) return "pytest";
    if (cleanTarget.endsWith(".go")) return "go-test";
    if (cleanTarget.endsWith(".rs")) return "cargo-test";
    return "none";
}

/**
 * Formats a runnable 1-command single-test filter ALWAYS routed through `plexer test`.
 */
export function formatSingleTestFilterCommand(runnerKind, targetRel, testName) {
    const cleanTarget = String(targetRel ?? "").trim();
    if (!cleanTarget) return "";
    const kind = resolveFilterKind(runnerKind, cleanTarget);
    if (kind === "none") return `plexer test ${cleanTarget}`;
    const isRegex =
        REGEX_FILTER_RUNNERS.has(runnerKind) || kind === "go-test" || kind === "js-t" || kind === "node-test";
    const token = extractSafeFilterToken(testName, isRegex);
    if (!token) return `plexer test ${cleanTarget}`;
    const arg = /^[A-Za-z0-9_.:/-]+$/.test(token) ? token : `"${token}"`;
    if (kind === "pytest") return `plexer test ${cleanTarget} -- -k ${arg}`;
    if (kind === "js-t") return `plexer test ${cleanTarget} -- -t ${arg}`;
    if (kind === "go-test") return `plexer test ${cleanTarget} -- -run ${arg}`;
    if (kind === "cargo-test") return `plexer test ${cleanTarget} -- ${arg}`;
    return `plexer test ${cleanTarget} -- --test-name-pattern ${arg}`;
}
