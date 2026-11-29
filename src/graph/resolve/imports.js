import { posix } from "node:path";
import { ensureMapSet } from "../../util/id.js";
import { pathUnderPrefix, toPosixPath } from "../../util/paths.js";

const IMPORT_EXTS = [
    ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".d.ts",
    ".py", ".pyi", ".r", ".R", ".vue", ".svelte", ".astro",
];
const MAX_BARREL_HOPS = 6;
export const C_EXT = /\.(c|h|cc|cpp|cxx|hpp|hh|hxx|inl|ipp|tpp|ixx|c\+\+|h\+\+|m|mm|cu|cuh)$/i;
export const C_SOURCE_EXT = /\.(c|cc|cpp|cxx|c\+\+|m|mm|cu)$/i;
export const C_HEADER_EXT = /\.(h|hh|hpp|hxx|h\+\+|inl|ipp|tpp|cuh)$/i;
export const PY_EXT = /\.pyi?$/i;
export const SWIFT_EXT = /\.swift$/i;
export const BREADTH_IMPORT_EXT = /\.(?:rb|cs|scala|sc|ex|exs|dart|lua|clj|cljc|cljs|nix|sol|ml|mli|zig|sh|bash|zsh|tf|tfvars|hcl|proto|hs|gleam)$/i;
const CLJ_EXTS = new Set([".clj", ".cljc", ".cljs"]);

const BREADTH_REL_EXT_MAP = {
    ".rb": [".rb"],
    ".lua": [".lua", "/init.lua"],
    ".nix": [".nix", "/default.nix"],
    ".dart": [".dart"],
    ".sol": [".sol"],
    ".zig": [".zig"],
    ".sh": [".sh"],
    ".bash": [".bash", ".sh"],
    ".zsh": [".zsh", ".sh"],
    ".proto": [".proto"],
    ".ml": [".ml", ".mli"],
    ".mli": [".mli", ".ml"],
    ".gleam": [".gleam"],
};

function fastPosix(p) {
    return p && p.indexOf("\\") !== -1 ? toPosixPath(p) : p;
}

function camelToSnakePath(name) {
    return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

export function isLuauModeEdge(e, byId) {
    if (!e?.file)
        return false;
    if (e.file.endsWith(".luau"))
        return true;
    return Boolean(byId.get(e.file)?.luauMode);
}

function addGoPackageFiles(set, filePath, goFilesByDir) {
    if (!filePath?.endsWith(".go") || !goFilesByDir?.size)
        return;
    const pkgFiles = goFilesByDir.get(posix.dirname(fastPosix(filePath)));
    if (!pkgFiles)
        return;
    for (let i = 0; i < pkgFiles.length; i++) {
        const pf = pkgFiles[i];
        if (!pf.endsWith("_test.go"))
            set.add(pf);
    }
}

function recordMatchedImportTarget(e, target, directImports, resIdx) {
    const { byId, goFilesByDir, cHeaderImpls, csNamespaceFiles } = resIdx;
    const set = ensureMapSet(directImports, e.file);
    if (goFilesByDir.size > 0)
        addGoPackageFiles(set, e.file, goFilesByDir);
    if (!byId.has(target))
        return;
    set.add(target);
    if (goFilesByDir.size > 0)
        addGoPackageFiles(set, target, goFilesByDir);
    if (C_SOURCE_EXT.test(e.file) && C_HEADER_EXT.test(target)) {
        const srcStem = posix.basename(e.file, posix.extname(e.file));
        const hdrStem = posix.basename(target, posix.extname(target));
        if (srcStem === hdrStem)
            ensureMapSet(cHeaderImpls, target).add(e.file);
    }
    if (e.file.endsWith(".cs") && csNamespaceFiles?.has(e.specifier)) {
        for (const csFile of csNamespaceFiles.get(e.specifier))
            set.add(csFile);
    }
}

export function collectDirectImports(rawEdges, resIdx, opts, hasLua = true) {
    const directImports = new Map();
    for (let i = 0; i < rawEdges.length; i++) {
        const e = rawEdges[i];
        if (e.relation !== "imports" || !e.specifier || !e.file)
            continue;
        if (hasLua && isLuauModeEdge(e, resIdx.byId))
            continue;
        const target = resolveImportTargetForFile(e.specifier, e.file, resIdx, opts, e.isRustMod);
        if (e.optionalSubmodule && !resIdx.byId.has(target))
            continue;
        recordMatchedImportTarget(e, target, directImports, resIdx);
    }
    return directImports;
}

function addPairedCImpls(closure, target, cHeaderImpls) {
    const pairedImpls = cHeaderImpls?.get(target);
    if (!pairedImpls)
        return;
    for (const impl of pairedImpls)
        closure.add(impl);
}

function expandBarrelImportBfs(directSet, closure, resIdx, opts) {
    const { byId, goFilesByDir, reexportsByFile, cHeaderImpls } = resIdx;
    const queue = [];
    const visitedBarrels = new Set();
    for (const imp of directSet) {
        if (reexportsByFile.has(imp)) {
            queue.push({ path: imp, hops: 0 });
            visitedBarrels.add(imp);
        }
    }
    for (let head = 0; head < queue.length; head++) {
        const { path: cur, hops } = queue[head];
        if (hops >= MAX_BARREL_HOPS)
            continue;
        const reexports = reexportsByFile.get(cur) ?? [];
        for (let i = 0; i < reexports.length; i++) {
            const next = resolveImportTargetForFile(reexports[i].specifier, cur, resIdx, opts);
            if (!byId.has(next))
                continue;
            closure.add(next);
            if (goFilesByDir.size > 0)
                addGoPackageFiles(closure, next, goFilesByDir);
            addPairedCImpls(closure, next, cHeaderImpls);
            if (!visitedBarrels.has(next)) {
                visitedBarrels.add(next);
                queue.push({ path: next, hops: hops + 1 });
            }
        }
    }
}

function expandSingleFileImportClosure(directSet, directImports, resIdx, opts) {
    const { reexportsByFile, cHeaderImpls } = resIdx;
    let closure = null;
    const ensureClosure = () => (closure ??= new Set(directSet));
    let needBfs = false;
    for (const imp of directSet) {
        const oneHop = directImports.get(imp);
        if (oneHop) {
            const c = ensureClosure();
            for (const hop of oneHop)
                c.add(hop);
        }
        const paired = cHeaderImpls?.get(imp);
        if (paired) {
            addPairedCImpls(ensureClosure(), imp, cHeaderImpls);
        }
        if (reexportsByFile.has(imp))
            needBfs = true;
    }
    if (needBfs)
        expandBarrelImportBfs(directSet, ensureClosure(), resIdx, opts);
    return closure ?? directSet;
}

export function buildImportedFilesClosure(rawEdges, resIdx, opts, hasLua = true) {
    const directImports = collectDirectImports(rawEdges, resIdx, opts, hasLua);
    const closureByFile = new Map();
    for (const [file, directSet] of directImports) {
        closureByFile.set(file, expandSingleFileImportClosure(directSet, directImports, resIdx, opts));
    }
    return closureByFile;
}

export function preferConcreteDefs(list) {
    if (!list || list.length <= 1)
        return list;
    let hasDecl = false;
    let hasConcrete = false;
    for (let i = 0; i < list.length; i++) {
        if (list[i].declaration)
            hasDecl = true;
        else
            hasConcrete = true;
    }
    if (!hasDecl || !hasConcrete)
        return list;
    return list.filter((n) => !n.declaration);
}

export function resolveImportTargetForFile(spec, file, resIdx, opts, isRustMod = false) {
    const cache = isRustMod ? resIdx.rustModTargetCache : resIdx.importTargetCache;
    let fileCache = cache?.get(file);
    if (fileCache) {
        const hit = fileCache.get(spec);
        if (hit !== undefined)
            return hit;
    }
    let result;
    if (resIdx.hasGoModules && file.endsWith(".go"))
        result = resolveGoImport(spec, opts.goModules, resIdx.goFilesByDir);
    else if (file.endsWith(".java") || file.endsWith(".kt") || file.endsWith(".kts"))
        result = resolveJavaImport(spec, resIdx.javaFilesBySuffix);
    else if (C_EXT.test(file))
        result = resolveCInclude(spec, file, resIdx.byId, resIdx.cFilesBySuffix);
    else if (file.endsWith(".rs")) {
        if (isRustMod) {
            const hit = resolveRustUse(`self::${spec}`, file, resIdx.byId, resIdx.rustCrateRoots, true, opts?.cargoCrates);
            result = hit === `self::${spec}` ? spec : hit;
        }
        else {
            result = resolveRustUse(spec, file, resIdx.byId, resIdx.rustCrateRoots, true, opts?.cargoCrates);
        }
    }
    else if (file.endsWith(".php"))
        result = resolvePhpUse(spec, file, resIdx.byId, resIdx.phpFilesBySuffix, opts?.composerPsr4);
    else if (SWIFT_EXT.test(file))
        result = resolveSwiftImport(spec, resIdx, opts?.swiftTargets);
    else if (BREADTH_IMPORT_EXT.test(file))
        result = resolveBreadthImport(spec, file, resIdx, opts);
    else
        result = resolveImport(spec, file, resIdx.byId, resIdx, opts);
    if (cache) {
        if (!fileCache) {
            fileCache = new Map();
            cache.set(file, fileCache);
        }
        fileCache.set(spec, result);
    }
    return result;
}

function resolveNamedReexports(reexports, targetFile, wantedExportName, kinds, resIdx, opts, nextVisited) {
    for (let i = 0; i < reexports.length; i++) {
        const r = reexports[i];
        if (r.exportedName !== wantedExportName)
            continue;
        const nextFile = resolveImportTargetForFile(r.specifier, targetFile, resIdx, opts);
        if (!resIdx.byId.has(nextFile))
            continue;
        if (r.star) {
            const targetFileNode = resIdx.byId.get(nextFile);
            if (targetFileNode)
                return { node: targetFileNode, typeOnly: Boolean(r.typeOnly) };
            continue;
        }
        const nextIsDefault = Boolean(r.isDefault || r.localName === "default");
        const hit = resolveExportedSymbolInFile(nextFile, r.localName || wantedExportName, kinds, resIdx, opts, nextVisited, nextIsDefault);
        if (hit)
            return { node: hit.node, typeOnly: Boolean(r.typeOnly || hit.typeOnly) };
    }
    return null;
}

function resolveStarReexports(reexports, targetFile, name, kinds, resIdx, opts, nextVisited) {
    const starHits = new Map();
    for (let i = 0; i < reexports.length; i++) {
        const r = reexports[i];
        if (!r.star || r.exportedName)
            continue;
        const nextFile = resolveImportTargetForFile(r.specifier, targetFile, resIdx, opts);
        if (!resIdx.byId.has(nextFile))
            continue;
        const hit = resolveExportedSymbolInFile(nextFile, name, kinds, resIdx, opts, nextVisited, false);
        if (!hit)
            continue;
        const prev = starHits.get(hit.node.id);
        const combinedTypeOnly = Boolean(r.typeOnly || hit.typeOnly);
        if (!prev || (prev.typeOnly && !combinedTypeOnly))
            starHits.set(hit.node.id, { node: hit.node, typeOnly: combinedTypeOnly });
    }
    return starHits.size === 1 ? [...starHits.values()][0] : null;
}

export function lookupPerFileNodes(perFileName, file, name) {
    const entry = perFileName?.get(file);
    if (!entry)
        return undefined;
    if (!Array.isArray(entry))
        return entry.get(name);
    let hits = null;
    for (let i = 0; i < entry.length; i++) {
        const n = entry[i];
        if (n.name === name)
            (hits ??= []).push(n);
    }
    return hits ?? undefined;
}

export function resolveExportedSymbolInFile(targetFile, name, kinds, resIdx, opts, visited = new Set(), isDefault = false) {
    if (visited.size >= MAX_BARREL_HOPS || visited.has(targetFile) || !resIdx.byId.has(targetFile))
        return null;
    const matchDefault = isDefault || name === "default";
    const allInFile = preferConcreteDefs(matchDefault
        ? (resIdx.defaultExportsByFile?.get(targetFile) ?? [])
        : (lookupPerFileNodes(resIdx.perFileName, targetFile, name) ?? []));
    let candidates = kinds ? allInFile.filter((n) => kinds.includes(n.kind)) : allInFile;
    if (candidates.length === 0 && allInFile.length === 1)
        candidates = allInFile;
    if (candidates.length === 1)
        return { node: candidates[0], typeOnly: false };
    if (candidates.length > 1)
        return null;
    const reexports = resIdx.reexportsByFile?.get(targetFile);
    if (!reexports || reexports.length === 0)
        return null;
    const nextVisited = new Set(visited);
    nextVisited.add(targetFile);
    const namedHit = resolveNamedReexports(reexports, targetFile, matchDefault ? "default" : name, kinds, resIdx, opts, nextVisited);
    if (namedHit || matchDefault)
        return namedHit;
    return resolveStarReexports(reexports, targetFile, name, kinds, resIdx, opts, nextVisited);
}

function probeImportPath(rawBase, byId, isPython = false) {
    const base = posix.normalize(rawBase).replace(/^\.\//, "");
    if (!base || base === ".") {
        if (isPython && byId.has("__init__.py"))
            return "__init__.py";
        return null;
    }
    if (byId.has(base))
        return base;
    const noExt = base.replace(/\.(js|jsx|mjs|cjs|mts|cts|ts|tsx|py|pyi)$/, "");
    for (let i = 0; i < IMPORT_EXTS.length; i++) {
        const c = noExt + IMPORT_EXTS[i];
        if (byId.has(c))
            return c;
    }
    for (let i = 0; i < IMPORT_EXTS.length; i++) {
        const c = `${noExt}/index${IMPORT_EXTS[i]}`;
        if (byId.has(c))
            return c;
    }
    if (byId.has(`${noExt}/__init__.py`))
        return `${noExt}/__init__.py`;
    if (isPython && byId.has(`${noExt}/__init__.pyi`))
        return `${noExt}/__init__.pyi`;
    return null;
}

function extractPackageTargets(entry) {
    if (!entry)
        return [];
    if (typeof entry === "string")
        return [entry];
    if (Array.isArray(entry))
        return entry.flatMap((item) => extractPackageTargets(item));
    if (typeof entry === "object") {
        const order = ["source", "import", "default", "require", "module", "node", "browser", "types"];
        const out = [];
        const seen = new Set();
        for (const k of order) {
            if (k in entry) {
                seen.add(k);
                out.push(...extractPackageTargets(entry[k]));
            }
        }
        for (const [k, v] of Object.entries(entry)) {
            if (!seen.has(k))
                out.push(...extractPackageTargets(v));
        }
        return out;
    }
    return [];
}

function matchExportMap(map, key) {
    if (!map || typeof map !== "object")
        return [];
    if (key in map)
        return extractPackageTargets(map[key]);
    const out = [];
    for (const [pattern, val] of Object.entries(map)) {
        if (!pattern.includes("*"))
            continue;
        const [prefix, suffix] = pattern.split("*");
        if (key.startsWith(prefix) && key.endsWith(suffix) && key.length >= prefix.length + suffix.length) {
            const star = key.slice(prefix.length, key.length - suffix.length);
            for (const t of extractPackageTargets(val))
                out.push(t.replace(/\*/g, star));
        }
    }
    return out;
}

function probePackageTarget(pkgDir, target, byId) {
    const joined = pkgDir ? posix.join(pkgDir, target) : target;
    const direct = probeImportPath(joined, byId, false);
    if (direct)
        return direct;
    const srcMapped = target.replace(/^(?:\.\/)?(dist|build|lib|out)\//, "./src/");
    if (srcMapped !== target) {
        const fallback = probeImportPath(pkgDir ? posix.join(pkgDir, srcMapped) : srcMapped, byId, false);
        if (fallback)
            return fallback;
    }
    return null;
}

function resolveRelativePythonSpec(spec, posixFile, byId) {
    const m = /^(\.+)(.*)$/.exec(spec);
    if (!m)
        return spec;
    const dots = m[1].length;
    const rest = m[2];
    const dir = posix.dirname(posixFile);
    const up = dots > 1 ? Array(dots - 1).fill("..").join("/") : "";
    const baseDir = up ? posix.normalize(posix.join(dir, up)) : dir;
    const relSub = rest ? rest.replace(/\./g, "/") : "";
    const targetBase = relSub
        ? (baseDir === "." ? relSub : posix.join(baseDir, relSub))
        : (baseDir === "." ? "" : baseDir);
    return probeImportPath(targetBase, byId, true) ?? spec;
}

function resolvePythonImportSpec(spec, posixFile, byId, opts) {
    if (spec.startsWith("."))
        return resolveRelativePythonSpec(spec, posixFile, byId);
    const slashSpec = spec.replace(/\./g, "/");
    const fileDir = posix.dirname(posixFile);
    const pyBases = [slashSpec, `src/${slashSpec}`, ...(fileDir !== "." ? [`${fileDir}/${slashSpec}`] : [])];
    for (const s of opts?.scopes ?? []) {
        if (s.prefix)
            pyBases.push(`${s.prefix}/${slashSpec}`, `${s.prefix}/src/${slashSpec}`);
    }
    for (const pr of opts?.pythonRoots ?? []) {
        const cleaned = pr.replace(/^\/+|\/+$/g, "");
        if (cleaned && cleaned !== ".")
            pyBases.push(`${cleaned}/${slashSpec}`);
    }
    for (const cand of pyBases) {
        const hit = probeImportPath(cand, byId, true);
        if (hit)
            return hit;
    }
    return spec;
}

function resolveTsConfigWildcardPattern(spec, pattern, targets, baseDir, byId) {
    const [prefix, suffix] = pattern.split("*");
    if (!spec.startsWith(prefix) || !spec.endsWith(suffix) || spec.length < prefix.length + suffix.length)
        return null;
    const star = spec.slice(prefix.length, spec.length - suffix.length);
    for (const t of targets) {
        if (typeof t !== "string")
            continue;
        const mapped = t.replace(/\*/g, star);
        const hit = probeImportPath(baseDir ? posix.join(baseDir, mapped) : mapped, byId, false);
        if (hit)
            return hit;
    }
    return null;
}

function resolveTsConfigExactPattern(targets, baseDir, byId) {
    for (const t of targets) {
        if (typeof t !== "string")
            continue;
        const hit = probeImportPath(baseDir ? posix.join(baseDir, t) : t, byId, false);
        if (hit)
            return hit;
    }
    return null;
}

function resolveTsConfigForEntry(spec, cfg, baseDir, byId) {
    if (cfg.paths && typeof cfg.paths === "object") {
        for (const [pattern, targets] of Object.entries(cfg.paths)) {
            if (!Array.isArray(targets))
                continue;
            const hit = pattern.includes("*")
                ? resolveTsConfigWildcardPattern(spec, pattern, targets, baseDir, byId)
                : pattern === spec
                    ? resolveTsConfigExactPattern(targets, baseDir, byId)
                    : null;
            if (hit)
                return hit;
        }
    }
    if (cfg.baseUrl)
        return probeImportPath(baseDir ? posix.join(baseDir, spec) : spec, byId, false);
    return null;
}

function resolveTsConfigPaths(spec, posixFile, byId, tsConfigs) {
    for (const cfg of tsConfigs) {
        const cfgDir = cfg.dir === "." ? "" : cfg.dir;
        if (cfgDir && !pathUnderPrefix(posixFile, cfgDir))
            continue;
        const rawBase = cfg.baseUrl ? (cfgDir ? posix.join(cfgDir, cfg.baseUrl) : cfg.baseUrl) : cfgDir;
        const baseDir = rawBase === "." ? "" : posix.normalize(rawBase);
        const hit = resolveTsConfigForEntry(spec, cfg, baseDir, byId);
        if (hit)
            return hit;
    }
    return null;
}

function resolvePackageExportsTargets(pkgExports, subpath) {
    if (typeof pkgExports === "string" || Array.isArray(pkgExports))
        return subpath === "." ? extractPackageTargets(pkgExports) : [];
    if (typeof pkgExports !== "object")
        return [];
    const isSubpathMap = Object.keys(pkgExports).some((k) => k.startsWith("."));
    if (isSubpathMap)
        return matchExportMap(pkgExports, subpath);
    return subpath === "." ? extractPackageTargets(pkgExports) : [];
}

function probeSelfPackageEntry(pkg, spec, byId) {
    if (!pkg.name || (spec !== pkg.name && !spec.startsWith(`${pkg.name}/`)))
        return null;
    const pkgDir = pkg.dir === "." ? "" : pkg.dir;
    const subpath = spec === pkg.name ? "." : `./${spec.slice(pkg.name.length + 1)}`;
    if (pkg.exports) {
        for (const t of resolvePackageExportsTargets(pkg.exports, subpath)) {
            const hit = probePackageTarget(pkgDir, t, byId);
            if (hit)
                return hit;
        }
    }
    const relSub = subpath === "." ? "" : subpath.slice(2);
    const entryFields = subpath === "." ? [pkg.main, pkg.module, pkg.types].filter((x) => typeof x === "string" && x) : [];
    const fallbackCands = subpath === "."
        ? [
            ...entryFields.map((e) => (pkgDir ? posix.join(pkgDir, e) : e)),
            pkgDir ? `${pkgDir}/src/index` : "src/index",
            pkgDir ? `${pkgDir}/index` : "index",
        ]
        : [pkgDir ? `${pkgDir}/${relSub}` : relSub, pkgDir ? `${pkgDir}/src/${relSub}` : `src/${relSub}`];
    for (const c of fallbackCands) {
        const hit = probeImportPath(c, byId, false);
        if (hit)
            return hit;
    }
    return null;
}

function resolveSelfPackageExport(spec, byId, packageConfigs) {
    for (const pkg of packageConfigs) {
        const hit = probeSelfPackageEntry(pkg, spec, byId);
        if (hit)
            return hit;
    }
    return null;
}

function resolvePackageSubpathImport(spec, posixFile, byId, packageConfigs) {
    for (const pkg of packageConfigs) {
        const pkgDir = pkg.dir === "." ? "" : pkg.dir;
        if (pkgDir && !pathUnderPrefix(posixFile, pkgDir))
            continue;
        if (!pkg.imports || typeof pkg.imports !== "object")
            continue;
        for (const t of matchExportMap(pkg.imports, spec)) {
            const hit = probePackageTarget(pkgDir, t, byId);
            if (hit)
                return hit;
        }
    }
    return null;
}

function resolveImport(spec, file, byId, _resIdx = null, opts = {}) {
    const posixFile = fastPosix(file);
    if (PY_EXT.test(posixFile))
        return resolvePythonImportSpec(spec, posixFile, byId, opts);
    if (spec.startsWith(".")) {
        const dir = posix.dirname(posixFile);
        const base = dir === "." ? spec.slice(2) : posix.normalize(posix.join(dir, spec));
        return probeImportPath(base, byId, false) || spec;
    }
    if (spec.startsWith("#") && opts?.packageConfigs?.length) {
        const hashHit = resolvePackageSubpathImport(spec, posixFile, byId, opts.packageConfigs);
        if (hashHit)
            return hashHit;
    }
    if (opts?.tsConfigs?.length) {
        const tsHit = resolveTsConfigPaths(spec, posixFile, byId, opts.tsConfigs);
        if (tsHit)
            return tsHit;
    }
    if (opts?.packageConfigs?.length) {
        const pkgHit = resolveSelfPackageExport(spec, byId, opts.packageConfigs);
        if (pkgHit)
            return pkgHit;
    }
    return spec;
}

function resolveJavaImport(spec, filesBySuffix) {
    const hit = (fqn) => {
        const base = fqn.split(".").join("/");
        for (const ext of [".java", ".kt", ".kts"]) {
            const files = filesBySuffix.get(`${base}${ext}`);
            if (files && files.length === 1)
                return files[0];
        }
        return null;
    };
    const direct = hit(spec);
    if (direct)
        return direct;
    const dot = spec.lastIndexOf(".");
    if (dot > 0) {
        const enclosing = hit(spec.slice(0, dot));
        if (enclosing)
            return enclosing;
    }
    return spec;
}

function resolveCInclude(spec, file, byId, bySuffix) {
    const dir = posix.dirname(fastPosix(file));
    const relJoin = posix.normalize(posix.join(dir, spec));
    if (byId.has(relJoin))
        return relJoin;
    const cleaned = spec.replace(/^\.?\//, "");
    const hits = bySuffix.get(cleaned);
    if (hits && hits.length === 1)
        return hits[0];
    if (hits && hits.length > 1) {
        const incHit = hits.find((h) => h.startsWith("include/") || h.includes("/include/"));
        if (incHit)
            return incHit;
    }
    return spec;
}

function resolveSwiftImport(spec, resIdx, swiftTargets) {
    const modName = spec.split(".")[0];
    const targetDir = swiftTargets?.get?.(modName);
    if (targetDir) {
        const files = resIdx.filesByDir.get(targetDir);
        if (files?.length)
            return [...files].sort()[0];
        for (const [d, list] of resIdx.filesByDir) {
            if (pathUnderPrefix(d, targetDir) && list.length)
                return [...list].sort()[0];
        }
    }
    for (const [d, list] of resIdx.filesByDir) {
        if ((d === `Sources/${modName}` || d.endsWith(`/Sources/${modName}`)) && list.length)
            return [...list].sort()[0];
    }
    const cand = resIdx.breadthFilesBySuffix.get(`${modName}.swift`);
    return cand?.length === 1 ? cand[0] : spec;
}

function resolveBreadthRelativeImport(cleanSpec, dir, ext, resIdx) {
    const { byId, filesByDir } = resIdx;
    const relJoin = posix.normalize(posix.join(dir, cleanSpec));
    if (byId.has(relJoin))
        return relJoin;
    if ((ext === ".tf" || ext === ".tfvars" || ext === ".hcl") && filesByDir) {
        const dirFiles = filesByDir.get(relJoin);
        if (dirFiles?.length)
            return dirFiles.find((f) => posix.basename(f) === "main.tf") ?? [...dirFiles].sort()[0];
    }
    if (!posix.extname(relJoin) && BREADTH_REL_EXT_MAP[ext]) {
        for (const sfx of BREADTH_REL_EXT_MAP[ext]) {
            const cand = `${relJoin}${sfx}`;
            if (byId.has(cand))
                return cand;
        }
    }
    return null;
}

function resolveDartPackageSpec(cleanSpec, bySuffix, dartPackages) {
    const rest = cleanSpec.slice("package:".length);
    const slash = rest.indexOf("/");
    if (slash <= 0)
        return null;
    const pkgName = rest.slice(0, slash);
    const sub = rest.slice(slash + 1);
    const pkgDir = dartPackages?.get?.(pkgName);
    if (pkgDir !== undefined) {
        const prefix = pkgDir && pkgDir !== "." ? `${pkgDir}/lib/${sub}` : `lib/${sub}`;
        const hits = bySuffix.get(prefix);
        if (hits?.length === 1)
            return hits[0];
    }
    const uniq = [...new Set([...(bySuffix.get(`lib/${sub}`) ?? []), ...(bySuffix.get(sub) ?? [])])];
    return uniq.length === 1 ? uniq[0] : null;
}

function resolveLuaPackageSpec(cleanSpec, byId, bySuffix) {
    const slash = cleanSpec.replace(/\./g, "/");
    for (const suf of [`${slash}.lua`, `${slash}/init.lua`, `lua/${slash}.lua`]) {
        if (byId.has(suf))
            return suf;
        const hits = bySuffix.get(suf);
        if (hits?.length === 1)
            return hits[0];
    }
    return null;
}

function pickUniqueSuffixMatch(bySuffix, suffixes) {
    for (const suf of suffixes) {
        const hits = bySuffix.get(suf);
        if (hits?.length === 1)
            return hits[0];
    }
    return null;
}

function resolveCSharpPackageSpec(cleanSpec, resIdx) {
    const { breadthFilesBySuffix: bySuffix, filesByDir, globalName, csNamespaceFiles } = resIdx;
    const nsFiles = csNamespaceFiles?.get(cleanSpec);
    if (nsFiles?.length >= 1)
        return nsFiles[0];
    const modNodes = (globalName.get(cleanSpec) ?? []).filter((n) => n.path.endsWith(".cs") && (n.kind === "module" || n.kind === "class"));
    if (modNodes.length >= 1)
        return modNodes[0].path;
    const slash = cleanSpec.replace(/\./g, "/");
    for (const [d, list] of filesByDir) {
        if ((d === slash || d.endsWith(`/${slash}`)) && list.some((f) => f.endsWith(".cs")))
            return list.find((f) => f.endsWith(".cs"));
    }
    return pickUniqueSuffixMatch(bySuffix, [`${slash}.cs`]);
}

function resolveElixirPackageSpec(cleanSpec, resIdx) {
    const modHits = (resIdx.globalName.get(cleanSpec) ?? []).filter((n) => n.kind === "module" && (n.path.endsWith(".ex") || n.path.endsWith(".exs")));
    if (modHits.length === 1)
        return modHits[0].path;
    const snake = cleanSpec.split(".").map(camelToSnakePath).join("/");
    return pickUniqueSuffixMatch(resIdx.breadthFilesBySuffix, [`lib/${snake}.ex`, `${snake}.ex`]);
}

function resolveSolidityPackageSpec(cleanSpec, byId, bySuffix, remappings) {
    if (!remappings?.length)
        return null;
    for (const rm of remappings) {
        if (!cleanSpec.startsWith(rm.prefix))
            continue;
        const mapped = `${rm.target.replace(/\/$/, "")}/${cleanSpec.slice(rm.prefix.length)}`;
        if (byId.has(mapped))
            return mapped;
        const hits = bySuffix.get(mapped);
        if (hits?.length === 1)
            return hits[0];
    }
    return null;
}

function resolveOcamlPackageSpec(cleanSpec, bySuffix) {
    const head = cleanSpec.split(".")[0];
    const lower = head ? `${head[0].toLowerCase()}${head.slice(1)}` : "";
    return pickUniqueSuffixMatch(bySuffix, [
        `${lower}.ml`, `${lower}.mli`, `${head}.ml`, `${head}.mli`,
    ]);
}

function resolveBreadthPackageOrSuffix(cleanSpec, ext, resIdx, opts) {
    const { byId, breadthFilesBySuffix: bySuffix } = resIdx;
    if (ext === ".dart" && cleanSpec.startsWith("package:"))
        return resolveDartPackageSpec(cleanSpec, bySuffix, opts?.dartPackages);
    if (ext === ".lua")
        return resolveLuaPackageSpec(cleanSpec, byId, bySuffix);
    if (ext === ".rb") {
        const zeit = cleanSpec.includes("::") ? cleanSpec.split("::").map(camelToSnakePath).join("/") : cleanSpec;
        return pickUniqueSuffixMatch(bySuffix, [cleanSpec.endsWith(".rb") ? cleanSpec : `${cleanSpec}.rb`, `lib/${zeit}.rb`, `${zeit}.rb`]);
    }
    if (CLJ_EXTS.has(ext)) {
        const slash = cleanSpec.replace(/\./g, "/").replace(/-/g, "_");
        return pickUniqueSuffixMatch(bySuffix, [...CLJ_EXTS].map((e) => `${slash}${e}`));
    }
    if (ext === ".cs")
        return resolveCSharpPackageSpec(cleanSpec, resIdx);
    if (ext === ".scala" || ext === ".sc") {
        const slash = cleanSpec.replace(/\./g, "/");
        return pickUniqueSuffixMatch(bySuffix, [`${slash}.scala`, `${slash}.sc`, `${slash}/package.scala`]);
    }
    if (ext === ".ex" || ext === ".exs")
        return resolveElixirPackageSpec(cleanSpec, resIdx);
    if (ext === ".ml" || ext === ".mli")
        return resolveOcamlPackageSpec(cleanSpec, bySuffix);
    if (ext === ".hs") {
        const slash = cleanSpec.replace(/\./g, "/");
        return pickUniqueSuffixMatch(bySuffix, [`src/${slash}.hs`, `${slash}.hs`]);
    }
    if (ext === ".gleam")
        return pickUniqueSuffixMatch(bySuffix, [`src/${cleanSpec}.gleam`, `${cleanSpec}.gleam`]);
    if (ext === ".proto")
        return pickUniqueSuffixMatch(bySuffix, [cleanSpec]);
    if (ext === ".sol")
        return resolveSolidityPackageSpec(cleanSpec, byId, bySuffix, opts?.foundryRemappings);
    if (ext === ".zig")
        return pickUniqueSuffixMatch(bySuffix, [cleanSpec.endsWith(".zig") ? cleanSpec : `${cleanSpec}.zig`]);
    if (ext === ".sh" || ext === ".bash" || ext === ".zsh")
        return pickUniqueSuffixMatch(bySuffix, [cleanSpec.replace(/^\.?\//, "")]);
    return null;
}

function resolveBreadthImport(spec, file, resIdx, opts) {
    const dir = posix.dirname(fastPosix(file));
    const ext = posix.extname(file).toLowerCase();
    const cleanSpec = spec.trim();
    if (cleanSpec.startsWith(".") || cleanSpec.includes("/") || ext === ".sol") {
        const relHit = resolveBreadthRelativeImport(cleanSpec, dir, ext, resIdx);
        if (relHit)
            return relHit;
    }
    return resolveBreadthPackageOrSuffix(cleanSpec, ext, resIdx, opts) ?? cleanSpec;
}

function resolvePhpPsr4Use(spec, byId, composerPsr4) {
    for (const entry of composerPsr4 ?? []) {
        if (!spec.startsWith(entry.prefix))
            continue;
        const rest = spec.slice(entry.prefix.length).replace(/\\/g, "/");
        const cand = entry.dir && entry.dir !== "." ? `${entry.dir.replace(/\/$/, "")}/${rest}.php` : `${rest}.php`;
        if (byId.has(cand))
            return cand;
    }
    return null;
}

function resolvePhpUse(spec, file, byId, bySuffix, composerPsr4) {
    if (spec.endsWith(".php") || spec.startsWith(".")) {
        const norm = posix.normalize(posix.join(posix.dirname(fastPosix(file)), spec));
        if (byId.has(norm))
            return norm;
        const hits = bySuffix.get(spec.replace(/^\.?\//, ""));
        if (hits?.length === 1)
            return hits[0];
    }
    const psr4Hit = resolvePhpPsr4Use(spec, byId, composerPsr4);
    if (psr4Hit)
        return psr4Hit;
    const parts = spec.split("\\").filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
        const hits = bySuffix.get(`${parts.slice(i).join("/")}.php`);
        if (hits?.length === 1)
            return hits[0];
        if (hits?.length > 1)
            break;
    }
    return spec;
}

function rustModuleDirForFile(fpath) {
    const dir = posix.dirname(fpath) === "." ? "" : posix.dirname(fpath);
    const base = posix.basename(fpath);
    if (base === "mod.rs" || base === "lib.rs" || base === "main.rs")
        return dir;
    const stem = base.replace(/\.rs$/i, "");
    return dir ? `${dir}/${stem}` : stem;
}

function resolveRustModuleCandidates(baseDir, segs, rootFallbackRels, byId) {
    const candFor = (rel) => (baseDir === "" ? rel : `${baseDir}/${rel}`);
    for (let k = segs.length; k >= 1; k--) {
        const modPath = segs.slice(0, k).join("/");
        const hits = [`${modPath}.rs`, `${modPath}/mod.rs`].map(candFor).filter((c) => byId.has(c));
        if (hits.length === 1)
            return hits[0];
        if (hits.length > 1)
            return null;
    }
    if (segs.length <= 1 && rootFallbackRels.length > 0) {
        const hits = rootFallbackRels.filter((c) => byId.has(c));
        if (hits.length === 1)
            return hits[0];
    }
    return null;
}

function resolveRustRelativeUse(normSpec, fpath, byId, owningRoot) {
    const parts = normSpec.split("/").filter(Boolean);
    const fallback = parts.join("::");
    let curModDir = rustModuleDirForFile(fpath);
    let idx = 0;
    while (idx < parts.length && (parts[idx] === "self" || parts[idx] === "super")) {
        if (parts[idx] === "super") {
            if (curModDir === "" || (owningRoot !== null && curModDir === owningRoot))
                return fallback;
            const slash = curModDir.lastIndexOf("/");
            curModDir = slash >= 0 ? curModDir.slice(0, slash) : "";
            if (owningRoot !== null && curModDir !== owningRoot && !pathUnderPrefix(curModDir, owningRoot))
                return fallback;
        }
        idx++;
    }
    const remSegs = parts.slice(idx);
    const fallbackRels = owningRoot !== null && curModDir === owningRoot
        ? [curModDir ? `${curModDir}/lib.rs` : "lib.rs", curModDir ? `${curModDir}/main.rs` : "main.rs"]
        : curModDir
            ? [`${curModDir}.rs`, `${curModDir}/mod.rs`]
            : ["lib.rs", "main.rs", "mod.rs"];
    return resolveRustModuleCandidates(curModDir, remSegs, fallbackRels, byId) ?? fallback;
}

function inferCrateRootsFromById(byId) {
    const roots = [];
    if (!byId || typeof byId.keys !== "function")
        return roots;
    for (const rawKey of byId.keys()) {
        if (typeof rawKey !== "string" || rawKey.includes("#"))
            continue;
        const p = fastPosix(rawKey);
        if (p === "lib.rs" || p === "main.rs")
            roots.push("");
        else if (p.endsWith("/lib.rs") || p.endsWith("/main.rs"))
            roots.push(posix.dirname(p));
    }
    return roots;
}

/**
 * Resolve a Rust `crate::` / `self::` / `super::` / local module path to an in-repo `.rs` file.
 * Ambiguous or out-of-crate paths remain `crate::…` / `super::…` / `self::…` strings.
 */
export function resolveRustUse(spec, file, byId, crateRoots, crateRootsSorted = false, cargoCrates = null) {
    const effectiveCrateRoots = crateRoots ?? inferCrateRootsFromById(byId);
    const normSpec = spec.trim().replace(/::/g, "/").replace(/\/+$/, "");
    const fpath = fastPosix(file);
    let owningRoot = null;
    if (crateRootsSorted) {
        owningRoot = effectiveCrateRoots.find((r) => pathUnderPrefix(fpath, r)) ?? null;
    }
    else {
        const owning = effectiveCrateRoots
            .filter((r) => pathUnderPrefix(fpath, r))
            .sort((a, b) => b.length - a.length);
        owningRoot = owning.length > 0 ? owning[0] : null;
    }
    if (normSpec === "self" || normSpec.startsWith("self/") || normSpec === "super" || normSpec.startsWith("super/"))
        return resolveRustRelativeUse(normSpec, fpath, byId, owningRoot);
    const firstSeg = normSpec.split("/")[0];
    if (firstSeg && firstSeg !== "crate" && cargoCrates?.get?.(firstSeg) !== undefined) {
        const targetRoot = cargoCrates.get(firstSeg);
        const remSegs = normSpec.split("/").slice(1);
        const crateRootFiles = [targetRoot ? `${targetRoot}/lib.rs` : "lib.rs", targetRoot ? `${targetRoot}/main.rs` : "main.rs"];
        const hit = resolveRustModuleCandidates(targetRoot, remSegs, crateRootFiles, byId);
        if (hit)
            return hit;
    }
    if (firstSeg && firstSeg !== "crate") {
        const curModDir = rustModuleDirForFile(fpath);
        if (curModDir !== owningRoot) {
            const localHit = resolveRustModuleCandidates(curModDir, normSpec.split("/").filter(Boolean), [], byId);
            if (localHit)
                return localHit;
        }
    }
    const full = normSpec.replace(/^crate\/?/, "");
    const fallback = full === "" ? "crate" : `crate::${full.replace(/\//g, "::")}`;
    if (owningRoot === null)
        return fallback;
    const segs = full === "" ? [] : full.split("/");
    const crateRootFiles = [owningRoot ? `${owningRoot}/lib.rs` : "lib.rs", owningRoot ? `${owningRoot}/main.rs` : "main.rs"];
    return resolveRustModuleCandidates(owningRoot, segs, crateRootFiles, byId) ?? fallback;
}

function matchGoModuleSubpath(spec, mod) {
    if (spec === mod.module)
        return { mod, subpath: "", baseDir: mod.dir };
    if (spec.startsWith(mod.module + "/"))
        return { mod, subpath: spec.slice(mod.module.length + 1), baseDir: mod.dir };
    for (const rep of mod.replaces ?? []) {
        if (spec === rep.old || spec.startsWith(rep.old + "/")) {
            const subpath = spec === rep.old ? "" : spec.slice(rep.old.length + 1);
            return { mod, subpath, baseDir: posix.normalize(posix.join(mod.dir, rep.local)) };
        }
    }
    return null;
}

function resolveGoImport(spec, modules, filesByDir) {
    let best = null;
    for (let i = 0; i < modules.length; i++) {
        const hit = matchGoModuleSubpath(spec, modules[i]);
        if (hit && (!best || hit.mod.module.length > best.mod.module.length))
            best = hit;
    }
    if (!best)
        return spec;
    const files = filesByDir.get(posix.normalize(posix.join(best.baseDir, best.subpath)));
    if (!files || files.length === 0)
        return spec;
    return files.find((f) => !f.endsWith("_test.go")) ?? files[0];
}
