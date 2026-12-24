/**
 * Bidirectional execution-flow tracer (`plexer trace <sym|file>`).
 * Traces shortest/highest-signal paths from entrypoints -> target -> downstream sinks & artifacts.
 */
import { isFileLikeNode } from '../util/fs.js';
import { ARTIFACT_LINK_RELATIONS, WALK_RELATIONS, isArtifactNode, qualifiedName } from '../util/graph-types.js';
import { isTestPath } from '../util/paths.js';
import { normalizeRelFile, parseNodeSpan } from '../util/spans.js';

const ENTRYPOINT_PATH_RE = /(?:^|\/)(?:bin|cli|commands?|routes?|endpoints?|handlers?|controllers?|api|pages|app|main|index)\b/i;
const ENTRYPOINT_NAME_RE = /^(?:main|run|execute|handle|serve|start|on[A-Z]|GET|POST|PUT|PATCH|DELETE)/;
const SINK_PATH_RE = /(?:^|\/)(?:storage|store|db|sqlite|sql|fs|exec|http|net|network|client|io|write|emit|send)\b/i;
const SINK_NAME_RE = /(?:write|save|delete|remove|insert|update|exec|spawn|fetch|request|send|publish|emit|commit|flush|unlink)/i;
const CALL_RELATIONS = new Set([...WALK_RELATIONS].filter((r) => r !== 'dynamic_load' && r !== 'schema_link'));
const ARTIFACT_RELATIONS = new Set(['dynamic_load', ...ARTIFACT_LINK_RELATIONS]);
const EDGE_RANK = (r) => (r === 'calls' ? 0 : (ARTIFACT_RELATIONS.has(r) ? 1 : (r === 'implements' || r === 'extends' ? 2 : 3)));
const cmpUtf16 = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const MAX_VISITS_PER_NODE = 2;
const MAX_EXPANDED = 2000;

export function getGraphIndex(graph) {
    const nodeById = graph._byId instanceof Map
        ? graph._byId
        : new Map((graph.nodes || []).map((n) => [n.id, n]));
    if (graph._inEdges instanceof Map && graph._outEdges instanceof Map) {
        return { nodeById, inEdges: graph._inEdges, outEdges: graph._outEdges, prodEdgeCache: new Map() };
    }
    const inEdges = new Map();
    const outEdges = new Map();
    for (const e of graph.edges || []) {
        if (!inEdges.has(e.target)) inEdges.set(e.target, []);
        inEdges.get(e.target).push(e);
        if (!outEdges.has(e.source)) outEdges.set(e.source, []);
        outEdges.get(e.source).push(e);
    }
    return { nodeById, inEdges, outEdges, prodEdgeCache: new Map() };
}

function nodeLabel(node) {
    if (!node) return '?';
    const rel = normalizeRelFile(node.path || node.file || node.id);
    if (isFileLikeNode(node) || isArtifactNode(node)) return rel;
    const sp = parseNodeSpan(node);
    const name = qualifiedName(node) || node.id;
    return `${rel}:${name}${sp?.start ? `:L${sp.start}` : ''}`;
}

function getProdNeighborEdges(node, idx, dir, excludeIds = null) {
    const cacheKey = excludeIds === null ? `${dir}\0${node.id}` : null;
    if (cacheKey && idx.prodEdgeCache?.has(cacheKey)) return idx.prodEdgeCache.get(cacheKey);
    const edgeMap = dir === 'up' ? idx.inEdges : idx.outEdges;
    const raw = edgeMap.get(node.id) || [];
    const out = [];
    for (const e of raw) {
        if (!CALL_RELATIONS.has(e.relation)) continue;
        const otherId = dir === 'up' ? e.source : e.target;
        if (excludeIds && excludeIds.has(otherId)) continue;
        const other = idx.nodeById.get(otherId);
        if (!other || isArtifactNode(other)) continue;
        const rel = normalizeRelFile(other.path || other.file || '');
        if (isTestPath(rel)) continue;
        out.push(e);
    }
    if (cacheKey && idx.prodEdgeCache) idx.prodEdgeCache.set(cacheKey, out);
    return out;
}

function classifyRole(node, idx, dir) {
    const rel = normalizeRelFile(node.path || node.file || '');
    const name = String(node.name || '');
    if (isArtifactNode(node)) return 'artifact';
    if (isTestPath(rel)) return 'test';
    if (dir === 'up') {
        if (ENTRYPOINT_PATH_RE.test(rel) || ENTRYPOINT_NAME_RE.test(name)) return 'entrypoint';
        if (getProdNeighborEdges(node, idx, 'up').length === 0) return 'root';
    } else {
        if (SINK_PATH_RE.test(rel) || SINK_NAME_RE.test(name)) return 'sink';
        if (getProdNeighborEdges(node, idx, 'down').length === 0) return 'leaf';
    }
    return null;
}

export function resolveTraceTargetNodes(graph, rawTarget, prebuiltIdx = null) {
    const idx = prebuiltIdx || getGraphIndex(graph);
    const q = String(rawTarget || '').trim();
    if (!q) return [];
    const normQ = normalizeRelFile(q);
    const nodes = graph.nodes || [];

    // 1. Exact file:symbol syntax (handle Windows drive letter safely)
    const colonIdx = q.lastIndexOf(':');
    if (colonIdx > 1) {
        const filePart = normalizeRelFile(q.slice(0, colonIdx));
        const symPart = q.slice(colonIdx + 1).trim().toLowerCase();
        if (symPart && !/^L?\d+(?:-L?\d+)?$/i.test(symPart)) {
            const matched = nodes.filter((n) => {
                if (isFileLikeNode(n)) return false;
                const rel = normalizeRelFile(n.path || n.file || '');
                if (rel !== filePart && !rel.endsWith(`/${filePart}`)) return false;
                const name = String(n.name || '').toLowerCase();
                const qual = qualifiedName(n).toLowerCase();
                return name === symPart || qual === symPart || qual.endsWith(`.${symPart}`);
            });
            if (matched.length) return matched.slice(0, 4);
        }
    }

    // 2. Exact path match -> prefer exported symbols in file, fallback to file node
    const byFile = nodes.filter((n) => {
        const rel = normalizeRelFile(n.path || n.file || '');
        return rel === normQ || rel.endsWith(`/${normQ}`);
    });
    if (byFile.length) {
        const exported = byFile.filter((n) => !isFileLikeNode(n) && n.exported);
        if (exported.length) return exported.slice(0, 4);
        const fileNode = byFile.find((n) => isFileLikeNode(n));
        return fileNode ? [fileNode] : byFile.slice(0, 4);
    }

    // 3. Exact symbol name / qualified name match
    const qLower = q.toLowerCase();
    const exact = nodes.filter((n) => {
        if (isFileLikeNode(n)) return false;
        const name = String(n.name || '').toLowerCase();
        const qual = qualifiedName(n).toLowerCase();
        return name === qLower || qual === qLower || qual.endsWith(`.${qLower}`) || qual.endsWith(`:${qLower}`);
    });
    if (exact.length) {
        const nonDts = exact.filter((n) => !/\.d\.[cm]?ts$/i.test(normalizeRelFile(n.path || n.file || '')));
        const pool = nonDts.length ? nonDts : exact;
        pool.sort((a, b) => (Number(Boolean(b.exported)) - Number(Boolean(a.exported))) || ((idx.inEdges.get(b.id)?.length || 0) - (idx.inEdges.get(a.id)?.length || 0)) || cmpUtf16(String(a.id), String(b.id)));
        return pool.slice(0, 4);
    }
    return [];
}

function collectDirectionChains(idx, seedNode, { dir, maxDepth, maxPaths, maxExpanded = MAX_EXPANDED }) {
    const edgeMap = dir === 'up' ? idx.inEdges : idx.outEdges;
    const prodChains = [];
    const testChains = [];
    const queue = [{ id: seedNode.id, path: [seedNode], relations: [], depth: 0, milestoneRole: null, milestones: [] }];
    let head = 0;
    let expandedCount = 0;
    const visitCounts = new Map([[seedNode.id, 1]]);
    const maxTestChains = Math.max(4, maxPaths * 2);

    while (head < queue.length && expandedCount < maxExpanded) {
        const cur = queue[head++];
        expandedCount++;
        const rawEdges = edgeMap.get(cur.id) || [];
        const nextEdges = rawEdges.filter((e) => CALL_RELATIONS.has(e.relation) || ARTIFACT_RELATIONS.has(e.relation));

        // Sort higher-signal edges first: direct calls & runtime artifacts before generic imports.
        nextEdges.sort((a, b) => (
            EDGE_RANK(a.relation) - EDGE_RANK(b.relation)
            || cmpUtf16(String(dir === 'up' ? a.source : a.target), String(dir === 'up' ? b.source : b.target))
            || cmpUtf16(a.relation, b.relation)
        ));

        let expandedProd = false;
        if (cur.depth < maxDepth) {
            const curPathIds = new Set(cur.path.map((n) => n.id));
            for (const e of nextEdges) {
                const nextId = dir === 'up' ? e.source : e.target;
                if (curPathIds.has(nextId)) continue;
                const nextNode = idx.nodeById.get(nextId);
                if (!nextNode) continue;

                const role = classifyRole(nextNode, idx, dir);
                const nextPath = [...cur.path, nextNode];
                const nextRels = [...cur.relations, e.relation];

                // Keep test edges separate from the production chain quota and expansion budget.
                if (role === 'test') {
                    if (testChains.length < maxTestChains) {
                        testChains.push({ nodes: nextPath, relations: nextRels, terminalRole: 'test', milestones: cur.milestones });
                    }
                    continue;
                }

                const prevVisits = visitCounts.get(nextId) || 0;
                if (prevVisits >= MAX_VISITS_PER_NODE) continue;
                visitCounts.set(nextId, prevVisits + 1);
                expandedProd = true;

                const nextMilestones = (role === 'entrypoint' || role === 'sink')
                    ? [...cur.milestones, { id: nextNode.id, name: qualifiedName(nextNode) || nextNode.id, role }]
                    : cur.milestones;
                const nextMilestoneRole = (role === 'entrypoint' || role === 'sink') ? role : cur.milestoneRole;

                if (role === 'artifact') {
                    prodChains.push({ nodes: nextPath, relations: nextRels, terminalRole: 'artifact', milestones: nextMilestones });
                    continue;
                }

                const nextDepth = cur.depth + 1;
                if (nextDepth >= maxDepth) {
                    prodChains.push({
                        nodes: nextPath,
                        relations: nextRels,
                        terminalRole: role || nextMilestoneRole || 'depth_cap',
                        milestones: nextMilestones,
                    });
                    continue;
                }

                if (role === 'entrypoint' || role === 'sink') {
                    const nextPathIds = new Set(curPathIds);
                    nextPathIds.add(nextId);
                    const moreProd = getProdNeighborEdges(nextNode, idx, dir, nextPathIds);
                    if (moreProd.length === 0) {
                        prodChains.push({ nodes: nextPath, relations: nextRels, terminalRole: role, milestones: nextMilestones });
                    } else {
                        queue.push({
                            id: nextId,
                            path: nextPath,
                            relations: nextRels,
                            depth: nextDepth,
                            milestoneRole: nextMilestoneRole,
                            milestones: nextMilestones,
                        });
                    }
                    continue;
                }

                if (role === 'root' || role === 'leaf') {
                    prodChains.push({
                        nodes: nextPath,
                        relations: nextRels,
                        terminalRole: nextMilestoneRole || role,
                        milestones: nextMilestones,
                    });
                    continue;
                }

                queue.push({
                    id: nextId,
                    path: nextPath,
                    relations: nextRels,
                    depth: nextDepth,
                    milestoneRole: nextMilestoneRole,
                    milestones: nextMilestones,
                });
            }
        }

        if (!expandedProd && cur.depth > 0) {
            const leaf = cur.path[cur.path.length - 1];
            const role = classifyRole(leaf, idx, dir) || cur.milestoneRole || (dir === 'up' ? 'root' : 'leaf');
            prodChains.push({ nodes: cur.path, relations: cur.relations, terminalRole: role, milestones: cur.milestones });
        }
    }

    // Prioritize meaningful endpoints (entrypoints/sinks/artifacts) and keep test chains separate from production quota.
    const rolePriority = { entrypoint: 0, sink: 0, artifact: 1, root: 2, leaf: 2, depth_cap: 3, test: 4 };
    const chainSig = (c) => c.nodes.map((n) => n.id).join('->');
    prodChains.sort((a, b) => (rolePriority[a.terminalRole] ?? 5) - (rolePriority[b.terminalRole] ?? 5) || a.nodes.length - b.nodes.length || cmpUtf16(chainSig(a), chainSig(b)));
    testChains.sort((a, b) => a.nodes.length - b.nodes.length || cmpUtf16(chainSig(a), chainSig(b)));

    const out = [];
    const seenSig = new Set();
    const appendChains = (list) => {
        for (const c of list) {
            const orderedNodes = dir === 'up' ? [...c.nodes].reverse() : c.nodes;
            const orderedRels = dir === 'up' ? [...c.relations].reverse() : c.relations;
            const sig = orderedNodes.map((n) => n.id).join('->');
            if (seenSig.has(sig)) continue;
            seenSig.add(sig);
            out.push({
                terminalRole: c.terminalRole,
                hops: orderedRels.length,
                relations: orderedRels,
                ...(c.milestones?.length ? { milestones: dir === 'up' ? [...c.milestones].reverse() : c.milestones } : {}),
                steps: orderedNodes.map((n) => ({
                    id: n.id,
                    name: qualifiedName(n) || n.id,
                    kind: n.kind || 'symbol',
                    path: normalizeRelFile(n.path || n.file || ''),
                    span: n.span || null,
                    label: nodeLabel(n),
                })),
            });
            if (out.length >= maxPaths) break;
        }
    };
    appendChains(prodChains);
    if (out.length < maxPaths) appendChains(testChains);
    return out;
}

/**
 * Trace bidirectional (or `--up` / `--down`) execution flows around `rawTarget`.
 */
export function traceExecutionFlow(graph, rawTarget, {
    direction = 'both',
    depth = 4,
    maxPaths = 8,
} = {}) {
    if (direction !== 'both' && direction !== 'up' && direction !== 'down') {
        return { ok: false, query: rawTarget, direction, depth: 0, matches: [], error: `Invalid direction "${direction}" — expected "both", "up", or "down".` };
    }
    const idx = getGraphIndex(graph);
    const dNum = Number(depth ?? 4);
    const pNum = Number(maxPaths ?? 8);
    const maxDepth = Math.max(1, Math.min(8, Number.isFinite(dNum) ? Math.floor(dNum) : 4));
    const capPaths = Math.max(1, Math.min(20, Number.isFinite(pNum) ? Math.floor(pNum) : 8));
    const targets = resolveTraceTargetNodes(graph, rawTarget, idx);
    if (targets.length === 0) {
        return { ok: false, query: rawTarget, direction, depth: maxDepth, matches: [], error: `Target "${rawTarget}" not found in graph.` };
    }

    const matches = targets.map((seed) => {
        const upstream = direction === 'down' ? [] : collectDirectionChains(idx, seed, { dir: 'up', maxDepth, maxPaths: capPaths });
        const downstream = direction === 'up' ? [] : collectDirectionChains(idx, seed, { dir: 'down', maxDepth, maxPaths: capPaths });
        return {
            target: {
                id: seed.id,
                name: qualifiedName(seed) || seed.id,
                kind: seed.kind || 'symbol',
                path: normalizeRelFile(seed.path || seed.file || ''),
                span: seed.span || null,
                label: nodeLabel(seed),
            },
            upstream,
            downstream,
        };
    });

    return { ok: true, query: rawTarget, direction, depth: maxDepth, matches };
}

/**
 * Format `traceExecutionFlow()` output into concise, scannable ASCII flow chains.
 */
export function formatTraceText(res) {
    if (!res?.ok) return `✗ ${res?.error || 'Target not found.'}`;
    const lines = [];
    for (const m of res.matches) {
        lines.push(`trace — ${m.target.label} (${res.direction}, depth ${res.depth})`);
        if (res.direction !== 'down') {
            lines.push(`  UP (entrypoints -> target · ${m.upstream.length} flow${m.upstream.length === 1 ? '' : 's'}):`);
            if (m.upstream.length === 0) {
                lines.push('    (no incoming callers — top-level entrypoint or unreferenced)');
            } else {
                for (const flow of m.upstream) {
                    const chain = flow.steps.map((s) => s.label).join(' → ');
                    const via = flow.milestones?.length ? ` (via ${flow.milestones.map((ms) => ms.name).join(', ')})` : '';
                    lines.push(`    [${flow.terminalRole}] ${chain}${via}`);
                }
            }
        }
        if (res.direction !== 'up') {
            lines.push(`  DOWN (target -> sinks/artifacts · ${m.downstream.length} flow${m.downstream.length === 1 ? '' : 's'}):`);
            if (m.downstream.length === 0) {
                lines.push('    (no outgoing callees — leaf symbol)');
            } else {
                for (const flow of m.downstream) {
                    const chain = flow.steps.map((s) => s.label).join(' → ');
                    const via = flow.milestones?.length ? ` (via ${flow.milestones.map((ms) => ms.name).join(', ')})` : '';
                    lines.push(`    [${flow.terminalRole}] ${chain}${via}`);
                }
            }
        }
    }
    return lines.join('\n');
}
