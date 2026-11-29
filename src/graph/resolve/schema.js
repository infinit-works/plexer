import { isCompoundIdentifierName } from "../../util/id.js";
import { pushMap } from "../../util/paths.js";

const SCHEMA_EXT_RE = /\.(?:proto|graphql|gql|sql)$/i;

function normalizeIdent(s) {
    return s.replace(/_/g, "").toLowerCase();
}

function singularizeSqlName(raw) {
    const clean = raw.includes(".") ? raw.slice(raw.lastIndexOf(".") + 1) : raw;
    if (clean.endsWith("ies") && clean.length > 4)
        return `${clean.slice(0, -3)}y`;
    if (clean.endsWith("ses") && clean.length > 4)
        return clean.slice(0, -2);
    if (clean.endsWith("s") && !clean.endsWith("ss") && clean.length > 3)
        return clean.slice(0, -1);
    return clean;
}

function ownerMatchesService(owner, serviceName) {
    if (!owner || !serviceName)
        return false;
    const no = normalizeIdent(owner);
    const ns = normalizeIdent(serviceName);
    if (no === ns)
        return true;
    return no.startsWith(ns) && /(?:impl|handler|handlers|server|grpc|service|controller|stub|client)$/.test(no);
}

function buildNonSchemaIndexes(nodes) {
    const callablesByNorm = new Map();
    const typesByNorm = new Map();
    for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (!n.path || n.kind === "file" || SCHEMA_EXT_RE.test(n.path))
            continue;
        if (n.kind === "function" || n.kind === "method") {
            pushMap(callablesByNorm, normalizeIdent(n.name), n);
        }
        else if (n.kind === "class" || n.kind === "struct" || n.kind === "interface" || n.kind === "module") {
            pushMap(typesByNorm, normalizeIdent(n.name), n);
        }
    }
    return { callablesByNorm, typesByNorm };
}

function resolveProtoRpcLink(schemaNode, callablesByNorm) {
    const rpcNorm = normalizeIdent(schemaNode.name);
    const cands = callablesByNorm.get(rpcNorm);
    if (!cands || cands.length === 0)
        return null;
    if (schemaNode.owner) {
        const ownerMatches = cands.filter((c) => ownerMatchesService(c.owner, schemaNode.owner));
        if (ownerMatches.length === 1)
            return ownerMatches[0];
        if (ownerMatches.length > 1)
            return null;
    }
    if (cands.length === 1 && isCompoundIdentifierName(schemaNode.name))
        return cands[0];
    return null;
}

function resolveGraphqlNodeLink(schemaNode, callablesByNorm, typesByNorm) {
    const norm = normalizeIdent(schemaNode.name);
    if (schemaNode.kind === "function") {
        for (const key of [norm, `resolve${norm}`, `handle${norm}`]) {
            const cands = callablesByNorm.get(key);
            if (cands?.length === 1)
                return cands[0];
        }
        return null;
    }
    if (schemaNode.kind === "struct" || schemaNode.kind === "interface") {
        for (const sfx of ["resolver", "resolvers", "handler", "handlers", "type"]) {
            const cands = typesByNorm.get(`${norm}${sfx}`);
            if (cands?.length === 1)
                return cands[0];
        }
    }
    return null;
}

const SQL_TYPE_SUFFIXES = ["repository", "repo", "store", "dao", "model", "entity", "table"];

function findUniqueSqlTableType(schemaName, typesByNorm) {
    const pluralNorm = normalizeIdent(schemaName.includes(".") ? schemaName.split(".").pop() : schemaName);
    const singNorm = normalizeIdent(singularizeSqlName(schemaName));
    const bases = pluralNorm === singNorm ? [pluralNorm] : [singNorm, pluralNorm];
    const hits = [];
    const seen = new Set();
    for (const base of bases) {
        for (const sfx of SQL_TYPE_SUFFIXES) {
            for (const c of typesByNorm.get(`${base}${sfx}`) ?? []) {
                if (!seen.has(c.id)) {
                    seen.add(c.id);
                    hits.push(c);
                }
            }
        }
    }
    return hits.length === 1 ? hits[0] : null;
}

function resolveSqlNodeLink(schemaNode, callablesByNorm, typesByNorm) {
    if (schemaNode.kind === "function") {
        const cands = callablesByNorm.get(normalizeIdent(schemaNode.name));
        return cands?.length === 1 && isCompoundIdentifierName(schemaNode.name) ? cands[0] : null;
    }
    if (schemaNode.kind === "struct" || schemaNode.kind === "type")
        return findUniqueSqlTableType(schemaNode.name, typesByNorm);
    return null;
}

/**
 * Emit unambiguous `schema_link` edges from Protobuf, GraphQL, and SQL schema
 * definitions to code handlers / repositories / resolvers.
 */
export function emitUnambiguousSchemaLinks(nodes, schemaNodes, emitResolvedEdge) {
    if (!schemaNodes || schemaNodes.length === 0)
        return;
    const { callablesByNorm, typesByNorm } = buildNonSchemaIndexes(nodes);
    if (callablesByNorm.size === 0 && typesByNorm.size === 0)
        return;
    for (let i = 0; i < schemaNodes.length; i++) {
        const sn = schemaNodes[i];
        const p = sn.path.toLowerCase();
        let target = null;
        if (p.endsWith(".proto") && sn.kind === "method")
            target = resolveProtoRpcLink(sn, callablesByNorm);
        else if (p.endsWith(".graphql") || p.endsWith(".gql"))
            target = resolveGraphqlNodeLink(sn, callablesByNorm, typesByNorm);
        else if (p.endsWith(".sql"))
            target = resolveSqlNodeLink(sn, callablesByNorm, typesByNorm);
        if (target && target.id !== sn.id)
            emitResolvedEdge(sn.id, target.id, "schema_link", "inferred", false);
    }
}
