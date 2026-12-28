/**
 * Test-runner detection and custom test-runner config loading.
 * Kept in src/config/ so both src/graph/explore.js and src/test-runner/impact-test.js
 * can detect the repo's runner without introducing a cross-directory dependency cycle.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { nodePackageEntry } from "../lsp/registry.js";
import { isContainedWithinRoot, resolveBinary } from "../util/binary.js";
import { readJson } from "../util/fs.js";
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
    const candidates =
        process.platform === "win32"
            ? [
                  join(absRoot, ".venv", "Scripts", "pytest.exe"),
                  join(absRoot, "venv", "Scripts", "pytest.exe"),
                  join(absRoot, ".venv", "Scripts", "pytest"),
                  join(absRoot, "venv", "Scripts", "pytest"),
              ]
            : [join(absRoot, ".venv", "bin", "pytest"), join(absRoot, "venv", "bin", "pytest")];
    return candidates.find((p) => existsSync(p) && isContainedWithinRoot(p, absRoot)) ?? null;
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

/** The runner that package.json names in its test script or, without a real script, in its dependencies. */
function packageRunner(absRoot) {
    const pkgPath = join(absRoot, "package.json");
    if (!existsSync(pkgPath)) return null;
    const pkg = readJson(pkgPath) ?? {};
    const script = String(pkg.scripts?.test || "");
    const direct = detectPackageScriptRunner(absRoot, pkg, script, new Set(["test"]));
    if (direct) return direct;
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
    const pyprojectPath = join(absRoot, "pyproject.toml");
    if (
        !["pyproject.toml", "pytest.ini", "conftest.py", "setup.cfg", "uv.lock", "poetry.lock"].some(has) &&
        !hasExtensionShallow(absRoot, /^test_[^/]+\.py$|_test\.py$/i)
    )
        return null;
    const localVenvPytest = resolveLocalVenvPytest(absRoot);
    if (localVenvPytest) return makeRunner("pytest", "pytest", localVenvPytest, []);
    if (has("uv.lock") || fileTextContains(pyprojectPath, /\[tool\.uv\b/i)) {
        const uvBin = resolveBinary("uv", { absRoot });
        if (uvBin) return makeRunner("pytest", "uv run pytest", uvBin, ["run", "pytest"], "uv run pytest");
    }
    if (has("poetry.lock") || fileTextContains(pyprojectPath, /\[tool\.poetry\b/i)) {
        const poetryBin = resolveBinary("poetry", { absRoot });
        if (poetryBin)
            return makeRunner("pytest", "poetry run pytest", poetryBin, ["run", "pytest"], "poetry run pytest");
    }
    const pytestBin = resolveBinary("pytest", { absRoot, checkVenvBin: true });
    if (pytestBin) return makeRunner("pytest", "pytest", pytestBin, []);
    const asksForPytest =
        has("pytest.ini") ||
        fileTextContains(pyprojectPath, /\[tool\.pytest/i) ||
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
