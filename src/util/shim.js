import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    accessSync,
    chmodSync,
    constants,
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_PKG_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

let shimTmpSeq = 0;

function resolveShimCacheDir(opts = {}) {
    if (opts.xdgCacheHome) return join(opts.xdgCacheHome, "plexer", "bin");
    if (opts.home) return join(opts.home, ".cache", "plexer", "bin");
    const env = opts.env ?? process.env;
    if (env?.XDG_CACHE_HOME) return join(env.XDG_CACHE_HOME, "plexer", "bin");
    if (env?.HOME) return join(env.HOME, ".cache", "plexer", "bin");
    return join(homedir(), ".cache", "plexer", "bin");
}

function escapeC99StringLiteral(str) {
    let out = '"';
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        if (code === 0x5c) out += "\\\\";
        else if (code === 0x22) out += '\\"';
        else if (code < 0x20 || code === 0x7f) out += `\\${code.toString(8).padStart(3, "0")}`;
        else out += str[i];
    }
    return `${out}"`;
}

export function resolveShimPath(opts = {}) {
    return opts.outPath ? resolve(opts.outPath) : join(resolveShimCacheDir(opts), "plexer-shim");
}

function shimSourcePath(pkgRoot = DEFAULT_PKG_ROOT) {
    return join(resolve(pkgRoot), "src", "native", "plexer-shim.c");
}

export function computeShimHash(pkgRoot = DEFAULT_PKG_ROOT) {
    const resolvedRoot = resolve(pkgRoot);
    const src = readFileSync(shimSourcePath(resolvedRoot));
    return createHash("sha256").update(src).update("\0").update(resolvedRoot).digest("hex");
}

export function detectCompiler(env = process.env) {
    const candidates = [];
    if (env?.PLEXER_CC && env.PLEXER_CC.trim()) candidates.push(env.PLEXER_CC.trim());
    for (const cc of ["cc", "clang", "gcc"]) {
        if (!candidates.includes(cc)) candidates.push(cc);
    }
    for (const cc of candidates) {
        const res = spawnSync(cc, ["--version"], { stdio: "ignore", timeout: 3000, env });
        if (!res.error && res.status === 0) return cc;
    }
    return null;
}

export function isShimFresh(opts = {}) {
    const pkgRoot = resolve(opts.pkgRoot ?? DEFAULT_PKG_ROOT);
    const shimPath = resolveShimPath(opts);
    try {
        accessSync(shimPath, constants.X_OK);
        const recorded = readFileSync(`${shimPath}.sha256`, "utf8").trim();
        return recorded.length > 0 && recorded === computeShimHash(pkgRoot);
    } catch {
        return false;
    }
}

function tryUnlink(p) {
    try {
        unlinkSync(p);
    } catch {
        /* ignore */
    }
}

export function buildNativeShim(opts = {}) {
    const pkgRoot = resolve(opts.pkgRoot ?? DEFAULT_PKG_ROOT);
    const shimPath = resolveShimPath(opts);
    const platform = opts.platform ?? process.platform;

    if (platform === "win32") {
        return { ok: false, skipped: true, reason: "unsupported platform: win32", path: shimPath };
    }

    const srcFile = shimSourcePath(pkgRoot);
    if (!existsSync(srcFile)) {
        return { ok: false, skipped: true, reason: `missing shim source: ${srcFile}`, path: shimPath };
    }

    const hash = computeShimHash(pkgRoot);
    if (!opts.force && isShimFresh({ ...opts, pkgRoot, outPath: shimPath })) {
        return { ok: true, built: false, fresh: true, path: shimPath, hash };
    }

    const env = opts.env ?? process.env;
    const compiler = opts.cc || detectCompiler(env);
    if (!compiler) {
        return {
            ok: false,
            skipped: true,
            reason: "no C compiler found (tried PLEXER_CC, cc, clang, gcc)",
            path: shimPath,
        };
    }

    const outDir = dirname(shimPath);
    mkdirSync(outDir, { recursive: true });
    const suffix = `${process.pid}.${Date.now()}.${++shimTmpSeq}`;
    const tmpBin = `${shimPath}.tmp.${suffix}`;
    const tmpSha = `${shimPath}.sha256.tmp.${suffix}`;

    const args = [
        "-O2",
        "-std=c99",
        "-Wall",
        "-Wextra",
        "-Werror",
        `-DPLEXER_PKG_ROOT=${escapeC99StringLiteral(pkgRoot)}`,
        `-DPLEXER_CLIENT_HASH="${hash}"`,
        "-o",
        tmpBin,
        srcFile,
    ];

    const res = spawnSync(compiler, args, { encoding: "utf8", timeout: 30_000, env });
    if (res.error || res.status !== 0) {
        tryUnlink(tmpBin);
        const reason = (res.stderr || res.error?.message || `compiler exited with code ${res.status}`).trim();
        return { ok: false, skipped: false, reason, compiler, path: shimPath };
    }

    try {
        chmodSync(tmpBin, 0o755);
        renameSync(tmpBin, shimPath);
        writeFileSync(tmpSha, `${hash}\n`, "utf8");
        renameSync(tmpSha, `${shimPath}.sha256`);
    } catch (err) {
        tryUnlink(tmpBin);
        tryUnlink(tmpSha);
        return {
            ok: false,
            skipped: false,
            reason: err?.message || "failed to install shim binary",
            compiler,
            path: shimPath,
        };
    }

    return { ok: true, built: true, fresh: false, compiler, path: shimPath, hash };
}

export function ensureNativeShim(opts = {}) {
    try {
        return buildNativeShim(opts);
    } catch (err) {
        return { ok: false, skipped: true, reason: err?.message || "shim build failed" };
    }
}
