/**
 * `plexer explore`: one call that answers "how does X work", "how does X reach Y", or "what is X".
 *
 * A question gets the source of the best matches in call order, then one line for each further place worth a look.
 * Symbol names get their definition with callers and callees, or the call path that joins them.
 */
import { resolve } from "node:path";
import { loadGraphCached } from "../context/graph-store.js";
import { assertPrefixIndexed } from "../context/scopes.js";
import { describeSymbol } from "./about.js";
import { isFileLikeNode, tryRealpath } from "../util/fs.js";
import { isArtifactNode, qualifiedName } from "../util/graph-types.js";
import { contextDirFor, isTestPath, normalizePathPrefix, pathUnderPrefix } from "../util/paths.js";
import { fileReader, normalizeRelFile, parseNodeSpan, parseSpanSpec } from "../util/spans.js";
import { truncateUtf8Bytes } from "../util/truncate.js";
import { rank, relationWeight } from "../ask/rank.js";
import { LOOKUP_WORDS, MAX_QUESTION, NO_GOOD_MATCH, correctionNote, relevance } from "../ask/relevance.js";
import { CONTAINER_KINDS, codeNames, searchWords, startWithComment } from "../ask/words.js";

export const DEFAULT_EXPLORE_BUDGET_BYTES = 8000;
const MAX_PATH_HOPS = 10;
const MAX_SHARED_CALLER_HOPS = 4;
const MAX_PATH_VISITS = 20_000;
/** Lines an excerpt may have, tried from the longest: in an answer to a question, and for a symbol on a call path. */
const ANSWER_SIZES = [40, 16, 6],
    PATH_SIZES = [60, 40, 26, 16, 9];
/** On a path the calls matter most, so longer bodies are cut to them. */
const WHOLE_ON_PATH = 26;
/** So many good places that do not fit end the search for source. */
const MAX_MISSES = 3;
/** Of the budget, this share goes to source and the rest to the list of further places. */
const SOURCE_SHARE = 0.5;
/** A hint is cheap: a list of places, and source only when the question names a symbol. */
const HINT_BYTES = 2000,
    HINT_BYTES_WITH_SOURCE = 4000;
const MAX_SIGNATURE = 60;
/** Longer lines are cut: they hold data. */
const MAX_LINE = 300;
const MAX_TITLE = 120,
    MAX_SECTIONS = 2;
/** Lines shown of the code that is outside every function and class of a file. */
const MAX_TOP_LEVEL_LINES = 8;
/** Overrides of one method look alike, so the list names the others. */
const MAX_SAME_NAME = 2;
const WEAK_ANSWER_BYTES = 900;
const NO_INDEX = "No index here. Run `plexer build` first.";
const isTestish = (node) =>
    isTestPath(node.path) || /(?:^|\/)examples?\//.test(node.path) || /(?:^|_)mocks?\./i.test(node.path);
const isSymbol = (node) => Boolean(node?.path && node.span && !isFileLikeNode(node) && !isArtifactNode(node));
const isWholeFile = (node) => node.id === node.path;
const labelOf = (node) => (isWholeFile(node) ? "top level" : qualifiedName(node) || node.name);
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const pointerOf = (node) => `${node.path}:${node.span}`;

/** Symbols the question names outright, in the order it names them. */
function namedSymbols(graph, query, within) {
    const words = query
        .split(/[\s,;"'`()?]+/)
        .map((w) => w.replace(/^[.:]+|[.:!]+$/g, ""))
        .filter(Boolean);
    const code = codeNames(query),
        content = words.filter((w) => code.has(w) || !LOOKUP_WORDS.has(w.toLowerCase()));
    const found = [];
    const leftover = [];
    for (const word of content) {
        const colon = word.lastIndexOf(":");
        const file = colon > 0 ? word.slice(0, colon) : null;
        const name = colon > 0 ? word.slice(colon + 1) : word;
        const bare = name.split(/[.#]|::/).pop();
        const looksLikeCode = file || code.has(bare) || /[.#]|::/.test(word);
        const matches = (looksLikeCode || content.length === 1 ? graph.nodes : []).filter(
            (n) =>
                isSymbol(n) &&
                (!within || pathUnderPrefix(n.path, within)) &&
                (n.name === name || (n.name === bare && qualifiedName(n).endsWith(name))) &&
                (!file || n.path === file || n.path.endsWith(`/${file}`)),
        );
        const production = matches.filter((n) => !isTestish(n));
        const nodes = production.length ? production : matches;
        if (nodes.length) found.push({ word, nodes: nodes.slice(0, 8) });
        else leftover.push(word);
    }
    return { found, leftover };
}

/** The file with this path, or the only one that ends with it. */
function fileNode(graph, idx, path) {
    const clean = normalizeRelFile(path),
        exact = idx.nodeById.get(clean);
    if (exact) return exact;
    const [match, ...others] = [...graph._nodesByPath.keys()].filter((known) => known.endsWith(`/${clean}`));
    return match && !others.length ? idx.nodeById.get(match) : null;
}

/** Class endpoints stand for their methods too, because calls attach to the method. */
function withMembers(graph, nodes) {
    const membersOf = (owner) =>
        graph._nodesByPath.get(owner.path).filter((node) => node !== owner && isSymbol(node) && contains(owner, node));
    return [...nodes, ...nodes.filter(({ kind }) => CONTAINER_KINDS.has(kind)).flatMap(membersOf)];
}

/**
 * Follows calls breadth first from `starts`: to callees by "target", to callers by "source". Stops at the first goal.
 * @returns {Map<string, string | null>} Each symbol reached, nearest first, with the one it was reached from.
 */
function followCalls(idx, starts, end, maxHops, goals = new Set()) {
    const edgesOf = end === "target" ? idx.outEdges : idx.inEdges;
    const cameFrom = new Map(starts.map((node) => [node.id, null])),
        hops = new Map(starts.map((node) => [node.id, 0]));
    for (const [id, hop] of hops) {
        if (goals.has(id) || hops.size > MAX_PATH_VISITS) break;
        if (hop === maxHops) continue;
        for (const edge of edgesOf.get(id) ?? []) {
            const node = idx.nodeById.get(edge[end]);
            if (
                cameFrom.has(edge[end]) ||
                relationWeight(edge) === 0 ||
                !isSymbol(node) ||
                (isTestish(node) && !goals.has(node.id))
            )
                continue;
            cameFrom.set(node.id, id);
            hops.set(node.id, hop + 1);
        }
    }
    return cameFrom;
}

/** The symbols from `id` back to where the walk started. */
function trail(idx, cameFrom, id) {
    const nodes = [];
    for (let at = id; at != null; at = cameFrom.get(at)) nodes.push(idx.nodeById.get(at));
    return nodes;
}

function shortestCallPath(idx, starts, ends) {
    const goals = new Set(ends.map((node) => node.id)),
        cameFrom = followCalls(idx, starts, "target", MAX_PATH_HOPS, goals);
    const reached = [...cameFrom.keys()].find((id) => goals.has(id));
    return reached === undefined ? null : trail(idx, cameFrom, reached).reverse();
}

/** Two symbols often never call each other but run under the same caller. */
function pathsFromSharedCaller(idx, first, second) {
    const left = followCalls(idx, first, "source", MAX_SHARED_CALLER_HOPS),
        right = followCalls(idx, second, "source", MAX_SHARED_CALLER_HOPS);
    const pairs = [...left.keys()]
        .filter((id) => right.has(id))
        .map((id) => [trail(idx, left, id), trail(idx, right, id)]);
    const length = ([a, b]) => a.length + b.length;
    return pairs.reduce((best, pair) => (best && length(best) <= length(pair) ? best : pair), null);
}

function resolvePath(graph, idx, named) {
    const steps = [],
        notes = [];
    for (let i = 0; i + 1 < named.length; i++) {
        const from = withMembers(graph, named[i].nodes),
            to = withMembers(graph, named[i + 1].nodes);
        const forward = shortestCallPath(idx, from, to);
        const path = forward ?? shortestCallPath(idx, to, from);
        if (path) {
            steps.push({ path, reversed: !forward });
            continue;
        }
        const shared = pathsFromSharedCaller(idx, from, to);
        if (shared) {
            steps.push(...shared.map((branch) => ({ path: branch })));
            notes.push(
                `${named[i].word} and ${named[i + 1].word} do not call each other. Both run under ${labelOf(shared[0][0])}.`,
            );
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
    const calleesOf = (id) =>
        (idx.outEdges.get(id) ?? [])
            .filter((e) => members.has(e.target) && e.target !== id && relationWeight(e) > 0)
            .sort((a, b) => (a.sites?.[0] ?? a.line ?? 0) - (b.sites?.[0] ?? b.line ?? 0));
    const called = new Set(flow.flatMap((n) => calleesOf(n.id).map((e) => e.target)));
    const rows = [],
        placed = new Set();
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

/** How much a line says about the question, going by the part that would be printed. */
const valueOf = (line, rarity) =>
    [...new Set(searchWords(clip(line, MAX_LINE)))].reduce((sum, word) => sum + (rarity.get(word) ?? 0), 0);

/**
 * A whole body when it is short. Otherwise the signature and the most telling lines: `keyLines`, those that mention the
 * question, and those that branch, wait or return.
 * @param {{ maxLines: number, wholeUpTo?: number, keyLines?: number[], rarity?: Map<string, number> }} view
 */
function excerpt(lines, node, { maxLines, wholeUpTo = maxLines, keyLines = [], rarity = new Map() }) {
    const span = parseNodeSpan(node);
    if (!span || span.start > lines.length) return null;
    const end = Math.min(span.end, lines.length);
    const total = end - span.start + 1;
    const keep = new Map();
    const want = (line, value) => {
        if (line >= span.start && line <= end) keep.set(line, Math.max(value, keep.get(line) ?? 0));
    };
    if (total <= Math.min(wholeUpTo, maxLines)) for (let l = span.start; l <= end; l++) want(l, 1);
    else {
        want(span.start, 100);
        for (const line of keyLines) {
            want(line, 50);
            want(line - 1, 20);
            want(line + 1, 20);
        }
        for (let l = span.start; l <= end; l++) {
            const matched = valueOf(lines[l - 1], rarity);
            const isBranch = /\b(?:if|elif|switch|case|match|raise|throw|await|yield|return\s+\S)/.test(lines[l - 1]);
            if (matched || isBranch) want(l, matched + (isBranch ? 1 : 0));
        }
    }
    return printLines(lines, best(keep, maxLines), span.start, end);
}

/** The line numbers with the highest values, in file order. */
const best = (values, count) =>
    [...values]
        .sort((a, b) => b[1] - a[1] || a[0] - b[0])
        .slice(0, count)
        .map(([line]) => line)
        .sort((a, b) => a - b);

function printLines(lines, kept, start, end) {
    const out = [],
        print = (line) => out.push(`${line}: ${clip(lines[line - 1], MAX_LINE)}`);
    let previous = start - 1,
        complete = kept.every((line) => lines[line - 1].length <= MAX_LINE);
    for (const line of [...kept, end + 1]) {
        if (line === previous + 2 && line <= end) print(line - 1);
        else if (line > previous + 1) {
            out.push("…");
            complete = false;
        }
        if (line <= end) print(line);
        previous = line;
    }
    return { text: out.join("\n"), complete, lines: kept };
}

/**
 * @returns {(path: string) => Map<number, number>} The lines outside every function and class that mention the
 * question, with their value.
 */
function topLevelFinder(graph, read, rarity) {
    const known = new Map();
    return (path) => {
        if (known.has(path)) return known.get(path);
        const lines = read(path) ?? [],
            inside = new Set(),
            found = new Map();
        for (const node of graph._nodesByPath.get(path) ?? []) {
            const span = isSymbol(node) ? parseNodeSpan(node) : null;
            if (span) for (let line = startWithComment(span, lines); line <= span.end; line++) inside.add(line);
        }
        lines.forEach((text, i) => {
            const value = inside.has(i + 1) ? 0 : valueOf(text, rarity);
            if (value) found.set(i + 1, value);
        });
        known.set(path, found);
        return found;
    };
}

const blockOf = (node, cut, note = "") =>
    `${pointerOf(node)}  ${labelOf(node)}${note}${cut.complete ? "" : "  (excerpt)"}\n\`\`\`\n${cut.text}\n\`\`\``;

/**
 * The longest excerpt of a symbol whose block fits.
 * @param {(maxLines: number) => object | null} cutTo
 * @param {number[]} sizes Longest first. The last one may take all the bytes `left`, the others only their `share`.
 */
function fitBlock(node, cutTo, sizes, left, share = left) {
    for (const maxLines of sizes) {
        const cut = cutTo(maxLines);
        const bytes = cut ? Buffer.byteLength(blockOf(node, cut)) + 2 : Infinity;
        if (bytes <= (maxLines === sizes.at(-1) ? left : Math.min(share, left))) return { cut, bytes };
    }
    return null;
}

/** Source of every symbol on a path. Each gets a share of what is left, and the first three a larger one. */
function pathSources(root, idx, rows, budget) {
    const read = fileReader(root),
        onPath = new Set(rows.map(({ node }) => node.id));
    const shown = [],
        omitted = [],
        printed = new Set();
    let left = budget;
    for (const [i, { node }] of rows.entries()) {
        const lines = read(node.path),
            span = parseNodeSpan(node),
            lineIds = [];
        for (let line = span.start; line <= span.end; line++) lineIds.push(`${node.path}:${line}`);
        if (lineIds.every((id) => printed.has(id))) continue;
        const keyLines = (idx.outEdges.get(node.id) ?? [])
            .filter((edge) => onPath.has(edge.target))
            .flatMap((edge) => edge.sites?.slice(0, 2) ?? []);
        const share = Math.floor((left / (rows.length - i)) * (i < 3 ? 1.5 : 1.15));
        const fit =
            lines &&
            fitBlock(
                node,
                (maxLines) => excerpt(lines, node, { maxLines, wholeUpTo: WHOLE_ON_PATH, keyLines }),
                PATH_SIZES,
                left,
                share,
            );
        if (!fit) {
            omitted.push(node);
            continue;
        }
        shown.push({ node, block: blockOf(node, fit.cut) });
        for (const line of fit.cut.lines) printed.add(`${node.path}:${line}`);
        left -= fit.bytes;
    }
    return { shown, omitted };
}

function describePath(idx, steps) {
    const rows = [];
    for (const { path } of steps) {
        path.forEach((node, i) => {
            const from = path[i - 1];
            const edge =
                from && (idx.outEdges.get(from.id) ?? []).find((e) => e.target === node.id && relationWeight(e) > 0);
            if (!rows.some((r) => r.node.id === node.id))
                rows.push({ node, depth: i, via: edge ? { edge, from: from.id } : null });
        });
    }
    return rows;
}

function assemble({ root, idx, title, heading, rows, notes, budget }) {
    const map = renderMap(idx, rows);
    const head = [title, ...notes, "", heading, ...map].join("\n");
    const reserve = Buffer.byteLength(head) + 180;
    const { shown, omitted } = pathSources(root, idx, rows, Math.max(600, budget - reserve));
    const join = () => {
        const skipped = omitted.length
            ? `\n\nSource left out to fit ${budget} bytes: ${omitted.map(labelOf).join(", ")}. Use \`plexer read <file:symbol>\` or --budget.`
            : "";
        return `${head}\n\n${shown.map((s) => s.block).join("\n\n")}${skipped}\n`;
    };
    let out = join();
    while (Buffer.byteLength(out) > budget && shown.length > 1) {
        omitted.unshift(shown.pop().node);
        out = join();
    }
    return truncateUtf8Bytes(out, budget, "…\n");
}

const contains = (outer, inner) =>
    !isWholeFile(outer) &&
    outer.path === inner.path &&
    parseNodeSpan(outer).start <= parseNodeSpan(inner).start &&
    parseNodeSpan(outer).end >= parseNodeSpan(inner).end;

/** Source of the best places that fit, callers before callees. `view` holds what one question needs. */
function bestSources({ idx, read, rarity, topLevel }, places, budget) {
    const cuts = new Map();
    let left = budget,
        misses = 0;
    for (const { node } of places) {
        const chosen = [...cuts.keys()],
            lines = read(node.path);
        if (
            !lines ||
            chosen.some((seen) => contains(seen, node)) ||
            chosen.filter((seen) => seen.name === node.name).length >= MAX_SAME_NAME
        )
            continue;
        if (isWholeFile(node) && !topLevel(node.path).size) continue;
        const cutTo = (maxLines) =>
            isWholeFile(node)
                ? printLines(lines, best(topLevel(node.path), Math.min(maxLines, MAX_TOP_LEVEL_LINES)), 1, lines.length)
                : excerpt(lines, node, { maxLines, rarity });
        const fit = fitBlock(node, cutTo, ANSWER_SIZES, left);
        if (fit) {
            cuts.set(node, fit.cut);
            left -= fit.bytes;
        } else if (++misses === MAX_MISSES) break;
    }
    const rows = arrangeFlow(idx, [...cuts.keys()]);
    const blocks = rows.map(({ node, via }) =>
        blockOf(
            node,
            cuts.get(node),
            siteOf(via) ? `  ← ${labelOf(idx.nodeById.get(via.from))}, line ${siteOf(via)}` : "",
        ),
    );
    return { shown: rows.map((row) => row.node), source: blocks.join("\n\n") };
}

/** `Owner.name(parameters)` without modifiers, on one line. */
function oneLine(node) {
    const signature = (node.signature ?? "").replace(/\s+/g, " "),
        at = signature.indexOf(node.name);
    const text = labelOf(node) + (at < 0 ? "" : signature.slice(at + node.name.length));
    return clip(text, MAX_SIGNATURE);
}

/** One line per place, grouped by file. A file that only its path describes gets no line. */
function furtherPlaces({ read, topLevel }, places, shown, budget) {
    const byFile = new Map();
    let used = 0;
    for (const { node } of places) {
        if (shown.some((seen) => seen === node || contains(seen, node))) continue;
        const [at] = isWholeFile(node) ? best(topLevel(node.path), 1) : [],
            isKnown = byFile.has(node.path);
        if (isWholeFile(node) && !at && (isKnown || shown.some((seen) => seen.path === node.path))) continue;
        const line = !isWholeFile(node)
            ? `  ${node.span.replaceAll("L", "")}  ${oneLine(node)}`
            : at
              ? `  ${at}  ${clip(read(node.path)[at - 1].trim(), MAX_SIGNATURE)}`
              : "";
        const bytes = (line && Buffer.byteLength(line) + 1) + (isKnown ? 0 : Buffer.byteLength(node.path) + 1);
        if (used + bytes > budget) break;
        used += bytes;
        if (!isKnown) byFile.set(node.path, []);
        if (line) byFile.get(node.path).push(line);
    }
    return [...byFile].map(([path, lines]) => [path, ...lines].join("\n")).join("\n");
}

const describe = (nodes) =>
    nodes.map((node) => ({ name: labelOf(node), kind: node.kind, file: node.path, span: node.span }));

/** One symbol, file or line range: its source with callers and callees. */
const answerSymbol = (context, nodes, range) => ({
    mode: "symbol",
    symbols: describe(nodes),
    text: describeSymbol(context, nodes, range),
});

/** Several symbols: the calls that join them. */
function answerPath({ root, graph, idx, budget, title }, named) {
    const { steps, notes } = resolvePath(graph, idx, named),
        rows = describePath(idx, steps);
    const heading = steps.some(({ path }) => path.length > 1) ? "Call path:" : "Symbols:";
    return {
        mode: "path",
        symbols: describe(rows.map(({ node }) => node)),
        text: assemble({ root, idx, title, heading, rows, notes, budget }),
    };
}

function documentLine(ranking) {
    const sections = ranking.sections.slice(0, MAX_SECTIONS);
    if (!relevance(ranking, sections).isRelevant) return "";
    return `In the documentation: ${sections.map(({ node }) => `${pointerOf(node)} "${clip(node.name, MAX_SIGNATURE)}"`).join(", ")}`;
}

/** A question: source of the best places, then a list of further ones. Only a short list when nothing matches well. */
function answerQuestion({ root, graph, idx, budget, title, isHint }, ranking) {
    const places = ranking.ranked.filter(({ node }) => isSymbol(node) || (isWholeFile(node) && !isArtifactNode(node)));
    const documents = isHint ? "" : documentLine(ranking);
    if (!places.length)
        return documents
            ? {
                  mode: "flow",
                  symbols: [],
                  score: ranking.sections[0].score,
                  confident: false,
                  text: `${title}\n\n${documents}\n`,
              }
            : null;
    const { rarity } = ranking,
        read = fileReader(root),
        view = { idx, read, rarity, topLevel: topLevelFinder(graph, read, rarity) };
    const head = [title, correctionNote(ranking), documents].filter(Boolean).join("\n"),
        score = places[0].score;
    const { isRelevant, isClear } = relevance(ranking, places);
    if (isHint && !isClear) return null;
    if (!isRelevant) {
        return {
            mode: "flow",
            symbols: [],
            score,
            confident: false,
            text: `${head}\n\n${NO_GOOD_MATCH}\n${furtherPlaces(view, places, [], WEAK_ANSWER_BYTES - 200)}\n`,
        };
    }
    const { shown, source } =
        isHint && !ranking.named.length ? { shown: [], source: "" } : bestSources(view, places, budget * SOURCE_SHARE);
    const total = isHint && !shown.length ? HINT_BYTES : budget;
    const list = furtherPlaces(view, places, shown, total - Buffer.byteLength(head + source) - 40);
    const text = [head, source, list && `${shown.length ? "Further places" : "Places"}, best first:\n${list}`]
        .filter(Boolean)
        .join("\n\n");
    return { mode: "flow", symbols: describe(shown), score, confident: isHint || shown.length > 0, text: `${text}\n` };
}

/**
 * @param {string} dir Repository root.
 * @param {string} query A question, one symbol, or several symbols to connect.
 * @param {{ budgetBytes?: number, contextDir?: string, in?: string | string[], isHint?: boolean }} [opts] `in` keeps to
 * these paths. A hint goes to someone who did not ask Plexer.
 *   It is short, and empty unless the question is clearly about this code.
 * @returns {{ ok: boolean, mode: "symbol" | "path" | "flow" | "empty", query: string, symbols: object[], score: number,
 * confident: boolean, text: string }}
 *   `confident` means that the text has source that matches the question.
 */
export function explore(dir, query, opts = {}) {
    const question = String(query ?? "").trim(),
        asked = clip(question.replace(/\s+/g, " "), MAX_TITLE);
    const answer = (found) => ({ ok: true, query: question, score: 1, confident: true, ...found });
    const empty = (message) => ({
        ok: false,
        mode: "empty",
        query: question,
        symbols: [],
        score: 0,
        confident: false,
        text: `${message}\n`,
    });
    const outDir = contextDirFor(resolve(dir), opts.contextDir),
        graph = loadGraphCached(outDir);
    if (!graph?.nodes?.length) return empty(NO_INDEX);
    if (opts.isHint && /^[a-z]+$/.test(question)) return empty("One plain word is a reply, not a question.");
    if (!question)
        return empty('Pass a question or symbol names, for example: plexer explore "how does login refresh tokens".');

    const isHint = Boolean(opts.isHint),
        idx = { nodeById: graph._byId, inEdges: graph._inEdges, outEdges: graph._outEdges },
        context = {
            root: tryRealpath(resolve(dir)) ?? resolve(dir),
            contextDir: outDir,
            graph,
            idx,
            isHint,
            budget: opts.budgetBytes ?? (isHint ? HINT_BYTES_WITH_SOURCE : DEFAULT_EXPLORE_BUDGET_BYTES),
            title: `# explore: ${asked}`,
        };
    const within = opts.in?.length ? normalizePathPrefix(opts.in) : undefined;
    if (within) assertPrefixIndexed(graph, within);
    const { found, leftover } = namedSymbols(graph, question.slice(0, MAX_QUESTION), within);
    const span = !found.length && leftover.length === 1 ? parseSpanSpec(leftover[0]) : null,
        file = span && fileNode(graph, idx, span.file);
    if (file) return answer(answerSymbol(context, [file], span.hasExplicitRange ? span : null));
    if (found.length === 1 && !leftover.length) return answer(answerSymbol(context, found[0].nodes));
    if (found.length > 1 && leftover.length <= 1) return answer(answerPath(context, found));

    const ranking = rank(outDir, question, { nodeOf: (id) => idx.nodeById.get(id), idx, within });
    if (!ranking) return empty(NO_INDEX);
    const places = answerQuestion(context, ranking);
    return places
        ? answer(places)
        : empty(`Nothing in the index matches "${asked}". Try a symbol name, or \`plexer grep\` for literal text.`);
}
