/**
 * Scope discovery — finds sub-project boundaries inside a repo for per-scope ranking.
 */
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { shouldSkipDir, tryReadFileSync, walkDir } from "../util/fs.js";
import { relPosix, stripTrailingSlashes, toPosixPath } from "../util/paths.js";
import { readJson } from "../util/state.js";
import { parsePnpmPackagesList, parseTomlArrayFromSection } from "./manifest-mounts.js";
import { readWalkConfig } from "./walk-config.js";

const MARKERS = [
    "package.json",
    "go.mod",
    "pyproject.toml",
    "setup.py",
    "Cargo.toml",
    "composer.json",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
];
const CANONICAL_ROOT = [{ prefix: "", label: "", markers: [] }];

function collectDirs(root, repoFiles) {
    const out = new Set([""]);
    for (const abs of repoFiles) {
        const parts = relPosix(root, abs).split("/");
        parts.pop();
        for (let i = 1; i <= parts.length; i++) out.add(parts.slice(0, i).join("/"));
    }
    return [...out];
}

function parseCargoWorkspaceGlobs(text) {
    const members = parseTomlArrayFromSection(text, "workspace", "members");
    const excludes = parseTomlArrayFromSection(text, "workspace", "exclude").map((e) =>
        e.startsWith("!") ? e : `!${e}`,
    );
    const globs = [...members, ...excludes];
    return globs.length ? globs : null;
}

function readJsWorkspaceGlobs(root) {
    const pnpmRaw = tryReadFileSync(join(root, "pnpm-workspace.yaml"), "utf8");
    const pnpmGlobs = pnpmRaw !== null ? parsePnpmPackagesList(pnpmRaw) : null;
    if (pnpmGlobs) return pnpmGlobs;
    const ws = readJson(join(root, "package.json"))?.workspaces;
    return Array.isArray(ws) ? ws : Array.isArray(ws?.packages) ? ws.packages : null;
}

function normalizeGlobPattern(raw) {
    let norm = toPosixPath(String(raw ?? "").trim());
    while (norm.startsWith("./")) norm = norm.slice(2);
    norm = stripTrailingSlashes(norm);
    return norm === "." ? "" : norm;
}

function expandBraces(pattern) {
    const open = pattern.indexOf("{");
    if (open < 0) return [pattern];
    let depth = 0,
        close = -1;
    for (let i = open; i < pattern.length; i++) {
        if (pattern[i] === "{") depth++;
        else if (pattern[i] === "}") {
            depth--;
            if (depth === 0) {
                close = i;
                break;
            }
        }
    }
    if (close < 0) return [pattern];
    const parts = [];
    let start = open + 1,
        innerDepth = 0;
    for (let i = open + 1; i < close; i++) {
        if (pattern[i] === "{") innerDepth++;
        else if (pattern[i] === "}") innerDepth--;
        else if (pattern[i] === "," && innerDepth === 0) {
            parts.push(pattern.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(pattern.slice(start, close));
    const prefix = pattern.slice(0, open),
        suffix = pattern.slice(close + 1);
    const out = [];
    for (const part of parts) {
        for (const expanded of expandBraces(prefix + part + suffix)) {
            out.push(expanded);
            if (out.length >= 64) return out;
        }
    }
    return out;
}

function matchGlobSegment(pat, text) {
    let pi = 0,
        ti = 0,
        starPi = -1,
        starTi = 0;
    while (ti < text.length) {
        if (pi < pat.length && (pat[pi] === "?" || pat[pi] === text[ti])) {
            pi++;
            ti++;
        } else if (pi < pat.length && pat[pi] === "*") {
            starPi = pi++;
            starTi = ti;
        } else if (starPi >= 0) {
            pi = starPi + 1;
            ti = ++starTi;
        } else return false;
    }
    while (pi < pat.length && pat[pi] === "*") pi++;
    return pi === pat.length;
}

function matchGlobPath(patSegs, dirSegs) {
    const pLen = patSegs.length,
        dLen = dirSegs.length;
    const prev = new Uint8Array(dLen + 1);
    prev[0] = 1;
    for (let pi = 0; pi < pLen; pi++) {
        const pat = patSegs[pi];
        const next = new Uint8Array(dLen + 1);
        if (pat === "**") {
            let seen = 0;
            for (let di = 0; di <= dLen; di++) {
                if (prev[di]) seen = 1;
                next[di] = seen;
            }
        } else {
            for (let di = 1; di <= dLen; di++) {
                if (prev[di - 1] && matchGlobSegment(pat, dirSegs[di - 1])) next[di] = 1;
            }
        }
        prev.set(next);
    }
    return prev[dLen] === 1;
}

function collapseDoubleStars(segs) {
    const out = [];
    for (const s of segs) {
        if (s === "**" && out[out.length - 1] === "**") continue;
        out.push(s);
    }
    return out;
}

function resolveGlob(dirs, pattern) {
    const norm = normalizeGlobPattern(pattern);
    if (!norm) return dirs.includes("") ? [""] : [];
    const expanded = expandBraces(norm)
        .map(normalizeGlobPattern)
        .filter((p) => p !== undefined);
    const out = new Set();
    for (const pat of expanded) {
        if (!pat) {
            if (dirs.includes("")) out.add("");
            continue;
        }
        if (!pat.includes("*") && !pat.includes("?")) {
            if (dirs.includes(pat)) out.add(pat);
            continue;
        }
        const patSegs = collapseDoubleStars(pat.split("/").filter(Boolean));
        if (
            pat === "**" ||
            pat === "*" ||
            (patSegs.length >= 2 &&
                patSegs[patSegs.length - 1] === "**" &&
                patSegs.slice(0, -1).every((s) => !s.includes("*") && !s.includes("?")))
        ) {
            const base = patSegs.slice(0, -1).join("/");
            for (const dir of dirs) {
                if (!dir) continue;
                if (pat === "*") {
                    if (!dir.includes("/")) out.add(dir);
                } else if (base === "" || dir.startsWith(`${base}/`)) out.add(dir);
            }
            continue;
        }
        for (const d of dirs) {
            if (!d) continue;
            if (matchGlobPath(patSegs, d.split("/"))) out.add(d);
        }
    }
    return [...out];
}

function applyWorkspaceGlobs(dirs, globs) {
    const matches = new Set();
    const excluded = new Set();
    for (const raw of globs ?? []) {
        const pattern = String(raw).trim();
        if (!pattern) continue;
        if (!pattern.startsWith("!")) {
            for (const dir of resolveGlob(dirs, pattern)) {
                matches.add(dir);
                excluded.delete(dir);
            }
            continue;
        }
        const neg = pattern.slice(1).trim();
        for (const dir of resolveGlob(dirs, neg)) {
            matches.delete(dir);
            excluded.add(dir);
        }
        const cleanNeg = normalizeGlobPattern(neg).replace(/\/\*\*?$/, "");
        if (!cleanNeg || cleanNeg.includes("*") || cleanNeg.includes("?") || cleanNeg.includes("{")) continue;
        for (const d of dirs) {
            if (d === cleanNeg || d.startsWith(`${cleanNeg}/`)) {
                matches.delete(d);
                excluded.add(d);
            }
        }
    }
    return { matches, excluded };
}

function collectMarkerMap(absRoot, dirs, repoFiles) {
    const filesByDir = new Map();
    if (Array.isArray(repoFiles)) {
        for (const abs of repoFiles) {
            const rel = toPosixPath(relPosix(absRoot, abs));
            const slash = rel.lastIndexOf("/");
            const relDir = slash === -1 ? "" : rel.slice(0, slash);
            let set = filesByDir.get(relDir);
            if (!set) filesByDir.set(relDir, (set = new Set()));
            set.add(slash === -1 ? rel : rel.slice(slash + 1));
        }
    }
    const markerMap = new Map();
    for (const dir of dirs) {
        const dirFiles = filesByDir.get(dir);
        const found = dirFiles
            ? MARKERS.filter((m) => dirFiles.has(m))
            : !Array.isArray(repoFiles) || (dir === "" && filesByDir.size > 0)
              ? MARKERS.filter((m) => existsSync(join(absRoot, dir, m)))
              : [];
        if (found.length) markerMap.set(dir, found);
    }
    return markerMap;
}

function collectScopeCandidates(absRoot, dirs, repoFiles = null) {
    const markerMap = collectMarkerMap(absRoot, dirs, repoFiles);
    const jsGlobs = readJsWorkspaceGlobs(absRoot);
    const jsWs = applyWorkspaceGlobs(dirs, jsGlobs);
    const cargoRaw = tryReadFileSync(join(absRoot, "Cargo.toml"), "utf8");
    const cargoWs = applyWorkspaceGlobs(dirs, cargoRaw === null ? null : parseCargoWorkspaceGlobs(cargoRaw));
    const workspaceMatches = new Set([...jsWs.matches, ...cargoWs.matches]);
    const candidates = new Map();
    for (const [dir, rawMarkers] of markerMap) {
        const isWorkspace = workspaceMatches.has(dir);
        let markers =
            dir !== "" && jsGlobs && !jsWs.matches.has(dir)
                ? rawMarkers.filter((m) => m !== "package.json")
                : rawMarkers;
        if (cargoWs.excluded.has(dir)) markers = markers.filter((m) => m !== "Cargo.toml");
        if (!markers.length || (dir !== "" && dir.split("/").length > 2 && !isWorkspace)) continue;
        candidates.set(dir, { markers, isWorkspace });
    }
    for (const dir of workspaceMatches) {
        if (!candidates.has(dir)) candidates.set(dir, { markers: [], isWorkspace: true });
    }
    return candidates;
}

function findNearestAncestor(prefix, map) {
    const segs = prefix.split("/");
    for (let i = segs.length - 1; i >= 1; i--) {
        const ancestor = segs.slice(0, i).join("/");
        if (map.has(ancestor)) return ancestor;
    }
    return null;
}

function collapseNestedScopeCandidates(candidates) {
    // Pass A: workspace override drops non-workspace ancestor (only when child has a manifest marker).
    const frozen = new Map(candidates);
    for (const [prefix, entry] of frozen) {
        if (!entry.isWorkspace || !entry.markers.length) continue;
        const ancestor = findNearestAncestor(prefix, frozen);
        if (ancestor && !frozen.get(ancestor).isWorkspace) candidates.delete(ancestor);
    }
    // Pass B: plain nesting collapse against post-A snapshot.
    const postA = new Map(candidates);
    for (const [prefix, entry] of postA) {
        const ancestor = prefix ? findNearestAncestor(prefix, postA) : null;
        if (ancestor && (!entry.isWorkspace || postA.get(ancestor).isWorkspace)) candidates.delete(prefix);
    }
}

export function discoverScopes(root, repoFiles, contextDir) {
    if (repoFiles && !Array.isArray(repoFiles) && typeof repoFiles === "object") {
        contextDir = repoFiles.contextDir;
        repoFiles = repoFiles.repoFiles;
    }
    const absRoot = resolve(root);
    if (!repoFiles) {
        const walkCfg = readWalkConfig(absRoot, contextDir);
        repoFiles = walkDir(root, walkCfg.includeDirs, {
            followSubmodules: walkCfg.followSubmodules,
            followNestedRepos: walkCfg.followNestedRepos,
        });
    }
    const candidates = collectScopeCandidates(absRoot, collectDirs(absRoot, repoFiles), repoFiles);
    collapseNestedScopeCandidates(candidates);
    const survivors = [...candidates.entries()].map(([prefix, c]) => ({ prefix, label: prefix, markers: c.markers }));
    if (!survivors.length) return CANONICAL_ROOT;
    if (survivors.length === 1 && survivors[0].prefix === "")
        return [{ prefix: "", label: "", markers: survivors[0].markers }];
    return survivors.sort((a, b) => b.prefix.length - a.prefix.length || a.prefix.localeCompare(b.prefix));
}

export function discoverWorkspaceChildren(root, contextDir) {
    if (contextDir && typeof contextDir === "object") contextDir = contextDir.contextDir;
    const absRoot = resolve(root);
    const { includeDirs: includes } = readWalkConfig(absRoot, contextDir);
    let entries = [];
    try {
        entries = readdirSync(absRoot, { withFileTypes: true });
    } catch (err) {
        if (!(err && typeof err === "object" && "code" in err)) throw err;
    }
    return entries
        .filter(
            (e) =>
                e.isDirectory() &&
                !shouldSkipDir(absRoot, e.name, includes) &&
                existsSync(join(absRoot, e.name, ".git")),
        )
        .map((e) => e.name);
}
