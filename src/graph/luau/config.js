/**
 * Luau configuration and specifier resolution:
 * `.luaurc` aliases, Rojo `*.project.json` mounts, `wally.toml`, and `pesde.toml`.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, posix, resolve } from "node:path";
import { parseJsonc } from "../../util/jsonc.js";
import { relPosix } from "../../util/paths.js";
import { readJson } from "../../util/state.js";
import { isInitLuau } from "./ast-utils.js";

function readLuauConfigJson(absPath) {
    if (!existsSync(absPath))
        return null;
    try {
        return parseJsonc(readFileSync(absPath, "utf8"));
    }
    catch {
        return readJson(absPath);
    }
}

function candidateRoots(extraRoot) {
    if (extraRoot)
        return [extraRoot];
    try {
        return [process.cwd()];
    }
    catch {
        return [];
    }
}

function parseSimpleTomlSections(text) {
    const sections = new Map();
    let curSection = "";
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.replace(/#.*$/, "").trim();
        if (!line)
            continue;
        const sec = line.match(/^\[([^\]]+)\]$/);
        if (sec) {
            curSection = sec[1].trim();
            continue;
        }
        const kv = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
        if (!kv)
            continue;
        let map = sections.get(curSection);
        if (!map)
            sections.set(curSection, (map = new Map()));
        map.set(kv[1], kv[2].trim());
    }
    return sections;
}

function unquoteTomlScalar(val) {
    const m = val?.match(/^["']([^"']+)["']$/);
    return m ? m[1] : null;
}

function listWallyIndexDirs(idxDir, wallyIndexCache) {
    if (wallyIndexCache?.has(idxDir))
        return wallyIndexCache.get(idxDir);
    let names = [];
    if (existsSync(idxDir)) {
        try {
            names = readdirSync(idxDir, { withFileTypes: true })
                .filter((e) => e.isDirectory())
                .map((e) => e.name)
                .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        }
        catch {
            names = [];
        }
    }
    wallyIndexCache?.set(idxDir, names);
    return names;
}

function findWallyIndexTarget(rootDir, pkgBase, pkgFolder, spec, wallyIndexCache) {
    const baseSpec = spec.split("@")[0].replace(/\//g, "_");
    const folder = pkgFolder || "Packages";
    const prefix = pkgBase ? `${pkgBase}/${folder}/_Index` : `${folder}/_Index`;
    const idxDir = join(rootDir, prefix);
    const entries = listWallyIndexDirs(idxDir, wallyIndexCache);
    for (const name of entries) {
        if (!name.startsWith(`${baseSpec}@`) && name !== baseSpec)
            continue;
        const pkgName = spec.split("@")[0].split("/").pop();
        for (const sub of [`${prefix}/${name}/${pkgName}/src`, `${prefix}/${name}/${pkgName}`, `${prefix}/${name}`]) {
            if (existsSync(join(rootDir, sub)))
                return sub;
        }
    }
    return null;
}

function addNormalizedAlias(aliases, key, relTarget) {
    const cleanKey = String(key).replace(/^@/, "");
    const norm = posix.normalize(relTarget).replace(/^\.\//, "");
    if (cleanKey && !aliases.has(cleanKey))
        aliases.set(cleanKey, norm);
}

const WALLY_DEPENDENCY_FOLDERS = [
    ["dependencies", "Packages"],
    ["server-dependencies", "ServerPackages"],
    ["dev-dependencies", "DevPackages"],
];

function applyWallySectionAliases(rootDir, base, pkgFolder, entries, aliases, mounts, wallyIndexCache) {
    const folderRel = base ? `${base}/${pkgFolder}` : pkgFolder;
    if (existsSync(join(rootDir, folderRel)))
        addNormalizedAlias(aliases, pkgFolder, folderRel);
    for (const [depAlias, rawVal] of entries) {
        const spec = unquoteTomlScalar(rawVal);
        if (!spec)
            continue;
        const idxHit = (pkgFolder === "Packages" || pkgFolder === "ServerPackages" || pkgFolder === "DevPackages")
            ? findWallyIndexTarget(rootDir, base, pkgFolder, spec, wallyIndexCache)
            : null;
        const direct = `${folderRel}/${depAlias}`;
        const resolvedTarget = idxHit ?? (existsSync(join(rootDir, direct)) ? direct : null);
        if (!resolvedTarget)
            continue;
        addNormalizedAlias(aliases, depAlias, resolvedTarget);
        if (mounts && !mounts.has(direct))
            mounts.set(direct, resolvedTarget);
    }
}

function readWallyAliasesForDir(rootDir, dirRel, aliases, mounts, wallyIndexCache) {
    const manifestPath = dirRel ? join(rootDir, dirRel, "wally.toml") : join(rootDir, "wally.toml");
    if (!existsSync(manifestPath))
        return;
    let secs;
    try {
        secs = parseSimpleTomlSections(readFileSync(manifestPath, "utf8"));
    }
    catch {
        return;
    }
    const base = dirRel && dirRel !== "." ? dirRel : "";
    for (const [secName, pkgFolder] of WALLY_DEPENDENCY_FOLDERS) {
        const entries = secs.get(secName);
        if (entries)
            applyWallySectionAliases(rootDir, base, pkgFolder, entries, aliases, mounts, wallyIndexCache);
    }
}

const PESDE_FOLDER_ROOTS = ["roblox_packages", "luau_packages", "roblox_server_packages", "pesde", "Packages"];
const PESDE_DEP_SECTIONS = ["dependencies", "dev_dependencies", "peer_dependencies"];

function applyPesdeDependencyEntry(rootDir, base, depAlias, rawVal, aliases, mounts) {
    const inlinePath = rawVal.match(/\b(?:path|workspace)\s*=\s*["']([^"']+)["']/)?.[1];
    if (inlinePath) {
        const target = posix.normalize(base ? posix.join(base, inlinePath) : inlinePath).replace(/^\.\//, "");
        if (!aliases.has(depAlias))
            aliases.set(depAlias, target);
        return;
    }
    for (const f of PESDE_FOLDER_ROOTS) {
        const cand = base ? `${base}/${f}/${depAlias}` : `${f}/${depAlias}`;
        if (!existsSync(join(rootDir, cand)) && !existsSync(join(rootDir, `${cand}.luau`)))
            continue;
        if (!aliases.has(depAlias))
            aliases.set(depAlias, cand);
        if (mounts && !mounts.has(cand))
            mounts.set(cand, cand);
        return;
    }
}

function readPesdeAliasesForDir(rootDir, dirRel, aliases, mounts) {
    const manifestPath = dirRel ? join(rootDir, dirRel, "pesde.toml") : join(rootDir, "pesde.toml");
    if (!existsSync(manifestPath))
        return;
    let secs;
    try {
        secs = parseSimpleTomlSections(readFileSync(manifestPath, "utf8"));
    }
    catch {
        return;
    }
    const base = dirRel && dirRel !== "." ? dirRel : "";
    for (const f of PESDE_FOLDER_ROOTS) {
        const rel = base ? `${base}/${f}` : f;
        if (existsSync(join(rootDir, rel)) && !aliases.has(f))
            aliases.set(f, rel);
    }
    for (const secName of PESDE_DEP_SECTIONS) {
        const entries = secs.get(secName);
        if (!entries)
            continue;
        for (const [depAlias, rawVal] of entries)
            applyPesdeDependencyEntry(rootDir, base, depAlias, rawVal, aliases, mounts);
    }
}

function collectProjectDirs(allDirs) {
    const dirs = new Set([""]);
    if (!allDirs)
        return [""];
    for (const d of allDirs) {
        if (!d || d === ".")
            continue;
        if (/(?:^|\/)(?:_Index|node_modules|\.git|\.pesde)(?:\/|$)/.test(d))
            continue;
        const parts = d.split("/");
        for (let i = 1; i <= Math.min(parts.length, 3); i++)
            dirs.add(parts.slice(0, i).join("/"));
    }
    return [...dirs].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
}

function configDirsForFilename(rootDir, configFiles, filename) {
    const dirs = [];
    const seen = new Set();
    for (const abs of configFiles) {
        if (basename(abs) !== filename)
            continue;
        const rel = relPosix(rootDir, abs);
        if (!rel || rel.startsWith(".."))
            continue;
        const dirRel = posix.dirname(rel) === "." ? "" : posix.dirname(rel);
        if (!seen.has(dirRel)) {
            seen.add(dirRel);
            dirs.push(dirRel);
        }
    }
    return dirs.sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : a > b ? 1 : 0));
}

/** Populate package manager aliases from `wally.toml` and `pesde.toml` manifests. */
export function readPackageManagerAliases(extraRoot, allDirs, aliases, mounts, configFiles = null) {
    const wallyIndexCache = new Map();
    const dirs = configFiles ? null : collectProjectDirs(allDirs);
    for (const r of candidateRoots(extraRoot)) {
        const rootDir = resolve(r);
        const wallyDirs = configFiles ? configDirsForFilename(rootDir, configFiles, "wally.toml") : dirs;
        const pesdeDirs = configFiles ? configDirsForFilename(rootDir, configFiles, "pesde.toml") : dirs;
        for (const dirRel of wallyDirs)
            readWallyAliasesForDir(rootDir, dirRel, aliases, mounts, wallyIndexCache);
        for (const dirRel of pesdeDirs)
            readPesdeAliasesForDir(rootDir, dirRel, aliases, mounts);
    }
}

function collectLuaurcCandidateRels(allDirs) {
    const rcRels = new Set([".luaurc"]);
    if (!allDirs)
        return rcRels;
    for (const d of allDirs) {
        if (!d || d === ".")
            continue;
        const top = d.split("/")[0];
        if (top)
            rcRels.add(`${top}/.luaurc`);
        rcRels.add(`${d}/.luaurc`);
    }
    return rcRels;
}

function loadLuaurcFileAliases(rootDir, rcRel, map, luaurcByDir) {
    const d = readLuauConfigJson(join(rootDir, rcRel));
    if (!d || typeof d !== "object")
        return;
    const rcDir = posix.dirname(rcRel) === "." ? "" : posix.dirname(rcRel);
    let dirMap = luaurcByDir.get(rcDir);
    if (!dirMap) {
        dirMap = new Map();
        luaurcByDir.set(rcDir, dirMap);
    }
    for (const [k, v] of Object.entries(d.aliases ?? {})) {
        const target = rcDir ? posix.join(rcDir, String(v)) : String(v);
        addNormalizedAlias(dirMap, k, target);
        addNormalizedAlias(map, k, target);
    }
}

/** Read `.luaurc` alias tables globally and per-directory. */
export function readLuaurcAliases(extraRoot, allDirs, configFiles = null) {
    const map = new Map();
    const luaurcByDir = new Map();
    for (const r of candidateRoots(extraRoot)) {
        const rootDir = resolve(r);
        const rcRels = configFiles
            ? configFiles
                .filter((abs) => basename(abs) === ".luaurc")
                .map((abs) => relPosix(rootDir, abs))
                .filter((rel) => rel && !rel.startsWith(".."))
                .sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : a > b ? 1 : 0))
            : collectLuaurcCandidateRels(allDirs);
        for (const rcRel of rcRels)
            loadLuaurcFileAliases(rootDir, rcRel, map, luaurcByDir);
    }
    return { aliases: map, luaurcByDir };
}

function resolveRojoSubprojectPath(rootDir, projDirRel, targetRel) {
    const joined = projDirRel ? posix.join(projDirRel, targetRel) : targetRel;
    const normTarget = posix.normalize(joined).replace(/^\.\//, "");
    const subData = readLuauConfigJson(join(rootDir, normTarget, "default.project.json"));
    const subPath = subData?.tree?.$path;
    if (typeof subPath === "string") {
        return posix.normalize(posix.join(normTarget, subPath)).replace(/^\.\//, "");
    }
    return normTarget;
}

function collectRojoProjectFiles(rootDir, projDirs) {
    const files = [];
    for (const dirRel of projDirs) {
        const absDir = dirRel ? join(rootDir, dirRel) : rootDir;
        let entries;
        try {
            entries = readdirSync(absDir, { withFileTypes: true });
        }
        catch {
            continue;
        }
        const names = entries
            .filter((e) => e.isFile() && e.name.endsWith(".project.json"))
            .map((e) => e.name)
            .sort((a, b) => (a === "default.project.json" ? -1 : b === "default.project.json" ? 1 : a.localeCompare(b)));
        for (const name of names)
            files.push({ dirRel, fileRel: dirRel ? `${dirRel}/${name}` : name });
    }
    return files;
}

function setFirstMount(mounts, k, v) {
    if (k && v && !mounts.has(k))
        mounts.set(k, v);
}

function walkRojoTreeMounts(obj, parentVirt, rootDir, dirRel, mounts) {
    if (!obj || typeof obj !== "object")
        return;
    let curVirt = parentVirt;
    if (typeof obj.$path === "string") {
        const phys = resolveRojoSubprojectPath(rootDir, dirRel, obj.$path);
        if (parentVirt && parentVirt !== phys)
            setFirstMount(mounts, parentVirt, phys);
        curVirt = phys;
    }
    for (const [k, v] of Object.entries(obj)) {
        if (k.startsWith("$") || !v || typeof v !== "object")
            continue;
        const childVirt = curVirt ? `${curVirt}/${k}` : k;
        if (typeof v.$path === "string") {
            const phys = resolveRojoSubprojectPath(rootDir, dirRel, v.$path);
            setFirstMount(mounts, childVirt, phys);
            setFirstMount(mounts, k, phys);
            setFirstMount(mounts, `src/${k}`, phys);
            if (dirRel) {
                const localChildVirt = curVirt && curVirt.startsWith(`${dirRel}/`) ? `${curVirt.slice(dirRel.length + 1)}/${k}` : k;
                setFirstMount(mounts, `${dirRel}/${localChildVirt}`, phys);
                setFirstMount(mounts, `${dirRel}/${k}`, phys);
            }
        }
        walkRojoTreeMounts(v, childVirt, rootDir, dirRel, mounts);
    }
}

function compareRojoProjectRel(a, b) {
    const ad = posix.dirname(a) === "." ? "" : posix.dirname(a);
    const bd = posix.dirname(b) === "." ? "" : posix.dirname(b);
    const dl = (ad ? ad.split("/").length : 0) - (bd ? bd.split("/").length : 0);
    if (dl !== 0)
        return dl;
    const an = posix.basename(a);
    const bn = posix.basename(b);
    if (an === "default.project.json" && bn !== "default.project.json")
        return -1;
    if (bn === "default.project.json" && an !== "default.project.json")
        return 1;
    return a < b ? -1 : a > b ? 1 : 0;
}

function resolveRojoFilesInRoot(rootDir, projDirs, configFiles) {
    if (!configFiles)
        return collectRojoProjectFiles(rootDir, projDirs);
    return configFiles
        .filter((abs) => basename(abs).endsWith(".project.json"))
        .map((abs) => relPosix(rootDir, abs))
        .filter((rel) => rel && !rel.startsWith(".."))
        .sort(compareRojoProjectRel)
        .map((fileRel) => ({ dirRel: posix.dirname(fileRel) === "." ? "" : posix.dirname(fileRel), fileRel }));
}

/** Read Rojo `*.project.json` virtual-to-physical `$path` mount mappings. */
export function readRojoMounts(extraRoot, allDirs, configFiles = null) {
    const mounts = new Map();
    const projDirs = configFiles ? null : collectProjectDirs(allDirs);
    for (const r of candidateRoots(extraRoot)) {
        const rootDir = resolve(r);
        let foundAny = false;
        for (const { dirRel, fileRel } of resolveRojoFilesInRoot(rootDir, projDirs, configFiles)) {
            const data = readLuauConfigJson(join(rootDir, fileRel));
            if (!data || typeof data !== "object" || !data.tree)
                continue;
            foundAny = true;
            walkRojoTreeMounts(data.tree, "", rootDir, dirRel, mounts);
        }
        if (foundAny)
            break;
    }
    return mounts;
}

/** Probe direct Luau file/init candidates for a physical path in `byId`. */
export function checkDirectLuauCandidates(joined, byId) {
    const norm = posix.normalize(joined).replace(/^\.\//, "");
    const noExt = norm.replace(/\.(?:luau|lua)$/i, "");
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
        if (byId.has(c))
            return c;
    }
    return null;
}

/** Probe direct candidates first, then Rojo virtual mount mappings. */
export function checkLuauCandidates(joined, byId, rojoMounts) {
    const direct = checkDirectLuauCandidates(joined, byId);
    if (direct)
        return direct;
    if (rojoMounts && rojoMounts.size > 0) {
        const norm = posix.normalize(joined).replace(/^\.\//, "");
        for (const [virt, phys] of rojoMounts.entries()) {
            if (norm === virt) {
                const hit = checkDirectLuauCandidates(phys, byId);
                if (hit)
                    return hit;
            }
            else if (norm.startsWith(virt + "/")) {
                const tail = norm.slice(virt.length + 1);
                const hit = checkDirectLuauCandidates(`${phys}/${tail}`, byId);
                if (hit)
                    return hit;
            }
        }
    }
    return null;
}

/** Match an `@root/` relative path against barrel `instanceExports` routes. */
export function matchBarrelInstanceRoute(rel, barrelInstancePaths) {
    if (!rel || !barrelInstancePaths || barrelInstancePaths.size === 0)
        return null;
    const parts = rel.split("/");
    for (let len = parts.length; len >= 1; len--) {
        const key = parts.slice(0, len).join(".");
        if (barrelInstancePaths.has(key)) {
            const entry = barrelInstancePaths.get(key);
            const rest = parts.slice(len).join("/");
            const combined = rest ? `${entry.spec.replace(/\/$/, "")}/${rest}` : entry.spec;
            return { spec: combined, fromFile: entry.fromFile };
        }
    }
    return null;
}

function resolveLuauRootSpecifier(spec, byId, luaurcAliases, rojoMounts, barrelInstancePaths, luaurcByDir, specCache) {
    const rel = spec === "@root" ? "" : spec.slice(6);
    const mapped = matchBarrelInstanceRoute(rel, barrelInstancePaths);
    if (mapped) {
        const hit = resolveLuauSpecifier(mapped.spec, mapped.fromFile, byId, luaurcAliases, rojoMounts, null, luaurcByDir, specCache);
        if (byId.has(hit))
            return hit;
    }
    for (const cand of [rel ? `src/${rel}` : "src", rel || "init.luau"]) {
        const hit = checkLuauCandidates(cand, byId, rojoMounts);
        if (hit)
            return hit;
    }
    return spec;
}

function resolveLuauSelfSpecifier(spec, file, baseDir, byId, rojoMounts) {
    if (spec === "@self")
        return checkLuauCandidates(baseDir, byId, rojoMounts) ?? (byId.has(file) ? file : spec);
    const rel = spec.slice(6);
    if (!isInitLuau(file)) {
        const stemDir = posix.join(baseDir, posix.basename(file).replace(/\.(?:luau|lua)$/i, ""));
        const childHit = checkLuauCandidates(posix.join(stemDir, rel), byId, rojoMounts);
        if (childHit)
            return childHit;
    }
    return checkLuauCandidates(baseDir && baseDir !== "." ? posix.join(baseDir, rel) : rel, byId, rojoMounts) ?? spec;
}

function lookupLuaurcAliasNearestDir(file, alias, luaurcByDir, luaurcAliases) {
    if (luaurcByDir && luaurcByDir.size > 0 && file) {
        let dir = posix.dirname(file);
        if (dir === ".")
            dir = "";
        for (;;) {
            const dirMap = luaurcByDir.get(dir);
            if (dirMap?.has(alias))
                return dirMap.get(alias);
            if (!dir)
                break;
            const parent = posix.dirname(dir);
            dir = parent === "." ? "" : parent;
        }
    }
    return luaurcAliases?.get(alias);
}

function resolveLuauAliasSpecifier(spec, file, byId, luaurcAliases, rojoMounts, luaurcByDir) {
    const slash = spec.indexOf("/");
    const alias = slash >= 0 ? spec.slice(1, slash) : spec.slice(1);
    const rest = slash >= 0 ? spec.slice(slash + 1) : "";
    const target = lookupLuaurcAliasNearestDir(file, alias, luaurcByDir, luaurcAliases);
    if (target) {
        const hit = checkLuauCandidates(rest ? `${target}/${rest}` : target, byId, rojoMounts);
        if (hit)
            return hit;
    }
    for (const fb of [`${alias}/src/${rest}`, `src/${rest}`, `${alias}/${rest}`]) {
        const hit = checkLuauCandidates(fb, byId, rojoMounts);
        if (hit)
            return hit;
    }
    return spec;
}

function resolveLuauRelativeSpecifier(spec, file, baseDir, byId, rojoMounts) {
    const effDir = isInitLuau(file) ? posix.dirname(baseDir) : baseDir;
    const joined = effDir && effDir !== "." ? posix.join(effDir, spec) : spec;
    const hit = checkLuauCandidates(joined, byId, rojoMounts);
    if (hit)
        return hit;
    if (effDir !== baseDir) {
        const altJoined = baseDir && baseDir !== "." ? posix.join(baseDir, spec) : spec;
        const altHit = checkLuauCandidates(altJoined, byId, rojoMounts);
        if (altHit)
            return altHit;
    }
    return spec;
}

/** Resolve any Luau require/import specifier to an indexed file path or leave unresolved. */
export function resolveLuauSpecifier(spec, file, byId, luaurcAliases, rojoMounts, barrelInstancePaths = null, luaurcByDir = null, specCache = null) {
    const cacheKey = specCache ? `${file}\0${spec}\0${barrelInstancePaths ? 1 : 0}` : null;
    if (cacheKey && specCache.has(cacheKey))
        return specCache.get(cacheKey);
    const baseDir = posix.dirname(file);
    let resolved;
    if (spec === "@root" || spec.startsWith("@root/"))
        resolved = resolveLuauRootSpecifier(spec, byId, luaurcAliases, rojoMounts, barrelInstancePaths, luaurcByDir, specCache);
    else if (spec === "@self" || spec.startsWith("@self/"))
        resolved = resolveLuauSelfSpecifier(spec, file, baseDir, byId, rojoMounts);
    else if (spec.startsWith("@"))
        resolved = resolveLuauAliasSpecifier(spec, file, byId, luaurcAliases, rojoMounts, luaurcByDir);
    else if (spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../"))
        resolved = resolveLuauRelativeSpecifier(spec, file, baseDir, byId, rojoMounts);
    else
        resolved = checkLuauCandidates(spec, byId, rojoMounts) ?? spec;
    if (cacheKey)
        specCache.set(cacheKey, resolved);
    return resolved;
}

function probeLuauDir(d, allDirs, rojoMounts) {
    const norm = posix.normalize(d).replace(/^\.\//, "").replace(/\/$/, "");
    if (allDirs.has(norm))
        return norm;
    if (!rojoMounts)
        return null;
    for (const [virt, phys] of rojoMounts.entries()) {
        if (norm === virt && allDirs.has(phys))
            return phys;
        if (norm.startsWith(virt + "/")) {
            const mapped = `${phys}/${norm.slice(virt.length + 1)}`;
            if (allDirs.has(mapped))
                return mapped;
        }
    }
    return null;
}

function resolveLuauRootDirSpecifier(spec, allDirs, rojoMounts, barrelInstancePaths) {
    const rel = spec === "@root" ? "" : spec.slice(6);
    const mapped = matchBarrelInstanceRoute(rel, barrelInstancePaths);
    if (mapped) {
        const hit = resolveLuauDirSpecifier(mapped.spec, mapped.fromFile, allDirs, rojoMounts, null);
        if (hit)
            return hit;
    }
    return probeLuauDir(rel ? `src/${rel}` : "src", allDirs, rojoMounts) ?? probeLuauDir(rel, allDirs, rojoMounts);
}

function resolveLuauSelfDirSpecifier(spec, file, baseDir, allDirs, rojoMounts) {
    const rel = spec.slice(6);
    if (!isInitLuau(file)) {
        const stemDir = posix.join(baseDir, posix.basename(file).replace(/\.(?:luau|lua)$/i, ""));
        const hit = probeLuauDir(posix.join(stemDir, rel), allDirs, rojoMounts);
        if (hit)
            return hit;
    }
    return probeLuauDir(baseDir && baseDir !== "." ? posix.join(baseDir, rel) : rel, allDirs, rojoMounts);
}

/** Resolve a Luau directory specifier (used by `:GetChildren()` dynamic factory loaders). */
export function resolveLuauDirSpecifier(spec, file, allDirs, rojoMounts, barrelInstancePaths = null) {
    const baseDir = posix.dirname(file);
    if (spec === "@root" || spec.startsWith("@root/"))
        return resolveLuauRootDirSpecifier(spec, allDirs, rojoMounts, barrelInstancePaths);
    if (spec.startsWith("@self/"))
        return resolveLuauSelfDirSpecifier(spec, file, baseDir, allDirs, rojoMounts);
    if (spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../")) {
        const effDir = isInitLuau(file) ? posix.dirname(baseDir) : baseDir;
        const hit = probeLuauDir(effDir && effDir !== "." ? posix.join(effDir, spec) : spec, allDirs, rojoMounts);
        if (hit)
            return hit;
        if (effDir !== baseDir)
            return probeLuauDir(baseDir && baseDir !== "." ? posix.join(baseDir, spec) : spec, allDirs, rojoMounts);
        return null;
    }
    return probeLuauDir(spec, allDirs, rojoMounts);
}
