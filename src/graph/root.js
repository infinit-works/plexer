import { existsSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { contextDirFor, wiringPath } from "../context/node-file.js";
import { sqliteHasGraph } from "../storage/sqlite-store.js";
import { workspacePath } from "../context/workspace-path.js";

const REPO_ROOT_MARKERS = [
    ".git", "sert.toml", "default.project.json", "rokit.toml", "wally.toml",
    "package.json", "Cargo.toml", "pyproject.toml", "go.mod", "requirements.txt",
];

export function hasPlexerIndex(dir) {
    const ctxDir = contextDirFor(dir);
    return sqliteHasGraph(ctxDir) || existsSync(wiringPath(ctxDir)) || existsSync(workspacePath(dir));
}

export function isBoundaryDir(resolved) {
    return resolved === "/" || resolved === resolve(homedir()) || resolved === resolve(tmpdir()) ||
        /\/(?:\.gemini|\.agents|\.claude|\.codex)(?:\/|$)/.test(resolved.replace(/\\/g, "/"));
}

export function hasAncestorRepoOrIndex(dir) {
    let prev = resolve(dir), cur = dirname(prev);
    while (cur !== prev && !isBoundaryDir(cur)) {
        if (existsSync(join(cur, ".git")) || hasPlexerIndex(cur)) return true;
        prev = cur;
        cur = dirname(cur);
    }
    return false;
}

function hasRojoProjectMarker(resolved) {
    try {
        return readdirSync(resolved).some((name) => name.endsWith(".project.json"));
    } catch {
        return false;
    }
}

export function isAutoBuildableRepo(dir) {
    if (!dir || typeof dir !== "string") return false;
    const resolved = resolve(dir);
    if (isBoundaryDir(resolved)) return false;
    if (existsSync(join(resolved, ".git"))) return true;
    if (hasAncestorRepoOrIndex(resolved)) return false;
    return REPO_ROOT_MARKERS.some((m) => existsSync(join(resolved, m))) || hasRojoProjectMarker(resolved);
}

function findAncestorRoot(from, predicate) {
    let dir = from;
    for (let levels = 0;; levels++) {
        if (predicate(dir)) return { root: dir, levels };
        const up = dirname(dir);
        if (up === dir) return null;
        dir = up;
    }
}

export function nearestPlexerRoot(start, override) {
    const from = resolve(start);
    if (override) return { root: from, levels: 0 };
    return findAncestorRoot(from, (d) => hasPlexerIndex(d) && (existsSync(join(d, ".git")) || !hasAncestorRepoOrIndex(d)))
        ?? findAncestorRoot(from, isAutoBuildableRepo)
        ?? { root: from, levels: 0 };
}
