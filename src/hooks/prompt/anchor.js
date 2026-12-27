/** After a compaction the agent has lost what it read. This restates the work in progress. */
import { isAbsolute, relative, resolve } from "node:path";
import { loadGraphCached, loadGraphFileNodes } from "../../context/graph-store.js";
import { isFileLikeNode, isWithinRoot, tryStatSync } from "../../util/fs.js";
import { contextDirFor } from "../../util/paths.js";
import { invalidateSpanIfModified, isOutsideRelativePath, normalizeRelFile } from "../../util/spans.js";
import { formatWorkingSetAnchor } from "../agy/working-set.js";
import { buildUniqueRepoLabels } from "../agy/workspace-paths.js";
import { incomingEdges } from "../format.js";

const MAX_FILES = 3,
    MAX_BYTES = 1800;

/** The working set without files that are gone and symbols that a verified index no longer has. */
function currentWorkingSet(state, dirs, verified) {
    const ws = state.workingSet;
    if (!ws?.editedFiles?.length || !dirs.length) return formatWorkingSetAnchor(state);
    const labels = dirs.length > 1 ? buildUniqueRepoLabels(dirs) : [],
        files = [],
        names = new Set();
    for (const file of ws.editedFiles) {
        const normalized = normalizeRelFile(file);
        const matches = dirs.flatMap((root, index) => {
            const prefix = labels[index] && `${labels[index]}/`;
            const rel = prefix && normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
            const path = resolve(root, rel),
                stat = tryStatSync(path);
            return stat?.isFile() && isWithinRoot(path, root) ? [{ root, rel, stat }] : [];
        });
        if (matches.length !== 1) continue;
        const [{ root, rel, stat }] = matches;
        invalidateSpanIfModified(state, file, stat);
        files.push(file);
        if (!ws.symbols?.length || !verified?.has(root)) continue;
        for (const node of loadGraphFileNodes(root, rel)) if (node.name && !isFileLikeNode(node)) names.add(node.name);
    }
    return formatWorkingSetAnchor({
        ...state,
        workingSet: { ...ws, editedFiles: files, symbols: (ws.symbols ?? []).filter((symbol) => names.has(symbol)) },
    });
}

/** `file (lines): symbols | callers` for a file of a verified index. */
function describeFile(rawPath, dirs, verified, getGraph) {
    const labels = dirs.length > 1 ? buildUniqueRepoLabels(dirs) : [];
    for (const [index, root] of dirs.entries()) {
        if (!verified?.has(root)) continue;
        const prefix = labels[index] ? `${labels[index]}/` : "";
        let rel = normalizeRelFile(rawPath);
        if (isAbsolute(rawPath)) {
            rel = relative(resolve(root), resolve(rawPath)).replace(/\\/g, "/");
            if (isOutsideRelativePath(rel)) continue;
        } else if (prefix && rel.startsWith(prefix)) rel = rel.slice(prefix.length);
        const graph = getGraph?.(root) ?? loadGraphCached(contextDirFor(root));
        const nodes = graph?.nodes.filter((node) => node.path === rel) ?? [],
            file = nodes.find(isFileLikeNode);
        if (!file) continue;
        const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
        const symbols = nodes
            .filter((node) => !isFileLikeNode(node) && node.name)
            .slice(0, 4)
            .map((node) => `${node.name}(${node.span || "L1"})`);
        const callers = [
            ...new Set(
                incomingEdges(graph, resolve(root, rel), root)
                    .map((edge) => nodeById.get(edge.source)?.name)
                    .filter(Boolean),
            ),
        ].slice(0, 3);
        const lines = file.lines ?? file.lineCount;
        return `${prefix}${rel}${lines ? ` (${lines}L)` : ""}${symbols.length ? `: ${symbols.join(", ")}` : ""}${callers.length ? ` | callers: ${callers.join(", ")}` : ""}`;
    }
    return null;
}

/** Takes the reminder that waits since the last compaction. Null when there is none. */
export function takeCompactionAnchor(state, dirs, { verified, getGraph }) {
    const paths = (state.postCompactAnchorFiles ?? []).slice(0, MAX_FILES),
        wantsWorkingSet = state.postCompactWorkingSetReady;
    Object.assign(state, { postCompactAnchorFiles: [], postCompactWorkingSetReady: false });
    if (
        !dirs.length ||
        state.isReadOnlySubagent ||
        (state.lastUserStep >= 0 && state.lastCompactAnchorUserStep === state.lastUserStep)
    )
        return null;
    const workingSet = wantsWorkingSet ? currentWorkingSet(state, dirs, verified) : null;
    const files = [...new Set(paths.map((path) => describeFile(path, dirs, verified, getGraph)).filter(Boolean))];
    if (!workingSet && !files.length) return null;
    if (typeof state.lastUserStep === "number") state.lastCompactAnchorUserStep = state.lastUserStep;
    let text = workingSet ?? "";
    if (files.length)
        text += `${text && "\n"}[plexer] post-compaction working-set anchor (prior active files; read specific Lx-Ly spans if needed):`;
    for (const file of files) if (Buffer.byteLength(`${text}\n • ${file}`) <= MAX_BYTES) text += `\n • ${file}`;
    return text;
}
