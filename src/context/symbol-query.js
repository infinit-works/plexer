import { NON_CODE_FILE_NODE_KINDS } from "../util/fs.js";
import { NON_SCHEMA_ARTIFACT_LINK_RELATIONS, WALK_RELATIONS, isInterfaceDispatchEdge } from "../util/graph-types.js";
import { stripNodeOrdinals } from "../util/id.js";
import { normalizePathPrefix, pathUnderPrefix } from "../util/paths.js";
import { escapeRegExp, spanRange } from "../util/spans.js";
import { assertPrefixIndexed } from "./scopes.js";

export { WALK_RELATIONS, isInterfaceDispatchEdge };
const COUPLED_LINK_RELATIONS = new Set([...WALK_RELATIONS, ...NON_SCHEMA_ARTIFACT_LINK_RELATIONS]);
export const ARTIFACT_NODE_KINDS = NON_CODE_FILE_NODE_KINDS;

const EXTENSIONLESS_MANIFEST_NAMES = new Set([
    "makefile",
    "dockerfile",
    "justfile",
    "codeowners",
    "procfile",
    "gemfile",
    "rakefile",
    "vagrantfile",
    "jenkinsfile",
    "brewfile",
]);
const lowerNameCache = new WeakMap();
const getLowerName = (n) => {
    let v = lowerNameCache.get(n);
    if (v === undefined) {
        v = String(n.name ?? "").toLowerCase();
        lowerNameCache.set(n, v);
    }
    return v;
};

const edgeStamp = (edges) =>
    `${edges.length}\0${edges[0]?.source ?? ""}\0${edges[0]?.target ?? ""}\0${edges[edges.length - 1]?.source ?? ""}\0${edges[edges.length - 1]?.target ?? ""}`;

export const isWalkEdgeAllowed = (edge, opts = {}) =>
    Boolean(
        edge &&
            WALK_RELATIONS.has(edge.relation) &&
            (opts.includeInterfaceDispatch === true || !isInterfaceDispatchEdge(edge)),
    );
export const isArtifactNode = (node) => Boolean(node && (node.artifact === true || ARTIFACT_NODE_KINDS.has(node.kind)));

export function computeInDegree(graph, opts = {}) {
    if (!graph?.edges) return new Map();
    const incDisp = opts?.includeInterfaceDispatch === true;
    const cacheProp = incDisp ? "_inDegreeWithDispatch" : "_inDegree";
    const stampProp = incDisp ? "_inDegreeWithDispatchStamp" : "_inDegreeEdgeStamp";
    const lenProp = incDisp ? "_inDegreeWithDispatchEdgeLen" : "_inDegreeEdgeLen";
    const stamp = edgeStamp(graph.edges);
    if (
        graph[cacheProp] instanceof Map &&
        (graph[stampProp] === stamp || (graph[stampProp] === undefined && graph[lenProp] === graph.edges.length))
    ) {
        return graph[cacheProp];
    }
    const deg = new Map();
    for (const e of graph.edges) {
        if (isWalkEdgeAllowed(e, { includeInterfaceDispatch: incDisp }))
            deg.set(e.target, (deg.get(e.target) ?? 0) + 1);
    }
    Object.defineProperty(graph, cacheProp, { value: deg, enumerable: false, configurable: true, writable: true });
    Object.defineProperty(graph, stampProp, { value: stamp, enumerable: false, configurable: true, writable: true });
    Object.defineProperty(graph, lenProp, {
        value: graph.edges.length,
        enumerable: false,
        configurable: true,
        writable: true,
    });
    return deg;
}

export function collectCoupledEdges(graph, nodeIds, opts = {}) {
    if (!graph) return [];
    const idSet =
        typeof nodeIds === "string" ? new Set([nodeIds]) : nodeIds?.[Symbol.iterator] ? new Set(nodeIds) : new Set();
    if (idSet.size === 0) return [];
    const dir = opts.direction === "in" ? "in" : opts.direction === "out" ? "out" : "both";
    const incDisp = opts.includeInterfaceDispatch === true;
    const incBroken = opts.includeBroken !== false;
    const out = [],
        seen = new Set();
    const pushEdge = (e) => {
        if (
            !e ||
            !COUPLED_LINK_RELATIONS.has(e.relation) ||
            (!incBroken && e.broken) ||
            (!incDisp && isInterfaceDispatchEdge(e))
        )
            return;
        const key = `${e.source}\0${e.relation}\0${e.target}`;
        if (!seen.has(key)) {
            seen.add(key);
            out.push(e);
        }
    };
    const needIn = dir === "in" || dir === "both";
    const needOut = dir === "out" || dir === "both";
    if (needIn && graph._inEdges) for (const id of idSet) for (const e of graph._inEdges.get(id) ?? []) pushEdge(e);
    if (needOut && graph._outEdges) for (const id of idSet) for (const e of graph._outEdges.get(id) ?? []) pushEdge(e);
    if ((needIn && !graph._inEdges) || (needOut && !graph._outEdges)) {
        for (const e of graph.edges ?? []) {
            if ((needIn && idSet.has(e.target)) || (needOut && idSet.has(e.source))) pushEdge(e);
        }
    }
    return out;
}

export function moduleStem(rel) {
    const parts = rel.replace(/\.(?:luau|lua)$/i, "").split("/");
    const last = parts[parts.length - 1] ?? rel;
    if ((last === "init" || last.startsWith("init.")) && parts.length >= 2) return parts[parts.length - 2];
    return last.replace(/\.(client|server|spec|d)$/i, "");
}

function unwrapLuauReexportHits(list, nodes, edges, graph) {
    if ((!edges && !graph?._outEdges) || list.length === 0) return list;
    let byId = graph?._byId ?? null;
    const outEdgesMap = graph?._outEdges ?? null;
    return list.map((h) => {
        const range = spanRange(h.span);
        if (!range || range.start !== range.end) return h;
        const sourceEdges = outEdgesMap ? (outEdgesMap.get(h.id) ?? []) : edges.filter((e) => e.source === h.id);
        const outCalls = sourceEdges.filter((e) => e.relation === "calls");
        if (outCalls.length !== 1) return h;
        byId ??= new Map(nodes.map((n) => [n.id, n]));
        const target = byId.get(outCalls[0].target);
        if (!target) return h;
        if (target.name.toLowerCase() === h.name.toLowerCase()) return target;
        const isReexport = Boolean(
            h.signature &&
                /^\s*[A-Za-z_]\w*\s*=\s*[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+\s*,?\s*$/.test(h.signature) &&
                (graph?._inEdges?.get(h.id)?.length ?? 0) === 0,
        );
        return isReexport ? target : h;
    });
}

function matchLuauDottedSymbol(nodes, norm, edges, graph) {
    const dot = norm.lastIndexOf(".");
    const modPart = norm.slice(0, dot).replace(/\./g, "/");
    const symPart = norm.slice(dot + 1);
    if (!modPart || !symPart) return [];
    const suffixes = [];
    for (const ext of ["luau", "lua"]) {
        suffixes.push(
            `${modPart}.${ext}#${symPart}`,
            `${modPart}/init.${ext}#${symPart}`,
            `${modPart}/src/init.${ext}#${symPart}`,
            `${modPart}/init.client.${ext}#${symPart}`,
            `${modPart}/init.server.${ext}#${symPart}`,
        );
        const slashIdx = modPart.indexOf("/");
        if (slashIdx > 0) {
            const head = modPart.slice(0, slashIdx),
                tail = modPart.slice(slashIdx + 1);
            suffixes.push(`${head}/src/${tail}.${ext}#${symPart}`, `${head}/src/${tail}/init.${ext}#${symPart}`);
        }
    }
    const filterBy = (sufs) =>
        nodes.filter((n) => {
            if (n.kind === "file" || isArtifactNode(n)) return false;
            const cand = stripNodeOrdinals(n);
            return sufs.some((s) => cand === s || cand.endsWith(`/${s}`) || (s.startsWith("#") && cand.endsWith(s)));
        });
    let hits = filterBy(suffixes);
    if (hits.length === 0) hits = filterBy([`#${norm}`]);
    if (hits.length > 1) {
        const exp = hits.filter((n) => n.exported);
        if (exp.length > 0) hits = exp;
    }
    return hits.length > 0 ? unwrapLuauReexportHits(hits, nodes, edges, graph) : [];
}

function matchLuauSymbol(nodes, lowerQuery, edges, graph) {
    const rawNorm = lowerQuery.replace(/:/g, ".");
    const barrels = new Set(
        nodes.filter((n) => n.kind === "file" && n.barrelTable).map((n) => n.barrelTable.toLowerCase()),
    );
    const candidates = [rawNorm];
    const firstDot = rawNorm.indexOf(".");
    if (firstDot > 0) {
        const rest = rawNorm.slice(firstDot + 1);
        if (rest && (barrels.has(rawNorm.slice(0, firstDot)) || rest.includes("."))) candidates.push(rest);
    }
    for (const norm of candidates) {
        if (norm.includes("#")) {
            const hits = unwrapLuauReexportHits(
                nodes.filter(
                    (n) =>
                        n.kind !== "file" &&
                        !isArtifactNode(n) &&
                        (stripNodeOrdinals(n) === norm || stripNodeOrdinals(n).endsWith(`/${norm}`)),
                ),
                nodes,
                edges,
                graph,
            );
            if (hits.length > 0) return hits;
        } else if (norm.endsWith(".luau") || norm.endsWith(".lua")) {
            const hits = nodes.filter(
                (n) =>
                    n.kind === "file" &&
                    (n.name.toLowerCase() === norm ||
                        n.path.toLowerCase() === norm ||
                        n.path.toLowerCase().endsWith(`/${norm}`)),
            );
            if (hits.length > 0) return hits;
        } else {
            if (norm.includes(".")) {
                const hits = matchLuauDottedSymbol(nodes, norm, edges, graph);
                if (hits.length > 0) return hits;
            }
            const stems = nodes.filter(
                (n) =>
                    n.kind === "file" &&
                    (n.path.endsWith(".luau") || n.path.endsWith(".lua")) &&
                    moduleStem(n.path).toLowerCase() === norm,
            );
            if (
                stems.length > 0 &&
                !nodes.some((n) => n.kind !== "file" && !isArtifactNode(n) && n.name.toLowerCase() === norm)
            )
                return stems;
        }
    }
    return [];
}

function symbolMatches(nodes, lowerQuery, graph) {
    let candidates = nodes;
    if (graph?.byBareName && lowerQuery) {
        const tailIdx = Math.max(lowerQuery.lastIndexOf("."), lowerQuery.lastIndexOf("#"), lowerQuery.lastIndexOf(":"));
        const tail = tailIdx >= 0 ? lowerQuery.slice(tailIdx + 1) : lowerQuery;
        if (tail && !tail.includes("/")) {
            const byName = tailIdx < 0 ? graph.byName?.get(lowerQuery) : null;
            const byBare = graph.byBareName.get(tail);
            if (!byName && !byBare) return [];
            candidates =
                byName && byBare && byName !== byBare ? [...new Set([...byName, ...byBare])] : (byName ?? byBare);
        }
    }
    const hasHash = lowerQuery.includes("#");
    const suffixHash = `#${lowerQuery}`,
        suffixDot = `.${lowerQuery}`;
    return candidates.filter((n) => {
        if (n.kind === "file" || isArtifactNode(n)) return false;
        const lowerName = getLowerName(n);
        if (lowerName === lowerQuery) return true;
        const cid = stripNodeOrdinals(n);
        return hasHash
            ? cid === lowerQuery || cid.endsWith(`/${lowerQuery}`)
            : cid.endsWith(suffixHash) || cid.endsWith(suffixDot);
    });
}

function matchColonOrHashSymbol(nodes, lowerQuery, graph) {
    const sepIdx = Math.max(lowerQuery.lastIndexOf(":"), lowerQuery.lastIndexOf("#"));
    const left = lowerQuery.slice(0, sepIdx).replace(/[:#]$/, "");
    const right = lowerQuery.slice(sepIdx + 1);
    const rightShort = right.includes(".") ? right.slice(right.lastIndexOf(".") + 1) : right;
    if (!left || !right) return [];
    let matches = [];
    if (left.includes("/") || /\.[a-z0-9]+$/.test(left)) {
        matches = nodes.filter((n) => {
            if (n.kind === "file" || isArtifactNode(n)) return false;
            const p = n.path.toLowerCase();
            if (p !== left && !p.endsWith(`/${left}`)) return false;
            const ln = getLowerName(n);
            const cid = stripNodeOrdinals(n);
            return ln === right || ln === rightShort || cid.endsWith(`#${right}`) || cid.endsWith(`.${right}`);
        });
    }
    return matches.length > 0 ? matches : symbolMatches(nodes, `${left}.${right}`, graph);
}

function matchFileNodeFallback(graph, trimmed, lowerQuery) {
    const matchPred = (list, pred) =>
        list.filter(
            (n) =>
                pred(n) &&
                (n.name.toLowerCase() === lowerQuery ||
                    n.path.toLowerCase() === lowerQuery ||
                    n.path.toLowerCase().endsWith(`/${lowerQuery}`)),
        );
    const fileNodes = graph._nodesByPath?.get(trimmed) ?? graph.nodes;
    for (const pred of [(n) => n.kind === "file", (n) => isArtifactNode(n)]) {
        let m = matchPred(fileNodes, pred);
        if (m.length === 0 && fileNodes !== graph.nodes) m = matchPred(graph.nodes, pred);
        if (m.length > 0) return m;
    }
    return [];
}

function matchDottedOwnerFallback(graph, trimmed) {
    const lastSep = Math.max(trimmed.lastIndexOf("."), trimmed.lastIndexOf(":"));
    const prefix = trimmed.slice(0, lastSep).toLowerCase();
    const seg = trimmed.slice(lastSep + 1).toLowerCase();
    if (!seg) return [];
    const allSeg = (
        graph.byName
            ? (graph.byName.get(seg) ?? [])
            : graph.nodes.filter((n) => n.kind !== "file" && getLowerName(n) === seg)
    ).filter((n) => !isArtifactNode(n));
    if (!prefix) return allSeg;
    const prefixPathRe = new RegExp(`(?:^|/)${escapeRegExp(prefix.replace(/\./g, "/"))}(?:/|\\.)`);
    return allSeg.filter(
        (n) =>
            n.owner?.toLowerCase() === prefix ||
            n.signature?.toLowerCase().includes(`${prefix}.${seg}`) ||
            prefixPathRe.test(n.path.toLowerCase()),
    );
}

export function resolveSymbol(graph, query, opts = {}) {
    const trimmed = query.trim();
    const lowerQuery = trimmed.toLowerCase();
    const tailName = lowerQuery.slice(lowerQuery.lastIndexOf("/") + 1);
    const looksLikeFile =
        !trimmed.includes("#") &&
        !trimmed.includes(":") &&
        (trimmed.includes(".") || EXTENSIONLESS_MANIFEST_NAMES.has(tailName));
    let matches = symbolMatches(graph.nodes, lowerQuery, graph);
    if (matches.length === 0 && (trimmed.includes(":") || trimmed.includes("#")))
        matches = matchColonOrHashSymbol(graph.nodes, lowerQuery, graph);
    const hasLuau = Array.isArray(graph.meta?.languages)
        ? graph.meta.languages.includes("luau") || graph.meta.languages.includes("lua")
        : graph.nodes.some((n) => /\.(?:luau|lua)$/i.test(n.path || ""));
    if (hasLuau && (matches.length === 0 || lowerQuery.includes(".") || lowerQuery.includes(":"))) {
        const luau = matchLuauSymbol(graph.nodes, lowerQuery, graph.edges, graph);
        if (luau.length > 0 && (matches.length === 0 || luau.some((m) => m.exported))) {
            const seen = new Set(matches.map((m) => m.id));
            matches = matches.length === 0 ? luau : [...matches, ...luau.filter((m) => !seen.has(m.id))];
        }
    }
    if (matches.length === 0 && looksLikeFile) matches = matchFileNodeFallback(graph, trimmed, lowerQuery);
    if (matches.length === 0 && (trimmed.includes(".") || trimmed.includes(":")))
        matches = matchDottedOwnerFallback(graph, trimmed);
    if (opts.in) {
        const prefixes = (Array.isArray(opts.in) ? opts.in : [opts.in]).map(normalizePathPrefix).filter(Boolean);
        if (prefixes.length > 0) {
            assertPrefixIndexed(graph, prefixes);
            matches = matches.filter((n) => prefixes.some((p) => pathUnderPrefix(n.path, p)));
        }
    }
    return matches.length > 1
        ? [...matches].sort((a, b) => Number(Boolean(b.exported)) - Number(Boolean(a.exported)))
        : matches;
}
