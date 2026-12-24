/** Structural intent query routing ("callers of X", "what does X import", "blast radius of X"). */
import { resolveSymbol } from "../context/symbol-query.js";
import { openSqliteStore, queryIncomingEdgesFromSqlite, queryOutgoingEdgesFromSqlite } from "../storage/sqlite-store.js";
import { isContextEdge } from "../util/graph-types.js";
import { isTestPath, pathUnderPrefix, pushMap } from "../util/paths.js";
import { graphEdgeCount, hasLazyUnloadedEdges } from "./corpus.js";
import { graphCacheMatches, graphCacheStamp, setHiddenProps } from "./ask-cache.js";

const INCOMING_RELS = ["calls", "interface_dispatch", "reexports", "references", "implements", "extends"];
const OUTGOING_RELS = [...INCOMING_RELS, "imports"];
const STRUCTURAL_STOPWORDS = new Set(
    "caller callers callee callees call calls called calling into from what who where which how when does do is are used uses using import imports depends depend blast radius reference references direct all every across function functions method methods helper helpers module modules class file files symbol symbols by of for to in on the a an and or this that it there here these those them they its me my you your our we".split(" "),
);
const SYM = "`?([A-Za-z_$][A-Za-z0-9_.:/#$-]*)`?";
const NOUN = "(?:the\\s+)?(?:(?:function|method|symbol|class|interface|trait|struct|module|file)\\s+)?";
const INCOMING_PATTERNS = [
    new RegExp(`\\b(?:callers?|references?|usages?|blast\\s+radius)\\s+(?:of|for)\\s+${NOUN}${SYM}`, "i"),
    new RegExp(`\\bcalls?\\s+into\\s+${SYM}`, "i"),
    new RegExp(`\\b(?:who|what)\\s+(?:calls|invokes|imports|uses|references|depends\\s+on)\\s+(?:into\\s+)?(?:the\\s+)?${SYM}`, "i"),
    new RegExp(`\\b(?:which|what)\\s+(?:modules?|files?|functions?|methods?|callers?|symbols?)\\s+(?:call|calls|import|imports|use|uses|depend\\s+on)\\s+${SYM}`, "i"),
];
const OUTGOING_PATTERNS = [
    new RegExp(`\\bcallees?\\s+(?:of|for)\\s+${NOUN}${SYM}`, "i"),
    new RegExp(`\\bwhat\\s+does\\s+${SYM}\\s+(?:call|calls|invoke|invokes|import|imports|depend\\s+on|depends\\s+on|use|uses)\\b`, "i"),
    new RegExp(`\\b${SYM}\\s+(?:calls?|imports?)\\s+what\\b`, "i"),
];

const cleanSubject = (raw) => String(raw ?? "").replace(/[?.,;:!)]+$/, "").trim();
const fallthroughNoteFor = (subject) =>
    `structural index: no entries for '${subject}' — showing lexical matches; ` +
    `for precise edges try plexer callers '${subject}', or plexer grep '${subject}' for every reference (loosen the pattern if it returns nothing)`;

function parseStructuralQuery(query) {
    if (/\bdynamic\s+imports?\b/i.test(query) && !/\b(?:callers?|callees?|who\s+calls|what\s+calls|what\s+does|blast\s+radius)\b/i.test(query)) {
        return null;
    }
    for (const re of OUTGOING_PATTERNS) {
        const m = re.exec(query);
        if (m) return { outgoing: true, includeImports: true, syntaxSubject: cleanSubject(m[1]) };
    }
    for (const re of INCOMING_PATTERNS) {
        const m = re.exec(query);
        if (m) {
            return {
                outgoing: false,
                includeImports: /\b(?:imports?|blast\s+radius|depends\s+on)\b/i.test(query),
                syntaxSubject: cleanSubject(m[1]),
            };
        }
    }
    return null;
}

function getStructuralNeighbors(graph, subjects, outgoing, includeImports) {
    const rels = outgoing || includeImports ? OUTGOING_RELS : INCOMING_RELS;
    if (hasLazyUnloadedEdges(graph) && graph._sqliteOutDir) {
        const store = openSqliteStore(graph._sqliteOutDir, { create: false, readOnly: true });
        if (store) {
            const ids = subjects.map((s) => s.id);
            const edges = outgoing ? queryOutgoingEdgesFromSqlite(store, ids, rels) : queryIncomingEdgesFromSqlite(store, ids, rels);
            return edges.map((e) => ({ other: outgoing ? e.target : e.source, relation: e.relation, sites: e.sites }));
        }
    }
    const prop = outgoing ? "_structAdjOut" : (includeImports ? "_structAdjInImports" : "_structAdjIn");
    const stampProp = `${prop}Stamp`;
    const edgeLen = graphEdgeCount(graph);
    if (!graph[prop] || !graphCacheMatches(graph[stampProp], graph, edgeLen)) {
        const relSet = new Set(rels);
        const adj = new Map();
        for (const e of graph.edges) {
            if (relSet.has(e.relation) && isContextEdge(e) && e.source !== e.target) {
                pushMap(adj, outgoing ? e.source : e.target, { other: outgoing ? e.target : e.source, relation: e.relation });
            }
        }
        setHiddenProps(graph, { [prop]: adj, [stampProp]: graphCacheStamp(graph, edgeLen) });
    }
    return subjects.flatMap((s) => graph[prop].get(s.id) ?? []);
}

export function structural(query, graph, limit, inPrefix) {
    const parsed = parseStructuralQuery(query);
    if (!parsed) return null;
    const words = query.split(/[^A-Za-z0-9_.:/#$-]+/);
    const rawCandidates = [
        parsed.syntaxSubject,
        ...[...query.matchAll(/`([A-Za-z_$][A-Za-z0-9_.:/#$-]*)`/g)].map((m) => m[1]),
        ...words.filter((w) => /[.:/]/.test(w)),
        ...words,
    ];
    const candidates = [];
    const seenCand = new Set();
    for (const raw of rawCandidates) {
        const w = cleanSubject(raw);
        if (!w || seenCand.has(w) || (!/[.:/]/.test(w) && STRUCTURAL_STOPWORDS.has(w.toLowerCase()))) continue;
        seenCand.add(w);
        candidates.push(w);
    }
    let subjects = [];
    for (const w of candidates) {
        const nodes = resolveSymbol(graph, w);
        const filtered = inPrefix ? nodes.filter((n) => pathUnderPrefix(n.path, inPrefix)) : nodes;
        if (filtered.length) {
            subjects = filtered;
            break;
        }
    }
    if (!subjects.length) return { fallthroughNote: fallthroughNoteFor(candidates[0] ?? query) };

    const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    const { outgoing } = parsed;
    const includeImports = parsed.includeImports || (!outgoing && subjects.every((s) => s.kind === "file"));
    const hits = [];
    const seen = new Set();
    const subjectIds = new Set(subjects.map((s) => s.id));
    for (const { other, relation, sites } of getStructuralNeighbors(graph, subjects, outgoing, includeImports)) {
        if (subjectIds.has(other)) continue;
        const seenKey = `${other}\0${relation}`;
        if (seen.has(seenKey)) continue;
        seen.add(seenKey);
        const node = byId.get(other);
        hits.push({
            kind: outgoing ? "callee" : "caller",
            title: node ? node.name : other,
            pointer: node ? `${node.path}:${node.span}` : other,
            snippet: node?.summary?.split("\n")[0].trim() || node?.signature || "",
            relation,
            ...(Array.isArray(sites) && sites.length ? { sites } : {}),
            score: 1,
        });
    }
    if (!hits.length) return { fallthroughNote: fallthroughNoteFor(subjects[0].name) };
    hits.sort((a, b) => Number(isTestPath(a.pointer)) - Number(isTestPath(b.pointer)) || a.pointer.localeCompare(b.pointer));
    return {
        result: {
            query,
            mode: "structural",
            confidenceTier: "high",
            subject: subjects[0].name,
            hits: hits.slice(0, limit),
            note: outgoing ? `outgoing edges from ${subjects[0].name}` : `callers / references of ${subjects[0].name}`,
        },
    };
}
