/** Fills the word index from a built graph: everything after a full build, only the edited files after an edit. */
import {
    openSqliteStore,
    getSqliteMeta,
    prepareStmt,
    setSqliteMetaMany,
    withSqliteTransaction,
} from "../storage/sqlite-store.js";
import { tryRealpath } from "../util/fs.js";
import { isArtifactNode } from "../util/graph-types.js";
import { isNestedFixtureSubprojectPath, pushMap } from "../util/paths.js";
import { readSourceFileCached as readSourceFile } from "../util/read-cache.js";
import { resolveSafeRepoFile } from "../util/spans.js";
import { markdownSections } from "./docs-md.js";
import { updateSearchIndex, writeSearchIndex } from "./search-index.js";
import { wordsOfFile } from "./words.js";

const FIXTURE_PATH = /(?:^|\/)(?:fixtures?|__fixtures__|testdata)\//i;
const isSearchable = (node) =>
    Boolean(node?.path) && !FIXTURE_PATH.test(node.path) && !isNestedFixtureSubprojectPath(node.path);

function byPath(nodes) {
    const files = new Map();
    for (const node of nodes) if (isSearchable(node)) pushMap(files, node.path, node);
    return files;
}

function readText(root, realRoot, path) {
    const safe = resolveSafeRepoFile(root, realRoot, path);
    return safe ? (readSourceFile(safe.realFile, safe.stat) ?? "") : "";
}

/**
 * @param {string} outDir The index folder.
 * @param {{ nodes: object[] }} graph
 * @param {{ root: string, words?: Map<string, object>, dirtyPaths?: Iterable<string>, deletedPaths?: Iterable<string>,
 * dirtyNodes?: object[], markdownDocs?: { relPath: string, content: string }[], docsDigest: string }} opts
 *   `words` holds what the extract workers already counted. Without `dirtyPaths` everything is written.
 */
export function buildSearchIndex(
    outDir,
    graph,
    { root, words, dirtyPaths, deletedPaths = [], dirtyNodes, markdownDocs = [], docsDigest },
) {
    const store = openSqliteStore(outDir, { create: true }),
        realRoot = tryRealpath(root) ?? root;
    withSqliteTransaction(store, () => {
        const isUpdate = dirtyPaths && getSqliteMeta(store, "search_ready") === "1";
        const docsChanged = !isUpdate || docsDigest !== getSqliteMeta(store, "docs_hash"),
            dirty = new Set(dirtyPaths);
        setSqliteMetaMany(store, { search_ready: "1", docs_hash: docsDigest });
        const nodes = isUpdate ? (dirtyNodes ?? graph.nodes.filter((node) => dirty.has(node.path))) : graph.nodes,
            code = byPath(nodes.filter((node) => !isArtifactNode(node)));
        const sections = docsChanged
            ? byPath(markdownDocs.flatMap(({ relPath, content }) => markdownSections(relPath, content)))
            : [];
        const files = [...code, ...sections].flatMap(([path, inFile]) => {
            const counted = words?.get(path) ?? wordsOfFile(inFile, readText(root, realRoot, path));
            return counted ? [[path, counted]] : [];
        });
        if (!isUpdate) return writeSearchIndex(store, files);
        const oldSections = docsChanged
            ? prepareStmt(store, "SELECT DISTINCT path FROM search_docs WHERE node_id LIKE 'doc:%'")
                  .all()
                  .map(({ path }) => path)
            : [];
        return updateSearchIndex(store, [...dirty, ...deletedPaths, ...oldSections], files);
    });
}
