/**
 * `plexer explore`: one call that answers "how does X work", "how does X reach Y", or "what is X".
 *
 * A question gets the source of the best matches in call order, then one line for each further place worth a look.
 * Symbol names get their definition with callers and callees, or the call path that joins them.
 */
import { posix, resolve } from "node:path";
import { buildFoldedFileView } from "../ask/fold.js";
import { detectTestRunner, formatTargetedTestCommand, resolveCargoTestTarget } from "../config/test-runner.js";
import { loadGraphCached } from "../context/graph-store.js";
import { assertPrefixIndexed } from "../context/scopes.js";
import {
    canonicalFileStem,
    extractTopTestContracts,
    formatSingleTestFilterCommand,
    linkTestsForGraph,
} from "../context/test-links.js";
import { describeSymbol, findParallelSiblingImpls, formatParallelSiblingsStrip } from "./about.js";
export { findParallelSiblingImpls };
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
    MAX_TYPE_LINE = 105,
    MAX_TESTS_BYTES = 140,
    MAX_CALLERS_BYTES = 240,
    MAX_SIBLINGS_BYTES = 180,
    MAX_TEST_CONTRACTS_BYTES = 240,
    MAX_EXPLORE_ENRICH_BYTES = 860,
    EXPLORE_FURTHER_FLOOR_BYTES = 1450,
    HINT_TESTS_CAP_BYTES = 155,
    HINT_CALLERS_CAP_BYTES = 160,
    HINT_SIBLINGS_CAP_BYTES = 180,
    HINT_FURTHER_CAP_BYTES = 280,
    COMPLETE_BODY_MAX_LINES = 90,
    COMPLETE_SECOND_BODY_MAX_LINES = 45;
const BARREL_TYPE_FILE_RE = /(?:^|\/)(?:index|init|__init__|mod)(?:\.[a-z0-9]+)*$/i;
const IMPORT_ONLY_LINE_RE =
    /^\s*(?:import\b|from\s+\S+\s+import\b|use\s+|require\s*\(|export\s+(?:type\s+)?\{[^}]*\}\s+from\b)/;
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
function valueOf(line, rarity) {
    if (!rarity?.size) return 0;
    let sum = 0;
    let seen = null;
    for (const word of searchWords(clip(line, MAX_LINE))) {
        const w = rarity.get(word);
        if (!w) continue;
        if (!seen) seen = new Set();
        if (seen.has(word)) continue;
        seen.add(word);
        sum += w;
    }
    return sum;
}

/** Precomputes per-line match scores and comment flags once per symbol span so fitBlock/excerpt never re-tokenize. */
function scoreSpanLines(lines, start, end, rarity) {
    const total = end - start + 1;
    const lineVals = new Float64Array(total);
    const isComment = new Uint8Array(total);
    let inDocstring = false;
    for (let l = start; l <= end; l++) {
        const raw = lines[l - 1];
        const tripleCount = (raw.match(/"""|'''/g) ?? []).length;
        const commentish = inDocstring || COMMENT_OR_BLANK.test(raw);
        if (tripleCount % 2 === 1) inDocstring = !inDocstring;
        const idx = l - start;
        if (commentish) isComment[idx] = 1;
        lineVals[idx] = valueOf(raw, rarity);
    }
    return { start, end, total, lineVals, isComment };
}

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
function boostContiguousBodyWindow(lines, span, sigEnd, end, maxLines, scored, want) {
    const bodyBudget = Math.max(0, maxLines - (sigEnd - span.start + 1));
    if (bodyBudget <= 0) return;
    const lineScore = new Float64Array(end - span.start + 1);
    const execBody = [];
    for (let l = sigEnd + 1; l <= end; l++) {
        const raw = lines[l - 1];
        if (!raw.trim() || TRIVIAL_LINE.test(raw)) continue;
        execBody.push(l);
        const idx = l - span.start;
        const commentish = scored.isComment[idx] === 1;
        const matched = scored.lineVals[idx];
        let score = commentish ? 0.15 : 1.0;
        if (matched) score += commentish ? 0.8 + matched * 0.2 : 12 + matched * 2;
        if (!commentish && BRANCH_LINE.test(raw)) score += /\breturn\b/.test(raw) ? 3.5 : 2.0;
        lineScore[idx] = score;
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
        const idx = l - span.start;
        const own = lineScore[idx];
        want(l, (scored.isComment[idx] ? 2.5 : 22) + own * 0.5);
    }
}

/**
 * A whole body when it is short. Otherwise the signature, matched regions with neighboring context, branches, and
 * remaining executable code lines up to `maxLines`.
 * @param {{ maxLines: number, wholeUpTo?: number, keyLines?: number[], rarity?: Map<string, number>, scored?: object }} view
 */
function excerpt(lines, node, { maxLines, wholeUpTo = maxLines, keyLines = [], rarity = new Map(), scored = null }) {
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
        const lineInfo = scored ?? scoreSpanLines(lines, span.start, end, rarity);
        const sigEnd = signatureEnd(lines, span.start, end, Math.min(8, Math.max(2, Math.floor(maxLines / 3))));
        want(span.start, 100, true);
        for (let l = span.start + 1; l <= sigEnd; l++) want(l, 80);
        for (const line of keyLines) {
            want(line, 50);
            want(line - 1, 20);
            want(line + 1, 20);
        }
        const branchScore = total > 50 && keyLines.length === 0 ? 3 : 4;
        for (let l = span.start; l <= end; l++) {
            const raw = lines[l - 1];
            const idx = l - span.start;
            const commentish = lineInfo.isComment[idx] === 1;
            const matched = lineInfo.lineVals[idx];
            if (matched) {
                if (commentish) {
                    want(l, 1.2 + Math.min(1.0, matched * 0.15));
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
            boostContiguousBodyWindow(lines, span, sigEnd, end, maxLines, lineInfo, want);
        }
        // Fill remaining line capacity with contiguous executable code before pure doc/comment filler.
        for (let l = span.start; l <= end; l++) {
            if (keep.has(l)) continue;
            const raw = lines[l - 1];
            if (TRIVIAL_LINE.test(raw)) continue;
            if (lineInfo.isComment[l - span.start] === 1) {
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
            inside = new Uint8Array(lines.length + 1),
            found = new Map(),
            directNonComment = [];
        for (const node of graph._nodesByPath.get(path) ?? []) {
            const span = isSymbol(node) ? parseNodeSpan(node) : null;
            if (span) {
                const end = Math.min(span.end, lines.length);
                for (let line = Math.max(1, startWithComment(span, lines)); line <= end; line++) inside[line] = 1;
            }
        }
        lines.forEach((text, i) => {
            const lineNum = i + 1;
            const rawVal = inside[lineNum] ? 0 : valueOf(text, rarity);
            if (rawVal) {
                const isComment = COMMENT_OR_BLANK.test(text);
                const value = isComment ? rawVal * 0.35 : rawVal;
                found.set(lineNum, value);
                if (!isComment) directNonComment.push([lineNum, value]);
            }
        });
        const creditNeighbor = (lineNum, val) => {
            if (lineNum < 1 || lineNum > lines.length || inside[lineNum]) return;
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
function fitBlock(node, cutTo, sizes, left, share = left, totalLines = Infinity) {
    let triedWhole = false;
    const lastSize = sizes.at(-1);
    for (const maxLines of sizes) {
        if (maxLines !== lastSize && maxLines >= totalLines) {
            if (triedWhole) continue;
            triedWhole = true;
        }
        const cut = cutTo(maxLines);
        const bytes = cut ? Buffer.byteLength(blockOf(node, cut)) + 2 : Infinity;
        if (bytes <= (maxLines === lastSize ? left : Math.min(share, left))) return { cut, bytes };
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

/** True when `node` is a large container (`class`, `impl`, `struct`, ...) wrapping enough callable members. */
function isLargeContainer(graph, node, minMembers = 3) {
    if (!CONTAINER_KINDS.has(node.kind)) return false;
    const span = parseNodeSpan(node);
    if (!span || span.end - span.start + 1 <= 45) return false;
    const siblings = graph._nodesByPath.get(node.path) ?? [];
    let memberCount = 0;
    for (const other of siblings) {
        if (other !== node && isSymbol(other) && CALLABLE_MEMBER_KINDS.has(other.kind) && contains(node, other)) {
            if (++memberCount >= minMembers) return true;
        }
    }
    return false;
}

function findSpanReplacement(replacements, ln) {
    for (const rep of replacements.values()) {
        if (ln >= rep.start && ln <= rep.end) return rep;
    }
    return null;
}

function appendReplacementLines(rep, out, expandedNums) {
    if (rep.emitted) return;
    rep.emitted = true;
    for (const rl of rep.lines) {
        out.push(rl);
        const rm = /^(\d+): /.exec(rl);
        if (rm) expandedNums.push(Number(rm[1]));
    }
}

function excerptOversizedFocusInFoldedLines(
    keptLines,
    focusMembers,
    fileLines,
    rarity,
    targetChildLines,
    scoredById = null,
) {
    const spans = focusMembers
        .map((m) => ({ node: m, span: parseNodeSpan(m) }))
        .filter(({ span }) => span && span.end - span.start + 1 > Math.min(40, targetChildLines + 4));
    if (!spans.length) return null;
    const replacements = new Map();
    for (const { node: m, span } of spans) {
        let scored = scoredById?.get(m.id);
        if (!scored && scoredById) {
            const end = Math.min(span.end, fileLines.length);
            if (span.start <= fileLines.length) {
                scored = scoreSpanLines(fileLines, span.start, end, rarity);
                scoredById.set(m.id, scored);
            }
        }
        const subCut = excerpt(fileLines, m, { maxLines: targetChildLines, rarity, scored });
        if (!subCut?.text) continue;
        replacements.set(span.start, {
            start: span.start,
            end: span.end,
            lines: subCut.text.split("\n").map((l) => clip(l, MAX_LINE)),
            emitted: false,
        });
    }
    if (!replacements.size) return null;
    const out = [];
    const expandedNums = [];
    for (const line of keptLines) {
        const mNum = /^(\d+): /.exec(line);
        if (!mNum) {
            out.push(line);
            continue;
        }
        const ln = Number(mNum[1]);
        const rep = findSpanReplacement(replacements, ln);
        if (rep) {
            appendReplacementLines(rep, out, expandedNums);
            continue;
        }
        out.push(line);
        expandedNums.push(ln);
    }
    return expandedNums.length ? { text: out.join("\n"), lines: expandedNums } : null;
}

/**
 * AST-folded excerpt of a large container (`class`, `struct`, `impl`, ...) focusing on its matched member(s) while
 * folding untouched sibling methods to 1-line signatures, or rendering a folded container outline when `outlineOnly`.
 * Excerpts >40L focused child bodies when needed so the folded container fits `maxBytes` instead of returning null.
 */
function foldedContainerCut(
    root,
    graph,
    node,
    focusMembers,
    maxBytes,
    { outlineOnly = false, read = null, rarity = new Map() } = {},
) {
    if (!root || !CONTAINER_KINDS.has(node.kind)) return null;
    if (!outlineOnly && !focusMembers.length) return null;
    const span = parseNodeSpan(node);
    if (!span || span.end - span.start + 1 <= 45) return null;
    const focus = outlineOnly ? [] : focusMembers.map((m) => qualifiedName(m) || m.name).filter(Boolean);
    if (!outlineOnly && !focus.length) return null;
    const fileLines = read ? read(node.path) : null;
    const view = buildFoldedFileView(root, node.path, {
        graph,
        range: [span.start, span.end],
        compactTargetBytes: Math.max(360, maxBytes - 48),
        ...(fileLines ? { lines: fileLines, trustedRel: true, skipStats: true } : {}),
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
    if (bytes <= maxBytes) return { cut, bytes };
    if (!outlineOnly && fileLines?.length) {
        const scoredById = new Map();
        for (const childLines of [36, 28, 22, 16, 12]) {
            const shrunk = excerptOversizedFocusInFoldedLines(
                kept,
                focusMembers,
                fileLines,
                rarity,
                childLines,
                scoredById,
            );
            if (!shrunk) break;
            const shrunkCut = { text: shrunk.text, complete: false, lines: shrunk.lines, folded: true };
            const shrunkBytes = Buffer.byteLength(blockOf(node, shrunkCut)) + 2;
            if (shrunkBytes <= maxBytes) return { cut: shrunkCut, bytes: shrunkBytes };
        }
    }
    return null;
}

function tryCompleteTopBody(
    lines,
    node,
    { cutsCount, left, share, budget, isHint, rarity, allowSmallRepoComplete = false },
) {
    if (cutsCount >= 2 || isWholeFile(node) || CONTAINER_KINDS.has(node.kind)) return null;
    const span = parseNodeSpan(node);
    if (!span || span.start > lines.length) return null;
    const total = Math.min(span.end, lines.length) - span.start + 1;
    const maxLines = cutsCount === 0 ? COMPLETE_BODY_MAX_LINES : COMPLETE_SECOND_BODY_MAX_LINES;
    if (total <= 0 || total > maxLines) return null;
    const completeCap = isHint
        ? share
        : cutsCount === 0
          ? allowSmallRepoComplete
              ? left
              : Math.min(left, Math.floor(budget * 0.54))
          : Math.min(left, Math.floor(budget * 0.34));
    if (completeCap < 120) return null;
    const cut = excerpt(lines, node, { maxLines: total, wholeUpTo: total, rarity });
    if (!cut?.complete) return null;
    const bytes = Buffer.byteLength(blockOf(node, cut)) + 2;
    return bytes <= completeCap ? { cut, bytes } : null;
}

/** Groups >=2 top-5 prod symbols sharing a >60L enclosing container for Turn-0 AST folding. */
function buildContainerClusterMap(graph, prodList, minContainerMembers) {
    const clusterByMemberId = new Map();
    const membersByContainer = new Map();
    for (const { node: m } of prodList.slice(0, 5)) {
        if (CONTAINER_KINDS.has(m.kind) || isWholeFile(m) || !parseNodeSpan(m)) continue;
        const enclosing = (graph._nodesByPath?.get(m.path) ?? [])
            .filter(
                (c) =>
                    c !== m &&
                    CONTAINER_KINDS.has(c.kind) &&
                    contains(c, m) &&
                    isLargeContainer(graph, c, minContainerMembers),
            )
            .map((c) => {
                const sp = parseNodeSpan(c);
                return { c, len: sp ? sp.end - sp.start + 1 : 0 };
            })
            .filter(({ len }) => len > 60)
            .sort((a, b) => a.len - b.len)[0];
        if (!enclosing) continue;
        let bucket = membersByContainer.get(enclosing.c.id);
        if (!bucket) {
            bucket = { container: enclosing.c, members: [] };
            membersByContainer.set(enclosing.c.id, bucket);
        }
        if (!bucket.members.includes(m)) bucket.members.push(m);
    }
    for (const bucket of membersByContainer.values()) {
        if (bucket.members.length < 2) continue;
        const focusMembers = bucket.members.slice(0, 2);
        for (const m of bucket.members) clusterByMemberId.set(m.id, { container: bucket.container, focusMembers });
    }
    return clusterByMemberId;
}

function scoreContainerChildren(graph, read, rarity, cuts, node) {
    const lines = read(node.path) ?? [];
    const childNodes = (graph._nodesByPath.get(node.path) ?? []).filter(
        (m) => m !== node && isSymbol(m) && !CONTAINER_KINDS.has(m.kind) && contains(node, m) && !cuts.has(m),
    );
    return childNodes
        .map((m) => {
            const sp = parseNodeSpan(m);
            if (!sp) return { m, val: 0, isCtor: false, len: 0 };
            const endLn = Math.min(sp.end, lines.length);
            let val = valueOf(`${m.name} ${m.signature ?? ""}`, rarity) * 2;
            for (let l = sp.start; l <= endLn; l++) {
                const raw = lines[l - 1];
                if (!COMMENT_OR_BLANK.test(raw)) val += valueOf(raw, rarity);
            }
            const isCtor =
                m.kind === "constructor" || /^(?:constructor|new|__init__|init|default)$/i.test(m.name ?? "");
            return { m, val, isCtor, len: endLn - sp.start + 1 };
        })
        .sort((a, b) => b.val - a.val || Number(b.isCtor) - Number(a.isCtor) || b.len - a.len);
}

function tryFoldLargeContainerBlock({ root, graph, read, rarity, places, cuts, node, share }) {
    const containerSpan = parseNodeSpan(node);
    const containerLines = containerSpan ? containerSpan.end - containerSpan.start + 1 : 0;
    const rankedMembers = places
        .filter(({ node: m }) => m !== node && !CONTAINER_KINDS.has(m.kind) && contains(node, m) && !cuts.has(m))
        .slice(0, 2)
        .map(({ node: m }) => m);
    const tryFold = (members) => {
        if (!members.length) return null;
        return (
            foldedContainerCut(root, graph, node, members, share, { read, rarity }) ??
            (members.length > 1
                ? foldedContainerCut(root, graph, node, members.slice(0, 1), share, { read, rarity })
                : null)
        );
    };
    let folded = null;
    let bestMember = rankedMembers[0] ?? null;
    if (rankedMembers.length > 0) {
        folded = tryFold(rankedMembers);
    } else {
        const matchedChildren = scoreContainerChildren(graph, read, rarity, cuts, node)
            .filter((c) => c.val > 0)
            .map((c) => c.m);
        if (matchedChildren.length > 0) {
            folded = tryFold(matchedChildren.slice(0, 2));
            bestMember = matchedChildren[0];
        }
        if (!folded && containerLines > 100) {
            folded = foldedContainerCut(root, graph, node, [], share, { outlineOnly: true, read });
        }
    }
    return { folded, containerLines, bestMember };
}

function tryFoldClusterMembers(root, graph, read, rarity, cluster, share) {
    let usedMembers = cluster.focusMembers;
    let folded = foldedContainerCut(root, graph, cluster.container, usedMembers, share, { read, rarity });
    if (!folded && usedMembers.length > 1) {
        usedMembers = cluster.focusMembers.slice(0, 1);
        folded = foldedContainerCut(root, graph, cluster.container, usedMembers, share, { read, rarity });
    }
    return folded ? { folded, usedMembers } : null;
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
        isHint = false,
        allowSmallRepoComplete = false,
    } = {},
) {
    const scoreOf = new Map(places.map(({ node, score }) => [node.id, score]));
    const isExplicit = (name) => namedSet.has(name) || literalNames.has(name);
    const explicitSet = new Set([...namedSet, ...literalNames]);
    const cuts = new Map(),
        deferredWrappers = [],
        deferredSameFile = [],
        deferredOther = [],
        queued = new Set(),
        wrapperIds = new Set(),
        shownProdFiles = new Map(),
        foldedFocusIds = new Set(),
        attemptedClusterContainers = new Set();
    let left = budget,
        misses = 0;
    const minContainerMembers = isHint ? 2 : 3;

    const isProdPlace = (node) =>
        !(
            (!allowTests && (isTestPath(node.path) || TEST_SYMBOL_NAME.test(node.name ?? ""))) ||
            (!allowExamples && EXAMPLE_OR_BENCH_PATH.test(node.path))
        );
    const prodList = places.filter(({ node }) => isProdPlace(node));
    const top1ProdScore = prodList[0]?.score ?? 0;
    const clusterByMemberId = isHint ? buildContainerClusterMap(graph, prodList, minContainerMembers) : new Map();

    const shareFor = (count) => {
        const raw =
            count === 0
                ? Math.min(left, firstShareCap ?? Math.max(1900, Math.floor(budget * firstShareRatio)))
                : count <= 2
                  ? Math.min(left, Math.max(1500, Math.floor(budget * secondShareRatio)))
                  : Math.min(left, Math.max(1100, Math.floor(budget * restShareRatio)));
        return Math.min(left, raw);
    };

    const recordAddedNode = (node) => {
        if (isProdPlace(node)) shownProdFiles.set(node.path, (shownProdFiles.get(node.path) ?? 0) + 1);
    };

    const bestOtherProdFileScore = (firstPath) => {
        for (const { node: p, score: s } of prodList) {
            if (
                p.path !== firstPath &&
                !cuts.has(p) &&
                !foldedFocusIds.has(p.id) &&
                ![...cuts].some(([seen, cut]) => alreadyCovered(seen, cut, p))
            )
                return s;
        }
        return 0;
    };

    const tryAdd = (node) => {
        if (cuts.size >= maxBlocks) return false;
        const lines = read(node.path);
        if (
            !lines ||
            cuts.has(node) ||
            foldedFocusIds.has(node.id) ||
            [...cuts].some(([seen, cut]) => alreadyCovered(seen, cut, node)) ||
            (!isExplicit(node.name) &&
                [...cuts.keys()].filter((seen) => seen.name === node.name).length >= MAX_SAME_NAME)
        )
            return false;
        if (isWholeFile(node) && !(hasNonCommentTopLevel ? hasNonCommentTopLevel(node.path) : topLevel(node.path).size))
            return false;
        const share = shareFor(cuts.size);
        const completeFit = tryCompleteTopBody(lines, node, {
            cutsCount: cuts.size,
            left,
            share,
            budget,
            isHint,
            rarity,
            allowSmallRepoComplete,
        });
        if (completeFit) {
            cuts.set(node, completeFit.cut);
            left -= completeFit.bytes;
            recordAddedNode(node);
            return true;
        }
        let scored = null;
        let totalSpanLines = Infinity;
        if (!isWholeFile(node)) {
            const sp = parseNodeSpan(node);
            if (sp && sp.start <= lines.length) {
                const end = Math.min(sp.end, lines.length);
                totalSpanLines = end - sp.start + 1;
                scored = scoreSpanLines(lines, sp.start, end, rarity);
            }
        }
        const cutTo = (maxLines) =>
            isWholeFile(node)
                ? printLines(lines, best(topLevel(node.path), Math.min(maxLines, MAX_TOP_LEVEL_LINES)), 1, lines.length)
                : excerpt(lines, node, { maxLines, rarity, scored });
        const fit = fitBlock(node, cutTo, ANSWER_SIZES, left, share, totalSpanLines);
        if (fit) {
            cuts.set(node, fit.cut);
            left -= fit.bytes;
            recordAddedNode(node);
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
        const testish = !isProdPlace(node);
        if (testish && !isExplicit(node.name)) {
            deferredOther.push(node);
            continue;
        }
        if (foldedFocusIds.has(node.id)) continue;

        // Multi-file diversity guard in explore mode: stop one file from monopolizing all source slots
        // when another production file has a competitive match.
        if (
            !isHint &&
            !testish &&
            shownProdFiles.size === 1 &&
            shownProdFiles.has(node.path) &&
            !isExplicit(node.name)
        ) {
            const inSameFile = shownProdFiles.get(node.path) ?? 0;
            const otherScore = bestOtherProdFileScore(node.path);
            const shouldDefer =
                (inSameFile >= 2 && otherScore >= 0.55 * top1ProdScore) ||
                (inSameFile >= 1 && otherScore >= 0.65 * top1ProdScore && otherScore >= 0.78 * score);
            if (shouldDefer) {
                deferredSameFile.push(node);
                continue;
            }
        }

        const cluster = clusterByMemberId.get(node.id);
        if (cluster && !attemptedClusterContainers.has(cluster.container.id)) {
            attemptedClusterContainers.add(cluster.container.id);
            const res = tryFoldClusterMembers(root, graph, read, rarity, cluster, shareFor(cuts.size));
            if (
                res &&
                !cuts.has(cluster.container) &&
                ![...cuts].some(([seen, cut]) => alreadyCovered(seen, cut, cluster.container))
            ) {
                cuts.set(cluster.container, res.folded.cut);
                left -= res.folded.bytes;
                recordAddedNode(cluster.container);
                scoreOf.set(cluster.container.id, Math.max(scoreOf.get(cluster.container.id) ?? 0, score));
                for (const m of res.usedMembers) foldedFocusIds.add(m.id);
                continue;
            }
        }

        if (isLargeContainer(graph, node, minContainerMembers)) {
            const { folded, containerLines, bestMember } = tryFoldLargeContainerBlock({
                root,
                graph,
                read,
                rarity,
                places,
                cuts,
                node,
                share: shareFor(cuts.size),
            });
            if (folded && !cuts.has(node) && ![...cuts].some(([seen, cut]) => alreadyCovered(seen, cut, node))) {
                cuts.set(node, folded.cut);
                left -= folded.bytes;
                recordAddedNode(node);
                continue;
            }
            if (containerLines <= 100) {
                tryAdd(node);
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
                !isLargeContainer(graph, delegate, minContainerMembers) &&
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

    // Pass 2: fill remaining budget with deferred same-file symbols, wrappers, large containers, and test/example matches.
    misses = 0;
    for (const node of [...deferredSameFile, ...deferredWrappers.map((w) => w.node), ...deferredOther]) {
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
    return { shown: rows.map((row) => row.node), blocks, source: blocks.join("\n\n"), cuts };
}

/** `Owner.name(parameters)` without modifiers, on one line. */
function oneLine(node, maxSig = MAX_SIGNATURE, compact = false) {
    if (compact) return clip(labelOf(node), maxSig);
    const signature = (node.signature ?? "").replace(/\s+/g, " "),
        at = signature.indexOf(node.name);
    const text = labelOf(node) + (at < 0 ? "" : signature.slice(at + node.name.length));
    return clip(text, maxSig);
}

function inlineSymbolText(node, seenOwners, { wantRichSig, maxSig, compact }) {
    if (wantRichSig || !compact) return { text: oneLine(node, wantRichSig ? 48 : maxSig, false), addedOwner: "" };
    const label = labelOf(node);
    const rawName = node.name ?? "";
    const owner = node.owner ?? "";
    if (owner && rawName && label.startsWith(owner) && seenOwners.has(owner)) {
        return { text: clip(rawName, maxSig), addedOwner: "" };
    }
    const addedOwner = owner || (rawName && CONTAINER_KINDS.has(node.kind) ? rawName : "");
    return { text: clip(label, maxSig), addedOwner };
}

function isSkippedByShownList(skip, cutByNode, node) {
    return skip.some((seen) => {
        if (seen === node) return true;
        if (!contains(seen, node)) return false;
        const cut = cutByNode?.get(seen);
        return !cut?.folded || alreadyCovered(seen, cut, node);
    });
}

function listPlacesInline(
    { read, topLevel },
    places,
    skip,
    budget,
    {
        maxSig = MAX_SIGNATURE,
        maxSameName = Infinity,
        maxPerFile = 4,
        maxLineBytes = Infinity,
        fileFirst = false,
        compact = false,
        sigIds = null,
        maxRichSigs = 4,
        cutByNode = null,
    },
) {
    const byFile = new Map(),
        listed = new Set(),
        sameName = new Map();
    let used = 0,
        richSigs = 0;

    const runPass = (mode, passBudget, maxFilesInPass, passMaxPerFile = maxPerFile) => {
        let misses = 0;
        for (const { node } of places) {
            if (listed.has(node) || isSkippedByShownList(skip, cutByNode, node)) continue;
            if (!isWholeFile(node) && (sameName.get(node.name) ?? 0) >= maxSameName) continue;
            const entry = byFile.get(node.path);
            if (mode === "new" && (entry || byFile.size >= maxFilesInPass)) continue;
            if (mode === "existing" && !entry) continue;
            const [at] = isWholeFile(node) ? best(topLevel(node.path), 1) : [];
            if (isWholeFile(node) && !at && (entry || skip.some((seen) => seen.path === node.path))) continue;
            if (entry && entry.inlineItems.length + entry.extraLines.length >= passMaxPerFile) continue;
            let bytes = 0;
            if (!isWholeFile(node)) {
                const wantRichSig = compact && sigIds?.has(node.id) && richSigs < maxRichSigs && used < budget - 320;
                const seenOwners = entry ? entry.seenOwners : new Set();
                const isFirstInline = !entry || entry.inlineItems.length === 0;
                const { text: symText, addedOwner } = inlineSymbolText(node, seenOwners, {
                    wantRichSig,
                    maxSig,
                    compact,
                });
                const inlineItem = isFirstInline ? `${node.span.replaceAll("L", "")} ${symText}` : symText;
                const itemBytes = Buffer.byteLength(inlineItem);
                if (!isFirstInline && entry.headBytes + 2 + itemBytes > maxLineBytes) continue;
                bytes = entry ? 2 + itemBytes : Buffer.byteLength(node.path) + 2 + itemBytes + 1;
                if (used + bytes > passBudget) {
                    if (++misses >= 6 || passBudget - used < 12) break;
                    continue;
                }
                if (wantRichSig) richSigs++;
                if (addedOwner) seenOwners.add(addedOwner);
                if (!entry) {
                    byFile.set(node.path, {
                        inlineItems: [inlineItem],
                        extraLines: [],
                        seenOwners,
                        headBytes: Buffer.byteLength(node.path) + 2 + itemBytes,
                    });
                } else {
                    entry.inlineItems.push(inlineItem);
                    entry.headBytes += 2 + itemBytes;
                }
            } else {
                const topRaw = at ? read(node.path)[at - 1] : "";
                const topWidth = COMMENT_OR_BLANK.test(topRaw) ? maxSig : Math.max(maxSig, 96);
                const extraLine = at ? `  ${at}  ${clip(topRaw.trim(), topWidth)}` : "";
                bytes =
                    (entry ? 0 : Buffer.byteLength(node.path) + 1) + (extraLine ? Buffer.byteLength(extraLine) + 1 : 0);
                if (used + bytes > passBudget) {
                    if (++misses >= 6 || passBudget - used < 12) break;
                    continue;
                }
                const target = entry ?? {
                    inlineItems: [],
                    extraLines: [],
                    seenOwners: new Set(),
                    headBytes: Buffer.byteLength(node.path),
                };
                if (!entry) byFile.set(node.path, target);
                if (extraLine) target.extraLines.push(extraLine);
            }
            used += bytes;
            listed.add(node);
            if (!isWholeFile(node)) sameName.set(node.name, (sameName.get(node.name) ?? 0) + 1);
        }
    };

    if (fileFirst) {
        const pass1Files = Math.max(6, Math.floor(budget / 85));
        runPass("new", Math.floor(budget * 0.72), pass1Files, 1);
        runPass("existing", budget, Infinity, Math.min(2, maxPerFile));
    }
    runPass("any", budget, Infinity, maxPerFile);
    if (fileFirst && Number.isFinite(maxPerFile) && budget - used >= 40) {
        runPass("any", budget, Infinity, maxPerFile * 2);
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
        maxLineBytes = Infinity,
        fileFirst = false,
        compact = false,
        inline = false,
        sigIds = null,
        maxRichSigs = 4,
        cutByNode = null,
    } = {},
) {
    if (inline) {
        return listPlacesInline({ read, topLevel }, places, skip, budget, {
            maxSig,
            maxSameName,
            maxPerFile,
            maxLineBytes,
            fileFirst,
            compact,
            sigIds,
            maxRichSigs,
            cutByNode,
        });
    }
    const byFile = new Map(),
        listed = new Set(),
        sameName = new Map();
    let used = 0,
        richSigs = 0;
    for (const { node } of places) {
        if (isSkippedByShownList(skip, cutByNode, node)) continue;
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
    { inline = false, fileFirst = false, maxPerFile = Infinity, maxRichSigs = 4, cutByNode = null } = {},
) {
    return listPlaces(view, places, shown, budget, {
        compact,
        inline,
        fileFirst,
        maxPerFile,
        sigIds,
        maxRichSigs,
        cutByNode,
    }).text;
}

const describe = (nodes) =>
    nodes.map((node) => ({ name: labelOf(node), kind: node.kind, file: node.path, span: node.span }));

function nonTestCallInDegree(idx, id) {
    let n = 0;
    for (const e of idx.inEdges.get(id) ?? []) {
        if (relationWeight(e) <= 0) continue;
        const src = idx.nodeById.get(e.source);
        if (src && isSymbol(src) && !isTestish(src)) n++;
    }
    return n;
}

function buildSingleSymbolFlowSteps(graph, idx, targetNodes) {
    const ordered = [...targetNodes].sort(
        (a, b) =>
            Number(Boolean(b.exported)) - Number(Boolean(a.exported)) ||
            nonTestCallInDegree(idx, b.id) - nonTestCallInDegree(idx, a.id) ||
            (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    );
    const primary = ordered[0];
    const startSet = withMembers(graph, [primary]);
    const startIds = new Set(startSet.map((n) => n.id));
    const upMap = followCalls(idx, startSet, "source", 3);
    const upCandidates = [];
    for (const id of upMap.keys()) {
        if (startIds.has(id)) continue;
        const path = trail(idx, upMap, id);
        const rootNode = path[0];
        if (!rootNode) continue;
        upCandidates.push({
            id,
            path,
            isEntry: nonTestCallInDegree(idx, rootNode.id) === 0,
            exported: Boolean(rootNode.exported),
            depth: path.length,
        });
    }
    upCandidates.sort(
        (a, b) =>
            Number(b.isEntry) - Number(a.isEntry) ||
            Number(b.exported) - Number(a.exported) ||
            b.depth - a.depth ||
            (a.path[0].path < b.path[0].path ? -1 : a.path[0].path > b.path[0].path ? 1 : 0),
    );

    const downMap = followCalls(idx, startSet, "target", 2);
    const downCandidates = [];
    for (const id of downMap.keys()) {
        if (startIds.has(id)) continue;
        const path = trail(idx, downMap, id).reverse();
        const sinkNode = path.at(-1);
        if (!sinkNode) continue;
        downCandidates.push({
            id,
            path,
            depth: path.length,
            inDeg: nonTestCallInDegree(idx, sinkNode.id),
        });
    }
    downCandidates.sort(
        (a, b) =>
            b.depth - a.depth ||
            b.inDeg - a.inDeg ||
            (a.path.at(-1).path < b.path.at(-1).path ? -1 : a.path.at(-1).path > b.path.at(-1).path ? 1 : 0),
    );

    const bestUp = upCandidates[0]?.path ?? null;
    const bestDown = downCandidates[0]?.path ?? null;
    const mainPath = [];
    const seenMain = new Set();
    const pushUnique = (n) => {
        if (n && !seenMain.has(n.id)) {
            seenMain.add(n.id);
            mainPath.push(n);
        }
    };
    if (bestUp) for (const n of bestUp) pushUnique(n);
    else pushUnique(primary);
    if (bestDown) for (const n of bestDown) pushUnique(n);

    const steps = [{ path: mainPath }];
    const altUp = upCandidates.find((c) => c.path[0].id !== bestUp?.[0]?.id && !seenMain.has(c.path[0].id));
    if (altUp) steps.push({ path: altUp.path });
    const altDown = downCandidates.find(
        (c) => c.path.at(-1).id !== bestDown?.at(-1)?.id && !seenMain.has(c.path.at(-1).id),
    );
    if (altDown) steps.push({ path: altDown.path });
    return { primary, mainPath, steps };
}

/** Compact 1-line upstream -> [target] -> downstream flow cue when depth >= 3. */
function compactFlowCue(graph, idx, target, maxBytes = 140) {
    if (!target || isWholeFile(target) || maxBytes < 40) return "";
    const { mainPath } = buildSingleSymbolFlowSteps(graph, idx, [target]);
    if (mainPath.length < 3) return "";
    const parts = mainPath.map((n) => (n.id === target.id ? `[${labelOf(n)}]` : labelOf(n)));
    const line = `Flow: ${parts.join(" -> ")}`;
    return Buffer.byteLength(line, "utf8") <= maxBytes ? line : truncateUtf8Bytes(line, maxBytes, "…");
}

/** Compact 1-line sibling implementation parity cue (`Siblings: a.ts:42#fn, b.ts:38#fn`, <= 180 B). */
function compactSiblingCue(graph, _idx, targets, shown = [], maxBytes = MAX_SIBLINGS_BYTES) {
    const targetList = Array.isArray(targets) ? targets : targets ? [targets] : [];
    const prodTargets = targetList.filter((n) => n && !isWholeFile(n) && !isTestish(n));
    if (!prodTargets.length || maxBytes < 40) return "";
    const excludeIds = new Set(shown.map((n) => n.id));
    for (const t of prodTargets) excludeIds.add(t.id);
    const excludeFiles = new Set(shown.map((n) => n.path));
    for (const t of prodTargets) excludeFiles.add(t.path);
    const siblings = findParallelSiblingImpls(graph, prodTargets, {
        maxItems: 3,
        excludeIds,
        excludeFiles,
    });
    return formatParallelSiblingsStrip(siblings, { maxBytes: Math.min(MAX_SIBLINGS_BYTES, maxBytes) });
}

/** Single-symbol `--flow`: entrypoint -> target -> sink execution slice reusing followCalls + describePath + assemble. */
function answerSymbolFlow({ root, graph, idx, budget, title }, targetNodes) {
    const { mainPath, steps } = buildSingleSymbolFlowSteps(graph, idx, targetNodes);
    const rows = describePath(idx, steps);
    const notes = mainPath.length <= 1 ? ["No static callers or callees found for this symbol."] : [];
    const heading = mainPath.length > 1 ? "Execution flow:" : "Symbol:";
    return {
        mode: "path",
        symbols: describe(rows.map(({ node }) => node)),
        text: assemble({ root, idx, title, heading, rows, notes, budget }),
    };
}

/** One symbol, file or line range: its source with callers and callees (plus optional 1-line flow/sibling cue). */
function answerSymbol(context, nodes, range) {
    let text = describeSymbol(context, nodes, range);
    if (!context.isHint && !range && nodes.length >= 1 && !isWholeFile(nodes[0])) {
        const rem = context.budget - Buffer.byteLength(text, "utf8") - 2;
        if (rem >= 48) {
            const cue =
                compactFlowCue(context.graph, context.idx, nodes[0], Math.min(140, rem)) ||
                compactSiblingCue(context.graph, context.idx, nodes[0], nodes, Math.min(140, rem));
            if (cue) {
                const candidate = `${text.trimEnd()}\n\n${cue}\n`;
                if (Buffer.byteLength(candidate, "utf8") <= context.budget) text = candidate;
            }
        }
    }
    return {
        mode: "symbol",
        symbols: describe(nodes),
        text,
    };
}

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

function addBarrelReexportFiles(idx, directImports, candFiles) {
    for (const impPath of directImports) {
        if (candFiles.size >= 18) break;
        const isBarrel = BARREL_TYPE_FILE_RE.test(impPath);
        for (const edge of idx.outEdges.get(impPath) ?? []) {
            if (candFiles.size >= 18) break;
            if (edge.broken) continue;
            if (edge.relation !== "reexports" && !(isBarrel && edge.relation === "imports")) continue;
            const target = idx.nodeById.get(edge.target);
            if (target?.path && !isTestPath(target.path)) candFiles.add(target.path);
        }
    }
}

function addSameDirPackageFiles(graph, nodePath, candFiles) {
    if (!nodePath.endsWith(".go") && !nodePath.endsWith(".rs")) return;
    const ext = nodePath.endsWith(".rs") ? ".rs" : ".go";
    const dir = posix.dirname(nodePath);
    for (const path of graph._nodesByPath?.keys() ?? []) {
        if (candFiles.size >= 18) break;
        if (path.endsWith(ext) && posix.dirname(path) === dir && !isTestPath(path)) candFiles.add(path);
    }
}

function collectImportedTypeFiles(graph, idx, node) {
    const candFiles = new Set([node.path]);
    const directImports = [];
    for (const edge of idx.outEdges.get(node.path) ?? []) {
        if (edge.broken || (edge.relation !== "imports" && edge.relation !== "reexports")) continue;
        const target = idx.nodeById.get(edge.target);
        if (target?.path && !candFiles.has(target.path)) {
            candFiles.add(target.path);
            directImports.push(target.path);
        }
    }
    addBarrelReexportFiles(idx, directImports, candFiles);
    addSameDirPackageFiles(graph, node.path, candFiles);
    return candFiles;
}

function extractNodeTypeTokens(node, lines) {
    const span = parseNodeSpan(node);
    const sigEnd = span && lines.length ? signatureEnd(lines, span.start, Math.min(span.end, lines.length), 6) : 0;
    const sigSlice = span && sigEnd >= span.start ? lines.slice(span.start - 1, sigEnd) : [];
    const sigText = [node.signature ?? "", ...sigSlice].join(" ");
    const bodySlice = span ? lines.slice(span.start - 1, Math.min(span.end, span.start + 59)) : [];
    return {
        sigTokens: new Set(sigText.match(/\b[A-Za-z_][A-Za-z0-9_]{2,}\b/g) ?? []),
        bodyTokens: new Set(`${sigText} ${bodySlice.join(" ")}`.match(/\b[A-Za-z_][A-Za-z0-9_]{2,}\b/g) ?? []),
    };
}

function scanNodeTypeEdges(idx, node, order, record) {
    for (const edge of idx.outEdges.get(node.id) ?? []) {
        if (edge.broken) continue;
        const target = idx.nodeById.get(edge.target);
        if (!target) continue;
        const isTypeClass =
            target.kind === "class" && (edge.typeOnly || edge.relation === "extends" || edge.relation === "implements");
        if (TYPE_DEF_KINDS.has(target.kind) || isTypeClass) record(target, order, Boolean(edge.typeOnly));
    }
}

function scanImportedTypeDecls(graph, idx, read, node, order, record) {
    const { sigTokens, bodyTokens } = extractNodeTypeTokens(node, read(node.path) ?? []);
    if (!bodyTokens.size) return;
    let scanned = 0;
    for (const file of collectImportedTypeFiles(graph, idx, node)) {
        if (++scanned > 18) break;
        for (const candidate of graph._nodesByPath?.get(file) ?? []) {
            if (TYPE_DEF_KINDS.has(candidate.kind) && bodyTokens.has(candidate.name)) {
                record(candidate, order, sigTokens.has(candidate.name));
            } else if (candidate.kind === "class" && sigTokens.has(candidate.name)) {
                record(candidate, order, true);
            }
        }
    }
}

function collectReferencedTypes(graph, idx, read, shown) {
    const shownIds = new Set(shown.map((n) => n.id));
    const isCovered = (target) => shownIds.has(target.id) || shown.some((seen) => contains(seen, target));
    const found = new Map();
    const record = (target, order, isSig = false) => {
        if (!isSymbol(target) || isTestish(target) || isCovered(target)) return;
        const prev = found.get(target.id);
        if (prev) {
            prev.count++;
            if (isSig) prev.isSig = true;
        } else {
            found.set(target.id, { node: target, count: 1, order, isSig });
        }
    };
    for (const [order, node] of shown.entries()) {
        scanNodeTypeEdges(idx, node, order, record);
        scanImportedTypeDecls(graph, idx, read, node, order, record);
    }
    return [...found.values()].sort(
        (a, b) =>
            Number(b.isSig) - Number(a.isSig) ||
            b.count - a.count ||
            a.order - b.order ||
            (a.node.path < b.node.path ? -1 : a.node.path > b.node.path ? 1 : 0),
    );
}

/** Compact 1-line definitions of local/imported types/structs/interfaces referenced by `shown` symbols. */
function referencedTypesSection(
    graph,
    idx,
    read,
    shown,
    maxBytes = MAX_TYPES_BYTES,
    maxTypes = 5,
    maxLine = MAX_TYPE_LINE,
    enrichCache = null,
) {
    if (!shown.length || maxBytes < 60) return "";
    const ranked = enrichCache
        ? (enrichCache.types ??= collectReferencedTypes(graph, idx, read, shown))
        : collectReferencedTypes(graph, idx, read, shown);
    if (!ranked.length) return "";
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

function collectExternalCallSites(idx, read, shown) {
    const prodShown = shown.filter((n) => !isTestish(n) && !isWholeFile(n)).slice(0, 2);
    if (!prodShown.length) return [];
    const shownIds = new Set(shown.map((n) => n.id));
    const candidates = [];
    const seenLoc = new Set();
    for (const [rankIdx, target] of prodShown.entries()) {
        for (const edge of idx.inEdges.get(target.id) ?? []) {
            if (edge.broken || edge.typeOnly || edge.relation === "contains" || edge.relation === "imports") continue;
            if (relationWeight(edge) <= 0) continue;
            const src = idx.nodeById.get(edge.source);
            if (!src?.path || isTestish(src) || shownIds.has(src.id) || shown.some((s) => contains(s, src))) continue;
            const site = edge.sites?.[0] ?? edge.line ?? parseNodeSpan(src)?.start ?? null;
            if (!site) continue;
            const locKey = `${src.path}:${site}`;
            if (seenLoc.has(locKey)) continue;
            const codeLine = String(read(src.path)?.[site - 1] ?? "")
                .trim()
                .replace(/\s+/g, " ");
            if (!codeLine || COMMENT_OR_BLANK.test(codeLine) || IMPORT_ONLY_LINE_RE.test(codeLine)) continue;
            seenLoc.add(locKey);
            candidates.push({
                path: src.path,
                site,
                codeLine,
                external: src.path !== target.path,
                isCall: CALL_RELATIONS.has(edge.relation),
                rankIdx,
            });
        }
    }
    candidates.sort(
        (a, b) =>
            Number(b.external) - Number(a.external) ||
            Number(b.isCall) - Number(a.isCall) ||
            a.rankIdx - b.rankIdx ||
            (a.path < b.path ? -1 : a.path > b.path ? 1 : a.site - b.site),
    );
    return candidates;
}

/** Compact 1-line external caller call-site contract strip for top production symbols. */
function externalCallersSection(
    idx,
    read,
    shown,
    maxBytes = MAX_CALLERS_BYTES,
    maxCallers = 2,
    maxLine = 80,
    enrichCache = null,
) {
    if (!shown.length || maxBytes < 60) return "";
    const candidates = enrichCache
        ? (enrichCache.callers ??= collectExternalCallSites(idx, read, shown))
        : collectExternalCallSites(idx, read, shown);
    if (!candidates.length) return "";
    const picked = [];
    const seenFiles = new Set();
    for (const c of candidates) {
        if (picked.length >= maxCallers) break;
        if (!seenFiles.has(c.path)) {
            seenFiles.add(c.path);
            picked.push(c);
        }
    }
    for (const c of candidates) {
        if (picked.length >= maxCallers) break;
        if (!picked.includes(c)) picked.push(c);
    }
    const out = ["Callers:"];
    let used = Buffer.byteLength(out[0]);
    for (const c of picked) {
        const line = `  caller: ${c.path}:${c.site} | ${clip(c.codeLine, maxLine)}`;
        const bytes = Buffer.byteLength(line) + 1;
        if (used + bytes > maxBytes) {
            if (out.length === 1) {
                const avail = maxBytes - used - 1;
                if (avail >= 36) out.push(truncateUtf8Bytes(line, avail, "…"));
            }
            break;
        }
        out.push(line);
        used += bytes;
    }
    return out.length > 1 ? out.join("\n") : "";
}

const RUST_INLINE_TEST_SOURCE_RE = /#\[(?:cfg\(test\)|(?:[A-Za-z0-9_:]+::)?(?:test|rstest)\b)/;

function isRunnableCoupledTest(relPath, root = null, kind = null) {
    const norm = toPosixPath(relPath).replace(/^\.\//, "");
    const base = posix.basename(norm);
    const isInlineRust = kind === "inline_rust_test" && norm.endsWith(".rs");
    if (!norm || (!isTestPath(norm) && !isInlineRust) || NON_RUNNABLE_TEST_BASE_RE.test(base)) return false;
    if (HELPER_DIR_RE.test(norm) && !NAMED_AS_TEST_RE.test(base)) return false;
    if (/\.(?:py|go)$/.test(base) && !/^tests?[_.]|_test\.\w+$/.test(base)) return false;
    if (norm.endsWith(".rs")) {
        if (resolveCargoTestTarget(root, norm)?.runnable === false) return false;
        const rustInteg = !/(?:^|\/)src\//.test(norm) ? /(?:^|\/)tests\/(.+)\.rs$/.exec(norm) : null;
        if (rustInteg && rustInteg[1].includes("/") && !/^[^/]+\/main$/.test(rustInteg[1])) return false;
    }
    return true;
}

function rankCoupledTestFiles(root, graph, prod, read = null) {
    const links = linkTestsForGraph(graph);
    const tierRank = { symbol_call: 3, inline_rust_test: 2.5, module_import: 2, stem_companion: 1 };
    const scores = new Map();
    const recordEntry = (node, rankIdx, testFile, kind) => {
        if (!isRunnableCoupledTest(testFile, root, kind)) return;
        const prodStem = canonicalFileStem(node.path);
        const weight = 1 / (rankIdx + 1);
        const stemBonus = prodStem.length >= 2 && canonicalFileStem(testFile) === prodStem ? 0.5 : 0;
        const tier = (tierRank[kind] ?? 1) + stemBonus;
        const rankScore = tier / (1 + rankIdx * 0.35);
        const isExampleTest = /(?:^|[_.-])example[_.-]?test\./i.test(posix.basename(testFile));
        const isCompanionOrInline = kind === "stem_companion" || kind === "inline_rust_test";
        const prev = scores.get(testFile);
        if (!prev) {
            scores.set(testFile, {
                bestScore: rankScore,
                weight,
                isExampleTest,
                prodFile: node.path,
                kind,
                isCompanionOrInline,
            });
        } else {
            if (rankScore > prev.bestScore) {
                prev.bestScore = rankScore;
                prev.prodFile = node.path;
                prev.kind = kind;
            }
            if (isCompanionOrInline) prev.isCompanionOrInline = true;
            prev.weight += weight;
        }
    };
    const checkedInlineRs = new Set();
    for (const [rankIdx, node] of prod.entries()) {
        const entries = isWholeFile(node)
            ? links.testsForFile(node.path)
            : links.testsForSymbol(node.id, node.path, true);
        let sawInline = false;
        for (const { testFile, kind } of entries) {
            if (kind === "inline_rust_test" && testFile === node.path) sawInline = true;
            recordEntry(node, rankIdx, testFile, kind);
        }
        if (
            !sawInline &&
            read &&
            node.path.endsWith(".rs") &&
            !isTestPath(node.path) &&
            !checkedInlineRs.has(node.path)
        ) {
            checkedInlineRs.add(node.path);
            const lines = read(node.path);
            if (lines?.some((ln) => RUST_INLINE_TEST_SOURCE_RE.test(ln))) {
                recordEntry(node, rankIdx, node.path, "inline_rust_test");
            }
        }
    }
    const allTests = [...scores.entries()]
        .sort(
            (a, b) =>
                Number(a[1].isExampleTest) - Number(b[1].isExampleTest) ||
                b[1].bestScore - a[1].bestScore ||
                b[1].weight - a[1].weight ||
                (a[0] < b[0] ? -1 : 1),
        )
        .map(([file]) => file);
    const companionOrInlineTests = allTests.filter((tf) => scores.get(tf)?.isCompanionOrInline);
    return { allTests, scores, companionOrInlineTests };
}

/** Extracts 1-2 highest-BM25 test functions, compact assertions, and a runnable `plexer test` single-test filter. */
function coupledTestContractsSection(
    root,
    read,
    topTest,
    prod,
    { queryTerms = [], maxBytes = MAX_TEST_CONTRACTS_BYTES } = {},
) {
    if (!topTest || !read || maxBytes < 80) return "";
    const lines = read(topTest);
    if (!lines?.length) return "";
    const symbolNames = prod.map((n) => n.name).filter(Boolean);
    const tight = maxBytes <= 260;
    const contracts = extractTopTestContracts(lines, {
        queryTerms,
        symbolNames,
        maxTests: tight ? 1 : 2,
        maxAssertionsPerTest: tight ? 1 : 2,
        maxLineLen: tight ? 84 : 92,
    });
    if (!contracts.length) return "";
    const runner = detectTestRunner(root);
    const filterCmd = formatSingleTestFilterCommand(runner?.kind, topTest, contracts[0].name);
    const filterLine = filterCmd ? `  Run: ${filterCmd}` : "";
    const filterReserve = filterLine ? Buffer.byteLength(filterLine) + 1 : 0;
    const out = [`Test contracts (${topTest}):`];
    let used = Buffer.byteLength(out[0]);
    for (const c of contracts) {
        const entryLines = c.assertions.length
            ? c.assertions.map((a, idx) => (idx === 0 ? `  ${c.name}: ${a}` : `    ${a}`))
            : [`  ${c.name} (L${c.line})`];
        for (const el of entryLines) {
            const bytes = Buffer.byteLength(el) + 1;
            if (used + bytes > maxBytes - filterReserve) break;
            out.push(el);
            used += bytes;
        }
    }
    if (filterLine && used + filterReserve <= maxBytes) {
        out.push(filterLine);
    }
    return out.length > 1 ? out.join("\n") : "";
}

function formatPlexerHintTestLine(
    root,
    topTest,
    prod,
    { maxBytes, read, queryTerms, includeFilter, companionOrInlineTests = [], enrichCache = null },
) {
    if (includeFilter && read) {
        let topFn;
        if (enrichCache && "topTestFn" in enrichCache) {
            topFn = enrichCache.topTestFn;
        } else {
            topFn =
                extractTopTestContracts(read(topTest), {
                    queryTerms,
                    symbolNames: prod.map((n) => n.name).filter(Boolean),
                    maxTests: 1,
                    maxAssertionsPerTest: 0,
                })[0] ?? null;
            if (enrichCache) enrichCache.topTestFn = topFn;
        }
        if (topFn?.name) {
            const filterCmd = formatSingleTestFilterCommand(detectTestRunner(root)?.kind, topTest, topFn.name);
            const filteredLine = `Tests: ${topTest} -> ${filterCmd}`;
            if (Buffer.byteLength(filteredLine) <= maxBytes) return filteredLine;
            const shortFilteredLine = `Tests: ${posix.basename(topTest)} -> ${filterCmd}`;
            if (Buffer.byteLength(shortFilteredLine) <= maxBytes) return shortFilteredLine;
            const bareFilteredLine = `Tests: ${filterCmd}`;
            if (Buffer.byteLength(bareFilteredLine) <= maxBytes) return bareFilteredLine;
        }
    }
    if (companionOrInlineTests.length >= 2) {
        const extraCount = companionOrInlineTests.length - 1;
        const candidates = [
            `Tests: ${companionOrInlineTests.slice(0, 2).join(", ")} -> plexer test`,
            `Tests: ${topTest} (+${extraCount} more) -> plexer test`,
            `Tests: ${posix.basename(topTest)} (+${extraCount} more) -> plexer test`,
            `Tests: ${topTest} -> plexer test`,
            "Tests: plexer test",
        ];
        for (const cand of candidates) {
            if (Buffer.byteLength(cand) <= maxBytes) return cand;
        }
    }
    const line = `Tests: ${topTest} -> plexer test ${topTest}`;
    if (Buffer.byteLength(line) <= maxBytes) return line;
    const shortLine = `Tests: ${posix.basename(topTest)} -> plexer test ${topTest}`;
    if (Buffer.byteLength(shortLine) <= maxBytes) return shortLine;
    const bareCmd = `Tests: plexer test ${topTest}`;
    if (Buffer.byteLength(bareCmd) <= maxBytes) return bareCmd;
    const fallback = `Tests: ${topTest}`;
    return Buffer.byteLength(fallback) <= maxBytes ? fallback : truncateUtf8Bytes(fallback, maxBytes, "…");
}

function formatRunnerTestsFooter(root, allTests, maxBytes, singleLine) {
    const runner = detectTestRunner(root);
    for (let k = Math.min(singleLine ? 1 : 3, allTests.length); k >= 1; k--) {
        const picked = allTests.slice(0, k);
        const extra = !singleLine && allTests.length > k ? ` (+${allTests.length - k} more)` : "";
        const filesText = `${picked.join(", ")}${extra}`;
        const cmd = formatTargetedTestCommand(runner, picked, root);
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

/** Compact 1-2 line footer naming coupled test files and a targeted runnable test command. */
function coupledTestsFooter(
    root,
    graph,
    shown,
    maxBytes = MAX_TESTS_BYTES,
    {
        singleLine = false,
        plexerTest = false,
        read = null,
        queryTerms = [],
        includeFilter = true,
        enrichCache = null,
    } = {},
) {
    if (!shown.length || maxBytes < 48) return "";
    const prod = shown.filter((node) => !isTestPath(node.path));
    if (!prod.length) return "";
    const { allTests, companionOrInlineTests } = enrichCache
        ? (enrichCache.coupledTests ??= rankCoupledTestFiles(root, graph, prod, read))
        : rankCoupledTestFiles(root, graph, prod, read);
    if (!allTests.length) return "";
    if (plexerTest) {
        const topTest = allTests[0];
        return formatPlexerHintTestLine(root, topTest, prod, {
            maxBytes,
            read,
            queryTerms,
            includeFilter,
            companionOrInlineTests,
            enrichCache,
        });
    }
    return formatRunnerTestsFooter(root, allTests, maxBytes, singleLine);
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
    const top1Node = prodPlaces[0]?.node ?? places[0].node;
    const top1Score = prodPlaces[0]?.score ?? places[0].score;
    const top2Score = prodPlaces[1]?.score ?? places[1]?.score ?? 0;
    const top5Score = prodPlaces[4]?.score ?? 0;
    const nextFileScore = prodPlaces.find(({ node }) => node.path !== top1Node.path)?.score ?? 0;
    const concentrated = top5Score <= 0 || top1Score >= 1.48 * top5Score;
    const topBudgetEstimate =
        places.length > 1 && avail >= 800
            ? isHint
                ? effectiveBudget >= 2400
                    ? hasNamed
                        ? concentrated
                            ? 190
                            : 215
                        : concentrated
                          ? 190
                          : 340
                    : 0
                : Math.min(Math.floor(avail * (hasNamed ? 0.058 : TOP_MAP_SHARE)), hasNamed ? 460 : MAX_TOP_MAP_BYTES)
            : 0;
    const exploreFurtherReserve =
        !isHint && effectiveBudget >= 7000 && places.length > 6
            ? EXPLORE_FURTHER_FLOOR_BYTES + MAX_EXPLORE_ENRICH_BYTES
            : 0;
    const sourceBudget = isHint
        ? Math.min(
              Math.floor(avail * (hasNamed ? 0.75 : 0.69)),
              Math.max(300, avail - topBudgetEstimate - (hasNamed ? 440 : 470)),
          )
        : Math.min(
              Math.floor(Math.max(300, avail - topBudgetEstimate) * SOURCE_SHARE),
              exploreFurtherReserve
                  ? Math.max(300, avail - topBudgetEstimate - exploreFurtherReserve)
                  : Math.floor(Math.max(300, avail - topBudgetEstimate) * SOURCE_SHARE),
          );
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

function collectRelatedSigIds(idx, shown, prodPlaces) {
    const relatedSigIds = new Set();
    const shownPaths = new Set(shown.map((n) => n.path));
    for (const node of shown) {
        for (const e of idx.outEdges.get(node.id) ?? []) if (relationWeight(e) > 0) relatedSigIds.add(e.target);
        for (const e of idx.inEdges.get(node.id) ?? []) if (relationWeight(e) > 0) relatedSigIds.add(e.source);
    }
    for (const { node } of prodPlaces.slice(0, 12)) if (shownPaths.has(node.path)) relatedSigIds.add(node.id);
    return relatedSigIds;
}

function buildExploreTestContracts(root, graph, read, shown, queryTerms, availBytes) {
    const contractCap = Math.min(MAX_TEST_CONTRACTS_BYTES, Math.max(0, availBytes));
    if (contractCap < 80) return "";
    const prod = shown.filter((node) => !isTestPath(node.path));
    const { allTests } = prod.length ? rankCoupledTestFiles(root, graph, prod, read) : { allTests: [] };
    if (!allTests[0]) return "";
    return coupledTestContractsSection(root, read, allTests[0], prod, { queryTerms, maxBytes: contractCap });
}

function buildEnrichedSections({
    root,
    graph,
    idx,
    read,
    isHint,
    isFlowQuery = false,
    effectiveBudget,
    headerPad,
    headBytes,
    topSection,
    source,
    shown,
    prodPlaces,
    hasFurtherCandidates = false,
    queryTerms = [],
    enrichCache = null,
}) {
    const allowEnrich = shown.length > 0 && effectiveBudget >= 2400;
    const sectionBytes = (s) => (s ? Buffer.byteLength(s) + 2 : 0);
    let used = headBytes + sectionBytes(topSection) + sectionBytes(source);
    const remBudget = () => Math.max(0, effectiveBudget - used - headerPad);

    if (isHint) {
        const typesCap = allowEnrich ? Math.min(130, remBudget()) : 0;
        const typesSection =
            typesCap >= 60 ? referencedTypesSection(graph, idx, read, shown, typesCap, 2, 85, enrichCache) : "";
        used += sectionBytes(typesSection);

        // Reserve up to 160 B for Turn-0 Callers before furtherPlaces so Callers: fires when callers exist.
        const callersCap = allowEnrich ? Math.min(HINT_CALLERS_CAP_BYTES, remBudget()) : 0;
        const callersSection =
            callersCap >= 60 ? externalCallersSection(idx, read, shown, callersCap, 2, 72, enrichCache) : "";
        used += sectionBytes(callersSection);

        // Default Turn-0 Tests: to whole-file `plexer test <topTest>` (or bare `plexer test` on multi-companion).
        const testsCap = allowEnrich ? Math.min(HINT_TESTS_CAP_BYTES, remBudget()) : 0;
        const testsSection =
            testsCap >= 48
                ? coupledTestsFooter(root, graph, shown, testsCap, {
                      singleLine: true,
                      plexerTest: true,
                      read,
                      queryTerms,
                      includeFilter: false,
                      enrichCache,
                  })
                : "";
        used += sectionBytes(testsSection);

        const sibTargets = shown.filter((n) => !isTestish(n) && !isWholeFile(n)).slice(0, 2);
        const sibCap = allowEnrich ? Math.min(HINT_SIBLINGS_CAP_BYTES, Math.max(0, remBudget() - 96)) : 0;
        const cueSection =
            sibCap >= 48 && sibTargets.length ? compactSiblingCue(graph, idx, sibTargets, shown, sibCap) : "";
        used += sectionBytes(cueSection);

        return {
            typesSection,
            callersSection,
            testContractsSection: "",
            testsSection,
            cueSection,
            relatedSigIds: null,
            usedBytes: used,
        };
    }

    // Explore mode: cap total enrichments <= 860 B while protecting >= 1450 B floor for Further places at 8 KB.
    const furtherFloor = effectiveBudget >= 7000 && hasFurtherCandidates ? EXPLORE_FURTHER_FLOOR_BYTES : 0;
    const enrichTotalCap = allowEnrich
        ? Math.min(MAX_EXPLORE_ENRICH_BYTES, Math.max(0, remBudget() - furtherFloor))
        : 0;
    let enrichUsed = 0;
    const enrichRem = () => Math.max(0, Math.min(enrichTotalCap - enrichUsed, remBudget() - furtherFloor));

    const typesCap = Math.min(MAX_TYPES_BYTES, enrichRem());
    const typesSection =
        typesCap >= 60 ? referencedTypesSection(graph, idx, read, shown, typesCap, 4, MAX_TYPE_LINE) : "";
    const typesBytes = sectionBytes(typesSection);
    used += typesBytes;
    enrichUsed += typesBytes;

    const callersCap = Math.min(MAX_CALLERS_BYTES, enrichRem());
    const callersSection = callersCap >= 60 ? externalCallersSection(idx, read, shown, callersCap, 2, 80) : "";
    const callersBytes = sectionBytes(callersSection);
    used += callersBytes;
    enrichUsed += callersBytes;

    const contractCap = Math.min(MAX_TEST_CONTRACTS_BYTES, enrichRem());
    const testContractsSection =
        contractCap >= 80 ? buildExploreTestContracts(root, graph, read, shown, queryTerms, contractCap) : "";
    const contractBytes = sectionBytes(testContractsSection);
    used += contractBytes;
    enrichUsed += contractBytes;

    // Suppress redundant `Tests:` footer when Test contract already emits `Run: plexer test ...`.
    const hasContractRun = Boolean(testContractsSection && /Run: plexer test\b/.test(testContractsSection));
    const testsCap = hasContractRun ? 0 : Math.min(MAX_TESTS_BYTES, enrichRem());
    const testsSection =
        testsCap >= 48
            ? coupledTestsFooter(root, graph, shown, testsCap, {
                  singleLine: false,
                  plexerTest: false,
                  read,
                  queryTerms,
                  includeFilter: true,
              })
            : "";
    const testsBytes = sectionBytes(testsSection);
    used += testsBytes;
    enrichUsed += testsBytes;

    // Compact 1-line flow or sibling parity cue when non-trivial and remaining enrichment budget permits.
    let cueSection = "";
    const cueCap = Math.min(MAX_SIBLINGS_BYTES, enrichRem());
    const prodShownTargets = shown.filter((n) => !isTestish(n) && !isWholeFile(n)).slice(0, 2);
    const topProdShown = prodShownTargets[0];
    if (cueCap >= 48 && topProdShown) {
        const flowCue = compactFlowCue(graph, idx, topProdShown, Math.min(140, cueCap));
        const sibCue = compactSiblingCue(graph, idx, prodShownTargets, shown, cueCap);
        cueSection = isFlowQuery ? flowCue || sibCue : sibCue || flowCue;
        const cueBytes = sectionBytes(cueSection);
        used += cueBytes;
        enrichUsed += cueBytes;
    }

    const relatedSigIds = allowEnrich ? collectRelatedSigIds(idx, shown, prodPlaces) : null;
    return {
        typesSection,
        callersSection,
        testContractsSection,
        testsSection,
        cueSection,
        relatedSigIds,
        usedBytes: used,
    };
}

/** Expands Turn-0 Types/Tests/Callers into genuinely unused headroom after Further places fits cleanly. */
function expandHintEnrichments({
    root,
    graph,
    idx,
    read,
    shown,
    queryTerms,
    typesSection,
    testsSection,
    callersSection,
    leftover,
    enrichCache = null,
}) {
    let nextTypes = typesSection;
    let nextTests = testsSection;
    let nextCallers = callersSection;
    let avail = leftover;
    if (avail >= 40) {
        const curTypesBytes = nextTypes ? Buffer.byteLength(nextTypes) + 2 : 0;
        const expandedTypesCap = Math.min(240, curTypesBytes + avail);
        if (expandedTypesCap > 130) {
            const expanded = referencedTypesSection(graph, idx, read, shown, expandedTypesCap, 3, 105, enrichCache);
            const newBytes = expanded ? Buffer.byteLength(expanded) + 2 : 0;
            if (newBytes > curTypesBytes && newBytes - curTypesBytes <= avail) {
                nextTypes = expanded;
                avail -= newBytes - curTypesBytes;
            }
        }
    }
    if (avail >= 24 && !nextTests) {
        const curTestsBytes = nextTests ? Buffer.byteLength(nextTests) + 2 : 0;
        const expandedTestsCap = Math.min(185, curTestsBytes + avail);
        if (expandedTestsCap >= 48) {
            const expanded = coupledTestsFooter(root, graph, shown, expandedTestsCap, {
                singleLine: true,
                plexerTest: true,
                read,
                queryTerms,
                includeFilter: false,
                enrichCache,
            });
            const newBytes = expanded ? Buffer.byteLength(expanded) + 2 : 0;
            if (newBytes > curTestsBytes && newBytes - curTestsBytes <= avail) {
                nextTests = expanded;
                avail -= newBytes - curTestsBytes;
            }
        }
    }
    if (avail >= 60) {
        const curCallersBytes = nextCallers ? Buffer.byteLength(nextCallers) + 2 : 0;
        const expandedCallersCap = Math.min(210, curCallersBytes + avail);
        if (expandedCallersCap > Math.max(96, curCallersBytes)) {
            const expanded = externalCallersSection(idx, read, shown, expandedCallersCap, 2, 84, enrichCache);
            const newBytes = expanded ? Buffer.byteLength(expanded) + 2 : 0;
            if (newBytes > curCallersBytes && newBytes - curCallersBytes <= avail) {
                nextCallers = expanded;
                avail -= newBytes - curCallersBytes;
            }
        }
    }
    return { typesSection: nextTypes, testsSection: nextTests, callersSection: nextCallers, remainingAvail: avail };
}

function collectTestToProdBridgeCandidates(ranking, places, view, logSize) {
    const idx = view?.idx;
    if (!idx?.outEdges || !places?.length) return [];
    const guessed = new Set(ranking.corrected.values());
    const bridged = [];
    const seen = new Set();
    const scoreFloor = Math.max(10.0, 1.3 * logSize);
    for (const entry of places.slice(0, 6)) {
        if (!isTestPath(entry.node.path) || entry.score < scoreFloor) continue;
        const testMatched = [...ranking.rarity].filter(([w]) => !guessed.has(w) && entry.matched.has(w));
        if (testMatched.length < 2) continue;
        for (const edge of idx.outEdges.get(entry.node.id) ?? []) {
            if (edge.broken || edge.typeOnly || edge.relation === "contains" || edge.relation === "imports") continue;
            if (relationWeight(edge) <= 0) continue;
            const target = idx.nodeById.get(edge.target);
            if (!target || !isSymbol(target) || isTestish(target) || seen.has(target.id)) continue;
            seen.add(target.id);
            bridged.push({
                node: target,
                score: entry.score * 0.9,
                matched: entry.matched,
            });
            if (bridged.length >= 4) return bridged;
        }
    }
    return bridged;
}

function collectTop3FileEntries(prodPlaces) {
    const top3Files = new Set();
    const top3Entries = [];
    for (const entry of prodPlaces.slice(0, 12)) {
        if (top3Files.size < 3 || top3Files.has(entry.node.path)) {
            top3Files.add(entry.node.path);
            top3Entries.push(entry);
        }
    }
    return top3Entries;
}

function entryNamingWordSet(node) {
    return new Set(searchWords(`${node.name} ${node.owner ?? ""} ${node.path} ${node.summary ?? ""}`));
}

function matchesRelevantCandidateFallback(ranking, prodPlaces, top3Entries, guessed, logSize, totalWeight) {
    const matchedWords = new Map();
    let hasNamingHit = false;
    for (const entry of top3Entries) {
        const naming = entryNamingWordSet(entry.node);
        for (const [word, weight] of ranking.rarity) {
            if (guessed.has(word) || !entry.matched.has(word)) continue;
            matchedWords.set(word, weight);
            if (naming.has(word)) hasNamingHit = true;
        }
    }
    if (matchedWords.size < 2) return false;
    const exactWeight = [...matchedWords.values()].reduce((s, w) => s + w, 0);
    const top1Score = prodPlaces[0]?.score ?? 0;
    return (
        top1Score >= Math.max(8.5, 1.15 * logSize) &&
        (hasNamingHit || exactWeight >= 0.9 * logSize) &&
        exactWeight / totalWeight >= 0.25 &&
        exactWeight >= 0.72 * logSize
    );
}

function topProdFilesConnected(idx, top3Entries) {
    if (!idx?.outEdges || !idx?.nodeById) return false;
    const fileSet = new Set(top3Entries.map((e) => e.node.path).filter(Boolean));
    if (fileSet.size < 2) return false;
    const sourceIds = new Set([...top3Entries.map((e) => e.node.id), ...fileSet]);
    for (const srcId of sourceIds) {
        for (const edge of idx.outEdges.get(srcId) ?? []) {
            if (edge.relation === "contains" || edge.broken) continue;
            const tgtPath = idx.nodeById.get(edge.target)?.path ?? String(edge.target ?? "").split("#")[0];
            const srcPath = idx.nodeById.get(srcId)?.path ?? String(srcId).split("#")[0];
            if (tgtPath && tgtPath !== srcPath && fileSet.has(tgtPath)) return true;
        }
    }
    return false;
}

function matchesSplitOrBridgeFallback(
    ranking,
    places,
    prodPlaces,
    top3Entries,
    view,
    guessed,
    logSize,
    totalWeight,
    denomWords,
) {
    const bridged = collectTestToProdBridgeCandidates(ranking, places, view, logSize);
    const pool = bridged.length ? [...bridged, ...top3Entries] : top3Entries;
    if (!pool.length) return null;
    const topScore = Math.max(prodPlaces[0]?.score ?? 0, bridged[0]?.score ?? 0);
    if (topScore < Math.max(9.0, 1.15 * logSize)) return null;
    const namingWords = new Map();
    for (const entry of pool) {
        const naming = entryNamingWordSet(entry.node);
        for (const [word, weight] of ranking.rarity) {
            if (!guessed.has(word) && entry.matched.has(word) && naming.has(word)) namingWords.set(word, weight);
        }
    }
    if (namingWords.size < 2) return null;
    const namingWeight = [...namingWords.values()].reduce((s, w) => s + w, 0);
    if (namingWeight / totalWeight < 0.3 || namingWeight < 0.85 * logSize) return null;
    if (!bridged.length) {
        const maxEntryNaming = Math.max(
            0,
            ...top3Entries.map((entry) => {
                const naming = entryNamingWordSet(entry.node);
                return [...ranking.rarity].filter(([w]) => !guessed.has(w) && entry.matched.has(w) && naming.has(w))
                    .length;
            }),
        );
        if (maxEntryNaming < 2) {
            const matchedAny = new Set(places.slice(0, 12).flatMap((entry) => [...entry.matched]));
            const unmatchedRare = denomWords.filter(
                ([word, weight]) => !guessed.has(word) && weight >= 0.7 * logSize && !matchedAny.has(word),
            ).length;
            if (unmatchedRare >= 2) return null;
            if (namingWeight / totalWeight < 0.45 || !topProdFilesConnected(view?.idx, top3Entries)) return null;
        }
        return { candidates: prodPlaces };
    }
    const seenIds = new Set(bridged.map((e) => e.node.id));
    return { candidates: [...bridged, ...prodPlaces.filter((e) => !seenIds.has(e.node.id))] };
}

/**
 * Evaluates whether a compact Candidate places fallback (<= 760 B) should be emitted on >=50-symbol repos:
 * - Path A: `isRelevant && !isClear` with >=2 exact telling-word matches across top-3 prod files.
 * - Path B: `!isRelevant` behavioral split where >=2 distinct non-stopword telling stems match symbol/path/doc
 *   words across top-3 prod files (or 1-hop prod callees of strong test hits) AND top-1 BM25 exceeds noise floor.
 */
function canEmitCandidatePlacesFallback(ranking, places, prodPlaces, view, isRelevant) {
    if (ranking.isVague || ranking.size < 50 || (view.graph?._nodesByPath?.size ?? 0) < 10) return null;
    const guessed = new Set(ranking.corrected.values());
    const logSize = Math.log(Math.max(2, ranking.size));
    const denomWords = effectiveRarityWords(ranking.rarity, ranking.size);
    const totalWeight = denomWords.reduce((s, [, w]) => s + w, 0) || 1;
    const top3Entries = collectTop3FileEntries(prodPlaces);
    if (
        isRelevant &&
        top3Entries.length > 0 &&
        matchesRelevantCandidateFallback(ranking, prodPlaces, top3Entries, guessed, logSize, totalWeight)
    ) {
        return { candidates: prodPlaces };
    }
    return matchesSplitOrBridgeFallback(
        ranking,
        places,
        prodPlaces,
        top3Entries,
        view,
        guessed,
        logSize,
        totalWeight,
        denomWords,
    );
}

/** A question: compact top-ranked map, source of the best implementations, then further places. */
function answerQuestion({ root, graph, idx, budget, title, isHint, question, read: sharedRead }, ranking) {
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
        read = sharedRead ?? fileReader(root, { lineCache: (graph._lineCache ??= new Map()) }),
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
    if (isHint && !isClear) {
        const fallback = canEmitCandidatePlacesFallback(ranking, places, prodPlaces, view, isRelevant);
        if (!fallback) return null;
        const fallbackBudget = Math.min(budget, 620);
        const list = furtherPlaces(
            view,
            fallback.candidates,
            [],
            Math.max(160, fallbackBudget - Buffer.byteLength(head) - 40),
            true,
            null,
            { inline: true, fileFirst: true, maxPerFile: 3 },
        );
        if (!list) return null;
        const text = [head, `Places, best first:\n${list}`].filter(Boolean).join("\n\n");
        return {
            mode: "flow",
            symbols: [],
            score,
            confident: true,
            hintMeta: { size: ranking.size, top1Weak: false, candidateFallback: true },
            text: `${text}\n`,
        };
    }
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
    const allowSmallRepoComplete = !isHint && singleNamedTop1 && ranking.size < 30;
    const {
        shown,
        blocks,
        source,
        cuts: cutByNode,
    } = bestSources(view, places, sourceBudget, {
        maxBlocks: isHint ? 5 : Infinity,
        firstShareCap,
        firstShareRatio: isHint
            ? singleNamedTop1
                ? 0.56
                : exploreDominant
                  ? 0.54
                  : 0.45
            : singleNamedTop1
              ? 0.54
              : exploreDominant
                ? 0.52
                : 0.45,
        secondShareRatio: isHint ? (exploreDominant ? 0.4 : 0.37) : 0.34,
        restShareRatio: isHint ? 0.27 : 0.25,
        skipTestBackfill: isHint && !view.allowTests,
        isHint,
        allowSmallRepoComplete,
    });
    const topCandidates =
        view.allowTests && view.allowExamples
            ? places
            : isHint && prodPlaces.length > 0
              ? prodPlaces
              : [
                    ...prodPlaces,
                    ...places.filter(
                        ({ node }) =>
                            (!view.allowTests && (isTestPath(node.path) || TEST_SYMBOL_NAME.test(node.name ?? ""))) ||
                            (!view.allowExamples && EXAMPLE_OR_BENCH_PATH.test(node.path)),
                    ),
                ];
    // Skip every shown symbol whose source block already starts inside the first 2 KB so Top places never repeats
    // source visible right below it, while still indexing deeper blocks (> 2 KB) and unshown top candidates.
    const visibleIn2KB = [];
    const visCutoff = isHint ? 1960 : 1780;
    let sourceOffset = headBytes + 2 + (topBudgetEstimate ? topBudgetEstimate + 16 : 0);
    for (let i = 0; i < shown.length; i++) {
        if (i === 0 || sourceOffset <= visCutoff) visibleIn2KB.push(shown[i]);
        sourceOffset += Buffer.byteLength(blocks[i]) + 2;
    }
    const inlineHintPlaces = isHint && shown.length > 0;
    const singleFileFocus =
        ranking.named.length > 0 || (shown.length >= 2 && shown.every((n) => n.path === shown[0].path));
    const top = topBudgetEstimate
        ? listPlaces(view, topCandidates, visibleIn2KB, topBudgetEstimate, {
              maxSig: MAX_SIGNATURE,
              maxSameName: MAX_SAME_NAME,
              maxPerFile: inlineHintPlaces ? (singleFileFocus ? 6 : 5) : Infinity,
              maxLineBytes: inlineHintPlaces && !singleFileFocus ? 98 : Infinity,
              fileFirst: inlineHintPlaces && !singleFileFocus,
              compact: true,
              inline: inlineHintPlaces,
              cutByNode,
          })
        : { text: "", listed: new Set() };
    const topSection = top.text ? `Top places:\n${top.text}` : "";
    const skipFurther = [...shown, ...top.listed];
    const hasFurtherCandidates = places.some(({ node }) => !isSkippedByShownList(skipFurther, cutByNode, node));
    const enrichCache = {};
    const { typesSection, callersSection, testContractsSection, testsSection, cueSection, relatedSigIds, usedBytes } =
        buildEnrichedSections({
            root,
            graph,
            idx,
            read,
            isHint,
            isFlowQuery: view.isFlowQuery,
            effectiveBudget,
            headerPad,
            headBytes,
            topSection,
            source,
            shown,
            prodPlaces,
            hasFurtherCandidates,
            queryTerms: [...rarity.keys()],
            enrichCache,
        });
    const furtherBudgetRaw = Math.max(0, effectiveBudget - usedBytes - headerPad);
    const initialFurtherBudget = isHint
        ? Math.min(Math.max(0, furtherBudgetRaw - 96), HINT_FURTHER_CAP_BYTES)
        : furtherBudgetRaw;
    let list = furtherPlaces(
        view,
        places,
        skipFurther,
        initialFurtherBudget,
        true,
        relatedSigIds,
        isHint
            ? { inline: inlineHintPlaces, maxPerFile: inlineHintPlaces ? 6 : Infinity, cutByNode }
            : { inline: true, fileFirst: true, maxPerFile: 4, maxRichSigs: 3, cutByNode },
    );
    let listSection = list && `${shown.length ? "Further places" : "Places"}, best first:\n${list}`;
    let finalTypesSection = typesSection;
    let finalTestsSection = testsSection;
    let finalCallersSection = callersSection;
    if (isHint && shown.length > 0 && effectiveBudget >= 2400) {
        const usedWithList = usedBytes + (listSection ? Buffer.byteLength(listSection) + 2 : 0);
        const leftover = Math.max(0, effectiveBudget - usedWithList - headerPad - 96);
        if (leftover >= 24) {
            const expanded = expandHintEnrichments({
                root,
                graph,
                idx,
                read,
                shown,
                queryTerms: [...rarity.keys()],
                typesSection,
                testsSection,
                callersSection,
                leftover,
                enrichCache,
            });
            finalTypesSection = expanded.typesSection;
            finalTestsSection = expanded.testsSection;
            finalCallersSection = expanded.callersSection;
            const secBytes = (s) => (s ? Buffer.byteLength(s) + 2 : 0);
            const usedAfterExpand =
                headBytes +
                secBytes(topSection) +
                secBytes(source) +
                secBytes(finalTypesSection) +
                secBytes(finalCallersSection) +
                secBytes(cueSection) +
                secBytes(finalTestsSection);
            const extraRoom = Math.max(0, effectiveBudget - usedAfterExpand - headerPad - 96);
            if (extraRoom >= initialFurtherBudget + 40) {
                list = furtherPlaces(view, places, skipFurther, extraRoom, true, relatedSigIds, {
                    inline: inlineHintPlaces,
                    maxPerFile: inlineHintPlaces ? 6 : Infinity,
                    cutByNode,
                });
                listSection = list && `${shown.length ? "Further places" : "Places"}, best first:\n${list}`;
            }
        }
    }
    const text = [
        head,
        topSection,
        source,
        finalTypesSection,
        finalCallersSection,
        cueSection,
        listSection,
        testContractsSection,
        finalTestsSection,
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
    if (found.length === 1 && !leftover.length) {
        return answer(opts.flow ? answerSymbolFlow(context, found[0].nodes) : answerSymbol(context, found[0].nodes));
    }
    if (found.length > 1 && leftover.length <= 1) return answer(answerPath(context, found));

    const sharedRead = fileReader(context.root, { lineCache: (graph._lineCache ??= new Map()) });
    const ranking = rank(outDir, question, {
        nodeOf: (id) => idx.nodeById.get(id),
        idx,
        within,
        repoWords: repoNameWords(context.root),
        root: context.root,
        graph,
        read: sharedRead,
    });
    if (!ranking) return empty(NO_INDEX);
    const places = answerQuestion({ ...context, read: sharedRead }, ranking);
    return places
        ? answer(places)
        : empty(`Nothing in the index matches "${asked}". Try a symbol name, or \`plexer grep\` for literal text.`);
}
