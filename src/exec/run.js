import { createHash } from "node:crypto";
import {
    chmodSync,
    closeSync,
    constants as fsConstants,
    existsSync,
    mkdirSync,
    openSync,
    readdirSync,
    readSync,
    writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { loadMiddlewareConfig } from "../config/middleware.js";
import { nodePackageEntry } from "../lsp/registry.js";
import { isContainedWithinRoot, resolveBinary } from "../util/binary.js";
import { readJson, tryLstatSync, tryStatSync, tryUnlinkSync } from "../util/fs.js";
import { isOutsideRelativePath } from "../util/spans.js";
import { trimOutputTailLines } from "../util/truncate.js";
import {
    compressCommandOutput,
    FAILURE_BUDGET_FLOOR_BYTES,
    isCacheableReadOnlyCommand,
    isExplicitJsonCommand,
} from "./compress.js";
import { buildExecEnv, collectNodeModuleDirs, collectWalkRoots, extractLeadingCdDir } from "../util/exec-env.js";
import { appendSpillHint, formatSpillHint } from "./filters/ansi.js";
import { detectGitSubcommand } from "./filters/git.js";
import { spawnCaptured } from "./process.js";

const SPILL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SPILL_MAX_FILES = 50;
const SMALL_RAW_BYPASS_BYTES = 6144;
const SMALL_RAW_BYPASS_LINES = 80;
const TINY_FAIL_BYPASS_BYTES = 350;
const TINY_FAIL_HARD_FLOOR_BYTES = 180;
const TINY_FAIL_BYPASS_LINES = 10;
const LOCALIZABLE_FAIL_HINT_RE =
    /(?:\.[A-Za-z0-9]{1,8}(?::\d+|\(\d+,\d+\))|File\s+"[^"]+",\s+line\s+\d+|-->\s+\S+:\d+|\.[A-Za-z0-9]{1,8}\s+(?:format|lint\/\S+|assist\/\S+|parse|organizeImports)\b|^\s+\d+:\d+\s+(?:error|warning)\s+)/m;
const SHELL_BUILTINS = new Set([
    "cd",
    "export",
    "unset",
    "set",
    "source",
    "eval",
    "alias",
    "type",
    "command",
    "builtin",
]);
const NODE_BIN_PACKAGE_MAP = new Map([
    ["tsc", "typescript"],
    ["tsserver", "typescript"],
    ["biome", "@biomejs/biome"],
    ["pyright", "pyright"],
    ["basedpyright", "basedpyright"],
    ["oxlint", "oxlint"],
]);
const PYTHON_MODULE_TOOLS = new Map([
    ["pytest", "pytest"],
    ["mypy", "mypy"],
    ["ruff", "ruff"],
    ["pyright", "pyright"],
    ["basedpyright", "basedpyright"],
    ["flake8", "flake8"],
    ["pylint", "pylint"],
    ["black", "black"],
    ["isort", "isort"],
    ["coverage", "coverage"],
    ["unittest", "unittest"],
    ["pip", "pip"],
    ["pip3", "pip"],
    ["build", "build"],
    ["tox", "tox"],
    ["nox", "nox"],
    ["hatch", "hatch"],
    ["pdm", "pdm"],
    ["ty", "ty"],
    ["pyrefly", "pyrefly"],
]);

const ignoreFsErr = (fn) => {
    try {
        return fn();
    } catch (err) {
        if (!err || typeof err !== "object" || !("code" in err)) throw err;
        return null;
    }
};

export function pruneExecSpillLogs(
    dir,
    { maxAgeMs = SPILL_MAX_AGE_MS, maxFiles = SPILL_MAX_FILES, now = Date.now() } = {},
) {
    const names = ignoreFsErr(() => readdirSync(dir));
    if (!names) return;
    const entries = [];
    for (const name of names) {
        if (!name.startsWith("exec-") || !name.endsWith(".log")) continue;
        const full = join(dir, name);
        const st = tryStatSync(full);
        if (!st?.isFile()) continue;
        if (now - st.mtimeMs > maxAgeMs) tryUnlinkSync(full);
        else entries.push({ full, mtimeMs: st.mtimeMs });
    }
    if (entries.length > maxFiles) {
        entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (let i = 0; i < entries.length - maxFiles; i++) tryUnlinkSync(entries[i].full);
    }
}

function isOwnedPrivateDir(dir) {
    const st = tryLstatSync(dir);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
    if (process.platform !== "win32" && typeof process.getuid === "function") {
        if (st.uid !== process.getuid()) return false;
        if ((st.mode & 0o077) !== 0) return false;
    }
    return true;
}

function resolveSpillBaseDir() {
    if (process.env.TMPDIR) return process.env.TMPDIR;
    if (process.platform !== "win32" && process.env.XDG_RUNTIME_DIR) {
        const rtDir = join(process.env.XDG_RUNTIME_DIR, "plexer");
        ignoreFsErr(() => mkdirSync(rtDir, { recursive: true, mode: 0o700 }));
        if (isOwnedPrivateDir(rtDir)) return rtDir;
    }
    const home = homedir();
    if (home) {
        const cacheBase = join(home, ".cache", "plexer");
        ignoreFsErr(() => mkdirSync(cacheBase, { recursive: true, mode: 0o700 }));
        if (tryLstatSync(cacheBase)?.isDirectory()) return cacheBase;
    }
    return tmpdir();
}

function spillFilePath(cmd, rawOutput) {
    const uid = typeof process.getuid === "function" ? process.getuid() : "u";
    const dir = join(resolveSpillBaseDir(), `plexer-exec-logs-${uid}`);
    const existed = tryLstatSync(dir);
    if (!existed) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
    } else if (
        existed.isSymbolicLink() ||
        !existed.isDirectory() ||
        (process.platform !== "win32" && typeof process.getuid === "function" && existed.uid !== process.getuid())
    ) {
        const err = new Error(`Refusing to write exec spill log to untrusted directory: ${dir}`);
        err.code = "EACCES";
        throw err;
    }
    ignoreFsErr(() => chmodSync(dir, 0o700));
    if (!isOwnedPrivateDir(dir)) {
        const err = new Error(`Refusing to write exec spill log to untrusted directory: ${dir}`);
        err.code = "EACCES";
        throw err;
    }
    const h = createHash("sha256").update(cmd).update("\0").update(rawOutput).digest("hex").slice(0, 12);
    return { dir, file: join(dir, `exec-${h}.log`) };
}

const EXEC_USAGE = "Usage: plexer exec [--raw] [--no-cache] [--max-bytes N] [--b64 <b64> | --sh <cmd> | -- <cmd...>]";
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const VALUE_FLAGS = new Map([
    ["--max-bytes", "maxBytes"],
    ["--cwd", "cwd"],
    ["--sh", "shString"],
    ["--b64", "b64"],
]);

function parseExecCliArgs(argv) {
    const opts = { raw: false, noCache: false, maxBytes: null, shString: null, cmdArgv: [], cwd: process.cwd() };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === "--raw") opts.raw = true;
        else if (a === "--no-cache") opts.noCache = true;
        else if (a.startsWith("--max-bytes=")) opts.maxBytes = a.slice(12);
        else if (VALUE_FLAGS.has(a)) {
            if (i + 1 >= argv.length) return { error: `✗ Missing value for ${a}` };
            opts[VALUE_FLAGS.get(a)] = argv[++i];
        } else {
            opts.cmdArgv = argv.slice(a === "--" ? i + 1 : i);
            break;
        }
    }
    opts.maxBytes = Number(opts.maxBytes);
    if (opts.b64 !== undefined) {
        const compact = opts.b64.replace(/\s+/g, "");
        if (!compact || !BASE64_RE.test(compact)) return { error: "✗ Invalid base64 payload for --b64" };
        opts.shString = Buffer.from(compact, "base64").toString("utf8");
    }
    if (opts.shString === null && opts.cmdArgv.length === 0) return { error: EXEC_USAGE };
    return opts;
}

const writeOutLine = (outWrite, text) => {
    if (text) outWrite(text.endsWith("\n") ? text : `${text}\n`);
};

/** Writes full raw output to a private spill log file and returns its path, or null on failure. */
export function writeExecSpillFile(displayCmd, combined) {
    return ignoreFsErr(() => {
        const target = spillFilePath(displayCmd, combined);
        const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW || 0);
        const fd = openSync(target.file, flags, 0o600);
        try {
            writeFileSync(fd, combined, { encoding: "utf8" });
        } finally {
            closeSync(fd);
        }
        ignoreFsErr(() => chmodSync(target.file, 0o600));
        pruneExecSpillLogs(target.dir);
        return target.file;
    });
}

const shellQuotePosix = (arg) => `'${String(arg).replace(/'/g, `'\\''`)}'`;

function normalizeDirectSpawnArgs({ shString, cmdArgv, cwd, baseEnv = process.env }) {
    const cdDir = shString !== null ? extractLeadingCdDir(shString, cwd) : null;
    const extraRoots = cdDir ? [cdDir] : [];
    let env = buildExecEnv(cwd, baseEnv, { extraRoots });
    let nextSh = shString;
    let nextArgv = Array.isArray(cmdArgv) ? [...cmdArgv] : [];

    if (nextSh === null && nextArgv.length > 0) {
        // Hoist leading KEY=VALUE env assignments (e.g. `plexer exec -- NODE_ENV=test vitest`).
        const envOverrides = {};
        let idx = 0;
        while (idx < nextArgv.length - 1) {
            const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(nextArgv[idx]);
            if (!m) break;
            envOverrides[m[1]] = m[2];
            idx++;
        }
        if (idx > 0) {
            env = { ...env, ...envOverrides };
            nextArgv = nextArgv.slice(idx);
        }

        // Single quoted shell command accidentally passed after `--` (e.g. `plexer exec -- "pytest -q"`).
        if (
            nextArgv.length === 1 &&
            /[\s;&|<>]/.test(nextArgv[0]) &&
            !tryStatSync(resolve(cwd, nextArgv[0]))?.isFile()
        ) {
            nextSh = nextArgv[0];
            nextArgv = [];
            const innerCd = extractLeadingCdDir(nextSh, cwd);
            if (innerCd) env = buildExecEnv(cwd, env, { extraRoots: [innerCd] });
        } else if (process.platform !== "win32" && SHELL_BUILTINS.has(nextArgv[0])) {
            nextSh = nextArgv.map(shellQuotePosix).join(" ");
            nextArgv = [];
        }
    }

    const effectiveCwd = (nextSh !== null ? extractLeadingCdDir(nextSh, cwd) : null) ?? cwd;
    return { shString: nextSh, cmdArgv: nextArgv, cwd, env, effectiveCwd };
}

function shouldRunDirectlyNotViaNode(entryPath) {
    if (/\.[cm]?js$/i.test(entryPath)) return false;
    let fd;
    try {
        fd = openSync(entryPath, fsConstants.O_RDONLY);
        const buf = Buffer.alloc(64);
        const n = readSync(fd, buf, 0, 64, 0);
        if (n >= 4) {
            // ELF or Mach-O native executable
            if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true;
            if (
                (buf[0] === 0xcf && buf[1] === 0xfa && buf[2] === 0xed && buf[3] === 0xfe) ||
                (buf[0] === 0xfe && buf[1] === 0xed && buf[2] === 0xfa && buf[3] === 0xcf)
            )
                return true;
        }
        const head = buf.subarray(0, n).toString("utf8");
        if (head.startsWith("#!") && !/\bnode\b/i.test(head.split("\n")[0] ?? "")) return true;
    } catch {
        return false;
    } finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            } catch {
                /* ignore */
            }
        }
    }
    return false;
}

function resolveNodeBinFallback(bin, cwd, env, repoRoots) {
    const mappedPkg = NODE_BIN_PACKAGE_MAP.get(bin);
    const pkgCandidates = mappedPkg && mappedPkg !== bin ? [mappedPkg, bin] : [bin];
    for (const modulesDir of collectNodeModuleDirs(cwd, env)) {
        for (const pkg of pkgCandidates) {
            const entry = nodePackageEntry(modulesDir, pkg, bin);
            if (entry) return entry;
        }
    }
    for (const root of repoRoots) {
        const pkgJson = readJson(join(root, "package.json"));
        const pkgBin = pkgJson?.bin;
        const relEntry = typeof pkgBin === "string" ? (pkgJson?.name === bin ? pkgBin : null) : pkgBin?.[bin];
        if (typeof relEntry === "string" && relEntry) {
            const absEntry = resolve(root, relEntry);
            if (
                !isOutsideRelativePath(relative(root, absEntry)) &&
                tryStatSync(absEntry)?.isFile() &&
                isContainedWithinRoot(absEntry, root)
            ) {
                return absEntry;
            }
        }
    }
    return null;
}

const SPAWN_NOT_FOUND_RE =
    /(?:spawn\s+\S+\s+ENOENT|\bENOENT\b|:\s*(?:exec:\s*[^:\n]+:\s*)?(?:command\s+)?not\s+found\b|is not recognized as an internal or external command)/i;
const DIRECT_EXEC_MISSING_RE =
    /(?:spawn\s+\S+\s+ENOENT|:\s*exec:\s*[^:\n]+:\s*not\s+found\b|is not recognized as an internal or external command)/i;
const UV_SPAWN_ERR_RE = /^\s*error:\s*Failed to spawn:/m;
const POETRY_NOT_FOUND_RE = /^\s*Command not found:/m;

async function findRunnablePythonForModule(mod, cwd, env, repoRoots) {
    const candidates = [];
    const sub = process.platform === "win32" ? "Scripts" : "bin";
    const pyNames = process.platform === "win32" ? ["python.exe", "python3.exe"] : ["python3", "python"];
    for (const root of repoRoots) {
        for (const venvDir of [".venv", "venv", "virtualenv", ".virtualenv", "env"]) {
            for (const name of pyNames) {
                const p = join(root, venvDir, sub, name);
                if (tryStatSync(p)?.isFile()) {
                    if (!candidates.includes(p)) candidates.push(p);
                    break;
                }
            }
        }
    }
    for (const name of pyNames) {
        const hit = resolveBinary(name, { env });
        if (hit && !candidates.includes(hit)) candidates.push(hit);
    }
    const probeCode =
        "import importlib.util, sys; m = sys.argv[1]; s = importlib.util.find_spec(m); " +
        "ok = bool(s and (importlib.util.find_spec(m + '.__main__') if s.submodule_search_locations else s.origin)); " +
        "sys.exit(0 if ok else 1)";
    for (const pyBin of candidates.slice(0, 3)) {
        const probe = await spawnCaptured({
            cmdArgv: [pyBin, "-c", probeCode, mod],
            cwd,
            env,
            timeoutMs: 2500,
            maxCaptureBytes: 4096,
        });
        if (probe.exitCode === 0) return pyBin;
    }
    return null;
}

async function tryResolveExit127Fallback(spawnArgs, initialResult) {
    if (initialResult.exitCode !== 127 || spawnArgs.shString !== null || !spawnArgs.cmdArgv?.length) {
        return initialResult;
    }
    if (initialResult.stdout && initialResult.stdout.length > 0) return initialResult;
    const [bin, ...rest] = spawnArgs.cmdArgv;
    if (!bin || bin.includes("/") || bin.includes("\\")) return initialResult;
    const stderrText = String(initialResult.stderr ?? "");
    const resolvedBin = resolveBinary(bin, { env: spawnArgs.env });
    if (resolvedBin && !DIRECT_EXEC_MISSING_RE.test(stderrText)) return initialResult;
    if (!SPAWN_NOT_FOUND_RE.test(stderrText)) return initialResult;
    const { repoRoots } = collectWalkRoots(spawnArgs.cwd);

    const nodeEntry = resolveNodeBinFallback(bin, spawnArgs.cwd, spawnArgs.env, repoRoots);
    if (nodeEntry) {
        const nextArgv = shouldRunDirectlyNotViaNode(nodeEntry)
            ? [nodeEntry, ...rest]
            : [process.execPath, nodeEntry, ...rest];
        return spawnCaptured({ ...spawnArgs, cmdArgv: nextArgv });
    }

    const pyMod = PYTHON_MODULE_TOOLS.get(bin);
    if (pyMod) {
        const pyBin = await findRunnablePythonForModule(pyMod, spawnArgs.cwd, spawnArgs.env, repoRoots);
        if (pyBin) {
            return spawnCaptured({ ...spawnArgs, cmdArgv: [pyBin, "-m", pyMod, ...rest] });
        }
        if (repoRoots.some((r) => existsSync(join(r, "uv.lock")))) {
            const uvBin = resolveBinary("uv", { env: spawnArgs.env });
            if (uvBin) {
                const retry = await spawnCaptured({
                    ...spawnArgs,
                    cmdArgv: [uvBin, "run", "--offline", "--no-sync", bin, ...rest],
                });
                if (retry.exitCode === 0) return retry;
                const uvFailedToSpawn =
                    retry.exitCode === 127 || (!retry.stdout && UV_SPAWN_ERR_RE.test(String(retry.stderr ?? "")));
                if (!uvFailedToSpawn) return retry;
            }
        }
        if (repoRoots.some((r) => existsSync(join(r, "poetry.lock")))) {
            const poetryBin = resolveBinary("poetry", { env: spawnArgs.env });
            if (poetryBin) {
                const retry = await spawnCaptured({
                    ...spawnArgs,
                    cmdArgv: [poetryBin, "run", bin, ...rest],
                });
                if (retry.exitCode === 0) return retry;
                const poetryNotFound =
                    retry.exitCode === 127 || (!retry.stdout && POETRY_NOT_FOUND_RE.test(String(retry.stderr ?? "")));
                if (!poetryNotFound) return retry;
            }
        }
    }

    return initialResult;
}

/** The symbols a failure points at, as text of at most the room left in the budget. */
async function localizeFailure(cwd, output, room) {
    const [
        { nearestPlexerRoot },
        { contextDirFor },
        { loadGraphCached },
        { localizeFailureToSymbols, formatLocalizedFailure },
    ] = await Promise.all([
        import("../graph/root.js"),
        import("../util/paths.js"),
        import("../context/graph-store.js"),
        import("../blast/localize.js"),
    ]);
    const { root } = nearestPlexerRoot(cwd);
    const graph = loadGraphCached(contextDirFor(root));
    if (!graph) return { localized: null, cause: "", formatLocalizedFailure };
    const maxBytes = Math.min(1800, Math.floor(room));
    if (maxBytes < 80) return { localized: null, cause: "", formatLocalizedFailure };
    const localized = localizeFailureToSymbols(root, graph, output, {
        maxFrames: room >= 600 ? 2 : 1,
        maxBytes,
        contextLines: room >= 500 ? 3 : 2,
        cwd,
    });
    return { localized, cause: formatLocalizedFailure(localized, { maxBytes }), formatLocalizedFailure };
}

async function tryTrimAndAttachLocalization(text, combined, locRes, { effectiveCwd, budgetForBoth, maxAllowed }) {
    const minOutReserve = budgetForBoth >= 260 ? 64 : 32;
    const reservedOut = Math.min(240, Math.max(minOutReserve, Math.floor(budgetForBoth * 0.35)));
    const targetRc = Math.min(1400, Math.max(80, budgetForBoth - reservedOut - 2));
    const resolved = locRes ?? (await localizeFailure(effectiveCwd, combined, targetRc));
    if (!resolved?.localized?.frames?.length) return null;
    let cause = resolved.formatLocalizedFailure(resolved.localized, { maxBytes: targetRc });
    if (!cause && budgetForBoth - minOutReserve - 1 >= 80) {
        cause = resolved.formatLocalizedFailure(resolved.localized, {
            maxBytes: budgetForBoth - minOutReserve - 1,
        });
    }
    if (!cause) return null;
    const outAvail = budgetForBoth - Buffer.byteLength(cause, "utf8") - 1;
    if (outAvail < 32) return null;
    const trimmedOut = trimOutputTailLines(text.trimEnd(), outAvail);
    const candidate = `${trimmedOut}\n${cause}`;
    return Buffer.byteLength(candidate, "utf8") <= maxAllowed ? candidate : null;
}

async function attachFailureLocalization(text, combined, { effectiveCwd, maxAllowed, cut, rawBytes }) {
    const reserveSpill = cut && rawBytes >= 2000 ? 110 : 0;
    const budgetForBoth = maxAllowed - reserveSpill;
    const room = budgetForBoth - Buffer.byteLength(text, "utf8") - 2;
    let locRes = null;
    if (room >= 80) {
        locRes = await localizeFailure(effectiveCwd, combined, room);
        if (locRes.cause) {
            const candidate = `${text.trimEnd()}\n${locRes.cause}`;
            if (Buffer.byteLength(candidate, "utf8") <= maxAllowed) return candidate;
        }
    }
    if (budgetForBoth < TINY_FAIL_HARD_FLOOR_BYTES) return text;
    const fitted = await tryTrimAndAttachLocalization(text, combined, locRes, {
        effectiveCwd,
        budgetForBoth,
        maxAllowed,
    });
    return fitted ?? text;
}

function attachSpillHintToDigest(text, displayCmd, combined, { probe, captureTruncated, maxAllowed, effectiveMax }) {
    const spill = writeExecSpillFile(displayCmd, combined);
    if (!spill) return text;
    const hint = formatSpillHint(probe.rawBytes, spill, { partial: captureTruncated });
    const withHint = `${text.trimEnd()}\n${hint}`;
    const withHintBytes = Buffer.byteLength(withHint, "utf8");
    if (withHintBytes <= maxAllowed && withHintBytes < probe.rawBytes) return withHint;
    if (text.includes("[plexer root-cause]")) return text;
    const fitted = appendSpillHint(text, hint, effectiveMax);
    return Buffer.byteLength(fitted, "utf8") < probe.rawBytes ? fitted : text;
}

/** The compressed output with a hint to the full log and, after a failure, where in the code it comes from. */
async function digestOutput(displayCmd, combined, { cwd, effectiveCwd = cwd, exitCode, maxBytes, captureTruncated }) {
    const failed = exitCode !== 0;
    const effectiveMax = failed ? Math.max(maxBytes, FAILURE_BUDGET_FLOOR_BYTES) : maxBytes;
    const probe = compressCommandOutput(displayCmd, combined, {
        exitCode,
        maxBytes,
        reserveSpillHint: failed,
        repoRoot: cwd,
    });
    const maxAllowed = Math.min(effectiveMax, probe.rawBytes);
    const cut = (probe.truncated || captureTruncated) && probe.compressedBytes < probe.rawBytes;
    let text = probe.text;
    if (failed && !text.includes("[plexer root-cause]")) {
        try {
            text = await attachFailureLocalization(text, combined, {
                effectiveCwd,
                maxAllowed,
                cut,
                rawBytes: probe.rawBytes,
            });
        } catch {
            /* failure localization is best-effort */
        }
    }
    if (cut) {
        text = attachSpillHintToDigest(text, displayCmd, combined, {
            probe,
            captureTruncated,
            maxAllowed,
            effectiveMax,
        });
    }
    // Enforce never_worse: compressed output must never exceed raw stdout+stderr bytes.
    if (Buffer.byteLength(text, "utf8") > probe.rawBytes) {
        text = combined;
    }
    return { text, rawBytes: probe.rawBytes, kind: probe.kind };
}

export async function runExecCommand(argv, io = {}) {
    const { error, raw, noCache, maxBytes: maxBytesArg, shString, cmdArgv, cwd } = parseExecCliArgs(argv);
    const outWrite = io.out ?? ((s) => process.stdout.write(s));
    const errWrite = io.err ?? ((s) => process.stderr.write(s));
    if (error) {
        errWrite(`${error}\n`);
        return { exitCode: 2, rawBytes: 0, compressedBytes: 0, cached: false };
    }
    const displayCmd = shString ?? cmdArgv.join(" ");
    const cfg = loadMiddlewareConfig(cwd);
    const maxBytes = Number.isFinite(maxBytesArg) && maxBytesArg > 0 ? maxBytesArg : cfg.execMaxBytes;
    const { effectiveCwd, ...spawnArgs } = normalizeDirectSpawnArgs({ shString, cmdArgv, cwd });

    if (raw || !cfg.execCompress || isExplicitJsonCommand(displayCmd)) {
        const res = await spawnCaptured({ ...spawnArgs, onStdout: outWrite, onStderr: errWrite });
        const bytes = res.stdoutBytes + res.stderrBytes;
        return {
            exitCode: res.exitCode,
            rawBytes: bytes,
            compressedBytes: bytes,
            cached: false,
            orphanPipesClosed: res.orphanPipesClosed,
        };
    }

    const useCache =
        !noCache && cfg.execCache && isCacheableReadOnlyCommand(displayCmd) && typeof io.cacheGet === "function";
    // A shell string and an argv array can print identically but run differently.
    const cacheKey = useCache ? JSON.stringify([resolve(cwd), shString ?? cmdArgv, maxBytes]) : null;
    let expectedStamp;
    if (useCache) {
        try {
            const hit = await io.cacheGet(cwd, cacheKey, cfg.execCacheTtlMs);
            expectedStamp = hit?.stamp;
            if (hit && typeof hit.text === "string" && typeof hit.exitCode === "number") {
                writeOutLine(outWrite, hit.text);
                return {
                    exitCode: hit.exitCode,
                    rawBytes: hit.rawBytes ?? hit.text.length,
                    compressedBytes: Buffer.byteLength(hit.text, "utf8"),
                    cached: true,
                };
            }
        } catch {
            /* non-fatal cache miss */
        }
    }

    const initialRes = await spawnCaptured(spawnArgs);
    const { exitCode, stdout, stderr, orphanPipesClosed, truncated } = await tryResolveExit127Fallback(
        spawnArgs,
        initialRes,
    );
    const combined = !stderr ? stdout : !stdout ? stderr : `${stdout}${stdout.endsWith("\n") ? "" : "\n"}${stderr}`;
    if (!combined) return { exitCode, rawBytes: 0, compressedBytes: 0, cached: false, orphanPipesClosed };

    const printAndCache = async (text, rawBytes) => {
        writeOutLine(outWrite, text);
        if (!useCache || exitCode !== 0 || typeof io.cacheSet !== "function") return;
        try {
            await io.cacheSet(cwd, cacheKey, { exitCode, text, rawBytes }, cfg.execCacheTtlMs, expectedStamp);
        } catch {
            /* non-fatal */
        }
    };

    const rawBytes = Buffer.byteLength(combined, "utf8");
    const rawLines = combined.split("\n").length - (combined.endsWith("\n") ? 1 : 0);
    const gitSub = detectGitSubcommand(displayCmd);
    const isCompactableGit =
        exitCode === 0 && rawBytes > 300 && (gitSub === "log" || gitSub === "show" || gitSub === "diff");
    const isSmallPass =
        exitCode === 0 &&
        !isCompactableGit &&
        rawBytes <= Math.min(SMALL_RAW_BYPASS_BYTES, maxBytes) &&
        rawLines <= SMALL_RAW_BYPASS_LINES;
    const isTinyFail =
        exitCode !== 0 &&
        rawLines <= TINY_FAIL_BYPASS_LINES &&
        (rawBytes < TINY_FAIL_HARD_FLOOR_BYTES ||
            (rawBytes <= Math.min(TINY_FAIL_BYPASS_BYTES, maxBytes) && !LOCALIZABLE_FAIL_HINT_RE.test(combined)));
    if (!truncated && (isSmallPass || isTinyFail)) {
        await printAndCache(combined, rawBytes);
        return { exitCode, rawBytes, compressedBytes: rawBytes, cached: false, bypassed: true, orphanPipesClosed };
    }

    const digest = await digestOutput(displayCmd, combined, {
        cwd,
        effectiveCwd,
        exitCode,
        maxBytes,
        captureTruncated: truncated,
    });
    const compressedBytes = Buffer.byteLength(digest.text, "utf8");
    await printAndCache(digest.text, digest.rawBytes);
    return {
        exitCode,
        rawBytes: digest.rawBytes,
        compressedBytes,
        cached: false,
        kind: digest.kind,
        orphanPipesClosed,
    };
}
