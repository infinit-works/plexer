/**
 * `plexer explore`: one call that answers "how does X work", "how does X reach Y", or "what is X".
 *
 * A question gets the source of the best matches in call order, then one line for each further place worth a look.
 * Symbol names get their definition with callers and callees, or the call path that joins them.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { buildFoldedFileView } from "../ask/fold.js";
import { loadGraphCached } from "../context/graph-store.js";
import { assertPrefixIndexed } from "../context/scopes.js";
import { canonicalFileStem, linkTestsForGraph } from "../context/test-links.js";
import { detectTestRunner } from "../config/test-runner.js";
import { describeSymbol } from "./about.js";
import { isFileLikeNode, tryRealpath } from "../util/fs.js";
import { isArtifactNode, qualifiedName } from "../util/graph-types.js";
import { contextDirFor, isTestPath, normalizePathPrefix, pathUnderPrefix, toPosixPath } from "../util/paths.js";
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
import {
    LOOKUP_WORDS,
    MAX_QUESTION,
    NO_GOOD_MATCH,
    correctionNote,
    effectiveRarityWords,
    relevance,
    repoNameWords,
} from "../ask/relevance.js";
import { CONTAINER_KINDS, codeNames, searchWords, startWithComment } from "../ask/words.js";

export const DEFAULT_EXPLORE_BUDGET_BYTES = 8000;
const MAX_PATH_HOPS = 10;
const MAX_SHARED_CALLER_HOPS = 4;
const MAX_PATH_VISITS = 20_000;
/** Lines an excerpt may have, tried from the longest: in an answer to a question, and for a symbol on a call path. */
const ANSWER_SIZES = [140, 120, 104, 92, 82, 72, 64, 58, 52, 46, 42, 38, 34, 30, 26, 22, 18, 14, 10],
    PATH_SIZES = [60, 40, 26, 16, 9];
/** On a path the calls matter most, so longer bodies are cut to them. */
const WHOLE_ON_PATH = 26;
/** So many good places that do not fit end the search for source. */
const MAX_MISSES = 4;
/** Share of available budget for the compact top-ranked index and for inline source blocks. */
const TOP_MAP_SHARE = 0.072,
    MAX_TOP_MAP_BYTES = 570,
    SOURCE_SHARE = 0.7;
/** A hint stays compact: places-only when uncertain, or 1-4 focused source excerpts when high-confidence. */
const HINT_BYTES = 1650,
    HINT_BYTES_WITH_SOURCE = 3200,
    HINT_BYTES_UNNAMED_SOURCE = 3200;
const MAX_TYPES_BYTES = 380,
    MAX_TYPE_LINE = 115,
    MAX_TESTS_BYTES = 220;
const TYPE_DEF_KINDS = new Set(["type", "interface", "struct", "enum", "trait"]);
const NON_RUNNABLE_TEST_BASE_RE =
    /^(?:conftest\.py|__init__\.py|setup(?:[-_.]?tests?)?\.[cm]?[jt]sx?|(?:jest|vitest)\.setup\.[cm]?[jt]sx?|test[-_]?helpers?\.[a-z0-9]+|helpers?\.[cm]?[jt]sx?|fixtures?\.[a-z0-9]+)$/i;
const HELPER_DIR_RE = /(?:^|\/)helpers?\//i,
    NAMED_AS_TEST_RE = /(?:^test_|_test\.|[.-](?:test|spec)\.|Tests?\.)/;
const MAX_SIGNATURE = 40;
/** Longer lines are cut: they hold data. */
const MAX_LINE = 300;
const MAX_TITLE = 120,
    MAX_SECTIONS = 2;
/** Lines shown of the code that is outside every function and class of a file. */
const MAX_TOP_LEVEL_LINES = 12;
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

/** Boosts the highest-density contiguous body window inside a >50L symbol so excerpts stay readable instead of scattering 1-liners. */
function boostContiguousBodyWindow(lines, span, sigEnd, end, maxLines, isCommentLine, rarity, want) {
    const bodyBudget = Math.max(0, maxLines - (sigEnd - span.start + 1));
    if (bodyBudget <= 0) return;
    const lineScore = new Float64Array(end - span.start + 1);
    const execBody = [];
    for (let l = sigEnd + 1; l <= end; l++) {
        const raw = lines[l - 1];
        if (!raw.trim() || TRIVIAL_LINE.test(raw)) continue;
        execBody.push(l);
        const commentish = isCommentLine.has(l);
        const matched = valueOf(raw, rarity);
        let score = commentish ? 0.15 : 1.0;
        if (matched) score += commentish ? 0.8 + matched * 0.2 : 12 + matched * 2;
        if (!commentish && BRANCH_LINE.test(raw)) score += /\breturn\b/.test(raw) ? 3.5 : 2.0;
        lineScore[l - span.start] = score;
    }
    if (!execBody.length) return;
    const k = Math.min(Math.max(6, Math.floor(bodyBudget * 0.72)), execBody.length);
    let curSum = 0;
    for (let i = 0; i < k; i++) curSum += lineScore[execBody[i] - span.start];
    let bestSum = curSum;
    let bestStartIdx = 0;
    for (let i = k; i < execBody.length; i++) {
        curSum += lineScore[execBody[i] - span.start] - lineScore[execBody[i - k] - span.start];
        if (curSum > bestSum + 1e-6) {
            bestSum = curSum;
            bestStartIdx = i - k + 1;
        }
    }
    for (let i = bestStartIdx; i < bestStartIdx + k; i++) {
        const l = execBody[i];
        const own = lineScore[l - span.start];
        want(l, (isCommentLine.has(l) ? 2.5 : 22) + own * 0.5);
    }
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
        const branchScore = total > 50 && keyLines.length === 0 ? 3 : 4;
        for (let l = span.start; l <= end; l++) {
            const raw = lines[l - 1];
            const tripleCount = (raw.match(/"""|'''/g) ?? []).length;
            const commentish = inDocstring || COMMENT_OR_BLANK.test(raw);
            if (tripleCount % 2 === 1) inDocstring = !inDocstring;
            if (commentish) isCommentLine.add(l);
            const matched = valueOf(raw, rarity);
            if (matched) {
                if (commentish) {
                    want(l, 2.5 + matched * 0.35);
                } else {
                    want(l, 15 + matched);
                    want(l - 1, 6 + matched * 0.4);
                    want(l + 1, 6 + matched * 0.4);
                    want(l + 2, 3 + matched * 0.2);
                }
            }
            if (!commentish && BRANCH_LINE.test(raw)) want(l, branchScore);
        }
        if (total > 50 && keyLines.length === 0 && !CONTAINER_KINDS.has(node.kind)) {
            boostContiguousBodyWindow(lines, span, sigEnd, end, maxLines, isCommentLine, rarity, want);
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
            found = new Map(),
            directNonComment = [];
        for (const node of graph._nodesByPath.get(path) ?? []) {
            const span = isSymbol(node) ? parseNodeSpan(node) : null;
            if (span) for (let line = startWithComment(span, lines); line <= span.end; line++) inside.add(line);
        }
        lines.forEach((text, i) => {
            const lineNum = i + 1;
            const rawVal = inside.has(lineNum) ? 0 : valueOf(text, rarity);
            if (rawVal) {
                const isComment = COMMENT_OR_BLANK.test(text);
                const value = isComment ? rawVal * 0.35 : rawVal;
                found.set(lineNum, value);
                if (!isComment) directNonComment.push([lineNum, value]);
            }
        });
        const creditNeighbor = (lineNum, val) => {
            if (lineNum < 1 || lineNum > lines.length || inside.has(lineNum)) return;
            const text = lines[lineNum - 1];
            if (!text.trim() || COMMENT_OR_BLANK.test(text)) return;
            found.set(lineNum, Math.max(found.get(lineNum) ?? 0, val));
        };
        for (const [lineNum, value] of directNonComment) {
            const text = lines[lineNum - 1];
            if (/^\s+\S/.test(text)) creditNeighbor(lineNum - 1, value * 0.45);
            const codePart = text.replace(/\s*(?:\/\/|--).*$/, "").trimEnd();
            if (/[{[(=,:]$/.test(codePart)) creditNeighbor(lineNum + 1, value * 0.45);
        }
        found.hasNonComment = directNonComment.length > 0;
        known.set(path, found);
        return found;
    };
}

const blockOf = (node, cut, note = "") =>
    `${pointerOf(node)}  ${labelOf(node)}${note}${cut.folded ? "  (AST-folded)" : cut.complete ? "" : "  (excerpt)"}\n\`\`\`\n${cut.text}\n\`\`\``;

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

const CALLABLE_MEMBER_KINDS = new Set(["function", "method", "constructor", "component", "hook"]);

/** True when `node` is a large container (`class`, `impl`, `struct`, ...) wrapping >=3 callable member symbols. */
function isLargeContainer(graph, node) {
    if (!CONTAINER_KINDS.has(node.kind)) return false;
    const span = parseNodeSpan(node);
    if (!span || span.end - span.start + 1 <= 45) return false;
    const siblings = graph._nodesByPath.get(node.path) ?? [];
    let memberCount = 0;
    for (const other of siblings) {
        if (other !== node && isSymbol(other) && CALLABLE_MEMBER_KINDS.has(other.kind) && contains(node, other)) {
            if (++memberCount >= 3) return true;
        }
    }
    return false;
}

/**
 * AST-folded excerpt of a large container (`class`, `struct`, `impl`, ...) focusing on its matched member(s) while
 * folding untouched sibling methods to 1-line signatures, or rendering a folded container outline when `outlineOnly`.
 * Returns null if folding does not help or exceeds `maxBytes`.
 */
function foldedContainerCut(root, graph, node, focusMembers, maxBytes, { outlineOnly = false } = {}) {
    if (!root || !CONTAINER_KINDS.has(node.kind)) return null;
    if (!outlineOnly && !focusMembers.length) return null;
    const span = parseNodeSpan(node);
    if (!span || span.end - span.start + 1 <= 45) return null;
    const focus = outlineOnly ? [] : focusMembers.map((m) => qualifiedName(m) || m.name).filter(Boolean);
    if (!outlineOnly && !focus.length) return null;
    const view = buildFoldedFileView(root, node.path, {
        graph,
        range: [span.start, span.end],
        ...(outlineOnly ? { outlineOnly: true } : { focus }),
    });
    if (view.error || !view.foldedCount) return null;
    const rawLines = view.text.split("\n");
    const open = rawLines.findIndex((line) => /^`{3,}/.test(line));
    if (open < 0) return null;
    let close = rawLines.length - 1;
    while (close > open && !/^`{3,}\s*$/.test(rawLines[close])) close--;
    const bodyLines = rawLines.slice(open + 1, close > open ? close : rawLines.length);
    const kept = [];
    const expandedNums = [];
    let foldedInside = 0;
    for (const line of bodyLines) {
        const numbered = /^(\d+): /.exec(line);
        if (numbered) {
            const ln = Number(numbered[1]);
            if (ln >= span.start && ln <= span.end) {
                kept.push(clip(line, MAX_LINE));
                expandedNums.push(ln);
            }
            continue;
        }
        const folded = /^\s*(?:\/\/\s*)?L(\d+)-L(\d+)\b/.exec(line);
        if (folded) {
            const s = Number(folded[1]),
                e = Number(folded[2]);
            if (s >= span.start && e <= span.end) {
                kept.push(clip(line, MAX_LINE));
                foldedInside++;
            }
        }
    }
    if (!foldedInside || !expandedNums.length) return null;
    const cut = { text: kept.join("\n"), complete: false, lines: expandedNums, folded: true };
    const bytes = Buffer.byteLength(blockOf(node, cut)) + 2;
    return bytes <= maxBytes ? { cut, bytes } : null;
}

/** Source of the best places that fit, prioritizing substantive implementations over thin wrappers and tests. */
function bestSources(
    {
        root,
        graph,
        idx,
        read,
        rarity,
        topLevel,
        hasNonCommentTopLevel,
        namedSet,
        literalNames,
        isFlowQuery,
        allowTests,
        allowExamples,
    },
    places,
    budget,
    {
        maxBlocks = Infinity,
        firstShareCap = null,
        firstShareRatio = 0.45,
        secondShareRatio = 0.36,
        restShareRatio = 0.26,
        skipTestBackfill = false,
    } = {},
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

    const shareFor = (count) => {
        const raw =
            count === 0
                ? Math.min(left, firstShareCap ?? Math.max(1900, Math.floor(budget * firstShareRatio)))
                : count <= 2
                  ? Math.min(left, Math.max(1600, Math.floor(budget * secondShareRatio)))
                  : Math.min(left, Math.max(1150, Math.floor(budget * restShareRatio)));
        return Math.min(left, raw);
    };

    const tryAdd = (node) => {
        if (cuts.size >= maxBlocks) return false;
        const lines = read(node.path);
        if (
            !lines ||
            cuts.has(node) ||
            [...cuts].some(([seen, cut]) => alreadyCovered(seen, cut, node)) ||
            (!isExplicit(node.name) &&
                [...cuts.keys()].filter((seen) => seen.name === node.name).length >= MAX_SAME_NAME)
        )
            return false;
        if (isWholeFile(node) && !(hasNonCommentTopLevel ? hasNonCommentTopLevel(node.path) : topLevel(node.path).size))
            return false;
        const share = shareFor(cuts.size);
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
            cuts.size < maxBlocks &&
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
        if (cuts.size >= maxBlocks || misses >= MAX_MISSES || left < 160) break;
        flushWrappersAbove(score);
        if (cuts.size >= maxBlocks || misses >= MAX_MISSES || left < 160) break;
        const testish =
            (!allowTests && (isTestPath(node.path) || TEST_SYMBOL_NAME.test(node.name ?? ""))) ||
            (!allowExamples && EXAMPLE_OR_BENCH_PATH.test(node.path));
        if (testish && !isExplicit(node.name)) {
            deferredOther.push(node);
            continue;
        }
        if (isLargeContainer(graph, node)) {
            const rankedMembers = places
                .filter(
                    ({ node: m }) => m !== node && !CONTAINER_KINDS.has(m.kind) && contains(node, m) && !cuts.has(m),
                )
                .slice(0, 2)
                .map(({ node: m }) => m);
            const share = shareFor(cuts.size);
            const tryFold = (members) => {
                if (!members.length) return null;
                return (
                    foldedContainerCut(root, graph, node, members, share) ??
                    (members.length > 1 ? foldedContainerCut(root, graph, node, members.slice(0, 1), share) : null)
                );
            };
            let folded = null;
            let bestMember = rankedMembers[0] ?? null;
            if (rankedMembers.length > 0) {
                folded = tryFold(rankedMembers);
            } else {
                const lines = read(node.path) ?? [];
                const childNodes = (graph._nodesByPath.get(node.path) ?? []).filter(
                    (m) =>
                        m !== node && isSymbol(m) && !CONTAINER_KINDS.has(m.kind) && contains(node, m) && !cuts.has(m),
                );
                const scoredChildren = childNodes
                    .map((m) => {
                        const sp = parseNodeSpan(m);
                        if (!sp) return { m, val: 0, len: 0 };
                        const endLn = Math.min(sp.end, lines.length);
                        let val = valueOf(`${m.name} ${m.signature ?? ""}`, rarity) * 2;
                        for (let l = sp.start; l <= endLn; l++) {
                            const raw = lines[l - 1];
                            if (!COMMENT_OR_BLANK.test(raw)) val += valueOf(raw, rarity);
                        }
                        const isCtor =
                            m.kind === "constructor" ||
                            /^(?:constructor|new|__init__|init|default)$/i.test(m.name ?? "");
                        return { m, val, isCtor, len: endLn - sp.start + 1 };
                    })
                    .sort((a, b) => b.val - a.val || Number(b.isCtor) - Number(a.isCtor) || b.len - a.len);
                const matchedChildren = scoredChildren.filter((c) => c.val > 0).map((c) => c.m);
                if (matchedChildren.length > 0) {
                    folded = tryFold(matchedChildren.slice(0, 2));
                    bestMember = matchedChildren[0];
                }
                if (!folded) {
                    folded = foldedContainerCut(root, graph, node, [], share, { outlineOnly: true });
                }
            }
            if (folded && !cuts.has(node) && ![...cuts].some(([seen, cut]) => alreadyCovered(seen, cut, node))) {
                cuts.set(node, folded.cut);
                left -= folded.bytes;
                continue;
            }
            deferredOther.push(node);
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
            const delegateAlreadyShown = Boolean(delegate && cuts.has(delegate));
            if (delegateAlreadyShown) {
                deferredOther.push(node);
                continue;
            }
            deferredWrappers.push({ node, score });
            if (
                delegate &&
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
        if (cuts.size >= maxBlocks || misses >= MAX_MISSES || left < 160) break;
        if (
            skipTestBackfill &&
            !isExplicit(node.name) &&
            (isTestPath(node.path) || TEST_SYMBOL_NAME.test(node.name ?? "") || EXAMPLE_OR_BENCH_PATH.test(node.path))
        )
            continue;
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
    return { shown: rows.map((row) => row.node), blocks, source: blocks.join("\n\n") };
}

/** `Owner.name(parameters)` without modifiers, on one line. */
function oneLine(node, maxSig = MAX_SIGNATURE, compact = false) {
    if (compact) return clip(labelOf(node), maxSig);
    const signature = (node.signature ?? "").replace(/\s+/g, " "),
        at = signature.indexOf(node.name);
    const text = labelOf(node) + (at < 0 ? "" : signature.slice(at + node.name.length));
    return clip(text, maxSig);
}

function listPlacesInline(
    { read, topLevel },
    places,
    skip,
    budget,
    { maxSig = MAX_SIGNATURE, maxSameName = Infinity, maxPerFile = 4, compact = false, sigIds = null, maxRichSigs = 4 },
) {
    const byFile = new Map(),
        listed = new Set(),
        sameName = new Map();
    let used = 0,
        richSigs = 0;
    for (const { node } of places) {
        if (skip.some((seen) => seen === node || contains(seen, node))) continue;
        if (!isWholeFile(node) && (sameName.get(node.name) ?? 0) >= maxSameName) continue;
        const [at] = isWholeFile(node) ? best(topLevel(node.path), 1) : [],
            entry = byFile.get(node.path);
        if (isWholeFile(node) && !at && (entry || skip.some((seen) => seen.path === node.path))) continue;
        if (entry && entry.inlineItems.length + entry.extraLines.length >= maxPerFile) continue;
        let bytes = 0;
        let inlineItem = null;
        let extraLine = null;
        if (!isWholeFile(node)) {
            const wantRichSig = compact && sigIds?.has(node.id) && richSigs < maxRichSigs && used < budget - 320;
            inlineItem = `${node.span.replaceAll("L", "")} ${oneLine(node, wantRichSig ? 48 : maxSig, wantRichSig ? false : compact)}`;
            bytes = entry
                ? 2 + Buffer.byteLength(inlineItem)
                : Buffer.byteLength(node.path) + 2 + Buffer.byteLength(inlineItem) + 1;
            if (used + bytes > budget) break;
            if (wantRichSig) richSigs++;
        } else {
            const topRaw = at ? read(node.path)[at - 1] : "";
            const topWidth = COMMENT_OR_BLANK.test(topRaw) ? maxSig : Math.max(maxSig, 96);
            extraLine = at ? `  ${at}  ${clip(topRaw.trim(), topWidth)}` : "";
            bytes = (entry ? 0 : Buffer.byteLength(node.path) + 1) + (extraLine ? Buffer.byteLength(extraLine) + 1 : 0);
            if (used + bytes > budget) break;
        }
        used += bytes;
        const target = entry ?? { inlineItems: [], extraLines: [] };
        if (!entry) byFile.set(node.path, target);
        if (inlineItem) target.inlineItems.push(inlineItem);
        if (extraLine) target.extraLines.push(extraLine);
        listed.add(node);
        if (!isWholeFile(node)) sameName.set(node.name, (sameName.get(node.name) ?? 0) + 1);
    }
    const text = [...byFile]
        .map(([path, entry]) => {
            const headLine = entry.inlineItems.length ? `${path}  ${entry.inlineItems.join(", ")}` : path;
            return entry.extraLines.length ? [headLine, ...entry.extraLines].join("\n") : headLine;
        })
        .join("\n");
    return { text, listed };
}

/** One line per place, grouped by file. A file that only its path describes gets no line. */
function listPlaces(
    { read, topLevel },
    places,
    skip,
    budget,
    {
        maxSig = MAX_SIGNATURE,
        maxSameName = Infinity,
        maxPerFile = Infinity,
        compact = false,
        inline = false,
        sigIds = null,
        maxRichSigs = 4,
    } = {},
) {
    if (inline) {
        return listPlacesInline({ read, topLevel }, places, skip, budget, {
            maxSig,
            maxSameName,
            maxPerFile,
            compact,
            sigIds,
            maxRichSigs,
        });
    }
    const byFile = new Map(),
        listed = new Set(),
        sameName = new Map();
    let used = 0,
        richSigs = 0;
    for (const { node } of places) {
        if (skip.some((seen) => seen === node || contains(seen, node))) continue;
        if (!isWholeFile(node) && (sameName.get(node.name) ?? 0) >= maxSameName) continue;
        const [at] = isWholeFile(node) ? best(topLevel(node.path), 1) : [],
            isKnown = byFile.has(node.path);
        if (isWholeFile(node) && !at && (isKnown || skip.some((seen) => seen.path === node.path))) continue;
        if (isKnown && byFile.get(node.path).length >= maxPerFile) continue;
        const wantRichSig =
            !isWholeFile(node) && compact && sigIds?.has(node.id) && richSigs < maxRichSigs && used < budget - 320;
        const topRaw = at ? read(node.path)[at - 1] : "";
        const topWidth = COMMENT_OR_BLANK.test(topRaw) ? maxSig : Math.max(maxSig, 96);
        const line = !isWholeFile(node)
            ? `  ${node.span.replaceAll("L", "")}  ${oneLine(node, wantRichSig ? 48 : maxSig, wantRichSig ? false : compact)}`
            : at
              ? `  ${at}  ${clip(topRaw.trim(), topWidth)}`
              : "";
        const bytes = (line && Buffer.byteLength(line) + 1) + (isKnown ? 0 : Buffer.byteLength(node.path) + 1);
        if (used + bytes > budget) break;
        used += bytes;
        if (wantRichSig) richSigs++;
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

function furtherPlaces(
    view,
    places,
    shown,
    budget,
    compact = true,
    sigIds = null,
    { inline = false, maxPerFile = Infinity } = {},
) {
    return listPlaces(view, places, shown, budget, { compact, inline, maxPerFile, sigIds }).text;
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

function oneLineTypeDef(node, read, maxLine = MAX_TYPE_LINE) {
    const lines = read(node.path);
    const span = parseNodeSpan(node);
    if (lines && span && span.start <= lines.length) {
        const end = Math.min(span.end, lines.length, span.start + 5);
        const raw = [];
        let inDocstring = false;
        for (let l = span.start; l <= end; l++) {
            const trimmed = lines[l - 1].trim();
            const tripleCount = (trimmed.match(/"""|'''/g) ?? []).length;
            const isDoc = inDocstring || /^(?:"""|''')/.test(trimmed);
            if (tripleCount % 2 === 1) inDocstring = !inDocstring;
            if (!trimmed || isDoc || COMMENT_OR_BLANK.test(trimmed)) continue;
            raw.push(trimmed);
            if (raw.join(" ").length >= maxLine) break;
        }
        if (raw.length) {
            let joined = raw.join(" ").replace(/\s+/g, " ");
            if (end < span.end && joined.length < maxLine - 4) {
                const opens = (joined.match(/\{/g) ?? []).length;
                const closes = (joined.match(/\}/g) ?? []).length;
                joined += opens > closes ? " … }" : " …";
            }
            return clip(joined, maxLine);
        }
    }
    const sig = (node.signature ?? "").replace(/\s+/g, " ").trim();
    return clip(sig || `${node.kind} ${labelOf(node)}`, maxLine);
}

/** Compact 1-line definitions of local types/structs/interfaces referenced by `shown` symbols. */
function referencedTypesSection(
    graph,
    idx,
    read,
    shown,
    maxBytes = MAX_TYPES_BYTES,
    maxTypes = 5,
    maxLine = MAX_TYPE_LINE,
) {
    if (!shown.length || maxBytes < 60) return "";
    const shownIds = new Set(shown.map((n) => n.id));
    const isCovered = (target) => shownIds.has(target.id) || shown.some((seen) => contains(seen, target));
    const found = new Map();
    const record = (target, order) => {
        if (!isSymbol(target) || isTestish(target) || isCovered(target)) return;
        const prev = found.get(target.id);
        if (prev) prev.count++;
        else found.set(target.id, { node: target, count: 1, order });
    };

    for (const [order, node] of shown.entries()) {
        for (const edge of idx.outEdges.get(node.id) ?? []) {
            if (edge.broken) continue;
            const target = idx.nodeById.get(edge.target);
            if (!target) continue;
            if (
                TYPE_DEF_KINDS.has(target.kind) ||
                (target.kind === "class" &&
                    (edge.typeOnly || edge.relation === "extends" || edge.relation === "implements"))
            ) {
                record(target, order);
            }
        }
        // Fallback for local/same-package/imported type names visible in the symbol signature or body.
        const lines = read(node.path) ?? [];
        const span = parseNodeSpan(node);
        const headText = [
            node.signature ?? "",
            ...(span ? lines.slice(span.start - 1, Math.min(span.end, span.start + 59)) : []),
        ].join(" ");
        const tokens = new Set(headText.match(/\b[A-Za-z_][A-Za-z0-9_]{2,}\b/g) ?? []);
        if (!tokens.size) continue;
        const candFiles = new Set([node.path]);
        for (const edge of idx.outEdges.get(node.path) ?? []) {
            if (edge.relation === "imports" && !edge.broken) {
                const target = idx.nodeById.get(edge.target);
                if (target?.path) candFiles.add(target.path);
            }
        }
        if (node.path.endsWith(".go") || node.path.endsWith(".rs")) {
            const ext = node.path.endsWith(".rs") ? ".rs" : ".go";
            const dir = posix.dirname(node.path);
            for (const path of graph._nodesByPath?.keys() ?? []) {
                if (candFiles.size >= 14) break;
                if (path.endsWith(ext) && posix.dirname(path) === dir && !isTestPath(path)) candFiles.add(path);
            }
        }
        let scanned = 0;
        for (const file of candFiles) {
            if (++scanned > 14) break;
            for (const candidate of graph._nodesByPath?.get(file) ?? []) {
                if (TYPE_DEF_KINDS.has(candidate.kind) && tokens.has(candidate.name)) record(candidate, order);
            }
        }
    }

    if (!found.size) return "";
    const ranked = [...found.values()].sort(
        (a, b) =>
            b.count - a.count ||
            a.order - b.order ||
            (a.node.path < b.node.path ? -1 : a.node.path > b.node.path ? 1 : 0),
    );
    const byFile = new Map();
    let used = Buffer.byteLength("Types:");
    let count = 0;
    for (const { node } of ranked.slice(0, maxTypes)) {
        const start = parseNodeSpan(node)?.start ?? 1;
        const line = `  ${start}: ${oneLineTypeDef(node, read, maxLine)}`;
        const isKnown = byFile.has(node.path);
        const bytes = Buffer.byteLength(line) + 1 + (isKnown ? 0 : Buffer.byteLength(node.path) + 1);
        if (used + bytes > maxBytes) {
            if (count === 0) {
                const avail = maxBytes - used - (isKnown ? 2 : Buffer.byteLength(node.path) + 3);
                if (avail >= 30) {
                    if (!isKnown) byFile.set(node.path, []);
                    byFile.get(node.path).push(truncateUtf8Bytes(line, avail, "…"));
                    count++;
                }
            }
            break;
        }
        if (!isKnown) byFile.set(node.path, []);
        byFile.get(node.path).push(line);
        used += bytes;
        count++;
    }
    if (!count) return "";
    const groups = [...byFile].map(([path, defs]) => [path, ...defs].join("\n"));
    return `Types:\n${groups.join("\n")}`;
}

function isRunnableCoupledTest(relPath) {
    const norm = toPosixPath(relPath).replace(/^\.\//, "");
    const base = posix.basename(norm);
    if (!norm || !isTestPath(norm) || NON_RUNNABLE_TEST_BASE_RE.test(base)) return false;
    if (HELPER_DIR_RE.test(norm) && !NAMED_AS_TEST_RE.test(base)) return false;
    if (/\.(?:py|go)$/.test(base) && !/^tests?[_.]|_test\.\w+$/.test(base)) return false;
    const rustInteg = !/(?:^|\/)src\//.test(norm) ? /(?:^|\/)tests\/(.+)\.rs$/.exec(norm) : null;
    if (rustInteg) {
        const sub = rustInteg[1];
        if (sub.includes("/") && !/^[^/]+\/main$/.test(sub)) return false;
    }
    return true;
}

function parseCargoPackageName(tomlText) {
    let inPackage = false;
    for (const rawLine of String(tomlText || "").split(/\r?\n/)) {
        const line = rawLine.replace(/#.*$/, "").trim();
        if (!line) continue;
        if (line.startsWith("[")) {
            inPackage = line === "[package]";
            continue;
        }
        if (inPackage) {
            const m = /^name\s*=\s*["']([^"']+)["']/.exec(line);
            if (m) return m[1];
        }
    }
    return null;
}

function resolveCargoWorkspacePackage(absRoot, relPath, cache = null) {
    if (!absRoot || !relPath) return null;
    const rootAbs = resolve(absRoot);
    const startDir = dirname(resolve(rootAbs, toPosixPath(relPath).replace(/^\.\//, "")));
    if (cache?.has(startDir)) return cache.get(startDir);
    let cur = startDir;
    let found = null;
    while (cur === rootAbs || cur.startsWith(`${rootAbs}/`) || cur.startsWith(`${rootAbs}\\`)) {
        const tomlPath = join(cur, "Cargo.toml");
        if (existsSync(tomlPath)) {
            try {
                const pkg = parseCargoPackageName(readFileSync(tomlPath, "utf8"));
                if (pkg) {
                    const crateRel = toPosixPath(relative(rootAbs, cur)).replace(/^\.\//, "");
                    const isWorkspaceMember = Boolean(crateRel && crateRel !== ".");
                    found = { pkg, crateRelDir: isWorkspaceMember ? crateRel : "", isWorkspaceMember };
                    break;
                }
            } catch {
                /* ignore unreadable Cargo.toml */
            }
        }
        if (cur === rootAbs) break;
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
    }
    cache?.set(startDir, found);
    return found;
}

function targetedTestCommand(runner, files, root = null, cargoCache = null) {
    if (!runner || runner.kind === "unknown" || !files.length) return "";
    if (runner.kind === "node-test") {
        const base = runner.baseArgs?.length ? runner.baseArgs : ["--test"];
        return `node ${[...base, ...files].join(" ")}`;
    }
    if (runner.kind === "vitest") return `npx vitest run ${files.join(" ")}`;
    if (runner.kind === "jest") return `npx jest ${files.join(" ")}`;
    if (runner.kind === "bun") return `bun test ${files.join(" ")}`;
    if (runner.kind === "pytest" && runner.available !== false) return `pytest ${files.join(" ")}`;
    if (runner.kind === "unittest" || (runner.kind === "pytest" && runner.available === false)) {
        const targets = files.map((f) => {
            const norm = toPosixPath(f).replace(/^\.\//, "");
            if (!norm.endsWith(".py")) return norm;
            const parts = norm.slice(0, -3).split("/");
            return parts.every((p) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(p)) ? parts.join(".") : norm;
        });
        return `python3 -m unittest ${targets.join(" ")}`;
    }
    if (runner.kind === "go-test") {
        const pkgs = [
            ...new Set(
                files.map((f) => {
                    const d = posix.dirname(toPosixPath(f).replace(/^\.\//, ""));
                    return !d || d === "." ? "." : d.startsWith("./") ? d : `./${d}`;
                }),
            ),
        ].sort();
        return `go test ${pkgs.join(" ")}`;
    }
    if (runner.kind === "cargo-test") {
        const norm = toPosixPath(files[0]).replace(/^\.\//, "");
        const pkgInfo = root ? resolveCargoWorkspacePackage(root, norm, cargoCache) : null;
        const pkgFlag = pkgInfo?.isWorkspaceMember && pkgInfo.pkg ? `-p ${pkgInfo.pkg} ` : "";
        const relToCrate =
            pkgInfo?.crateRelDir && norm.startsWith(`${pkgInfo.crateRelDir}/`)
                ? norm.slice(pkgInfo.crateRelDir.length + 1)
                : norm;
        const directInteg = /^tests\/([^/]+)\.rs$/.exec(relToCrate);
        if (directInteg) return `cargo test ${pkgFlag}--test ${directInteg[1]}`;
        const dirMainInteg = /^tests\/([^/]+)\/main\.rs$/.exec(relToCrate);
        if (dirMainInteg) return `cargo test ${pkgFlag}--test ${dirMainInteg[1]}`;
        const crateInteg = /^crates\/([^/]+)\/tests\/([^/]+)(?:\/main)?\.rs$/.exec(norm);
        if (crateInteg) return `cargo test -p ${crateInteg[1]} --test ${crateInteg[2]}`;
        const mod = basename(norm, ".rs").replace(/_test$/, "");
        return mod ? `cargo test ${pkgFlag}--lib ${mod}` : `cargo test ${pkgFlag}`.trim();
    }
    if (runner.kind === "lune") return `lune run ${files[0]}`;
    if (runner.kind === "npm-test" || !runner.supportsFileArgs) return runner.fullCommand || "npm test";
    return `${runner.fullCommand || basename(runner.cmd)} ${files.join(" ")}`.trim();
}

/** Compact 1-2 line footer naming coupled test files and a targeted runnable test command. */
function coupledTestsFooter(root, graph, shown, maxBytes = MAX_TESTS_BYTES, { singleLine = false } = {}) {
    if (!shown.length || maxBytes < 48) return "";
    const prod = shown.filter((node) => !isTestPath(node.path));
    if (!prod.length) return "";
    const links = linkTestsForGraph(graph);
    const tierRank = { symbol_call: 3, module_import: 2, stem_companion: 1 };
    const scores = new Map();
    for (const [rankIdx, node] of prod.entries()) {
        const entries = isWholeFile(node)
            ? links.testsForFile(node.path)
            : links.testsForSymbol(node.id, node.path, true);
        const prodStem = canonicalFileStem(node.path);
        const weight = 1 / (rankIdx + 1);
        for (const { testFile, kind } of entries) {
            if (!isRunnableCoupledTest(testFile)) continue;
            const stemBonus = prodStem.length >= 2 && canonicalFileStem(testFile) === prodStem ? 0.5 : 0;
            const tier = (tierRank[kind] ?? 1) + stemBonus;
            const rankScore = tier / (1 + rankIdx * 0.35);
            const isExampleTest = /(?:^|[_.-])example[_.-]?test\./i.test(posix.basename(testFile));
            const prev = scores.get(testFile);
            if (!prev) scores.set(testFile, { bestScore: rankScore, weight, isExampleTest });
            else {
                prev.bestScore = Math.max(prev.bestScore, rankScore);
                prev.weight += weight;
            }
        }
    }
    if (!scores.size) return "";
    const allTests = [...scores.entries()]
        .sort(
            (a, b) =>
                Number(a[1].isExampleTest) - Number(b[1].isExampleTest) ||
                b[1].bestScore - a[1].bestScore ||
                b[1].weight - a[1].weight ||
                (a[0] < b[0] ? -1 : 1),
        )
        .map(([file]) => file);
    const runner = detectTestRunner(root);
    const cargoCache = new Map();
    for (let k = Math.min(singleLine ? 1 : 3, allTests.length); k >= 1; k--) {
        const picked = allTests.slice(0, k);
        const extra = !singleLine && allTests.length > k ? ` (+${allTests.length - k} more)` : "";
        const filesText = `${picked.join(", ")}${extra}`;
        const cmd = targetedTestCommand(runner, picked, root, cargoCache);
        const single = cmd ? `Tests: ${filesText} | Run: ${cmd}` : `Tests: ${filesText}`;
        if (single.length <= (singleLine ? 150 : 130) && Buffer.byteLength(single) <= maxBytes) return single;
        if (singleLine && k === 1 && extra) {
            const compactSingle = cmd ? `Tests: ${picked[0]} | Run: ${cmd}` : `Tests: ${picked[0]}`;
            if (Buffer.byteLength(compactSingle) <= maxBytes) return compactSingle;
        }
        if (!singleLine) {
            const twoLine = cmd ? `Tests: ${filesText}\nRun: ${cmd}` : `Tests: ${filesText}`;
            if (Buffer.byteLength(twoLine) <= maxBytes) return twoLine;
        }
    }
    const fallback = `Tests: ${allTests[0]}`;
    return Buffer.byteLength(fallback) <= maxBytes ? fallback : truncateUtf8Bytes(fallback, maxBytes, "…");
}

/**
 * Decides whether an unnamed Turn-0 hint match is strong enough to inline 1-3 compact source excerpts instead of a
 * places-only list. Requires a real repository (>= 50 indexed symbols), a production top hit (unless tests were asked
 * for), size-normalized BM25 evidence, and clear telling-word coverage or dominance over the runner-up.
 */
function topHintEvidence(ranking, places, view) {
    const prod = view.allowTests
        ? places
        : places.filter(
              ({ node }) =>
                  !isTestPath(node.path) &&
                  !TEST_SYMBOL_NAME.test(node.name ?? "") &&
                  (view.allowExamples || !EXAMPLE_OR_BENCH_PATH.test(node.path)),
          );
    const top1 = prod[0];
    if (!top1) return null;
    const logSize = Math.log(Math.max(2, ranking.size));
    const denomWords = effectiveRarityWords(ranking.rarity, ranking.size);
    const totalWeight = denomWords.reduce((sum, [, w]) => sum + w, 0);
    if (!totalWeight) return null;
    const guessed = new Set(ranking.corrected.values());
    const exact = [...ranking.rarity].filter(([word]) => top1.matched.has(word) && !guessed.has(word));
    const exactWeight = exact.reduce((sum, [, w]) => sum + w, 0);
    const cov1 = exactWeight / totalWeight;
    const naming = new Set(searchWords(`${top1.node.name} ${top1.node.owner ?? ""} ${top1.node.path}`));
    const strong1 = exact.filter(([word]) => naming.has(word)).reduce((sum, [, w]) => sum + w, 0) / totalWeight;
    return { prod, top1, logSize, exact, exactWeight, cov1, strong1 };
}

function shouldShowHintSource(ranking, places, view) {
    if (ranking.named.length > 0) return true;
    if (ranking.isVague || ranking.size < 50 || (view.graph?._nodesByPath?.size ?? 0) < 10) return false;
    const ev = topHintEvidence(ranking, places, view);
    if (!ev) return false;
    const { prod, top1, logSize, exact, exactWeight, cov1, strong1 } = ev;
    if (isWholeFile(top1.node) && !view.hasNonCommentTopLevel(top1.node.path)) return false;
    if (places[0] && top1.score < places[0].score * 0.85) return false;
    if (!exact.length) return false;
    const scoreFloor =
        exact.length >= 2 && cov1 >= 0.45
            ? Math.max(7.2, 1.05 * logSize)
            : exact.length >= 1 && cov1 >= 0.45 && strong1 >= 0.35
              ? Math.max(8.0, 1.15 * logSize)
              : Math.max(9.5, 1.35 * logSize);
    if (top1.score < scoreFloor) return false;
    // Do not inline source on low-score body-only 2-word coincidences (let weak-hint filter inspect places-only).
    if (top1.score < Math.max(12.5, 1.8 * logSize) && strong1 === 0 && cov1 < 0.4) return false;
    // Require real information content before replacing a compact places list with 2+ KB of source.
    if (exact.length <= 2 && cov1 < 0.4 && exactWeight < 0.79 * logSize) return false;

    const top2 = prod[1];
    const nextFile = prod.find(({ node }) => node.path !== top1.node.path);
    const ratio12 = top2 ? top1.score / Math.max(1e-9, top2.score) : Infinity;
    const fileRatio = nextFile ? top1.score / Math.max(1e-9, nextFile.score) : Infinity;

    if (exact.length >= 2 && cov1 >= 0.2) return true;
    if (exact.length >= 2 && cov1 >= 0.14 && (ratio12 >= 1.1 || fileRatio >= 1.12 || strong1 >= 0.06)) return true;
    if (exact.length >= 3 && top1.score >= 16) return true;
    if (exact.length >= 1 && cov1 >= 0.45 && strong1 >= 0.25) return true;
    return false;
}

const HINT_HEADER_BYTES = 43; // "[plexer] Current source; treat it as read.\n"

function effectiveHeadBytes(isHint, head, ranking) {
    if (!isHint) return Buffer.byteLength(head);
    const corr = correctionNote(ranking);
    return HINT_HEADER_BYTES + (corr ? Buffer.byteLength(corr) + 2 : 0);
}

function computeQuestionBudgets(isHint, budget, ranking, headBytes, places, prodPlaces) {
    const effectiveBudget = isHint
        ? Math.min(budget, ranking.named.length ? HINT_BYTES_WITH_SOURCE : HINT_BYTES_UNNAMED_SOURCE)
        : budget;
    const headerPad = isHint ? 16 : 40;
    const avail = Math.max(400, effectiveBudget - headBytes - (isHint ? 16 : 70));
    const hasNamed = ranking.named.length > 0;
    const topBudgetEstimate =
        places.length > 1 && avail >= 800
            ? isHint
                ? effectiveBudget >= 2400
                    ? hasNamed
                        ? 190
                        : 280
                    : 0
                : Math.min(Math.floor(avail * (hasNamed ? 0.058 : TOP_MAP_SHARE)), hasNamed ? 460 : MAX_TOP_MAP_BYTES)
            : 0;
    const sourceBudget = isHint
        ? Math.min(
              Math.floor(avail * (hasNamed ? 0.78 : 0.73)),
              Math.max(300, avail - topBudgetEstimate - (hasNamed ? 420 : 500)),
          )
        : Math.floor(Math.max(300, avail - topBudgetEstimate) * SOURCE_SHARE);
    const top1Node = prodPlaces[0]?.node ?? places[0].node;
    const top1Score = prodPlaces[0]?.score ?? places[0].score;
    const top2Score = prodPlaces[1]?.score ?? places[1]?.score ?? 0;
    const nextFileScore = prodPlaces.find(({ node }) => node.path !== top1Node.path)?.score ?? 0;
    const top1Named = ranking.named.includes(top1Node.name);
    const singleNamedTop1 = top1Named && ranking.named.length === 1;
    const dominantSymbol =
        ranking.named.length <= 1 && (top2Score <= 0 || top1Score >= (top1Named ? 1.15 : 1.3) * top2Score);
    const hintDominant = dominantSymbol || singleNamedTop1;
    const exploreDominant = hintDominant || nextFileScore <= 0 || top1Score >= 1.25 * nextFileScore;
    const firstShareCap = isHint
        ? Math.min(
              singleNamedTop1 ? 2000 : hintDominant ? 1800 : 1520,
              Math.floor(sourceBudget * (singleNamedTop1 ? 0.82 : hintDominant ? 0.74 : 0.62)),
          )
        : null;
    return {
        effectiveBudget,
        headerPad,
        topBudgetEstimate,
        sourceBudget,
        firstShareCap,
        singleNamedTop1,
        exploreDominant,
    };
}

function buildEnrichedSections({
    root,
    graph,
    idx,
    read,
    isHint,
    effectiveBudget,
    headerPad,
    headBytes,
    topSection,
    source,
    shown,
    prodPlaces,
}) {
    const allowEnrich = shown.length > 0 && effectiveBudget >= 2400;
    const usedCore =
        headBytes + (topSection ? Buffer.byteLength(topSection) + 2 : 0) + (source ? Buffer.byteLength(source) + 2 : 0);
    const typesCap = Math.min(isHint ? 150 : MAX_TYPES_BYTES, Math.max(0, effectiveBudget - usedCore - headerPad));
    const typesSection =
        allowEnrich && typesCap >= 60
            ? referencedTypesSection(graph, idx, read, shown, typesCap, isHint ? 2 : 5, isHint ? 85 : MAX_TYPE_LINE)
            : "";
    const usedWithTypes = usedCore + (typesSection ? Buffer.byteLength(typesSection) + 2 : 0);
    const testsCap = Math.min(isHint ? 115 : MAX_TESTS_BYTES, Math.max(0, effectiveBudget - usedWithTypes - headerPad));
    const testsSection =
        allowEnrich && testsCap >= 48 ? coupledTestsFooter(root, graph, shown, testsCap, { singleLine: isHint }) : "";
    const usedBytes = usedWithTypes + (testsSection ? Buffer.byteLength(testsSection) + 2 : 0);
    let relatedSigIds = null;
    if (!isHint && allowEnrich) {
        relatedSigIds = new Set();
        const shownPaths = new Set(shown.map((n) => n.path));
        for (const node of shown) {
            for (const e of idx.outEdges.get(node.id) ?? []) if (relationWeight(e) > 0) relatedSigIds.add(e.target);
            for (const e of idx.inEdges.get(node.id) ?? []) if (relationWeight(e) > 0) relatedSigIds.add(e.source);
        }
        for (const { node } of prodPlaces.slice(0, 12)) if (shownPaths.has(node.path)) relatedSigIds.add(node.id);
    }
    return { typesSection, testsSection, relatedSigIds, usedBytes };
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
        topLevel = topLevelFinder(graph, read, rarity),
        namedSet = new Set(ranking.named),
        literalNames = new Set(question.match(/\b[A-Z][A-Za-z0-9_]{2,}\b/g) ?? []),
        view = {
            root,
            graph,
            idx,
            read,
            rarity,
            topLevel,
            hasNonCommentTopLevel: (path) => Boolean(topLevel(path).hasNonComment),
            namedSet,
            literalNames,
            isFlowQuery: FLOW_QUERY.test(question),
            allowTests: ABOUT_TESTS.test(question),
            allowExamples: ABOUT_EXAMPLES.test(question),
        };
    const head = [title, correctionNote(ranking), documents].filter(Boolean).join("\n"),
        score = places[0].score;
    const prodPlaces =
        view.allowTests && view.allowExamples
            ? places
            : places.filter(
                  ({ node }) =>
                      (view.allowTests || !(isTestPath(node.path) || TEST_SYMBOL_NAME.test(node.name ?? ""))) &&
                      (view.allowExamples || !EXAMPLE_OR_BENCH_PATH.test(node.path)),
              );
    const relOpts = { hasTopLevelMatch: view.hasNonCommentTopLevel };
    const { isRelevant, isClear } =
        isHint && !view.allowTests && !ranking.named.length
            ? relevance(ranking, prodPlaces, relOpts)
            : relevance(ranking, places, relOpts);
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
    if (isHint && !shouldShowHintSource(ranking, places, view)) {
        const list = furtherPlaces(view, places, [], Math.min(budget, HINT_BYTES) - Buffer.byteLength(head) - 40);
        const text = [head, list && `Places, best first:\n${list}`].filter(Boolean).join("\n\n");
        const ev = topHintEvidence(ranking, places, view);
        const top1Weak = Boolean(ev && ev.exact.length <= 2 && ev.cov1 < 0.35 && ev.exactWeight < 0.79 * ev.logSize);
        return {
            mode: "flow",
            symbols: [],
            score,
            confident: true,
            hintMeta: { size: ranking.size, top1Weak },
            text: `${text}\n`,
        };
    }
    const headBytes = effectiveHeadBytes(isHint, head, ranking);
    const {
        effectiveBudget,
        headerPad,
        topBudgetEstimate,
        sourceBudget,
        firstShareCap,
        singleNamedTop1,
        exploreDominant,
    } = computeQuestionBudgets(isHint, budget, ranking, headBytes, places, prodPlaces);
    const { shown, blocks, source } = bestSources(view, places, sourceBudget, {
        maxBlocks: isHint ? 5 : Infinity,
        firstShareCap,
        firstShareRatio: singleNamedTop1 ? 0.56 : exploreDominant ? 0.54 : 0.45,
        secondShareRatio: exploreDominant ? 0.4 : 0.37,
        restShareRatio: 0.27,
        skipTestBackfill: isHint && !view.allowTests,
    });
    const topCandidates =
        view.allowTests && view.allowExamples
            ? places
            : [
                  ...prodPlaces,
                  ...places.filter(
                      ({ node }) =>
                          (!view.allowTests && (isTestPath(node.path) || TEST_SYMBOL_NAME.test(node.name ?? ""))) ||
                          (!view.allowExamples && EXAMPLE_OR_BENCH_PATH.test(node.path)),
                  ),
              ];
    // Skip every shown symbol whose source block already starts inside the first 2 KB (or all shown blocks on Turn-0
    // hints, where every block fits inside 3.2 KB) so Top places never repeats source visible right below it.
    const visibleIn2KB = [];
    let sourceOffset = headBytes + 2 + (topBudgetEstimate ? topBudgetEstimate + 16 : 0);
    for (let i = 0; i < shown.length; i++) {
        if (i === 0 || sourceOffset <= 1780) visibleIn2KB.push(shown[i]);
        sourceOffset += Buffer.byteLength(blocks[i]) + 2;
    }
    const inlineHintPlaces = isHint && shown.length > 0;
    const top = topBudgetEstimate
        ? listPlaces(view, topCandidates, isHint ? shown : visibleIn2KB, topBudgetEstimate, {
              maxSig: MAX_SIGNATURE,
              maxSameName: MAX_SAME_NAME,
              maxPerFile: inlineHintPlaces ? 3 : Infinity,
              compact: true,
              inline: inlineHintPlaces,
          })
        : { text: "", listed: new Set() };
    const topSection = top.text ? `Top places:\n${top.text}` : "";
    const { typesSection, testsSection, relatedSigIds, usedBytes } = buildEnrichedSections({
        root,
        graph,
        idx,
        read,
        isHint,
        effectiveBudget,
        headerPad,
        headBytes,
        topSection,
        source,
        shown,
        prodPlaces,
    });
    const skipFurther = [...shown, ...top.listed];
    const list = furtherPlaces(
        view,
        places,
        skipFurther,
        Math.max(0, effectiveBudget - usedBytes - headerPad),
        true,
        relatedSigIds,
        { inline: inlineHintPlaces, maxPerFile: inlineHintPlaces ? 6 : Infinity },
    );
    const text = [
        head,
        topSection,
        source,
        typesSection,
        list && `${shown.length ? "Further places" : "Places"}, best first:\n${list}`,
        testsSection,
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

    const ranking = rank(outDir, question, {
        nodeOf: (id) => idx.nodeById.get(id),
        idx,
        within,
        repoWords: repoNameWords(context.root),
        root: context.root,
        graph,
    });
    if (!ranking) return empty(NO_INDEX);
    const places = answerQuestion(context, ranking);
    return places
        ? answer(places)
        : empty(`Nothing in the index matches "${asked}". Try a symbol name, or \`plexer grep\` for literal text.`);
}
