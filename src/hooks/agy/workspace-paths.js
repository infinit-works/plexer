import { existsSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { findRepoRoot, hasPlexerIndex, isBoundaryDir } from "../../graph/root.js";
import { readWorkspaceMeta } from "../../context/workspace-path.js";
import { tryRealpath } from "../../util/fs.js";
import { fileUriToPath } from "../../util/paths.js";

const tryRealpathNorm = (p) => {
    const c = typeof p === "string" && p.trim() ? fileUriToPath(p.trim()) : "";
    return c ? tryRealpath(c).replace(/\\/g, "/") : "";
};

export function findNearestRepoAncestor(rawPath, { fallbackToStartDir = false } = {}) {
    const candidate = typeof rawPath === "string" && rawPath.trim() ? fileUriToPath(rawPath.trim()) : "";
    if (!candidate) return null;
    const resolved = resolve(candidate);
    let startDir = dirname(resolved);
    try {
        if (statSync(resolved).isDirectory()) startDir = resolved;
    } catch {
        /* file or missing */
    }
    return findRepoRoot(startDir)?.root ?? (fallbackToStartDir && !isBoundaryDir(startDir) ? startDir : null);
}

export function expandWorkspaceMetaChildren(dir) {
    if (!dir) return [];
    const meta = readWorkspaceMeta(dir);
    if (!meta || !Array.isArray(meta.children) || meta.children.length === 0) return [];
    const expanded = [];
    for (const child of meta.children) {
        const abs = resolve(dir, child);
        if (existsSync(abs)) expanded.push(abs);
    }
    return expanded;
}

export function resolveAgyWorkspaceDirs(input, _sessionState = null, opts = {}) {
    const out = [],
        seen = new Set();
    const pushDir = (candidate) => {
        const key = candidate ? tryRealpathNorm(candidate) : "";
        if (key && !seen.has(key)) {
            seen.add(key);
            out.push(candidate);
        }
    };
    const pushWithWorkspace = (dir) => {
        const children = expandWorkspaceMetaChildren(dir);
        if (children.length > 0) {
            for (const c of children) pushDir(c);
            return;
        }
        pushDir(dir);
    };
    for (const raw of Array.isArray(input?.workspacePaths) ? input.workspacePaths : []) {
        if (typeof raw !== "string" || !raw.trim()) continue;
        const resolvedRaw = resolve(fileUriToPath(raw.trim()));
        if (expandWorkspaceMetaChildren(resolvedRaw).length > 0) {
            pushWithWorkspace(resolvedRaw);
            continue;
        }
        const repoDir = findNearestRepoAncestor(raw, { fallbackToStartDir: true });
        if (repoDir) pushWithWorkspace(repoDir);
    }
    if (!out.length && opts.fallbackDir) pushWithWorkspace(resolve(opts.fallbackDir));
    return out;
}

export function pickRepoForTargetPath(targetPath, workspaceDirs = [], fallbackDir = null) {
    if (typeof targetPath !== "string" || !targetPath) return fallbackDir;
    const candidates = [tryRealpathNorm(targetPath), resolve(targetPath).replace(/\\/g, "/")];
    let bestDir = null,
        bestLen = -1;
    for (const dir of Array.isArray(workspaceDirs) ? workspaceDirs : []) {
        if (!dir) continue;
        for (const base of [
            tryRealpathNorm(dir).replace(/\/+$/, ""),
            resolve(dir).replace(/\\/g, "/").replace(/\/+$/, ""),
        ]) {
            if (!base) continue;
            for (const c of candidates)
                if ((c === base || c.startsWith(`${base}/`)) && base.length > bestLen) {
                    bestLen = base.length;
                    bestDir = dir;
                }
        }
    }
    if (bestDir) return bestDir;
    if (isAbsolute(targetPath)) {
        const nearest = findNearestRepoAncestor(targetPath, { fallbackToStartDir: true });
        if (nearest && hasPlexerIndex(nearest)) return nearest;
    }
    return fallbackDir;
}

export function buildUniqueRepoLabels(dirs) {
    const counts = new Map();
    for (const d of dirs) {
        const b = basename(d) || "repo";
        counts.set(b, (counts.get(b) || 0) + 1);
    }
    return dirs.map((d) => {
        const b = basename(d) || "repo";
        if ((counts.get(b) || 0) <= 1) return b;
        const parent = basename(dirname(d));
        return parent ? `${parent}/${b}` : b;
    });
}
