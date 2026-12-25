/**
 * `plexer explore`: one call that answers "how does X work", "how does X reach Y", or "what is X".
 *
 * A question gets the source of the best matches in call order, then one line for each further place worth a look.
 * Symbol names get their definition with callers and callees, or the call path that joins them.
 */
import { resolve } from "node:path";
import { loadGraphCached } from "../context/graph-store.js";
import { getGraphIndex } from "./trace.js";
import { compileTaskPack, formatTaskPack } from "./pack.js";
import { isFileLikeNode, tryRealpath } from "../util/fs.js";
import { isArtifactNode, qualifiedName } from "../util/graph-types.js";
import { contextDirFor, isTestPath, pushMap } from "../util/paths.js";
import { fileReader, parseNodeSpan } from "../util/spans.js";
import { truncateUtf8Bytes } from "../util/truncate.js";
import { rank, relationWeight } from "../ask/rank.js";
import { CONTAINER_KINDS, searchWords } from "../ask/words.js";

export const DEFAULT_EXPLORE_BUDGET_BYTES = 8000;
const MAX_PATH_HOPS = 10;
const MAX_SHARED_CALLER_HOPS = 4;
const MAX_PATH_VISITS = 20_000;
const FULL_BODY_LINES = 26;
/** Of the budget, this share goes to source and the rest to the list of further places. */
const SOURCE_SHARE = 0.5;
const MAX_SOURCE_LINES = 40;
const MAX_SIGNATURE = 60;
/** Overrides of one method look alike, so the list names the others. */
const MAX_SAME_NAME = 2;
/** A question is about this code when one of the best places has this many of its telling words, or this share of their weight. */
const MANY_WORDS = 3, MUCH_WEIGHT = 0.3, PLACES_CHECKED = 10;
const WEAK_ANSWER_BYTES = 900;
const LOOKUP_FILLER = new Set("who what where which show explain find me calls call called callers callees uses users of used defined definition implementation work works flow path trace reach reaches between does do how is are the a an to from and".split(" "));

/** Words that shape a question without naming anything in the code. They do not count as a match. */
const PROSE = new Set(`about after again all along also another any anyone app application around away back because been before being both but
came code codebase come comes could describe during each either else end ends ending even every exact exactly explain far few follow fully gets getting give given goes
going gone happen happened happens have having here how however if in include includes including inside instead into its itself just keep keeps kind know later let like
look made make makes making many may might more most much must need needs never now off often one ones only other others our out over own part people person project
put rather repo repository same see several should since so some someone something soon still such take takes tell than that their them themselves then there these they
thing things this those though thus together too turn turns two under until up upon us very want was way ways well went were what whatever when whenever where
whether which whichever while whole whose why will within without would yet you your`.split(/\s+/));

const isTestish = (node) => isTestPath(node.path) || /(?:^|\/)(?:bench|benchmarks?|examples?|fixtures?|mocks?)\//.test(node.path) || /(?:^|_)mocks?\./i.test(node.path);
const isSymbol = (node) => Boolean(node?.path && node.span && !isFileLikeNode(node) && !isArtifactNode(node));
const labelOf = (node) => qualifiedName(node) || node.name;
const pointerOf = (node) => `${node.path}:${node.span}`;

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

/** Callers first, each callee after the first caller that reaches it. `flow` comes best first. */
function arrangeFlow(idx, flow) {
    const members = new Set(flow.map((n) => n.id));
    const calleesOf = (id) => (idx.outEdges.get(id) ?? []).filter((e) => members.has(e.target) && e.target !== id && relationWeight(e) > 0)
        .sort((a, b) => (a.sites?.[0] ?? a.line ?? 0) - (b.sites?.[0] ?? b.line ?? 0));
    const called = new Set(flow.flatMap((n) => calleesOf(n.id).map((e) => e.target)));
    const rows = [], placed = new Set();
    const place = (id, depth, via) => {
        if (placed.has(id)) return;
        placed.add(id);
        rows.push({ node: idx.nodeById.get(id), depth, via });
        for (const edge of calleesOf(id)) place(edge.target, depth + 1, { edge, from: id });
    };
    for (const node of flow) if (!called.has(node.id)) place(node.id, 0, null);
    for (const node of flow) place(node.id, 0, null);
    return rows;
}

const siteOf = (via) => via?.edge.sites?.[0] ?? via?.edge.line ?? null;

function renderMap(idx, rows) {
    return rows.map(({ node, depth, via }) => {
        const site = siteOf(via);
        const from = site ? `  ← called at ${idx.nodeById.get(via.from).path}:${site}` : "";
        return `${"  ".repeat(depth)}${depth ? "→ " : ""}${labelOf(node)}  ${pointerOf(node)}${from}`;
    });
}

/**
 * Whole body when short. Otherwise the signature plus the lines that call the next hop or mention the question.
 * `rarity` weighs the question's words.
 */
function excerpt(lines, node, keyLines, rarity, maxLines, wholeUpTo = FULL_BODY_LINES) {
    const span = parseNodeSpan(node);
    if (!span || !lines) return null;
    const end = Math.min(span.end, lines.length);
    const total = end - span.start + 1;
    const keep = new Map();
    const want = (line, value) => { if (line >= span.start && line <= end) keep.set(line, Math.max(value, keep.get(line) ?? 0)); };
    if (total <= Math.min(wholeUpTo, maxLines)) for (let l = span.start; l <= end; l++) want(l, 1);
    else {
        want(span.start, 100);
        for (const line of keyLines) { want(line, 50); want(line - 1, 20); want(line + 1, 20); }
        for (let l = span.start; l <= end; l++) {
            const matched = [...new Set(searchWords(lines[l - 1]))].reduce((sum, word) => sum + (rarity.get(word) ?? 0), 0);
            const isBranch = /\b(?:if|elif|switch|case|match|raise|throw|await|yield|return\s+\S)/.test(lines[l - 1]);
            if (matched || isBranch) want(l, matched + (isBranch ? 1 : 0));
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

const blockOf = (node, cut, note = "") => `${pointerOf(node)}  ${labelOf(node)}${note}${cut.complete ? "" : "  (excerpt)"}\n\`\`\`\n${cut.text}\n\`\`\``;

function renderSources(root, idx, rows, budget) {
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
            const cut = excerpt(lines, node, keyLines, new Map(), maxLines);
            if (!cut) break;
            const block = blockOf(node, cut);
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

function assemble({ root, idx, title, heading, rows, notes, budget }) {
    const map = renderMap(idx, rows);
    const head = [title, ...notes, "", heading, ...map].join("\n");
    const reserve = Buffer.byteLength(head) + 180;
    const { shown, omitted } = renderSources(root, idx, rows, Math.max(600, budget - reserve));
    const join = () => {
        const skipped = omitted.length ? `\n\nSource left out to fit ${budget} bytes: ${omitted.map(labelOf).join(", ")}. Use \`plexer read <file:symbol>\` or --budget.` : "";
        return `${head}\n\n${shown.map((s) => s.block).join("\n\n")}${skipped}\n`;
    };
    let out = join();
    while (Buffer.byteLength(out) > budget && shown.length > 1) {
        omitted.unshift(shown.pop().node);
        out = join();
    }
    return truncateUtf8Bytes(out, budget, "…\n");
}

const contains = (outer, inner) => outer.path === inner.path && parseNodeSpan(outer).start <= parseNodeSpan(inner).start && parseNodeSpan(outer).end >= parseNodeSpan(inner).end;

/** Source of the best places that fit, callers before callees. */
function bestSources(root, idx, places, rarity, budget) {
    const read = fileReader(root), cuts = new Map();
    let used = 0;
    for (const { node } of places) {
        const chosen = [...cuts.keys()];
        if (chosen.some((seen) => contains(seen, node)) || chosen.filter((seen) => seen.name === node.name).length >= MAX_SAME_NAME) continue;
        const cut = [MAX_SOURCE_LINES, 16, 6].map((maxLines) => excerpt(read(node.path), node, [], rarity, maxLines, maxLines))
            .find((candidate, i) => candidate && ((cuts.size === 0 && i === 2) || used + Buffer.byteLength(blockOf(node, candidate)) + 2 <= budget));
        if (!cut) break;
        cuts.set(node, cut);
        used += Buffer.byteLength(blockOf(node, cut)) + 2;
    }
    const rows = arrangeFlow(idx, [...cuts.keys()]);
    const blocks = rows.map(({ node, via }) => blockOf(node, cuts.get(node), siteOf(via) ? `  ← ${labelOf(idx.nodeById.get(via.from))}, line ${siteOf(via)}` : ""));
    return { shown: rows.map((row) => row.node), source: blocks.join("\n\n") };
}

/** `Owner.name(parameters)` without modifiers, on one line. */
function oneLine(node) {
    const signature = (node.signature ?? "").replace(/\s+/g, " "), at = signature.indexOf(node.name);
    const text = labelOf(node) + (at < 0 ? "" : signature.slice(at + node.name.length));
    return text.length > MAX_SIGNATURE ? `${text.slice(0, MAX_SIGNATURE - 1)}…` : text;
}

const FILLER_WORDS = new Set([...LOOKUP_FILLER, ...PROSE].flatMap(searchWords));

function isAboutThisCode(places, rarity) {
    const telling = [...rarity].filter(([word]) => !FILLER_WORDS.has(word)), total = telling.reduce((sum, [, weight]) => sum + weight, 0);
    return places.slice(0, PLACES_CHECKED).some(({ matched }) => {
        const shared = telling.filter(([word]) => matched.has(word));
        return shared.length >= MANY_WORDS || shared.reduce((sum, [, weight]) => sum + weight, 0) >= MUCH_WEIGHT * total;
    });
}

/** One line per place, grouped by file. */
function furtherPlaces(places, shown, budget) {
    const byFile = new Map();
    let used = 0;
    for (const { node } of places) {
        if (shown.some((seen) => contains(seen, node))) continue;
        const line = `  ${node.span.replaceAll("L", "")}  ${oneLine(node)}`;
        const bytes = Buffer.byteLength(line) + 1 + (byFile.has(node.path) ? 0 : Buffer.byteLength(node.path) + 1);
        if (used + bytes > budget) break;
        used += bytes;
        pushMap(byFile, node.path, line);
    }
    return [...byFile].map(([path, lines]) => [path, ...lines].join("\n")).join("\n");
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
            return { ok: true, mode: "path", query: text, symbols: describe(rows.map((r) => r.node)), score: 1, text: assemble({ root: realRoot, idx, title: `# explore: ${text}`, heading: steps.some((s) => s.path.length > 1) ? "Call path:" : "Symbols:", rows, notes, budget }) };
        }
    }

    const { ranked, rarity } = rank(contextDirFor(root, opts.contextDir), text, { nodeOf: (id) => idx.nodeById.get(id), idx, within: opts.in });
    const places = ranked.filter(({ node }) => isSymbol(node));
    if (!places.length) return empty(`Nothing in the index matches "${text}". Try a symbol name, or \`plexer grep\` for literal text.`);
    const title = `# explore: ${text}\n`;
    if (!isAboutThisCode(places, rarity)) {
        const closest = furtherPlaces(places, [], WEAK_ANSWER_BYTES - 200);
        return { ok: true, mode: "flow", query: text, symbols: [], score: places[0].score, confident: false, text: `${title}\nNothing in this code matches the question well. Closest:\n${closest}\n` };
    }
    const { shown, source } = bestSources(realRoot, idx, places, rarity, budget * SOURCE_SHARE);
    const further = furtherPlaces(places, shown, budget - Buffer.byteLength(title + source) - 40);
    return {
        ok: true, mode: "flow", query: text, symbols: describe(shown), score: places[0].score, confident: true,
        text: `${title}\n${source}${further ? `\n\nFurther places, best first:\n${further}` : ""}\n`,
    };
}
