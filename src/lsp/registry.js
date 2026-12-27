/**
 * Lazy Auto-Detect LSP Registry & CLI Type-Checker Fallback Parsers (`src/lsp/registry.js`).
 * Zero external dependencies. 100% portable across POSIX and Windows.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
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

const DEFAULT_LSP_SPECS = Object.freeze([
    Object.freeze({
        id: "typescript",
        configMarkers: Object.freeze(["tsconfig.json", "jsconfig.json"]),
        extensions: Object.freeze([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]),
        lspBinaries: Object.freeze([Object.freeze(["typescript-language-server", Object.freeze(["--stdio"])])]),
        cliFallback: Object.freeze(["tsc", Object.freeze(["--noEmit", "--pretty", "false"])]),
        checkNodeModulesBin: false,
    }),
    Object.freeze({
        id: "luau",
        configMarkers: Object.freeze([".luaurc", "default.project.json"]),
        extensions: Object.freeze([".luau", ".lua"]),
        lspBinaries: Object.freeze([Object.freeze(["luau-lsp", Object.freeze(["lsp"])])]),
        cliFallback: Object.freeze(["luau-lsp", Object.freeze(["analyze"])]),
        checkNodeModulesBin: false,
    }),
    Object.freeze({
        id: "python",
        configMarkers: Object.freeze(["pyrightconfig.json", "pyproject.toml"]),
        extensions: Object.freeze([".py", ".pyi"]),
        lspBinaries: Object.freeze([
            Object.freeze(["pyright-langserver", Object.freeze(["--stdio"])]),
            Object.freeze(["basedpyright-langserver", Object.freeze(["--stdio"])]),
        ]),
        cliFallback: Object.freeze(["pyright", Object.freeze(["--outputjson"])]),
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
const binaryCache = new Map();
const luauScanCache = new Map();

export function clearBinaryCache() {
    binaryCache.clear();
    clearSharedBinaryCache();
    luauScanCache.clear();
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
    const missingRobloxDefs =
        isRobloxProject && defs.length === 0 && process.env.PLEXER_LSP_ALLOW_UNCONFIGURED_LUAU !== "1";
    return { defs, hasSourcemap, hasLuaurc, isRobloxProject, missingRobloxDefs, lspExtraArgs, cliExtraArgs };
}

/**
 * Fast cached binary lookup across safe repo-local `.venv`/`node_modules/.bin` and `PATH`.
 * Negative PATH lookups expire after 60s so newly installed servers are picked up.
 */
export function resolveBinary(bin, { absRoot = null, checkNodeModulesBin = false, checkVenvBin = false } = {}) {
    if (!bin || typeof bin !== "string") return null;
    if (bin.includes("/") || bin.includes("\\") || absRoot) {
        return resolveSharedBinary(bin, { absRoot, checkNodeModulesBin, checkVenvBin, cache: null });
    }
    const pathEnv = process.env.PATH || "";
    const pathext = process.platform === "win32" ? process.env.PATHEXT || "" : "";
    const cacheKey = `${pathEnv}\0${pathext}\0${bin}`;
    const hit = binaryCache.get(cacheKey);
    if (hit !== undefined && (hit.value !== null || Date.now() - hit.at < NEGATIVE_BINARY_TTL_MS)) {
        return hit.value;
    }
    const value = resolveSharedBinary(bin, {
        absRoot: null,
        checkNodeModulesBin: false,
        checkVenvBin: false,
        cache: null,
    });
    lruMapSet(binaryCache, cacheKey, { value, at: Date.now() }, BINARY_CACHE_MAX);
    return value;
}

function normalizeCmdTuple(entry) {
    if (!entry) return null;
    if (Array.isArray(entry)) {
        const [bin, args = []] = entry;
        return bin ? { bin, args: Array.isArray(args) ? [...args] : [] } : null;
    }
    if (typeof entry === "object" && typeof entry.bin === "string") {
        return { bin: entry.bin, args: Array.isArray(entry.args) ? [...entry.args] : [] };
    }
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

export function detectRepoLspTargets(
    absRoot,
    {
        filePath = null,
        extraSpecs = null,
        replaceSpecs = false,
        allowLocalBin = process.env.PLEXER_LSP_ALLOW_LOCAL_BIN === "1",
    } = {},
) {
    if (!absRoot || typeof absRoot !== "string") return [];
    const root = resolve(absRoot);
    if (!existsSync(root)) return [];

    const fileExt = filePath ? extname(String(filePath)).toLowerCase() : null;
    const specs = mergeSpecs(extraSpecs, replaceSpecs);
    const results = [];

    for (const spec of specs) {
        if (!spec || !spec.id) continue;

        const exts = Array.isArray(spec.extensions) ? spec.extensions.map((e) => String(e).toLowerCase()) : [];
        if (fileExt && exts.length > 0 && !exts.includes(fileExt)) continue;

        const markers = Array.isArray(spec.configMarkers) ? spec.configMarkers : [];
        let matchedConfig = null;
        for (const marker of markers) {
            if (marker && existsSync(join(root, marker))) {
                matchedConfig = marker;
                break;
            }
        }
        if (!matchedConfig && spec.id === "luau" && (fileExt === ".luau" || hasLuauSourceFiles(root))) {
            matchedConfig = "*.luau";
        }
        if (!matchedConfig) continue;

        const checkNodeBin = Boolean(allowLocalBin || spec.checkNodeModulesBin === true);
        const checkVenvBin = Boolean(allowLocalBin || spec.checkVenvBin === true);
        const luauExtras = spec.id === "luau" ? resolveLuauLspExtras(root) : null;

        let lspCmd = null;
        const lspCandidates = Array.isArray(spec.lspBinaries) ? spec.lspBinaries : [];
        for (const candidate of lspCandidates) {
            const tuple = normalizeCmdTuple(candidate);
            if (!tuple) continue;
            const binPath = resolveBinary(tuple.bin, {
                absRoot: root,
                checkNodeModulesBin: checkNodeBin,
                checkVenvBin,
            });
            if (binPath) {
                const args = luauExtras ? [...tuple.args, ...luauExtras.lspExtraArgs] : tuple.args;
                lspCmd = toolCommand(binPath, args, tuple.bin, root);
                break;
            }
        }

        let cliCmd = null;
        const cliTuple = normalizeCmdTuple(spec.cliFallback);
        if (cliTuple) {
            const binPath = resolveBinary(cliTuple.bin, {
                absRoot: root,
                checkNodeModulesBin: checkNodeBin,
                checkVenvBin,
            });
            if (binPath) {
                const tsJsConfigArgs =
                    spec.id === "typescript" && cliTuple.bin === "tsc" && matchedConfig === "jsconfig.json"
                        ? ["-p", "jsconfig.json"]
                        : [];
                const args = luauExtras
                    ? [...cliTuple.args, ...luauExtras.cliExtraArgs]
                    : [...cliTuple.args, ...tsJsConfigArgs];
                cliCmd = toolCommand(binPath, args, cliTuple.bin, root);
            }
        }

        if (!lspCmd && !cliCmd) continue;

        results.push({
            id: spec.id,
            configFile: matchedConfig,
            extensions: exts,
            lspCmd,
            cliCmd,
            skipAutoPostEdit: Boolean(luauExtras?.missingRobloxDefs),
        });
    }

    return results;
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

function parseTscDiagnostics(stdout, stderr, absRoot) {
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
                source: "tsc",
            });
            continue;
        }
        // Fold indented tsc detail continuation line onto previous diagnostic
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

function parseLuauDiagnostics(stdout, stderr, absRoot) {
    const combined = `${stdout || ""}\n${stderr || ""}`;
    const lines = combined.split(/\r?\n/);
    const out = [];
    // Matches:
    //   file.luau(12,5-12,15): TypeError: msg
    //   file.luau(12,5): (Warning) LocalUnused: msg
    //   file.luau(12,5-14,1): Warning: msg
    const parenRe =
        /^(.+?)\((\d+),(\d+)(?:-(\d+),(\d+))?\):\s*(?:\((Warning|Error|Info|Hint)\)\s*)?([A-Za-z][A-Za-z0-9_]*)\s*:\s*(.+)$/;
    const colonRe = /^(.+?):(\d+):(\d+):\s*(error|warning|info|hint)\s*:\s*(.+)$/i;

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;

        const m = parenRe.exec(line);
        if (m) {
            const lineNum = Math.max(1, Number.parseInt(m[2], 10) || 1);
            const colNum = Math.max(1, Number.parseInt(m[3], 10) || 1);
            const endLine = m[4] ? Math.max(lineNum, Number.parseInt(m[4], 10) || lineNum) : lineNum;
            const explicitSev = (m[6] || "").toLowerCase();
            const code = m[7];
            const message = m[8].trim();

            let severity = "error";
            if (explicitSev === "error" || (/error$/i.test(code) && explicitSev !== "warning")) {
                severity = "error";
            } else if (
                explicitSev === "warning" ||
                LUAU_WARNING_CODES.has(code) ||
                (/warning/i.test(code) && !/error/i.test(code))
            ) {
                severity = "warning";
            } else if (
                explicitSev === "info" ||
                explicitSev === "hint" ||
                (/info|hint/i.test(code) && !/error|warning/i.test(code))
            ) {
                severity = "info";
            }

            out.push({
                file: normalizeDiagnosticFile(m[1], absRoot),
                line: lineNum,
                col: colNum,
                endLine,
                severity,
                code,
                message,
                source: "luau-lsp",
            });
            continue;
        }

        const c = colonRe.exec(line);
        if (c) {
            const lineNum = Math.max(1, Number.parseInt(c[2], 10) || 1);
            const colNum = Math.max(1, Number.parseInt(c[3], 10) || 1);
            const rawSev = c[4].toLowerCase();
            const severity = rawSev === "error" ? "error" : rawSev === "warning" ? "warning" : "info";
            out.push({
                file: normalizeDiagnosticFile(c[1], absRoot),
                line: lineNum,
                col: colNum,
                endLine: lineNum,
                severity,
                code: null,
                message: c[5].trim(),
                source: "luau-lsp",
            });
        }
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

/**
 * Normalize CLI type-checker output into standard diagnostic objects:
 * `{ file, line, col, endLine, severity: 'error'|'warning'|'info', code, message, source }`
 */
export function parseCliDiagnostics(langId, stdout, stderr, absRoot = null) {
    const key = String(langId || "").toLowerCase();
    switch (key) {
        case "typescript":
        case "javascript":
        case "ts":
        case "js":
            return parseTscDiagnostics(stdout, stderr, absRoot);
        case "luau":
        case "lua":
            return parseLuauDiagnostics(stdout, stderr, absRoot);
        case "python":
        case "py":
            return parsePyrightDiagnostics(stdout, stderr, absRoot);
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
