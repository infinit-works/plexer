/**
 * What is linked with an edit that other files can notice: the users of what changed, their tests, and the files that
 * repeat something of it.
 */
import { createHash } from "node:crypto";
import { changedDeclarations } from "../../../blast/outline.js";
import { computeSymbolPostEditImpact } from "../../../blast/blast.js";
import { isFileLikeNode } from "../../../util/fs.js";
import { collectCoupledArtifacts } from "../drift-links.js";

const DOCUMENT = /\.(?:md|mdx|txt|rst|adoc|ini|cfg|conf|lock)$/i;
const MAX_CALLERS = 5,
    MAX_LINKED = 3;

/**
 * The words that an edit takes away or adds: with their quotes, such as the key of a message or the name of a table, or
 * all of them.
 */
function changedWords(chunks, pattern) {
    const [old, now] = ["oldText", "newText"].map(
        (side) => new Set(chunks.flatMap((chunk) => chunk[side].match(pattern) ?? [])),
    );
    return [...old.symmetricDifference(now)];
}
const QUOTED = /(["'`])[\w$][\w$./:-]*\1/g,
    WORD = /[\w$@./:-]+/g;

/** The definitions from before the edit that are written differently for others now, as the index has them. */
function changedSymbols(graph, rel, { names, texts, old, now }) {
    if (!names.size) return [];
    const changed = changedDeclarations([old, texts[0]], [now, texts[1]]);
    const nodes = graph._nodesByPath?.get(rel) ?? graph.nodes.filter(({ path }) => path === rel);
    return nodes.filter((node) => !isFileLikeNode(node) && changed.has(node.id.slice(rel.length + 1)));
}

/**
 * The files that use the edited one without calling it: a workflow, a page, a schema, or a document that repeats
 * something of the edit.
 */
function linkedByText(graph, rel, { symbols, chunks, isEdited }) {
    const contextText = [...symbols.map(({ name }) => name), ...changedWords(chunks, WORD)].join("\n");
    return collectCoupledArtifacts(graph, [rel], [], {
        contextText,
        maxItems: MAX_LINKED,
        touchedOnly: true,
        excludePath: isEdited,
    }).map(({ path, relation, label, hop, siteLine }) => ({
        target: path,
        relation,
        kind: label,
        label,
        hop,
        ...(siteLine ? { line: siteLine } : {}),
    }));
}

/**
 * The files linked with an edit, as `{ symbols, callers, tests, driftLinks }`, or null if there is nothing to look at.
 * - `edit`: from `readEdit`, null when the text before the edit is unknown, or for a file without code.
 * - `touched`: the definitions around the edited lines. They count when there is no `edit` to compare.
 * - `isContract`: the edit changed a route, a setting or the like.
 * - `isEdited`: tells the files that this session already changed.
 */
export function findLinkedFiles({ graph, root, rel, edit, touched, isContract, chunks, isEdited, skipImpact = false }) {
    if (DOCUMENT.test(rel)) return null;
    const symbols = edit ? changedSymbols(graph, rel, edit) : touched;
    const { callers, tests } =
        !skipImpact && (symbols.length || !edit)
            ? computeSymbolPostEditImpact(graph, root, {
                  file: rel,
                  symbols: symbols.map(({ id }) => id),
                  limit: MAX_CALLERS,
              })
            : { callers: [], tests: [] };
    const users = callers.filter(({ file, relation }) => !isEdited(file) && !/^(?:imports|reexports)$/.test(relation));
    const isForOthers =
        !edit || isContract || symbols.some(({ exported }) => exported) || changedWords(chunks, QUOTED).length > 0;
    const driftLinks = isForOthers ? linkedByText(graph, rel, { symbols, chunks, isEdited }) : [];
    if (!users.length && !driftLinks.length) return null;
    return {
        symbols: symbols.map(({ name, kind, span }) => ({ name, kind, span })),
        callers: users,
        tests,
        driftLinks,
    };
}

/** Whether this session has not seen this list yet. */
export function isNewList(state, root, rel, { symbols, callers, tests, driftLinks }) {
    if (!state) return true;
    const list = [
        symbols.map(({ name }) => name),
        callers.map(({ file, line }) => [file, line]),
        tests,
        driftLinks.map(({ target }) => target),
    ];
    const key = `${root}::${rel}::${createHash("sha256").update(JSON.stringify(list)).digest("hex").slice(0, 16)}`,
        known = state.emittedImpactKeys ?? [];
    if (known.includes(key)) return false;
    state.emittedImpactKeys = [...known, key].slice(-64);
    return true;
}
