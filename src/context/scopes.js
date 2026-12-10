import { pathUnderPrefix } from "../util/paths.js";

const CANONICAL_ROOT_SCOPES = [{ prefix: "", label: "", markers: [] }];
const LOOKS_LIKE_FILE_RE = /(?:^|\/)[^/]+\.[A-Za-z0-9]{1,10}$/;

export function scopeOf(path, scopes) {
    for (const s of scopes) {
        if (s.prefix !== "" && (path === s.prefix || path.startsWith(`${s.prefix}/`))) return s;
    }
    return scopes.find((s) => s.prefix === "") ?? { prefix: "", label: "", markers: [] };
}

export const scopeLabel = (prefix) => (prefix === "" ? "(root)" : `${prefix}/`);

export function scopesHereClause(scopes) {
    return scopes.length <= 1 ? "" : ` — scopes here: ${scopes.map((s) => scopeLabel(s.prefix)).join(" · ")}`;
}

export const scopesOfGraph = (graph) => graph?.meta?.scopes ?? CANONICAL_ROOT_SCOPES;

export function assertPrefixIndexed(graph, prefix) {
    const list = Array.isArray(prefix) ? prefix : [prefix];
    for (const p of list) {
        if (!p || graph.nodes.some((n) => pathUnderPrefix(n.path, p))) continue;
        const display = LOOKS_LIKE_FILE_RE.test(p) ? p : `${p}/`;
        throw new Error(`nothing indexed under "${display}"${scopesHereClause(scopesOfGraph(graph))} (or any path prefix)`);
    }
}
