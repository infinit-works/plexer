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
import {
    ABOUT_EXAMPLES,
    ABOUT_TESTS,
    EXAMPLE_OR_BENCH_PATH,
    TEST_SYMBOL_NAME,
    rank,
    relationWeight,
} from "../ask/rank.js";
import { LOOKUP_WORDS, MAX_QUESTION, NO_GOOD_MATCH, correctionNote, relevance } from "../ask/relevance.js";
import { CONTAINER_KINDS, codeNames, searchWords, startWithComment } from "../ask/words.js";

export const DEFAULT_EXPLORE_BUDGET_BYTES = 8000;
const MAX_PATH_HOPS = 10;
const MAX_SHARED_CALLER_HOPS = 4;
const MAX_PATH_VISITS = 20_000;
/** Lines an excerpt may have, tried from the longest: in an answer to a question, and for a symbol on a call path. */
const ANSWER_SIZES = [72, 62, 54, 48, 42, 38, 34, 30, 26, 22, 16, 10],
    PATH_SIZES = [60, 40, 26, 16, 9];
/** On a path the calls matter most, so longer bodies are cut to them. */
const WHOLE_ON_PATH = 26;
/** So many good places that do not fit end the search for source. */
const MAX_MISSES = 4;
/** Share of available budget for the compact top-ranked index and for inline source blocks. */
const TOP_MAP_SHARE = 0.064,
    MAX_TOP_MAP_BYTES = 500,
    SOURCE_SHARE = 0.66;
/** A hint is cheap: a list of places, and source only when the question names a symbol. */
const HINT_BYTES = 2000,
    HINT_BYTES_WITH_SOURCE = 4000;
const MAX_SIGNATURE = 40;
/** Longer lines are cut: they hold data. */
const MAX_LINE = 300;
const MAX_TITLE = 120,
    MAX_SECTIONS = 2;
/** Lines shown of the code that is outside every function and class of a file. */
const MAX_TOP_LEVEL_LINES = 8;
/** Overrides of one method look alike, so the list names the others. */
const MAX_SAME_NAME = 2;
const NO_INDEX = "No index here. Run `plexer build` first.";
const FLOW_QUERY = /\b(?:how|flow|trace|path|reach(?:es)?|pipeline|works?)\b/i;
const COMMENT_OR_BLANK = /^\s*(?:$|\/\/|\/\*|\*\/|\*|#(?!\[)|--|"""|''')/;
const TRIVIAL_LINE = /^\s*(?:[{}()[\];,]+|end|pass|\.\.\.)\s*$/;
const BRANCH_LINE = /\b(?:if|else|elif|for|while|switch|case|match|try|catch|except|raise|throw|await|yield|return\b)/;
const isTestish = (node) =>
    isTestPath(node.path) ||
    EXAMPLE_OR_BENCH_PATH.test(node.path) ||
    TEST_SYMBOL_NAME.test(node.name ?? "") ||
    /(?:^|_)mocks?\./i.test(node.path);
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

/**
 * Orders chosen source blocks best-first while hoisting a compact, comparable-score production caller right before its
 * callee when relevant, and preserving call-site annotations among all shown blocks.
 */
function arrangeSources(idx, flow, scoreOf, namedSet, isFlowQuery, wrapperIds) {
    const members = new Set(flow.map((n) => n.id));
    const inFlowCallers = new Map();
    for (const node of flow) {
        const callers = (idx.inEdges.get(node.id) ?? [])
            .filter((e) => members.has(e.source) && e.source !== node.id && relationWeight(e) > 0)
            .sort((a, b) => scoreOf(b.source) - scoreOf(a.source));
        if (callers.length) inFlowCallers.set(node.id, callers);
    }
    const canHoist = (caller, callee) => {
        if (isTestish(caller) || wrapperIds.has(caller.id)) return false;
        if (namedSet.has(callee.name) && !namedSet.has(caller.name)) return false;
        const cSpan = parseNodeSpan(caller);
        const cLines = cSpan ? cSpan.end - cSpan.start + 1 : Infinity;
        if (cLines > 35) return false;
        const ratio = scoreOf(caller.id) / Math.max(1e-9, scoreOf(callee.id));
        return isFlowQuery ? ratio >= 0.65 : ratio >= 0.85;
    };
    const rows = [],
        placed = new Set();
    const emit = (node) => {
        if (placed.has(node.id)) return;
        placed.add(node.id);
        const bestCaller = (inFlowCallers.get(node.id) ?? []).find((e) => !isTestish(idx.nodeById.get(e.source)));
        const via = bestCaller ? { edge: bestCaller, from: bestCaller.source } : null;
        rows.push({ node, depth: via ? 1 : 0, via });
    };
    const placeWithEligibleCallers = (node, chain = new Set()) => {
        if (placed.has(node.id) || chain.has(node.id)) return;
        chain.add(node.id);
        const callerEdge = (inFlowCallers.get(node.id) ?? []).find((e) => {
            const caller = idx.nodeById.get(e.source);
            return caller && !placed.has(caller.id) && !chain.has(caller.id) && canHoist(caller, node);
        });
        if (callerEdge) placeWithEligibleCallers(idx.nodeById.get(callerEdge.source), chain);
        emit(node);
    };
    for (const node of flow) placeWithEligibleCallers(node);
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

/** Lines of a multi-line declaration header starting at `start`, up to the closing signature delimiter. */
function signatureEnd(lines, start, end, limit) {
    let depth = 0,
        sawOpen = false;
    const cap = Math.min(end, start + limit - 1);
    for (let l = start; l <= cap; l++) {
        const text = lines[l - 1];
        for (const ch of text) {
            if (ch === "(") {
                depth++;
                sawOpen = true;
            } else if (ch === ")" && depth > 0) depth--;
        }
        if (sawOpen && depth === 0) return l;
        if (!sawOpen && /[{:;]\s*$/.test(text)) return l;
    }
    return start;
}

/**
 * A whole body when it is short. Otherwise the signature, matched regions with neighboring context, branches, and
 * remaining executable code lines up to `maxLines`.
 * @param {{ maxLines: number, wholeUpTo?: number, keyLines?: number[], rarity?: Map<string, number> }} view
 */
function excerpt(lines, node, { maxLines, wholeUpTo = maxLines, keyLines = [], rarity = new Map() }) {
    const span = parseNodeSpan(node);
    if (!span || span.start > lines.length) return null;
    const end = Math.min(span.end, lines.length);
    const total = end - span.start + 1;
    const keep = new Map();
    const want = (line, value, allowTrivial = false) => {
        if (line < span.start || line > end) return;
        if (!allowTrivial && (!lines[line - 1].trim() || TRIVIAL_LINE.test(lines[line - 1]))) return;
        keep.set(line, Math.max(value, keep.get(line) ?? 0));
    };
    if (total <= Math.min(wholeUpTo, maxLines)) {
        for (let l = span.start; l <= end; l++) want(l, 1, true);
    } else {
        const sigEnd = signatureEnd(lines, span.start, end, Math.min(8, Math.max(2, Math.floor(maxLines / 3))));
        want(span.start, 100, true);
        for (let l = span.start + 1; l <= sigEnd; l++) want(l, 80);
        for (const line of keyLines) {
            want(line, 50);
            want(line - 1, 20);
            want(line + 1, 20);
        }
        let inDocstring = false;
        const isCommentLine = new Set();
        for (let l = span.start; l <= end; l++) {
            const raw = lines[l - 1];
            const tripleCount = (raw.match(/"""|'''/g) ?? []).length;
            const commentish = inDocstring || COMMENT_OR_BLANK.test(raw);
            if (tripleCount % 2 === 1) inDocstring = !inDocstring;
            if (commentish) isCommentLine.add(l);
            const matched = valueOf(raw, rarity);
            if (matched) {
                want(l, 15 + matched);
                want(l - 1, 6 + matched * 0.4);
                want(l + 1, 6 + matched * 0.4);
                want(l + 2, 3 + matched * 0.2);
            }
            if (!commentish && BRANCH_LINE.test(raw)) want(l, 4);
        }
        // Fill remaining line capacity with contiguous executable code before pure doc/comment filler.
        for (let l = span.start; l <= end; l++) {
            if (keep.has(l)) continue;
            const raw = lines[l - 1];
            if (TRIVIAL_LINE.test(raw)) continue;
            if (isCommentLine.has(l)) {
                if (raw.trim()) want(l, 0.3);
                continue;
            }
            const near = keep.has(l - 1) || keep.has(l + 1) ? 1 : 0;
            const posBonus = 0.5 * (1 - (l - span.start) / total);
            want(l, 1.5 + near + posBonus);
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

/** Non-comment, non-blank code lines inside a symbol span. */
function bodyCodeLines(lines, span) {
    const end = Math.min(span.end, lines.length),
        code = [];
    let inDocstring = false;
    for (let l = span.start; l <= end; l++) {
        const raw = lines[l - 1];
        const tripleCount = (raw.match(/"""|'''/g) ?? []).length;
        const commentish = inDocstring || COMMENT_OR_BLANK.test(raw);
        if (tripleCount % 2 === 1) inDocstring = !inDocstring;
        if (!commentish && !TRIVIAL_LINE.test(raw)) code.push(raw);
    }
    return code;
}

const CALL_RELATIONS = new Set(["calls", "interface_dispatch"]);
const TRIVIAL_ACCESSOR_RE =
    /^(?:return\s+)?(?:(?:this|self|[a-z]\w*)(?:\.[A-Za-z_]\w*)+\s*(?:=\s*[^;{}]+)?[;\s]*(?:(?:return\s+)?(?:this|self|[a-z]\w*);?)?|pass|\.\.\.|raise\s+NotImplementedError.*)$/;

/**
 * True when a symbol is a trivial pass-through wrapper, re-export, or boilerplate getter/setter that should be
 * deferred behind substantive implementations when source budget is tight.
 */
function inspectWrapper(idx, lines, node, namedSet) {
    if (isWholeFile(node) || namedSet.has(node.name)) return { isWrapper: false, delegate: null };
    const span = parseNodeSpan(node);
    if (!span || !lines) return { isWrapper: false, delegate: null };
    const code = bodyCodeLines(lines, span);
    if (code.length > 5) return { isWrapper: false, delegate: null };
    const callees = (idx.outEdges.get(node.id) ?? [])
        .filter((e) => e.target !== node.id && CALL_RELATIONS.has(e.relation) && !e.typeOnly && !e.broken)
        .map((e) => idx.nodeById.get(e.target))
        .filter((target) => isSymbol(target) && !isTestish(target));
    const uniqueCallees = [...new Map(callees.map((n) => [n.id, n])).values()];
    if (uniqueCallees.length === 1 && code.length <= 4) {
        const target = uniqueCallees[0],
            tSpan = parseNodeSpan(target);
        const ownLines = span.end - span.start + 1;
        const targetLines = tSpan ? tSpan.end - tSpan.start + 1 : 0;
        if (targetLines > ownLines || code.length <= 3) return { isWrapper: true, delegate: target };
    }
    if (code.length <= 3) {
        const body = code.slice(1).join(" ").trim();
        if (!body || TRIVIAL_ACCESSOR_RE.test(body)) return { isWrapper: true, delegate: null };
    }
    return { isWrapper: false, delegate: null };
}

/** True when `seen`'s already-printed cut already covers most of `node`'s lines. */
function alreadyCovered(seen, cut, node) {
    if (!contains(seen, node)) return false;
    if (cut.complete) return true;
    const span = parseNodeSpan(node);
    if (!span) return true;
    const total = Math.max(1, span.end - span.start + 1);
    const covered = cut.lines.filter((line) => line >= span.start && line <= span.end).length;
    return covered / total >= 0.5;
}

/** True when `node` is a huge container (`class`, `impl`, `module`, ...) that wraps indexed member symbols. */
function isLargeContainer(graph, node) {
    if (!CONTAINER_KINDS.has(node.kind)) return false;
    const span = parseNodeSpan(node);
    if (!span || span.end - span.start + 1 <= 100) return false;
    const siblings = graph._nodesByPath.get(node.path) ?? [];
    return siblings.some(
        (other) => other !== node && isSymbol(other) && !CONTAINER_KINDS.has(other.kind) && contains(node, other),
    );
}

/** Source of the best places that fit, prioritizing substantive implementations over thin wrappers and tests. */
function bestSources(
    { graph, idx, read, rarity, topLevel, namedSet, literalNames, isFlowQuery, allowTests, allowExamples },
    places,
    budget,
) {
    const scoreOf = new Map(places.map(({ node, score }) => [node.id, score]));
    const isExplicit = (name) => namedSet.has(name) || literalNames.has(name);
    const explicitSet = new Set([...namedSet, ...literalNames]);
    const cuts = new Map(),
        deferredWrappers = [],
        deferredOther = [],
        queued = new Set(),
        wrapperIds = new Set();
    let left = budget,
        misses = 0;

    const tryAdd = (node) => {
        const lines = read(node.path);
        if (
            !lines ||
            cuts.has(node) ||
            [...cuts].some(([seen, cut]) => alreadyCovered(seen, cut, node)) ||
            (!isExplicit(node.name) &&
                [...cuts.keys()].filter((seen) => seen.name === node.name).length >= MAX_SAME_NAME)
        )
            return false;
        if (isWholeFile(node) && !topLevel(node.path).size) return false;
        const count = cuts.size;
        const share =
            count === 0
                ? Math.min(left, Math.max(1800, Math.floor(budget * 0.45)))
                : count <= 2
                  ? Math.min(left, Math.max(1650, Math.floor(budget * 0.38)))
                  : Math.min(left, Math.max(1200, Math.floor(budget * 0.28)));
        const cutTo = (maxLines) =>
            isWholeFile(node)
                ? printLines(lines, best(topLevel(node.path), Math.min(maxLines, MAX_TOP_LEVEL_LINES)), 1, lines.length)
                : excerpt(lines, node, { maxLines, rarity });
        const fit = fitBlock(node, cutTo, ANSWER_SIZES, left, share);
        if (fit) {
            cuts.set(node, fit.cut);
            left -= fit.bytes;
            return true;
        }
        misses++;
        return false;
    };

    const flushWrappersAbove = (floorScore) => {
        while (
            deferredWrappers.length &&
            deferredWrappers[0].score * 0.85 > floorScore &&
            misses < MAX_MISSES &&
            left >= 160
        ) {
            tryAdd(deferredWrappers.shift().node);
        }
    };

    // Pass 1: substantive production implementations (promoting direct callees of skipped wrappers and best methods of huge classes).
    for (const { node, score } of places) {
        if (misses >= MAX_MISSES || left < 160) break;
        flushWrappersAbove(score);
        if (misses >= MAX_MISSES || left < 160) break;
        const testish =
            (!allowTests && (isTestPath(node.path) || TEST_SYMBOL_NAME.test(node.name ?? ""))) ||
            (!allowExamples && EXAMPLE_OR_BENCH_PATH.test(node.path));
        if (testish && !isExplicit(node.name)) {
            deferredOther.push(node);
            continue;
        }
        if (isLargeContainer(graph, node)) {
            deferredOther.push(node);
            const bestMember = places.find(
                ({ node: m }) => m !== node && !CONTAINER_KINDS.has(m.kind) && contains(node, m) && !cuts.has(m),
            )?.node;
            if (bestMember && !queued.has(bestMember.id)) {
                queued.add(bestMember.id);
                tryAdd(bestMember);
            }
            continue;
        }
        const lines = read(node.path);
        const { isWrapper, delegate } = inspectWrapper(idx, lines, node, explicitSet);
        if (isWrapper) {
            wrapperIds.add(node.id);
            deferredWrappers.push({ node, score });
            if (
                delegate &&
                !cuts.has(delegate) &&
                !queued.has(delegate.id) &&
                !isLargeContainer(graph, delegate) &&
                !inspectWrapper(idx, read(delegate.path), delegate, explicitSet).isWrapper
            ) {
                queued.add(delegate.id);
                if (!scoreOf.has(delegate.id)) scoreOf.set(delegate.id, (scoreOf.get(node.id) ?? 0) * 0.95);
                tryAdd(delegate);
            }
            continue;
        }
        tryAdd(node);
    }

    // Pass 2: fill remaining budget with deferred wrappers, large containers, and test/example matches when room allows.
    misses = 0;
    for (const node of [...deferredWrappers.map((w) => w.node), ...deferredOther]) {
        if (misses >= MAX_MISSES || left < 160) break;
        tryAdd(node);
    }

    const rows = arrangeSources(idx, [...cuts.keys()], (id) => scoreOf.get(id) ?? 0, namedSet, isFlowQuery, wrapperIds);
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
function oneLine(node, maxSig = MAX_SIGNATURE, compact = false) {
    if (compact) return clip(labelOf(node), maxSig);
    const signature = (node.signature ?? "").replace(/\s+/g, " "),
        at = signature.indexOf(node.name);
    const text = labelOf(node) + (at < 0 ? "" : signature.slice(at + node.name.length));
    return clip(text, maxSig);
}

/** One line per place, grouped by file. A file that only its path describes gets no line. */
function listPlaces(
    { read, topLevel },
    places,
    skip,
    budget,
    { maxSig = MAX_SIGNATURE, maxSameName = Infinity, compact = false } = {},
) {
    const byFile = new Map(),
        listed = new Set(),
        sameName = new Map();
    let used = 0;
    for (const { node } of places) {
        if (skip.some((seen) => seen === node || contains(seen, node))) continue;
        if (!isWholeFile(node) && (sameName.get(node.name) ?? 0) >= maxSameName) continue;
        const [at] = isWholeFile(node) ? best(topLevel(node.path), 1) : [],
            isKnown = byFile.has(node.path);
        if (isWholeFile(node) && !at && (isKnown || skip.some((seen) => seen.path === node.path))) continue;
        const line = !isWholeFile(node)
            ? `  ${node.span.replaceAll("L", "")}  ${oneLine(node, maxSig, compact)}`
            : at
              ? `  ${at}  ${clip(read(node.path)[at - 1].trim(), maxSig)}`
              : "";
        const bytes = (line && Buffer.byteLength(line) + 1) + (isKnown ? 0 : Buffer.byteLength(node.path) + 1);
        if (used + bytes > budget) break;
        used += bytes;
        if (!isKnown) byFile.set(node.path, []);
        if (line) byFile.get(node.path).push(line);
        listed.add(node);
        if (!isWholeFile(node)) sameName.set(node.name, (sameName.get(node.name) ?? 0) + 1);
    }
    return {
        text: [...byFile].map(([path, lines]) => [path, ...lines].join("\n")).join("\n"),
        listed,
    };
}

function furtherPlaces(view, places, shown, budget) {
    return listPlaces(view, places, shown, budget).text;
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

/** A question: compact top-ranked map, source of the best implementations, then further places. */
function answerQuestion({ root, graph, idx, budget, title, isHint, question }, ranking) {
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
        namedSet = new Set(ranking.named),
        literalNames = new Set(question.match(/\b[A-Z][A-Za-z0-9_]{2,}\b/g) ?? []),
        view = {
            graph,
            idx,
            read,
            rarity,
            topLevel: topLevelFinder(graph, read, rarity),
            namedSet,
            literalNames,
            isFlowQuery: FLOW_QUERY.test(question),
            allowTests: ABOUT_TESTS.test(question),
            allowExamples: ABOUT_EXAMPLES.test(question),
        };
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
            text: `${head}\n\n${NO_GOOD_MATCH} Try a symbol name, or \`plexer grep\` for literal text.\n`,
        };
    }
    if (isHint && !ranking.named.length) {
        const list = furtherPlaces(view, places, [], HINT_BYTES - Buffer.byteLength(head) - 40);
        const text = [head, list && `Places, best first:\n${list}`].filter(Boolean).join("\n\n");
        return { mode: "flow", symbols: [], score, confident: true, text: `${text}\n` };
    }
    const avail = Math.max(400, budget - Buffer.byteLength(head) - 80);
    const topBudget =
        places.length > 1 && avail >= 800 ? Math.min(Math.floor(avail * TOP_MAP_SHARE), MAX_TOP_MAP_BYTES) : 0;
    const topCandidates =
        view.allowTests && view.allowExamples
            ? places
            : [
                  ...places.filter(
                      ({ node }) =>
                          (view.allowTests || !(isTestPath(node.path) || TEST_SYMBOL_NAME.test(node.name ?? ""))) &&
                          (view.allowExamples || !EXAMPLE_OR_BENCH_PATH.test(node.path)),
                  ),
                  ...places.filter(
                      ({ node }) =>
                          (!view.allowTests && (isTestPath(node.path) || TEST_SYMBOL_NAME.test(node.name ?? ""))) ||
                          (!view.allowExamples && EXAMPLE_OR_BENCH_PATH.test(node.path)),
                  ),
              ];
    const top = topBudget
        ? listPlaces(view, topCandidates, [], topBudget, {
              maxSig: MAX_SIGNATURE,
              maxSameName: MAX_SAME_NAME,
              compact: true,
          })
        : { text: "", listed: new Set() };
    const topSection = top.text ? `Top places:\n${top.text}` : "";
    const afterTop = Math.max(300, budget - Buffer.byteLength(head) - Buffer.byteLength(topSection) - 60);
    const { shown, source } = bestSources(view, places, Math.floor(afterTop * SOURCE_SHARE));
    const usedBytes =
        Buffer.byteLength(head) +
        (topSection ? Buffer.byteLength(topSection) + 2 : 0) +
        (source ? Buffer.byteLength(source) + 2 : 0);
    const skipFurther = [...shown, ...top.listed];
    const list = furtherPlaces(view, places, skipFurther, Math.max(0, budget - usedBytes - 40));
    const text = [
        head,
        topSection,
        source,
        list && `${shown.length ? "Further places" : "Places"}, best first:\n${list}`,
    ]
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
            question,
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
