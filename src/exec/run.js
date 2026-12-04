/**
 * Deterministic `plexer exec` runner (`src/exec/run.js`).
 *
 * Executes a shell command (either via `--b64 <base64>` shell string, `--sh <cmd>`,
 * or direct `-- <argv...>`), preserves the exact child exit code, compresses noisy
 * stdout/stderr deterministically via `compressCommandOutput`, saves raw output to a
 * scratch spill file whenever truncated, and optionally consults `plexerd`'s short-TTL
 * mtime-keyed cache for pure read-only/test commands.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadMiddlewareConfig } from '../config/middleware.js';
import { tryStatSync, tryUnlinkSync } from '../util/fs.js';
import { compressCommandOutput, isCacheableReadOnlyCommand } from './compress.js';
import { appendSpillHint, formatSpillHint } from './filters/ansi.js';

const SPILL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SPILL_MAX_FILES = 50;
const SMALL_RAW_BYPASS_BYTES = 6144;
const SMALL_RAW_BYPASS_LINES = 80;

export function pruneExecSpillLogs(dir, { maxAgeMs = SPILL_MAX_AGE_MS, maxFiles = SPILL_MAX_FILES, now = Date.now() } = {}) {
    let names;
    try {
        names = readdirSync(dir);
    } catch (err) {
        if (err && typeof err === 'object' && 'code' in err) return;
        throw err;
    }
    const entries = [];
    for (const name of names) {
        if (!name.startsWith('exec-') || !name.endsWith('.log')) continue;
        const full = join(dir, name);
        const st = tryStatSync(full);
        if (!st?.isFile()) continue;
        if (now - st.mtimeMs > maxAgeMs) {
            tryUnlinkSync(full);
            continue;
        }
        entries.push({ full, mtimeMs: st.mtimeMs });
    }
    if (entries.length > maxFiles) {
        entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
        const excess = entries.length - maxFiles;
        for (let i = 0; i < excess; i++) {
            tryUnlinkSync(entries[i].full);
        }
    }
}

function spillFilePath(cmd, rawOutput) {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
    const dir = join(process.env.TMPDIR || tmpdir(), `plexer-exec-logs-${uid}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
        chmodSync(dir, 0o700);
    } catch (err) {
        if (!err || typeof err !== 'object' || !('code' in err)) throw err;
    }
    const h = createHash('sha256').update(cmd).update('\0').update(rawOutput.slice(0, 4096)).update(String(rawOutput.length)).digest('hex').slice(0, 12);
    return { dir, file: join(dir, `exec-${h}.log`) };
}

function parseExecCliArgs(argv) {
    const opts = { raw: false, noCache: false, maxBytes: null, shCmd: null, b64Cmd: null, cmdArgv: [], cwd: process.cwd() };
    let i = 0;
    while (i < argv.length) {
        const a = argv[i];
        if (a === '--') {
            opts.cmdArgv = argv.slice(i + 1);
            break;
        }
        if (a === '--raw') { opts.raw = true; i++; continue; }
        if (a === '--no-cache') { opts.noCache = true; i++; continue; }
        if (a === '--max-bytes' && i + 1 < argv.length) { opts.maxBytes = Number(argv[i + 1]); i += 2; continue; }
        if (a.startsWith('--max-bytes=')) { opts.maxBytes = Number(a.slice('--max-bytes='.length)); i++; continue; }
        if (a === '--cwd' && i + 1 < argv.length) { opts.cwd = argv[i + 1]; i += 2; continue; }
        if (a === '--sh' && i + 1 < argv.length) { opts.shCmd = argv[i + 1]; i += 2; continue; }
        if (a === '--b64' && i + 1 < argv.length) { opts.b64Cmd = argv[i + 1]; i += 2; continue; }
        opts.cmdArgv = argv.slice(i);
        break;
    }
    return opts;
}

function spawnCaptured({ shString, cmdArgv, cwd, env }) {
    return new Promise((resolve) => {
        const shellBin = process.platform === 'win32' ? 'cmd.exe' : 'bash';
        const child = shString !== null
            ? spawn(shellBin, process.platform === 'win32' ? ['/d', '/s', '/c', shString] : ['-c', shString], {
                cwd,
                env,
                stdio: ['ignore', 'pipe', 'pipe'],
            })
            : spawn(cmdArgv[0], cmdArgv.slice(1), {
                cwd,
                env,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
        const chunks = [];
        const errChunks = [];
        child.stdout?.on('data', (d) => chunks.push(d));
        child.stderr?.on('data', (d) => errChunks.push(d));
        child.on('error', (err) => {
            resolve({ exitCode: 127, stdout: '', stderr: err.message });
        });
        child.on('close', (code, signal) => {
            const exitCode = typeof code === 'number' ? code : (signal ? 128 : 1);
            resolve({
                exitCode,
                stdout: Buffer.concat(chunks).toString('utf8'),
                stderr: Buffer.concat(errChunks).toString('utf8'),
            });
        });
    });
}

function combineChildOutput(stdout, stderr) {
    if (!stderr) return stdout;
    if (!stdout) return stderr;
    return `${stdout}${stdout.endsWith('\n') ? '' : '\n'}${stderr}`;
}

function writeOutLine(outWrite, text) {
    if (!text) return;
    outWrite(text.endsWith('\n') ? text : `${text}\n`);
}

async function tryReadExecCache(io, cwd, displayCmd, ttlMs, outWrite) {
    try {
        const hit = await io.cacheGet(cwd, displayCmd, ttlMs);
        if (!hit || typeof hit.text !== 'string' || typeof hit.exitCode !== 'number') return null;
        writeOutLine(outWrite, hit.text);
        return {
            exitCode: hit.exitCode,
            rawBytes: hit.rawBytes ?? hit.text.length,
            compressedBytes: Buffer.byteLength(hit.text, 'utf8'),
            cached: true,
        };
    } catch {
        return null;
    }
}

function writeExecSpillAndHint(displayCmd, combined, probe, maxBytes) {
    let spill = null;
    try {
        const target = spillFilePath(displayCmd, combined);
        writeFileSync(target.file, combined, { encoding: 'utf8', mode: 0o600 });
        try {
            chmodSync(target.file, 0o600);
        } catch (err) {
            if (!err || typeof err !== 'object' || !('code' in err)) throw err;
        }
        pruneExecSpillLogs(target.dir);
        spill = target.file;
    } catch (err) {
        if (!err || typeof err !== 'object' || !('code' in err)) throw err;
        spill = null;
    }
    if (!spill) return { text: probe.text, compressedBytes: probe.compressedBytes };
    const hint = formatSpillHint(probe.rawBytes, spill);
    const withHint = appendSpillHint(probe.text, hint, maxBytes);
    const withHintBytes = Buffer.byteLength(withHint, 'utf8');
    if (withHintBytes < probe.rawBytes) {
        return { text: withHint, compressedBytes: withHintBytes };
    }
    return { text: probe.text, compressedBytes: probe.compressedBytes };
}

async function tryWriteExecCache(io, cwd, displayCmd, payload, ttlMs) {
    if (typeof io.cacheSet !== 'function') return;
    try {
        await io.cacheSet(cwd, displayCmd, payload, ttlMs);
    } catch {
        /* non-fatal */
    }
}

export async function runExecCommand(argv, io = {}) {
    const parsed = parseExecCliArgs(argv);
    const shString = parsed.b64Cmd !== null
        ? Buffer.from(parsed.b64Cmd, 'base64').toString('utf8')
        : parsed.shCmd;
    if (shString === null && parsed.cmdArgv.length === 0) {
        (io.err ?? ((s) => process.stderr.write(s)))('Usage: plexer exec [--raw] [--no-cache] [--max-bytes N] [--b64 <b64> | --sh <cmd> | -- <cmd...>]\n');
        return { exitCode: 2, rawBytes: 0, compressedBytes: 0, cached: false };
    }

    const displayCmd = shString !== null ? shString : parsed.cmdArgv.join(' ');
    const cfg = loadMiddlewareConfig(parsed.cwd);
    const maxBytes = Number.isFinite(parsed.maxBytes) && parsed.maxBytes > 0 ? parsed.maxBytes : cfg.execMaxBytes;
    const rawMode = parsed.raw || !cfg.execCompress;
    const cacheAllowed = !parsed.noCache && !rawMode && cfg.execCache && isCacheableReadOnlyCommand(displayCmd) && typeof io.cacheGet === 'function';
    const outWrite = io.out ?? ((s) => process.stdout.write(s));
    const errWrite = io.err ?? ((s) => process.stderr.write(s));

    if (cacheAllowed) {
        const cached = await tryReadExecCache(io, parsed.cwd, displayCmd, cfg.execCacheTtlMs, outWrite);
        if (cached) return cached;
    }

    const { exitCode, stdout, stderr } = await spawnCaptured({
        shString,
        cmdArgv: parsed.cmdArgv,
        cwd: parsed.cwd,
        env: process.env,
    });

    if (rawMode) {
        if (stdout) outWrite(stdout);
        if (stderr) errWrite(stderr);
        const bytes = Buffer.byteLength(stdout, 'utf8') + Buffer.byteLength(stderr, 'utf8');
        return { exitCode, rawBytes: bytes, compressedBytes: bytes, cached: false };
    }

    const combined = combineChildOutput(stdout, stderr);
    if (!combined) {
        return { exitCode, rawBytes: 0, compressedBytes: 0, cached: false };
    }

    const rawBytes = Buffer.byteLength(combined, 'utf8');
    const rawLines = combined.split('\n').length - (combined.endsWith('\n') ? 1 : 0);
    const bypassBytes = Number.isFinite(parsed.maxBytes) && parsed.maxBytes > 0
        ? Math.min(SMALL_RAW_BYPASS_BYTES, parsed.maxBytes)
        : SMALL_RAW_BYPASS_BYTES;
    if (rawBytes <= bypassBytes && rawLines <= SMALL_RAW_BYPASS_LINES) {
        writeOutLine(outWrite, combined);
        if (cacheAllowed) {
            await tryWriteExecCache(io, parsed.cwd, displayCmd, { exitCode, text: combined, rawBytes }, cfg.execCacheTtlMs);
        }
        return { exitCode, rawBytes, compressedBytes: rawBytes, cached: false, bypassed: true };
    }

    const probe = compressCommandOutput(displayCmd, combined, { exitCode, maxBytes });
    const shouldSpill = probe.truncated && probe.compressedBytes < probe.rawBytes;
    const finalized = shouldSpill
        ? writeExecSpillAndHint(displayCmd, combined, probe, maxBytes)
        : { text: probe.text, compressedBytes: probe.compressedBytes };

    writeOutLine(outWrite, finalized.text);
    if (cacheAllowed) {
        await tryWriteExecCache(io, parsed.cwd, displayCmd, { exitCode, text: finalized.text, rawBytes: probe.rawBytes }, cfg.execCacheTtlMs);
    }

    return { exitCode, rawBytes: probe.rawBytes, compressedBytes: finalized.compressedBytes, cached: false, kind: probe.kind };
}
