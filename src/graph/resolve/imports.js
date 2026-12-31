import { posix } from "node:path";
import { ensureMapSet } from "../../util/id.js";
import { compareUtf16, pathUnderPrefix } from "../../util/paths.js";

const IMPORT_EXTS = [
    ".ts",
    ".tsx",
    ".mts",
    ".cts",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".d.ts",
    ".py",
    ".pyi",
    ".r",
    ".R",
    ".vue",
    ".svelte",
    ".astro",
];
const MAX_BARREL_HOPS = 6;
export const C_EXT = /\.(c|h|cc|cpp|cxx|hpp|hh|hxx|inl|ipp|tpp|ixx|c\+\+|h\+\+|m|mm|cu|cuh)$/i;
export const PY_EXT = /\.pyi?$/i;
const SWIFT_EXT = /\.swift$/i;
const BREADTH_IMPORT_EXT =
    /\.(?:rb|cs|scala|sc|ex|exs|dart|lua|clj|cljc|cljs|bb|nix|sol|ml|mli|zig|sh|bash|zsh|tf|tfvars|hcl|proto|hs|gleam|sql|graphql|gql)$/i;
const CLJ_EXTS = [".clj", ".cljc", ".cljs", ".bb"];
const BREADTH_RAW_PATH_EXTS = new Set([".sh", ".bash", ".zsh", ".sql", ".graphql", ".gql"]);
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
    ".sql": [".sql"],
    ".graphql": [".graphql", ".gql"],
    ".gql": [".gql", ".graphql"],
};

const camelToSnakePath = (name) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

export function isLuauModeEdge(e, byId) {
    return Boolean(e?.file && (e.file.endsWith(".luau") || byId.get(e.file)?.luauMode));
}

/** Without the declarations, when there are other definitions. */
export function preferConcreteDefs(list) {
    const concrete = list.filter((n) => !n.declaration);
    return concrete.length ? concrete : list;
}

/**
 * Files that see each other without an import: a Go package, by its folder, and a Terraform module. Otherwise a file is
 * on its own.
 */
export const packageOf = (file) =>
    file.endsWith(".go") ? posix.dirname(file) : file.endsWith(".tf") ? `${posix.dirname(file)}/*.tf` : file;

/**
 * The files whose definitions a file can know: those it imports, what they import and re-export, and its own package.
 */
export function buildImportedFilesClosure(rawEdges, resIdx, opts, hasLua) {
    const { byId, filesByPackage, reexportsByFile } = resIdx,
        imports = new Map(),
        known = new Map();
    const filesOf = (file) => filesByPackage.get(packageOf(file))?.filter((one) => !one.endsWith("_test.go")) ?? [file];
    for (const files of filesByPackage.values()) imports.set(packageOf(files[0]), new Set(filesOf(files[0])));
    for (const e of rawEdges) {
        if (e.relation !== "imports" || !e.specifier || !e.file || (hasLua && isLuauModeEdge(e, byId))) continue;
        const target = resolveImportTargetForFile(e.specifier, e.file, resIdx, opts, e.isRustMod);
        if (byId.has(target)) for (const file of filesOf(target)) ensureMapSet(imports, packageOf(e.file)).add(file);
    }
    for (const [unit, direct] of imports) {
        const all = new Set(direct);
        let from = [...direct];
        for (const file of direct) for (const next of imports.get(packageOf(file)) ?? []) all.add(next);
        for (let hops = 0; hops < MAX_BARREL_HOPS && from.length; hops++) {
            const next = from.flatMap((file) =>
                (reexportsByFile.get(file) ?? []).map((e) =>
                    resolveImportTargetForFile(e.specifier, file, resIdx, opts),
                ),
            );
            from = [...new Set(next)].filter((file) => byId.has(file) && (!hops || !all.has(file)));
            for (const file of from) all.add(file);
        }
        known.set(unit, all);
    }
    return { get: (file) => known.get(packageOf(file)) };
}

export function resolveImportTargetForFile(spec, file, resIdx, opts, isRustMod = false) {
    const cache = isRustMod ? resIdx.rustModTargetCache : resIdx.importTargetCache;
    if (!cache.has(file)) cache.set(file, new Map());
    const known = cache.get(file);
    if (!known.has(spec)) known.set(spec, dispatchLanguageImportTarget(spec, file, resIdx, opts, isRustMod));
    return known.get(spec);
}

function dispatchLanguageImportTarget(spec, file, resIdx, opts, isRustMod) {
    if (resIdx.hasGoModules && file.endsWith(".go"))
        return resolveGoImport(spec, opts.goModules, resIdx.filesByPackage);
    if (file.endsWith(".java") || file.endsWith(".kt") || file.endsWith(".kts"))
        return resolveJavaImport(spec, resIdx.filesBySuffix);
    if (C_EXT.test(file)) return resolveCInclude(spec, file, resIdx.byId, resIdx.filesBySuffix, resIdx.cIncludeDirs);
    if (file.endsWith(".rs")) {
        if (spec.startsWith("./") || spec.startsWith("../")) {
            const relDir = posix.dirname(file);
            const clean = posix.normalize(relDir === "." ? spec : posix.join(relDir, spec)).replace(/^\.\//, "");
            return resIdx.byId.has(clean) ? clean : spec;
        }
        const effective = isRustMod ? `self::${spec}` : spec;
        const hit = resolveRustUse(
            effective,
            file,
            resIdx.byId,
            resIdx.rustCrateRoots,
            opts?.cargoCrates,
            resIdx.rustCrateRootFiles,
        );
        return isRustMod && hit === effective ? spec : hit;
    }
    if (file.endsWith(".php")) return resolvePhpUse(spec, file, resIdx.byId, resIdx.filesBySuffix, opts?.composerPsr4);
    if (SWIFT_EXT.test(file)) return resolveSwiftImport(spec, resIdx, opts?.swiftTargets);
    if (BREADTH_IMPORT_EXT.test(file)) return resolveBreadthImport(spec, file, resIdx, opts);
    return resolveJsOrPyImport(spec, file, resIdx.byId, opts);
}

// ── JS/TS/Python Import Resolution ───────────────────────────────────────────

function probeWithImportExts(prefix, byId) {
    for (let i = 0; i < IMPORT_EXTS.length; i++) if (byId.has(prefix + IMPORT_EXTS[i])) return prefix + IMPORT_EXTS[i];
    return null;
}

const cleanPath = (path) => posix.normalize(path).replace(/^\.\//, "").replace(/\/+$/, "");

/** The file of a Python module, or of a package. */
function probeModule(rawBase, byId) {
    const base = cleanPath(rawBase),
        init = posix.join(base, "__init__");
    const files = [...(base && base !== "." ? [`${base}.py`, `${base}.pyi`] : []), `${init}.py`, `${init}.pyi`];
    return files.find((file) => byId.has(file)) ?? null;
}

function probeImportPath(rawBase, byId) {
    const base = cleanPath(rawBase);
    if (!base || base === ".") return probeWithImportExts("index", byId);
    if (byId.has(base)) return base;
    const noExt = base.replace(/\.(js|jsx|mjs|cjs|mts|cts|ts|tsx|py|pyi)$/, "");
    return probeWithImportExts(noExt, byId) ?? probeWithImportExts(`${noExt}/index`, byId);
}

const PKG_COND_ORDER = ["source", "import", "default", "require", "module", "node", "browser", "types"];

function extractPackageTargets(entry) {
    if (!entry) return [];
    if (typeof entry === "string") return [entry];
    if (Array.isArray(entry)) return entry.flatMap(extractPackageTargets);
    if (typeof entry !== "object") return [];
    const out = [],
        seen = new Set();
    for (const k of PKG_COND_ORDER)
        if (k in entry) {
            seen.add(k);
            out.push(...extractPackageTargets(entry[k]));
        }
    for (const [k, v] of Object.entries(entry)) if (!seen.has(k)) out.push(...extractPackageTargets(v));
    return out;
}

/**
 * The entries for a name in the `exports` of a package or the `paths` of a tsconfig, best first, with what "*" stands
 * for.
 */
function matchPatterns(map, name) {
    const found = [];
    for (const [pattern, value] of Object.entries(map ?? {})) {
        const [before, after] = pattern.split("*");
        if (
            after === undefined
                ? pattern === name
                : name.length >= before.length + after.length && name.startsWith(before) && name.endsWith(after)
        ) {
            found.push({
                value,
                before,
                after,
                star: after === undefined ? null : name.slice(before.length, name.length - after.length),
            });
        }
    }
    return found.sort(
        (a, b) =>
            (a.star !== null) - (b.star !== null) ||
            b.before.length - a.before.length ||
            b.after?.length - a.after?.length,
    );
}

const fillStar = (target, star) => (star === null ? target : target.replaceAll("*", () => star));

function matchExportMap(map, name) {
    const found = matchPatterns(map, name);
    return (found[0]?.star === null ? found.slice(0, 1) : found).flatMap(({ value, star }) =>
        extractPackageTargets(value).map((target) => fillStar(target, star)),
    );
}

function probePackageTargets(pkgDir, targets, byId) {
    for (const t of targets) {
        if (typeof t !== "string" || !t) continue;
        // The repository has the source of a built file.
        const clean = t.replace(/^\.\//, "");
        const hit =
            probeImportPath(posix.join(pkgDir, t), byId) ??
            probeImportPath(posix.join(pkgDir, t.replace(/^(?:\.\/)?(dist|build|lib|out)\//, "./src/")), byId) ??
            probeImportPath(
                posix.join(
                    pkgDir,
                    t.replace(/^(?:\.\/)?(?:dist|build|lib|out)(?:\/(?:esm|cjs|mjs|types|src))+\//, "./src/"),
                ),
                byId,
            ) ??
            (!clean.startsWith("src/") ? probeImportPath(posix.join(pkgDir, "src", clean), byId) : null);
        if (hit) return hit;
    }
    return null;
}

function resolvePythonImportSpec(spec, posixFile, byId, opts) {
    const dir = posix.dirname(posixFile),
        [, dots, name] = /^(\.*)([^]*)$/.exec(spec),
        path = name.replaceAll(".", "/");
    if (dots) return probeModule(posix.join(dir, "../".repeat(dots.length - 1), path), byId) ?? spec;
    let around = dir; // An absolute import does not see the files of its own package, only what lies beside that.
    while (around !== "." && byId.has(`${around}/__init__.py`)) around = posix.dirname(around);
    const roots = [
        "",
        "src",
        around,
        ...(opts.scopes ?? []).flatMap(({ prefix }) => [prefix, posix.join(prefix, "src")]),
        ...(opts.pythonRoots ?? []).map((root) => root.replace(/^\/+/, "")),
    ];
    for (const root of roots) {
        const hit = probeModule(posix.join(root, path), byId);
        if (hit) return hit;
    }
    return spec;
}

function resolveTsConfigPaths(spec, posixFile, byId, tsConfigs) {
    for (const { dir, baseUrl, paths } of tsConfigs) {
        if (dir !== "." && !pathUnderPrefix(posixFile, dir)) continue;
        const base = posix.join(dir, baseUrl ?? "");
        for (const { value, star } of matchPatterns(paths, spec)) {
            for (const target of Array.isArray(value) ? value : []) {
                if (typeof target !== "string") continue;
                const path = fillStar(
                    target.replaceAll("${configDir}", () => dir),
                    star,
                );
                const hit = probeImportPath(target.includes("${configDir}") ? path : posix.join(base, path), byId);
                if (hit) return hit;
            }
        }
        const hit = baseUrl ? probeImportPath(posix.join(base, spec), byId) : null;
        if (hit) return hit;
    }
    return null;
}

function resolveSelfPackageExport(spec, byId, packageConfigs) {
    for (const { name, dir, exports, main, module, types } of packageConfigs) {
        if (!name || !pathUnderPrefix(spec, name)) continue;
        const path = spec.slice(name.length + 1),
            hasPaths = Object.keys(typeof exports === "object" ? (exports ?? {}) : {}).some((key) =>
                key.startsWith("."),
            );
        const targets = hasPaths
            ? matchExportMap(exports, path ? `./${path}` : ".")
            : path
              ? []
              : extractPackageTargets(exports);
        const hit =
            probePackageTargets(dir, path ? targets : [...targets, main, module, types], byId) ??
            probeImportPath(posix.join(dir, path || "src/index"), byId) ??
            probeImportPath(posix.join(dir, path ? `src/${path}` : "index"), byId);
        if (hit) return hit;
    }
    return null;
}

function resolveJsOrPyImport(spec, file, byId, opts = {}) {
    const posixFile = file;
    if (PY_EXT.test(posixFile)) return resolvePythonImportSpec(spec, posixFile, byId, opts);
    const [clean] = spec.split(spec.startsWith("#") ? "?" : /[?#]/);
    if (!clean) return spec;
    if (clean.startsWith(".")) return probeImportPath(posix.join(posix.dirname(posixFile), clean), byId) ?? spec;
    for (const { dir, imports } of clean.startsWith("#") ? (opts.packageConfigs ?? []) : []) {
        const hit =
            dir === "." || pathUnderPrefix(posixFile, dir)
                ? probePackageTargets(dir, matchExportMap(imports, clean), byId)
                : null;
        if (hit) return hit;
    }
    return (
        resolveTsConfigPaths(clean, posixFile, byId, opts.tsConfigs ?? []) ??
        resolveSelfPackageExport(clean, byId, opts.packageConfigs ?? []) ??
        spec
    );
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

function resolveCInclude(spec, file, byId, bySuffix, includeDirs) {
    const cleaned = spec.replace(/^\.?\//, "");
    const found = [posix.dirname(file), "", ...includeDirs]
        .map((dir) => posix.join(dir, spec))
        .find((path) => byId.has(path));
    const hits = bySuffix.get(cleaned) ?? [],
        [only, other] = hits.length > 1 ? hits.filter((hit) => `/${hit}`.includes("/include/")) : hits;
    return found ?? (only && !other ? only : spec);
}

const TF_EXT_RE = /\.(?:tf|tfvars|hcl)$/i;

/** A Swift module is a folder of files. Its first file stands for it. */
function resolveSwiftImport(spec, resIdx, swiftTargets) {
    const [name] = spec.split("."),
        target = swiftTargets?.get(name);
    const first = (isModule) =>
        [...resIdx.filesByDir]
            .flatMap(([dir, files]) => (isModule(dir) ? files.filter((file) => SWIFT_EXT.test(file)) : []))
            .sort(compareUtf16)[0];
    return (
        (target ? (first((dir) => dir === target) ?? first((dir) => pathUnderPrefix(dir, target))) : null) ??
        first((dir) => `/${dir}`.endsWith(`/Sources/${name}`)) ??
        pickUniqueSuffixMatch(resIdx.filesBySuffix, [`${name}.swift`]) ??
        spec
    );
}

const resolveScala = (spec, resIdx) => {
    const s = spec.replace(/\./g, "/");
    return pickUniqueSuffixMatch(resIdx.filesBySuffix, [`${s}.scala`, `${s}.sc`, `${s}/package.scala`]);
};
const resolveElixir = (spec, resIdx) => {
    const mods = (resIdx.globalName.get(spec) ?? []).filter(
        (n) => n.kind === "module" && (n.path.endsWith(".ex") || n.path.endsWith(".exs")),
    );
    if (mods.length === 1) return mods[0].path;
    const snake = spec.split(".").map(camelToSnakePath).join("/");
    return pickUniqueSuffixMatch(resIdx.filesBySuffix, [`lib/${snake}.ex`, `${snake}.ex`]);
};
const resolveOcaml = (spec, resIdx) => {
    const head = spec.split(".")[0],
        lower = head ? `${head[0].toLowerCase()}${head.slice(1)}` : "";
    return pickUniqueSuffixMatch(resIdx.filesBySuffix, [`${lower}.ml`, `${lower}.mli`, `${head}.ml`, `${head}.mli`]);
};

const BREADTH_SUFFIX_RESOLVERS = {
    ".dart": (spec, resIdx, opts) => {
        if (!spec.startsWith("package:")) return null;
        const rest = spec.slice(8),
            slash = rest.indexOf("/");
        if (slash <= 0) return null;
        const pkgDir = opts?.dartPackages?.get?.(rest.slice(0, slash)),
            sub = rest.slice(slash + 1);
        if (pkgDir !== undefined) {
            const hit = pickUniqueSuffixMatch(resIdx.filesBySuffix, [
                pkgDir && pkgDir !== "." ? `${pkgDir}/lib/${sub}` : `lib/${sub}`,
            ]);
            if (hit) return hit;
        }
        const uniq = [
            ...new Set([...(resIdx.filesBySuffix.get(`lib/${sub}`) ?? []), ...(resIdx.filesBySuffix.get(sub) ?? [])]),
        ];
        return uniq.length === 1 ? uniq[0] : null;
    },
    ".lua": (spec, resIdx) => {
        const s = spec.replace(/\./g, "/"),
            paths = [`${s}.lua`, `${s}/init.lua`, `lua/${s}.lua`];
        return paths.find((path) => resIdx.byId.has(path)) ?? pickUniqueSuffixMatch(resIdx.filesBySuffix, paths);
    },
    ".rb": (spec, resIdx) => {
        const z = spec.includes("::") ? spec.split("::").map(camelToSnakePath).join("/") : spec;
        return pickUniqueSuffixMatch(resIdx.filesBySuffix, [
            spec.endsWith(".rb") ? spec : `${spec}.rb`,
            `lib/${z}.rb`,
            `${z}.rb`,
        ]);
    },
    ".cs": (spec, resIdx) => {
        const files = resIdx.csNamespaceFiles.get(spec),
            path = spec.replace(/\./g, "/");
        if (files) return [...files].sort(compareUtf16)[0];
        const inFolder = [...resIdx.filesByDir].flatMap(([dir, all]) =>
            `/${dir}`.endsWith(`/${path}`) ? all.filter((file) => file.endsWith(".cs")) : [],
        );
        return inFolder.length > 1
            ? null
            : (inFolder[0] ?? pickUniqueSuffixMatch(resIdx.filesBySuffix, [`${path}.cs`]));
    },
    ".ex": resolveElixir,
    ".exs": resolveElixir,
    ".ml": resolveOcaml,
    ".mli": resolveOcaml,
    ".scala": resolveScala,
    ".sc": resolveScala,
    ".sol": (spec, resIdx, opts) => {
        for (const rm of opts?.foundryRemappings ?? []) {
            if (!spec.startsWith(rm.prefix)) continue;
            const mapped = posix.join(rm.target, spec.slice(rm.prefix.length));
            const hit = resIdx.byId.has(mapped) ? mapped : pickUniqueSuffixMatch(resIdx.filesBySuffix, [mapped]);
            if (hit) return hit;
        }
        return null;
    },
    ".hs": (spec, resIdx) => {
        const s = spec.replace(/\./g, "/");
        return pickUniqueSuffixMatch(resIdx.filesBySuffix, [`src/${s}.hs`, `${s}.hs`]);
    },
    ".gleam": (spec, resIdx) => pickUniqueSuffixMatch(resIdx.filesBySuffix, [`src/${spec}.gleam`, `${spec}.gleam`]),
    ".proto": (spec, resIdx) => pickUniqueSuffixMatch(resIdx.filesBySuffix, [spec]),
    ".zig": (spec, resIdx) =>
        pickUniqueSuffixMatch(resIdx.filesBySuffix, [spec.endsWith(".zig") ? spec : `${spec}.zig`]),
};

function resolveBreadthImport(spec, file, resIdx, opts) {
    const dir = posix.dirname(file),
        ext = posix.extname(file).toLowerCase(),
        clean = spec.trim();
    if (clean.startsWith(".") || clean.includes("/") || ext === ".sol") {
        const relJoin = posix.normalize(posix.join(dir, clean));
        if (resIdx.byId.has(relJoin)) return relJoin;
        if ((ext === ".tf" || ext === ".tfvars" || ext === ".hcl") && resIdx.filesByDir) {
            const df = (resIdx.filesByDir.get(relJoin) ?? []).filter((f) => TF_EXT_RE.test(f));
            if (df.length) return df.find((f) => posix.basename(f) === "main.tf") ?? df.sort(compareUtf16)[0];
        }
        if (!posix.extname(relJoin) && BREADTH_REL_EXT_MAP[ext]) {
            for (const sfx of BREADTH_REL_EXT_MAP[ext])
                if (resIdx.byId.has(`${relJoin}${sfx}`)) return `${relJoin}${sfx}`;
        }
    }
    if (CLJ_EXTS.includes(ext)) {
        const s = clean.replace(/\./g, "/").replace(/-/g, "_");
        return (
            pickUniqueSuffixMatch(
                resIdx.filesBySuffix,
                CLJ_EXTS.map((e) => `${s}${e}`),
            ) ?? clean
        );
    }
    const hit =
        BREADTH_SUFFIX_RESOLVERS[ext]?.(clean, resIdx, opts) ??
        (BREADTH_RAW_PATH_EXTS.has(ext)
            ? pickUniqueSuffixMatch(resIdx.filesBySuffix, [clean.replace(/^\.?\//, "")])
            : null);
    return hit ?? clean;
}

function resolvePhpUse(spec, file, byId, bySuffix, composerPsr4) {
    if (spec.endsWith(".php") || spec.startsWith(".")) {
        const norm = posix.normalize(posix.join(posix.dirname(file), spec));
        if (byId.has(norm)) return norm;
        const hit = pickUniqueSuffixMatch(bySuffix, [spec.replace(/^\.?\//, "")]);
        if (hit) return hit;
    }
    for (const entry of composerPsr4 ?? []) {
        if (!spec.startsWith(entry.prefix)) continue;
        const rest = spec.slice(entry.prefix.length).replace(/\\/g, "/");
        const cand = posix.join(entry.dir ?? "", `${rest}.php`);
        if (byId.has(cand)) return cand;
    }
    const parts = spec.split("\\").filter(Boolean);
    const hits = parts.map((_, i) => bySuffix.get(`${parts.slice(i).join("/")}.php`)).find(Boolean);
    return hits?.length === 1 ? hits[0] : spec;
}

/**
 * The folder of the modules that a Rust file declares. The root of a crate and `mod.rs` have them beside themselves.
 */
function rustModuleDirForFile(path, crateRootFiles) {
    const dir = posix.dirname(path),
        isRoot =
            /(?:^|\/)(?:mod|lib|main)\.rs$|(?:^|\/)(?:src\/bin|examples|tests)\/[^/]+\.rs$/.test(path) ||
            crateRootFiles.has(path);
    return under(dir, isRoot ? "" : posix.basename(path, ".rs"));
}

/** `path` in the folder `dir`, where "" and "." both are the repository itself. */
function under(dir, path) {
    const joined = posix.join(dir, path);
    return joined === "." ? "" : joined;
}

function resolveRustModuleCandidates(baseDir, segs, rootFiles, byId, allowRootFallback = false) {
    for (let k = segs.length; k >= 1; k--) {
        const path = under(baseDir, segs.slice(0, k).join("/")),
            hits = [`${path}.rs`, `${path}/mod.rs`].filter((file) => byId.has(file));
        if (hits.length) return hits.length === 1 ? hits[0] : null;
    }
    // The library comes before the program.
    return allowRootFallback || segs.length <= 1 ? (rootFiles.find((file) => byId.has(file)) ?? null) : null;
}

function resolveRustRelativeUse(normSpec, fpath, byId, owningRoot, crateRootFiles) {
    const parts = normSpec.split("/").filter(Boolean),
        fallback = parts.join("::");
    let cur = rustModuleDirForFile(fpath, crateRootFiles),
        idx = 0;
    while (idx < parts.length && (parts[idx] === "self" || parts[idx] === "super")) {
        if (parts[idx] === "super") {
            if (cur === "" || (owningRoot !== null && cur === owningRoot)) return fallback;
            const slash = cur.lastIndexOf("/");
            cur = slash >= 0 ? cur.slice(0, slash) : "";
            if (owningRoot !== null && cur !== owningRoot && !pathUnderPrefix(cur, owningRoot)) return fallback;
        }
        idx++;
    }
    const fallbacks =
        cur === "" || cur === owningRoot
            ? ["lib.rs", "main.rs", "mod.rs"].map((file) => under(cur, file))
            : [`${cur}.rs`, `${cur}/mod.rs`];
    return resolveRustModuleCandidates(cur, parts.slice(idx), fallbacks, byId, true) ?? fallback;
}

function resolveRustUse(spec, file, byId, crateRoots, cargoCrates, crateRootFiles) {
    const normSpec = spec.trim().replace(/::/g, "/").replace(/\/+$/, ""),
        fpath = file;
    const owningRoot = crateRoots.find((r) => pathUnderPrefix(fpath, r)) ?? null;
    if (/^(?:self|super)(?:\/|$)/.test(normSpec))
        return resolveRustRelativeUse(normSpec, fpath, byId, owningRoot, crateRootFiles);
    const firstSeg = normSpec.split("/")[0];
    if (firstSeg && firstSeg !== "crate" && cargoCrates?.get?.(firstSeg) !== undefined) {
        const info = cargoCrates.get(firstSeg),
            root = info.dir ?? info;
        const wsHit = resolveRustModuleCandidates(
            root,
            normSpec.split("/").slice(1),
            [info.libFile, under(root, "lib.rs"), under(root, "main.rs")],
            byId,
            true,
        );
        if (wsHit) return wsHit;
    }
    if (firstSeg && firstSeg !== "crate") {
        const curModDir = rustModuleDirForFile(fpath, crateRootFiles);
        if (curModDir !== owningRoot) {
            const localHit = resolveRustModuleCandidates(curModDir, normSpec.split("/").filter(Boolean), [], byId);
            if (localHit) return localHit;
        }
    }
    const isExplicitCrate = normSpec === "crate" || normSpec.startsWith("crate/");
    const full = normSpec.replace(/^crate\/?/, ""),
        fallback = full === "" ? "crate" : `crate::${full.replace(/\//g, "::")}`;
    if (owningRoot === null) return fallback;
    const libFile = under(owningRoot, "lib.rs"),
        mainFile = under(owningRoot, "main.rs"),
        extraRoots = [...crateRootFiles].filter(
            (path) =>
                under(posix.dirname(path), "") === owningRoot &&
                path !== libFile &&
                path !== mainFile &&
                path !== fpath,
        );
    const rootFiles = [...(crateRootFiles.has(fpath) ? [fpath] : []), libFile, ...extraRoots, mainFile];
    return (
        resolveRustModuleCandidates(owningRoot, full === "" ? [] : full.split("/"), rootFiles, byId, isExplicitCrate) ??
        fallback
    );
}

/** The longest module path, or replacement in a `go.mod`, that the import starts with decides. */
function resolveGoImport(spec, modules, filesByDir) {
    const known = modules.flatMap(({ module, dir, replaces = [] }) => [
        [module, dir],
        ...replaces.map((one) => [one.old, posix.join(dir, one.local)]),
    ]);
    const [best] = known.filter(([path]) => pathUnderPrefix(spec, path)).sort(([a], [b]) => b.length - a.length);
    const files = best ? filesByDir.get(posix.join(best[1], spec.slice(best[0].length))) : null;
    return files?.length ? (files.find((file) => !file.endsWith("_test.go")) ?? files[0]) : spec;
}
