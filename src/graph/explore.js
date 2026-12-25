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
import { LOOKUP_WORDS, relevance } from "../ask/relevance.js";
import { CONTAINER_KINDS, codeNames, searchWords, startWithComment } from "../ask/words.js";

export const DEFAULT_EXPLORE_BUDGET_BYTES = 8000;
const MAX_PATH_HOPS = 10;
const MAX_SHARED_CALLER_HOPS = 4;
const MAX_PATH_VISITS = 20_000;
const FULL_BODY_LINES = 26;
/** Of the budget, this share goes to source and the rest to the list of further places. */
const SOURCE_SHARE = 0.5;
const MAX_SOURCE_LINES = 40;
const MAX_SIGNATURE = 60;
/** Longer lines are cut: they hold data. */
const MAX_LINE = 300;
const MAX_TITLE = 120;
/** Lines shown of the code that is outside every function and class of a file. */
const MAX_TOP_LEVEL_LINES = 8;
/** Overrides of one method look alike, so the list names the others. */
const MAX_SAME_NAME = 2;
const WEAK_ANSWER_BYTES = 900;
const isTestish = (node) => isTestPath(node.path) || /(?:^|\/)(?:bench|benchmarks?|examples?|fixtures?|mocks?)\//.test(node.path) || /(?:^|_)mocks?\./i.test(node.path);
const isSymbol = (node) => Boolean(node?.path && node.span && !isFileLikeNode(node) && !isArtifactNode(node));
const isWholeFile = (node) => node.id === node.path;
const labelOf = (node) => (isWholeFile(node) ? "top level" : qualifiedName(node) || node.name);
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const pointerOf = (node) => `${node.path}:${node.span}`;

/** Symbols the question names outright, in the order it names them. */
function namedSymbols(graph, query) {
    const words = query.split(/[\s,;"'`()?]+/).map((w) => w.replace(/^[.:]+|[.:!]+$/g, "")).filter(Boolean);
    const code = codeNames(query), content = words.filter((w) => code.has(w) || !LOOKUP_WORDS.has(w.toLowerCase()));
    const found = [];
    const leftover = [];
    for (const word of content) {
        const colon = word.lastIndexOf(":");
        const file = colon > 0 ? word.slice(0, colon) : null;
        const name = colon > 0 ? word.slice(colon + 1) : word;
        const bare = name.split(/[.#]|::/).pop();
        const looksLikeCode = file || code.has(bare) || /[.#]|::/.test(word);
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

const valueOf = (line, rarity) => [...new Set(searchWords(line))].reduce((sum, word) => sum + (rarity.get(word) ?? 0), 0);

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
            const matched = valueOf(lines[l - 1], rarity);
            const isBranch = /\b(?:if|elif|switch|case|match|raise|throw|await|yield|return\s+\S)/.test(lines[l - 1]);
            if (matched || isBranch) want(l, matched + (isBranch ? 1 : 0));
        }
    }
    return printLines(lines, best(keep, maxLines), span.start, end);
}

/** The line numbers with the highest values, in file order. */
const best = (values, count) => [...values].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, count).map(([line]) => line).sort((a, b) => a - b);

function printLines(lines, kept, start, end) {
    const out = [], print = (line) => out.push(`${line}: ${clip(lines[line - 1], MAX_LINE)}`);
    let previous = start - 1, complete = kept.every((line) => lines[line - 1].length <= MAX_LINE);
    for (const line of [...kept, end + 1]) {
        if (line === previous + 2 && line <= end) print(line - 1);
        else if (line > previous + 1) { out.push("…"); complete = false; }
        if (line <= end) print(line);
        previous = line;
    }
    return { text: out.join("\n"), complete, lines: kept };
}

/** @returns {(path: string) => Map<number, number>} The lines outside every function and class that mention the question, with their value. */
function topLevelFinder(graph, read, rarity) {
    const known = new Map();
    return (path) => {
        if (known.has(path)) return known.get(path);
        const lines = read(path) ?? [], inside = new Set(), found = new Map();
        for (const node of graph._nodesByPath.get(path) ?? []) {
            const span = isSymbol(node) ? parseNodeSpan(node) : null;
            if (span) for (let line = startWithComment(span, lines); line <= span.end; line++) inside.add(line);
        }
        lines.forEach((text, i) => {
            const value = inside.has(i + 1) || text.length > MAX_LINE ? 0 : valueOf(text, rarity);
            if (value) found.set(i + 1, value);
        });
        known.set(path, found);
        return found;
    };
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

const contains = (outer, inner) => !isWholeFile(outer) && outer.path === inner.path && parseNodeSpan(outer).start <= parseNodeSpan(inner).start && parseNodeSpan(outer).end >= parseNodeSpan(inner).end;

/** Source of the best places that fit, callers before callees. `view` holds what one question needs. */
function bestSources({ idx, read, rarity, topLevel }, places, budget) {
    const cuts = new Map();
    let used = 0;
    for (const { node } of places) {
        const chosen = [...cuts.keys()];
        if (chosen.some((seen) => contains(seen, node)) || chosen.filter((seen) => seen.name === node.name).length >= MAX_SAME_NAME) continue;
        if (isWholeFile(node) && !topLevel(node.path).size) continue;
        const lines = read(node.path);
        const cut = [MAX_SOURCE_LINES, 16, 6].map((maxLines) => (isWholeFile(node)
            ? printLines(lines, best(topLevel(node.path), Math.min(maxLines, MAX_TOP_LEVEL_LINES)), 1, lines.length)
            : excerpt(lines, node, [], rarity, maxLines, maxLines)))
            .find((candidate) => candidate && used + Buffer.byteLength(blockOf(node, candidate)) + 2 <= budget);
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
    return clip(text, MAX_SIGNATURE);
}

/** One line per place, grouped by file. */
function furtherPlaces({ read, topLevel }, places, shown, budget) {
    const byFile = new Map();
    let used = 0;
    for (const { node } of places) {
        if (shown.some((seen) => seen === node || contains(seen, node))) continue;
        const [at] = isWholeFile(node) ? best(topLevel(node.path), 1) : [];
        if (isWholeFile(node) && !at) continue;
        const line = at ? `  ${at}  ${clip(read(node.path)[at - 1].trim(), MAX_SIGNATURE)}` : `  ${node.span.replaceAll("L", "")}  ${oneLine(node)}`;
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
 * @param {{ budgetBytes?: number, contextDir?: string }} [opts]
 * @returns {{ ok: boolean, mode: "symbol" | "path" | "flow" | "empty", query: string, symbols: object[], score: number, confident: boolean, text: string }}
 */
export function explore(dir, query, opts = {}) {
    const root = resolve(dir);
    const budget = opts.budgetBytes ?? DEFAULT_EXPLORE_BUDGET_BYTES;
    const text = String(query ?? "").trim();
    const graph = loadGraphCached(contextDirFor(root, opts.contextDir));
    const empty = (message) => ({ ok: false, mode: "empty", query: text, symbols: [], score: 0, confident: false, text: `${message}\n` });
    const noIndex = "No index here. Run `plexer build` first.", asked = clip(text, MAX_TITLE);
    if (!graph?.nodes?.length) return empty(noIndex);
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
            const body = formatTaskPack(pack, { maxBytes: budget }).replace(/^# plexer pack .*\n/, `# explore: ${asked}\n`);
            return { ok: true, mode: "symbol", query: text, symbols: describe(nodes), score: 1, confident: true, text: body };
        }
    }

    if (found.length >= 2 && leftover.length <= 1) {
        const { steps, notes } = resolvePath(graph, idx, found);
        if (steps.length) {
            const rows = describePath(idx, steps);
            return { ok: true, mode: "path", query: text, symbols: describe(rows.map((r) => r.node)), score: 1, confident: true, text: assemble({ root: realRoot, idx, title: `# explore: ${asked}`, heading: steps.some((s) => s.path.length > 1) ? "Call path:" : "Symbols:", rows, notes, budget }) };
        }
    }

    const answer = rank(contextDirFor(root, opts.contextDir), text, { nodeOf: (id) => idx.nodeById.get(id), idx });
    if (!answer) return empty(noIndex);
    const { rarity, isVague } = answer, read = fileReader(realRoot), view = { idx, read, rarity, topLevel: topLevelFinder(graph, read, rarity) };
    const places = answer.ranked.filter(({ node }) => isSymbol(node) || (isWholeFile(node) && !isArtifactNode(node)));
    if (!places.length) return empty(`Nothing in the index matches "${asked}". Try a symbol name, or \`plexer grep\` for literal text.`);
    const title = `# explore: ${asked}\n`;
    if (!relevance(places, rarity, isVague).isRelevant) {
        const closest = furtherPlaces(view, places, [], WEAK_ANSWER_BYTES - 200);
        return { ok: true, mode: "flow", query: text, symbols: [], score: places[0].score, confident: false, text: `${title}\nNothing in this code matches the question well. Closest:\n${closest}\n` };
    }
    const { shown, source } = bestSources(view, places, budget * SOURCE_SHARE);
    const further = furtherPlaces(view, places, shown, budget - Buffer.byteLength(title + source) - 40);
    return {
        ok: true, mode: "flow", query: text, symbols: describe(shown), score: places[0].score, confident: true,
        text: `${title}\n${source}${further ? `\n\nFurther places, best first:\n${further}` : ""}\n`,
    };
}
