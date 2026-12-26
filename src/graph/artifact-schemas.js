/**
 * First-class schema, API, and i18n cross-artifact linkers (`schema_link`, `mount_link`).
 * Covers OpenAPI/Swagger, GraphQL, Protobuf, JSON Schema, and i18n locale JSON files.
 * Precision invariant: verified targets only — NEVER emits `broken: true`.
 */
import { posix } from "node:path";
import { isCompoundIdentifierName } from "../util/id.js";
import { parseJsonc } from "../util/jsonc.js";
import { compareUtf16, isTestPath } from "../util/paths.js";
import { normalizeRouteLiteral, resolvePreferredOwners } from "./artifact-code-links.js";
import { routeMethodKey } from "./contract-facts.js";
import { parseLightweightYaml } from "./artifact-manifests.js";
import { findValueLine, recordLink } from "./artifact-shared.js";

const SCHEMA_CODE_EXT_RE = /\.(?:sql|prisma|graphql|gql|proto)$/i;
const GRAPHQL_EXT_RE = /\.(?:graphql|gql)$/i;
const PROTO_EXT_RE = /\.proto$/i;
const OPENAPI_EXT_RE = /\.(?:ya?ml|json)$/i;
const JSON_SCHEMA_PATH_RE = /(?:^|\/)(?:[^/]+\.schema\.json|schemas?\/[^/]+\.json)$/i;
const I18N_LOCALE_PATH_RE = /(?:^|\/)(?:locales?|i18n|translations?|messages|lang)\/(?:[^/]+\/)?[^/]+\.json$/i;
const TOOL_CONFIG_JSON_RE = /^(?:package(?:-lock)?|tsconfig(?:\.[^/]+)?|jsconfig(?:\.[^/]+)?|biome|turbo|nx|renovate|vercel|deno|composer|lerna|typedoc)\.json$/i;
const OPENAPI_METHODS = ["get", "post", "put", "patch", "delete", "options", "head", "trace"];
const GRAPHQL_ROOT_TYPES = new Set(["Query", "Mutation", "Subscription"]);
const GENERIC_SCHEMA_NAMES = new Set([
    "error", "result", "response", "request", "status", "health", "config", "options",
    "params", "input", "output", "event", "item", "data", "meta", "info", "page", "node", "edge",
]);

const MAX_JSON_SCHEMA_DEFS = 32;
const MAX_I18N_KEYS_PER_FILE = 500;
const MAX_I18N_LINKS_PER_FILE = 64;

const normIdent = (s) => String(s || "").replace(/_/g, "").toLowerCase();

function pushMap(map, key, val) {
    const arr = map.get(key);
    if (!arr) map.set(key, [val]);
    else arr.push(val);
}

function pickUniqueNode(list) {
    if (!list || list.length === 0) return null;
    if (list.length === 1) return list[0];
    const nonTest = list.filter((n) => !isTestPath(n.path));
    if (nonTest.length === 1) return nonTest[0];
    const exp = (nonTest.length > 0 ? nonTest : list).filter((n) => n.exported);
    return exp.length === 1 ? exp[0] : null;
}

function resolveUniqueFromMap(map, keys) {
    for (const k of keys) {
        const hit = pickUniqueNode(map.get(k));
        if (hit) return hit;
    }
    return null;
}

function buildSchemaSymbolIndex(state) {
    const callablesByNorm = new Map();
    const typesByNorm = new Map();
    for (const n of state.codeNodeById.values()) {
        if (!n?.path || n.kind === "file" || !n.name || SCHEMA_CODE_EXT_RE.test(n.path)) continue;
        const norm = normIdent(n.name);
        if (!norm) continue;
        if (n.kind === "function" || n.kind === "method") pushMap(callablesByNorm, norm, n);
        else if (n.kind === "class" || n.kind === "struct" || n.kind === "interface" || n.kind === "enum" || n.kind === "type" || n.kind === "module")
            pushMap(typesByNorm, norm, n);
    }
    return { callablesByNorm, typesByNorm };
}

function parseJsonOrYaml(relPath, content) {
    try {
        const lower = relPath.toLowerCase();
        const obj = lower.endsWith(".json") ? parseJsonc(content) : parseLightweightYaml(content);
        return obj && typeof obj === "object" ? obj : null;
    }
    catch (err) {
        if (err instanceof SyntaxError) return null;
        throw err;
    }
}

function findHierarchicalKeyLine(lines, keyPath) {
    let startIdx = 0;
    for (let i = 0; i < keyPath.length; i++) {
        const lineNum = findValueLine(lines, keyPath[i], startIdx);
        startIdx = Math.max(0, lineNum - 1);
    }
    return startIdx + 1;
}

function emitOpenApiPathLinks(state, relPath, rawPath, pathItem, lineNum, { routeDefs, routeDefsByMethod, routeDefsAny }) {
    const normPath = normalizeRouteLiteral(rawPath);
    if (!normPath) return;
    const declaredMethods = OPENAPI_METHODS.filter((m) => pathItem[m] && typeof pathItem[m] === "object");
    if (declaredMethods.length > 0 && routeDefsByMethod?.size) {
        let matchedAny = false;
        for (const method of declaredMethods) {
            const mk = routeMethodKey(method, normPath);
            const mOwners = mk ? resolvePreferredOwners(routeDefsByMethod.get(mk), 3) : [];
            const owners = mOwners.length > 0 ? mOwners : resolvePreferredOwners(routeDefsAny?.get(normPath), 3);
            if (!owners.length) continue;
            matchedAny = true;
            const ref = `${method.toUpperCase()} ${rawPath}`;
            for (const handlerRel of owners) {
                recordLink(state, relPath, handlerRel, "schema_link", "extracted", lineNum, ref, "openapi_path");
            }
        }
        if (matchedAny || routeDefsAny) return;
    }
    if (!routeDefs?.size) return;
    for (const handlerRel of resolvePreferredOwners(routeDefs.get(normPath), 3)) {
        recordLink(state, relPath, handlerRel, "schema_link", "extracted", lineNum, rawPath, "openapi_path");
    }
}

function extractOpenApiLinks(state, relPath, content, symIdx) {
    if (!(content.includes("openapi") || content.includes("swagger")) || !content.includes("paths")) return;
    const parsed = parseJsonOrYaml(relPath, content);
    if (!parsed || !(parsed.openapi || parsed.swagger) || !parsed.paths || typeof parsed.paths !== "object") return;
    const lines = content.split(/\r?\n/);
    const routeCtx = {
        routeDefs: state.codeContracts?.routeDefs,
        routeDefsByMethod: state.codeContracts?.routeDefsByMethod,
        routeDefsAny: state.codeContracts?.routeDefsAny,
    };
    const pathKeys = Object.keys(parsed.paths).sort(compareUtf16);
    for (const rawPath of pathKeys) {
        const pathItem = parsed.paths[rawPath];
        if (!pathItem || typeof pathItem !== "object") continue;
        const pathLine = findHierarchicalKeyLine(lines, [rawPath]);
        emitOpenApiPathLinks(state, relPath, rawPath, pathItem, pathLine, routeCtx);
        for (const method of OPENAPI_METHODS) {
            const op = pathItem[method];
            const opId = typeof op?.operationId === "string" ? op.operationId.trim() : "";
            if (!opId || opId.length < 3) continue;
            const norm = normIdent(opId);
            const target = resolveUniqueFromMap(symIdx.callablesByNorm, [norm, `handle${norm}`, `resolve${norm}`]);
            if (target && target.path !== relPath) {
                recordLink(state, relPath, target.id, "schema_link", "inferred", findHierarchicalKeyLine(lines, [rawPath, opId]), opId, "openapi_operation");
            }
        }
    }
}

function countBracesOutsideComments(line, commentChar) {
    let delta = 0, quote = null;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote) {
            if (ch === "\\" && quote === '"') i++;
            else if (ch === quote) quote = null;
            continue;
        }
        if (commentChar && line.startsWith(commentChar, i)) break;
        if (ch === '"' || ch === "'") { quote = ch; continue; }
        if (ch === "{") delta++;
        else if (ch === "}") delta--;
    }
    const body = commentChar ? line.replace(commentChar === "//" ? /\/\/.*$/ : /#.*$/, (m, off) => {
        // Return original when comment token appeared inside a quote by slicing safely below.
        let q = null;
        for (let k = 0; k < off; k++) {
            const c = line[k];
            if (q) { if (c === "\\" && q === '"') k++; else if (c === q) q = null; }
            else if (c === '"' || c === "'") q = c;
        }
        return q ? m : "";
    }) : line;
    return { body, delta };
}

function emitGraphQlRootField(state, relPath, lineNum, fieldText, symIdx) {
    const fieldM = /^([A-Za-z_][A-Za-z0-9_]{2,60})\s*(?:\([^)]*\))?\s*:/.exec(fieldText.trim());
    if (!fieldM) return;
    const fieldName = fieldM[1];
    const norm = normIdent(fieldName);
    const target = resolveUniqueFromMap(symIdx.callablesByNorm, [norm, `resolve${norm}`, `handle${norm}`]);
    if (target && target.path !== relPath) {
        recordLink(state, relPath, target.id, "schema_link", "inferred", lineNum, fieldName, "graphql_field");
    }
}

function emitGraphQlInlineBlock(state, relPath, lineNum, afterBrace, symIdx) {
    const inner = afterBrace.replace(/\}\s*$/, "").trim();
    if (!inner) return;
    for (const part of inner.split(/[,;]+/)) emitGraphQlRootField(state, relPath, lineNum, part, symIdx);
}

function emitGraphQlTypeDecl(state, relPath, lineNum, trimmed, symIdx) {
    const typeM = /^(?:extend\s+)?(?:type|input|interface|enum)\s+([A-Z][A-Za-z0-9_]{3,60})\b/.exec(trimmed);
    if (!typeM || GRAPHQL_ROOT_TYPES.has(typeM[1]) || GENERIC_SCHEMA_NAMES.has(typeM[1].toLowerCase())) return;
    const name = typeM[1];
    const norm = normIdent(name);
    const keys = [`${norm}resolver`, `${norm}resolvers`, `${norm}handler`, `${norm}handlers`, `${norm}type`];
    if (isCompoundIdentifierName(name)) keys.unshift(norm);
    const target = resolveUniqueFromMap(symIdx.typesByNorm, keys);
    if (target && target.path !== relPath) {
        recordLink(state, relPath, target.id, "schema_link", "inferred", lineNum, name, "graphql_type");
    }
}

function updateGraphQlParenDepth(text, depth) {
    let next = depth;
    for (const ch of text) {
        if (ch === "(") next++;
        else if (ch === ")") next = Math.max(0, next - 1);
    }
    return next;
}

function processGraphQlSchemaLine(ctx, trimmed, lineNum, prevDepth) {
    const { state, relPath, symIdx } = ctx;
    if (ctx.pendingField !== null && ctx.rootBlockDepth > 0 && prevDepth === ctx.rootBlockDepth) {
        ctx.pendingField.text += ` ${trimmed}`;
        ctx.fieldParenDepth = updateGraphQlParenDepth(trimmed, ctx.fieldParenDepth);
        if (ctx.fieldParenDepth === 0 && trimmed.includes(":")) {
            emitGraphQlRootField(state, relPath, ctx.pendingField.line, ctx.pendingField.text, symIdx);
            ctx.pendingField = null;
        }
        return;
    }
    const rootM = /^(?:extend\s+)?type\s+(Query|Mutation|Subscription)\b(.*)$/.exec(trimmed);
    const openText = rootM ? (rootM[2] ?? "") : (ctx.pendingRoot ? trimmed : null);
    const openIdx = openText !== null ? openText.indexOf("{") : -1;
    if (openIdx >= 0) {
        ctx.rootBlockDepth = prevDepth + 1;
        ctx.pendingRoot = false;
        emitGraphQlInlineBlock(state, relPath, lineNum, openText.slice(openIdx + 1), symIdx);
        return;
    }
    if (rootM) { ctx.pendingRoot = true; return; }
    if (ctx.pendingRoot && /^(?:type|input|interface|enum|scalar|union|directive|schema)\b/.test(trimmed)) ctx.pendingRoot = false;
    if (ctx.rootBlockDepth > 0 && prevDepth === ctx.rootBlockDepth) {
        if (trimmed.includes("(") && !trimmed.includes(")")) {
            ctx.pendingField = { text: trimmed, line: lineNum };
            ctx.fieldParenDepth = updateGraphQlParenDepth(trimmed, 0);
        } else {
            emitGraphQlRootField(state, relPath, lineNum, trimmed, symIdx);
        }
    } else if (prevDepth === 0) {
        emitGraphQlTypeDecl(state, relPath, lineNum, trimmed, symIdx);
    }
}

function extractGraphQlSchemaLinks(state, relPath, content, getSymIdx) {
    if (!content.includes("type ") && !content.includes("input ") && !content.includes("interface ") && !content.includes("enum ")) return;
    const ctx = { state, relPath, symIdx: getSymIdx(), rootBlockDepth: -1, pendingRoot: false, pendingField: null, fieldParenDepth: 0 };
    const lines = content.split(/\r?\n/);
    let depth = 0;
    for (let i = 0; i < lines.length; i++) {
        const { body, delta } = countBracesOutsideComments(lines[i], "#");
        const trimmed = body.trim();
        const prevDepth = depth;
        depth = Math.max(0, depth + delta);
        if (trimmed) processGraphQlSchemaLine(ctx, trimmed, i + 1, prevDepth);
        if (ctx.rootBlockDepth > 0 && depth < ctx.rootBlockDepth) {
            ctx.rootBlockDepth = -1;
            ctx.pendingField = null;
            ctx.fieldParenDepth = 0;
        }
    }
}

function resolveProtoRpcTarget(rpcName, serviceName, symIdx) {
    const norm = normIdent(rpcName);
    const cands = symIdx.callablesByNorm.get(norm) ?? symIdx.callablesByNorm.get(`handle${norm}`) ?? [];
    if (cands.length === 0) return null;
    if (serviceName) {
        const ns = normIdent(serviceName);
        const ownerHits = cands.filter((c) => {
            if (!c.owner) return false;
            const no = normIdent(c.owner);
            return no === ns || (no.startsWith(ns) && /(?:impl|handler|handlers|server|grpc|service|controller|stub|client)$/.test(no));
        });
        const uniqueOwner = pickUniqueNode(ownerHits);
        if (uniqueOwner) return uniqueOwner;
    }
    return isCompoundIdentifierName(rpcName) ? pickUniqueNode(cands) : null;
}

function emitProtoRpcMatches(state, relPath, lineNum, text, curService, symIdx) {
    for (const rpcM of text.matchAll(/\brpc\s+([A-Za-z_][A-Za-z0-9_]{2,60})\s*\(/g)) {
        const target = resolveProtoRpcTarget(rpcM[1], curService, symIdx);
        if (target && target.path !== relPath) {
            recordLink(state, relPath, target.id, "schema_link", "inferred", lineNum, rpcM[1], "proto_rpc");
        }
    }
}

function emitProtoServiceLink(state, relPath, lineNum, svcName, symIdx) {
    const norm = normIdent(svcName);
    const target = resolveUniqueFromMap(symIdx.typesByNorm, [
        norm, `${norm}impl`, `${norm}server`, `${norm}handler`, `${norm}handlers`, `${norm}service`, `${norm}client`,
    ]);
    if (target && target.path !== relPath) {
        recordLink(state, relPath, target.id, "schema_link", "inferred", lineNum, svcName, "proto_service");
    }
}

function emitProtoMessageLink(state, relPath, lineNum, trimmed, symIdx) {
    const msgM = /^message\s+([A-Z][A-Za-z0-9_]{3,60})\b/.exec(trimmed);
    if (!msgM || GENERIC_SCHEMA_NAMES.has(msgM[1].toLowerCase()) || !isCompoundIdentifierName(msgM[1])) return;
    const target = resolveUniqueFromMap(symIdx.typesByNorm, [normIdent(msgM[1])]);
    if (target && target.path !== relPath) {
        recordLink(state, relPath, target.id, "schema_link", "inferred", lineNum, msgM[1], "proto_message");
    }
}

function extractProtoSchemaLinks(state, relPath, content, getSymIdx) {
    if (!content.includes("service ") && !content.includes("rpc ") && !content.includes("message ")) return;
    const symIdx = getSymIdx();
    const lines = content.split(/\r?\n/);
    let depth = 0;
    let curService = null;
    let serviceDepth = -1;
    let pendingService = null;
    for (let i = 0; i < lines.length; i++) {
        const { body, delta } = countBracesOutsideComments(lines[i], "//");
        const trimmed = body.trim();
        const prevDepth = depth;
        depth = Math.max(0, depth + delta);
        if (trimmed) {
            const svcM = /^service\s+([A-Z][A-Za-z0-9_]{2,60})\b(.*)$/.exec(trimmed);
            if (svcM) emitProtoServiceLink(state, relPath, i + 1, svcM[1], symIdx);
            const openText = svcM ? (svcM[2] ?? "") : (pendingService ? trimmed : null);
            const openIdx = openText !== null ? openText.indexOf("{") : -1;
            if (openIdx >= 0) {
                curService = svcM ? svcM[1] : pendingService;
                serviceDepth = prevDepth + 1;
                pendingService = null;
                const inner = openText.slice(openIdx + 1);
                if (inner.includes("rpc ")) emitProtoRpcMatches(state, relPath, i + 1, inner, curService, symIdx);
            } else if (svcM) {
                pendingService = svcM[1];
            } else {
                if (pendingService && /^(?:service|message|enum|syntax|package|option|import)\b/.test(trimmed)) pendingService = null;
                if (curService && prevDepth === serviceDepth && trimmed.includes("rpc ")) emitProtoRpcMatches(state, relPath, i + 1, trimmed, curService, symIdx);
                else if (prevDepth === 0) emitProtoMessageLink(state, relPath, i + 1, trimmed, symIdx);
            }
        }
        if (serviceDepth > 0 && depth < serviceDepth) { curService = null; serviceDepth = -1; }
    }
}

function isJsonSchemaDocument(relPath, content, parsed) {
    const base = posix.basename(relPath);
    if (TOOL_CONFIG_JSON_RE.test(base)) return false;
    const hasSchemaMarker = Boolean(
        parsed.properties || parsed.definitions || parsed.$defs || parsed.oneOf || parsed.anyOf
        || parsed.allOf || parsed.items || parsed.enum || (typeof parsed.type === "string")
        || (typeof parsed.$schema === "string" && /json-schema\.org/i.test(parsed.$schema)),
    );
    if (/\.schema\.json$/i.test(base)) return true;
    if (JSON_SCHEMA_PATH_RE.test(relPath)) return hasSchemaMarker;
    if (!content.includes('"$schema"') || typeof parsed.$schema !== "string") return false;
    return /json-schema\.org/i.test(parsed.$schema) && hasSchemaMarker;
}

function extractJsonSchemaLinks(state, relPath, content, getSymIdx, schemaBasenameCounts, allJsonPaths) {
    const base = posix.basename(relPath);
    if (!base.toLowerCase().endsWith(".json") || TOOL_CONFIG_JSON_RE.test(base)) return;
    if (!JSON_SCHEMA_PATH_RE.test(relPath) && !content.includes('"$schema"')) return;
    const parsed = parseJsonOrYaml(relPath, content);
    if (!parsed || !isJsonSchemaDocument(relPath, content, parsed)) return;

    const baseLower = base.toLowerCase();
    const refs = state.codeContracts?.jsonSchemaRefs?.get(baseLower) ?? [];
    const uniqueBase = (schemaBasenameCounts.get(baseLower) ?? 0) === 1;
    for (const ref of refs) {
        if (!ref.raw || ref.raw.includes("://")) continue;
        const rawPosix = ref.raw.replace(/\\/g, "/");
        const resolvedRel = rawPosix.startsWith("./") || rawPosix.startsWith("../")
            ? posix.normalize(posix.join(posix.dirname(ref.relPath), rawPosix))
            : null;
        const normRaw = rawPosix.replace(/^\.\//, "");
        const hasDirPart = normRaw.includes("/");
        let suffixUnique = false;
        if (!resolvedRel && hasDirPart && relPath.endsWith(`/${normRaw}`)) {
            const suffix = `/${normRaw}`;
            let count = 0;
            for (const p of allJsonPaths) if (p.endsWith(suffix)) count++;
            suffixUnique = count === 1;
        }
        const matched = resolvedRel
            ? relPath === resolvedRel
            : relPath === normRaw || suffixUnique || (!hasDirPart && uniqueBase);
        if (matched) {
            recordLink(state, relPath, ref.relPath, "schema_link", "extracted", 1, ref.raw, "json_schema_ref");
        }
    }

    const lines = content.split(/\r?\n/);
    const defNames = [];
    if (typeof parsed.title === "string" && /^[A-Za-z_][A-Za-z0-9_]{3,60}$/.test(parsed.title.trim())) {
        defNames.push(parsed.title.trim());
    }
    for (const bag of [parsed.definitions, parsed.$defs]) {
        if (bag && typeof bag === "object" && !Array.isArray(bag)) {
            for (const k of Object.keys(bag)) {
                if (/^[A-Za-z_][A-Za-z0-9_]{3,60}$/.test(k)) defNames.push(k);
            }
        }
    }
    const uniqueSorted = [...new Set(defNames)].sort(compareUtf16).slice(0, MAX_JSON_SCHEMA_DEFS);
    if (uniqueSorted.length === 0) return;
    const symIdx = getSymIdx();
    for (const name of uniqueSorted) {
        if (GENERIC_SCHEMA_NAMES.has(name.toLowerCase()) || !isCompoundIdentifierName(name)) continue;
        const norm = normIdent(name);
        const target = resolveUniqueFromMap(symIdx.typesByNorm, [norm])
            ?? resolveUniqueFromMap(symIdx.callablesByNorm, [`validate${norm}`, `parse${norm}`]);
        if (target && target.path !== relPath) {
            recordLink(state, relPath, target.id, "schema_link", "inferred", findValueLine(lines, name), name, "json_schema");
        }
    }
}

function collectLocaleLeafKeys(obj, prefix, depth, out) {
    if (!obj || typeof obj !== "object" || depth > 8) return;
    for (const [k, v] of Object.entries(obj)) {
        const full = prefix ? `${prefix}.${k}` : k;
        if (typeof v === "string") {
            if (depth >= 2 || full.length >= 8) out.push(full);
        }
        else if (v && typeof v === "object" && !Array.isArray(v)) {
            collectLocaleLeafKeys(v, full, depth + 1, out);
        }
    }
}

function extractI18nLocaleLinks(state, relPath, content) {
    const i18nCalls = state.codeContracts?.i18nCalls;
    if (!i18nCalls || i18nCalls.size === 0 || !I18N_LOCALE_PATH_RE.test(relPath)) return;
    const parsed = parseJsonOrYaml(relPath, content);
    if (!parsed || Array.isArray(parsed)) return;
    const rawKeys = [];
    collectLocaleLeafKeys(parsed, "", 1, rawKeys);
    if (rawKeys.length === 0) return;
    const matchedKeys = rawKeys.filter((k) => i18nCalls.has(k));
    if (matchedKeys.length === 0) return;
    const keys = [...new Set(matchedKeys)].sort(compareUtf16).slice(0, MAX_I18N_KEYS_PER_FILE);
    let lines = null;
    let emitted = 0;
    for (const key of keys) {
        if (emitted >= MAX_I18N_LINKS_PER_FILE) break;
        const sites = i18nCalls.get(key);
        if (!sites || sites.length === 0) continue;
        lines ??= content.split(/\r?\n/);
        const lineNum = findHierarchicalKeyLine(lines, key.split("."));
        const uniqueFiles = [...new Set(sites.map((s) => s.relPath))].sort(compareUtf16);
        for (const codeRel of uniqueFiles) {
            if (emitted >= MAX_I18N_LINKS_PER_FILE) break;
            if (codeRel === relPath) continue;
            recordLink(state, relPath, codeRel, "mount_link", "extracted", lineNum, key, "i18n_key");
            emitted++;
        }
    }
}

/** Run OpenAPI, GraphQL, Protobuf, JSON Schema, and i18n locale linkers across code and artifact files. */
export function extractSchemaAndI18nArtifactLinks(state, artifactFiles) {
    const schemaCodeSources = new Map();
    for (const item of state.codeContracts?.schemaSourceTexts ?? []) {
        if (item?.relPath && typeof item.content === "string") schemaCodeSources.set(item.relPath, item.content);
    }
    const sortedArtifacts = Array.isArray(artifactFiles)
        ? [...artifactFiles].filter((af) => af && typeof af.content === "string").sort((a, b) => compareUtf16(a.relPath, b.relPath))
        : [];
    const schemaBasenameCounts = new Map();
    const allJsonPaths = [];
    for (const af of sortedArtifacts) {
        if (GRAPHQL_EXT_RE.test(af.relPath) || PROTO_EXT_RE.test(af.relPath)) {
            if (!schemaCodeSources.has(af.relPath)) schemaCodeSources.set(af.relPath, af.content);
        }
        if (af.relPath.toLowerCase().endsWith(".json")) {
            allJsonPaths.push(af.relPath);
            const b = posix.basename(af.relPath).toLowerCase();
            schemaBasenameCounts.set(b, (schemaBasenameCounts.get(b) ?? 0) + 1);
        }
    }

    let symIdx = null;
    const getSymIdx = () => (symIdx ??= buildSchemaSymbolIndex(state));

    for (const relPath of [...schemaCodeSources.keys()].sort(compareUtf16)) {
        const content = schemaCodeSources.get(relPath);
        if (GRAPHQL_EXT_RE.test(relPath)) extractGraphQlSchemaLinks(state, relPath, content, getSymIdx);
        else if (PROTO_EXT_RE.test(relPath)) extractProtoSchemaLinks(state, relPath, content, getSymIdx);
    }

    for (const af of sortedArtifacts) {
        if (OPENAPI_EXT_RE.test(af.relPath) && (af.content.includes("openapi") || af.content.includes("swagger"))) {
            extractOpenApiLinks(state, af.relPath, af.content, getSymIdx());
        }
        if (af.relPath.toLowerCase().endsWith(".json")) {
            extractJsonSchemaLinks(state, af.relPath, af.content, getSymIdx, schemaBasenameCounts, allJsonPaths);
            extractI18nLocaleLinks(state, af.relPath, af.content);
        }
    }
}
