import { posix } from "node:path";
import { ensureMapSet } from "../../util/id.js";
import { pathUnderPrefix, toPosixPath } from "../../util/paths.js";

const IMPORT_EXTS = [
    ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".d.ts",
    ".py", ".pyi", ".r", ".R", ".vue", ".svelte", ".astro",
];
const MAX_BARREL_HOPS = 6;
export const C_EXT = /\.(c|h|cc|cpp|cxx|hpp|hh|hxx|inl|ipp|tpp|ixx|c\+\+|h\+\+|m|mm|cu|cuh)$/i;
const C_SOURCE_EXT = /\.(c|cc|cpp|cxx|c\+\+|m|mm|cu)$/i;
const C_HEADER_EXT = /\.(h|hh|hpp|hxx|h\+\+|inl|ipp|tpp|cuh)$/i;
export const PY_EXT = /\.pyi?$/i;
export const SWIFT_EXT = /\.swift$/i;
export const BREADTH_IMPORT_EXT = /\.(?:rb|cs|scala|sc|ex|exs|dart|lua|clj|cljc|cljs|bb|nix|sol|ml|mli|zig|sh|bash|zsh|tf|tfvars|hcl|proto|hs|gleam|sql|graphql|gql)$/i;
const CLJ_EXTS = [".clj", ".cljc", ".cljs", ".bb"];
const BREADTH_RAW_PATH_EXTS = new Set([".sh", ".bash", ".zsh", ".sql", ".graphql", ".gql"]);
const BREADTH_REL_EXT_MAP = {
    ".rb": [".rb"], ".lua": [".lua", "/init.lua"], ".nix": [".nix", "/default.nix"],
    ".dart": [".dart"], ".sol": [".sol"], ".zig": [".zig"], ".sh": [".sh"],
    ".bash": [".bash", ".sh"], ".zsh": [".zsh", ".sh"], ".proto": [".proto"],
    ".ml": [".ml", ".mli"], ".mli": [".mli", ".ml"], ".gleam": [".gleam"],
    ".sql": [".sql"], ".graphql": [".graphql", ".gql"], ".gql": [".gql", ".graphql"],
};

const fastPosix = (p) => (p && p.includes("\\") ? toPosixPath(p) : p);
const camelToSnakePath = (name) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

export function isLuauModeEdge(e, byId) {
    return Boolean(e?.file && (e.file.endsWith(".luau") || byId.get(e.file)?.luauMode));
}

export function preferConcreteDefs(list) {
    if (!list || list.length <= 1) return list;
    let hasDecl = false, hasConcrete = false;
    for (let i = 0; i < list.length; i++) {
        if (list[i].declaration) hasDecl = true; else hasConcrete = true;
    }
    return hasDecl && hasConcrete ? list.filter((n) => !n.declaration) : list;
}

export function lookupPerFileNodes(perFileName, file, name) {
    const entry = perFileName?.get(file);
    if (!entry) return undefined;
    if (!Array.isArray(entry)) return entry.get(name);
    let hits = null;
    for (let i = 0; i < entry.length; i++) if (entry[i].name === name) (hits ??= []).push(entry[i]);
    return hits ?? undefined;
}

function addGoPackageFiles(set, filePath, goFilesByDir, seenDirs = null) {
    if (!filePath?.endsWith(".go") || !goFilesByDir?.size) return;
    const dir = posix.dirname(fastPosix(filePath));
    if (seenDirs) {
        if (seenDirs.has(dir)) return;
        seenDirs.add(dir);
    }
    for (const pf of goFilesByDir.get(dir) ?? []) {
        if (!pf.endsWith("_test.go")) set.add(pf);
    }
}

function collectDirectImports(rawEdges, resIdx, opts, hasLua = true) {
    const directImports = new Map();
    const goDirImports = new Map();
    const { byId, goFilesByDir, cHeaderImpls, csNamespaceFiles } = resIdx;
    for (let i = 0; i < rawEdges.length; i++) {
        const e = rawEdges[i];
        if (e.relation !== "imports" || !e.specifier || !e.file) continue;
        if (hasLua && isLuauModeEdge(e, byId)) continue;
        const target = resolveImportTargetForFile(e.specifier, e.file, resIdx, opts, e.isRustMod, e.isRustInclude);
        if (e.optionalSubmodule && !byId.has(target)) continue;
        if (!byId.has(target)) continue;
        const set = ensureMapSet(directImports, e.file);
        set.add(target);
        if (goFilesByDir.size && e.file.endsWith(".go")) {
            ensureMapSet(goDirImports, posix.dirname(fastPosix(e.file))).add(target);
        }
        if (C_SOURCE_EXT.test(e.file) && C_HEADER_EXT.test(target) &&
            posix.basename(e.file, posix.extname(e.file)) === posix.basename(target, posix.extname(target))) {
            ensureMapSet(cHeaderImpls, target).add(e.file);
        }
        if (e.file.endsWith(".cs") && csNamespaceFiles?.has(e.specifier)) {
            for (const csFile of csNamespaceFiles.get(e.specifier)) set.add(csFile);
        }
    }
    // Share one non-test sibling set per Go package directory to avoid O(P^3) expansion.
    const goPkgSetByDir = new Map();
    for (const [dir, pkgFiles] of goFilesByDir) {
        const nonTest = new Set();
        for (const pf of pkgFiles) if (!pf.endsWith("_test.go")) nonTest.add(pf);
        const imported = goDirImports.get(dir);
        if (imported) {
            const seenDirs = new Set([dir]);
            for (const t of imported) {
                nonTest.add(t);
                addGoPackageFiles(nonTest, t, goFilesByDir, seenDirs);
            }
        }
        goPkgSetByDir.set(dir, nonTest);
    }
    return { directImports, goPkgSetByDir };
}

function expandBarrelImportBfs(directSet, closure, resIdx, opts) {
    const { byId, goFilesByDir, reexportsByFile, cHeaderImpls } = resIdx;
    const queue = [], visited = new Set(), seenGoDirs = new Set();
    for (const imp of directSet) if (reexportsByFile.has(imp)) { queue.push({ path: imp, hops: 0 }); visited.add(imp); }
    for (let head = 0; head < queue.length; head++) {
        const { path: cur, hops } = queue[head];
        if (hops >= MAX_BARREL_HOPS) continue;
        for (const r of reexportsByFile.get(cur) ?? []) {
            const next = resolveImportTargetForFile(r.specifier, cur, resIdx, opts);
            if (!byId.has(next)) continue;
            closure.add(next);
            if (goFilesByDir.size) addGoPackageFiles(closure, next, goFilesByDir, seenGoDirs);
            for (const impl of cHeaderImpls?.get(next) ?? []) closure.add(impl);
            if (!visited.has(next)) { visited.add(next); queue.push({ path: next, hops: hops + 1 }); }
        }
    }
}

export function buildImportedFilesClosure(rawEdges, resIdx, opts, hasLua = true) {
    const { directImports, goPkgSetByDir } = collectDirectImports(rawEdges, resIdx, opts, hasLua);
    const { goFilesByDir, reexportsByFile, cHeaderImpls } = resIdx;
    const closureByFile = new Map();
    const goClosureByDir = new Map();
    for (const [dir, pkgSet] of goPkgSetByDir) {
        const closure = new Set(pkgSet);
        const seenDirs = new Set([dir]);
        for (const imp of pkgSet) {
            const oneHop = directImports.get(imp);
            if (oneHop) {
                for (const h of oneHop) {
                    closure.add(h);
                    if (h.endsWith(".go")) addGoPackageFiles(closure, h, goFilesByDir, seenDirs);
                }
            }
        }
        goClosureByDir.set(dir, closure);
    }
    for (const [dir, pkgFiles] of goFilesByDir) {
        const shared = goClosureByDir.get(dir);
        if (!shared?.size) continue;
        for (const f of pkgFiles) closureByFile.set(f, shared);
    }
    for (const [file, directSet] of directImports) {
        if (file.endsWith(".go") && goClosureByDir.has(posix.dirname(fastPosix(file)))) {
            const base = goClosureByDir.get(posix.dirname(fastPosix(file)));
            let needBfs = false;
            for (const imp of directSet) if (reexportsByFile.has(imp)) { needBfs = true; break; }
            if (!needBfs) { closureByFile.set(file, base); continue; }
            const closure = new Set(base);
            expandBarrelImportBfs(directSet, closure, resIdx, opts);
            closureByFile.set(file, closure);
            continue;
        }
        let closure = null, needBfs = false;
        const ensure = () => (closure ??= new Set(directSet));
        const seenGoDirs = goFilesByDir.size ? new Set() : null;
        for (const imp of directSet) {
            if (seenGoDirs && imp.endsWith(".go")) addGoPackageFiles(ensure(), imp, goFilesByDir, seenGoDirs);
            const oneHop = directImports.get(imp);
            if (oneHop) for (const h of oneHop) ensure().add(h);
            const paired = cHeaderImpls?.get(imp);
            if (paired) for (const impl of paired) ensure().add(impl);
            if (reexportsByFile.has(imp)) needBfs = true;
        }
        if (needBfs) expandBarrelImportBfs(directSet, ensure(), resIdx, opts);
        closureByFile.set(file, closure ?? directSet);
    }
    return closureByFile;
}

export function resolveImportTargetForFile(spec, file, resIdx, opts, isRustMod = false, isRustInclude = false) {
    const cache = isRustInclude ? null : (isRustMod ? resIdx.rustModTargetCache : resIdx.importTargetCache);
    let fileCache = cache?.get(file);
    if (fileCache) {
        const hit = fileCache.get(spec);
        if (hit !== undefined) return hit;
    }
    const result = dispatchLanguageImportTarget(spec, file, resIdx, opts, isRustMod, isRustInclude);
    if (cache) {
        if (!fileCache) { fileCache = new Map(); cache.set(file, fileCache); }
        fileCache.set(spec, result);
    }
    return result;
}

function dispatchLanguageImportTarget(spec, file, resIdx, opts, isRustMod, isRustInclude) {
    if (resIdx.hasGoModules && file.endsWith(".go")) return resolveGoImport(spec, opts.goModules, resIdx.goFilesByDir);
    if (file.endsWith(".java") || file.endsWith(".kt") || file.endsWith(".kts")) return resolveJavaImport(spec, resIdx.javaFilesBySuffix);
    if (C_EXT.test(file)) return resolveCInclude(spec, file, resIdx.byId, resIdx.cFilesBySuffix, resIdx.cIncludeDirs);
    if (file.endsWith(".rs")) {
        if (isRustInclude || spec.startsWith("./") || spec.startsWith("../")) {
            const relDir = posix.dirname(fastPosix(file));
            const clean = posix.normalize(relDir === "." ? spec : posix.join(relDir, spec)).replace(/^\.\//, "");
            return resIdx.byId.has(clean) ? clean : spec;
        }
        const effective = isRustMod ? `self::${spec}` : spec;
        const hit = resolveRustUse(effective, file, resIdx.byId, resIdx.rustCrateRoots, true, opts?.cargoCrates, resIdx.rustCrateRootFiles);
        return isRustMod && hit === effective ? spec : hit;
    }
    if (file.endsWith(".php")) return resolvePhpUse(spec, file, resIdx.byId, resIdx.phpFilesBySuffix, opts?.composerPsr4);
    if (SWIFT_EXT.test(file)) return resolveSwiftImport(spec, resIdx, opts?.swiftTargets);
    if (BREADTH_IMPORT_EXT.test(file)) return resolveBreadthImport(spec, file, resIdx, opts);
    return resolveJsOrPyImport(spec, file, resIdx.byId, opts);
}

function resolveReexportedSymbol(reexports, targetFile, name, kinds, resIdx, opts, nextVisited, matchDefault) {
    const wanted = matchDefault ? "default" : name;
    for (const r of reexports) {
        if (r.exportedName !== wanted) continue;
        const nextFile = resolveImportTargetForFile(r.specifier, targetFile, resIdx, opts);
        if (!resIdx.byId.has(nextFile)) continue;
        if (r.star) {
            const fNode = resIdx.byId.get(nextFile);
            if (fNode) return { node: fNode, typeOnly: Boolean(r.typeOnly) };
            continue;
        }
        const hit = resolveExportedSymbolInFile(nextFile, r.localName || wanted, kinds, resIdx, opts, nextVisited, Boolean(r.isDefault || r.localName === "default"));
        if (hit) return { node: hit.node, typeOnly: Boolean(r.typeOnly || hit.typeOnly) };
    }
    if (matchDefault) return null;
    const starHits = new Map();
    for (const r of reexports) {
        if (!r.star || r.exportedName) continue;
        const nextFile = resolveImportTargetForFile(r.specifier, targetFile, resIdx, opts);
        if (!resIdx.byId.has(nextFile)) continue;
        const hit = resolveExportedSymbolInFile(nextFile, name, kinds, resIdx, opts, nextVisited, false);
        if (!hit) continue;
        const prev = starHits.get(hit.node.id), combinedTypeOnly = Boolean(r.typeOnly || hit.typeOnly);
        if (!prev || (prev.typeOnly && !combinedTypeOnly)) starHits.set(hit.node.id, { node: hit.node, typeOnly: combinedTypeOnly });
    }
    return starHits.size === 1 ? [...starHits.values()][0] : null;
}

export function resolveExportedSymbolInFile(targetFile, name, kinds, resIdx, opts, visited = new Set(), isDefault = false) {
    if (visited.size >= MAX_BARREL_HOPS || visited.has(targetFile) || !resIdx.byId.has(targetFile)) return null;
    const matchDefault = isDefault || name === "default";
    const allInFile = preferConcreteDefs(matchDefault
        ? (resIdx.defaultExportsByFile?.get(targetFile) ?? [])
        : (lookupPerFileNodes(resIdx.perFileName, targetFile, name) ?? []));
    let cands = kinds ? allInFile.filter((n) => kinds.includes(n.kind)) : allInFile;
    if (cands.length === 0 && allInFile.length === 1) cands = allInFile;
    if (cands.length === 1) return { node: cands[0], typeOnly: false };
    if (cands.length > 1) return null;
    const reexports = resIdx.reexportsByFile?.get(targetFile);
    if (!reexports?.length) return null;
    const nextVisited = new Set(visited);
    nextVisited.add(targetFile);
    return resolveReexportedSymbol(reexports, targetFile, name, kinds, resIdx, opts, nextVisited, matchDefault);
}

// ── JS/TS/Python Import Resolution ───────────────────────────────────────────

function probeWithImportExts(prefix, byId) {
    for (let i = 0; i < IMPORT_EXTS.length; i++) if (byId.has(prefix + IMPORT_EXTS[i])) return prefix + IMPORT_EXTS[i];
    return null;
}

function probeImportPath(rawBase, byId, isPython = false) {
    const base = posix.normalize(rawBase).replace(/^\.\//, "").replace(/\/+$/, "");
    if (!base || base === ".") {
        return isPython ? (byId.has("__init__.py") ? "__init__.py" : byId.has("__init__.pyi") ? "__init__.pyi" : null) : probeWithImportExts("index", byId);
    }
    if (byId.has(base)) return base;
    const noExt = base.replace(/\.(js|jsx|mjs|cjs|mts|cts|ts|tsx|py|pyi)$/, "");
    return probeWithImportExts(noExt, byId)
        ?? probeWithImportExts(`${noExt}/index`, byId)
        ?? (byId.has(`${noExt}/__init__.py`) ? `${noExt}/__init__.py` : null)
        ?? (isPython && byId.has(`${noExt}/__init__.pyi`) ? `${noExt}/__init__.pyi` : null);
}

const PKG_COND_ORDER = ["source", "import", "default", "require", "module", "node", "browser", "types"];

function extractPackageTargets(entry) {
    if (!entry) return [];
    if (typeof entry === "string") return [entry];
    if (Array.isArray(entry)) return entry.flatMap(extractPackageTargets);
    if (typeof entry !== "object") return [];
    const out = [], seen = new Set();
    for (const k of PKG_COND_ORDER) if (k in entry) { seen.add(k); out.push(...extractPackageTargets(entry[k])); }
    for (const [k, v] of Object.entries(entry)) if (!seen.has(k)) out.push(...extractPackageTargets(v));
    return out;
}

function matchExportMap(map, key) {
    if (!map || typeof map !== "object") return [];
    if (key in map) return extractPackageTargets(map[key]);
    const matches = [];
    for (const [pattern, val] of Object.entries(map)) {
        if (!pattern.includes("*")) continue;
        const [prefix, suffix] = pattern.split("*");
        if (key.startsWith(prefix) && key.endsWith(suffix) && key.length >= prefix.length + suffix.length) {
            matches.push({ prefixLen: prefix.length, suffixLen: suffix.length, star: key.slice(prefix.length, key.length - suffix.length), val });
        }
    }
    matches.sort((a, b) => b.prefixLen - a.prefixLen || b.suffixLen - a.suffixLen);
    const out = [];
    for (const m of matches) {
        for (const t of extractPackageTargets(m.val)) out.push(t.replace(/\*/g, () => m.star));
    }
    return out;
}

function probePackageTargets(pkgDir, targets, byId) {
    for (const t of targets) {
        if (typeof t !== "string" || !t) continue;
        const direct = probeImportPath(pkgDir ? posix.join(pkgDir, t) : t, byId, false);
        if (direct) return direct;
        const srcMapped = t.replace(/^(?:\.\/)?(dist|build|lib|out)\//, "./src/");
        if (srcMapped !== t) {
            const fb = probeImportPath(pkgDir ? posix.join(pkgDir, srcMapped) : srcMapped, byId, false);
            if (fb) return fb;
        }
    }
    return null;
}

function resolvePythonImportSpec(spec, posixFile, byId, opts) {
    if (spec.startsWith(".")) {
        const m = /^(\.+)(.*)$/.exec(spec);
        if (!m) return spec;
        const dir = posix.dirname(posixFile);
        const up = m[1].length > 1 ? Array(m[1].length - 1).fill("..").join("/") : "";
        const baseDir = up ? posix.normalize(posix.join(dir, up)) : dir;
        const relSub = m[2] ? m[2].replace(/\./g, "/") : "";
        const base = relSub ? (baseDir === "." ? relSub : posix.join(baseDir, relSub)) : (baseDir === "." ? "" : baseDir);
        return probeImportPath(base, byId, true) ?? spec;
    }
    const slash = spec.replace(/\./g, "/"), fileDir = posix.dirname(posixFile);
    const bases = [slash, `src/${slash}`, ...(fileDir !== "." ? [`${fileDir}/${slash}`] : [])];
    for (const s of opts?.scopes ?? []) if (s.prefix) bases.push(`${s.prefix}/${slash}`, `${s.prefix}/src/${slash}`);
    for (const pr of opts?.pythonRoots ?? []) {
        const cleaned = pr.replace(/^\/+|\/+$/g, "");
        if (cleaned && cleaned !== ".") bases.push(`${cleaned}/${slash}`);
    }
    for (const cand of bases) { const hit = probeImportPath(cand, byId, true); if (hit) return hit; }
    return spec;
}

function resolveTsConfigPaths(spec, posixFile, byId, tsConfigs) {
    for (const cfg of tsConfigs) {
        const cfgDir = cfg.dir === "." ? "" : cfg.dir;
        if (cfgDir && !pathUnderPrefix(posixFile, cfgDir)) continue;
        const rawBase = cfg.baseUrl ? (cfgDir ? posix.join(cfgDir, cfg.baseUrl) : cfg.baseUrl) : cfgDir;
        const baseDir = rawBase === "." ? "" : posix.normalize(rawBase);
        if (cfg.paths && typeof cfg.paths === "object") {
            const exact = [], wildcards = [];
            for (const [pattern, targets] of Object.entries(cfg.paths)) {
                if (!Array.isArray(targets)) continue;
                if (pattern.includes("*")) {
                    const [pfx, sfx] = pattern.split("*");
                    if (!spec.startsWith(pfx) || !spec.endsWith(sfx) || spec.length < pfx.length + sfx.length) continue;
                    wildcards.push({ pfxLen: pfx.length, sfxLen: sfx.length, star: spec.slice(pfx.length, spec.length - sfx.length), targets });
                } else if (pattern === spec) {
                    exact.push({ star: null, targets });
                }
            }
            wildcards.sort((a, b) => b.pfxLen - a.pfxLen || b.sfxLen - a.sfxLen);
            for (const entry of [...exact, ...wildcards]) {
                for (const t of entry.targets) {
                    if (typeof t !== "string") continue;
                    const hasConfigDir = t.includes("${configDir}");
                    const mapped = hasConfigDir ? t.replace(/\$\{configDir\}/g, () => cfgDir || ".") : t;
                    const finalT = entry.star !== null ? mapped.replace(/\*/g, () => entry.star) : mapped;
                    // `${configDir}` expands relative to tsconfig dir (repo-root relative), not `baseUrl`.
                    const resolvedBase = hasConfigDir ? finalT : (baseDir ? posix.join(baseDir, finalT) : finalT);
                    const hit = probeImportPath(resolvedBase, byId, false);
                    if (hit) return hit;
                }
            }
        }
        if (cfg.baseUrl) {
            const hit = probeImportPath(baseDir ? posix.join(baseDir, spec) : spec, byId, false);
            if (hit) return hit;
        }
    }
    return null;
}

function resolveSelfPackageExport(spec, byId, packageConfigs) {
    for (const pkg of packageConfigs) {
        if (!pkg.name || (spec !== pkg.name && !spec.startsWith(`${pkg.name}/`))) continue;
        const pkgDir = pkg.dir === "." ? "" : pkg.dir;
        const subpath = spec === pkg.name ? "." : `./${spec.slice(pkg.name.length + 1)}`;
        if (pkg.exports) {
            const isSub = typeof pkg.exports === "object" && !Array.isArray(pkg.exports) && Object.keys(pkg.exports).some((k) => k.startsWith("."));
            const targets = isSub ? matchExportMap(pkg.exports, subpath) : (subpath === "." ? extractPackageTargets(pkg.exports) : []);
            const hit = probePackageTargets(pkgDir, targets, byId);
            if (hit) return hit;
        }
        if (subpath === ".") {
            const hit = probePackageTargets(pkgDir, [pkg.main, pkg.module, pkg.types], byId);
            if (hit) return hit;
        }
        const relSub = subpath === "." ? "" : subpath.slice(2);
        const fallbacks = subpath === "."
            ? [pkgDir ? `${pkgDir}/src/index` : "src/index", pkgDir ? `${pkgDir}/index` : "index"]
            : [pkgDir ? `${pkgDir}/${relSub}` : relSub, pkgDir ? `${pkgDir}/src/${relSub}` : `src/${relSub}`];
        for (const c of fallbacks) { const hit = probeImportPath(c, byId, false); if (hit) return hit; }
    }
    return null;
}

export function resolveJsOrPyImport(spec, file, byId, opts = {}) {
    const posixFile = fastPosix(file);
    if (PY_EXT.test(posixFile)) return resolvePythonImportSpec(spec, posixFile, byId, opts);
    const clean = typeof spec === "string" ? (spec.startsWith("#") ? spec.split("?")[0] : spec.split(/[?#]/)[0]) : spec;
    if (!clean) return spec;
    if (clean.startsWith(".")) {
        const dir = posix.dirname(posixFile);
        return probeImportPath(dir === "." ? posix.normalize(clean) : posix.normalize(posix.join(dir, clean)), byId, false) || spec;
    }
    if (clean.startsWith("#") && opts?.packageConfigs?.length) {
        for (const pkg of opts.packageConfigs) {
            const pkgDir = pkg.dir === "." ? "" : pkg.dir;
            if ((pkgDir && !pathUnderPrefix(posixFile, pkgDir)) || !pkg.imports || typeof pkg.imports !== "object") continue;
            const hit = probePackageTargets(pkgDir, matchExportMap(pkg.imports, clean), byId);
            if (hit) return hit;
        }
    }
    return (opts?.tsConfigs?.length && resolveTsConfigPaths(clean, posixFile, byId, opts.tsConfigs))
        || (opts?.packageConfigs?.length && resolveSelfPackageExport(clean, byId, opts.packageConfigs))
        || spec;
}

// ── Multi-Language Import Resolvers ──────────────────────────────────────────

function pickUniqueSuffixMatch(bySuffix, suffixes) {
    for (const suf of suffixes) {
        const hits = bySuffix.get(suf);
        if (hits?.length === 1) return hits[0];
    }
    return null;
}

function resolveJavaImport(spec, filesBySuffix) {
    const probe = (fqn) => {
        const base = fqn.split(".").join("/");
        return pickUniqueSuffixMatch(filesBySuffix, [`${base}.java`, `${base}.kt`, `${base}.kts`]);
    };
    const dot = spec.lastIndexOf(".");
    return probe(spec) ?? (dot > 0 ? probe(spec.slice(0, dot)) : null) ?? spec;
}

function resolveCInclude(spec, file, byId, bySuffix, cIncludeDirs = null) {
    const relJoin = posix.normalize(posix.join(posix.dirname(fastPosix(file)), spec));
    if (byId.has(relJoin)) return relJoin;
    const cleaned = spec.replace(/^\.?\//, "");
    if (byId.has(cleaned)) return cleaned;
    for (const incDir of cIncludeDirs ?? []) {
        const cand = incDir && incDir !== "." ? `${incDir}/${cleaned}` : cleaned;
        if (byId.has(cand)) return cand;
    }
    const hits = bySuffix.get(cleaned);
    if (hits?.length === 1) return hits[0];
    const incHits = hits?.filter((h) => h.startsWith("include/") || h.includes("/include/")) ?? [];
    return incHits.length === 1 ? incHits[0] : spec;
}

const cmpUtf16 = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const TF_EXT_RE = /\.(?:tf|tfvars|hcl)$/i;

function resolveSwiftImport(spec, resIdx, swiftTargets) {
    const modName = spec.split(".")[0], targetDir = swiftTargets?.get?.(modName);
    if (targetDir) {
        const files = (resIdx.filesByDir.get(targetDir) ?? []).filter((f) => SWIFT_EXT.test(f));
        if (files.length) return files.sort(cmpUtf16)[0];
        for (const [d, list] of resIdx.filesByDir) {
            if (!pathUnderPrefix(d, targetDir)) continue;
            const sw = list.filter((f) => SWIFT_EXT.test(f));
            if (sw.length) return sw.sort(cmpUtf16)[0];
        }
    }
    for (const [d, list] of resIdx.filesByDir) {
        if (d !== `Sources/${modName}` && !d.endsWith(`/Sources/${modName}`)) continue;
        const sw = list.filter((f) => SWIFT_EXT.test(f));
        if (sw.length) return sw.sort(cmpUtf16)[0];
    }
    const cand = resIdx.breadthFilesBySuffix.get(`${modName}.swift`);
    return cand?.length === 1 ? cand[0] : spec;
}

const resolveScala = (spec, resIdx) => {
    const s = spec.replace(/\./g, "/");
    return pickUniqueSuffixMatch(resIdx.breadthFilesBySuffix, [`${s}.scala`, `${s}.sc`, `${s}/package.scala`]);
};
const resolveElixir = (spec, resIdx) => {
    const mods = (resIdx.globalName.get(spec) ?? []).filter((n) => n.kind === "module" && (n.path.endsWith(".ex") || n.path.endsWith(".exs")));
    if (mods.length === 1) return mods[0].path;
    const snake = spec.split(".").map(camelToSnakePath).join("/");
    return pickUniqueSuffixMatch(resIdx.breadthFilesBySuffix, [`lib/${snake}.ex`, `${snake}.ex`]);
};
const resolveOcaml = (spec, resIdx) => {
    const head = spec.split(".")[0], lower = head ? `${head[0].toLowerCase()}${head.slice(1)}` : "";
    return pickUniqueSuffixMatch(resIdx.breadthFilesBySuffix, [`${lower}.ml`, `${lower}.mli`, `${head}.ml`, `${head}.mli`]);
};

const BREADTH_SUFFIX_RESOLVERS = {
    ".dart": (spec, resIdx, opts) => {
        if (!spec.startsWith("package:")) return null;
        const rest = spec.slice(8), slash = rest.indexOf("/");
        if (slash <= 0) return null;
        const pkgDir = opts?.dartPackages?.get?.(rest.slice(0, slash)), sub = rest.slice(slash + 1);
        if (pkgDir !== undefined) {
            const hit = pickUniqueSuffixMatch(resIdx.breadthFilesBySuffix, [pkgDir && pkgDir !== "." ? `${pkgDir}/lib/${sub}` : `lib/${sub}`]);
            if (hit) return hit;
        }
        const uniq = [...new Set([...(resIdx.breadthFilesBySuffix.get(`lib/${sub}`) ?? []), ...(resIdx.breadthFilesBySuffix.get(sub) ?? [])])];
        return uniq.length === 1 ? uniq[0] : null;
    },
    ".lua": (spec, resIdx) => {
        const s = spec.replace(/\./g, "/");
        for (const suf of [`${s}.lua`, `${s}/init.lua`, `lua/${s}.lua`]) {
            if (resIdx.byId.has(suf)) return suf;
            const hits = resIdx.breadthFilesBySuffix.get(suf);
            if (hits?.length === 1) return hits[0];
        }
        return null;
    },
    ".rb": (spec, resIdx) => {
        const z = spec.includes("::") ? spec.split("::").map(camelToSnakePath).join("/") : spec;
        return pickUniqueSuffixMatch(resIdx.breadthFilesBySuffix, [spec.endsWith(".rb") ? spec : `${spec}.rb`, `lib/${z}.rb`, `${z}.rb`]);
    },
    ".cs": (spec, resIdx) => {
        const ns = resIdx.csNamespaceFiles?.get(spec);
        if (ns?.length) return ns.length === 1 ? ns[0] : [...ns].sort(cmpUtf16)[0];
        const mods = (resIdx.globalName.get(spec) ?? []).filter((n) => n.path.endsWith(".cs") && (n.kind === "module" || n.kind === "class"));
        if (mods.length === 1) return mods[0].path;
        if (mods.length > 1) return null;
        const s = spec.replace(/\./g, "/");
        const dirMatches = [];
        for (const [d, list] of resIdx.filesByDir) {
            if (d === s || d.endsWith(`/${s}`)) for (const x of list) if (x.endsWith(".cs")) dirMatches.push(x);
        }
        if (dirMatches.length === 1) return dirMatches[0];
        if (dirMatches.length > 1) return null;
        return pickUniqueSuffixMatch(resIdx.breadthFilesBySuffix, [`${s}.cs`]);
    },
    ".ex": resolveElixir, ".exs": resolveElixir,
    ".ml": resolveOcaml, ".mli": resolveOcaml,
    ".scala": resolveScala, ".sc": resolveScala,
    ".sol": (spec, resIdx, opts) => {
        for (const rm of opts?.foundryRemappings ?? []) {
            if (!spec.startsWith(rm.prefix)) continue;
            const mapped = `${rm.target.replace(/\/$/, "")}/${spec.slice(rm.prefix.length)}`;
            if (resIdx.byId.has(mapped)) return mapped;
            const hits = resIdx.breadthFilesBySuffix.get(mapped);
            if (hits?.length === 1) return hits[0];
        }
        return null;
    },
    ".hs": (spec, resIdx) => { const s = spec.replace(/\./g, "/"); return pickUniqueSuffixMatch(resIdx.breadthFilesBySuffix, [`src/${s}.hs`, `${s}.hs`]); },
    ".gleam": (spec, resIdx) => pickUniqueSuffixMatch(resIdx.breadthFilesBySuffix, [`src/${spec}.gleam`, `${spec}.gleam`]),
    ".proto": (spec, resIdx) => pickUniqueSuffixMatch(resIdx.breadthFilesBySuffix, [spec]),
    ".zig": (spec, resIdx) => pickUniqueSuffixMatch(resIdx.breadthFilesBySuffix, [spec.endsWith(".zig") ? spec : `${spec}.zig`]),
};

function resolveBreadthImport(spec, file, resIdx, opts) {
    const dir = posix.dirname(fastPosix(file)), ext = posix.extname(file).toLowerCase(), clean = spec.trim();
    if (clean.startsWith(".") || clean.includes("/") || ext === ".sol") {
        const relJoin = posix.normalize(posix.join(dir, clean));
        if (resIdx.byId.has(relJoin)) return relJoin;
        if ((ext === ".tf" || ext === ".tfvars" || ext === ".hcl") && resIdx.filesByDir) {
            const df = (resIdx.filesByDir.get(relJoin) ?? []).filter((f) => TF_EXT_RE.test(f));
            if (df.length) return df.find((f) => posix.basename(f) === "main.tf") ?? df.sort(cmpUtf16)[0];
        }
        if (!posix.extname(relJoin) && BREADTH_REL_EXT_MAP[ext]) {
            for (const sfx of BREADTH_REL_EXT_MAP[ext]) if (resIdx.byId.has(`${relJoin}${sfx}`)) return `${relJoin}${sfx}`;
        }
    }
    if (CLJ_EXTS.includes(ext)) {
        const s = clean.replace(/\./g, "/").replace(/-/g, "_");
        return pickUniqueSuffixMatch(resIdx.breadthFilesBySuffix, CLJ_EXTS.map((e) => `${s}${e}`)) ?? clean;
    }
    const hit = BREADTH_SUFFIX_RESOLVERS[ext]?.(clean, resIdx, opts)
        ?? (BREADTH_RAW_PATH_EXTS.has(ext) ? pickUniqueSuffixMatch(resIdx.breadthFilesBySuffix, [clean.replace(/^\.?\//, "")]) : null);
    return hit ?? clean;
}

function resolvePhpUse(spec, file, byId, bySuffix, composerPsr4) {
    if (spec.endsWith(".php") || spec.startsWith(".")) {
        const norm = posix.normalize(posix.join(posix.dirname(fastPosix(file)), spec));
        if (byId.has(norm)) return norm;
        const hit = pickUniqueSuffixMatch(bySuffix, [spec.replace(/^\.?\//, "")]);
        if (hit) return hit;
    }
    for (const entry of composerPsr4 ?? []) {
        if (!spec.startsWith(entry.prefix)) continue;
        const rest = spec.slice(entry.prefix.length).replace(/\\/g, "/");
        const cand = entry.dir && entry.dir !== "." ? `${entry.dir.replace(/\/$/, "")}/${rest}.php` : `${rest}.php`;
        if (byId.has(cand)) return cand;
    }
    const parts = spec.split("\\").filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
        const hits = bySuffix.get(`${parts.slice(i).join("/")}.php`);
        if (hits?.length === 1) return hits[0];
        if (hits?.length > 1) break;
    }
    return spec;
}

function rustModuleDirForFile(fpath, crateRootFiles = null) {
    const dir = posix.dirname(fpath) === "." ? "" : posix.dirname(fpath), base = posix.basename(fpath);
    if (base === "mod.rs" || base === "lib.rs" || base === "main.rs" || crateRootFiles?.has?.(fpath) ||
        /^(?:.*\/)?(?:src\/bin|examples|tests)\/[^/]+\.rs$/.test(fpath)) return dir;
    const stem = base.replace(/\.rs$/i, "");
    return dir ? `${dir}/${stem}` : stem;
}

function resolveRustModuleCandidates(baseDir, segs, rootFallbackRels, byId) {
    const candFor = (rel) => (baseDir === "" ? rel : `${baseDir}/${rel}`);
    for (let k = segs.length; k >= 1; k--) {
        const modPath = segs.slice(0, k).join("/");
        const hits = [`${modPath}.rs`, `${modPath}/mod.rs`].map(candFor).filter((c) => byId.has(c));
        if (hits.length === 1) return hits[0];
        if (hits.length > 1) return null;
    }
    if (segs.length <= 1 && rootFallbackRels.length) {
        const hit = rootFallbackRels.find((c) => byId.has(c)); // The library comes before the program.
        if (hit) return hit;
    }
    return null;
}

function resolveRustRelativeUse(normSpec, fpath, byId, owningRoot, crateRootFiles) {
    const parts = normSpec.split("/").filter(Boolean), fallback = parts.join("::");
    let cur = rustModuleDirForFile(fpath, crateRootFiles), idx = 0;
    while (idx < parts.length && (parts[idx] === "self" || parts[idx] === "super")) {
        if (parts[idx] === "super") {
            if (cur === "" || (owningRoot !== null && cur === owningRoot)) return fallback;
            const slash = cur.lastIndexOf("/");
            cur = slash >= 0 ? cur.slice(0, slash) : "";
            if (owningRoot !== null && cur !== owningRoot && !pathUnderPrefix(cur, owningRoot)) return fallback;
        }
        idx++;
    }
    const fallbacks = owningRoot !== null && cur === owningRoot
        ? [cur ? `${cur}/lib.rs` : "lib.rs", cur ? `${cur}/main.rs` : "main.rs"]
        : cur ? [`${cur}.rs`, `${cur}/mod.rs`] : ["lib.rs", "main.rs", "mod.rs"];
    return resolveRustModuleCandidates(cur, parts.slice(idx), fallbacks, byId) ?? fallback;
}

export function resolveRustUse(spec, file, byId, crateRoots, crateRootsSorted = false, cargoCrates = null, crateRootFiles = null) {
    let roots = crateRoots;
    if (!roots) {
        roots = [];
        for (const k of byId?.keys?.() ?? []) {
            if (typeof k !== "string" || k.includes("#")) continue;
            const p = fastPosix(k);
            if (p === "lib.rs" || p === "main.rs") roots.push("");
            else if (p.endsWith("/lib.rs") || p.endsWith("/main.rs")) roots.push(posix.dirname(p));
        }
    }
    const normSpec = spec.trim().replace(/::/g, "/").replace(/\/+$/, ""), fpath = fastPosix(file);
    const owningRoot = crateRootsSorted
        ? (roots.find((r) => pathUnderPrefix(fpath, r)) ?? null)
        : (roots.filter((r) => pathUnderPrefix(fpath, r)).sort((a, b) => b.length - a.length)[0] ?? null);
    if (normSpec === "self" || normSpec.startsWith("self/") || normSpec === "super" || normSpec.startsWith("super/")) {
        return resolveRustRelativeUse(normSpec, fpath, byId, owningRoot, crateRootFiles);
    }
    const firstSeg = normSpec.split("/")[0];
    if (firstSeg && firstSeg !== "crate" && cargoCrates?.get?.(firstSeg) !== undefined) {
        const info = cargoCrates.get(firstSeg);
        const tRoot = typeof info === "string" ? info : info.dir, custom = typeof info === "object" ? info.libFile : null;
        const wsHit = resolveRustModuleCandidates(tRoot, normSpec.split("/").slice(1), [...(custom ? [custom] : []), tRoot ? `${tRoot}/lib.rs` : "lib.rs", tRoot ? `${tRoot}/main.rs` : "main.rs"], byId);
        if (wsHit) return wsHit;
    }
    if (firstSeg && firstSeg !== "crate") {
        const curModDir = rustModuleDirForFile(fpath, crateRootFiles);
        if (curModDir !== owningRoot) {
            const localHit = resolveRustModuleCandidates(curModDir, normSpec.split("/").filter(Boolean), [], byId);
            if (localHit) return localHit;
        }
    }
    const full = normSpec.replace(/^crate\/?/, ""), fallback = full === "" ? "crate" : `crate::${full.replace(/\//g, "::")}`;
    if (owningRoot === null) return fallback;
    const custom = crateRootFiles ? [...crateRootFiles].filter((rf) => posix.dirname(rf) === (owningRoot || ".")) : [];
    const rootFiles = [...new Set([...custom, owningRoot ? `${owningRoot}/lib.rs` : "lib.rs", owningRoot ? `${owningRoot}/main.rs` : "main.rs"])];
    return resolveRustModuleCandidates(owningRoot, full === "" ? [] : full.split("/"), rootFiles, byId) ?? fallback;
}

function resolveGoImport(spec, modules, filesByDir) {
    let best = null;
    const consider = (hit) => {
        const matchLen = spec.length - hit.subpath.length;
        if (!best || matchLen > best.matchLen) best = { ...hit, matchLen };
    };
    for (const mod of modules) {
        if (spec === mod.module || spec.startsWith(`${mod.module}/`)) {
            consider({ mod, subpath: spec === mod.module ? "" : spec.slice(mod.module.length + 1), baseDir: mod.dir });
        }
        for (const rep of mod.replaces ?? []) {
            if (spec === rep.old || spec.startsWith(`${rep.old}/`)) {
                consider({ mod, subpath: spec === rep.old ? "" : spec.slice(rep.old.length + 1), baseDir: posix.normalize(posix.join(mod.dir, rep.local)) });
            }
        }
    }
    const files = best ? filesByDir.get(posix.normalize(posix.join(best.baseDir, best.subpath))) : null;
    return files?.length ? (files.find((f) => !f.endsWith("_test.go")) ?? files[0]) : spec;
}
