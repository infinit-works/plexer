/**
 * Repo integrity, dependency, test coverage, hollow-test, and monolith-accretion detectors (`src/health/integrity.js`).
 */
import { existsSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { inspectArtifactLinks, inspectManifestDependencies, inspectRepoScripts } from "../graph/artifact-links.js";
import { linkTestsForGraph } from "../context/test-links.js";
import { isTestPath, pushMap } from "../util/paths.js";
import { walkTreeCursor } from "./ast-cursor.js";
import { barePackageName, extractJsTsImportSpecifiers, isVirtualOrHostDep, parseAstSync } from "./ast-slop.js";
import { isStrictExtractedEdge } from "./graph-metrics.js";
import { classifyZone, normPath } from "./store.js";

/** A call, macro or type that can make a test fail. `ASSERTING_WORD` may be any part of the name, as in `checkResponse(` or `t.Errorf(`. */
const ASSERTING_WORD =
    "assert|expect|check|verif|should|must|ensure|require|raises|throws|reject|resolves|fail|fatal|error|equal|match";
const CAN_FAIL_RE = new RegExp(
    `\\b\\w*(?:${ASSERTING_WORD})\\w*!?\\s*[(<]|\\b(?:assert|throw|raise)\\s|\\bshould\\.|\\.(?:ok|toBe)\\s*\\(`,
    "i",
);
const EXPECTED_TYPE_ERROR_RE = /@ts-expect-error/;
const COMMENT_LINE_RE = /^\s*(?:\/\/|#|\*|\/\*).*$/gm;
const COMMENT_ONLY_STRIP_RE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*/g;
const escapeDepRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const TEST_WRAPPER_CALLEE_RE = /^(?:it|test|describe\.only|it\.only|test\.only|Deno\.test|Bun\.test)$/;
/** Rust is left out: its integration tests run the built program. */
const TEST_NAME_RE = /(?:test|spec).*\.(?!rs$)\w+$/i;
const FIXTURE_PATH_RE = /(?:^|\/)(?:fixtures?|testdata|__fixtures__|goldens?)\/[^/]+$/i;
const CODE_TEST_EXT_RE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx|py|go|rs|luau|lua|rb|java|kt|cs|php|swift)$/i;

export function makeBrokenArtifactFinding(e, src) {
    const line = Array.isArray(e.sites) && e.sites.length > 0 ? Number(e.sites[0]) || 1 : 1;
    const isSpan =
        e.reason === "line_out_of_range" || e.reason === "invalid_span" || /:L\d+/.test(String(e.rawRef || ""));
    const target = e.rawRef ?? e.target;
    return {
        rule: isSpan ? "broken_span" : "broken_link",
        category: "integrity_tests",
        severity: e.relation === "manifest_link" || e.relation === "workflow_link" ? "high" : "medium",
        file: src,
        line,
        endLine: line,
        symbol: target ?? null,
        message: isSpan
            ? `Broken line span reference \`${target}\` (${e.relation}${e.reason ? `: ${e.reason}` : ""}).`
            : `Broken ${e.relation} target \`${target}\`${e.reason ? ` (${e.reason})` : ""}.`,
    };
}

function checkArtifactIntegrity(repoRoot, graph, fileFilter) {
    const findings = [];
    for (const e of inspectArtifactLinks(repoRoot, graph).broken) {
        const src = normPath(e.source);
        if ((!fileFilter && classifyZone(src) === "archive") || (fileFilter && !fileFilter(src))) continue;
        findings.push(makeBrokenArtifactFinding(e, src));
    }
    return findings;
}

function collectImportedPackagesFromContents(fileContents, { precomputedImports = null } = {}) {
    const imported = new Map();
    for (const [relPath, content] of fileContents) {
        if (!/\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i.test(relPath) || typeof content !== "string") continue;
        let specifiers = precomputedImports?.has?.(relPath) ? precomputedImports.get(relPath) : null;
        if (!specifiers) {
            const root = parseAstSync(relPath, content)?.root ?? null;
            try {
                if (root) specifiers = extractJsTsImportSpecifiers(root);
            } finally {
                root?._tree?.delete?.();
            }
        }
        for (const { spec, line } of specifiers ?? []) {
            const pkg = barePackageName(spec);
            if (pkg && !isVirtualOrHostDep(spec, pkg, relPath) && !imported.has(pkg))
                imported.set(pkg, { file: relPath, line, spec });
        }
    }
    return imported;
}

function checkManifestDependencies(repoRoot, fileContents, fileFilter, opts = {}) {
    const findings = [];
    const { manifests, allDeclared } = inspectManifestDependencies(repoRoot);
    const npmManifests = manifests.filter((m) => m.ecosystem === "npm");
    if (npmManifests.length === 0) return findings;

    const scriptParts = [],
        selfNames = new Set();
    for (const m of npmManifests) {
        try {
            const pkg = JSON.parse(readFileSync(join(resolve(repoRoot), m.file), "utf8"));
            if (pkg?.name) selfNames.add(pkg.name);
            if (pkg?.scripts && typeof pkg.scripts === "object")
                scriptParts.push(...Object.values(pkg.scripts).filter((v) => typeof v === "string"));
        } catch {
            /* ignore */
        }
    }
    const allScriptsText = scriptParts.join(" ");
    const imported = collectImportedPackagesFromContents(fileContents, opts);

    if (!opts.skipPhantomDeps) {
        for (const [pkg, loc] of imported) {
            if (
                allDeclared.has(pkg) ||
                allDeclared.has(`@types/${pkg}`) ||
                selfNames.has(pkg) ||
                (fileFilter && !fileFilter(loc.file))
            )
                continue;
            findings.push({
                rule: "phantom_dep",
                category: "integrity_tests",
                severity: "high",
                file: loc.file,
                line: loc.line,
                endLine: loc.line,
                symbol: pkg,
                message: `\`${pkg}\` is imported in ${loc.file}:L${loc.line}, but not in package.json.`,
            });
        }
    }
    if (!fileFilter) {
        for (const m of npmManifests) {
            for (const dep of m.dependencies) {
                if (dep.startsWith("@types/") || imported.has(dep)) continue;
                const binHint = dep.includes("/") ? dep.split("/").pop() : dep;
                const depBoundaryRe = new RegExp(`(?<![A-Za-z0-9_$-])${escapeDepRe(dep)}(?![A-Za-z0-9_$-])`);
                const binBoundaryRe =
                    binHint?.length >= 3
                        ? new RegExp(`(?<![A-Za-z0-9_$-])${escapeDepRe(binHint)}(?![A-Za-z0-9_$-])`)
                        : null;
                if (depBoundaryRe.test(allScriptsText) || (binBoundaryRe && binBoundaryRe.test(allScriptsText)))
                    continue;
                let mentioned = false;
                for (const text of fileContents.values())
                    if (typeof text === "string" && depBoundaryRe.test(text)) {
                        mentioned = true;
                        break;
                    }
                if (mentioned) continue;
                findings.push({
                    rule: "unused_dep",
                    category: "integrity_tests",
                    severity: "low",
                    file: m.file,
                    line: 1,
                    endLine: 1,
                    symbol: dep,
                    message: `No code or script uses the dependency \`${dep}\` of ${m.file}.`,
                });
            }
        }
    }
    return findings;
}

function checkScriptsAndFixtures(repoRoot, graph, fileFilter) {
    const findings = [];
    const repoScripts = inspectRepoScripts(repoRoot, graph);
    const referencedBins = new Set(
        (repoScripts.scriptFiles ?? [])
            .filter((sf) => sf.referenced && sf.path.startsWith("bin/"))
            .map((sf) => sf.path.replace(/\.(?:[cm]?js|sh|cmd|ps1)$/i, "")),
    );
    for (const raw of repoScripts.orphanScripts) {
        const sp = normPath(raw);
        // Skip extensionless launcher shims that pair with an existing referenced bin/<name>.{js,mjs,cjs,sh,cmd,ps1}.
        if (sp.startsWith("bin/") && !sp.includes(".") && referencedBins.has(sp)) continue;
        if (!fileFilter || fileFilter(sp)) {
            findings.push({
                rule: "orphan_script",
                category: "integrity_tests",
                severity: "low",
                file: sp,
                line: 1,
                endLine: 1,
                symbol: posix.basename(sp),
                message: `No manifest, workflow, doc or code mentions the script \`${sp}\`.`,
            });
        }
    }
    const referenced = new Set();
    for (const e of graph?.edges ?? []) if (e && !e.broken && e.target) referenced.add(normPath(e.target));
    for (const n of graph?.nodes ?? []) {
        if (!n?.path) continue;
        const p = normPath(n.path);
        if (
            !FIXTURE_PATH_RE.test(p) ||
            (fileFilter && !fileFilter(p)) ||
            referenced.has(p) ||
            referenced.has(posix.dirname(p))
        )
            continue;
        findings.push({
            rule: "orphan_fixture",
            category: "integrity_tests",
            severity: "low",
            file: p,
            line: 1,
            endLine: 1,
            symbol: posix.basename(p),
            message: `No code, test or doc mentions the fixture \`${p}\`.`,
        });
    }
    return findings;
}

/** Every file that a test uses, directly or through other files. A Rust file can hold its own tests. */
function filesReachedByTests(graph, byId, testFiles, fileContents) {
    const uses = new Map();
    for (const e of graph.edges ?? []) {
        if (!isStrictExtractedEdge(e) || e.relation === "contains") continue;
        const from = byId.get(e.source)?.path,
            to = byId.get(e.target)?.path;
        if (from && to && from !== to) pushMap(uses, normPath(from), normPath(to));
    }
    const reached = new Set(testFiles);
    for (const [file, text] of fileContents ?? [])
        if (file.endsWith(".rs") && /#\[(?:cfg\(test\)|test)\]/.test(text)) reached.add(file);
    for (const file of reached) for (const used of uses.get(file) ?? []) reached.add(used);
    return reached;
}

function checkTestCoverageIntegrity(graph, fileContents, fileFilter) {
    const findings = [];
    if (!graph || !Array.isArray(graph.nodes)) return findings;
    const testLinks = linkTestsForGraph(graph);
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    const prodImporters = new Map(),
        allTestFiles = new Set(),
        prodFiles = new Set();

    for (const n of graph.nodes) {
        if (n.kind !== "file" || !n.path) continue;
        const p = normPath(n.path),
            zone = classifyZone(p);
        if (zone === "production") prodFiles.add(p);
        else if (zone === "test" && CODE_TEST_EXT_RE.test(p)) allTestFiles.add(p);
    }
    for (const e of graph.edges ?? []) {
        if (!isStrictExtractedEdge(e) || (e.relation !== "imports" && e.relation !== "reexports")) continue;
        const s = byId.get(e.source),
            t = byId.get(e.target);
        if (s?.kind !== "file" || t?.kind !== "file") continue;
        const sp = normPath(s.path),
            tp = normPath(t.path);
        if (prodFiles.has(sp) && prodFiles.has(tp) && sp !== tp) {
            let set = prodImporters.get(tp);
            if (!set) prodImporters.set(tp, (set = new Set()));
            set.add(sp);
        }
    }
    const tested = filesReachedByTests(graph, byId, allTestFiles, fileContents);
    for (const [f, importers] of prodImporters) {
        if (
            importers.size < 4 ||
            (fileFilter && !fileFilter(f)) ||
            tested.has(f) ||
            testLinks.testsForFile(f).length > 0
        )
            continue;
        findings.push({
            rule: "untested_hub",
            category: "integrity_tests",
            severity: importers.size >= 8 ? "high" : "medium",
            file: f,
            line: 1,
            endLine: 1,
            symbol: posix.basename(f),
            blastRadius: importers.size,
            message: `${importers.size} files import \`${f}\`, but no test reaches it.`,
        });
    }
    const linkedTests = new Set();
    for (const testMap of testLinks.fileTests.values()) for (const tf of testMap.keys()) linkedTests.add(normPath(tf));
    for (const tf of allTestFiles) {
        if (linkedTests.has(tf) || !TEST_NAME_RE.test(posix.basename(tf)) || (fileFilter && !fileFilter(tf))) continue;
        const codeNoComments = String(fileContents?.get?.(tf) ?? "").replace(COMMENT_ONLY_STRIP_RE, "");
        if (
            /\b(?:spawn|spawnSync|execFile|execFileSync|execSync|bin\/)\b|from\s+['"][^'"]*\/bench\//.test(
                codeNoComments,
            )
        )
            continue;
        findings.push({
            rule: "orphan_test",
            category: "integrity_tests",
            severity: "low",
            file: tf,
            line: 1,
            endLine: 1,
            symbol: posix.basename(tf),
            message: `\`${tf}\` uses no code outside of tests.`,
        });
    }
    return findings;
}

function isInsideFunction(node) {
    for (let cur = node.parent; cur; cur = cur.parent) if (cur.type === "function_definition") return true;
    return false;
}

export function checkHollowTestsInFile(filePath, content, { root = null, touchedLines = null } = {}) {
    const normFile = normPath(filePath);
    if (!isTestPath(normFile) || typeof content !== "string") return [];
    let ownTree = false,
        astRoot = root;
    if (!astRoot) {
        const parsed = parseAstSync(normFile, content);
        if (!parsed) return [];
        astRoot = parsed.root;
        ownTree = true;
    }
    const tests = [],
        asserting = new Set(),
        bodies = new Map();
    const bodyOf = (node) => (node ? content.slice(node.startIndex, node.endIndex) : "");
    const canFail = (body) => {
        const code = body.replace(COMMENT_LINE_RE, "");
        return (
            CAN_FAIL_RE.test(code) ||
            EXPECTED_TYPE_ERROR_RE.test(body) ||
            [...code.matchAll(/\b(\w+)\s*\(/g)].some(([, name]) => asserting.has(name))
        );
    };
    const addTest = (node, bodyNode, sym, label) => {
        const s = (node.startPosition?.row ?? 0) + 1,
            e = (node.endPosition?.row ?? s - 1) + 1;
        if (touchedLines?.size > 0 && ![...touchedLines].some((ln) => ln >= s && ln <= e)) return;
        tests.push({
            body: bodyOf(bodyNode),
            finding: {
                rule: "hollow_test",
                category: "integrity_tests",
                severity: "medium",
                file: normFile,
                line: s,
                endLine: e,
                symbol: sym,
                message: `Test \`${label}\` checks nothing: neither it nor a helper it calls in this file can fail on a wrong result.`,
            },
        });
    };
    try {
        walkTreeCursor(astRoot, (cursor) => {
            if (!cursor.nodeIsNamed) return false;
            const type = cursor.nodeType;
            if (type === "call_expression") {
                const mCall = /^([A-Za-z_$][\w$.]*)\s*\(/.exec(
                    content.slice(cursor.startIndex, Math.min(cursor.endIndex, cursor.startIndex + 24)),
                );
                if (mCall && TEST_WRAPPER_CALLEE_RE.test(mCall[1])) {
                    const node = cursor.currentNode,
                        args = node.childForFieldName?.("arguments");
                    let title = "",
                        cb = null;
                    for (let i = 0, n = args?.namedChildCount || 0; i < n; i++) {
                        const arg = args.namedChild(i);
                        if (i === 0 && (arg.type === "string" || arg.type === "template_string"))
                            title = content
                                .slice(arg.startIndex, arg.endIndex)
                                .replace(/^["'`]|["'`]$/g, "")
                                .slice(0, 60);
                        if (
                            arg.type === "arrow_function" ||
                            arg.type === "function_expression" ||
                            arg.type === "function"
                        )
                            cb = arg;
                    }
                    if (cb)
                        addTest(
                            node,
                            cb.childForFieldName?.("body"),
                            title || `${mCall[1]}@L${(node.startPosition?.row ?? 0) + 1}`,
                            title || mCall[1],
                        );
                }
            } else if (
                type === "function_definition" ||
                type === "function_declaration" ||
                type === "variable_declarator"
            ) {
                const node = cursor.currentNode;
                const name = bodyOf(node.childForFieldName?.("name"));
                const body = node.childForFieldName?.(type === "variable_declarator" ? "value" : "body");
                if (type !== "variable_declarator" && /^(?:test_|Test[A-Z])/.test(name) && !isInsideFunction(node))
                    addTest(node, body, name, name);
                else if (name) bodies.set(name, bodyOf(body));
            }
            return false;
        });
    } finally {
        if (ownTree) astRoot?._tree?.delete?.();
    }
    for (let known = -1; known !== asserting.size; ) {
        known = asserting.size;
        for (const [name, body] of bodies) if (!asserting.has(name) && canFail(body)) asserting.add(name);
    }
    // A `test_…` function that yields is a pytest fixture.
    return tests
        .filter(({ body }) => body && !/^\s*yield\b/m.test(body) && !canFail(body))
        .map(({ finding }) => finding);
}

export function checkMonolithAccretion(diffFiles, repoRoot) {
    const findings = [];
    if (!Array.isArray(diffFiles) || !repoRoot) return findings;
    const absRoot = resolve(repoRoot);
    for (const df of diffFiles) {
        if (!df || df.status === "deleted") continue;
        const p = normPath(df.path);
        if (classifyZone(p) !== "production") continue;
        let added = 0,
            removed = 0;
        if (df.ranges?.length > 0) {
            for (const r of df.ranges) if (!r.pureDeletion) added += Math.max(0, r.end - r.start + 1);
            for (const r of df.oldRanges ?? []) removed += Math.max(0, r.end - r.start + 1);
        } else {
            for (const h of df.hunks ?? []) {
                for (const l of h.lines ?? []) {
                    if (l.sign === "+") added++;
                    else if (l.sign === "-") removed++;
                }
                added += Number(h.dropped || 0);
            }
        }
        const netGrowth = added - removed;
        const absFile = join(absRoot, p);
        if (netGrowth < 100 || !existsSync(absFile)) continue;
        try {
            const loc = readFileSync(absFile, "utf8").split(/\r?\n/).length;
            if (loc > 600) {
                findings.push({
                    rule: "monolith_accretion",
                    category: "integrity_tests",
                    severity: netGrowth >= 200 || loc >= 1000 ? "high" : "medium",
                    file: p,
                    line: 1,
                    endLine: loc,
                    symbol: posix.basename(p),
                    message: `\`${p}\` (${loc} LOC) grew by ${netGrowth} lines in this diff.`,
                });
            }
        } catch {
            /* skip unreadable */
        }
    }
    return findings;
}

export function runIntegrityChecks(
    repoRoot,
    graph,
    {
        fileContents = new Map(),
        precomputedImports = null,
        skipHollowTests = false,
        skipPhantomDeps = false,
        diffFiles = null,
        fileFilter = null,
    } = {},
) {
    const findings = [
        ...checkArtifactIntegrity(repoRoot, graph, fileFilter),
        ...checkManifestDependencies(repoRoot, fileContents, fileFilter, { precomputedImports, skipPhantomDeps }),
        ...checkScriptsAndFixtures(repoRoot, graph, fileFilter),
        ...checkTestCoverageIntegrity(graph, fileContents, fileFilter),
    ];
    if (!skipHollowTests) {
        for (const [relPath, content] of fileContents) {
            if (isTestPath(relPath) && (!fileFilter || fileFilter(relPath))) {
                findings.push(...checkHollowTestsInFile(relPath, content));
            }
        }
    }
    if (diffFiles) findings.push(...checkMonolithAccretion(diffFiles, repoRoot));
    return findings;
}
