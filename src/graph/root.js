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
    if (dirname(resolved) === resolved || resolved === resolve(homedir()) || resolved === resolve(tmpdir())) return true;
    // A host can override TMPDIR for one session. The system temp root is
    // still shared by unrelated projects.
    if (resolved === "/tmp" || resolved === "/var/tmp" || resolved === "/private/tmp") return true;
    const path = resolved.replace(/\\/g, "/");
    if (process.platform === "win32" && /\/(?:windows|appdata\/local)\/temp$/i.test(path)) return true;
    return /\/(?:\.(?:gemini|agents|claude|codex)(?!\/worktrees\/))(?:\/|$)/.test(path);
}

function hasAncestorRepoOrIndex(dir) {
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

export function findRepoRoot(from, { includeLegacyIndex = false } = {}) {
    const dirs = [];
    let indexed = null;
    for (let dir = resolve(from); !isBoundaryDir(dir); dir = dirname(dir)) {
        const levels = dirs.length;
        if (existsSync(join(dir, ".git"))) return { root: dir, levels };
        if (hasPlexerIndex(dir) || (includeLegacyIndex && existsSync(join(dir, "plexer", "INDEX.md")))) {
            indexed = { root: dir, levels };
        }
        dirs.push(dir);
    }
    if (indexed) return indexed;
    const levels = dirs.findIndex((dir) => REPO_ROOT_MARKERS.some((m) => existsSync(join(dir, m))) || hasRojoProjectMarker(dir));
    return levels < 0 ? null : { root: dirs[levels], levels };
}

export function nearestPlexerRoot(start, override) {
    const from = resolve(start);
    if (override) return { root: from, levels: 0 };
    return findRepoRoot(from) ?? { root: from, levels: 0 };
}
