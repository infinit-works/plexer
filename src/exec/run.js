import { createHash } from "node:crypto";
import {
    chmodSync,
    closeSync,
    constants as fsConstants,
    mkdirSync,
    openSync,
    readdirSync,
    writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { loadMiddlewareConfig } from "../config/middleware.js";
import { tryLstatSync, tryStatSync, tryUnlinkSync } from "../util/fs.js";
import { trimOutputTailLines } from "../util/truncate.js";
import {
    compressCommandOutput,
    FAILURE_BUDGET_FLOOR_BYTES,
    isCacheableReadOnlyCommand,
    isExplicitJsonCommand,
} from "./compress.js";
import { appendSpillHint, formatSpillHint } from "./filters/ansi.js";
import { spawnCaptured } from "./process.js";

const SPILL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SPILL_MAX_FILES = 50;
const SMALL_RAW_BYPASS_BYTES = 6144;
const SMALL_RAW_BYPASS_LINES = 80;
const TINY_FAIL_BYPASS_BYTES = 350;
const TINY_FAIL_BYPASS_LINES = 10;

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

function collectLocalBinDirs(cwd) {
    const roots = [];
    let cur = resolve(cwd || process.cwd());
    for (let depth = 0; depth < 5; depth++) {
        roots.push(cur);
        if (tryStatSync(join(cur, ".git")) || tryStatSync(join(cur, ".plexer"))) break;
        const parent = dirname(cur);
        if (!parent || parent === cur) break;
        cur = parent;
    }
    const relCandidates =
        process.platform === "win32"
            ? [
                  ["node_modules", ".bin"],
                  [".venv", "Scripts"],
                  ["venv", "Scripts"],
              ]
            : [
                  ["node_modules", ".bin"],
                  [".venv", "bin"],
                  ["venv", "bin"],
              ];
    const dirs = [];
    const seen = new Set();
    for (const root of roots) {
        for (const parts of relCandidates) {
            const cand = join(root, ...parts);
            if (seen.has(cand)) continue;
            if (tryStatSync(cand)?.isDirectory()) {
                seen.add(cand);
                dirs.push(cand);
            }
        }
    }
    return dirs;
}

function buildExecEnv(cwd, baseEnv = process.env) {
    const localDirs = collectLocalBinDirs(cwd);
    if (localDirs.length === 0) return baseEnv;
    const pathKey =
        process.platform === "win32"
            ? (Object.keys(baseEnv).find((k) => k.toLowerCase() === "path") ?? "PATH")
            : "PATH";
    const curPath = String(baseEnv[pathKey] ?? "");
    const curParts = new Set(curPath.split(delimiter).filter(Boolean));
    const toPrepend = localDirs.filter((d) => !curParts.has(d));
    if (toPrepend.length === 0) return baseEnv;
    return {
        ...baseEnv,
        [pathKey]: curPath ? `${toPrepend.join(delimiter)}${delimiter}${curPath}` : toPrepend.join(delimiter),
    };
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
    if (maxBytes < 120) return { localized: null, cause: "", formatLocalizedFailure };
    const localized = localizeFailureToSymbols(root, graph, output, {
        maxFrames: room >= 600 ? 2 : 1,
        maxBytes,
        contextLines: room >= 500 ? 3 : 2,
    });
    return { localized, cause: formatLocalizedFailure(localized, { maxBytes }), formatLocalizedFailure };
}

/** The compressed output with a hint to the full log and, after a failure, where in the code it comes from. */
async function digestOutput(displayCmd, combined, { cwd, exitCode, maxBytes, captureTruncated }) {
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
            const reserveSpill = cut && probe.rawBytes >= 2000 ? 110 : 0;
            const room = maxAllowed - Buffer.byteLength(text, "utf8") - reserveSpill - 2;
            if (room >= 120) {
                const { cause } = await localizeFailure(cwd, combined, room);
                if (cause) {
                    const candidate = `${text.trimEnd()}\n${cause}`;
                    if (Buffer.byteLength(candidate, "utf8") <= maxAllowed) {
                        text = candidate;
                    }
                }
            } else if (maxAllowed - reserveSpill >= 220) {
                const budgetForBoth = maxAllowed - reserveSpill;
                const reservedOut = Math.min(240, Math.max(64, Math.floor(budgetForBoth * 0.38)));
                const targetRc = Math.min(1400, Math.max(120, budgetForBoth - reservedOut - 2));
                const {
                    localized,
                    cause: initialCause,
                    formatLocalizedFailure,
                } = await localizeFailure(cwd, combined, targetRc);
                let cause = initialCause;
                if (!cause && localized?.frames?.length && budgetForBoth - 64 >= 80) {
                    cause = formatLocalizedFailure(localized, { maxBytes: budgetForBoth - 64 });
                }
                if (cause) {
                    const outAvail = budgetForBoth - Buffer.byteLength(cause, "utf8") - 1;
                    if (outAvail >= 48) {
                        const trimmedOut = trimOutputTailLines(text.trimEnd(), outAvail);
                        const candidate = `${trimmedOut}\n${cause}`;
                        if (Buffer.byteLength(candidate, "utf8") <= maxAllowed) {
                            text = candidate;
                        }
                    }
                }
            }
        } catch {
            /* failure localization is best-effort */
        }
    }
    if (cut) {
        const spill = writeExecSpillFile(displayCmd, combined);
        if (spill) {
            const hint = formatSpillHint(probe.rawBytes, spill, { partial: captureTruncated });
            const withHint = `${text.trimEnd()}\n${hint}`;
            const withHintBytes = Buffer.byteLength(withHint, "utf8");
            if (withHintBytes <= maxAllowed && withHintBytes < probe.rawBytes) {
                text = withHint;
            } else if (!text.includes("[plexer root-cause]")) {
                const fitted = appendSpillHint(text, hint, effectiveMax);
                if (Buffer.byteLength(fitted, "utf8") < probe.rawBytes) text = fitted;
            }
        }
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
    const spawnArgs = { shString, cmdArgv, cwd, env: buildExecEnv(cwd) };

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

    const { exitCode, stdout, stderr, orphanPipesClosed, truncated } = await spawnCaptured(spawnArgs);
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
    const isSmallPass =
        exitCode === 0 && rawBytes <= Math.min(SMALL_RAW_BYPASS_BYTES, maxBytes) && rawLines <= SMALL_RAW_BYPASS_LINES;
    const isTinyFail =
        exitCode !== 0 && rawBytes <= Math.min(TINY_FAIL_BYPASS_BYTES, maxBytes) && rawLines <= TINY_FAIL_BYPASS_LINES;
    if (!truncated && (isSmallPass || isTinyFail)) {
        await printAndCache(combined, rawBytes);
        return { exitCode, rawBytes, compressedBytes: rawBytes, cached: false, bypassed: true, orphanPipesClosed };
    }

    const digest = await digestOutput(displayCmd, combined, { cwd, exitCode, maxBytes, captureTruncated: truncated });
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
