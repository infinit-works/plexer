/** Finds the part of the index that an edit inside of definitions or isolated standalone functions changes, so that the rest can stay. */
import { join } from "node:path";
import { scopeOf } from "../context/scopes.js";
import { getSqliteMeta, prepareStmt } from "../storage/sqlite-store.js";
import { isArtifactNode } from "../util/graph-types.js";
import { compareUtf16 } from "../util/paths.js";
import { readSourceFileCached as readSourceFile } from "../util/read-cache.js";
import { readExtraction, readResolveOptions } from "./extract-cache.js";
import { linkCode } from "./resolve.js";
import { normIdent, SCHEMA_NODE_EXT_RE } from "./resolve/index.js";
import { mapTerm } from "./types/terms.js";
import { looksSame } from "./types/visible.js";

/** Links between definitions, which a change of docs or settings can't change. */
export const BETWEEN_DEFINITIONS = ["calls", "references", "extends", "implements", "contains"];
/** The links that code has through names. All others come from its text, or lead to something else than code. */
export const CODE_RELATIONS = [...BETWEEN_DEFINITIONS, "imports", "reexports", "dynamic_load"];

const BETWEEN_FILES = new Set(["imports", "reexports", "asset_link", "dynamic_load"]);
const NOT_SEEN = new Set(["span", "body_hash", "chars", "summary", "dependency"]);
const MIN_SCOPE_NODES = 5;
const LOCKFILE_RE =
    /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|cargo\.lock|poetry\.lock|uv\.lock|wally\.lock|gemfile\.lock|composer\.lock|pipfile\.lock|flake\.lock)$/i;
const SCHEMA_ARTIFACT_PATH_RE = /(?:openapi|swagger|asyncapi|schema)/i;
const OPENAPI_CONTENT_RE = /"(?:openapi|swagger|asyncapi)"|^(?:openapi|swagger|asyncapi)\s*:/m;
const JSON_SCHEMA_DEF_RE = /"(?:title|definitions|\$defs)"/;
const JSON_OR_YAML_RE = /\.(?:json|jsonc|ya?ml)$/i;
const SCHEMA_FN_PREFIX_RE = /^(?:handle|resolve|validate|parse)/;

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

function makeShapesReader() {
    const numbers = new Map();
    const number = (value) => {
        const key = JSON.stringify(value);
        let id = numbers.get(key);
        if (id === undefined) {
            id = numbers.size;
            numbers.set(key, id);
        }
        return id;
    };
    return (terms) => {
        const known = [];
        let depth = 0;
        const read = (term) => {
            if (known[term] === undefined) {
                known[term] = `outer ${depth++}`;
                known[term] = number(mapTerm(terms[term], read));
                depth--;
            }
            return known[term];
        };
        return (value) => mapTerm(["any", value], read);
    };
}

const seenOf = (node) =>
    Object.entries(node)
        .filter(([key, value]) => value != null && !NOT_SEEN.has(key))
        .sort(([a], [b]) => compareUtf16(a, b));

function parseSpanNums(span) {
    return (span?.match(/\d+/g) ?? []).map(Number);
}

function orderOf(nodes) {
    const spans = nodes.map(({ span }) => parseSpanNums(span)),
        lines = [...new Set(spans.flat())].sort((a, b) => a - b);
    return spans.map((span) => span.map((line) => lines.indexOf(line)));
}

function spansOverlap(a, b) {
    const [a0, a1 = a0] = parseSpanNums(a),
        [b0, b1 = b0] = parseSpanNums(b);
    return a0 != null && b0 != null && a0 <= b1 && b0 <= a1;
}

function isStandaloneFunction(def) {
    if (!def || def.kind !== "function" || def.owner || def.declaration) return false;
    const name = def.name;
    if (!name || name === "default" || name.startsWith("_") || /[.:#]/.test(name)) return false;
    const hashIdx = typeof def.id === "string" ? def.id.indexOf("#") : -1;
    if (hashIdx < 0) return false;
    const suffix = def.id.slice(hashIdx + 1);
    return suffix === name;
}

function extractTypesParts(rawEdges) {
    const {
        terms = [],
        defs = {},
        uses,
        parents = [],
        stars,
        globalStars,
        shared,
        methods,
        ...others
    } = rawEdges.find(({ types }) => types)?.types ?? {};
    return { terms, defs, parents, stars, globalStars, shared, methods, others };
}

/**
 * Checks whether `old` and `now` differ ONLY by added or removed standalone top-level functions, while every shared
 * definition, file node, inter-file raw edge, and type structure remains identical. Returns `{ names, removedIds }`
 * or null if anything else changed.
 */
function isolatedFunctionDiff(old, now) {
    const [oldFile, ...oldDefs] = old.nodes.toSorted((a, b) => compareUtf16(a.id, b.id));
    const [nowFile, ...nowDefs] = now.nodes.toSorted((a, b) => compareUtf16(a.id, b.id));
    if (!oldFile || !nowFile || JSON.stringify(seenOf(oldFile)) !== JSON.stringify(seenOf(nowFile))) return null;
    const between = (e) => JSON.stringify(e.rawEdges.filter(({ relation }) => BETWEEN_FILES.has(relation)));
    if (between(old) !== between(now)) return null;

    const oldById = new Map(oldDefs.map((d) => [d.id, d]));
    const nowById = new Map(nowDefs.map((d) => [d.id, d]));
    const commonOld = [],
        commonNow = [],
        added = [],
        removed = [];
    for (const d of oldDefs) {
        const match = nowById.get(d.id);
        if (match) {
            commonOld.push(d);
            commonNow.push(match);
        } else removed.push(d);
    }
    for (const d of nowDefs) if (!oldById.has(d.id)) added.push(d);
    if (added.length === 0 && removed.length === 0) return null;

    const changedDefs = [...added, ...removed];
    if (!changedDefs.every(isStandaloneFunction)) return null;

    const nameCountsOld = new Map();
    const nameCountsNow = new Map();
    for (const d of oldDefs) nameCountsOld.set(d.name, (nameCountsOld.get(d.name) ?? 0) + 1);
    for (const d of nowDefs) nameCountsNow.set(d.name, (nameCountsNow.get(d.name) ?? 0) + 1);
    for (const d of added)
        if ((nameCountsOld.get(d.name) ?? 0) > 0 || (nameCountsNow.get(d.name) ?? 0) > 1) return null;
    for (const d of removed)
        if ((nameCountsNow.get(d.name) ?? 0) > 0 || (nameCountsOld.get(d.name) ?? 0) > 1) return null;

    for (let i = 0; i < commonOld.length; i++) {
        if (JSON.stringify(seenOf(commonOld[i])) !== JSON.stringify(seenOf(commonNow[i]))) return null;
    }
    if (JSON.stringify(orderOf(commonOld)) !== JSON.stringify(orderOf(commonNow))) return null;
    for (const d of added) if (commonNow.some((c) => spansOverlap(d.span, c.span))) return null;
    for (const d of removed) if (commonOld.some((c) => spansOverlap(d.span, c.span))) return null;

    const oldT = extractTypesParts(old.rawEdges);
    const nowT = extractTypesParts(now.rawEdges);
    const reader = makeShapesReader();
    const readOld = reader(oldT.terms),
        readNow = reader(nowT.terms);
    const shapeStruct = (t, read) =>
        JSON.stringify([
            read([t.parents.map(([type, parent]) => [type, parent]), t.stars, t.globalStars, t.shared, t.methods]),
            t.others,
        ]);
    if (shapeStruct(oldT, readOld) !== shapeStruct(nowT, readNow)) return null;

    const addedNames = new Set(added.map((d) => d.name));
    const removedNames = new Set(removed.map((d) => d.name));
    const commonDefEntries = (defs, skip, read) =>
        Object.entries(defs)
            .filter(([suffix]) => !skip.has(suffix))
            .sort(([a], [b]) => compareUtf16(a, b))
            .map(([suffix, { arity, isStatic, isInner, ...facts }]) => [suffix, arity, isStatic, isInner, read(facts)]);
    if (
        JSON.stringify(commonDefEntries(oldT.defs, removedNames, readOld)) !==
        JSON.stringify(commonDefEntries(nowT.defs, addedNames, readNow))
    )
        return null;

    return {
        names: changedDefs.map((d) => d.name),
        removedIds: removed.map((d) => d.id),
    };
}

function valueContainsAnyName(val, names) {
    if (typeof val === "string") return names.has(val);
    if (!val || typeof val !== "object") return false;
    if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
            const item = val[i];
            if (typeof item === "string") {
                if (names.has(item)) return true;
            } else if (item && typeof item === "object" && valueContainsAnyName(item, names)) return true;
        }
        return false;
    }
    for (const k in val) {
        if (names.has(k) || valueContainsAnyName(val[k], names)) return true;
    }
    return false;
}

function mentionsContainsAnyName(val, nameList) {
    if (typeof val === "string") {
        for (let i = 0; i < nameList.length; i++) if (val.includes(nameList[i])) return true;
        return false;
    }
    if (!val || typeof val !== "object") return false;
    if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) if (mentionsContainsAnyName(val[i], nameList)) return true;
        return false;
    }
    for (const k in val) if (mentionsContainsAnyName(val[k], nameList)) return true;
    return false;
}

function cleanFileReferencesAnyName(rawEdges, names, nameList) {
    for (let i = 0; i < rawEdges.length; i++) {
        const e = rawEdges[i];
        if ((e.name && names.has(e.name)) || (e.qualifier && names.has(e.qualifier))) return true;
        if (e.mentions && mentionsContainsAnyName(e.mentions, nameList)) return true;
        if (e.types) {
            const t = e.types;
            if (
                valueContainsAnyName(t.terms, names) ||
                valueContainsAnyName(t.uses, names) ||
                valueContainsAnyName(t.defs, names) ||
                valueContainsAnyName(t.parents, names) ||
                valueContainsAnyName(t.stars, names) ||
                valueContainsAnyName(t.globalStars, names) ||
                valueContainsAnyName(t.shared, names) ||
                valueContainsAnyName(t.methods, names)
            )
                return true;
        }
    }
    return false;
}

function hasEdgeAffectedByRemoval(store, removedIds) {
    const codeRelSet = new Set(CODE_RELATIONS);
    const stmt = prepareStmt(store, "SELECT source, relation FROM graph_edges WHERE target = ?");
    for (let i = 0; i < removedIds.length; i++) {
        const id = removedIds[i];
        const targetPath = id.slice(0, id.indexOf("#"));
        const rows = stmt.all(id);
        for (let j = 0; j < rows.length; j++) {
            const { source, relation } = rows[j];
            if (!codeRelSet.has(relation)) return true;
            const hashIdx = source.indexOf("#");
            const srcPath = hashIdx >= 0 ? source.slice(0, hashIdx) : source;
            if (srcPath !== targetPath) return true;
        }
    }
    return false;
}

function scopesRemainSame(discoveredScopes, currentScopes, codeNodes) {
    if (!Array.isArray(discoveredScopes) || discoveredScopes.length <= 1) return true;
    const counts = new Map(discoveredScopes.map((s) => [s.prefix, 0]));
    for (let i = 0; i < codeNodes.length; i++) {
        const n = codeNodes[i];
        if (n.kind === "file" || isArtifactNode(n)) continue;
        const pfx = scopeOf(n.path, discoveredScopes).prefix;
        counts.set(pfx, (counts.get(pfx) ?? 0) + 1);
    }
    const kept = discoveredScopes.filter((s) => s.prefix === "" || (counts.get(s.prefix) ?? 0) >= MIN_SCOPE_NODES);
    const next =
        kept.length === 0
            ? [{ prefix: "", label: "", markers: [] }]
            : kept.length === 1 && kept[0].prefix === ""
              ? [{ prefix: "", label: "", markers: kept[0].markers }]
              : kept;
    return (
        Array.isArray(currentScopes) &&
        next.length === currentScopes.length &&
        next.every((s, i) => s.prefix === currentScopes[i].prefix)
    );
}

function schemaNodesMightMatch(cleanMap, changedNames) {
    const changedNorms = new Set();
    for (const name of changedNames) changedNorms.add(normIdent(name));
    for (const [path, entry] of cleanMap) {
        if (!SCHEMA_NODE_EXT_RE.test(path)) continue;
        for (let i = 0; i < entry.nodes.length; i++) {
            const sn = entry.nodes[i];
            if (sn.kind !== "function" && sn.kind !== "method") continue;
            const snNorm = normIdent(sn.name);
            if (!snNorm) continue;
            if (changedNorms.has(snNorm) || changedNorms.has(`resolve${snNorm}`) || changedNorms.has(`handle${snNorm}`))
                return true;
        }
    }
    return false;
}

function artifactsMightMentionAnyName(root, store, names) {
    const rows = prepareStmt(
        store,
        "SELECT path, kind FROM graph_nodes WHERE kind IN ('doc', 'manifest', 'config')",
    ).all();
    if (rows.length === 0) return false;
    const nameList = [...names];
    let strippedNorms = null;
    const getStrippedNorms = () => {
        if (!strippedNorms) {
            const set = new Set();
            for (let i = 0; i < nameList.length; i++) {
                const n = normIdent(nameList[i]);
                if (n) {
                    set.add(n);
                    const stripped = n.replace(SCHEMA_FN_PREFIX_RE, "");
                    if (stripped.length >= 3) set.add(stripped);
                }
            }
            strippedNorms = [...set];
        }
        return strippedNorms;
    };
    for (let i = 0; i < rows.length; i++) {
        const { path, kind } = rows[i];
        if (!path || LOCKFILE_RE.test(path)) continue;
        let text;
        try {
            text = readSourceFile(join(root, path));
        } catch {
            return true;
        }
        if (text === null) continue;
        for (let j = 0; j < nameList.length; j++) {
            if (text.includes(nameList[j])) return true;
        }
        if (
            kind !== "doc" &&
            JSON_OR_YAML_RE.test(path) &&
            (SCHEMA_ARTIFACT_PATH_RE.test(path) ||
                OPENAPI_CONTENT_RE.test(text) ||
                (text.includes('"$schema"') && JSON_SCHEMA_DEF_RE.test(text)))
        ) {
            const normText = text.replace(/_/g, "").toLowerCase();
            const norms = getStrippedNorms();
            for (let j = 0; j < norms.length; j++) {
                if (normText.includes(norms[j])) return true;
            }
        }
    }
    return false;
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
    const changedNames = new Set();
    const removedIds = [];
    for (const [path, now] of edited) {
        const old = known.get(path);
        if (
            !old ||
            SCHEMA_NODE_EXT_RE.test(path) ||
            now.nodes.some(isLuau) ||
            old.nodes.some(isLuau) ||
            mentions(old) !== mentions(now) ||
            hasLinksToLines(store, path)
        )
            return null;
        if (looksSame(old, now)) continue;
        // PHP function calls are case-insensitive; keep conservative full link for PHP definition changes.
        if (/\.php$/i.test(path)) return null;
        const diff = isolatedFunctionDiff(old, now);
        if (!diff) return null;
        for (const name of diff.names) changedNames.add(name);
        for (const id of diff.removedIds) removedIds.push(id);
    }

    const editedPaths = new Set(edited.keys());
    const nameList = changedNames.size > 0 ? [...changedNames] : null;
    if (nameList) {
        if (removedIds.length > 0 && hasEdgeAffectedByRemoval(store, removedIds)) return null;
        for (const entry of edited.values()) {
            for (let i = 0; i < entry.rawEdges.length; i++) {
                const m = entry.rawEdges[i].mentions;
                if (m && mentionsContainsAnyName(m, nameList)) return null;
            }
        }
    }

    const cleanMap = readExtraction(store, clean);
    if (nameList) {
        if (schemaNodesMightMatch(cleanMap, changedNames)) return null;
        for (const entry of cleanMap.values()) {
            if (cleanFileReferencesAnyName(entry.rawEdges, changedNames, nameList)) return null;
        }
        if (artifactsMightMentionAnyName(root, store, changedNames)) return null;
    }

    const all = [...cleanMap.values(), ...edited.values()],
        rawEdges = all.flatMap((file) => file.rawEdges).filter((edge) => !isMention(edge));
    const nodes = all.flatMap((file) => file.nodes).sort((a, b) => compareUtf16(a.id, b.id));
    if (changedNames.size > 0 && !scopesRemainSame(options.discoveredScopes, options.scopes, nodes)) return null;

    const namesOf = (from) => new Set(Object.values(from).flat()),
        kept = Object.fromEntries(Object.entries(outside).filter(([path]) => !edited.has(path)));
    const { edges, outsideNames } = linkCode(nodes, rawEdges, options, {
        files: editedPaths,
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
        files: editedPaths,
        nodes: [...edited.values()].flatMap((file) => file.nodes),
        edges: edges.filter(({ relation }) => CODE_RELATIONS.includes(relation)),
        outsideNames: { ...kept, ...outsideNames },
    };
}
