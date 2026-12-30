/**
 * Test-runner detection and custom test-runner config loading.
 * Kept in src/config/ so both src/graph/explore.js and src/test-runner/impact-test.js
 * can detect the repo's runner without introducing a cross-directory dependency cycle.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, posix, resolve } from "node:path";
import { buildExecEnv, findPoetryVenvBinDirs, isSafeAncestorDir } from "../util/exec-env.js";
import { nodePackageEntry } from "../lsp/registry.js";
import { isContainedWithinRoot, resolveBinary } from "../util/binary.js";
import { readJson, tryStatSync } from "../util/fs.js";
import { toPosixPath } from "../util/paths.js";
import { cacheDir } from "../util/state.js";
import { globalConfigPath } from "./middleware.js";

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

const stripQuoted = (s) => String(s || "").replace(/'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"/g, '""');

function readExtraTestRunnersFromConfig(filePath) {
    if (!filePath || !existsSync(filePath)) return [];
    try {
        const parsed = JSON.parse(readFileSync(filePath, "utf8"));
        const list = Array.isArray(parsed?.extraTestRunners)
            ? parsed.extraTestRunners
            : Array.isArray(parsed?.testRunners)
              ? parsed.testRunners
              : [];
        return list.filter(
            (entry) =>
                entry && (typeof entry === "string" || (typeof entry === "object" && typeof entry.cmd === "string")),
        );
    } catch {
        return [];
    }
}

export function loadConfiguredTestRunners(repoRoot = null, opts = {}) {
    const out = [];
    if (Array.isArray(opts.extraTestRunners)) out.push(...opts.extraTestRunners);
    if (Array.isArray(opts.testRunners)) out.push(...opts.testRunners);
    out.push(...readExtraTestRunnersFromConfig(opts.globalPath ?? globalConfigPath(opts.env ?? process.env)));
    if (repoRoot)
        out.push(...readExtraTestRunnersFromConfig(join(cacheDir(repoRoot, opts.overrideDir), "middleware.json")));
    return out;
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

function resolveInstalledJsTestBin(absRoot, kind, { allowExternal = false } = {}) {
    const checkModules = (modulesDir, requireContained = true) => {
        if (process.platform === "win32") {
            const entry = nodePackageEntry(modulesDir, kind, kind);
            return entry && (!requireContained || isContainedWithinRoot(entry, absRoot))
                ? { cmd: process.execPath, entry }
                : null;
        }
        const bin = join(modulesDir, ".bin", kind);
        if (existsSync(bin) && (!requireContained || isContainedWithinRoot(bin, absRoot))) {
            return { cmd: bin, entry: null };
        }
        const entry = nodePackageEntry(modulesDir, kind, kind);
        return entry && (!requireContained || isContainedWithinRoot(entry, absRoot))
            ? { cmd: process.execPath, entry }
            : null;
    };
    const rootHit = checkModules(join(absRoot, "node_modules"), true);
    if (rootHit) return rootHit;
    for (const container of ["packages", "apps", "workspaces"]) {
        const wsDir = join(absRoot, container);
        if (!existsSync(wsDir)) continue;
        try {
            for (const ent of readdirSync(wsDir, { withFileTypes: true })) {
                if (!ent.isDirectory()) continue;
                const hit = checkModules(join(wsDir, ent.name, "node_modules"), true);
                if (hit) return hit;
            }
        } catch {
            /* ignore unreadable workspace dirs */
        }
    }
    if (!allowExternal) return null;
    for (const entry of String(process.env.NODE_PATH ?? "")
        .split(delimiter)
        .filter(Boolean)) {
        const modDir = resolve(entry);
        const directHit = checkModules(modDir, false);
        if (directHit) return directHit;
        if (basename(modDir) !== "node_modules") {
            const nestedHit = checkModules(join(modDir, "node_modules"), false);
            if (nestedHit) return nestedHit;
        }
    }
    let anc = dirname(absRoot);
    for (let up = 0; up < 3 && anc && anc !== absRoot && isSafeAncestorDir(anc); up++) {
        const ancHit = checkModules(join(anc, "node_modules"), false);
        if (ancHit) return ancHit;
        const next = dirname(anc);
        if (!next || next === anc) break;
        anc = next;
    }
    return null;
}

function jsTestRunner(absRoot, kind) {
    const args = kind === "vitest" ? ["run"] : [];
    const fullCommand = ["npx", kind, ...args].join(" ");
    const runner = { kind, name: kind, fullCommand, supportsFileArgs: true };
    const installed = resolveInstalledJsTestBin(absRoot, kind, { allowExternal: true });
    if (installed) {
        return installed.entry
            ? { ...runner, cmd: installed.cmd, baseArgs: [installed.entry, ...args] }
            : { ...runner, cmd: installed.cmd, baseArgs: args };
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

export const makeUnittestRunner = () =>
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

function resolveLocalVenvPytest(absRoot) {
    const binSub = process.platform === "win32" ? "Scripts" : "bin";
    const names = process.platform === "win32" ? ["pytest.exe", "pytest"] : ["pytest"];
    const localVenvs = [".venv", "venv", "virtualenv", ".virtualenv", "env"];
    for (const v of localVenvs) {
        if (v === "env" && !existsSync(join(absRoot, v, "pyvenv.cfg"))) continue;
        for (const n of names) {
            const p = join(absRoot, v, binSub, n);
            if (existsSync(p) && isContainedWithinRoot(p, absRoot)) return p;
        }
    }
    for (const envKey of ["UV_PROJECT_ENVIRONMENT", "VIRTUAL_ENV", "CONDA_PREFIX"]) {
        const dir = process.env[envKey];
        if (!dir) continue;
        for (const n of names) {
            const p = join(dir, binSub, n);
            if (existsSync(p)) return p;
        }
    }
    for (const binDir of findPoetryVenvBinDirs(absRoot, process.env)) {
        for (const n of names) {
            const p = join(binDir, n);
            if (existsSync(p)) return p;
        }
    }
    return null;
}

function resolveLocalVenvPythonWithPytest(absRoot) {
    const binSub = process.platform === "win32" ? "Scripts" : "bin";
    const pyNames = process.platform === "win32" ? ["python.exe", "python3.exe"] : ["python3", "python"];
    for (const v of [".venv", "venv", "virtualenv", ".virtualenv"]) {
        const vRoot = join(absRoot, v);
        const pyBin = pyNames
            .map((n) => join(vRoot, binSub, n))
            .find((p) => existsSync(p) && isContainedWithinRoot(p, absRoot));
        if (!pyBin) continue;
        if (existsSync(join(vRoot, "Lib", "site-packages", "pytest"))) return pyBin;
        const libDir = join(vRoot, "lib");
        if (!existsSync(libDir)) continue;
        try {
            for (const ent of readdirSync(libDir, { withFileTypes: true })) {
                if (!ent.isDirectory() || !ent.name.startsWith("python")) continue;
                if (existsSync(join(libDir, ent.name, "site-packages", "pytest"))) return pyBin;
            }
        } catch {
            /* ignore unreadable lib dirs */
        }
    }
    return null;
}

function detectPackageScriptRunner(absRoot, pkg, rawScript, visited = new Set()) {
    const script = String(rawScript || "");
    const segments = stripQuoted(script)
        .split(/&&|\|\||;|\n/)
        .map((s) => s.trim())
        .filter((s) => s && !/^(?:echo|printf)\b/i.test(s));
    const runs = (re) => segments.some((s) => re.test(s));

    if (
        runs(
            /^(?:\S*\/)?vitest\b|\b(?:npx|pnpx|bunx|pnpm(?:\s+exec)?|yarn(?:\s+exec)?)\s+(?:--no-install\s+)?vitest\b/i,
        )
    )
        return jsTestRunner(absRoot, "vitest");
    if (runs(/^(?:\S*\/)?jest\b|\b(?:npx|pnpx|bunx|pnpm(?:\s+exec)?|yarn(?:\s+exec)?)\s+(?:--no-install\s+)?jest\b/i))
        return jsTestRunner(absRoot, "jest");
    if (runs(/^(?:\S*\/)?bun\s+test\b/i)) return makeRunner("bun", "bun test", "bun", ["test"]);
    if (runs(/^(?:\S*\/)?node(?:\.exe)?\b[^\n]*--test\b/i)) return nodeRunner(extractNodeTestFlags(script));

    // Follow 1-2 hops of npm/pnpm/yarn/bun script delegation when the target script exists in package.json.
    const scripts = pkg?.scripts && typeof pkg.scripts === "object" ? pkg.scripts : null;
    if (scripts && visited.size < 4) {
        for (const seg of segments) {
            const m = /^(?:npm\s+run|pnpm(?:\s+run)?|yarn(?:\s+run)?|bun\s+run)\s+([A-Za-z0-9:_-]+)(?:\s|$)/i.exec(seg);
            if (!m) continue;
            const subName = m[1];
            if (visited.has(subName) || typeof scripts[subName] !== "string") continue;
            visited.add(subName);
            const nested = detectPackageScriptRunner(absRoot, pkg, scripts[subName], visited);
            if (nested) return nested;
        }
    }
    return null;
}

const EXPLICIT_OTHER_JS_RUNNER_RE =
    /\b(?:mocha|ava|tap|jasmine|karma|playwright|cypress)\b|node(?:\.exe)?\b[^\n]*--test\b/i;
const WORKSPACE_WRAPPER_SCRIPT_RE = /^(?:pnpm|yarn|npm|bun|turbo|nx|lerna|wireit)\b/i;

/** The runner that package.json names in its test script or, without a real script, in its dependencies. */
function packageRunner(absRoot) {
    const pkgPath = join(absRoot, "package.json");
    if (!existsSync(pkgPath)) return null;
    const pkg = readJson(pkgPath) ?? {};
    const script = String(pkg.scripts?.test || "");
    const direct = detectPackageScriptRunner(absRoot, pkg, script, new Set(["test"]));
    if (direct) return direct;
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    const installedKind = ["vitest", "jest"].find((name) =>
        Boolean(resolveInstalledJsTestBin(absRoot, name, { allowExternal: false })),
    );
    const depKind = ["vitest", "jest"].find((name) => name in deps);
    const hasRealScript = Boolean(script && !/Error:\s*no test specified/i.test(script));
    const cleanScript = stripQuoted(script).trim();
    if (installedKind && (!hasRealScript || !EXPLICIT_OTHER_JS_RUNNER_RE.test(cleanScript))) {
        return jsTestRunner(absRoot, installedKind);
    }
    if (depKind && hasRealScript && WORKSPACE_WRAPPER_SCRIPT_RE.test(cleanScript)) {
        return jsTestRunner(absRoot, depKind);
    }
    if (hasRealScript) {
        const { cmd, baseArgs } = npmCommand("npm", ["test"]);
        return { ...makeRunner("npm-test", "npm test", cmd, baseArgs), supportsFileArgs: false };
    }
    return depKind ? jsTestRunner(absRoot, depKind) : null;
}

function pythonRunner(absRoot) {
    const has = (name) => existsSync(join(absRoot, name));
    const pyprojectPath = join(absRoot, "pyproject.toml");
    if (
        !["pyproject.toml", "pytest.ini", "conftest.py", "setup.cfg", "uv.lock", "poetry.lock"].some(has) &&
        !hasExtensionShallow(absRoot, /^test_[^/]+\.py$|_test\.py$/i)
    )
        return null;
    const localVenvPytest = resolveLocalVenvPytest(absRoot);
    if (localVenvPytest) return makeRunner("pytest", "pytest", localVenvPytest, []);
    const localVenvPy = resolveLocalVenvPythonWithPytest(absRoot);
    if (localVenvPy) return makeRunner("pytest", "python -m pytest", localVenvPy, ["-m", "pytest"], "pytest");
    const execEnv = buildExecEnv(absRoot, process.env);
    if (has("uv.lock") || fileTextContains(pyprojectPath, /\[tool\.uv\b/i)) {
        const uvBin = resolveBinary("uv", { absRoot, env: execEnv });
        if (uvBin) return makeRunner("pytest", "uv run pytest", uvBin, ["run", "pytest"], "uv run pytest");
    }
    if (has("poetry.lock") || fileTextContains(pyprojectPath, /\[tool\.poetry\b/i)) {
        const poetryBin = resolveBinary("poetry", { absRoot, env: execEnv });
        if (poetryBin)
            return makeRunner("pytest", "poetry run pytest", poetryBin, ["run", "pytest"], "poetry run pytest");
    }
    const pytestBin = resolveBinary("pytest", { absRoot, checkVenvBin: true, env: execEnv });
    if (pytestBin) return makeRunner("pytest", "pytest", pytestBin, []);
    const asksForPytest =
        has("pytest.ini") ||
        fileTextContains(pyprojectPath, /\[tool\.pytest/i) ||
        fileTextContains(join(absRoot, "setup.cfg"), /\[(?:tool:)?pytest\]/i);
    return asksForPytest ? { ...makeRunner("pytest", "pytest", "pytest", []), available: false } : makeUnittestRunner();
}

const TEST_RUNNER_CACHE_MAX = 64;
const testRunnerCache = new Map();
const RUNNER_STAMP_FILES = ["package.json", ".plexer.json", "pyproject.toml", "setup.cfg", "go.mod", "Cargo.toml"];

function testRunnerFingerprint(absRoot) {
    const dirSt = tryStatSync(absRoot);
    const parts = [process.env.PATH ?? "", dirSt ? String(dirSt.mtimeMs) : ""];
    for (const rel of RUNNER_STAMP_FILES) {
        const st = tryStatSync(join(absRoot, rel));
        parts.push(st ? `${st.mtimeMs}:${st.size}` : "");
    }
    return parts.join("\0");
}

function detectTestRunnerUncached(absRoot) {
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

export function detectTestRunner(rootDir) {
    const absRoot = resolve(rootDir);
    if (process.env.PLEXER_NO_CACHE === "1") return detectTestRunnerUncached(absRoot);
    const fp = testRunnerFingerprint(absRoot);
    const cached = testRunnerCache.get(absRoot);
    if (cached && cached.fp === fp) return cached.runner;
    const runner = detectTestRunnerUncached(absRoot);
    if (testRunnerCache.size >= TEST_RUNNER_CACHE_MAX) testRunnerCache.delete(testRunnerCache.keys().next().value);
    testRunnerCache.set(absRoot, { fp, runner });
    return runner;
}

const CARGO_TOML_CACHE_MAX = 512;
const cargoTomlPkgCache = new Map();

function parseCargoPackageName(tomlText) {
    let inPackage = false;
    for (const rawLine of String(tomlText || "").split(/\r?\n/)) {
        const line = rawLine.replace(/#.*$/, "").trim();
        if (!line) continue;
        if (line.startsWith("[")) {
            inPackage = /^\[\s*package\s*\]$/.test(line);
            continue;
        }
        if (inPackage) {
            const m = /^name\s*=\s*(?:"([^"]+)"|'([^']+)')/.exec(line);
            if (m) return m[1] || m[2] || null;
        }
    }
    return null;
}

function readCargoTomlPackageName(tomlPath) {
    const st = tryStatSync(tomlPath);
    if (!st?.isFile()) return undefined;
    const cached = cargoTomlPkgCache.get(tomlPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.pkg;
    let pkg = null;
    try {
        pkg = parseCargoPackageName(readFileSync(tomlPath, "utf8"));
    } catch {
        pkg = null;
    }
    if (cargoTomlPkgCache.size >= CARGO_TOML_CACHE_MAX) {
        const oldestKey = cargoTomlPkgCache.keys().next().value;
        if (oldestKey !== undefined) cargoTomlPkgCache.delete(oldestKey);
    }
    cargoTomlPkgCache.set(tomlPath, { mtimeMs: st.mtimeMs, size: st.size, pkg });
    return pkg;
}

/** Walks up from `dirname(relPath)` to `absRoot` reading the nearest `Cargo.toml` `[package]` name. */
export function resolveCargoWorkspacePackage(absRoot, relPath) {
    const empty = { pkg: null, crateRelDir: "", isWorkspaceMember: false };
    if (!absRoot || !relPath || typeof relPath !== "string") return empty;
    const root = resolve(absRoot);
    const norm = toPosixPath(relPath).replace(/^\.\//, "");
    if (!norm) return empty;
    let curRel = posix.dirname(norm);
    if (curRel === ".") curRel = "";
    while (true) {
        const tomlPath = curRel ? join(root, curRel, "Cargo.toml") : join(root, "Cargo.toml");
        const pkg = readCargoTomlPackageName(tomlPath);
        if (pkg !== undefined) {
            if (pkg) {
                return { pkg, crateRelDir: curRel, isWorkspaceMember: curRel !== "" };
            }
            if (!curRel) return empty;
        }
        if (!curRel) break;
        const parent = posix.dirname(curRel);
        curRel = parent === "." || parent === curRel ? "" : parent;
    }
    return empty;
}

/** Resolves a Rust path to its Cargo integration `--test`, `--bin`/`--bins`, `--lib` filter, or non-runnable `helper` module. */
export function resolveCargoTestTarget(absRoot, relPath) {
    if (!relPath || typeof relPath !== "string") return null;
    const norm = toPosixPath(relPath).replace(/^\.\//, "");
    if (!norm.endsWith(".rs")) return null;
    let { pkg, crateRelDir, isWorkspaceMember } = absRoot
        ? resolveCargoWorkspacePackage(absRoot, norm)
        : { pkg: null, crateRelDir: "", isWorkspaceMember: false };
    if (!crateRelDir) {
        const crateConv = /^crates\/([^/]+)\/(?:tests|src)\//.exec(norm);
        if (crateConv) {
            pkg = crateConv[1];
            crateRelDir = `crates/${crateConv[1]}`;
            isWorkspaceMember = true;
        }
    }
    const crateInner = crateRelDir && norm.startsWith(`${crateRelDir}/`) ? norm.slice(crateRelDir.length + 1) : norm;

    if (crateInner.startsWith("tests/")) {
        const afterTests = crateInner.slice("tests/".length);
        const parts = afterTests.split("/").filter(Boolean);
        if (parts.length === 1) {
            return {
                kind: "test",
                pkg,
                crateRelDir,
                isWorkspaceMember,
                target: posix.basename(parts[0], ".rs"),
                runnable: true,
            };
        }
        if (parts.length === 2 && parts[1] === "main.rs") {
            return {
                kind: "test",
                pkg,
                crateRelDir,
                isWorkspaceMember,
                target: parts[0],
                runnable: true,
            };
        }
        return { kind: "helper", pkg, crateRelDir, isWorkspaceMember, runnable: false };
    }

    if (crateInner.startsWith("src/")) {
        const afterSrc = crateInner.slice("src/".length);
        if (afterSrc.startsWith("bin/")) {
            const binParts = afterSrc.slice("bin/".length).split("/").filter(Boolean);
            const target = binParts.length === 1 ? posix.basename(binParts[0], ".rs") : binParts[0] || null;
            if (target) {
                return { kind: "bin", pkg, crateRelDir, isWorkspaceMember, target, runnable: true };
            }
        }
        if (afterSrc === "main.rs") {
            return { kind: "bins", pkg, crateRelDir, isWorkspaceMember, filter: null, runnable: true };
        }
        let filter = null;
        if (afterSrc !== "lib.rs") {
            const base = posix.basename(afterSrc, ".rs");
            if (base === "mod") {
                const parent = posix.basename(posix.dirname(afterSrc));
                filter = parent && parent !== "." ? parent : null;
            } else {
                filter = base.replace(/_test$/, "") || null;
            }
        }
        if (absRoot && afterSrc !== "lib.rs") {
            const crateAbs = crateRelDir ? join(resolve(absRoot), crateRelDir) : resolve(absRoot);
            if (!existsSync(join(crateAbs, "src", "lib.rs")) && existsSync(join(crateAbs, "src", "main.rs"))) {
                return { kind: "bins", pkg, crateRelDir, isWorkspaceMember, filter, runnable: true };
            }
        }
        return { kind: "lib", pkg, crateRelDir, isWorkspaceMember, filter, runnable: true };
    }

    const mod = posix.basename(norm, ".rs").replace(/_test$/, "");
    return { kind: "lib", pkg, crateRelDir, isWorkspaceMember, filter: mod || null, runnable: true };
}

/** Groups Cargo test files by workspace package into exact `cargo test` argv lists. */
export function buildCargoTestArgGroups(testFiles, absRoot = null) {
    const groups = new Map();
    for (const f of testFiles ?? []) {
        const resolved = resolveCargoTestTarget(absRoot, f);
        if (!resolved || resolved.runnable === false) continue;
        const pkg = resolved.isWorkspaceMember && resolved.pkg ? resolved.pkg : "";
        let bucket = groups.get(pkg);
        if (!bucket) {
            bucket = {
                pkg: pkg || null,
                integ: new Set(),
                bins: new Set(),
                binFilters: new Set(),
                hasUnfilteredBins: false,
                libFilters: new Set(),
                hasUnfilteredLib: false,
            };
            groups.set(pkg, bucket);
        }
        if (resolved.kind === "test" && resolved.target) {
            bucket.integ.add(resolved.target);
        } else if (resolved.kind === "bin" && resolved.target) {
            bucket.bins.add(resolved.target);
        } else if (resolved.kind === "bins") {
            if (resolved.filter) bucket.binFilters.add(resolved.filter);
            else bucket.hasUnfilteredBins = true;
        } else if (resolved.kind === "lib") {
            if (resolved.filter) bucket.libFilters.add(resolved.filter);
            else bucket.hasUnfilteredLib = true;
        }
    }
    const argLists = [];
    const sortedKeys = [...groups.keys()].sort((a, b) => a.localeCompare(b));
    const pushFilteredTarget = (pkgArgs, flag, hasUnfiltered, filters) => {
        if (!hasUnfiltered && filters.size === 0) return;
        if (hasUnfiltered) {
            argLists.push(["test", ...pkgArgs, flag]);
            return;
        }
        const uniqueFilters = [...filters];
        argLists.push(
            uniqueFilters.length === 1
                ? ["test", ...pkgArgs, flag, uniqueFilters[0]]
                : ["test", ...pkgArgs, flag, "--", ...uniqueFilters],
        );
    };
    for (const key of sortedKeys) {
        const bucket = groups.get(key);
        const pkgArgs = bucket.pkg ? ["-p", bucket.pkg] : [];
        if (bucket.integ.size > 0) {
            argLists.push(["test", ...pkgArgs, ...[...bucket.integ].flatMap((t) => ["--test", t])]);
        }
        if (bucket.bins.size > 0) {
            argLists.push(["test", ...pkgArgs, ...[...bucket.bins].flatMap((b) => ["--bin", b])]);
        }
        pushFilteredTarget(pkgArgs, "--bins", bucket.hasUnfilteredBins, bucket.binFilters);
        pushFilteredTarget(pkgArgs, "--lib", bucket.hasUnfilteredLib, bucket.libFilters);
    }
    return argLists;
}

function toUnittestModuleTarget(relPath) {
    const norm = toPosixPath(relPath).replace(/^\.\//, "");
    if (!norm.endsWith(".py")) return norm;
    const parts = norm.slice(0, -3).split("/");
    return parts.every((p) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(p)) ? parts.join(".") : norm;
}

/** Formats a workspace-aware targeted runnable test command across supported runners. */
export function formatTargetedTestCommand(runner, files, absRoot = null) {
    if (!runner || runner.kind === "unknown" || !Array.isArray(files) || files.length === 0) return "";
    if (runner.kind === "node-test") {
        const base = runner.baseArgs?.length ? runner.baseArgs : ["--test"];
        return `node ${[...base, ...files].join(" ")}`;
    }
    if (runner.kind === "vitest") return `npx vitest run ${files.join(" ")}`;
    if (runner.kind === "jest") return `npx jest ${files.join(" ")}`;
    if (runner.kind === "bun") return `bun test ${files.join(" ")}`;
    if (runner.kind === "pytest" && runner.available !== false) {
        return `${runner.fullCommand || "pytest"} ${files.join(" ")}`;
    }
    if (runner.kind === "unittest" || (runner.kind === "pytest" && runner.available === false)) {
        const targets = files.map((f) => toUnittestModuleTarget(String(f || "").split("::")[0]));
        return `python3 -m unittest ${targets.join(" ")}`;
    }
    if (runner.kind === "go-test") {
        const pkgs = [
            ...new Set(
                files.map((f) => {
                    const d = posix.dirname(toPosixPath(f).replace(/^\.\//, ""));
                    return !d || d === "." ? "." : d.startsWith("./") ? d : `./${d}`;
                }),
            ),
        ].sort();
        return `go test ${pkgs.join(" ")}`;
    }
    if (runner.kind === "cargo-test") {
        const argLists = buildCargoTestArgGroups(files, absRoot);
        if (argLists.length === 0) return "";
        return argLists.map((args) => `cargo ${args.join(" ")}`).join(" && ");
    }
    if (runner.kind === "lune") return `lune run ${files[0]}`;
    if (runner.kind === "npm-test" || !runner.supportsFileArgs) return runner.fullCommand || "npm test";
    return `${runner.fullCommand || basename(runner.cmd || "")} ${files.join(" ")}`.trim();
}
