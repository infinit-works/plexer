import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, posix, resolve } from "node:path";
import { isWithinRoot } from "../../util/fs.js";
import { parseJsonc } from "../../util/jsonc.js";
import { compareUtf16, relPosix } from "../../util/paths.js";
import { isInitLuau } from "./ast-utils.js";

const WALLY_FOLDERS = [
    ["dependencies", "Packages"],
    ["server-dependencies", "ServerPackages"],
    ["dev-dependencies", "DevPackages"],
];
const PESDE_ROOTS = ["roblox_packages", "luau_packages", "roblox_server_packages", "pesde", "Packages"];
const PESDE_SECTIONS = ["dependencies", "dev_dependencies", "peer_dependencies"];
const MAX_ROJO_DEPTH = 16;

function readLuauConfigJson(absPath, rootDir = null) {
    if (rootDir && !isWithinRoot(absPath, rootDir, { allowEqual: false })) return null;
    if (!existsSync(absPath)) return null;
    let raw;
    try {
        raw = readFileSync(absPath, "utf8");
    } catch (err) {
        if (err?.code === "ENOENT" || err?.code === "ENOTDIR" || err?.code === "EISDIR") return null;
        throw err;
    }
    try {
        return parseJsonc(raw);
    } catch {
        return null;
    }
}

function candidateRoots(extraRoot) {
    if (!extraRoot || typeof extraRoot !== "string") {
        throw new TypeError("Luau config loader requires an explicit root directory");
    }
    return [extraRoot];
}

function stripTomlComment(rawLine) {
    let quote = null;
    for (let i = 0; i < rawLine.length; i++) {
        const ch = rawLine[i];
        if (quote) {
            if (quote === '"' && ch === "\\") {
                i++;
                continue;
            }
            if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
        } else if (ch === "#") {
            return rawLine.slice(0, i);
        }
    }
    return rawLine;
}

function parseSimpleTomlSections(text) {
    const sections = new Map();
    let cur = "";
    for (const rawLine of text.split(/\r?\n/)) {
        const line = stripTomlComment(rawLine).trim();
        if (!line) continue;
        const sec = line.match(/^\[\[?([^\]]+?)\]\]?$/);
        if (sec) {
            cur = sec[1].trim();
            continue;
        }
        const kv = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
        if (!kv) continue;
        let map = sections.get(cur);
        if (!map) sections.set(cur, (map = new Map()));
        map.set(kv[1], kv[2].trim());
    }
    return sections;
}

const isSafeRelTarget = (rel) =>
    Boolean(rel && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !rel.startsWith("/"));

const addNormalizedAlias = (aliases, key, relTarget, rootDir = null) => {
    const k = String(key).replace(/^@/, ""),
        norm = posix.normalize(relTarget).replace(/^\.\//, "");
    if (!k || !norm || !isSafeRelTarget(norm)) return;
    if (rootDir && !isWithinRoot(join(rootDir, norm), rootDir, { allowEqual: true })) return;
    if (!aliases.has(k)) aliases.set(k, norm);
};

function findWallyIndexTarget(rootDir, base, pkgFolder, spec, cache) {
    const baseSpec = spec.split("@")[0].replace(/\//g, "_"),
        prefix = base ? `${base}/${pkgFolder}/_Index` : `${pkgFolder}/_Index`;
    const idxDir = join(rootDir, prefix);
    if (!isWithinRoot(idxDir, rootDir, { allowEqual: true })) return null;
    let entries = cache.get(idxDir);
    if (!entries) {
        entries = [];
        if (existsSync(idxDir)) {
            try {
                entries = readdirSync(idxDir, { withFileTypes: true })
                    .filter((e) => e.isDirectory())
                    .map((e) => e.name)
                    .sort(compareUtf16);
            } catch {
                /* ignore */
            }
        }
        cache.set(idxDir, entries);
    }
    const pkgName = spec.split("@")[0].split("/").pop();
    if (!pkgName || pkgName === "." || pkgName === "..") return null;
    for (const name of entries) {
        if (!name.startsWith(`${baseSpec}@`) && name !== baseSpec) continue;
        for (const sub of [`${prefix}/${name}/${pkgName}/src`, `${prefix}/${name}/${pkgName}`, `${prefix}/${name}`]) {
            const normSub = posix.normalize(sub).replace(/^\.\//, "");
            if (!isSafeRelTarget(normSub)) continue;
            const absSub = join(rootDir, normSub);
            if (isWithinRoot(absSub, rootDir, { allowEqual: true }) && existsSync(absSub)) return normSub;
        }
    }
    return null;
}

function recordOwnPackageName(mounts, rawName) {
    if (!mounts || !rawName) return;
    const cleaned = String(rawName)
        .replace(/^["']|["']$/g, "")
        .trim();
    const leaf = cleaned.includes("/") ? cleaned.split("/").pop() : cleaned;
    if (leaf) (mounts.projectNames ??= new Set()).add(leaf.toLowerCase());
}

function loadWallyManifest(rootDir, base, secs, aliases, mounts, wallyCache) {
    recordOwnPackageName(mounts, secs.get("package")?.get("name"));
    for (const [secName, pkgFolder] of WALLY_FOLDERS) {
        const entries = secs.get(secName);
        if (!entries) continue;
        const folderRel = base ? `${base}/${pkgFolder}` : pkgFolder;
        if (
            isWithinRoot(join(rootDir, folderRel), rootDir, { allowEqual: true }) &&
            existsSync(join(rootDir, folderRel))
        ) {
            addNormalizedAlias(aliases, pkgFolder, folderRel, rootDir);
        }
        for (const [depAlias, rawVal] of entries) {
            const spec = rawVal?.match(/^["']([^"']+)["']$/)?.[1];
            if (!spec) continue;
            const direct = `${folderRel}/${depAlias}`;
            const directOk =
                isSafeRelTarget(direct) &&
                isWithinRoot(join(rootDir, direct), rootDir, { allowEqual: true }) &&
                existsSync(join(rootDir, direct));
            const target =
                findWallyIndexTarget(rootDir, base, pkgFolder, spec, wallyCache) ?? (directOk ? direct : null);
            if (!target) continue;
            addNormalizedAlias(aliases, depAlias, target, rootDir);
            if (mounts && !mounts.has(direct)) mounts.set(direct, target);
        }
    }
}

function loadPesdeManifest(rootDir, base, secs, aliases, mounts) {
    recordOwnPackageName(mounts, secs.get("")?.get("name"));
    for (const f of PESDE_ROOTS) {
        const rel = base ? `${base}/${f}` : f;
        if (
            isWithinRoot(join(rootDir, rel), rootDir, { allowEqual: true }) &&
            existsSync(join(rootDir, rel)) &&
            !aliases.has(f)
        )
            aliases.set(f, rel);
    }
    for (const secName of PESDE_SECTIONS) {
        for (const [depAlias, rawVal] of secs.get(secName) ?? []) {
            const inlinePath = rawVal.match(/\b(?:path|workspace)\s*=\s*["']([^"']+)["']/)?.[1];
            if (inlinePath) {
                const t = posix.normalize(base ? posix.join(base, inlinePath) : inlinePath).replace(/^\.\//, "");
                if (
                    isSafeRelTarget(t) &&
                    isWithinRoot(join(rootDir, t), rootDir, { allowEqual: true }) &&
                    !aliases.has(depAlias)
                )
                    aliases.set(depAlias, t);
                continue;
            }
            const hit = PESDE_ROOTS.map((f) => (base ? `${base}/${f}/${depAlias}` : `${f}/${depAlias}`)).find(
                (c) =>
                    isSafeRelTarget(c) &&
                    ((isWithinRoot(join(rootDir, c), rootDir, { allowEqual: true }) && existsSync(join(rootDir, c))) ||
                        (isWithinRoot(join(rootDir, `${c}.luau`), rootDir, { allowEqual: false }) &&
                            existsSync(join(rootDir, `${c}.luau`)))),
            );
            if (!hit) continue;
            if (!aliases.has(depAlias)) aliases.set(depAlias, hit);
            if (mounts && !mounts.has(hit)) mounts.set(hit, hit);
        }
    }
}

function readWallyAndPesdeForDir(rootDir, dirRel, kind, aliases, mounts, wallyCache) {
    const manifestPath = dirRel ? join(rootDir, dirRel, `${kind}.toml`) : join(rootDir, `${kind}.toml`);
    if (!isWithinRoot(manifestPath, rootDir, { allowEqual: false }) || !existsSync(manifestPath)) return;
    let secs;
    try {
        secs = parseSimpleTomlSections(readFileSync(manifestPath, "utf8"));
    } catch {
        return;
    }
    const base = dirRel && dirRel !== "." ? dirRel : "";
    if (kind === "wally") loadWallyManifest(rootDir, base, secs, aliases, mounts, wallyCache);
    else loadPesdeManifest(rootDir, base, secs, aliases, mounts);
}

function collectProjectDirs(allDirs) {
    const dirs = new Set([""]);
    for (const d of allDirs ?? []) {
        if (!d || d === "." || /(?:^|\/)(?:_Index|node_modules|\.git|\.pesde)(?:\/|$)/.test(d)) continue;
        const parts = d.split("/");
        for (let i = 1; i <= Math.min(parts.length, 3); i++) dirs.add(parts.slice(0, i).join("/"));
    }
    return [...dirs].sort((a, b) => a.split("/").length - b.split("/").length || compareUtf16(a, b));
}

function configDirsForFilename(rootDir, configFiles, filename) {
    const seen = new Set(),
        dirs = [];
    for (const abs of configFiles) {
        if (basename(abs) !== filename) continue;
        const rel = relPosix(rootDir, abs);
        if (!rel || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) continue;
        const dirRel = posix.dirname(rel) === "." ? "" : posix.dirname(rel);
        if (!seen.has(dirRel)) {
            seen.add(dirRel);
            dirs.push(dirRel);
        }
    }
    return dirs.sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : a > b ? 1 : 0));
}

export function readPackageManagerAliases(extraRoot, allDirs, aliases, mounts, configFiles = null) {
    const wallyCache = new Map(),
        dirs = configFiles ? null : collectProjectDirs(allDirs);
    for (const r of candidateRoots(extraRoot)) {
        const rootDir = resolve(r);
        for (const d of configFiles ? configDirsForFilename(rootDir, configFiles, "wally.toml") : dirs)
            readWallyAndPesdeForDir(rootDir, d, "wally", aliases, mounts, wallyCache);
        for (const d of configFiles ? configDirsForFilename(rootDir, configFiles, "pesde.toml") : dirs)
            readWallyAndPesdeForDir(rootDir, d, "pesde", aliases, mounts, wallyCache);
    }
}

export function readLuaurcAliases(extraRoot, allDirs, configFiles = null) {
    const aliases = new Map(),
        luaurcByDir = new Map();
    for (const r of candidateRoots(extraRoot)) {
        const rootDir = resolve(r);
        const rcRels = configFiles
            ? configFiles
                  .filter((a) => basename(a) === ".luaurc")
                  .map((a) => relPosix(rootDir, a))
                  .filter((rel) => rel && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\"))
                  .sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : a > b ? 1 : 0))
            : (() => {
                  const s = new Set([".luaurc"]);
                  for (const d of allDirs ?? []) {
                      if (!d || d === ".") continue;
                      const top = d.split("/")[0];
                      if (top) s.add(`${top}/.luaurc`);
                      s.add(`${d}/.luaurc`);
                  }
                  return s;
              })();
        for (const rcRel of rcRels) {
            const data = readLuauConfigJson(join(rootDir, rcRel), rootDir);
            if (!data || typeof data !== "object") continue;
            const rcDir = posix.dirname(rcRel) === "." ? "" : posix.dirname(rcRel);
            let dirMap = luaurcByDir.get(rcDir);
            if (!dirMap) luaurcByDir.set(rcDir, (dirMap = new Map()));
            for (const [k, v] of Object.entries(data.aliases ?? {})) {
                const target = rcDir ? posix.join(rcDir, String(v)) : String(v);
                addNormalizedAlias(dirMap, k, target, rootDir);
                addNormalizedAlias(aliases, k, target, rootDir);
            }
        }
    }
    return { aliases, luaurcByDir };
}

function resolveRojoSubprojectPath(rootDir, projDirRel, targetRel) {
    const norm = posix.normalize(projDirRel ? posix.join(projDirRel, targetRel) : targetRel).replace(/^\.\//, "");
    if (!isSafeRelTarget(norm) || !isWithinRoot(join(rootDir, norm), rootDir, { allowEqual: true })) return null;
    const subPath = readLuauConfigJson(join(rootDir, norm, "default.project.json"), rootDir)?.tree?.$path;
    if (typeof subPath !== "string") return norm;
    const resolvedSub = posix.normalize(posix.join(norm, subPath)).replace(/^\.\//, "");
    if (!isSafeRelTarget(resolvedSub) || !isWithinRoot(join(rootDir, resolvedSub), rootDir, { allowEqual: true }))
        return norm;
    return resolvedSub;
}

function walkRojoTreeMounts(
    obj,
    parentVirt,
    rootDir,
    dirRel,
    mounts,
    depth = 0,
    seen = new WeakSet(),
    isPrimary = true,
) {
    if (!obj || typeof obj !== "object" || depth > MAX_ROJO_DEPTH || seen.has(obj)) return;
    seen.add(obj);
    const setFirst = (k, v) => {
        if (k && v && !mounts.has(k)) mounts.set(k, v);
    };
    let curVirt = parentVirt;
    if (typeof obj.$path === "string") {
        const phys = resolveRojoSubprojectPath(rootDir, dirRel, obj.$path);
        if (phys) {
            if (parentVirt && parentVirt !== phys) setFirst(parentVirt, phys);
            curVirt = phys;
        }
    }
    for (const [k, v] of Object.entries(obj)) {
        if (k.startsWith("$") || !v || typeof v !== "object") continue;
        const childVirt = curVirt ? `${curVirt}/${k}` : k;
        if (typeof v.$path === "string") {
            const phys = resolveRojoSubprojectPath(rootDir, dirRel, v.$path);
            if (phys) {
                setFirst(childVirt, phys);
                if (isPrimary) {
                    setFirst(k, phys);
                    setFirst(`src/${k}`, phys);
                }
                if (dirRel) {
                    const localChild = curVirt?.startsWith(`${dirRel}/`)
                        ? `${curVirt.slice(dirRel.length + 1)}/${k}`
                        : k;
                    setFirst(`${dirRel}/${localChild}`, phys);
                    setFirst(`${dirRel}/${k}`, phys);
                }
            }
        }
        walkRojoTreeMounts(v, childVirt, rootDir, dirRel, mounts, depth + 1, seen, isPrimary);
    }
}

function compareRojoProjectRel(a, b) {
    const ad = posix.dirname(a) === "." ? "" : posix.dirname(a),
        bd = posix.dirname(b) === "." ? "" : posix.dirname(b);
    const dl = (ad ? ad.split("/").length : 0) - (bd ? bd.split("/").length : 0);
    if (dl !== 0) return dl;
    const an = posix.basename(a),
        bn = posix.basename(b);
    if (an === "default.project.json" && bn !== "default.project.json") return -1;
    if (bn === "default.project.json" && an !== "default.project.json") return 1;
    return a < b ? -1 : a > b ? 1 : 0;
}

export function readRojoMounts(extraRoot, allDirs, configFiles = null) {
    const mounts = new Map(),
        primaryMounts = new Map(),
        projDirs = configFiles ? null : collectProjectDirs(allDirs);
    mounts.projectNames = new Set();
    for (const r of candidateRoots(extraRoot)) {
        const rootDir = resolve(r);
        recordOwnPackageName(mounts, basename(rootDir));
        let files;
        if (configFiles) {
            files = configFiles
                .filter((a) => basename(a).endsWith(".project.json"))
                .map((a) => relPosix(rootDir, a))
                .filter((rel) => rel && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\"))
                .sort(compareRojoProjectRel)
                .map((fileRel) => ({ dirRel: posix.dirname(fileRel) === "." ? "" : posix.dirname(fileRel), fileRel }));
        } else {
            files = [];
            for (const dirRel of projDirs) {
                try {
                    const names = readdirSync(dirRel ? join(rootDir, dirRel) : rootDir, { withFileTypes: true })
                        .filter((e) => e.isFile() && e.name.endsWith(".project.json"))
                        .map((e) => e.name)
                        .sort((a, b) =>
                            a === "default.project.json" ? -1 : b === "default.project.json" ? 1 : compareUtf16(a, b),
                        );
                    for (const name of names) files.push({ dirRel, fileRel: dirRel ? `${dirRel}/${name}` : name });
                } catch {
                    /* skip unreadable */
                }
            }
        }
        let foundAny = false;
        const hasDefault = files.some(({ fileRel }) => posix.basename(fileRel) === "default.project.json");
        for (const { dirRel, fileRel } of files) {
            const data = readLuauConfigJson(join(rootDir, fileRel), rootDir);
            if (!data?.tree || typeof data !== "object") continue;
            if (typeof data.name === "string") recordOwnPackageName(mounts, data.name);
            foundAny = true;
            const isPrimary = !hasDefault || posix.basename(fileRel) === "default.project.json";
            walkRojoTreeMounts(data.tree, "", rootDir, dirRel, mounts, 0, new WeakSet(), isPrimary);
            if (isPrimary) walkRojoTreeMounts(data.tree, "", rootDir, dirRel, primaryMounts, 0, new WeakSet(), true);
        }
        if (foundAny) break;
    }
    mounts.primary = primaryMounts;
    return mounts;
}

export function checkDirectLuauCandidates(joined, byId) {
    const norm = posix.normalize(joined).replace(/^\.\//, "").replace(/\/+$/, ""),
        noExt = norm.replace(/\.(?:luau|lua)$/i, "");
    for (const c of [
        norm,
        `${noExt}.luau`,
        `${noExt}.lua`,
        `${noExt}/init.luau`,
        `${noExt}/init.lua`,
        `${noExt}/init.client.luau`,
        `${noExt}/init.client.lua`,
        `${noExt}/init.server.luau`,
        `${noExt}/init.server.lua`,
    ]) {
        if (byId.has(c)) return c;
    }
    return null;
}

function probeWithRojoMounts(joined, rojoMounts, probeFn) {
    const direct = probeFn(joined);
    if (direct) return direct;
    if (!rojoMounts?.size) return null;
    const norm = posix.normalize(joined).replace(/^\.\//, "").replace(/\/+$/, "");
    // Prefer longest virtual mount prefix so nested mounts override parent mounts deterministically.
    const entries = [...rojoMounts.entries()].sort((a, b) => b[0].length - a[0].length || compareUtf16(a[0], b[0]));
    for (const [virt, phys] of entries) {
        if (norm === virt) {
            const hit = probeFn(phys);
            if (hit) return hit;
        } else if (norm.startsWith(`${virt}/`)) {
            const hit = probeFn(`${phys}/${norm.slice(virt.length + 1)}`);
            if (hit) return hit;
        }
    }
    return null;
}

export function matchBarrelInstanceRoute(rel, barrelInstancePaths) {
    if (!rel || !barrelInstancePaths?.size) return null;
    const parts = rel.split("/");
    for (let len = parts.length; len >= 1; len--) {
        const entry = barrelInstancePaths.get(parts.slice(0, len).join("."));
        if (!entry) continue;
        const rest = parts.slice(len).join("/");
        return { spec: rest ? `${entry.spec.replace(/\/$/, "")}/${rest}` : entry.spec, fromFile: entry.fromFile };
    }
    return null;
}

function lookupLuaurcAlias(file, alias, luaurcByDir, luaurcAliases) {
    if (luaurcByDir?.size && file) {
        let dir = posix.dirname(file);
        if (dir === ".") dir = "";
        for (;;) {
            const dm = luaurcByDir.get(dir);
            if (dm?.has(alias)) return dm.get(alias);
            if (!dir) break;
            const parent = posix.dirname(dir);
            dir = parent === "." ? "" : parent;
        }
    }
    return luaurcAliases?.get(alias);
}

function resolveSelfOrRelative(spec, file, baseDir, rojoMounts, probeFn) {
    // `@self/*` and relative paths resolve against the filesystem and primary (`default.project.json`) mounts,
    // not secondary standalone packaging projects (`*.project.json`) that remap trees for alternate builds.
    const selfMounts = rojoMounts?.primary ?? rojoMounts;
    if (spec.startsWith("@self/")) {
        const rel = spec.slice(6);
        if (!isInitLuau(file)) {
            const stemDir = posix.join(baseDir, posix.basename(file).replace(/\.(?:luau|lua)$/i, ""));
            const hit = probeWithRojoMounts(posix.join(stemDir, rel), selfMounts, probeFn);
            if (hit) return hit;
        }
        return probeWithRojoMounts(baseDir && baseDir !== "." ? posix.join(baseDir, rel) : rel, selfMounts, probeFn);
    }
    const effDir = isInitLuau(file) ? posix.dirname(baseDir) : baseDir;
    const hit = probeWithRojoMounts(effDir && effDir !== "." ? posix.join(effDir, spec) : spec, selfMounts, probeFn);
    if (hit || effDir === baseDir) return hit;
    return probeWithRojoMounts(baseDir && baseDir !== "." ? posix.join(baseDir, spec) : spec, selfMounts, probeFn);
}

/** `@pkg/rest` is where `.luaurc` says, or else in one of the usual folders. */
function probeAlias(spec, file, luaurcAliases, luaurcByDir, rojoMounts, probe) {
    const slash = spec.indexOf("/"),
        alias = slash >= 0 ? spec.slice(1, slash) : spec.slice(1),
        rest = slash >= 0 ? spec.slice(slash + 1) : "";
    const target = lookupLuaurcAlias(file, alias, luaurcByDir, luaurcAliases);
    const isOwnAlias = alias.toLowerCase() === "src" || Boolean(rojoMounts?.projectNames?.has(alias.toLowerCase()));
    const cands = [
        ...(target ? [rest ? `${target}/${rest}` : target] : []),
        rest ? `${alias}/src/${rest}` : `${alias}/src`,
        ...(isOwnAlias ? [rest ? `src/${rest}` : "src"] : []),
        rest ? `${alias}/${rest}` : alias,
    ];
    for (const c of cands) {
        const hit = probeWithRojoMounts(c, rojoMounts, probe);
        if (hit) return hit;
    }
    return null;
}

export function resolveLuauSpecifier(
    spec,
    file,
    byId,
    luaurcAliases,
    rojoMounts,
    barrelInstancePaths = null,
    luaurcByDir = null,
    specCache = null,
) {
    const cacheKey = specCache ? `${file}\0${spec}\0${barrelInstancePaths ? 1 : 0}` : null;
    if (cacheKey && specCache.has(cacheKey)) return specCache.get(cacheKey);
    const probe = (p) => checkDirectLuauCandidates(p, byId),
        baseDir = posix.dirname(file);
    let resolved = null;
    if (spec === "@root" || spec.startsWith("@root/")) {
        const rel = spec === "@root" ? "" : spec.slice(6);
        const mapped = matchBarrelInstanceRoute(rel, barrelInstancePaths);
        const mHit = mapped
            ? resolveLuauSpecifier(
                  mapped.spec,
                  mapped.fromFile,
                  byId,
                  luaurcAliases,
                  rojoMounts,
                  null,
                  luaurcByDir,
                  specCache,
              )
            : null;
        resolved =
            (mHit && byId.has(mHit) ? mHit : null) ??
            probeWithRojoMounts(rel ? `src/${rel}` : "src", rojoMounts, probe) ??
            probeWithRojoMounts(rel || "init.luau", rojoMounts, probe);
    } else if (spec === "@self") {
        resolved = probeWithRojoMounts(baseDir, rojoMounts, probe) ?? (byId.has(file) ? file : null);
    } else if (
        spec.startsWith("@self/") ||
        spec === "." ||
        spec === ".." ||
        spec.startsWith("./") ||
        spec.startsWith("../")
    ) {
        resolved = resolveSelfOrRelative(spec, file, baseDir, rojoMounts, probe);
    } else if (spec.startsWith("@")) {
        resolved = probeAlias(spec, file, luaurcAliases, luaurcByDir, rojoMounts, probe);
    } else {
        resolved = probeWithRojoMounts(spec, rojoMounts, probe);
    }
    resolved ??= spec;
    if (cacheKey) specCache.set(cacheKey, resolved);
    return resolved;
}

export function resolveLuauDirSpecifier(
    spec,
    file,
    allDirs,
    rojoMounts,
    barrelInstancePaths = null,
    luaurcAliases = null,
    luaurcByDir = null,
) {
    const probeDir = (d) => {
        const norm = posix.normalize(d).replace(/^\.\//, "").replace(/\/+$/, "");
        return allDirs.has(norm) ? norm : null;
    };
    const baseDir = posix.dirname(file);
    if (spec === "@root" || spec.startsWith("@root/")) {
        const rel = spec === "@root" ? "" : spec.slice(6);
        const mapped = matchBarrelInstanceRoute(rel, barrelInstancePaths);
        const mHit = mapped
            ? resolveLuauDirSpecifier(
                  mapped.spec,
                  mapped.fromFile,
                  allDirs,
                  rojoMounts,
                  null,
                  luaurcAliases,
                  luaurcByDir,
              )
            : null;
        return (
            mHit ??
            probeWithRojoMounts(rel ? `src/${rel}` : "src", rojoMounts, probeDir) ??
            probeWithRojoMounts(rel, rojoMounts, probeDir)
        );
    }
    if (spec.startsWith("@self/") || spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../")) {
        return resolveSelfOrRelative(spec, file, baseDir, rojoMounts, probeDir);
    }
    if (spec.startsWith("@")) return probeAlias(spec, file, luaurcAliases, luaurcByDir, rojoMounts, probeDir);
    return probeWithRojoMounts(spec, rojoMounts, probeDir);
}
