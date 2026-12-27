import { pathUnderPrefix } from "../util/paths.js";

const CANONICAL_ROOT_SCOPES = Object.freeze([Object.freeze({ prefix: "", label: "", markers: Object.freeze([]) })]);
const LOOKS_LIKE_FILE_RE = /(?:^|\/)[^/]+\.[A-Za-z0-9]{1,10}$/;

export function scopeOf(path, scopes) {
    const list = Array.isArray(scopes) && scopes.length > 0 ? scopes : CANONICAL_ROOT_SCOPES;
    let best = null;
    for (const s of list) {
        if (s.prefix !== "" && (path === s.prefix || path.startsWith(`${s.prefix}/`))) {
            if (!best || s.prefix.length > best.prefix.length) best = s;
        }
    }
    return best ?? list.find((s) => s.prefix === "") ?? CANONICAL_ROOT_SCOPES[0];
}

export const scopeLabel = (prefix) => (prefix === "" ? "(root)" : `${prefix}/`);

export function scopesHereClause(scopes) {
    const list = Array.isArray(scopes) ? scopes : CANONICAL_ROOT_SCOPES;
    return list.length <= 1 ? "" : ` — scopes here: ${list.map((s) => scopeLabel(s.prefix)).join(" · ")}`;
}

export const scopesOfGraph = (graph) =>
    Array.isArray(graph?.meta?.scopes) && graph.meta.scopes.length > 0 ? graph.meta.scopes : CANONICAL_ROOT_SCOPES;

export function assertPrefixIndexed(graph, prefix) {
    const list = Array.isArray(prefix) ? prefix : [prefix];
    for (const p of list) {
        if (!p || graph.nodes.some((n) => pathUnderPrefix(n.path, p))) continue;
        const display = LOOKS_LIKE_FILE_RE.test(p) ? p : `${p}/`;
        throw new Error(
            `nothing indexed under "${display}"${scopesHereClause(scopesOfGraph(graph))} (or any path prefix)`,
        );
    }
}
