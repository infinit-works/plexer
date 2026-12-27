/** Finds the part of the index that an edit inside of definitions changes, so that the rest can stay. */
import { getSqliteMeta, prepareStmt } from "../storage/sqlite-store.js";
import { compareUtf16 } from "../util/paths.js";
import { readExtraction, readResolveOptions } from "./extract-cache.js";
import { linkCode } from "./resolve.js";
import { SCHEMA_NODE_EXT_RE } from "./resolve/index.js";
import { looksSame } from "./types/visible.js";

/** Links between definitions, which a change of docs or settings can't change. */
export const BETWEEN_DEFINITIONS = ["calls", "references", "extends", "implements", "contains"];
/** The links that code has through names. All others come from its text, or lead to something else than code. */
export const CODE_RELATIONS = [...BETWEEN_DEFINITIONS, "imports", "reexports", "dynamic_load"];

/** What a file says about things outside of the code, without the rest of its raw edges. */
const isMention = ({ mentions }) => Boolean(mentions);
/** Luau has its own linker, which links all of its files at once. */
const isLuau = ({ path, luauMode }) => luauMode || path.endsWith(".luau");

/** Whether something links to lines of a file, or to a file that does not have them. */
function hasLinksToLines(store, path) {
    return Boolean(
        prepareStmt(store, "SELECT 1 FROM graph_edges WHERE target = ? AND meta_json LIKE '%#L%' LIMIT 1").get(path),
    );
}

/**
 * After an edit of files that existed before, with the same settings and docs: the new definitions and code links of
 * these files. Null when others can see a difference, because then any file can get other links.
 */
export function findUpdate({ root, store, edited, clean }) {
    const options = readResolveOptions(store, root),
        outside = JSON.parse(getSqliteMeta(store, "outside_names") ?? "null");
    if (!options || !outside) return null;
    const known = readExtraction(store, edited.keys()),
        mentions = ({ rawEdges }) => JSON.stringify(rawEdges.find(isMention));
    const isInside = ([path, now]) => {
        const old = known.get(path);
        return (
            old &&
            !SCHEMA_NODE_EXT_RE.test(path) &&
            !now.nodes.some(isLuau) &&
            mentions(old) === mentions(now) &&
            looksSame(old, now) &&
            !hasLinksToLines(store, path)
        );
    };
    if (![...edited].every(isInside)) return null;

    const all = [...readExtraction(store, clean).values(), ...edited.values()],
        rawEdges = all.flatMap((file) => file.rawEdges).filter((edge) => !isMention(edge));
    const nodes = all.flatMap((file) => file.nodes).sort((a, b) => compareUtf16(a.id, b.id));
    const namesOf = (from) => new Set(Object.values(from).flat()),
        kept = Object.fromEntries(Object.entries(outside).filter(([path]) => !edited.has(path)));
    const { edges, outsideNames } = linkCode(nodes, rawEdges, options, {
        files: new Set(edited.keys()),
        outsideNames: namesOf(kept),
    });
    // The others guess what a call on an unknown value means, unless values from outside have such a member.
    const differing = namesOf(outside).symmetricDifference(namesOf({ ...kept, ...outsideNames }));
    if (
        differing.size &&
        rawEdges.some(
            ({ file, types }) =>
                types?.terms.some(([op, , name]) => op === "get" && differing.has(name)) && !edited.has(file),
        )
    )
        return null;
    return {
        files: new Set(edited.keys()),
        nodes: [...edited.values()].flatMap((file) => file.nodes),
        edges: edges.filter(({ relation }) => CODE_RELATIONS.includes(relation)),
        outsideNames: { ...kept, ...outsideNames },
    };
}
