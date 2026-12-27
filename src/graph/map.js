import { projectCommands } from "../context/commands.js";
import { scopeLabel, scopeOf, scopesOfGraph } from "../context/scopes.js";
import { computeInDegree } from "../context/symbol-query.js";
import { isFileLikeNode } from "../util/fs.js";
import { isTestPath } from "../util/paths.js";
import { plural } from "../util/spans.js";
import { computeSubsystemCommunities } from "./communities.js";
import { languageLabelOf } from "../util/languages.js";

const DEFAULT_MAX_DIRS = 16;
const DEFAULT_HUBS_PER_DIR = 3;
const DEFAULT_HOTSPOTS = 12;
const MAX_COUPLING_PAIRS = 15;
const SPLIT_THRESHOLD = 0.6;

const dirKey = (path, depth) => {
    const segs = path.split("/");
    return segs.slice(0, Math.min(depth, segs.length)).join("/");
};

function findSplitSegment(fileNodes, relFn) {
    const total = fileNodes.length;
    if (!total) return null;
    const counts = new Map();
    for (const f of fileNodes) {
        const k = dirKey(relFn(f.path), 1);
        counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    for (const [seg, count] of counts) {
        if (count / total > SPLIT_THRESHOLD) return seg;
    }
    return null;
}

function topHubs(nodes, inDegree, cap) {
    return nodes
        .map((n) => ({
            name: n.name,
            kind: n.kind,
            path: n.path,
            span: n.span,
            inDegree: inDegree.get(n.id) ?? 0,
            isTest: isTestPath(n.path ?? ""),
        }))
        .filter((h) => h.inDegree > 0)
        .sort(
            (a, b) =>
                Number(a.isTest) - Number(b.isTest) ||
                b.inDegree - a.inDegree ||
                a.name.localeCompare(b.name) ||
                a.path.localeCompare(b.path),
        )
        .slice(0, cap)
        .map(({ isTest: _, ...rest }) => rest);
}

const sortedLanguages = (paths) => [...new Set(paths.map(languageLabelOf).filter(Boolean))].sort();

function computeDirEntries(nodes, inDegree, maxDirs, hubsPerDir, stripPrefix) {
    const fileNodes = nodes.filter((n) => n.kind === "file");
    const relPath = (p) => (stripPrefix === "" ? p : p === stripPrefix ? "" : p.slice(stripPrefix.length + 1));
    const splitSeg = findSplitSegment(fileNodes, relPath);
    const groups = new Map();
    for (const n of nodes) {
        if (isFileLikeNode(n) && n.kind !== "file") continue;
        const rp = relPath(n.path);
        const key = dirKey(rp, splitSeg !== null && dirKey(rp, 1) === splitSeg ? 2 : 1);
        let g = groups.get(key);
        if (!g) groups.set(key, (g = { files: [], symbols: [] }));
        (n.kind === "file" ? g.files : g.symbols).push(n);
    }
    const fullPath = (k) => (stripPrefix === "" ? k : k === "" ? stripPrefix : `${stripPrefix}/${k}`);
    const fileRelPaths = new Set(fileNodes.map((f) => relPath(f.path)));
    const entries = [...groups.entries()]
        .map(([relKey, g]) => ({
            path: fullPath(relKey),
            files: g.files.length,
            symbols: g.symbols.length,
            languages: sortedLanguages(g.files.map((f) => f.path)),
            hubs: topHubs(g.symbols, inDegree, hubsPerDir),
            isFile: fileRelPaths.has(relKey),
        }))
        .sort((a, b) => b.symbols - a.symbols || a.path.localeCompare(b.path));
    return { dirs: entries.slice(0, maxDirs), dropped: Math.max(0, entries.length - maxDirs) };
}

function attachChurnHotspots(result, graph, fileNodes, inDegree, hotspots, hotspotsN, history) {
    const fileHistory = history?.files ?? {};
    for (const h of hotspots) {
        const st = fileHistory[h.path];
        h.churnCommits = st?.commits ?? 0;
        h.churnScore = st?.churnScore ?? 0;
    }
    const inDegByPath = new Map();
    for (const n of graph.nodes) {
        if (n.path) inDegByPath.set(n.path, (inDegByPath.get(n.path) ?? 0) + (inDegree.get(n.id) ?? 0));
    }
    result.churnHotspots = fileNodes
        .filter((f) => (fileHistory[f.path]?.commits ?? 0) >= 2)
        .map((f) => {
            const st = fileHistory[f.path];
            const inDeg = inDegByPath.get(f.path) ?? 0;
            return {
                path: f.path,
                commits: st.commits,
                churnCommits: st.commits,
                churnScore: st.churnScore,
                inDegree: inDeg,
                score: Math.round((st.churnScore ?? 0) * Math.log2(2 + inDeg) * 100) / 100,
            };
        })
        .sort((a, b) => b.score - a.score || b.commits - a.commits || a.path.localeCompare(b.path))
        .slice(0, hotspotsN);
}

function computeStructuralCoupling(graph, fileNodes) {
    const bucketOf = new Map();
    const splitSeg = findSplitSegment(fileNodes, (p) => p);
    for (const f of fileNodes)
        bucketOf.set(f.path, dirKey(f.path, splitSeg !== null && dirKey(f.path, 1) === splitSeg ? 2 : 1));
    if (fileNodes.length >= 2 && new Set(bucketOf.values()).size <= 1) {
        for (const f of fileNodes) {
            const slash = f.path.lastIndexOf("/");
            bucketOf.set(f.path, slash >= 0 ? f.path.slice(0, slash) : f.path);
        }
        if (new Set(bucketOf.values()).size <= 1) {
            for (const f of fileNodes) bucketOf.set(f.path, f.path);
        }
    }
    const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    const weights = new Map();
    for (const e of graph.edges) {
        if (e.relation === "contains" || e.typeOnly) continue;
        const srcPath = byId.get(e.source)?.path;
        const tgtPath = byId.get(e.target)?.path;
        if (!srcPath || !tgtPath || srcPath === tgtPath) continue;
        const ba = bucketOf.get(srcPath);
        const bb = bucketOf.get(tgtPath);
        if (!ba || !bb || ba === bb) continue;
        const key = ba < bb ? `${ba}\0${bb}` : `${bb}\0${ba}`;
        weights.set(key, (weights.get(key) ?? 0) + 1);
    }
    return [...weights.entries()]
        .map(([key, weight]) => {
            const [a, b] = key.split("\0");
            return { a, b, weight };
        })
        .sort((x, y) => y.weight - x.weight || x.a.localeCompare(y.a) || x.b.localeCompare(y.b))
        .slice(0, MAX_COUPLING_PAIRS);
}

/** With `root`, the map also says how to test, build and lint the project. */
export const buildRepoMap = (graph, opts = {}) => ({
    ...layoutOf(graph, opts),
    ...(opts.root ? { commands: projectCommands(opts.root) } : {}),
});

function layoutOf(graph, opts) {
    const maxDirs = opts.maxDirs ?? DEFAULT_MAX_DIRS;
    const hubsPerDir = opts.hubsPerDir ?? DEFAULT_HUBS_PER_DIR;
    const hotspotsN = opts.hotspots ?? DEFAULT_HOTSPOTS;
    const isDefault =
        maxDirs === DEFAULT_MAX_DIRS &&
        hubsPerDir === DEFAULT_HUBS_PER_DIR &&
        hotspotsN === DEFAULT_HOTSPOTS &&
        !opts.gitHistory &&
        !opts.includeCoupling &&
        !opts.includeClusters;
    if (
        isDefault &&
        graph._defaultRepoMap &&
        graph._mapNodeLen === graph.nodes.length &&
        graph._mapEdgeLen === graph.edges.length
    )
        return graph._defaultRepoMap;
    const fileNodes = graph.nodes.filter((n) => n.kind === "file");
    const inDegree = computeInDegree(graph);
    const scopes = scopesOfGraph(graph);
    let dirs = [];
    let dropped = 0;
    let scopeGroups;
    if (scopes.length <= 1) {
        ({ dirs, dropped } = computeDirEntries(graph.nodes, inDegree, maxDirs, hubsPerDir, ""));
    } else {
        const byScope = new Map(scopes.map((s) => [s.prefix, []]));
        for (const n of graph.nodes) byScope.get(scopeOf(n.path, scopes).prefix)?.push(n);
        scopeGroups = scopes
            .map((s) => {
                const scopeNodes = byScope.get(s.prefix) ?? [];
                const computed = computeDirEntries(scopeNodes, inDegree, maxDirs, hubsPerDir, s.prefix);
                const symCount = scopeNodes.reduce((acc, n) => acc + (isFileLikeNode(n) ? 0 : 1), 0);
                return {
                    scope: scopeLabel(s.prefix),
                    dirs: computed.dirs,
                    dropped: computed.dropped,
                    _symCount: symCount,
                };
            })
            .filter((s) => s.dirs.length)
            .sort((a, b) => b._symCount - a._symCount || a.scope.localeCompare(b.scope))
            .map(({ _symCount, ...rest }) => rest);
    }
    const allSymbols = graph.nodes.filter((n) => !isFileLikeNode(n));
    const hotspots = topHubs(allSymbols, inDegree, hotspotsN);
    const result = {
        totals: {
            files: fileNodes.length,
            symbols: allSymbols.length,
            edges: graph.edges.length,
            languages: sortedLanguages(fileNodes.map((f) => f.path)),
        },
        dirs,
        scopes: scopeGroups,
        hotspots,
        dropped,
    };
    if (opts.gitHistory) attachChurnHotspots(result, graph, fileNodes, inDegree, hotspots, hotspotsN, opts.gitHistory);
    if (opts.includeCoupling) result.coupling = computeStructuralCoupling(graph, fileNodes);
    if (opts.includeClusters)
        result.communities = computeSubsystemCommunities(graph, { maxClusters: Math.min(maxDirs, 16) });
    if (isDefault) {
        Object.defineProperties(graph, {
            _defaultRepoMap: { value: result, enumerable: false, configurable: true, writable: true },
            _mapNodeLen: { value: graph.nodes.length, enumerable: false, configurable: true, writable: true },
            _mapEdgeLen: { value: graph.edges.length, enumerable: false, configurable: true, writable: true },
        });
    }
    return result;
}

function renderRepoMapDirs(dirs, dropped, maxDirsPerGroup, lines) {
    const shown = dirs.slice(0, maxDirsPerGroup);
    for (const d of shown) {
        const nameOf = (hub) => (d.isFile ? hub.name : `${hub.name} ${hub.path.slice(hub.path.lastIndexOf("/") + 1)}`);
        const facts = [
            ...(d.isFile ? [d.path] : [`${d.path}/`, plural(d.files, "file")]),
            ...(d.symbols ? [plural(d.symbols, "symbol")] : []),
            ...(d.hubs.length ? [d.hubs.map((hub) => `${nameOf(hub)} ${hub.inDegree}←`).join(", ")] : []),
        ];
        lines.push(facts.join(" · "));
    }
    const totalDropped = dropped + (dirs.length - shown.length);
    if (totalDropped > 0) lines.push(`… ${totalDropped} more (max-dirs shows more)`);
    lines.push("");
}

function renderRepoMapBody(map, header, maxDirsPerGroup) {
    const commands = Object.entries(map.commands ?? {}).map(([kind, command]) => `${kind}=\`${command}\``);
    const lines = [header, ...(commands.length ? [`commands: ${commands.join(" · ")}`] : []), ""];
    if (map.scopes) {
        for (const sg of map.scopes) {
            lines.push(`## ${sg.scope}`);
            renderRepoMapDirs(sg.dirs, sg.dropped, maxDirsPerGroup, lines);
        }
    } else {
        renderRepoMapDirs(map.dirs, map.dropped, maxDirsPerGroup, lines);
    }
    if (map.hotspots.length)
        lines.push(`most used: ${map.hotspots.map((h) => `${h.name} ${h.path}:${h.span} ${h.inDegree}←`).join(", ")}`);
    if (map.churnHotspots?.length) {
        lines.push(
            `churn hotspots: ${map.churnHotspots.map((c) => `${c.path} (${c.commits ?? c.churnCommits ?? 0} commits, score ${c.score ?? c.churnScore ?? 0}, ${c.inDegree ?? 0}←)`).join("  ")}`,
        );
    }
    if (map.coupling?.length)
        lines.push(`coupling: ${map.coupling.map((c) => `${c.a} ↔ ${c.b} (${c.weight})`).join("  ")}`);
    if (map.communities?.clusters?.length) {
        lines.push("clusters:");
        for (const c of map.communities.clusters) {
            const hubs = c.hubs.length ? ` hubs: ${c.hubs.map((h) => `${h.name} (${h.inDegree}←)`).join(", ")}` : "";
            lines.push(`  [${c.id}] ${c.files} files · cohesion ${Math.round(c.cohesion * 100)}%${hubs}`);
        }
        if (map.communities.bridges?.length) {
            lines.push(
                `cluster bridges: ${map.communities.bridges
                    .slice(0, 8)
                    .map((b) => `${b.from} → ${b.to} (${b.weight})`)
                    .join("  ")}`,
            );
        }
    }
    return `${lines.join("\n")}\n`;
}

export function formatRepoMap(map) {
    const { totals } = map;
    const header = `repo map — ${totals.files} files · ${totals.symbols} symbols · ${totals.languages.join(", ")} · 9← means 9 uses`;
    let out = renderRepoMapBody(map, header, Infinity);
    for (const cap of [12, 8, 5, 3, 2, 1]) {
        if (Buffer.byteLength(out, "utf8") <= 8800) break;
        out = renderRepoMapBody(map, header, cap);
    }
    if (Buffer.byteLength(out, "utf8") <= 8800) return out;
    const lines = out.trimEnd().split("\n");
    const kept = [];
    let bytes = 0;
    for (const ln of lines) {
        const lb = Buffer.byteLength(ln, "utf8") + 1;
        if (kept.length > 0 && bytes + lb > 8680) break;
        kept.push(ln);
        bytes += lb;
    }
    const omitted = lines.length - kept.length;
    if (omitted > 0) kept.push(`… (+${omitted} more lines omitted — narrow with --in)`);
    return `${kept.join("\n")}\n`;
}
