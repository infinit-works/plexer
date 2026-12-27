/** Who uses a symbol, or what it uses: `plexer callers`, `plexer_trace_calls` and the JavaScript API. */
import { openSearchIndex, pathsUsingName } from "../ask/search-index.js";
import { suggestNearTargets } from "../ask/text-helpers.js";
import { isWalkEdgeAllowed, resolveSymbol } from "../context/symbol-query.js";
import { isArtifactNode, isInterfaceDispatchEdge, qualifiedName } from "../util/graph-types.js";
import { GENERIC_MEMBER_NAMES } from "../util/id.js";
import { compareUtf16, isTestPath } from "../util/paths.js";
import { escapeRegExp, fmtLine, isSpanCovered, spanRange } from "../util/spans.js";
import { reachable } from "../util/languages.js";
import { artifactLinksForTarget, edgeWalk } from "./traverse.js";

export const CALLERS_BUDGET_BYTES = 4800;
export const CALLERS_FULL_BUDGET_BYTES = 8600;
const MAX_TARGET_LINES = 50,
    MAX_USER_LINES = 30,
    MAX_WHOLE_USERS = 12,
    MAX_QUOTED_LINES = 8,
    MAX_QUOTE = 160;
const MAX_POSSIBLE = 16,
    MAX_LISTED = 5,
    MAX_LINKED = 16;
const COMMENT_RE = /^\s*(?:\/\/|#|--|\*)/,
    STRING_RE = /(["'`])(?:\\.|(?!\1|\\).)*\1/g;

const isFile = (node) => node.kind === "file";
const isCallable = (node) => node.kind === "method" || node.kind === "function";
const leafOf = (name) =>
    String(name ?? "")
        .split(/[.:#]/)
        .pop();
const startOf = (node) => spanRange(node.span)?.start ?? 1;
const isProven = ({ confidence }) => !confidence || confidence === "extracted" || confidence === "exact";
const EDGE_FILTERS = {
    default: (edge) => isWalkEdgeAllowed(edge),
    extracted: (edge) => isWalkEdgeAllowed(edge) && isProven(edge),
    all: (edge) => isWalkEdgeAllowed(edge, { includeInterfaceDispatch: true }),
};

/** Leaves out files that the word index knows do not use the name. */
export function filesUsingName(files, name, contextDir) {
    const store = files.length > 15 && contextDir ? openSearchIndex(contextDir) : null;
    if (!store) return files;
    const using = new Set(
        pathsUsingName(
            store,
            name,
            files.map(({ path }) => path),
        ),
    );
    return files.filter(({ path }) => using.has(path));
}

/**
 * Matches a use of the name: for a function only a call or a member, for anything else the word. With users in the
 * index, only a call on an object is still open.
 */
function useOf(symbol, name, hasUsers) {
    const word = escapeRegExp(name);
    if (hasUsers) return new RegExp(`(?:\\.|::|:|->)\\s*${word}\\s*\\(`);
    if (!isCallable(symbol)) return new RegExp(`(?<![\\w$])${word}(?![\\w$])`);
    const bareCall =
        GENERIC_MEMBER_NAMES.has(name.toLowerCase()) || name.length < 4 ? "" : `|(?<![\\w$.])${word}\\s*\\(`;
    return new RegExp(`(?:\\.|::|:|->)\\s*${word}\\s*\\(|(?:\\.|::)\\s*${word}\\b(?!\\s*[=(:])${bareCall}`);
}

function definitionOf(name) {
    const word = escapeRegExp(name),
        modifiers = "(?:(?:public|private|protected|static|async|export|override)\\s+)*";
    return new RegExp(
        `\\b(?:function|def|fn|func)\\b[^(\\n]*\\b${word}\\s*\\(|^\\s*${modifiers}${word}\\s*\\([^)\\n]*\\)\\s*(?::[^={;\\n]+)?[{;]`,
    );
}

/**
 * Lines that use the name without a link in the index, one for each symbol around them. They are places to check, not
 * callers.
 * A very common name matches too much to say anything.
 */
function possibleUses(graph, read, symbol, users, contextDir) {
    const name = leafOf(symbol.name),
        isMember =
            isCallable(symbol) && (symbol.exported || symbol.owner || symbol.kind === "method" || name !== symbol.name);
    if (isFile(symbol) || name.length < 3 || !/^[\w$]+$/.test(name) || (users.length && !isMember)) return [];
    const namesakes = new Set(
        (graph._byId.has(symbol.id) ? resolveSymbol(graph, name) : []).filter(isCallable).map(({ id }) => id),
    );
    const known = new Set([symbol.id, ...users.map(({ id }) => id)]);
    for (const id of namesakes)
        for (const { relation, source } of graph._inEdges.get(id) ?? []) if (relation === "calls") known.add(source);

    const files = graph.nodes
        .filter(
            (node) =>
                isFile(node) &&
                !isArtifactNode(node) &&
                (!symbol.path || reachable(node.path, symbol.path)) &&
                !(users.length && isTestPath(node.path)),
        )
        .sort((a, b) => Number(isTestPath(a.path)) - Number(isTestPath(b.path)) || compareUtf16(a.path, b.path));
    const use = useOf(symbol, name, users.length > 0),
        definition = definitionOf(name),
        own = spanRange(symbol.span),
        found = [];
    for (const file of filesUsingName(files, name, contextDir)) {
        const around = graph._nodesByPath
            .get(file.path)
            .filter((node) => !isFile(node) && !isArtifactNode(node))
            .map((node) => ({ node, ...spanRange(node.span) }))
            .filter(({ start }) => start);
        for (const [i, text] of (read(file.path) ?? []).entries()) {
            const line = i + 1,
                code = text.includes(name) && !COMMENT_RE.test(text) ? text.replace(STRING_RE, "$1$1") : "";
            if (
                !use.test(code) ||
                definition.test(code) ||
                (own && file.path === symbol.path && line >= own.start && line <= own.end)
            )
                continue;
            const enclosing =
                around
                    .filter(({ start, end }) => line >= start && line <= end)
                    .sort((a, b) => a.end - a.start - (b.end - b.start))[0]?.node ?? file;
            if (known.has(enclosing.id) || (namesakes.has(enclosing.id) && startOf(enclosing) === line)) continue;
            known.add(enclosing.id);
            found.push({
                path: file.path,
                line,
                enclosing: isFile(enclosing) ? null : enclosing.name,
                span: isFile(enclosing) ? null : enclosing.span,
                text: text.trim().slice(0, MAX_QUOTE),
            });
            if (found.length > MAX_POSSIBLE) return GENERIC_MEMBER_NAMES.has(name.toLowerCase()) ? [] : found;
        }
    }
    return found;
}

/** Tests that use the file of a symbol, but not the symbol itself. */
function testsAround(graph, symbol, users) {
    const own = new Set(users.map(({ node }) => node?.path)),
        tests = new Set();
    for (const { id } of graph._nodesByPath.get(symbol.path) ?? []) {
        for (const edge of graph._inEdges.get(id) ?? []) {
            const path = isWalkEdgeAllowed(edge) && graph._byId.get(edge.source)?.path;
            if (path && path !== symbol.path && !own.has(path) && isTestPath(path)) tests.add(path);
        }
    }
    return [...tests].sort(compareUtf16);
}

function linkedArtifacts(graph, symbol, direction) {
    const ids = isFile(symbol)
        ? graph._nodesByPath
              .get(symbol.path)
              .filter((node) => !isArtifactNode(node))
              .map(({ id }) => id)
        : [symbol.id, symbol.path];
    return artifactLinksForTarget(
        graph,
        new Set(ids),
        direction === "in" ? { direction, includeBroken: false, transitive: true, includeSchema: true } : { direction },
    );
}

/** Code before tests, nearer before farther. */
const byImportance = (a, b) =>
    a.depth - b.depth ||
    Number(isTestPath(a.node?.path ?? "")) - Number(isTestPath(b.node?.path ?? "")) ||
    compareUtf16(a.node?.path ?? a.id, b.node?.path ?? b.id) ||
    (a.node && b.node ? startOf(a.node) - startOf(b.node) : 0);

/**
 * One entry for every symbol that a query names. A name that is not in the index gives an entry without `symbol`, with
 * `suggestions`.
 * `hits` are links from the index. `possible` are lines with the same name that the index could not tie to the symbol.
 */
export function findCallers(
    graph,
    read,
    queries,
    { direction = "in", depth = 1, in: within, limit, confidence = "default", links = false, contextDir } = {},
) {
    const seen = new Set();
    return queries.flatMap((query) => {
        const symbols = resolveSymbol(graph, query, within ? { in: within } : {}).filter(
            ({ id }) => !seen.has(id) && seen.add(id),
        );
        const possible = (symbol, users) =>
            direction === "in" ? possibleUses(graph, read, symbol, users, contextDir) : [];
        if (!symbols.length) {
            if (seen.has(resolveSymbol(graph, query)[0]?.id)) return [];
            return [
                {
                    query,
                    hits: [],
                    possible: possible({ id: query, name: query, kind: "name" }, []),
                    suggestions: suggestNearTargets(graph, query, within, 3),
                },
            ];
        }
        return symbols.map((symbol) => {
            const found = edgeWalk(graph, symbol, direction, depth, EDGE_FILTERS[confidence]),
                hits = [...found].sort(byImportance).slice(0, limit);
            const throughInterfaces =
                confidence === "default" && direction === "in"
                    ? (graph._inEdges.get(symbol.id) ?? []).filter(isInterfaceDispatchEdge).length
                    : 0;
            return {
                query,
                symbol,
                hits,
                isCut: Boolean(found.truncated) || hits.length < found.length,
                throughInterfaces,
                possible: possible(symbol, found),
                tests: direction === "in" ? testsAround(graph, symbol, found) : [],
                links: links ? linkedArtifacts(graph, symbol, direction) : [],
            };
        });
    });
}

export const notFoundMessage = ({ query, suggestions }) =>
    `no symbol "${query}" in the index${suggestions.length ? ` — did you mean: ${suggestions.join(", ")}?` : " — check the spelling or run `plexer build`"}`;

const bytes = (text) => Buffer.byteLength(text, "utf8") + 1;
const quote = (line) => line.trim().slice(0, MAX_QUOTE);
const listed = (items, most = MAX_LISTED) =>
    `${items.slice(0, most).join(", ")}${items.length > most ? `, and ${items.length - most} more` : ""}`;

function sourceOf(read, node, maxLines) {
    const span = spanRange(node.span),
        lines = read(node.path);
    if (!span || !lines || span.end - span.start >= maxLines) return null;
    return lines
        .slice(span.start - 1, span.end)
        .map((line, i) => fmtLine(span.start + i, line))
        .join("\n");
}

/** How a user is linked: `calls`, `calls, a guess`, `calls render, step 2`. */
function linkLabel({ relation, confidence, depth, via, lspVerified }, root) {
    const through = via && !isFile(via) && (depth > 1 || isFile(root)) ? ` ${via.name}` : "";
    const how = lspVerified
        ? ", from the language server"
        : confidence === "interface_dispatch"
          ? ", through an interface"
          : isProven({ confidence })
            ? ""
            : ", a guess";
    return `${relation.replace(/^lsp_/, "")}${through}${how}${depth > 1 ? `, step ${depth}` : ""}`;
}

/** The lines of a user that hold the link. For what a symbol uses, the declaration. */
function shortHit(hit, root, read, direction) {
    const arrow = direction === "in" ? "←" : "→",
        label = linkLabel(hit, root);
    if (!hit.node) return `${arrow} ${hit.id} (${label}, not in this repository)`;
    const { node } = hit,
        name = isFile(node) ? "" : ` · ${qualifiedName(node)}`,
        lines = read(node.path);
    const sites =
        direction === "in" && hit.sites?.length ? [...new Set(hit.sites)].sort((a, b) => a - b) : [startOf(node)];
    const quotes = sites.map((line) => [line, quote(lines?.[line - 1] ?? "")]).filter(([, text]) => text);
    const head = `${arrow} ${node.path}:${sites.slice(0, MAX_QUOTED_LINES).join(",")}${sites.length > MAX_QUOTED_LINES ? ` and ${sites.length - MAX_QUOTED_LINES} more` : ""}${name} (${label})`;
    if (quotes.length < 2)
        return quotes.length && !(isFile(node) && direction === "out") ? `${head}: ${quotes[0][1]}` : head;
    return [head, ...quotes.slice(0, MAX_QUOTED_LINES).map(([line, text]) => `    ${line}: ${text}`)].join("\n");
}

function wholeHit(hit, root, read, direction) {
    if (!hit.node || isFile(hit.node) || isTestPath(hit.node.path)) return null;
    const span = spanRange(hit.node.span),
        source = span?.end > span?.start ? sourceOf(read, hit.node, MAX_USER_LINES) : null;
    return (
        source &&
        `${direction === "in" ? "←" : "→"} ${qualifiedName(hit.node)} (${linkLabel(hit, root)}) — ${hit.node.path}:${hit.node.span}\n${source}`
    );
}

function formatEntry(entry, read, { direction, source, seenSpans, budget }) {
    const { symbol, hits, possible, tests, links, throughInterfaces } = entry,
        side = direction === "in" ? "callers" : "callees";
    const head = symbol
        ? [`${qualifiedName(symbol)} (${symbol.kind}) — ${symbol.path}${symbol.span ? `:${symbol.span}` : ""}`]
        : [notFoundMessage(entry)];
    const span = symbol && !isFile(symbol) && spanRange(symbol.span),
        body = source && span && sourceOf(read, symbol, MAX_TARGET_LINES);
    if (
        body &&
        seenSpans &&
        span.end - span.start >= 14 &&
        isSpanCovered(seenSpans, symbol.path, span.start, span.end, 1)
    )
        head.push(`[seen: ${symbol.path}:${symbol.span}; --full]`);
    else if (body && bytes(body) < budget / 2) head.push(body);
    else if (symbol?.signature && !isFile(symbol)) head.push(quote(symbol.signature));

    const foot = [];
    if (possible.length) {
        const shown = possible.slice(0, MAX_POSSIBLE);
        foot.push(
            `${hits.length || !symbol ? "The same name, but not linked" : `No ${side} in the index. The same name, but not linked`}:`,
            ...shown.map(
                ({ path, line, enclosing, text }) => `? ${path}:${line}${enclosing ? ` · ${enclosing}` : ""}: ${text}`,
            ),
            ...(possible.length > shown.length
                ? [`? more: \`plexer grep "${leafOf(symbol?.name ?? entry.query)}"\``]
                : []),
        );
    } else if (symbol && !hits.length) foot.push(`No ${side} in the index.`);
    if (throughInterfaces)
        foot.push(
            `${throughInterfaces} more may call it through an interface: \`plexer callers ${symbol.name} --all\``,
        );
    if (tests?.length) foot.push(`Tests of the same file: ${listed(tests)}`);
    if (links?.length) {
        const ends = links.map((link) =>
            direction === "out" || link.direction === "out"
                ? `${link.targetNode?.path ?? link.target}${link.broken ? " (missing)" : ""}`
                : `${link.sourceNode?.path ?? link.source}${link.sites?.length ? `:${link.sites[0]}` : ""}`,
        );
        foot.push(`${direction === "in" ? "Linked from" : "Links to"}: ${listed([...new Set(ends)], MAX_LINKED)}`);
    }

    // Every link gets its line first. What is left of the budget shows short users whole.
    let left = budget - bytes([...head, ...foot].join("\n")) - 100;
    const lines = [];
    for (const hit of hits) {
        const line = shortHit(hit, symbol, read, direction);
        if (lines.length && bytes(line) > left) break;
        lines.push(line);
        left -= bytes(line);
    }
    if (lines.length < hits.length) {
        const rest = hits.slice(lines.length);
        lines.push(`… ${rest.length} more in ${listed([...new Set(rest.map(({ node, id }) => node?.path ?? id))])}`);
    } else {
        if (source)
            for (const [i, hit] of hits.slice(0, MAX_WHOLE_USERS).entries()) {
                const whole = wholeHit(hit, symbol, read, direction),
                    extra = whole && bytes(whole) - bytes(lines[i]);
                if (whole && extra <= left) {
                    lines[i] = whole;
                    left -= extra;
                }
            }
        if (entry.isCut) lines.push(`… more than ${hits.length} ${side}, the rest is left out`);
    }
    return [...head, ...lines, ...foot].join("\n");
}

/** The text of `findCallers` results. `source` adds the code of the symbol and of short users. */
export function formatCallers(
    entries,
    read,
    { direction = "in", source = true, seenSpans = null, budgetBytes = CALLERS_BUDGET_BYTES } = {},
) {
    const blocks = [];
    let left = budgetBytes;
    for (const [i, entry] of entries.entries()) {
        if (i && left < 400) {
            blocks.push(
                `Not shown: ${listed(entries.slice(i).map(({ symbol, query }) => (symbol ? `${symbol.path}:${qualifiedName(symbol)}` : query)))}`,
            );
            break;
        }
        const block = formatEntry(entry, read, {
            direction,
            source,
            seenSpans,
            budget: Math.max(700, left / (entries.length - i)),
        });
        blocks.push(block);
        left -= bytes(block) + 1;
    }
    return `${blocks.join("\n\n")}\n`;
}

const symbolJson = ({ id, name, kind, path, span }) => ({ id, name, kind, path, span });

/** The same results for `--json` and the API. `prefix` is the folder of a repository in a workspace. */
export function callersJson({ symbol, hits, possible, links, isCut }, prefix = "") {
    const at = (node) => ({ ...symbolJson(node), path: `${prefix}${node.path}` });
    return {
        ...(symbol ? { symbol: at(symbol) } : {}),
        hits: hits.map(({ id, relation, depth, via, node, sites, confidence, lspVerified }) => ({
            relation,
            depth,
            ...(via && !isFile(via) ? { via: via.name } : {}),
            ...(node ? at(node) : { id }),
            ...(sites?.length ? { sites } : {}),
            ...(confidence ? { confidence } : {}),
            ...(lspVerified ? { lspVerified } : {}),
        })),
        ...(isCut ? { truncated: true } : {}),
        ...(possible.length
            ? {
                  unlinkedCallSites: possible
                      .slice(0, MAX_POSSIBLE)
                      .map((place) => ({ ...place, path: `${prefix}${place.path}` })),
              }
            : {}),
        ...(links?.length
            ? {
                  artifactLinks: links.map(({ source, target, relation, sites, rawRef, refKind, broken, reason }) => ({
                      source,
                      target,
                      relation,
                      sites,
                      rawRef,
                      refKind,
                      broken,
                      reason,
                  })),
              }
            : {}),
    };
}
