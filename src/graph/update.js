/** Finds the part of the index that an edit of some files changes, so that the rest can stay. */
import { join } from "node:path";
import { getSqliteMeta, prepareStmt } from "../storage/sqlite-store.js";
import { compareUtf16 } from "../util/paths.js";
import { MAX_ARTIFACT_BYTES, readSmallText } from "./artifact-shared.js";
import { readExtraction, readResolveOptions } from "./extract-cache.js";
import { linkCode } from "./resolve.js";
import { normIdent, SCHEMA_NODE_EXT_RE } from "./resolve/index.js";
import { affectedBy } from "./types/affected.js";

/** Links between definitions, which a change of docs or settings can't change. */
export const BETWEEN_DEFINITIONS = ["calls", "references", "extends", "implements", "contains"];
/** The links that code has through names. All others come from its text, or lead to something else than code. */
export const CODE_RELATIONS = [...BETWEEN_DEFINITIONS, "imports", "reexports", "dynamic_load"];
/** When more files than this part of the project get new links, it is as fast to link all of them. */
const MOST = 1 / 3;
/** What the name of a type or function can have around the name in a schema that it is for: `UserRepository` for the table `users`. */
const AROUND_SCHEMA_NAME = /^(?:handle|resolve|validate|parse)(?=.)|(?<=.)(?:impl|handlers?|resolvers?|server|servicer|grpc|service|controller|stub|client|repository|repo|store|dao|model|entity|table|type)?[ys]?$/g;

/** What a file says about things outside of the code, without the rest of its raw edges. */
const isMention = ({ mentions }) => Boolean(mentions);

/** The names of the definitions that only one of two versions of a file has, or that are of another kind in it. */
function renamed(old, now) {
    const [before, after] = [old, now].map(({ nodes }) => new Map(nodes.map(({ id, kind, name, owner, exported }) => [JSON.stringify([id, kind, name, owner, exported]), name])));
    return [...before, ...after].filter(([key]) => !before.has(key) || !after.has(key)).map(([, name]) => name);
}

/** Whether docs, settings, schemas or comments can mean one of these names. */
function areMentioned(names, { root, texts, rawEdges }) {
    const parts = names.map((name) => normIdent(name).replace(AROUND_SCHEMA_NAME, "")), isIn = (text) => { const all = normIdent(text); return parts.some((part) => all.includes(part)); };
    return rawEdges.some(({ mentions }) => mentions?.paths?.some(({ isSymbol, raw }) => isSymbol && isIn(raw)))
        || texts.some((path) => isIn(readSmallText(join(root, path), MAX_ARTIFACT_BYTES) ?? ""));
}

/** Whether something links to lines of a file, or to a file that does not have them. */
function hasLinksToLines(store, path) {
    return Boolean(prepareStmt(store, "SELECT 1 FROM graph_edges WHERE target = ? AND meta_json LIKE '%#L%' LIMIT 1").get(path));
}

/**
 * After an edit of files that existed before, with the same settings and docs: the new definitions of these files, and the new code links of
 * all files that the edit can matter to. Null when it can matter to everything. `artifacts` are the paths of the settings and docs.
 */
export function findUpdate({ root, store, edited, clean, artifacts, hasSameScopes }) {
    const options = readResolveOptions(store, root), outside = JSON.parse(getSqliteMeta(store, "outside_names") ?? "null");
    if (!options || !outside || [...edited.keys()].some((path) => SCHEMA_NODE_EXT_RE.test(path))) return null;
    const known = readExtraction(store, edited.keys()), others = readExtraction(store, clean);
    const edits = [...edited].map(([path, now]) => ({ path, old: known.get(path), now })), rawEdges = [...others.values()].flatMap((file) => file.rawEdges);
    const mentions = (file) => JSON.stringify(file.rawEdges.find(isMention));
    if (edits.some(({ path, old, now }) => !old || mentions(old) !== mentions(now) || hasLinksToLines(store, path))) return null;
    const names = edits.flatMap(({ old, now }) => renamed(old, now)), affected = affectedBy(edits, rawEdges), schemas = [...clean].filter((path) => SCHEMA_NODE_EXT_RE.test(path));
    if (!affected || affected.size > others.size * MOST || (names.length && areMentioned(names, { root, texts: [...artifacts, ...schemas], rawEdges }))) return null;

    const nodes = [...others.values(), ...edited.values()].flatMap((file) => file.nodes).sort((a, b) => compareUtf16(a.id, b.id));
    if (!hasSameScopes(nodes, options)) return null;
    const files = new Set([...edited.keys(), ...affected]);
    // Luau has its own linker, which links all of its files at once.
    if (nodes.some(({ path, luauMode }) => files.has(path) && (luauMode || path.endsWith(".luau")))) return null;
    const all = [...rawEdges, ...edits.flatMap(({ now }) => now.rawEdges)].filter((edge) => !isMention(edge));
    const namesOf = (from) => new Set(Object.values(from).flat()), kept = Object.fromEntries(Object.entries(outside).filter(([path]) => !files.has(path)));
    const { edges, outsideNames } = linkCode(nodes, all, options, { files, outsideNames: namesOf(kept) });
    // The others guess what a call on an unknown value means, unless values from outside have such a member.
    const before = namesOf(outside), after = namesOf({ ...kept, ...outsideNames }), differing = before.symmetricDifference(after);
    if (differing.size && all.some(({ file, types }) => types?.terms.some(([op, , name]) => op === "get" && differing.has(name)) && !files.has(file))) return null;
    return { files, nodes: edits.flatMap(({ now }) => now.nodes), edges: edges.filter(({ relation }) => CODE_RELATIONS.includes(relation)), outsideNames: { ...kept, ...outsideNames } };
}
