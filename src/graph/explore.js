/**
 * `plexer explore`: one call that answers "how does X work", "how does X reach Y", or "what is X".
 *
 * `ask` ranks symbols on their own. A question about behavior needs the path that joins them, so explore scores
 * symbols against the question, spreads that score along call edges, and shows the connected flow with source.
 */
import { resolve } from "node:path";
import { loadGraphCached } from "../context/graph-store.js";
import { getGraphIndex } from "./trace.js";
import { compileTaskPack, formatTaskPack } from "./pack.js";
import { isFileLikeNode, tryRealpath } from "../util/fs.js";
import { isArtifactNode, qualifiedName, WALK_RELATIONS } from "../util/graph-types.js";
import { contextDirFor } from "../util/paths.js";
import { fileReader, parseNodeSpan } from "../util/spans.js";
import { stemToken, tokenize } from "../util/tokenize.js";
import { truncateUtf8Bytes } from "../util/truncate.js";
import { ask } from "../ask/ask.js";
import { cachedDependencyPath, cachedGenPath, cachedTestPath } from "../ask/corpus.js";

export const DEFAULT_EXPLORE_BUDGET_BYTES = 8000;
const MAX_FLOW_SYMBOLS = 12;
const MAX_ALSO_RELEVANT = 6;
const MAX_PATH_HOPS = 10;
const MAX_SHARED_CALLER_HOPS = 4;
const MAX_PATH_VISITS = 20_000;
const FULL_BODY_LINES = 26;
const ASK_CANDIDATES = 24;
const ASK_WEIGHT = 0.45;
const SPREAD = 0.55;
const SPREAD_ROUNDS = 3;
const CLOSURE_WEIGHT = 0.7;
const MAX_SAME_NAME = 2;
const MIN_FLOW_SYMBOLS = 7;
const CALLABLE_KINDS = new Set(["function", "method", "class", "constructor", "component", "hook", "struct", "trait", "impl"]);
const CONTAINER_KINDS = new Set(["class", "struct", "trait", "interface", "impl", "object", "module"]);
const RELATION_WEIGHT = { calls: 1, interface_dispatch: 0.9, instantiates: 0.8, overrides: 0.7, implements: 0.6, extends: 0.5, references: 0.45 };
const LOOKUP_FILLER = new Set("who what where which show explain find me calls call called callers callees uses users of used defined definition implementation work works flow path trace reach reaches between does do how is are the a an to from and".split(" "));

/** Words that shape a question without naming anything in the code. Ranking keeps them, because dropping them lowered recall. */
const PROSE = new Set(`about after again all along also another any anyone app application around away back because been before being both but
came code codebase come comes could describe during each either else end ends ending even every exact exactly explain far few follow fully gets getting give given goes
going gone happen happened happens have having here how however if in include includes including inside instead into its itself just keep keeps kind know later let like
look made make makes making many may might more most much must need needs never now off often one ones only other others our out over own part people person project
put rather repo repository same see several should since so some someone something soon still such take takes tell than that their them themselves then there these they
thing things this those though thus together too turn turns two under until up upon us very want was way ways well went were what whatever when whenever where
whether which whichever while whole whose why will within without would yet you your`.split(/\s+/));
const SETTING_CLAUSE_RE = /^\s*(?:in|within|inside)\s+(?:this|the|our|my)\s+[^,.?!]{3,70},\s*/i;

const isTestish = (node) => cachedTestPath(node.path) || /(?:^|\/)(?:bench|benchmarks?|examples?|fixtures?|mocks?)\//.test(node.path) || /(?:^|_)mocks?\./i.test(node.path);
const isSymbol = (node) => Boolean(node?.path && node.span && !isFileLikeNode(node) && !isArtifactNode(node));
const labelOf = (node) => qualifiedName(node) || node.name;
const pointerOf = (node) => `${node.path}:${node.span}`;

function relationWeight(edge) {
    if (edge.typeOnly || edge.broken || !WALK_RELATIONS.has(edge.relation)) return 0;
    return RELATION_WEIGHT[edge.relation] ?? 0;
}

/** Symbols the question names outright, in the order it names them. */
function namedSymbols(graph, query) {
    const words = query.split(/[\s,;"'`()?]+/).map((w) => w.replace(/^[.:]+|[.:!]+$/g, "")).filter(Boolean);
    const content = words.filter((w) => !LOOKUP_FILLER.has(w.toLowerCase()));
    const found = [];
    const leftover = [];
    for (const word of content) {
        const colon = word.lastIndexOf(":");
        const file = colon > 0 ? word.slice(0, colon) : null;
        const name = colon > 0 ? word.slice(colon + 1) : word;
        const bare = name.split(/[.#]|::/).pop();
        const looksLikeCode = file || /[a-z][A-Z]|_|[.#]|::|^[A-Z][a-z]+[A-Z]/.test(word);
        const matches = (looksLikeCode || content.length === 1 ? graph.nodes : [])
            .filter((n) => isSymbol(n) && (n.name === name || (n.name === bare && qualifiedName(n).endsWith(name)))
                && (!file || n.path === file || n.path.endsWith(`/${file}`)));
        const production = matches.filter((n) => !isTestish(n));
        const nodes = production.length ? production : matches;
        if (nodes.length) found.push({ word, nodes: nodes.slice(0, 8) });
        else leftover.push(word);
    }
    return { found, leftover };
}

/** Class endpoints stand for their methods too, because calls attach to the method. */
function withMembers(graph, nodes) {
    const out = [...nodes];
    for (const node of nodes) {
        if (!CONTAINER_KINDS.has(node.kind)) continue;
        const span = parseNodeSpan(node);
        for (const member of graph._nodesByPath?.get(node.path) ?? graph.nodes) {
            const inner = member.path === node.path && member !== node && isSymbol(member) ? parseNodeSpan(member) : null;
            if (inner && span && inner.start >= span.start && inner.end <= span.end) out.push(member);
        }
    }
    return out;
}

function shortestCallPath(idx, starts, goals) {
    const goalIds = new Set(goals.map((n) => n.id));
    const cameFrom = new Map(starts.map((n) => [n.id, null]));
    let frontier = starts.map((n) => n.id);
    for (let hop = 0; frontier.length && hop <= MAX_PATH_HOPS; hop++) {
        const reached = frontier.find((id) => goalIds.has(id) && (hop > 0 || starts.length > 1 || goals.length > 1));
        if (reached !== undefined) {
            const path = [];
            for (let id = reached; id != null; id = cameFrom.get(id)) path.unshift(idx.nodeById.get(id));
            return path;
        }
        const next = [];
        for (const id of frontier) {
            for (const edge of idx.outEdges.get(id) ?? []) {
                if (cameFrom.has(edge.target) || relationWeight(edge) === 0) continue;
                const target = idx.nodeById.get(edge.target);
                if (!isSymbol(target) || (isTestish(target) && !goalIds.has(target.id))) continue;
                cameFrom.set(edge.target, id);
                next.push(edge.target);
            }
            if (cameFrom.size > MAX_PATH_VISITS) return null;
        }
        frontier = next;
    }
    return null;
}

/** Two symbols often never call each other but run under the same caller. */
function pathsFromSharedCaller(idx, first, second) {
    const climb = (starts) => {
        const cameFrom = new Map(starts.map((n) => [n.id, null]));
        let frontier = [...cameFrom.keys()];
        for (let hop = 0; hop < MAX_SHARED_CALLER_HOPS && frontier.length; hop++) {
            const next = [];
            for (const id of frontier) for (const edge of idx.inEdges.get(id) ?? []) {
                const caller = idx.nodeById.get(edge.source);
                if (cameFrom.has(edge.source) || relationWeight(edge) === 0 || !isSymbol(caller) || isTestish(caller)) continue;
                cameFrom.set(edge.source, id);
                next.push(edge.source);
            }
            frontier = next;
        }
        return cameFrom;
    };
    const descend = (from, id) => { const path = []; for (let at = id; at != null; at = from.get(at)) path.push(idx.nodeById.get(at)); return path; };
    const left = climb(first), right = climb(second);
    let best = null;
    for (const id of left.keys()) {
        if (!right.has(id)) continue;
        const paths = [descend(left, id), descend(right, id)];
        if (!best || paths[0].length + paths[1].length < best[0].length + best[1].length) best = paths;
    }
    return best;
}

function resolvePath(graph, idx, named) {
    const steps = [], notes = [];
    for (let i = 0; i + 1 < named.length; i++) {
        const from = withMembers(graph, named[i].nodes), to = withMembers(graph, named[i + 1].nodes);
        const forward = shortestCallPath(idx, from, to);
        const path = forward ?? shortestCallPath(idx, to, from);
        if (path) { steps.push({ path, reversed: !forward }); continue; }
        const shared = pathsFromSharedCaller(idx, from, to);
        if (shared) {
            steps.push(...shared.map((branch) => ({ path: branch })));
            notes.push(`${named[i].word} and ${named[i + 1].word} do not call each other. Both run under ${labelOf(shared[0][0])}.`);
            continue;
        }
        steps.push({ path: named[i].nodes.slice(0, 1) }, { path: named[i + 1].nodes.slice(0, 1) });
        notes.push(`No static call path joins ${named[i].word} and ${named[i + 1].word}.`);
    }
    if (steps.some((s) => s.reversed)) notes.push("The call runs opposite to the order asked.");
    return { steps, notes };
}

const fieldsByGraph = new WeakMap();

/** Stemmed words per symbol. Tokenizing every name costs more than the ranking, so keep it with the graph. */
function searchableFields(graph) {
    const cached = fieldsByGraph.get(graph);
    if (cached) return cached;
    const fieldsOf = (text) => new Set(tokenize(text).map(stemToken));
    const paths = new Map();
    const pathFields = (path) => {
        if (!paths.has(path)) paths.set(path, { file: fieldsOf(path.split("/").pop()), dir: fieldsOf(path) });
        return paths.get(path);
    };
    const docs = graph.nodes.filter((n) => isSymbol(n) && !cachedGenPath(n.path)).map((node) => ({
        node, name: fieldsOf(node.name), owner: fieldsOf(qualifiedName(node)),
        signature: fieldsOf(`${node.signature ?? ""} ${node.summary ?? ""}`), path: pathFields(node.path),
    }));
    fieldsByGraph.set(graph, docs);
    return docs;
}

function scoreQuestion(graph, dir, query, opts) {
    const terms = [...new Set(tokenize(query).filter((t) => !LOOKUP_FILLER.has(t)).map(stemToken))];
    const docs = searchableFields(graph);
    const documentCount = new Map(terms.map((t) => [t, 0]));
    for (const { owner, path } of docs) for (const t of terms) if (owner.has(t) || path.dir.has(t)) documentCount.set(t, documentCount.get(t) + 1);
    const weightOf = new Map(terms.map((t) => [t, Math.log(1 + docs.length / (1 + documentCount.get(t)))]));
    const totalWeight = [...weightOf.values()].reduce((a, b) => a + b, 0) || 1;
    const base = new Map(), termsOf = new Map();
    for (const { node, name, owner, signature, path } of docs) {
        let score = 0;
        const matched = [];
        for (const t of terms) {
            const strength = Math.max(name.has(t) ? 1.1 - 0.06 * Math.min(5, name.size) : 0, owner.has(t) ? 0.55 : 0, signature.has(t) ? 0.3 : 0)
                + (path.file.has(t) ? 0.45 : path.dir.has(t) ? 0.25 : 0);
            if (!strength) continue;
            matched.push([t, weightOf.get(t) * strength]);
            score += weightOf.get(t) * strength;
        }
        if (!score) continue;
        base.set(node.id, score / totalWeight);
        termsOf.set(node.id, matched);
    }
    const hits = ask(dir, query, { limit: ASK_CANDIDATES, source: false, gitHistory: false, contextDir: opts.contextDir, in: opts.in }).hits;
    hits.forEach((hit, rank) => {
        const node = graph._byId?.get(hit.id) ?? graph.nodes.find((n) => pointerOf(n) === hit.pointer && n.name === hit.name);
        if (isSymbol(node)) base.set(node.id, (base.get(node.id) ?? 0) + ASK_WEIGHT * (1 - rank / ASK_CANDIDATES));
    });
    for (const [id, score] of base) {
        const node = graph._byId?.get(id);
        if (!node) continue;
        const scale = (isTestish(node) ? 0.12 : 1) * (cachedDependencyPath(node.path) ? 0.5 : 1) * (CALLABLE_KINDS.has(node.kind) ? 1 : 0.45);
        base.set(id, score * scale);
    }
    return { base, terms, termsOf };
}

/** Closures carry behavior their outer function only sets up, and no call edge joins the two. */
function linkClosures(graph, idx, base) {
    const inner = new Map(), outer = new Map();
    for (const path of new Set([...base.keys()].map((id) => idx.nodeById.get(id)?.path))) {
        const open = [];
        const callables = (graph._nodesByPath?.get(path) ?? graph.nodes.filter((n) => n.path === path))
            .filter((n) => isSymbol(n) && CALLABLE_KINDS.has(n.kind)).map((node) => ({ node, ...parseNodeSpan(node) }))
            .sort((a, b) => a.start - b.start || b.end - a.end);
        for (const item of callables) {
            while (open.length && open.at(-1).end < item.end) open.pop();
            const parent = open.at(-1)?.node;
            if (parent && !CONTAINER_KINDS.has(parent.kind)) {
                outer.set(item.node.id, parent.id);
                inner.set(parent.id, [...(inner.get(parent.id) ?? []), item.node.id]);
            }
            open.push(item);
        }
    }
    return { inner, outer };
}

/** Lets a weakly matching helper that joins two strong matches outrank an isolated strong match. */
function spreadAlongCalls(idx, base, closures) {
    let current = base;
    for (let round = 0; round < SPREAD_ROUNDS; round++) {
        const next = new Map(base);
        for (const [id, score] of current) {
            if (score < 0.02) continue;
            const share = (edges, otherEnd, direction) => {
                for (const edge of edges ?? []) {
                    const weight = relationWeight(edge), other = edge[otherEnd];
                    if (!weight || !isSymbol(idx.nodeById.get(other)) || isTestish(idx.nodeById.get(other))) continue;
                    const crowd = Math.sqrt(1 + edges.length) * Math.sqrt(1 + (idx.inEdges.get(other)?.length ?? 0));
                    next.set(other, (next.get(other) ?? 0) + SPREAD * score * weight * direction / crowd);
                }
            };
            share(idx.outEdges.get(id), "target", 1);
            share(idx.inEdges.get(id), "source", 0.8);
            const nested = closures.inner.get(id) ?? [];
            for (const child of nested) next.set(child, (next.get(child) ?? 0) + SPREAD * score * CLOSURE_WEIGHT / Math.sqrt(1 + nested.length));
        }
        current = next;
    }
    return current;
}

function pickFlow(idx, base, score, termsOf, closures) {
    const ranked = [...score].map(([id, value]) => ({ node: idx.nodeById.get(id), value }))
        .filter(({ node }) => node && CALLABLE_KINDS.has(node.kind) && !isTestish(node))
        .sort((a, b) => b.value - a.value || (a.node.id < b.node.id ? -1 : 1));
    if (!ranked.length) return { flow: [], rest: [] };
    const chosen = new Map(), timesCovered = new Map(), sameName = new Map();
    const top = ranked[0].value;
    const choose = (node) => {
        chosen.set(node.id, node);
        sameName.set(node.name, (sameName.get(node.name) ?? 0) + 1);
        for (const [t] of termsOf.get(node.id) ?? []) timesCovered.set(t, (timesCovered.get(t) ?? 0) + 1);
    };
    // Repeating a word the flow already covers is worth less than covering another part of the question.
    const novelty = (id) => {
        const matched = termsOf.get(id);
        if (!matched?.length) return 0.75;
        let total = 0, fresh = 0;
        for (const [t, weight] of matched) { total += weight; fresh += weight / (1 + (timesCovered.get(t) ?? 0)); }
        return 0.4 + 0.6 * (fresh / total);
    };
    choose(ranked[0].node);
    const neighborValue = (id) => {
        let best = chosen.has(closures.outer.get(id)) || closures.inner.get(id)?.some((child) => chosen.has(child)) ? CLOSURE_WEIGHT : 0;
        for (const [edges, end] of [[idx.outEdges.get(id), "target"], [idx.inEdges.get(id), "source"]]) {
            for (const edge of edges ?? []) if (chosen.has(edge[end])) best = Math.max(best, relationWeight(edge));
        }
        return best;
    };
    const pool = ranked.slice(0, 200);
    while (chosen.size < MAX_FLOW_SYMBOLS) {
        let best = null, bestValue = 0;
        for (const { node, value } of pool) {
            if (chosen.has(node.id) || (sameName.get(node.name) ?? 0) >= MAX_SAME_NAME) continue;
            const joined = neighborValue(node.id);
            // A second entry point has to match the question itself, not only sit near something that does.
            const worth = novelty(node.id) * (joined ? value * (0.6 + 0.6 * joined) : ((base.get(node.id) ?? 0) > 0 ? value * 0.62 : 0));
            if (worth > bestValue) { best = node; bestValue = worth; }
        }
        if (!best || (bestValue < top * 0.12 && chosen.size >= MIN_FLOW_SYMBOLS)) break;
        choose(best);
    }
    const rest = ranked.filter(({ node }) => !chosen.has(node.id)).slice(0, MAX_ALSO_RELEVANT).map(({ node }) => node);
    return { flow: [...chosen.values()], rest };
}

/** Callers first, each callee nested under the first caller that reaches it. */
function arrangeFlow(idx, flow, score, closures) {
    const members = new Set(flow.map((n) => n.id));
    const calleesOf = (id) => [
        ...(idx.outEdges.get(id) ?? []).filter((e) => members.has(e.target) && e.target !== id && relationWeight(e) > 0),
        ...(closures.inner.get(id) ?? []).filter((child) => members.has(child)).map((target) => ({ target, sites: [parseNodeSpan(idx.nodeById.get(target)).start], isClosure: true })),
    ].sort((a, b) => (a.sites?.[0] ?? a.line ?? 0) - (b.sites?.[0] ?? b.line ?? 0));
    const called = new Set(flow.flatMap((n) => calleesOf(n.id).map((e) => e.target)));
    const reach = new Map();
    const strongestBelow = (id, trail = new Set()) => {
        if (reach.has(id) || trail.has(id)) return reach.get(id) ?? 0;
        const inner = new Set(trail).add(id);
        const best = Math.max(score.get(id) ?? 0, ...calleesOf(id).map((e) => strongestBelow(e.target, inner)));
        reach.set(id, best);
        return best;
    };
    const byScore = [...flow].sort((a, b) => strongestBelow(b.id) - strongestBelow(a.id));
    const rows = [], placed = new Set();
    const place = (id, depth, via) => {
        if (placed.has(id)) return;
        placed.add(id);
        rows.push({ node: idx.nodeById.get(id), depth, via });
        for (const edge of calleesOf(id)) place(edge.target, depth + 1, { edge, from: id });
    };
    for (const node of byScore) if (!called.has(node.id)) place(node.id, 0, null);
    for (const node of byScore) place(node.id, 0, null);
    return rows;
}

const siteOf = (via) => (via?.edge.isClosure ? null : via?.edge.sites?.[0] ?? via?.edge.line ?? null);

function renderMap(idx, rows) {
    return rows.map(({ node, depth, via }) => {
        const site = siteOf(via);
        const from = site ? `  ← called at ${idx.nodeById.get(via.from).path}:${site}` : "";
        return `${"  ".repeat(depth)}${depth ? "→ " : ""}${labelOf(node)}  ${pointerOf(node)}${from}`;
    });
}

/** Whole body when short. Otherwise the signature plus the lines that call the next hop or mention the question. */
function excerpt(lines, node, keyLines, terms, maxLines) {
    const span = parseNodeSpan(node);
    if (!span || !lines) return null;
    const end = Math.min(span.end, lines.length);
    const total = end - span.start + 1;
    const keep = new Map();
    const want = (line, value) => { if (line >= span.start && line <= end) keep.set(line, Math.max(value, keep.get(line) ?? 0)); };
    if (total <= Math.min(FULL_BODY_LINES, maxLines)) for (let l = span.start; l <= end; l++) want(l, 1);
    else {
        want(span.start, 100);
        for (const line of keyLines) { want(line, 50); want(line - 1, 20); want(line + 1, 20); }
        for (let l = span.start; l <= end; l++) {
            const stems = new Set(tokenize(lines[l - 1]).map(stemToken));
            const matched = terms.filter((t) => stems.has(t)).length;
            const isBranch = /\b(?:if|elif|switch|case|match|raise|throw|await|yield|return\s+\S)/.test(lines[l - 1]);
            if (matched) want(l, 6 * matched + (isBranch ? 2 : 0));
            else if (isBranch) want(l, 1.5);
        }
    }
    const kept = [...keep].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, maxLines).map(([line]) => line).sort((a, b) => a - b);
    const out = [];
    let previous = span.start - 1;
    for (const line of kept) {
        if (line === previous + 2) out.push(`${line - 1}: ${lines[line - 2]}`);
        else if (line > previous + 1) out.push("…");
        out.push(`${line}: ${lines[line - 1]}`);
        previous = line;
    }
    if (previous < end) out.push("…");
    return { text: out.join("\n"), complete: !out.includes("…"), lines: kept };
}

function renderSources(root, idx, rows, terms, budget) {
    const read = fileReader(root);
    const members = new Set(rows.map((r) => r.node.id));
    const shown = [];
    let used = 0;
    const omitted = [];
    const printed = new Map();
    const alreadyPrinted = (node) => {
        const span = parseNodeSpan(node), seen = printed.get(node.path);
        if (!span || !seen) return false;
        for (let line = span.start; line <= span.end; line++) if (!seen.has(line)) return false;
        return true;
    };
    rows.forEach(({ node }, position) => {
        if (alreadyPrinted(node)) return;
        const remainingRows = rows.length - position;
        const share = Math.floor((budget - used) / remainingRows * (position < 3 ? 1.5 : 1.15));
        const lines = read(node.path);
        const keyLines = (idx.outEdges.get(node.id) ?? []).filter((e) => members.has(e.target)).flatMap((e) => e.sites?.slice(0, 2) ?? []);
        for (const maxLines of [60, 40, 26, 16, 9]) {
            const cut = excerpt(lines, node, keyLines, terms, maxLines);
            if (!cut) break;
            const block = `${pointerOf(node)}  ${labelOf(node)}${cut.complete ? "" : "  (excerpt)"}\n\`\`\`\n${cut.text}\n\`\`\``;
            const bytes = Buffer.byteLength(block) + 2;
            if (bytes > share && maxLines > 9) continue;
            if (used + bytes > budget) break;
            shown.push({ node, block });
            printed.set(node.path, new Set([...(printed.get(node.path) ?? []), ...cut.lines]));
            used += bytes;
            return;
        }
        omitted.push(node);
    });
    return { shown, omitted };
}

function describePath(idx, steps) {
    const rows = [];
    for (const { path } of steps) {
        path.forEach((node, i) => {
            const from = path[i - 1];
            const edge = from && (idx.outEdges.get(from.id) ?? []).find((e) => e.target === node.id && relationWeight(e) > 0);
            if (!rows.some((r) => r.node.id === node.id)) rows.push({ node, depth: i, via: edge ? { edge, from: from.id } : null });
        });
    }
    return rows;
}

function assemble({ root, idx, title, heading, rows, terms, rest = [], notes = [], budget }) {
    const map = renderMap(idx, rows);
    const also = rest.length ? ["", "Also relevant (not shown):", ...rest.map((n) => `- ${labelOf(n)}  ${pointerOf(n)}`)] : [];
    const head = [title, ...notes, "", heading, ...map].join("\n");
    const closing = also.join("\n");
    const reserve = Buffer.byteLength(head) + Buffer.byteLength(closing) + 180;
    const { shown, omitted } = renderSources(root, idx, rows, terms, Math.max(600, budget - reserve));
    const join = () => {
        const skipped = omitted.length ? `\n\nSource left out to fit ${budget} bytes: ${omitted.map(labelOf).join(", ")}. Use \`plexer read <file:symbol>\` or --budget.` : "";
        return `${head}\n\n${shown.map((s) => s.block).join("\n\n")}${skipped}${closing ? `\n${closing}` : ""}\n`;
    };
    let out = join();
    while (Buffer.byteLength(out) > budget && shown.length > 1) {
        omitted.unshift(shown.pop().node);
        out = join();
    }
    return truncateUtf8Bytes(out, budget, "…\n");
}

/**
 * @param {string} dir Repository root.
 * @param {string} query A question, one symbol, or several symbols to connect.
 * @param {{ budgetBytes?: number, contextDir?: string, in?: string | string[] }} [opts]
 * @returns {{ ok: boolean, mode: "symbol" | "path" | "flow" | "empty", query: string, symbols: object[], score: number, confident?: boolean, text: string }}
 */
export function explore(dir, query, opts = {}) {
    const root = resolve(dir);
    const budget = opts.budgetBytes ?? DEFAULT_EXPLORE_BUDGET_BYTES;
    const text = String(query ?? "").trim();
    const graph = loadGraphCached(contextDirFor(root, opts.contextDir));
    const empty = (message) => ({ ok: false, mode: "empty", query: text, symbols: [], score: 0, text: `${message}\n` });
    if (!graph?.nodes?.length) return empty("No index here. Run `plexer build` first.");
    if (!text) return empty("Pass a question or symbol names, for example: plexer explore \"how does login refresh tokens\".");
    const idx = getGraphIndex(graph);
    const realRoot = tryRealpath(root) ?? root;
    const describe = (nodes) => nodes.map((n) => ({ name: labelOf(n), kind: n.kind, file: n.path, span: n.span }));
    const { found, leftover } = namedSymbols(graph, text);
    const namedFile = !found.length && leftover.length === 1 ? idx.nodeById.get(leftover[0].replace(/^\.\//, "")) : null;

    if (namedFile || (found.length === 1 && !leftover.length)) {
        const nodes = namedFile ? [namedFile] : found[0].nodes;
        const target = namedFile ? namedFile.path : (nodes.length === 1 ? `${nodes[0].path}:${nodes[0].name}` : found[0].word);
        const pack = compileTaskPack(root, target, { budgetBytes: budget, maxCallers: 16, maxCallees: 10, maxCommits: 0, callText: true, transitiveArtifacts: false, contextDir: opts.contextDir });
        if (pack.targets.length) {
            const body = formatTaskPack(pack, { maxBytes: budget }).replace(/^# plexer pack .*\n/, `# explore: ${text}\n`);
            return { ok: true, mode: "symbol", query: text, symbols: describe(nodes), score: 1, text: body };
        }
    }

    if (found.length >= 2 && leftover.length <= 1) {
        const { steps, notes } = resolvePath(graph, idx, found);
        if (steps.length) {
            const rows = describePath(idx, steps);
            return { ok: true, mode: "path", query: text, symbols: describe(rows.map((r) => r.node)), score: 1, text: assemble({ root: realRoot, idx, title: `# explore: ${text}`, heading: steps.some((s) => s.path.length > 1) ? "Call path:" : "Symbols:", rows, terms: [], notes, budget }) };
        }
    }

    const { base, terms, termsOf } = scoreQuestion(graph, root, text, opts);
    for (const { nodes } of found) for (const node of nodes) base.set(node.id, (base.get(node.id) ?? 0) + 1.2 / Math.sqrt(nodes.length));
    const closures = linkClosures(graph, idx, base);
    const score = spreadAlongCalls(idx, base, closures);
    const { flow, rest } = pickFlow(idx, base, score, termsOf, closures);
    if (!flow.length) return empty(`Nothing in the index matches "${text}". Try a symbol name, or \`plexer grep\` for literal text.`);
    const rows = arrangeFlow(idx, flow, score, closures);
    // An off-topic question matches scattered words. A real one has a symbol that matches several and calls that join up.
    const contentTerms = new Set(tokenize(text.replace(SETTING_CLAUSE_RE, "")).filter((t) => !LOOKUP_FILLER.has(t) && !PROSE.has(t)).map(stemToken));
    const wordsIn = (node) => new Set((termsOf.get(node.id) ?? []).map(([t]) => t).filter((t) => contentTerms.has(t)));
    const confident = new Set(flow.flatMap((n) => [...wordsIn(n)])).size >= 3
        && flow.some((n) => wordsIn(n).size >= 2) && rows.filter((r) => r.via).length * 2 >= rows.length;
    return {
        ok: true, mode: "flow", query: text, symbols: describe(rows.map((r) => r.node)), score: Math.max(...score.values()),
        confident,
        text: assemble({ root: realRoot, idx, title: `# explore: ${text}`, heading: "Flow (callers first):", rows, terms, rest, budget }),
    };
}
