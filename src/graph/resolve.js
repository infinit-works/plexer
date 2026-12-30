import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { ensureMapSet, GENERIC_MEMBER_NAMES, isCompoundIdentifierName } from "../util/id.js";
import { compareUtf16 } from "../util/paths.js";
import { reachable } from "../util/languages.js";
import { resolveLuauEdges } from "./luau/resolve-edges.js";
import { linkUses } from "./types/links.js";
import {
    isLuauModeEdge,
    packageOf,
    preferConcreteDefs,
    PY_EXT,
    resolveImportTargetForFile,
} from "./resolve/imports.js";
import {
    buildResolutionIndex,
    cachedIsTestPath,
    crossesBoundaryOrFixture,
    emitUnambiguousSchemaLinks,
} from "./resolve/index.js";

const MAX_DYNAMIC_LOAD_EXPANSION = 48;
const STRICT_NOMINAL_METHOD_EXT = /\.(?:go|java|cs|swift|kt|scala|rs|c|h|cc|cpp|cxx|hpp|hh)$/i;
const NON_CODE_MANIFEST_IMPORT_EXT_RE = /\.(?:json|jsonc|toml|ya?ml)$/i;
const NON_CODE_DOC_IMPORT_EXT_RE = /\.(?:md|mdx)$/i;
const NON_CODE_ASSET_IMPORT_EXT_RE =
    /\.(?:css|scss|sass|less|styl|pcss|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|ogg|wasm|pdf|html?|txt)$/i;

const CONFIDENCE_RANK = { interface_dispatch: 1, inferred: 2, extracted: 3 };

/**
 * The links of the graph. Those of one definition to another with the same relation are one link with all their lines.
 */
class Edges {
    constructor() {
        this.list = [];
        this.bySource = new Map();
    }

    add(source, target, relation, confidence, isTypeOnly = false, line, { rawRef, refKind, broken, reason } = {}) {
        if (!this.bySource.has(source)) this.bySource.set(source, new Map());
        const own = this.bySource.get(source),
            key = `${relation} ${target}`;
        let edge = own.get(key);
        if (!edge) {
            edge = { source, target, relation, confidence };
            if (isTypeOnly) edge.typeOnly = true;
            own.set(key, edge);
            this.list.push(edge);
        }
        if (CONFIDENCE_RANK[confidence] > CONFIDENCE_RANK[edge.confidence]) edge.confidence = confidence;
        if (!isTypeOnly) delete edge.typeOnly;
        if (line > 0) (edge.sites ??= []).push(line);
        if (rawRef !== undefined) edge.rawRef ??= rawRef;
        if (refKind !== undefined) edge.refKind ??= refKind;
        if (broken !== undefined && !edge.broken) edge.broken = broken;
        if (broken && reason !== undefined) edge.reason = reason;
    }

    finish() {
        for (const edge of this.list)
            if (edge.sites?.length > 1) edge.sites = [...new Set(edge.sites)].sort((a, b) => a - b);
        return this.list;
    }
}

// ── Links by Name ────────────────────────────────────────────────────────────

const isNestedInnerFn = (n) =>
    Boolean(
        n &&
            n.kind === "function" &&
            typeof n.id === "string" &&
            n.id.includes("#") &&
            n.id.indexOf(".", n.id.indexOf("#") + 1) >= 0,
    );

const baseIdOf = (id) => id.replace(/~\d+$/, "");

function uniqueByBaseId(list) {
    if (!list.length) return null;
    const base = baseIdOf(list[0].id);
    for (let i = 1; i < list.length; i++) if (baseIdOf(list[i].id) !== base) return null;
    return list[0];
}

function attachScopeGraph(resIdx, rawEdges, opts) {
    Object.defineProperty(resIdx, "scopeGraph", {
        configurable: true,
        get() {
            if (!this._scopeGraph) this._scopeGraph = buildScopeGraph(rawEdges, this, opts);
            return this._scopeGraph;
        },
    });
}

function resolveBarrel1HopForImp(imp, resIdx, opts, filesOf, barrelCache) {
    if (barrelCache.has(imp)) return barrelCache.get(imp);
    const { byId, reexportsByFile } = resIdx;
    const reexports = reexportsByFile.get(imp);
    if (!reexports?.length) {
        barrelCache.set(imp, null);
        return null;
    }
    const all = new Set(),
        byName = new Map();
    for (const re of reexports) {
        const hop = resolveImportTargetForFile(re.specifier, imp, resIdx, opts);
        if (!byId.has(hop)) continue;
        for (const f of filesOf(hop)) {
            all.add(f);
            if (re.exportedName) ensureMapSet(byName, re.exportedName).add(f);
        }
    }
    const res = all.size ? { all, byName } : null;
    barrelCache.set(imp, res);
    return res;
}

function collectBarrel1Hop(direct, resIdx, opts, filesOf, barrelCache) {
    const all = new Set(),
        byName = new Map();
    for (const imp of direct) {
        const cached = resolveBarrel1HopForImp(imp, resIdx, opts, filesOf, barrelCache);
        if (!cached) continue;
        for (const f of cached.all) all.add(f);
        for (const [name, set] of cached.byName) {
            const dst = ensureMapSet(byName, name);
            for (const f of set) dst.add(f);
        }
    }
    return all.size ? { all, byName } : null;
}

function buildScopeGraph(rawEdges, resIdx, opts) {
    const directByFile = new Map(),
        barrel1HopByFile = new Map(),
        barrelCache = new Map();
    const { byId, filesByPackage, hasLua } = resIdx;
    const filesOf = (file) => filesByPackage.get(packageOf(file))?.filter((one) => !one.endsWith("_test.go")) ?? [file];
    for (const e of rawEdges) {
        if (e.relation !== "imports" || !e.specifier || !e.file || (hasLua && isLuauModeEdge(e, byId))) continue;
        const target = resolveImportTargetForFile(e.specifier, e.file, resIdx, opts, e.isRustMod);
        if (!byId.has(target)) continue;
        for (const f of filesOf(target)) ensureMapSet(directByFile, e.file).add(f);
    }
    for (const [file, direct] of directByFile) {
        const hop = collectBarrel1Hop(direct, resIdx, opts, filesOf, barrelCache);
        if (hop) barrel1HopByFile.set(file, hop);
    }
    return { directByFile, barrel1HopByFile };
}

function narrowCandidates(pool, pred) {
    const filtered = pool.filter(pred);
    const unique = uniqueByBaseId(filtered);
    return { filtered, unique };
}

function tieBreakByBarrel(pool, barrel, name) {
    if (!barrel?.all) return { filtered: [], unique: null };
    const named = barrel.byName?.get(name);
    if (named) {
        const hit = narrowCandidates(pool, (c) => named.has(c.path));
        if (hit.unique || hit.filtered.length) return hit;
    }
    return narrowCandidates(pool, (c) => barrel.all.has(c.path));
}

const COMMON_DUP_NAMES = new Set(["new", "parse", "get", "build", "validate"]);
const ROOT_BUCKET_DIRS = new Set(["src", "lib", "app", "pkg", "packages", "internal", "cmd", "test", "tests"]);

function sharedDirDepth(a, b) {
    const da = posix.dirname(a),
        db = posix.dirname(b);
    if (da === "." || db === ".") return da === db ? 1 : 0;
    const pa = da.split("/"),
        pb = db.split("/");
    let i = 0;
    while (i < pa.length && i < pb.length && pa[i] === pb[i]) i++;
    return i;
}

function nearestDirPrefixCandidates(pool, file, pkg) {
    const samePkg = pkg !== file ? pool.filter((c) => packageOf(c.path) === pkg) : pool;
    if (samePkg.length < 2) return null;
    const depths = samePkg.map((c) => sharedDirDepth(file, c.path));
    const maxDepth = Math.max(...depths),
        minDepth = Math.min(...depths);
    if (maxDepth === 0 || maxDepth === minDepth) return null;
    if (maxDepth === 1) {
        const topSeg = posix.dirname(file).split("/")[0];
        if (ROOT_BUCKET_DIRS.has(topSeg)) return null;
    }
    const nearest = samePkg.filter((_, i) => depths[i] === maxDepth);
    return { filtered: nearest, unique: uniqueByBaseId(nearest) };
}

function matchesKwArgs(cand, kwArgs, evaluator) {
    const facts = evaluator.facts(cand);
    if (!facts) return false;
    const names = facts.names ? new Set(facts.names.filter(Boolean)) : null;
    if (names?.size && kwArgs.every((k) => names.has(k))) return true;
    if (facts.params?.length) {
        for (const pTerm of facts.params) {
            if (pTerm == null) continue;
            const pVal = evaluator.unaliased(evaluator.held(evaluator.evaluate(facts.file, pTerm)));
            if (!pVal || pVal.isOutside) continue;
            if (pVal.members && kwArgs.every((k) => Object.hasOwn(pVal.members, k))) return true;
            if (
                pVal.node &&
                kwArgs.every((k) => {
                    const m = evaluator.memberOfClass({ ...pVal, isInstance: true }, k, facts.file);
                    return Boolean(m && !m.isOutside);
                })
            )
                return true;
        }
    }
    return false;
}

function tieBreakByLocality(pool, file) {
    const dir = posix.dirname(file),
        pkg = packageOf(file);
    const sameDirOrPkg = narrowCandidates(
        pool,
        (c) => posix.dirname(c.path) === dir || (pkg !== file && packageOf(c.path) === pkg),
    );
    if (sameDirOrPkg.unique || sameDirOrPkg.filtered.length) return sameDirOrPkg;
    return nearestDirPrefixCandidates(pool, file, pkg);
}

function tieBreakByContext(pool, bestTier, ctx) {
    if (!ctx) return null;
    if (ctx.qualifier) {
        const q = narrowCandidates(pool, (c) => c.owner === ctx.qualifier);
        if (q.unique) return { node: q.unique, tier: bestTier || 4 };
        if (q.filtered.length) pool = q.filtered;
    }
    if (ctx.kwArgs?.length && ctx.evaluator) {
        const kw = narrowCandidates(pool, (c) => matchesKwArgs(c, ctx.kwArgs, ctx.evaluator));
        if (kw.unique) return { node: kw.unique, tier: bestTier || 4, kwMatched: true };
        if (kw.filtered.length) pool = kw.filtered;
    }
    if (ctx.evaluator && ctx.count !== undefined) {
        const a = narrowCandidates(pool, (c) => ctx.evaluator.choice.accepts(c, ctx.count));
        if (a.unique) return { node: a.unique, tier: bestTier || 4 };
    }
    return null;
}

/**
 * Deterministic 4-tier scope-graph tie-breaker when >1 candidate shares a name:
 * (1) direct import, (2) 1-hop imported barrel re-export,
 * (3) same package / nearest directory-prefix locality, (4) qualifier, keyword-arg, or call-arity match.
 */
function tieBreakCandidates(cands, file, name, resIdx, ctx = null) {
    const { directByFile, barrel1HopByFile } = resIdx.scopeGraph;
    const direct = directByFile.get(file);
    let pool = cands,
        bestTier = 0;

    const t1 = narrowCandidates(pool, (c) => Boolean(direct?.has(c.path)));
    if (t1.unique) return { node: t1.unique, tier: 1 };
    if (t1.filtered.length) [pool, bestTier] = [t1.filtered, 1];

    if (!bestTier) {
        const t2 = tieBreakByBarrel(pool, barrel1HopByFile.get(file), name);
        if (t2.unique) return { node: t2.unique, tier: 2 };
        if (t2.filtered.length) [pool, bestTier] = [t2.filtered, 2];
    }

    const t3 = tieBreakByLocality(pool, file);
    if (t3?.unique) return { node: t3.unique, tier: bestTier || 3 };
    if (t3?.filtered.length) [pool, bestTier] = [t3.filtered, bestTier || 3];

    return tieBreakByContext(pool, bestTier, ctx);
}

function isValidUntypedMember(found, file) {
    if (found.path !== file && found.path.endsWith(".luau") && !found.exported) return false;
    const isFunction =
        found.kind === "function" &&
        !STRICT_NOMINAL_METHOD_EXT.test(file) &&
        (found.owner || (found.exported && found.path !== file && !isNestedInnerFn(found)));
    return found.kind === "method" || found.kind === "property" || isFunction;
}

function allowUntypedCandidate(tied, name, isCommonDup, isSeen, ctx) {
    if (!tied) return null;
    if (isCommonDup) {
        const kwOk = tied.kwMatched || matchesKwArgs(tied.node, ctx.kwArgs, ctx.evaluator);
        return kwOk && (tied.tier <= 3 || isSeen(tied.node)) ? tied.node : null;
    }
    const ok =
        tied.tier <= 2 || isSeen(tied.node) || (tied.tier === 3 && (isCompoundIdentifierName(name) || tied.kwMatched));
    return ok ? tied.node : null;
}

/** The only definition with a name (or unique via scope-graph tie-breaking), for a call on an unknown type. */
function resolveUniqueUntypedMember(name, file, source, resIdx, ctx = null) {
    if (!name) return null;
    const lower = name.toLowerCase(),
        isCommonDup = COMMON_DUP_NAMES.has(lower);
    if (isCommonDup ? !ctx?.kwArgs?.length || !ctx?.evaluator : name.length < 4 || GENERIC_MEMBER_NAMES.has(lower))
        return null;
    const callerIsTest = cachedIsTestPath(file, resIdx),
        srcBase = baseIdOf(source);
    const all = [...(resIdx.globalName.get(name) ?? []), ...(resIdx.callableBySuffix.get(name) ?? [])].filter(
        (c) =>
            baseIdOf(c.id) !== srcBase &&
            isValidUntypedMember(c, file) &&
            reachable(file, c.path) &&
            (callerIsTest || !cachedIsTestPath(c.path, resIdx)) &&
            !crossesBoundaryOrFixture(file, c.path, resIdx, true),
    );
    if (!all.length) return null;
    const imported = resIdx.luauImportedByFile?.get(file) ?? resIdx.importedFilesByFile.get(file);
    const isSeen = (c) => c.path === file || Boolean(imported?.has(c.path));
    const single = uniqueByBaseId(all);
    if (single) {
        if (isCommonDup) return isSeen(single) && matchesKwArgs(single, ctx.kwArgs, ctx.evaluator) ? single : null;
        return isSeen(single) || isCompoundIdentifierName(name) ? single : null;
    }
    return allowUntypedCandidate(tieBreakCandidates(all, file, name, resIdx, ctx), name, isCommonDup, isSeen, ctx);
}

const VALUE_MEMBER_KINDS = new Set([
    "constant",
    "field",
    "variable",
    "property",
    "enum",
    "class",
    "type",
    "function",
    "method",
]);

function ownerOfNode(n) {
    if (n.owner) return n.owner;
    const tail = n.id.includes("#") ? n.id.slice(n.id.indexOf("#") + 1) : "";
    const dot = tail.lastIndexOf(".");
    return dot > 0 ? tail.slice(0, dot) : null;
}

/** `Store.get()`, by the name of the owner. */
function resolveQualified(owner, name, file, resIdx) {
    const callerIsTest = cachedIsTestPath(file, resIdx);
    const members = preferConcreteDefs(
        (resIdx.ownerMethod.get(`${owner}.${name}`) ?? []).filter(
            (c) =>
                reachable(file, c.path) &&
                (c.path === file ||
                    ((callerIsTest || !cachedIsTestPath(c.path, resIdx)) &&
                        !crossesBoundaryOrFixture(file, c.path, resIdx, true))),
        ),
    );
    return members.find((c) => c.path === file) ?? (members.length === 1 ? members[0] : null);
}

/** `Class.DEFAULT`, `mod.CONST`, `pkg.ErrFoo` for non-call qualified value accesses. */
function resolveQualifiedValue(qualifier, name, file, resIdx) {
    const callerIsTest = cachedIsTestPath(file, resIdx),
        imported = resIdx.importedFilesByFile.get(file);
    const allow = (c) =>
        reachable(file, c.path) &&
        (c.path === file ||
            ((callerIsTest || !cachedIsTestPath(c.path, resIdx)) &&
                !crossesBoundaryOrFixture(file, c.path, resIdx, true) &&
                (c.exported || imported?.has(c.path))));
    const owned = preferConcreteDefs(
        (resIdx.globalName.get(name) ?? []).filter(
            (c) => VALUE_MEMBER_KINDS.has(c.kind) && ownerOfNode(c) === qualifier && allow(c),
        ),
    );
    const localOwned = owned.find((c) => c.path === file);
    if (localOwned) return localOwned;
    if (owned.length === 1) return owned[0];
    if (owned.length > 1) {
        const hit = tieBreakCandidates(owned, file, name, resIdx);
        if (hit) return hit.node;
    }
    if (!imported?.size) return null;
    const byStem = [];
    for (const impFile of imported) {
        const stem = posix.basename(impFile, posix.extname(impFile));
        if (stem !== qualifier && posix.basename(posix.dirname(impFile)) !== qualifier) continue;
        for (const c of definedIn(impFile, name, resIdx))
            if (VALUE_MEMBER_KINDS.has(c.kind) && allow(c)) byStem.push(c);
    }
    return uniqueByBaseId(preferConcreteDefs(byStem));
}

function resolveReferenceEdge(e, resIdx, emit, opts, line) {
    if (e.viaAlias) {
        const file = resolveImportTargetForFile(e.viaAlias, e.file, resIdx, opts),
            all = preferConcreteDefs(definedIn(file, e.name, resIdx));
        const fit = all.filter(({ kind }) => VALUE_MEMBER_KINDS.has(kind)),
            [found, other] = fit.length ? fit : all;
        if (found && !other && found.id !== e.source) {
            emit(e.source, found.id, "references", "extracted", false, line);
            return;
        }
    }
    if (e.qualifier) {
        const member = resolveQualifiedValue(e.qualifier, e.name, e.file, resIdx);
        if (member && member.id !== e.source) {
            emit(e.source, member.id, "references", member.path === e.file ? "extracted" : "inferred", false, line);
            return;
        }
    }
    const kinds = ["class", "interface", "struct", "enum", "type", "module", "function", "variable", "constant"];
    const hit = resolveName(e.name, e.file, kinds, resIdx, { qualifier: e.qualifier });
    if (hit && hit.id !== e.source) emit(e.source, hit.id, "references", hit.confidence, false, line);
}

function resolveCallEdge(e, resIdx, emit, opts, line) {
    if (e.viaAlias) {
        const file = resolveImportTargetForFile(e.viaAlias, e.file, resIdx, opts),
            all = preferConcreteDefs(definedIn(file, e.name, resIdx));
        const fit = all.filter(({ kind }) => ["function", "method", "class", "module"].includes(kind)),
            [found, other] = fit.length ? fit : all;
        if (found && !other) {
            emit(e.source, found.id, "calls", "extracted", false, line);
            return;
        }
    }
    if (e.qualifier) {
        const member = resolveQualified(e.qualifier, e.name, e.file, resIdx);
        if (member) {
            emit(e.source, member.id, "calls", member.path === e.file ? "extracted" : "inferred", false, line);
            return;
        }
    }
    const hit = resolveName(e.name, e.file, ["function", "method"], resIdx, { qualifier: e.qualifier });
    // `items.add(1)` can call any `add`, but not after `function items.add(n)` in Lua. In a method `add`, it is hardly
    // that method itself.
    const isGuess =
        e.isValue &&
        !(
            e.qualifier &&
            resIdx.byId.get(hit?.id)?.signature?.replace("function ", "").startsWith(`${e.qualifier}.${e.name}`)
        );
    if (
        !hit ||
        (isGuess &&
            (hit.id === e.source || (hit.confidence === "inferred" && GENERIC_MEMBER_NAMES.has(e.name.toLowerCase()))))
    )
        return;
    emit(e.source, hit.id, "calls", isGuess ? "inferred" : hit.confidence, false, line);
}

const definedIn = (file, name, resIdx) => (resIdx.globalName.get(name) ?? []).filter(({ path }) => path === file);

function resolveName(name, file, kinds, resIdx, ctx = null) {
    const local = preferConcreteDefs(definedIn(file, name, resIdx).filter((n) => kinds.includes(n.kind)));
    if (local.length === 1) return { id: local[0].id, confidence: "extracted" };
    const callerIsTest = cachedIsTestPath(file, resIdx),
        imported = resIdx.importedFilesByFile.get(file);
    const all = preferConcreteDefs(
        (resIdx.globalName.get(name) ?? []).filter(
            (n) =>
                kinds.includes(n.kind) &&
                reachable(file, n.path) &&
                (n.path === file ||
                    ((callerIsTest || !cachedIsTestPath(n.path, resIdx)) &&
                        !crossesBoundaryOrFixture(file, n.path, resIdx, true) &&
                        !isNestedInnerFn(n) &&
                        (n.exported || imported?.has(n.path)))),
        ),
    );
    if (!all.length) return null;
    const seen = all.filter((n) => imported?.has(n.path));
    if (seen.length === 1) return { id: seen[0].id, confidence: "extracted" };
    if (all.length === 1) return { id: all[0].id, confidence: imported?.has(all[0].path) ? "extracted" : "inferred" };
    const pool = seen.length ? seen : all;
    const hit = tieBreakCandidates(pool, file, name, resIdx, ctx);
    if (!hit) return null;
    return {
        id: hit.node.id,
        confidence: hit.tier <= 2 || imported?.has(hit.node.path) ? "extracted" : "inferred",
    };
}

// ── Heritage, Asset Links & Dynamic Loads ────────────────────────────────────

function resolveHeritageRawEdge(e, resIdx, emit, line) {
    const hit = resolveName(
        e.name,
        e.file,
        e.relation === "implements" ? ["interface", "trait", "class", "module"] : ["class", "interface", "struct"],
        resIdx,
    );
    emit(e.source, hit?.id ?? e.name, e.relation, hit?.confidence ?? "inferred", false, line);
}

function buildAssetPathCandidates(clean, file) {
    if (clean.startsWith("/")) {
        const stripped = posix.normalize(clean.replace(/^\/+/, "")).replace(/^\.\//, "");
        return !stripped ||
            stripped === "." ||
            stripped === ".." ||
            stripped.startsWith("../") ||
            stripped.startsWith("..\\")
            ? []
            : [stripped, `public/${stripped}`, `static/${stripped}`, `src/${stripped}`];
    }
    const baseDir = posix.dirname(file);
    const norm = posix.normalize(baseDir === "." ? clean : `${baseDir}/${clean}`).replace(/^\.\//, "");
    return !norm || norm === "." || norm === ".." || norm.startsWith("../") || norm.startsWith("..\\") ? [] : [norm];
}

const findAssetOnDisk = (cands, opts) =>
    cands.find((c) => opts?.repoFileSet?.has(c) || (opts?.root && existsSync(join(opts.root, c)))) ?? null;

function resolveAssetLinkRawEdge(e, resIdx, emit, opts, line) {
    const clean = String(e.specifier ?? "")
        .split(/[?#]/)[0]
        .trim()
        .replace(/\\/g, "/");
    if (!clean) return;
    const rawRef = e.rawRef ?? e.specifier,
        refKind = e.refKind ?? "asset";
    if (e.preferCodeImport) {
        const dt = resolveImportTargetForFile(clean, e.file, resIdx, opts);
        if (resIdx.byId.has(dt)) {
            emit(e.source, dt, "imports", "extracted", false, line);
            return;
        }
        if (clean.startsWith("/")) {
            const s = clean.replace(/^\/+/, ""),
                hit = [s, `src/${s}`].find((c) => resIdx.byId.has(c));
            if (hit) {
                emit(e.source, hit, "imports", "extracted", false, line);
                return;
            }
        }
    }
    const cands = buildAssetPathCandidates(clean, e.file);
    if (!cands.length) return;
    const graphHit = cands.find((c) => resIdx.byId.has(c));
    if (graphHit) {
        emit(
            e.source,
            graphHit,
            e.preferCodeImport ? "imports" : "asset_link",
            "extracted",
            false,
            line,
            e.preferCodeImport ? {} : { rawRef, refKind, broken: false },
        );
        return;
    }
    if (opts?.root) {
        const diskHit = findAssetOnDisk(cands, opts);
        if (diskHit)
            emit(e.source, diskHit, "asset_link", "extracted", false, line, { rawRef, refKind, broken: false });
        else if (!e.optionalAsset)
            emit(e.source, cands[0], "asset_link", "extracted", false, line, {
                rawRef,
                refKind,
                broken: true,
                reason: "missing_target",
            });
        return;
    }
    if (!e.optionalAsset)
        emit(e.source, cands[0], "asset_link", "extracted", false, line, { rawRef, refKind, broken: false });
}

function tryRouteNonCodeImportEdge(e, opts, emit, line) {
    if (e.relation !== "imports" || typeof e.specifier !== "string") return false;
    const clean = e.specifier.split(/[?#]/)[0].trim().replace(/\\/g, "/");
    if (!clean || (!clean.startsWith("./") && !clean.startsWith("../") && !clean.startsWith("/"))) return false;
    const rel = NON_CODE_MANIFEST_IMPORT_EXT_RE.test(clean)
        ? "manifest_link"
        : NON_CODE_DOC_IMPORT_EXT_RE.test(clean)
          ? "doc_link"
          : NON_CODE_ASSET_IMPORT_EXT_RE.test(clean)
            ? "asset_link"
            : null;
    const hit = rel ? findAssetOnDisk(buildAssetPathCandidates(clean, e.file), opts) : null;
    if (!hit) return false;
    emit(e.source, hit, rel, "extracted", Boolean(e.typeOnly), line, {
        rawRef: e.specifier,
        refKind: "code_import",
        broken: false,
    });
    return true;
}

function resolveDynamicLoadPrefixTargets(e, resIdx) {
    const rawPrefix = String(e.prefixDir ?? "")
        .trim()
        .replace(/\\/g, "/");
    if (!rawPrefix) return [];
    const file = e.file ?? "",
        callerIsTest = cachedIsTestPath(file, resIdx);
    const suffix = typeof e.suffix === "string" ? e.suffix : "",
        isPy = PY_EXT.test(file),
        dirs = [];
    if (isPy) {
        const cleaned = rawPrefix.replace(/^\.+|\.+$/g, "").replace(/\./g, "/");
        if (rawPrefix.startsWith(".")) {
            const dots = rawPrefix.match(/^\.+/)?.[0].length ?? 1;
            const up = dots > 1 ? "../".repeat(dots - 1) : "";
            const relBase = posix.join(posix.dirname(file), up);
            const joined = cleaned
                ? posix.normalize(relBase === "." ? cleaned : `${relBase}/${cleaned}`)
                : posix.normalize(relBase);
            if (joined && joined !== "." && joined !== ".." && !joined.startsWith("../") && !joined.startsWith("..\\"))
                dirs.push(joined.replace(/\/+$/, ""));
        } else if (cleaned) dirs.push(cleaned, `src/${cleaned}`, `lib/${cleaned}`);
    } else {
        const baseDir = posix.dirname(file);
        const joined = rawPrefix.startsWith("/")
            ? posix.normalize(rawPrefix.replace(/^\/+/, ""))
            : posix.normalize(baseDir === "." ? rawPrefix : `${baseDir}/${rawPrefix}`);
        const norm = joined.replace(/^\.\//, "").replace(/\/+$/, "");
        if (norm && norm !== "." && norm !== ".." && !norm.startsWith("../") && !norm.startsWith("..\\"))
            dirs.push(norm);
    }
    if (!dirs.length) return [];
    const prefixes = [...new Set(dirs.map((d) => `${d}/`))],
        matched = [];
    const fileList = resIdx.fileIds ?? [];
    for (let i = 0; i < fileList.length; i++) {
        const id = fileList[i];
        if (id === e.source || id === file || crossesBoundaryOrFixture(file, id, resIdx, false)) continue;
        if (
            (!callerIsTest && cachedIsTestPath(id, resIdx)) ||
            (isPy && !PY_EXT.test(id)) ||
            (suffix && !id.endsWith(suffix))
        )
            continue;
        if (prefixes.some((dp) => id.startsWith(dp) || (isPy && id.includes(`/${dp}`)))) matched.push(id);
    }
    if (matched.length > 1) matched.sort(compareUtf16);
    return matched.length > MAX_DYNAMIC_LOAD_EXPANSION ? matched.slice(0, MAX_DYNAMIC_LOAD_EXPANSION) : matched;
}

function resolveNonLuauRawEdge(e, resIdx, emit, opts) {
    const { line } = e;
    if (e.relation === "contains" && e.targetId) {
        emit(e.source, e.targetId, "contains", "extracted", false, line);
        return;
    }
    if (e.relation === "asset_link" && e.specifier) {
        resolveAssetLinkRawEdge(e, resIdx, emit, opts, line);
        return;
    }
    if (e.relation === "dynamic_load") {
        const rawRef = e.rawRef ?? e.specifier ?? e.prefixDir;
        if (e.specifier) {
            const target = resolveImportTargetForFile(e.specifier, e.file, resIdx, opts);
            if (resIdx.byId.has(target) && target !== e.source)
                emit(e.source, target, "dynamic_load", "extracted", false, line, {
                    rawRef,
                    refKind: e.refKind ?? "dynamic_load",
                    broken: false,
                });
        } else if (e.prefixDir) {
            for (const t of resolveDynamicLoadPrefixTargets(e, resIdx))
                emit(e.source, t, "dynamic_load", "inferred", false, line, {
                    rawRef,
                    refKind: e.refKind ?? "dynamic_load_prefix",
                    broken: false,
                });
        }
        return;
    }
    if ((e.relation === "imports" || e.relation === "reexports") && e.specifier) {
        const target = resolveImportTargetForFile(e.specifier, e.file, resIdx, opts, e.isRustMod);
        if (e.relation === "imports" && !resIdx.byId.has(target)) {
            if (tryRouteNonCodeImportEdge(e, opts, emit, line) || e.optionalSubmodule) return;
        }
        emit(e.source, target, e.relation, "extracted", Boolean(e.typeOnly), line);
        return;
    }
    if (e.relation === "extends" || e.relation === "implements") resolveHeritageRawEdge(e, resIdx, emit, line);
    else if (e.relation === "references" && e.name) resolveReferenceEdge(e, resIdx, emit, opts, line);
    else if (e.relation === "calls") resolveCallEdge(e, resIdx, emit, opts, line);
}

function emitLuauBarrelTransitiveImports(edges, resIdx) {
    const reexportsByBarrel = new Map(),
        directImports = new Map();
    for (const e of edges.list) {
        if (e.relation === "reexports") ensureMapSet(reexportsByBarrel, e.source).add(e.target);
        else if (e.relation === "imports") ensureMapSet(directImports, e.source).add(e.target);
    }
    if (!reexportsByBarrel.size) return;
    const pending = [];
    for (const e of edges.list) {
        if (e.relation !== "calls" && e.relation !== "references") continue;
        const srcFile = e.source.split("#")[0],
            tgtFile = e.target.split("#")[0];
        if (!srcFile || !tgtFile || srcFile === tgtFile || directImports.get(srcFile)?.has(tgtFile)) continue;
        const srcNode = resIdx.byId.get(srcFile);
        if (!srcNode || (!srcFile.endsWith(".luau") && !srcNode.luauMode)) continue;
        for (const imp of directImports.get(srcFile) ?? []) {
            if (reexportsByBarrel.get(imp)?.has(tgtFile)) {
                pending.push([srcFile, tgtFile, e.sites?.[0]]);
                break;
            }
        }
    }
    for (const [srcFile, tgtFile, line] of pending) edges.add(srcFile, tgtFile, "imports", "extracted", false, line);
}

/**
 * The links of the code. With `files`, only those of some files, which are not Luau, and `outsideNames` has the names
 * that the others found. It returns such names by file: those of members that values from outside the repository have.
 */
export function linkCode(nodes, rawEdges, opts = {}, { files, outsideNames } = {}) {
    const resIdx = buildResolutionIndex(nodes, rawEdges, opts),
        { hasLua } = resIdx;
    attachScopeGraph(resIdx, rawEdges, opts);
    const edges = new Edges(),
        emit = edges.add.bind(edges);
    if (hasLua && !files) resolveLuauEdges(nodes, rawEdges, emit, opts, resIdx);
    for (const e of rawEdges)
        if ((!files || files.has(e.file)) && (!hasLua || !isLuauModeEdge(e, resIdx.byId)))
            resolveNonLuauRawEdge(e, resIdx, emit, opts);
    // An update gets the edited files first.
    const uses = rawEdges.filter((e) => e.types).sort((a, b) => compareUtf16(a.file, b.file));
    const guess = (name, file, source, ctx) => resolveUniqueUntypedMember(name, file, source, resIdx, ctx);
    const emitUse = resIdx.luauAliasTargets?.size
        ? (source, target, relation, confidence, isType, line) => {
              emit(source, target, relation, confidence, isType, line);
              if (relation !== "calls") return;
              const srcFile = source.split("#")[0];
              let cur = target;
              const seen = new Set([cur]);
              for (let hop = 0; hop < 4; hop++) {
                  const aliased = resIdx.luauAliasTargets.get(cur);
                  if (!aliased || seen.has(aliased)) break;
                  seen.add(aliased);
                  if (srcFile !== aliased.split("#")[0])
                      emit(source, aliased, "calls", "interface_dispatch", isType, line);
                  cur = aliased;
              }
          }
        : emit;
    const found = uses.length ? linkUses(uses, resIdx, opts, { emit: emitUse, guess, files, outsideNames }) : {};
    if (hasLua && !files) emitLuauBarrelTransitiveImports(edges, resIdx);
    if (!files) emitUnambiguousSchemaLinks(nodes, resIdx.schemaNodes, emit);
    return { edges: edges.finish(), outsideNames: found };
}
