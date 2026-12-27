/** Finds dead code, import circles and tangled folders. Uses only proven links. */
import { existsSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { parseLayerRuleEntry } from "../blast/layer-rules.js";
import { parseJsonc } from "../util/jsonc.js";
import { globToRegExp, pushMap } from "../util/paths.js";
import { parseNodeSpan } from "../util/spans.js";
import { classifyZone, normPath } from "./store.js";

const CODE_REACH_RELATIONS = new Set([
    "imports",
    "reexports",
    "dynamic_load",
    "calls",
    "references",
    "instantiates",
    "extends",
    "implements",
    "decorates",
    "overrides",
]);
const SYMBOL_USAGE_RELATIONS = new Set([
    "calls",
    "references",
    "imports",
    "reexports",
    "instantiates",
    "extends",
    "implements",
    "decorates",
    "overrides",
]);
const ARTIFACT_ENTRY_RELATIONS = new Set([
    "manifest_link",
    "workflow_link",
    "mount_link",
    "asset_link",
    "dynamic_load",
]);
const NON_CODE_KINDS = new Set(["doc", "manifest", "workflow", "web", "asset", "config", "other"]);
const SKIP_DEAD_KINDS = new Set(["field", "property", "enum_member", "parameter"]);

const ENTRYPOINT_BASENAME_RE = /^(?:index|main|cli|server|app|entry|mod|lib|__init__|__main__|init)\.[a-z0-9]+$/i;
const LIFECYCLE_OR_FRAMEWORK_NAME_RE =
    /^(?:constructor|__[a-z0-9_]+__|toString|valueOf|toJSON|dispose|close|init|setup|teardown|beforeEach|afterEach|beforeAll|afterAll|render|mounted|created|connectedCallback|disconnectedCallback|attributeChangedCallback|default|main)$/i;
const CODE_EXT_RE = /(?:\.d)?\.[cm]?[jt]sx?$/;
const BUILD_DIR_RE = /^(?:dist|build|lib|out)\/(?:(?:esm?|cjs|types)\/)?/;
/**
 * Languages in which a file nobody imports is unused. A Go package or a Rust module is found by its place, and the
 * compiler reports the rest.
 */
const IMPORTED_BY_FILE_RE = /(?:^|\/)[^./][^/]*\.(?:[cm]?[jt]sx?|py|luau?)$/;
/** An attribute or decorator above a declaration hands it to something else, such as a route or a test runner. */
const DECORATED_RE = /^\s*(?:@\w|#\[)/;
/** `import * as ns`, `import("…")` and `require("…")` hand over every export of a file. */
const WHOLE_IMPORT_RE = /\bimport\s+(?:type\s+)?\*\s+as\b|\bimport\s*\(|=\s*require\s*\(/;
const GO_MAIN_RE = /^package main\b/m;
const HTTP_HANDLER_NAME_RE = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/;
const TYPE_DECL_FILE_RE = /\.d\.(?:ts|mts|cts|luau)$/i;
const DEFAULT_FOUNDATION_SEG_RE = /(?:^|\/)(?:util|utils|shared|common|types|constants|primitives)\//i;
const DEFAULT_TOP_LAYER_SEG_RE = /(?:^|\/)(?:cli|app|ui|viewer|server|routes|controllers|mcp|daemon)\//i;

export function isStrictExtractedEdge(e) {
    return Boolean(e && !e.broken && (!e.confidence || e.confidence === "extracted"));
}

const dirOf = (p) => posix.dirname(normPath(p));
const addSet = (map, k, v) => {
    let s = map.get(k);
    if (!s) map.set(k, (s = new Set()));
    s.add(v);
};

/**
 * The indexed files an entry of package.json stands for: itself, or for a built file like `dist/utils/*.js` its sources
 * in `src`.
 */
function sourcesOfEntry(dir, entry, codeFiles) {
    if (codeFiles.has(posix.join(dir, entry))) return [posix.join(dir, entry)];
    const source = globToRegExp(
        posix.join(dir, entry.replace(BUILD_DIR_RE, "src/").replace(CODE_EXT_RE, "").replace("*", "**")),
    );
    return [...codeFiles].filter((file) => source.test(file.replace(CODE_EXT_RE, "")));
}

/** The files that the packages of this repository offer to others. */
function collectPackageEntrypoints(repoRoot, idx) {
    const entries = new Set();
    for (const dir of repoRoot ? idx.packageDirs : [])
        for (const file of entrypointsOfPackage(repoRoot, dir, idx.allCodeFiles)) entries.add(file);
    return entries;
}

function entrypointsOfPackage(repoRoot, dir, codeFiles) {
    const entries = new Set();
    const pkgPath = join(resolve(repoRoot), dir, "package.json");
    if (!existsSync(pkgPath)) return entries;
    try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        const addVal = (val) => {
            if (typeof val === "string") {
                const cleaned = normPath(val);
                if (cleaned && !cleaned.startsWith(".."))
                    for (const file of sourcesOfEntry(dir, cleaned, codeFiles)) entries.add(file);
            } else if (val && typeof val === "object") {
                for (const v of Object.values(val)) addVal(v);
            }
        };
        for (const k of ["main", "module", "browser", "bin", "exports"]) addVal(pkg[k]);
    } catch {
        /* malformed package.json */
    }
    return entries;
}

function buildGraphIndices(graph) {
    const byId = new Map(),
        fileNodes = new Map(),
        symbolsByFile = new Map();
    const prodFiles = new Set(),
        allCodeFiles = new Set(),
        packageDirs = new Set(["."]);
    for (const n of graph?.nodes ?? []) {
        if (!n?.id) continue;
        byId.set(n.id, n);
        if (posix.basename(n.path || "") === "package.json") packageDirs.add(posix.dirname(normPath(n.path)));
        if (n.kind === "file") {
            const p = normPath(n.path || n.id);
            fileNodes.set(p, n);
            allCodeFiles.add(p);
            if (classifyZone(p) === "production" && !TYPE_DECL_FILE_RE.test(p)) prodFiles.add(p);
        } else if (n.path && !NON_CODE_KINDS.has(n.kind)) {
            pushMap(symbolsByFile, normPath(n.path), n);
        }
    }

    const fileAdjOut = new Map(),
        fileImporters = new Map(),
        fileReexportedBy = new Map();
    const runtimeImportOut = new Map(),
        runtimeImportIn = new Map();
    const incomingSymbolCross = new Map(),
        incomingSymbolIntra = new Map();
    const artifactTargets = new Set(),
        fileHasStaticEdge = new Set();

    for (const e of graph?.edges ?? []) {
        if (!e || e.broken || e.relation === "contains") continue;
        const tgtNode = byId.get(e.target);
        if (ARTIFACT_ENTRY_RELATIONS.has(e.relation)) {
            const tgtPath = normPath(tgtNode?.path || e.target);
            if (tgtPath) artifactTargets.add(tgtPath);
            if (e.relation !== "dynamic_load") continue;
        }
        if (!isStrictExtractedEdge(e)) continue;
        const srcNode = byId.get(e.source);
        const srcPath = normPath(srcNode?.path || (fileNodes.has(normPath(e.source)) ? e.source : ""));
        const tgtPath = normPath(tgtNode?.path || (fileNodes.has(normPath(e.target)) ? e.target : ""));

        if (CODE_REACH_RELATIONS.has(e.relation) && srcPath && tgtPath && srcPath !== tgtPath) {
            addSet(fileAdjOut, srcPath, tgtPath);
            addSet(fileImporters, tgtPath, srcPath);
            if (e.relation === "reexports") addSet(fileReexportedBy, tgtPath, srcPath);
            fileHasStaticEdge.add(srcPath < tgtPath ? `${srcPath}\0${tgtPath}` : `${tgtPath}\0${srcPath}`);
            if (
                (e.relation === "imports" || e.relation === "reexports") &&
                !e.typeOnly &&
                prodFiles.has(srcPath) &&
                prodFiles.has(tgtPath)
            ) {
                addSet(runtimeImportOut, srcPath, tgtPath);
                addSet(runtimeImportIn, tgtPath, srcPath);
            }
        }
        if (SYMBOL_USAGE_RELATIONS.has(e.relation) && tgtNode && tgtNode.kind !== "file" && srcPath) {
            if (srcPath !== tgtPath) addSet(incomingSymbolCross, tgtNode.id, srcPath);
            else if (e.source !== tgtNode.id)
                incomingSymbolIntra.set(tgtNode.id, (incomingSymbolIntra.get(tgtNode.id) || 0) + 1);
        }
    }
    return {
        byId,
        packageDirs,
        fileNodes,
        symbolsByFile,
        prodFiles,
        allCodeFiles,
        fileAdjOut,
        fileImporters,
        fileReexportedBy,
        runtimeImportOut,
        runtimeImportIn,
        incomingSymbolCross,
        incomingSymbolIntra,
        artifactTargets,
        fileHasStaticEdge,
    };
}

function collectEntrypoints(idx, repoRoot) {
    const entrypoints = new Set();
    for (const p of collectPackageEntrypoints(repoRoot, idx)) entrypoints.add(p);
    const artifactDirPrefixes = [];
    for (const p of idx.artifactTargets) {
        if (idx.allCodeFiles.has(p)) entrypoints.add(p);
        else if (p && !p.includes(".")) artifactDirPrefixes.push(p.endsWith("/") ? p : `${p}/`);
    }
    for (const p of idx.allCodeFiles) {
        const zone = classifyZone(p);
        if (
            zone === "test" ||
            zone === "script" ||
            zone === "config" ||
            zone === "vendor" ||
            (artifactDirPrefixes.length > 0 && artifactDirPrefixes.some((pref) => p.startsWith(pref))) ||
            (p.split("/").length <= 2 && ENTRYPOINT_BASENAME_RE.test(posix.basename(p))) ||
            p.endsWith("/__main__.py")
        ) {
            entrypoints.add(p);
        }
    }
    return entrypoints;
}

function bfsReachable(seeds, adjOut) {
    const visited = new Set(seeds);
    const queue = [...visited];
    for (let head = 0; head < queue.length; head++) {
        for (const nxt of adjOut.get(queue[head]) ?? []) {
            if (!visited.has(nxt)) {
                visited.add(nxt);
                queue.push(nxt);
            }
        }
    }
    return visited;
}

const isIdentStart = (ch) => (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 36;
const isIdentPart = (ch) => isIdentStart(ch) || (ch >= 48 && ch <= 57);

function skipSlashComment(text, i, len) {
    const next = text.charCodeAt(i + 1);
    if (next === 42) {
        const end = text.indexOf("*/", i + 2);
        return end === -1 ? len : end + 2;
    }
    if (next === 47) {
        const prev = i > 0 ? text.charCodeAt(i - 1) : 0;
        if (prev !== 58 && prev !== 92) {
            const nl = text.indexOf("\n", i + 2);
            return nl === -1 ? len : nl + 1;
        }
    }
    return -1;
}

function skipStringLiteral(text, i, len) {
    const q = text.charCodeAt(i);
    if (q !== 39 && q !== 34 && q !== 96) return -1;
    let j = i + 1;
    while (j < len) {
        const c = text.charCodeAt(j);
        if (c === 92 && j + 1 < len) {
            j += 2;
            continue;
        }
        if (c === q) return j + 1;
        if (q !== 96 && c === 10) return j + 1;
        j++;
    }
    return len;
}

function buildIdentCountMap(src) {
    const counts = new Map();
    if (!src) return counts;
    const text = String(src),
        len = text.length;
    for (let i = 0; i < len; ) {
        const ch = text.charCodeAt(i);
        if (ch === 47 && i + 1 < len) {
            const jumped = skipSlashComment(text, i, len);
            if (jumped !== -1) {
                i = jumped;
                continue;
            }
        }
        const strEnd = skipStringLiteral(text, i, len);
        if (strEnd !== -1) {
            i = strEnd;
            continue;
        }
        if (isIdentStart(ch)) {
            const start = i++;
            while (i < len && isIdentPart(text.charCodeAt(i))) i++;
            const tok = text.slice(start, i);
            counts.set(tok, (counts.get(tok) || 0) + 1);
            continue;
        }
        i++;
    }
    return counts;
}

const IMPLICIT_EXPORT_EXT_RE = /\.(?:pyi?|luau?|c|cc|cpp|cxx|h|hh|hpp)$/i;

function bareSymbolIdent(name) {
    if (!name) return "";
    const idx = Math.max(name.lastIndexOf("."), name.lastIndexOf(":"));
    return idx >= 0 ? name.slice(idx + 1) : name;
}

function isReferencedByAnyImporter(symName, importers, getIdentCounts) {
    if (!importers) return false;
    const bare = bareSymbolIdent(symName);
    for (const impFile of importers) {
        const counts = getIdentCounts(impFile);
        if ((counts?.get(symName) || 0) > 0 || (bare && bare !== symName && (counts?.get(bare) || 0) > 0)) return true;
    }
    return false;
}

function detectFileDeadSymbols(f, idx, publicApiFiles, getIdentCounts, findings, fileText) {
    const text = fileText(f);
    // What a Go package exports is its public API, unless the package is a program or internal.
    const isPublicApi =
        publicApiFiles.has(f) || (f.endsWith(".go") && !GO_MAIN_RE.test(text) && !/(?:^|\/)internal\//.test(f));
    const lines = text.split("\n");
    const isDecorated = (line) => DECORATED_RE.test(lines[line - 1] ?? "") || DECORATED_RE.test(lines[line - 2] ?? "");
    const importers = idx.fileImporters.get(f);
    const reexporters = idx.fileReexportedBy.get(f);
    const stem = posix.basename(f).replace(/\.\w+$/, "");
    const isTakenWhole = [...(importers ?? [])].some((file) =>
        fileText(file)
            .split("\n")
            .some((line) => WHOLE_IMPORT_RE.test(line) && line.includes(stem)),
    );
    const isPublicReexported = Boolean(reexporters && [...reexporters].some((rx) => publicApiFiles.has(rx)));
    const isImplicitExportLang = IMPLICIT_EXPORT_EXT_RE.test(f);
    const fileSyms = idx.symbolsByFile.get(f) ?? [];
    const spans = fileSyms.map((s) => parseNodeSpan(s)).filter((s) => s && s.end > s.start);

    for (const sym of fileSyms) {
        if (
            !sym.name ||
            sym.name.startsWith("_") ||
            LIFECYCLE_OR_FRAMEWORK_NAME_RE.test(sym.name) ||
            HTTP_HANDLER_NAME_RE.test(sym.name) ||
            SKIP_DEAD_KINDS.has(sym.kind)
        )
            continue;
        if (sym.kind === "module") continue;
        const bare = bareSymbolIdent(sym.name);
        const span = parseNodeSpan(sym) ?? { start: 1, end: 1 };
        const crossCallers = idx.incomingSymbolCross.get(sym.id)?.size ?? 0;
        const intraCallers = idx.incomingSymbolIntra.get(sym.id) ?? 0;

        if (sym.exported) {
            if (
                isPublicApi ||
                isPublicReexported ||
                isTakenWhole ||
                crossCallers > 0 ||
                isReferencedByAnyImporter(sym.name, importers, getIdentCounts)
            )
                continue;
            // A member is used through what contains it.
            if (
                sym.owner ||
                spans.some((s) => s.start <= span.start && s.end >= span.end && s.end - s.start > span.end - span.start)
            )
                continue;
            if (isDecorated(span.start)) continue;
            const ownCounts = getIdentCounts(f);
            const ownRefs = Math.max(ownCounts?.get(sym.name) || 0, bare ? ownCounts?.get(bare) || 0 : 0);
            const overExported = intraCallers > 0 || ownRefs >= 2;
            if (overExported && isImplicitExportLang) continue;
            findings.push({
                rule: overExported ? "over_exported" : "dead_export",
                category: "dead_code",
                severity: overExported ? "low" : "medium",
                file: f,
                line: span.start,
                endLine: span.end,
                symbol: sym.name,
                message: overExported
                    ? `Exported ${sym.kind} \`${sym.name}\` has 0 external callers (used only within ${f}) — remove \`export\`.`
                    : `Unused exported ${sym.kind} \`${sym.name}\` has 0 extracted callers across the repo.`,
            });
        } else if (
            (sym.kind === "function" || sym.kind === "class") &&
            !sym.owner &&
            crossCallers === 0 &&
            intraCallers === 0
        ) {
            const ownCounts = getIdentCounts(f);
            const ownRefs = Math.max(ownCounts?.get(sym.name) || 0, bare ? ownCounts?.get(bare) || 0 : 0);
            if (ownRefs >= 2 || isDecorated(span.start)) continue;
            findings.push({
                rule: "dead_symbol",
                category: "dead_code",
                severity: "low",
                file: f,
                line: span.start,
                endLine: span.end,
                symbol: sym.name,
                message: `Nothing uses the ${sym.kind} \`${sym.name}\`.`,
            });
        }
    }
}

function detectDeadCode(idx, repoRoot, fileFilter, fileContents = null) {
    const findings = [];
    if (idx.prodFiles.size < 2) return findings;
    const reachable = bfsReachable(collectEntrypoints(idx, repoRoot), idx.fileAdjOut);
    const deadModules = new Set();
    for (const f of idx.prodFiles) {
        if (reachable.has(f) || !IMPORTED_BY_FILE_RE.test(f)) continue;
        deadModules.add(f);
        if (fileFilter && !fileFilter(f)) continue;
        const span = parseNodeSpan(idx.fileNodes.get(f)) ?? { start: 1, end: 1 };
        findings.push({
            rule: "dead_module",
            category: "dead_code",
            severity: "medium",
            file: f,
            line: 1,
            endLine: span.end,
            symbol: posix.basename(f),
            message: `No entry point, manifest, workflow or test leads to \`${f}\`.`,
        });
    }

    const publicApiFiles = collectPackageEntrypoints(repoRoot, idx);
    for (const p of idx.prodFiles) {
        if (
            (p.split("/").length <= 2 || /^sidecars?\//i.test(p)) &&
            /^(?:index|main|lib|mod)\.[a-z0-9]+$/i.test(posix.basename(p))
        )
            publicApiFiles.add(p);
    }
    const fileText = (file) => String(fileContents?.get(file) ?? "");
    const identCache = new Map();
    const getIdentCounts = (relPath) => {
        if (!fileContents?.has(relPath)) return null;
        let map = identCache.get(relPath);
        if (!map) identCache.set(relPath, (map = buildIdentCountMap(fileContents.get(relPath))));
        return map;
    };
    for (const f of idx.prodFiles) {
        // The Rust compiler reports unused code itself, and it sees the traits, macros and features that we do not.
        // A shell script is sourced through a path that is often only known when it runs.
        if (deadModules.has(f) || /\.(?:rs|sh|bash|zsh)$/.test(f) || (fileFilter && !fileFilter(f))) continue;
        detectFileDeadSymbols(f, idx, publicApiFiles, getIdentCounts, findings, fileText);
    }
    return findings;
}

function findStronglyConnectedComponents(nodes, adjOut) {
    let nextIndex = 0;
    const indexMap = new Map(),
        lowlink = new Map(),
        onStack = new Set(),
        tarjanStack = [],
        sccs = [];
    for (const start of nodes) {
        if (indexMap.has(start)) continue;
        const callStack = [{ node: start, iter: null, pos: 0 }];
        while (callStack.length > 0) {
            const frame = callStack[callStack.length - 1];
            const v = frame.node;
            if (frame.iter === null) {
                indexMap.set(v, nextIndex);
                lowlink.set(v, nextIndex++);
                tarjanStack.push(v);
                onStack.add(v);
                frame.iter = adjOut.has(v) ? [...adjOut.get(v)] : [];
            }
            if (frame.pos < frame.iter.length) {
                const w = frame.iter[frame.pos++];
                if (!indexMap.has(w)) callStack.push({ node: w, iter: null, pos: 0 });
                else if (onStack.has(w)) lowlink.set(v, Math.min(lowlink.get(v), indexMap.get(w)));
            } else {
                if (lowlink.get(v) === indexMap.get(v)) {
                    const comp = [];
                    while (tarjanStack.length > 0) {
                        const w = tarjanStack.pop();
                        onStack.delete(w);
                        comp.push(w);
                        if (w === v) break;
                    }
                    if (comp.length >= 2) sccs.push(comp.sort());
                }
                callStack.pop();
                if (callStack.length > 0) {
                    const parent = callStack[callStack.length - 1].node;
                    lowlink.set(parent, Math.min(lowlink.get(parent), lowlink.get(v)));
                }
            }
        }
    }
    return sccs;
}

function sampleCyclePath(comp, adjOut) {
    const compSet = new Set(comp),
        start = comp[0],
        parent = new Map(),
        queue = [start],
        visited = new Set([start]);
    for (let head = 0; head < queue.length; head++) {
        const u = queue[head];
        for (const v of adjOut.get(u) ?? []) {
            if (!compSet.has(v)) continue;
            if (v === start) {
                const path = [start];
                for (let cur = u; cur && cur !== start && path.length < 8; cur = parent.get(cur)) path.push(cur);
                path.push(start);
                return path.reverse();
            }
            if (!visited.has(v)) {
                visited.add(v);
                parent.set(v, u);
                queue.push(v);
            }
        }
    }
    return comp.slice(0, 4);
}

function subsystemDirOf(filePath) {
    const parts = normPath(filePath).split("/");
    return parts.length <= 2 ? parts[0] || "." : `${parts[0]}/${parts[1]}`;
}

function computeEdgeDensity(comp, adjOut) {
    const compSet = new Set(comp);
    let edges = 0;
    for (const u of comp) for (const v of adjOut.get(u) ?? []) if (compSet.has(v)) edges++;
    const max = comp.length * (comp.length - 1);
    return max > 0 ? Math.round((edges / max) * 1000) / 1000 : 0;
}

function detectDepCycles(idx, fileFilter) {
    const findings = [];
    // Rust modules of one crate are compiled together and refer to each other freely.
    const prodList = [...idx.prodFiles].filter((file) => !file.endsWith(".rs")).sort();
    if (prodList.length < 2) return findings;
    const totalDirs = Math.max(1, new Set(prodList.map(dirOf)).size);
    const coveredDirCycles = new Set();

    for (const comp of findStronglyConnectedComponents(prodList, idx.runtimeImportOut)) {
        if (fileFilter && !comp.some(fileFilter)) continue;
        const dirs = [...new Set(comp.map(dirOf))].sort();
        const subDirs = [...new Set(comp.map(subsystemDirOf))].sort();
        if (subDirs.length >= 2) coveredDirCycles.add(subDirs.join("\0"));
        const edgeDensity = computeEdgeDensity(comp, idx.runtimeImportOut);
        const sample = sampleCyclePath(comp, idx.runtimeImportOut);
        findings.push({
            rule: "dep_cycle",
            category: "architecture",
            severity: dirs.length >= 5 ? "critical" : dirs.length >= 2 ? "high" : "medium",
            file: comp[0],
            line: 1,
            endLine: 1,
            symbol: dirs.length >= 2 ? `${dirs.length}-dir cycle` : `${comp.length}-file cycle`,
            message: `${comp.length} files import each other in a circle: ${sample.join(" -> ")}`,
            meta: {
                sccSize: comp.length,
                sccDirs: dirs.length,
                totalDirs,
                edgeDensity,
                dirs,
                files: comp.slice(0, 20),
            },
        });
    }

    const subDirsAll = new Set(prodList.map(subsystemDirOf));
    const totalSubDirs = Math.max(1, subDirsAll.size);
    const dirAdj = new Map(),
        filesBySubDir = new Map();
    for (const u of prodList) {
        const du = subsystemDirOf(u);
        pushMap(filesBySubDir, du, u);
        for (const v of idx.runtimeImportOut.get(u) ?? []) {
            const dv = subsystemDirOf(v);
            if (du !== dv) addSet(dirAdj, du, dv);
        }
    }
    for (const dComp of findStronglyConnectedComponents([...subDirsAll].sort(), dirAdj)) {
        if (coveredDirCycles.has(dComp.join("\0"))) continue;
        const memberFiles = dComp.flatMap((d) => filesBySubDir.get(d) ?? []);
        if (fileFilter && !memberFiles.some(fileFilter)) continue;
        const edgeDensity = computeEdgeDensity(dComp, dirAdj);
        const sample = sampleCyclePath(dComp, dirAdj);
        findings.push({
            rule: "dep_cycle",
            category: "architecture",
            severity: dComp.length >= 5 ? "critical" : "high",
            file: memberFiles[0] || dComp[0],
            line: 1,
            endLine: 1,
            symbol: `${dComp.length}-dir cycle`,
            message: `${dComp.length} of ${totalSubDirs} directories import each other in a circle: ${sample.join(" -> ")}`,
            meta: {
                sccSize: memberFiles.length,
                sccDirs: dComp.length,
                totalDirs: totalSubDirs,
                edgeDensity,
                dirs: dComp,
                files: memberFiles.slice(0, 20),
            },
        });
    }
    return findings;
}

function loadConfiguredLayerRules(repoRoot) {
    const rules = [];
    if (!repoRoot) return rules;
    for (const fname of ["plexer.json", ".plexer.json", ".plexerrc.json"]) {
        const abs = join(resolve(repoRoot), fname);
        if (!existsSync(abs)) continue;
        try {
            const cfg = parseJsonc(readFileSync(abs, "utf8"));
            for (const entry of cfg?.layer_rules ?? cfg?.layerRules ?? cfg?.architecture?.layer_rules ?? []) {
                const parsed = parseLayerRuleEntry(entry);
                if (parsed) rules.push(parsed);
            }
        } catch {
            /* malformed config */
        }
    }
    return rules;
}

function detectLayerViolations(idx, repoRoot, fileFilter) {
    const findings = [];
    const compiled = loadConfiguredLayerRules(repoRoot).map((r) => ({
        fromRe: globToRegExp(r.from),
        toRes: (Array.isArray(r.to) ? r.to : [r.to]).map(globToRegExp),
        reason: r.reason || `Layer rule forbids ${r.from} -> ${Array.isArray(r.to) ? r.to.join(", ") : r.to}`,
    }));
    for (const [srcFile, targets] of idx.runtimeImportOut) {
        if (fileFilter && !fileFilter(srcFile)) continue;
        for (const tgtFile of targets) {
            const matched =
                compiled.find((r) => r.fromRe.test(srcFile) && r.toRes.some((re) => re.test(tgtFile)))?.reason ??
                (compiled.length === 0 &&
                DEFAULT_FOUNDATION_SEG_RE.test(srcFile) &&
                DEFAULT_TOP_LAYER_SEG_RE.test(tgtFile)
                    ? `Foundation module \`${srcFile}\` should not import top-level layer \`${tgtFile}\``
                    : null);
            if (matched) {
                findings.push({
                    rule: "layer_violation",
                    category: "architecture",
                    severity: "high",
                    file: srcFile,
                    line: 1,
                    endLine: 1,
                    symbol: tgtFile,
                    message: `Layer violation: ${matched} (${srcFile} -> ${tgtFile}).`,
                });
            }
        }
    }
    return findings;
}

function detectSdpViolations(idx, fileFilter) {
    const findings = [],
        dirOut = new Map(),
        dirIn = new Map(),
        dirRepFile = new Map();
    for (const f of idx.prodFiles) if (!dirRepFile.has(dirOf(f))) dirRepFile.set(dirOf(f), f);
    for (const [srcFile, targets] of idx.runtimeImportOut) {
        const sd = dirOf(srcFile);
        for (const tgtFile of targets) {
            const td = dirOf(tgtFile);
            if (sd !== td) {
                addSet(dirOut, sd, td);
                addSet(dirIn, td, sd);
            }
        }
    }
    const instability = new Map();
    for (const d of dirRepFile.keys()) {
        const ca = dirIn.get(d)?.size ?? 0,
            ce = dirOut.get(d)?.size ?? 0;
        instability.set(d, { ca, ce, I: ca + ce > 0 ? ce / (ca + ce) : 0 });
    }
    for (const [sd, targets] of dirOut) {
        const s = instability.get(sd);
        const rep = dirRepFile.get(sd);
        if (!s || s.ca < 3 || s.I > 0.25 || (fileFilter && !fileFilter(rep))) continue;
        for (const td of targets) {
            const t = instability.get(td);
            if (!t || t.I < 0.75 || t.I - s.I < 0.5) continue;
            findings.push({
                rule: "sdp_violation",
                category: "architecture",
                severity: "medium",
                file: rep,
                line: 1,
                endLine: 1,
                symbol: `${sd} -> ${td}`,
                blastRadius: s.ca,
                message: `\`${sd}\`, which ${s.ca} others build on, imports \`${td}\`, which changes with what it imports.`,
            });
        }
    }
    return findings;
}

function detectLowCohesion(idx, graph, fileFilter) {
    const findings = [],
        intraEdgesByFile = new Map();
    for (const e of graph?.edges ?? []) {
        if (!isStrictExtractedEdge(e) || (e.relation !== "calls" && e.relation !== "references")) continue;
        const s = idx.byId.get(e.source),
            t = idx.byId.get(e.target);
        if (!s?.path || s.path !== t?.path || s.kind === "file" || t.kind === "file") continue;
        const p = normPath(s.path);
        if (idx.prodFiles.has(p)) pushMap(intraEdgesByFile, p, [s.id, t.id]);
    }
    for (const f of idx.prodFiles) {
        if (fileFilter && !fileFilter(f)) continue;
        const loc = parseNodeSpan(idx.fileNodes.get(f))?.end ?? 0;
        if (loc < 700) continue;
        const fns = (idx.symbolsByFile.get(f) ?? []).filter((s) => s.kind === "function" || s.kind === "method");
        if (fns.length < 6 || fns.filter((s) => s.exported).length / fns.length >= 0.7) continue;
        const fnSet = new Set(fns.map((s) => s.id));
        const adj = new Map();
        for (const [u, v] of intraEdgesByFile.get(f) ?? []) {
            addSet(adj, u, v);
            addSet(adj, v, u);
        }
        const visited = new Set(),
            components = [];
        for (const fnId of fnSet) {
            if (visited.has(fnId)) continue;
            const queue = [fnId];
            visited.add(fnId);
            let count = 0;
            for (let h = 0; h < queue.length; h++) {
                if (fnSet.has(queue[h])) count++;
                for (const nxt of adj.get(queue[h]) ?? [])
                    if (!visited.has(nxt)) {
                        visited.add(nxt);
                        queue.push(nxt);
                    }
            }
            components.push(count);
        }
        const multi = components.filter((c) => c >= 2).length;
        if ((multi >= 5 && loc >= 700) || (multi >= 4 && loc >= 1000)) {
            findings.push({
                rule: "low_cohesion",
                category: "architecture",
                severity: loc >= 1200 && multi >= 6 ? "medium" : "low",
                file: f,
                line: 1,
                endLine: loc,
                symbol: posix.basename(f),
                blastRadius: idx.runtimeImportIn.get(f)?.size ?? 0,
                message: `${fns.length} functions in ${loc} lines form ${components.length} groups that do not call each other.`,
                meta: {
                    components: components.length,
                    lcom4: components.length,
                    multiSymbolClusters: multi,
                    functions: fns.length,
                    loc,
                },
            });
        }
    }
    return findings;
}

function detectHiddenCoupling(idx, gitHistory, fileFilter) {
    const findings = [],
        coChanges = gitHistory?.coChanges;
    if (!coChanges || typeof coChanges !== "object") return findings;
    const seenPairs = new Set();
    for (const [rawSrc, partners] of Object.entries(coChanges)) {
        const src = normPath(rawSrc);
        if (!idx.prodFiles.has(src)) continue;
        for (const p of partners ?? []) {
            const tgt = normPath(p.partner);
            if (!idx.prodFiles.has(tgt) || src === tgt || (p.coCommits || 0) < 4 || (p.couplingRatio || 0) < 0.65)
                continue;
            const pairKey = src < tgt ? `${src}\0${tgt}` : `${tgt}\0${src}`;
            if (seenPairs.has(pairKey) || idx.fileHasStaticEdge.has(pairKey)) continue;
            seenPairs.add(pairKey);
            if (fileFilter && !fileFilter(src) && !fileFilter(tgt)) continue;
            findings.push({
                rule: "hidden_coupling",
                category: "architecture",
                severity: p.coCommits >= 8 && p.couplingRatio >= 0.8 ? "high" : "medium",
                file: src,
                line: 1,
                endLine: 1,
                symbol: tgt,
                message: `\`${src}\` and \`${tgt}\` changed together in ${p.coCommits} commits (${Math.round(p.couplingRatio * 100)}%), but nothing links them.`,
            });
        }
    }
    return findings;
}

export function runGraphMetrics(
    graph,
    { repoRoot = null, gitHistory = null, fileFilter = null, fileContents = null } = {},
) {
    if (!graph || !Array.isArray(graph.nodes))
        return { findings: [], prodFileCount: 0, fanInByFile: new Map(), fanOutByFile: new Map() };
    const idx = buildGraphIndices(graph);
    const findings = [
        ...detectDeadCode(idx, repoRoot, fileFilter, fileContents),
        ...detectDepCycles(idx, fileFilter),
        ...detectLayerViolations(idx, repoRoot, fileFilter),
        ...detectSdpViolations(idx, fileFilter),
        ...detectLowCohesion(idx, graph, fileFilter),
        ...detectHiddenCoupling(idx, gitHistory, fileFilter),
    ];
    const fanInByFile = new Map(),
        fanOutByFile = new Map();
    for (const f of idx.allCodeFiles) {
        fanInByFile.set(f, idx.runtimeImportIn.get(f)?.size ?? 0);
        fanOutByFile.set(f, idx.runtimeImportOut.get(f)?.size ?? 0);
    }
    return { findings, prodFileCount: idx.prodFiles.size, fanInByFile, fanOutByFile };
}
