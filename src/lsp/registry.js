/** Which language server or type checker a repository has. */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import {
    clearBinaryCache as clearSharedBinaryCache,
    isContainedWithinRoot,
    resolveBinary as resolveSharedBinary,
} from "../util/binary.js";
import { lruMapSet, readJson, tryRealpath, tryStatSync } from "../util/fs.js";
import { fileUriToPath } from "../util/paths.js";
import { isOutsideRelativePath } from "../util/spans.js";
import { cacheDir } from "../util/state.js";

const DEFAULT_LSP_SPECS = Object.freeze([
    Object.freeze({
        id: "typescript",
        configMarkers: Object.freeze(["tsconfig.json", "jsconfig.json"]),
        extensions: Object.freeze([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]),
        lspBinaries: Object.freeze([
            Object.freeze(["tsgo", Object.freeze(["--lsp", "--stdio"])]),
            Object.freeze(["tsc", Object.freeze(["--lsp", "--stdio"]), Object.freeze({ requireNativeBinary: true })]),
            Object.freeze(["typescript-language-server", Object.freeze(["--stdio"])]),
        ]),
        cliFallbacks: Object.freeze([
            Object.freeze(["tsgo", Object.freeze(["--noEmit", "--pretty", "false"])]),
            Object.freeze(["tsc", Object.freeze(["--noEmit", "--pretty", "false"])]),
        ]),
        checkNodeModulesBin: false,
    }),
    Object.freeze({
        id: "luau",
        configMarkers: Object.freeze([".luaurc", "default.project.json"]),
        extensions: Object.freeze([".luau", ".lua"]),
        lspBinaries: Object.freeze([Object.freeze(["luau-lsp", Object.freeze(["lsp"])])]),
        cliFallbacks: Object.freeze([
            Object.freeze(["luau-analyze", Object.freeze([])]),
            Object.freeze(["luau-lsp", Object.freeze(["analyze"])]),
        ]),
        checkNodeModulesBin: false,
    }),
    Object.freeze({
        id: "python",
        configMarkers: Object.freeze([
            "pyrightconfig.json",
            "pyproject.toml",
            "ty.toml",
            "pyrefly.toml",
            "setup.cfg",
            "setup.py",
        ]),
        extensions: Object.freeze([".py", ".pyi"]),
        lspBinaries: Object.freeze([
            Object.freeze(["ty", Object.freeze(["server"])]),
            Object.freeze(["pyrefly", Object.freeze(["lsp"])]),
            Object.freeze(["pyright-langserver", Object.freeze(["--stdio"])]),
            Object.freeze(["basedpyright-langserver", Object.freeze(["--stdio"])]),
        ]),
        cliFallbacks: Object.freeze([
            Object.freeze(["ty", Object.freeze(["check", "--output-format", "concise"])]),
            Object.freeze(["pyrefly", Object.freeze(["check", "--output-format", "json"])]),
            Object.freeze(["pyright", Object.freeze(["--outputjson"])]),
        ]),
        checkNodeModulesBin: false,
        checkVenvBin: false,
    }),
    Object.freeze({
        id: "rust",
        configMarkers: Object.freeze(["Cargo.toml"]),
        extensions: Object.freeze([".rs"]),
        lspBinaries: Object.freeze([Object.freeze(["rust-analyzer", Object.freeze([])])]),
        cliFallback: Object.freeze(["cargo", Object.freeze(["check", "--message-format=json", "--quiet"])]),
        checkNodeModulesBin: false,
    }),
    Object.freeze({
        id: "go",
        configMarkers: Object.freeze(["go.mod"]),
        extensions: Object.freeze([".go"]),
        lspBinaries: Object.freeze([Object.freeze(["gopls", Object.freeze([])])]),
        cliFallback: Object.freeze(["go", Object.freeze(["vet", "./..."])]),
        checkNodeModulesBin: false,
    }),
]);

const SUBSECOND_NATIVE_CLI_CHECKERS = new Set(["tsgo", "ty", "pyrefly", "luau-analyze"]);
const SUBSECOND_NATIVE_LSP_SERVERS = new Set(["tsgo", "ty", "pyrefly"]);
const SCRIPT_EXT_RE = /\.(?:[cm]?js|cmd|bat|ps1|sh)$/i;

const EXT_LANGUAGE_IDS = Object.freeze({
    ".ts": "typescript",
    ".mts": "typescript",
    ".cts": "typescript",
    ".tsx": "typescriptreact",
    ".js": "javascript",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".jsx": "javascriptreact",
    ".luau": "luau",
    ".lua": "luau",
    ".py": "python",
    ".pyi": "python",
    ".rs": "rust",
    ".go": "go",
});

const LUAU_WARNING_CODES = new Set([
    "Warning",
    "UnknownGlobal",
    "DeprecatedGlobal",
    "GlobalUsedAsLocal",
    "LocalShadow",
    "SameLineStatement",
    "MultiLineStatement",
    "LocalUnused",
    "FunctionUnused",
    "ImportUnused",
    "BuiltinGlobalWrite",
    "PlaceholderRead",
    "UnreachableCode",
    "UnknownType",
    "ForRange",
    "UnbalancedAssignment",
    "ImplicitReturn",
    "DuplicateLocal",
    "FormatString",
    "TableLiteral",
    "UninitializedLocal",
    "DuplicateFunction",
    "DeprecatedApi",
    "TableOperations",
    "DuplicateCondition",
    "MisleadingAndOr",
    "CommentDirective",
    "IntegerParsing",
    "ComparisonPrecedence",
    "RedundantNativeAttribute",
]);

const GO_COMPILE_ERROR_RE =
    /\b(?:undefined:|cannot\s+|syntax\s+error\b|expected\s+|not\s+enough\s+arguments\b|too\s+many\s+arguments\b|too\s+few\s+values\b|assignment\s+mismatch\b|unknown\s+field\b|duplicate\s+key\b|does\s+not\s+implement\b|missing\s+method\b|has\s+no\s+field\s+or\s+method\b|invalid\s+argument\b|not\s+declared\b|declared\s+and\s+not\s+used\b|imported\s+and\s+not\s+used\b|invalid\s+operation\b|mismatched\s+types\b|redeclared\s+in\s+this\s+block\b|missing\s+return\b)/i;

const BINARY_CACHE_MAX = 256;
const NEGATIVE_BINARY_TTL_MS = 60_000;
const LUAU_SCAN_CACHE_TTL_MS = 5_000;
const LUAU_SCAN_CACHE_MAX = 32;
const CONFIG_CACHE_TTL_MS = 5_000;
const binaryCache = new Map();
const luauScanCache = new Map();
const nativeBinaryHeaderCache = new Map();
const allowLocalConfigCache = new Map();

export function clearBinaryCache() {
    binaryCache.clear();
    clearSharedBinaryCache();
    luauScanCache.clear();
    nativeBinaryHeaderCache.clear();
    allowLocalConfigCache.clear();
}

function isNativeMagicHeader(buf, n) {
    if (n < 2) return false;
    // ELF (\x7fELF)
    if (n >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true;
    // Mach-O 32/64/universal (BE & LE)
    if (n >= 4) {
        const b0 = buf[0],
            b1 = buf[1],
            b2 = buf[2],
            b3 = buf[3];
        if (
            (b0 === 0xcf && b1 === 0xfa && b2 === 0xed && b3 === 0xfe) ||
            (b0 === 0xfe && b1 === 0xed && b2 === 0xfa && b3 === 0xcf) ||
            (b0 === 0xce && b1 === 0xfa && b2 === 0xed && b3 === 0xfe) ||
            (b0 === 0xfe && b1 === 0xed && b2 === 0xfa && b3 === 0xce) ||
            (b0 === 0xca && b1 === 0xfe && b2 === 0xba && b3 === 0xbe) ||
            (b0 === 0xbe && b1 === 0xba && b2 === 0xfe && b3 === 0xca)
        ) {
            return true;
        }
    }
    // Windows PE executable (.exe)
    if (process.platform === "win32" && buf[0] === 0x4d && buf[1] === 0x5a) return true;
    return false;
}

/**
 * Checks whether `binPath` is a compiled native executable (ELF/Mach-O/PE) rather than a JS or shell script.
 * Used to classify TypeScript 7.0 native-Go `tsc` as sub-second without misclassifying Node-based `tsc`.
 */
function isNativeExecutableBinary(binPath) {
    if (!binPath || typeof binPath !== "string" || SCRIPT_EXT_RE.test(binPath)) return false;
    const realPath = tryRealpath(binPath) ?? binPath;
    if (SCRIPT_EXT_RE.test(realPath)) return false;
    const st = tryStatSync(realPath);
    if (!st?.isFile()) return false;
    const cacheKey = `${realPath}\0${st.mtimeMs}\0${st.size}`;
    const hit = nativeBinaryHeaderCache.get(cacheKey);
    if (hit !== undefined) return hit;

    let fd;
    let isNative = false;
    try {
        fd = openSync(realPath, "r");
        const buf = Buffer.alloc(8);
        const n = readSync(fd, buf, 0, 8, 0);
        // Reject shebang scripts explicitly before magic checks
        if (!(n >= 2 && buf[0] === 0x23 && buf[1] === 0x21)) {
            isNative = isNativeMagicHeader(buf, n);
        }
    } catch {
        isNative = false;
    } finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            } catch {
                /* ignore close error */
            }
        }
    }
    lruMapSet(nativeBinaryHeaderCache, cacheKey, isNative, 128);
    return isNative;
}

function resolveUserHome(env = process.env) {
    return env?.HOME || env?.USERPROFILE || homedir() || "";
}

function trustedUserToolDirs(env = process.env) {
    const home = resolveUserHome(env);
    if (!home) return [];
    return [
        join(home, ".local", "bin"),
        join(home, ".cache", ".bun", "bin"),
        join(home, ".bun", "bin"),
        join(home, ".rokit", "bin"),
        join(home, ".cargo", "bin"),
    ];
}

function globalPlexerConfigPath(env = process.env) {
    if (env?.XDG_CONFIG_HOME?.trim()) return join(env.XDG_CONFIG_HOME.trim(), "plexer", "config.json");
    if (process.platform === "win32" && env?.APPDATA?.trim()) return join(env.APPDATA.trim(), "plexer", "config.json");
    const home = resolveUserHome(env);
    return home ? join(home, ".config", "plexer", "config.json") : "";
}

/**
 * Checks whether local repo checkers (`node_modules/.bin`, `.venv/bin`) are explicitly opted in via
 * `PLEXER_LSP_ALLOW_LOCAL_BIN`, `~/.config/plexer/config.json`, or repo `middleware.json` (`allowLocalCheckers`).
 */
function isAllowLocalCheckersEnabled(absRoot = null, { env = process.env, globalConfigPath = null } = {}) {
    const rawEnv = env?.PLEXER_LSP_ALLOW_LOCAL_BIN;
    if (rawEnv === "1") return true;
    if (rawEnv === "0") return false;
    const gPath = globalConfigPath || globalPlexerConfigPath(env);
    const rPath = absRoot ? join(cacheDir(resolve(absRoot)), "middleware.json") : "";
    const cacheKey = `${gPath}\0${rPath}`;
    const now = Date.now();
    const cached = allowLocalConfigCache.get(cacheKey);
    if (cached && now - cached.at < CONFIG_CACHE_TTL_MS) return cached.value;

    let enabled = false;
    const globalCfg = gPath ? readJson(gPath) : null;
    if (typeof globalCfg?.allowLocalCheckers === "boolean") enabled = globalCfg.allowLocalCheckers;
    const repoCfg = rPath ? readJson(rPath) : null;
    if (typeof repoCfg?.allowLocalCheckers === "boolean") enabled = repoCfg.allowLocalCheckers;

    lruMapSet(allowLocalConfigCache, cacheKey, { value: enabled, at: now }, 64);
    return enabled;
}

export function languageIdForFile(filePath, fallbackLangId = "plaintext") {
    if (!filePath) return fallbackLangId || "plaintext";
    const ext = extname(String(filePath)).toLowerCase();
    return EXT_LANGUAGE_IDS[ext] || fallbackLangId || "plaintext";
}

// Resolve the installed package's declared entry without interpreting a shell shim.
export function nodePackageEntry(modules, pkg, command) {
    const root = join(modules, pkg);
    const bin = readJson(join(root, "package.json"))?.bin;
    const entry = typeof bin === "string" ? bin : bin?.[command];
    if (typeof entry !== "string" || !entry || isAbsolute(entry)) return null;
    const path = resolve(root, entry);
    if (isOutsideRelativePath(relative(root, path)) || !tryStatSync(path)?.isFile()) return null;
    return isContainedWithinRoot(path, root) ? path : null;
}

const NODE_TOOLS = new Map([
    ["tsc", "typescript"],
    ["typescript-language-server", "typescript-language-server"],
    ["pyright", "pyright"],
    ["pyright-langserver", "pyright"],
    ["basedpyright", "basedpyright"],
    ["basedpyright-langserver", "basedpyright"],
]);

function toolCommand(bin, args, command, root) {
    const pkg = NODE_TOOLS.get(command);
    if (process.platform === "win32" && pkg && (!extname(bin) || /\.cmd$/i.test(bin))) {
        const dir = dirname(bin);
        const modules = basename(dir) === ".bin" ? dirname(dir) : join(dir, "node_modules");
        const entry = nodePackageEntry(modules, pkg, command);
        if (entry && (!isContainedWithinRoot(bin, root) || isContainedWithinRoot(entry, root))) {
            return { bin: process.execPath, args: [entry, ...args], command };
        }
    }
    return { bin, args, command };
}

export function resolveLuauLspExtras(absRoot) {
    const defs = [];
    const seen = new Set();
    const addDef = (p) => {
        if (!p) return;
        const abs = isAbsolute(p) ? resolve(p) : resolve(absRoot, p);
        if (seen.has(abs) || !existsSync(abs)) return;
        try {
            if (!statSync(abs).isFile()) return;
        } catch {
            return;
        }
        seen.add(abs);
        defs.push(abs);
    };
    const envDefs = String(process.env.LUAU_LSP_DEFINITIONS || "").trim();
    if (envDefs) {
        for (const tok of envDefs.split(delimiter)) addDef(tok.trim());
    }
    for (const rel of [
        "globalTypes.d.luau",
        "globalTypes.d.lua",
        "roblox.d.luau",
        "types/globalTypes.d.luau",
        ".luau-lsp/globalTypes.d.luau",
    ]) {
        addDef(join(absRoot, rel));
    }
    const cacheHome = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
    addDef(join(cacheHome, "luau-lsp", "globalTypes.d.luau"));
    const sourcemapPath = join(absRoot, "sourcemap.json");
    const hasSourcemap = existsSync(sourcemapPath);
    const luaurcPath = join(absRoot, ".luaurc");
    const hasLuaurc = existsSync(luaurcPath);
    const isRobloxProject = existsSync(join(absRoot, "default.project.json"));
    const lspExtraArgs = [];
    const cliExtraArgs = [];
    for (const def of defs) {
        lspExtraArgs.push(`--definitions=${def}`);
        cliExtraArgs.push(`--definitions=${def}`);
    }
    if (hasLuaurc) {
        lspExtraArgs.push(`--base-luaurc=${luaurcPath}`);
        cliExtraArgs.push(`--base-luaurc=${luaurcPath}`);
    }
    if (hasSourcemap) {
        lspExtraArgs.push(`--sourcemap=${sourcemapPath}`);
        cliExtraArgs.push(`--sourcemap=${sourcemapPath}`);
    }
    const missingRobloxDefs = isRobloxProject && defs.length === 0;
    const isRojoModuleLibrary = (() => {
        if (!isRobloxProject || hasSourcemap || defs.length > 0) return false;
        const cfg = readJson(join(absRoot, "default.project.json"));
        const tree = cfg?.tree;
        if (!tree || typeof tree !== "object" || typeof tree.$path !== "string") return false;
        if (tree.$className === "DataModel") return false;
        return !Object.keys(tree).some((k) =>
            /^(?:Workspace|ReplicatedStorage|ServerScriptService|ServerStorage|StarterPlayer|StarterGui|Lighting)$/i.test(
                k,
            ),
        );
    })();
    return {
        defs,
        hasSourcemap,
        hasLuaurc,
        isRobloxProject,
        isRojoModuleLibrary,
        missingRobloxDefs,
        lspExtraArgs,
        cliExtraArgs,
    };
}

/**
 * Fast cached binary lookup across safe repo-local `.venv`/`node_modules/.bin`, `PATH`,
 * and trusted user-owned tool dirs (`~/.local/bin`, `~/.cache/.bun/bin`, `~/.bun/bin`, `~/.rokit/bin`, `~/.cargo/bin`).
 * Negative lookups expire after 60s so newly installed servers are picked up.
 */
export function resolveBinary(
    bin,
    { absRoot = null, checkNodeModulesBin = false, checkVenvBin = false, env = process.env } = {},
) {
    if (!bin || typeof bin !== "string") return null;
    const resolveWithTrustedFallback = (opts) => {
        const direct = resolveSharedBinary(bin, opts);
        if (direct) return direct;
        if (bin.includes("/") || bin.includes("\\")) return null;
        const trustedDirs = trustedUserToolDirs(env);
        if (trustedDirs.length === 0) return null;
        return resolveSharedBinary(bin, {
            absRoot: null,
            checkNodeModulesBin: false,
            checkVenvBin: false,
            env: { ...env, PATH: trustedDirs.join(delimiter) },
            cache: null,
        });
    };
    if (bin.includes("/") || bin.includes("\\") || (absRoot && (checkNodeModulesBin || checkVenvBin))) {
        return resolveWithTrustedFallback({ absRoot, checkNodeModulesBin, checkVenvBin, env, cache: null });
    }
    const pathEnv = env?.PATH || "";
    const pathext = process.platform === "win32" ? env?.PATHEXT || "" : "";
    const home = resolveUserHome(env);
    const cacheKey = `${pathEnv}\0${pathext}\0${home}\0${bin}`;
    const hit = binaryCache.get(cacheKey);
    if (hit !== undefined && (hit.value !== null || Date.now() - hit.at < NEGATIVE_BINARY_TTL_MS)) {
        return hit.value;
    }
    const value = resolveWithTrustedFallback({
        absRoot: null,
        checkNodeModulesBin: false,
        checkVenvBin: false,
        env,
        cache: null,
    });
    lruMapSet(binaryCache, cacheKey, { value, at: Date.now() }, BINARY_CACHE_MAX);
    return value;
}

function normalizeCmdTuple(entry) {
    if (!entry) return null;
    if (Array.isArray(entry)) {
        const [bin, args = [], opts = null] = entry;
        return bin
            ? {
                  bin,
                  args: Array.isArray(args) ? [...args] : [],
                  requireNativeBinary: Boolean(opts?.requireNativeBinary),
              }
            : null;
    }
    if (typeof entry === "object" && typeof entry.bin === "string") {
        return {
            bin: entry.bin,
            args: Array.isArray(entry.args) ? [...entry.args] : [],
            requireNativeBinary: Boolean(entry.requireNativeBinary),
        };
    }
    return null;
}

function isNativeFastCommand(cmd, allowSet) {
    if (!cmd) return false;
    if (allowSet.has(cmd.command)) return true;
    return cmd.command === "tsc" && isNativeExecutableBinary(cmd.bin);
}

function getCliCandidates(spec, luauExtras = null) {
    const raw = Array.isArray(spec.cliFallbacks) ? spec.cliFallbacks : spec.cliFallback ? [spec.cliFallback] : [];
    const tuples = raw.map(normalizeCmdTuple).filter(Boolean);
    const preferLuauLsp =
        spec.id === "luau" &&
        Boolean(luauExtras?.isRobloxProject || luauExtras?.hasSourcemap || luauExtras?.defs?.length > 0);
    if (!preferLuauLsp) return tuples;
    return [...tuples.filter((t) => t.bin === "luau-lsp"), ...tuples.filter((t) => t.bin !== "luau-lsp")];
}

function readJsonc(filePath) {
    try {
        const raw = readFileSync(filePath, "utf8");
        let stripped = "";
        let inStr = false;
        let escaped = false;
        for (let i = 0; i < raw.length; i++) {
            const ch = raw[i];
            const next = raw[i + 1];
            if (inStr) {
                stripped += ch;
                if (escaped) escaped = false;
                else if (ch === "\\") escaped = true;
                else if (ch === '"') inStr = false;
                continue;
            }
            if (ch === '"') {
                inStr = true;
                stripped += ch;
            } else if (ch === "/" && next === "/") {
                while (i < raw.length && raw[i] !== "\n") i++;
                stripped += "\n";
            } else if (ch === "/" && next === "*") {
                i += 2;
                while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
                i++;
            } else {
                stripped += ch;
            }
        }
        return JSON.parse(stripped.replace(/,\s*([}\]])/g, "$1"));
    } catch {
        return null;
    }
}

/**
 * Resolves a solution-style `tsconfig.json` (`"files": []` + `"references": [...]`) to a concrete
 * referenced tsconfig so `tsgo --noEmit` / `tsc --noEmit` actually type-checks the project's sources.
 */
function resolveSolutionTsconfig(root) {
    const cfg = readJsonc(join(root, "tsconfig.json"));
    if (
        !cfg ||
        !Array.isArray(cfg.files) ||
        cfg.files.length > 0 ||
        cfg.include ||
        !Array.isArray(cfg.references) ||
        cfg.references.length === 0
    ) {
        return null;
    }
    const candidates = [];
    for (const ref of cfg.references) {
        const rawPath = typeof ref?.path === "string" ? ref.path.trim() : "";
        if (!rawPath) continue;
        let abs = resolve(root, rawPath);
        const st = tryStatSync(abs);
        if (st?.isDirectory()) abs = join(abs, "tsconfig.json");
        if (!tryStatSync(abs)?.isFile()) continue;
        const rel = relative(root, abs).replace(/\\/g, "/");
        if (!rel || isOutsideRelativePath(rel)) continue;
        const refCfg = readJsonc(abs);
        const isTopLevel = !rel.includes("/");
        const excludesTests =
            Array.isArray(refCfg?.exclude) && refCfg.exclude.some((pat) => /\b(?:test|spec)\b/i.test(String(pat)));
        const nameBoost = /(?:spec|test)/i.test(basename(rel)) ? 2 : /(?:app|build|src)/i.test(basename(rel)) ? 1 : 0;
        candidates.push({ rel, score: (isTopLevel ? 10 : 0) + (excludesTests ? 0 : 4) + nameBoost });
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0].rel;
}

function buildCliCommand(spec, tuple, binPath, { root, matchedConfig, luauExtras }) {
    let tsJsConfigArgs = [];
    if (spec.id === "typescript" && (tuple.bin === "tsc" || tuple.bin === "tsgo")) {
        if (matchedConfig === "jsconfig.json") {
            tsJsConfigArgs = ["-p", "jsconfig.json"];
        } else if (matchedConfig === "tsconfig.json") {
            const solutionRef = resolveSolutionTsconfig(root);
            if (solutionRef) tsJsConfigArgs = ["-p", solutionRef];
        }
    }
    const args =
        luauExtras && tuple.bin !== "luau-analyze"
            ? [...tuple.args, ...luauExtras.cliExtraArgs]
            : [...tuple.args, ...tsJsConfigArgs];
    return toolCommand(binPath, args, tuple.bin, root);
}

function findMatchingConfigMarker(root, spec, fileExt) {
    const markers = Array.isArray(spec.configMarkers) ? spec.configMarkers : [];
    for (const marker of markers) {
        if (marker && existsSync(join(root, marker))) return marker;
    }
    if (spec.id === "luau" && (fileExt === ".luau" || hasLuauSourceFiles(root))) return "*.luau";
    return null;
}

function mergeSpecs(extraSpecs, replaceDefaults = false) {
    if (!extraSpecs) return [...DEFAULT_LSP_SPECS];
    const extras = Array.isArray(extraSpecs) ? extraSpecs : Object.values(extraSpecs);
    if (replaceDefaults) return extras.filter(Boolean);
    const byId = new Map();
    for (const spec of DEFAULT_LSP_SPECS) byId.set(spec.id, spec);
    for (const spec of extras) {
        if (spec && spec.id) byId.set(spec.id, spec);
    }
    return [...byId.values()];
}

/**
 * Detect matching LSP / CLI diagnostic targets for `absRoot`.
 * Only returns entries where BOTH a project config marker exists in `absRoot`
 * AND at least one LSP or CLI binary is actually installed.
 */
const LUAU_SCAN_SKIP_DIRS = new Set([
    ".git",
    "node_modules",
    ".plexer",
    "Packages",
    "DevPackages",
    "dist",
    "build",
    "target",
    ".venv",
    "venv",
]);

function hasLuauSourceFiles(rootDir) {
    const cached = luauScanCache.get(rootDir);
    if (cached && Date.now() - cached.at < LUAU_SCAN_CACHE_TTL_MS) return cached.found;
    const queue = [{ dir: rootDir, depth: 0 }];
    let inspected = 0;
    let found = false;
    while (queue.length > 0 && inspected < 200) {
        const { dir, depth } = queue.shift();
        let entries;
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const ent of entries) {
            if (++inspected > 200) break;
            if (ent.name.startsWith(".")) continue;
            if (ent.isFile() && ent.name.toLowerCase().endsWith(".luau")) {
                found = true;
                break;
            }
            if (ent.isDirectory() && depth < 2 && !LUAU_SCAN_SKIP_DIRS.has(ent.name)) {
                queue.push({ dir: join(dir, ent.name), depth: depth + 1 });
            }
        }
        if (found) break;
    }
    lruMapSet(luauScanCache, rootDir, { found, at: Date.now() }, LUAU_SCAN_CACHE_MAX);
    return found;
}

function resolveSpecLspCommand(spec, { root, checkNodeBin, checkVenvBin, luauExtras }) {
    const lspCandidates = Array.isArray(spec.lspBinaries) ? spec.lspBinaries : [];
    for (const candidate of lspCandidates) {
        const tuple = normalizeCmdTuple(candidate);
        if (!tuple) continue;
        const binPath = resolveBinary(tuple.bin, {
            absRoot: root,
            checkNodeModulesBin: checkNodeBin,
            checkVenvBin,
        });
        if (!binPath || (tuple.requireNativeBinary && !isNativeExecutableBinary(binPath))) continue;
        const args = luauExtras ? [...tuple.args, ...luauExtras.lspExtraArgs] : tuple.args;
        return toolCommand(binPath, args, tuple.bin, root);
    }
    return null;
}

function resolveSpecCliCommand(spec, { root, matchedConfig, checkNodeBin, checkVenvBin, luauExtras }) {
    for (const cliTuple of getCliCandidates(spec, luauExtras)) {
        const binPath = resolveBinary(cliTuple.bin, {
            absRoot: root,
            checkNodeModulesBin: checkNodeBin,
            checkVenvBin,
        });
        if (binPath) return buildCliCommand(spec, cliTuple, binPath, { root, matchedConfig, luauExtras });
    }
    return null;
}

function hasAnyGlobalBinaryForSpec(spec) {
    for (const c of Array.isArray(spec.lspBinaries) ? spec.lspBinaries : []) {
        const tuple = normalizeCmdTuple(c);
        if (tuple && resolveBinary(tuple.bin)) return true;
    }
    for (const tuple of getCliCandidates(spec)) {
        if (resolveBinary(tuple.bin)) return true;
    }
    return false;
}

function detectSingleSpecTarget(spec, { root, fileExt, effectiveAllowLocal, extraSpecs }) {
    if (!spec?.id) return null;
    const exts = Array.isArray(spec.extensions) ? spec.extensions.map((e) => String(e).toLowerCase()) : [];
    if (fileExt && exts.length > 0 && !exts.includes(fileExt)) return null;

    const checkNodeBin = Boolean(effectiveAllowLocal || spec.checkNodeModulesBin === true);
    const checkVenvBin = Boolean(effectiveAllowLocal || spec.checkVenvBin === true);
    if (!checkNodeBin && !checkVenvBin && !hasAnyGlobalBinaryForSpec(spec)) return null;

    const matchedConfig = findMatchingConfigMarker(root, spec, fileExt);
    if (!matchedConfig) return null;

    const luauExtras = spec.id === "luau" ? resolveLuauLspExtras(root) : null;
    const lspCmd = resolveSpecLspCommand(spec, { root, checkNodeBin, checkVenvBin, luauExtras });
    const cliCmd = resolveSpecCliCommand(spec, { root, matchedConfig, checkNodeBin, checkVenvBin, luauExtras });
    if (!lspCmd && !cliCmd) return null;

    const isNativeFastLsp = Boolean(
        isNativeFastCommand(lspCmd, SUBSECOND_NATIVE_LSP_SERVERS) ||
            (extraSpecs && lspCmd && (spec.fastLsp === true || spec.shadowFast === true)),
    );
    const isNativeFastCli = Boolean(
        isNativeFastCommand(cliCmd, SUBSECOND_NATIVE_CLI_CHECKERS) ||
            (extraSpecs && cliCmd && spec.shadowFast === true),
    );
    return {
        id: spec.id,
        configFile: matchedConfig,
        extensions: exts,
        lspCmd,
        cliCmd,
        isNativeFast: Boolean(isNativeFastCli || isNativeFastLsp),
        isNativeFastLsp,
        isNativeFastCli,
        skipAutoPostEdit: Boolean(luauExtras?.missingRobloxDefs),
    };
}

export function detectRepoLspTargets(
    absRoot,
    {
        filePath = null,
        extraSpecs = null,
        replaceSpecs = false,
        allowLocalBin = undefined,
        globalConfigPath = null,
    } = {},
) {
    if (!absRoot || typeof absRoot !== "string") return [];
    const root = resolve(absRoot);
    if (!existsSync(root)) return [];

    const effectiveAllowLocal =
        typeof allowLocalBin === "boolean" ? allowLocalBin : isAllowLocalCheckersEnabled(root, { globalConfigPath });
    const fileExt = filePath ? extname(String(filePath)).toLowerCase() : null;
    const results = [];
    for (const spec of mergeSpecs(extraSpecs, replaceSpecs)) {
        const hit = detectSingleSpecTarget(spec, { root, fileExt, effectiveAllowLocal, extraSpecs });
        if (hit) results.push(hit);
    }
    return results;
}

function findFirstFastShadowBinary(candidates, { root, checkNodeBin, checkVenvBin, allowCustomFast }) {
    for (const tuple of candidates) {
        const binPath = resolveBinary(tuple.bin, {
            absRoot: root,
            checkNodeModulesBin: checkNodeBin,
            checkVenvBin,
        });
        if (!binPath) continue;
        if (tuple.bin === "tsc" && !allowCustomFast && !isNativeExecutableBinary(binPath)) continue;
        return { tuple, binPath };
    }
    return null;
}

function matchNativeShadowSpec(spec, absRoot, fileExt, { extraSpecs, allowLocalBin }) {
    if (!spec?.id) return null;
    const exts = Array.isArray(spec.extensions) ? spec.extensions.map((e) => String(e).toLowerCase()) : [];
    if (exts.length > 0 && !exts.includes(fileExt)) return null;

    const checkNodeBin = Boolean(allowLocalBin || spec.checkNodeModulesBin === true);
    const checkVenvBin = Boolean(allowLocalBin || spec.checkVenvBin === true);
    const allowCustomFast = Boolean(extraSpecs && spec.shadowFast === true);
    const candidates = getCliCandidates(spec).filter(
        (t) => SUBSECOND_NATIVE_CLI_CHECKERS.has(t.bin) || t.bin === "tsc" || allowCustomFast,
    );
    if (candidates.length === 0) return null;

    const localRoot = checkNodeBin || checkVenvBin ? resolve(absRoot) : null;
    const hit = findFirstFastShadowBinary(candidates, {
        root: localRoot,
        checkNodeBin,
        checkVenvBin,
        allowCustomFast,
    });
    if (!hit) return null;

    const resolvedRoot = localRoot ?? resolve(absRoot);
    if (!existsSync(resolvedRoot)) return null;
    const matchedConfig = findMatchingConfigMarker(resolvedRoot, spec, fileExt);
    if (!matchedConfig) return null;

    const luauExtras = spec.id === "luau" ? resolveLuauLspExtras(resolvedRoot) : null;
    if (
        spec.id === "luau" &&
        hit.tuple.bin === "luau-analyze" &&
        luauExtras?.isRobloxProject &&
        !luauExtras?.isRojoModuleLibrary
    ) {
        return null;
    }

    const cliCmd = buildCliCommand(spec, hit.tuple, hit.binPath, { root: resolvedRoot, matchedConfig, luauExtras });
    return {
        id: spec.id,
        configFile: matchedConfig,
        extensions: exts,
        cliCmd,
        isNativeFast: true,
        isNativeFastCli: true,
        skipAutoPostEdit: Boolean(luauExtras?.missingRobloxDefs && !luauExtras?.isRojoModuleLibrary),
    };
}

/**
 * Fast cached check for a sub-second native CLI type-checker (`tsgo`, native-Go `tsc`, `ty`, `pyrefly`, `luau-analyze`)
 * suitable for non-blocking background shadow checks. Checks cached binary presence BEFORE touching
 * the filesystem so repos without native checkers installed incur ~0ms overhead and 0 spawns.
 */
export function detectNativeShadowTarget(
    absRoot,
    filePath,
    { extraSpecs = null, replaceSpecs = false, allowLocalBin = undefined, globalConfigPath = null } = {},
) {
    if (!absRoot || typeof absRoot !== "string" || !filePath) return null;
    const fileExt = extname(String(filePath)).toLowerCase();
    if (!fileExt) return null;
    const effectiveAllowLocal =
        typeof allowLocalBin === "boolean" ? allowLocalBin : isAllowLocalCheckersEnabled(absRoot, { globalConfigPath });
    for (const spec of mergeSpecs(extraSpecs, replaceSpecs)) {
        const match = matchNativeShadowSpec(spec, absRoot, fileExt, { extraSpecs, allowLocalBin: effectiveAllowLocal });
        if (match) return match;
    }
    return null;
}

export function normalizeDiagnosticFile(rawFile, absRoot) {
    if (!rawFile) return "";
    const decoded = String(rawFile).trim().startsWith("file://")
        ? fileUriToPath(String(rawFile).trim()) || String(rawFile).trim()
        : String(rawFile).trim();
    const cleaned = decoded.replace(/\\/g, "/");
    if (absRoot) {
        const root = resolve(absRoot);
        const realRoot = tryRealpath(root) ?? root;
        const absCandidate = isAbsolute(cleaned) ? resolve(cleaned) : resolve(root, cleaned);
        const realCand = tryRealpath(absCandidate) ?? absCandidate;
        const rel = relative(realRoot, realCand).replace(/\\/g, "/");
        if (!isOutsideRelativePath(rel)) {
            return rel.replace(/^\.\//, "");
        }
        if (process.platform === "win32") {
            const lowRoot = realRoot.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
            const lowCand = realCand.replace(/\\/g, "/").toLowerCase();
            if (lowCand.startsWith(`${lowRoot}/`)) {
                return realCand
                    .replace(/\\/g, "/")
                    .slice(lowRoot.length + 1)
                    .replace(/^\.\//, "");
            }
        }
        const lexRel = relative(root, absCandidate).replace(/\\/g, "/");
        if (!isOutsideRelativePath(lexRel)) {
            return lexRel.replace(/^\.\//, "");
        }
    }
    return cleaned.replace(/^\.\//, "");
}

function dedupeDiagnostics(items) {
    const seen = new Set();
    const out = [];
    for (const d of items) {
        const key = `${d.file}|${d.line}|${d.col}|${d.severity}|${d.code ?? ""}|${d.message}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(d);
    }
    return out;
}

function parseTscDiagnostics(stdout, stderr, absRoot, source = "tsc") {
    const combined = `${stdout || ""}\n${stderr || ""}`;
    const lines = combined.split(/\r?\n/);
    const out = [];
    const parenRe = /^(.+?)\((\d+),(\d+)\):\s+(error|warning|message)\s+(TS\d+):\s*(.+)$/;
    const colonRe = /^(.+?):(\d+):(\d+)\s+-\s+(error|warning|message)\s+(TS\d+):\s*(.+)$/;

    for (const rawLine of lines) {
        const line = rawLine.trimEnd();
        if (!line) continue;
        const m = parenRe.exec(line) || colonRe.exec(line);
        if (m) {
            const lineNum = Math.max(1, Number.parseInt(m[2], 10) || 1);
            const colNum = Math.max(1, Number.parseInt(m[3], 10) || 1);
            const rawSev = m[4].toLowerCase();
            const severity = rawSev === "error" ? "error" : rawSev === "warning" ? "warning" : "info";
            out.push({
                file: normalizeDiagnosticFile(m[1], absRoot),
                line: lineNum,
                col: colNum,
                endLine: lineNum,
                severity,
                code: m[5],
                message: m[6].trim(),
                source,
            });
            continue;
        }
        // Fold indented tsc/tsgo detail continuation line onto previous diagnostic
        if (/^\s{2,}\S/.test(rawLine) && out.length > 0) {
            const prev = out[out.length - 1];
            const extra = rawLine.trim();
            if (extra && prev.message.length + extra.length < 360) {
                prev.message = `${prev.message} ${extra}`;
            }
        }
    }
    return dedupeDiagnostics(out);
}

function classifyLuauSeverity(explicitSev, code) {
    if (explicitSev === "error" || (/error$/i.test(code) && explicitSev !== "warning")) return "error";
    if (explicitSev === "warning" || LUAU_WARNING_CODES.has(code) || (/warning/i.test(code) && !/error/i.test(code))) {
        return "warning";
    }
    if (explicitSev === "info" || explicitSev === "hint" || (/info|hint/i.test(code) && !/error|warning/i.test(code))) {
        return "info";
    }
    return "error";
}

function parseLuauLine(line, absRoot, source) {
    const parenRe =
        /^(.+?)\((\d+),(\d+)(?:-(\d+),(\d+))?\):\s*(?:\((Warning|Error|Info|Hint)\)\s*)?([A-Za-z][A-Za-z0-9_]*)\s*:\s*(.+)$/;
    const m = parenRe.exec(line);
    if (m) {
        const lineNum = Math.max(1, Number.parseInt(m[2], 10) || 1);
        const colNum = Math.max(1, Number.parseInt(m[3], 10) || 1);
        const endLine = m[4] ? Math.max(lineNum, Number.parseInt(m[4], 10) || lineNum) : lineNum;
        const code = m[7];
        return {
            file: normalizeDiagnosticFile(m[1], absRoot),
            line: lineNum,
            col: colNum,
            endLine,
            severity: classifyLuauSeverity((m[6] || "").toLowerCase(), code),
            code,
            message: m[8].trim(),
            source,
        };
    }
    // luau-analyze --formatter=plain: file.luau:2:19-24: (W0) TypeError: msg
    const plainRe = /^(.+?):(\d+):(\d+)(?:-\d+)?:\s*\(([WE])\d+\)\s*([A-Za-z][A-Za-z0-9_]*)\s*:\s*(.+)$/;
    const p = plainRe.exec(line);
    if (p) {
        const lineNum = Math.max(1, Number.parseInt(p[2], 10) || 1);
        const colNum = Math.max(1, Number.parseInt(p[3], 10) || 1);
        const code = p[5];
        return {
            file: normalizeDiagnosticFile(p[1], absRoot),
            line: lineNum,
            col: colNum,
            endLine: lineNum,
            severity: classifyLuauSeverity("", code),
            code,
            message: p[6].trim(),
            source,
        };
    }
    // luau-analyze --formatter=gnu: file.luau:2.19-2.24: TypeError: msg
    const gnuRe = /^(.+?):(\d+)\.(\d+)(?:-(\d+)\.(\d+))?:\s*([A-Za-z][A-Za-z0-9_]*)\s*:\s*(.+)$/;
    const g = gnuRe.exec(line);
    if (g) {
        const lineNum = Math.max(1, Number.parseInt(g[2], 10) || 1);
        const colNum = Math.max(1, Number.parseInt(g[3], 10) || 1);
        const endLine = g[4] ? Math.max(lineNum, Number.parseInt(g[4], 10) || lineNum) : lineNum;
        const code = g[6];
        return {
            file: normalizeDiagnosticFile(g[1], absRoot),
            line: lineNum,
            col: colNum,
            endLine,
            severity: classifyLuauSeverity("", code),
            code,
            message: g[7].trim(),
            source,
        };
    }
    const colonRe = /^(.+?):(\d+):(\d+):\s*(error|warning|info|hint)\s*:\s*(.+)$/i;
    const c = colonRe.exec(line);
    if (!c) return null;
    const lineNum = Math.max(1, Number.parseInt(c[2], 10) || 1);
    const colNum = Math.max(1, Number.parseInt(c[3], 10) || 1);
    const rawSev = c[4].toLowerCase();
    return {
        file: normalizeDiagnosticFile(c[1], absRoot),
        line: lineNum,
        col: colNum,
        endLine: lineNum,
        severity: rawSev === "error" ? "error" : rawSev === "warning" ? "warning" : "info",
        code: null,
        message: c[5].trim(),
        source,
    };
}

function parseLuauDiagnostics(stdout, stderr, absRoot, source = "luau-lsp") {
    const combined = `${stdout || ""}\n${stderr || ""}`;
    const out = [];
    for (const rawLine of combined.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const parsed = parseLuauLine(line, absRoot, source);
        if (parsed) out.push(parsed);
    }
    return dedupeDiagnostics(out);
}

function normalizeSeverity(raw) {
    const s = String(raw || "error").toLowerCase();
    if (s === "error" || s === "err") return "error";
    if (s === "warning" || s === "warn") return "warning";
    return "info";
}

function parseTyDiagnostics(stdout, stderr, absRoot) {
    const combined = `${stdout || ""}\n${stderr || ""}`;
    const lines = combined.split(/\r?\n/);
    const out = [];
    const conciseRe = /^(.+?):(\d+):(\d+):\s+(error|warning|info|note|help)(?:\[([^\]]+)\])?:?\s+(.+)$/i;
    const headerRe = /^(error|warning|info|note|help)(?:\[([^\]]+)\])?:\s+(.+)$/i;
    const arrowRe = /^\s*-->\s+(.+?):(\d+):(\d+)\s*$/;
    let pending = null;

    for (const rawLine of lines) {
        const line = rawLine.trimEnd();
        const trimmed = line.trim();
        if (!trimmed) {
            pending = null;
            continue;
        }
        const m = conciseRe.exec(trimmed);
        if (m) {
            pending = null;
            const lineNum = Math.max(1, Number.parseInt(m[2], 10) || 1);
            const colNum = Math.max(1, Number.parseInt(m[3], 10) || 1);
            out.push({
                file: normalizeDiagnosticFile(m[1], absRoot),
                line: lineNum,
                col: colNum,
                endLine: lineNum,
                severity: normalizeSeverity(m[4]),
                code: m[5] || null,
                message: m[6].trim(),
                source: "ty",
            });
            continue;
        }
        const h = headerRe.exec(trimmed);
        if (h) {
            pending = { severity: normalizeSeverity(h[1]), code: h[2] || null, message: h[3].trim() };
            continue;
        }
        const a = pending ? arrowRe.exec(line) : null;
        if (a) {
            const lineNum = Math.max(1, Number.parseInt(a[2], 10) || 1);
            const colNum = Math.max(1, Number.parseInt(a[3], 10) || 1);
            out.push({
                file: normalizeDiagnosticFile(a[1], absRoot),
                line: lineNum,
                col: colNum,
                endLine: lineNum,
                severity: pending.severity,
                code: pending.code,
                message: pending.message,
                source: "ty",
            });
            pending = null;
        }
    }
    return dedupeDiagnostics(out);
}

function tryParsePyreflyJson(rawOut) {
    const endIdx = rawOut.lastIndexOf("}");
    if (endIdx <= 0) return null;
    let startIdx = rawOut.indexOf("{");
    while (startIdx >= 0 && startIdx < endIdx) {
        try {
            const parsed = JSON.parse(rawOut.slice(startIdx, endIdx + 1));
            if (parsed && typeof parsed === "object" && Array.isArray(parsed.errors)) return parsed;
        } catch {
            /* try next brace */
        }
        startIdx = rawOut.indexOf("{", startIdx + 1);
    }
    return null;
}

function parsePyreflyJsonErrors(errors, absRoot) {
    const out = [];
    for (const d of errors) {
        if (!d || typeof d !== "object" || !d.path) continue;
        const lineNum = Math.max(1, Number.parseInt(d.line, 10) || 1);
        const colNum = Math.max(1, Number.parseInt(d.column, 10) || 1);
        const endLine = Math.max(lineNum, Number.parseInt(d.stop_line, 10) || lineNum);
        const msg = String(d.concise_description || d.description || d.message || "")
            .replace(/\s+/g, " ")
            .trim();
        out.push({
            file: normalizeDiagnosticFile(d.path, absRoot),
            line: lineNum,
            col: colNum,
            endLine,
            severity: normalizeSeverity(d.severity || "error"),
            code: d.name ? String(d.name) : d.code != null ? String(d.code) : null,
            message: msg,
            source: "pyrefly",
        });
    }
    return dedupeDiagnostics(out);
}

function parsePyreflyLine(trimmed, absRoot) {
    const prefixRe =
        /^(ERROR|WARN|WARNING|INFO)\s+(.+?):(\d+):(\d+)(?:-\d+(?::\d+)?)?:\s*(.+?)(?:\s+\[([A-Za-z0-9_.-]+)\])?\s*$/;
    const m = prefixRe.exec(trimmed);
    if (m) {
        const lineNum = Math.max(1, Number.parseInt(m[3], 10) || 1);
        const colNum = Math.max(1, Number.parseInt(m[4], 10) || 1);
        return {
            file: normalizeDiagnosticFile(m[2], absRoot),
            line: lineNum,
            col: colNum,
            endLine: lineNum,
            severity: normalizeSeverity(m[1]),
            code: m[6] || null,
            message: m[5].trim(),
            source: "pyrefly",
        };
    }
    const locFirstRe =
        /^(.+?):(\d+):(\d+)(?:-\d+(?::\d+)?)?:\s*(ERROR|WARN|WARNING|INFO)\s*:?\s*(.+?)(?:\s+\[([A-Za-z0-9_.-]+)\])?\s*$/;
    const f = locFirstRe.exec(trimmed);
    if (!f) return null;
    const lineNum = Math.max(1, Number.parseInt(f[2], 10) || 1);
    const colNum = Math.max(1, Number.parseInt(f[3], 10) || 1);
    return {
        file: normalizeDiagnosticFile(f[1], absRoot),
        line: lineNum,
        col: colNum,
        endLine: lineNum,
        severity: normalizeSeverity(f[4]),
        code: f[6] || null,
        message: f[5].trim(),
        source: "pyrefly",
    };
}

function parsePyreflyDiagnostics(stdout, stderr, absRoot) {
    const rawOut = String(stdout || "").trim();
    if (rawOut.includes('"errors"')) {
        const parsed = tryParsePyreflyJson(rawOut);
        if (parsed) return parsePyreflyJsonErrors(parsed.errors, absRoot);
    }
    const combined = `${stdout || ""}\n${stderr || ""}`;
    const out = [];
    const multiHeaderRe = /^(ERROR|WARN|WARNING|INFO)\s+(.+?)(?:\s+\[([A-Za-z0-9_.-]+)\])?\s*$/;
    const arrowRe = /^\s*-->\s+(.+?):(\d+):(\d+)(?:-\d+(?::\d+)?)?\s*$/;
    let pending = null;

    for (const rawLine of combined.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed) {
            pending = null;
            continue;
        }
        const single = parsePyreflyLine(trimmed, absRoot);
        if (single) {
            pending = null;
            out.push(single);
            continue;
        }
        const a = pending ? arrowRe.exec(rawLine) : null;
        if (a) {
            const lineNum = Math.max(1, Number.parseInt(a[2], 10) || 1);
            const colNum = Math.max(1, Number.parseInt(a[3], 10) || 1);
            out.push({
                file: normalizeDiagnosticFile(a[1], absRoot),
                line: lineNum,
                col: colNum,
                endLine: lineNum,
                severity: pending.severity,
                code: pending.code,
                message: pending.message,
                source: "pyrefly",
            });
            pending = null;
            continue;
        }
        const h = multiHeaderRe.exec(trimmed);
        if (h) pending = { severity: normalizeSeverity(h[1]), code: h[3] || null, message: h[2].trim() };
    }
    return dedupeDiagnostics(out);
}

function tryParsePyrightJson(rawOut) {
    const endIdx = rawOut.lastIndexOf("}");
    if (endIdx <= 0) return null;
    let startIdx = rawOut.indexOf("{");
    while (startIdx >= 0 && startIdx < endIdx) {
        try {
            const parsed = JSON.parse(rawOut.slice(startIdx, endIdx + 1));
            if (parsed && typeof parsed === "object" && Array.isArray(parsed.generalDiagnostics)) {
                return parsed;
            }
        } catch {
            /* try next opening brace after any banner text */
        }
        startIdx = rawOut.indexOf("{", startIdx + 1);
    }
    return null;
}

function parsePyrightDiagnostics(stdout, stderr, absRoot) {
    const rawOut = String(stdout || "").trim();
    if (rawOut) {
        const parsed = tryParsePyrightJson(rawOut);
        if (parsed) {
            const list = parsed.generalDiagnostics;
            const out = [];
            for (const d of list) {
                if (!d || typeof d !== "object") continue;
                const start = d.range?.start || {};
                const end = d.range?.end || start;
                const lineNum = Math.max(1, (Number.isInteger(start.line) ? start.line : 0) + 1);
                const colNum = Math.max(1, (Number.isInteger(start.character) ? start.character : 0) + 1);
                const endLine = Math.max(lineNum, (Number.isInteger(end.line) ? end.line : lineNum - 1) + 1);
                const rawSev = String(d.severity || "error").toLowerCase();
                const severity = rawSev === "error" ? "error" : rawSev === "warning" ? "warning" : "info";
                out.push({
                    file: normalizeDiagnosticFile(d.file || "", absRoot),
                    line: lineNum,
                    col: colNum,
                    endLine,
                    severity,
                    code: d.rule ? String(d.rule) : null,
                    message: String(d.message || "")
                        .replace(/\s+/g, " ")
                        .trim(),
                    source: "pyright",
                });
            }
            return dedupeDiagnostics(out);
        }
    }

    // Fallback plain-text pyright parser: "  /path/a.py:10:5 - error: msg (reportX)"
    const combined = `${stdout || ""}\n${stderr || ""}`;
    const textRe = /^\s*(.+?):(\d+):(\d+)\s+-\s+(error|warning|information):\s*(.+?)(?:\s+\(([^)]+)\))?\s*$/i;
    const out = [];
    for (const rawLine of combined.split(/\r?\n/)) {
        const m = textRe.exec(rawLine);
        if (!m) continue;
        const lineNum = Math.max(1, Number.parseInt(m[2], 10) || 1);
        const colNum = Math.max(1, Number.parseInt(m[3], 10) || 1);
        const rawSev = m[4].toLowerCase();
        const severity = rawSev === "error" ? "error" : rawSev === "warning" ? "warning" : "info";
        out.push({
            file: normalizeDiagnosticFile(m[1], absRoot),
            line: lineNum,
            col: colNum,
            endLine: lineNum,
            severity,
            code: m[6] || null,
            message: m[5].trim(),
            source: "pyright",
        });
    }
    return dedupeDiagnostics(out);
}

function parseCargoDiagnostics(stdout, stderr, absRoot) {
    const out = [];
    const lines = String(stdout || "").split(/\r?\n/);
    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed || !trimmed.startsWith("{")) continue;
        let obj;
        try {
            obj = JSON.parse(trimmed);
        } catch {
            continue;
        }
        if (obj?.reason !== "compiler-message" || !obj.message) continue;
        const msg = obj.message;
        const spans = Array.isArray(msg.spans) ? msg.spans : [];
        if (spans.length === 0) continue;
        const primary = spans.find((s) => s && s.is_primary) || spans[0];
        if (!primary || !primary.file_name) continue;

        const level = String(msg.level || "error").toLowerCase();
        if (level === "failure-note") continue;
        const severity = level === "error" ? "error" : level === "warning" ? "warning" : "info";

        const lineNum = Math.max(1, Number.parseInt(primary.line_start, 10) || 1);
        const colNum = Math.max(1, Number.parseInt(primary.column_start, 10) || 1);
        const endLine = Math.max(lineNum, Number.parseInt(primary.line_end, 10) || lineNum);

        let message = String(msg.message || "").trim();
        const label = typeof primary.label === "string" ? primary.label.trim() : "";
        if (label && !message.includes(label)) {
            message = `${message}: ${label}`;
        }

        out.push({
            file: normalizeDiagnosticFile(primary.file_name, absRoot),
            line: lineNum,
            col: colNum,
            endLine,
            severity,
            code: msg.code?.code ? String(msg.code.code) : null,
            message,
            source: "cargo",
        });
    }
    return dedupeDiagnostics(out);
}

function parseGoVetDiagnostics(stdout, stderr, absRoot) {
    const combined = `${stdout || ""}\n${stderr || ""}`;
    const out = [];
    const diagRe = /^(.+?\.go):(\d+)(?::(\d+))?:\s*(.+)$/;

    for (const rawLine of combined.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#") || line.startsWith("vet:")) continue;
        const m = diagRe.exec(line);
        if (!m) continue;
        const lineNum = Math.max(1, Number.parseInt(m[2], 10) || 1);
        const colNum = m[3] ? Math.max(1, Number.parseInt(m[3], 10) || 1) : 1;
        const message = m[4].trim();
        const severity = GO_COMPILE_ERROR_RE.test(message) ? "error" : "warning";
        out.push({
            file: normalizeDiagnosticFile(m[1], absRoot),
            line: lineNum,
            col: colNum,
            endLine: lineNum,
            severity,
            code: null,
            message,
            source: "go-vet",
        });
    }
    return dedupeDiagnostics(out);
}

function parsePythonDiagnosticsAuto(stdout, stderr, absRoot) {
    const rawOut = String(stdout || "").trim();
    if (rawOut.includes('"generalDiagnostics"')) return parsePyrightDiagnostics(stdout, stderr, absRoot);
    if (rawOut.includes('"errors"') && tryParsePyreflyJson(rawOut)) {
        return parsePyreflyDiagnostics(stdout, stderr, absRoot);
    }
    const ty = parseTyDiagnostics(stdout, stderr, absRoot);
    if (ty.length > 0) return ty;
    const pyrefly = parsePyreflyDiagnostics(stdout, stderr, absRoot);
    if (pyrefly.length > 0) return pyrefly;
    return parsePyrightDiagnostics(stdout, stderr, absRoot);
}

/**
 * Normalize CLI type-checker output into standard diagnostic objects:
 * `{ file, line, col, endLine, severity: 'error'|'warning'|'info', code, message, source }`
 */
export function parseCliDiagnostics(langId, stdout, stderr, absRoot = null, { tool = null } = {}) {
    const key = String(langId || "").toLowerCase();
    const toolKey = String(tool || "").toLowerCase();
    switch (key) {
        case "tsgo":
            return parseTscDiagnostics(stdout, stderr, absRoot, "tsgo");
        case "typescript":
        case "javascript":
        case "ts":
        case "js":
        case "tsc":
            return parseTscDiagnostics(stdout, stderr, absRoot, toolKey === "tsgo" ? "tsgo" : "tsc");
        case "luau-analyze":
            return parseLuauDiagnostics(stdout, stderr, absRoot, "luau-analyze");
        case "luau":
        case "lua":
        case "luau-lsp":
            return parseLuauDiagnostics(
                stdout,
                stderr,
                absRoot,
                toolKey === "luau-analyze" ? "luau-analyze" : "luau-lsp",
            );
        case "ty":
            return parseTyDiagnostics(stdout, stderr, absRoot);
        case "pyrefly":
            return parsePyreflyDiagnostics(stdout, stderr, absRoot);
        case "pyright":
        case "basedpyright":
            return parsePyrightDiagnostics(stdout, stderr, absRoot);
        case "python":
        case "py":
            if (toolKey === "ty") return parseTyDiagnostics(stdout, stderr, absRoot);
            if (toolKey === "pyrefly") return parsePyreflyDiagnostics(stdout, stderr, absRoot);
            if (toolKey === "pyright" || toolKey === "basedpyright") {
                return parsePyrightDiagnostics(stdout, stderr, absRoot);
            }
            return parsePythonDiagnosticsAuto(stdout, stderr, absRoot);
        case "rust":
        case "rs":
            return parseCargoDiagnostics(stdout, stderr, absRoot);
        case "go":
        case "golang":
            return parseGoVetDiagnostics(stdout, stderr, absRoot);
        default:
            return [];
    }
}
