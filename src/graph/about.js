/**
 * Everything about one symbol, file or line range: source, contract, callers and callees, tests, linked files and
 * notes.
 */
import { extname, posix } from "node:path";
import { buildFoldedFileView } from "../ask/fold.js";
import { CONTAINER_KINDS } from "../ask/words.js";
import { computeInDegree, isWalkEdgeAllowed } from "../context/symbol-query.js";
import { linkTestsForGraph } from "../context/test-links.js";
import { queryMatchingLearnings } from "../storage/learnings.js";
import { isFileLikeNode } from "../util/fs.js";
import { isArtifactNode, qualifiedName } from "../util/graph-types.js";
import { compareUtf16, isTestPath } from "../util/paths.js";
import { fileReader, fmtLine, parseNodeSpan } from "../util/spans.js";
import { truncateFenceSafeBytes } from "../util/truncate.js";
import { artifactLinksForTarget } from "./traverse.js";

const MAX_TARGETS = 3,
    MAX_CALLERS = 16,
    MAX_CALLEES = 10,
    MAX_TEST_FILES = 5,
    MAX_TEST_NAMES = 4,
    MAX_LINKS = 8,
    MAX_LEARNINGS = 3;
const MAX_FILE_LINES = 80,
    MAX_SYMBOL_LINES = 140,
    MAX_RANGE_LINES = 500;
const MAX_CALL_TEXT = 120,
    MAX_SIGNATURE = 140,
    MAX_CONTRACTS_PER_FILE = 6;
const RELATIONS = [
    "calls",
    "references",
    "reexports",
    "extends",
    "implements",
    "imports",
    "dynamic_load",
    "schema_link",
    "interface_dispatch",
];
const TEST_LINKS = ["stem_companion", "module_import", "inline_rust_test", "symbol_call"];
const SIBLING_SKIP_NAMES = new Set([
    "constructor",
    "__init__",
    "__repr__",
    "__str__",
    "__eq__",
    "__hash__",
    "__len__",
    "__iter__",
    "__next__",
    "__enter__",
    "__exit__",
    "default",
    "fmt",
    "drop",
    "clone",
    "eq",
    "ne",
    "cmp",
    "partial_cmp",
    "hash",
    "from",
    "into",
    "try_from",
    "try_into",
    "as_ref",
    "as_mut",
    "deref",
    "deref_mut",
    "toString",
    "valueOf",
    "toJSON",
    "dispose",
]);
const SIBLING_EXAMPLE_OR_BENCH_RE = /(?:^|\/)(?:examples?|benches|benchmarks?|fixtures?|testdata)\//i;
const SIBLING_INHERIT_RELS = new Set(["implements", "extends"]);

function prodNodesByNameForGraph(graph) {
    const nodes = graph?.nodes ?? [];
    if (graph._prodNodesByName && graph._prodNodesByNameLen === nodes.length) return graph._prodNodesByName;
    const byName = new Map();
    for (const n of nodes) {
        if (
            !n?.name ||
            !n.path ||
            isFile(n) ||
            isArtifactNode(n) ||
            isTestPath(n.path) ||
            SIBLING_EXAMPLE_OR_BENCH_RE.test(n.path)
        )
            continue;
        let bucket = byName.get(n.name);
        if (!bucket) {
            bucket = [];
            byName.set(n.name, bucket);
        }
        bucket.push(n);
    }
    if (graph && typeof graph === "object") {
        Object.defineProperty(graph, "_prodNodesByName", {
            value: byName,
            enumerable: false,
            configurable: true,
            writable: true,
        });
        Object.defineProperty(graph, "_prodNodesByNameLen", {
            value: nodes.length,
            enumerable: false,
            configurable: true,
            writable: true,
        });
    }
    return byName;
}

function countSegmentDiffs(aParts, bParts) {
    let diffs = 0;
    for (let i = 0; i < aParts.length; i++) {
        if (aParts[i] !== bParts[i]) diffs++;
    }
    return diffs;
}

function isParallelModulePath(pathA, pathB) {
    if (!pathA || !pathB || pathA === pathB) return false;
    const aParts = String(pathA).replace(/\\/g, "/").split("/").filter(Boolean);
    const bParts = String(pathB).replace(/\\/g, "/").split("/").filter(Boolean);
    if (aParts.length === bParts.length && aParts.length >= 2 && countSegmentDiffs(aParts, bParts) === 1) {
        return true;
    }
    if (aParts.at(-1) !== bParts.at(-1) || aParts[0] !== bParts[0]) return false;
    if (posix.dirname(pathA) === posix.dirname(pathB)) return false;
    return Math.min(aParts.length, bParts.length) >= 3 && Math.abs(aParts.length - bParts.length) <= 1;
}

function collectInheritedSiblings(graph, byId, inEdges, outEdges, target) {
    const found = [];
    const seen = new Set([target.id]);
    const pushIfValid = (cand) => {
        if (
            !cand ||
            seen.has(cand.id) ||
            cand.path === target.path ||
            isFile(cand) ||
            isArtifactNode(cand) ||
            isTestPath(cand.path) ||
            SIBLING_EXAMPLE_OR_BENCH_RE.test(cand.path)
        )
            return;
        seen.add(cand.id);
        found.push(cand);
    };
    const collectPeersOf = (nodeId) => {
        const peers = [];
        for (const e of outEdges.get(nodeId) ?? []) {
            if (!SIBLING_INHERIT_RELS.has(e.relation)) continue;
            const impls = (inEdges.get(e.target) ?? []).filter((ie) => SIBLING_INHERIT_RELS.has(ie.relation));
            if (impls.length > 6) continue;
            for (const ie of impls) {
                if (ie.source !== nodeId) {
                    const peer = byId.get(ie.source);
                    if (peer) peers.push(peer);
                }
            }
        }
        return peers;
    };
    for (const peer of collectPeersOf(target.id)) pushIfValid(peer);
    if (target.owner && target.name) {
        const fileNodes = graph._nodesByPath?.get(target.path) ?? [];
        const ownerNode = fileNodes.find(
            (n) => CONTAINER_KINDS.has(n.kind) && (n.name === target.owner || qualifiedName(n) === target.owner),
        );
        if (ownerNode) {
            for (const peerOwner of collectPeersOf(ownerNode.id)) {
                if (!peerOwner.path || peerOwner.path === target.path) continue;
                for (const cand of graph._nodesByPath?.get(peerOwner.path) ?? []) {
                    if (cand.name === target.name && cand.owner === peerOwner.name) pushIfValid(cand);
                }
            }
        }
    }
    return found;
}

function collectParallelNameSiblings(target, byName) {
    if (target.name.length < 3 || (!target.exported && !target.owner)) return [];
    const parallel = (byName.get(target.name) ?? []).filter(
        (cand) =>
            cand.id !== target.id &&
            cand.path !== target.path &&
            (cand.exported || (target.owner && cand.owner)) &&
            isParallelModulePath(target.path, cand.path),
    );
    return parallel.length >= 1 && parallel.length <= 5 ? parallel : [];
}

function buildFileExcludePredicate(excludeFiles) {
    if (typeof excludeFiles === "function") return excludeFiles;
    if (excludeFiles instanceof Set) return (p) => excludeFiles.has(p);
    return () => false;
}

/**
 * Finds 1-5 production sibling implementations in OTHER files that either:
 * (a) implement the same interface/trait/superclass (or method on sibling implementors), or
 * (b) define the exact same exported/method name in parallel module paths.
 */
export function findParallelSiblingImpls(
    graph,
    targetNodes,
    { maxItems = 3, excludeFiles = null, excludeIds = null } = {},
) {
    if (!graph?.nodes?.length || !targetNodes) return [];
    const targets = (Array.isArray(targetNodes) ? targetNodes : [targetNodes]).filter(
        (n) => n?.name && n.path && !isFileLikeNode(n) && !isArtifactNode(n) && !isTestPath(n.path),
    );
    if (!targets.length) return [];
    const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    const inEdges = graph._inEdges ?? new Map();
    const outEdges = graph._outEdges ?? new Map();
    const byName = prodNodesByNameForGraph(graph);
    const isExcludedFile = buildFileExcludePredicate(excludeFiles);
    const targetPaths = new Set(targets.map((t) => t.path));
    const scored = new Map();

    const record = (cand, priority, reason) => {
        if (
            !cand?.path ||
            !cand.name ||
            targetPaths.has(cand.path) ||
            excludeIds?.has(cand.id) ||
            isExcludedFile(cand.path)
        )
            return;
        const prev = scored.get(cand.id);
        if (!prev || priority > prev.priority) {
            scored.set(cand.id, {
                node: cand,
                path: cand.path,
                line: startOf(cand) || 1,
                name: cand.name,
                priority,
                reason,
            });
        }
    };

    for (const target of targets) {
        if (SIBLING_SKIP_NAMES.has(target.name)) continue;
        const inherited = collectInheritedSiblings(graph, byId, inEdges, outEdges, target);
        if (inherited.length >= 1 && inherited.length <= 5) {
            for (const cand of inherited) record(cand, 2, "interface");
        }
        for (const cand of collectParallelNameSiblings(target, byName)) record(cand, 1, "parallel_path");
    }

    return [...scored.values()]
        .sort(
            (a, b) =>
                b.priority - a.priority ||
                compareUtf16(a.path, b.path) ||
                a.line - b.line ||
                compareUtf16(a.name, b.name),
        )
        .slice(0, maxItems);
}

/** Renders a compact `Siblings: a.ts:42#fn, b.ts:38#fn` parity strip strictly within `maxBytes` (default 180 B). */
export function formatParallelSiblingsStrip(siblings, { maxBytes = 180, prefix = "Siblings: " } = {}) {
    if (!Array.isArray(siblings) || !siblings.length || maxBytes < 24) return "";
    const items = [];
    let used = Buffer.byteLength(prefix, "utf8");
    for (const sib of siblings) {
        if (!sib?.path || !sib.name) continue;
        const item = `${sib.path}:${sib.line || 1}#${sib.name}`;
        const delta = (items.length ? 2 : 0) + Buffer.byteLength(item, "utf8");
        if (used + delta > maxBytes) break;
        items.push(item);
        used += delta;
    }
    return items.length ? `${prefix}${items.join(", ")}` : "";
}
const TEST_NAME = [
    /\b(?:it|test|describe)(?:\.(?:only|skip))?\s*\(\s*["'`]([^"'`\n]{2,90})["'`]/,
    /^\s*(?:async\s+)?def\s+(test_\w+)/,
    /^\s*func\s+(Test\w+)\s*\(/,
];
const RUST_TEST = /#\[(?:tokio::)?test\b[^\n]*\n(?:\s*(?:\/\/[^\n]*|#\[[^\n]*)?\n)*\s*(?:async\s+)?fn\s+(\w+)/g;
/** Bytes that a section may need, relative to the others. */
const WEIGHTS = { target: 43, contracts: 14, edges: 14, tests: 9, artifacts: 7, learnings: 6 };
/** A shorter rest of a section says nothing. */
const MIN_SECTION = 24;

const startOf = (node) => parseNodeSpan(node)?.start ?? 0;
const isFile = (node) => isFileLikeNode(node);

/** The exported and most used ones of several symbols with one name. */
function mostUsed(graph, nodes) {
    const uses = computeInDegree(graph),
        usesOf = (node) => uses.get(node.id) ?? 0;
    return [...nodes]
        .sort(
            (a, b) =>
                Number(Boolean(b.exported)) - Number(Boolean(a.exported)) ||
                usesOf(b) - usesOf(a) ||
                compareUtf16(a.path, b.path) ||
                startOf(a) - startOf(b) ||
                compareUtf16(a.id, b.id),
        )
        .slice(0, MAX_TARGETS);
}

/** Extracts the fenced body of a `buildFoldedFileView` result, optionally sliced to `[start, end]`. */
function extractFoldedBody(foldedText, range = null) {
    const lines = String(foldedText ?? "").split("\n");
    const open = lines.findIndex((line) => /^`{3,}/.test(line));
    if (open < 0) return "";
    let close = lines.length - 1;
    while (close > open && !/^`{3,}\s*$/.test(lines[close])) close--;
    const body = lines.slice(open + 1, close > open ? close : lines.length);
    if (!range) return body.join("\n");
    const inRange = [];
    for (const line of body) {
        const numbered = /^(\d+): /.exec(line);
        if (numbered) {
            const ln = Number(numbered[1]);
            if (ln >= range.start && ln <= range.end) inRange.push(line);
            continue;
        }
        const folded = /^\s*(?:\/\/\s*)?L(\d+)-L(\d+)\b/.exec(line);
        if (folded) {
            const s = Number(folded[1]),
                e = Number(folded[2]);
            if (s >= range.start && e <= range.end) inRange.push(line);
        }
    }
    return inRange.join("\n");
}

function targetSection(root, graph, read, nodes, range) {
    return [
        "## Target",
        ...nodes.flatMap((node) => {
            const lines = read(node.path) ?? [],
                total = lines.length - (lines.at(-1) === "" ? 1 : 0),
                span = range ?? parseNodeSpan(node) ?? { start: 1, end: total };
            const ext = extname(node.path).slice(1).toLowerCase();
            // Large files and large containers get an AST-folded outline instead of blunt head truncation.
            if (!range && isFile(node) && total > MAX_FILE_LINES) {
                const folded = buildFoldedFileView(root, node.path, { graph });
                const body = !folded.error && folded.foldedCount > 0 ? extractFoldedBody(folded.text) : "";
                if (body) {
                    return [
                        `${node.path}:L1-L${total} (of ${total} lines, AST-folded · ${folded.foldedCount} folded)`,
                        `\`\`\`${ext}\n${body}\n\`\`\``,
                    ];
                }
            }
            if (
                !range &&
                !isFile(node) &&
                CONTAINER_KINDS.has(node.kind) &&
                span.end - span.start + 1 > MAX_SYMBOL_LINES
            ) {
                const members = (graph._nodesByPath?.get(node.path) ?? [])
                    .filter((other) => {
                        if (other === node || isFile(other) || isArtifactNode(other)) return false;
                        const sp = parseNodeSpan(other);
                        return sp && sp.start > span.start && sp.end <= span.end;
                    })
                    .sort((a, b) => startOf(a) - startOf(b));
                const entry =
                    members.find((m) => /^(?:constructor|__init__|new|init)$/i.test(m.name)) ?? members[0] ?? null;
                const folded = entry
                    ? buildFoldedFileView(root, node.path, { graph, focus: [qualifiedName(entry) || entry.name] })
                    : null;
                const body =
                    folded && !folded.error && folded.foldedCount > 0 ? extractFoldedBody(folded.text, span) : "";
                if (body) {
                    return [
                        `${node.name} (${node.kind}) — ${node.path}:L${span.start}-L${span.end} (of ${total} lines, AST-folded)`,
                        `\`\`\`${ext}\n${body}\n\`\`\``,
                    ];
                }
            }
            const most = range ? MAX_RANGE_LINES : isFile(node) ? MAX_FILE_LINES : MAX_SYMBOL_LINES;
            const start = Math.min(span.start, total),
                end = Math.min(span.end, total, start + most - 1);
            const code = lines
                .slice(start - 1, end)
                .map((line, i) => fmtLine(start + i, line))
                .join("\n");
            return [
                `${isFile(node) ? "" : `${node.name} (${node.kind}) — `}${node.path}:L${start}-L${end} (of ${total} lines)`,
                ...(code ? [`\`\`\`${ext}\n${code}\n\`\`\``] : []),
                ...(end < Math.min(span.end, total) ? [`[truncated at L${end}]`] : []),
            ];
        }),
    ].join("\n");
}

/** Signatures of the targets. A file stands for what it exports. */
function contractSection(graph, idx, read, nodes) {
    const symbolsOf = (file) => {
        const symbols = graph._nodesByPath.get(file.path).filter((node) => !isFile(node) && !isArtifactNode(node)),
            exported = symbols.filter((node) => node.exported);
        return (exported.length ? exported : symbols)
            .sort((a, b) => startOf(a) - startOf(b) || compareUtf16(a.name, b.name))
            .slice(0, MAX_CONTRACTS_PER_FILE);
    };
    const linked = (edges, end, node) =>
        new Set(
            (edges ?? []).filter((edge) => isWalkEdgeAllowed(edge) && edge[end] !== node.id).map((edge) => edge[end]),
        );
    const symbols = nodes.flatMap((node) => (isFile(node) ? symbolsOf(node) : [node]));
    return symbols
        .sort((a, b) => compareUtf16(a.path, b.path) || startOf(a) - startOf(b) || compareUtf16(a.id, b.id))
        .map((node) => {
            const callers = linked(idx.inEdges.get(node.id), "source", node),
                files = new Set([...callers].map((id) => idx.nodeById.get(id)?.path).filter(Boolean));
            const signature = node.signature?.trim() || read(node.path)?.[startOf(node) - 1]?.trim() || "";
            return (
                `- ${node.exported ? "exported " : ""}${node.kind} ${qualifiedName(node)} (${node.path}:${node.span}) · callers: ${callers.size} (${files.size} files), ` +
                `callees: ${linked(idx.outEdges.get(node.id), "target", node).size}${signature ? `\n  sig: ${node.signature || signature.length <= MAX_SIGNATURE ? signature : `${signature.slice(0, MAX_SIGNATURE - 3)}…`}` : ""}`
            );
        });
}

/** Links from (`source`) or to (`target`) other symbols: code before tests, then by kind of link. */
function linksOf(idx, ids, end) {
    const edgesOf = end === "source" ? idx.inEdges : idx.outEdges,
        found = new Map();
    for (const edge of [...ids].sort(compareUtf16).flatMap((id) => edgesOf.get(id) ?? [])) {
        const node = idx.nodeById.get(edge[end]);
        if (!isWalkEdgeAllowed(edge) || ids.has(edge[end]) || !node?.path || isArtifactNode(node)) continue;
        const line = (end === "source" && (edge.line || edge.sites?.[0])) || startOf(node) || 1;
        const link = {
            file: node.path,
            line,
            sites: edge.sites,
            symbol: node.kind === "file" ? node.path : qualifiedName(node),
            relation: edge.relation,
            typeOnly: edge.typeOnly,
        };
        const key = `${link.file}\0${line}\0${link.symbol}\0${link.relation}`;
        if (!found.has(key)) found.set(key, link);
    }
    const order = ({ relation }) => (RELATIONS.includes(relation) ? RELATIONS.indexOf(relation) : RELATIONS.length);
    return [...found.values()].sort(
        (a, b) =>
            Number(isTestPath(a.file)) - Number(isTestPath(b.file)) ||
            order(a) - order(b) ||
            compareUtf16(a.file, b.file) ||
            a.line - b.line ||
            compareUtf16(a.symbol, b.symbol),
    );
}

function edgeSection(read, callers, callees) {
    const hidden = callers.length - MAX_CALLERS;
    return [
        ...callers.slice(0, MAX_CALLERS).map(({ file, line, sites, symbol, relation }) => {
            const text = read(file)?.[line - 1]?.trim().slice(0, MAX_CALL_TEXT);
            return `← ${file}:${text && sites?.length > 1 ? [...new Set(sites)].join(",") : line} · ${symbol} (${relation})${text ? `: ${text}` : ""}`;
        }),
        ...(hidden > 0 ? [`← ${hidden} more: \`plexer callers <symbol> --limit ${callers.length}\``] : []),
        ...callees
            .slice(0, MAX_CALLEES)
            .map(({ file, line, symbol, relation }) => `→ ${file}:${line} · ${symbol} (${relation})`),
    ];
}

/** Names of the tests in a file. In a file with many, only those that mention one of the symbols. */
function testNames(read, file, symbols) {
    const lines = read(file) ?? [],
        names = new Set(
            lines.flatMap((line) => TEST_NAME.map((pattern) => pattern.exec(line)?.[1].trim()).find(Boolean) ?? []),
        );
    for (const [, name] of lines.join("\n").matchAll(RUST_TEST)) names.add(name);
    if (names.size <= MAX_TEST_NAMES) return [...names];
    const words = symbols.map((name) => name.toLowerCase()).filter((name) => name.length > 1);
    return [...names]
        .filter((name) => words.some((word) => name.toLowerCase().includes(word)))
        .slice(0, MAX_TEST_NAMES);
}

/** Test files of the targets with the strongest kind of link, best first. */
function testsOf(graph, nodes) {
    const links = linkTestsForGraph(graph),
        best = new Map();
    for (const { testFile, kind } of nodes.flatMap((node) =>
        isFile(node) ? links.testsForFile(node.path) : links.testsForSymbol(node.id, node.path, true),
    )) {
        best.set(testFile, Math.max(best.get(testFile) ?? 0, TEST_LINKS.indexOf(kind)));
    }
    return [...best]
        .sort((a, b) => b[1] - a[1] || compareUtf16(a[0], b[0]))
        .slice(0, MAX_TEST_FILES)
        .map(([file, kind]) => ({ file, kind: TEST_LINKS[kind] }));
}

/** Shares the bytes by weight. What a short section leaves goes to the others. */
function shareBytes(sections, budget) {
    const caps = new Map();
    let open = sections,
        left = budget;
    while (open.length) {
        const total = open.reduce((sum, { weight }) => sum + weight, 0),
            shareOf = ({ weight }) => Math.floor((left * weight) / total);
        const short = open.filter((section) => Buffer.byteLength(section.text) <= shareOf(section)),
            settled = short.length ? short : open;
        const sizes = settled.map((section) => (short.length ? Buffer.byteLength(section.text) : shareOf(section)));
        settled.forEach((section, i) => {
            caps.set(section, sizes[i]);
            left -= sizes[i];
        });
        open = open.filter((section) => !caps.has(section));
    }
    return caps;
}

/** The first lines that fit, and how many are left out. */
function cutList(text, bytes) {
    const lines = text.split("\n"),
        noteOf = (count) => `… (+${count} more)`;
    for (let kept = lines.length; kept > 1; kept--) {
        const shown = [...lines.slice(0, kept), ...(kept < lines.length ? [noteOf(lines.length - kept)] : [])].join(
            "\n",
        );
        if (Buffer.byteLength(shown) <= bytes) return shown;
    }
    return "";
}

/**
 * @param {{ root: string, contextDir: string, graph: object, idx: object, budget: number, title: string }} context
 * @param {object[]} found Symbols with one name, or one file.
 * @param {{ start: number, end: number } | null} [range] Lines of the file to show.
 */
export function describeSymbol({ root, contextDir, graph, idx, budget, title }, found, range = null) {
    const nodes = mostUsed(graph, found),
        read = fileReader(root),
        files = [...new Set(nodes.map(({ path }) => path))],
        symbols = nodes.filter((node) => !isFile(node));
    const ids = new Set(
        nodes.flatMap((node) =>
            isFile(node)
                ? graph._nodesByPath
                      .get(node.path)
                      .filter((other) => !isArtifactNode(other))
                      .map(({ id }) => id)
                : [node.id],
        ),
    );
    const callers = linksOf(idx, ids, "source"),
        callees = linksOf(idx, ids, "target"),
        tests = testsOf(graph, nodes);
    const links = artifactLinksForTarget(graph, new Set([...nodes.map(({ id }) => id), ...files]), {
        direction: "both",
        includeBroken: false,
        transitive: false,
        includeSchema: true,
    })
        .slice(0, MAX_LINKS)
        .map(({ source, target, relation, sites, hop = 1 }) => ({
            source,
            target,
            relation,
            hop,
            line: sites?.[0],
        }));
    const learnings = queryMatchingLearnings(contextDir, {
        files,
        symbols: symbols.map(({ name }) => name),
        limit: MAX_LEARNINGS,
    });
    const list = (key, heading, lines) => ({
        weight: WEIGHTS[key],
        text: lines.length ? [`## ${heading}`, ...lines].join("\n") : "",
    });
    const code = { weight: WEIGHTS.target, text: targetSection(root, graph, read, nodes, range) };
    const sections = [
        code,
        list("contracts", "Contracts", contractSection(graph, idx, read, nodes)),
        list("edges", "Callers & Callees", edgeSection(read, callers, callees)),
        list(
            "tests",
            "Coupled Tests",
            tests.map(({ file, kind }) => {
                const names = testNames(
                    read,
                    file,
                    symbols.map(({ name }) => name),
                );
                return `- ${file} [${kind}]${names.length ? ` — ${names.map((name) => `"${name}"`).join(", ")}` : ""}`;
            }),
        ),
        list(
            "artifacts",
            "Linked Artifacts",
            links.map(
                ({ source, target, relation, line }) =>
                    `- ${source}${line ? `:${line}` : ""} → ${target} (${relation})`,
            ),
        ),
        list(
            "learnings",
            "Learnings",
            learnings.map(({ kind, scope_path: path, symbol, note }) => {
                const anchor = [path, symbol].filter(Boolean).join(":");
                return `- [${kind}]${anchor ? ` ${anchor}:` : ""} ${note}`;
            }),
        ),
    ].filter(({ text }) => text);
    const whole = `${title}\n\n${sections.map(({ text }) => text).join("\n\n")}\n`;
    if (Buffer.byteLength(whole) <= budget) return whole;
    const caps = shareBytes(sections, budget - Buffer.byteLength(title) - 2 * sections.length - 1);
    const cut = (section) =>
        Buffer.byteLength(section.text) <= caps.get(section)
            ? section.text
            : section === code
              ? truncateFenceSafeBytes(section.text, caps.get(section), { footer: "… [truncated]", minKeepLines: 2 })
              : cutList(section.text, caps.get(section));
    return `${title}\n\n${sections
        .map(cut)
        .filter((text) => Buffer.byteLength(text) >= MIN_SECTION)
        .join("\n\n")}\n`;
}
