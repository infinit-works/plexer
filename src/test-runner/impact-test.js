/**
 * `plexer test`: finds the test runner, runs the tests that reach a change, and names the symbols a failure points to.
 */
import { readdirSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, posix, relative, resolve } from "node:path";
import { blastRadiusIn, warmBlastGrammars } from "../blast/blast.js";
import { changedFiles, refExists } from "../blast/diff.js";
import { formatLocalizedFailure, localizeFailureToSymbols } from "../blast/localize.js";
import {
    buildCargoTestArgGroups,
    detectTestRunner,
    makeUnittestRunner,
    resolveCargoTestTarget,
} from "../config/test-runner.js";
import { loadGraphCached } from "../context/graph-store.js";
import { readAgySession } from "../util/session.js";
import { contextDirFor, isTestPath, toPosixPath } from "../util/paths.js";
import { resolveSymbol } from "../context/symbol-query.js";
import { linkTestsForGraph } from "../context/test-links.js";
import { normalizeTerminalOutput } from "../exec/filters/ansi.js";
import { filterTestOutput } from "../exec/filters/tests.js";
import { formatImpactTestResult, resolveRunnerExtraArgs } from "./format-result.js";
import { buildExecEnv } from "../util/exec-env.js";
import { spawnCaptured } from "../exec/process.js";
import { writeExecSpillFile } from "../exec/run.js";
import { inspectSyntaxErrorsSync } from "../graph/ast-guard.js";
import { impactOfMany } from "../graph/traverse.js";
import { tryFsCall, tryRealpath, tryStatSync } from "../util/fs.js";
import { isInterfaceDispatchEdge, NON_SCHEMA_ARTIFACT_LINK_RELATIONS } from "../util/graph-types.js";
import { isOutsideRelativePath, MAX_SOURCE_READ_BYTES, resolveSafeRepoFile, spanRange } from "../util/spans.js";

export { detectTestRunner };

const NON_CODE_TEST_EXT_RE =
    /\.(?:json|jsonc|json5|ya?ml|toml|md|mdx|rst|txt|csv|tsv|xml|html?|css|scss|sass|less|svg|png|jpe?g|gif|webp|wasm|pdf|lock|log|snap|golden)$/i;
const NON_RUNNABLE_TEST_DIR_RE =
    /(?:^|\/)(?:archive|archives|fixtures?|testdata|__snapshots__|snapshots?|__mocks__|mocks?)\//i;
const HELPER_DIR_RE = /(?:^|\/)helpers?\//i,
    NAMED_AS_TEST_RE = /(?:^test_|_test\.|[.-](?:test|spec)\.|Tests?\.)/;
const NON_RUNNABLE_TEST_FILE_RE =
    /^(?:conftest\.py|__init__\.py|setup(?:[-_.]?tests?)?\.[cm]?[jt]sx?|(?:jest|vitest)\.setup\.[cm]?[jt]sx?|test[-_]?helpers?\.[a-z0-9]+|helpers?\.[cm]?[jt]sx?|fixtures?\.[a-z0-9]+)$/i;
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const ORPHAN_PIPE_GRACE_MS = 150;
const KILL_ESCALATION_MS = 500;
const HIGH_TIER_COUPLED_KINDS = new Set(["symbol_call", "stem_companion", "inline_rust_test"]);

function resolveEnvSessionId(env) {
    if (!env || env.PLEXER_NO_SESSION === "1") return null;
    return (
        env.PLEXER_SESSION_ID ||
        env.ANTIGRAVITY_CONVERSATION_ID ||
        env.ANTIGRAVITY_TRAJECTORY_ID ||
        env.ANTIGRAVITY_ROOT_CONVERSATION_ID ||
        env.CLAUDE_CODE_SESSION_ID ||
        env.CLAUDE_SESSION_ID ||
        env.CODEX_THREAD_ID ||
        env.CODEX_SESSION_ID ||
        env.GEMINI_SESSION_ID ||
        env.GEMINI_CLI_SESSION_ID ||
        env.CURSOR_TRACE_ID ||
        env.CURSOR_SESSION_ID ||
        null
    );
}

function loadSessionEditedFilesInPrompt() {
    try {
        const sid = resolveEnvSessionId(process.env);
        if (!sid) return [];
        const state = readAgySession(sid);
        return Array.isArray(state?.editedFilesInPrompt) ? state.editedFilesInPrompt : [];
    } catch {
        return [];
    }
}

function resolveEditedProdFilesInPrompt(absRoot, explicitEditedFiles) {
    const rawList = Array.isArray(explicitEditedFiles) ? explicitEditedFiles : loadSessionEditedFilesInPrompt();
    if (!rawList.length) return [];
    const normAbs = toPosixPath(resolve(absRoot)).replace(/\/+$/, "");
    const normReal = toPosixPath(tryRealpath(absRoot) ?? absRoot).replace(/\/+$/, "");
    const out = [];
    const seen = new Set();
    for (const entry of rawList) {
        const s = String(entry ?? "").trim();
        if (!s) continue;
        let rel = s;
        const sepIdx = s.indexOf("::");
        if (sepIdx > 0) {
            const entryRoot = toPosixPath(s.slice(0, sepIdx)).replace(/\/+$/, "");
            if (entryRoot !== normAbs && entryRoot !== normReal) continue;
            rel = s.slice(sepIdx + 2);
        } else if (isAbsolute(s)) {
            const r = relative(absRoot, s);
            if (isOutsideRelativePath(r)) continue;
            rel = r;
        }
        rel = toPosixPath(rel).replace(/^\.\//, "");
        if (!rel || isTestPath(rel) || seen.has(rel)) continue;
        seen.add(rel);
        out.push(rel);
    }
    return out;
}

function findUnrunHighTierCoupledTests(absRoot, graph, editedProdFiles, ranTests) {
    if (!graph?.nodes?.length || !editedProdFiles.length) return [];
    const ranSet = new Set(
        (ranTests ?? []).map((tf) => toPosixPath(stripPytestNodeId(tf)).replace(/^\.\//, "")).filter(Boolean),
    );
    const links = linkTestsForGraph(graph);
    const ranked = new Map();
    for (const prodFile of editedProdFiles) {
        for (const { testFile, kind } of links.testsForFile(prodFile) ?? []) {
            if (!HIGH_TIER_COUPLED_KINDS.has(kind)) continue;
            const norm = toPosixPath(testFile).replace(/^\.\//, "");
            if (
                !norm ||
                ranSet.has(norm) ||
                !isRunnableTestFile(absRoot, norm, { allowInlineRust: kind === "inline_rust_test" })
            )
                continue;
            const rank = kind === "symbol_call" ? 2 : 1;
            if (rank > (ranked.get(norm) ?? 0)) ranked.set(norm, rank);
        }
    }
    return [...ranked.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([file]) => file);
}

function stripPytestNodeId(raw) {
    const s = String(raw || "");
    const idx = s.indexOf("::");
    return idx > 0 ? s.slice(0, idx) : s;
}

function isRunnableTestFile(absRoot, relPath, { allowInlineRust = false } = {}) {
    if (!relPath || typeof relPath !== "string") return false;
    const baseRel = stripPytestNodeId(relPath);
    const norm = toPosixPath(baseRel).replace(/^\.\//, "");
    const inlineRust = allowInlineRust && norm.endsWith(".rs");
    if ((!isTestPath(norm) && !inlineRust) || NON_CODE_TEST_EXT_RE.test(norm)) return false;
    const base = posix.basename(norm);
    if (NON_RUNNABLE_TEST_DIR_RE.test(norm) || NON_RUNNABLE_TEST_FILE_RE.test(base)) return false;
    if (HELPER_DIR_RE.test(norm) && !NAMED_AS_TEST_RE.test(base)) return false;
    // pytest and go go by the name
    if (/\.(?:py|go)$/.test(base) && !/^tests?[_.]|_test\.\w+$/.test(base)) return false;
    if (norm.endsWith(".rs")) {
        const cargoTarget = resolveCargoTestTarget(absRoot, norm);
        if (cargoTarget && cargoTarget.runnable === false) return false;
    }
    return Boolean(tryStatSync(join(absRoot, norm))?.isFile());
}

function collectRunnableTestsInDir(absRoot, relDir, limit = 200) {
    const out = [];
    const skipDirs = new Set(["node_modules", ".git", "dist", "build", "target", ".venv", "venv", "__pycache__"]);
    const walk = (absDir, curRel) => {
        if (out.length >= limit) return;
        let entries;
        try {
            entries = readdirSync(absDir, { withFileTypes: true });
        } catch {
            return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const ent of entries) {
            if (out.length >= limit) break;
            if (ent.name.startsWith(".") || skipDirs.has(ent.name)) continue;
            const nextRel = curRel ? `${curRel}/${ent.name}` : ent.name;
            const nextAbs = join(absDir, ent.name);
            if (ent.isDirectory()) {
                if (NON_RUNNABLE_TEST_DIR_RE.test(`${nextRel}/`)) continue;
                walk(nextAbs, nextRel);
            } else if (ent.isFile() && isRunnableTestFile(absRoot, nextRel)) {
                out.push(nextRel);
            }
        }
    };
    const norm = toPosixPath(relDir).replace(/^\.\//, "").replace(/\/+$/, "");
    walk(join(absRoot, norm), norm === "." ? "" : norm);
    return out;
}

function toUnittestTarget(relPath) {
    const norm = toPosixPath(relPath).replace(/^\.\//, "");
    if (!norm.endsWith(".py")) return norm;
    const modParts = norm.slice(0, -3).split("/");
    if (modParts.every((p) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(p))) {
        return modParts.join(".");
    }
    return norm;
}

function appendCargoArgs(baseArgs, extraArgs) {
    if (!extraArgs.length) return baseArgs;
    if (baseArgs.includes("--") && extraArgs[0] === "--") return [...baseArgs, ...extraArgs.slice(1)];
    return [...baseArgs, ...extraArgs];
}

function buildInvocations(runner, testFiles, all, timeoutMs = 60000, extraArgs = [], absRoot = null) {
    const extra = Array.isArray(extraArgs) ? extraArgs.filter((x) => x !== undefined && x !== null && x !== "") : [];
    const displayCmdFor = () => {
        if (runner.cmd === process.execPath) return "node";
        return basename(runner.cmd);
    };
    if (runner.timeoutFlag) {
        const timeoutSec = String(Math.max(1, Math.ceil((Number(timeoutMs) || 60000) / 1000)));
        const fileArgs = all || testFiles.length === 0 || !runner.supportsFileArgs ? [] : testFiles;
        const args = [...runner.baseArgs, runner.timeoutFlag, timeoutSec, ...fileArgs, ...extra];
        return [{ cmd: runner.cmd, args, display: `${displayCmdFor()} ${args.join(" ")}`.trim() }];
    }
    if (all || testFiles.length === 0) {
        if (runner.kind === "go-test") {
            const args = [...runner.baseArgs, ...extra, "./..."];
            return [{ cmd: runner.cmd, args, display: `go ${args.join(" ")}` }];
        }
        if (runner.kind === "lune") {
            const args = [...runner.baseArgs, "tests", ...extra];
            return [{ cmd: runner.cmd, args, display: `lune ${args.join(" ")}` }];
        }
        if (runner.kind === "unittest") {
            const args = [...runner.baseArgs, "discover", ...extra];
            return [{ cmd: runner.cmd, args, display: `python3 ${args.join(" ")}` }];
        }
        if (runner.kind === "npm-test" || !runner.supportsFileArgs) {
            const args = extra.length ? [...runner.baseArgs, "--", ...extra] : [...runner.baseArgs];
            const display = extra.length ? `${runner.fullCommand} -- ${extra.join(" ")}` : runner.fullCommand;
            return [{ cmd: runner.cmd, args, display }];
        }
        if (runner.kind === "cargo-test") {
            const args = appendCargoArgs([...runner.baseArgs], extra);
            return [{ cmd: runner.cmd, args, display: `cargo ${args.join(" ")}` }];
        }
        const args = [...runner.baseArgs, ...extra];
        const display = extra.length ? `${runner.fullCommand} ${extra.join(" ")}`.trim() : runner.fullCommand;
        return [{ cmd: runner.cmd, args, display }];
    }

    if (runner.kind === "node-test") {
        const base = runner.baseArgs?.length ? runner.baseArgs : ["--test"];
        const args = [...base, ...extra, ...testFiles];
        return [{ cmd: process.execPath, args, display: `node ${args.join(" ")}` }];
    }
    if (runner.kind === "unittest") {
        const targets = testFiles.map((f) => toUnittestTarget(stripPytestNodeId(f)));
        const args = [...runner.baseArgs, ...extra, ...targets];
        return [{ cmd: runner.cmd, args, display: `python3 ${args.join(" ")}` }];
    }
    if (runner.kind === "go-test") {
        const pkgs = [
            ...new Set(
                testFiles.map((f) => {
                    const d = posix.dirname(toPosixPath(f).replace(/^\.\//, ""));
                    return !d || d === "." ? "." : d.startsWith("./") ? d : `./${d}`;
                }),
            ),
        ].sort();
        const args = ["test", ...extra, ...pkgs];
        return [{ cmd: runner.cmd, args, display: `go ${args.join(" ")}` }];
    }
    if (runner.kind === "cargo-test") {
        const argLists = buildCargoTestArgGroups(testFiles, absRoot);
        if (argLists.length > 0) {
            return argLists.map((base) => {
                const args = appendCargoArgs(base, extra);
                return { cmd: runner.cmd, args, display: `cargo ${args.join(" ")}` };
            });
        }
        const args = appendCargoArgs(["test"], extra);
        return [{ cmd: runner.cmd, args, display: `cargo ${args.join(" ")}` }];
    }
    if (runner.kind === "lune") {
        return testFiles.map((f) => {
            const args = ["run", f, ...extra];
            return { cmd: runner.cmd, args, display: `lune ${args.join(" ")}` };
        });
    }
    if (runner.kind === "npm-test" || !runner.supportsFileArgs) {
        const args = extra.length ? [...runner.baseArgs, "--", ...extra] : [...runner.baseArgs];
        const baseDisp = runner.fullCommand || `${displayCmdFor()} ${runner.baseArgs.join(" ")}`.trim();
        const display = extra.length ? `${baseDisp} -- ${extra.join(" ")}` : baseDisp;
        return [{ cmd: runner.cmd, args, display }];
    }
    const args = [...runner.baseArgs, ...testFiles, ...extra];
    return [{ cmd: runner.cmd, args, display: `${displayCmdFor()} ${args.join(" ")}`.trim() }];
}

function collectCoupledTestsFromBlast(absRoot, graph, blast, seedFiles) {
    const ranked = new Map();
    const record = (tf, rank, allowInlineRust = false) => {
        if (!isRunnableTestFile(absRoot, tf, { allowInlineRust })) return;
        const norm = toPosixPath(tf).replace(/^\.\//, "");
        if (rank > (ranked.get(norm) ?? -1)) ranked.set(norm, rank);
    };

    for (const f of seedFiles) {
        if (f.status !== "deleted" && isRunnableTestFile(absRoot, f.path)) record(f.path, 4);
    }

    if (blast) {
        for (const mod of blast.testModules ?? []) {
            for (const tf of mod.files ?? []) record(tf, 3);
        }
        for (const area of blast.areas ?? []) {
            for (const tf of area.testFiles ?? []) record(tf, 2);
        }
        for (const hit of blast.impacted ?? []) {
            if (hit?.path && isTestPath(hit.path)) record(hit.path, hit.depth === 1 ? 3 : 2);
        }
    }

    if (graph?.nodes?.length) {
        const testLinks = linkTestsForGraph(graph);
        for (const f of seedFiles) {
            if (f.status === "deleted") continue;
            for (const { testFile, kind } of testLinks.testsForFile(f.path) ?? []) {
                record(
                    testFile,
                    kind === "symbol_call" ? 3 : kind === "inline_rust_test" ? 2.5 : kind === "module_import" ? 2 : 1,
                    kind === "inline_rust_test",
                );
            }
        }
    }

    return [...ranked.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([p]) => p);
}

function isExportedSymbol(sym, fileNodes) {
    if (sym.exported) return true;
    return Boolean(sym.owner && fileNodes.some((n) => n.name === sym.owner && n.exported));
}

function countExternalCallers(graph, byId, sym) {
    const edges = graph._inEdges
        ? (graph._inEdges.get(sym.id) ?? [])
        : (graph.edges ?? []).filter((e) => e.target === sym.id);
    const callers = new Set();
    for (const e of edges) {
        if (
            !e ||
            e.broken ||
            e.relation === "contains" ||
            NON_SCHEMA_ARTIFACT_LINK_RELATIONS.has(e.relation) ||
            isInterfaceDispatchEdge(e)
        )
            continue;
        if (!e.source || e.source === sym.id) continue;
        const src = byId.get(e.source);
        if (!src?.path || src.path === sym.path || isTestPath(src.path)) continue;
        callers.add(src.id);
    }
    return callers.size;
}

/** Max external production caller fanout across edited exported symbols. */
function computeEditedExportedFanout(graph, files) {
    if (!graph?.nodes?.length || !Array.isArray(files) || !files.length) {
        return { maxExportedFanout: 0, highFanoutSymbol: null };
    }
    const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    let maxExportedFanout = 0;
    let highFanoutSymbol = null;
    for (const f of files) {
        if (!f?.path || f.status === "deleted" || isTestPath(f.path)) continue;
        const fileNodes = graph._nodesByPath?.get(f.path) ?? graph.nodes.filter((n) => n.path === f.path);
        const symbols = fileNodes.filter((n) => n.kind !== "file" && isExportedSymbol(n, fileNodes));
        const touched = f.ranges?.length
            ? symbols.filter((n) => {
                  const sp = spanRange(n.span);
                  return sp && f.ranges.some((r) => r.start <= sp.end && r.end >= sp.start);
              })
            : symbols;
        for (const sym of touched) {
            const count = countExternalCallers(graph, byId, sym);
            if (count > maxExportedFanout) {
                maxExportedFanout = count;
                highFanoutSymbol = sym.name || null;
            }
        }
    }
    return { maxExportedFanout, highFanoutSymbol };
}

function countSyntaxErrorsInFiles(absRoot, files) {
    if (!Array.isArray(files) || !files.length) return 0;
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    let total = 0;
    let checked = 0;
    for (const f of files) {
        if (checked >= 12) break;
        if (!f?.path || f.status === "deleted" || isTestPath(f.path)) continue;
        const safe = resolveSafeRepoFile(absRoot, realRoot, f.path, { maxBytes: MAX_SOURCE_READ_BYTES });
        if (!safe) continue;
        const source = tryFsCall(null, () => readFileSync(safe.realFile, "utf8"));
        if (typeof source !== "string") continue;
        checked++;
        const diag = inspectSyntaxErrorsSync(f.path, source);
        if (diag?.errorCount) total += diag.errorCount;
    }
    return total;
}

/** Runnable tests that also reach the changed code, but over more steps than the ones chosen. */
function findDistantTests(absRoot, graph, files, chosen) {
    const seeds = files.flatMap((f) => {
        const symbols = (
            graph?._nodesByPath?.get(f.path) ??
            graph?.nodes?.filter((n) => n.path === f.path) ??
            []
        ).filter((n) => n.kind !== "file");
        const touched = (n) => {
            const span = spanRange(n.span);
            return span && f.ranges.some((r) => r.start <= span.end && r.end >= span.start);
        };
        return f.ranges?.length ? symbols.filter(touched) : symbols;
    });
    if (seeds.length === 0) return [];
    const known = new Set(chosen);
    const paths = impactOfMany(graph, seeds, Number.MAX_SAFE_INTEGER, "in").map((hit) => hit.node?.path);
    return [...new Set(paths)].filter((path) => path && !known.has(path) && isRunnableTestFile(absRoot, path)).sort();
}

function resolveExplicitSymbolTarget(absRoot, graph, byId, testLinks, token, relCand, directTests, addSyntheticFile) {
    if (!graph?.nodes?.length) return;
    const matched = resolveSymbol(graph, token);
    for (const node of matched) {
        if (!node?.path) continue;
        if (isRunnableTestFile(absRoot, node.path)) {
            directTests.add(node.path);
            continue;
        }
        addSyntheticFile(node.path, spanRange(node.span));
        for (const { testFile } of testLinks?.testsForSymbol(node.id, node.path, true) ?? []) {
            if (isRunnableTestFile(absRoot, testFile)) directTests.add(testFile);
        }
        for (const hit of impactOfMany(graph, [node], 3, "in")) {
            const hitNode = hit.node ?? byId?.get(hit.id);
            if (hitNode?.path && isRunnableTestFile(absRoot, hitNode.path)) directTests.add(hitNode.path);
        }
    }
    const pathIndexed = graph._nodesByPath
        ? graph._nodesByPath.has(relCand)
        : graph.nodes.some((n) => n.path === relCand);
    if (matched.length === 0 && pathIndexed) addSyntheticFile(relCand);
}

function collectDirectInEdgeTests(absRoot, graph, byId, seedFiles, merged) {
    if (!graph?._inEdges || seedFiles.length === 0) return;
    for (const sf of seedFiles) {
        for (const n of graph._nodesByPath?.get(sf.path) ?? []) {
            for (const e of graph._inEdges.get(n.id) ?? []) {
                if (e.relation === "contains" || NON_SCHEMA_ARTIFACT_LINK_RELATIONS.has(e.relation)) continue;
                const src = byId?.get(e.source);
                if (src?.path && isRunnableTestFile(absRoot, src.path)) merged.add(src.path);
            }
        }
    }
}

function resolveExplicitTargets(absRoot, ctxDir, graph, targets) {
    const directTests = new Set();
    const syntheticByPath = new Map();
    const resolvedInputLabels = [];

    const addSyntheticFile = (relPath, range = null) => {
        let entry = syntheticByPath.get(relPath);
        if (!entry) {
            entry = { path: relPath, status: "modified", ranges: [], oldRanges: [], hunks: [] };
            syntheticByPath.set(relPath, entry);
        }
        if (range) entry.ranges.push(range);
    };

    const byId = graph?._byId ?? (graph?.nodes ? new Map(graph.nodes.map((n) => [n.id, n])) : null);
    const testLinks = graph?.nodes?.length ? linkTestsForGraph(graph) : null;

    for (const raw of targets) {
        const t = String(raw || "").trim();
        if (!t) continue;
        resolvedInputLabels.push(t);

        const nodeIdIdx = t.indexOf("::");
        const fileToken = nodeIdIdx > 0 ? t.slice(0, nodeIdIdx) : t;
        const nodeIdSuffix = nodeIdIdx > 0 ? t.slice(nodeIdIdx) : "";
        const relCand = toPosixPath(isAbsolute(fileToken) ? relative(absRoot, fileToken) : fileToken).replace(
            /^\.\//,
            "",
        );
        const absCand = resolve(absRoot, relCand);
        const st = !isOutsideRelativePath(relative(absRoot, absCand)) ? tryStatSync(absCand) : null;

        if (st?.isFile()) {
            if (isRunnableTestFile(absRoot, relCand))
                directTests.add(nodeIdSuffix ? `${relCand}${nodeIdSuffix}` : relCand);
            else addSyntheticFile(relCand);
            continue;
        }
        if (st?.isDirectory() && !nodeIdSuffix) {
            for (const tf of collectRunnableTestsInDir(absRoot, relCand)) directTests.add(tf);
            continue;
        }
        resolveExplicitSymbolTarget(absRoot, graph, byId, testLinks, t, relCand, directTests, addSyntheticFile);
    }

    const seedFiles = [...syntheticByPath.values()];
    const blast =
        graph && seedFiles.length > 0
            ? blastRadiusIn(graph, ctxDir, seedFiles, "targets", 3, { rootDir: absRoot, includeHistory: false })
            : null;
    const merged = new Set([...directTests, ...collectCoupledTestsFromBlast(absRoot, graph, blast, seedFiles)]);
    collectDirectInEdgeTests(absRoot, graph, byId, seedFiles, merged);

    const { maxExportedFanout, highFanoutSymbol } = computeEditedExportedFanout(graph, seedFiles);
    return {
        changedPaths: resolvedInputLabels,
        coupledTests: [...merged].sort(),
        distantTests: findDistantTests(absRoot, graph, seedFiles, merged),
        seedFiles,
        contractBreakCount: blast?.contractBreaks?.length ?? 0,
        maxExportedFanout,
        highFanoutSymbol,
    };
}

function spawnBounded(cmd, args, { cwd, timeoutMs }) {
    const childEnv = { ...buildExecEnv(cwd, process.env), PLEXER_NO_DAEMON: "1" };
    delete childEnv.NODE_TEST_CONTEXT;
    return spawnCaptured({
        cmdArgv: [cmd, ...args],
        cwd,
        env: childEnv,
        orphanPipeGraceMs: ORPHAN_PIPE_GRACE_MS,
        maxCaptureBytes: MAX_CAPTURE_BYTES,
        killOrphanGroup: true,
        timeoutMs: Math.max(100, Number(timeoutMs) || 60000),
        killEscalationMs: KILL_ESCALATION_MS,
    });
}

/** The tests near the files that differ from `base`. */
async function resolveDiffTargets(absRoot, ctxDir, graph, base) {
    const diff = changedFiles(absRoot, base);
    const files = diff?.files ?? [];
    if (graph) await warmBlastGrammars(files, graph);
    const blast =
        graph && files.length > 0
            ? blastRadiusIn(graph, ctxDir, files, diff.basis, 3, {
                  rootDir: absRoot,
                  baseRef: diff.baseRef,
                  includeHistory: false,
              })
            : null;
    const coupledTests = collectCoupledTestsFromBlast(absRoot, graph, blast, files);
    const { maxExportedFanout, highFanoutSymbol } = computeEditedExportedFanout(graph, files);
    return {
        changedPaths: files.map((f) => f.path).sort(),
        coupledTests,
        distantTests: findDistantTests(absRoot, graph, files, coupledTests),
        seedFiles: files,
        contractBreakCount: blast?.contractBreaks?.length ?? 0,
        maxExportedFanout,
        highFanoutSymbol,
    };
}

/** Runs the commands in turn within one time limit. The first failure sets the exit code. */
async function runInvocations(invocations, cwd, timeoutMs) {
    const startedAt = Date.now();
    const stdoutParts = [];
    const stderrParts = [];
    let exitCode = 0;
    let timedOut = false;
    for (const inv of invocations) {
        const remaining = Math.max(100, (Number(timeoutMs) || 60000) - (Date.now() - startedAt));
        const res = await spawnBounded(inv.cmd, inv.args, { cwd, timeoutMs: remaining });
        if (res.stdout) stdoutParts.push(res.stdout);
        if (res.stderr) stderrParts.push(res.stderr);
        exitCode ||= res.exitCode;
        timedOut = res.timedOut;
        if (timedOut) break;
    }
    const durationMs = Date.now() - startedAt;
    const stdout = stdoutParts.join("\n");
    const stderr = stderrParts.join("\n");
    const rawOutput = !stderr ? stdout : !stdout ? stderr : `${stdout}${stdout.endsWith("\n") ? "" : "\n"}${stderr}`;
    return { exitCode, timedOut, durationMs, rawOutput };
}

function localizeTestFailure(absRoot, graph, rawOutput, budget, rawBytes = 0) {
    const baseCap = rawBytes > 0 ? Math.min(budget, Math.max(420, Math.floor(rawBytes * 0.55))) : budget;
    const maxBytes = Math.min(2000, Math.max(220, Math.floor(baseCap * 0.72)));
    const compact = rawBytes > 0 && rawBytes < 900;
    const localized = localizeFailureToSymbols(absRoot, graph, rawOutput, {
        maxFrames: compact ? 2 : 3,
        maxBytes,
        contextLines: compact ? 2 : 3,
    });
    return { localized, rootCause: formatLocalizedFailure(localized, { maxBytes }) };
}

const INTERNAL_STACK_LINE_RE =
    /^\s*at\s+(?:Test\.|Suite\.|startSubtestAfterBootstrap\b|node:internal\/|async\s+node:internal\/|process\.)/;

function compressTestRawOutput(rawOutput, rawBytes, ok, exitCode, outBudget) {
    const normalized = normalizeTerminalOutput(rawOutput);
    if (!normalized) return { output: "", wasFilteredOrTruncated: false };
    const sourceText = ok
        ? normalized
        : normalized
              .split("\n")
              .filter((l) => !INTERNAL_STACK_LINE_RE.test(l))
              .join("\n");
    const filtered = filterTestOutput(sourceText, { exitCode, maxBytes: outBudget });
    const wasFilteredOrTruncated = filtered.truncated || filtered.filtered || sourceText !== normalized;
    const output =
        Buffer.byteLength(filtered.text, "utf8") <= rawBytes
            ? filtered.text
            : Buffer.byteLength(normalized, "utf8") <= rawBytes
              ? normalized
              : rawOutput;
    return { output, wasFilteredOrTruncated };
}

function emptyTestSelection() {
    return {
        changedPaths: [],
        coupledTests: [],
        distantTests: [],
        seedFiles: [],
        contractBreakCount: 0,
        maxExportedFanout: 0,
        highFanoutSymbol: null,
    };
}

function makeSkippedTestResult({ ok, reason, exitCode, runner, changedPaths, coupledTests, distantTests, hint }) {
    return {
        ok,
        skipped: true,
        reason,
        exitCode,
        runner,
        changedFiles: changedPaths,
        coupledTests,
        ...(distantTests ? { distantTests } : {}),
        hint,
    };
}

export async function runImpactTests(
    rootDir,
    {
        base,
        targets = [],
        runnerArgs = [],
        filter,
        grep,
        goRun,
        testNamePattern,
        verbose = false,
        bail = false,
        all = false,
        strict = false,
        dryRun = false,
        contextDir,
        graph,
        editedFilesInPrompt,
        maxBytes = 6000,
        timeoutMs = 60000,
    } = {},
) {
    const absRoot = resolve(rootDir);
    const ctxDir = contextDirFor(absRoot, contextDir);
    const activeGraph = graph ?? loadGraphCached(ctxDir);
    let runner = detectTestRunner(absRoot);
    if (runner.available === false) runner = makeUnittestRunner();
    const budget = Math.max(300, Number(maxBytes) || 6000);
    const hasTargets = Array.isArray(targets) && targets.length > 0;
    const extraArgs = resolveRunnerExtraArgs(runner, {
        runnerArgs,
        filter,
        grep,
        goRun,
        testNamePattern,
        verbose,
        bail,
    });

    if (!all && !hasTargets && base !== undefined && !refExists(absRoot, base)) {
        return makeSkippedTestResult({
            ok: false,
            reason: "invalid_base_ref",
            exitCode: 2,
            runner,
            changedPaths: [],
            coupledTests: [],
            hint: `Base ref "${base}" is not in this checkout.`,
        });
    }
    const selection = all
        ? emptyTestSelection()
        : hasTargets
          ? resolveExplicitTargets(absRoot, ctxDir, activeGraph, targets)
          : await resolveDiffTargets(absRoot, ctxDir, activeGraph, base);
    const { changedPaths, coupledTests } = selection;

    if (!all && coupledTests.length === 0 && (hasTargets || extraArgs.length === 0)) {
        const fullCmdHint = runner.fullCommand ? ` or \`${runner.fullCommand}\`` : "";
        const scopeDesc = changedPaths.length > 0 ? changedPaths.join(", ") : "current changes";
        return makeSkippedTestResult({
            ok: !strict,
            reason: "no_coupled_tests",
            exitCode: strict ? 2 : 0,
            runner,
            changedPaths,
            coupledTests: [],
            distantTests: selection.distantTests,
            hint: `No tests near the change (${scopeDesc}). Run \`plexer test --all\`${fullCmdHint} to execute the full test suite.`,
        });
    }
    if (runner.kind === "unknown") {
        return makeSkippedTestResult({
            ok: false,
            reason: "no_runner_detected",
            exitCode: 2,
            runner,
            changedPaths,
            coupledTests,
            hint: "No supported test runner was detected in this repository.",
        });
    }

    const distantTests = runner.supportsFileArgs ? selection.distantTests : [];
    const invocations = buildInvocations(runner, coupledTests, Boolean(all), timeoutMs, extraArgs, absRoot);
    const command = invocations.map((inv) => inv.display).join(" && ");
    if (dryRun) {
        return {
            ok: true,
            skipped: false,
            dryRun: true,
            all: Boolean(all),
            exitCode: 0,
            durationMs: 0,
            runner,
            command,
            changedFiles: changedPaths,
            coupledTests,
            distantTests,
            ...(extraArgs.length ? { runnerArgs: extraArgs } : {}),
            maxBytes: budget,
        };
    }

    const { exitCode, timedOut, durationMs, rawOutput } = await runInvocations(invocations, absRoot, timeoutMs);
    const ok = exitCode === 0 && !timedOut;
    let syntaxErrorCount = 0;
    if (ok && selection.seedFiles?.length) {
        if (activeGraph) await warmBlastGrammars(selection.seedFiles, activeGraph);
        syntaxErrorCount = countSyntaxErrorsInFiles(absRoot, selection.seedFiles);
    }
    const isNarrowPass = ok && !all && runner.supportsFileArgs !== false && (hasTargets || extraArgs.length > 0);
    const unrunCoupledTests = isNarrowPass
        ? findUnrunHighTierCoupledTests(
              absRoot,
              activeGraph,
              resolveEditedProdFilesInPrompt(absRoot, editedFilesInPrompt),
              coupledTests,
          )
        : [];
    const rawBytes = Buffer.byteLength(rawOutput ?? "", "utf8");
    const failure = ok ? {} : localizeTestFailure(absRoot, activeGraph, rawOutput, budget, rawBytes);
    const outBudget = Math.max(400, budget - Buffer.byteLength(failure.rootCause ?? "", "utf8") - 220);
    const { output, wasFilteredOrTruncated } = compressTestRawOutput(rawOutput, rawBytes, ok, exitCode, outBudget);
    const spillPath =
        !ok && rawBytes > 0 && (wasFilteredOrTruncated || rawBytes > outBudget)
            ? writeExecSpillFile(command, rawOutput)
            : null;
    return {
        ok,
        skipped: false,
        dryRun: false,
        all: Boolean(all),
        strict: Boolean(strict),
        exitCode,
        timedOut,
        durationMs,
        runner,
        command,
        changedFiles: changedPaths,
        coupledTests,
        distantTests,
        ...(unrunCoupledTests.length ? { unrunCoupledTests } : {}),
        contractBreakCount: selection.contractBreakCount ?? 0,
        syntaxErrorCount,
        maxExportedFanout: selection.maxExportedFanout ?? 0,
        ...(selection.highFanoutSymbol ? { highFanoutSymbol: selection.highFanoutSymbol } : {}),
        ...(extraArgs.length ? { runnerArgs: extraArgs } : {}),
        output,
        rawOutput,
        ...(spillPath ? { spillPath } : {}),
        maxBytes: budget,
        ...(failure.localized ? { localized: failure.localized } : {}),
        ...(failure.rootCause ? { rootCause: failure.rootCause } : {}),
    };
}

export { formatImpactTestResult };
