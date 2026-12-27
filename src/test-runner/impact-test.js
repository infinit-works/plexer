/**
 * Graph-selected impact test runner (`src/test-runner/impact-test.js`).
 * Detects repo test runner, selects graph-coupled tests from diff or explicit
 * targets, enforces fail-loud policy when 0 coupled tests match, executes with
 * bounded timeout + orphan-pipe safety, and auto-localizes failures inline.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { blastRadiusIn, warmBlastGrammars } from "../blast/blast.js";
import { changedFiles, refExists } from "../blast/diff.js";
import { formatLocalizedFailure, localizeFailureToSymbols } from "../blast/localize.js";
import { loadGraphCached } from "../context/graph-store.js";
import { contextDirFor } from "../context/node-file.js";
import { resolveSymbol } from "../context/symbol-query.js";
import { linkTestsForGraph } from "../context/test-links.js";
import { normalizeTerminalOutput, stripAnsi, stripQuoted } from "../exec/filters/ansi.js";
import { filterTestOutput, hasPassingTestSummary, loadConfiguredTestRunners } from "../exec/filters/tests.js";
import { spawnCaptured } from "../exec/process.js";
import { impactOfMany } from "../graph/traverse.js";
import { nodePackageEntry } from "../lsp/registry.js";
import { isContainedWithinRoot, resolveBinary } from "../util/binary.js";
import { readJson, tryStatSync } from "../util/fs.js";
import { NON_SCHEMA_ARTIFACT_LINK_RELATIONS } from "../util/graph-types.js";
import { isTestPath, toPosixPath } from "../util/paths.js";
import { isOutsideRelativePath, spanRange } from "../util/spans.js";
import { truncateUtf8Bytes } from "../util/truncate.js";

const NON_CODE_TEST_EXT_RE =
    /\.(?:json|jsonc|json5|ya?ml|toml|md|mdx|rst|txt|csv|tsv|xml|html?|css|scss|sass|less|svg|png|jpe?g|gif|webp|wasm|pdf|lock|log|snap|golden)$/i;
const NON_RUNNABLE_TEST_DIR_RE =
    /(?:^|\/)(?:archive|archives|fixtures?|testdata|__snapshots__|snapshots?|__mocks__|mocks?)\//i;
const HELPER_DIR_RE = /(?:^|\/)helpers?\//i,
    NAMED_AS_TEST_RE = /(?:^test_|_test\.|[.-](?:test|spec)\.|Tests?\.)/;
const NON_RUNNABLE_TEST_FILE_RE =
    /^(?:conftest\.py|__init__\.py|setup(?:[-_.]?tests?)?\.[cm]?[jt]sx?|(?:jest|vitest)\.setup\.[cm]?[jt]sx?|test[-_]?helpers?\.[a-z0-9]+|helpers?\.[cm]?[jt]sx?|fixtures?\.[a-z0-9]+)$/i;
const LUAU_MARKER_FILES = ["default.project.json", "rokit.toml", "aftman.toml", "pesde.toml", "wally.toml", ".luaurc"];
const NODE_VALUE_FLAGS = new Set([
    "--import",
    "--loader",
    "--require",
    "-r",
    "--env-file",
    "--env-file-if-exists",
    "--conditions",
    "-C",
    "--test-reporter",
    "--test-reporter-destination",
    "--test-name-pattern",
    "--test-skip-pattern",
    "--test-shard",
    "--test-timeout",
    "--test-concurrency",
    "--max-old-space-size",
]);
const NODE_BOOL_FLAG_PREFIXES = [
    "--experimental-",
    "--no-",
    "--enable-",
    "--expose-",
    "--trace-",
    "--inspect",
    "--test-",
];
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const ORPHAN_PIPE_GRACE_MS = 150;
const KILL_ESCALATION_MS = 500;

function isRunnableTestFile(absRoot, relPath) {
    if (!relPath || typeof relPath !== "string") return false;
    const norm = toPosixPath(relPath).replace(/^\.\//, "");
    if (!isTestPath(norm) || NON_CODE_TEST_EXT_RE.test(norm)) return false;
    const base = posix.basename(norm);
    if (NON_RUNNABLE_TEST_DIR_RE.test(norm) || NON_RUNNABLE_TEST_FILE_RE.test(base)) return false;
    if (HELPER_DIR_RE.test(norm) && !NAMED_AS_TEST_RE.test(base)) return false;
    if (/\.(?:py|go)$/.test(base) && !/^tests?[_.]|_test\.\w+$/.test(base)) return false; // pytest and go go by the name
    return Boolean(tryStatSync(join(absRoot, norm))?.isFile());
}

function unquoteShellToken(tok) {
    if ((tok.startsWith('"') && tok.endsWith('"')) || (tok.startsWith("'") && tok.endsWith("'"))) {
        return tok.slice(1, -1);
    }
    return tok;
}

function extractNodeTestFlags(script) {
    const segments = String(script || "").split(/&&|\|\||;|\n/);
    const seg = segments.find((s) => /\bnode\b[^\n]*--test\b/i.test(stripQuoted(s))) || "";
    const tokens = seg.match(/'[^']*'|"[^"]*"|\S+/g) ?? [];
    const nodeIdx = tokens.findIndex((t) => /^(?:node|node\.exe)$/i.test(unquoteShellToken(t)));
    if (nodeIdx < 0) return [];
    const flags = [];
    for (let i = nodeIdx + 1; i < tokens.length; i++) {
        const tok = unquoteShellToken(tokens[i]);
        if (tok === "--" || tok === "|" || tok === ">" || tok === "2>&1" || tok === "&&" || tok === "||" || tok === ";")
            break;
        if (tok === "--test") continue;
        if (!tok.startsWith("-")) continue;
        const eqIdx = tok.indexOf("=");
        if (eqIdx > 0) {
            const name = tok.slice(0, eqIdx);
            if (NODE_VALUE_FLAGS.has(name) || NODE_BOOL_FLAG_PREFIXES.some((p) => name.startsWith(p))) {
                flags.push(tok);
            }
            continue;
        }
        if (NODE_VALUE_FLAGS.has(tok) && i + 1 < tokens.length) {
            flags.push(tok, unquoteShellToken(tokens[++i]));
            continue;
        }
        if (NODE_BOOL_FLAG_PREFIXES.some((p) => tok.startsWith(p))) {
            flags.push(tok);
        }
    }
    return flags;
}

function hasExtensionShallow(absRoot, extRe) {
    const dirs = [absRoot, join(absRoot, "src"), join(absRoot, "test"), join(absRoot, "tests")];
    for (const d of dirs) {
        let entries;
        try {
            entries = readdirSync(d, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const ent of entries) {
            if (ent.isFile() && extRe.test(ent.name)) return true;
        }
    }
    return false;
}

function npmCommand(name, args) {
    if (process.platform === "win32") {
        // Spawn Node directly so test paths never pass through cmd.exe.
        const npm = process.env.npm_execpath;
        const dirs = [join(dirname(process.execPath), "node_modules", "npm", "bin")];
        if (npm && isAbsolute(npm) && basename(npm) === "npm-cli.js") dirs.unshift(dirname(npm));
        for (const dir of dirs) {
            const entry = join(dir, `${name}-cli.js`);
            if (existsSync(entry)) return { cmd: process.execPath, baseArgs: [entry, ...args] };
        }
    }
    return { cmd: name, baseArgs: args };
}

function jsTestRunner(absRoot, kind) {
    const args = kind === "vitest" ? ["run"] : [];
    const fullCommand = ["npx", kind, ...args].join(" ");
    const runner = { kind, name: kind, fullCommand, supportsFileArgs: true };
    const modules = join(absRoot, "node_modules");
    if (process.platform === "win32") {
        const entry = nodePackageEntry(modules, kind, kind);
        if (entry) return { ...runner, cmd: process.execPath, baseArgs: [entry, ...args] };
    } else {
        const bin = join(modules, ".bin", kind);
        if (existsSync(bin) && isContainedWithinRoot(bin, absRoot)) return { ...runner, cmd: bin, baseArgs: args };
    }
    return { ...runner, ...npmCommand("npx", [kind, ...args]) };
}

function fileTextContains(absPath, re) {
    try {
        return existsSync(absPath) && re.test(readFileSync(absPath, "utf8"));
    } catch {
        return false;
    }
}

const makeRunner = (kind, fullCommand, cmd, baseArgs, name = fullCommand) => ({
    kind,
    name,
    fullCommand,
    cmd,
    baseArgs,
    supportsFileArgs: true,
});

const nodeRunner = (flags = []) => {
    const args = [...flags, "--test"];
    return makeRunner("node-test", `node ${args.join(" ")}`, process.execPath, args, "node --test");
};

const makeUnittestRunner = () =>
    makeRunner("unittest", "python3 -m unittest discover", "python3", ["-m", "unittest"], "unittest");

function resolveConfiguredCustomRunner(absRoot) {
    const entries = loadConfiguredTestRunners(absRoot);
    for (const entry of entries) {
        if (!entry || typeof entry !== "object") continue;
        const cmd = typeof entry.cmd === "string" ? entry.cmd.trim() : "";
        if (!cmd) continue;
        const baseArgs = Array.isArray(entry.args) ? entry.args.map(String) : [];
        const script = typeof entry.script === "string" ? entry.script.trim() : "";
        if (script && !existsSync(join(absRoot, script))) continue;
        return {
            kind: typeof entry.kind === "string" && entry.kind ? entry.kind : "custom",
            name: typeof entry.name === "string" && entry.name ? entry.name : basename(cmd),
            fullCommand: `${cmd} ${baseArgs.join(" ")}`.trim(),
            cmd,
            baseArgs,
            supportsFileArgs: entry.supportsFileArgs !== false,
            ...(entry.timeoutFlag ? { timeoutFlag: String(entry.timeoutFlag) } : {}),
        };
    }
    return null;
}

/** The runner that package.json names in its test script or, without a real script, in its dependencies. */
function packageRunner(absRoot) {
    const pkgPath = join(absRoot, "package.json");
    if (!existsSync(pkgPath)) return null;
    const pkg = readJson(pkgPath) ?? {};
    const script = String(pkg.scripts?.test || "");
    const segments = stripQuoted(script)
        .split(/&&|\|\||;|\n/)
        .map((s) => s.trim())
        .filter((s) => s && !/^(?:echo|printf)\b/i.test(s));
    const runs = (re) => segments.some((s) => re.test(s));

    if (runs(/^(?:\S*\/)?vitest\b|\b(?:npx|pnpm\s+exec|yarn\s+exec)\s+(?:--no-install\s+)?vitest\b/i))
        return jsTestRunner(absRoot, "vitest");
    if (runs(/^(?:\S*\/)?jest\b|\b(?:npx|pnpm\s+exec|yarn\s+exec)\s+(?:--no-install\s+)?jest\b/i))
        return jsTestRunner(absRoot, "jest");
    if (runs(/^(?:\S*\/)?bun\s+test\b/i)) return makeRunner("bun", "bun test", "bun", ["test"]);
    if (runs(/^(?:\S*\/)?node(?:\.exe)?\b[^\n]*--test\b/i)) return nodeRunner(extractNodeTestFlags(script));
    if (script && !/Error:\s*no test specified/i.test(script)) {
        const { cmd, baseArgs } = npmCommand("npm", ["test"]);
        return { ...makeRunner("npm-test", "npm test", cmd, baseArgs), supportsFileArgs: false };
    }
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    const kind = ["vitest", "jest"].find((name) => name in deps);
    return kind ? jsTestRunner(absRoot, kind) : null;
}

function pythonRunner(absRoot) {
    const has = (name) => existsSync(join(absRoot, name));
    if (
        !["pyproject.toml", "pytest.ini", "conftest.py", "setup.cfg"].some(has) &&
        !hasExtensionShallow(absRoot, /^test_[^/]+\.py$|_test\.py$/i)
    )
        return null;
    const pytestBin = resolveBinary("pytest", { absRoot, checkVenvBin: true });
    if (pytestBin) return makeRunner("pytest", "pytest", pytestBin, []);
    const asksForPytest =
        has("pytest.ini") ||
        fileTextContains(join(absRoot, "pyproject.toml"), /\[tool\.pytest/i) ||
        fileTextContains(join(absRoot, "setup.cfg"), /\[(?:tool:)?pytest\]/i);
    return asksForPytest ? { ...makeRunner("pytest", "pytest", "pytest", []), available: false } : makeUnittestRunner();
}

export function detectTestRunner(rootDir) {
    const absRoot = resolve(rootDir);
    const runner = resolveConfiguredCustomRunner(absRoot) ?? packageRunner(absRoot) ?? pythonRunner(absRoot);
    if (runner) return runner;
    const has = (name) => existsSync(join(absRoot, name));
    if (has("go.mod")) return makeRunner("go-test", "go test ./...", "go", ["test"], "go test");
    if (has("Cargo.toml")) return makeRunner("cargo-test", "cargo test", "cargo", ["test"]);
    if (LUAU_MARKER_FILES.some(has) || hasExtensionShallow(absRoot, /\.luau$/i))
        return makeRunner("lune", "lune run tests", "lune", ["run"], "lune");
    if (hasExtensionShallow(absRoot, /\.(?:test|spec)\.[cm]?js$/i)) return nodeRunner();
    return { ...makeRunner("unknown", "", "", [], "unknown"), supportsFileArgs: false };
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

function buildInvocations(runner, testFiles, all, timeoutMs = 60000) {
    if (runner.timeoutFlag) {
        const timeoutSec = String(Math.max(1, Math.ceil((Number(timeoutMs) || 60000) / 1000)));
        const fileArgs = all || testFiles.length === 0 || !runner.supportsFileArgs ? [] : testFiles;
        const args = [...runner.baseArgs, runner.timeoutFlag, timeoutSec, ...fileArgs];
        return [{ cmd: runner.cmd, args, display: `${basename(runner.cmd)} ${args.join(" ")}` }];
    }
    if (all || testFiles.length === 0) {
        if (runner.kind === "go-test") {
            return [{ cmd: runner.cmd, args: [...runner.baseArgs, "./..."], display: runner.fullCommand }];
        }
        if (runner.kind === "lune") {
            return [{ cmd: runner.cmd, args: [...runner.baseArgs, "tests"], display: runner.fullCommand }];
        }
        if (runner.kind === "unittest") {
            return [{ cmd: runner.cmd, args: [...runner.baseArgs, "discover"], display: runner.fullCommand }];
        }
        return [{ cmd: runner.cmd, args: [...runner.baseArgs], display: runner.fullCommand }];
    }

    if (runner.kind === "node-test") {
        const base = runner.baseArgs?.length ? runner.baseArgs : ["--test"];
        const args = [...base, ...testFiles];
        return [{ cmd: process.execPath, args, display: `node ${args.join(" ")}` }];
    }
    if (runner.kind === "unittest") {
        const targets = testFiles.map(toUnittestTarget);
        const args = [...runner.baseArgs, ...targets];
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
        const args = ["test", ...pkgs];
        return [{ cmd: runner.cmd, args, display: `go ${args.join(" ")}` }];
    }
    if (runner.kind === "cargo-test") {
        const integ = [];
        const filters = [];
        for (const f of testFiles) {
            const norm = toPosixPath(f).replace(/^\.\//, "");
            if (norm.startsWith("tests/") && norm.endsWith(".rs")) {
                integ.push(basename(norm, ".rs"));
            } else {
                const mod = basename(norm, ".rs").replace(/_test$/, "");
                if (mod) filters.push(mod);
            }
        }
        const invocations = [];
        if (integ.length > 0) {
            const args = ["test", ...[...new Set(integ)].flatMap((t) => ["--test", t])];
            invocations.push({ cmd: runner.cmd, args, display: `cargo ${args.join(" ")}` });
        }
        if (filters.length > 0) {
            const uniqueFilters = [...new Set(filters)];
            const args =
                uniqueFilters.length === 1
                    ? ["test", "--lib", uniqueFilters[0]]
                    : ["test", "--lib", "--", ...uniqueFilters];
            invocations.push({ cmd: runner.cmd, args, display: `cargo ${args.join(" ")}` });
        }
        return invocations.length > 0 ? invocations : [{ cmd: runner.cmd, args: ["test"], display: "cargo test" }];
    }
    if (runner.kind === "lune") {
        return testFiles.map((f) => ({ cmd: runner.cmd, args: ["run", f], display: `lune run ${f}` }));
    }
    if (runner.kind === "npm-test" || !runner.supportsFileArgs) {
        const args = [...runner.baseArgs];
        const display = runner.fullCommand || `${basename(runner.cmd)} ${args.join(" ")}`.trim();
        return [{ cmd: runner.cmd, args, display }];
    }
    const args = [...runner.baseArgs, ...testFiles];
    const displayCmd = runner.cmd === process.execPath ? "node" : basename(runner.cmd);
    return [{ cmd: runner.cmd, args, display: `${displayCmd} ${args.join(" ")}`.trim() }];
}

function collectCoupledTestsFromBlast(absRoot, graph, blast, seedFiles) {
    const ranked = new Map();
    const record = (tf, rank) => {
        if (!isRunnableTestFile(absRoot, tf)) return;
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
                record(testFile, kind === "symbol_call" ? 3 : kind === "module_import" ? 2 : 1);
            }
        }
    }

    return [...ranked.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([p]) => p);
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

        const relCand = toPosixPath(isAbsolute(t) ? relative(absRoot, t) : t).replace(/^\.\//, "");
        const absCand = resolve(absRoot, relCand);
        const inside = !isOutsideRelativePath(relative(absRoot, absCand));

        if (inside && tryStatSync(absCand)?.isFile()) {
            if (isRunnableTestFile(absRoot, relCand)) {
                directTests.add(relCand);
            } else {
                addSyntheticFile(relCand);
            }
            continue;
        }

        if (graph?.nodes?.length) {
            const matched = resolveSymbol(graph, t);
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
            // Fallback: check direct incoming edges if symbol id matched
            const pathIndexed = graph._nodesByPath
                ? graph._nodesByPath.has(relCand)
                : graph.nodes.some((n) => n.path === relCand);
            if (matched.length === 0 && pathIndexed) {
                addSyntheticFile(relCand);
            }
        }
    }

    const seedFiles = [...syntheticByPath.values()];
    const blast =
        graph && seedFiles.length > 0
            ? blastRadiusIn(graph, ctxDir, seedFiles, "targets", 3, { rootDir: absRoot, includeHistory: false })
            : null;
    const fromBlast = collectCoupledTestsFromBlast(absRoot, graph, blast, seedFiles);
    const merged = new Set([...directTests, ...fromBlast]);

    if (graph?._inEdges && seedFiles.length > 0) {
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

    return {
        changedPaths: resolvedInputLabels,
        coupledTests: [...merged].sort(),
        distantTests: findDistantTests(absRoot, graph, seedFiles, merged),
    };
}

function spawnBounded(cmd, args, { cwd, timeoutMs }) {
    const childEnv = { ...process.env, PLEXER_NO_DAEMON: "1" };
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
    return {
        changedPaths: files.map((f) => f.path).sort(),
        coupledTests,
        distantTests: findDistantTests(absRoot, graph, files, coupledTests),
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

function localizeTestFailure(absRoot, graph, rawOutput, budget) {
    const maxBytes = Math.min(1400, Math.max(360, Math.floor(budget * 0.45)));
    const localized = localizeFailureToSymbols(absRoot, graph, rawOutput, { maxFrames: 3, maxBytes, contextLines: 3 });
    return { localized, rootCause: formatLocalizedFailure(localized, { maxBytes }) };
}

export async function runImpactTests(
    rootDir,
    {
        base,
        targets = [],
        all = false,
        strict = false,
        dryRun = false,
        contextDir,
        graph,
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

    if (!all && !hasTargets && base !== undefined && !refExists(absRoot, base)) {
        return {
            ok: false,
            skipped: true,
            reason: "invalid_base_ref",
            exitCode: 2,
            runner,
            changedFiles: [],
            coupledTests: [],
            hint: `Base ref "${base}" is not in this checkout.`,
        };
    }
    const selection = all
        ? { changedPaths: [], coupledTests: [], distantTests: [] }
        : hasTargets
          ? resolveExplicitTargets(absRoot, ctxDir, activeGraph, targets)
          : await resolveDiffTargets(absRoot, ctxDir, activeGraph, base);
    const { changedPaths, coupledTests } = selection;

    if (!all && coupledTests.length === 0) {
        const fullCmdHint = runner.fullCommand ? ` or \`${runner.fullCommand}\`` : "";
        const scopeDesc = changedPaths.length > 0 ? changedPaths.join(", ") : "current changes";
        return {
            ok: !strict,
            skipped: true,
            reason: "no_coupled_tests",
            exitCode: strict ? 2 : 0,
            runner,
            changedFiles: changedPaths,
            coupledTests: [],
            distantTests: selection.distantTests,
            hint: `No tests near the change (${scopeDesc}). Run \`plexer test --all\`${fullCmdHint} to execute the full test suite.`,
        };
    }
    if (runner.kind === "unknown") {
        return {
            ok: false,
            skipped: true,
            reason: "no_runner_detected",
            exitCode: 2,
            runner,
            changedFiles: changedPaths,
            coupledTests,
            hint: "No supported test runner was detected in this repository.",
        };
    }

    // A runner that takes no files runs every test anyway.
    const distantTests = runner.supportsFileArgs ? selection.distantTests : [];
    const invocations = buildInvocations(runner, coupledTests, Boolean(all), timeoutMs);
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
            maxBytes: budget,
        };
    }

    const { exitCode, timedOut, durationMs, rawOutput } = await runInvocations(invocations, absRoot, timeoutMs);
    const ok = exitCode === 0 && !timedOut;
    const failure = ok ? {} : localizeTestFailure(absRoot, activeGraph, rawOutput, budget);
    const outBudget = Math.max(400, budget - Buffer.byteLength(failure.rootCause ?? "", "utf8") - 160);
    const normalized = normalizeTerminalOutput(rawOutput);
    return {
        ok,
        skipped: false,
        dryRun: false,
        all: Boolean(all),
        exitCode,
        timedOut,
        durationMs,
        runner,
        command,
        changedFiles: changedPaths,
        coupledTests,
        distantTests,
        output: normalized ? filterTestOutput(normalized, { exitCode, maxBytes: outBudget }).text : "",
        rawOutput,
        maxBytes: budget,
        ...(failure.localized ? { localized: failure.localized } : {}),
        ...(failure.rootCause ? { rootCause: failure.rootCause } : {}),
    };
}

function distantTestsLine(tests) {
    if (!tests?.length) return [];
    const shown = tests.slice(0, 3).join(", ") + (tests.length > 3 ? ", …" : "");
    return [
        `not run: ${tests.length} test file${tests.length === 1 ? "" : "s"} further away (${shown}). \`plexer test --all\` runs everything.`,
    ];
}

export function formatImpactTestResult(res) {
    if (!res) return "[plexer test] no result";
    const budget = Math.max(300, Number(res.maxBytes) || 6000);

    if (res.skipped) {
        const lines = [
            `[plexer test] SKIPPED (${res.reason || "skipped"} · exit ${res.exitCode ?? 0})`,
            ...(res.changedFiles?.length ? [`changed: ${res.changedFiles.join(", ")}`] : []),
            ...(res.hint ? [res.hint] : []),
            ...distantTestsLine(res.distantTests),
        ];
        return truncateUtf8Bytes(lines.join("\n"), budget, "...");
    }

    if (res.dryRun) {
        const tests = res.coupledTests ?? [],
            unlisted = tests.filter((file) => !res.command.includes(file));
        const lines = [
            `[plexer test] DRY RUN · ${res.runner?.name || "runner"} · ${res.all ? "all tests" : `${tests.length} test file${tests.length === 1 ? "" : "s"}`}`,
            `cmd: ${res.command}`,
            ...(unlisted.length ? [`tests: ${tests.join(", ")}`] : []),
            ...distantTestsLine(res.distantTests),
        ];
        return truncateUtf8Bytes(lines.join("\n"), budget, "...");
    }

    const status = res.ok
        ? hasPassingTestSummary(stripAnsi(res.rawOutput ?? res.output ?? ""))
            ? "PASS"
            : "exit 0"
        : res.timedOut
          ? "TIMEOUT"
          : `FAIL (exit ${res.exitCode})`;
    const scope = res.all
        ? "all tests"
        : `${res.coupledTests?.length ?? 0} coupled test${(res.coupledTests?.length ?? 0) === 1 ? "" : "s"}`;
    const parts = [
        `[plexer test] ${status} (${res.durationMs ?? 0}ms) · ${res.runner?.name || "runner"} · ${scope}`,
        `cmd: ${res.command}`,
        ...distantTestsLine(res.distantTests),
    ];
    if (!res.ok && res.rootCause) {
        parts.push("", res.rootCause);
    }
    if (res.output) {
        parts.push("", res.output);
    }
    const rendered = parts.join("\n");
    return Buffer.byteLength(rendered, "utf8") <= budget ? rendered : truncateUtf8Bytes(rendered, budget, "...");
}
