/**
 * Structural intent query routing ("callers of X", "what does X import", "blast radius of X")
 * with direct SQLite v4 targeted edge walks when edges are lazy.
 */
import { resolveSymbol } from "../context/symbol-query.js";
import { openSqliteStore, queryIncomingEdgesFromSqlite, queryOutgoingEdgesFromSqlite } from "../storage/sqlite-store.js";
import { isTestPath, pathUnderPrefix, pushMap } from "../util/paths.js";
import { hasLazyUnloadedEdges } from "./corpus.js";

const INCOMING_RELS = ["calls", "interface_dispatch", "reexports", "references", "implements", "extends"];
const INCOMING_RELS_WITH_IMPORTS = [...INCOMING_RELS, "imports"];
const OUTGOING_RELS = ["calls", "interface_dispatch", "reexports", "references", "imports", "implements", "extends"];

const STRUCTURAL_STOPWORDS = new Set([
    "caller", "callers", "callee", "callees", "call", "calls", "called", "calling",
    "into", "from", "what", "who", "where", "which", "how", "when", "does", "do",
    "is", "are", "used", "uses", "using", "import", "imports", "depends", "depend",
    "blast", "radius", "reference", "references", "direct", "all", "every", "across",
    "function", "functions", "method", "methods", "helper", "helpers", "module",
    "modules", "class", "file", "files", "symbol", "symbols", "by", "of", "for",
    "to", "in", "on", "the", "a", "an", "and", "or",
]);

const STRUCTURAL_INCOMING_PATTERNS = [
    /\b(?:callers?|references?|usages?)\s+(?:of|for)\s+(?:the\s+)?(?:(?:function|method|symbol|class|interface|trait|struct|module|file)\s+)?`?([A-Za-z_][A-Za-z0-9_.:/#-]*)`?/i,
    /\bblast\s+radius\s+(?:of|for)\s+(?:the\s+)?(?:(?:function|method|symbol|class|interface|trait|struct|module|file)\s+)?`?([A-Za-z_][A-Za-z0-9_.:/#-]*)`?/i,
    /\bcalls?\s+into\s+`?([A-Za-z_][A-Za-z0-9_.:/#-]*)`?/i,
    /\b(?:who|what)\s+(?:calls|invokes|imports|uses|references|depends\s+on)\s+(?:into\s+)?(?:the\s+)?`?([A-Za-z_][A-Za-z0-9_.:/#-]*)`?/i,
    /\b(?:which|what)\s+(?:modules?|files?|functions?|methods?|callers?|symbols?)\s+(?:call|calls|import|imports|use|uses|depend\s+on)\s+`?([A-Za-z_][A-Za-z0-9_.:/#-]*)`?/i,
];
const STRUCTURAL_OUTGOING_PATTERNS = [
    /\bcallees?\s+(?:of|for)\s+(?:the\s+)?(?:(?:function|method|symbol|class|interface|trait|struct|module|file)\s+)?`?([A-Za-z_][A-Za-z0-9_.:/#-]*)`?/i,
    /\bwhat\s+does\s+`?([A-Za-z_][A-Za-z0-9_.:/#-]*)`?\s+(?:call|calls|invoke|invokes|import|imports|depend\s+on|depends\s+on|use|uses)\b/i,
    /\b`?([A-Za-z_][A-Za-z0-9_.:/#-]*)`?\s+(?:calls?|imports?)\s+what\b/i,
];

function cleanSubjectCandidate(raw) {
    return String(raw ?? "").replace(/[?.,;:!)]+$/, "").trim();
}

export function parseStructuralQuery(query) {
    if (/\bdynamic\s+imports?\b/i.test(query) && !/\b(?:callers?|callees?|who\s+calls|what\s+calls|what\s+does|blast\s+radius)\b/i.test(query))
        return null;
    for (const re of STRUCTURAL_OUTGOING_PATTERNS) {
        const m = re.exec(query);
        if (m)
            return { outgoing: true, includeImports: true, syntaxSubject: cleanSubjectCandidate(m[1]) };
    }
    for (const re of STRUCTURAL_INCOMING_PATTERNS) {
        const m = re.exec(query);
        if (m)
            return {
                outgoing: false,
                includeImports: /\b(?:imports?|blast\s+radius|depends\s+on)\b/i.test(query),
                syntaxSubject: cleanSubjectCandidate(m[1]),
            };
    }
    return null;
}

function subjectCandidates(query, syntaxSubject) {
    const ordered = [];
    const seen = new Set();
    const push = (raw) => {
        const w = cleanSubjectCandidate(raw);
        if (!w)
            return;
        const lower = w.toLowerCase();
        if (!w.includes(".") && !w.includes(":") && !w.includes("/") && STRUCTURAL_STOPWORDS.has(lower))
            return;
        if (!seen.has(w)) {
            seen.add(w);
            ordered.push(w);
        }
    };
    if (syntaxSubject)
        push(syntaxSubject);
    for (const m of query.matchAll(/`([A-Za-z_][A-Za-z0-9_.:/#-]*)`/g))
        push(m[1]);
    for (const w of query.split(/[^A-Za-z0-9_.:/#-]+/)) {
        if (w && (w.includes(".") || w.includes(":") || w.includes("/")))
            push(w);
    }
    for (const w of query.split(/[^A-Za-z0-9_.:/#-]+/))
        push(w);
    return ordered;
}

function findSubjectNodes(query, graph, inPrefix, syntaxSubject) {
    const candidates = subjectCandidates(query, syntaxSubject);
    for (const w of candidates) {
        let nodes = resolveSymbol(graph, w);
        if (inPrefix)
            nodes = nodes.filter((n) => pathUnderPrefix(n.path, inPrefix));
        if (nodes.length > 0)
            return { nodes, tried: w };
    }
    return { nodes: [], tried: candidates[0] ?? query };
}

function fallthroughNoteFor(subject) {
    return (`structural index: no entries for '${subject}' — showing lexical matches; ` +
        `for precise edges try plexer callers '${subject}', or plexer grep '${subject}' for every reference (loosen the pattern if it returns nothing)`);
}

function structuralAdjacency(graph, outgoing, includeImports = false) {
    const prop = outgoing ? "_structAdjOut" : (includeImports ? "_structAdjInImports" : "_structAdjIn");
    if (graph[prop])
        return graph[prop];
    const rels = new Set(outgoing ? OUTGOING_RELS : (includeImports ? INCOMING_RELS_WITH_IMPORTS : INCOMING_RELS));
    const adj = new Map();
    for (const e of graph.edges) {
        if (!rels.has(e.relation))
            continue;
        const anchor = outgoing ? e.source : e.target;
        const other = outgoing ? e.target : e.source;
        pushMap(adj, anchor, { other, relation: e.relation });
    }
    Object.defineProperty(graph, prop, { value: adj, enumerable: false, configurable: true });
    return adj;
}

function queryLazyStructuralNeighbors(graph, subjects, outgoing, includeImports) {
    const store = graph?._sqliteOutDir ? openSqliteStore(graph._sqliteOutDir, { create: false, readOnly: true }) : null;
    if (!store)
        return null;
    const rels = outgoing ? OUTGOING_RELS : (includeImports ? INCOMING_RELS_WITH_IMPORTS : INCOMING_RELS);
    const ids = subjects.map((s) => s.id);
    const edges = outgoing
        ? queryOutgoingEdgesFromSqlite(store, ids, rels)
        : queryIncomingEdgesFromSqlite(store, ids, rels);
    const out = [];
    for (const e of edges) {
        out.push({ other: outgoing ? e.target : e.source, relation: e.relation, sites: e.sites });
    }
    return out;
}

export function structural(query, graph, limit, inPrefix) {
    const parsed = parseStructuralQuery(query);
    if (!parsed)
        return null;
    const { nodes: subjects, tried } = findSubjectNodes(query, graph, inPrefix, parsed.syntaxSubject);
    if (subjects.length === 0)
        return { fallthroughNote: fallthroughNoteFor(tried) };
    const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    const outgoing = parsed.outgoing;
    const includeImports = parsed.includeImports || (!outgoing && subjects.every((s) => s.kind === "file"));
    const lazyNeighbors = hasLazyUnloadedEdges(graph)
        ? queryLazyStructuralNeighbors(graph, subjects, outgoing, includeImports)
        : null;
    const adj = lazyNeighbors ? null : structuralAdjacency(graph, outgoing, includeImports);
    const hits = [];
    const seen = new Set();
    const entries = lazyNeighbors ?? subjects.flatMap((s) => adj.get(s.id) ?? []);
    for (const { other, relation, sites } of entries) {
        if (seen.has(other + relation))
            continue;
        seen.add(other + relation);
        const node = byId.get(other);
        hits.push({
            kind: outgoing ? "callee" : "caller",
            title: node ? node.name : other,
            pointer: node ? `${node.path}:${node.span}` : other,
            snippet: node?.summary?.split("\n")[0].trim() || node?.signature || "",
            relation,
            ...(Array.isArray(sites) && sites.length > 0 ? { sites } : {}),
            score: 1,
        });
    }
    if (hits.length === 0)
        return { fallthroughNote: fallthroughNoteFor(subjects[0].name) };
    hits.sort((a, b) => Number(isTestPath(a.pointer)) - Number(isTestPath(b.pointer)) || a.pointer.localeCompare(b.pointer));
    return {
        result: {
            query,
            mode: "structural",
            confidenceTier: "high",
            subject: subjects[0].name,
            hits: hits.slice(0, limit),
            note: outgoing
                ? `outgoing edges from ${subjects[0].name}`
                : `callers / references of ${subjects[0].name}`,
        },
    };
}
