import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants as fsConstants, mkdirSync, openSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadMiddlewareConfig } from '../config/middleware.js';
import { tryLstatSync, tryStatSync, tryUnlinkSync } from '../util/fs.js';
import { compressCommandOutput, FAILURE_BUDGET_FLOOR_BYTES, isCacheableReadOnlyCommand, isExplicitJsonCommand } from './compress.js';
import { appendSpillHint, formatSpillHint } from './filters/ansi.js';

const SPILL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SPILL_MAX_FILES = 50;
const SMALL_RAW_BYPASS_BYTES = 6144;
const SMALL_RAW_BYPASS_LINES = 80;

const ignoreFsErr = (fn) => {
    try { return fn(); } catch (err) { if (!err || typeof err !== 'object' || !('code' in err)) throw err; return null; }
};

export function pruneExecSpillLogs(dir, { maxAgeMs = SPILL_MAX_AGE_MS, maxFiles = SPILL_MAX_FILES, now = Date.now() } = {}) {
    const names = ignoreFsErr(() => readdirSync(dir));
    if (!names) return;
    const entries = [];
    for (const name of names) {
        if (!name.startsWith('exec-') || !name.endsWith('.log')) continue;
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
    if (process.platform !== 'win32' && typeof process.getuid === 'function') {
        if (st.uid !== process.getuid()) return false;
        if ((st.mode & 0o077) !== 0) return false;
    }
    return true;
}

function resolveSpillBaseDir() {
    if (process.env.TMPDIR) return process.env.TMPDIR;
    if (process.platform !== 'win32' && process.env.XDG_RUNTIME_DIR) {
        const rtDir = join(process.env.XDG_RUNTIME_DIR, 'plexer');
        ignoreFsErr(() => mkdirSync(rtDir, { recursive: true, mode: 0o700 }));
        if (isOwnedPrivateDir(rtDir)) return rtDir;
    }
    const home = homedir();
    if (home) {
        const cacheBase = join(home, '.cache', 'plexer');
        ignoreFsErr(() => mkdirSync(cacheBase, { recursive: true, mode: 0o700 }));
        if (tryLstatSync(cacheBase)?.isDirectory()) return cacheBase;
    }
    return tmpdir();
}

function spillFilePath(cmd, rawOutput) {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
    const dir = join(resolveSpillBaseDir(), `plexer-exec-logs-${uid}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    ignoreFsErr(() => chmodSync(dir, 0o700));
    if (!isOwnedPrivateDir(dir)) {
        const err = new Error(`Refusing to write exec spill log to untrusted directory: ${dir}`);
        err.code = 'EACCES';
        throw err;
    }
    const h = createHash('sha256').update(cmd).update('\0').update(rawOutput.slice(0, 4096)).update(String(rawOutput.length)).digest('hex').slice(0, 12);
    return { dir, file: join(dir, `exec-${h}.log`) };
}

function parseExecCliArgs(argv) {
    const opts = { raw: false, noCache: false, maxBytes: null, shCmd: null, b64Cmd: null, cmdArgv: [], cwd: process.cwd() };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--') { opts.cmdArgv = argv.slice(i + 1); break; }
        if (a === '--raw') opts.raw = true;
        else if (a === '--no-cache') opts.noCache = true;
        else if (a.startsWith('--max-bytes=')) opts.maxBytes = Number(a.slice(12));
        else if (a === '--max-bytes' && i + 1 < argv.length) opts.maxBytes = Number(argv[++i]);
        else if (a === '--cwd' && i + 1 < argv.length) opts.cwd = argv[++i];
        else if (a === '--sh' && i + 1 < argv.length) opts.shCmd = argv[++i];
        else if (a === '--b64' && i + 1 < argv.length) opts.b64Cmd = argv[++i];
        else { opts.cmdArgv = argv.slice(i); break; }
    }
    return opts;
}

const DEFAULT_ORPHAN_PIPE_GRACE_MS = 150;
const DEFAULT_MAX_CAPTURE_BYTES = 4 * 1024 * 1024;

export function createHeadTailCapture(maxBytes = DEFAULT_MAX_CAPTURE_BYTES) {
    const cap = Math.max(64, Number(maxBytes) || DEFAULT_MAX_CAPTURE_BYTES);
    const headCap = Math.floor(cap / 2);
    const tailCap = cap - headCap;
    const headChunks = [];
    let headBytes = 0;
    let tailChunks = [];
    let tailBytes = 0;
    let droppedBytes = 0;
    let totalBytes = 0;

    const pushTail = (buf) => {
        if (buf.length === 0) return;
        if (buf.length >= tailCap) {
            droppedBytes += tailBytes + (buf.length - tailCap);
            tailChunks = [buf.subarray(buf.length - tailCap)];
            tailBytes = tailCap;
            return;
        }
        tailChunks.push(buf);
        tailBytes += buf.length;
        if (tailBytes > tailCap * 2) {
            const combined = Buffer.concat(tailChunks);
            const excess = combined.length - tailCap;
            droppedBytes += excess;
            tailChunks = [combined.subarray(excess)];
            tailBytes = tailCap;
        }
    };

    const append = (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk ?? ''), 'utf8');
        if (buf.length === 0) return;
        totalBytes += buf.length;
        if (headBytes < headCap) {
            const take = Math.min(buf.length, headCap - headBytes);
            headChunks.push(take === buf.length ? buf : buf.subarray(0, take));
            headBytes += take;
            if (take < buf.length) pushTail(buf.subarray(take));
        } else {
            pushTail(buf);
        }
    };

    const toString = () => {
        if (tailBytes === 0 && droppedBytes === 0) {
            return headChunks.length === 0 ? '' : Buffer.concat(headChunks).toString('utf8');
        }
        const rawTail = tailChunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(tailChunks);
        const excess = Math.max(0, rawTail.length - tailCap);
        const finalTail = excess > 0 ? rawTail.subarray(excess) : rawTail;
        const omitted = droppedBytes + excess;
        const headStr = Buffer.concat(headChunks).toString('utf8');
        const tailStr = finalTail.toString('utf8');
        if (omitted <= 0) return headStr + tailStr;
        return `${headStr}\n... [plexer: ${omitted} bytes omitted from middle] ...\n${tailStr}`;
    };

    return {
        append,
        toString,
        get totalBytes() { return totalBytes; },
        get truncated() { return droppedBytes > 0 || tailBytes > tailCap; },
    };
}

export function spawnCaptured({ shString = null, cmdArgv = [], cwd = process.cwd(), env = process.env, orphanPipeGraceMs = DEFAULT_ORPHAN_PIPE_GRACE_MS, maxCaptureBytes = DEFAULT_MAX_CAPTURE_BYTES } = {}) {
    return new Promise((resolve) => {
        const isWin = process.platform === 'win32';
        const child = shString !== null
            ? spawn(isWin ? 'cmd.exe' : 'bash', isWin ? ['/d', '/s', '/c', shString] : ['-c', shString], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
            : spawn(cmdArgv[0], cmdArgv.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
        const outBuf = createHeadTailCapture(maxCaptureBytes);
        const errBuf = createHeadTailCapture(maxCaptureBytes);
        let exited = false;
        let exitCode = 0;
        let exitSignal = null;
        let settled = false;
        let orphanTimer = null;
        let orphanPipesClosed = false;

        const forwardSignal = (sig) => {
            if (child && child.exitCode === null && child.signalCode === null) {
                try { child.kill(sig); } catch { /* ignore */ }
            }
        };
        const onSigInt = () => forwardSignal('SIGINT');
        const onSigTerm = () => forwardSignal('SIGTERM');
        process.on('SIGINT', onSigInt);
        process.on('SIGTERM', onSigTerm);

        const clearOrphanTimer = () => {
            if (orphanTimer) { clearTimeout(orphanTimer); orphanTimer = null; }
        };
        const finish = (result) => {
            if (settled) return;
            settled = true;
            clearOrphanTimer();
            process.off('SIGINT', onSigInt);
            process.off('SIGTERM', onSigTerm);
            resolve(result);
        };

        child.stdout?.on('data', (d) => outBuf.append(d));
        child.stderr?.on('data', (d) => errBuf.append(d));
        child.stdout?.on('error', () => {});
        child.stderr?.on('error', () => {});

        child.on('error', (err) => finish({
            exitCode: 127,
            stdout: '',
            stderr: err.message,
            orphanPipesClosed: false,
        }));

        child.on('exit', (code, signal) => {
            exited = true;
            exitCode = typeof code === 'number' ? code : (signal ? 128 : 1);
            exitSignal = signal ?? null;
            if (settled) return;
            const graceMs = Number.isFinite(orphanPipeGraceMs) && orphanPipeGraceMs >= 0 ? orphanPipeGraceMs : DEFAULT_ORPHAN_PIPE_GRACE_MS;
            orphanTimer = setTimeout(() => {
                orphanTimer = null;
                if (settled) return;
                orphanPipesClosed = true;
                try { child.stdout?.destroy(); } catch { /* ignore */ }
                try { child.stderr?.destroy(); } catch { /* ignore */ }
                finish({
                    exitCode,
                    signal: exitSignal,
                    stdout: outBuf.toString(),
                    stderr: errBuf.toString(),
                    orphanPipesClosed: true,
                });
            }, graceMs);
            if (typeof orphanTimer.unref === 'function') orphanTimer.unref();
        });

        child.on('close', (code, signal) => {
            const finalCode = exited ? exitCode : (typeof code === 'number' ? code : (signal ? 128 : 1));
            const finalSignal = exited ? exitSignal : (signal ?? null);
            finish({
                exitCode: finalCode,
                signal: finalSignal,
                stdout: outBuf.toString(),
                stderr: errBuf.toString(),
                orphanPipesClosed,
            });
        });
    });
}

const writeOutLine = (outWrite, text) => { if (text) outWrite(text.endsWith('\n') ? text : `${text}\n`); };

function writeExecSpillAndHint(displayCmd, combined, probe, maxBytes, exitCode = 0) {
    const spill = ignoreFsErr(() => {
        const target = spillFilePath(displayCmd, combined);
        const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW || 0);
        const fd = openSync(target.file, flags, 0o600);
        try { writeFileSync(fd, combined, { encoding: 'utf8' }); } finally { closeSync(fd); }
        ignoreFsErr(() => chmodSync(target.file, 0o600));
        pruneExecSpillLogs(target.dir);
        return target.file;
    });
    if (!spill) return { text: probe.text, compressedBytes: probe.compressedBytes };
    const effectiveMax = exitCode !== 0 ? Math.max(maxBytes, FAILURE_BUDGET_FLOOR_BYTES) : maxBytes;
    const withHint = appendSpillHint(probe.text, formatSpillHint(probe.rawBytes, spill), effectiveMax);
    const withHintBytes = Buffer.byteLength(withHint, 'utf8');
    return withHintBytes < probe.rawBytes
        ? { text: withHint, compressedBytes: withHintBytes }
        : { text: probe.text, compressedBytes: probe.compressedBytes };
}

export async function runExecCommand(argv, io = {}) {
    const parsed = parseExecCliArgs(argv);
    const shString = parsed.b64Cmd !== null ? Buffer.from(parsed.b64Cmd, 'base64').toString('utf8') : parsed.shCmd;
    const outWrite = io.out ?? ((s) => process.stdout.write(s));
    const errWrite = io.err ?? ((s) => process.stderr.write(s));
    if (shString === null && parsed.cmdArgv.length === 0) {
        errWrite('Usage: plexer exec [--raw] [--no-cache] [--max-bytes N] [--b64 <b64> | --sh <cmd> | -- <cmd...>]\n');
        return { exitCode: 2, rawBytes: 0, compressedBytes: 0, cached: false };
    }
    const displayCmd = shString !== null ? shString : parsed.cmdArgv.join(' ');
    const cfg = loadMiddlewareConfig(parsed.cwd);
    const maxBytes = Number.isFinite(parsed.maxBytes) && parsed.maxBytes > 0 ? parsed.maxBytes : cfg.execMaxBytes;
    const rawMode = parsed.raw || !cfg.execCompress || isExplicitJsonCommand(displayCmd);
    const cacheAllowed = !parsed.noCache && !rawMode && cfg.execCache && isCacheableReadOnlyCommand(displayCmd) && typeof io.cacheGet === 'function';

    if (cacheAllowed) {
        try {
            const hit = await io.cacheGet(parsed.cwd, displayCmd, cfg.execCacheTtlMs);
            if (hit && typeof hit.text === 'string' && typeof hit.exitCode === 'number') {
                writeOutLine(outWrite, hit.text);
                return { exitCode: hit.exitCode, rawBytes: hit.rawBytes ?? hit.text.length, compressedBytes: Buffer.byteLength(hit.text, 'utf8'), cached: true };
            }
        } catch { /* non-fatal cache miss */ }
    }

    const { exitCode, stdout, stderr, orphanPipesClosed } = await spawnCaptured({ shString, cmdArgv: parsed.cmdArgv, cwd: parsed.cwd, env: process.env });
    if (rawMode) {
        if (stdout) outWrite(stdout);
        if (stderr) errWrite(stderr);
        const bytes = Buffer.byteLength(stdout, 'utf8') + Buffer.byteLength(stderr, 'utf8');
        return { exitCode, rawBytes: bytes, compressedBytes: bytes, cached: false, orphanPipesClosed };
    }

    const combined = !stderr ? stdout : (!stdout ? stderr : `${stdout}${stdout.endsWith('\n') ? '' : '\n'}${stderr}`);
    if (!combined) return { exitCode, rawBytes: 0, compressedBytes: 0, cached: false, orphanPipesClosed };

    const rawBytes = Buffer.byteLength(combined, 'utf8');
    const rawLines = combined.split('\n').length - (combined.endsWith('\n') ? 1 : 0);
    const bypassBytes = Number.isFinite(parsed.maxBytes) && parsed.maxBytes > 0 ? Math.min(SMALL_RAW_BYPASS_BYTES, parsed.maxBytes) : SMALL_RAW_BYPASS_BYTES;
    const saveCache = async (payload) => {
        if (!cacheAllowed || typeof io.cacheSet !== 'function') return;
        try { await io.cacheSet(parsed.cwd, displayCmd, payload, cfg.execCacheTtlMs); } catch { /* non-fatal */ }
    };

    if (rawBytes <= bypassBytes && rawLines <= SMALL_RAW_BYPASS_LINES) {
        writeOutLine(outWrite, combined);
        await saveCache({ exitCode, text: combined, rawBytes });
        return { exitCode, rawBytes, compressedBytes: rawBytes, cached: false, bypassed: true, orphanPipesClosed };
    }

    const probe = compressCommandOutput(displayCmd, combined, { exitCode, maxBytes, reserveSpillHint: exitCode !== 0 });
    const finalized = probe.truncated && probe.compressedBytes < probe.rawBytes
        ? writeExecSpillAndHint(displayCmd, combined, probe, maxBytes, exitCode)
        : { text: probe.text, compressedBytes: probe.compressedBytes };
    let finalText = finalized.text;
    if (exitCode !== 0 && !finalText.includes('[plexer root-cause]')) {
        try {
            const [{ nearestPlexerRoot }, { contextDirFor }, { loadGraphCached }, { localizeFailureToSymbols, formatLocalizedFailure }, { lookupVerifiedFix, formatPriorFixHint }] = await Promise.all([
                import('../graph/root.js'), import('../context/node-file.js'), import('../context/graph-store.js'), import('../blast/localize.js'), import('../storage/verified-fixes.js'),
            ]);
            const found = nearestPlexerRoot(parsed.cwd);
            if (found?.root) {
                const ctxDir = contextDirFor(found.root);
                const graph = loadGraphCached(ctxDir);
                if (graph) {
                    const loc = localizeFailureToSymbols(found.root, graph, combined, { maxFrames: 2, maxBytes: 1100, contextLines: 2 });
                    const formattedLoc = formatLocalizedFailure(loc, { maxBytes: 1100 });
                    if (formattedLoc) finalText = `${finalText.trimEnd()}\n${formattedLoc}`;
                }
                const prior = lookupVerifiedFix(ctxDir, combined, { targetCmd: displayCmd });
                const priorHint = prior ? formatPriorFixHint(prior) : '';
                if (priorHint) finalText = `${finalText.trimEnd()}\n${priorHint}`;
            }
        } catch { /* failure localization is best-effort */ }
    }
    const finalBytes = Buffer.byteLength(finalText, 'utf8');
    writeOutLine(outWrite, finalText);
    await saveCache({ exitCode, text: finalText, rawBytes: probe.rawBytes });
    return { exitCode, rawBytes: probe.rawBytes, compressedBytes: finalBytes, cached: false, kind: probe.kind, orphanPipesClosed };
}
