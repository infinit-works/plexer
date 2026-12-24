#!/usr/bin/env node
/**
 * Build and index all 9 v3 benchmark repositories (3 procedural + 6 obfuscated OSS)
 * into `/tmp/plexer-v3-base/{clean,indexed}/<repo>`.
 */

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildAllProceduralRepos, PROCEDURAL_REPOS } from "./gen/procedural.js";
import { buildAllObfuscatedRepos, OBFUSCATION_SPECS } from "./obfuscate.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PLEXER_ROOT = resolve(__dirname, "..", "..");
export const PLEXER_BIN = join(PLEXER_ROOT, "bin", "plexer.js");
export const V3_BASE_DIR = process.env.PLEXER_V3_BASE_DIR || "/var/tmp/plexer-v3-base";

export const V3_REPOS = [
    ...Object.keys(PROCEDURAL_REPOS),
    ...Object.keys(OBFUSCATION_SPECS),
];

/** Copies an indexed repository. Node's `cpSync` rounds mtimes to milliseconds, which makes every file look edited. */
export function copyRepoExact(from, to) {
    if (process.platform === "win32") cpSync(from, to, { recursive: true, preserveTimestamps: true });
    else execFileSync("cp", ["-a", from, to]);
}

export function ensureV3Bases({ force = false, only = null } = {}) {
    const cleanRoot = join(V3_BASE_DIR, "clean");
    const indexedRoot = join(V3_BASE_DIR, "indexed");
    mkdirSync(cleanRoot, { recursive: true });
    mkdirSync(indexedRoot, { recursive: true });

    const targets = only ? [only] : V3_REPOS;
    const needProc = targets.some((r) => PROCEDURAL_REPOS[r] && (force || !existsSync(join(cleanRoot, r, ".git"))));
    const needObf = targets.some((r) => OBFUSCATION_SPECS[r] && (force || !existsSync(join(cleanRoot, r, ".git"))));

    const stats = {};
    if (needProc) {
        const res = buildAllProceduralRepos(cleanRoot);
        for (const item of res) stats[item.repo] = { kind: "procedural", fileCount: item.fileCount };
    }
    if (needObf) {
        const res = buildAllObfuscatedRepos(cleanRoot);
        for (const item of res) stats[item.repo] = { kind: "obfuscated", fileCount: item.totalFiles, rewrittenFiles: item.rewrittenFiles };
    }

    const indexStats = [];
    for (const repo of targets) {
        const cleanDir = join(cleanRoot, repo);
        const indexedDir = join(indexedRoot, repo);
        if (!existsSync(cleanDir)) {
            throw new Error(`Missing clean base for ${repo} at ${cleanDir}`);
        }
        const graphDb = join(indexedDir, "plexer", ".cache", "index.sqlite");
        if (force || !existsSync(graphDb)) {
            rmSync(indexedDir, { recursive: true, force: true });
            cpSync(cleanDir, indexedDir, { recursive: true });
            const t0 = Date.now();
            execFileSync(process.execPath, [PLEXER_BIN, "build"], {
                cwd: indexedDir,
                stdio: "pipe",
                env: { ...process.env, PLEXER_NO_DAEMON: "1", TMPDIR: "/var/tmp" },
            });
            const buildMs = Date.now() - t0;
            indexStats.push({
                repo,
                kind: PROCEDURAL_REPOS[repo] ? "procedural" : "obfuscated",
                ...(stats[repo] || {}),
                buildMs,
            });
        } else {
            indexStats.push({
                repo,
                kind: PROCEDURAL_REPOS[repo] ? "procedural" : "obfuscated",
                cached: true,
            });
        }
    }

    if (!only) {
        writeFileSync(join(V3_BASE_DIR, "index-stats.json"), `${JSON.stringify(indexStats, null, 2)}\n`, "utf8");
    }
    return { cleanRoot, indexedRoot, indexStats };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
    const force = process.argv.includes("--force");
    const onlyArg = process.argv.find((a) => a.startsWith("--only="))?.split("=")[1] || null;
    const res = ensureV3Bases({ force, only: onlyArg });
    console.log("v3 benchmark bases ready:", JSON.stringify(res.indexStats, null, 2));
}
