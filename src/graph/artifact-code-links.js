/**
 * Links from and to code that go through text: files that code reads, routes, events, tables, settings, and what
 * comments point to. What each file says comes from `code-mentions.js`. A link needs a target that exists, so none of
 * these is ever broken.
 */
import { extname, join, posix } from "node:path";
import { ensureMapSet } from "../util/id.js";
import { compareUtf16, globToRegExp, isTestPath } from "../util/paths.js";
import {
    dirnameRel,
    MAX_ARTIFACT_BYTES,
    normalizeRepoRelPath,
    readSmallText,
    recordLink,
    resolveDiskOrCodeTarget,
    resolveUniqueSymbol,
    tryResolveWithSuffixes,
} from "./artifact-shared.js";
import { canBePath, isEventName, isQueuedName, isTextKey, pathsIn, tablesIn } from "./code-mentions.js";
import {
    buildConstantIndex,
    collectMountedRouterPrefixes,
    extractArtifactEnvKeys,
    extractArtifactTopicRefs,
    extractGatewayRoutes,
    normalizeRoutePath,
    resolveExprValue,
    routeMethodKey,
} from "./contract-facts.js";

const MAX_GLOB_EXPAND_TARGETS = 48;

const ENV_CONTRACT_ARTIFACT_RE =
    /(?:^|\/)(?:\.env(?:\.[^/]+)?|docker-compose[^/]*\.ya?ml|compose[^/]*\.ya?ml|\.github\/workflows\/[^/]+\.ya?ml)$/i;
const DOCKERFILE_BASENAME_RE = /(?:^|\/)dockerfile(?:\.[^/]+)?$/i;
/** Schemas with a grammar of their own. `artifact-schemas.js` links them. */
const API_SCHEMA_RE = /\.(?:graphql|gql|proto)$/i;

const DOC_URL_SUFFIXES = [".md", ".mdx", "/index.md"];
const DOC_EXTS = new Set([".md", ".mdx", ".rst", ".adoc"]);

function resolveVerifiedRepoTarget(state, sourceRel, sourceDir, rawPath, opts = {}) {
    const clean = rawPath.trim().replace(/\\/g, "/");
    if (!clean || !canBePath(clean, opts.allowDir)) return null;
    const localNorm = sourceDir ? normalizeRepoRelPath(sourceDir, clean, false) : null;
    const repoNorm = normalizeRepoRelPath("", clean, true);
    const hit =
        (localNorm && localNorm !== sourceRel ? resolveDiskOrCodeTarget(state, localNorm) : null) ??
        (repoNorm && repoNorm !== sourceRel ? resolveDiskOrCodeTarget(state, repoNorm) : null);
    return hit && (opts.allowDir || hit.kind !== "dir") ? hit : null;
}

function resolveGlobRepoTargets(state, sourceRel, sourceDir, rawGlob) {
    const clean = String(rawGlob || "")
        .trim()
        .replace(/\\/g, "/");
    if (!clean || clean.startsWith("http://") || clean.startsWith("https://") || clean.includes("${"))
        return { dirTarget: null, fileTargets: [] };
    const prefixRaw = clean.split(/[*?[\]{}]/)[0].replace(/\/+$/, "");
    const dirHit =
        prefixRaw && prefixRaw !== "."
            ? resolveVerifiedRepoTarget(state, sourceRel, sourceDir, prefixRaw, { allowDir: true })
            : null;
    const joined = clean.startsWith("/")
        ? clean.replace(/^\/+/, "")
        : (sourceDir ? posix.normalize(posix.join(sourceDir, clean)) : posix.normalize(clean)).replace(/^\.\//, "");
    const fileTargets = [];
    if (joined && joined !== ".." && !joined.startsWith("../") && !joined.startsWith("..\\") && state.repoFileSet) {
        const rx = globToRegExp(joined);
        for (const f of state.repoFileSet) {
            if (f !== sourceRel && rx.test(f)) fileTargets.push(f);
        }
        if (fileTargets.length > 1) fileTargets.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        if (fileTargets.length > MAX_GLOB_EXPAND_TARGETS) fileTargets.length = MAX_GLOB_EXPAND_TARGETS;
    }
    return { dirTarget: dirHit?.kind === "dir" ? dirHit.target : null, fileTargets };
}

function resolveDocUrlAgainstSites(state, url) {
    if (!state.docsSites?.length) return null;
    const cleanUrl = url.split("#")[0].split("?")[0].replace(/\/+$/, "");
    for (const site of state.docsSites) {
        for (const prefix of site.siteUrls || []) {
            if (!cleanUrl.startsWith(prefix)) continue;
            const sub = cleanUrl.slice(prefix.length).replace(/^\/+/, "");
            const baseRel = sub ? normalizeRepoRelPath(site.rootDir, sub, false) : null;
            const hit = baseRel ? tryResolveWithSuffixes(state, baseRel, DOC_URL_SUFFIXES, false) : null;
            if (hit && hit.kind !== "dir") return hit.target;
        }
    }
    return null;
}

/** The definition that a comment names, when only one has that name. */
function findNamedDefinition(state, raw) {
    const name = raw.trim().replace(/[.,;:)>`]+$/, "");
    return (
        (/[.#]/.test(name) && state.uniqueOwnerMember.get(name.replace("#", "."))) || resolveUniqueSymbol(state, name)
    );
}

/** Links a file to those that its code reads and to what its comments point to. */
function linkPaths(state, source, paths, isWorkflowScript = false) {
    const dir = dirnameRel(source),
        fileAt = (raw, allowDir) => resolveVerifiedRepoTarget(state, source, dir, raw, { allowDir })?.target;
    for (const { line, raw, refKind, isSymbol, isGlob, allowDir, nonCodeOnly } of paths) {
        if (refKind.startsWith("doc_comment")) {
            const symbol = isSymbol && findNamedDefinition(state, raw),
                isOther = symbol && symbol.path !== source;
            const target = isSymbol
                ? isOther && symbol.id
                : refKind === "doc_comment_url"
                  ? resolveDocUrlAgainstSites(state, raw)
                  : fileAt(raw.split("#")[0]);
            if (target && target !== source)
                recordLink(state, source, target, "doc_link", "inferred", line, raw, refKind);
            continue;
        }
        const { dirTarget, fileTargets } = isGlob
            ? resolveGlobRepoTargets(state, source, dir, raw)
            : { dirTarget: fileAt(raw, allowDir), fileTargets: [] };
        for (const target of [dirTarget, ...fileTargets]) {
            if (!target || target === source || (nonCodeOnly && state.codeFilePaths.has(target))) continue;
            const relation = isWorkflowScript
                ? "workflow_link"
                : DOC_EXTS.has(extname(target).toLowerCase())
                  ? "doc_link"
                  : "asset_link";
            recordLink(
                state,
                source,
                target,
                relation,
                "extracted",
                line,
                raw,
                isWorkflowScript ? "script_io" : refKind,
            );
        }
    }
}

/** Links the pages that have an attribute or id to the code that looks for it. */
function linkAnchors(state, path, anchors = []) {
    for (const [, name, kind] of anchors) {
        const isId = kind === "html_id_mount",
            pages = (isId ? state.htmlIdMounts : state.htmlDataMounts)?.get(name) ?? [];
        for (const { file, line } of pages)
            if (file !== path)
                recordLink(state, file, path, "mount_link", "extracted", line, isId ? `#${name}` : name, kind);
    }
}

const segmentCount = (route) => route.split("/").filter(Boolean).length;

/** The calls of HTTP routes, as `{ route, line, raw, origin, method }`. `consts` are the constants of the file. */
export function calledRoutes(path, calls = [], consts) {
    return calls.flatMap(([line, address, method]) => {
        const text = valueOf(address, consts, path),
            origin = /^https?:\/\/[^/]+/.exec(text)?.[0] ?? "",
            raw = text?.slice(origin.length),
            route = normalizeRoutePath(raw);
        return text?.includes("/") && segmentCount(route) >= 2 ? [{ route, line, raw, origin, method }] : [];
    });
}

/** The text of what `code-mentions.js` found, which can depend on the constants of the file. */
const valueOf = (one, consts, path) => (one.of ? resolveExprValue(one.of, consts, /\.pyi?$/i.test(path))?.trim() : one);

/** Adds to a set of files, up to one more than `most`. A name in more files than that says nothing. */
function addOwner(owners, key, path, most) {
    const files = ensureMapSet(owners, key);
    if (files.size <= most) files.add(path);
}

function addUse(uses, key, use, most) {
    if (!uses.has(key)) uses.set(key, []);
    if (uses.get(key).length < most) uses.get(key).push(use);
}

/** What all files say, by what it is about. */
class Contracts {
    envOwners = new Map();
    routeDefs = new Map();
    routeDefsByMethod = new Map();
    routeDefsAny = new Map();
    routeCalls = new Map();
    sent = new Map();
    awaited = new Map();
    sqlDefs = new Map();
    sqlDefLines = new Map();
    sqlRefs = new Map();
    cliFlags = new Map();
    i18nCalls = new Map();
    jsonSchemaRefs = new Map();
    schemaSourceTexts = [];

    addTables(path, tables = []) {
        const isSql = isSqlOrPrismaFile(path);
        for (const [line, raw, isDefined] of tables) {
            const key = raw.toLowerCase();
            if (!isDefined) addUse(this.sqlRefs, key, { relPath: path, line, raw }, 32);
            if (!isDefined && !isSql) continue;
            addOwner(this.sqlDefs, key, path, 12);
            if (!this.sqlDefLines.has(key)) this.sqlDefLines.set(key, new Map());
            if (!this.sqlDefLines.get(key).has(path)) this.sqlDefLines.get(key).set(path, line);
        }
    }

    addRoutes(path, { routes = [], calls }, consts, prefixes = []) {
        for (const [route, methods] of routes) {
            for (const full of [route, ...[...prefixes].map((prefix) => prefix + route)]) {
                const key = normalizeRoutePath(full);
                if (segmentCount(key) < 2) continue;
                addOwner(this.routeDefs, key, path, 3);
                if (!methods.length) addOwner(this.routeDefsAny, key, path, 3);
                for (const method of methods) addOwner(this.routeDefsByMethod, routeMethodKey(method, key), path, 3);
            }
        }
        for (const { route, ...call } of calledRoutes(path, calls, consts))
            addUse(this.routeCalls, route, { relPath: path, ...call }, 24);
    }

    add(path, mentions, consts, prefixes) {
        const { variables = [], sent = [], awaited = [], flags = [], texts = [], schemas = [] } = mentions,
            value = (one) => valueOf(one, consts, path);
        for (const one of variables)
            if (!one.of || COMPOSED_ENV_KEY_RE.test(value(one))) addOwner(this.envOwners, value(one), path, 8);
        this.addRoutes(path, mentions, consts, prefixes);
        for (const [line, name, isAdded] of sent) {
            const raw = value(name);
            if (isEventName(raw) && (!isAdded || isQueuedName(raw)))
                addUse(this.sent, raw, { relPath: path, line, raw }, 24);
        }
        for (const name of awaited) if (isEventName(value(name))) addOwner(this.awaited, value(name), path, 8);
        this.addTables(path, mentions.tables);
        for (const flag of flags) addOwner(this.cliFlags, flag, path, 8);
        for (const [line, key] of texts)
            if (isTextKey(value(key) ?? "")) addUse(this.i18nCalls, value(key), { relPath: path, line }, 24);
        for (const [line, raw] of schemas)
            addUse(
                this.jsonSchemaRefs,
                posix.basename(raw.replace(/\\/g, "/")).toLowerCase(),
                { relPath: path, line, raw },
                24,
            );
    }
}

export function resolvePreferredOwners(fileSet, maxOwners = 3) {
    if (!fileSet || fileSet.size === 0) return [];
    const nonTest = [];
    const all = [];
    for (const f of fileSet) {
        all.push(f);
        if (!isTestPath(f)) nonTest.push(f);
    }
    const chosen = nonTest.length > 0 ? nonTest : all;
    if (chosen.length === 0 || chosen.length > maxOwners) return [];
    return chosen.sort(compareUtf16);
}

const COMPOSED_ENV_KEY_RE = /^[A-Z][A-Z0-9]*_[A-Z0-9_]{2,}$/;

function emitEnvContractLinksForArtifacts(state, artifactFiles, envOwners) {
    const specificKeys = new Set();
    for (const [key, files] of envOwners) {
        if (resolvePreferredOwners(files, 3).length > 0) specificKeys.add(key);
    }
    if (specificKeys.size === 0) return;
    const envTokenRe = /\b[A-Z][A-Z0-9_]{3,}\b/g;
    for (const af of artifactFiles) {
        if (typeof af.content !== "string" || !af.content || DOCKERFILE_BASENAME_RE.test(af.relPath)) continue;
        const isEnvArtifact = ENV_CONTRACT_ARTIFACT_RE.test(af.relPath);
        const isEligibleKind =
            isEnvArtifact ||
            af.kind === "workflow" ||
            af.kind === "config" ||
            af.kind === "manifest" ||
            af.kind === "doc";
        if (!isEligibleKind) continue;
        const rel =
            af.kind === "workflow" ? "workflow_link" : af.kind === "doc" && !isEnvArtifact ? "doc_link" : "schema_link";
        const emittedKeys = new Set();
        const parsedEnvKeys = af.kind !== "doc" ? extractArtifactEnvKeys(af.content) : null;
        if (parsedEnvKeys && parsedEnvKeys.size > 0) {
            for (const [key, siteLine] of parsedEnvKeys) {
                if (!specificKeys.has(key)) continue;
                emittedKeys.add(key);
                for (const codeRel of resolvePreferredOwners(envOwners.get(key), 3)) {
                    recordLink(state, af.relPath, codeRel, rel, "inferred", siteLine, key, "env_contract");
                }
            }
        }
        // Single O(artifactChars) tokenization pass to catch shell $VAR / prose mentions without O(artifacts * keys)
        // scanning.
        const lines = af.content.split(/\r?\n/);
        const firstLineByKey = new Map();
        for (let li = 0; li < lines.length; li++) {
            const line = lines[li];
            if (!line || !line.includes("_")) continue;
            for (const m of line.matchAll(envTokenRe)) {
                const tok = m[0];
                if (!emittedKeys.has(tok) && !firstLineByKey.has(tok) && specificKeys.has(tok)) {
                    firstLineByKey.set(tok, li + 1);
                }
            }
        }
        if (firstLineByKey.size === 0) continue;
        for (const key of [...firstLineByKey.keys()].sort(compareUtf16)) {
            const siteLine = firstLineByKey.get(key);
            for (const codeRel of resolvePreferredOwners(envOwners.get(key), 3)) {
                recordLink(state, af.relPath, codeRel, rel, "inferred", siteLine, key, "env_contract");
            }
        }
    }
}

function emitHttpRouteLinks(state, routeDefs, routeCalls, routeDefsByMethod = null, routeDefsAny = null) {
    for (const [normRoute, calls] of routeCalls) {
        const fallbackHandlers = routeDefs.get(normRoute);
        const anyHandlers = routeDefsAny?.get(normRoute) ?? null;
        for (const call of calls) {
            let handlers;
            let usedMethod = false;
            if (call.method && routeDefsByMethod) {
                const mk = routeMethodKey(call.method, normRoute);
                const mHandlers = mk ? routeDefsByMethod.get(mk) : null;
                if (mHandlers && mHandlers.size > 0 && mHandlers.size <= 2) {
                    handlers = mHandlers;
                    usedMethod = true;
                } else {
                    // Only fall back to method-agnostic handlers (never cross-link POST to GET-only).
                    handlers = routeDefsAny ? anyHandlers : fallbackHandlers;
                }
            } else {
                handlers = fallbackHandlers;
            }
            if (!handlers || handlers.size === 0 || handlers.size > 2) continue;
            const rawRef = usedMethod ? `${call.method} ${call.raw}` : call.raw;
            for (const handlerRel of handlers) {
                if (handlerRel === call.relPath) continue;
                recordLink(state, call.relPath, handlerRel, "mount_link", "extracted", call.line, rawRef, "http_route");
            }
        }
    }
}

function emitGatewayRouteLinksForArtifacts(state, artifactFiles, routeDefs) {
    if (!routeDefs || routeDefs.size === 0) return;
    for (const af of artifactFiles) {
        if (typeof af.content !== "string" || !/\.conf$/i.test(af.relPath) || !af.content.includes("location"))
            continue;
        for (const { norm, raw, line } of extractGatewayRoutes(af.content)) {
            const handlers = routeDefs.get(norm);
            if (!handlers || handlers.size === 0 || handlers.size > 3) continue;
            for (const handlerRel of handlers) {
                recordLink(state, af.relPath, handlerRel, "mount_link", "extracted", line, raw, "gateway_route");
            }
        }
    }
}

function emitEventArtifactLinks(state, artifactFiles, emitters, listeners) {
    const ownersByTopic = new Map();
    const add = (topic, path) => {
        if (/[.:]/.test(topic)) addOwner(ownersByTopic, topic, path, 6);
    };
    for (const [topic, sources] of emitters) for (const { relPath } of sources) add(topic, relPath);
    for (const [topic, paths] of listeners) for (const path of paths) add(topic, path);
    if (ownersByTopic.size === 0) return;
    for (const af of artifactFiles) {
        if (
            typeof af.content !== "string" ||
            (af.kind !== "config" && af.kind !== "manifest" && af.kind !== "workflow")
        )
            continue;
        const refs = extractArtifactTopicRefs(af.content);
        for (const [topic, line] of refs) {
            const owners = ownersByTopic.get(topic);
            if (!owners || owners.size === 0 || owners.size > 6) continue;
            for (const codeRel of owners) {
                recordLink(state, af.relPath, codeRel, "schema_link", "extracted", line, topic, "event_contract");
            }
        }
    }
}

function emitMappedTargetLinks(state, sourceMap, targetMap, { relation, refKind, maxTargets, skipEdge = null }) {
    for (const [key, sources] of sourceMap) {
        const targets = targetMap.get(key);
        if (!targets || targets.size === 0 || targets.size > maxTargets) continue;
        const sortedTargets = [...targets].sort();
        for (const src of sources) {
            for (const targetRel of sortedTargets) {
                if (targetRel === src.relPath) continue;
                if (skipEdge && skipEdge(src.relPath, targetRel)) continue;
                recordLink(state, src.relPath, targetRel, relation, "extracted", src.line, src.raw, refKind);
            }
        }
    }
}

function emitEventChannelLinks(state, emitters, listeners) {
    emitMappedTargetLinks(state, emitters, listeners, {
        relation: "mount_link",
        refKind: "event_channel",
        maxTargets: 8,
    });
}

const isSqlOrPrismaFile = (p) => /\.(?:sql|prisma)$/i.test(p);

function emitSqlSchemaLinks(state, tableDefs, tableRefs, tableDefLines = null) {
    emitMappedTargetLinks(state, tableRefs, tableDefs, {
        relation: "schema_link",
        refKind: "sql_table",
        maxTargets: 12,
        skipEdge: (srcRel, targetRel) => isSqlOrPrismaFile(srcRel) && isSqlOrPrismaFile(targetRel),
    });
    // Also link SQL artifact files (migrations/views/seeds) -> code ORM/repository owners for the same table
    for (const [table, defs] of tableDefs) {
        if (!defs || defs.size === 0 || defs.size > 12) continue;
        const sqlFiles = [...defs].filter(isSqlOrPrismaFile).sort();
        const codeOwners = [...defs].filter((p) => !isSqlOrPrismaFile(p)).sort();
        for (const sqlRel of sqlFiles) {
            const lineNum = tableDefLines?.get(table)?.get(sqlRel) ?? 1;
            for (const codeRel of codeOwners) {
                recordLink(state, sqlRel, codeRel, "schema_link", "extracted", lineNum, table, "sql_table");
            }
        }
    }
}

/**
 * Links what code says to files, definitions, and other code. `mentions` has what `mentionsIn` gives for each code file
 * that says something, by path.
 */
export function linkMentions(state, artifactFiles, mentions) {
    const contracts = (state.codeContracts = new Contracts()),
        scripts = new Set();
    for (const { relPath, kind, content } of artifactFiles) {
        if (typeof content !== "string") continue;
        if (isSqlOrPrismaFile(relPath)) contracts.addTables(relPath, tablesIn(relPath, content));
        if (kind !== "workflow" || /\.(?:ya?ml|sh|bash|zsh)$/i.test(relPath) || relPath.startsWith(".husky/")) continue;
        scripts.add(relPath);
        linkPaths(state, relPath, pathsIn(relPath, content), true);
    }
    const paths = [...state.codeFilePaths].sort(compareUtf16).filter((path) => !scripts.has(path));
    for (const relPath of paths.filter((path) => API_SCHEMA_RE.test(path))) {
        const content = readSmallText(join(state.absRoot, relPath), MAX_ARTIFACT_BYTES);
        if (content !== null) contracts.schemaSourceTexts.push({ relPath, content });
    }
    const files = paths
        .filter((path) => !API_SCHEMA_RE.test(path))
        .map((relPath) => ({ relPath, ...mentions.get(relPath) }));
    const constants = buildConstantIndex(files),
        prefixes = collectMountedRouterPrefixes(files, constants);
    for (const { relPath, ...said } of files) {
        linkPaths(state, relPath, said.paths ?? []);
        linkAnchors(state, relPath, said.anchors);
        contracts.add(relPath, said, constants.constsByFile.get(relPath), prefixes.get(relPath));
    }
    const {
        envOwners,
        routeDefs,
        routeDefsByMethod,
        routeDefsAny,
        routeCalls,
        sent,
        awaited,
        sqlDefs,
        sqlRefs,
        sqlDefLines,
    } = contracts;
    emitEnvContractLinksForArtifacts(state, artifactFiles, envOwners);
    emitHttpRouteLinks(state, routeDefs, routeCalls, routeDefsByMethod, routeDefsAny);
    emitGatewayRouteLinksForArtifacts(state, artifactFiles, routeDefs);
    emitEventChannelLinks(state, sent, awaited);
    emitEventArtifactLinks(state, artifactFiles, sent, awaited);
    emitSqlSchemaLinks(state, sqlDefs, sqlRefs, sqlDefLines);
}
