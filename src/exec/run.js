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
import { join, resolve } from "node:path";
import { loadMiddlewareConfig } from "../config/middleware.js";
import { tryLstatSync, tryStatSync, tryUnlinkSync } from "../util/fs.js";
import {
    compressCommandOutput,
    FAILURE_BUDGET_FLOOR_BYTES,
    isCacheableReadOnlyCommand,
    isExplicitJsonCommand,
} from "./compress.js";
import { appendSpillHint, formatSpillHint } from "./filters/ansi.js";
import { buildSpawnCommandArgs, createHeadTailCapture, spawnCaptured } from "./process.js";

export { buildSpawnCommandArgs, createHeadTailCapture, spawnCaptured };

const SPILL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SPILL_MAX_FILES = 50;
const SMALL_RAW_BYPASS_BYTES = 6144;
const SMALL_RAW_BYPASS_LINES = 80;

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

function parseExecCliArgs(argv) {
    const opts = {
        raw: false,
        noCache: false,
        maxBytes: null,
        shCmd: null,
        b64Cmd: null,
        cmdArgv: [],
        cwd: process.cwd(),
        error: null,
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === "--") {
            opts.cmdArgv = argv.slice(i + 1);
            break;
        }
        if (a === "--raw") opts.raw = true;
        else if (a === "--no-cache") opts.noCache = true;
        else if (a.startsWith("--max-bytes=")) opts.maxBytes = Number(a.slice(12));
        else if (a === "--max-bytes") {
            if (i + 1 >= argv.length) {
                opts.error = "Missing value for --max-bytes";
                break;
            }
            opts.maxBytes = Number(argv[++i]);
        } else if (a === "--cwd") {
            if (i + 1 >= argv.length) {
                opts.error = "Missing value for --cwd";
                break;
            }
            opts.cwd = argv[++i];
        } else if (a === "--sh") {
            if (i + 1 >= argv.length) {
                opts.error = "Missing value for --sh";
                break;
            }
            opts.shCmd = argv[++i];
        } else if (a === "--b64") {
            if (i + 1 >= argv.length) {
                opts.error = "Missing value for --b64";
                break;
            }
            opts.b64Cmd = argv[++i];
        } else {
            opts.cmdArgv = argv.slice(i);
            break;
        }
    }
    return opts;
}

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const writeOutLine = (outWrite, text) => {
    if (text) outWrite(text.endsWith("\n") ? text : `${text}\n`);
};

function writeExecSpillAndHint(displayCmd, combined, probe, maxBytes, exitCode = 0, captureTruncated = false) {
    const spill = ignoreFsErr(() => {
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
    if (!spill) return { text: probe.text, compressedBytes: probe.compressedBytes };
    const effectiveMax = exitCode !== 0 ? Math.max(maxBytes, FAILURE_BUDGET_FLOOR_BYTES) : maxBytes;
    const withHint = appendSpillHint(
        probe.text,
        formatSpillHint(probe.rawBytes, spill, { partial: captureTruncated }),
        effectiveMax,
    );
    const withHintBytes = Buffer.byteLength(withHint, "utf8");
    return withHintBytes < probe.rawBytes
        ? { text: withHint, compressedBytes: withHintBytes }
        : { text: probe.text, compressedBytes: probe.compressedBytes };
}

export async function runExecCommand(argv, io = {}) {
    const parsed = parseExecCliArgs(argv);
    const outWrite = io.out ?? ((s) => process.stdout.write(s));
    const errWrite = io.err ?? ((s) => process.stderr.write(s));
    if (parsed.error) {
        errWrite(`✗ ${parsed.error}\n`);
        return { exitCode: 2, rawBytes: 0, compressedBytes: 0, cached: false };
    }
    let shString = parsed.shCmd;
    if (parsed.b64Cmd !== null) {
        const compact = parsed.b64Cmd.replace(/\s+/g, "");
        if (!compact || !BASE64_RE.test(compact)) {
            errWrite("✗ Invalid base64 payload for --b64\n");
            return { exitCode: 2, rawBytes: 0, compressedBytes: 0, cached: false };
        }
        shString = Buffer.from(compact, "base64").toString("utf8");
    }
    if (shString === null && parsed.cmdArgv.length === 0) {
        errWrite("Usage: plexer exec [--raw] [--no-cache] [--max-bytes N] [--b64 <b64> | --sh <cmd> | -- <cmd...>]\n");
        return { exitCode: 2, rawBytes: 0, compressedBytes: 0, cached: false };
    }
    const displayCmd = shString !== null ? shString : parsed.cmdArgv.join(" ");
    const cfg = loadMiddlewareConfig(parsed.cwd);
    const maxBytes = Number.isFinite(parsed.maxBytes) && parsed.maxBytes > 0 ? parsed.maxBytes : cfg.execMaxBytes;
    const rawMode = parsed.raw || !cfg.execCompress || isExplicitJsonCommand(displayCmd);
    const cacheAllowed =
        !parsed.noCache &&
        !rawMode &&
        cfg.execCache &&
        isCacheableReadOnlyCommand(displayCmd) &&
        typeof io.cacheGet === "function";
    // A shell string and an argv array can print identically but run differently.
    const cacheKey = cacheAllowed ? JSON.stringify([resolve(parsed.cwd), shString ?? parsed.cmdArgv, maxBytes]) : null;

    let expectedStamp;
    if (cacheAllowed) {
        try {
            const hit = await io.cacheGet(parsed.cwd, cacheKey, cfg.execCacheTtlMs);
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

    if (rawMode) {
        const res = await spawnCaptured({
            shString,
            cmdArgv: parsed.cmdArgv,
            cwd: parsed.cwd,
            env: process.env,
            onStdout: (chunk) => outWrite(chunk),
            onStderr: (chunk) => errWrite(chunk),
        });
        const bytes = res.stdoutBytes + res.stderrBytes;
        return {
            exitCode: res.exitCode,
            rawBytes: bytes,
            compressedBytes: bytes,
            cached: false,
            orphanPipesClosed: res.orphanPipesClosed,
        };
    }

    const {
        exitCode,
        stdout,
        stderr,
        orphanPipesClosed,
        truncated: captureTruncated,
    } = await spawnCaptured({
        shString,
        cmdArgv: parsed.cmdArgv,
        cwd: parsed.cwd,
        env: process.env,
    });
    const combined = !stderr ? stdout : !stdout ? stderr : `${stdout}${stdout.endsWith("\n") ? "" : "\n"}${stderr}`;
    if (!combined) return { exitCode, rawBytes: 0, compressedBytes: 0, cached: false, orphanPipesClosed };

    const rawBytes = Buffer.byteLength(combined, "utf8");
    const rawLines = combined.split("\n").length - (combined.endsWith("\n") ? 1 : 0);
    const bypassBytes = Math.min(SMALL_RAW_BYPASS_BYTES, maxBytes);
    const saveCache = async (payload) => {
        if (!cacheAllowed || exitCode !== 0 || typeof io.cacheSet !== "function") return;
        try {
            await io.cacheSet(parsed.cwd, cacheKey, payload, cfg.execCacheTtlMs, expectedStamp);
        } catch {
            /* non-fatal */
        }
    };

    if (!captureTruncated && rawBytes <= bypassBytes && rawLines <= SMALL_RAW_BYPASS_LINES) {
        writeOutLine(outWrite, combined);
        await saveCache({ exitCode, text: combined, rawBytes });
        return { exitCode, rawBytes, compressedBytes: rawBytes, cached: false, bypassed: true, orphanPipesClosed };
    }

    const effectiveMax = exitCode !== 0 ? Math.max(maxBytes, FAILURE_BUDGET_FLOOR_BYTES) : maxBytes;
    const probe = compressCommandOutput(displayCmd, combined, {
        exitCode,
        maxBytes,
        reserveSpillHint: exitCode !== 0,
        repoRoot: parsed.cwd,
    });
    const finalized =
        (probe.truncated || captureTruncated) && probe.compressedBytes < probe.rawBytes
            ? writeExecSpillAndHint(displayCmd, combined, probe, maxBytes, exitCode, captureTruncated)
            : { text: probe.text, compressedBytes: probe.compressedBytes };
    let finalText = finalized.text;
    if (exitCode !== 0 && !finalText.includes("[plexer root-cause]")) {
        try {
            const [
                { nearestPlexerRoot },
                { contextDirFor },
                { loadGraphCached },
                { localizeFailureToSymbols, formatLocalizedFailure },
            ] = await Promise.all([
                import("../graph/root.js"),
                import("../context/node-file.js"),
                import("../context/graph-store.js"),
                import("../blast/localize.js"),
            ]);
            const found = nearestPlexerRoot(parsed.cwd);
            if (found?.root) {
                const ctxDir = contextDirFor(found.root);
                const graph = loadGraphCached(ctxDir);
                if (graph) {
                    const rcMax = Math.max(
                        200,
                        Math.min(1100, effectiveMax - Buffer.byteLength(finalText, "utf8") - 2),
                    );
                    if (rcMax >= 200) {
                        const loc = localizeFailureToSymbols(found.root, graph, combined, {
                            maxFrames: 2,
                            maxBytes: rcMax,
                            contextLines: 2,
                        });
                        const formattedLoc = formatLocalizedFailure(loc, { maxBytes: rcMax });
                        if (formattedLoc) finalText = `${finalText.trimEnd()}\n${formattedLoc}`;
                    }
                }
            }
        } catch {
            /* failure localization is best-effort */
        }
    }
    const finalBytes = Buffer.byteLength(finalText, "utf8");
    writeOutLine(outWrite, finalText);
    await saveCache({ exitCode, text: finalText, rawBytes: probe.rawBytes });
    return {
        exitCode,
        rawBytes: probe.rawBytes,
        compressedBytes: finalBytes,
        cached: false,
        kind: probe.kind,
        orphanPipesClosed,
    };
}
